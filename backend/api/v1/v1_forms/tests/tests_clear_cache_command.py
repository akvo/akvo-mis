from django.core.cache import cache
from django.core.management import call_command
from django.test import TestCase, override_settings

from api.v1.v1_forms.constants import PUBLISHED_FORMS_CACHE


@override_settings(USE_TZ=False, TEST_ENV=True)
class ClearCacheCommandTestCase(TestCase):
    """`refresh_form_config` and seeder.sh call the `clear_cache` management
    command; it must exist (its absence raised CommandError: Unknown command
    'clear_cache' and failed the post-publish cache eviction task) and must
    evict the default cache."""

    def test_clear_cache_command_evicts_default_cache(self):
        cache.set(PUBLISHED_FORMS_CACHE, {"forms": [1, 2, 3]}, None)
        self.assertIsNotNone(cache.get(PUBLISHED_FORMS_CACHE))
        # Must not raise CommandError (the bug) and must clear the key.
        call_command("clear_cache")
        self.assertIsNone(cache.get(PUBLISHED_FORMS_CACHE))
