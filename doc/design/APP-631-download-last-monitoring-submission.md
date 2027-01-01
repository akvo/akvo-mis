# Feature Design Document

## Feature: Full ("naked") Sync of Monitoring Datapoints to Device (sync)

**Task ID**: APP-631 (GitHub issue #631)
**Author**: Mobile developer
**Date**: 2026-12-08 (rev. 2026-12-28)
**Status**: Review

---

## 0. Scope Change — 2026-12-28 (AUTHORITATIVE)

> This supersedes the original "last-monitoring-only" proposal. **Decision (manager review, Joy + Iwan, 2026-12-28):** do a **full "naked" sync** — download **every** monitoring datapoint the device's assignment grants access to (photos included), **not** only the latest per plot.
>
> **Why the reversal**:
> - Keeping full monitoring history on-device unlocks future on-device charting / dashboarding / inferencing (e.g. per-plot trend charts). Last-only permanently forecloses that.
> - Per-device volume is naturally bounded by the mobile assignment + administration scope (a kecamatan-level collector has a few hundred points even if the system holds 100k), so full sync is affordable in practice.
> - Last-only also carries concurrency/duplicate ambiguity ("which is really the last?"). Full sync is cleaner.
> - Full sync still satisfies APP-606 for free (the latest is trivially selected locally from the full set).
>
> **Build order**: naked sync first, **benchmark-gated** (10/20/50/100/500/1000 datapoints, ~10 runs each averaged, on a ~50–60-question form). **Future sophistication, deferred**: per-administration staggered sync (e.g. one kecamatan at a time) for very large volumes (~10k) — this, not last-only, is the answer to the big-volume case.
>
> ### Addendum — Iwan refinements, 2026-12-28 (C3–C7)
> After the manager review, the following were decided while resolving the open concerns. They refine the decisions above:
> - **C7 — answers inline** (no new `{id}.json`): full answer data is synced inline in the paginated list. See D-11.
> - **C4/OQ-6 — full per-form re-pull with mark-and-sweep**: the device mirrors the server per monitoring form (deletions propagate). No delta cursor in v1. See D-15.
> - **C5 — geometry is registration-only**: monitoring downloads never touch the GEO-006 index / overlap. See D-17.
> - **C6 — benchmark environment** fixed (real device + throttled network + Wi-Fi baseline). See D-16.
> - **C3 — photos ARE synced for offline use** (confirms Joy's "sync the photos back in"). Delivered via a decoupled, **resumable photo-download queue** (reuses `FileSystem.downloadAsync` skip-if-exists, the `documentDirectory/images` convention, and `UPLOAD_CONCURRENCY`-style chunking) so photos don't block the answer-data pull. Drained in both foreground (guarantee) and a background drainer (best-effort) — both in v1 scope. Heaviest side is the **mobile device**; image size is already modest (client-compressed at capture, no server resize — OQ-7 resolved). See D-12.
>
> **What this changes below**: §1 Goal and §2 ACs are revised to full sync. **D-3 (latest-only) and D-9 (hint-only) are SUPERSEDED** (see their notes). D-5/D-8 still hold. D-1/D-2/D-10 are reframed (see D-11..D-14). The authoritative plan is **§13**, restructured into the three Asana tasks. Sections still written in last-only terms are marked and kept only for history.

---

## 0.1 As-built reconciliation — 2026-12-30 (AUTHORITATIVE for shipped behaviour)

> Records where the shipped code (Tasks 1–2) refines §0's plan. Task 3 (benchmarks) is still pending. Where this section and a decision below disagree, this section describes what actually runs.

**Endpoint (as implemented)**: `GET /api/v1/device/monitoring-datapoint-list/{form_id}?last_id=<id>&page_size=100` — full set, **keyset-paginated**, answers inline, media answers carry the server URL (matches §6 / D-11). The `/last-monitoring/` contract in §4 was never built.

> **Pagination is keyset, not page/offset** (`utils.custom_pagination.KeysetPagination`, `backend/api/v1/v1_mobile/views.py` `get_monitoring_datapoint_download_list`): the queryset is ordered by `-id` and walked with `?last_id=`; each response is `{ total, next, data }` where `next` is the id to pass as the following `last_id` (`null` on the last page). "No cursor" elsewhere in this doc means **no cross-sync delta cursor** — the monitoring path never shares or advances `last_synced_at` (D-15/OQ-6). The `last_id` keyset is an *in-pull* cursor, deliberately chosen over `?page=N`/offset so a round deleted between two page requests cannot shift the window and make the mark-and-sweep (D-15) drop a sibling it never saw. The mobile pager (`fetchMonitoringDatapointsPageByPage`) advances only by `next` and stops when it is `null`; a non-null `next` with an empty/ non-decreasing page is treated as a broken pull and throws, so the sweep never runs on an incomplete seen-set.

**Mobile modules**:
- `app/src/lib/sync-monitoring.js` — `syncMonitoringDatapoints` (Stage A, per-form full pull + mark-and-sweep), `downloadDatapointMedia` (Stage B, returns `{ rows, downloaded, missing, failed, stopped }`; an optional `shouldContinue` predicate cooperatively cancels the drain per row — used by the manual "Download now" to stop if the device leaves Wi-Fi), `fetchMonitoringDatapointsPageByPage` (async-recursive pager, depth 1).
- `app/src/lib/media-path.js` (new) — `isRemoteMedia` / `localSubDir` / `localUriFor` / `resolveLocalMedia`. The downloader and the display compute a media file's local path with the **same** rules, so "is this photo available offline" is a single fact: the file on disk.
- crud (`crud-datapoints.js`): `upsertMonitoringByDataId`, `sweepMonitoringByForm`, `countRemoteMediaRows` / `eachRemoteMediaRow` (keyset-batched over the module-level `REMOTE_MEDIA_WHERE`, narrowed to `/images/` and `/attachments/`), `countJsonReferences`, `updateJson`; `parseAnswers` is a standalone export reused by the sync (not a method on `crudDataPoints` — calling it as one threw and silently aborted the drain; fixed).

**Stage B delivery — reverses D-12/OQ-3's "foreground is the guarantee"**: the **background task is the guarantee**, the foreground is best-effort.
- Foreground (`SyncService`): Stage B is **fire-and-forget**, non-blocking, guarded by `mediaDownloadRef` against overlap. The media tail can run minutes on a large set, and the display resolves a downloaded file on its own, so blocking the sync on it only pins the UI.
- Background (`background-task.js`): `downloadDatapointMedia` drains on **every** OS tick in a `finally`, independent of the registration-sync job (which returns early in steady state, so photos never got a background drain before). Resumable + idempotent (skip-if-exists), so each ~15-min tick makes progress across restarts and offline gaps.
- Display: `ImageView` / `AttachmentView` call `resolveLocalMedia`, swapping an http answer to its downloaded file at render time. Offline viewing therefore does **not** depend on the answer json being rewritten — the Stage B `updateJson` rewrite is an optimisation; the on-disk file is the source of truth.

**Sync button**: a new `DatapointSyncState.syncing` flag (owned by `runSyncSequence`, start → `finally`) disables the Home sync button across the WHOLE sequence (registration + monitoring pull + photo download), fixing the stuck/concurrent-tap state that per-phase `inProgress` allowed.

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

Goal (revised 2026-12-28 — full naked sync):
- During sync, download EVERY completed monitoring (child) datapoint the device's
  assignment grants access to — full answers plus photos/attachments — paginated,
  reusing the registration download's access scope and last_synced_at cursor.
- Store each monitoring datapoint locally keyed by its server FormData.id (new `dataId`
  column — idempotent across re-syncs; distinct rounds = distinct ids), shown in the
  submission list like registration data. APP-606's last reported value is then filled
  for free (latest row selected locally from the full set).
- Each monitoring form is a **full per-form re-pull with mark-and-sweep** (device mirrors
  the server set for that form), so server-side deletions propagate (C4, D-15). No delta
  cursor in v1.
- Photos/attachments ARE downloaded for offline use (C3, D-12) via a decoupled,
  resumable download queue (Stage B) — kept off the answer-data critical path so it never
  blocks APP-606/list/charts. Drained in both foreground (guarantee) and a background
  drainer (best-effort), both in v1 scope. Heaviest work is on the device; image size is
  already modest (client-compressed at capture, no server resize — OQ-7).
- Benchmark-gated rollout (§13 Task 3); per-administration staggered sync is a future
  layer, not in this version.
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

> **Revised 2026-12-28 for full naked sync.** (The last-only ACs are gone; full sync subsumes them.)

### User Acceptance Criteria
- [ ] After a sync, the device holds **every** monitoring submission its assignment grants access to (all rounds, all plots), available offline **including photos/attachments** — C3/D-12 (photos via a resumable queue that may finish after the answer data).
- [ ] Monitoring submissions appear in the plot's submission list like registration data; APP-606 "last reported value" is populated automatically from the full set.
- [ ] Re-syncing makes the device **match the server** per monitoring form: new/changed rounds appear and **server-deleted rounds disappear** (full re-pull + mark-and-sweep, D-15).
- [ ] The sync screen shows per-form progress (which monitoring form is syncing, how far along).
- [ ] A monitoring-download failure never blocks registration sync, geometry readiness, or form open; offline-first holds (interrupted syncs resume).
- [ ] A device never receives monitoring data beyond what the mobile user is permitted to see.

### Technical Acceptance Criteria
- [ ] Download **all** completed monitoring (child) datapoints in scope, paginated; `is_pending = False`. No last-only filter.
- [ ] Backend reuses the **same access scope** as the registration download: `FormData.objects.for_user(assignment.user)` ∩ `accessible_administration_q(assignment.user)` ∩ assignment forms. Monitoring is a **full (non-delta) per-form pull** in v1 — it does **not** rely on the shared `last_synced_at` cursor (OQ-6/D-15).
- [ ] Answers serialized with the existing `Answer.to_key` scheme (all question types; media = server URL), delivered **inline in the paginated list** (C7/D-11). `save_to_file` is untouched (still skips children); no new `{id}.json`.
- [ ] Stored on device as a downloaded row (`submitted=1`, `locallyCreated=0`, `syncedAt = last_updated`, `form` = local FK, `user`, `json` = answers), **deduped per round by a new `dataId` (server FormData.id) column** — NOT by `uuid+form` (rounds share both) and NOT by reusing the server id as the local PK (id-space collision, deliberate in the codebase). See **OQ-5 (resolved)**.
- [ ] Per monitoring form, after pulling all pages, **mark-and-sweep**: delete downloaded (`locallyCreated=0`) monitoring rows for that form whose `dataId` is absent from the server set, so deletions propagate (C4/D-15).
  - **Intentional exception (D-15a):** the sweep is scoped to `locallyCreated=0` only, so a device's **own** submitted rounds (`locallyCreated=1`, even after `markSynced` stamps their `dataId`) are **never** swept. If the server later deletes one of those rounds, the device keeps its local copy indefinitely. This is deliberate: a collector's own submission is their work, and silently deleting it on the next sweep (e.g. after a transient server-side removal or an approval bounce) would lose data the device is the only remaining holder of. The trade-off is a rare stale own-round; acceptable versus data loss.
- [ ] Photos/attachments downloaded to local storage via a resumable queue (Stage B, D-12): `FileSystem.downloadAsync` + skip-if-exists, `documentDirectory/images`·`/attachments`, `DOWNLOAD_CONCURRENCY` chunking, WiFi-only; decoupled so it never blocks answer data. The answer is **not** rewritten to the local path — the **file on disk is the single source of truth** (`resolveLocalMedia` maps the http answer to it at render time), because a later Stage-A/registration re-pull overwrites the row with the server's http answers anyway; a rewrite would be clobbered every sync and re-queue every photo. Only a permanent server 404/410 is recorded, as a `missing://` marker, so it drops out of "pending" and is never retried (D-12a).
- [ ] Per-form, resumable progress via the registration sync queue + `DatapointSyncState.syncingFormId` + `formProgress[formId]`.
- [ ] Honors the WiFi-only / network-constraint gate; failures → Sentry, never block registration sync or geometry readiness. *(As-built: the gate covered media (Stage B) only — Stage A answer data still pulled on cellular. [APP-649 whole-sync gate](APP-649-wifi-only-sync-scope-and-feedback.md) now gates Stage A too.)*
- [ ] Monitoring downloads never write the GEO-006 geometry index / overlap or bump geometry counters — registration-only (C5/D-17).
- [ ] ~~No SQLite schema change~~ → **a `datapoints.dataId` column is needed** for per-round dedup and mark-and-sweep (OQ-5). No backend *model* change for the read path (answers are inline; `save_to_file` untouched).
- [ ] On **upload**, capture the server id from `POST /sync` (`res.data.id`) into the local row's `dataId`, so a device's own synced round matches its downloaded copy and is not duplicated (OQ-5).
- [ ] Benchmark deliverable (§13 Task 3) before rollout.
- [ ] Passes Airbnb ESLint (mobile) and flake8 (backend); no new runtime dependency.

---

## 3. Data Model Changes

> **Revised 2026-12-28 (OQ-5 resolved)**: full sync needs a **mobile `datapoints.dataId`** column (server FormData.id) for per-round dedup and mark-and-sweep (C4/D-15). Backend read-path stays model-unchanged — answers are inline (C7/D-11), `save_to_file` is untouched. Original "no schema change" below applied to the last-only design.
>
> **New mobile column** — `datapoints.dataId INTEGER NULL` (server `FormData.id`):
> - Downloaded monitoring rows are matched/upserted on `dataId`, so each round is its own row (`uuid+form` can't distinguish rounds).
> - Captured on **upload** from `POST /sync` `res.data.id`, so a device's own synced round is reconciled with its downloaded copy rather than duplicated.
> - NULL for legacy rows and locally-created-not-yet-synced rows; the mark-and-sweep (D-15) only touches `locallyCreated=0` downloaded rows, so NULL rows are safe.

~~**No schema changes — backend or mobile.** Reads only.~~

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
Mobile: add `datapoints.dataId INTEGER NULL` via the app's SQLite migration path (nullable, no backfill — legacy rows stay NULL and are untouched by the sweep). Backend: no migration (read-only, inline answers).

---

## 4. API Contract

> **[SUPERSEDED 2026-12-28]** The `/datapoints/last-monitoring/{form_id}` + `DISTINCT ON` contract below is the last-only design and is **no longer the plan**. The full-sync API is described in **D-11** and **§13 Task 1** (serve all in-scope monitoring datapoints, paginated, cursor-based, photos included — extend the registration download or add a monitoring-capable list). Kept below for history.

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

### D-3: Latest-only per `(uuid, form_id)` — ⛔ SUPERSEDED (2026-12-28)
> Reversed at manager review: we sync **full history**, not latest-only (see §0 and D-11). Reasons: on-device charting/dashboarding needs full history; last-only has concurrency/duplicate ambiguity; volume is bounded by assignment scope. Original text kept below.

**Options**: latest-only; last-N; full history.
**Decision**: ~~Latest-only (user decision, 2026-12-08).~~ → **full history** (D-11).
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

### D-9: Hint-only — downloaded monitoring rows stay out of the Submission list and counts — ⛔ SUPERSEDED (2026-12-28)
> Reversed: under full sync, monitoring data is **first-class synced data** and SHOULD appear in the submission list and counts, exactly like downloaded registration data. The hint-only guard (and the "latest-only partial history / same-device duplicate" reasons behind it) no longer apply — full sync carries every round, and dedup is by server `FormData.id` (D-11), not `(uuid, form)`. **Do not implement the D-9 exclusion.** Original text kept below.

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
> **Note (2026-12-28)**: the **per-form + pagination + per-form progress** shape from D-10 survives the pivot and is reused by full sync (D-11); only the `DISTINCT ON`/latest-only semantics are dropped.

### D-11: Full naked sync (supersedes D-3) — download all in-scope monitoring datapoints
**Decision (2026-12-28)**: Sync **every** completed monitoring datapoint the assignment grants access to, paginated, reusing the registration download's scope (`for_user` ∩ `accessible_administration_q` ∩ assignment forms).
> **Correction (verified 2026-12-28, see OQ-5/OQ-6)**: the earlier "dedup by server `FormData.id` **as local `datapoints.id`**" is **wrong** — the codebase deliberately does *not* reuse the backend id as the local PK (id-space collision; [sync-datapoints.js:243-245](../../app/src/lib/sync-datapoints.js#L243-L245)). And `(uuid, form)` can't be the key either (monitoring rounds share both). Correct approach: a **new `dataId` column** holding the server id, matched for downloaded monitoring rows and captured on upload (OQ-5) — a **schema change**. The **cursor** also can't simply reuse `last_synced_at` (OQ-6).
**Resolved (2026-12-28, C7) — answers inline, no new `{id}.json`.** Monitoring has no `{uuid}.json` (`save_to_file` returns early for children; `uuid` collides), so answers are built with `Answer.to_key` and returned **inline in the paginated list**. Rationale: inline folds answers into the page (≈1 request per 100 rows) instead of N `{id}.json` GETs (one per datapoint — ~1000 extra round-trips at 1000 points), needs **no** backend storage write, and the payload is bounded by page size. `save_to_file` stays untouched. Media keys hold the server URL; the file itself is fetched by the Stage B photo queue (D-12).
**Rationale**: §0 — on-device history for future charts; bounded per-device volume; cleaner than last-only.
**Impact**: Either extend `get_datapoint_download_list` to accept monitoring `form_id` (drop the `parent__isnull=True` guard for the monitoring path) or add a monitoring-capable list. Mobile loops assigned monitoring forms like registration.

### D-12: Photos/attachments synced to the device (eager, resumable queue — 2026-12-28)
**Decision (2026-12-28, confirmed with Joy's "sync the photos back in")**: Monitoring sync **downloads** each referenced photo/attachment to local storage so media renders **offline**, and the Task 3 benchmark includes photos. Delivered as a **decoupled, resumable download queue** — not inline with the answer-data pull.
> C3's earlier "lazy-on-open" is **reverted**: Iwan + Joy chose offline availability. Reasoning: field review of monitoring photos must work without connectivity.

**Where the cost is**: the heavy side is the **mobile device** (≈3–4 photos × up to 1000 datapoints = thousands of GETs + disk writes + battery over a weak network), not the server (which streams already-stored files; the answer query is cheap `to_key`). The **single biggest lever is the image size the backend serves** — if it serves multi-MB originals, bandwidth dominates. See **OQ-7**.

**Architecture — two stages (decoupled):**
1. **Stage A — answer data** (foreground, D-11/D-15): fast; unblocks APP-606 + list + charts immediately. Photos do **not** block it.
2. **Stage B — photo download queue** (reuses existing primitives, invents nothing):
   - `FileSystem.downloadAsync` + **skip-if-exists** (`getInfoAsync`) — the `app/src/lib/cascades.js` pattern → idempotent & resumable (interrupted sync just continues).
   - Store under `${documentDirectory}images` / `attachments` — the `app/src/lib/image-compressor.js` `persistToDocumentDir` convention, so the detail view resolves a monitoring photo exactly like a locally-created one.
   - Bounded concurrency `DOWNLOAD_CONCURRENCY` (mirror `UPLOAD_CONCURRENCY=3` chunking in `background-task.js`).
   - WiFi-only gate reused; errors → Sentry; never blocks registration sync or geometry readiness.
   - Rewrite the answer's media value to the local path once the file lands.
   - **D-15 mark-and-sweep also deletes orphaned photo files** when their datapoint is removed, so storage mirrors the server.
   - Refresh storage-warning after a drain.

**Background + foreground (in v1 scope, 2026-12-28)**: the queue is drained **both** in the foreground sync **and** by a **background drainer** (`expo-background-fetch`, reusing `syncDatapointsBackground`'s registration). The foreground drain is the **guarantee**; the background drain is **best-effort top-up** (Android throttles/kills background fetch — ≥~15 min, no guarantee), so the design never *depends* on it completing. Because the queue is persistent + idempotent (skip-if-exists), both drainers are safe to run against the same queue.
> **As-built (2026-12-30) — reversed, see §0.1**: shipped the opposite split. The foreground drain is fire-and-forget (the media tail is too long to block the UI), and the **background tick is the guarantee**, draining on every tick. Offline display no longer depends on the drain at all — `resolveLocalMedia` swaps to the on-disk file at render time.
**Impact**: new photo-queue table/state + a drainer callable from both `SyncService` (foreground) and the background task; `DOWNLOAD_CONCURRENCY` constant; detail view already handles local media paths (reuse). Watch device storage on large syncs.

### D-13: Benchmark-gated rollout
**Decision (2026-12-28)**: Ship naked sync only after benchmarking 10/20/50/100/500/1000 datapoints (10 runs each, averaged) on a ~50–60-question form with 3–4 photo questions, photos synced (Task 3). Numbers decide whether 500–1000 is acceptable and where it degrades.
**Rationale**: the whole pivot rests on "per-device volume is low enough" — prove it with numbers, not a hunch.

### D-14: Per-administration staggered sync — FUTURE, deferred
**Decision (2026-12-28)**: For very large volumes (~10k across many admin units), the future answer is **sync by administration** (e.g. one kecamatan at a time, ~500 points each), NOT last-only. Out of scope for this version; add later "layer by layer" based on field response.
**Rationale**: solves the big-volume performance case while keeping full history per admin unit; avoids last-only's concurrency/duplicate problems.

### D-15: Full per-form re-pull with mark-and-sweep (resolves OQ-6 + C4)
**Decision (2026-12-28, C4)**: v1 monitoring sync does **not** use the shared `last_synced_at` delta (registration pushes it to "now" at the end of its phase, so a monitoring delta would return ~nothing — OQ-6). Instead, **per monitoring form**, the device pulls the **current full in-scope set** (paginated), upserts each row by `dataId`, and after the last page performs a **mark-and-sweep**: delete the device's **downloaded** (`locallyCreated=0`) monitoring rows for that form whose `dataId` is **not** in the server's returned set. The device thus mirrors the server per form, so **server-side deletions propagate** (C4).
**Rationale**: one mechanism closes both OQ-6 (baseline pull) and C4 (deletion reconcile); bounded by the benchmark volumes; keeps registration's own cursor/geometry untouched. A per-form delta cursor is a later optimization, not v1.
**Scope ceiling (deliberate)**: the sweep only removes `locallyCreated=0` rows — never locally-created rows (`locallyCreated=1`), synced or not, so unsynced field work is never deleted. `// ponytail: sweep downloaded rows only; per-form delta cursor if full re-pull gets expensive`.
**Impact**: mobile collects `dataId`s per form during the page loop, then one `DELETE ... WHERE form=? AND locallyCreated=0 AND dataId NOT IN (...)`. Backend serves the full current set per form (no cursor filter on the monitoring path).

### D-16: Benchmark environment (C6)
**Decision (2026-12-28, C6)**: Run Task 3 on a **real mid-range Android device** (not an emulator), on a **throttled network profile approximating field conditions** (~1.5 Mbps down / ~100 ms RTT, weak-4G/3G) **plus one Wi-Fi/LAN baseline**, to separate network cost from device/SQLite cost. Fixture form ~50–60 questions incl. 3–4 photo questions, photos downloaded (D-12). Report **answer-data** time and **photo-download** time separately (decoupled stages), plus total and on-device storage used. Record exact device model, OS version, and the measured network numbers in the report for reproducibility.
**Rationale**: the pivot rests on "per-device volume is low enough" — numbers are only trustworthy if the environment is field-like and documented.

### D-17: Geometry index / overlap is registration-only (C5)
**Decision (2026-12-28, C5)**: Overlap detection and the GEO-006 geometry readiness index are **registration-scoped**. Monitoring datapoints are not registrations; the monitoring download **must not** write geometry-index rows, bump `geometry_total`, or affect `markFormGeometryReady` / `completeDatapointSync`. It stores answers only.
**Rationale**: monitoring rounds share the registration's plot/geometry; indexing them would double-count and could corrupt the GEO-006 readiness gate. Overlap only makes sense at registration time.
**Impact**: the Phase-3 writer path has no geometry branch; geometry readiness is settled entirely in Phase 2.

---

## 6. Type/Constant Mappings

| Mobile constant (new) | Value | Purpose |
|---|---|---|
| `SYNC_MONITORING_JOB_NAME` | `"sync-monitoring"` | New job type in `lib/constants.js` / `crud-jobs` |
| `datapoints.dataId` | server `FormData.id` | New nullable SQLite column (OQ-5 / §3) |
| `DOWNLOAD_CONCURRENCY` | e.g. `3` | Photo-queue concurrency (mirror `UPLOAD_CONCURRENCY`, D-12) |
| API path | `GET /api/v1/device/monitoring-datapoint-list/{form_id}` | New `v1_mobile` route (D-11); dedicated view, answers inline, no cursor/geometry |

No new i18n keys — APP-606 already owns `lastReportedValue`.

---

## 7. Compatibility & Migration

### Backward Compatibility
- [x] Existing API consumers unaffected — new endpoint, existing ones untouched
- [x] Existing data preserved — reads only, no schema change
- [x] CLI tools unaffected

### Mobile App Impact
- [ ] Sync endpoints affected (2026-12-28): full monitoring download — extend `get_datapoint_download_list` for monitoring `form_id` **or** add a monitoring-capable list (D-11); registration download behavior unchanged
- [ ] SQLite schema changes: **yes** — add `datapoints.dataId` (server id) for per-round dedup (OQ-5)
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

> **[Partly superseded 2026-12-28]** The last-only rows below are history. The authoritative test scope lives in **§13** per task (full-sync scoping/cursor, dedup-by-server-id, photo download, per-form progress, and the **benchmark** matrix in Task 3). D-9 guard tests no longer apply.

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
- [x] **OQ-3 — RESOLVED (2026-12-08; amended 2026-12-28)**: the monitoring **answer-data** download runs **foreground only** (only `SyncService`; the answer-data path in `syncDatapointsBackground` is untouched). The **photo-download queue** (D-12) is drained in **both** foreground and a background drainer in v1 scope — foreground is the guarantee, background is best-effort top-up. Both are safe on the same idempotent queue. *(As-built 2026-12-30: this split was reversed — foreground is fire-and-forget, the background tick is the guarantee. See §0.1.)*
- [x] **OQ-4 — RESOLVED (2026-12-08) by D-10**: the per-form endpoint removes the payload-ceiling concern by construction — each request is scoped to one monitoring form and paginated, so no giant cross-form response. No `answers=false` probe needed. The device's assigned monitoring forms come from the `/auth` `formsUrl` (`parentId != null`) and are also stored locally (`crud-forms`, `parentId IS NOT NULL`).

- [x] **OQ-5 — RESOLVED (2026-12-28): add a `datapoints.dataId` (server FormData.id) column.** The existing `downloadDatapointsJson` keys a downloaded datapoint by **`uuid` + `form`** and **deliberately lets SQLite assign the local `id`** ([sync-datapoints.js:243-245](../../app/src/lib/sync-datapoints.js#L243-L245): reusing the backend id as the local PK would overwrite an unrelated local row). For full monitoring sync that fails two ways: (1) `uuid + form` is shared by every round of a plot, so update-by-uuid would collapse all rounds into one row; (2) on upload `markSynced` discards `res.data.id` ([background-task.js:393-398](../../app/src/lib/background-task.js#L393-L398)), so a device's own synced round carries no server id and its downloaded copy duplicates. **Resolution**: add nullable `datapoints.dataId` (see §3), match/upsert downloaded monitoring rows on it, and **capture `res.data.id` into it on upload**. This is also the mark-and-sweep key (D-15). SQLite still assigns the local PK — no id-space collision.

- [x] **OQ-7 — RESOLVED (2026-12-28): the backend serves the file as uploaded (no resize, no thumbnail), but the upload is already client-compressed at capture.** `storage.upload` copies bytes verbatim ([storage.py](../../backend/utils/storage.py)) and `handle_upload` just names + stores them ([v1_files/functions.py](../../backend/api/v1/v1_files/functions.py)) — there is **no** server-side resize and **no** thumbnail variant endpoint. However the mobile app compresses at capture before upload ([image-compressor.js](../../app/src/lib/image-compressor.js) presets: low 640px/0.6, medium 1024px/0.75, high 1600px/0.85), so the downloaded file ≈ the already-compressed capture size (order ~100s of KB, preset-dependent), not a multi-MB raw. **Resolution for v1**: accept the stored size (no new resize endpoint). Task 3 records the actual payload size; if 500–1000 is still too heavy, the levers (deferred) are a **server-side resized variant for sync** or a **lower capture preset** — alongside D-14 staggering.

- [x] **OQ-6 — RESOLVED (2026-12-28) by D-15: v1 does a full non-delta per-form re-pull, not a cursor delta.** `MobileAssignment.last_synced_at` is a single value; the per-form path only **filters** by it ([views.py:859-863](../../backend/api/v1/v1_mobile/views.py#L859-L863)) while the no-`form_id` path advances it to "now" at the last page ([views.py:906-908](../../backend/api/v1/v1_mobile/views.py#L906-L908)) plus `mark_sync_complete` at the end of registration sync — so a shared-cursor monitoring delta would return ~nothing. **Resolution**: don't share the cursor. Monitoring pulls the full current set per form and reconciles with mark-and-sweep (D-15), which also propagates deletions (C4). A per-form delta cursor is deferred (future optimization alongside D-14).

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
  A[SyncService tick / instant / manual] --> B[Phase 1: upload submissions<br/>capture res.data.id → dataId]
  B --> C[Phase 2: download REGISTRATION datapoints<br/>cursor + geometry readiness GEO-006]
  C --> D{{Phase 3: download FULL MONITORING<br/>new, independent, non-blocking}}
  D -->|loop each assigned monitoring form<br/>+ per-form progress| E[GET monitoring datapoints, full set, paginated<br/>answers inline, media = server URL]
  E --> F[upsert downloaded row by dataId<br/>locallyCreated=0, syncedAt=last_updated, json=answers<br/>no geometry index]
  F --> M[mark-and-sweep: delete locallyCreated=0 rows<br/>for this form whose dataId left the server set<br/>+ orphaned photo files]
  D -.->|error| G[Sentry only, swallow<br/>registration + readiness untouched]
  M --> P{{Stage B: photo download queue<br/>resumable, skip-if-exists, DOWNLOAD_CONCURRENCY, WiFi<br/>decoupled — never blocks answer data}}
  P --> H[APP-606 selectPreviousSubmission reads it on form open<br/>photos render from local path]
  style D stroke-dasharray: 5 5
  style P stroke-dasharray: 5 5
```

### Backend query (full set per form)

```mermaid
flowchart LR
  Q[FormData: monitoring form_id, is_pending=False,<br/>for_user ∩ accessible_administration_q ∩ assignment child forms]
  Q --> R[order_by -updated, -created<br/>full set, NO cursor filter, NO DISTINCT ON]
  R --> T[answers = Answer.to_key per row, inline]
  T --> U[paginated JSON: data_id, uuid, form_id, name,<br/>administration_id, last_updated, answers]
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
    Note over SS,API: Phase 3 — DOWNLOAD full monitoring (APP-631)<br/>independent · non-blocking · try/catch
    SS->>DB: getConfig + Network (WiFi-only gate)
    SS->>DB: list assigned monitoring forms (crud-forms, parentId IS NOT NULL)
    loop each monitoring form (form_id)
        SS->>SS: DatapointSyncState.syncingFormId = form_id (progress bar)
        loop keyset pages (full set, no delta cursor; ?last_id=)
            SS->>API: GET monitoring datapoints form_id, last_id=prev next
            API->>API: full set · is_pending=0 · order by -id · answers via to_key (inline)<br/>no DISTINCT ON, no last_synced_at filter
            API-->>SS: {total, next, data[]: data_id, uuid, form_id, name, last_updated, answers}
            SS->>DB: upsert by dataId (locallyCreated=0, syncedAt=last_updated)<br/>media URL stored in json, queued for Stage B
            SS->>SS: DatapointSyncState.formProgress[form_id] += page
        end
        SS->>DB: mark-and-sweep: delete locallyCreated=0 rows<br/>+ orphaned photo files for form_id whose dataId left the set (D-15)
    end
    SS-->>SS: on error → Sentry only, swallow<br/>(registration + readiness untouched)
    end

    rect rgb(240,255,240)
    Note over SS,API: Stage B — PHOTO DOWNLOAD queue (D-12)<br/>decoupled · resumable · WiFi-only · best-effort
    loop each queued media (DOWNLOAD_CONCURRENCY chunks)
        SS->>DB: skip if local file exists (getInfoAsync)
        SS->>API: GET photo/attachment URL
        SS->>DB: FileSystem.downloadAsync → documentDirectory/images|attachments<br/>rewrite answer to local path
    end
    SS->>SS: refreshStorageWarning()
    end

    Note over SS: Finalize
    SS->>SS: refreshStorageWarning()
    SS->>SS: statusBar = success · refreshPage = true · syncLockRef = false

    Note over DB: Later, on monitoring form open — APP-606 reads Phase-3 rows
    DB->>DB: selectPreviousSubmission (uuid + forms.formId + user, LIMIT 1)<br/>→ "Last reported value"
```

---

## 13. Implementation Plan — three Asana tasks (full naked sync, 2026-12-28)

```mermaid
flowchart LR
  T1[Task 1<br/>Backend Full Sync<br/>monitoring API] --> T2[Task 2<br/>Mobile impl +<br/>Sync Progress]
  T1 --> T3[Task 3<br/>Stress test & QA<br/>benchmarks]
  T2 --> T3
```

**Order**: Task 1 (backend) and Task 2 (mobile) can start in parallel against the agreed contract; Task 3 benchmarks the integrated path and gates rollout (D-13). Break tasks down with estimates before sprint planning. No push until the device check is approved (project rule).

### Task 1 — Backend Full Sync monitoring API
**User ACs**
- A device can download **every** monitoring (child) datapoint it is allowed to see — scoped by assignment + the user's administration access — not just the latest.
- Each monitoring datapoint returns full answers; photo/attachment answers carry the **server URL** so the app can download the file for offline use (Stage B, C3/D-12).
- Re-syncing returns the **current full set** per monitoring form so the device can mirror the server (new/changed rounds appear, deleted rounds are swept — D-15). No delta cursor in v1.
- A device never receives monitoring data beyond what the mobile user may see.

**Tech ACs**
- Serve monitoring (child-form) datapoints **paginated**, reusing the registration scope (`for_user` ∩ `accessible_administration_q` ∩ assignment forms); `is_pending = False` (D-11). **Full set per form — no `last_synced_at` filter on the monitoring path** (OQ-6/D-15).
- Deliver per-datapoint answers **inline in the list** (C7/D-11); `save_to_file` untouched, no `{id}.json`; answers via `Answer.to_key` (all types; media = server URL).
- Each row carries server `FormData.id` (→ mobile `dataId`), `uuid`, `form_id`, `name`, `administration_id`, `last_updated`, and photo/attachment URLs in answers.
- Registration download path + its cursor/geometry invariants unchanged (byte-identical when monitoring not requested).
- drf-spectacular schema + flake8 clean; tests: scoping (assignment-broader-than-role, superuser), full-set (no cursor drop), pending excluded, answers == `to_key`, cross-version grouping by stable `Forms.id` (D-8).

### Task 2 — Mobile API implementation & Sync Progress improvement
**User ACs**
- After syncing, the enumerator sees **all** monitoring submissions for their plots on the device, offline, **including photos** (downloaded by Stage B; may finish shortly after the answer data — C3/D-12).
- The sync screen shows **per-form progress** (which form, how far), not one opaque spinner.
- Monitoring submissions appear in the plot's submission list as real history; APP-606 last reported value fills automatically.
- Re-sync mirrors the server: rounds deleted on the server disappear on the device (D-15).
- Offline-first holds: interrupted syncs resume; a failure never blocks the app.

**Tech ACs**
- Add nullable `datapoints.dataId` (server FormData.id) via the app migration path (§3). SQLite keeps assigning the local PK.
- Loop assigned monitoring forms (`crud-forms`, `parentId IS NOT NULL`), download page-by-page, upserting each datapoint **by `dataId`** (per-round key; `uuid+form` can't distinguish rounds). After the last page per form, **mark-and-sweep** downloaded rows whose `dataId` left the server set (D-15). Capture `res.data.id` into `dataId` on **upload** so a device's own synced round matches its downloaded copy (OQ-5).
- Photos/attachments: **resumable download queue** (Stage B, D-12) — `FileSystem.downloadAsync` + skip-if-exists (`cascades.js` pattern), store under `documentDirectory/images`·`/attachments` (`image-compressor.js` convention), `DOWNLOAD_CONCURRENCY` chunking (mirror `UPLOAD_CONCURRENCY`), WiFi-only, decoupled from answer data. Rewrite answer to local path on landing; sweep orphaned files with D-15. Drainer callable from both `SyncService` (foreground, guarantee) and the background task (best-effort) — both in v1 scope, safe on the idempotent queue.
- Monitoring writer must **not** touch the geometry index / overlap or geometry counters (C5/D-17).
- Reuse/extend the registration sync queue + `DatapointSyncState.syncingFormId` + `formProgress[formId]` for resumable per-form progress (D-10 shape).
- WiFi-only gate honored; errors → Sentry; never block registration sync or geometry readiness.
- **Remove the D-9 hint-only guard** — monitoring rows are first-class synced data in lists/counts now.
- Airbnb ESLint + prettier clean; real-SQL crud tests for writer (upsert by `dataId`), mark-and-sweep (server-deleted round removed, `locallyCreated=1` kept), and progress.

### Task 3 — Stress test & QA (benchmarks) — gates rollout (D-13)
**User ACs**
- Measured, trustworthy full-sync timings at realistic volumes, so rollout is decided with data.
- Test reflects field conditions: real mid-range device, field-like throttled network + a Wi-Fi baseline (D-16), **photos included** (C3/D-12).
- Results cover expected volumes plus a stretch case.

**Tech ACs**
- Benchmark sync time for **10, 20, 50, 100, 500, 1000** datapoints; **10 runs each, averaged** (mean + min/max/spread). Report **answer-data time and photo-download time separately** (they are decoupled stages), plus total.
- Environment per **D-16**: real mid-range Android device (named), throttled profile (~1.5 Mbps / ~100 ms RTT) **and** a Wi-Fi/LAN baseline; fixture form ~50–60 questions incl. 3–4 photo questions; photos **downloaded** to local storage.
- Record the **photo payload size** actually served (full-res vs resized — OQ-7); it dominates the photo stage. Note total on-device storage used at each volume.
- Capture breakdown where feasible (answer list/API vs SQLite write + sweep vs photo download); record exact device, OS, and measured network numbers for reproducibility.
- Deliver results table + recommendation: acceptable to 500–1000? where does it degrade? → informs when D-14 (per-admin staggering) and/or OQ-7 (resized images) are needed.

| Datapoints | Runs | Answer-data avg (s) | Photo-download avg (s) | Total avg (s) | Storage used | Notes |
|---|---|---|---|---|---|---|
| 10 | 10 | | | | | |
| 20 | 10 | | | | | |
| 50 | 10 | | | | | |
| 100 | 10 | | | | | |
| 500 | 10 | | | | | |
| 1000 | 10 | | | | | |

### Cross-cutting verification
1. `./dc-mobile.sh exec mobile npm run lint` + `npm run prettier-check`; `./dc.sh exec backend flake8` — 0 new errors.
2. `./dc-mobile.sh exec mobile npx jest` and `./dc.sh exec backend python manage.py test api.v1.v1_mobile` — new suites pass, no regressions beyond known pre-existing failures.
3. Manual device check: full monitoring history + photos offline; re-sync pulls only deltas; per-form progress visible; failure path leaves the app usable and registration/geometry intact.
4. Commit only after the device check is approved; do not push without explicit confirmation.

- **Photo volume/bandwidth (C3/D-12/OQ-7)** — the heaviest cost, all on the device: ~3–4 photos × up to 1000 points. If the backend serves full-res originals this dominates; a resized variant (OQ-7) is the biggest lever. Task 3 measures it; the decoupled queue keeps it off the answer-data path.
- **Answer-data volume** at 500–1000 points — part of why Task 3 gates rollout. If it degrades, bring forward D-14 (per-admin staggering).
- **Dedup identity (OQ-5, resolved)**: resolved by a nullable `dataId` column + capturing the server id on upload (schema change). Watch: the upload path must actually persist `res.data.id`.
- **Full re-pull cost (OQ-6/D-15)**: no delta cursor in v1 — every sync re-pulls each monitoring form's full set. Acceptable at bounded per-device volume; revisit with a per-form cursor if Task 3 shows it is expensive.
- **Mark-and-sweep safety (D-15)**: sweep must be scoped to `locallyCreated=0` only, or it could delete unsynced field work — covered by a real-SQL test.
- **Device storage**: full answer history (no photos) is lighter than the eager-photo variant, but still heavier than registration-only; watch low-storage warnings.
- **Cross-version** (D-8): group/resolve by stable `Forms.id`, confirmed 2026-12-08.

---

## Approval

| Role | Name | Date | Status |
|------|------|------|--------|
| Developer | Iwan Firmawan | 2026-12-08 | Draft |
| Tech Lead | | | |
| Product | | | |
