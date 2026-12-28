import logging
import os
import re
import uuid
import zipfile
from datetime import datetime, time, timedelta
from dateutil import parser
from django_q.models import Task

import pandas as pd
from django.conf import settings
from django.utils import timezone
from django_q.tasks import async_task
from api.v1.v1_jobs.administrations_bulk_upload import (
    seed_administration_data,
    validate_administrations_bulk_upload,
)
from utils.upload_entities import (
    validate_entity_file,
    validate_entity_data,
)
from api.v1.v1_forms.models import (
    Forms,
    QuestionOptions,
)
from api.v1.v1_forms.constants import QuestionTypes
from django.db.models import Prefetch, F
from api.v1.v1_data.models import FormData, Answers
from api.v1.v1_visualization.functions import refresh_materialized_data
from api.v1.v1_jobs.constants import JobStatus, JobTypes

from api.v1.v1_jobs.models import Jobs
from api.v1.v1_jobs.seed_data import UnsavedRowsError, seed_excel_data
from api.v1.v1_jobs.validate_upload import validate
from api.v1.v1_jobs.constants import DataDownloadTypes
from api.v1.v1_profile.models import (
    Administration,
    EntityData,
    with_administration_column_cache,
)
from api.v1.v1_users.models import SystemUser
from utils import storage
from utils.email_helper import send_email, EmailTypes
from utils.export_form import (
    generate_definition_sheet,
    get_question_names,
    blank_data_template,
    meta_columns,
    monitoring_meta_columns,
)
from utils.functions import update_date_time_format
from utils.data_access_scope import accessible_administration_q
from utils.storage import upload
from utils.custom_generator import generate_sqlite
from utils.report_generator import generate_datapoint_report

logger = logging.getLogger(__name__)


def _build_date_filter(date_from=None, date_to=None):
    """Build created__gte / created__lt filter kwargs from date strings."""
    date_filter = {}
    if date_from:
        start_date = parser.parse(date_from)
        start_datetime = datetime.combine(start_date, time.min)
        if settings.USE_TZ:
            start_datetime = timezone.make_aware(start_datetime)
        date_filter["created__gte"] = start_datetime
    if date_to:
        end_date = parser.parse(date_to)
        end_datetime = datetime.combine(
            end_date + timedelta(days=1), time.min
        )
        if settings.USE_TZ:
            end_datetime = timezone.make_aware(end_datetime)
        date_filter["created__lt"] = end_datetime
    return date_filter


@with_administration_column_cache
def download_data(
    form: Forms,
    administration_ids: list = None,
    download_type: str = DataDownloadTypes.recent,
    child_form_ids: list = None,
    date_from: str = None,
    date_to: str = None,
    selection_ids: list = None,
    filter_child_form_ids: list = None,
    user: SystemUser = None,
) -> list:
    # Belt-and-suspenders: floors every FormData lookup to the acting
    # user's tenant, so a form id that slipped past request validation
    # (or a future caller of this task) can never surface another
    # tenant's rows, even though `form` itself is trusted by this point.
    # accessible_administration_q then confines the export to the user's own
    # administration subtree, so a client-supplied `administration_ids`
    # (even an ancestor) only narrows it and cannot export out-of-scope rows.
    scoped_form_data = FormData.objects.for_user(user).filter(
        accessible_administration_q(user)
    )
    if child_form_ids is None:
        child_form_ids = []
    # filter_child_form_ids controls which child forms are used when
    # computing the union for date-range filtering. Falls back to
    # child_form_ids when not provided (preserves existing behaviour).
    effective_filter_children = (
        filter_child_form_ids
        if filter_child_form_ids is not None
        else child_form_ids
    )

    if selection_ids:
        data = scoped_form_data.filter(
            form=form,
            id__in=selection_ids,
            is_pending=False,
        ).order_by("id").all()
        data_items = []
        for d in data:
            item = d.to_data_frame
            for child_form in child_form_ids:
                dl = d.children.filter(
                    form_id=child_form,
                    is_pending=False,
                ).order_by("-created").first()
                if dl:
                    item = {**item, **dl.to_data_frame}
                    item["datapoint_name"] = d.name
                    item["created_at"] = d.to_data_frame.get("created_at")
                    item["created_by"] = d.created_by.get_full_name()
                    item["updated_at"] = dl.to_data_frame.get("created_at")
                    item["updated_by"] = dl.created_by.get_full_name()
            data_items.append(item)
        return data_items

    has_date_filter = date_from or date_to
    date_filter = _build_date_filter(date_from, date_to)

    filter_data = {
        "is_pending": False,
    }
    if administration_ids:
        filter_data["administration_id__in"] = administration_ids

    if has_date_filter and effective_filter_children:
        # Include parents with in-range children (by created date) OR
        # parents whose own created date is in range.
        child_filter = {
            "is_pending": False,
            "form_id__in": effective_filter_children,
            **date_filter,
        }
        if administration_ids:
            child_filter["administration_id__in"] = administration_ids
        matched_children = scoped_form_data.filter(**child_filter)
        parent_ids_from_children = set(
            matched_children.values_list("parent_id", flat=True)
        )
        # Parents in date range themselves
        parent_date_filter = {**filter_data, **date_filter}
        parent_ids_in_range = set(
            scoped_form_data.filter(form=form, **parent_date_filter)
            .values_list("id", flat=True)
        )
        # Union: parents with in-range children OR in-range themselves
        all_parent_ids = parent_ids_from_children | parent_ids_in_range
        data = scoped_form_data.filter(
            form=form, id__in=all_parent_ids, **filter_data
        ).order_by("id").all()
    elif has_date_filter:
        # No child forms — filter parents directly by date
        filter_data.update(date_filter)
        data = scoped_form_data.filter(
            form=form, **filter_data
        ).order_by("id").all()
    else:
        # No date filter — existing behavior
        data = scoped_form_data.filter(
            form=form, **filter_data
        ).order_by("id").all()

    data_items = []
    for d in data:
        if download_type == DataDownloadTypes.recent:
            item = d.to_data_frame
            for child_form in child_form_ids:
                dl = d.children.filter(
                    form_id=child_form,
                    is_pending=False,
                    **date_filter,
                ).order_by("-created").first()
                if dl:
                    # merge parent and child data
                    item = {**item, **dl.to_data_frame}
                    # keep datapoint_name and created_at from parent
                    item["datapoint_name"] = d.name
                    item["created_at"] = d.to_data_frame.get("created_at")
                    item["created_by"] = d.created_by.get_full_name()
                    item["updated_at"] = dl.to_data_frame.get("created_at")
                    item["updated_by"] = dl.created_by.get_full_name()
            data_items.append(item)
        if download_type == DataDownloadTypes.all:
            has_children = False
            for child_form in child_form_ids:
                for dl in d.children.filter(
                    form_id=child_form,
                    is_pending=False,
                    **date_filter,
                ).order_by("created").all():
                    has_children = True
                    data_items.append({
                        **d.to_data_frame,
                        **dl.to_data_frame,
                        "datapoint_name": d.name,
                        "created_at": d.to_data_frame.get("created_at"),
                        "created_by": d.created_by.get_full_name(),
                        "updated_at": dl.to_data_frame.get("created_at"),
                        "updated_by": dl.created_by.get_full_name(),
                    })
            if not has_children:
                data_items.append(d.to_data_frame)
    return data_items


