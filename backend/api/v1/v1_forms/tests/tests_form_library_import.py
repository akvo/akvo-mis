import json
from unittest.mock import patch

from django.core.files.uploadedfile import SimpleUploadedFile
from django.core.management import call_command
from django.test import SimpleTestCase, TestCase
from django.test.utils import override_settings

from api.v1.v1_forms.services.xlsform_import import (
    _parse_form_id,
    build_form_payload,
)

from api.v1.v1_forms.constants import FormStatus, FormTypes
from api.v1.v1_forms.functions import (
    normalize_form_definition,
    import_form_definition,
)
from api.v1.v1_forms.models import Forms
from api.v1.v1_forms.tasks import _tag_template_if_requested
from api.v1.v1_jobs.models import Jobs
from api.v1.v1_users.models import SystemUser


def _login(client, email="admin@akvo.org", password="Test105*"):
    res = client.post(
        "/api/v1/login",
        {"email": email, "password": password},
        content_type="application/json",
    )
    return {"HTTP_AUTHORIZATION": f"Bearer {res.json().get('token')}"}


def _payload(name="Library Import", form_id=777001, type_=1):
    return {
        "metadata": {"format_version": 1},
        "id": form_id,
        "name": name,
        "type": type_,
        "question_group": [
            {
                "id": 777100,
                "name": "main_group",
                "label": "Main",
                "order": 1,
                "question": [
                    {
                        "id": 777200,
                        "name": "full_name",
                        "label": "Full Name",
                        "type": "input",
                        "order": 1,
                        "questionGroupId": 777100,
                        "required": True,
                        "meta": True,
                        "dependency": None,
                        "displayOnly": False,
                        "option": [],
                    }
                ],
            }
        ],
    }


