# Create your views here.
import json
import re
from uuid import uuid4

from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import (
    extend_schema,
    extend_schema_view,
    OpenApiParameter,
    inline_serializer,
)

from rest_framework import status, serializers, viewsets
from rest_framework.decorators import api_view, permission_classes, action
from rest_framework.generics import get_object_or_404
from rest_framework.parsers import MultiPartParser
from rest_framework.permissions import IsAuthenticated, AllowAny
from utils.custom_permissions import FormBuilderAccess, IsCurator
from rest_framework.response import Response

from django.conf import settings
from django.core.files.storage import FileSystemStorage
from django.db.models import Q
from django.http import HttpResponse
from django.utils import timezone as tz
from django_q.tasks import async_task

from api.v1.v1_data.models import Answers, FormData
from api.v1.v1_forms.constants import (
    FormStatus,
    FormTypes,
    _CAMEL_FIELDS,
)
from api.v1.v1_forms.functions import (
    create_published_version,
    export_form_definition,
    get_published_forms_payload,
    normalize_form_definition,
    restore_from_snapshot,
    save_form,
    store_version_snapshot,
    duplicate_form as _duplicate_form,
    validate_form_definition,
    validate_form_payload,
)
from api.v1.v1_forms.services.xlsform_export import (
    generate_xlsform,
    generate_administration_csv,
)
from api.v1.v1_forms.models import FormCategory, Forms
from api.v1.v1_forms.services.form_library import (
    clone_family,
    get_library_form,
    promote_family,
)
from api.v1.v1_forms.serializers import (
    FormCategorySerializer,
    LibraryFormSerializer,
    FormPublishedVersionSerializer,
    ListFormSerializer,
    WebFormDetailSerializer,
    FormDataSerializer,
    FormApproverRequestSerializer,
    FormApproverResponseSerializer,
    FormDetailSerializer,
    FormUpdateRequestSerializer,
    ImportPreflightSerializer,
    ImportFormSerializer,
    XLSFormImportPreflightSerializer,
    XLSFormImportSerializer,
)
from api.v1.v1_forms.services.xlsform_import import (
    parse_xlsform,
    validate_preflight as validate_xlsform_preflight,
)
from api.v1.v1_jobs.constants import JobStatus, JobTypes
from api.v1.v1_jobs.models import Jobs
from api.v1.v1_profile.constants import FeatureAccessTypes
from api.v1.v1_profile.models import (
    Administration,
    DataAccessTypes,
    UserRole,
)
from api.v1.v1_data.functions import get_cache, create_cache
from utils.custom_pagination import Pagination
from utils.custom_serializer_fields import validate_serializers_message
import utils.storage as storage


def _form_detail_from_snapshot(form, pv):
    """Build a FormDetailSerializer-compatible dict from a snapshot.

    Used by retrieve() and update() for published forms. Resolves in ≤ 3 DB
    queries: form row (already loaded) + latest snapshot (pv) + one batch
    Answers query for disable_delete flags (NF-8).
    """
    schema = pv.schema
    all_q_ids = [
        q["id"]
        for g in schema.get("question_group", [])
        for q in g.get("question", [])
    ]
    answered_q_ids = (
        set(
            Answers.objects.filter(question_id__in=all_q_ids)
            .values_list("question_id", flat=True)
            .distinct()
        )
        if all_q_ids
        else set()
    )
    latest_pv = form.published_versions.order_by("-version").first()

    question_groups = []
    for g in schema.get("question_group", []):
        questions = []
        for q in g.get("question", []):
            type_str = q.get("type", "").lower()
            if type_str == "administration":
                type_str = "cascade"
            # Pass the snapshot question through whole. A whitelist here
            # silently drops whatever _build_schema_snapshot writes but the
            # list forgets — that is how `center`, `columns`, `limit`,
            # `tree_option`, `disabled`, `hidden_string`,
            # `required_double_entry`, `addon_before`, `addon_after` and
            # `data_api_url` went missing from published-form responses.
            q_dict = {
                **q,
                "type": type_str,
                "meta": q.get("meta", False),
                "required": q.get("required", True),
                "dependency_rule": q.get("dependency_rule", "AND"),
                "display_only": q.get("display_only", False),
                "option": q.get("option", []),
                "disable_delete": (
                    True if q["id"] in answered_q_ids else None
                ),
            }
            questions.append(
                {k: v for k, v in q_dict.items() if v is not None}
            )
        question_groups.append(
            {
                "id": g["id"],
                "name": g.get("name"),
                "label": g.get("label"),
                "order": g.get("order"),
                "repeatable": g.get("repeatable", False),
                "repeat_text": g.get("repeat_text"),
                "translations": g.get("translations"),
                "question": questions,
            }
        )

    return {
        "id": form.id,
        "name": schema.get("name", form.name),
        "description": schema.get("description"),
        "version": form.version,
        "latest_version": (latest_pv.version if latest_pv else form.version),
        "status": FormStatus.FieldStr.get(form.status, "draft"),
        "published_at": (
            form.published_at.isoformat() if form.published_at else None
        ),
        "active_version_id": form.active_version_id,
        "type": form.type,
        "approval_instructions": schema.get("approval_instructions"),
        "parent": form.parent_id,
        "languages": schema.get("languages"),
        "default_language": schema.get("default_language"),
        "translations": schema.get("translations"),
        "question_group": question_groups,
    }


# Question fields that change casing between the editor (camelCase) and the
# backend (snake_case) — used by both _normalize_editor_payload (in) and
# _to_editor_format (out).
_SNAKE_TO_CAMEL_Q = {
    "short_label": "short_label",
    "display_only": "displayOnly",
    "dependency_rule": "dependencyRule",
    "hidden_string": "hiddenString",
    "required_double_entry": "requiredDoubleEntry",
    "addon_before": "addonBefore",
    "addon_after": "addonAfter",
    "data_api_url": "dataApiUrl",
    "disable_delete": "disableDelete",
}

# Option settings the editor (and akvo-react-form) keep at the question's
# top level but the backend stores inside Questions.extra, which is the only
# place the web form and mobile payloads read them from.
_EXTRA_OPTION_KEYS = ("allowOther", "allowOtherText")


def _fold_option_keys_into_extra(q):
    """Move allowOther/allowOtherText from the question into q['extra']."""
    if not any(k in q for k in _EXTRA_OPTION_KEYS):
        return q
    extra = q.get("extra")
    extra = dict(extra) if isinstance(extra, dict) else {}
    for key in _EXTRA_OPTION_KEYS:
        if key not in q:
            continue
        val = q.pop(key)
        if val in (None, False, ""):
            extra.pop(key, None)
        else:
            extra[key] = val
    q["extra"] = extra or None
    return q


def _lift_option_keys_from_extra(q):
    """Inverse of _fold_option_keys_into_extra for editor responses."""
    extra = q.get("extra")
    if not isinstance(extra, dict):
        return q
    if not any(k in extra for k in _EXTRA_OPTION_KEYS):
        return q
    extra = dict(extra)
    for key in _EXTRA_OPTION_KEYS:
        if key in extra:
            q[key] = extra.pop(key)
    if extra:
        q["extra"] = extra
    else:
        q.pop("extra", None)
    return q


