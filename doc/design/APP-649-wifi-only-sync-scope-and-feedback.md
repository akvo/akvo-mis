# Feature Design Document

## Feature: "Sync Wi-Fi only" — whole-sync gate + honest user feedback

**Task ID**: APP-649
**Author**: Mobile developer
**Date**: 2027-01-01
**Status**: Implemented — pending device verification
**Related**: [APP-569: instant sync on submit](APP-569-instant-sync-on-submit.md),
[APP-631: full monitoring sync](APP-631-download-last-monitoring-submission.md),
[APP-649: offline data download control](APP-649-offline-data-download-control.md),
[APP-487: mobile settings redesign](APP-487-mobile-settings-redesign.md)

---

## 1. Context & Problem Statement

The **Sync Wi-Fi** setting (`config.syncWifiOnly`) is described in Settings as
**"Only sync when connected to Wi-Fi"** ([APP-487](APP-487-mobile-settings-redesign.md)).
Users read it as: *on cellular, with this on, nothing syncs.*

The implementation does not match that promise. The flag is enforced **piecemeal**, in only
two of the four network-heavy stages:

| Stage | Wi-Fi gated today? | Where |
|-------|--------------------|-------|
| 1. Upload submissions | ✅ yes | `SyncService.js onSync` (`syncWifiOnly && type !== WIFI → return`) |
| 2. Download registration datapoints | ❌ **no** | `SyncService.js onSyncDataPoint` |
| 3a. Download monitoring answer data (Stage A) | ❌ **no** | `foreground-download.js runStageA`; background-task.js comment: *"always; not gated"* |
| 3b. Download media / photos (Stage B) | ✅ yes | `media-gate.js autoMediaDownloadAllowed` |

This is internally consistent with the **historical** decisions — APP-569 scoped the flag to
*upload* only (*"nothing uploads until on WiFi"*); APP-631/649 scoped it to *media* only — but
**no decision ever gated the answer-data download**, and the label promises all of it.

Two observable problems follow (both reproduced on device, 2027-01-01, SM-A145F, Wi-Fi-only on,
on cellular):

- **P1 — behaviour ≠ label.** Tapping Sync on cellular still downloads registration + monitoring
  answer data, so the "Synced" counts climb. The user's mobile data *is* being spent.
- **P2 — no feedback; the user is misled.** The upload phase returns early **silently**; the
  sync sequence still paints the status bar **green "success"** at the end
  ([SyncService.js `runSyncSequence` finally](../../app/src/components/SyncService.js)), while the
  **pending badge stays > 0**. The collector believes their submissions uploaded. They did not.

A latent bug compounds P2: `Home.js` builds a `syncDisabled` flag with
`type !== WIFI || type !== 'wifi'` — **always true** (should be `&&`) — and it only gates the
automatic `triggerSync` path, **not the manual Sync button**. So the Wi-Fi guard on Home is
effectively dead.

**Goal.** Make "Sync Wi-Fi only" mean what it says — on cellular with the flag on, **no network
stage runs** — and make the UI tell the user **why** nothing synced, instead of reporting success.

---

## 2. Requirements

### User Acceptance Criteria
- [ ] With **Sync Wi-Fi only = ON** and the device on **cellular**, tapping Sync uploads nothing,
      downloads nothing (no datapoints, no media), and the "Synced" counts do **not** change.
- [ ] In that state the UI shows a clear, non-success signal: the Sync button reads **"Wi-Fi only"**
      (disabled), and a status/toast says **"Connect to Wi-Fi to sync"**. No green "success".
- [ ] The pending badge continues to reflect un-uploaded rows (unchanged), now **consistent** with
      the message rather than contradicting a success state.
- [ ] Returning to **Wi-Fi** re-enables the button and a normal sync proceeds; turning the setting
      **OFF** re-enables sync on any connection immediately.
- [ ] With the flag **OFF** (default), behaviour is unchanged on every connection.
- [ ] Offline (no connection at all) still shows the existing **"Offline"** state, distinct from
      the new "Wi-Fi only" state.

### Technical Acceptance Criteria
- [ ] One shared network-policy decision, reused by every entry point (no per-stage copies of the
      rule). `media-gate.js` stays the single home.
- [ ] All four stages honour the gate: upload, registration download, monitoring Stage A, media
      Stage B — in **both** the foreground (`SyncService`) and the OS background task.
- [ ] The `Home.js` `syncDisabled` logic bug is fixed and actually gates the manual button.
- [ ] No schema change, no migration. Default (`syncWifiOnly` off) is unaffected.
- [ ] A status reached while a sync was **withheld** is never the `success` status.
- [ ] Unit tests cover the gate decision and the status/label selection; device matrix per the UA
      criteria above.

---

## 3. Data Model Changes

**None.** `config.syncWifiOnly` (`TINYINT`, existing) is the only input. No new columns, no
migration.

---

## 4. API Contract

**None.** This is a client-side gating + presentation change. No endpoint is added or altered.
Note: `syncUserForms` (the re-auth + form-definition pull in `Home.handleOnSync`) is a light
control call, **not** datapoint traffic; it is gated together with the rest (see D-1) so that on
cellular with the flag on, the app makes no sync calls at all.

