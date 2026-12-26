# Create your views here.
import base64
import binascii
import datetime
import logging
import re
from math import ceil
from pathlib import Path
from uuid import uuid4

from django.conf import settings
from django.contrib.auth import authenticate
from django.core import signing
from django.core.management import call_command
from django.core.signing import BadSignature
from django.db import IntegrityError, transaction
from django.db.models import Value, Q, Count
from django.db.models.functions import Coalesce, Concat
from django.http import HttpResponse
from django.utils import timezone
from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import (
    extend_schema,
    inline_serializer,
    OpenApiParameter,
    OpenApiResponse,
)
from jsmin import jsmin
from rest_framework import status, serializers
from rest_framework.decorators import (
    api_view,
    permission_classes,
    throttle_classes,
)
from rest_framework.generics import get_object_or_404
from rest_framework.pagination import PageNumberPagination
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView
from rest_framework_simplejwt.tokens import RefreshToken
from api.v1.v1_approval.constants import DataApprovalStatus
from api.v1.v1_approval.functions import lock_simple_approval
from api.v1.v1_data.models import FormData
from api.v1.v1_forms.constants import FormStatus
from api.v1.v1_forms.services.form_library import (
    clone_family,
    library_registration_qs,
)
from api.v1.v1_files.functions import upload_file
from django.core.files.base import ContentFile
from api.v1.v1_profile.constants import OrganisationTypes
from api.v1.v1_profile.models import (
    Administration,
    Levels,
    Role,
)
from api.v1.v1_profile.constants import FeatureAccessTypes, FeatureTypes
from api.v1.v1_users.models import (
    SystemUser,
    Organisation,
    OrganisationAttribute,
    Tenant,
)
from api.v1.v1_users.serializers import (
    LoginSerializer,
    UserSerializer,
    VerifyInviteSerializer,
    SetUserPasswordSerializer,
    ListAdministrationSerializer,
    AddEditUserSerializer,
    ListUserSerializer,
    ListUserRequestSerializer,
    ListLevelSerializer,
    UserDetailSerializer,
    ForgotPasswordSerializer,
    OrganisationListSerializer,
    AddEditOrganisationSerializer,
    OrganisationAttributeChildrenSerializer,
    RoleOptionSerializer,
    UpdateProfileSerializer,
    RegisterSerializer,
    ResendActivationSerializer,
    ConfigureSerializer,
    TenantBrandingSerializer,
    TenantSimpleApprovalSerializer,
    accounts_for_email,
    tenant_is_configured,
)
from mis.settings import REST_FRAMEWORK
from utils.custom_permissions import AddUserAccess, IsSuperAdmin
from utils.custom_serializer_fields import validate_serializers_message
from utils.default_serializers import DefaultResponseSerializer
from utils.email_helper import send_email
from utils.throttling import (
    EmailDispatchEmailThrottle,
    EmailDispatchIPThrottle,
    FormLibraryIPThrottle,
    LoginEmailThrottle,
    LoginIPThrottle,
    SubdomainCheckIPThrottle,
)
from utils.workspace_name import (
    host_collision_reason,
    self_service_reason,
)
from utils.email_helper import ListEmailTypeRequestSerializer, EmailTypes
from utils.tenant_host import (
    console_web_url,
    is_admin_host,
    is_base_domain,
    tenant_may_embed,
    tenant_web_url,
)

logger = logging.getLogger(__name__)


def user_web_url(user):
    """The host an emailed link for this account must point at.

    Everything past such a link is bound to one host: it ends in a
    session, and a session is only valid where it was issued. An
    operator has no workspace but does have a host -- the console --
    and sending them to the base domain would hand them a session on
    the one origin that refuses to sign them in.
    """
    if user.is_platform_admin and user.tenant_id is None:
        return console_web_url()
    return tenant_web_url(user.tenant)


def send_activation_email(user):
    # For an account that already has a password: the registrant chose
    # one at signup and only has to prove the address is theirs, so the
    # link ends in a session. An account someone else created has no
    # password and must be sent send_invitation_email instead.
    #
    # The signed pk is the whole token — no state to store and no row to
    # clean up if the link is never followed. `activate` bounds its age.
    send_email(
        type=EmailTypes.user_activation,
        context={
            "send_to": [user.email],
            "user": user,
            "tenant": user.tenant,
            "button_url": (
                f"{user_web_url(user)}/activate/{signing.dumps(user.pk)}"
            ),
        },
    )


# LP-005: the onboarding wizard's optional logo arrives on /register as a data
# URL. Decode it server-side and store it on the tenant at creation time (this
# view is privileged, so it does not need the authenticated upload/logo path).
# Non-fatal by contract: any problem here just skips the logo and lets sign-up
# proceed, so a malformed image can never block creating the workspace.
_LOGO_ALLOWED_EXT = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/jpg": "jpg",
}
_LOGO_MAX_BYTES = 2 * 1024 * 1024
# ~2.7 MB of base64 for a 2 MB image, plus the data-URL prefix. Guards the
# work done before decoding; the body is bounded by Django's upload-size cap.
_LOGO_MAX_CHARS = 3_000_000
_LOGO_DATA_URL_RE = re.compile(r"^data:(image/[a-z]+);base64,(.+)$", re.DOTALL)


def _save_tenant_logo(tenant, data_url):
    # Fully defensive: `logo` is read straight from the request body, so it may
    # be None, a non-string, or oversized. Any of those just means "no logo".
    if not isinstance(data_url, str) or len(data_url) > _LOGO_MAX_CHARS:
        return
    match = _LOGO_DATA_URL_RE.match(data_url)
    if not match:
        return
    ext = _LOGO_ALLOWED_EXT.get(match.group(1))
    if not ext:
        return
    try:
        raw = base64.b64decode(match.group(2), validate=True)
    except (binascii.Error, ValueError):
        return
    if not raw or len(raw) > _LOGO_MAX_BYTES:
        return
    filename = f"logo-{uuid4()}.{ext}"
    upload_file(file=ContentFile(raw), filename=filename, folder="logo")
    tenant.logo = f"/logo/{filename}"
    tenant.save(update_fields=["logo"])


def send_invitation_email(user, invited_by):
    # For an account created by somebody else, which therefore has no
    # password. The link ends in the set-password form rather than in a
    # session: an activation link would sign the invitee in with the
    # unusable password they were created with, and the next time they
    # came back there would be nothing to sign in with.
    #
    send_email(
        type=EmailTypes.user_invite,
        context={
            "send_to": [user.email],
            "user": user,
            "tenant": user.tenant,
            "admin": invited_by.name,
            "button_url": (
                f"{user_web_url(user)}/login/{signing.dumps(user.pk)}"
            ),
        },
    )


