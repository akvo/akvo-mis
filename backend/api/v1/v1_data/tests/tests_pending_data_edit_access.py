from api.v1.v1_approval.constants import DataApprovalStatus
from api.v1.v1_approval.models import (
    DataApproval,
    DataBatch,
    DataBatchList,
)
from api.v1.v1_approval.tests.simple_approval_base import (
    SimpleApprovalTestCase,
)
from api.v1.v1_data.models import AnswerHistory, FormData
from api.v1.v1_profile.constants import DataAccessTypes


class PendingDataEditTestCase(SimpleApprovalTestCase):
    def setUp(self):
        super().setUp()
        self.questions = self.add_questions(self.a["form"])
        self.data = self.make_data()
        self.answer(self.data, self.questions["beds"], value=10)
        self.answer(self.data, self.questions["contact"], name="Ana")
        self.answer(self.data, self.questions["contact"], index=1, name="Ben")

    def edit(self, user, *answers):
        res = self.client.put(
            f"/api/v1/form-pending-data/{self.a['form'].id}"
            f"?pending_data_id={self.data.id}",
            [
                {"question": self.questions[name].id, "value": value, **rest}
                for name, value, rest in answers
            ],
            content_type="application/json",
            **self.auth(user),
        )
        self.data.refresh_from_db()
        return res

    def edit_beds(self, user, value=25):
        return self.edit(user, ("beds", value, {}))

    def beds(self):
        return self.answers_of(self.data)[("beds", 0)]

    # ---- who -------------------------------------------------------------

    def test_submitter_approver_and_superadmin_may_edit(self):
        for on in (True, False):
            self.a["tenant"].simple_approval = on
            self.a["tenant"].save()
            for value, user in enumerate(
                (self.submitter, self.approver, self.a["user"]), 20
            ):
                with self.subTest(simple_approval=on, user=user.email):
                    res = self.edit_beds(user, value)
                    self.assertEqual(res.status_code, 200)
                    self.assertEqual(self.beds(), value)

    def test_anybody_else_may_not(self):
        strangers = (
            self.make_member("other@acme.org", DataAccessTypes.submit, self.a["root"]),
            self.make_member(
                "beside@acme.org",
                DataAccessTypes.approve,
                self.a["other_district"],
            ),
        )
        for on in (True, False):
            self.a["tenant"].simple_approval = on
            self.a["tenant"].save()
            for user in strangers:
                with self.subTest(simple_approval=on, user=user.email):
                    res = self.edit_beds(user)
                    self.assertEqual(res.status_code, 403)
                    self.assertEqual(self.beds(), 10)

    def test_approver_of_the_batch_may_edit_all_of_it(self):
        # A batch is anchored at one item's area, so its approver may be
        # deciding on data of a neighbouring area too.
        user = self.make_member(
            "beside@acme.org",
            DataAccessTypes.approve,
            self.a["other_district"],
        )
        self.switch_off()
        batch = DataBatch.objects.create(
            name="two areas",
            form=self.a["form"],
            user=self.submitter,
            administration=self.a["other_district"],
        )
        DataBatchList.objects.create(batch=batch, data=self.data)
        role = user.user_user_role.get()
        DataApproval.objects.create(
            batch=batch,
            user=user,
            role=role.role,
            administration=role.administration,
        )
        self.assertEqual(self.edit_beds(user).status_code, 200)
        self.assertEqual(self.beds(), 25)

    # ---- what ------------------------------------------------------------

    def test_index_picks_the_repeat(self):
        res = self.edit(self.approver, ("contact", "Cid", {"index": 1}))
        self.assertEqual(res.status_code, 200)
        answers = self.answers_of(self.data)
        self.assertEqual(answers[("contact", 0)], "Ana")
        self.assertEqual(answers[("contact", 1)], "Cid")

    def test_index_defaults_to_the_first_repeat(self):
        res = self.edit(self.approver, ("contact", "Cid", {}))
        self.assertEqual(res.status_code, 200)
        answers = self.answers_of(self.data)
        self.assertEqual(answers[("contact", 0)], "Cid")
        self.assertEqual(answers[("contact", 1)], "Ben")

    def test_a_blank_question_can_be_answered(self):
        res = self.edit(self.approver, ("name", "Tobi", {}))
        self.assertEqual(res.status_code, 200)
        self.assertEqual(self.answers_of(self.data)[("name", 0)], "Tobi")
        self.assertFalse(AnswerHistory.objects.exists())

    def test_a_question_of_another_form_changes_nothing(self):
        other = self.add_questions(self.b["form"])["beds"]
        res = self.edit(
            self.approver,
            ("beds", 25, {}),
            ("beds", 1, {"question": other.id}),
        )
        self.assertEqual(res.status_code, 400)
        self.assertEqual(self.beds(), 10)

    # ---- review status ---------------------------------------------------

    def reject(self):
        self.data.review_status = DataApprovalStatus.rejected
        self.data.reviewed_by = self.approver
        self.data.reviewed_at = self.data.created
        self.data.save()

    def test_submitters_edit_asks_for_another_look(self):
        self.reject()
        self.edit_beds(self.submitter)
        self.assertTrue(self.data.is_pending)
        self.assertIsNone(self.data.review_status)
        self.assertIsNone(self.data.reviewed_by)
        self.assertIsNone(self.data.reviewed_at)

    def test_approvers_edit_does_not_decide(self):
        self.edit_beds(self.approver)
        self.assertTrue(self.data.is_pending)
        self.assertIsNone(self.data.review_status)

        self.reject()
        self.edit_beds(self.approver)
        self.assertEqual(self.data.review_status, DataApprovalStatus.rejected)
        self.assertEqual(self.data.reviewed_by, self.approver)

    def test_submitter_who_is_also_approver_counts_as_approver(self):
        self.give_role(self.submitter, DataAccessTypes.approve, self.a["child"])
        self.reject()
        self.edit_beds(self.submitter)
        self.assertEqual(self.data.review_status, DataApprovalStatus.rejected)


class PendingDataDeleteTestCase(SimpleApprovalTestCase):
    def delete(self, user, data):
        return self.client.delete(
            f"/api/v1/pending-data/{data.id}", **self.auth(user)
        ).status_code

    def test_superadmin_may_delete_in_simple_mode(self):
        # Some rejected items can never be approved, such as an edit whose
        # original is gone. They would block switching off for good.
        data = self.make_data(review_status=DataApprovalStatus.rejected)
        self.assertEqual(self.delete(self.a["user"], data), 204)
        self.assertFalse(FormData.objects.filter(pk=data.pk).exists())

    def test_superadmin_may_not_delete_batched_data(self):
        data = self.make_data()
        batch = DataBatch.objects.create(
            name="old",
            form=self.a["form"],
            user=self.submitter,
            administration=self.a["village"],
        )
        DataBatchList.objects.create(batch=batch, data=data)
        self.assertEqual(self.delete(self.a["user"], data), 400)

    def test_superadmin_may_not_delete_when_switched_off(self):
        data = self.make_data()
        self.switch_off()
        self.assertEqual(self.delete(self.a["user"], data), 400)

    def test_approver_may_not_delete(self):
        self.assertEqual(self.delete(self.approver, self.make_data()), 400)