---

## 5. Decision Record

**D-1 (scope).** `syncWifiOnly` gates the **whole** sync pipeline, not just upload + media. On
cellular with the flag on, none of: upload, registration datapoint download, monitoring Stage A,
media Stage B — runs. This **supersedes** the narrower scope implied by APP-569 (upload-only) and
APP-631/649 (media-only); those remain correct about *their* stage, but the flag now covers all.

**D-2 (single home).** Keep the rule in [`lib/media-gate.js`](../../app/src/lib/media-gate.js).
Add one exported check the whole app uses:

```js
// True when the current connection is allowed to sync under the user's setting.
// Off → any connection; on → Wi-Fi only. Reuses isWifiAllowed; named for the
// broader meaning now that it guards the whole pipeline, not just media.
export const syncAllowedNow = async (db) => {
  const cfg = await crudConfig.getConfig(db);
  return isWifiAllowed(cfg?.syncWifiOnly);
};
```

`isWifiAllowed(syncWifiOnly)` (pure, already exists) stays the primitive; `autoMediaDownloadAllowed`
still layers the `downloadMediaOnSync` toggle on top for Stage B. The manual "Download now" keeps
its explicit-action override (unchanged, APP-649 D-3).

**D-3 (feedback, P2).** A withheld sync must be visible and truthful. Device verification showed the
button icon alone does not explain *why* nothing syncs, so the standing banner carries the message:
- **Status banner** (`StatusBanner`) gets a `wifiBlocked` branch, placed below the sync events and
  the low-storage / failed alarms but above `offline`. It shows `wifiBlockedSyncText`
  ("Connect to Wi-Fi to sync") persistently while `syncWifiOnly` is on and the device is online on a
  non-Wi-Fi link. This is the primary, always-visible feedback.
- **Sync button** gets a third state beside `offline` and `syncing`: **`wifiBlocked`** — disabled,
  label `wifiBlockedSyncText`, icon `wifi-outline`. Derived from `syncWifiOnly` + current
  `networkType`, passed in from Home (button stays presentational).
- **Toast**: a manual tap while blocked shows `wifiBlockedSyncText` — **not** the green `success`
  status. `runSyncSequence` / `handleOnSync` early-return before Phase 1 when `!syncAllowedNow`, so
  nothing paints `success`.
- **One new string** `wifiBlockedSyncText` (EN + FR) for the whole-sync message. The media-only
  `offlineWifiBlockedText` ("…to download media") stays for the Offline-data screen, where it is
  accurate.

**D-4 (Home bug).** Fix `Home.js` line ~366: `||` → `&&`, and re-enable on return to Wi-Fi (the
`networkType` subscription currently only ever sets `true`). Feed the resulting `wifiBlocked` into
`SyncButton` so the **manual** button is gated, not just the automatic `triggerSync` path. Prefer
deriving `wifiBlocked` from the live `networkType` + `syncWifiOnly` in render over a separate
sticky `useState`, to kill the "only ever set true" class of bug.

**D-5 (label).** Keep **"Only sync when connected to Wi-Fi"** — it becomes true under D-1. No copy
change needed (aside from the two new short strings in D-3).

**D-6 (mid-sync network loss).** The gate is checked at **sequence start** — `runSyncSequence`
(foreground) and both background task functions return early before any phase. The media drain also
cancels cooperatively mid-drain via `isWifiAllowed` as its `shouldContinue`
([APP-649](APP-649-offline-data-download-control.md)). `ponytail:` a sequence-start check is enough at
field cadence; add per-form Stage A cancellation only if a single large download on a link that drops
to cellular mid-sync proves to waste meaningful data.

---

## 6. Behaviour Matrix

| `syncWifiOnly` | Connection | Upload | Reg download | Mon Stage A | Media Stage B | Sync button | Status banner |
|----------------|-----------|--------|--------------|-------------|---------------|-------------|-----------|
| off | any | ✅ | ✅ | ✅ | ✅ (if media toggle on) | normal | (sync events only) |
| on | Wi-Fi | ✅ | ✅ | ✅ | ✅ (if media toggle on) | normal | (sync events only) |
| on | cellular | 🚫 | 🚫 | 🚫 | 🚫 | **disabled, "Connect to Wi-Fi to sync"** | **"Connect to Wi-Fi to sync" (persistent)** |
| any | offline | 🚫 | 🚫 | 🚫 | 🚫 | "Offline" (disabled) | offline (existing) |

"Download now" (explicit, Settings → Offline data) now **disables up front** on cellular with
`syncWifiOnly` on (not only after the press-time gate) and shows "Connect to Wi-Fi to download media";
a drain already in progress still stops cooperatively via its in-drain `isWifiAllowed` check.

---

## 7. Flow (gated sync)

