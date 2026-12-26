from django.db import migrations
from django.db.models import Count, Q

PENDING = 1
APPROVED = 2


def reopen_stuck_batches(apps, schema_editor):
    """Take back approvals that were only a corrected answer.

    Correcting an answer used to mark the approver's approval as approved
    without finishing the batch. In a batch that is still open this left:

    - every level approved, so nobody could decide any more. The last level
      gets its approval back.
    - a level approved before the levels below it, which the screens never
      allow. It would let the batch finish without that level deciding.

    A person still decides each batch; nothing is published here. A lower
    number is a higher level, which decides later.
    """
    DataBatch = apps.get_model("v1_approval", "DataBatch")
    DataApproval = apps.get_model("v1_approval", "DataApproval")
    open_batches = DataBatch.objects.filter(
        approved=False,
        batch_data_list__data__is_pending=True,
        batch_data_list__data__deleted_at__isnull=True,
    ).values("id")
    rows = (
        DataApproval.objects.filter(batch__in=open_batches)
        .values_list("batch_id", "administration__level__level")
        .annotate(done=Count("id", filter=Q(status=APPROVED)))
    )
    batches = {}
    for batch_id, level, done in rows:
        batches.setdefault(batch_id, {})[level] = done
    for batch_id, levels in batches.items():
        undecided = [level for level, done in levels.items() if not done]
        if undecided:
            wrong = [
                level for level, done in levels.items()
                if done and level < max(undecided)
            ]
        else:
            wrong = [min(levels)]
        if not wrong:
            continue
        ids = DataApproval.objects.filter(
            batch_id=batch_id,
            administration__level__level__in=wrong,
            status=APPROVED,
        ).values_list("id", flat=True)
        DataApproval.objects.filter(id__in=list(ids)).update(status=PENDING)


class Migration(migrations.Migration):

    dependencies = [
        (
            "v1_approval",
            "0002_rename_file_databatchattachments_file_path_and_more",
        ),
    ]

    operations = [
        migrations.RunPython(
            reopen_stuck_batches, migrations.RunPython.noop
        ),
    ]
