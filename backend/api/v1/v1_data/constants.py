"""Markers for seeder-generated data (SEED-001).

Anything carrying DUMMY_PREFIX is fair game for
`fake_complete_data_seeder --clean`, which hard-deletes it. Never apply
the prefix to a row a human might have authored.
"""

DUMMY_PREFIX = "DUMMY-"

# Seeded photo answers point at a real {WEBDOMAIN}/images/DUMMY-... URL (not an
# external faker URL) so the mobile app actually downloads them -- its guard
# only fetches media under the backend's own /images/ path. The seeder writes
# those files to storage from DUMMY_IMAGE_REMOTE (a real photo), falling back
# to the bundled DUMMY_IMAGE_SOURCE when there is no internet. Default: a small
# shared POOL (cheap). --unique-photos: one file per datapoint (DUMMY-dp-<id>).
# Either way every filename carries DUMMY_PREFIX, so --clean removes them. JPEG
# keeps the extension and served content-type honest (picsum returns JPEG).
DUMMY_IMAGE_REMOTE = "https://picsum.photos/800/600"
DUMMY_IMAGE_SOURCE = "./source/images/fake_photo.jpg"
DUMMY_IMAGE_POOL_SIZE = 10


def dummy_image_filename(index):
    """Filename of the index-th shared pool photo (0-based)."""
    return f"{DUMMY_PREFIX}sample-photo-{index}.jpg"


def dummy_image_filename_dp(data_id):
    """Filename of the unique-per-datapoint photo for --unique-photos."""
    return f"{DUMMY_PREFIX}dp-{data_id}.jpg"


# Seeded accounts are additionally namespaced by email so --clean can find
# them without depending on first/last name, which Faker randomises.
DUMMY_EMAIL_PREFIX = "dummy-"
DUMMY_EMAIL_DOMAIN = "@test.com"
