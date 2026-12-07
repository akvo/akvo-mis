from api.v1.v1_forms.constants import QuestionTypes
from api.v1.v1_data.models import FormData, Answers
from api.v1.v1_jobs.job import (
    transform_form_data_for_report,
    _latest_monitoring_children,
)
from api.v1.v1_jobs.tests._transform_report_base import (
    TransformReportBaseTest,
)


class TransformReportMonitoringTestCase(TransformReportBaseTest):
    def test_transform_form_data_uses_latest_monitoring_inspection(self):
        """Only the latest monitoring submission feeds the report column.

        Regression for #97: a datapoint accumulates many monitoring
        submissions (inspections), but the report has one column per parent.
        It must show the most recent inspection's answer, not a merge of all
        past inspections (which leaked stale data, e.g. a CBT value the
        current inspection never recorded).
        """
        child_form = self.form.children.first()
        if not child_form:
            self.skipTest("No child form available for testing")

        # Pick a plain text/input question so the stored `name` is the value
        # rendered in the report (option types would format differently).
        child_question = None
        for qg in child_form.form_question_group.all():
            child_question = qg.question_group_question.filter(
                type__in=[QuestionTypes.text, QuestionTypes.input]
            ).first()
            if child_question:
                break
        if not child_question:
            self.skipTest("No text/input question in child form")

        # Two inspections of the same parent; the second is the latest.
        older = FormData.objects.create(
            name="Older inspection",
            form=child_form,
            administration=self.administration,
            created_by=self.user,
            parent=self.data,
            is_pending=False,
        )
        latest = FormData.objects.create(
            name="Latest inspection",
            form=child_form,
            administration=self.administration,
            created_by=self.user,
            parent=self.data,
            is_pending=False,
        )
        # created is auto-set in insertion order, so `latest` is most recent.
        Answers.objects.create(
            data=older,
            question=child_question,
            name="stale-previous-answer",
            created_by=self.user,
        )
        Answers.objects.create(
            data=latest,
            question=child_question,
            name="current-answer",
            created_by=self.user,
        )

        # Deterministic contract: the helper yields only the latest
        # submission per child form, never the older inspection.
        picked = _latest_monitoring_children(self.data, [child_form])
        self.assertIn(latest, picked)
        self.assertNotIn(older, picked)

        result = transform_form_data_for_report(
            self.form,
            selection_ids=[self.data.id],
            child_form_ids=[child_form.id],
        )

        all_answers = [
            ans for group in result for q in group["questions"] for ans in q["answers"]
        ]
        self.assertIn(
            "current-answer",
            all_answers,
            "Latest inspection's answer must appear in the report",
        )
        self.assertNotIn(
            "stale-previous-answer",
            all_answers,
            "A previous inspection's answer must not leak into the report",
        )

        older.delete(hard=True)
        latest.delete(hard=True)