def send_email_to_user(type, user, request):
    url = f"{tenant_web_url(user.tenant)}/login/{signing.dumps(user.pk)}"
    user = SystemUser.objects.get(pk=user.pk)
    user_forms = [uf.form for uf in user.user_form.all()]
    listing = [
        info
        for role in user.user_user_role.all()
        for info in (
            {
                "name": "Role",
                "value": role.role.name if role.role else "N/A",
            },
            {
                "name": "Region",
                "value": role.administration.name,
            },
        )
    ]
    if user_forms:
        user_forms = ", ".join([form.name for form in user_forms])
        listing.append({"name": "Questionnaire", "value": user_forms})
    # TODO Add Administration
    inviter = ""
    if request and hasattr(request, "user") and request.user:
        inviter = getattr(request.user, "name", "")
    admin_name = inviter or "Administrator"

    data = {
        "send_to": [user.email],
        "listing": listing,
        "admin": admin_name,
        "user": user,
        "tenant": user.tenant,
    }
    if type == EmailTypes.user_invite:
        data["button_url"] = url
    send_email(type=type, context=data)


@extend_schema(description="Use to check System health", tags=["Dev"])
@api_view(["GET"])
def health_check(request, version):
    return Response({"message": "OK"}, status=status.HTTP_200_OK)


@extend_schema(description="Get required configuration", tags=["Dev"])
@api_view(["GET"])
def get_config_file(request, version):
    if not Path("source/config/config.min.js").exists():
        call_command("generate_config")
    data = jsmin(open("source/config/config.min.js", "r").read())
    response = HttpResponse(
        data, content_type="application/x-javascript; charset=utf-8"
    )
    return response


@extend_schema(
    description="Use to show email templates",
    tags=["Dev"],
    parameters=[
        OpenApiParameter(
            name="type",
            required=False,
            enum=EmailTypes.FieldStr.keys(),
            type=OpenApiTypes.STR,
            location=OpenApiParameter.QUERY,
        )
    ],
    responses={
        200: OpenApiResponse(
            description="HTML email template", response=OpenApiTypes.STR
        )
    },
    summary="To show email template by type",
)
@api_view(["GET"])
def email_template(request, version):
    serializer = ListEmailTypeRequestSerializer(data=request.GET)
    if not serializer.is_valid():
        return Response(
            {"message": validate_serializers_message(serializer.errors)},
            status=status.HTTP_400_BAD_REQUEST,
        )
    email_type = serializer.validated_data.get("type")
    data = {"subject": "Test", "send_to": []}
    email = send_email(type=email_type, context=data, send=False)
    return HttpResponse(email)


def authenticated_response(user):
    # Signing in and signing up hand back the same thing: a fresh access
    # token, the serialized user, and the cookie the SPA reads. Kept in
    # one place so the two entry points cannot drift apart.
    user.last_login = timezone.now()
    user.save()
    refresh = RefreshToken.for_user(user)
    expiration_time = timezone.make_aware(
        datetime.datetime.fromtimestamp(refresh.access_token["exp"])
    )
    data = UserSerializer(instance=user).data
    data["token"] = str(refresh.access_token)
    data["invite"] = signing.dumps(user.pk)
    data["expiration_time"] = expiration_time
    response = Response(data, status=status.HTTP_200_OK)
    response.set_cookie(
        "AUTH_TOKEN", str(refresh.access_token), expires=expiration_time
    )
    return response


def signing_in_elsewhere(request, user):
    """Is this account signing in at another workspace's address?

    Only the middleware's `request.tenant` is consulted, so this is
    inert on a single-host deployment and on the base domain. The
    middleware itself cannot cover login: the request carries no token
    yet, so there is no session for it to compare against the host.
    """
    tenant = getattr(request, "tenant", None)
    return bool(tenant and user.tenant_id != tenant.id)


# TODO: Remove temp user entry and invite key from the response.
@extend_schema(
    request=LoginSerializer,
    responses={200: UserSerializer, 401: DefaultResponseSerializer},
    tags=["Auth"],
)
@api_view(["POST"])
@throttle_classes([LoginIPThrottle, LoginEmailThrottle])
def login(request, version):
    # On a SaaS deployment the main site signs people up; signing in
    # happens at the workspace's own address. The console is the single
    # exception, because its operators belong to no workspace and so
    # have no workspace address to use. Refusing here, before the
    # serializer, means the credentials are never even evaluated.
    on_admin_host = is_admin_host(request.get_host())
    if (
        settings.BASE_DOMAIN
        and getattr(request, "tenant", None) is None
        and not on_admin_host
    ):
        return Response(
            {
                "message": "Sign in at your workspace address, not the main "
                "site"
            },
            status=status.HTTP_400_BAD_REQUEST,
        )
    serializer = LoginSerializer(data=request.data)
    if not serializer.is_valid():
        return Response(
            {"message": validate_serializers_message(serializer.errors)},
            status=status.HTTP_400_BAD_REQUEST,
        )
    # Legacy convenience account, now test-only: dozens of test modules
    # log in as admin@akvo.org without seeding it first. Production
    # never auto-creates credentials — registration is the way in.
    if settings.TESTING and not SystemUser.objects.all().count():
        SystemUser.objects.create_superuser(
            email="admin@akvo.org",
            password="Test105*",
            first_name="Admin",
            last_name="MIS",
        )

    user = authenticate(
        request=request,
        email=serializer.validated_data["email"],
        password=serializer.validated_data["password"],
        tenant=getattr(request, "tenant", None),
        # The console admits operators and nobody else, and an operator
        # is tenant-less by construction -- so say so, rather than
        # leaving the backend to read a null tenant as "search
        # everywhere". The guard below can only refuse a wrong row; it
        # cannot pick the right one.
        tenant_less_only=on_admin_host,
    )

    # The console is for operators. A workspace account whose
    # credentials happen to land here is refused before any session is
    # minted, and told exactly what the base domain tells it -- so this
    # host reveals nothing about which addresses exist where.
    if (
        user
        and on_admin_host
        and not (user.is_platform_admin and user.tenant_id is None)
    ):
        return Response(
            {
                "message": "Sign in at your workspace address, not the main "
                "site"
            },
            status=status.HTTP_400_BAD_REQUEST,
        )

    if user:
        if user.deleted_at:
            return Response(
                {"message": "User has been deleted"},
                status=status.HTTP_401_UNAUTHORIZED,
            )
        if signing_in_elsewhere(request, user):
            return Response(
                {"message": "This account belongs to a different workspace"},
                status=status.HTTP_401_UNAUTHORIZED,
            )
        # Forget this address's earlier attempts. Any per-email login
        # limit can be spent by anyone who knows the address, which is
        # why the rate is generous; clearing it here removes the
        # commoner case, where somebody mistypes their own password a
        # few times, gets in, and would otherwise carry those attempts
        # for the rest of the hour.
        email_throttle = LoginEmailThrottle()
        throttle_key = email_throttle.get_cache_key(request, None)
        if throttle_key:
            email_throttle.cache.delete(throttle_key)
        return authenticated_response(user)
    # authenticate() returns None for a wrong password AND for a correct
    # password on an unverified account. Telling those apart is what lets the
    # login page offer to resend the activation email instead of leaving the
    # registrant staring at "invalid credentials". It does make login an
    # account-existence oracle, but only for accounts that never activated,
    # and /register already answers "this email is taken" by design.
    unverified_qs = SystemUser.objects.filter(
        email=serializer.validated_data["email"],
        is_active=False,
        deleted_at=None,
    )
    tenant = getattr(request, "tenant", None)
    if tenant is not None:
        unverified_qs = unverified_qs.filter(tenant=tenant)
    unverified = unverified_qs.first()
    if (
        unverified
        and unverified.check_password(serializer.validated_data["password"])
        # …but only at that account's own workspace. Elsewhere the oracle
        # would answer for a workspace the visitor has no business in.
        and not signing_in_elsewhere(request, unverified)
    ):
        return Response(
            {
                "message": (
                    "Please verify your email address to activate your "
                    "account"
                ),
                "unverified": True,
            },
            status=status.HTTP_401_UNAUTHORIZED,
        )
    return Response(
        {"message": "Invalid login credentials"},
        status=status.HTTP_401_UNAUTHORIZED,
    )


