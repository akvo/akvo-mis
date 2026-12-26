from collections import defaultdict

from django.db import transaction
from django.db.models import Q
from django.utils import timezone
from django_q.tasks import async_task
from rest_framework.exceptions import NotFound, ValidationError

from api.v1.v1_approval.constants import DataApprovalStatus
from api.v1.v1_data.models import AnswerHistory, Answers, FormData
from api.v1.v1_forms.constants import FormStatus
from api.v1.v1_forms.models import Forms
from api.v1.v1_profile.constants import DataAccessTypes
from api.v1.v1_users.models import SystemUser, Tenant
from utils.email_helper import EmailTypes, send_email

NOT_SIMPLE_APPROVAL = "This workspace does not use simple approval"
# A bulk reject can cover hundreds of submissions; an email should not.
MAX_NAMES_IN_EMAIL = 10


def uses_simple_approval(form: Forms) -> bool:
    """Does the workspace owning this form review submissions one by one?

    Every handler that chooses between the batch workflow and simple
    approval (APR-001) asks here. It reads the form's workspace rather than
    the request's, because spreadsheet uploads run in the worker, where
    there is no request.
    """
    return bool(form.tenant_id and form.tenant.simple_approval)


def review_scope(user: SystemUser, with_deleted: bool = False):
    """Every submission this user may review, whatever its state.

    The reverse of FormData.approver_roles: approve access on the data's
    administration or an ancestor, and an assignment to its form or parent
    form. A workspace superadmin may review everything in the workspace.

    accessible_administration_q is no substitute. It counts every role, so
    somebody who only submits for an area would be able to approve there.
    """
    manager = (
        FormData.objects_with_deleted if with_deleted else FormData.objects
    )
    queryset = manager.for_user(user)
    if user.is_superuser:
        return queryset
    areas = Q(pk__in=[])
    for role in user.user_user_role.filter(
        role__role_role_access__data_access=DataAccessTypes.approve
    ).select_related("administration"):
        area = role.administration
        areas |= Q(administration_id=area.id) | Q(
            administration__path__startswith=f"{area.path or ''}{area.id}."
        )
    forms = user.user_form.values("form_id")
    return queryset.filter(
        areas, Q(form_id__in=forms) | Q(form__parent_id__in=forms)
    )


def reviewable_by(user: SystemUser):
    """The user's review queue: waiting and rejected submissions.

    Data in a batch opened before simple approval was switched on is left
    to that batch.
    """
    return review_scope(user).filter(
        is_pending=True, data_batch_list__isnull=True
    )


def lock_simple_approval(tenant: Tenant) -> Tenant:
    """Lock the workspace row, inside a transaction, and return it.

    Decisions and the switch both take this lock, so nothing can be
    rejected while simple approval is being switched off. `no_key` keeps
    ordinary inserts that reference the workspace from waiting for it.
    """
    return Tenant.objects.select_for_update(no_key=True).get(pk=tenant.pk)


def lock_for_decision(user: SystemUser, ids: list) -> list:
    """Lock the submissions, each after the ones it depends on: monitoring
    data after registrations, and edits after both, oldest first.

    One id outside the user's scope refuses the whole call, without saying
    which: it may belong to another workspace.

    The locks are `no_key`: an upload in progress refers to records it edits
    or adds visits to, and would otherwise hold up every decision.
    """
    if not lock_simple_approval(user.tenant).simple_approval:
        raise ValidationError({"message": NOT_SIMPLE_APPROVAL})
    ids = set(ids)
    # Deleted ones count as in scope and are skipped later. Somebody else may
    # have settled one since the page was loaded, which must not refuse the
    # rest of the call.
    scope = review_scope(user, with_deleted=True)
    if scope.filter(pk__in=ids).count() != len(ids):
        raise NotFound({"message": "Submission not found"})
    rows = (
        FormData.objects_with_deleted.filter(pk__in=ids)
        .select_for_update(of=("self",), no_key=True)
        .select_related(
            "form", "parent", "edit_of", "data_batch_list", "created_by"
        )
        .order_by("pk")
    )
    return sorted(
        rows,
        key=lambda d: (d.edit_of_id is not None, d.form.parent_id is not None),
    )


