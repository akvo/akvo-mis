import logging
from email.utils import make_msgid
from pathlib import Path

from django.core.mail import EmailMultiAlternatives
from django.core.mail.utils import DNS_NAME
from django.template.loader import render_to_string
from rest_framework import serializers
from utils.custom_serializer_fields import CustomChoiceField
from mis.settings import (
    EMAIL_FROM,
    WEBDOMAIN,
    APP_NAME,
    TENANT_PURGE_AFTER_HOURS,
)

logger = logging.getLogger(__name__)


class EmailTypes:
    user_register = "user_register"
    user_approval = "user_approval"
    user_forgot_password = "user_forgot_password"
    user_invite = "user_invite"
    user_activation = "user_activation"
    user_update = "user_update"
    data_approval = "data_approval"
    data_rejection = "data_rejection"
    batch_approval = "batch_approval"
    batch_rejection = "batch_rejection"
    submission_rejection = "submission_rejection"
    inform_batch_rejection_approver = "inform_batch_rejection_approver"
    pending_approval = "pending_approval"
    upload_error = "upload_error"
    new_request = "new_request"
    unchanged_data = "unchanged_data"
    feedback = "feedback"
    administration_upload = "administration_upload"
    administration_prefilled = "administration_prefilled"
    data_onboarding_applied = "data_onboarding_applied"
    data_onboarding_failed = "data_onboarding_failed"

    FieldStr = {
        user_register: "user_register",
        user_approval: "user_approval",
        user_forgot_password: "user_forgot_password",
        user_invite: "user_invite",
        user_activation: "user_activation",
        user_update: "user_update",
        data_approval: "data_approval",
        data_rejection: "data_rejection",
        batch_approval: "batch_approval",
        batch_rejection: "batch_rejection",
        submission_rejection: "submission_rejection",
        inform_batch_rejection_approver: "inform_batch_rejection_approver",
        pending_approval: "pending_approval",
        upload_error: "upload_error",
        new_request: "new_request",
        unchanged_data: "unchanged_data",
        feedback: "feedback",
        administration_upload: "administration_upload",
        administration_prefilled: "administration_prefilled",
        data_onboarding_applied: "data_onboarding_applied",
        data_onboarding_failed: "data_onboarding_failed",
    }


class ListEmailTypeRequestSerializer(serializers.Serializer):
    type = CustomChoiceField(
        choices=list(EmailTypes.FieldStr.keys()), required=True
    )


def resolve_email_tenant_name(context: dict) -> str:
    """Extract and sanitize tenant name from email context.

    Precedence:
    1. context['tenant_name'] or context['name']
    2. context['tenant'].name or context['tenant'].subdomain
    3. context['user'].tenant.name or context['user'].tenant.subdomain
    4. Fallback to APP_NAME
    """
    raw_name = None
    if context.get("tenant_name"):
        raw_name = str(context["tenant_name"])
    elif context.get("name"):
        raw_name = str(context["name"])
    elif context.get("tenant"):
        tenant = context["tenant"]
        raw_name = (
            getattr(tenant, "name", None)
            or getattr(tenant, "subdomain", None)
        )
    elif context.get("user") and getattr(context["user"], "tenant", None):
        tenant = context["user"].tenant
        raw_name = (
            getattr(tenant, "name", None)
            or getattr(tenant, "subdomain", None)
        )

    if not raw_name:
        raw_name = APP_NAME

    # CRLF injection sanitization: strip \r and \n
    sanitized = str(raw_name).replace("\r", "").replace("\n", "").strip()
    return sanitized or APP_NAME