@extend_schema(
    responses={
        200: inline_serializer(
            "TenantInfo",
            fields={
                "subdomain": serializers.CharField(),
                "embed_enabled": serializers.BooleanField(
                    required=False,
                    help_text=(
                        "Present only for a signed-in caller. Whether "
                        "this workspace may create embedded dashboards."
                    ),
                ),
            },
        ),
        204: OpenApiResponse(description="Not a workspace address"),
    },
    tags=["Auth"],
    summary="Identify the workspace this address belongs to",
)
@api_view(["GET"])
def tenant_info(request, version):
    """Which workspace, if any, this address belongs to.

    What the answer is *for* is the distinction between a workspace, the
    signup domain (204) and a host this deployment does not serve (404
    from the middleware) — three cases the frontend has to tell apart
    before anyone has signed in.

    One field for an anonymous caller and no more: this endpoint needs
    no credentials, and the host it answers for is guessable, so
    anything unconditional here is published to whoever tries the
    subdomain. It used to also return the workspace's name, taken from
    its root administration unit, to caption the login page — dropped
    along with that caption, because an account belongs to exactly one
    workspace and so nobody needed telling which one they were signing
    in to. Whether the workspace has finished configuring itself was
    never among the fields either: that belongs to the signed-in user's
    own `configured` flag, and a visitor who has not signed in cannot
    act on it.

    `embed_enabled` is the one field that is not unconditional, and the
    condition is the whole reason it lives here. It says which
    commercial tier a workspace is on, which is a fact about the
    customer rather than about the page, so it is answered only to
    someone who has signed in to that workspace. An anonymous caller
    gets the response shape it always got.

    It rides on this endpoint rather than on `config.js` because that
    file is generated once at startup and served from disk to every
    host alike — it has no tenant in scope and so cannot carry a
    per-workspace answer. This endpoint already resolves the tenant
    from the host, and the frontend already refetches it after login,
    which is exactly when the field appears.
    """
    tenant = getattr(request, "tenant", None)
    if not tenant:
        # The base domain, or a single-host deployment. Either way the
        # caller learns there is no workspace here, which is the answer
        # that sends it to the signup page.
        return Response(status=status.HTTP_204_NO_CONTENT)
    body = {
        "subdomain": tenant.subdomain,
        "name": tenant.name or tenant.subdomain,
        "language": getattr(tenant, "language", "en") or "en",
        "logo": tenant.logo,
    }
    if request.user.is_authenticated:
        body["embed_enabled"] = tenant_may_embed(tenant)
    return Response(body, status=status.HTTP_200_OK)


@extend_schema(tags=["Auth"])
@api_view(["GET"])
@throttle_classes([SubdomainCheckIPThrottle])
def register_subdomain(request, version):
    """Read-only availability for the onboarding address step.

    Runs the same three checks the register POST runs -- format, reserved /
    collision names, and uniqueness -- and creates nothing. The register POST
    stays authoritative (it closes the TOCTOU race); this only spares the
    visitor a round-trip to discover a taken or reserved name.
    """
    if not settings.SIGNUP_ENABLED or not is_base_domain(
        request.get_host()
    ):
        return Response(
            {"message": "Self-service sign-up is not available here"},
            status=status.HTTP_403_FORBIDDEN,
        )
    value = (request.query_params.get("value") or "").strip().lower()
    if len(value) < 3:
        return Response(
            {
                "available": False,
                "reason": "Workspace name must be at least 3 characters",
            }
        )
    # Apply the register serializer's 63-char max here, before the
    # reserved-name checks: POST /register (RegexField max_length=63) always
    # rejects a longer label, so it is never "available", and this keeps an
    # oversized hyphenated value out of self_service_reason's profanity scan,
    # whose token search assumes that bound and is costlier on this public GET.
    if len(value) > 63:
        return Response(
            {
                "available": False,
                "reason": "Workspace name must be at most 63 characters",
            }
        )
    if not re.fullmatch(r"[a-z0-9]([a-z0-9-]*[a-z0-9])?", value):
        return Response(
            {
                "available": False,
                "reason": (
                    "Only lowercase letters, digits and hyphens, and it "
                    "cannot start or end with a hyphen"
                ),
            }
        )
    reason = host_collision_reason(value) or self_service_reason(value)
    if reason:
        return Response({"available": False, "reason": reason})
    if Tenant.objects.filter(subdomain=value).exists():
        return Response(
            {"available": False, "reason": "That address is taken."}
        )
    return Response({"available": True, "reason": None})


@extend_schema(tags=["Auth"])
@api_view(["GET"])
@throttle_classes([FormLibraryIPThrottle])
def register_form_library(request, version):
    """Public starter-forms catalogue for the onboarding wizard (LP-004).

    Published registration templates grouped by their FormCategory, each with
    its published monitoring children as {id, name, description} -- names, ids
    and descriptions only (the description is shown on hover), never question
    structure (shown as a read-only tree in the wizard). A
    category with no published template is omitted, and an uncategorised
    template is not surfaced (the wizard groups by category). The register
    POST remains the only write; this read only spares a pre-auth visitor a
    login before they can see what they would be starting with.
    """
    # ponytail: throttled read, no response cache -- the catalogue is small and
    # the query cheap; add a short-TTL cache only if traffic needs it.
    if not settings.SIGNUP_ENABLED or not is_base_domain(
        request.get_host()
    ):
        return Response(
            {"message": "Self-service sign-up is not available here"},
            status=status.HTTP_403_FORBIDDEN,
        )
    templates = (
        library_registration_qs()
        .prefetch_related("categories", "children")
        .order_by("name")
    )
    by_category = {}
    for tpl in templates:
        # The monitoring children shown beneath the registration form as a
        # read-only tree -- names/ids/descriptions only, never question
        # structure. Filtered and ordered in Python off the prefetch; small.
        children = [
            {
                "id": child.id,
                "name": child.name,
                "description": child.description,
            }
            for child in sorted(tpl.children.all(), key=lambda c: c.id)
            if child.status == FormStatus.published
        ]
        for category in tpl.categories.all():
            group = by_category.setdefault(
                category.id,
                {
                    "id": category.id,
                    "name": category.name,
                    "slug": category.slug,
                    "templates": [],
                },
            )
            group["templates"].append(
                {
                    "id": tpl.id,
                    "name": tpl.name,
                    "description": tpl.description,
                    "children": children,
                }
            )
    categories = sorted(by_category.values(), key=lambda c: c["name"])
    return Response({"categories": categories})


