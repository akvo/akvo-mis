import os
import tempfile
from unittest import mock
from uuid import uuid4

from mis.settings import STORAGE_PATH
from django.core.files.base import ContentFile
from django.test import TestCase
from django.core.management import call_command
from utils import storage

from api.v1.v1_files.functions import upload_file


def generate_image(filename: str, extension: str = "jpg"):
    filename = f"{filename}.{extension}"
    f = open(filename, "a")
    f.write("This is a test file!")
    f.close()
    return filename


class ImageUploadTest(TestCase):
    def setUp(self):
        call_command("administration_seeder", "--test")
        user_payload = {"email": "admin@akvo.org", "password": "Test105*"}
        user_response = self.client.post(
            "/api/v1/login", user_payload, content_type="application/json"
        )
        self.token = user_response.json().get("token")

    def test_image_upload(self):
        filename = generate_image(filename="test", extension="png")
        response = self.client.post(
            "/api/v1/upload/images/",
            {"file": open(filename, "rb")},
            HTTP_AUTHORIZATION=f"Bearer {self.token}",
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(list(response.json()), ["message", "file"])
        uploaded_filename = response.json().get("file")
        uploaded_filename = uploaded_filename.split("/")[-1]
        self.assertTrue(
            storage.check(f"/images/{uploaded_filename}"),
            "File exists",
        )
        os.remove(f"{STORAGE_PATH}/images/{uploaded_filename}")
        os.remove(filename)

    def test_wrong_extension_upload(self):
        filename = generate_image(filename="test", extension="txt")
        response = self.client.post(
            "/api/v1/upload/images/",
            {"file": open(filename, "rb")},
            HTTP_AUTHORIZATION=f"Bearer {self.token}",
        )
        self.assertEqual(response.status_code, 400)
        self.assertEqual(
            response.json(),
            "File extension “txt” is not allowed. Allowed extensions are: jpg, png, jpeg.",  # noqa
        )
        os.remove(filename)

    def test_image_upload_rejects_svg(self):
        filename = generate_image(filename="test_svg", extension="svg")
        response = self.client.post(
            "/api/v1/upload/images/",
            {"file": open(filename, "rb")},
            HTTP_AUTHORIZATION=f"Bearer {self.token}",
        )
        self.assertEqual(response.status_code, 400)
        self.assertEqual(
            response.json(),
            "File extension “svg” is not allowed. Allowed extensions are: jpg, png, jpeg.",  # noqa
        )
        os.remove(filename)

    def test_logo_upload_success(self):
        # Test PNG logo upload
        filename = generate_image(filename="test_logo", extension="png")
        response = self.client.post(
            "/api/v1/upload/logo/",
            {"file": open(filename, "rb")},
            HTTP_AUTHORIZATION=f"Bearer {self.token}",
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(list(response.json()), ["message", "file"])
        uploaded_filename = response.json().get("file")
        self.assertIn("/logo/", uploaded_filename)
        uploaded_filename = uploaded_filename.split("/")[-1]
        self.assertTrue(
            storage.check(f"/logo/{uploaded_filename}"),
            "Logo file exists",
        )
        os.remove(f"{STORAGE_PATH}/logo/{uploaded_filename}")
        os.remove(filename)

    def test_logo_upload_rejects_svg(self):
        filename_svg = generate_image(
            filename="test_logo_svg", extension="svg"
        )
        response_svg = self.client.post(
            "/api/v1/upload/logo/",
            {"file": open(filename_svg, "rb")},
            HTTP_AUTHORIZATION=f"Bearer {self.token}",
        )
        self.assertEqual(response_svg.status_code, 400)
        self.assertEqual(
            response_svg.json(),
            "File extension “svg” is not allowed. Allowed extensions are: jpg, png, jpeg.",  # noqa
        )
        os.remove(filename_svg)

    def test_logo_upload_forbidden_for_non_superadmin(self):
        from api.v1.v1_users.models import SystemUser

        SystemUser.objects.create_user(
            email="regular@akvo.org",
            password="password",
            first_name="Regular",
            last_name="User",
            is_superuser=False,
        )
        login_res = self.client.post(
            "/api/v1/login",
            {"email": "regular@akvo.org", "password": "password"},
            content_type="application/json",
        )
        token = login_res.json().get("token")
        filename = generate_image(
            filename="test_regular_logo", extension="png"
        )
        response = self.client.post(
            "/api/v1/upload/logo/",
            {"file": open(filename, "rb")},
            HTTP_AUTHORIZATION=f"Bearer {token}",
        )
        self.assertEqual(response.status_code, 403)
        self.assertEqual(
            response.json().get("message"),
            "Only Super Admin can upload logo.",
        )
        os.remove(filename)


class UploadFileBytesTest(TestCase):
    """upload_file must store the real bytes, not an empty file.

    Regression: upload_file used to copy the staging file while its handle
    was still open, so a small buffered file (e.g. a wizard logo) was stored
    as 0 bytes. Round-trip the bytes to guard that.
    """

    def test_small_file_round_trips_its_bytes(self):
        os.makedirs("./tmp", exist_ok=True)
        payload = b"\x89PNG\r\n\x1a\n-small-logo-bytes"
        name = f"logo-{uuid4()}.png"
        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch("utils.storage.STORAGE_PATH", tmp):
                upload_file(
                    file=ContentFile(payload), filename=name, folder="logo"
                )
                with open(os.path.join(tmp, "logo", name), "rb") as fh:
                    self.assertEqual(fh.read(), payload)