def _normalize_editor_payload(data):
    """Translate akvo-react-form-editor field names to backend conventions.

    The editor sends plural/camelCase keys; save_form expects singular/
    snake_case. Also maps the legacy 'photo' type to 'image'.

    Only touches question_group when the key (or its plural alias) is actually
    present — payloads that only update top-level fields (e.g. {"name": "…"})
    must pass through untouched so save_form skips group processing.
    """
    if not isinstance(data, dict):
        return data
    out = dict(data)
    # defaultLanguage → default_language
    if "defaultLanguage" in out and "default_language" not in out:
        out["default_language"] = out.pop("defaultLanguage")
    # question_groups → question_group
    if "question_groups" in out and "question_group" not in out:
        out["question_group"] = out.pop("question_groups")
    # Only normalize group contents when the key is explicitly present.
    if "question_group" not in out:
        return out
    groups = []
    for g in out.get("question_group", []):
        g = dict(g)
        if "repeatText" in g and "repeat_text" not in g:
            g["repeat_text"] = g.pop("repeatText")
        if "questions" in g and "question" not in g:
            g["question"] = g.pop("questions")
        qs = []
        for q in g.get("question", []):
            q = dict(q)
            if "options" in q and "option" not in q:
                q["option"] = q.pop("options")
            for camel, snake in _CAMEL_FIELDS.items():
                if camel in q and snake not in q:
                    q[snake] = q.pop(camel)
            # variable → variable_name (editor uses 'variable'; inverse of
            # _to_editor_format which renames variable_name → variable)
            if "variable" in q and "variable_name" not in q:
                q["variable_name"] = q.pop("variable")
            if q.get("type") == "photo":
                q["type"] = "image"
            # tree type: editor sends option as a JSON string → tree_option
            if isinstance(q.get("option"), str):
                q["tree_option"] = q.pop("option")
                q["option"] = []
            q.pop("questionGroupId", None)
            qs.append(_fold_option_keys_into_extra(q))
        g["question"] = qs
        groups.append(g)
    out["question_group"] = groups
    return out


def _to_editor_format(data):
    """Convert API response dict to editor-compatible (camelCase) format.

    Inverse of _normalize_editor_payload. Applied before returning responses
    from form builder CRUD endpoints so the frontend can use the response
    directly as editor initialValue without any client-side transform.
    """
    if not isinstance(data, dict):
        return data
    out = dict(data)
    # default_language → defaultLanguage at form level
    if "default_language" in out:
        out["defaultLanguage"] = out.pop("default_language")
    groups = []
    for g in out.get("question_group", []):
        g = dict(g)
        questions = []
        for q in g.get("question", []):
            q = dict(q)
            # variable_name → variable (editor convention)
            if "variable_name" in q:
                q["variable"] = q.pop("variable_name")
            # snake_case → camelCase for standard question fields
            for snake, camel in _SNAKE_TO_CAMEL_Q.items():
                if snake in q:
                    q[camel] = q.pop(snake)
            questions.append(_lift_option_keys_from_extra(q))
        g["question"] = questions
        groups.append(g)
    out["question_group"] = groups
    return out


@extend_schema(
    responses={200: ListFormSerializer(many=True)},
    tags=["Form"],
    summary="To get list of forms",
    description="To get list of forms",
)
@api_view(["GET"])
def list_form(request, version):
    instance = Forms.objects.for_user(request.user).filter(
        parent__isnull=True,
        status=FormStatus.published,
    )
    return Response(
        ListFormSerializer(instance=instance, many=True).data,
        status=status.HTTP_200_OK,
    )


@extend_schema(
    tags=["Form"],
    summary="Published forms with full content for the web frontend",
    description=(
        "Returns every published form (parents and children) with its full "
        "content definition. Replaces the window.forms global previously "
        "baked into config.min.js so newly published forms reflect without "
        "a config rebuild. Public, like config.js."
    ),
)
@api_view(["GET"])
@permission_classes([AllowAny])
def list_published_forms(request, version):
    response = Response(
        get_published_forms_payload(request.user),
        status=status.HTTP_200_OK,
    )
    response["Cache-Control"] = "no-cache"
    return response


@extend_schema(
    responses={200: WebFormDetailSerializer},
    tags=["Form"],
    summary="To get form in webform format",
)
@api_view(["GET"])
@permission_classes([IsAuthenticated])
def web_form_details(request, version, form_id):
    administration = (
        Administration.objects.for_user(request.user)
        .filter(
            parent__isnull=True,
        )
        .first()
    )
    if not request.user.is_superuser:
        user_role = request.user.user_user_role.filter(
            role__role_role_access__data_access=DataAccessTypes.submit
        ).first()
        if user_role:
            administration = user_role.administration
    instance = get_object_or_404(
        Forms.objects.for_user(request.user), pk=form_id
    )
    # Include form.version in the cache key so that publishing, activating,
    # or editing a published form (which bumps the version) automatically
    # bypasses the stale cache entry without an explicit cache clear.
    cache_name = f"webform-{form_id}-{administration.id}-v{instance.version}"
    cache_data = get_cache(cache_name)
    if cache_data:
        return Response(cache_data, content_type="application/json;")
    instance = WebFormDetailSerializer(
        instance=instance, context={"user": request.user}
    ).data
    create_cache(cache_name, instance)
    return Response(instance, status=status.HTTP_200_OK)


@extend_schema(
    responses={200: FormDataSerializer},
    tags=["Form"],
    summary="To get form data",
)
@api_view(["GET"])
def form_data(request, version, form_id):
    instance = get_object_or_404(
        Forms.objects.for_user(request.user), pk=form_id
    )
    cache_name = f"form-{form_id}-v{instance.version}"
    cache_data = get_cache(cache_name)
    if cache_data:
        return Response(cache_data, content_type="application/json;")
    instance = FormDataSerializer(instance=instance).data
    create_cache(cache_name, instance)
    return Response(instance, status=status.HTTP_200_OK)


@extend_schema(
    parameters=[
        OpenApiParameter(
            name="administration_id",
            required=True,
            type=OpenApiTypes.NUMBER,
            location=OpenApiParameter.QUERY,
        ),
        OpenApiParameter(
            name="form_id",
            required=True,
            type=OpenApiTypes.NUMBER,
            location=OpenApiParameter.QUERY,
        ),
    ],
    responses={200: FormApproverResponseSerializer(many=True)},
    tags=["Form"],
    summary="To get approver user list",
)
@api_view(["GET"])
@permission_classes([IsAuthenticated])
def form_approver(request, version):
    serializer = FormApproverRequestSerializer(data=request.GET)
    if not serializer.is_valid():
        return Response(
            {"message": validate_serializers_message(serializer.errors)},
            status=status.HTTP_400_BAD_REQUEST,
        )

    adm = serializer.validated_data.get("administration_id")
    path = adm.path if adm.path else f"{adm.id}."
    instance = Administration.objects.filter(
        path__startswith=path,
    )
    ancestors = list(adm.ancestors.all()) if adm.ancestors else []
    instance = (
        ancestors
        + [serializer.validated_data.get("administration_id")]
        + list(instance)
    )
    return Response(
        FormApproverResponseSerializer(
            instance=instance,
            many=True,
            context={"form": serializer.validated_data.get("form_id")},
        ).data,
        status=status.HTTP_200_OK,
    )


# NULL-safe "this form is not a Library template". A plain
# .exclude(meta__template=True) drops rows whose meta is a non-null JSON
# object lacking the key (e.g. a form cloned from a template, meta.copied_from)
# because SQL evaluates NOT(NULL = true) as NULL -> row excluded. Filtering
# positively for null/absent/false keeps every non-template form.
NOT_A_TEMPLATE = Q(meta__template__isnull=True) | Q(meta__template=False)