@extend_schema(
    request=RegisterSerializer,
    responses={200: UserSerializer, 400: DefaultResponseSerializer},
    tags=["Auth"],
)
@api_view(["POST"])
@throttle_classes([EmailDispatchIPThrottle, EmailDispatchEmailThrottle])
def register(request, version):
    # Self-service sign-up belongs to the SaaS deployment's base domain
    # and nowhere else. 403 rather than 404: whether a deployment offers
    # sign-up is observable from its front page, so there is no secret
    # to keep, and a 404 on a route that exists sends the next debugger
    # hunting for a routing bug.
    if not settings.SIGNUP_ENABLED or not is_base_domain(
        request.get_host()
    ):
        return Response(
            {"message": "Self-service sign-up is not available here"},
            status=status.HTTP_403_FORBIDDEN,
        )
    serializer = RegisterSerializer(
        data=request.data, context={"request": request}
    )
    if not serializer.is_valid():
        return Response(
            {
                "message": validate_serializers_message(serializer.errors),
                "details": serializer.errors,
            },
            status=status.HTTP_400_BAD_REQUEST,
        )
    validated = serializer.validated_data
    # Phase 1 of sign-up: create the tenant, which claims the subdomain
    # immediately so nobody can take it during the email round-trip, and an
    # inactive superadmin. No hierarchy — the configuration form creates a
    # level 0 and root that are named from the start, which is what removes
    # the placeholder root the bulk-upload template had to reconcile with.
    try:
        with transaction.atomic():
            tenant_name = (
                (validated.get("name") or "").strip()
                or validated["subdomain"]
            )
            tenant = Tenant.objects.create(
                subdomain=validated["subdomain"],
                name=tenant_name,
                language=validated.get("language", "en"),
                meta=validated.get("meta") or {},
            )
            user = SystemUser.objects.create_superuser(
                email=validated["email"],
                password=validated["password"],
                first_name="",
                last_name="",
                tenant=tenant,
                is_active=False,
            )
    except IntegrityError:
        # Uniqueness is enforced once, by the database. A pre-check in the
        # serializer would only be a read before a write — two concurrent
        # sign-ups would both pass it and one would still lose here. The
        # rolled-back transaction lets us name the field that lost.
        subdomain_taken = Tenant.objects.filter(
            subdomain=validated["subdomain"]
        ).exists()
        field = "subdomain" if subdomain_taken else "email"
        taken = "Subdomain" if subdomain_taken else "Email"
        message = f"{taken} is already registered"
        # `details` is keyed by field name because that is the shape
        # the serializer's own 400 has, and the register form maps it
        # onto the input that caused it. Without it, a *taken* name --
        # much the more frequent refusal -- fell through to the toast
        # while a reserved one explained itself under the field, which
        # is an inconsistency the registrant meets in practice. The
        # `message` is unchanged for callers that still read it.
        return Response(
            {"message": message, "details": {field: [message]}},
            status=status.HTTP_400_BAD_REQUEST,
        )
    # Store the wizard's optional logo (LP-005). Read straight from the request
    # body (not a serializer field) so a bad value cannot 400 the sign-up, and
    # done outside the create transaction and best-effort so a logo failure
    # never undoes a created workspace.
    try:
        _save_tenant_logo(tenant, request.data.get("logo"))
    except Exception:
        logger.exception("register: failed to store tenant logo")
    send_activation_email(user)
    # Deliberately no auth token: the account cannot authenticate until the
    # link is followed, so handing one back would only mislead the client.
    return Response(
        {"message": "Check your email to activate your account"},
        status=status.HTTP_200_OK,
    )


@extend_schema(
    responses={200: UserSerializer, 400: DefaultResponseSerializer},
    tags=["Auth"],
    summary="Activate an account from an emailed link",
)
@api_view(["POST"])
def activate_account(request, version):
    invalid = Response(
        {"message": "Invalid or expired activation link"},
        status=status.HTTP_400_BAD_REQUEST,
    )
    token = request.data.get("token")
    # An absent token is a malformed request, not a signature failure, so it
    # is answered directly rather than routed through the except branch. The
    # str() keeps any other JSON scalar on the BadSignature path.
    if not token:
        return invalid
    try:
        # SignatureExpired subclasses BadSignature, so an expired link and a
        # tampered one land here together — the client is told the same thing
        # either way and offered a resend.
        # Read from settings at call time, not bound at import: the
        # window is one setting shared with the purge job, and tests
        # move it with override_settings.
        pk = signing.loads(
            str(token),
            max_age=settings.TENANT_PURGE_AFTER_HOURS * 3600,
        )
    except BadSignature:
        return invalid
    user = SystemUser.objects.filter(pk=pk, deleted_at=None).first()
    if not user:
        return invalid
    if not user.is_active:
        user.is_active = True
        user.save(update_fields=["is_active"])
    # A full session, the same one login hands out, because the registrant's
    # next step is the configuration form — which is authenticated. Following
    # the link twice is therefore a harmless no-op.
    return authenticated_response(user)


@extend_schema(
    request=ResendActivationSerializer,
    responses={200: DefaultResponseSerializer},
    tags=["Auth"],
    summary="Resend an activation email",
)
@api_view(["POST"])
@throttle_classes([EmailDispatchIPThrottle, EmailDispatchEmailThrottle])
def resend_activation(request, version):
    user = accounts_for_email(
        request, request.data.get("email"), is_active=False
    ).first()
    if user:
        send_activation_email(user)
    # Always the same 200, whether or not anything was sent, so this cannot
    # be used to work out which addresses are registered.
    return Response(
        {
            "message": "If that account needs activating, an email is on its "
            "way"
        },
        status=status.HTTP_200_OK,
    )


@extend_schema(
    request=ConfigureSerializer,
    responses={200: UserSerializer, 400: DefaultResponseSerializer},
    tags=["Auth"],
    summary="Name the workspace and create its hierarchy root",
)
@api_view(["POST"])
@permission_classes([IsAuthenticated])
def configure_project(request, version):
    user = request.user
    if tenant_is_configured(user.tenant):
        # Also the answer for a tenant-less operator account, which has no
        # workspace to configure.
        return Response(
            {"message": "This workspace is already configured"},
            status=status.HTTP_400_BAD_REQUEST,
        )
    serializer = ConfigureSerializer(data=request.data)
    if not serializer.is_valid():
        return Response(
            {
                "message": validate_serializers_message(serializer.errors),
                "details": serializer.errors,
            },
            status=status.HTTP_400_BAD_REQUEST,
        )
    validated = serializer.validated_data
    # One transaction: a half-configured workspace — named user but no root,
    # or a level with no unit at it — would read as unconfigured forever and
    # leave a stray level behind on the retry.
    with transaction.atomic():
        user.first_name = validated["first_name"]
        user.last_name = validated["last_name"]
        user.save(update_fields=["first_name", "last_name"])
        level_zero = Levels.objects.create(
            name=validated["level_0_name"], level=0, tenant=user.tenant
        )
        Administration.objects.create(
            parent=None,
            level=level_zero,
            name=validated["root_unit_name"],
            tenant=user.tenant,
        )
        # Seed the workspace's own organisation so a fresh tenant is not empty
        # of organisations (LP-002: created here, after the tenant exists, from
        # the onboarding answer the wizard staged in Tenant.meta). Fall back to
        # Tenant.meta["org"] when the request omits it, so the wizard's answer
        # is still used if auto-configure fails and the user completes the
        # manual /configure form (which does not send an organisation).
        organisation = (
            validated.get("organisation")
            or (user.tenant.meta or {}).get("org")
            or ""
        )
        if organisation.strip():
            Organisation.objects.get_or_create(
                tenant=user.tenant, name=organisation.strip()
            )
        if validated.get("logo"):
            user.tenant.logo = validated["logo"]
            user.tenant.save(update_fields=["logo"])
    # Starter forms (LP-004): clone the library templates the wizard staged on
    # Tenant.meta. Done AFTER (outside) the config transaction so a clone
    # failure can never roll back a configured workspace -- the workspace is
    # configured either way; the forms are a best-effort bonus.
    _clone_starter_forms(user)
    return Response(
        UserSerializer(instance=user).data, status=status.HTTP_200_OK
    )