def email_context(context: dict, type: str):
    raw_tenant_name = resolve_email_tenant_name(context)
    # Workspace display name as-is (no "MIS" suffix); APP_NAME when unknown.
    mis_name = raw_tenant_name or APP_NAME

    # Determine logo URL: custom tenant logo if available, else default
    tenant_logo = None
    if context.get("tenant"):
        tenant_logo = getattr(context["tenant"], "logo", None)
    elif context.get("user") and getattr(context["user"], "tenant", None):
        tenant_logo = getattr(context["user"].tenant, "logo", None)

    if tenant_logo:
        logo_url = (
            tenant_logo
            if str(tenant_logo).startswith("http")
            else f"{WEBDOMAIN}{tenant_logo}"
        )
    else:
        logo_url = f"{WEBDOMAIN}/logo.png"

    context.update(
        {
            "webdomain": WEBDOMAIN,
            "logo": logo_url,
            "site_name": mis_name,
            "mis_name": mis_name,
            "tenant_name": raw_tenant_name,
        }
    )
    if type == EmailTypes.user_register:
        context.update(
            {
                "subject": "Registration",
                "body": f"""Welcome!,
                You are receiving this email because you Signed up to
                the {mis_name}.
                .""",
                "image": f"{WEBDOMAIN}/email-icons/check-circle.png",
                "success_text": "Successfully Registered",
                "message_list": [],
                "explore_button": True,
            }
        )
    if type == EmailTypes.user_approval:
        context.update(
            {
                "subject": "Verified",
                "body": """Congratulations!! You are now a verified user,
                    with great power comes great responsibility""",
                "image": f"{WEBDOMAIN}/email-icons/user.png",
                "info_text": "You can now view, upload and export out \
                data from the following regions.",
                "user_credentials": [
                    {"location": "Kisumu", "credential": "Admin"},
                    {"location": "Nakuru", "credential": "View Only"},
                ],
                "explore_button": True,
            }
        )
    if type == EmailTypes.user_forgot_password:
        button_url = "#"
        if context.get("button_url"):
            button_url = context.get("button_url")
        context.update(
            {
                "subject": "Reset Password",
                "body": """You recently requested a password reset.
                Please disregard this email if it wasn't you and make sure
                you can still login to your account.
                If it was you, please click the following button to
                reset your password
                """,
                "explore_button": False,
                "button": True,
                "button_url": button_url,
                "button_text": "Reset Password",
            }
        )
    if type == EmailTypes.user_activation:
        # Unlike the invite, this link only proves the address is real — the
        # password was already set at sign-up.
        context.update(
            {
                "subject": "Activate your account",
                "body": (
                    "Welcome! Confirm your email address to finish "
                    f"setting up your {mis_name} workspace. Confirm "
                    f"within {TENANT_PURGE_AFTER_HOURS} hours — after "
                    "that the workspace name is released."
                ),
                "align": "left",
                "explore_button": False,
                "button": True,
                "button_url": context.get("button_url", "#"),
                "button_text": "Activate account",
            }
        )
    if type == EmailTypes.user_invite:
        button_url = "#"
        admin = "Administrator"
        if context.get("button_url"):
            button_url = context.get("button_url")
        if context.get("admin"):
            admin = context.get("admin")

        display_tenant = raw_tenant_name or APP_NAME

        body_paragraphs = [
            "Hello,",
            f"{admin} has invited you to join {mis_name}.",
            (
                "Through the platform, you'll be able to access the "
                "information and tools made available to you by your "
                "organisation."
            ),
            (
                "To get started, set up your password using the button below. "
                f"Once your account is activated, you can sign in to "
                f"{mis_name} and access the platform using your account "
                "credentials."
            ),
        ]

        post_button_heading = "What happens next?"
        post_button_steps = [
            "Set up a secure password for your account.",
            (
                f"Sign in to {mis_name} using your registered email address "
                "and password."
            ),
            (
                "Explore the features and information available to you based "
                "on your organisation and assigned access permissions."
            ),
        ]

        warning_note = (
            "If you weren't expecting this invitation, or believe it was sent "
            "to you by mistake, please contact your organisation's "
            "administrator before proceeding."
        )

        sign_off = [
            f"We look forward to welcoming you to {mis_name}.",
            display_tenant,
        ]

        context.update(
            {
                "subject": "New Invitation",
                "title": "Invitation",
                "body": (
                    f"Hello,\n\n{admin} has invited you to join "
                    f"{mis_name}.\n\n"
                    "Through the platform, you'll be able to access the "
                    "information and tools made available to you by your "
                    "organisation.\n\nTo get started, set up your password "
                    "using the button below."
                ),
                "body_paragraphs": body_paragraphs,
                "post_button_heading": post_button_heading,
                "post_button_steps": post_button_steps,
                "warning_note": warning_note,
                "sign_off": sign_off,
                "align": "left",
                "explore_button": False,
                "button": True,
                "button_url": button_url,
                "button_text": "Set Up Your Password",
            }
        )
    if type == EmailTypes.user_update:
        admin = ""
        if context.get("admin"):
            admin = context.get("admin")
        context.update(
            {
                "subject": "Profile Updated",
                "body": (
                    f"Your profile on {mis_name} "
                    f"has been updated by {admin}"
                ),
                "align": "left",
                "explore_button": True,
            }
        )
    if type == EmailTypes.data_approval:
        context.update({
            "subject": "Data Upload Approved",
            "body": "Your Data Upload has been approved by Administrator",
            "image": f"{WEBDOMAIN}/email-icons/check-circle.png",
            "success_text": "Filename Approved",
            "explore_button": True,
        })
    if type == EmailTypes.data_rejection:
        context.update({
            "subject": "Data Upload Rejected",
            "body": """Your Data Upload has been rejected by
                Your admin""",
            "image": f"{WEBDOMAIN}/email-icons/close-circle.png",
            "failed_text": "Filename Rejected",
            "feedback": [
                "Donec dictum neque ac cursus sollicitudin.",
                "Vivamus sodales quam at felis scelerisque, ut tincidunt quam \
                vestibulum.",
                "Nullam sed magna a ligula ultrices rhoncus nec in sapien.",
                "Quisque tincidunt diam in ligula ornare condimentum.",
                "Vivamus sodales quam at felis scelerisque, ut tincidunt quam \
                vestibulum.",
                "Nullam sed magna a ligula ultrices rhoncus nec in sapien.",
            ],
            "explore_button": True,
        })
    if type == EmailTypes.batch_approval:
        context.update(
            {
                "subject": "Batch Approved",
                "image": f"{WEBDOMAIN}/email-icons/check-circle.png",
                "success_text": "Your submission has been approved",
                "align": "left",
                "explore_button": True,
            }
        )
    if type == EmailTypes.batch_rejection:
        context.update(
            {
                "subject": "Batch Rejected",
                "image": f"{WEBDOMAIN}/email-icons/close-circle.png",
                "failed_text": "Your submission batch has been rejected",
                "align": "left",
                "explore_button": True,
            }
        )
    if type == EmailTypes.submission_rejection:
        context.update(
            {
                "subject": "Submission Rejected",
                "image": f"{WEBDOMAIN}/email-icons/close-circle.png",
                "failed_text": "Your submission has been rejected",
                "extend_body": """
            You can correct it on the Submissions page. It will then be
            reviewed again.
            """,
                "align": "left",
                "explore_button": True,
            }
        )
    if type == EmailTypes.inform_batch_rejection_approver:
        context.update(
            {
                "subject": "Batch Rejected",
                "image": f"{WEBDOMAIN}/email-icons/close-circle.png",
                "failed_text": """
            A submission batch that you had approved has been rejected""",
                "align": "left",
                "explore_button": True,
            }
        )
    if type == EmailTypes.pending_approval:
        context.update(
            {
                "subject": "Pending Approval",
                "image": f"{WEBDOMAIN}/email-icons/info-circle.png",
                "info_text": "There is data that is pending your approval!",
                "extend_body": """
            To approve/reject this data submission please visit
            the platform [Data > Approvals] page.
            """,
                "align": "left",
                "explore_button": True,
            }
        )
    if type == EmailTypes.new_request:
        extend_body = "The appovers for this data will be notified"
        if context.get("is_super_admin"):
            extend_body = False
        context.update(
            {
                "image": f"{WEBDOMAIN}/email-icons/info-circle.png",
                "info_text": """
            The spreadsheet that you uploaded has been successfully
            validated and submitted.
            """,
                "extend_body": extend_body,
                "explore_button": True,
            }
        )
    if type == EmailTypes.upload_error:
        context.update(
            {
                "subject": "Upload Error",
                "info_text": f"""Your data upload to {mis_name} failed
            validation checks.""",
                "image": f"{WEBDOMAIN}/email-icons/close-circle.png",
                "failed_text": "Upload Error",
                "extend_body": """The validation errors are attached in \
            this email. It list all the validation errors that were
            found along with the cell number.
            Do note all data upload will need to conform to the questionnaire.
            Please fix the validation errors and upload again.""",
                "align": "left",
                "explore_button": True,
            }
        )
    if type == EmailTypes.unchanged_data:
        context.update(
            {
                "subject": "No Data Updates found",
                "image": f"{WEBDOMAIN}/email-icons/info-circle.png",
                "info_text": """No changes were detected in the data
            that you uploaded""",
                "extend_body": """
            Please make sure that the file you are uploading contains
            updates to exisiting records or new records.
            The approvers for this data HAVE NOT been notified.
            """,
                "explore_button": True,
            }
        )
    if type == EmailTypes.feedback:
        if not context.get("subject"):
            context.update(
                {
                    "subject": "Feedback",
                }
            )
        if not context.get("body"):
            context.update(
                {
                    "body": "Example Feedback content here.",
                }
            )
        context.update({"image": None, "explore_button": False})
    if type == EmailTypes.administration_upload:
        context.update(
            {
                "subject": "Administration Data Submitted",
                "image": f"{WEBDOMAIN}/email-icons/info-circle.png",
                "info_text": """
            The spreadsheet that you uploaded has been successfully
            validated and submitted.
            """,
                "explore_button": True,
            }
        )
    if type == EmailTypes.administration_prefilled:
        context.update(
            {
                "subject": "Prefilled Administration ready to download",
                "image": f"{WEBDOMAIN}/email-icons/info-circle.png",
                "info_text": """
            The spreadsheet that you requested has been successfully
            validated and ready to download.
            """,
            }
        )
    if type == EmailTypes.data_onboarding_applied:
        context.update(
            {
                "subject": "Data Onboarding applied",
                "image": f"{WEBDOMAIN}/email-icons/check-circle.png",
                "info_text": (
                    f"{context.get('file_name', 'Your spreadsheet')} has"
                    " been onboarded. Records loaded per form, and rows"
                    " or answers left out:"
                ),
            }
        )
    if type == EmailTypes.data_onboarding_failed:
        context.update(
            {
                "subject": "Data Onboarding failed",
                "image": f"{WEBDOMAIN}/email-icons/close-circle.png",
                "info_text": (
                    f"{context.get('file_name', 'Your spreadsheet')} could"
                    " not be onboarded. Open the Data Onboarding page to"
                    " see why."
                ),
            }
        )
    # prevent multiline if inside html template
    show_content = (
        context.get("message_list")
        or context.get("user_credentials")
        or context.get("feedback")
    )
    context.update({"show_content": show_content})
    return context


