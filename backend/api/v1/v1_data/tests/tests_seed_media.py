"""Tests for seed_media (SEED-001): materialising dummy photos into storage.

No network and no real files: requests and utils.storage are mocked, so the
offline fallback and the "already stored" skip are exercised without touching
the disk or the internet. The queryset-scoping tests build their own minimal
dummy image answers so they do not depend on which seeded form happens to carry
an image question.
"""

from unittest.mock import patch, MagicMock, mock_open

import requests
from django.test import TestCase
from django.test.utils import override_settings

from api.v1.v1_data.constants import DUMMY_IMAGE_SOURCE, DUMMY_PREFIX
from api.v1.v1_data.models import Answers, FormData
from api.v1.v1_data.seed_media import (
    _materialize_one,
    materialize_dummy_images,
)
from api.v1.v1_forms.constants import QuestionTypes
from api.v1.v1_forms.models import Forms, QuestionGroup, Questions
from api.v1.v1_profile.models import Administration, Levels
from api.v1.v1_users.models import SystemUser, Tenant

SEED_MEDIA = "api.v1.v1_data.seed_media"


@override_settings(USE_TZ=False, TEST_ENV=True)
class MaterializeOneTestCase(TestCase):
    """_materialize_one: skip / download / offline fallback."""

    def test_skips_when_already_in_storage(self):
        with (
            patch(f"{SEED_MEDIA}.storage") as storage,
            patch(f"{SEED_MEDIA}.requests") as req,
        ):
            storage.check.return_value = True
            _materialize_one(f"{DUMMY_PREFIX}x.jpg")
            req.get.assert_not_called()
            storage.upload.assert_not_called()

    def test_downloads_remote_then_uploads_the_temp_file(self):
        resp = MagicMock(content=b"\xff\xd8\xff\xe0JPEG")
        with (
            patch(f"{SEED_MEDIA}.storage") as storage,
            patch(f"{SEED_MEDIA}.requests") as req,
            patch(f"{SEED_MEDIA}.os.makedirs"),
            patch(f"{SEED_MEDIA}.os.remove") as remove,
            patch("builtins.open", mock_open()) as mopen,
        ):
            storage.check.return_value = False
            req.get.return_value = resp
            req.RequestException = requests.RequestException

            _materialize_one(f"{DUMMY_PREFIX}x.jpg")

            resp.raise_for_status.assert_called_once()
            mopen().write.assert_called_once_with(b"\xff\xd8\xff\xe0JPEG")
            storage.upload.assert_called_once_with(
                f"./tmp/{DUMMY_PREFIX}x.jpg",
                folder="images",
                filename=f"{DUMMY_PREFIX}x.jpg",
            )
            # The temp download is removed after upload so it does not pile up.
            remove.assert_called_once_with(f"./tmp/{DUMMY_PREFIX}x.jpg")

    def test_falls_back_to_bundled_source_when_offline(self):
        with (
            patch(f"{SEED_MEDIA}.storage") as storage,
            patch(f"{SEED_MEDIA}.requests") as req,
            patch(f"{SEED_MEDIA}.os.remove") as remove,
        ):
            storage.check.return_value = False
            req.RequestException = requests.RequestException
            req.get.side_effect = requests.RequestException("no internet")

            _materialize_one(f"{DUMMY_PREFIX}x.jpg")

            req.get.assert_called_once()
            storage.upload.assert_called_once_with(
                DUMMY_IMAGE_SOURCE,
                folder="images",
                filename=f"{DUMMY_PREFIX}x.jpg",
            )
            # Nothing downloaded, so the bundled source must not be deleted.
            remove.assert_not_called()


@override_settings(USE_TZ=False, TEST_ENV=True)
class MaterializeDummyImagesTestCase(TestCase):
    """materialize_dummy_images: scoping, missing-count, tenant filter."""

    def setUp(self):
        super().setUp()
        self.user = SystemUser.objects.create_user(
            email="seed-media@test.org",
            first_name="Seed",
            last_name="Media",
            password="testpass123",
        )
        self.adm = Administration.objects.first()
        if self.adm is None:
            level = Levels.objects.first() or Levels.objects.create(
                name="National", level=0
            )
            self.adm = Administration.objects.create(name="Root", level=level)
        self.form = Forms.objects.create(name="Dummy Media Form")
        qg = QuestionGroup.objects.create(form=self.form, name="g")
        self.img_q = Questions.objects.create(
            form=self.form,
            question_group=qg,
            label="Photo",
            name="photo",
            type=QuestionTypes.image,
        )
        self.txt_q = Questions.objects.create(
            form=self.form,
            question_group=qg,
            label="Txt",
            name="txt",
            type=QuestionTypes.text,
        )
        # A DUMMY datapoint with two dummy image answers — the only rows that
        # should be materialised.
        dummy = FormData.objects.create(
            name=f"{DUMMY_PREFIX}dp-1",
            form=self.form,
            administration=self.adm,
            created_by=self.user,
        )
        for suffix in ("a", "b"):
            Answers.objects.create(
                data=dummy,
                question=self.img_q,
                name=f"http://x/images/{DUMMY_PREFIX}{suffix}.jpg",
                created_by=self.user,
            )
        # Negatives: a dummy image URL under a NON-dummy datapoint (excluded by
        # data__name), and a non-image answer on the dummy datapoint (excluded
        # by question type).
        real = FormData.objects.create(
            name="Real Household",
            form=self.form,
            administration=self.adm,
            created_by=self.user,
        )
        Answers.objects.create(
            data=real,
            question=self.img_q,
            name=f"http://x/images/{DUMMY_PREFIX}c.jpg",
            created_by=self.user,
        )
        Answers.objects.create(
            data=dummy,
            question=self.txt_q,
            name=f"http://x/images/{DUMMY_PREFIX}d.jpg",
            created_by=self.user,
        )

    def test_schedules_only_the_missing_dummy_image_files(self):
        with (
            patch(f"{SEED_MEDIA}._materialize_one") as one,
            patch(f"{SEED_MEDIA}.storage") as storage,
        ):
            storage.check.return_value = False  # nothing on disk yet

            written = materialize_dummy_images()

            self.assertEqual(written, 2)
            scheduled = {c.args[0] for c in one.call_args_list}
            self.assertEqual(
                scheduled, {f"{DUMMY_PREFIX}a.jpg", f"{DUMMY_PREFIX}b.jpg"}
            )

    def test_returns_zero_when_all_already_stored(self):
        with (
            patch(f"{SEED_MEDIA}._materialize_one") as one,
            patch(f"{SEED_MEDIA}.storage") as storage,
        ):
            storage.check.return_value = True  # every file already present

            written = materialize_dummy_images()

            self.assertEqual(written, 0)
            one.assert_not_called()

    def test_tenant_scope_excludes_other_tenants(self):
        other = Tenant.objects.create(subdomain="other")
        with (
            patch(f"{SEED_MEDIA}._materialize_one") as one,
            patch(f"{SEED_MEDIA}.storage") as storage,
        ):
            storage.check.return_value = False

            written = materialize_dummy_images(tenant=other)

            self.assertEqual(written, 0)
            one.assert_not_called()