```mermaid
sequenceDiagram
    participant U as Collector
    participant H as Home / SyncButton
    participant SS as SyncService (runSyncSequence)
    participant G as media-gate.syncAllowedNow
    participant NET as Network

    U->>H: tap Sync
    H->>G: syncAllowedNow(db)
    G->>NET: getNetworkStateAsync()
    alt syncWifiOnly on AND not Wi-Fi
        G-->>H: false
        H-->>U: button disabled + persistent banner "Connect to Wi-Fi to sync"
        Note over SS: sequence not started; no upload/download; no "success"
    else allowed (Wi-Fi, or flag off)
        G-->>SS: true
        SS->>SS: Phase 1 upload → Phase 2 reg → Phase 3 Stage A → Stage B
        SS-->>U: status "success"
    end
```

---

## 8. Affected Files

| File | Change |
|------|--------|
| `app/src/lib/media-gate.js` | Add `syncAllowedNow(db)` (D-2), shared by all entry points. |
| `app/src/components/SyncService.js` | Gate `runSyncSequence` (before Phase 1) and the standalone datapoint/monitoring paths on `syncAllowedNow`; on block, set `wifiBlocked` status, never `success`. The upload gate in `onSync` stays (now redundant but harmless). |
| `app/src/lib/background-task.js` | Gate `syncFormSubmission` and `syncDatapointsBackground` (incl. the monitoring block) on `syncAllowedNow` — previously only Stage B media was gated. |
| `app/src/pages/Home.js` | Fix `syncDisabled` logic (`||`→`&&`, re-enable on Wi-Fi return); derive `wifiBlocked` and pass to `SyncButton`; gate `handleOnSync` (toast `wifiBlockedSyncText`). |
| `app/src/components/SyncButton.js` | Accept `wifiBlocked` prop → disabled state, `wifiBlockedSyncText` label, `wifi-outline` icon, badge hidden while blocked. |
| `app/src/components/StatusBanner.js` | Add a `wifiBlocked` branch to `resolveBanner` (persistent message) from `syncWifiOnly` + `networkType`; reuses the muted offline tokens (AA-safe). |
| `app/src/pages/Settings/OfflineData.js` | Disable "Download now" up front and show the hint when `syncWifiOnly` + cellular (`networkType`), not only after the press-time gate. |
| `app/src/lib/i18n/ui-text.js` | Add `wifiBlockedSyncText` (EN + FR) for the whole-sync message; keep media-only `offlineWifiBlockedText` for the Offline-data screen. |

`ponytail:` no new store field — `wifiBlocked` is derived from existing `syncWifiOnly` +
`networkType`, both already in the stores.

---

## 9. Test Plan

### Unit (jest)
- [ ] `syncAllowedNow`: off → true on cellular; on + Wi-Fi → true; on + cellular → false; missing
      column → treated as off (true).
- [ ] Sync-button state selection: `(online, syncing, syncWifiOnly, networkType)` →
      `normal | syncing | offline | wifiBlocked`, with `wifiBlocked` distinct from `offline`.
- [ ] `runSyncSequence` withheld on cellular+flag: no phase runs, end status is `wifiBlocked`, not
      `success` (mock the gate + assert no upload/download calls + status).

### Device (SM-A145F, matrix from §6)
- [ ] Flag on + cellular: tap Sync → nothing uploads/downloads, counts unchanged, button "Wi-Fi only",
      status "Connect to Wi-Fi to sync", pending badge unchanged.
- [ ] Flag on + Wi-Fi: normal full sync, success.
- [ ] Flip cellular→Wi-Fi with flag on: button re-enables; sync runs.
- [ ] Toggle flag off on cellular: sync runs immediately.
- [ ] Flag off: unchanged on cellular and Wi-Fi.
- [ ] Offline: existing "Offline" state, distinct from "Wi-Fi only".

---

## 10. Rollout & Compatibility

- No schema/migration. `syncWifiOnly` default is off → **no behaviour change** for users who never
  enabled it.
- Users who had it **on** get the corrected, stricter behaviour (the intended data-saving) plus the
  honest feedback — a fix, not a regression of a feature they relied on (upload was already gated;
  the change is that downloads now stop too and the UI stops lying).
- Update the "as-built" scope notes in [APP-569](APP-569-instant-sync-on-submit.md) and
  [APP-631](APP-631-download-last-monitoring-submission.md) to point here once implemented, so the
  "WiFi-only gate" references are no longer read as upload/media-only.

---

## 11. Open Questions

- **OQ-1.** ~~Is the light control call `syncUserForms` in scope for the gate?~~ — **resolved: yes**
  (user, 2027-01-01). On cellular with the flag on, `Home.handleOnSync` makes *no* sync calls at all.
- **OQ-2.** ~~New i18n strings vs. reuse?~~ — **resolved: reuse** (user, 2027-01-01). The existing
  `offlineWifiBlockedText` ("Connect to Wi-Fi to download media") is reused for the blocked-sync
  status/toast and the Sync button's accessibility label; the button itself is icon-only (no visible
  text label), so no new string is added.
- **OQ-3.** ~~Ticket number for this doc~~ — **resolved**: tracked under **APP-649** with the rest of
  the monitoring-sync work.
