from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch

from django.db import close_old_connections
from django.test import TransactionTestCase
from django.utils import timezone

from api.v1.v1_approval.constants import DataApprovalStatus
from api.v1.v1_approval.functions import (
    approve_submissions,
    reject_submissions,
)
from api.v1.v1_approval.models import DataBatch, DataBatchList
from api.v1.v1_approval.tests.simple_approval_base import (
    SimpleApprovalTestCase,
)
from api.v1.v1_data.models import AnswerHistory, FormData
from api.v1.v1_profile.constants import DataAccessTypes
from utils.email_helper import EmailTypes

APPROVE = "/api/v1/pending-review/approve"
LIST = "/api/v1/pending-review"
REJECT = "/api/v1/pending-review/reject"
PUBLISH_TASK = "api.v1.v1_data.tasks.publish_form_data"


class DecisionTestCase(SimpleApprovalTestCase):
    def setUp(self):
        super().setUp()
        patcher = patch("api.v1.v1_approval.functions.async_task")
        self.async_task = patcher.start()
        self.addCleanup(patcher.stop)
        patcher = patch("api.v1.v1_approval.functions.send_email")
        self.send_email = patcher.start()
        self.addCleanup(patcher.stop)

    def decide(self, url, *data, user=None):
        res = self.post(
            user or self.approver, url, {"ids": [d.id for d in data]}
        )
        for d in data:
            # An approved edit is soft-deleted, which the default manager
            # would not find.
            d.refresh_from_db(from_queryset=FormData.objects_with_deleted)
        return res

    def assert_result(self, res, updated=(), skipped=()):
        self.assertEqual(res.status_code, 200, res.content)
        self.assertEqual(
            res.json(),
            {
                "updated": [d.id for d in updated],
                "skipped": [
                    {"id": d.id, "reason": reason} for d, reason in skipped
                ],
            },
        )

    def assert_untouched(self, *data):
        for d in data:
            d.refresh_from_db()
            self.assertTrue(d.is_pending)
            self.assertIsNone(d.review_status)


class RequestTestCase(DecisionTestCase):
    """Rules that approve and reject share."""

    def test_out_of_scope_id_refuses_the_whole_call(self):
        mine = self.make_data()
        beside = self.make_data(administration=self.a["other_district"])
        theirs = self.make_data(side=self.b)
        for url in (APPROVE, REJECT):
            for other in (beside, theirs):
                with self.subTest(url=url, other=other.administration.name):
                    res = self.decide(url, mine, other)
                    self.assertEqual(res.status_code, 404)
                    self.assert_untouched(mine, other)
        self.async_task.assert_not_called()
        self.send_email.assert_not_called()

    def test_user_who_cannot_approve_is_refused(self):
        data = self.make_data()
        for url in (APPROVE, REJECT):
            res = self.decide(url, data, user=self.submitter)
            self.assertEqual(res.status_code, 403)
        self.assert_untouched(data)

    def test_invalid_ids_are_refused(self):
        for url in (APPROVE, REJECT):
            for payload in ({}, {"ids": []}, {"ids": ["x"]}):
                with self.subTest(url=url, payload=payload):
                    res = self.post(self.approver, url, payload)
                    self.assertEqual(res.status_code, 400)

    def test_refused_when_switched_off(self):
        data = self.make_data()
        self.switch_off()
        for url in (APPROVE, REJECT):
            self.assertEqual(self.decide(url, data).status_code, 400)
        self.assert_untouched(data)

    def test_batched_data_is_left_to_its_batch(self):
        data = self.make_data()
        batch = DataBatch.objects.create(
            name="old", form=self.a["form"], user=self.submitter,
            administration=self.a["village"],
        )
        DataBatchList.objects.create(batch=batch, data=data)
        for url in (APPROVE, REJECT):
            self.assert_result(
                self.decide(url, data), skipped=[(data, "in_batch")]
            )
        self.assert_untouched(data)


