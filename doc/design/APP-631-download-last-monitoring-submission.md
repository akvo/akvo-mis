# Feature Design Document

## Feature: Download Last Monitoring Submission to Device (sync)

**Task ID**: APP-631 (GitHub issue #631)
**Author**: Mobile developer
**Date**: 2026-12-08
**Status**: Review

---

## 1. Context & Problem Statement

```
Currently:
- APP-606 shows "Last reported value: xx" under each monitoring question. It is
  sourced from the latest completed submission for the same plot + monitoring form
  in the device's local SQLite (selectPreviousSubmission).
- That prior row exists ONLY if THIS device created it. The sync pipeline downloads
  REGISTRATION datapoints only:
    - Backend get_datapoint_download_list rejects a non-registration form_id
      (`parent__isnull=True`, views.py).
    - Mobile sync iterates crudForms.selectLatestFormVersion → `parentId IS NULL`
      (registration/parent forms only), passing each registration formId to
      fetchFormDatapointsPageByPage.
- So on a fresh device, after a reinstall, or when a different enumerator picks up
  the plot, the monitoring history is absent and APP-606 shows nothing — exactly
  the handover cases where a prior value is most useful.

Goal:
- During sync, pull from the server ONE record per (plot uuid × assigned monitoring
  form): the single most-recent COMPLETED monitoring submission, with its full answer
  map ({questionId: value}). Store it locally so APP-606's existing selectPreviousSubmission
  resolves it with no change to the hint renderer.
- If the server has no completed monitoring submission for a plot+form, nothing is
  stored and no hint shows (APP-606's existing no-op).
- Runs as an independent, non-blocking step that never touches the registration
  datapoint sync, its cursor, or the GEO-006 geometry-readiness invariants.
```

**User story**: As an enumerator on a device that did not create the previous round, I still see each monitoring question's last reported value, offline, after a sync.

### Where each element lives today

| Element | Location | Today |
|---|---|---|
| Registration-only download | `backend/.../v1_mobile/views.py` `get_datapoint_download_list` | Per-form path requires `parent__isnull=True`; serves a `url` to `{uuid}.json` |
| Per-datapoint JSON file | `backend/.../v1_data/models.py` `save_to_file` | **Skips child forms** (`if self.form.parent: return None`); file keyed by `uuid` |
| Answer → mobile key | `backend/.../v1_data/models.py` `save_to_file` uses `a.to_key` | `{questionId: value}`, repeat index in key |
| Monitoring ↔ plot link | `backend/.../v1_data/serializers.py` `SubmitPendingFormSerializer.create` | child `FormData.uuid` = family uuid; `parent` FK → registration |
| Sync download loop | `app/src/components/SyncService.js` `onSyncDataPoint`; `app/src/lib/background-task.js` `syncDatapointsBackground` | Registration forms only |
| Prior-value reader | `app/src/database/crud/crud-datapoints.js` `selectPreviousSubmission` (APP-606) | Matches `dp.uuid` + `forms.formId` + `user`, `submitted=1`; downloaded rows use `syncedAt` |
| Downloaded-row writer | `app/src/lib/sync-datapoints.js` `downloadDatapointsJson` | Writes a datapoint row `locallyCreated=0` from a fetched JSON |

---

## 2. Requirements

### User Acceptance Criteria
- [ ] After a sync on a fresh device, opening a monitoring form for a plot registered elsewhere shows each supported question's last reported value, offline (APP-606 renders it).
- [ ] When no prior completed monitoring submission exists for a plot+form, the form shows no hint and works normally.
- [ ] After a new round is submitted elsewhere and the device re-syncs, the shown last value updates to the newest.
- [ ] A failure in the monitoring download never blocks sync completion, geometry readiness, or form open; registration sync is unaffected.

### Technical Acceptance Criteria
- [ ] **One** record per `(plot uuid × monitoring form)`: the latest completed submission's full answers. No history, no drafts, no pending-approval rows.
- [ ] Backend reuses the **same access scope** as the registration download: `FormData.objects.for_user(assignment.user)` intersected with `accessible_administration_q(assignment.user)`; a device never receives monitoring data outside its user's access.
- [ ] Answers serialized with the existing `Answer.to_key` scheme (`qid` / `qid-index`), identical to `save_to_file`, so the device stores them unchanged and APP-606's by-index matching (D-6 there) just works.
- [ ] Stored on device as a **downloaded** datapoint row: `submitted=1`, `locallyCreated=0`, `syncedAt = server last_updated`, `form` = local FK resolved from backend `form_id`, `user` = signed-in user, `json` = answers. This satisfies `selectPreviousSubmission`'s `locallyCreated=0 → syncedAt` ordering and cutoff with **no change to APP-606**.
- [ ] Idempotent: re-sync updates the existing downloaded row for `(uuid, form)` in place when the server has a newer submission; never duplicates.
- [ ] Hint-only: downloaded monitoring rows are read **only** by `selectPreviousSubmission`. They must not appear in the Submission list or in monitoring/family counts (D-9).
- [ ] Independent of registration sync: a new job type, not the registration datapoint job/queue. No change to the sync cursor or GEO-006 readiness.
- [ ] Honors the WiFi-only / network-constraint gate like other sync steps.
- [ ] No SQLite schema change (reuse `datapoints` / `forms`). No backend model change (reads only).
- [ ] Passes Airbnb ESLint (mobile) and flake8 (backend); no new runtime dependency.

---

## 3. Data Model Changes

**No schema changes — backend or mobile.** Reads only.

### Why the registration download path cannot be reused (not a new table, an explanation)

The registration download returns a `url` → `{WEBDOMAIN}/datapoints/{uuid}.json`. That file is written by `FormData.save_to_file`, which:
1. returns early for child forms (`if self.form.parent: return None`) — monitoring answers are **never** written to a file; and
2. keys the file by `uuid`, which registration and monitoring **share** — so a child file would collide with the registration's.

Therefore the new endpoint returns answers **inline** (built from `Answer.to_key`), not a file URL. (Decision D-2.)

### Relevant existing shapes (unchanged)

```
FormData
  uuid        -- child rows carry the family (registration) uuid
  parent FK   -- child → registration FormData
  form FK     -- Forms.id; STABLE across versions (versions tracked by
                 Forms.version + FormPublishedVersion), so grouping by
                 (uuid, form_id) spans rounds across form versions
  is_pending  -- approval pending; "completed" = is_pending = False
  updated / created -- last_updated = updated or created (mirrors existing serializer)
```

### Migration Strategy
Not applicable — no schema or stored-data change.

---

## 4. API Contract

### Endpoints

| Method | URL | Purpose | Auth |
|--------|-----|---------|------|
| GET | `/api/v{version}/datapoints/last-monitoring/{form_id}` | Latest completed monitoring submission per plot, for **one** monitoring form, answers inline | `IsMobileAssignment` |

`form_id` is a **required path segment** (one monitoring form per request — D-10). The device loops its assigned monitoring forms and calls this once per form, exactly like the per-form registration download.

Path / query parameters:

| Param | In | Required | Meaning |
|---|---|---|---|
| `form_id` | path | **yes** | A monitoring (child) form in the assignment. **404** if it is not a child form in this assignment. |
| `page` | query | No | Pagination (reuses `utils.custom_pagination.Pagination`). |

### Request/Response Examples

```jsonc
// GET /api/v1/datapoints/last-monitoring/1749632545233?page=1
// Response 200
{
  "current": 1,
  "total": 142,          // distinct (uuid, form_id) groups this device can see
  "total_page": 2,
  "data": [
    {
      "uuid": "6f1c…",           // family uuid — the plot key APP-606 matches on
      "form_id": 1749632545233,  // backend monitoring form id (stable across versions)
      "name": "Well #12 — round 2",
      "administration_id": 19,
      "last_updated": "2026-11-30T08:12:04Z",
      "answers": {               // Answer.to_key scheme; 0 and "" preserved
        "101": 400,
        "102": "operational",
        "205-1": "pump B",
        "310": "https://…/images/well12.jpg"  // photo/signature/attachment = server URL
      }
    }
  ]
}
```

### Backend query (sketch — latest per plot+form)

```python
# form_id is a required path segment (D-10): one monitoring form per request.
assignment = cast(MobileAssignmentToken, request.auth).assignment
assigned_child_ids = set(
    assignment.forms.filter(parent__isnull=False).values_list("id", flat=True)
)
if int(form_id) not in assigned_child_ids:
    return Response({"message": "Form not found in this assignment."}, status=404)

qs = (
    FormData.objects.for_user(assignment.user)
    .filter(accessible_administration_q(assignment.user))
    .filter(form_id=form_id, is_pending=False)
    # one row per plot: newest wins. DISTINCT ON needs the distinct column
    # to lead ORDER BY. Single form, so only uuid distinguishes groups.
    .order_by("uuid", "-updated", "-created")
    .distinct("uuid")
)
# Re-order for stable pagination (DISTINCT ON order is not display order).
page = paginator.paginate_queryset(sorted(qs, key=lambda d: d.updated or d.created, reverse=True), request)
# answers per row, same as save_to_file:
#   answers = {}; for a in row.data_answer.order_by(...): answers.update(a.to_key)
```

The assigned-child check reuses OQ-2's finding: `MobileAssignment.forms` is a plain M2M of **explicitly** assigned forms (parent enforced), so `filter(parent__isnull=False)` is exactly the assigned monitoring forms — no `Forms.children` derivation needed. A per-request `form_id` makes the query scope to one form, so grouping collapses to `DISTINCT ON (uuid)`.

`accessible_administration_q` returns an empty `Q()` for superusers (assignment scope still applies), exactly as the registration download relies on.

> No `geometry`, no `geometry_total`, no `complete`, no sync-cursor (`last_synced_at`) writes. This endpoint is cursor-free and read-only; it never advances the registration sync cursor. (D-1.)

---

## 5. Decision Log

### D-1: Dedicated endpoint vs. extend `get_datapoint_download_list`
**Options**: (1) add a monitoring mode to the existing endpoint; (2) a dedicated `last-monitoring` endpoint.
**Decision**: Option 2.
**Rationale**: The existing endpoint is tightly bound to registration: the sync cursor (`last_synced_at`), geometry (`geometry_total`, `complete`), and the GEO-006 readiness gate are all scoped to it with documented, fragile invariants. Threading monitoring through it risks those. A separate cursor-free endpoint is the smaller, safer change and matches the "independent step" requirement.
**Impact**: One new view + URL + serializer in `v1_mobile`. Registration path byte-identical.

### D-2: Inline answers vs. per-file `url`
**Options**: (1) reuse the `{uuid}.json` file pattern; (2) return answers inline.
**Decision**: Option 2 (inline).
**Rationale**: `save_to_file` never writes child datapoints and the file is keyed by the shared `uuid` — the registration file already owns that key. Inline answers (built with `Answer.to_key`) are the only correct source and avoid a second round-trip per plot. Latest-only + pagination keeps payload bounded.
**Impact**: Serializer builds `answers` from `data_answer`. No storage writes on the backend.
**All types, no server-side filter**: `to_key` emits a key for **every** question type — including `image` (photo), `signature`, `attachment`, `geo`, `geoshape`, `geotrace`, `cascade`. Media types store the **server file URL** (`self.name`), not a `file://` URI. The full map is returned unfiltered; APP-606's D-5 allow-list gates *display* (number/text/input/option/multiple_option/date/autofield only), so photo/signature/geo/cascade land in `previousValues` but render no hint. No reason to strip them server-side — harmless and future-proof.

### D-3: Latest-only per `(uuid, form_id)`
**Options**: latest-only; last-N; full history.
**Decision**: Latest-only (user decision, 2026-12-08).
**Rationale**: APP-606 needs exactly one prior submission. Postgres `DISTINCT ON (uuid, form_id)` ordered by newest returns it in one query. Storage bounded by `#plots × #monitoring forms`.
**Impact**: `DISTINCT ON`; no history policy to define.

### D-4: What counts as "completed"
**Decision**: `is_pending = False`. FormData has no draft state (drafts live on the device and are rejected at sync per DRAFT-002), so `is_pending=False` is the whole filter — identical to the registration download's `is_pending=False`.

### D-5: Device storage — reuse the downloaded-row shape
**Decision**: Store each record as a downloaded datapoint row: `submitted=1`, `locallyCreated=0`, `syncedAt = last_updated`, `form` = local FK, `user`, `json` = answers.
**Rationale**: This is precisely the row shape APP-606's `selectPreviousSubmission` already reads (it uses `syncedAt` for `locallyCreated=0` rows and matches on `uuid` + `forms.formId` + `user`). Zero change to the APP-606 reader or the QuestionField hint.
**Impact**: A new/extended crud writer (D-7) and no touch to APP-606.

### D-6: Trigger — independent job, non-blocking
**Options**: new job type; append a step to `runSyncSequence`.
**Decision**: A new job type (e.g. `SYNC_LAST_MONITORING_JOB_NAME`) driven from `SyncService`, run after the registration download phase, wrapped in its own try/catch so failure is swallowed (Sentry only). Background task (`syncDatapointsBackground` sibling) may fetch it too, but it must never gate geometry readiness or `completeDatapointSync`.
**Rationale**: Keeps it off the registration critical path (NFR independent + non-blocking). Reuses the existing job/network-gate machinery rather than inventing a parallel scheduler.
**Impact**: `crud-jobs` gets one more job name; one new `onSyncLastMonitoring` callback; WiFi-only gate reused.

### D-7: Backend `form_id` → local `forms.id` resolution; idempotent upsert
**Decision**: Resolve the monitoring form by `forms.formId = <backend form_id>` (latest local version). If the monitoring form is not on the device, **skip** the record (it cannot be rendered anyway). Upsert the downloaded row keyed by `(uuid, form, locallyCreated=0)` so re-sync replaces rather than duplicates.
**Rationale**: Mirrors APP-606's stable-`formId` matching; skipping unknown forms is the graceful no-op the UAC asks for.
**Impact**: One `select...`/`upsert` in `crud-datapoints.js`.

### D-8: Cross-version correctness
**Decision**: Group by `(uuid, form_id)` where `form_id` is the stable `Forms.id`; versions are tracked by `Forms.version` / `FormPublishedVersion`, not by distinct `Forms.id`. So rounds submitted under different published versions of the same monitoring form are grouped together and the newest wins.
**Rationale**: Matches APP-606's device-side "across form versions" matching (which keys on the stable `forms.formId`).
**Confirmed (OQ-1, 2026-12-08)**: `store_version_snapshot` / `create_published_version` keep the same `Forms` row (`select_for_update().get(pk=form.pk)`, `form.save(... version=next_version)`) and create a new `FormPublishedVersion` per version — publishing never inserts a new `Forms` row ([functions.py](../../backend/api/v1/v1_forms/functions.py)). So `FormData.form_id` is constant across rounds and `(uuid, form_id)` grouping is correct with no change.

### D-9: Hint-only — downloaded monitoring rows stay out of the Submission list and counts
**Context**: The design stores each record as a normal downloaded datapoint row (D-5). But the Submission UI reads the same table: `selectDataPointsByFormAndSubmitted` filters only on `form`/`user`/`uuid`, and `getMonitoringStats` sums `submitted = 1`. So without a guard, a downloaded last-monitoring row would surface in a plot's monitoring list as a "synced" row and bump the registration card's "· N monitoring" count.

**Options**: (A) hint-only — exclude downloaded monitoring rows from the list and stats; (B) show them as visible monitoring history.

**Decision**: Option A (user decision, 2026-12-08).

**Rationale**: Latest-only makes visibility actively misleading:
- **Partial history**: a plot with 5 server rounds would show just the 1 latest as synced, and the count would read "· 1 monitoring".
- **Same-device duplicate**: if this device created a round and synced it up, the endpoint returns that same round back as a `locallyCreated=0` copy — the monitoring list would show it twice (APP-606's hint is unaffected: `LIMIT 1`).

APP-631's goal is the in-form hint, not a history view, so these rows are read only by `selectPreviousSubmission` and are invisible everywhere else.

**Marker (no schema change)**: today **no** device holds a server-origin monitoring row, so `locallyCreated = 0 AND <form is a monitoring/child form>` uniquely identifies an APP-631 row. Exclude exactly that set. Downloaded **registration** rows (`locallyCreated = 0`, parent form) are untouched and keep showing as today.

**Impact**: Add `AND NOT (dp.locallyCreated = 0 AND <child form>)` to `selectDataPointsByFormAndSubmitted` (monitoring-list path) and `getMonitoringStats`. Verify `countFamilyByStatus` / `getFamilyByStatus` share the same guard. The upsert (D-7) still dedups on `(uuid, form, locallyCreated=0)` so re-sync replaces in place.

### D-10: Per-form endpoint (`form_id` as a required path segment) + progress
**Context**: The first draft made `form_id` an optional query param (omitted → every assigned monitoring form in one response). This also settles OQ-4 (payload ceiling).

**Options**: (A) one endpoint, all monitoring forms at once; (B) per-form endpoint, `form_id` required, device loops its monitoring forms.

**Decision**: Option B (user decision, 2026-12-08) — `GET /datapoints/last-monitoring/{form_id}`.

**Rationale**:
- **Bounded resource**: each request scopes to one form → the query is `DISTINCT ON (uuid)` over one form's rows and the payload is one form's plots, paginated. No giant cross-form query or response. This is what OQ-4 worried about, removed by construction.
- **Per-form progress**: the device loops its assigned monitoring forms and can drive the **same** progress machinery the registration download uses (`DatapointSyncState.syncingFormId` + `formProgress[formId]`), so the UI can show "form A done, form B syncing, form C pending" — some monitoring forms finished while others aren't.
- **Consistency**: mirrors the per-form, page-by-page registration download (`fetchFormDatapointsPageByPage(formId, …)`); the device already loops per monitoring form, so this is the natural shape.
- **Cost**: N requests (one per monitoring form) instead of 1. N is tiny (typically 1–3 monitoring forms per assignment), and the registration path already does exactly this.

**Impact**: Backend view takes `form_id` from the path and 404s if it is not an assigned child form; grouping simplifies to `DISTINCT ON (uuid)`. Mobile `fetchLastMonitoring(formId, page)` is called once per assigned monitoring form, reusing the registration progress fields. Supersedes the optional-query-param contract in the first draft.

---

## 6. Type/Constant Mappings

| Mobile constant (new) | Value | Purpose |
|---|---|---|
| `SYNC_LAST_MONITORING_JOB_NAME` | `"sync-last-monitoring"` | New job type in `lib/constants.js` / `crud-jobs` |
| API path | `/datapoints/last-monitoring` | New `v1_mobile` route |

No new i18n keys — APP-606 already owns `lastReportedValue`.

---

## 7. Compatibility & Migration

### Backward Compatibility
- [x] Existing API consumers unaffected — new endpoint, existing ones untouched
- [x] Existing data preserved — reads only, no schema change
- [x] CLI tools unaffected

### Mobile App Impact
- [ ] Sync endpoints affected: **adds** `GET /datapoints/last-monitoring`; registration download unchanged
- [ ] SQLite schema changes: **no**
- [ ] Version detection: ships with the next app release; old APKs simply never call it and behave exactly as today. The endpoint degrades to an empty list where no monitoring data exists.

### Seeder/CLI Compatibility
- [x] Not applicable

---

## 8. Security Considerations
- [x] Permission model: `IsMobileAssignment`, same as the registration download. Scope = `for_user(assignment.user)` ∩ `accessible_administration_q(assignment.user)` ∩ assignment's monitoring forms. A broad assignment administration cannot leak data outside the user's role access (the same guard the registration download documents).
- [x] Input validation: `form_id`, if present, must be a child form in the assignment → else 404. No path/traversal input.
- [x] No new attack vectors: read-only, no file writes, answers already visible to this user via the web/data APIs. The hint is read-only on device and never feeds submission (APP-606).

---

## 9. Testing Strategy

| Test Type | Coverage |
|---|---|
| Backend unit | latest per `(uuid, form_id)` via `DISTINCT ON`; `is_pending=True` excluded; multiple rounds → newest only; `form_id` filter + 404 for non-assignment/non-child form; `for_user` + `accessible_administration_q` scoping (incl. assignment broader than role); superuser empty-`Q`; answers equal `save_to_file`'s `to_key` output; cross-version grouping (two published versions, one group) |
| Backend unit | pagination: `total` = distinct group count, stable ordering across pages |
| Mobile unit (real SQL) | downloaded-row writer: upsert on `(uuid, form, locallyCreated=0)` (no duplicate on re-sync); `syncedAt = last_updated`; unknown `form_id` skipped; `selectPreviousSubmission` then returns the downloaded answers |
| Mobile unit | `onSyncLastMonitoring`: honors WiFi-only gate; swallows errors (no throw past the step); does not alter registration job/queue/geometry state |
| Mobile unit (real SQL) | D-9 guard: a downloaded monitoring row (`locallyCreated=0`, child form) is absent from `selectDataPointsByFormAndSubmitted`, `getMonitoringStats`, `countFamilyByStatus`/`getFamilyByStatus`; a downloaded **registration** row still shows; same-device round is not duplicated in the list |
| Manual (device) | fresh-device / reinstall shows prior monitoring values offline after sync; new round elsewhere → re-sync updates value; read/endpoint failure → form usable, no hints; registration sync + geometry readiness unaffected |

Notes: real-SQL crud tests use the better-sqlite3 in-memory harness; jest runs in the mobile container (`./dc-mobile.sh exec mobile npx jest`). Backend tests run via `./dc.sh exec backend python manage.py test` with `HTTP_HOST` where host routing is needed.

---

## 10. Open Questions
- [x] **OQ-1 — RESOLVED (2026-12-08)**: `Forms.id` **is** the stable identity across versions. Publishing keeps the same `Forms` row and snapshots into `FormPublishedVersion` (`functions.py` `store_version_snapshot` / `create_published_version`). `(uuid, form_id)` grouping spans rounds correctly; D-8 unchanged.
- [x] **OQ-2 — RESOLVED (2026-12-08)**: `assignment.forms` is a plain M2M of **explicitly assigned** forms and **does** include monitoring (child) forms when assigned; the serializer enforces the parent registration is assigned too. `filter(parent__isnull=False)` is exactly right — no `Forms.children` derivation.
- [x] **OQ-3 — RESOLVED (2026-12-08)**: **Foreground only** for v1. Only `SyncService` fetches last-monitoring; `syncDatapointsBackground` is untouched. Background is additive and can be added later without schema change.
- [x] **OQ-4 — RESOLVED (2026-12-08) by D-10**: the per-form endpoint removes the payload-ceiling concern by construction — each request is scoped to one monitoring form and paginated, so no giant cross-form response. No `answers=false` probe needed. The device's assigned monitoring forms come from the `/auth` `formsUrl` (`parentId != null`) and are also stored locally (`crud-forms`, `parentId IS NOT NULL`).

---

## 11. References
- [APP-606 — last reported value](APP-606-last-reported-value.md) (the reader this feeds; `selectPreviousSubmission`, `previousValues`, downloaded-row semantics)
- [APP-616 — autofield refresh and last reported](APP-616-autofield-refresh-and-last-reported.md)
- [APP-481 — mobile cards & list items](APP-481-mobile-cards-list-items.md) (A18: downloaded rows carry `last_updated` via `syncedAt`)
- [DRAFT-002 — remove drafts syncing](DRAFT-002-remove-drafts-syncing-and-management.md) (why FormData has no draft state server-side)
- [GEO-006 — local geometry index](GEO-006-local-geometry-index.md) (the readiness invariants this must not disturb)
- Code: `backend/api/v1/v1_mobile/views.py` (`get_datapoint_download_list`), `backend/api/v1/v1_data/models.py` (`save_to_file`, `Answer.to_key`), `backend/api/v1/v1_data/serializers.py` (`SubmitPendingFormSerializer`), `app/src/components/SyncService.js`, `app/src/lib/background-task.js`, `app/src/database/crud/crud-datapoints.js` (`selectPreviousSubmission`)

---

## 12. Design Diagrams

### Sync flow (new step in dashed box)

```mermaid
flowchart TD
  A[SyncService tick / instant / manual] --> B[Phase 1: upload submissions]
  B --> C[Phase 2: download REGISTRATION datapoints<br/>cursor + geometry readiness GEO-006]
  C --> D{{Phase 3: download LAST MONITORING<br/>new, independent, non-blocking}}
  D -->|loop each assigned monitoring form<br/>+ per-form progress| E[GET /datapoints/last-monitoring/:form_id]
  E --> F[upsert downloaded row<br/>uuid, form, locallyCreated=0, syncedAt=last_updated, json=answers]
  D -.->|error| G[Sentry only, swallow<br/>registration + readiness untouched]
  F --> H[APP-606 selectPreviousSubmission reads it on form open]
  style D stroke-dasharray: 5 5
```

### Backend grouping

```mermaid
flowchart LR
  Q[FormData: monitoring, is_pending=False,<br/>for_user ∩ accessible_administration_q ∩ assignment child forms]
  Q --> R[order_by uuid, form_id, -updated, -created]
  R --> S[DISTINCT ON uuid, form_id<br/>→ newest row per plot+form]
  S --> T[answers = Answer.to_key per row]
  T --> U[paginated JSON: uuid, form_id, name,<br/>administration_id, last_updated, answers]
```

### Full sync sequence (Phase 3 = APP-631, new)

```mermaid
sequenceDiagram
    autonumber
    participant T as Trigger<br/>(interval / instant / manual)
    participant SS as SyncService
    participant DB as SQLite (crud)
    participant API as Backend API

    T->>SS: runSyncSequence()
    alt syncLockRef held
        SS-->>T: return (already running)
    end
    SS->>SS: syncLockRef = true · DatapointSyncState.inProgress = true

    Note over SS,API: Phase 1 — UPLOAD submissions (onSync)
    SS->>SS: statusBar = uploading
    SS->>DB: selectSubmissionToSync() / getActiveJob(FORM_SUBMISSION)
    loop batch of 20 (processBatch)
        SS->>API: POST /images, /attachments (files)
        SS->>API: POST /sync (answers, submission_key)
        API-->>SS: 200 ok / 4xx reject / 5xx retry
        SS->>DB: markSynced | saveAsDraft(4xx) | saveAsPending(5xx)
    end
    SS->>DB: deleteJob if no failures

    Note over SS,API: Phase 2 — DOWNLOAD registration (onSyncDataPoint)
    SS->>SS: statusBar = downloading
    SS->>DB: getActiveJob(SYNC_DATAPOINT) + quick-check counts
    loop each registration form, page by page
        SS->>API: GET /datapoints/download-list?form_id=REG
        API-->>SS: {data[], total_page, geometry_total, complete}
        loop each datapoint
            SS->>API: GET {uuid}.json
            SS->>DB: downloadDatapointsJson (locallyCreated=0)
        end
        SS->>DB: updateLastPage (sync queue)
    end
    SS->>DB: markFormGeometryReady / completeDatapointSync (GEO-006)

    rect rgb(235,245,255)
    Note over SS,API: Phase 3 — DOWNLOAD last monitoring (APP-631)<br/>independent · non-blocking · try/catch
    SS->>DB: getConfig + Network (WiFi-only gate)
    SS->>DB: list assigned monitoring forms (crud-forms, parentId IS NOT NULL)
    loop each monitoring form (form_id)
        SS->>SS: DatapointSyncState.syncingFormId = form_id (progress bar)
        loop page by page
            SS->>API: GET /datapoints/last-monitoring/{form_id}?page=N
            API->>API: DISTINCT ON (uuid) newest · is_pending=0<br/>answers via to_key
            API-->>SS: {data[]: uuid, form_id, name, last_updated, answers}
            SS->>DB: upsertDownloadedMonitoring<br/>(uuid, form, locallyCreated=0, syncedAt=last_updated)
            SS->>SS: DatapointSyncState.formProgress[form_id] += page
        end
    end
    SS-->>SS: on error → Sentry only, swallow<br/>(registration + readiness untouched)
    end

    Note over SS: Finalize
    SS->>SS: refreshStorageWarning()
    SS->>SS: statusBar = success · refreshPage = true · syncLockRef = false

    Note over DB: Later, on monitoring form open — APP-606 reads Phase-3 rows
    DB->>DB: selectPreviousSubmission (uuid + forms.formId + user, LIMIT 1)<br/>→ "Last reported value"
```

---

## 13. Implementation Plan

```mermaid
flowchart LR
  P0[Phase 0<br/>De-risk:<br/>resolve OQ-1/2/3] --> P1[Phase 1<br/>Backend endpoint<br/>+ tests]
  P0 --> P2[Phase 2<br/>Mobile DB:<br/>writer + D-9 guards]
  P1 --> P3[Phase 3<br/>Mobile sync step<br/>onSyncLastMonitoring]
  P2 --> P3
  P3 --> P4[Phase 4<br/>Verification<br/>+ device check]
```

**Execution order**: Phase 0 first (answers gate the rest). Phase 1 (backend) and Phase 2 (mobile DB layer) are independent and can run in parallel. Phase 3 wires them together and needs both. Phase 4 last. Each phase ends at a checkpoint that must pass before the next begins. No push until the device check is approved (per project rule).

### Phase 0 — De-risk (resolve the open questions; no code)
| # | Question | How to settle it |
|---|---|---|
| 0.1 | **OQ-1** `Forms.id` stable across versions? | ✅ **RESOLVED**: yes — publish reuses the `Forms` row and snapshots into `FormPublishedVersion` (`functions.py`). D-8 unchanged. |
| 0.2 | **OQ-2** Does `assignment.forms` include child forms? | ✅ **RESOLVED**: yes, explicitly-assigned children are included (parent enforced). Phase-1 `filter(parent__isnull=False)` is correct as-is; no derivation. |
| 0.3 | **OQ-3** Background task too, or foreground only? | Decision: **foreground only** for v1 (lower risk, non-blocking). Record; `syncDatapointsBackground` untouched this pass. |

**Checkpoint 0**: ✅ cleared — OQ-1/OQ-2 confirmed (no code change needed), OQ-3 decided foreground-only. No ambiguity carried into code.

### Phase 1 — Backend endpoint (depends on P0; parallel with P2)
| # | File | Change |
|---|---|---|
| 1.1 | `backend/api/v1/v1_mobile/serializers.py` | New `LastMonitoringDownloadSerializer`: `uuid`, `form_id`, `name`, `administration_id`, `last_updated` (updated‖created), `answers` (build from `data_answer.order_by(group order, order)` via `a.to_key`, mirroring `save_to_file`). |
| 1.2 | `backend/api/v1/v1_mobile/views.py` | New `get_last_monitoring_download_list(request, version, form_id)` (`@api_view(['GET'])`, `IsMobileAssignment`): **required path** `form_id` → 404 if not an assigned child form (per OQ-2); `for_user` ∩ `accessible_administration_q` ∩ `form_id=form_id` ∩ `is_pending=False`; `DISTINCT ON (uuid)` newest-first; re-sort for pagination (`Pagination`). Cursor-free — no `last_synced_at`, no geometry. (D-10) |
| 1.3 | `backend/api/v1/v1_mobile/urls.py` | Route `datapoints/last-monitoring/<form_id>` → the new view. |
| 1.4 | `backend/api/v1/v1_mobile/tests/` | §9 backend rows: latest-per-plot (`DISTINCT ON uuid`), `is_pending` excluded, 404 for non-assignment/non-child `form_id`, scoping (incl. assignment-broader-than-role, superuser), answers == `to_key`, cross-version (two versions, one plot → newest), pagination `total` = plot count. |

**Checkpoint 1**: `./dc.sh exec backend python manage.py test api.v1.v1_mobile` green for the new tests; `./dc.sh exec backend flake8` clean. Registration download tests unchanged.

### Phase 2 — Mobile DB layer (depends on P0; parallel with P1)
| # | File | Change |
|---|---|---|
| 2.1 | `app/src/database/crud/crud-datapoints.js` | New `upsertDownloadedMonitoring(db, { uuid, backendFormId, name, administrationId, lastUpdated, answers })`: resolve `form` via `forms.formId = backendFormId` (latest; **skip** if absent, D-7); upsert keyed by `(uuid, form, locallyCreated=0)` → `submitted=1`, `locallyCreated=0`, `syncedAt=lastUpdated`, `json=answers`. |
| 2.2 | `app/src/database/crud/crud-datapoints.js` | **D-9 guards**: add `AND NOT (dp.locallyCreated = 0 AND <form is child>)` to `selectDataPointsByFormAndSubmitted` (monitoring/uuid path), `getMonitoringStats`, `countFamilyByStatus`, `getFamilyByStatus`. "Child" = `forms.parentId IS NOT NULL` via the existing join. |
| 2.3 | `app/src/database/crud/__tests__/…` (real SQL) | §9 writer rows + D-9 guard rows: downloaded monitoring hidden from all four selectors; downloaded registration still shown; no same-device duplicate; `selectPreviousSubmission` returns the stored answers. |

**Checkpoint 2**: real-SQL crud suite green in the mobile container; the APP-606 `selectPreviousSubmission` test still green (no regression).

### Phase 3 — Mobile sync step (depends on P1, P2)
| # | File | Change |
|---|---|---|
| 3.1 | `app/src/lib/constants.js` | Add `SYNC_LAST_MONITORING_JOB_NAME = 'sync-last-monitoring'`. |
| 3.2 | `app/src/lib/sync-datapoints.js` | `fetchLastMonitoring(formId, page)` paging helper over `/datapoints/last-monitoring/{formId}` (mirror `fetchFormDatapointsPageByPage`), calling `upsertDownloadedMonitoring` per row. (D-10: `formId` required, one form per call.) |
| 3.3 | `app/src/components/SyncService.js` | New `onSyncLastMonitoring`: list assigned monitoring forms (`crud-forms`, `parentId IS NOT NULL`), loop each calling `fetchLastMonitoring`, driving `DatapointSyncState.syncingFormId` + `formProgress[formId]` for per-form progress (D-10). Run **after** the Phase-2 download in `runSyncSequence`, inside its own try/catch (Sentry only). Honor the WiFi-only gate (`crudConfig`/`Network`). Must not touch the registration job/queue or `completeDatapointSync`. |

**Checkpoint 3**: integration/device smoke — fresh device syncs, a plot registered elsewhere shows last reported values; forcing the endpoint to error leaves the form usable and registration sync + geometry readiness intact; monitoring list shows no extra synced rows (D-9).

### Phase 4 — Verification
1. `./dc-mobile.sh exec mobile npm run lint` + `npm run prettier-check`; `./dc.sh exec backend flake8` — 0 new errors.
2. `./dc-mobile.sh exec mobile npx jest` (new suites pass; no regressions beyond known pre-existing failures) and `./dc.sh exec backend python manage.py test api.v1.v1_mobile`.
3. Grep touched mobile files for hardcoded hex — none unless theme-sourced.
4. **Manual device check** (§9 "Manual"): fresh-device/reinstall prior values offline; new-round-elsewhere re-sync updates; failure path; D-9 (no phantom monitoring rows / count unchanged). Report with screenshots.
5. Commit only after the device check is approved; do not push without explicit confirmation.

### Risks / watch-items
- **OQ-1 wrong** → D-8 grouping returns one "latest" per version instead of per logical form. Phase 0 must settle it before Phase 1.
- **`DISTINCT ON` ordering** must lead with `(uuid, form_id)`; the display sort is a separate pass (already in the sketch) or pagination order drifts.
- **D-9 join**: the guard needs the `forms` join in each selector; `getMonitoringStats`/family queries must not silently drop rows for *locally-created* monitoring (only `locallyCreated=0` child rows are excluded).
- **Media URLs**: downloaded answers carry server URLs, never `file://` — confirm `selectPreviousSubmission`/formatter never treats them as retake candidates (APP-606 hides those types anyway).

---

## Approval

| Role | Name | Date | Status |
|------|------|------|--------|
| Developer | Iwan Firmawan | 2026-12-08 | Draft |
| Tech Lead | | | |
| Product | | | |
