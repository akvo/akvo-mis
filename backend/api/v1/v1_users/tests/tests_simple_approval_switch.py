from django.test.utils import override_settings

from api.v1.v1_approval.constants import DataApprovalStatus
from api.v1.v1_data.models import FormData
from api.v1.v1_users.models import SystemUser
from utils.tenant_test_case import TenantIsolationTestCase

URL = "/api/v1/tenant/simple-approval"


@override_settings(USE_TZ=False, TEST_ENV=True)
class SimpleApprovalSwitchTestCase(TenantIsolationTestCase):
    def switch(self, user, payload):
        return self.client.put(
            URL, payload, content_type="application/json", **self.auth(user)
        )

    def turn_on(self, side):
        side["tenant"].simple_approval = True
        side["tenant"].save()

    def is_on(self, side):
        side["tenant"].refresh_from_db()
        return side["tenant"].simple_approval

    def make_rejected(self, side, **overrides):
        return FormData.objects.create(
            **{
                "name": "Clinic Tobi",
                "form": side["form"],
                "administration": side["child"],
                "created_by": side["user"],
                "is_pending": True,
                "review_status": DataApprovalStatus.rejected,
                **overrides,
            }
        )

    def test_superadmin_turns_it_on_for_their_workspace_only(self):
        res = self.switch(self.a["user"], {"simple_approval": True})
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.json(), {"simple_approval": True})
        self.assertTrue(self.is_on(self.a))
        self.assertFalse(self.is_on(self.b))

    def test_superadmin_turns_it_off(self):
        self.turn_on(self.a)
        res = self.switch(self.a["user"], {"simple_approval": False})
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.json(), {"simple_approval": False})
        self.assertFalse(self.is_on(self.a))

    def test_other_users_may_not_change_it(self):
        user = SystemUser.objects.create_user(
            email="member@acme.org",
            password="Secret#Pass123",
            first_name="M",
            last_name="M",
            tenant=self.a["tenant"],
        )
        res = self.switch(user, {"simple_approval": True})
        self.assertEqual(res.status_code, 403)
        self.assertFalse(self.is_on(self.a))

    def test_user_without_a_workspace_is_refused(self):
        user = SystemUser.objects.create_superuser(
            email="root@akvo.org",
            password="Secret#Pass123",
            first_name="R",
            last_name="R",
        )
        res = self.switch(user, {"simple_approval": True})
        self.assertEqual(res.status_code, 400)

    def test_missing_value_does_not_turn_it_off(self):
        self.turn_on(self.a)
        res = self.switch(self.a["user"], {})
        self.assertEqual(res.status_code, 400)
        self.assertTrue(self.is_on(self.a))

    def test_rejected_items_block_turning_it_off(self):
        self.turn_on(self.a)
        self.make_rejected(self.a)
        res = self.switch(self.a["user"], {"simple_approval": False})
        self.assertEqual(res.status_code, 400)
        self.assertEqual(res.json()["rejected"], 1)
        self.assertIn("message", res.json())
        self.assertTrue(self.is_on(self.a))

    def test_rejected_items_elsewhere_do_not_block_it(self):
        self.turn_on(self.a)
        self.make_rejected(self.b)
        res = self.switch(self.a["user"], {"simple_approval": False})
        self.assertEqual(res.status_code, 200)
        self.assertFalse(self.is_on(self.a))

    def test_waiting_items_do_not_block_it(self):
        self.turn_on(self.a)
        self.make_rejected(self.a, review_status=None)
        res = self.switch(self.a["user"], {"simple_approval": False})
        self.assertEqual(res.status_code, 200)

    def test_profile_reports_the_switch(self):
        def profile():
            return self.client.get(
                "/api/v1/profile", **self.auth(self.a["user"])
            ).json()["simple_approval"]

        self.assertFalse(profile())
        self.turn_on(self.a)
        self.assertTrue(profile())
