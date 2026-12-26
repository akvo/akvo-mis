from django.db import connection
from django.test.utils import CaptureQueriesContext
from django.utils import timezone

from api.v1.v1_approval.constants import DataApprovalStatus
from api.v1.v1_approval.models import DataBatch, DataBatchList
from api.v1.v1_approval.tests.simple_approval_base import (
    SimpleApprovalTestCase,
)
from api.v1.v1_forms.models import UserForms
from api.v1.v1_profile.constants import DataAccessTypes

URL = "/api/v1/pending-review"


class PendingReviewListTestCase(SimpleApprovalTestCase):
    def names(self, user, **params):
        res = self.get(user, URL, **params)
        self.assertEqual(res.status_code, 200, res.content)
        return {d["name"] for d in res.json()["data"]}

    def test_shape(self):
        data = self.make_data()
        res = self.get(self.approver, URL).json()

        self.assertEqual(
            {k: res[k] for k in ("current", "total", "total_page")},
            {"current": 1, "total": 1, "total_page": 1},
        )
        row = res["data"][0]
        self.assertTrue(row.pop("created"))
        self.assertEqual(
            row,
            {
                "id": data.id,
                "uuid": str(data.uuid),
                "name": "Clinic Tobi",
                "form": {"id": self.a["form"].id, "name": "acme-form"},
                "administration": "acme-v",
                "created_by": self.submitter.get_full_name(),
                "review_status": None,
                "reviewed_by": None,
                "reviewed_at": None,
                "parent": None,
                "edit_of": None,
                "version": "",
            },
        )

    # ---- who sees what ---------------------------------------------------

    def test_approver_sees_their_area_and_below(self):
        self.make_data("district", administration=self.a["child"])
        self.make_data("village", administration=self.a["village"])
        self.make_data("above", administration=self.a["root"])
        self.make_data("beside", administration=self.a["other_district"])
        self.assertEqual(self.names(self.approver), {"district", "village"})

    def test_other_roles_do_not_widen_the_area(self):
        # Submitting for the whole country is not approving for it.
        self.give_role(
            self.approver, DataAccessTypes.submit, self.a["root"]
        )
        self.make_data("village")
        self.make_data("beside", administration=self.a["other_district"])
        self.assertEqual(self.names(self.approver), {"village"})

    def test_two_roles_on_one_area_list_an_item_once(self):
        self.give_role(
            self.approver, DataAccessTypes.approve, self.a["root"]
        )
        UserForms.objects.create(
            user=self.approver, form=self.a["monitoring"]
        )
        self.make_data()
        self.assertEqual(self.get(self.approver, URL).json()["total"], 1)

    def test_user_who_cannot_approve_is_refused(self):
        self.assertEqual(self.get(self.submitter, URL).status_code, 403)

    def test_approver_of_another_form_sees_nothing(self):
        user = self.make_member(
            "other@acme.org", DataAccessTypes.approve, self.a["root"],
            form=False,
        )
        self.make_data()
        self.assertEqual(self.names(user), set())

    def test_monitoring_data_is_reached_through_the_parent_form(self):
        parent = self.make_data("Clinic", is_pending=False)
        self.make_data("Visit", form=self.a["monitoring"], parent=parent)
        self.assertEqual(self.names(self.approver), {"Visit"})

    def test_superadmin_sees_their_whole_workspace_only(self):
        self.make_data("ours", administration=self.a["root"])
        self.make_data("theirs", side=self.b)
        self.assertEqual(self.names(self.a["user"]), {"ours"})

    def test_data_of_a_removed_form_stays_in_the_queue(self):
        # Otherwise its rejected items could never be settled, and would
        # block switching simple approval off for good.
        self.make_data()
        self.a["form"].delete()
        self.assertEqual(self.names(self.approver), {"Clinic Tobi"})

    # ---- what is in the queue --------------------------------------------

    def test_published_batched_and_deleted_data_is_left_out(self):
        self.make_data("waiting")
        self.make_data("published", is_pending=False)
        self.make_data("deleted", deleted_at=timezone.now())
        batch = DataBatch.objects.create(
            name="old", form=self.a["form"], user=self.submitter,
            administration=self.a["village"],
        )
        DataBatchList.objects.create(
            batch=batch, data=self.make_data("batched")
        )
        self.assertEqual(self.names(self.approver), {"waiting"})

    def test_status_filter(self):
        self.make_data("waiting")
        self.make_data(
            "rejected",
            review_status=DataApprovalStatus.rejected,
            reviewed_by=self.approver,
            reviewed_at=timezone.now(),
        )
        self.assertEqual(self.names(self.approver), {"waiting"})
        self.assertEqual(
            self.names(self.approver, status="pending"), {"waiting"}
        )
        self.assertEqual(
            self.names(self.approver, status="rejected"), {"rejected"}
        )
        row = self.get(self.approver, URL, status="rejected").json()["data"][0]
        self.assertEqual(row["review_status"], DataApprovalStatus.rejected)
        self.assertEqual(row["reviewed_by"], self.approver.get_full_name())
        self.assertTrue(row["reviewed_at"])

    def test_unknown_status_is_refused(self):
        res = self.get(self.approver, URL, status="approved")
        self.assertEqual(res.status_code, 400)

    def test_form_filter_includes_its_monitoring_data(self):
        parent = self.make_data("Clinic")
        self.make_data("Visit", form=self.a["monitoring"], parent=parent)
        self.assertEqual(
            self.names(self.approver, form=self.a["form"].id),
            {"Clinic", "Visit"},
        )
        self.assertEqual(
            self.names(self.approver, form=self.a["monitoring"].id),
            {"Visit"},
        )

    def test_administration_filter_includes_areas_below(self):
        self.make_data("village")
        self.make_data("beside", administration=self.a["other_district"])
        admin = self.a["user"]
        self.assertEqual(
            self.names(admin, administration=self.a["child"].id), {"village"}
        )
        self.assertEqual(
            self.names(admin, administration=self.a["root"].id),
            {"village", "beside"},
        )

    def test_search_matches_the_submission_or_its_parent(self):
        parent = self.make_data("Clinic Tobi")
        self.make_data("Visit", form=self.a["monitoring"], parent=parent)
        self.make_data("School")
        self.assertEqual(
            self.names(self.approver, search="tobi"),
            {"Clinic Tobi", "Visit"},
        )

    def test_paging(self):
        for i in range(11):
            self.make_data(f"d{i}")
        res = self.get(self.approver, URL, page=2).json()
        self.assertEqual(
            (res["current"], res["total"], res["total_page"]), (2, 11, 2)
        )
        self.assertEqual(len(res["data"]), 1)

    def test_query_count_does_not_grow_with_the_queue(self):
        def queries():
            with CaptureQueriesContext(connection) as ctx:
                self.get(self.approver, URL)
            return len(ctx)

        parent = self.make_data("p", is_pending=False)
        self.make_data(form=self.a["monitoring"], parent=parent)
        before = queries()
        for i in range(5):
            self.make_data(
                f"d{i}", form=self.a["monitoring"], parent=parent,
                review_status=None,
            )
        self.assertEqual(queries(), before)

    def test_refused_when_switched_off(self):
        self.switch_off()
        self.assertEqual(self.get(self.approver, URL).status_code, 400)
