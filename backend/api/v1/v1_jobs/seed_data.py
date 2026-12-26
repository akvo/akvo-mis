import math
import os
from contextlib import nullcontext

import pandas as pd
import numpy as np

from django.db import transaction
from django.utils import timezone
from api.v1.v1_data.models import (
    Answers,
    FormData,
    AnswerHistory,
)
from api.v1.v1_forms.models import Forms
from api.v1.v1_forms.constants import QuestionTypes
from api.v1.v1_forms.models import Questions
from api.v1.v1_jobs.functions import HText
from api.v1.v1_jobs.models import Jobs
from api.v1.v1_profile.models import (
    Administration,
    Entity,
    EntityData,
    DataAccessTypes,
)
from api.v1.v1_users.models import SystemUser
from api.v1.v1_approval.models import (
    DataBatch,
    DataBatchList,
    DataApproval,
)
from api.v1.v1_approval.constants import DataApprovalStatus
from api.v1.v1_approval.functions import uses_simple_approval
from utils.email_helper import send_email, EmailTypes
from django_q.tasks import async_task
from uuid import uuid4


def get_geo_value(aw):
    # Empty geolocation arrives as NaN (float, from pandas) or None. Postgres
    # rejects NaN for a JSON field, which aborts the whole bulk seed after the
    # first row with a blank geolocation, so normalise to None (JSON null)
    # here where every caller routes through (JOB-580).
    if aw is None or (isinstance(aw, float) and math.isnan(aw)):
        return None
    geo = aw
    if isinstance(aw, str):
        aw = aw.strip().replace("|", ",")
        if not aw:
            return None
        geo = [float(g) for g in aw.split(",")]
    return geo


def get_administration(aw: str, tenant_id=None) -> Administration:
    # Resolve an "A|B|C" name path to its deepest administration. The first
    # level is scoped to the form's tenant: in the async worker there is no
    # request context, so a bare name lookup can match another tenant's root
    # (e.g. several tenants named "Indonesia") and derail the whole chain
    # (JOB-580). A level that does not resolve rejects the WHOLE path
    # (return None): falling back to the deepest ancestor would misfile the
    # datapoint under that ancestor (e.g. a typo'd leaf saving the row one
    # level up), which is worse than rejecting it.
    adms = aw.split("|")
    adm_list = []
    for name in adms:
        if adm_list:
            find_adm = Administration.objects.filter(
                name=name, parent_id=adm_list[-1].id
            ).first()
        else:
            root_qs = Administration.objects.filter(name=name)
            if tenant_id is not None:
                root_qs = root_qs.filter(tenant_id=tenant_id)
            find_adm = root_qs.first()
        if not find_adm:
            return None
        adm_list.append(find_adm)
    return adm_list[-1] if adm_list else None


def resolve_column_question(header, form_id):
    """Resolve an excel column header to (question, index).

    Exact name -> (question, 0). A `<base>_<n>` header whose base is a
    question in a repeatable group -> (question, n-1) — the shape repeat
    instances export as (Answers.to_data_frame: `{name}_{index+1}`). Exact
    match wins, so a real question literally named e.g. `photo_1` is never
    mistaken for a repeat instance. Returns (None, 0) when nothing resolves.
    """
    question = Questions.objects.filter(name=header, form_id=form_id).first()
    if question:
        return question, 0
    base, _, suffix = header.rpartition("_")
    if base and suffix.isdigit():
        question = Questions.objects.filter(
            name=base, form_id=form_id
        ).first()
        if question and question.question_group_id \
                and question.question_group.repeatable:
            return question, max(int(suffix) - 1, 0)
    return None, 0


