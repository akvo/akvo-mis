import os
import tempfile
from unittest.mock import patch

import pandas as pd

from api.v1.v1_approval.tests.simple_approval_base import (
    SimpleApprovalTestCase,
)
from api.v1.v1_data.models import AnswerHistory, FormData
from api.v1.v1_forms.constants import QuestionTypes
from api.v1.v1_jobs.constants import JobStatus, JobTypes
from api.v1.v1_jobs.models import Jobs
from api.v1.v1_jobs.seed_data import UnsavedRowsError, seed_excel_data
from api.v1.v1_jobs.validate_upload import validate
from api.v1.v1_profile.models import Entity, EntityData


class BulkUploadRecordIdTestCase(SimpleApprovalTestCase):
    """An uploaded row may only change a record of the form it is for."""

    def setUp(self):
        super().setUp()
        for target in (
            "api.v1.v1_jobs.seed_data.async_task",
            "api.v1.v1_jobs.seed_data.send_email",
        ):
            patcher = patch(target)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.questions = self.add_questions(self.a["form"])
        self.own = self.published(self.a, self.a["form"], self.questions)
        # The same question names, so the sheet fits every one of them
        self.foreign = self.published(
            self.b, self.b["form"], self.add_questions(self.b["form"])
        )
        self.other_form = self.published(
            self.a,
            self.a["monitoring"],
            self.add_questions(self.a["monitoring"]),
        )

    def published(self, side, form, questions):
        data = self.make_data(
            "Clinic", side=side, form=form, is_pending=False
        )
        self.answer(data, questions["beds"], value=10)
        return data

    def write(self, rows):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        path = os.path.join(folder.name, "upload.xlsx")
        area = "|".join(
            self.a[key].name for key in ("root", "child", "village")
        )
        pd.DataFrame(
            [{"administration": area, "beds": 99, **row} for row in rows]
        ).to_excel(path, sheet_name="data", index=False)
        return path

    def sheet(self, *data_ids):
        return self.write([{"id": data_id} for data_id in data_ids])

    def errors(self, *data_ids):
        return [
            error["error_message"]
            for error in validate(
                self.a["form"].id, self.a["root"].id, self.sheet(*data_ids)
            )
        ]

    def seed(self, user, *data_ids):
        return self.seed_file(user, self.sheet(*data_ids))

    def seed_file(self, user, file, form=None):
        job = Jobs.objects.create(
            type=JobTypes.seed_data,
            status=JobStatus.done,
            user=user,
            info={
                "file": file,
                "form": (form or self.a["form"]).id,
                "administration": self.a["root"].id,
                "is_update": True,
            },
        )
        return seed_excel_data(job=job, test=True)

    def snapshot(self, data):
        row = FormData.objects.filter(pk=data.pk).values(
            "form_id", "administration_id", "name", "uuid", "is_pending"
        ).get()
        return row, self.answers_of(data)

    def test_accepts_a_record_of_the_form(self):
        self.assertEqual(self.errors(self.own.id), [])

    def test_rejects_a_record_of_another_workspace(self):
        # Worded like an unknown id, so it does not tell which ids exist
        self.assertEqual(
            self.errors(self.foreign.id),
            [f"{self.foreign.id} is not a valid data id"],
        )

    def test_rejects_a_record_of_another_form(self):
        self.assertEqual(
            self.errors(self.other_form.id),
            [f"{self.other_form.id} is not a valid data id"],
        )

    def test_names_only_the_wrong_rows(self):
        self.assertEqual(
            self.errors(self.own.id, self.foreign.id),
            [f"{self.foreign.id} is not a valid data id"],
        )

    def test_saving_leaves_other_records_alone(self):
        # The check at saving does not rely on the one before it
        for user in (self.submitter, self.a["user"]):
            for data in (self.foreign, self.other_form):
                with self.subTest(user=user.email, form=data.form.name):
                    before = self.snapshot(data)
                    count = FormData.objects.count()
                    if user.is_superuser:
                        self.assertIsNone(self.seed(user, data.id))
                    else:
                        with self.assertRaises(UnsavedRowsError):
                            self.seed(user, data.id)
                    self.assertEqual(self.snapshot(data), before)
                    self.assertEqual(FormData.objects.count(), count)
        self.assertFalse(AnswerHistory.objects.exists())

    def test_saving_leaves_a_deleted_record_alone(self):
        for data in (self.foreign, self.own):
            with self.subTest(form=data.form.name):
                data.delete()
                answers = self.answers_of(data)
                count = FormData.objects_with_deleted.count()
                self.assertIsNone(self.seed(self.a["user"], data.id))
                self.assertEqual(self.answers_of(data), answers)
                self.assertEqual(
                    FormData.objects_with_deleted.count(), count
                )

    def test_saving_a_mixed_file_keeps_the_right_rows(self):
        before = self.snapshot(self.foreign)
        records = self.seed(self.a["user"], self.foreign.id, self.own.id)
        self.assertEqual([r.id for r in records], [self.own.id])
        self.assertEqual(self.answers_of(self.own), {("beds", 0): 99})
        self.assertEqual(self.snapshot(self.foreign), before)

    def test_a_monitoring_record_can_be_edited_on_its_own_form(self):
        self.other_form.parent = self.own
        self.other_form.save()
        self.assertEqual(
            validate(
                self.a["monitoring"].id,
                self.a["root"].id,
                self.write(
                    [{"id": self.other_form.id, "parent_id": self.own.id}]
                ),
            ),
            [],
        )

    def test_a_registration_never_gets_a_parent_from_the_file(self):
        for user in (self.submitter, self.a["user"]):
            for parent in (self.foreign, self.own):
                with self.subTest(user=user.email, parent=parent.id):
                    file = self.write([{"parent_id": parent.id}])
                    [data] = self.seed_file(user, file)
                    self.assertIsNone(data.parent)
                    self.assertNotEqual(data.name, parent.name)

    def test_a_visit_only_links_to_a_record_of_the_parent_form(self):
        file = self.write([{"parent_id": self.own.id}])
        [visit] = self.seed_file(
            self.a["user"], file, form=self.a["monitoring"]
        )
        self.assertEqual(visit.parent, self.own)
        for parent in (self.foreign, self.other_form):
            with self.subTest(parent=parent.form.name):
                file = self.write([{"parent_id": parent.id}])
                self.assertIsNone(
                    self.seed_file(
                        self.a["user"], file, form=self.a["monitoring"]
                    )
                )

    def test_a_parent_is_not_found_by_uuid_in_another_workspace(self):
        # A submission can choose its own uuid, so two workspaces can hold
        # the same one. The other workspace's record is the older one here.
        data = self.published(self.a, self.a["form"], self.questions)
        FormData.objects.filter(pk=data.pk).update(uuid=self.foreign.uuid)
        [edit] = self.seed(self.submitter, data.id)
        self.assertEqual(edit.parent, data)

    def test_new_list_entries_stay_in_the_workspace(self):
        question = self.questions["name"]
        question.type = QuestionTypes.cascade
        question.extra = {"type": "entity", "name": "Schools"}
        question.save()
        entities = {
            side["tenant"].id: Entity.objects.create(
                name="Schools", tenant=side["tenant"]
            )
            for side in (self.b, self.a)
        }
        self.seed_file(self.a["user"], self.write([{"name": "Kanda"}]))
        self.assertEqual(
            EntityData.objects.get(name="Kanda").entity,
            entities[self.a["tenant"].id],
        )

    def test_a_new_list_belongs_to_the_workspace(self):
        question = self.questions["name"]
        question.type = QuestionTypes.cascade
        question.extra = {"type": "entity", "name": "Schools"}
        question.save()
        Entity.objects.create(name="Schools", tenant=self.b["tenant"])
        self.seed_file(self.a["user"], self.write([{"name": "Kanda"}]))
        self.assertEqual(
            EntityData.objects.get(name="Kanda").entity.tenant,
            self.a["tenant"],
        )