@extend_schema(
    responses={
        (200, "application/json"): inline_serializer(
            "CheckFormApproverSerializer",
            fields={
                "count": serializers.IntegerField(),
            },
        )
    },
    tags=["Form"],
    summary="To check approver for defined form_id & logged in user",
)
@api_view(["GET"])
@permission_classes([IsAuthenticated])
def check_form_approver(request, form_id, version):
    form = get_object_or_404(Forms.objects.for_user(request.user), pk=form_id)
    # Super admins bypass approver check
    if request.user.is_superuser:
        return Response({"count": 1}, status=status.HTTP_200_OK)
    by_ancestors = Q()
    for ur in request.user.user_user_role.all():
        adm = ur.administration
        if adm.ancestors:
            ancestors = list(adm.ancestors.all()) + [adm]
            by_ancestors |= Q(administration__in=ancestors)
    approver = UserRole.objects.filter(
        by_ancestors,
        user__user_form__form=form,
        role__role_role_access__data_access=DataAccessTypes.approve,
    ).count()
    return Response({"count": approver}, status=status.HTTP_200_OK)


@extend_schema_view(
    list=extend_schema(
        tags=["Manage Forms"],
        summary="List all forms",
        responses={200: ListFormSerializer(many=True)},
        description="List all forms",
    ),
    create=extend_schema(
        tags=["Manage Forms"],
        summary="Create a new draft form",
    ),
    retrieve=extend_schema(
        tags=["Manage Forms"],
        summary="Get form detail",
    ),
    update=extend_schema(
        tags=["Manage Forms"],
        summary="Update form in-place (auto-increments version if published)",
        parameters=[
            OpenApiParameter(
                name="id",
                required=True,
                type=OpenApiTypes.INT,
                location=OpenApiParameter.PATH,
            ),
            OpenApiParameter(
                name="allow_delete",
                required=False,
                type=OpenApiTypes.BOOL,
                location=OpenApiParameter.QUERY,
                description=(
                    "When true, questions/groups removed from the payload are "
                    "soft-deleted (deleted_at set) instead of returning 400. "
                    "Required when answered questions need to be removed."
                ),
            ),
        ],
        request=FormUpdateRequestSerializer,
    ),
    destroy=extend_schema(
        tags=["Manage Forms"],
        summary="Permanently delete a form (requires form_delete access)",
    ),
)
class FormBuilderViewSet(viewsets.ModelViewSet):
    pagination_class = Pagination

    def get_queryset(self):
        # archive/restore/destroy operate on archived (soft-deleted) rows,
        # which the default manager cannot see (D-9, D-10).
        if self.action in ("archive", "restore", "destroy"):
            return Forms.objects_with_deleted.for_user(self.request.user)
        return Forms.objects.for_user(self.request.user)

    def get_serializer_class(self):
        if self.action == "list":
            return ListFormSerializer
        return FormDetailSerializer

    # ── List with filtering, hierarchy and archived tab (FB-004) ──

    _STATUS_MAP = {
        "draft": FormStatus.draft,
        "published": FormStatus.published,
    }
    _TYPE_MAP = {
        "registration": FormTypes.registration,
        "monitoring": FormTypes.monitoring,
    }

    def _serialize_form(self, form):
        return ListFormSerializer(instance=form).data

    def list(self, request, *args, **kwargs):
        params = request.query_params
        archived = params.get("archived") == "true"
        search = (params.get("search") or "").strip()
        type_param = params.get("type")
        status_param = params.get("status")

        base = Forms.objects_deleted if archived else Forms.objects
        # Library templates (meta.template) are never ordinary workspace forms.
        # Tenant isolation already hides them from workspace users, but a
        # tenant-less operator shares their NULL tenant, so exclude explicitly
        # (NULL-safe, so cloned forms with meta.copied_from are not dropped).
        qs = base.for_user(request.user).filter(NOT_A_TEMPLATE)
        if status_param in self._STATUS_MAP:
            qs = qs.filter(status=self._STATUS_MAP[status_param])

        # Flat modes: a single explicit type, or the archived tab. No nesting.
        if archived or type_param in self._TYPE_MAP:
            if type_param in self._TYPE_MAP:
                qs = qs.filter(type=self._TYPE_MAP[type_param])
            if search:
                qs = qs.filter(name__icontains=search)
            page = self.paginate_queryset(qs.order_by("-id"))
            data = [self._serialize_form(f) for f in page]
            return self.get_paginated_response(data)

        # "Active" tab, no type filter: registration parents with monitoring
        # children nested (D-2, D-4). Search also matches children, pulling
        # in their parent as a container (D-5).
        parents = qs.filter(type=FormTypes.registration)
        if search:
            parents = parents.filter(
                Q(name__icontains=search)
                | Q(
                    children__name__icontains=search,
                    children__deleted_at__isnull=True,
                )
            ).distinct()
        page = self.paginate_queryset(parents.order_by("-id"))
        data = []
        for parent in page:
            child_qs = parent.children.all()
            if status_param in self._STATUS_MAP:
                child_qs = child_qs.filter(
                    status=self._STATUS_MAP[status_param]
                )
            parent_matches = (not search) or (
                search.lower() in parent.name.lower()
            )
            if search and not parent_matches:
                # Parent pulled in only by a matching child (D-5): return
                # just the matching children.
                child_qs = child_qs.filter(name__icontains=search)
            row = dict(self._serialize_form(parent))
            row["children"] = [
                self._serialize_form(c) for c in child_qs.order_by("-id")
            ]
            data.append(row)
        return self.get_paginated_response(data)

    def get_permissions(self):
        perm_map = {
            "list": [
                IsAuthenticated,
                FormBuilderAccess(FeatureAccessTypes.form_view),
            ],
            "create": [
                IsAuthenticated,
                FormBuilderAccess(FeatureAccessTypes.form_create),
            ],
            "retrieve": [
                IsAuthenticated,
                FormBuilderAccess(FeatureAccessTypes.form_view),
            ],
            "update": [
                IsAuthenticated,
                FormBuilderAccess(FeatureAccessTypes.form_edit),
            ],
            "destroy": [
                IsAuthenticated,
                FormBuilderAccess(FeatureAccessTypes.form_delete),
            ],
            "archive": [
                IsAuthenticated,
                FormBuilderAccess(FeatureAccessTypes.form_publish),
            ],
            "restore": [
                IsAuthenticated,
                FormBuilderAccess(FeatureAccessTypes.form_publish),
            ],
            "publish": [
                IsAuthenticated,
                FormBuilderAccess(FeatureAccessTypes.form_publish),
            ],
            "duplicate": [
                IsAuthenticated,
                FormBuilderAccess(FeatureAccessTypes.form_create),
            ],
            "versions": [
                IsAuthenticated,
                FormBuilderAccess(FeatureAccessTypes.form_view),
                FormBuilderAccess(FeatureAccessTypes.form_edit),
            ],
            "activate": [
                IsAuthenticated,
                FormBuilderAccess(FeatureAccessTypes.form_publish),
            ],
            "unpublish": [
                IsAuthenticated,
                FormBuilderAccess(FeatureAccessTypes.form_publish),
            ],
            "export_definition": [
                IsAuthenticated,
                FormBuilderAccess(FeatureAccessTypes.form_view),
            ],
            "export_xlsform": [
                IsAuthenticated,
                FormBuilderAccess(FeatureAccessTypes.form_view),
            ],
            "export_administration_csv": [
                IsAuthenticated,
                FormBuilderAccess(FeatureAccessTypes.form_view),
            ],
            "import_preflight": [
                IsAuthenticated,
                FormBuilderAccess(FeatureAccessTypes.form_create),
            ],
            "import_xlsform_preflight": [
                IsAuthenticated,
                FormBuilderAccess(FeatureAccessTypes.form_create),
            ],
            "import_xlsform": [
                IsAuthenticated,
                FormBuilderAccess(FeatureAccessTypes.form_create),
            ],
            "import_definition": [
                IsAuthenticated,
                FormBuilderAccess(FeatureAccessTypes.form_create),
            ],
            "import_status": [
                IsAuthenticated,
                FormBuilderAccess(FeatureAccessTypes.form_create),
            ],
            # FB-018 Form Library
            "library_list": [
                IsAuthenticated,
                FormBuilderAccess(FeatureAccessTypes.form_view),
            ],
            "library_preview": [
                IsAuthenticated,
                FormBuilderAccess(FeatureAccessTypes.form_view),
            ],
            "library_use": [
                IsAuthenticated,
                FormBuilderAccess(FeatureAccessTypes.form_create),
            ],
            "category_list": [
                IsAuthenticated,
                FormBuilderAccess(FeatureAccessTypes.form_view),
            ],
            "library_source_forms": [IsAuthenticated, IsCurator],
            "library_set_categories": [IsAuthenticated, IsCurator],
            "library_promote": [IsAuthenticated, IsCurator],
            "category_create": [IsAuthenticated, IsCurator],
            "category_update": [IsAuthenticated, IsCurator],
            "category_delete": [IsAuthenticated, IsCurator],
        }
        return [p() for p in perm_map.get(self.action, [IsAuthenticated])]

    # -----------------------------------------------------------------------
    # FB-018: Form Library
    # -----------------------------------------------------------------------
    def library_list(self, request, *args, **kwargs):
        """Browse registration templates (family roots).

        Consumers see published templates only; a curator (tenant-less
        platform admin) also sees drafts, so a template authored from scratch
        is visible in the console before it is published. ``category`` may be a
        single id or a comma-separated list; a template matches if it carries
        ANY of them.
        """
        user = request.user
        is_curator = (
            getattr(user, "is_platform_admin", False)
            and user.tenant_id is None
        )
        qs = Forms.objects.filter(
            meta__template=True,
            type=FormTypes.registration,
            parent__isnull=True,
        )
        if not is_curator:
            qs = qs.filter(status=FormStatus.published)
        category = request.query_params.get("category")
        search = (request.query_params.get("search") or "").strip()
        if category:
            ids = [c for c in category.split(",") if c.strip().isdigit()]
            if ids:
                qs = qs.filter(categories__id__in=ids)
        if search:
            qs = qs.filter(name__icontains=search)
        qs = (
            qs.order_by("-import_count", "name")
            .distinct()
            .prefetch_related("categories", "children")
        )
        # Origin Form IDs the caller's tenant has already imported, so each row
        # can carry an "already imported" flag (one set query, not N).
        imported_ids = set()
        tenant_id = getattr(user, "tenant_id", None)
        if tenant_id is not None:
            imported_ids = {
                (m or {}).get("copied_from", {}).get("form_id")
                for m in Forms.objects.filter(
                    tenant_id=tenant_id, meta__copied_from__isnull=False
                ).values_list("meta", flat=True)
            }
            imported_ids.discard(None)
        page = self.paginate_queryset(qs)
        data = LibraryFormSerializer(
            page,
            many=True,
            context={"imported_template_ids": imported_ids},
        ).data
        return self.get_paginated_response(data)

    def library_preview(self, request, *args, **kwargs):
        """Read-only preview of a template family (registration + children)."""
        form = get_library_form(kwargs.get("pk"))
        if form is None:
            return Response(
                {"message": "Template not found"},
                status=status.HTTP_404_NOT_FOUND,
            )
        children = form.children.filter(
            status=FormStatus.published, deleted_at__isnull=True
        ).order_by("id")
        return Response(
            {
                "registration": _to_editor_format(
                    FormDetailSerializer(instance=form).data
                ),
                "monitoring": [
                    _to_editor_format(FormDetailSerializer(instance=c).data)
                    for c in children
                ],
            }
        )

    def library_use(self, request, *args, **kwargs):
        """Clone the template family into the caller's tenant as new drafts."""
        form = get_library_form(kwargs.get("pk"))
        if form is None:
            return Response(
                {"message": "Template not found"},
                status=status.HTTP_404_NOT_FOUND,
            )
        new_reg, new_children = clone_family(form, request.user)

        def _row(f):
            return {
                "id": f.id,
                "name": f.name,
                "status": FormStatus.FieldStr.get(f.status, "draft"),
            }

        return Response(
            {
                "registration": _row(new_reg),
                "monitoring": [_row(c) for c in new_children],
            },
            status=status.HTTP_201_CREATED,
        )

    def library_source_forms(self, request, *args, **kwargs):
        """Curator-only (Path 1): list a workspace's published registration
        families to promote. Deliberately cross-tenant — not for_user scoped.

        With ``?preview=<id>`` returns that one family's definition
        (registration + published children, editor format) instead of the
        list, so the promote page can preview a candidate before promoting.
        The /manage/forms/{id} detail is for_user scoped (FB-015) and 404s for
        a tenant-less curator, so this same curator-gated cross-tenant read
        serves the preview rather than weakening that isolation.
        """
        preview_id = request.query_params.get("preview")
        if preview_id:
            return self._source_family_preview(preview_id)
        tenant_id = request.query_params.get("tenant")
        search = (request.query_params.get("search") or "").strip()
        qs = Forms.objects.filter(
            type=FormTypes.registration,
            status=FormStatus.published,
            parent__isnull=True,
        )
        if tenant_id:
            qs = qs.filter(tenant_id=tenant_id)
        qs = qs.filter(NOT_A_TEMPLATE)
        # Hide source forms already promoted into the library (a template
        # records its origin in meta.source.form_id), so the same form is not
        # promoted twice.
        promoted_ids = {
            (m or {}).get("source", {}).get("form_id")
            for m in Forms.objects.filter(meta__template=True).values_list(
                "meta", flat=True
            )
        }
        promoted_ids.discard(None)
        if promoted_ids:
            qs = qs.exclude(pk__in=promoted_ids)
        if search:
            qs = qs.filter(name__icontains=search)
        qs = qs.order_by("tenant_id", "-id").prefetch_related("categories")
        page = self.paginate_queryset(qs)
        return self.get_paginated_response(
            LibraryFormSerializer(page, many=True).data
        )

    def _source_family_preview(self, source_id):
        source = (
            Forms.objects.filter(
                pk=source_id,
                type=FormTypes.registration,
                status=FormStatus.published,
                parent__isnull=True,
            )
            .filter(NOT_A_TEMPLATE)
            .first()
        )
        if source is None:
            return Response(
                {"message": "Source form not found"},
                status=status.HTTP_404_NOT_FOUND,
            )
        children = source.children.filter(
            status=FormStatus.published, deleted_at__isnull=True
        ).order_by("id")
        return Response(
            {
                "registration": _to_editor_format(
                    FormDetailSerializer(instance=source).data
                ),
                "monitoring": [
                    _to_editor_format(FormDetailSerializer(instance=c).data)
                    for c in children
                ],
            }
        )

    def library_source_preview(self, request, *args, **kwargs):
        """Curator-only: preview a workspace source family before promoting.

        Same shape as library_preview, but the source is any published
        workspace registration (not a template) — a deliberate cross-tenant
        read, so NOT for_user scoped.
        """
        source = (
            Forms.objects.filter(
                pk=kwargs.get("pk"),
                type=FormTypes.registration,
                status=FormStatus.published,
                parent__isnull=True,
            )
            .filter(NOT_A_TEMPLATE)
            .first()
        )
        if source is None:
            return Response(
                {"message": "Source form not found"},
                status=status.HTTP_404_NOT_FOUND,
            )
        children = source.children.filter(
            status=FormStatus.published, deleted_at__isnull=True
        ).order_by("id")
        return Response(
            {
                "registration": _to_editor_format(
                    FormDetailSerializer(instance=source).data
                ),
                "monitoring": [
                    _to_editor_format(FormDetailSerializer(instance=c).data)
                    for c in children
                ],
            }
        )

    def library_set_categories(self, request, *args, **kwargs):
        """Curator-only: set the categories on a registration template.

        Categories are assigned at promote time; this lets a curator add or
        change them later (e.g. a template authored from scratch starts with
        none).
        """
        template = (
            Forms.objects.filter(
                pk=kwargs.get("pk"),
                meta__template=True,
                type=FormTypes.registration,
                parent__isnull=True,
            )
            .prefetch_related("categories")
            .first()
        )
        if template is None:
            return Response(
                {"message": "Template not found"},
                status=status.HTTP_404_NOT_FOUND,
            )
        ids = request.data.get("category_ids") or []
        template.categories.set(FormCategory.objects.filter(id__in=ids))
        return Response(LibraryFormSerializer(instance=template).data)

    def library_promote(self, request, *args, **kwargs):
        """Curator-only (Path 1): snapshot a source family into the Library,
        published, with provenance in meta.source.
        """
        source_id = request.data.get("source_form_id")
        category_ids = request.data.get("category_ids") or []
        source = (
            Forms.objects.filter(
                pk=source_id,
                type=FormTypes.registration,
                status=FormStatus.published,
                parent__isnull=True,
            )
            .filter(NOT_A_TEMPLATE)
            .first()
        )
        if source is None:
            return Response(
                {"message": "Source form not found or not a published form"},
                status=status.HTTP_404_NOT_FOUND,
            )
        new_reg = promote_family(
            source, request.user, category_ids=category_ids
        )
        return Response(
            LibraryFormSerializer(instance=new_reg).data,
            status=status.HTTP_201_CREATED,
        )

    def category_list(self, request, *args, **kwargs):
        qs = FormCategory.objects.all().order_by("name")
        return Response(FormCategorySerializer(qs, many=True).data)

    def category_create(self, request, *args, **kwargs):
        serializer = FormCategorySerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        serializer.save()
        return Response(serializer.data, status=status.HTTP_201_CREATED)

    def category_update(self, request, *args, **kwargs):
        category = FormCategory.objects.filter(pk=kwargs.get("pk")).first()
        if category is None:
            return Response(
                {"message": "Category not found"},
                status=status.HTTP_404_NOT_FOUND,
            )
        serializer = FormCategorySerializer(
            category, data=request.data, partial=True
        )
        serializer.is_valid(raise_exception=True)
        serializer.save()
        return Response(serializer.data)

    def category_delete(self, request, *args, **kwargs):
        category = FormCategory.objects.filter(pk=kwargs.get("pk")).first()
        if category is None:
            return Response(
                {"message": "Category not found"},
                status=status.HTTP_404_NOT_FOUND,
            )
        # Unlink from forms (M2M) — never deletes a form — then hard-delete.
        # Categories are plain lookups; a soft delete would keep the unique
        # name/slug row and block re-creating a category with that name.
        category.forms.clear()
        category.hard_delete()
        return Response(status=status.HTTP_204_NO_CONTENT)

    def create(self, request, *args, **kwargs):
        data = _normalize_editor_payload(request.data)
        errors = validate_form_payload(data)
        if errors:
            return Response(
                {"message": errors[0]},
                status=status.HTTP_400_BAD_REQUEST,
            )
        parent_id = data.get("parent")
        req_type = data.get("type")
        is_monitoring = req_type in (FormTypes.monitoring, "monitoring")
        if is_monitoring and parent_id:
            try:
                parent = Forms.objects.for_user(request.user).get(id=parent_id)
            except Forms.DoesNotExist:
                return Response(
                    {"parent": "Parent form not found"},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            if (
                parent.status != FormStatus.published
                or parent.type != FormTypes.registration
            ):
                return Response(
                    {"parent": "Parent must be a published registration form"},
                    status=status.HTTP_400_BAD_REQUEST,
                )
        try:
            form = save_form(data, user=request.user)
        except ValueError as exc:
            parts = str(exc).split("|", 1)
            detail = parts[1] if len(parts) > 1 else ""
            return Response(
                {"message": parts[0], "details": detail},
                status=status.HTTP_400_BAD_REQUEST,
            )
        # FB-018 Path 2: a curator (tenant-less platform admin) authoring a
        # registration root from scratch is building a Library template; tag
        # it so it surfaces in the catalog. Monitoring children are reached
        # via the parent and need no tag.
        if (
            getattr(request.user, "is_platform_admin", False)
            and request.user.tenant_id is None
            and not is_monitoring
        ):
            form.meta = {"template": True}
            form.save(update_fields=["meta"])
        return Response(
            _to_editor_format(FormDetailSerializer(instance=form).data),
            status=status.HTTP_201_CREATED,
        )

    def retrieve(self, request, *args, **kwargs):
        form = self.get_object()
        if form.status == FormStatus.published:
            pv = (
                form.active_version
                or form.published_versions.order_by("-version").first()
            )
            if pv:
                return Response(
                    _to_editor_format(_form_detail_from_snapshot(form, pv))
                )
        return Response(
            _to_editor_format(FormDetailSerializer(instance=form).data)
        )

    def update(self, request, *args, **kwargs):
        form = self.get_object()
        data = _normalize_editor_payload(request.data)
        errors = validate_form_payload(data, partial=True)
        if errors:
            return Response(
                {"message": errors[0]},
                status=status.HTTP_400_BAD_REQUEST,
            )
        # Library templates carry no submissions and no runtime link to the
        # copies made from them, so there is nothing a published-version
        # snapshot would protect: they are always edited live in place (FB-018
        # — no version history for templates). Ordinary published forms keep
        # the snapshot-only PUT (FR-4, D-6).
        is_template = bool(form.meta) and form.meta.get("template") is True
        if form.status == FormStatus.published and not is_template:
            pv = store_version_snapshot(form, data, request.user)
            form.refresh_from_db()
            return Response(
                _to_editor_format(_form_detail_from_snapshot(form, pv))
            )

        # Draft (or template) PUT: update live rows in-place.
        allow_delete_param = request.query_params.get("allow_delete")
        if allow_delete_param is not None:
            data = {
                **data,
                "allow_delete": allow_delete_param.lower() in ("true", "1"),
            }
        try:
            updated = save_form(data, instance=form, user=request.user)
        except ValueError as exc:
            parts = str(exc).split("|", 1)
            detail = parts[1] if len(parts) > 1 else ""
            return Response(
                {"message": parts[0], "details": detail},
                status=status.HTTP_400_BAD_REQUEST,
            )
        return Response(
            _to_editor_format(FormDetailSerializer(instance=updated).data)
        )

    def destroy(self, request, *args, **kwargs):
        form = self.get_object()
        if FormData.objects.filter(form=form).exists():
            return Response(
                {"message": "Cannot delete form with existing submissions"},
                status=status.HTTP_409_CONFLICT,
            )
        # Permanent removal. Forms is soft-deletable (D-1), so the default
        # .delete() would soft-delete — call hard_delete() explicitly (D-9).
        form.hard_delete()
        async_task("api.v1.v1_forms.tasks.refresh_form_config")
        return Response(status=status.HTTP_204_NO_CONTENT)

    @extend_schema(
        tags=["Manage Forms"],
        summary="Archive a form — reversible soft-delete",
        request=None,
        description=(
            "Soft-deletes the form (sets deleted_at). Archived forms are "
            "removed from data collection (web and mobile) via the default "
            "manager and moved to the Archived tab. Allowed even when the "
            "form has submissions; they are preserved. Reversible via "
            "/restore (D-1)."
        ),
    )
    @action(detail=True, methods=["post"])
    def archive(self, request, *args, **kwargs):
        form = self.get_object()
        if form.deleted_at is not None:
            return Response(
                {"message": "Form is already archived"},
                status=status.HTTP_400_BAD_REQUEST,
            )
        form.soft_delete()
        async_task("api.v1.v1_forms.tasks.refresh_form_config")
        return Response(
            {
                "id": form.id,
                "status": "archived",
                "deleted_at": form.deleted_at,
            }
        )

    @extend_schema(
        tags=["Manage Forms"],
        summary="Restore an archived form (returns it to draft)",
        request=None,
        description=(
            "Clears deleted_at and sets status=draft. The form must be "
            "re-published to resume data collection (D-7)."
        ),
    )
    @action(detail=True, methods=["post"])
    def restore(self, request, *args, **kwargs):
        form = self.get_object()
        if form.deleted_at is None:
            return Response(
                {"message": "Form is not archived"},
                status=status.HTTP_400_BAD_REQUEST,
            )
        form.deleted_at = None
        form.status = FormStatus.draft
        form.save(update_fields=["deleted_at", "status"])
        return Response({"id": form.id, "status": "draft", "deleted_at": None})

    @extend_schema(
        tags=["Manage Forms"],
        summary=(
            "Publish / re-publish form — " "make available for data collection"
        ),
        request=None,
        description=(
            "Handles all publish transitions:\n"
            "• Draft (first publish): builds snapshot from live rows, "
            "activates it, sets status=published.\n"
            "• Draft (re-publish after unpublish): sets status=published, "
            "no new snapshot created.\n"
            "• Published with pending PUT snapshots: activates the latest "
            "snapshot (no new snapshot created).\n"
            "• Published, nothing pending: no-op."
        ),
    )
    @action(detail=True, methods=["post"])
    def publish(self, request, *args, **kwargs):
        form = self.get_object()
        if form.status == FormStatus.published:
            # Already published: activate the latest pending PUT snapshot if
            # one exists. Does NOT create a new snapshot (D-2).
            latest_pv = form.published_versions.order_by("-version").first()
            if latest_pv and latest_pv != form.active_version:
                restore_from_snapshot(form, latest_pv)
                form.refresh_from_db()
        else:
            # Draft → published (first publish OR re-publish after unpublish).
            # create_published_version handles the published_at guard so it is
            # only set on the very first publish, never overwritten.
            create_published_version(form, request.user, activate=True)
            form.refresh_from_db()
        async_task("api.v1.v1_forms.tasks.refresh_form_config")
        return Response(
            _to_editor_format(FormDetailSerializer(instance=form).data)
        )

    @extend_schema(
        tags=["Manage Forms"],
        summary=(
            "Unpublish form — " "hide from data collection, allow corrections"
        ),
        request=None,
        description=(
            "Sets status=draft. Auto-activates the latest PUT snapshot first "
            "so live rows equal the admin's latest intended state. "
            "The form remains fully editable via draft PUT. "
            "Call /publish to make it available again."
        ),
    )
    @action(detail=True, methods=["post"])
    def unpublish(self, request, *args, **kwargs):
        form = self.get_object()
        if form.status != FormStatus.published:
            return Response(
                {"message": "Form is not published"},
                status=status.HTTP_400_BAD_REQUEST,
            )
        # Auto-activate latest snapshot so live rows reflect the latest
        # intended state before the form enters editable draft mode (D-7).
        latest_pv = form.published_versions.order_by("-version").first()
        if latest_pv and latest_pv != form.active_version:
            restore_from_snapshot(form, latest_pv)
            form.refresh_from_db()
        form.status = FormStatus.draft
        form.save(update_fields=["status"])
        async_task("api.v1.v1_forms.tasks.refresh_form_config")
        return Response(
            _to_editor_format(FormDetailSerializer(instance=form).data)
        )

    @extend_schema(
        tags=["Manage Forms"],
        summary="Duplicate a form as a new draft",
        request=None,
    )
    @action(detail=True, methods=["post"])
    def duplicate(self, request, *args, **kwargs):
        form = self.get_object()
        new_form = _duplicate_form(form, user=request.user)
        return Response(
            _to_editor_format(FormDetailSerializer(instance=new_form).data),
            status=status.HTTP_201_CREATED,
        )

    @extend_schema(
        tags=["Manage Forms"],
        summary="List published version snapshots for a form",
    )
    @action(detail=True, methods=["get"])
    def versions(self, request, *args, **kwargs):
        form = self.get_object()
        published = form.published_versions.all().order_by("version")
        return Response(
            FormPublishedVersionSerializer(published, many=True).data
        )

    @extend_schema(
        tags=["Manage Forms"],
        summary="Get a single published version snapshot with schema",
    )
    @action(
        detail=True,
        methods=["get"],
        url_path=r"versions/(?P<version_id>[^/.]+)",
    )
    def version_detail(self, request, version_id=None, *args, **kwargs):
        form = self.get_object()
        pv = get_object_or_404(form.published_versions, pk=version_id)
        data = dict(FormPublishedVersionSerializer(pv).data)
        data["schema"] = _to_editor_format(pv.schema)
        return Response(data)

    @extend_schema(
        tags=["Manage Forms"],
        summary="Set a specific published version as the active schema",
        request=None,
    )
    @action(
        detail=True,
        methods=["post"],
        url_path=r"activate/(?P<version_id>[^/.]+)",
    )
    def activate(self, request, version_id=None, *args, **kwargs):
        form = self.get_object()
        # Validate the version belongs to this form.
        pv = get_object_or_404(form.published_versions, pk=version_id)
        restore_from_snapshot(form, pv)
        return Response(
            _to_editor_format(FormDetailSerializer(instance=form).data)
        )

    # -----------------------------------------------------------------------
    # FB-007: Form Import/Export
    # -----------------------------------------------------------------------

    @extend_schema(
        tags=["Manage Forms"],
        summary="Export form definition as JSON (FB-007)",
        responses={(200, "application/json"): OpenApiTypes.BINARY},
    )
    @action(detail=True, methods=["get"], url_path="export")
    def export_definition(self, request, *args, **kwargs):
        form = self.get_object()
        payload = export_form_definition(form)
        slug = re.sub(r"[^a-z0-9]+", "-", form.name.lower()).strip("-")
        date_str = tz.now().strftime("%Y%m%d")
        filename = f"form-{form.id}-{slug}-{date_str}.json"
        body = json.dumps(payload, ensure_ascii=False, indent=2)
        resp = HttpResponse(body, content_type="application/json")
        resp["Content-Disposition"] = f'attachment; filename="{filename}"'
        return resp

    @extend_schema(
        tags=["Manage Forms"],
        summary="Export form definition as XLSForm Excel workbook (FB-14)",
        responses={
            (
                200,
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",  # noqa
            ): OpenApiTypes.BINARY
        },
    )
    @action(detail=True, methods=["get"], url_path="export-xlsform")
    def export_xlsform(self, request, *args, **kwargs):
        form = self.get_object()
        target_form = form
        if form.status == FormStatus.published:
            pv = (
                form.active_version
                or form.published_versions.order_by("-version").first()
            )
            if pv:
                target_form = _form_detail_from_snapshot(form, pv)

        stream, skipped = generate_xlsform(target_form)
        slug = re.sub(r"[^a-z0-9]+", "-", form.name.lower()).strip("-")
        filename = f"form-{form.id}-{slug}.xlsx"
        resp = HttpResponse(
            stream.getvalue(),
            content_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",  # noqa
        )
        resp["Content-Disposition"] = f'attachment; filename="{filename}"'
        resp["Access-Control-Expose-Headers"] = (
            "Content-Disposition, X-XLSForm-Skipped"
        )
        if skipped:
            resp["X-XLSForm-Skipped"] = ", ".join(skipped)
        return resp

    @extend_schema(
        tags=["Manage Forms"],
        summary="Export administration cascade lookup CSV for form (FB-014)",
        responses={(200, "text/csv"): OpenApiTypes.BINARY},
    )
    @action(detail=True, methods=["get"], url_path="administration-csv")
    def export_administration_csv(self, request, *args, **kwargs):
        form = self.get_object()
        target_form = form
        if form.status == FormStatus.published:
            pv = (
                form.active_version
                or form.published_versions.order_by("-version").first()
            )
            if pv:
                target_form = _form_detail_from_snapshot(form, pv)

        csv_str = generate_administration_csv(target_form, request.user)
        filename = "administration.csv"
        resp = HttpResponse(csv_str, content_type="text/csv")
        resp["Content-Disposition"] = f'attachment; filename="{filename}"'
        return resp

    def _curator_template_flag(self, request):
        """FB-019: read the curator-only ``as_template`` flag and enforce
        ``IsCurator``. Returns ``(as_template, forbidden_response_or_None)``;
        shared by the JSON and XLSForm import actions."""
        as_template = str(request.data.get("as_template", "")).lower() in (
            "true",
            "1",
        )
        if as_template and not IsCurator().has_permission(request, self):
            return as_template, Response(status=status.HTTP_403_FORBIDDEN)
        return as_template, None

    def _import_match_info(self, request, form_id, incoming_name):
        """FB-007/FB-019: describe the existing form a create_or_update import
        would overwrite. ``for_user``-scoped, so a curator can only ever match
        a tenant-less template. Same shape for JSON and XLSForm preflight."""
        empty = {"exists": False, "form": None, "name_mismatch": False}
        if form_id is None:
            return empty
        existing = (
            Forms.objects.for_user(request.user).filter(id=form_id).first()
        )
        if not existing:
            return empty
        submission_count = (
            existing.form_data.count()
            if hasattr(existing, "form_data")
            else 0
        )
        return {
            "exists": True,
            "form": {
                "id": existing.id,
                "name": existing.name,
                "status": FormStatus.FieldStr.get(existing.status),
                "submission_count": submission_count,
                "updated": (
                    existing.updated.isoformat() if existing.updated else None
                ),
            },
            "name_mismatch": existing.name != incoming_name,
        }

    @extend_schema(
        tags=["Manage Forms"],
        summary="Validate an import file without writing (preflight, FB-007)",
        request={"multipart/form-data": ImportPreflightSerializer},
    )
    @action(
        detail=False,
        methods=["post"],
        url_path="import/preflight",
        parser_classes=[MultiPartParser],
    )
    def import_preflight(self, request, *args, **kwargs):
        file_obj = request.FILES.get("file")
        if not file_obj:
            return Response(
                {"message": "file is required"},
                status=status.HTTP_400_BAD_REQUEST,
            )

        max_size = getattr(
            settings, "FORM_IMPORT_MAX_FILE_SIZE", 5 * 1024 * 1024
        )
        if file_obj.size > max_size:
            return Response(
                {"message": "File too large"},
                status=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            )

        try:
            raw = json.loads(file_obj.read().decode("utf-8"))
        except Exception:
            return Response(
                {"message": "Invalid JSON file"},
                status=status.HTTP_400_BAD_REQUEST,
            )

        norm = normalize_form_definition(raw)
        issues = validate_form_definition(norm)
        errors = [i for i in issues if i.get("level") == "error"]
        warnings = [i for i in issues if i.get("level") == "warning"]

        # Match check
        file_form_id = norm.get("form_id")
        match_info = self._import_match_info(
            request, file_form_id, norm.get("name")
        )

        # Parent resolution info
        is_monitoring = norm.get("type") == FormTypes.monitoring
        parent_hint = norm.get("parent_hint")
        resolved_parent = None
        if is_monitoring and parent_hint and parent_hint.get("id"):
            p = (
                Forms.objects.for_user(request.user)
                .filter(id=parent_hint["id"])
                .first()
            )
            if p:
                resolved_parent = {"id": p.id, "name": p.name}

        parent_info = {
            "required": is_monitoring,
            "hint": parent_hint,
            "resolved": resolved_parent,
        }

        is_valid = len(errors) == 0
        return Response(
            {
                "valid": is_valid,
                "errors": errors,
                "warnings": warnings,
                "form": {
                    "id": norm.get("form_id"),
                    "name": norm.get("name"),
                    "type": norm.get("type"),
                },
                "match": match_info,
                "parent": parent_info,
            },
            status=(
                status.HTTP_200_OK if is_valid else status.HTTP_400_BAD_REQUEST
            ),
        )

    @extend_schema(
        tags=["Manage Forms"],
        summary="Validate an XLSForm (.xlsx) file without writing (FB-016)",
        request={"multipart/form-data": XLSFormImportPreflightSerializer},
    )
    @action(
        detail=False,
        methods=["post"],
        url_path="import/xlsform/preflight",
        parser_classes=[MultiPartParser],
    )
    def import_xlsform_preflight(self, request, *args, **kwargs):
        file_obj = request.FILES.get("file")
        if not file_obj:
            return Response(
                {"message": "file is required"},
                status=status.HTTP_400_BAD_REQUEST,
            )

        if not (
            file_obj.name.endswith(".xlsx") or file_obj.name.endswith(".xls")
        ):
            return Response(
                {"message": "Only .xlsx or .xls files are supported"},
                status=status.HTTP_400_BAD_REQUEST,
            )

        max_size = getattr(
            settings, "FORM_IMPORT_MAX_FILE_SIZE", 5 * 1024 * 1024
        )
        if file_obj.size > max_size:
            return Response(
                {"message": "File too large"},
                status=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            )

        try:
            parsed = parse_xlsform(file_obj)
        except Exception as exc:
            return Response(
                {"message": f"Invalid XLSForm file: {exc}"},
                status=status.HTTP_400_BAD_REQUEST,
            )

        errors, warnings = validate_xlsform_preflight(parsed)
        is_valid = len(errors) == 0

        # FB-019: an akvo export carries the pk as settings
        # form_id="form_{id}", so a template re-import is an id-lock update.
        # Surface the match (same shape as the JSON preflight) so the curator
        # is warned before a re-upload overwrites a live template.
        match_info = self._import_match_info(
            request, parsed.get("form_id"), parsed.get("form_name")
        )

        return Response(
            {
                "valid": is_valid,
                "errors": errors,
                "warnings": warnings,
                "form": {
                    "name": parsed.get("form_name"),
                    "version": parsed.get("version"),
                    "default_language": parsed.get("default_language"),
                    "languages": parsed.get("languages"),
                },
                "match": match_info,
                "question_count": parsed.get("total_questions", 0),
                "group_count": parsed.get("total_groups", 0),
                "skipped_count": len(parsed.get("skipped_rows", [])),
            },
            status=(
                status.HTTP_200_OK if is_valid else status.HTTP_400_BAD_REQUEST
            ),
        )

    @extend_schema(
        tags=["Manage Forms"],
        summary="Enqueue a form definition import job (FB-007)",
        request={"multipart/form-data": ImportFormSerializer},
    )
    @action(
        detail=False,
        methods=["post"],
        url_path="import",
        parser_classes=[MultiPartParser],
    )
    def import_definition(self, request, *args, **kwargs):
        file_obj = request.FILES.get("file")
        if not file_obj:
            return Response(
                {"message": "file is required"},
                status=status.HTTP_400_BAD_REQUEST,
            )

        max_size = getattr(
            settings, "FORM_IMPORT_MAX_FILE_SIZE", 5 * 1024 * 1024
        )
        if file_obj.size > max_size:
            return Response(
                {"message": "File too large"},
                status=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            )

        mode = request.data.get("mode", "create_or_update")
        if mode not in ("create_or_update", "create_copy"):
            return Response(
                {"message": "mode must be create_or_update or create_copy"},
                status=status.HTTP_400_BAD_REQUEST,
            )

        # FB-019: curator-only import as a Library template. Uses the normal
        # create_or_update semantics — the file's form id is preserved on first
        # import and the matching template is updated in place on re-import
        # (library env-sync); the job tags the registration root
        # meta.template=true. Gated beyond form_create (which a curator passes)
        # by IsCurator; the in-body form_edit gate below still guards the
        # update path (a curator passes it via the FB-018 bypass).
        as_template, forbidden = self._curator_template_flag(request)
        if forbidden:
            return forbidden

        parent_id = request.data.get("parent_id")
        if parent_id:
            try:
                parent_id = int(parent_id)
            except (TypeError, ValueError):
                return Response(
                    {"message": "parent_id must be an integer"},
                    status=status.HTTP_400_BAD_REQUEST,
                )

        # Server-side re-validation (preflight is advisory, never trusted)
        try:
            raw = json.loads(file_obj.read().decode("utf-8"))
        except Exception:
            return Response(
                {"message": "Invalid JSON file"},
                status=status.HTTP_400_BAD_REQUEST,
            )

        norm = normalize_form_definition(raw)
        issues = validate_form_definition(norm)
        errors = [i for i in issues if i.get("level") == "error"]
        if errors:
            return Response(
                {"valid": False, "errors": errors},
                status=status.HTTP_400_BAD_REQUEST,
            )

        # update-mode: require form_edit permission
        file_form_id = norm.get("form_id")
        if (
            mode == "create_or_update"
            and file_form_id is not None
            and Forms.objects.for_user(request.user)
            .filter(id=file_form_id)
            .exists()
        ):
            edit_perm = FormBuilderAccess(FeatureAccessTypes.form_edit)()
            if not edit_perm.has_permission(request, self):
                return Response(status=status.HTTP_403_FORBIDDEN)

        # Persist file to upload storage (DD-6)
        file_obj.seek(0)
        fs = FileSystemStorage()
        uid = "_".join(str(uuid4()).split("-")[:-1])
        filename = f"import-form-{request.user.id}-{uid}.json"
        tmp = fs.save(f"./tmp/{file_obj.name}", file_obj)
        tmp_path = fs.path(tmp)
        storage.upload(file=tmp_path, filename=filename, folder="upload")

        job = Jobs.objects.create(
            type=JobTypes.import_form,
            status=JobStatus.on_progress,
            user=request.user,
            info={
                "file": filename,
                "mode": mode,
                "parent_id": parent_id,
                "form_id": file_form_id,
                "as_template": as_template,
            },
        )
        task_id = async_task(
            "api.v1.v1_forms.tasks.import_form_job",
            job.id,
            hook="api.v1.v1_forms.tasks.import_form_job_result",
        )
        job.task_id = task_id
        job.save(update_fields=["task_id"])

        return Response(
            {"task_id": task_id, "job_id": job.id},
            status=status.HTTP_200_OK,
        )

    @extend_schema(
        tags=["Manage Forms"],
        summary="Enqueue an XLSForm (.xlsx) import job (FB-016)",
        request={"multipart/form-data": XLSFormImportSerializer},
    )
    @action(
        detail=False,
        methods=["post"],
        url_path="import/xlsform",
        parser_classes=[MultiPartParser],
    )
    def import_xlsform(self, request, *args, **kwargs):
        file_obj = request.FILES.get("file")
        if not file_obj:
            return Response(
                {"message": "file is required"},
                status=status.HTTP_400_BAD_REQUEST,
            )

        if not (
            file_obj.name.endswith(".xlsx") or file_obj.name.endswith(".xls")
        ):
            return Response(
                {"message": "Only .xlsx or .xls files are supported"},
                status=status.HTTP_400_BAD_REQUEST,
            )

        max_size = getattr(
            settings, "FORM_IMPORT_MAX_FILE_SIZE", 5 * 1024 * 1024
        )
        if file_obj.size > max_size:
            return Response(
                {"message": "File too large"},
                status=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            )

        form_type = request.data.get("form_type", "registration")
        if form_type not in ("registration", "monitoring"):
            return Response(
                {"message": "form_type must be registration or monitoring"},
                status=status.HTTP_400_BAD_REQUEST,
            )

        parent_id = request.data.get("parent_id")
        if parent_id is not None and parent_id != "":
            try:
                parent_id = int(parent_id)
            except (TypeError, ValueError):
                return Response(
                    {"message": "parent_id must be an integer"},
                    status=status.HTTP_400_BAD_REQUEST,
                )
        else:
            parent_id = None

        if form_type == "monitoring" and not parent_id:
            return Response(
                {"message": "parent_id is required for monitoring forms"},
                status=status.HTTP_400_BAD_REQUEST,
            )

        # FB-019: curator-only import as a Library template. With as_template
        # the XLSForm job switches to create_or_update (id-lock via settings
        # form_id); a workspace import stays create_copy. Only the tag + this
        # gate are new.
        as_template, forbidden = self._curator_template_flag(request)
        if forbidden:
            return forbidden

        # Server-side pre-validation
        try:
            parsed = parse_xlsform(file_obj)
        except Exception as exc:
            return Response(
                {"message": f"Invalid XLSForm file: {exc}"},
                status=status.HTTP_400_BAD_REQUEST,
            )

        errors, _ = validate_xlsform_preflight(parsed)
        if errors:
            return Response(
                {"valid": False, "errors": errors},
                status=status.HTTP_400_BAD_REQUEST,
            )

        # Persist file to upload storage
        file_obj.seek(0)
        fs = FileSystemStorage()
        uid = "_".join(str(uuid4()).split("-")[:-1])
        filename = f"import-xlsform-{request.user.id}-{uid}.xlsx"
        tmp = fs.save(f"./tmp/{file_obj.name}", file_obj)
        tmp_path = fs.path(tmp)
        storage.upload(file=tmp_path, filename=filename, folder="upload")

        job = Jobs.objects.create(
            type=JobTypes.import_form,
            status=JobStatus.on_progress,
            user=request.user,
            info={
                "file": filename,
                "form_type": form_type,
                "parent_id": parent_id,
                "as_template": as_template,
            },
        )
        task_id = async_task(
            "api.v1.v1_forms.tasks.import_xlsform_job",
            job.id,
            hook="api.v1.v1_forms.tasks.import_form_job_result",
        )
        job.task_id = task_id
        job.save(update_fields=["task_id"])

        return Response(
            {"task_id": task_id, "job_id": job.id},
            status=status.HTTP_200_OK,
        )

    @extend_schema(
        tags=["Manage Forms"],
        summary="Poll import job status (FB-007)",
    )
    @action(
        detail=False,
        methods=["get"],
        url_path=r"import/status/(?P<task_id>[^/.]+)",
    )
    def import_status(self, request, task_id=None, *args, **kwargs):
        try:
            job = Jobs.objects.get(
                task_id=task_id,
                type=JobTypes.import_form,
                user=request.user,
            )
        except Jobs.DoesNotExist:
            return Response(
                {"message": "Job not found"},
                status=status.HTTP_404_NOT_FOUND,
            )

        resp = {
            "status": JobStatus.FieldStr.get(job.status),
            "form": None,
            "errors": None,
            "warnings": None,
        }

        if job.status == JobStatus.done and job.result:
            try:
                result = json.loads(job.result)
                resp["form"] = {
                    "id": result.get("form_id"),
                    "name": result.get("form_name"),
                    "action": result.get("action"),
                }
                resp["warnings"] = result.get("warnings")
            except Exception:
                pass

        if job.status == JobStatus.failed and job.result:
            try:
                resp["errors"] = json.loads(job.result)
            except Exception:
                resp["errors"] = [{"code": "unknown", "message": job.result}]

        return Response(resp)