def collect_answers(user: SystemUser, dp: dict, qs: dict, data_id,
                    tenant_id=None):
    # check if prev submission exist
    prev_form_data = None
    if data_id:
        prev_form_data = FormData.objects.filter(pk=data_id).first()

    is_super_admin = user.is_superuser
    names = []
    # administration/geolocation are optional columns: a monitoring (child)
    # sheet need not carry them — the child inherits both from its registration
    # parent in save_data. Use .get() so a sheet without these columns does not
    # raise KeyError and silently fail the whole seed (JOB-580 feedback).
    administration = dp.get("administration")
    if isinstance(administration, str):
        adm = get_administration(aw=administration, tenant_id=tenant_id)
        if adm:
            administration = adm.id
    geo = get_geo_value(aw=dp.get("geolocation"))
    answerlist = []
    answer_history_list = []

    # set uuid
    data_uuid = prev_form_data.uuid if prev_form_data else uuid4()

    for a in dp:
        if a in ["data_id"]:
            continue
        if a not in qs:
            continue
        aw = dp[a]
        q = qs[a]
        # A repeat-group instance is keyed "<question_id>#<index>" (index 0
        # keeps the bare id); recover the index so each instance persists as
        # its own Answers row (JOB-580 feedback: repeat answers were dropped).
        index = 0
        if isinstance(a, str) and "#" in a:
            try:
                index = int(a.split("#", 1)[1])
            except ValueError:
                index = 0
        # Only the first instance feeds the datapoint name.
        name_meta = q.meta and index == 0
        if aw != aw:
            continue
        if isinstance(aw, str):
            aw = HText(aw).clean
        if isinstance(aw, float):
            aw = None if math.isnan(aw) else aw
        valid = True

        # Create an Answers object instead of PendingAnswers
        answer = Answers(question_id=q.id, created_by=user, index=index)
        if q.type == QuestionTypes.cascade:
            extra_type = (q.extra or {}).get("type")
            if extra_type not in ("entity",):
                if isinstance(aw, str):
                    adm = get_administration(aw=aw, tenant_id=tenant_id)
                    if adm:
                        administration = adm.id
                        answer.value = administration
                        if name_meta:
                            names.append(adm.name)
                else:
                    adm = Administration.objects.get(pk=aw)
                    administration = aw
                    answer.value = administration
                    if adm and name_meta:
                        names.append(adm.name)

        if q.type == QuestionTypes.geo:
            if aw:
                answer.options = get_geo_value(aw=aw)
            else:
                valid = False
        if q.type == QuestionTypes.text or q.type == QuestionTypes.input:
            answer.name = aw
            if name_meta:
                names.append(aw)
        if q.type == QuestionTypes.date:
            if aw:
                answer.name = aw
                if name_meta:
                    names.append(str(aw))
            else:
                valid = False
        if q.type == QuestionTypes.number:
            try:
                float(aw)
                valid = True
            except ValueError:
                valid = False
            if valid:
                answer.value = aw
                if name_meta:
                    names.append(str(aw))
        if q.type == QuestionTypes.option:
            answer.options = [aw] if aw else None
            if name_meta and aw:
                names.append(aw)
        if q.type == QuestionTypes.multiple_option:
            if isinstance(aw, str):
                answer.options = aw.split("|")
                if name_meta:
                    names.append(aw.replace("|", "-"))
            else:
                answer.options = aw
                if name_meta and aw:
                    names.append("-".join(aw))
        if q.type == QuestionTypes.cascade and aw:
            answer.name = aw
            if q.extra and q.extra.get("type") == "entity" and administration:
                entity_adm = Administration.objects.get(pk=administration)
                # Lists are per workspace, and the worker has no request to
                # scope the lookup by.
                entity = Entity.objects.filter(
                    name=q.extra.get("name"), tenant_id=tenant_id
                ).first()
                if not entity:
                    entity = Entity.objects.create(
                        name=q.extra.get("name"), tenant_id=tenant_id
                    )
                entity_data = EntityData.objects.filter(
                    entity=entity, name=aw
                ).first()
                if not entity_data and adm:
                    EntityData.objects.create(
                        name=aw, entity=entity, administration=entity_adm
                    )
        if q.type == QuestionTypes.autofield and aw:
            answer.name = aw
        if q.type == QuestionTypes.image and aw:
            answer.name = aw
        if q.type == QuestionTypes.attachment and aw:
            answer.name = aw
        if q.type == QuestionTypes.signature and aw:
            answer.name = aw
        if valid:
            if data_id:
                try:
                    form_answer = Answers.objects.get(
                        data_id=data_id,
                        question_id=answer.question_id,
                        index=answer.index,
                    )
                    if not (
                        form_answer.name == answer.name
                        and form_answer.options == answer.options
                        and form_answer.value == answer.value
                    ):
                        if is_super_admin:
                            # prev answer to answer history
                            answer_history_list.append(
                                AnswerHistory(
                                    data=form_answer.data,
                                    question=form_answer.question,
                                    name=form_answer.name,
                                    value=form_answer.value,
                                    options=form_answer.options,
                                    created_by=user,
                                )
                            )
                            answer.updated = timezone.now()
                            # delete prev answer
                            form_answer.delete()
                        answerlist.append(answer)
                except Answers.DoesNotExist:
                    answerlist.append(answer)
            else:
                answerlist.append(answer)
    name = " - ".join([str(n) for n in names])
    res = {
        "administration": administration,
        "geo": geo,
        "answerlist": answerlist,
        "name": name,
        "answer_history_list": answer_history_list,
        "uuid": data_uuid
    }
    return res


