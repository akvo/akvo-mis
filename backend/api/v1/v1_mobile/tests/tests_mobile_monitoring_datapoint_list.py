from django.test import TestCase, override_settings
from django.core.management import call_command
from django.utils import timezone
from rest_framework import status

from api.v1.v1_mobile.models import MobileAssignment
from api.v1.v1_forms.models import Forms
from api.v1.v1_forms.constants import FormStatus
from api.v1.v1_data.models import FormData
from api.v1.v1_data.functions import add_fake_answers
from api.v1.v1_profile.models import Administration
from api.v1.v1_profile.tests.mixins import ProfileTestHelperMixin


@override_settings(USE_TZ=False)
class MobileMonitoringDatapointListTestCase(
    TestCase, ProfileTestHelperMixin
):
    """
    Full ("naked") monitoring sync download endpoint (APP-631, Task 1).

    GET /api/v1/device/monitoring-datapoint-list/<form_id> serves every
    completed monitoring (child-form) datapoint in the assignment's scope,
    answers inline, with NO sync cursor (a full per-form re-pull).
    """

    def setUp(self):
        call_command("administration_seeder", "--test")
        call_command("form_seeder", "--test")
        call_command("default_roles_seeder", "--test", 1)

        self.registration_form = (
            Forms.objects.filter(
                parent__isnull=True,
                status=FormStatus.published,
                children__isnull=False,
            )
            .distinct()
            .first()
        )
        self.monitoring_form = Forms.objects.filter(
            parent=self.registration_form,
            status=FormStatus.published,
        ).first()

        self.administration = Administration.objects.filter(
            parent__isnull=True
        ).first()
        self.adm_child = self.administration.parent_administration.first()

        self.user = self.create_user(
            email="enum@test.org",
            role_level=self.IS_ADMIN,
            administration=self.administration,
        )
        self.user.user_form.create(form=self.registration_form)
        self.user.user_form.create(form=self.monitoring_form)

        self.passcode = "monitorpass"
        self.assignment = MobileAssignment.objects.create_assignment(
            user=self.user, name="test", passcode=self.passcode
        )
        self.assignment.administrations.add(
            *self.administration.parent_administration.all()
        )
        self.assignment.forms.add(
            self.registration_form, self.monitoring_form
        )

        self.uuid = "plot-uuid-0001"
        self.registration = FormData.objects.create(
            name="Plot A",
            geo=None,
            form=self.registration_form,
            administration=self.adm_child,
            created_by=self.user,
            uuid=self.uuid,
        )
        add_fake_answers(self.registration)

        # Two monitoring rounds for the same plot; both share the family
        # uuid and the stable monitoring form_id (design: full history).
        self.round1 = self._make_monitoring(name="Round 1")
        self.round2 = self._make_monitoring(name="Round 2")

    def _make_monitoring(self, name, administration=None, is_pending=False):
        child = FormData.objects.create(
            name=name,
            geo=None,
            form=self.monitoring_form,
            administration=administration or self.adm_child,
            created_by=self.user,
            uuid=self.uuid,
            parent=self.registration,
            is_pending=is_pending,
        )
        add_fake_answers(child)
        return child

    def _token(self):
        res = self.client.post(
            "/api/v1/device/auth",
            {"code": self.passcode},
            content_type="application/json",
        )
        self.assertEqual(res.status_code, status.HTTP_200_OK)
        return res.data["syncToken"]

    def _get(self, form_id, token):
        return self.client.get(
            f"/api/v1/device/monitoring-datapoint-list/{form_id}",
            follow=True,
            content_type="application/json",
            **{"HTTP_AUTHORIZATION": f"Bearer {token}"},
        )

    def test_returns_full_history_with_inline_answers(self):
        token = self._token()
        res = self._get(self.monitoring_form.id, token)
        self.assertEqual(res.status_code, status.HTTP_200_OK)
        data = res.json()
        # Both rounds come back (full history, not latest-only).
        self.assertEqual(data["total"], 2)
        ids = {row["id"] for row in data["data"]}
        self.assertEqual(ids, {self.round1.id, self.round2.id})
        row = data["data"][0]
        self.assertEqual(
            list(row),
            [
                "id",
                "uuid",
                "form_id",
                "name",
                "administration_id",
                "last_updated",
                "answers",
            ],
        )
        self.assertEqual(row["uuid"], self.uuid)
        self.assertEqual(row["form_id"], self.monitoring_form.id)
        # Answers are inline and non-empty (no url to follow).
        self.assertNotIn("url", row)
        self.assertTrue(row["answers"])

    def test_answers_match_to_key(self):
        token = self._token()
        res = self._get(self.monitoring_form.id, token)
        rows = {row["id"]: row for row in res.json()["data"]}

        expected = {}
        for a in self.round1.data_answer.order_by(
            "question__question_group__order", "question__order"
        ).all():
            expected.update(a.to_key)
        # JSON stringifies the integer question-id keys; compare as strings.
        expected = {str(k): v for k, v in expected.items()}
        self.assertEqual(rows[self.round1.id]["answers"], expected)

    def test_cursor_is_ignored_full_set_always(self):
        token = self._token()
        # Push the shared cursor to "now" (as registration sync does at its
        # end). A delta would then return nothing; this endpoint must not.
        self.assignment.refresh_from_db()
        self.assignment.last_synced_at = timezone.now()
        self.assignment.save()
        res = self._get(self.monitoring_form.id, token)
        self.assertEqual(res.status_code, status.HTTP_200_OK)
        self.assertEqual(res.json()["total"], 2)

    def test_keyset_pagination_is_deletion_safe(self):
        # 11 more rounds -> 13 completed monitoring rows for this plot/form,
        # enough to span two pages at the default page_size of 10.
        extra = [
            self._make_monitoring(name=f"Round {i}") for i in range(3, 14)
        ]
        all_ids = {
            self.round1.id, self.round2.id, *[e.id for e in extra]
        }
        self.assertEqual(len(all_ids), 13)

        token = self._token()
        res1 = self._get(self.monitoring_form.id, token)
        body1 = res1.json()
        self.assertEqual(body1["total"], 13)
        page1_ids = [row["id"] for row in body1["data"]]
        self.assertEqual(len(page1_ids), 10)
        next_cursor = body1["next"]
        self.assertIsNotNone(next_cursor)

        # A row already returned on page 1 is deleted between requests. Offset
        # paging would shift the window and skip a page-2 row; keyset must not.
        FormData.objects.get(id=page1_ids[0]).delete()  # soft delete

        res2 = self.client.get(
            "/api/v1/device/monitoring-datapoint-list/"
            f"{self.monitoring_form.id}?last_id={next_cursor}",
            follow=True,
            content_type="application/json",
            **{"HTTP_AUTHORIZATION": f"Bearer {token}"},
        )
        body2 = res2.json()
        page2_ids = [row["id"] for row in body2["data"]]
        # Page 2 is exactly the surviving rows with id < cursor: the mid-pull
        # deletion did not shift it, so no row is skipped. next is null (last).
        self.assertEqual(
            set(page2_ids), {i for i in all_ids if i < next_cursor}
        )
        self.assertIsNone(body2["next"])
        # Union of both pages covers every row (the deleted one was still seen
        # on page 1), so a mark-and-sweep would not drop valid history.
        self.assertEqual(set(page1_ids) | set(page2_ids), all_ids)

    def test_pending_excluded(self):
        self._make_monitoring(name="Round 3 pending", is_pending=True)
        token = self._token()
        res = self._get(self.monitoring_form.id, token)
        # The pending round is not served; only the two completed ones.
        self.assertEqual(res.json()["total"], 2)

    def test_registration_form_id_is_404(self):
        token = self._token()
        res = self._get(self.registration_form.id, token)
        self.assertEqual(res.status_code, status.HTTP_404_NOT_FOUND)

    def test_unassigned_monitoring_form_is_404(self):
        # A published monitoring form that exists but is not in the
        # assignment must 404.
        other = (
            Forms.objects.filter(
                parent__isnull=False,
                status=FormStatus.published,
            )
            .exclude(id=self.monitoring_form.id)
            .first()
        )
        if other is None:
            self.skipTest("Seed has only one monitoring form")
        token = self._token()
        res = self._get(other.id, token)
        self.assertEqual(res.status_code, status.HTTP_404_NOT_FOUND)

    def test_out_of_scope_administration_excluded(self):
        # Narrow the assignment to a single administration subtree, then put
        # a monitoring round in a sibling subtree: it must not be served
        # (same admin scope the registration download applies).
        self.assignment.administrations.clear()
        self.assignment.administrations.add(self.adm_child)

        sibling = self.administration.parent_administration.exclude(
            id=self.adm_child.id
        ).first()
        if sibling is None:
            self.skipTest("Seed has only one child administration")
        elsewhere = self._make_monitoring(
            name="Elsewhere", administration=sibling
        )

        token = self._token()
        res = self._get(self.monitoring_form.id, token)
        ids = {row["id"] for row in res.json()["data"]}
        admins = list(
            self.assignment.administrations.values_list("id", flat=True)
        )
        self.assertEqual(
            ids,
            {self.round1.id, self.round2.id},
            msg=(
                f"adm_child={self.adm_child.id}/{self.adm_child.path!r} "
                f"sibling={sibling.id}/{sibling.path!r} "
                f"elsewhere_dp={elsewhere.id} admins={admins} "
                f"returned={ids}"
            ),
        )
