from django.test.utils import override_settings

from api.v1.v1_data.models import Answers, FormData
from api.v1.v1_forms.constants import FormStatus, QuestionTypes
from api.v1.v1_forms.models import (
    Forms,
    QuestionGroup,
    Questions,
    UserForms,
)
from api.v1.v1_profile.constants import DataAccessTypes
from api.v1.v1_profile.models import (
    Administration,
    Role,
    RoleAccess,
    UserRole,
)
from api.v1.v1_users.models import SystemUser
from utils.tenant_test_case import TenantIsolationTestCase


# Every fixture creates several users; a fast hasher keeps the tests quick.
@override_settings(
    USE_TZ=False,
    TEST_ENV=True,
    PASSWORD_HASHERS=["django.contrib.auth.hashers.MD5PasswordHasher"],
)
class SimpleApprovalTestCase(TenantIsolationTestCase):
    """Two workspaces with simple approval on.

    Each has root > district (`child`) > village, plus a second district,
    and a registration form with a monitoring form.
    """

    def make_tenant(self, sub):
        side = super().make_tenant(sub)
        side["tenant"].simple_approval = True
        side["tenant"].save()
        district = side["child"]
        side["village"] = Administration.objects.create(
            parent=district,
            level=side["child_level"],
            name=f"{sub}-v",
            tenant=side["tenant"],
        )
        side["other_district"] = Administration.objects.create(
            parent=side["root"],
            level=side["child_level"],
            name=f"{sub}-other",
            tenant=side["tenant"],
        )
        side["monitoring"] = Forms.objects.create(
            name=f"{sub}-monitoring",
            tenant=side["tenant"],
            status=FormStatus.published,
            parent=side["form"],
        )
        return side

    def setUp(self):
        super().setUp()
        self.submitter = self.make_member(
            "submitter@acme.org", DataAccessTypes.submit, self.a["root"]
        )
        self.approver = self.make_member(
            "approver@acme.org", DataAccessTypes.approve, self.a["child"]
        )

    def make_member(self, email, access, administration, form=True):
        """A user of workspace A with one role; assigned to its form."""
        user = SystemUser.objects.create(
            email=email,
            first_name=email.split("@")[0],
            last_name="Test",
            tenant=self.a["tenant"],
        )
        user.set_password("Secret#Pass123")
        user.save()
        self.give_role(user, access, administration)
        if form:
            UserForms.objects.create(user=user, form=self.a["form"])
        return user

    def give_role(self, user, access, administration):
        level = administration.level
        role, _ = Role.objects.get_or_create(
            name=f"{DataAccessTypes.FieldStr[access]} {level.level}",
            tenant=administration.tenant,
            defaults={"administration_level": level},
        )
        RoleAccess.objects.get_or_create(role=role, data_access=access)
        UserRole.objects.create(user=user, administration=administration, role=role)

    def make_data(self, name="Clinic Tobi", side=None, **overrides):
        side = side or self.a
        return FormData.objects.create(
            **{
                "name": name,
                "form": side["form"],
                "administration": side["village"],
                "created_by": (self.submitter if side is self.a else side["user"]),
                "is_pending": True,
                **overrides,
            }
        )

    def add_questions(self, form):
        """Name (text), beds (number) and a repeatable contact (text)."""
        group = QuestionGroup.objects.create(form=form, name="g", order=1)
        repeat = QuestionGroup.objects.create(
            form=form, name="r", order=2, repeatable=True
        )
        rows = (
            ("name", QuestionTypes.text, group),
            ("beds", QuestionTypes.number, group),
            ("contact", QuestionTypes.text, repeat),
        )
        return {
            name: Questions.objects.create(
                form=form,
                question_group=in_group,
                name=name,
                label=name,
                type=type,
                order=order,
            )
            for order, (name, type, in_group) in enumerate(rows, 1)
        }

    def answer(self, data, question, index=0, **values):
        return Answers.objects.create(
            data=data,
            question=question,
            index=index,
            created_by=data.created_by,
            **values,
        )

    def answers_of(self, data):
        """{(question name, repeat index): answer}"""
        return {
            (a.question.name, a.index): (
                a.value if a.question.type == QuestionTypes.number else a.name
            )
            for a in Answers.objects.filter(data=data).select_related("question")
        }

    def switch_off(self):
        self.a["tenant"].simple_approval = False
        self.a["tenant"].save()

    def get(self, user, url, **params):
        return self.client.get(url, params, **self.auth(user))

    def post(self, user, url, payload):
        return self.client.post(
            url, payload, content_type="application/json", **self.auth(user)
        )