def get_decendants(administration: Administration):
    path = f"{administration.id}."
    if administration.path:
        path = "{0}{1}.".format(administration.path, administration.id)
    descendants = list(
        Administration.objects.filter(path__startswith=path).values_list(
            "id", flat=True
        )
    )
    descendants.append(administration.id)
    return descendants


def original_id(data_id) -> int:
    """The record an uploaded edit finally changes.

    The id may belong to an edit that is itself still waiting. That row goes
    away once it is merged, and a change pointing at it would be lost.
    """
    edited = FormData.objects.filter(pk=int(data_id)).first()
    return (edited and edited.edit_of_id) or int(data_id)


def save_data(
    user: SystemUser,
    dp: dict,
    qs: dict,
    form_id: int,
    batch: DataBatch = None,
    form_tenant_id=None,
    parent_form_id=None,
):
    # form_tenant_id scopes administration-name resolution and the submitter's
    # subtree in the async worker, which has no request context and therefore
    # no tenant-filtered managers (JOB-580). It is the same for every row in a
    # job, so seed_excel_data looks it up once and passes it in.
    # parent_form_id is only set when the form is a monitoring form.
    is_super_admin = user.is_superuser
    data_id = None if pd.isnull(dp.get("data_id")) else dp.get("data_id")
    # Validation refuses such a row already. Checked again before anything is
    # changed, because everything below updates the record by its bare id.
    if data_id and not FormData.objects.filter(
        pk=data_id, form_id=form_id
    ).exists():
        return None
    temp = collect_answers(
        user=user, dp=dp, qs=qs, data_id=data_id, tenant_id=form_tenant_id
    )
    administration = temp.get("administration")
    geo = temp.get("geo")
    answerlist = temp.get("answerlist")
    name = temp.get("name")
    answer_history_list = temp.get("answer_history_list")
    data_uuid = temp.get("uuid")

    # Monitoring link (JOB-580): a child-form row references its registration
    # parent by parent_id. On a new row, link the parent and inherit its uuid,
    # administration and geo so the monitoring datapoint matches the parent,
    # mirroring the web/mobile submit path. parent_id is ignored on edit
    # (data_id set); validation already guarantees it is valid for new rows.
    raw_parent_id = dp.get("parent_id")
    parent_id = (
        None if raw_parent_id is None or pd.isnull(raw_parent_id)
        else int(raw_parent_id)
    )
    parent = None
    if parent_form_id and not data_id:
        # Only a record of the parent form, which is in the same workspace.
        # A registration has no parent, whatever its file says.
        parent = FormData.objects.filter(
            pk=parent_id, form_id=parent_form_id
        ).first()
        if parent is None:
            return None
    if parent is None:
        # Resolve the registration (parent-less) datapoint that shares this
        # uuid. Monitoring children share their registration parent's uuid, so
        # an unfiltered .first() could return a sibling child instead — on the
        # non-superadmin edit path that sibling would become the new row's
        # parent. parent__isnull=True pins it to the registration (JOB-580
        # review). The form keeps out a record of another workspace that has
        # the same uuid.
        parent = FormData.objects.filter(
            uuid=data_uuid,
            parent__isnull=True,
            form_id=parent_form_id or form_id,
        ).first()
    if parent_form_id and parent is not None:
        # A monitoring child always sits at its registration parent's place,
        # and the child sheet carries no administration/geo — so inherit both
        # on create AND edit. Without the edit case, an edit row's
        # administration is None, the admin-scope gate below drops the row,
        # and collect_answers has already deleted the changed answer: the edit
        # is lost (JOB-580 feedback #8). Only a NEW row also adopts the
        # parent's uuid (parent is fixed on edit, D-4).
        administration = parent.administration_id
        geo = parent.geo
        if not data_id:
            data_uuid = parent.uuid

    # Datapoint name comes from meta-question answers (collect_answers). When
    # the form has no meta question, fall back to the parent's name so
    # monitoring rows are not blank in the data list (JOB-580).
    if not name and parent:
        name = parent.name

    # Scope the submitter's administration subtree to the FORM's tenant (see
    # form_tenant_id above): a bare parent__isnull root .first() could pick
    # another tenant's root and reject every row for a superadmin outside the
    # first tenant (JOB-580).
    user_adm = Administration.objects.filter(
        parent__isnull=True, tenant_id=form_tenant_id
    ).first() or Administration.objects.filter(parent__isnull=True).first()
    if not user.is_superuser and user.user_user_role.exists():
        # Get the administration from the user's role
        user_role = user.user_user_role.filter(
            role__role_role_access__data_access__in=[
                DataAccessTypes.read,
                DataAccessTypes.submit,
                DataAccessTypes.approve,
            ]
        ).first()
        user_adm = user_role.administration if user_role else user_adm
    user_decendants = set(get_decendants(administration=user_adm))
    if not is_super_admin:
        # Exports cover every area of the user, so an upload has to as well
        for role in user.user_user_role.filter(
            role__role_role_access__data_access=DataAccessTypes.submit
        ).select_related("administration"):
            user_decendants.update(get_decendants(role.administration))
    if administration not in user_decendants:
        return None
    if is_super_admin:
        try:
            # Superadmin can directly update FormData
            FormData.objects.filter(pk=data_id).update(
                name=name,
                form_id=form_id,
                administration_id=administration,
                geo=geo,
                updated_by=user,
                updated=timezone.now(),
                uuid=data_uuid,
                is_pending=False,
            )
            data = FormData.objects.get(pk=data_id)
        except FormData.DoesNotExist:
            # Create new FormData without pending status (directly approved)
            data = FormData.objects.create(
                name=name,
                form_id=form_id,
                administration_id=administration,
                geo=geo,
                created_by=user,
                uuid=data_uuid,
                parent=parent,
                is_pending=False,
            )
    else:
        # Non-superadmin creates FormData with is_pending=True
        data = FormData.objects.create(
            name=name,
            form_id=form_id,
            administration_id=administration,
            geo=geo,
            created_by=user,
            uuid=data_uuid,
            parent=parent,
            is_pending=True,
            # Approving an edit in simple approval mode merges it into the
            # record it edits (APR-001). Batches do not use this.
            edit_of_id=(
                original_id(data_id) if data_id and not batch else None
            ),
        )
        # DataBatchList is a through model (OneToOneField to FormData), so the
        # entry must be created explicitly. batch.batch_data_list.add(data)
        # raises TypeError (expects a DataBatchList, not a FormData) and aborts
        # the whole seed after the first datapoint — leaving a datapoint with
        # no answers behind.
        # There is no batch in simple approval mode (APR-001).
        if batch:
            DataBatchList.objects.create(batch=batch, data=data)

    # Always create Answers objects (not PendingAnswers)
    answer_to_create = []
    for val in answerlist:
        answer_to_create.append(
            Answers(
                data=data,
                question_id=val.question_id,
                name=val.name,
                value=val.value,
                options=val.options,
                created_by=val.created_by,
                index=val.index,
                updated=val.updated,
            )
        )
    Answers.objects.bulk_create(answer_to_create)
    # Create answer history if needed
    if answer_history_list:
        AnswerHistory.objects.bulk_create(answer_history_list)
    return data


