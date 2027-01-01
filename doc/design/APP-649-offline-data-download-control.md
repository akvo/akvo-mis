# Feature Design Document

## Feature: Offline data (media) download control — toggle + on-demand download

**Task ID**: APP-649
**Author**: Mobile developer
**Date**: 2026-12-30
**Status**: Implemented, device-verified 2026-12-30
**Related**: [APP-649 — offline photo reliability](APP-649-offline-photo-reliability.md), [APP-631 — full monitoring sync](APP-631-download-last-monitoring-submission.md)

---

## 1. Context & Problem Statement

APP-631/649 made sync download **every** monitoring/registration photo and attachment to
the device so media renders offline (Stage B, `downloadDatapointMedia`). That is the right
default, but it is unconditional:

- The monitoring pull (Stage A, `syncMonitoringDatapoints`) and the media pull (Stage B)
  run from the Sync button via a foreground service
  ([runMonitoringDownload](../../app/src/lib/foreground-download.js), called by
  [SyncService.js `onSyncMonitoring`](../../app/src/components/SyncService.js)), and
- the OS background task re-runs **both** stages on each deferred tick as the safety net
  ([background-task.js](../../app/src/lib/background-task.js) `finally`).

On a large assignment over a weak/metered link, a collector may want the **answer data now
and the photos later** — e.g. pull submissions in the field, download the heavy media back
at the office on Wi-Fi. Today there is no way to defer it.

**Goal**: keep download-everything as the default, but let the user (a) turn automatic media
download **off**, and (b) **download media on demand** from a dedicated Settings screen.

---

## 2. Requirements

### User Acceptance Criteria
- [ ] By default, media still downloads automatically during sync (no behaviour change for
      existing installs after migration).
- [ ] A new **Offline data** item in Settings opens a screen with a **"Download media while
      syncing"** toggle and a **"Download now"** button.
- [ ] Turning the toggle **off** stops automatic media download in **both** the foreground
      sync and the background safety-net drain. Answer data still syncs; only media is deferred.
- [ ] "Download now" downloads any pending media on demand, with visible progress
      (items done / failed), and is disabled when nothing is pending.
- [ ] "Download now" honours the existing **Sync Wi-Fi** setting: if that is on and the device
      is on cellular, it is blocked with a "connect to Wi-Fi" message (decision D-3).
- [ ] With the toggle off and no manual download, media simply stays remote (renders online,
      blank offline) — the accepted trade-off of deferring.

### Technical Acceptance Criteria
- [ ] New nullable config column `downloadMediaOnSync TINYINT DEFAULT 1` via a forward
      migration, mirroring [09_add_saveToGallery_to_config.js](../../app/src/database/migrations/09_add_saveToGallery_to_config.js).
- [ ] The automatic-drain gate treats a **missing/undefined** value as ON
      (`settings?.downloadMediaOnSync !== 0`), so pre-migration rows keep downloading (D-1).
- [ ] `downloadDatapointMedia` gains an **optional** `onProgress(processed, total, stats)`
      callback (`stats = { downloaded, missing, failed }`) and an **optional**
      `shouldContinue` predicate checked once per row (false → the drain stops and the result
      reports `stopped: true`); it returns `{ rows, downloaded, missing, failed, stopped }`.
      Omitting both leaves behaviour byte-identical (D-2). No new runtime dependency (the foreground service reuses the
      already-installed `react-native-background-actions`, upgraded 3.0.1 → 4.3.0 for Android 14).
- [ ] Airbnb ESLint + prettier clean; real-SQL crud test for the pending-count; unit tests for
      the gate and the progress callback.

---

## 3. Data Model Changes

**New mobile config column** — `config.downloadMediaOnSync TINYINT DEFAULT 1`:
- `1` = download media during sync (default, current behaviour). `0` = defer.
- Added to [tables.js](../../app/src/database/tables.js) and defaulted `1` in
  [buildParams.js](../../app/src/store/buildParams.js).
- Forward migration `16_add_downloadMediaOnSync_to_config.js` (irreversible `down`, like 09).

No backend change. No `datapoints` change.

---

## 4. API Contract

None. Reuses the existing `GET /monitoring-datapoint-list/{form_id}` + the media file URLs
already stored in answers. "Download now" calls the existing `downloadDatapointMedia`.

---

## 5. Decision Log

