"""Materialise the photos referenced by seeded image answers (SEED-001).

set_answer_data only writes the URL; this downloads the actual file into
backend storage so the URL resolves and both the web app and the mobile app
(which downloads it for offline use) can load it. Resumable and idempotent: it
skips files already on disk, so an interrupted run just continues. Every file
carries DUMMY_PREFIX, so fake_complete_data_seeder --clean removes them.
"""

import os
from concurrent.futures import ThreadPoolExecutor

import requests

from api.v1.v1_data.constants import (
    DUMMY_IMAGE_REMOTE,
    DUMMY_IMAGE_SOURCE,
    DUMMY_PREFIX,
)
from api.v1.v1_data.models import Answers
from api.v1.v1_forms.constants import QuestionTypes
from utils import storage

# A few parallel downloads, not a flood: the --unique-photos run can need one
# fetch per datapoint, so sequential would crawl.
DOWNLOAD_WORKERS = 8


def _materialize_one(filename):
    """Put one dummy photo in storage if absent: a real DUMMY_IMAGE_REMOTE
    photo, or the bundled fallback when the fetch fails (no internet)."""
    if storage.check(f"images/{filename}"):
        return
    source = DUMMY_IMAGE_SOURCE
    tmp = f"./tmp/{filename}"
    downloaded = False
    try:
        resp = requests.get(DUMMY_IMAGE_REMOTE, timeout=15)
        resp.raise_for_status()
        os.makedirs("./tmp", exist_ok=True)
        with open(tmp, "wb") as fh:
            fh.write(resp.content)
        source = tmp
        downloaded = True
    except requests.RequestException:
        source = DUMMY_IMAGE_SOURCE
    try:
        storage.upload(source, folder="images", filename=filename)
    finally:
        # storage.upload copies; the temp download is dead weight once stored.
        # Leaving it behind piled up copies that --clean never touched and
        # could exhaust disk over a long stress run.
        if downloaded:
            try:
                os.remove(tmp)
            except OSError:
                pass


def materialize_dummy_images(tenant=None):
    """Download every not-yet-stored photo referenced by seeded image answers.

    Scoped to one tenant when given. Returns the number of files written.
    """
    qs = Answers.objects.filter(
        question__type=QuestionTypes.image,
        data__name__startswith=DUMMY_PREFIX,
        name__contains=f"/images/{DUMMY_PREFIX}",
    )
    if tenant is not None:
        qs = qs.filter(data__form__tenant=tenant)
    filenames = {
        value.split("/images/")[-1]
        for value in qs.values_list("name", flat=True)
        if value
    }
    missing = [f for f in filenames if not storage.check(f"images/{f}")]
    if not missing:
        return 0
    with ThreadPoolExecutor(max_workers=DOWNLOAD_WORKERS) as pool:
        list(pool.map(_materialize_one, missing))
    return len(missing)