class UnsavedRowsError(Exception):
    """Rows of a file that could not be saved, by their row in the sheet."""

    def __init__(self, rows):
        self.rows = rows
        super().__init__(f"Rows not saved: {rows}")


def split_for_simple_approval(records: list):
    """Publish the uploaded rows that nobody has to review (APR-001).

    Rows somebody can approve wait in the review queue. The others are
    published, as a web or mobile submission without an approver is;
    otherwise they would stay pending where nobody can see them.

    Edits always wait: approving one changes a record that is already in
    the dataset. So do visits whose registration still waits. A workspace
    superadmin can review both.

    Returns the published ids, the number of waiting rows and the emails of
    everybody who can approve them.
    """
    # Rows of one file mostly share a few administrations, so look the
    # approvers up once per administration rather than once per row.
    approvers = {}
    for data in records:
        if data.administration_id not in approvers:
            approvers[data.administration_id] = set(
                data.approver_roles().values_list("user__email", flat=True)
            )
    published = [
        data.id
        for data in records
        if not approvers[data.administration_id]
        and not data.edit_of_id
        and not (data.parent and data.parent.is_pending)
    ]
    if published:
        # `updated` is what lets a device that synced while the file was
        # still being seeded pick these rows up.
        FormData.objects.filter(id__in=published).update(
            is_pending=False, updated=timezone.now()
        )
    emails = sorted(set().union(*approvers.values()))
    return published, len(records) - len(published), emails


