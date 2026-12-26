from importlib import import_module
from unittest.mock import patch

from django.apps import apps

from api.v1.v1_approval.constants import DataApprovalStatus
from api.v1.v1_approval.models import (
    DataApproval, DataBatch, DataBatchList,
)
from api.v1.v1_approval.tests.simple_approval_base import (
    SimpleApprovalTestCase,
)
from api.v1.v1_profile.constants import DataAccessTypes

PENDING = DataApprovalStatus.pending
APPROVED = DataApprovalStatus.approved
REJECTED = DataApprovalStatus.rejected


class BatchTestCase(SimpleApprovalTestCase):
    def setUp(self):
        super().setUp()
        for target in ("async_task", "send_email"):
            patcher = patch(f"api.v1.v1_approval.serializers.{target}")
            patcher.start()
            self.addCleanup(patcher.stop)
        self.switch_off()
        self.questions = self.add_questions(self.a["form"])
        self.lower = self.make_member(
            "lower@acme.org", DataAccessTypes.approve, self.a["village"]
        )
        self.peer = self.make_member(
            "peer@acme.org", DataAccessTypes.approve, self.a["village"]
        )
        # In this fixture a village has the level of its district, so the
        # upper approver sits at the root.
        self.upper = self.make_member(
            "upper@acme.org", DataAccessTypes.approve, self.a["root"]
        )

    def make_batch(self, *approvers, name="Batch"):
        """A batch of one record, decided on by the given approvers."""
        data = self.make_data()
        self.answer(data, self.questions["beds"], value=10)
        batch = DataBatch.objects.create(
            name=name, form=self.a["form"], user=self.submitter,
            administration=self.a["village"],
        )
        DataBatchList.objects.create(batch=batch, data=data)
        for user, status in approvers:
            role = user.user_user_role.get()
            DataApproval.objects.create(
                batch=batch, user=user, role=role.role, status=status,
                administration=role.administration,
            )
        return batch, data

    def correct(self, user, data, value=25):
        res = self.client.put(
            f"/api/v1/form-pending-data/{self.a['form'].id}"
            f"?pending_data_id={data.id}",
            [{"question": self.questions["beds"].id, "value": value}],
            content_type="application/json",
            **self.auth(user),
        )
        self.assertEqual(res.status_code, 200)

    def decide(self, user, batch, status=APPROVED):
        return self.post(
            user,
            "/api/v1/pending-data/approve",
            {
                "approval": batch.batch_approval.get(user=user).id,
                "status": status,
                "comment": "ok",
            },
        )

    def status_of(self, user, batch):
        return batch.batch_approval.get(user=user).status

    def waiting_for(self, user):
        res = self.get(user, "/api/v1/form-pending-batch")
        self.assertEqual(res.status_code, 200)
        return [b["id"] for b in res.json()["batch"]]

    def assertFinished(self, batch, data, beds=25):
        batch.refresh_from_db()
        data.refresh_from_db()
        self.assertTrue(batch.approved)
        self.assertFalse(data.is_pending)
        self.assertEqual(self.answers_of(data)[("beds", 0)], beds)


