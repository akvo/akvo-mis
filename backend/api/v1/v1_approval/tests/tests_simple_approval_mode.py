from django.core.management import call_command
from django.test import TestCase
from django.test.utils import override_settings
from rest_framework_simplejwt.tokens import RefreshToken

from api.v1.v1_approval.constants import DataApprovalStatus
from api.v1.v1_approval.functions import uses_simple_approval
from api.v1.v1_approval.models import DataApproval, DataBatch
from api.v1.v1_data.models import FormData
from api.v1.v1_forms.models import Forms, UserForms
from api.v1.v1_mobile.models import MobileAssignment
from api.v1.v1_mobile.tests.mixins import AssignmentTokenTestHelperMixin
from api.v1.v1_profile.constants import DataAccessTypes
from api.v1.v1_profile.models import Administration, Role, UserRole
from api.v1.v1_users.models import SystemUser, Tenant


@override_settings(USE_TZ=False, TEST_ENV=True)
class UsesSimpleApprovalTestCase(TestCase):
    def setUp(self):
        call_command("form_seeder", "--test", 1)
        self.form = Forms.objects.get(pk=1)
        self.tenant = Tenant.objects.create(subdomain="acme")

    def test_off_for_a_form_without_a_workspace(self):
        self.assertIsNone(self.form.tenant)
        self.assertFalse(uses_simple_approval(self.form))

    def test_off_by_default(self):
        self.form.tenant = self.tenant
        self.assertFalse(uses_simple_approval(self.form))

    def test_on_when_the_workspace_switched_it_on(self):
        self.tenant.simple_approval = True
        self.form.tenant = self.tenant
        self.assertTrue(uses_simple_approval(self.form))


@override_settings(USE_TZ=False, TEST_ENV=True)
class SimpleApprovalSubmissionTestCase(
    TestCase, AssignmentTokenTestHelperMixin
):
    """Web and mobile submissions, and batches, with the switch on."""

    def setUp(self):
        call_command("administration_seeder", "--test")
        call_command("form_seeder", "--test")
        call_command("default_roles_seeder", "--test", 1)
        self.tenant = Tenant.objects.create(
            subdomain="acme", simple_approval=True
        )
        Administration.objects.update(tenant=self.tenant)
        Forms.objects.update(tenant=self.tenant)
        self.form = Forms.objects.get(pk=1)
        self.village = Administration.objects.get(name="Cawang")
        self.submitter = self.make_user(
            "submitter@acme.org", DataAccessTypes.submit
        )

    def make_user(self, email, access):
        user = SystemUser.objects.create(
            email=email, first_name="Test", last_name="User",
            tenant=self.tenant,
        )
        user.set_password("test")
        user.save()
        UserRole.objects.create(
            user=user,
            administration=self.village,
            role=Role.objects.filter(
                role_role_access__data_access=access
            ).first(),
        )
        UserForms.objects.create(user=user, form=self.form)
        return user

    def post(self, user, url, payload):
        return self.client.post(
            url, payload, content_type="application/json",
            HTTP_AUTHORIZATION=(
                f"Bearer {RefreshToken.for_user(user).access_token}"
            ),
        )

    def switch(self, on):
        self.tenant.simple_approval = on
        self.tenant.save()

    def submit_web(self):
        res = self.post(
            self.submitter, f"/api/v1/form-pending-data/{self.form.id}",
            {
                "data": {
                    "name": "Clinic Tobi",
                    "administration": self.village.id,
                    "geo": [6.2088, 106.8456],
                },
                "answer": [
                    {"question": 101, "value": "Jane"},
                    {"question": 102, "value": ["Male"]},
                    {"question": 103, "value": 31208200175},
                    {"question": 104, "value": 2.0},
                    {"question": 105, "value": [6.2088, 106.8456]},
                    {"question": 106, "value": ["Parent", "Children"]},
                    {"question": 107, "value": "photo.jpg"},
                    {"question": 108, "value": "2024-04-29"},
                    {"question": 109, "value": 0},
                    {"question": 114, "value": ["no"]},
                ],
            },
        )
        self.assertEqual(res.status_code, 200, res.content)
        return FormData.objects.get()

    def submit_mobile(self):
        assignment = MobileAssignment.objects.create_assignment(
            user=self.submitter, name="device", passcode="passcode1234"
        )
        assignment.administrations.add(self.village)
        assignment.forms.add(self.form)
        token = self.get_assignment_token("passcode1234")
        res = self.client.post(
            "/api/v1/device/sync",
            {
                "formId": self.form.id,
                "name": "Clinic Tobi",
                "duration": 3000,
                "submittedAt": "2021-01-01T00:00:00.000Z",
                "geo": [0, 0],
                "answers": {
                    "101": "Jane",
                    "102": ["male"],
                    "103": 31208200175,
                    "104": self.village.id,
                    "105": [0, 0],
                    "106": ["parent"],
                    "107": "https://picsum.photos/200/300",
                    "108": "2021-01-01T00:00:00.000Z",
                    "109": 0,
                    "114": ["no"],
                },
            },
            content_type="application/json",
            HTTP_AUTHORIZATION=f"Bearer {token}",
        )
        self.assertEqual(res.status_code, 200, res.content)
        return FormData.objects.get()

    def assert_waiting(self, data):
        self.assertTrue(data.is_pending)
        self.assertIsNone(data.review_status)
        self.assertFalse(DataBatch.objects.exists())

    def test_web_submission_waits_for_its_approver(self):
        self.make_user("approver@acme.org", DataAccessTypes.approve)
        self.assert_waiting(self.submit_web())

    def test_web_submission_without_approver_is_published(self):
        self.assertFalse(self.submit_web().is_pending)

    def test_mobile_submission_waits_for_its_approver(self):
        self.make_user("approver@acme.org", DataAccessTypes.approve)
        self.assert_waiting(self.submit_mobile())

    def test_mobile_submission_without_approver_is_published(self):
        self.assertFalse(self.submit_mobile().is_pending)

    def create_batch(self, data):
        return self.post(
            self.submitter, "/api/v1/batch",
            {"name": "September", "data": [data.id]},
        )

    def test_batches_cannot_be_created(self):
        self.make_user("approver@acme.org", DataAccessTypes.approve)
        data = self.submit_web()

        res = self.create_batch(data)
        self.assertEqual(res.status_code, 400)
        self.assertIn("simple approval", str(res.json()))
        self.assertFalse(DataBatch.objects.exists())

        self.switch(on=False)
        self.assertEqual(self.create_batch(data).status_code, 201)

    def test_a_batch_opened_before_switching_on_can_be_approved(self):
        approver = self.make_user(
            "approver@acme.org", DataAccessTypes.approve
        )
        self.switch(on=False)
        data = self.submit_web()
        self.assertEqual(self.create_batch(data).status_code, 201)
        self.switch(on=True)

        res = self.post(
            approver, "/api/v1/pending-data/approve",
            {
                "approval": DataApproval.objects.get(user=approver).id,
                "status": DataApprovalStatus.approved,
            },
        )
        self.assertEqual(res.status_code, 200, res.content)
        data.refresh_from_db()
        self.assertFalse(data.is_pending)