def version_of(data: FormData) -> str:
    """Changes whenever the submission is edited."""
    return data.updated.isoformat() if data.updated else ""


def undecidable_reason(data: FormData, versions: dict = None):
    """Why nobody can decide on this submission now, if so.

    `versions` holds the version the reviewer saw, by id as text.
    """
    # An approved edit was merged into its original: deleted, still pending.
    if (
        not data.is_pending
        or data.review_status == DataApprovalStatus.approved
    ):
        return "already_approved"
    if data.deleted_at:
        return "deleted"
    if hasattr(data, "data_batch_list"):
        return "in_batch"
    seen = (versions or {}).get(str(data.id))
    if seen is not None and seen != version_of(data):
        return "changed"
    return None


def unapprovable_reason(data: FormData, approved: list, originals: set):
    """Why this submission cannot be published yet, if it cannot.

    `approved` holds the ids already approved in this call, `originals` the
    ids of edited records the user may review.
    """
    # The answers cannot be shown without the form, so nobody has seen them.
    if data.form.deleted_at or data.form.status != FormStatus.published:
        return "form_unavailable"
    if data.edit_of_id:
        original = data.edit_of
        # Only ever change a record of the same form.
        if original.deleted_at or original.form_id != data.form_id:
            return "original_missing"
        if original.id not in originals:
            return "original_out_of_scope"
        if original.is_pending and original.id not in approved:
            return "original_pending"
    elif data.form.parent_id:
        if not data.parent or data.parent.deleted_at:
            return "parent_missing"
        if data.parent.is_pending and data.parent_id not in approved:
            return "parent_pending"
    return None


def lock_originals(rows: list):
    """Lock the records that uploaded edits change, before they are checked,
    so none can be deleted between the check and the merge."""
    edits = [d for d in rows if d.edit_of_id]
    originals = {
        d.id: d
        for d in FormData.objects_with_deleted.filter(
            pk__in={d.edit_of_id for d in edits}
        ).select_for_update(no_key=True).order_by("pk")
    }
    for edit in edits:
        edit.edit_of = originals[edit.edit_of_id]


def merge_edit(edit: FormData):
    """Apply an uploaded edit to the record it edits, keeping history.

    The record must be locked already, see lock_originals.

    Matches what a superadmin's upload does directly. The edit row holds
    only the changed answers, so everything else stays as it is.
    """
    now = timezone.now()
    original = edit.edit_of
    current = {
        (a.question_id, a.index): a for a in original.data_answer.all()
    }
    for change in edit.data_answer.all():
        answer = current.get((change.question_id, change.index))
        if answer:
            AnswerHistory.objects.create(
                data=original,
                question_id=answer.question_id,
                name=answer.name,
                value=answer.value,
                options=answer.options,
                created_by=edit.created_by,
            )
        else:
            answer = Answers(
                data=original,
                question_id=change.question_id,
                index=change.index,
                created_by=edit.created_by,
            )
        answer.name = change.name
        answer.value = change.value
        answer.options = change.options
        answer.updated = now
        answer.save()
    original.name = edit.name or original.name
    original.administration_id = edit.administration_id
    original.geo = edit.geo or original.geo
    original.updated = now
    original.updated_by = edit.created_by
    original.save(
        update_fields=[
            "name", "administration", "geo", "updated", "updated_by"
        ]
    )