def _clone_starter_forms(user):
    """Clone the starter templates the wizard staged on `Tenant.meta`.

    Ids come from server-side `Tenant.meta` (bounded at register), never the
    configure request body, and are re-validated through the public library
    query -- so a tampered meta can only ever clone published templates, and
    arbitrary / cross-tenant ids are silently dropped. Each clone is isolated:
    one failing template is logged and skipped, never failing configuration.
    """
    ids = (user.tenant.meta or {}).get("template_ids") or []
    ids = ids[: RegisterSerializer.MAX_STARTER_FORMS]
    if not ids:
        return
    # Clone in the visitor's selection order, not the database's:
    # filter(pk__in) returns rows in an arbitrary order, so index them and
    # walk `ids`. The library query is the security gate, so unknown,
    # unpublished or cross-tenant ids simply fall out here.
    by_id = {
        form.id: form
        for form in library_registration_qs().filter(pk__in=ids)
    }
    seen = set()
    for template_id in ids:
        template = by_id.get(template_id)
        if template is None or template_id in seen:
            continue
        seen.add(template_id)
        try:
            # Starter forms seed a fresh workspace: the first import of each
            # template keeps its clean name (clone_family counts prior
            # imports per tenant).
            clone_family(template, user=user)
        except Exception:
            logger.exception(
                "LP-004: starter-form clone failed for template %s "
                "(tenant %s)",
                template.id,
                user.tenant_id,
            )


@extend_schema(
    responses={200: UserSerializer},
    tags=["Auth"],
    summary="Get user details from token",
)
@api_view(["GET"])
@permission_classes([IsAuthenticated])
def get_profile(request, version):
    # check user activity
    user = SystemUser.objects.filter(
        pk=request.user.pk, deleted_at=None
    ).first()
    if not user:
        return Response(
            {"message": "User has been deleted"},
            status=status.HTTP_401_UNAUTHORIZED,
        )
    # calculate last activity
    now = timezone.now()
    last_active = user.last_login
    time_diff_hours = None
    if last_active:
        time_diff = now - last_active
        time_diff_hours = time_diff.total_seconds() / 3600
    if time_diff_hours and time_diff_hours >= 4:
        # revoke/logout after 4 hours inactivity
        return Response(
            {"message": "Expired of 4 hours inactivity"},
            status=status.HTTP_401_UNAUTHORIZED,
        )
    return Response(
        UserSerializer(instance=request.user).data, status=status.HTTP_200_OK
    )


@extend_schema(
    request=VerifyInviteSerializer,
    responses={200: DefaultResponseSerializer, 400: DefaultResponseSerializer},
    tags=["User"],
    summary="To verify invitation code",
)
@api_view(["GET"])
def verify_invite(request, version, invitation_id):
    try:
        pk = signing.loads(invitation_id)
        user = SystemUser.objects.get(pk=pk, deleted_at=None)
        return Response(
            {"name": user.get_full_name()}, status=status.HTTP_200_OK
        )
    except BadSignature:
        return Response(
            {"message": "Invalid invite code"},
            status=status.HTTP_400_BAD_REQUEST,
        )
    except SystemUser.DoesNotExist:
        return Response(
            {"message": "Invalid invite code"},
            status=status.HTTP_400_BAD_REQUEST,
        )


@extend_schema(
    request=SetUserPasswordSerializer,
    responses={200: UserSerializer},
    tags=["User"],
    summary="To set user's password",
)
@api_view(["PUT"])
def set_user_password(request, version):
    serializer = SetUserPasswordSerializer(data=request.data)
    if not serializer.is_valid():
        return Response(
            {"message": validate_serializers_message(serializer.errors)},
            status=status.HTTP_400_BAD_REQUEST,
        )
    user: SystemUser = serializer.validated_data.get("invite")
    # An invited account is created inactive and without a usable
    # password, and accepting the invitation is this request -- so this
    # is where it becomes active. Narrowed to accounts that never had a
    # password, because the same endpoint completes a password *reset*:
    # an account an administrator deactivated must not be able to let
    # itself back in through "forgot password".
    if not user.has_usable_password():
        user.is_active = True
    user.set_password(serializer.validated_data.get("password"))
    user.updated = timezone.now()
    user.save()
    # The same response login hands back, cookie included. This used to
    # assemble its own -- a token in the body and no Set-Cookie -- which
    # signed the invitee in for exactly as long as the tab went
    # unreloaded: AUTH_TOKEN is the only thing App.js bootstraps a
    # session from, so the first full page load after accepting landed
    # on the login page. An operator met that on the return trip from
    # inspecting a workspace, which is two cross-origin navigations and
    # so cannot keep anything held in memory.
    return authenticated_response(user)


@extend_schema(
    responses={200: ListAdministrationSerializer},
    tags=["Administration"],
    parameters=[
        OpenApiParameter(
            name="filter",
            required=False,
            type=OpenApiTypes.NUMBER,
            location=OpenApiParameter.QUERY,
        ),
        OpenApiParameter(
            name="filter_children",
            required=False,
            type={"type": "array", "items": {"type": "number"}},
            location=OpenApiParameter.QUERY,
        ),
        OpenApiParameter(
            name="max_level",
            required=False,
            type=OpenApiTypes.NUMBER,
            location=OpenApiParameter.QUERY,
        ),
    ],
    summary="Get list of administration",
)
@api_view(["GET"])
def list_administration(request, version, administration_id):
    if request.user.is_authenticated:
        qs = Administration.objects.for_user(request.user)
    elif getattr(request, "tenant", None) is not None:
        qs = Administration.objects.filter(tenant=request.tenant)
    else:
        qs = Administration.objects.all()
    instance = get_object_or_404(qs, pk=administration_id)
    filter = request.GET.get("filter")
    max_level = request.GET.get("max_level")
    filter_children = request.GET.getlist("filter_children")
    return Response(
        ListAdministrationSerializer(
            instance=instance,
            context={
                "filter": filter,
                "max_level": max_level,
                "filter_children": filter_children,
            },
        ).data,
        status=status.HTTP_200_OK,
    )