class ApproveTestCase(DecisionTestCase):
    def test_one_approver_settles_it(self):
        # A national approver covers it too, and is not needed.
        self.make_member(
            "national@acme.org", DataAccessTypes.approve, self.a["root"]
        )
        data = self.make_data()
        self.assert_result(self.decide(APPROVE, data), updated=[data])

        self.assertFalse(data.is_pending)
        self.assertEqual(data.review_status, DataApprovalStatus.approved)
        self.assertEqual(data.reviewed_by, self.approver)
        self.assertIsNotNone(data.reviewed_at)
        # Devices that already synced find it by `updated`.
        self.assertIsNotNone(data.updated)
        self.send_email.assert_not_called()

    def test_superadmin_without_a_role_can_approve(self):
        data = self.make_data()
        self.assert_result(
            self.decide(APPROVE, data, user=self.a["user"]), updated=[data]
        )

    def test_many_are_published_by_one_task(self):
        data = [self.make_data(f"d{i}") for i in range(3)]
        self.assert_result(self.decide(APPROVE, *data), updated=data)
        self.async_task.assert_called_once_with(
            PUBLISH_TASK, [d.id for d in data]
        )

    def test_repeated_id_is_decided_once(self):
        data = self.make_data()
        self.assert_result(self.decide(APPROVE, data, data), updated=[data])

    def test_rejected_item_can_be_approved_later(self):
        data = self.make_data(review_status=DataApprovalStatus.rejected)
        self.assert_result(self.decide(APPROVE, data), updated=[data])
        self.assertFalse(data.is_pending)
        self.assertEqual(data.review_status, DataApprovalStatus.approved)

    def test_approved_item_is_skipped(self):
        data = self.make_data()
        self.decide(APPROVE, data)
        self.async_task.reset_mock()
        self.assert_result(
            self.decide(APPROVE, data, user=self.a["user"]),
            skipped=[(data, "already_approved")],
        )
        self.assertEqual(data.reviewed_by, self.approver)
        self.async_task.assert_not_called()

    def test_monitoring_data_waits_for_its_parent(self):
        parent = self.make_data("Clinic")
        visit = self.make_data(
            "Visit", form=self.a["monitoring"], parent=parent
        )
        self.assert_result(
            self.decide(APPROVE, visit), skipped=[(visit, "parent_pending")]
        )
        self.assert_untouched(visit)

    def test_monitoring_data_is_approved_with_its_parent(self):
        parent = self.make_data("Clinic")
        visit = self.make_data(
            "Visit", form=self.a["monitoring"], parent=parent
        )
        self.assert_result(
            self.decide(APPROVE, visit, parent), updated=[parent, visit]
        )
        self.assertFalse(visit.is_pending)

    def test_monitoring_data_without_a_parent_is_skipped(self):
        visit = self.make_data("Visit", form=self.a["monitoring"])
        self.assert_result(
            self.decide(APPROVE, visit), skipped=[(visit, "parent_missing")]
        )

    def test_monitoring_data_of_a_deleted_parent_is_skipped(self):
        for pending in (True, False):
            with self.subTest(parent_pending=pending):
                parent = self.make_data("Clinic", is_pending=pending)
                visit = self.make_data(
                    "Visit", form=self.a["monitoring"], parent=parent
                )
                parent.delete()
                self.assert_result(
                    self.decide(APPROVE, visit),
                    skipped=[(visit, "parent_missing")],
                )
                self.assert_untouched(visit)

    def test_item_changed_since_it_was_shown_is_skipped(self):
        for url in (APPROVE, REJECT):
            with self.subTest(url=url):
                changed, same = self.make_data("a"), self.make_data("b")
                listed = self.get(self.approver, LIST).json()["data"]
                versions = {d["id"]: d["version"] for d in listed}
                changed.updated = timezone.now()
                changed.save()
                res = self.post(self.approver, url, {
                    "ids": [changed.id, same.id], "versions": versions,
                })
                self.assert_result(
                    res, updated=[same], skipped=[(changed, "changed")]
                )
                self.assert_untouched(changed)

    def test_version_of_an_edited_item_is_accepted(self):
        data = self.make_data(updated=timezone.now())
        version = self.get(
            self.approver, LIST
        ).json()["data"][0]["version"]
        res = self.post(self.approver, APPROVE, {
            "ids": [data.id], "versions": {data.id: version},
        })
        self.assert_result(res, updated=[data])

    def test_item_deleted_meanwhile_does_not_fail_the_call(self):
        gone, data = self.make_data("gone"), self.make_data()
        gone.delete()
        self.assert_result(
            self.decide(APPROVE, gone, data),
            updated=[data], skipped=[(gone, "deleted")],
        )