def _resolve_base_question_name(col_name: str, question_map: dict):
    if col_name in question_map:
        return col_name
    if '_' in col_name:
        candidate, suffix = col_name.rsplit('_', 1)
        if suffix.isdigit() and candidate in question_map:
            return candidate
    return None


def get_answer_label(answer_values, question_id):
    if (
        answer_values is None
        or answer_values != answer_values
        or pd.isna(answer_values)
    ):
        return answer_values
    if not isinstance(answer_values, str):
        if isinstance(answer_values, float) and answer_values.is_integer():
            answer_values = str(int(answer_values))
        else:
            answer_values = str(answer_values)
    answer_value = answer_values.split("|")
    answer_label = []
    for value in answer_value:
        options = QuestionOptions.objects.filter(
            question_id=question_id, value=value
        ).first()
        if options:
            answer_label.append(options.label)
    return "|".join(answer_label) if answer_label else answer_values


def generate_data_sheet(
    writer: pd.ExcelWriter,
    form: Forms,
    administration_ids: list = None,
    download_type: str = DataDownloadTypes.recent,
    use_label: bool = True,
    child_form_ids: list = None,
    date_from: str = None,
    date_to: str = None,
    selection_ids: list = None,
    filter_child_form_ids: list = None,
    user: SystemUser = None,
) -> None:
    if child_form_ids is None:
        child_form_ids = []
    questions = get_question_names(form=form)
    if len(child_form_ids):
        child_forms = form.children.filter(id__in=child_form_ids).all()
        for child_form in child_forms:
            questions.extend(get_question_names(form=child_form))
    data = download_data(
        form=form,
        administration_ids=administration_ids,
        download_type=download_type,
        child_form_ids=child_form_ids,
        date_from=date_from,
        date_to=date_to,
        selection_ids=selection_ids,
        filter_child_form_ids=filter_child_form_ids,
        user=user,
    )
    if len(data):
        df = pd.DataFrame(data)
        # Create a mapping of base question names to question info for lookup
        question_map = {}
        for question in questions:
            question_id, question_name, question_type = question
            question_map[question_name] = {
                'id': question_id,
                'type': question_type,
                'name': question_name,
            }
        actual_columns = [
            col for col in df.columns if col not in meta_columns
        ]
        # Process labels for option-type questions in-place
        if use_label:
            for col_name in actual_columns:
                base_question_name = _resolve_base_question_name(
                    col_name, question_map
                )
                if base_question_name:
                    question_info = question_map[base_question_name]
                    if question_info['type'] in [
                        QuestionTypes.option,
                        QuestionTypes.multiple_option,
                    ]:
                        df[col_name] = df[col_name].apply(
                            lambda x: get_answer_label(x, question_info['id'])
                        )

        # Build ordered question columns according to form definition schema
        ordered_question_columns = []
        for question in questions:
            question_id, question_name, question_type = question
            indexed_cols = [
                c for c in df.columns
                if c == question_name or re.match(
                    rf"^{re.escape(question_name)}_\d+$", c
                )
            ]
            if indexed_cols:
                indexed_cols.sort(
                    key=lambda c: (
                        int(c.rsplit('_', 1)[1])
                        if '_' in c and c.rsplit('_', 1)[1].isdigit()
                        else 0
                    )
                )
                ordered_question_columns.extend(indexed_cols)
            else:
                df[question_name] = None
                ordered_question_columns.append(question_name)

        final_columns = meta_columns + ordered_question_columns
        # Only include columns that exist in the dataframe
        final_columns = [c for c in final_columns if c in df.columns]
        df = df[final_columns]
        df.to_excel(writer, sheet_name="data", index=False)
        generate_definition_sheet(
            writer=writer,
            form=form,
            child_form_ids=child_form_ids,
        )
    else:
        blank_data_template(form=form, writer=writer)


