import os
import tempfile
from unittest.mock import patch

import pandas as pd
from django.core.management import call_command
from django.test import TestCase, override_settings

from api.v1.v1_approval.models import DataBatch
from api.v1.v1_data.models import FormData
from api.v1.v1_data.tasks import publish_form_data
from api.v1.v1_forms.constants import QuestionTypes
from api.v1.v1_forms.models import Forms, UserForms
from api.v1.v1_jobs.constants import JobStatus, JobTypes
from api.v1.v1_jobs.job import seed_data_job
from api.v1.v1_jobs.models import Jobs
from api.v1.v1_jobs.seed_data import (
    UnsavedRowsError,
    save_data,
    seed_excel_data,
)
from api.v1.v1_profile.constants import DataAccessTypes
from api.v1.v1_profile.models import Administration, Role, UserRole
from api.v1.v1_users.models import SystemUser, Tenant
from utils.email_helper import EmailTypes

FIXTURE = "api/v1/v1_jobs/tests/fixtures/test-success-new-registration.xlsx"
PUBLISH_TASK = "api.v1.v1_data.tasks.publish_form_data"


@override_settings(USE_TZ=False, TEST_ENV=True)
class SimpleApprovalUploadTestCase(TestCase):
    def setUp(self):
        call_command("administration_seeder", "--test")
        call_command("form_seeder", "--test")
        call_command("default_roles_seeder", "--test", 1)
        self.tenant = Tenant.objects.create(subdomain="acme", simple_approval=True)
        Administration.objects.update(tenant=self.tenant)
        Forms.objects.update(tenant=self.tenant)
        self.form = Forms.objects.get(pk=1)
        self.child_form = self.form.children.first()
        self.cawang = Administration.objects.get(name="Cawang")
        # A second village, outside Cawang, for files that span areas.
        self.other = (
            Administration.objects.filter(level=self.cawang.level)
            .exclude(parent=self.cawang.parent)
            .first()
        )
        self.root = Administration.objects.get(parent__isnull=True)
        self.submitter = self.make_user(
            "submitter@acme.org", DataAccessTypes.submit, self.root
        )

        patcher = patch("api.v1.v1_jobs.seed_data.async_task")
        self.async_task = patcher.start()
        self.addCleanup(patcher.stop)
        patcher = patch("api.v1.v1_jobs.seed_data.send_email")
        self.send_email = patcher.start()
        self.addCleanup(patcher.stop)

    def make_user(self, email, access, *administrations, **extra):
        user = SystemUser.objects.create(
            email=email,
            first_name=email.split("@")[0],
            last_name="Test",
            tenant=self.tenant,
            **extra,
        )
        user.set_password("test")
        user.save()
        role = Role.objects.filter(role_role_access__data_access=access).first()
        for administration in administrations:
            UserRole.objects.create(user=user, role=role, administration=administration)
        UserForms.objects.create(user=user, form=self.form)
        return user

    def make_approver(self, email, *administrations):
        return self.make_user(email, DataAccessTypes.approve, *administrations)

    def write_sheet(self, rows):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        path = os.path.join(folder.name, "upload.xlsx")
        pd.DataFrame(rows).to_excel(path, sheet_name="data", index=False)
        return path

    def two_area_file(self):
        """One row in Cawang, one in the other village."""
        df = pd.read_excel(FIXTURE, sheet_name="data")
        other = "|".join(
            [a.name for a in self.other.ancestors.order_by("level__level")]
            + [self.other.name]
        )
        df.loc[1, ["administration", "location"]] = other
        return self.write_sheet(df)

    def upload(self, file=FIXTURE, form=None, user=None):
        job = Jobs.objects.create(
            type=JobTypes.seed_data,
            status=JobStatus.done,
            user=user or self.submitter,
            info={
                "file": file,
                "form": (form or self.form).id,
                "administration": self.root.id,
                "is_update": False,
            },
        )
        return seed_excel_data(job=job, test=True)

    def published_ids(self):
        """Ids handed to the publish task, one list per queued task."""
        return [
            call.args[1]
            for call in self.async_task.call_args_list
            if call.args[0] == PUBLISH_TASK
        ]

    def approver_emails(self):
        """Recipients of the approver notification, one list per email."""
        return [
            call.kwargs["context"]["send_to"]
            for call in self.send_email.call_args_list
            if call.kwargs["type"] == EmailTypes.pending_approval
        ]

    def test_rows_wait_for_review_without_a_batch(self):
        self.make_approver("approver@acme.org", self.cawang)
        records = self.upload()

        self.assertEqual(len(records), 2)
        self.assertFalse(DataBatch.objects.exists())
        for data in FormData.objects.filter(id__in=[r.id for r in records]):
            self.assertTrue(data.is_pending)
            self.assertIsNone(data.review_status)
            self.assertTrue(data.data_answer.exists())
        self.assertEqual(self.published_ids(), [])

    def test_rows_nobody_can_approve_are_published(self):
        records = self.upload()

        ids = [r.id for r in records]
        self.assertEqual(len(ids), 2)
        self.assertFalse(DataBatch.objects.exists())
        self.assertFalse(FormData.objects.filter(id__in=ids, is_pending=True).exists())
        self.assertEqual(self.published_ids(), [ids])
        self.assertEqual(self.approver_emails(), [])

    def test_each_row_is_treated_on_its_own(self):
        self.make_approver("approver@acme.org", self.cawang)
        records = self.upload(self.two_area_file())

        self.assertEqual(len(records), 2)
        waiting = FormData.objects.get(administration=self.cawang)
        published = FormData.objects.get(administration=self.other)
        self.assertTrue(waiting.is_pending)
        self.assertFalse(published.is_pending)
        self.assertEqual(self.published_ids(), [[published.id]])

    def test_one_email_per_file_without_duplicate_recipients(self):
        self.make_approver("village@acme.org", self.cawang)
        self.make_approver("national@acme.org", self.root, self.cawang)
        self.make_approver("elsewhere@acme.org", self.other)
        self.upload()

        emails = self.approver_emails()
        self.assertEqual(len(emails), 1)
        self.assertCountEqual(emails[0], ["village@acme.org", "national@acme.org"])

    def test_monitoring_rows_nobody_can_approve_are_published(self):
        parent = FormData.objects.create(
            name="Registration One",
            form=self.form,
            administration=self.cawang,
            created_by=self.submitter,
        )
        question = self.child_form.form_questions.filter(
            type=QuestionTypes.text
        ).first()
        records = self.upload(
            self.write_sheet(
                [
                    {
                        question.name: "08123456789",
                        "administration": None,
                        "geolocation": None,
                        "parent_id": parent.id,
                    }
                ]
            ),
            form=self.child_form,
        )

        self.assertEqual(len(records), 1)
        data = FormData.objects.get(pk=records[0].id)
        self.assertEqual(data.parent, parent)
        self.assertFalse(data.is_pending)
        self.assertEqual(self.published_ids(), [[data.id]])

    def test_published_rows_reach_devices_that_already_synced(self):
        # Incremental sync picks rows up by `created` or `updated`. Rows are
        # created long before a big file finishes, so publishing must stamp
        # `updated`.
        records = self.upload()

        for data in FormData.objects.filter(id__in=[r.id for r in records]):
            self.assertIsNotNone(data.updated)

    def test_edits_nobody_can_approve_wait_instead_of_publishing(self):
        # An edit row holds only the changed answers. Publishing it unseen
        # would replace the original's datapoint file with a partial one.
        original = self.upload()[0]
        self.async_task.reset_mock()
        df = pd.read_excel(FIXTURE, sheet_name="data").head(1)
        df["id"] = original.id
        df["phone"] = 55555
        records = self.upload(self.write_sheet(df))

        self.assertEqual(len(records), 1)
        self.assertNotEqual(records[0].id, original.id)
        self.assertTrue(FormData.objects.get(pk=records[0].id).is_pending)
        self.assertEqual(self.published_ids(), [])

    def test_an_edit_knows_which_record_it_edits(self):
        original = self.upload()[0]
        self.assertIsNone(original.edit_of)
        df = pd.read_excel(FIXTURE, sheet_name="data").head(1)
        df["id"] = original.id
        df["phone"] = 55555
        records = self.upload(self.write_sheet(df))
        self.assertEqual(records[0].edit_of, original)

    def test_an_edit_of_a_waiting_edit_points_at_the_original(self):
        # Pointing at the first edit would lose the second change: that row
        # is gone once it is merged.
        original = self.upload()[0]
        df = pd.read_excel(FIXTURE, sheet_name="data").head(1)
        target = original
        for phone in (55555, 66666):
            df["id"], df["phone"] = target.id, phone
            target = self.upload(self.write_sheet(df))[0]
            self.assertEqual(target.edit_of, original)

    def test_a_monitoring_edit_knows_which_visit_it_edits(self):
        common = {
            "administration": self.cawang,
            "created_by": self.submitter,
        }
        parent = FormData.objects.create(
            name="Registration One", form=self.form, **common
        )
        visit, _ = [
            FormData.objects.create(
                name=name,
                form=self.child_form,
                parent=parent,
                uuid=parent.uuid,
                **common,
            )
            for name in ("Visit 1", "Visit 2")
        ]
        question = self.child_form.form_questions.filter(
            type=QuestionTypes.text
        ).first()
        records = self.upload(
            self.write_sheet(
                [
                    {
                        "id": visit.id,
                        question.name: "08123456789",
                        "administration": None,
                        "geolocation": None,
                        "parent_id": parent.id,
                    }
                ]
            ),
            form=self.child_form,
        )
        self.assertEqual(records[0].edit_of, visit)

    def test_a_failed_upload_leaves_nothing_in_the_queue(self):
        self.make_approver("approver@acme.org", self.cawang)
        calls = []

        def fail_on_second_row(**kwargs):
            calls.append(kwargs)
            if len(calls) == 2:
                raise RuntimeError("worker died")
            return save_data(**kwargs)

        with patch("api.v1.v1_jobs.seed_data.save_data", fail_on_second_row):
            with self.assertRaises(RuntimeError):
                self.upload()

        self.assertEqual(len(calls), 2)
        self.assertFalse(FormData.objects.exists())
        self.assertEqual(self.approver_emails(), [])

    def test_an_upload_with_a_row_that_cannot_be_saved_is_refused(self):
        # Its original was deleted after the file had been checked
        self.make_approver("approver@acme.org", self.cawang)
        original = self.upload()[0]
        original.delete()
        self.send_email.reset_mock()
        before = FormData.objects.count()
        df = pd.read_excel(FIXTURE, sheet_name="data")
        df["id"] = [None, original.id]
        with self.assertRaises(UnsavedRowsError) as error:
            self.upload(self.write_sheet(df))

        # The first data row is row 2 in the sheet
        self.assertEqual(error.exception.rows, [3])
        self.assertEqual(FormData.objects.count(), before)
        self.assertEqual(self.approver_emails(), [])

    def test_a_submitter_can_upload_for_all_their_areas(self):
        self.make_approver("approver@acme.org", self.root)
        submitter = self.make_user(
            "both@acme.org", DataAccessTypes.submit, self.cawang, self.other
        )
        self.assertEqual(len(self.upload(self.two_area_file(), user=submitter)), 2)

    def test_the_submitter_is_told_which_rows_could_not_be_saved(self):
        job = Jobs.objects.create(
            type=JobTypes.seed_data,
            status=JobStatus.on_progress,
            user=self.submitter,
            info={"file": "x.xlsx", "form": self.form.id},
        )
        attached = []

        def read(**kwargs):
            with open(kwargs["path"]) as file:
                attached.append(file.read())

        with (
            patch(
                "api.v1.v1_jobs.job.seed_excel_data",
                side_effect=UnsavedRowsError([3]),
            ),
            patch(
                "api.v1.v1_jobs.job.pd.read_excel",
                return_value=pd.DataFrame([1, 2]),
            ),
            patch("api.v1.v1_jobs.job.send_email", side_effect=read) as send_email,
        ):
            self.assertFalse(seed_data_job(job.id))

        email = send_email.call_args.kwargs
        self.assertEqual(email["type"], EmailTypes.upload_error)
        self.assertEqual(email["context"]["send_to"], [self.submitter.email])
        self.assertIn("row 3", attached[0])

    def test_visits_wait_as_long_as_their_registration(self):
        parent = FormData.objects.create(
            name="Registration One",
            form=self.form,
            is_pending=True,
            administration=self.cawang,
            created_by=self.submitter,
        )
        question = self.child_form.form_questions.filter(
            type=QuestionTypes.text
        ).first()
        [visit] = self.upload(
            self.write_sheet([{question.name: "0812", "parent_id": parent.id}]),
            form=self.child_form,
        )
        self.assertTrue(FormData.objects.get(pk=visit.id).is_pending)
        self.assertEqual(self.published_ids(), [])

    def test_superadmin_upload_is_published_as_before(self):
        self.make_approver("approver@acme.org", self.cawang)
        admin = SystemUser.objects.create_superuser(
            email="admin@acme.org",
            password="Secret#Pass123",
            first_name="A",
            last_name="A",
            tenant=self.tenant,
        )
        records = self.upload(user=admin)

        self.assertEqual(len(records), 2)
        self.assertFalse(FormData.objects.filter(is_pending=True).exists())
        self.assertEqual(self.published_ids(), [])
        self.assertEqual(self.approver_emails(), [])

    def test_upload_still_creates_a_batch_when_switched_off(self):
        self.tenant.simple_approval = False
        self.tenant.save()
        self.make_approver("approver@acme.org", self.cawang)
        self.upload()

        self.assertEqual(DataBatch.objects.get().batch_data_list.count(), 2)


