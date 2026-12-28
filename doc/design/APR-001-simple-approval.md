# Feature Design Document

## Feature: APR-001: Simple Approval Mode

**Task ID**: APR-001 (issue #641, epic branch `epic/simple-approval`)
**Author**: Deden Bangkit
**Date**: 2026-12-26
**Status**: Approved

| Task | Delivers | Blocked by |
|---|---|---|
| **1. Backend foundation** | Switch, status fields, submission and upload handlers | none |
| **2. Backend review** | Review queue, approve/reject, edit fixes, reject email | 1 |
| **3. Approver UI** | Pending/Rejected table, inline edit, bulk actions, Control Center panel | 2 |
| **4. Submitter and admin UI** | Status tags, no *Create batch*, switch in Settings | 1 |

Tasks 2 and 4 can run in parallel. One epic issue tracks all four as a
checklist. Each task has its own branch, named
`feature/<epic-issue>-<sequence>-<slug>`, merged into `epic/simple-approval`:

1. `feature/641-1-backend-foundation`
2. `feature/641-2-review-api`
3. `feature/641-3-approver-ui`
4. `feature/641-4-submitter-admin-ui`

The epic merges to `main` when all four are done.

---

## 1. Context & Problem Statement

```
Currently:
- A submitter groups pending data into a batch, and the batch goes up a chain
  of approval levels.
- For a small workspace with one reviewer and little data, batching and
  multi-level sign-off are friction, not control.

Goal:
- A workspace can switch on simple approval: each submission is reviewed on
  its own, and one approver's decision settles it.
```

**Success**: one person takes a submission from "arrived" to "in the dataset"
with one click, without learning what a batch is.

**Anti-goals**: two approval systems that drift apart, or any change to the
batch workflow for workspaces that leave the switch off.

**Non-goals**: comments or attachments on submissions, approval levels in
simple mode, mobile app changes.

---

## 2. Requirements

### User Acceptance Criteria

- [ ] A workspace superadmin can turn simple approval on and off in Settings.
- [ ] With it on, web, mobile and spreadsheet submissions appear one by one in
      the approver's queue. No batch is created.
- [ ] Any one approver covering the submission can approve or reject it,
      whatever their level.
- [ ] A rejected submission can be edited and approved later.
- [ ] Approvers can approve or reject several submissions at once.
- [ ] Submitters see *Pending review* or *Rejected* on their submissions, and
      get an email when something is rejected.
- [ ] With it off, submitting, uploading, batching and approving work as today.

### Technical Acceptance Criteria

- [ ] Every handler decides the mode through one shared helper (D-2).
- [ ] An approve call refreshes the materialized views once, not per item.
- [ ] The review queue has no per-row queries.
- [ ] All reads and writes are scoped to the workspace.

---

## 3. Data Model Changes

| Model | Change | Reason |
|-------|--------|--------|
| `Tenant` | `simple_approval = BooleanField(default=False)` | The switch |
| `FormData` | `review_status = IntegerField(null=True, default=None, choices=DataApprovalStatus)` | Last decision |
| `FormData` | `reviewed_by = FK(SystemUser, SET_NULL, null=True)` | Who decided |
| `FormData` | `reviewed_at = DateTimeField(null=True)` | When |
| `FormData` | `edit_of = FK(self, CASCADE, null=True)` | The record an uploaded edit changes (D-7) |

Schema migrations only. All columns are nullable or defaulted, so existing
rows need no backfill.

### States

`review_status = null` means "no decision yet" (D-3).

| State | `is_pending` | `review_status` |
|---|---|---|
| Waiting for review | true | null |
| Rejected | true | rejected |
| Approved in simple mode | false | approved |
| Published without review, or through a batch | false | null |

The **review queue** is: `is_pending = true`, not in any batch, in a workspace
with `simple_approval` on. Rejected data stays pending, so existing
`is_pending=False` filters keep it out of the dataset, dashboards, exports and
mobile sync.

---

## 4. Handler behaviour

One helper answers the question for all callers:

```python
def uses_simple_approval(form) -> bool:
    return bool(form.tenant_id and form.tenant.simple_approval)
```

It reads the **form's** workspace, so it also works in the worker, where there
is no request.

| Handler | Switch on | Switch off |
|---|---|---|
| Web and mobile submit (`SubmitPendingFormSerializer.create`) | Pending if `has_approval`, otherwise published. Lands in the queue with no extra step | Same as today |
| Spreadsheet upload (`seed_excel_data`), non-superadmin | No `DataBatch`. Rows covered by an approver join the queue. Rows with no approver are published, like web submissions (D-4). A visit waits as long as its registration does. If a row cannot be saved, nothing of the file is, and the submitter gets an email naming the rows. Approvers get one email per file | Same as today |
| Spreadsheet upload that edits existing data | The edit always waits for review, even with no approver (D-4). A superadmin can review it | Same as today |
| Spreadsheet upload, superadmin | Published directly, as today | Same as today |
| `POST /batch` | Refused with 400 | Same as today |
| `PUT /form-pending-data/<form>` | See §5 | Same, plus the two fixes in D-6 |

Rows published from an upload get their datapoint file and one materialized
view refresh per file, off the request path. In simple mode an upload is all or
nothing: if it fails partway, none of its rows reach the queue.

---

## 5. API Contract

| Method | URL | Purpose | Auth |
|--------|-----|---------|------|
| PUT | `/api/v1/tenant/simple-approval` | Turn the switch on or off | Workspace superadmin |
| GET | `/api/v1/pending-review` | Review queue | Approver or superadmin |
| POST | `/api/v1/pending-review/approve` | Approve one or many | Approver or superadmin |
| POST | `/api/v1/pending-review/reject` | Reject one or many | Approver or superadmin |
| PUT | `/api/v1/form-pending-data/<form>?pending_data_id=` | Edit (existing) | Submitter, approver or superadmin |

The user profile response gains `simple_approval`, which the frontend uses to
choose the screen. `GET /form-pending-data/<form>` gains `review_status`
and `edit_of`.

### Who can review what

The reverse of `has_approval`. A user can review a submission when:

- they hold a role with *approve* access on its administration or an ancestor,
  and they are assigned to its form or parent form; or
- they are a workspace superadmin.

`accessible_administration_q` must not be reused as is: it counts every role,
including submit-only ones.

### Queue

`GET /pending-review?status=pending|rejected&form=&administration=&search=&page=`

```json
{
  "current": 1,
  "total": 12,
  "total_page": 2,
  "data": [
    {
      "id": 101,
      "name": "Clinic Tobi",
      "form": {"id": 7, "name": "Health Facility"},
      "administration": "Tobi",
      "created_by": "Ben",
      "created": "2026-12-12 09:30",
      "review_status": null,
      "reviewed_by": null,
      "reviewed_at": null,
      "parent": null,
      "edit_of": null,
      "version": ""
    }
  ]
}
```

### Approve and reject

```json
// POST /pending-review/approve
{"ids": [101, 102, 103]}

// 200
{
  "updated": [101],
  "skipped": [
    {"id": 102, "reason": "already_approved"},
    {"id": 103, "reason": "parent_pending"}
  ]
}
```

- Rows are locked (`select_for_update`), then checked, so two approvers acting
  together cannot undo a published submission.
- **Approve** sets the status, reviewer and `is_pending=False` in the request.
  File writes and the single view refresh run in one async task, as
  `finalize_batch_approval` does. Approving also sets `updated`, so devices
  that already synced pick the row up.
- **Reject** sets the status and reviewer. Rejecting a rejected item is a no-op
  and sends no second email.
- **Monitoring data** can be approved only when its parent is published or is
  approved in the same call.
- **Uploaded edits** are merged into the record they edit (D-7).
- IDs outside the user's scope return 404 for the whole call.
- Each listed item has a `version`. A decision may send the versions the
  reviewer saw as `"versions": {"<id>": "<version>"}`, and an item edited since
  is skipped as `changed`, so nobody publishes answers they have not seen.
- Items that cannot be decided are skipped with a reason: `already_approved`,
  `already_rejected`, `changed`, `deleted`, `form_unavailable`, `in_batch`, `parent_missing`, `parent_pending`,
  `original_missing`, `original_out_of_scope` or `original_pending`.
- Both endpoints return 400 when the switch is off.

### Edit

| Who edits | Effect on status |
|---|---|
| Approver | None. They approve explicitly |
| Submitter, item waiting | None |
| Submitter, item rejected | Back to waiting. Reviewer fields are cleared |

Someone who is both submitter and approver counts as the **approver**.

---

## 6. Turning the switch on and off

- **On**: no data conversion. Un-batched pending data enters the queue because
  it matches the queue's definition. Data already in an open batch finishes in
  the batch workflow, and the batch screens stay reachable until it does.
- **Off**: refused with 400 while rejected items exist, including the count so
  the UI can explain it. Some rejected items can never be approved, such as an
  edit whose original was deleted, so a superadmin may delete un-batched
  pending data while simple approval is on. Otherwise, waiting items become ordinary un-batched
  pending data that the submitter can batch. Batches do not merge uploaded
  edits: they publish them as separate records, as before this feature. The
  confirmation says so.

---

## 7. User Interface

**Approvals (task 3)**, when simple approval is on:

```
Approvals                                   [Pending (12)] [Rejected (3)]
┌──┬──────────────────────┬────────────┬────────┬─────────────┬────────┐
│☐ │ Datapoint            │ Form       │ Area   │ Submitted   │        │
├──┼──────────────────────┼────────────┼────────┼─────────────┼────────┤
│☐ │ ▸ School Kanda 03    │ WASH Sch.  │ Kanda  │ 12 Dec, Ana │ ✓  ✕   │
│☐ │ ▾ Clinic Tobi        │ Health Fac │ Tobi   │ 12 Dec, Ben │ ✓  ✕   │
│  │   Water source: Borehole   [edit]                                 │
└──┴──────────────────────┴────────────┴────────┴─────────────┴────────┘
[Approve selected] [Reject selected]
```

- The answer view and inline editor are extracted from `ApprovalDetail.jsx`
  and shared, not copied. There are no comment or attachment panels.
- Monitoring rows with an unpublished parent show "parent awaiting approval".
- A submission with unsaved corrections, or an answer still being edited,
  cannot be approved or rejected.
- Unsaved corrections survive paging and switching tabs.
- Answers whose question is gone are counted in a warning, and submissions of
  an unpublished form cannot be approved: their answers cannot be shown.
- Only the changed answers of an uploaded edit are listed, next to the
  original values.
- Superadmins can delete an item, after confirming.
- The Control Center panel shows the pending count and the latest items.
- A *Batches* tab appears only while the user has unfinished batches.

**Submissions (task 4)**, on the page and in the Control Center panel:

- *Create batch* and row selection are hidden. Each row has a *Pending review*
  or *Rejected* tag, and a *Spreadsheet edit* tag for an uploaded edit. All of
  them can be edited.
- The batch tabs appear only for forms the user has batches for.
- The web form, the thank-you page, the approvals panel and the tour do not
  mention batches or subordinate approvers.

**Settings (task 4)**: one row per setting. *Simple approval* is a switch below
Branding, visible to superadmins, with a confirmation that explains the
effect. When rejected submissions block switching off, it says how many and
links to them (`/control-center/approvals?status=rejected`). Other signed-in
users see a change of mode after reloading the page.

All new text goes into the `en`, `fr` and `es` files.

---

## 8. Notifications

| Event | Email |
|---|---|
| Single submission arrives | None. Approvers see the count in the Control Center |
| Spreadsheet uploaded | One per file to its approvers, as today |
| Rejected | One per submitter per call, listing the submissions |
| Approved | None |

---

## 9. Approaches and Decision Log

### D-1: Where the review state lives

1. **A. Status on the submission.** One small migration and new endpoints.
   Batch code stays untouched.
2. **B. A hidden one-item batch per submission.** Reuses approval rows, but
   needs an "any one approver" rule inside shared code and leaves fake batches
   behind when the switch goes off.
3. **C. Auto-approve.** Nobody reviews the data, so it does not meet the goal.

**Decision**: A, chosen 2026-12-26.

### D-2: The handler checks the switch

**Decision**: web, mobile and upload handlers ask one helper whether the
workspace uses simple approval. The submitter never chooses a mode, and there
are no separate endpoints for submitting (decided 2026-12-26).

### D-3: `null` means waiting

The draft plan stamped `pending` on each submission and converted data when
the switch changed. Deriving "waiting" from `is_pending` needs neither, so the
two fields cannot disagree.

### D-4: Uploaded rows with no approver are published

Today such an upload sits in a batch nobody can approve. In simple mode there
is no batch, so the row would be stuck out of sight. Publishing matches what
web and mobile submissions already do.

Edits are the exception. An uploaded edit is stored as a new row holding only
the changed answers, under the original's uuid. Publishing it writes a partial
datapoint file over the original's, so it waits for a person.

The same overwrite happens today when a batch with such a row is approved.
Simple mode avoids it by merging the edit (D-7).

### D-5: The switch is a `Tenant` column

`Tenant.features` holds commercial entitlements. This is a preference the
workspace chooses for itself.

### D-6: Two fixes to the edit endpoint apply in both modes

- **Access**: `PUT /form-pending-data` accepts any logged-in user of the
  workspace. It will require the submitter, an approver of that submission or
  of its batch, or a superadmin.
- **Repeated questions**: answers are looked up without the repeat index, and
  the UI does not send one. Both will include `index`, defaulting to 0.

These are the only behaviour changes for workspaces with the switch off.

Answering a question that was left blank now works too. It used to fail with a
server error.

`AnswerHistory` has no repeat index. History for repeated questions will not
say which repeat changed. This is left out of scope.

### D-7: Approving an uploaded edit changes the original

An uploaded edit is stored as its own row with only the changed answers, and
nothing said which record it edits. Publishing the row would leave two records
in the dataset, one of them partial.

**Decision** (2026-12-26): `edit_of` records the original, and approval merges
the edit into it, as a superadmin's upload already does. Replaced answers move
to history, and the edit row is soft-deleted, keeping who approved it.

Approval only merges into a record of the same form that the reviewer may
review.

---

## 10. Compatibility & Migration

- [ ] Batch endpoints keep their request and response shapes.
- [ ] `POST /device/sync` is unchanged, so no mobile release is needed.
- [ ] Single-host installs without a workspace keep the batch workflow.
- [ ] Existing seeders work unchanged.

---

## 11. Testing Strategy

Testers follow [`simple-approval-testing.md`](../notes/simple-approval-testing.md).

| Task | Must cover |
|---|---|
| 1 | Submit and upload with the switch on and off; upload with and without an approver; batch creation refused; switch permissions; switching off blocked by rejected items |
| 2 | Scope by administration, form and workspace; submit-only role sees nothing; any level can decide; approve after reject; parent rule; repeated and concurrent decisions; one refresh per call; edit access and status rules; repeated questions; one email per submitter |
| 3 | Mode decides the screen; bulk actions; skipped items reported; *Batches* tab |
| 4 | Tags; *Create batch* hidden; switch confirmation and blocked message |

Before the epic merges, run both modes end to end in the browser: submit,
upload, reject, edit, approve, and switch on and off.