@with_administration_column_cache
def download_monitoring_data(
    parent_form: Forms,
    child_form: Forms,
    administration_ids: list = None,
    download_type: str = DataDownloadTypes.recent,
    date_from: str = None,
    date_to: str = None,
    selection_ids: list = None,
    user: SystemUser = None,
) -> list:
    date_filter = _build_date_filter(date_from, date_to)
    filter_data = {
        "form": child_form,
        "parent__form": parent_form,
        "parent__isnull": False,
        # Exclude orphaned children whose registration parent was deleted
        # (JOB-580 feedback, decision a): the parent__form join matches
        # soft-deleted parents too, and the frontend has no UI to show or
        # restore a deleted datapoint, so exporting an un-restorable orphan
        # only confuses the operator. deleted_at__isnull=True keeps only
        # children with a live parent.
        "parent__deleted_at__isnull": True,
        "is_pending": False,
    }
    if selection_ids:
        filter_data["parent_id__in"] = selection_ids
    if administration_ids:
        filter_data["parent__administration_id__in"] = administration_ids
    filter_data.update(date_filter)

    # Belt-and-suspenders, matching download_data: floors the query to
    # the acting user's tenant regardless of what child_form/parent_form
    # were resolved to upstream, and confines it to the user's own
    # administration subtree (monitoring rows are scoped by their parent's
    # administration) so a client administration filter only narrows it.
    queryset = FormData.objects.for_user(user).filter(
        accessible_administration_q(user, field="parent__administration")
    ).filter(
        **filter_data
    ).select_related(
        "parent", "parent__administration", "created_by",
        "administration", "updated_by",
    ).prefetch_related(
        # to_data_frame reads each answer's question and question group;
        # prefetch them joined and pre-ordered so the whole sheet is a
        # couple of queries instead of one per answer.
        Prefetch(
            "data_answer",
            queryset=Answers.objects.select_related(
                "question", "question__question_group"
            ).order_by(
                "question__question_group__order", "question__order", "index"
            ),
        )
    )

    if download_type == DataDownloadTypes.recent:
        # Latest monitoring submission per parent. DISTINCT ON picks the
        # newest row per parent in the DB, so the answer prefetch only
        # loads answers for the rows actually exported — not all history,
        # which a Python-side dedup would pull over the wire first.
        monitoring_records = list(
            queryset.order_by("parent_id", "-created").distinct("parent_id")
        )
    else:
        monitoring_records = list(
            queryset.order_by("parent_id", "created")
        )

    data_items = []
    for fd in monitoring_records:
        item = fd.to_data_frame
        item["parent_id"] = fd.parent_id
        # Children with a deleted parent are already excluded by the
        # parent__deleted_at filter above; the None-guard here is just cheap
        # defense so a null FK can never crash the whole download.
        parent = fd.parent
        item["datapoint_name"] = parent.name if parent else None
        parent_admin = parent.administration if parent else None
        item["administration"] = (
            parent_admin.administration_column if parent_admin else None
        )
        data_items.append(item)
    return data_items


def generate_monitoring_data_sheet(
    writer: pd.ExcelWriter,
    parent_form: Forms,
    child_form: Forms,
    administration_ids: list = None,
    download_type: str = DataDownloadTypes.recent,
    use_label: bool = True,
    date_from: str = None,
    date_to: str = None,
    selection_ids: list = None,
    user: SystemUser = None,
) -> None:
    questions = get_question_names(form=child_form)
    data = download_monitoring_data(
        parent_form=parent_form,
        child_form=child_form,
        administration_ids=administration_ids,
        download_type=download_type,
        date_from=date_from,
        date_to=date_to,
        selection_ids=selection_ids,
        user=user,
    )
    if len(data):
        df = pd.DataFrame(data)
        question_map = {}
        for question in questions:
            question_id, question_name, question_type = question
            question_map[question_name] = {
                'id': question_id,
                'type': question_type,
                'name': question_name,
            }
        actual_columns = [
            col for col in df.columns
            if col not in monitoring_meta_columns
        ]

        if use_label:
            for col_name in actual_columns:
                base_question_name = _resolve_base_question_name(
                    col_name, question_map
                )
                if base_question_name:
                    question_info = question_map[base_question_name]
                    if question_info['type'] in [
                        QuestionTypes.option,
                        QuestionTypes.multiple_option,
                    ]:
                        df[col_name] = df[col_name].apply(
                            lambda x: get_answer_label(
                                x, question_info['id']
                            )
                        )

        # Build ordered question columns according to form definition schema
        ordered_question_columns = []
        for question in questions:
            question_id, question_name, question_type = question
            indexed_cols = [
                c for c in df.columns
                if c == question_name or re.match(
                    rf"^{re.escape(question_name)}_\d+$", c
                )
            ]
            if indexed_cols:
                indexed_cols.sort(
                    key=lambda c: (
                        int(c.rsplit('_', 1)[1])
                        if '_' in c and c.rsplit('_', 1)[1].isdigit()
                        else 0
                    )
                )
                ordered_question_columns.extend(indexed_cols)
            else:
                df[question_name] = None
                ordered_question_columns.append(question_name)

        final_columns = monitoring_meta_columns + ordered_question_columns
        # Only include columns that exist in the dataframe
        final_columns = [c for c in final_columns if c in df.columns]
        df = df[final_columns]
        df.to_excel(writer, sheet_name="data", index=False)
        generate_definition_sheet(
            writer=writer,
            form=child_form,
        )
    else:
        blank_data_template(form=child_form, writer=writer)


def _sanitize_form_name(name: str, form_id: int = None) -> str:
    safe = re.sub(r'[^a-z0-9_-]', '_', name.lower())
    safe = re.sub(r'_+', '_', safe).strip('_')
    if form_id is not None:
        safe = f"{safe}_{form_id}"
    return safe


def _write_context_sheet(
    writer, form, monitoring_forms, job,
    administration_name, date_from, date_to,
):
    context = [
        {"context": "Form Name", "value": form.name},
        {
            "context": "Monitoring Form(s)",
            "value": ", ".join(
                [f.name for f in monitoring_forms]
            ) if len(monitoring_forms) else "-"
        },
        {
            "context": "Download Date",
            "value": update_date_time_format(job.created),
        },
        {
            "context": "Administration",
            "value": (
                ",".join(administration_name)
                if isinstance(administration_name, list)
                else administration_name
            ),
        },
    ]
    if date_from or date_to:
        date_range_str = (
            f"{date_from or 'beginning'} to {date_to or 'present'}"
        )
        context.append(
            {"context": "Date Range Filter", "value": date_range_str}
        )
    context = (
        pd.DataFrame(context)
        .groupby(["context", "value"], sort=False)
        .first()
    )
    context.to_excel(writer, sheet_name="context", startrow=0, header=False)
    workbook = writer.book
    worksheet = writer.sheets["context"]
    fmt = workbook.add_format(
        {
            "align": "left",
            "bold": False,
            "border": 0,
        }
    )
    worksheet.set_column("A:A", 20, fmt)
    worksheet.set_column("B:B", 30, fmt)
    merge_format = workbook.add_format(
        {
            "bold": True,
            "border": 1,
            "align": "center",
            "valign": "vcenter",
            "fg_color": "#45add9",
            "color": "#ffffff",
        }
    )
    worksheet.merge_range("A1:B1", "Context", merge_format)