@extend_schema(
    responses={200: ListLevelSerializer(many=True)},
    tags=["Administration"],
    summary="Get list of levels",
)
@api_view(["GET"])
def list_levels(request, version):
    response = Response(
        ListLevelSerializer(
            instance=Levels.objects.for_user(request.user), many=True
        ).data,
        status=status.HTTP_200_OK,
    )
    # Levels are per-tenant and fetched at runtime now, so a cached copy
    # would follow one tenant's tiers into another's session.
    response["Cache-Control"] = "no-cache"
    return response


@extend_schema(
    request=AddEditUserSerializer,
    responses={200: DefaultResponseSerializer},
    tags=["User"],
    description="Role Choice are SuperAdmin:1,Admin:2",
    summary="To add user",
)
@api_view(["POST"])
@permission_classes([IsAuthenticated, AddUserAccess])
def add_user(request, version):
    serializer = AddEditUserSerializer(
        data=request.data, context={"user": request.user}
    )
    try:
        if not serializer.is_valid():
            return Response(
                {
                    "message": validate_serializers_message(serializer.errors),
                    "details": serializer.errors,
                },
                status=status.HTTP_400_BAD_REQUEST,
            )
    except Exception as e:
        # Handle unexpected validation errors
        error_message = str(e)
        if hasattr(e, "detail"):
            return Response(
                {
                    "message": validate_serializers_message(e.detail),
                    "details": e.detail,
                },
                status=status.HTTP_400_BAD_REQUEST,
            )
        return Response(
            {"message": error_message, "details": {"error": error_message}},
            status=status.HTTP_400_BAD_REQUEST,
        )

    user = serializer.save()

    if serializer.validated_data.get("inform_user"):
        send_email_to_user(
            type=EmailTypes.user_invite, user=user, request=request
        )
    return Response(
        {"message": "User added successfully"},
        status=status.HTTP_201_CREATED,
    )


@extend_schema(
    responses={
        (200, "application/json"): inline_serializer(
            "UserList",
            fields={
                "current": serializers.IntegerField(),
                "total": serializers.IntegerField(),
                "total_page": serializers.IntegerField(),
                "data": ListUserSerializer(many=True),
            },
        )
    },
    tags=["User"],
    summary="Get list of users",
    parameters=[
        OpenApiParameter(
            name="page",
            required=True,
            type=OpenApiTypes.NUMBER,
            location=OpenApiParameter.QUERY,
        ),
        OpenApiParameter(
            name="trained",
            required=False,
            default=None,
            type=OpenApiTypes.BOOL,
            location=OpenApiParameter.QUERY,
        ),
        OpenApiParameter(
            name="role",
            required=False,
            type=OpenApiTypes.NUMBER,
            location=OpenApiParameter.QUERY,
        ),
        OpenApiParameter(
            name="organisation",
            required=False,
            type=OpenApiTypes.NUMBER,
            location=OpenApiParameter.QUERY,
        ),
        OpenApiParameter(
            name="administration",
            required=False,
            type=OpenApiTypes.NUMBER,
            location=OpenApiParameter.QUERY,
        ),
        OpenApiParameter(
            name="pending",
            required=False,
            type=OpenApiTypes.BOOL,
            location=OpenApiParameter.QUERY,
        ),
        OpenApiParameter(
            name="search",
            required=False,
            type=OpenApiTypes.STR,
            location=OpenApiParameter.QUERY,
        ),
    ],
)
@api_view(["GET"])
@permission_classes([IsAuthenticated, AddUserAccess])
def list_users(request, version):
    serializer = ListUserRequestSerializer(data=request.GET)
    if not serializer.is_valid():
        return Response(
            {"message": validate_serializers_message(serializer.errors)},
            status=status.HTTP_400_BAD_REQUEST,
        )

    filter_data = {}
    exclude_data = {"password__exact": ""}

    if not request.user.is_superuser:
        filter_data["is_superuser"] = False

    filter_adm = serializer.validated_data.get("administration")
    if not request.user.is_superuser:
        user_adm_queryset = request.user.user_user_role.filter(
            role__role_role_feature_access__type=FeatureTypes.user_access,
            role__role_role_feature_access__access=(
                FeatureAccessTypes.invite_user
            ),
        ).order_by("administration__level__level")
        if not filter_adm and user_adm_queryset.exists():
            # Handle multiple user roles - collect accessible administrations
            all_accessible_adm_ids = set()
            for user_role in user_adm_queryset:
                adm = user_role.administration
                # Add the administration itself
                all_accessible_adm_ids.add(adm.id)
                # Add all descendants of this administration
                filter_path = (
                    "{0}{1}.".format(adm.path, adm.id)
                    if adm.path
                    else f"{adm.id}."
                )
                descendants = Administration.objects.filter(
                    path__startswith=filter_path
                ).values_list("id", flat=True)
                all_accessible_adm_ids.update(descendants)

            # Apply filter by all accessible administration IDs
            filter_data["user_user_role__administration_id__in"] = list(
                all_accessible_adm_ids
            )
        elif filter_adm:
            # Handle single administration filter (when explicitly specified)
            filter_path = (
                "{0}{1}.".format(filter_adm.path, filter_adm.id)
                if filter_adm.path
                else f"{filter_adm.id}."
            )
            filter_descendants = list(
                Administration.objects.filter(
                    path__startswith=filter_path
                ).values_list("id", flat=True)
            )
            filter_descendants.append(filter_adm.id)
            final_set = set(filter_descendants)

            # Apply filter by administration IDs
            # Only apply filtering if administration level > 0 (not national)
            if filter_adm.level.level > 0:
                filter_data["user_user_role__administration_id__in"] = list(
                    final_set
                )
    if serializer.validated_data.get("trained") is not None:
        trained = (
            True
            if serializer.validated_data.get("trained").lower() == "true"
            else False
        )
        filter_data["trained"] = trained
    if serializer.validated_data.get("role"):
        role = serializer.validated_data.get("role")
        # Use direct filter on role object instead of role_id
        filter_data["user_user_role__role"] = role
    if serializer.validated_data.get("organisation"):
        filter_data["organisation_id"] = serializer.validated_data.get(
            "organisation"
        )
    if serializer.validated_data.get("pending"):
        filter_data["password__exact"] = ""
        exclude_data.pop("password__exact")

    page_size = REST_FRAMEWORK.get("PAGE_SIZE")
    the_past = timezone.now() - datetime.timedelta(days=10 * 365)
    # also filter soft deletes
    queryset = SystemUser.objects.for_user(request.user).filter(
        deleted_at=None, **filter_data
    )
    # filter by email or fullname
    if serializer.validated_data.get("search"):
        search = serializer.validated_data.get("search")
        queryset = queryset.annotate(
            fullname=Concat("first_name", Value(" "), "last_name")
        )
        queryset = queryset.filter(
            Q(email__icontains=search) | Q(fullname__icontains=search)
        )
    # First get unique IDs to avoid duplicates from joins
    # But make sure to include current user's ID
    user_ids = list(
        queryset.exclude(**exclude_data)
        .values_list("id", flat=True)
        .distinct()
    )

    # Then query again with the distinct IDs
    queryset = (
        SystemUser.objects.filter(id__in=user_ids)
        .annotate(last_updated=Coalesce("updated", Value(the_past)))
        .order_by("-last_updated", "-date_joined")
    )
    paginator = PageNumberPagination()
    instance = paginator.paginate_queryset(queryset, request)
    data = {
        "current": request.GET.get("page"),
        "data": ListUserSerializer(instance=instance, many=True).data,
        "total": queryset.count(),
        "total_page": ceil(queryset.count() / page_size),
    }
    return Response(data, status=status.HTTP_200_OK)