### D-1: Default-ON must survive a missing column
Gate reads from the DB config (as the Wi-Fi gate already does), and a pre-migration row has no
`downloadMediaOnSync`. A plain `if (settings.downloadMediaOnSync)` would read `undefined` →
falsy → wrongly **skip** download for everyone until they open Settings. **Decision**: gate on
`settings?.downloadMediaOnSync !== 0` — download unless explicitly disabled.

### D-2: Progress via an optional callback, not a store
`downloadDatapointMedia` already counts `downloaded` / `missing` / `failed` / rows.
**Decision**: add an optional `onProgress(processed, total, stats)` param
(`stats = { downloaded, missing, failed }`); the OfflineData screen passes one to drive a
determinate bar, and the foreground/background callers pass a lighter one that only updates
the service notification. Avoids a new Pullstate field and keeps the drain usable headless.
A fourth optional `shouldContinue` predicate (checked once per row) lets a caller cancel an
in-flight drain: "Download now" passes `() => isWifiAllowed(syncWifiOnly)`, so the drain stops
the moment the device slips off Wi-Fi (D-3) and the result reports `stopped: true`.

### D-3: "Download now" respects Sync Wi-Fi
The manual button is explicit intent, but the user also set a data-saving preference.
**Decision** (user, 2026-12-30): honour `syncWifiOnly` — block the manual download on cellular
with a clear message, reusing the same network check as
[SyncService.js](../../app/src/components/SyncService.js). The automatic toggle and the Wi-Fi
gate compose: both must pass for an automatic drain; the manual button bypasses only the
toggle, not Wi-Fi. The manual drain also re-checks Wi-Fi **per row** via `shouldContinue`
(D-2), so a download that slips onto cellular mid-run stops rather than finishing on metered
data. The check is the shared `isWifiAllowed` (`lib/media-gate.js`), reused by the automatic
gate too.

### D-4: One dedicated screen, not a scattered toggle
**Decision** (user, 2026-12-30): a single **Offline data** Settings item hosts both the toggle
and the manual download + progress, rather than splitting the toggle into the Sync section and
the action elsewhere. Cohesive, and matches "add a new settings item that handles download".

### D-5: The toggle gates the background safety-net too
The APP-649 background drain runs every tick regardless of the registration job. **Decision**:
it reads the same gate, so turning the toggle off genuinely defers media everywhere; otherwise
the background task would re-download behind the user's back.

### D-6: Foreground service for the active download, background task as catch-up
A large monitoring pull must keep running when the collector presses **Home** mid-sync.
`expo-background-task` cannot do this — it only fires on the OS's deferred ~15-min schedule and
cannot continue an in-flight download. **Decision** (user, 2026-12-30): run the Sync-button pull
(Stage A + Stage B) inside an **Android foreground service** with a persistent "Offline data"
notification ([foreground-download.js `runMonitoringDownload`](../../app/src/lib/foreground-download.js)),
so the process survives backgrounding; keep `expo-background-task` as the deferred catch-up that
re-runs both stages when the app is fully closed. The service is provided by the already-installed
`react-native-background-actions`, **upgraded 3.0.1 → 4.3.0** because 3.x crashes on Android 14
(`PendingIntent` + implicit intent, fixed upstream in 4.0.0 to `FLAG_IMMUTABLE`). The `dataSync`
service type is declared by a config plugin
([with-foreground-service-data-sync.js](../../app/plugins/with-foreground-service-data-sync.js))
so it survives `expo prebuild`/EAS. If the service cannot start (older Android, OEM block), the
same work runs **inline** so the download still happens — just without surviving a backgrounding.

### D-7: Pending count is split into downloadable vs. not-on-server
`countMedia(db, user)` returns `{ pending, missing }`: `pending` = media still to fetch,
`missing` = answers whose file the server no longer holds (a 404 the queue keeps but never
completes, e.g. APP-648 dummy photos). **Decision**: surface `missing` as a separate
"N not available on the server" line so the pending count does not look permanently stuck.

### D-8: Pending keys off the file on disk, not the answer string (post-release)
`countMedia` originally counted an answer as pending whenever its json value was still an
`http://` URL. But a registration re-pull rewrites each answer **straight from the server**
([sync-datapoints.js](../../app/src/lib/sync-datapoints.js) `updateByUUID`, `json: answers`),
clobbering an already-rewritten `file://` path back to the server URL — even though the photo
is on disk. Counting the URL alone left the screen stuck on "N photos & files to download"
with every file already present. **Decision** (2026-12-30): `countMedia` stats the
deterministic local path for each remote media answer and counts it pending **only if the
file is absent**. This mirrors the display resolver (`resolveLocalMedia`) and the downloader
(`downloadMediaFile`), whose single source of truth is also the file on disk
([APP-649 offline photo reliability](APP-649-offline-photo-reliability.md) Pillar 1).