def _resolve_administration(kwargs):
    administration_ids = False
    administration_name = "All Administration Level"
    if kwargs.get("administration"):
        administration = Administration.objects.get(
            pk=kwargs.get("administration")
        )
        if administration.path:
            filter_path = "{0}{1}.".format(
                administration.path, administration.id
            )
        else:
            filter_path = f"{administration.id}."
        administration_ids = list(
            Administration.objects.filter(
                path__startswith=filter_path
            ).values_list("id", flat=True)
        )
        administration_ids.append(administration.id)
        administration_name = list(
            Administration.objects.filter(
                path__startswith=filter_path
            ).values_list("name", flat=True)
        )
    return administration_ids, administration_name


def _generate_excel_download(job, **kwargs):
    file_path = "./tmp/{0}".format(job.result)
    if os.path.exists(file_path):
        os.remove(file_path)
    administration_ids, administration_name = _resolve_administration(kwargs)
    form = Forms.objects.get(pk=job.info.get("form_id"))
    download_type = kwargs.get("download_type", DataDownloadTypes.recent)
    use_label = kwargs.get("use_label", True)
    child_form_ids = job.info.get("child_form_ids", [])
    selection_ids = job.info.get("selection_ids", [])
    date_from = kwargs.get("date_from")
    date_to = kwargs.get("date_to")

    with pd.ExcelWriter(file_path, engine="xlsxwriter") as writer:
        generate_data_sheet(
            writer=writer,
            form=form,
            administration_ids=administration_ids,
            download_type=download_type,
            use_label=use_label,
            child_form_ids=child_form_ids,
            date_from=date_from,
            date_to=date_to,
            selection_ids=selection_ids or None,
            user=job.user,
        )
        monitoring_forms = form.children.filter(pk__in=child_form_ids).all()
        _write_context_sheet(
            writer, form, monitoring_forms, job,
            administration_name, date_from, date_to,
        )
    url = upload(file=file_path, folder="download")
    return url


def _generate_zip_download(job, **kwargs):
    zip_path = "./tmp/{0}".format(job.result)
    if os.path.exists(zip_path):
        os.remove(zip_path)
    administration_ids, administration_name = _resolve_administration(kwargs)
    form = Forms.objects.get(pk=job.info.get("form_id"))
    download_type = kwargs.get("download_type", DataDownloadTypes.recent)
    use_label = kwargs.get("use_label", True)
    child_form_ids = job.info.get("child_form_ids", [])
    child_forms = form.children.filter(pk__in=child_form_ids).all()
    selection_ids = job.info.get("selection_ids", [])
    date_from = kwargs.get("date_from")
    date_to = kwargs.get("date_to")

    # Unique token for intermediate scratch files so concurrent download
    # jobs (and parallel test workers sharing ./tmp) never clobber each
    # other's Excel files mid-zip. job.id alone is not enough under
    # --parallel, where each worker DB reuses the same ids.
    scratch = uuid.uuid4().hex
    tmp_files = []
    try:
        with zipfile.ZipFile(zip_path, 'w', zipfile.ZIP_DEFLATED) as zf:
            # Registration Excel
            reg_name = _sanitize_form_name(form.name)
            reg_path = f"./tmp/reg_{scratch}.xlsx"
            tmp_files.append(reg_path)
            with pd.ExcelWriter(reg_path, engine="xlsxwriter") as rw:
                generate_data_sheet(
                    writer=rw,
                    form=form,
                    administration_ids=administration_ids,
                    download_type=download_type,
                    use_label=use_label,
                    child_form_ids=[],
                    date_from=date_from,
                    date_to=date_to,
                    selection_ids=selection_ids or None,
                    # Pass child_form_ids so registrations whose monitoring
                    # falls within the date range are included even when the
                    # registration itself was created before date_from.
                    filter_child_form_ids=child_form_ids,
                    user=job.user,
                )
                _write_context_sheet(
                    rw, form, child_forms, job,
                    administration_name, date_from, date_to,
                )
            zf.write(reg_path, f"{reg_name}.xlsx")

            # One Excel per monitoring form
            for child_form in child_forms:
                child_name = _sanitize_form_name(
                    child_form.name, form_id=child_form.id
                )
                child_path = (
                    f"./tmp/child_{child_form.id}_{scratch}.xlsx"
                )
                tmp_files.append(child_path)
                with pd.ExcelWriter(
                    child_path, engine="xlsxwriter"
                ) as cw:
                    generate_monitoring_data_sheet(
                        writer=cw,
                        parent_form=form,
                        child_form=child_form,
                        administration_ids=administration_ids,
                        download_type=download_type,
                        use_label=use_label,
                        date_from=date_from,
                        date_to=date_to,
                        selection_ids=selection_ids or None,
                        user=job.user,
                    )
                zf.write(child_path, f"{child_name}.xlsx")

        url = upload(file=zip_path, folder="download")
        return url
    finally:
        for f in tmp_files:
            if os.path.exists(f):
                os.remove(f)


def job_generate_data_download(job_id, **kwargs):
    job = Jobs.objects.get(pk=job_id)
    child_form_ids = job.info.get("child_form_ids", [])
    if child_form_ids:
        return _generate_zip_download(job, **kwargs)
    else:
        return _generate_excel_download(job, **kwargs)