@extend_schema(
    responses={200: RoleOptionSerializer(many=True)},
    tags=["User"],
    summary="Get list of roles",
)
@api_view(["GET"])
@permission_classes([IsAuthenticated])
def get_user_roles(request, version):
    # A role belongs to its level's tenant. Unscoped, this offered every
    # workspace's roles — and without permission_classes DRF's AllowAny
    # default served them to callers with no credential at all.
    roles = Role.objects.for_user(request.user).order_by(
        "administration_level__level"
    )
    data = RoleOptionSerializer(
        instance=roles,
        many=True,
        context={"request": request},
    ).data
    return Response(data, status=status.HTTP_200_OK)


class UserEditDeleteView(APIView):
    permission_classes = [IsAuthenticated, AddUserAccess]

    @extend_schema(
        responses={200: UserDetailSerializer, 204: DefaultResponseSerializer},
        tags=["User"],
        summary="To get user details",
    )
    def get(self, request, user_id, version):
        instance = get_object_or_404(
            SystemUser.objects.for_user(request.user),
            pk=user_id,
            deleted_at=None,
        )
        return Response(
            UserDetailSerializer(
                instance=instance, context={"user": request.user}
            ).data,
            status=status.HTTP_200_OK,
        )

    @extend_schema(
        responses={
            204: OpenApiResponse(description="Deletion with no response")
        },
        tags=["User"],
        summary="To delete user",
    )
    def delete(self, request, user_id, version):
        login_user = request.user
        instance = get_object_or_404(
            SystemUser.objects.for_user(request.user), pk=user_id
        )
        # prevent self deletion
        if login_user.id == instance.id:
            return Response(
                {"message": "Could not do self deletion"},
                status=status.HTTP_409_CONFLICT,
            )
        instance.soft_delete()
        return Response(status=status.HTTP_204_NO_CONTENT)

    @extend_schema(
        request=AddEditUserSerializer,
        responses={200: DefaultResponseSerializer},
        tags=["User"],
        description="Role Choice are SuperAdmin:1,Admin:2,User:4",
        summary="To update user",
    )
    def put(self, request, user_id, version):
        instance = get_object_or_404(
            SystemUser.objects.for_user(request.user),
            pk=user_id,
            deleted_at=None,
        )
        serializer = AddEditUserSerializer(
            data=request.data,
            context={"user": request.user},
            instance=instance,
        )
        if not serializer.is_valid():
            return Response(
                {"message": validate_serializers_message(serializer.errors)},
                status=status.HTTP_400_BAD_REQUEST,
            )

        user = serializer.save()

        # inform user by inform_user payload
        if serializer.validated_data.get("inform_user"):
            send_email_to_user(
                type=EmailTypes.user_update, user=user, request=request
            )
        return Response(
            {"message": "User updated successfully"}, status=status.HTTP_200_OK
        )


@extend_schema(
    request=ForgotPasswordSerializer,
    responses={200: DefaultResponseSerializer},
    tags=["User"],
    summary="To send reset password instructions",
)
@api_view(["POST"])
@throttle_classes([EmailDispatchIPThrottle, EmailDispatchEmailThrottle])
def forgot_password(request, version):
    serializer = ForgotPasswordSerializer(
        data=request.data,
        context={"request": request},
    )
    if not serializer.is_valid():
        return Response(
            {"message": validate_serializers_message(serializer.errors)},
            status=status.HTTP_400_BAD_REQUEST,
        )
    user: SystemUser = serializer.validated_data.get("email")
    # Same host rule as send_activation_email, for the same reason: what
    # waits at the end of this link is a session, and a session is only
    # valid on the host that issued it. An operator has no workspace but
    # does have a host, and the base domain refuses to sign anyone in --
    # /login there redirects to find-workspace, so a reset sent to it
    # can never be completed.
    url = f"{user_web_url(user)}/login/{signing.dumps(user.pk)}"
    data = {
        "button_url": url,
        "send_to": [user.email],
        "user": user,
        "tenant": user.tenant,
    }
    send_email(type=EmailTypes.user_forgot_password, context=data)
    return Response(
        {"message": "Reset password instructions sent to your email"},
        status=status.HTTP_200_OK,
    )


@extend_schema(
    responses={200: OrganisationListSerializer(many=True)},
    parameters=[
        OpenApiParameter(
            name="attributes",
            required=False,
            type=OpenApiTypes.NUMBER,
            location=OpenApiParameter.QUERY,
        ),
        OpenApiParameter(
            name="id",
            required=False,
            type=OpenApiTypes.NUMBER,
            location=OpenApiParameter.QUERY,
        ),
        OpenApiParameter(
            name="search",
            required=False,
            type=OpenApiTypes.STR,
            location=OpenApiParameter.QUERY,
        ),
    ],
    tags=["Organisation"],
    summary="Get list of organisation",
)
@api_view(["GET"])
def list_organisations(request, version):
    id = request.GET.get("id")
    attributes = request.GET.get("attributes")
    search = request.GET.get("search")

    instance = (
        Organisation.objects.for_user(request.user)
        .prefetch_related("organisation_organisation_attribute")
        .annotate(user_count=Count("user_organisation"))
        .all()
    )

    if id:
        instance = instance.filter(pk=id)
    if attributes and not id:
        ids = OrganisationAttribute.objects.filter(type=attributes).distinct(
            "organisation_id"
        )
        instance = instance.filter(pk__in=[o.organisation_id for o in ids])
    if search and not id:
        instance = instance.filter(name__icontains=search)

    return Response(
        OrganisationListSerializer(instance=instance, many=True).data,
        status=status.HTTP_200_OK,
    )


@extend_schema(
    request=AddEditOrganisationSerializer,
    responses={200: DefaultResponseSerializer},
    tags=["Organisation"],
    description="Attributes are member:1,partnership:2",
    summary="To add new organisation",
)
@api_view(["POST"])
@permission_classes([IsAuthenticated, IsSuperAdmin])
def add_organisation(request, version):
    serializer = AddEditOrganisationSerializer(
        data=request.data,
        context={
            "attributes": request.data.get("attributes"),
            "user": request.user,
        },
    )
    if not serializer.is_valid():
        return Response(
            {"message": validate_serializers_message(serializer.errors)},
            status=status.HTTP_400_BAD_REQUEST,
        )
    serializer.save()
    return Response(
        {"message": "Organisation added successfully"},
        status=status.HTTP_200_OK,
    )