class BatchCorrectionTestCase(BatchTestCase):
    """Correcting an answer in a batch is not a decision on the batch.

    Except after a rejection from above, where it sends the batch back up.
    """

    def test_the_approver_can_approve_after_correcting(self):
        batch, data = self.make_batch((self.lower, PENDING))
        self.correct(self.lower, data)
        self.assertEqual(self.status_of(self.lower, batch), PENDING)
        self.assertEqual(self.waiting_for(self.lower), [batch.id])
        self.assertEqual(self.decide(self.lower, batch).status_code, 200)
        self.assertFinished(batch, data)

    def test_the_approver_can_reject_after_correcting(self):
        batch, data = self.make_batch((self.lower, PENDING))
        self.correct(self.lower, data)
        res = self.decide(self.lower, batch, REJECTED)
        self.assertEqual(res.status_code, 200)
        self.assertEqual(self.status_of(self.lower, batch), REJECTED)

    def test_a_correction_sends_a_batch_back_to_who_rejected_it(self):
        batch, data = self.make_batch(
            (self.lower, PENDING), (self.upper, REJECTED)
        )
        self.correct(self.lower, data)
        self.assertEqual(self.waiting_for(self.upper), [batch.id])
        self.assertEqual(self.decide(self.upper, batch).status_code, 200)
        self.assertFinished(batch, data)

    def test_a_correction_never_leaves_every_level_approved(self):
        # A peer above has approved, so nobody there would decide again
        other = self.make_member(
            "upper2@acme.org", DataAccessTypes.approve, self.a["root"]
        )
        batch, data = self.make_batch(
            (self.lower, PENDING), (self.upper, REJECTED), (other, APPROVED)
        )
        self.correct(self.lower, data)
        self.assertEqual(self.status_of(self.lower, batch), PENDING)
        self.assertEqual(self.decide(self.lower, batch).status_code, 200)
        self.assertFinished(batch, data)

    def test_deciding_twice_is_refused_in_plain_words(self):
        batch, _ = self.make_batch((self.lower, APPROVED))
        res = self.decide(self.lower, batch)
        self.assertEqual(res.status_code, 400)
        self.assertEqual(
            res.json()["message"],
            "This batch is not waiting for your decision. "
            "Reload the page to see its current status.",
        )

    def test_a_correction_does_not_pass_the_batch_on(self):
        batch, data = self.make_batch(
            (self.lower, PENDING), (self.upper, PENDING)
        )
        self.correct(self.lower, data)
        self.assertEqual(self.waiting_for(self.upper), [])
        self.assertEqual(self.decide(self.lower, batch).status_code, 200)
        self.assertEqual(self.waiting_for(self.upper), [batch.id])
        self.correct(self.upper, data, 30)
        self.assertEqual(self.status_of(self.lower, batch), APPROVED)
        self.assertEqual(self.decide(self.upper, batch).status_code, 200)
        self.assertFinished(batch, data, beds=30)

    def test_a_correction_reopens_a_rejected_batch(self):
        for user in (self.submitter, self.lower):
            with self.subTest(user=user.email):
                batch, data = self.make_batch((self.lower, REJECTED))
                self.correct(user, data)
                self.assertEqual(
                    self.status_of(self.lower, batch), PENDING
                )
                self.assertEqual(
                    self.decide(self.lower, batch).status_code, 200
                )
                self.assertFinished(batch, data)


class ReopenStuckBatchesTestCase(BatchTestCase):
    """Batches that got stuck before go back to their last approver."""

    def reopen(self):
        import_module(
            "api.v1.v1_approval.migrations.0003_reopen_stuck_batches"
        ).reopen_stuck_batches(apps, None)

    def test_a_stuck_batch_can_be_finished(self):
        batch, data = self.make_batch(
            (self.lower, APPROVED), (self.upper, APPROVED)
        )
        self.reopen()
        self.assertEqual(self.status_of(self.lower, batch), APPROVED)
        self.assertEqual(self.waiting_for(self.upper), [batch.id])
        self.assertEqual(self.decide(self.upper, batch).status_code, 200)
        self.assertFinished(batch, data, beds=10)

    def test_an_approval_ahead_of_a_lower_level_is_taken_back(self):
        # Only a correction could approve before the levels below had
        for status in (PENDING, REJECTED):
            with self.subTest(lower=status):
                batch, _ = self.make_batch(
                    (self.lower, status), (self.upper, APPROVED)
                )
                self.reopen()
                self.assertEqual(self.status_of(self.lower, batch), status)
                self.assertEqual(self.status_of(self.upper, batch), PENDING)

    def test_one_of_two_peers_is_enough_to_be_stuck(self):
        batch, _ = self.make_batch(
            (self.lower, APPROVED), (self.peer, PENDING)
        )
        self.assertEqual(self.waiting_for(self.peer), [])
        self.reopen()
        self.assertEqual(self.waiting_for(self.lower), [batch.id])
        self.assertEqual(self.waiting_for(self.peer), [batch.id])

    def test_other_batches_are_left_alone(self):
        finished, _ = self.make_batch((self.lower, APPROVED))
        finished.approved = True
        finished.save()
        _, published = self.make_batch((self.lower, APPROVED))
        published.is_pending = False
        published.save()
        _, deleted = self.make_batch((self.lower, APPROVED))
        deleted.delete()
        self.make_batch((self.lower, APPROVED), (self.upper, PENDING))
        self.make_batch((self.lower, APPROVED), (self.upper, REJECTED))
        self.make_batch((self.lower, REJECTED), (self.peer, PENDING))
        before = list(
            DataApproval.objects.order_by("id").values_list("id", "status")
        )
        self.reopen()
        self.assertEqual(
            list(
                DataApproval.objects.order_by("id").values_list(
                    "id", "status"
                )
            ),
            before,
        )