def _latest_monitoring_children(main_fd, child_forms):
    """Latest non-pending submission per child form for a parent datapoint.

    The datapoint report has one column per parent, so each monitoring form
    must contribute a single inspection. Picking the most recent submission
    keeps the report matching the current inspection instead of merging
    answers (and photos/captions) from every past one.
    ponytail: latest-per-form mirrors the Excel monitoring export default.
    """
    children = []
    for child_form in child_forms:
        latest = (
            main_fd.children.filter(form=child_form, is_pending=False)
            .order_by("-created")
            .first()
        )
        if latest:
            children.append(latest)
    return children


def transform_form_data_for_report(
    form: Forms,
    selection_ids: list = None,
    child_form_ids: list = [],
    user: SystemUser = None,
):
    """
    Transform form data from database into the format expected by the
    report generator, supporting repeatable question groups by cloning
    the group for each repeat instance and mapping answers by index.

    When selection_ids is provided, FormData is queried by ID only
    (without form filter) to support selection of child form data directly.
    This ensures all available answers for each selection_id are included.
    """
    # Belt-and-suspenders, matching download_data: floors every FormData
    # lookup below to the acting user's tenant AND their own administration
    # subtree, so client-supplied selection_ids from another administration
    # cannot be exported.
    scoped_form_data = FormData.objects.for_user(user).filter(
        accessible_administration_q(user)
    )
    try:
        forms = [form]
        child_forms = list(form.children.all())
        if child_form_ids and len(child_form_ids):
            child_forms = [f for f in child_forms if f.id in child_form_ids]
            forms.extend(child_forms)

        # When selection_ids is provided, query by ID only (no form filter)
        # This allows child form data IDs to be included directly
        if selection_ids and len(selection_ids):
            main_form_data_queryset = scoped_form_data.filter(
                id__in=selection_ids, is_pending=False
            )
            # Also include forms from the selected FormData to ensure
            # all relevant question groups are processed
            selected_form_ids = set(
                main_form_data_queryset.values_list("form_id", flat=True)
            )
            for form_id in selected_form_ids:
                if form_id != form.id and form_id not in [f.id for f in forms]:
                    try:
                        additional_form = Forms.objects.get(pk=form_id)
                        forms.append(additional_form)
                    except Forms.DoesNotExist:
                        pass
                        # If a referenced form no longer exists, skip it
        else:
            main_form_data_queryset = scoped_form_data.filter(
                form=form, is_pending=False
            )
        main_form_data = main_form_data_queryset.order_by("id").all()
        form_data_instances = list(main_form_data)

        question_groups = []
        # Remember which form each group belongs to, so the report can label
        # a section with its monitoring form name. Without it, groups from
        # different monitoring forms stack in one column with no divider and
        # a reader reads one form's answers as another form's inspection.
        group_form_names = {}
        for f in forms:
            form_question_groups = f.form_question_group.order_by(
                "order"
            ).all()
            for qg in form_question_groups:
                question_groups.append(qg)
                group_form_names[qg.id] = f.name

        result = []

        for question_group in question_groups:
            questions = question_group.question_group_question.order_by(
                "order"
            ).all()
            is_repeatable = getattr(question_group, "repeatable", False)

            if is_repeatable:
                # For each parent FormData,
                # find max repeat index for this group
                max_repeats = 0
                # Map: parent_form_data_id -> max index for this group
                parent_max_index = {}
                for main_fd in form_data_instances:
                    # Get all answers for this group and parent
                    answers = []
                    for q in questions:
                        answers.extend(
                            q.question_answer.filter(data=main_fd).all()
                        )
                        # Latest submission per monitoring form only, so a
                        # datapoint's past inspections don't inflate the count.
                        for child_fd in _latest_monitoring_children(
                            main_fd, child_forms
                        ):
                            answers.extend(
                                q.question_answer.filter(data=child_fd).all()
                            )
                    # Find max index for this parent
                    indices = [
                        a.index
                        for a in answers
                        if hasattr(a, "index") and a.index is not None
                    ]
                    max_idx = max(indices) if indices else 0
                    parent_max_index[main_fd.id] = max_idx
                    if max_idx > max_repeats:
                        max_repeats = max_idx
                # For each repeat index, clone the group
                for repeat_idx in range(max_repeats + 1):
                    group_data = {
                        "name": (
                            f"{question_group.label or question_group.name} "
                            f"[{repeat_idx + 1}]"
                        ),
                        "form_name": group_form_names[question_group.id],
                        "questions": [],
                    }
                    for question in questions:
                        answer_values = [""] * len(form_data_instances)
                        # For each parent FormData,
                        # get answer for this repeat index
                        for fd_idx, main_fd in enumerate(form_data_instances):
                            # Check parent and children
                            answer = question.question_answer.filter(
                                data=main_fd, index=repeat_idx
                            ).first()
                            if not answer:
                                # Only the latest inspection per monitoring
                                # form, so photos/captions aren't pulled from
                                # earlier submissions of the same datapoint.
                                for child_fd in _latest_monitoring_children(
                                    main_fd, child_forms
                                ):
                                    answer = (
                                        question.question_answer.filter(
                                            data=child_fd, index=repeat_idx
                                        ).first()
                                    )
                                    if answer:
                                        break
                            if answer:
                                # Format answer as before
                                if question.type == QuestionTypes.geo:
                                    value = ",".join(map(str, answer.options))
                                elif question.type in [
                                    QuestionTypes.option,
                                    QuestionTypes.multiple_option,
                                ]:
                                    options = answer.question.options.filter(
                                        value__in=answer.options
                                    ).all()
                                    value = (
                                        "|".join(
                                            [opt.label for opt in options]
                                        )
                                        if options
                                        else ""
                                    )
                                elif question.type == QuestionTypes.date:
                                    value = ""
                                    if (
                                        isinstance(answer.name, str)
                                        and answer.name
                                    ):
                                        try:
                                            date_obj = parser.parse(
                                                answer.name
                                            )
                                            value = date_obj.strftime(
                                                "%B %d, %Y"
                                            )
                                        except (
                                            ImportError,
                                            ValueError,
                                            TypeError,
                                        ):
                                            value = str(answer.name)
                                elif question.type in [
                                    QuestionTypes.input,
                                    QuestionTypes.text,
                                    QuestionTypes.image,
                                    QuestionTypes.autofield,
                                    QuestionTypes.cascade,
                                    QuestionTypes.attachment,
                                    QuestionTypes.signature,
                                ]:
                                    value = answer.name or ""
                                else:
                                    value = (
                                        answer.value
                                        if answer.value is not None
                                        else ""
                                    )
                                answer_values[fd_idx] = str(value)
                        if any(
                            value.strip() for value in answer_values if value
                        ):
                            question_data = {
                                "question": question.label,
                                "answers": answer_values,
                            }
                            group_data["questions"].append(question_data)
                    if group_data["questions"]:
                        result.append(group_data)
            else:
                # Non-repeatable group: original logic
                group_data = {
                    "name": question_group.label or question_group.name,
                    "form_name": group_form_names[question_group.id],
                    "questions": [],
                }
                for question in questions:
                    answer_values = [""] * len(form_data_instances)
                    all_form_data_ids = []
                    for main_fd in main_form_data:
                        all_form_data_ids.append(main_fd.id)
                        # Latest submission per monitoring form only: older
                        # inspections of the same datapoint must not leak into
                        # this column (last-write-wins would show stale data).
                        for child_fd in _latest_monitoring_children(
                            main_fd, child_forms
                        ):
                            all_form_data_ids.append(child_fd.id)
                    answers = question.question_answer.filter(
                        data__id__in=all_form_data_ids
                    ).select_related("data")
                    # Build mapping from FormData ID to index
                    # Include both the FormData IDs and their parent IDs
                    # to support both direct child selection and parent lookup
                    fd_id_to_index = {
                        fd.id: idx
                        for idx, fd in enumerate(form_data_instances)
                    }
                    for answer in answers:
                        # First try direct lookup by answer's FormData ID
                        form_data_index = fd_id_to_index.get(answer.data.id)
                        # If not found and answer has parent, try parent lookup
                        if form_data_index is None and answer.data.parent:
                            form_data_index = fd_id_to_index.get(
                                answer.data.parent.id
                            )
                        if form_data_index is None:
                            continue
                        if question.type == QuestionTypes.geo:
                            value = ",".join(map(str, answer.options))
                        elif question.type in [
                            QuestionTypes.option,
                            QuestionTypes.multiple_option,
                        ]:
                            options = answer.question.options.filter(
                                value__in=answer.options
                            ).all()
                            value = (
                                "|".join([opt.label for opt in options])
                                if options
                                else ""
                            )
                        elif question.type == QuestionTypes.date:
                            value = ""
                            if isinstance(answer.name, str) and answer.name:
                                try:
                                    date_obj = parser.parse(answer.name)
                                    value = date_obj.strftime("%B %d, %Y")
                                except (
                                    ImportError, ValueError, TypeError
                                ):  # pragma: no cover
                                    value = str(answer.name)
                        elif question.type in [
                            QuestionTypes.input,
                            QuestionTypes.text,
                            QuestionTypes.image,
                            QuestionTypes.autofield,
                            QuestionTypes.cascade,
                            QuestionTypes.attachment,
                            QuestionTypes.signature,
                        ]:
                            value = answer.name or ""
                        elif question.type == QuestionTypes.cascade:
                            if answer.value:
                                admin = Administration.objects.filter(
                                    pk=answer.value
                                ).first()
                                value = (
                                    admin.name if admin else str(answer.value)
                                )
                            else:
                                value = ""
                        else:
                            value = (
                                answer.value
                                if answer.value is not None
                                else ""
                            )
                        answer_values[form_data_index] = str(value)
                    if any(value.strip() for value in answer_values if value):
                        question_data = {
                            "question": question.label,
                            "answers": answer_values,
                        }
                        group_data["questions"].append(question_data)
                if group_data["questions"]:
                    result.append(group_data)
        return result
    except Exception as e:
        logger.error(
            f"Error transforming form data: {str(e)}"
        )  # pragma: no cover
        return []


