# APP-649 — Offline photo reliability (monitoring + registration)

**Status:** Implemented (Pillar 1 + 2), device-verified 2026-12-30
**Area:** Mobile app — datapoint media (photos, attachments, signatures)
**Related:** APP-631 full monitoring sync, APP-648 dummy photo materialisation,
[APP-649 offline data download control](APP-649-offline-data-download-control.md)

---

## Symptom (long-standing)

A downloaded datapoint's photo shows **only if it was opened once while online**.
Every other photo shows "Photo could not be loaded" offline.

That pattern is diagnostic: a photo that had been rewritten to a local
`file://` path would load offline **always** (a local file needs no network),
not only after an online view. "Works only after an online open" means the
detail screen is rendering the **remote `http://` URL** and relying on the
native image HTTP cache, which only holds images fetched online.

## What the diagnosis ruled OUT (do not re-litigate)

| Hypothesis | Verdict | Evidence |
|---|---|---|
| Server/URL wrong or unreachable | ❌ ruled out | Host serves the real images (200, 14–165 KB); device reaches `/images` via the same proxy it already uses for `/api` (sync succeeds) |
| Download queue empty / user-filter mismatch | ❌ ruled out | `media-select: queryUser=1 matched=1196 rowsWithHttp=1196 usersWithHttp=[1]` — queue fully populated, user filter correct |
| Answers lack matchable URLs | ❌ ruled out | 2143/2146 monitoring photo answers are full `http://…/images/…` |
| Stale JS bundle | ❌ ruled out | Dev traces present; container md5 == host |

## Root cause

The offline-photo feature is built as a chain, and correctness depends on
**every** link surviving:

```mermaid
flowchart LR
  A["media download<br/>writes file to disk"] --> B["rewrite datapoints.json<br/>http → file://"]
  B --> C["Submission list in-memory<br/>item.json carries file://"]
  C --> D["goToDetails seeds<br/>currentValues from item.json"]
  D --> E["ImageView renders<br/>uri = file://"]
  style A fill:#bfb
  style B fill:#ffb
  style C fill:#fbb
  style E fill:#fbb
```

Two links are fragile:

1. **Display never looks at the disk.** `ImageView.toImageURL` returns an
   `http://` uri unchanged — it renders the remote URL even when the file is
   already downloaded at a deterministic local path. So if link B, C, or D
   fails for any reason, the photo is lost offline **even though the file is on
   disk**.
2. **The in-memory list is seeded before the rewrite.** The photo download runs
   in Phase 3 (after the data pull) and rewrites the DB rows asynchronously. The
   Submission list that was already loaded still holds `item.json` with
   `http://`, and `goToDetails` seeds `currentValues` from that stale copy.

The download itself almost certainly succeeds (the same `http://` URL loads when
opened online, and `FileSystem.downloadAsync` uses the same HTTP stack as the
working `/api` sync) — so **the file is very likely on disk, but nothing points
the display at it.**

## The fix

### Pillar 1 — the display resolves to the on-disk file (primary correctness fix)

Make "available offline" a function of the filesystem, not of the json chain.
The download already writes to a **deterministic** path
(`documentDirectory/{images|attachments}/<shortHash>-<basename-of-url>`, the
hash disambiguating datapoints that share a photo basename). The display can
compute the same path and use the local file when it exists.

- Add one resolver at the single display chokepoint, **`ImageView`** (and
  `AttachmentView`): given a `uri`, if it is a remote media URL and the local
  file for it exists, render `file://…` instead. Async existence check feeding a
  small piece of state; render the remote URL only as the fallback.
- This **decouples display correctness from the json-rewrite timing and the
  stale in-memory list entirely.** As long as the file is downloaded, the photo
  shows offline — regardless of what `datapoints.json` or `currentValues` hold.

Reuse the existing `localUriFor(url)` logic (lift it into a shared helper, e.g.
`lib/media-path.js`, imported by both the downloader and the resolver) so the
written path and the resolved path can never drift.

### Pillar 2 — guarantee and observe the download

Keep the implicit json queue (it is correct and resumable), but make it
reliable and visible:

- **Confirm success:** read the `media: N / downloaded D / failed F` trace once
  on a real device. `downloaded > 0` with files on disk validates Pillar 1
  immediately. `failed > 0` surfaces the real per-file error (also in Sentry).
- **Keep it non-blocking:** run the media tail detached from the sync
  "completion" so it never pins the UI (see the fire-and-forget note in the
  sync-UX discussion). The OS background task already re-runs it to finish any
  remainder when the app is closed.
- The hardened `downloadMediaFile` already rejects on non-2xx and keeps the
  remote URL so a failed file retries next sync — no silent poisoning.

### Pillar 3 — media_queue table (only if Pillar 1+2 prove insufficient)

A persistent `media_queue(url PK, local_path, status, attempts, last_error,
updated_at)` buys dedup, per-URL backoff, and a progress UI. **Not needed for
correctness** once Pillar 1 lands; defer until there is a concrete need
(dedup across datapoints sharing a photo, or a visible download-progress
requirement). YAGNI until then.

## Why this ends the recurring failure

Today, a photo is offline-available only if a brittle 4-link chain holds. After
Pillar 1, a photo is offline-available **iff its file is on disk** — one
condition, checkable, owned by the downloader. The display stops caring how the
json got rewritten.

## Test plan

- **Unit:** `ImageView` renders `file://` when the local file exists for a
  remote uri, and falls back to the remote uri when it does not (mock
  `FileSystem.getInfoAsync`).
- **Unit:** shared `media-path` helper — the downloader's write path and the
  resolver's lookup path are identical for `/images/` and `/attachments/` URLs.
- **Device:** sync, force-quit, go offline, open several *never-opened-online*
  monitoring and registration datapoints → photos load. Confirm the `media:`
  trace shows `downloaded > 0`.

## Resolution (2026-12-30)

Pillars 1 + 2 shipped. Device verification confirmed the download succeeds
(`downloaded > 0`, files on disk) and never-opened-online datapoints render their
photos offline, so Pillar 1's filesystem resolver is what carries correctness.
**Pillar 3 (media_queue table) was not built** — Pillar 1 + 2 proved sufficient, so
YAGNI held. On-demand/deferred download and a visible progress bar later arrived
through the toggle in
[APP-649 offline data download control](APP-649-offline-data-download-control.md),
still without a dedicated queue table.

### Follow-up (2026-12-30): the counter now obeys the same rule

The Offline-data **counter** (`countMedia`) had kept the old json-string test — it counted an
answer as pending whenever its value was still an `http://` URL. That reintroduced the very
coupling Pillar 1 removed: a registration re-pull rewrites the answer back to the server URL
even though the file is on disk, so the screen read "N to download" with everything present.
`countMedia` now stats the deterministic local path and counts pending **iff the file is
absent** — the same single source of truth (the file on disk) that the display resolver uses.
See D-8 in [the download-control doc](APP-649-offline-data-download-control.md).