### D-9: The toggle must persist before the UI claims it (post-release)
The sync gate reads `downloadMediaOnSync` from the **DB**, not from `BuildParamsState`.
`handleToggle` updated the in-memory store optimistically (snappy switch) and wrote the DB
after. If that write failed or lagged, the toggle showed **OFF while the gate still read ON**,
so a sync kept auto-downloading media — the reported "toggle off is not working". On-device
tracing confirmed the gate itself was correct (`cfg.downloadMediaOnSync=0 → gateAllowed=false`);
the defect was the UI/DB divergence. **Decision** (2026-12-30): on a write failure, **revert**
the optimistic `BuildParamsState` update so the toggle can never promise a deferral the
DB-backed gate will not honour. UI and gate stay in lockstep.

---

## 6. UI

New row on [Settings.js](../../app/src/pages/Settings.js) (alongside Language/About) →
`OfflineData` screen, registered in [navigation/index.js](../../app/src/navigation/index.js).

```
Offline data
  ┌───────────────────────────────────────────┐
  │ Download media while syncing        [ ON ] │  ← toggle → crudConfig
  ├───────────────────────────────────────────┤
  │ 945 photos & files to download             │  ← countMedia().pending
  │ 22 not available on the server             │  ← countMedia().missing (D-7)
  │ ▓▓▓▓▓░░░░  (while downloading)              │  ← onProgress bar
  │ 79 downloaded · 22 not on server · 0 failed│  ← result line, zero parts dropped
  │ [ Download now ]                           │
  └───────────────────────────────────────────┘
  Note: with syncing off, media downloads only when you tap Download now;
        deferred photos show only while you are online.
```

- **Three status states, not two** (post-release): before the first sync the screen shows
  **"No data synced yet"** (keyed off `users.lastSyncedAt`, null until the first successful
  sync), so a fresh login does not claim every media file is downloaded when none exist.
  After a sync: pending > 0 → "N photos & files to download"; pending 0 → "All media is
  downloaded", button disabled.
- The count **re-tallies on screen focus** (`useFocusEffect`), not only on mount — a
  background/foreground sync downloads media while the screen is away, so returning to it must
  reflect the new on-disk state instead of a stale count.
- The footer note **reflects the toggle**: ON → "Media downloads automatically during each
  sync…"; OFF → "With syncing off, media downloads only when you tap Download now…".
- The determinate bar shows **only while a download is running**; the result line replaces it
  when done.
- Device offline → button disabled + an "offline" hint (nothing can be fetched).
- On cellular with Sync Wi-Fi on → "Connect to Wi-Fi to download" (D-3).
- New i18n keys (en + fr) for the title, toggle label/description, pending/missing/empty/wifi
  messages, the toggle-aware note variants, the "No data synced yet" line and the result labels.

---

## 7. Implementation Plan (files)

| File | Change |
|---|---|
| `app/src/database/migrations/16_add_downloadMediaOnSync_to_config.js` | **new** — add column, default 1 |
| `app/src/database/migrations/index.js` | export `m16` |
| `app/src/database/tables.js` | `downloadMediaOnSync: 'TINYINT DEFAULT 1'` |
| `app/src/store/buildParams.js` | default `downloadMediaOnSync: 1` |
| `app/src/lib/sync-monitoring.js` | `downloadDatapointMedia(db, user, onProgress?, shouldContinue?)` + `countMedia(db, user)` → `{ pending, missing }` |
| `app/src/lib/media-gate.js` | `isWifiAllowed(syncWifiOnly)` shared by the auto gate and the manual drain's `shouldContinue` |
| `app/src/lib/foreground-download.js` | **new** — `runMonitoringDownload` runs Stage A + Stage B in an Android foreground service (D-6), inline fallback |
| `app/src/components/SyncService.js` | `onSyncMonitoring` calls `runMonitoringDownload` |
| `app/src/lib/background-task.js` | every-tick drain runs Stage A + Stage B, media gated on `downloadMediaOnSync !== 0`; force-registers the datapoint task |
| `app/src/pages/Settings/OfflineData.js` | **new** — toggle + manual download + progress + Wi-Fi/offline guard |
| `app/src/pages/Settings.js` | new "Offline data" row |
| `app/src/navigation/index.js` | register `OfflineData` screen |
| `app/plugins/with-foreground-service-data-sync.js` | **new** — config plugin: `dataSync` service type + FOREGROUND_SERVICE permissions |
| `app/app.json` | register the config plugin |
| `app/package.json`, `app/yarn.lock` | `react-native-background-actions` 3.0.1 → 4.3.0 (Android 14 fix) |
| `app/eas.json` | `qa` build profile |
| `app/__mocks__/react-native-background-actions.js` | **new** — jest auto-mock |
| `app/src/lib/i18n/*` | new keys (en, fr) |