def job_generate_data_report(job_id: int, **kwargs):
    try:
        job = Jobs.objects.get(pk=job_id)
        form_id = kwargs.get("form_id")
        selection_ids = kwargs.get("selection_ids", [])  # noqa: F841
        child_form_ids = kwargs.get("child_form_ids", [])

        # Get the form. Scope the metadata query to the acting user's own
        # administrations too (selection_ids is client-supplied), so the
        # report's names/dates/submitters cannot leak out-of-scope rows and
        # stay aligned with transform_form_data_for_report below.
        form = Forms.objects.get(pk=form_id)
        form_data = form.form_form_data.filter(
            is_pending=False,
            pk__in=selection_ids,
        ).filter(
            accessible_administration_q(job.user)
        ).order_by("id").all()

        display_names = [
            fd.name for fd in form_data
        ]
        device_identifiers = [
            "Mobile Device" if fd.submitter else "Webform"
            for fd in form_data
        ]
        submission_dates = [
            update_date_time_format(fd.created) for fd in form_data
        ]
        submitters = [
            fd.submitter if fd.submitter else fd.created_by.get_full_name()
            for fd in form_data
        ]
        # form_version is an array of form.version based on number of form_data
        form_versions = [form.version] * len(form_data)

        # Clean up any existing file
        temp_file_path = f"./tmp/{job.result}"
        if os.path.exists(temp_file_path):
            os.remove(temp_file_path)

        # Generate dynamic data from database
        form_data = transform_form_data_for_report(
            form=form,
            selection_ids=selection_ids,
            child_form_ids=child_form_ids,
            user=job.user,
        )

        # Fallback to empty list if no data found
        if not form_data:
            logger.warning(f"No data found for form_id {form_id}")
            form_data = []
        # Add Datapoint information
        datapoint_info = {
            "questions": [
                {"question": "Display Name", "answers": display_names},
                {
                    "question": "Device identifier",
                    "answers": device_identifiers
                },
                {
                    "question": "Submission Date",
                    "answers": submission_dates,
                },
                {"question": "Submitter", "answers": submitters},
                {"question": "Form version", "answers": form_versions},
            ],
        }
        form_data.insert(0, datapoint_info)

        # Generate the report file
        file_path = generate_datapoint_report(
            form_data,
            file_path=temp_file_path,
            form_name=form.name,
            display_names=display_names,
        )
        url = upload(file=file_path, folder="download_datapoint_report")
        return url
    except Forms.DoesNotExist:
        logger.error(f"Form with ID {form_id} not found")
        return []


