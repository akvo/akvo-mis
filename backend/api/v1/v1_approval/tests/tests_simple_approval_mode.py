from django.core.management import call_command
from django.test import TestCase
from django.test.utils import override_settings

from api.v1.v1_approval.functions import uses_simple_approval
from api.v1.v1_forms.models import Forms
from api.v1.v1_users.models import Tenant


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