class RejectTestCase(DecisionTestCase):
    def test_reject_keeps_it_out_of_the_dataset(self):
        data = self.make_data()
        self.assert_result(self.decide(REJECT, data), updated=[data])
        self.assertTrue(data.is_pending)
        self.assertEqual(data.review_status, DataApprovalStatus.rejected)
        self.assertEqual(data.reviewed_by, self.approver)
        self.assertIsNotNone(data.reviewed_at)
        self.async_task.assert_not_called()

    def test_approved_item_cannot_be_rejected(self):
        data = self.make_data()
        self.decide(APPROVE, data)
        self.assert_result(
            self.decide(REJECT, data), skipped=[(data, "already_approved")]
        )
        self.assertFalse(data.is_pending)

    def test_rejecting_twice_emails_once(self):
        data = self.make_data()
        self.decide(REJECT, data)
        self.assert_result(
            self.decide(REJECT, data), skipped=[(data, "already_rejected")]
        )
        self.assertEqual(self.send_email.call_count, 1)

    def test_one_email_per_submitter(self):
        other = self.make_member(
            "second@acme.org", DataAccessTypes.submit, self.a["root"]
        )
        self.decide(
            REJECT,
            self.make_data("Clinic Tobi"),
            self.make_data("School Kanda"),
            self.make_data("Well Moro", created_by=other),
        )
        sent = {}
        for call in self.send_email.call_args_list:
            self.assertEqual(
                call.kwargs["type"], EmailTypes.submission_rejection
            )
            context = call.kwargs["context"]
            (email,) = context["send_to"]
            sent[email] = str(context["listing"])
        self.assertEqual(set(sent), {self.submitter.email, other.email})
        self.assertIn("Clinic Tobi", sent[self.submitter.email])
        self.assertIn("School Kanda", sent[self.submitter.email])
        self.assertNotIn("Well Moro", sent[self.submitter.email])
        self.assertIn("Well Moro", sent[other.email])