def job_generate_data_download_result(task):
    job = Jobs.objects.get(task_id=task.id)
    job.attempt = job.attempt + 1
    if task.success:
        job.status = JobStatus.done
        job.available = timezone.now()
    else:
        job.status = JobStatus.failed
    job.save()


def generate_registration_datapoint_files(record_ids):
    """Write storage/datapoints/<uuid>.json for bulk-seeded registration
    datapoints and refresh the materialized views, once, off the seed path.

    One storage write per datapoint is unavoidable (each blob is a distinct
    file), but the materialized-view refresh runs a SINGLE time for the whole
    batch — a per-record refresh previously exhausted Postgres connection
    slots (see v1_data.tasks.finalize_batch_approval). Idempotent:
    save_to_file overwrites the same blob, so a re-delivered task simply
    regenerates it. (JOB-580 feedback.)
    """
    if settings.TEST_ENV:
        return
    records = (
        FormData.objects.filter(id__in=record_ids, parent__isnull=True)
        .select_related("form")
        .iterator()
    )
    wrote = False
    for data in records:
        data.save_to_file
        wrote = True
    if wrote:
        refresh_materialized_data()


def seed_data_job(job_id):
    try:
        job = Jobs.objects.get(pk=job_id)
        result = seed_excel_data(job)
    except UnsavedRowsError as error:
        send_upload_errors(
            job,
            [
                {
                    "cell": f"row {row}",
                    "error_message": (
                        "This row could not be saved, so nothing was. Its "
                        "record or registration may have been deleted, or "
                        "is outside your area."
                    ),
                }
                for row in error.rows
            ],
        )
        return False
    except Exception:
        # logger.exception attaches the full traceback (and feeds it to
        # Sentry), so a seed failure is no longer a bare "Unknown error …"
        # one-liner with no stack — which is what made a KeyError here a
        # silent, undiagnosable upload failure.
        logger.exception("Error seed data job (job_id=%s)", job_id)
        return False
    # seed_excel_data returns the seeded records, or None when the upload
    # had no changes (it already sent the "No Data Updates" email). Report
    # the count so seed_data_job_result only sends the "New Data Submission"
    # email when records were actually created -- a no-change upload must
    # not trigger a second email.
    return len(result) if result else 0


def claim_job_result(task_id, success):
    """Atomically move a job from on_progress to its terminal state.

    django-q re-delivers a task whenever it is not acknowledged in time
    (ack timeout, or the worker being recycled on a rolling deploy), and
    the result hook fires on *every* delivery. Without an atomic claim the
    hook re-sends emails and spawns duplicate follow-up jobs on each
    delivery -- this is exactly what flooded prod with 368 "No Data
    Updates" emails from only two uploads.

    Returns the Jobs row for the single delivery that wins the claim, or
    None if another delivery already finalized it -- callers MUST no-op on
    None so side effects happen at most once per job.
    """
    terminal = JobStatus.done if success else JobStatus.failed
    fields = {"status": terminal, "attempt": F("attempt") + 1}
    if success:
        fields["available"] = timezone.now()
    claimed = Jobs.objects.filter(
        task_id=task_id, status=JobStatus.on_progress
    ).update(**fields)
    if not claimed:
        return None
    return Jobs.objects.filter(task_id=task_id).first()


def seed_data_job_result(task):
    # seed_data_job returns the number of records seeded, 0 for a no-change
    # upload (whose "No Data Updates" email was already sent), or False on a
    # caught error. task.success is False only on an uncaught failure or
    # timeout. Mark the job done/failed accordingly, and send the "New Data
    # Submission" email only when records were actually created.
    result = task.result
    errored = (result is False) or (not task.success)
    job = claim_job_result(task.id, not errored)
    if job is None or errored or not result:
        return
    is_super_admin = job.user.is_superuser
    form_id = job.info.get("form")
    form = Forms.objects.filter(pk=int(form_id)).first()
    file = job.info.get("file")
    storage.download(f"upload/{file}")
    df = pd.read_excel(f"./tmp/{file}", sheet_name="data")
    subject = (
        "New Data Uploaded"
        if is_super_admin
        else "New Request @{0}".format(job.user.get_full_name())
    )
    data = {
        "subject": subject,
        "title": "New Data Submission",
        "send_to": [job.user.email],
        "user": job.user,
        "listing": [
            {
                "name": "Upload Date",
                "value": job.created.strftime("%m-%d-%Y, %H:%M:%S"),
            },
            {"name": "Questionnaire", "value": form.name},
            {"name": "Number of Records", "value": df.shape[0]},
        ],
        "is_super_admin": is_super_admin,
    }
    send_email(context=data, type=EmailTypes.new_request)