def approve_submissions(
    user: SystemUser, ids: list, versions: dict = None
) -> dict:
    """Publish submissions. One approver is enough, whatever their level."""
    updated, skipped, edits = [], [], []
    with transaction.atomic():
        rows = lock_for_decision(user, ids)
        lock_originals(rows)
        originals = set(
            review_scope(user)
            .filter(pk__in=[d.edit_of_id for d in rows if d.edit_of_id])
            .values_list("pk", flat=True)
        )
        for data in rows:
            reason = undecidable_reason(data, versions) or unapprovable_reason(
                data, approved=updated, originals=originals
            )
            if reason:
                skipped.append({"id": data.id, "reason": reason})
                continue
            updated.append(data.id)
            if data.edit_of_id:
                edits.append(data)
        now = timezone.now()
        decision = {
            "review_status": DataApprovalStatus.approved,
            "reviewed_by": user,
            "reviewed_at": now,
        }
        edit_ids = [d.id for d in edits]
        # `updated` lets a device that already synced pick the row up.
        FormData.objects.filter(pk__in=updated).exclude(
            pk__in=edit_ids
        ).update(is_pending=False, updated=now, **decision)
        for edit in edits:
            merge_edit(edit)
        # A merged edit is no record of its own. It is kept, deleted, for
        # who approved it.
        FormData.objects.filter(pk__in=edit_ids).update(
            deleted_at=now, **decision
        )
    published = [i for i in updated if i not in edit_ids]
    published += [d.edit_of_id for d in edits]
    if published:
        async_task(
            "api.v1.v1_data.tasks.publish_form_data",
            list(dict.fromkeys(published)),
        )
    return {"updated": updated, "skipped": skipped}


def reject_submissions(
    user: SystemUser, ids: list, versions: dict = None
) -> dict:
    """Mark submissions rejected. They stay pending, so they stay out of the
    dataset and can still be edited and approved."""
    updated, skipped = [], []
    with transaction.atomic():
        for data in lock_for_decision(user, ids):
            reason = undecidable_reason(data, versions)
            if data.review_status == DataApprovalStatus.rejected:
                reason = reason or "already_rejected"
            if reason:
                skipped.append({"id": data.id, "reason": reason})
            else:
                updated.append(data)
        FormData.objects.filter(pk__in=[d.id for d in updated]).update(
            review_status=DataApprovalStatus.rejected,
            reviewed_by=user,
            reviewed_at=timezone.now(),
        )
    notify_rejection(user, updated)
    return {"updated": [d.id for d in updated], "skipped": skipped}


def notify_rejection(reviewer: SystemUser, submissions: list):
    """One email per submitter, listing their rejected submissions."""
    by_submitter = defaultdict(list)
    for data in submissions:
        by_submitter[data.created_by].append(data.name)
    for submitter, names in by_submitter.items():
        listed = names[:MAX_NAMES_IN_EMAIL]
        if len(names) > len(listed):
            listed.append(f"and {len(names) - len(listed)} more")
        send_email(
            context={
                "send_to": [submitter.email],
                "user": reviewer,
                "listing": [
                    {"name": "Submissions", "value": ", ".join(listed)},
                    {"name": "Reviewer", "value": reviewer.name},
                ],
            },
            type=EmailTypes.submission_rejection,
        )


def reopen_corrected_batch(batch, user):
    """Update the approvals of an open batch after `user` corrected an answer.

    Rejected approvals wait for a decision again. When a higher level had
    rejected the batch, a correction by an approver below sends it back up,
    so it counts as their approval. In any other case they still have to
    approve: that also finishes the batch, which a correction does not do.
    A lower level number is a higher level.
    """
    approvals = list(
        batch.batch_approval.select_related("administration__level")
    )
    approved = {
        a.administration.level.level
        for a in approvals
        if a.status == DataApprovalStatus.approved
    }
    # Levels that have to decide again
    rejected = {
        a.administration.level.level
        for a in approvals
        if a.status == DataApprovalStatus.rejected
    } - approved
    for approval in approvals:
        if approval.status == DataApprovalStatus.rejected:
            approval.status = DataApprovalStatus.pending
        elif (
            approval.status == DataApprovalStatus.pending
            and approval.user_id == user.id
            and any(
                level < approval.administration.level.level
                for level in rejected
            )
        ):
            approval.status = DataApprovalStatus.approved
        else:
            continue
        approval.updated = timezone.now()
        approval.save(update_fields=["status", "updated"])