class OrganisationEditDeleteView(APIView):
    permission_classes = [IsAuthenticated, IsSuperAdmin]

    @extend_schema(
        responses={200: OrganisationListSerializer},
        tags=["Organisation"],
        summary="To get organisation details",
    )
    def get(self, request, organisation_id, version):
        instance = get_object_or_404(
            Organisation.objects.for_user(request.user).annotate(
                user_count=Count("user_organisation")
            ),
            pk=organisation_id,
        )
        return Response(
            OrganisationListSerializer(instance=instance).data,
            status=status.HTTP_200_OK,
        )

    @extend_schema(
        responses={
            204: OpenApiResponse(description="Deletion with no response")
        },
        tags=["Organisation"],
        summary="To delete organisation",
    )
    def delete(self, request, organisation_id, version):
        instance = get_object_or_404(
            Organisation.objects.for_user(request.user), pk=organisation_id
        )
        instance.delete()
        return Response(status=status.HTTP_204_NO_CONTENT)

    @extend_schema(
        request=AddEditOrganisationSerializer,
        responses={
            200: DefaultResponseSerializer,
            400: DefaultResponseSerializer,
        },
        tags=["Organisation"],
        description="Attributes are member:1,partnership:2",
        summary="To update organisation",
    )
    def put(self, request, organisation_id, version):
        instance = get_object_or_404(
            Organisation.objects.for_user(request.user), pk=organisation_id
        )
        serializer = AddEditOrganisationSerializer(
            data=request.data,
            context={
                "attributes": request.data.get("attributes"),
                "user": request.user,
            },
            instance=instance,
        )
        if not serializer.is_valid():
            return Response(
                {"message": validate_serializers_message(serializer.errors)},
                status=status.HTTP_400_BAD_REQUEST,
            )
        serializer.save()
        return Response(
            {"message": "Organisation updated successfully"},
            status=status.HTTP_200_OK,
        )


@extend_schema(
    responses={200: OrganisationAttributeChildrenSerializer},
    parameters=[
        OpenApiParameter(
            name="attribute",
            required=True,
            enum=OrganisationTypes.FieldStr.keys(),
            type=OpenApiTypes.NUMBER,
            location=OpenApiParameter.QUERY,
        ),
        OpenApiParameter(
            name="selected_id",
            required=False,
            location=OpenApiParameter.PATH,
            type=OpenApiTypes.NUMBER,
            description="ID of the selected organization (optional)",
        ),
    ],
    tags=["Organisation"],
    summary="Get list of organisations for webform options",
)
@api_view(["GET"])
def list_organisation_options(request, version, selected_id=None):
    attribute = request.GET.get("attribute")
    if selected_id:
        return Response(
            {"type_id": attribute, "name": selected_id, "children": []},
            status=status.HTTP_200_OK,
        )
    instance = None
    if attribute:
        instance = OrganisationAttribute.objects.filter(type=attribute).first()
    return Response(
        OrganisationAttributeChildrenSerializer(instance=instance).data,
        status=status.HTTP_200_OK,
    )


@extend_schema(
    request=UpdateProfileSerializer,
    responses={200: UserSerializer},
    tags=["User"],
    summary="To update user profile",
)
@api_view(["PUT"])
@permission_classes([IsAuthenticated])
def update_profile(request, version):
    serializer = UpdateProfileSerializer(
        data=request.data, instance=request.user
    )
    if not serializer.is_valid():
        return Response(
            {"message": validate_serializers_message(serializer.errors)},
            status=status.HTTP_400_BAD_REQUEST,
        )
    user = serializer.save()
    return Response(
        UserSerializer(instance=user).data, status=status.HTTP_200_OK
    )


@extend_schema(
    request=TenantBrandingSerializer,
    responses={200: DefaultResponseSerializer, 400: DefaultResponseSerializer},
    tags=["Auth"],
    summary="Update workspace branding (logo)",
)
@api_view(["PUT", "DELETE"])
@permission_classes([IsAuthenticated])
def update_tenant_branding(request, version):
    tenant = getattr(request.user, "tenant", None)
    if not tenant:
        return Response(
            {"message": "User does not belong to a workspace"},
            status=status.HTTP_400_BAD_REQUEST,
        )
    if not request.user.is_superuser:
        return Response(
            {"message": "Only workspace administrators can update branding"},
            status=status.HTTP_403_FORBIDDEN,
        )

    if request.method == "DELETE":
        tenant.logo = None
        tenant.save(update_fields=["logo"])
    else:
        serializer = TenantBrandingSerializer(data=request.data)
        if not serializer.is_valid():
            return Response(
                {"message": validate_serializers_message(serializer.errors)},
                status=status.HTTP_400_BAD_REQUEST,
            )
        update_fields = []
        if (
            "name" in serializer.validated_data
            and serializer.validated_data.get("name") is not None
        ):
            raw_name = serializer.validated_data["name"].strip()
            tenant.name = raw_name if raw_name else tenant.subdomain
            update_fields.append("name")
        if "logo" in serializer.validated_data:
            tenant.logo = serializer.validated_data.get("logo") or None
            update_fields.append("logo")
        if update_fields:
            tenant.save(update_fields=update_fields)

    root_name = (
        tenant.administrations.filter(parent=None)
        .values_list("name", flat=True)
        .first()
        or ""
    )
    return Response(
        {
            "subdomain": tenant.subdomain,
            "name": tenant.name or root_name or tenant.subdomain,
            "language": getattr(tenant, "language", "en") or "en",
            "logo": tenant.logo,
        },
        status=status.HTTP_200_OK,
    )


@extend_schema(
    request=TenantSimpleApprovalSerializer,
    responses={
        200: TenantSimpleApprovalSerializer,
        400: DefaultResponseSerializer,
        403: DefaultResponseSerializer,
    },
    tags=["Auth"],
    summary="Turn simple approval on or off for the workspace",
)
@api_view(["PUT"])
@permission_classes([IsAuthenticated])
def update_tenant_simple_approval(request, version):
    tenant = getattr(request.user, "tenant", None)
    if not tenant:
        return Response(
            {"message": "User does not belong to a workspace"},
            status=status.HTTP_400_BAD_REQUEST,
        )
    if not request.user.is_superuser:
        return Response(
            {
                "message": (
                    "Only workspace administrators can change the approval "
                    "mode"
                )
            },
            status=status.HTTP_403_FORBIDDEN,
        )
    serializer = TenantSimpleApprovalSerializer(data=request.data)
    if not serializer.is_valid():
        return Response(
            {"message": validate_serializers_message(serializer.errors)},
            status=status.HTTP_400_BAD_REQUEST,
        )
    turn_on = serializer.validated_data["simple_approval"]
    with transaction.atomic():
        # Rejecting takes the same lock, so no submission can be rejected
        # between this count and the switch.
        tenant = lock_simple_approval(tenant)
        # The batch workflow has no per-submission "rejected", so switching
        # off now would silently lose those decisions.
        rejected = 0 if turn_on else FormData.objects.filter(
            form__tenant=tenant,
            is_pending=True,
            review_status=DataApprovalStatus.rejected,
        ).count()
        if not rejected:
            tenant.simple_approval = turn_on
            tenant.save(update_fields=["simple_approval"])
    if rejected:
        return Response(
            {
                "message": (
                    "Simple approval cannot be turned off while there are "
                    "rejected submissions. They must be approved or deleted "
                    "first."
                ),
                "rejected": rejected,
            },
            status=status.HTTP_400_BAD_REQUEST,
        )
    return Response(
        {"simple_approval": tenant.simple_approval},
        status=status.HTTP_200_OK,
    )
