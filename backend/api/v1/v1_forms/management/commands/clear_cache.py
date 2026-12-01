from django.core.cache import cache
from django.core.management.base import BaseCommand


class Command(BaseCommand):
    help = (
        "Clear the default Django cache. Used after a form is published "
        "(api.v1.v1_forms.tasks.refresh_form_config) and during seeding to "
        "evict the cached published-forms payload and per-form webform-* "
        "entries so the next fetch returns fresh data. The `embed` and "
        "throttle cache aliases are intentionally left untouched."
    )

    def handle(self, *args, **options):
        cache.clear()
        self.stdout.write(self.style.SUCCESS("Cache cleared"))