---

## 8. Testing Strategy

| Test | Coverage |
|---|---|
| Unit (sync gate) | `downloadMediaOnSync=0` → Stage B skipped in foreground + background; `=1`/undefined → runs |
| Unit (`downloadDatapointMedia`) | `onProgress` fired per row with `(processed, total, stats)`; omitting it is a no-op |
| Unit (`foreground-download`) | runs Stage A then B; skips B when media off; falls back inline when the service cannot start; no-op when already running |
| Real-SQL crud | `countMedia` counts rows whose json still holds an http media value, scoped to the user, splitting server-missing from pending |
| Component (OfflineData) | renders pending/missing/empty states; button disabled at 0 pending, offline, and on cellular+WifiOnly; tapping drains and updates progress |
| Manual (device) ✅ | toggle off → sync pulls data, no photos; Download now on Wi-Fi fills them; press Home mid-sync → foreground service keeps downloading (verified 2026-12-30) |

---

## 9. Flow

```mermaid
flowchart TD
  S[Sync tick / manual] --> M[Stage A: pull monitoring answers]
  M --> G{downloadMediaOnSync != 0?}
  G -->|yes default| W{Wi-Fi gate ok?}
  G -->|no| X[Skip - media stays remote]
  W -->|yes| B[Stage B auto-drain]
  W -->|no| X
  X -.user opens Offline data.-> D[Download now]
  D --> WM{Sync Wi-Fi ok? D-3}
  WM -->|yes| B
  WM -->|no| BLK[Blocked: connect to Wi-Fi]
  B --> R[resolveLocalMedia renders offline]
```

---

## 10. Out of scope
- Per-form or per-assignment media selection (download only form X's photos). Future, if asked.
- A download schedule / "only at night". Future.
- Deleting already-downloaded media to reclaim space (separate storage-management feature).

---

## 11. Post-release fixes (2026-12-30)

Found and fixed during device verification of the shipped feature:

| Fix | Detail |
|---|---|
| **Keyset pagination client** | Stage A (`fetchMonitoringDatapointsPageByPage`) still paged `?page=N` and read `current`/`total_page`, but the backend endpoint had moved to keyset pagination (`?last_id=`, `{ data, next, total }`). The missing fields made `page = NaN + 1`, an **infinite `?page=NaN` loop** that pegged the CPU and never advanced. Rewritten to the keyset contract, with an anti-loop guard that stops if the cursor fails to decrease. (Endpoint is APP-631's; client fixed here.) |
| **Media download timeout** | `downloadMediaFile` wraps each transfer in a 60 s cancellable timeout (`createDownloadResumable` + `Promise.race`), so a flapping link turns into a transient per-file error instead of hanging Stage B (and the foreground-service notification) forever. Added axios request timeouts (30 s default, 120 s for the multipart photo upload). |
| **Notification** | One foreground notification spans two very different-scaled stages, so it shows a **percentage per stage** and throttles `updateNotification` to actual text changes (Stage A fired hundreds of updates/sec for the same string). |
| **`countMedia` disk-truth** | See **D-8** — pending now keys off the file on disk, not the answer string. |
| **Toggle UI/DB consistency** | See **D-9** — `handleToggle` reverts the optimistic UI if the DB write fails, fixing "toggle off still auto-downloads". |

Device-verified 2026-12-30: with the toggle OFF, an on-screen trace confirmed
`cfg.downloadMediaOnSync = 0 (number) → gateAllowed = false`; the sync pulled answer data
only and left media deferred ("N photos & files to download", Download now enabled), and
turning it ON resumed automatic download.

---

## Approval

| Role | Name | Date | Status |
|------|------|------|--------|
| Developer | Iwan Firmawan | 2026-12-30 | Implemented |
| Tech Lead | | | |
| Product | | | |