def seed_excel_data(job: Jobs, test: bool = False):
    is_super_admin = job.user.is_superuser
    file = f"./tmp/{job.info.get('file')}"
    if test:
        file = job.info.get('file')
    df = pd.read_excel(file, sheet_name="data")
    if "id" in list(df):
        df = df.rename(columns={"id": "data_id"})
    if "data_id" not in list(df):
        df["data_id"] = np.nan
    non_questions = [
        "created_at",
        "created_by",
        "updated_at",
        "updated_by",
        "datapoint_name",
    ]
    df = df[list(filter(lambda x: x not in non_questions, list(df)))]
    questions = {}
    columns = {}
    form_id = job.info.get("form")
    form = Forms.objects.filter(pk=form_id).first()
    form_tenant_id = form.tenant_id if form else None
    is_child_form = bool(form and form.parent_id)
    for header in list(df):
        if header == "data_id":
            continue
        question, index = resolve_column_question(header, form_id)
        if not question:
            continue
        # index 0 keeps the bare question id (unchanged for non-repeat
        # forms); deeper repeat instances get a distinct "<id>#<index>" key
        # so collect_answers persists each with its own Answers.index.
        key = question.id if index == 0 else f"{question.id}#{index}"
        columns[header] = key
        questions[key] = question
    df = df.rename(columns=columns)
    datapoints = df.to_dict("records")
    batch = None
    # Superadmin uploads are published directly in both modes.
    simple_approval = bool(
        form and not is_super_admin and uses_simple_approval(form)
    )
    if not is_super_admin and not simple_approval:
        batch = DataBatch.objects.create(
            form_id=form_id,
            administration_id=job.info.get("administration"),
            user=job.user,
            name=job.info.get("file"),
        )
    records = []
    unsaved = []
    # In simple approval mode every pending row is already in the review
    # queue, so a file that fails halfway must leave none behind: the upload
    # is repeated, and its rows would be reviewed twice. In batch mode the
    # leftovers sit in a batch without approvers, as before.
    with transaction.atomic() if simple_approval else nullcontext():
        # The first row of the sheet holds the column names
        for row, datapoint in enumerate(datapoints, 2):
            data = save_data(
                user=job.user,
                dp=datapoint,
                qs=questions,
                form_id=form_id,
                batch=batch,
                form_tenant_id=form_tenant_id,
                parent_form_id=form.parent_id if form else None,
            )
            if data is None:
                unsaved.append(row)
            answer_count = data.data_answer.count() if data else 0
            if answer_count:
                records.append(data)
            if answer_count == 0 and data:
                data.delete()
        if simple_approval and unsaved:
            raise UnsavedRowsError(unsaved)
        if simple_approval:
            published, waiting, emails = split_for_simple_approval(records)
    if len(records) == 0:
        form = Forms.objects.filter(pk=int(form_id)).first()
        if not test:
            context = {
                "send_to": [job.user.email],
                "form": form.name,
                "user": job.user,
                "listing": [
                    {
                        "name": "Upload Date",
                        "value": job.created.strftime("%m-%d-%Y, %H:%M:%S"),
                    },
                    {"name": "Questionnaire", "value": form.name},
                    {"name": "Number of Records", "value": df.shape[0]},
                ],
            }
            send_email(context=context, type=EmailTypes.unchanged_data)
        if not is_super_admin and batch:
            batch.delete()
        if not test:
            os.remove(file)
        return None
    # Directly-approved superadmin registration uploads need their datapoint
    # files (storage/datapoints/<uuid>.json) generated, mirroring the web
    # submit path (v1_data.tasks.seed_approved_data); without them, opening a
    # monitoring form for the bulk-uploaded parent fails to load parent data
    # (frontend JSON.parse error) (JOB-580 feedback). This is heavy I/O — one
    # storage write per datapoint plus a full materialized-view refresh — so it
    # runs ONCE as its own async job off the seed path, not inline. Non-
    # superadmin uploads are pending and get their files on approval
    # (finalize_batch_approval); child forms have no own file.
    if is_super_admin and not is_child_form and not test and records:
        async_task(
            "api.v1.v1_jobs.job.generate_registration_datapoint_files",
            [r.id for r in records],
        )
    if simple_approval and published:
        async_task("api.v1.v1_data.tasks.publish_form_data", published)
    if simple_approval and waiting and emails:
        send_email(
            context={
                "send_to": emails,
                "user": job.user,
                "listing": [
                    {"name": "Questionnaire", "value": form.name},
                    {"name": "Number of Records", "value": waiting},
                    {"name": "Submitter", "value": job.user.name},
                ],
            },
            type=EmailTypes.pending_approval,
        )
    approvers = batch.approvers() if batch else []
    if approvers:
        # Assign approvers so the batch can move through the approval workflow.
        # This mirrors the POST /batch flow; without it, bulk-uploaded batches
        # have no DataApproval rows, so their approver list shows empty and the
        # batch can never be approved.
        for approver in approvers:
            DataApproval.objects.create(
                batch=batch,
                administration=approver["administration"],
                role=approver["role"],
                user=approver["user"],
                status=DataApprovalStatus.pending,
            )
        # Send email to all approvers
        emails = [approver["user"].email for approver in approvers]
        number_of_records = batch.batch_data_list.count()
        data = {
            "send_to": emails,
            "user": batch.user,
            "listing": [
                {"name": "Batch Name", "value": batch.name},
                {"name": "Questionnaire", "value": batch.form.name},
                {
                    "name": "Number of Records",
                    "value": number_of_records,
                },
                {
                    "name": "Submitter",
                    "value": f"""{batch.user.name}""",
                },
            ],
        }
        send_email(context=data, type=EmailTypes.pending_approval)
    if not test:
        os.remove(file)
    return records
