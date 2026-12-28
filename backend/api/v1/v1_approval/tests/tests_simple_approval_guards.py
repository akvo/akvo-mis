from unittest.mock import patch
from uuid import uuid4

from django.db import connection
from django.test.utils import CaptureQueriesContext
from rest_framework.exceptions import ValidationError

from api.v1.v1_approval.functions import unapprovable_reason
from api.v1.v1_approval.models import DataBatch
from api.v1.v1_approval.serializers import CreateBatchSerializer
from api.v1.v1_approval.tests.simple_approval_base import (
    SimpleApprovalTestCase,
)
from api.v1.v1_data.models import Answers, FormData
from api.v1.v1_forms.constants import FormStatus

APPROVE = "/api/v1/pending-review/approve"
UNAPPROVABLE = "api.v1.v1_approval.functions.unapprovable_reason"


class SimpleApprovalGuardsTestCase(SimpleApprovalTestCase):
    """Requests that overlap, and data nobody could review."""

    def setUp(self):
        super().setUp()
        for target in (
            "api.v1.v1_approval.functions.async_task",
            "api.v1.v1_approval.serializers.send_email",
            "api.v1.v1_data.serializers.async_task",
        ):
            patcher = patch(target)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.questions = self.add_questions(self.a["form"])

    def submit(self, form=None, **data):
        form = form or self.a["form"]
        return self.post(
            self.submitter,
            f"/api/v1/form-pending-data/{form.id}",
            {
                "data": {
                    "name": "Clinic Tobi",
                    "administration": self.a["village"].id,
                    "geo": [0, 0],
                    **data,
                },
                "answer": [
                    {
                        "question": q.id,
                        "value": 5 if q.name == "beds" else "x",
                    }
                    for q in form.form_questions.all()
                ],
            },
        )

    # ---- submitting ------------------------------------------------------

    def test_a_submission_is_never_saved_without_its_answers(self):
        with patch.object(
            Answers.objects, "bulk_create", side_effect=RuntimeError
        ):
            with self.assertRaises(RuntimeError):
                self.submit()
        self.assertFalse(FormData.objects.exists())

    def test_an_approver_who_cannot_sign_in_does_not_count(self):
        for change in ("deactivated", "deleted"):
            with self.subTest(change):
                FormData.objects.all().delete()
                self.approver.is_active = change != "deactivated"
                self.approver.save()
                if change == "deleted":
                    self.approver.delete()
                self.assertEqual(self.submit().status_code, 200)
                self.assertFalse(FormData.objects.get().is_pending)

    def test_batch_mode_still_counts_a_deactivated_approver(self):
        # Otherwise suspending somebody would publish data unreviewed in
        # workspaces that never switched simple approval on.
        self.switch_off()
        self.approver.is_active = False
        self.approver.save()
        self.assertEqual(self.submit().status_code, 200)
        data = FormData.objects.get()
        self.assertTrue(data.is_pending)
        res = self.post(
            self.submitter, "/api/v1/batch",
            {"name": "Batch", "data": [data.id]},
        )
        self.assertEqual(res.status_code, 201, res.content)

    def test_a_retry_is_published_once_and_with_its_answers(self):
        self.approver.delete()
        saved = []
        key = str(uuid4())
        with patch(
            "api.v1.v1_data.serializers.async_task",
            side_effect=lambda _, data: saved.append(
                data.data_answer.count()
            ),
        ):
            for _ in range(2):
                res = self.submit(submission_key=key)
                self.assertEqual(res.status_code, 200, res.content)
        self.assertEqual(FormData.objects.count(), 1)
        self.assertEqual(saved, [3])

    def test_a_visit_waits_as_long_as_its_registration(self):
        # Nobody covers the area any more, but the registration still waits
        self.approver.delete()
        self.add_questions(self.a["monitoring"])
        for waiting in (True, False):
            with self.subTest(registration_waiting=waiting):
                parent = self.make_data(is_pending=waiting)
                res = self.submit(
                    self.a["monitoring"], uuid=str(parent.uuid)
                )
                self.assertEqual(res.status_code, 200, res.content)
                visit = FormData.objects.get(parent=parent)
                self.assertEqual(visit.is_pending, waiting)

    # ---- creating a batch ------------------------------------------------

    def checked_batch(self, data):
        self.switch_off()
        serializer = CreateBatchSerializer(
            data={"name": "Batch", "data": [data.id]},
            context={"user": self.submitter},
        )
        self.assertTrue(serializer.is_valid(), serializer.errors)
        return serializer

    def test_no_batch_when_the_mode_changed_after_the_check(self):
        serializer = self.checked_batch(self.make_data())
        self.a["tenant"].simple_approval = True
        self.a["tenant"].save()
        with self.assertRaisesMessage(ValidationError, "simple approval"):
            serializer.save(user=self.submitter)
        self.assertFalse(DataBatch.objects.exists())

    def test_no_batch_when_data_was_published_after_the_check(self):
        data = self.make_data()
        serializer = self.checked_batch(data)
        FormData.objects.filter(pk=data.pk).update(is_pending=False)
        with self.assertRaisesMessage(ValidationError, "not pending"):
            serializer.save(user=self.submitter)
        self.assertFalse(DataBatch.objects.exists())

    # ---- deciding --------------------------------------------------------

    def test_submissions_of_an_unavailable_form_are_not_approved(self):
        data = self.make_data()
        form = self.a["form"]
        for change in ("unpublished", "deleted"):
            with self.subTest(change):
                form.status = (
                    FormStatus.draft if change == "unpublished"
                    else FormStatus.published
                )
                form.save()
                if change == "deleted":
                    form.delete()
                res = self.post(self.approver, APPROVE, {"ids": [data.id]})
                self.assertEqual(
                    res.json()["skipped"],
                    [{"id": data.id, "reason": "form_unavailable"}],
                )
                data.refresh_from_db()
                self.assertTrue(data.is_pending)

    def locked_ids(self, context):
        """Ids in the queries that lock submissions.

        NO KEY, because an upload in progress holds a key lock on every
        record its rows refer to, and a decision must not wait for it.
        """
        return " ".join(
            q["sql"] for q in context.captured_queries
            if "FOR NO KEY UPDATE" in q["sql"] and 'FROM "data"' in q["sql"]
        )

    def test_the_original_is_locked_before_it_is_checked(self):
        original = self.make_data(is_pending=False)
        edit = self.make_data(edit_of=original, uuid=original.uuid)
        seen = []

        def check(*args, **kwargs):
            seen.append(self.locked_ids(context))
            return unapprovable_reason(*args, **kwargs)

        with CaptureQueriesContext(connection) as context:
            with patch(UNAPPROVABLE, check):
                res = self.post(
                    self.approver, APPROVE, {"ids": [edit.id]}
                )
        self.assertEqual(res.json()["updated"], [edit.id])
        self.assertIn(f"({original.id})", seen[0])

    def test_a_submission_is_locked_before_it_is_deleted(self):
        data = self.make_data()
        with CaptureQueriesContext(connection) as context:
            res = self.client.delete(
                f"/api/v1/pending-data/{data.id}",
                **self.auth(self.submitter),
            )
        self.assertEqual(res.status_code, 204)
        self.assertIn(f"= {data.id}", self.locked_ids(context))

    # ---- correcting ------------------------------------------------------

    def test_a_correction_cannot_invent_a_repeat(self):
        data = self.make_data()
        self.answer(data, self.questions["contact"], index=2, name="Ana")
        # Left from when this group could still be repeated
        self.answer(data, self.questions["beds"], index=1, value=5)
        cases = (
            ("contact", "x", -1, 400),
            ("contact", "x", 3, 400),
            ("name", "x", 1, 400),
            ("contact", "x", 1, 200),
            ("contact", "x", 2, 200),
            ("name", "x", 0, 200),
            ("beds", 7, 1, 200),
        )
        for name, value, index, status in cases:
            with self.subTest(question=name, index=index):
                before = self.answers_of(data)
                res = self.client.put(
                    f"/api/v1/form-pending-data/{self.a['form'].id}"
                    f"?pending_data_id={data.id}",
                    [{
                        "question": self.questions[name].id,
                        "value": value,
                        "index": index,
                    }],
                    content_type="application/json",
                    **self.auth(self.approver),
                )
                self.assertEqual(res.status_code, status, res.content)
                if status == 400:
                    self.assertEqual(self.answers_of(data), before)

    # ---- the comparison with the original --------------------------------

    def test_the_original_is_readable_without_the_comparison(self):
        # Every user of the workspace can read published answers, so the
        # comparison shows nothing that is hidden elsewhere.
        original = self.make_data(
            is_pending=False, administration=self.a["other_district"]
        )
        self.answer(original, self.questions["beds"], value=10)
        res = self.get(self.approver, f"/api/v1/data/{original.id}")
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.json()[0]["value"], 10)