def send_email(
    context: dict,
    type: str,
    path=None,
    content_type=None,
    send=True,
    excel=None,
):
    """Render and send one templated email.

    Returns the rendered HTML when ``send`` is False (the preview path used
    by the ``email_template`` view), otherwise True if the backend accepted
    the message and False if it raised. Never raises: see the except branch.
    """
    context = email_context(context=context, type=type)
    try:

        email_html_message = render_to_string("email/main.html", context)
        msg = EmailMultiAlternatives(
            "{0} - {1}".format(
                context.get("mis_name", APP_NAME),
                context.get("subject")
            ),
            "Email plain text",
            EMAIL_FROM,
            context.get("send_to"),
        )
        msg.attach_alternative(email_html_message, "text/html")
        if path:
            msg.attach(Path(path).name, open(path).read(), content_type)
        if excel:
            msg.attach(
                excel["name"], excel["file"], "application/vnd.ms-excel"
            )
        if not send:
            return email_html_message
        # Stamp our own Message-ID so this log line and the mail server's
        # logs share one handle. Django generates one inside message() when
        # the header is absent, but never reports which, leaving nothing to
        # search for afterwards. setdefault so a caller that set its own wins.
        # Provider-neutral by design: the previous version read an attribute
        # that only one backend ever set.
        message_id = msg.extra_headers.setdefault(
            "Message-ID", make_msgid(domain=DNS_NAME)
        )
        msg.send()
        logger.info(
            "sent %s email to %s (message-id %s)",
            type,
            context.get("send_to"),
            message_id,
        )
        return True
    except Exception:
        # Deliberately does not re-raise. All seventeen call sites treat mail
        # as fire-and-forget, and half of them run inside request handling
        # where a failed notification must not turn into a 500. The bug this
        # replaces was never the swallowing itself -- it was that the swallow
        # left no trace, so a failed send and a successful one looked
        # identical to everybody.
        logger.exception(
            "failed to send %s email to %s", type, context.get("send_to")
        )
        return False
