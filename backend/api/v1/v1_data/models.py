import os
import uuid
import json
from django.db import models
from api.v1.v1_approval.constants import DataApprovalStatus
from api.v1.v1_forms.constants import QuestionTypes
from api.v1.v1_forms.models import Forms, Questions
from api.v1.v1_profile.models import (
    Administration,
    administration_column_for_pk,
    UserRole,
    DataAccessTypes,
)
from api.v1.v1_users.models import SystemUser
from utils.soft_deletes_model import SoftDeletes
from utils.tenant_scoped_model import TenantManager
from utils import storage


class FormData(SoftDeletes):
    TENANT_PATH = "form__tenant"
    parent = models.ForeignKey(
        "self",
        on_delete=models.CASCADE,
        related_name="children",
        null=True,
        blank=True,
    )
    name = models.TextField()
    form = models.ForeignKey(
        to=Forms, on_delete=models.CASCADE, related_name="form_form_data"
    )
    administration = models.ForeignKey(
        to=Administration,
        on_delete=models.PROTECT,
        related_name="administration_form_data",
    )
    geo = models.JSONField(null=True, default=None)
    uuid = models.CharField(max_length=255, default=uuid.uuid4, null=True)
    # Per-submission idempotency token, minted by the client. NULL for rows
    # created before this field existed and for any caller that omits it;
    # Postgres treats NULLs as distinct under UNIQUE, so they never collide.
    submission_key = models.CharField(
        max_length=64, null=True, unique=True, default=None
    )
    created_by = models.ForeignKey(
        to=SystemUser,
        on_delete=models.CASCADE,
        related_name="form_data_created",
    )
    updated_by = models.ForeignKey(
        to=SystemUser,
        on_delete=models.CASCADE,
        related_name="form_data_updated",
        default=None,
        null=True,
    )
    created = models.DateTimeField(auto_now_add=True)
    updated = models.DateTimeField(default=None, null=True)
    duration = models.IntegerField(default=0)
    submitter = models.CharField(max_length=255, default=None, null=True)
    is_pending = models.BooleanField(default=False)
    # Last decision in simple approval mode (APR-001). NULL means nobody has
    # decided: a waiting submission is is_pending=True with no review_status.
    # Always NULL for data that went through a batch.
    review_status = models.IntegerField(
        choices=DataApprovalStatus.FieldStr.items(),
        default=None,
        null=True,
    )
    reviewed_by = models.ForeignKey(
        to=SystemUser,
        on_delete=models.SET_NULL,
        related_name="form_data_reviewed",
        default=None,
        null=True,
    )
    reviewed_at = models.DateTimeField(default=None, null=True)
    # Set on an uploaded edit in simple approval mode: the row holds only the
    # changed answers, and approving it merges them into this record. CASCADE,
    # because without its original the row is a fragment of a submission.
    edit_of = models.ForeignKey(
        to="self",
        on_delete=models.CASCADE,
        related_name="pending_edits",
        default=None,
        null=True,
    )
    # Snapshot active at submission time. Null for submissions collected
    # before schema versioning was deployed (backward compat).
    published_version = models.ForeignKey(
        "v1_forms.FormPublishedVersion",
        on_delete=models.SET_NULL,
        related_name="form_data",
        null=True,
        blank=True,
        default=None,
    )

    def __str__(self):
        return self.name

    @property
    def to_data_frame(self):
        administration = self.administration
        data = {
            "id": self.id,
            "datapoint_name": self.name,
            "administration": (
                administration.administration_column
                if administration
                else None
            ),
            "uuid": self.uuid,
            "geolocation": (
                f"{self.geo[0]}, {self.geo[1]}" if self.geo else None
            ),
            "created_by": self.created_by.get_full_name(),
            "updated_by": (
                self.updated_by.get_full_name() if self.updated_by else None
            ),
            "created_at": self.created.strftime("%B %d, %Y %I:%M %p"),
            "updated_at": (
                self.updated.strftime("%B %d, %Y %I:%M %p")
                if self.updated
                else None
            ),
        }
        # Avoid an N+1 in data exports: Answers.to_data_frame reads
        # question and question.question_group per answer. When the caller
        # prefetched data_answer (with those relations, ordered) reuse that
        # cache; otherwise fetch the answers joined and ordered in a single
        # query. Either way question/question_group are already loaded.
        if "data_answer" in getattr(self, "_prefetched_objects_cache", {}):
            answers = self.data_answer.all()
        else:
            answers = self.data_answer.select_related(
                "question", "question__question_group"
            ).order_by(
                "question__question_group__order", "question__order", "index"
            )
        for a in answers:
            data.update(a.to_data_frame)
        return data

    @property
    def save_to_file(self):
        # If the data is a child of another form, do not save to file
        if self.form.parent:
            return None
        admin_id = self.administration_id
        if isinstance(admin_id, Administration):
            admin_id = admin_id.id
        data = {
            "id": self.id,
            "datapoint_name": self.name,
            "administration": admin_id,
            "uuid": str(self.uuid),
            "geolocation": self.geo,
        }
        answers = {}

        for a in self.data_answer.order_by(
            "question__question_group__order", "question__order"
        ).all():
            answers.update(a.to_key)
        data.update({"answers": answers})
        json_data = json.dumps(data)
        file_name = f"{str(self.uuid)}.json"
        # write to json file
        with open(file_name, "w") as f:
            f.write(json_data)
        storage.upload(file=file_name, folder="datapoints")
        # delete file
        os.remove(file_name)
        return data

    @property
    def loc(self):
        return self.administration.name

    @property
    def has_approval(self):
        return self.approver_roles().exists()

    def approver_roles(self):
        """Roles that may approve this data: approve access on its
        administration or an ancestor, held by a user who is assigned to
        its form or parent form."""
        # Use administration_id to avoid lazy loading issues with draft manager
        # Get the actual ID value, not the related object
        admin_id = self.administration_id
        if isinstance(admin_id, Administration):
            admin_id = admin_id.id
        administration = Administration.objects.select_related("parent").get(
            id=admin_id
        )
        administrations = [administration]
        if administration.parent:
            ancestors = administration.ancestors.all()
            administrations = list(ancestors) + [administration]
        # Find the user roles with approve access
        # for this form and administration
        forms = [self.form]
        # if the form has a parent, add the parent form
        if self.form.parent:
            forms.append(self.form.parent)
        roles = UserRole.objects.filter(
            administration__in=administrations,
            user__user_form__form__in=forms,
            role__role_role_access__data_access=DataAccessTypes.approve,
        ).exclude(user__password__exact="")
        if self.form.tenant_id and self.form.tenant.simple_approval:
            # Somebody who cannot sign in cannot approve either. Batches
            # still count them, as before simple approval (APR-001).
            roles = roles.filter(
                user__is_active=True, user__deleted_at__isnull=True
            )
        return roles

    class Meta:
        db_table = "data"