def send_upload_errors(job, errors):
    """Email the uploader why nothing of the file was saved."""
    form = Forms.objects.filter(pk=int(job.info.get("form"))).first()
    file = job.info.get("file")
    df = pd.read_excel(f"./tmp/{file}", sheet_name="data")
    error_list = pd.DataFrame(errors)
    error_list = error_list[
        list(filter(lambda x: x != "error", list(error_list)))
    ]
    error_file = f"./tmp/error-{job.id}.csv"
    error_list.to_csv(error_file, index=False)
    data = {
        "send_to": [job.user.email],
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
    send_email(
        context=data,
        type=EmailTypes.upload_error,
        path=error_file,
        content_type="text/csv",
    )


def validate_excel(job_id):
    job = Jobs.objects.get(pk=job_id)
    storage.download(f"upload/{job.info.get('file')}")
    data = validate(
        job.info.get("form"),
        job.info.get("administration"),
        f"./tmp/{job.info.get('file')}",
    )

    if len(data):
        send_upload_errors(job, data)
        return False
    return True


def validate_excel_result(task):
    # Idempotency guard: django-q can deliver this hook more than once for
    # the same upload. Only the delivery that wins the claim may spawn the
    # seed_data job, otherwise a single valid upload fans out into one
    # seed_data job (and one email) per re-delivery.
    #
    # Gate on task.success too, not just task.result: on a timeout or
    # uncaught failure django-q sets success=False and leaves an error
    # string in result (which is truthy), so keying off result alone would
    # mark the job done and spawn a seed_data job from a run that never
    # actually validated the file.
    valid = bool(task.success) and bool(task.result)
    job = claim_job_result(task.id, valid)
    if job is None or not valid:
        return
    job_info = job.info
    job_info.update({"ref_job_id": job.id})
    new_job = Jobs.objects.create(
        result=job.info.get("file"),
        type=JobTypes.seed_data,
        status=JobStatus.on_progress,
        user=job.user,
        info=job_info,
    )
    task_id = async_task(
        "api.v1.v1_jobs.job.seed_data_job",
        new_job.id,
        hook="api.v1.v1_jobs.job.seed_data_job_result",
    )
    new_job.task_id = task_id
    new_job.save()


def set_bulk_upload_job(job_id, job_status, result=None):
    """Record the outcome on the Jobs row.

    Every exit from the upload handler goes through here. The row is
    updated by queryset rather than loaded and saved so that a status
    written by one path cannot be overwritten by a stale copy from
    another.
    """
    fields = {"status": job_status}
    if result:
        fields["result"] = result
    Jobs.objects.filter(pk=job_id).update(**fields)


def handle_administrations_bulk_upload(
    filename, user_id, upload_time, job_id
):
    user = SystemUser.objects.get(id=user_id)
    set_bulk_upload_job(job_id, JobStatus.on_progress)
    storage.download(f"upload/{filename}")
    file_path = f"./tmp/{filename}"
    errors = validate_administrations_bulk_upload(
        file_path, tenant=user.tenant
    )
    xlsx = pd.ExcelFile(file_path)
    if "data" not in xlsx.sheet_names:
        logger.error(f"Sheet 'data' not found in {filename}")
        send_email(
            context={
                "send_to": [user.email],
                "user": user,
                "listing": [
                    {
                        "name": "Upload Date",
                        "value": upload_time.strftime("%m-%d-%Y, %H:%M:%S"),
                    },
                    {
                        "name": "Questionnaire",
                        "value": "Administrative List",
                    },
                    {
                        "name": "Error",
                        "value": 'Sheet "data" not found',
                    },
                ],
            },
            type=EmailTypes.upload_error,
        )
        set_bulk_upload_job(job_id, JobStatus.failed)
        return
    df = pd.read_excel(file_path, sheet_name="data")
    email_context = {
        "send_to": [user.email],
        "user": user,
        "listing": [
            {
                "name": "Upload Date",
                "value": upload_time.strftime("%m-%d-%Y, %H:%M:%S"),
            },
            {
                "name": "Questionnaire",
                "value": "Administrative List",
            },
            {"name": "Number of Records", "value": df.shape[0]},
        ],
    }
    if len(errors):
        logger.error(errors)
        error_file = (
            "./tmp/administration-error-"
            f"{upload_time.strftime('%Y%m%d%H%M%S')}-{user.id}.csv"
        )
        error_list = pd.DataFrame(errors)
        error_list.to_csv(error_file, index=False)
        send_email(
            context=email_context,
            type=EmailTypes.upload_error,
            path=error_file,
            content_type="text/csv",
        )
        set_bulk_upload_job(job_id, JobStatus.failed, result=error_file)
        return
    seed_administration_data(file_path, tenant=user.tenant)
    # The uploader's tenant, not the root file: that is the one its devices
    # download, so regenerating anything else leaves them stale.
    generate_sqlite(Administration, tenant=user.tenant)
    send_email(context=email_context, type=EmailTypes.administration_upload)
    set_bulk_upload_job(job_id, JobStatus.done)


def handle_master_data_bulk_upload_failure(task: Task):
    if task.success:
        return
    logger.error(
        {
            "error": "Failed running background job",
            "id": task.id,
            "name": task.name,
            "started": task.started,
            "stopped": task.stopped,
            "args": task.args,
            "kwargs": task.kwargs,
            "body": task.result,
        }
    )


def handle_entities_error_upload(
    errors: list,
    email_context: dict,
    user: SystemUser,
    upload_time: timezone.datetime,
):
    logger.error(errors)
    error_file = (
        "./tmp/entity-error-"
        f"{upload_time.strftime('%Y%m%d%H%M%S')}-{user.id}.csv"
    )
    error_list = pd.DataFrame(errors)
    error_list.to_csv(error_file, index=False)
    send_email(
        context=email_context,
        type=EmailTypes.upload_error,
        path=error_file,
        content_type="text/csv",
    )


def handle_entities_bulk_upload(filename, user_id, upload_time):
    user = SystemUser.objects.get(id=user_id)
    storage.download(f"upload/{filename}")
    file_path = f"./tmp/{filename}"
    errors = validate_entity_file(file_path, tenant=user.tenant)
    email_context = {
        "send_to": [user.email],
        "user": user,
        "listing": [
            {
                "name": "Upload Date",
                "value": upload_time.strftime("%m-%d-%Y, %H:%M:%S"),
            },
            {
                "name": "Questionnaire",
                "value": "Entity List",
            },
        ],
    }
    if len(errors):
        handle_entities_error_upload(errors, email_context, user, upload_time)
        return
    errors = validate_entity_data(file_path, tenant=user.tenant)
    if len(errors):
        handle_entities_error_upload(errors, email_context, user, upload_time)
        return
    generate_sqlite(EntityData, tenant=user.tenant)