@override_settings(USE_TZ=False)
class PublishFormDataTestCase(TestCase):
    def setUp(self):
        call_command("administration_seeder", "--test")
        call_command("form_seeder", "--test")
        form = Forms.objects.get(pk=1)
        user = SystemUser.objects.create(email="a@test.org")
        common = {
            "administration": Administration.objects.first(),
            "created_by": user,
        }
        self.registrations = [
            FormData.objects.create(name=name, form=form, **common)
            for name in ("One", "Two")
        ]
        self.monitoring = FormData.objects.create(
            name="One, visit",
            form=form.children.first(),
            parent=self.registrations[0],
            **common,
        )

    def publish(self, *data):
        """Run the task; return (file uploads, view refreshes)."""
        with (
            patch("api.v1.v1_data.models.storage.upload") as upload,
            patch("api.v1.v1_data.tasks.refresh_materialized_data") as refresh,
            override_settings(TEST_ENV=False),
            tempfile.TemporaryDirectory() as folder,
        ):
            cwd = os.getcwd()
            os.chdir(folder)
            try:
                publish_form_data([d.id for d in data])
            finally:
                os.chdir(cwd)
        return upload.call_count, refresh.call_count

    def test_writes_registrations_and_refreshes_once(self):
        self.assertEqual(self.publish(*self.registrations, self.monitoring), (2, 1))

    def test_monitoring_alone_still_refreshes(self):
        self.assertEqual(self.publish(self.monitoring), (0, 1))