class Answers(models.Model):
    TENANT_PATH = "data__form__tenant"
    objects = TenantManager()
    data = models.ForeignKey(
        to=FormData, on_delete=models.CASCADE, related_name="data_answer"
    )
    question = models.ForeignKey(
        to=Questions, on_delete=models.CASCADE, related_name="question_answer"
    )
    name = models.TextField(null=True, default=None)
    value = models.FloatField(null=True, default=None)
    options = models.JSONField(default=None, null=True)
    created_by = models.ForeignKey(
        to=SystemUser, on_delete=models.CASCADE, related_name="answer_created"
    )
    created = models.DateTimeField(auto_now_add=True)
    updated = models.DateTimeField(default=None, null=True)
    # store the order of the repeatable question
    index = models.IntegerField(default=0)

    def __str__(self):
        return self.data.name

    @property
    def to_data_frame(self) -> dict:
        q = self.question
        qname = f"{self.question.name}"
        if q.type in [
            QuestionTypes.geoshape,
            QuestionTypes.geotrace,
        ]:
            # A ring of coordinate pairs has to collapse into one cell.
            # The pipe-joined form used for the flat list types would
            # render Python list reprs - readable by nobody and
            # parseable by nothing. JSON round-trips back into exactly
            # the `[[lat, lon], ...]` the API and the mobile app use.
            answer = json.dumps(self.options)
        elif q.type in [
            QuestionTypes.geo,
            QuestionTypes.option,
            QuestionTypes.multiple_option,
        ]:
            answer = "|".join(map(str, self.options))
        elif q.type in [
            QuestionTypes.input,
            QuestionTypes.text,
            QuestionTypes.image,
            QuestionTypes.date,
            QuestionTypes.autofield,
            QuestionTypes.attachment,
            QuestionTypes.signature,
        ]:
            answer = self.name
        elif q.type == QuestionTypes.cascade:
            answer = administration_column_for_pk(self.value)
        else:
            answer = self.value
        if self.index:
            return {f"{qname}_{self.index + 1}": answer}
        if not self.index and q.question_group.repeatable:
            return {f"{qname}_1": answer}
        return {qname: answer}

    @property
    def to_key(self) -> dict:
        q = self.question
        if q.type in [
            QuestionTypes.geo,
            QuestionTypes.option,
            QuestionTypes.multiple_option,
            QuestionTypes.geoshape,
            QuestionTypes.geotrace,
        ]:
            answer = self.options
        elif q.type in [
            QuestionTypes.input,
            QuestionTypes.text,
            QuestionTypes.image,
            QuestionTypes.date,
            QuestionTypes.autofield,
            QuestionTypes.cascade,
            QuestionTypes.attachment,
            QuestionTypes.signature,
        ]:
            answer = self.name
        else:
            answer = self.value
        if self.index:
            return {f"{q.id}-{self.index}": answer}
        return {q.id: answer}

    class Meta:
        db_table = "answer"


class AnswerHistory(models.Model):
    data = models.ForeignKey(
        to=FormData,
        on_delete=models.CASCADE,
        related_name="data_answer_history",
    )
    question = models.ForeignKey(
        to=Questions,
        on_delete=models.CASCADE,
        related_name="question_answer_history",
    )
    name = models.TextField(null=True, default=None)
    value = models.FloatField(null=True, default=None)
    options = models.JSONField(default=None, null=True)
    created_by = models.ForeignKey(
        to=SystemUser,
        on_delete=models.CASCADE,
        related_name="answer_history_created",
    )
    created = models.DateTimeField(auto_now_add=True)
    updated = models.DateTimeField(default=None, null=True)

    def __str__(self):
        return self.name

    class Meta:
        db_table = "answer_history"