class ApproveEditTestCase(DecisionTestCase):
    """An uploaded edit is a row of its own holding only the changed
    answers. Approving it has to change the record it edits."""

    def setUp(self):
        super().setUp()
        self.questions = self.add_questions(self.a["form"])
        self.original = self.make_data("Clinic Tobi", is_pending=False)
        self.answer(self.original, self.questions["name"], name="Tobi")
        self.answer(self.original, self.questions["beds"], value=10)
        self.answer(self.original, self.questions["contact"], name="Ana")
        self.answer(
            self.original, self.questions["contact"], index=1, name="Ben"
        )

    def make_edit(self, name="Clinic Tobi", original=None, **overrides):
        original = original or self.original
        return self.make_data(
            name, edit_of=original, uuid=original.uuid, **overrides
        )

    def test_only_the_changed_answers_change(self):
        edit = self.make_edit("Clinic Tobi II")
        self.answer(edit, self.questions["beds"], value=25)
        self.answer(edit, self.questions["contact"], index=1, name="Cid")

        self.assert_result(self.decide(APPROVE, edit), updated=[edit])

        self.original.refresh_from_db()
        self.assertEqual(
            self.answers_of(self.original),
            {
                ("name", 0): "Tobi",
                ("beds", 0): 25,
                ("contact", 0): "Ana",
                ("contact", 1): "Cid",
            },
        )
        self.assertEqual(self.original.name, "Clinic Tobi II")
        self.assertEqual(self.original.updated_by, self.submitter)
        self.assertIsNotNone(self.original.updated)
        self.assertFalse(self.original.is_pending)

    def test_previous_answers_go_to_history(self):
        edit = self.make_edit()
        self.answer(edit, self.questions["beds"], value=25)
        self.decide(APPROVE, edit)

        history = AnswerHistory.objects.get(data=self.original)
        self.assertEqual(history.question, self.questions["beds"])
        self.assertEqual(history.value, 10)
        self.assertEqual(history.created_by, self.submitter)

    def test_an_answer_the_original_lacked_is_added(self):
        edit = self.make_edit()
        self.answer(edit, self.questions["contact"], index=2, name="Dea")
        self.decide(APPROVE, edit)
        self.assertEqual(
            self.answers_of(self.original)[("contact", 2)], "Dea"
        )

    def test_the_dataset_keeps_one_record(self):
        edit = self.make_edit()
        self.answer(edit, self.questions["beds"], value=25)
        self.decide(APPROVE, edit)

        self.assertEqual(FormData.objects.get(), self.original)
        # Kept, so it stays known who approved the change.
        kept = FormData.objects_deleted.get(pk=edit.pk)
        self.assertEqual(kept.reviewed_by, self.approver)
        self.assertEqual(kept.review_status, DataApprovalStatus.approved)
        # The file of the original is written again, not that of the edit.
        self.async_task.assert_called_once_with(
            PUBLISH_TASK, [self.original.id]
        )

    def test_two_edits_apply_oldest_first(self):
        first, second = self.make_edit(), self.make_edit()
        self.answer(first, self.questions["beds"], value=20)
        self.answer(second, self.questions["beds"], value=30)
        self.decide(APPROVE, second, first)

        self.assertEqual(self.answers_of(self.original)[("beds", 0)], 30)
        self.assertEqual(
            list(
                AnswerHistory.objects.order_by("id").values_list(
                    "value", flat=True
                )
            ),
            [10, 20],
        )
        self.async_task.assert_called_once_with(
            PUBLISH_TASK, [self.original.id]
        )

    def test_monitoring_edit_changes_that_visit_only(self):
        questions = self.add_questions(self.a["monitoring"])
        common = {"form": self.a["monitoring"], "parent": self.original}
        visit = self.make_data("Visit 1", is_pending=False, **common)
        sibling = self.make_data("Visit 2", is_pending=False, **common)
        for data in (visit, sibling):
            self.answer(data, questions["beds"], value=1)
        edit = self.make_edit("Visit 1", original=visit, **common)
        self.answer(edit, questions["beds"], value=2)

        self.assert_result(self.decide(APPROVE, edit), updated=[edit])
        self.assertEqual(self.answers_of(visit)[("beds", 0)], 2)
        self.assertEqual(self.answers_of(sibling)[("beds", 0)], 1)

    def test_rejecting_leaves_the_original_alone(self):
        edit = self.make_edit("Renamed")
        self.answer(edit, self.questions["beds"], value=25)
        self.assert_result(self.decide(REJECT, edit), updated=[edit])

        self.original.refresh_from_db()
        self.assertEqual(self.original.name, "Clinic Tobi")
        self.assertEqual(self.answers_of(self.original)[("beds", 0)], 10)

    def test_edit_approved_meanwhile_does_not_fail_the_call(self):
        edit, data = self.make_edit(), self.make_data()
        self.decide(APPROVE, edit)
        self.assert_result(
            self.decide(APPROVE, edit, data, user=self.a["user"]),
            updated=[data], skipped=[(edit, "already_approved")],
        )

    def assert_skipped(self, edit, reason):
        self.assert_result(
            self.decide(APPROVE, edit), skipped=[(edit, reason)]
        )
        self.assert_untouched(edit)
        self.async_task.assert_not_called()

    def test_original_deleted_meanwhile(self):
        edit = self.make_edit()
        self.original.delete()
        self.assert_skipped(edit, "original_missing")

    def test_original_must_be_a_record_of_the_same_form(self):
        theirs = self.make_data("Theirs", side=self.b, is_pending=False)
        edit = self.make_edit("Renamed", original=theirs)
        self.assert_skipped(edit, "original_missing")
        theirs.refresh_from_db()
        self.assertEqual(theirs.name, "Theirs")

    def test_original_outside_the_reviewers_area_is_not_changed(self):
        self.original.administration = self.a["other_district"]
        self.original.save()
        self.assert_skipped(self.make_edit(), "original_out_of_scope")

    def test_edit_of_a_waiting_submission_follows_it(self):
        self.original.is_pending = True
        self.original.save()
        edit = self.make_edit()
        self.answer(edit, self.questions["beds"], value=25)
        self.assert_skipped(edit, "original_pending")

        self.assert_result(
            self.decide(APPROVE, edit, self.original),
            updated=[self.original, edit],
        )
        self.assertEqual(self.answers_of(self.original)[("beds", 0)], 25)


class ConcurrentDecisionTestCase(TransactionTestCase):
    """Threads need committed rows, so this cannot be a plain TestCase."""

    def setUp(self):
        self.fixture = DecisionTestCase()
        self.fixture.setUp()
        self.addCleanup(self.fixture.doCleanups)

    def run_in_thread(self, decide):
        try:
            return decide(self.fixture.approver, [self.data.id])
        finally:
            close_old_connections()

    def test_approve_and_reject_at_once_agree_on_the_outcome(self):
        self.data = self.fixture.make_data()
        with ThreadPoolExecutor(max_workers=2) as pool:
            list(pool.map(
                self.run_in_thread, [approve_submissions, reject_submissions]
            ))
        self.data.refresh_from_db()
        # Whichever came first, the item ends approved and published: a
        # rejected item may still be approved, an approved one not rejected.
        self.assertFalse(self.data.is_pending)
        self.assertEqual(
            self.data.review_status, DataApprovalStatus.approved
        )
