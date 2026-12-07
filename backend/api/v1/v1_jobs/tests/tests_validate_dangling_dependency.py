import os
import tempfile

import pandas as pd
from django.core.management import call_command
from django.test import TestCase, override_settings

from api.v1.v1_forms.constants import QuestionTypes
from api.v1.v1_forms.models import Forms, QuestionGroup, Questions
from api.v1.v1_jobs.validate_upload import validate
from api.v1.v1_profile.management.commands import administration_seeder
from api.v1.v1_profile.models import Administration


@override_settings(USE_TZ=False, TEST_ENV=True)
class ValidateDanglingDependencyTestCase(TestCase):
    """A question whose `dependency` references a question id that is not in
    the form (deleted question, or a stale id in the form definition) used to
    crash validate() with AttributeError ('NoneType' object has no attribute
    'id'), aborting the whole upload with no error email emitted."""

    def setUp(self):
        call_command("form_seeder", "--test")
        rows = [
            {
                "code_0": "ID",
                "National_0": "Indonesia",
                "code_1": "ID-JK",
                "Province_1": "Jakarta",
            }
        ]
        administration_seeder.seed_administration_test(rows=rows)
        self.administration = Administration.objects.get(name="Jakarta")
        self.form = Forms.objects.get(pk=1)
        group = QuestionGroup.objects.filter(form=self.form).first()
        # Dependency points at a question id that does not exist in this form.
        self.dep_question = Questions.objects.create(
            form=self.form,
            question_group=group,
            name="needs_missing_dep",
            type=QuestionTypes.input,
            order=950,
            dependency=[{"id": 999999999, "options": ["yes"]}],
        )

    def _write_sheet(self, rows):
        path = os.path.join(tempfile.mkdtemp(), "data.xlsx")
        with pd.ExcelWriter(path, engine="xlsxwriter") as writer:
            pd.DataFrame(rows).to_excel(writer, sheet_name="data", index=False)
        return path

    def test_dangling_dependency_does_not_crash_validate(self):
        path = self._write_sheet([{self.dep_question.name: "hello"}])
        # Must not raise AttributeError; a dangling dependency is skipped, and
        # validate returns the (list of) errors so the job can email them.
        errors = validate(
            form=self.form.id,
            administration=self.administration.id,
            file=path,
        )
        self.assertIsInstance(errors, list)