@override_settings(USE_TZ=False, TEST_ENV=True)
class FormLibraryImportTestCase(TestCase):
    """FB-019: importing a form file as a Library template (curator-only)."""

    def setUp(self):
        call_command("administration_seeder", "--test")
        call_command("fake_organisation_seeder", "--repeat", 3)
        call_command("default_roles_seeder", "--test")
        call_command("form_seeder", "--test")

        self.admin = SystemUser.objects.filter(email="admin@akvo.org").first()
        self.header = _login(self.client)

        curator = SystemUser.objects.create_user(
            email="curator@akvo.org", password="Test105*"
        )
        curator.is_platform_admin = True
        curator.save()
        self.curator = curator
        self.curator_header = _login(self.client, "curator@akvo.org")

    def _upload(self, payload):
        return SimpleUploadedFile(
            "form.json",
            json.dumps(payload).encode("utf-8"),
            content_type="application/json",
        )

    # ── endpoint gate ────────────────────────────────────────────────

    def test_as_template_rejected_for_non_curator(self):
        res = self.client.post(
            "/api/v1/manage/forms/import",
            {"file": self._upload(_payload()), "as_template": "true"},
            **self.header,
        )
        self.assertEqual(res.status_code, 403)

    def test_xlsform_as_template_rejected_for_non_curator(self):
        # Reaches the in-body gate before any parse; a dummy .xlsx is fine.
        dummy = SimpleUploadedFile(
            "form.xlsx", b"PK\x03\x04dummy", content_type="application/x-xlsx"
        )
        res = self.client.post(
            "/api/v1/manage/forms/import/xlsform",
            {
                "file": dummy,
                "form_type": "registration",
                "as_template": "true",
            },
            **self.header,
        )
        self.assertEqual(res.status_code, 403)

    @patch("api.v1.v1_forms.views.storage.upload")
    @patch("api.v1.v1_forms.views.async_task", return_value="task-abc")
    def test_curator_import_flags_job_create_or_update(
        self, _mock_async, _mock_upload
    ):
        res = self.client.post(
            "/api/v1/manage/forms/import",
            {"file": self._upload(_payload()), "as_template": "true"},
            **self.curator_header,
        )
        self.assertEqual(res.status_code, 200)
        job = Jobs.objects.get(id=res.json()["job_id"])
        # id-lock: the template import keeps create_or_update so the file id
        # is preserved / the matching template updated on re-import.
        self.assertEqual(job.info["mode"], "create_or_update")
        self.assertTrue(job.info["as_template"])

    # ── tagging behaviour (what the job does) ────────────────────────

    def test_curator_import_tagged_tenantless_draft_template(self):
        norm = normalize_form_definition(_payload(form_id=777010))
        form, action = import_form_definition(
            norm, self.curator, mode="create_or_update"
        )
        _tag_template_if_requested(form, {"as_template": True})
        form.refresh_from_db()
        self.assertEqual(action, "created")
        self.assertEqual(form.id, 777010)  # id-lock: file id preserved
        self.assertIsNone(form.tenant)
        self.assertEqual(form.status, FormStatus.draft)
        self.assertTrue(form.meta.get("template"))

    def test_reimport_updates_same_template_no_duplicate(self):
        norm = normalize_form_definition(_payload(form_id=777011))
        form1, _ = import_form_definition(
            norm, self.curator, mode="create_or_update"
        )
        _tag_template_if_requested(form1, {"as_template": True})
        # Re-import the same file id → update in place, not a new template.
        norm2 = normalize_form_definition(
            _payload(name="Library Import v2", form_id=777011)
        )
        form2, action = import_form_definition(
            norm2, self.curator, mode="create_or_update"
        )
        _tag_template_if_requested(form2, {"as_template": True})
        self.assertEqual(action, "updated")
        self.assertEqual(form2.id, 777011)
        self.assertEqual(Forms.objects.filter(id=777011).count(), 1)
        form2.refresh_from_db()
        self.assertTrue(form2.meta.get("template"))

    def test_monitoring_child_import_is_not_tagged(self):
        parent = Forms.objects.create(
            name="Parent Template",
            type=FormTypes.registration,
            status=FormStatus.published,
            tenant=None,
            meta={"template": True},
        )
        mon = _payload(name="Child", form_id=777020, type_=2)
        mon["parent"] = {"id": parent.id, "name": parent.name}
        norm = normalize_form_definition(mon)
        form, _ = import_form_definition(
            norm, self.curator, mode="create_or_update", parent_id=parent.id
        )
        _tag_template_if_requested(form, {"as_template": True})
        form.refresh_from_db()
        self.assertEqual(form.parent_id, parent.id)
        self.assertFalse(bool(form.meta) and form.meta.get("template"))

    def test_no_flag_leaves_meta_untouched(self):
        norm = normalize_form_definition(_payload(form_id=777030))
        form, _ = import_form_definition(
            norm, self.curator, mode="create_or_update"
        )
        _tag_template_if_requested(form, {"as_template": False})
        form.refresh_from_db()
        self.assertFalse(bool(form.meta) and form.meta.get("template"))


class XlsformFormIdTestCase(SimpleTestCase):
    """FB-019: XLSForm settings form_id recovery drives id-lock parity."""

    def test_parse_form_id_variants(self):
        self.assertEqual(_parse_form_id("form_1796999000001"), 1796999000001)
        self.assertEqual(_parse_form_id("12345"), 12345)
        self.assertIsNone(_parse_form_id("xlsform_all_types_test"))
        self.assertIsNone(_parse_form_id(None))
        self.assertIsNone(_parse_form_id(""))

    def test_build_form_payload_carries_form_id(self):
        # The payload is fed through normalize_form_definition(), which reads
        # the pk from raw["id"] — so that is the key build_form_payload must
        # set for the id to survive to import_form_definition.
        parsed = {"form_name": "X", "form_id": 999, "question_groups": []}
        self.assertEqual(build_form_payload(parsed)["id"], 999)
        norm = normalize_form_definition(build_form_payload(parsed))
        self.assertEqual(norm["form_id"], 999)
        # absent/None → create a fresh form
        norm_none = normalize_form_definition(
            build_form_payload({"form_name": "Y"})
        )
        self.assertIsNone(norm_none["form_id"])
