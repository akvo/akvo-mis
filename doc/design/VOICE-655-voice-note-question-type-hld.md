# VOICE-655 (HLD) — Voice Note Question Type (High-Level Design)

**Task ID**: VOICE-655 (HLD)
**Author**: Mobile/Platform team
**Date**: 2026-12-31
**Status**: Draft
**Companion**: [VOICE-655 (LLD) — Low-Level Design](./VOICE-655-voice-note-question-type-lld.md)

---

## 1. Context & Problem Statement

```
Currently:
- Forms support 16 question types. The only file-bearing types are
  photo/image, attachment and signature. There is no way to capture speech.
- Enumerators in the field sometimes cannot type long qualitative answers,
  or the respondent's own words matter (verbatim testimony, local language).

Goal:
- Add a new question type `voice_note` that records audio on the mobile app,
  uploads it to the server, plays back in the dashboard, and round-trips
  through Sync Monitoring like any other media answer.
- Explore audio compression (reduce storage/transfer) and speech-to-text
  (Whisper) for transcripts/summaries — as follow-up phases, not MVP.
```

**Design stance (why this is small):** voice_note is a *media answer*. The
platform already has a complete media-answer path — the device stores a
`file://` URI, uploads multipart to a folder endpoint, the server stores the
returned URL string in `Answers.name`, and both Sync Monitoring download and
the dashboard relay that URL automatically. voice_note reuses that path. The
genuinely new work is the **recording UI** and the **record-time navigation
lock** on mobile; everything else is wiring a new type string into existing
dispatch points.

---

## 2. Scope

| Component | Change | Size |
|-----------|--------|------|
| Mobile app (`app/`) | New `TypeVoiceNote` field (record/pause/stop/play/reset), nav lock while recording, add `expo-audio`, wire type into upload + media-download | **Primary work** |
| Backend (`backend/`) | Add `voice_note` to the question-type enum and the answer string-branches; add/reuse a `voice_notes` upload folder | Small |
| ARF-Editor (`akvo-react-form-editor`) | Add `voice_note` to the selectable type list (1 line) | Trivial |
| ARF renderer (`akvo-react-form`) | Preview-only stub component | Trivial |
| Dashboard (`frontend/`) | Render an `<audio>` player for voice_note answers | Small |

**Platform:** **Android only.** The mobile release pipeline
(`.github/workflows/apk-release.yml`) builds a single Android APK via EAS and
pushes it to `device/apk/upload` — there is no iOS build/distribution. The
design targets Android; iOS is explicitly out of scope.

**Out of MVP (later phases):** audio transcription + AI enrichment (via the existing
OpenAI integration), waveform visualisation.

---

## 3. Architecture Overview

```mermaid
flowchart LR
    subgraph Editor["ARF-Editor (web admin)"]
      E[Form builder adds<br/>voice_note question]
    end
    subgraph Mobile["Mobile app (enumerator, offline)"]
      R[TypeVoiceNote<br/>record / pause / stop / play / reset]
      LF[(Local file<br/>documentDirectory/voice_notes)]
      SQ[(SQLite datapoints.json<br/>answer = file:// URI)]
      R --> LF --> SQ
    end
    subgraph Backend["Django backend"]
      UP[/POST upload<br/>folder=voice_notes/]
      ST[(Local disk<br/>STORAGE_PATH/voice_notes)]
      AN[(Answers.name =<br/>WEBDOMAIN/voice_notes/file)]
      UP --> ST
      UP --> AN
    end
    subgraph Web["Dashboard / Data view"]
      PL[HTML5 audio player]
    end

    E -->|form definition| Mobile
    SQ -->|multipart upload| UP
    AN -->|answer URL| PL
    AN -->|Sync Monitoring download| LF
```

**Submit path:** record → local `file://` → on sync, upload the file (multipart)
→ server returns `WEBDOMAIN/voice_notes/<name>` → that URL replaces the local
URI in the answer → `POST /sync` persists the datapoint.

**Download path (Sync Monitoring):** monitoring datapoint payload carries the
answer URL in `name`; the device's media downloader fetches the file to
`documentDirectory/voice_notes/` and rewrites the answer to the local path —
identical to how image/attachment already work.

---

## 4. Key Decisions

### D-1: Audio format / codec — **AAC in `.m4a`, mono, ~24–32 kbps**

Measured on a 30 s stereo 44.1 kHz PCM sample (**5.29 MB / 1411 kbps**) with
`ffmpeg`:

| Format (mono) | Size (30 s) | Bitrate | vs source |
|---------------|-------------|---------|-----------|
| source stereo PCM | 5165 KB | 1411 kbps | 1.0× |
| **AAC 24 kbps / 16 kHz `.m4a`** | **93 KB** | 25 kbps | **55.8×** |
| AAC 32 kbps `.m4a` | 120 KB | 33 kbps | 43.1× |
| Opus 24 kbps (VoIP) | 95 KB | 26 kbps | 54.6× |
| Opus 16 kbps (VoIP) | 64 KB | 17 kbps | 81.3× |
| MP3 32 kbps | 118 KB | 32 kbps | 43.9× |

**Decision:** record and store **AAC/`.m4a`**. Rationale:
- `expo-audio` records `.m4a`/AAC natively on Android — no server transcode
  needed, the uploaded file is already the canonical, playable form.
  (`RecordingPresets.HIGH_QUALITY` on Android = `extension '.m4a'`, `outputFormat
  'mpeg4'`, `audioEncoder 'aac'`; we override to mono + a lower bitRate — see
  VOICE-655 (LLD) §3.3.)
- AAC `.m4a` plays in **every** browser `<audio>` (Chrome/Firefox/Edge/Safari).
  Opus is ~25–30 % smaller but Safari/iOS Web historically won't play it — a
  dashboard-playback liability for a near-zero storage win at this scale
  (a 60 s note is ~180 KB; smaller than most photos the app already handles).
- Opus stays the documented fallback if a Phase-2 server transcode is added.

**Where compression happens — client-side at capture, like photos.** Exactly as
`app/src/form/fields/TypeImage.js` calls `compressImage()` to shrink a photo on
the phone *before* upload, the voice note is compressed **by the device at
record time** via the recorder's `bitRate`/encoder settings. The backend stores
the file as-is (`utils/storage.py` = copy + chmod); there is **no server-side
compression service**. See D-5 for the only place a server-side transcode would
earn its keep.

### D-1b: Recording library — **`expo-audio` (primary), with a verified fallback**

| Option | Pros | Cons |
|--------|------|------|
| **`expo-audio`** (official, SDK 53, in Expo Go) | Zero native code; works in the existing Expo Go dev flow; records `.m4a`/AAC (our format); documented `record()`, `pause()`, `stop()`, `getStatus()`, live duration via `useAudioRecorderState` | **`resume()` after `pause()` is NOT documented** — must be proven on a device |
| `react-native-nitro-sound` (successor to `react-native-audio-recorder-player`) | Explicit `pauseRecorder()` / `resumeRecorder()`; Expo SDK 50+ | Native module → **not in Expo Go**; needs a dev/EAS build for the dev loop; heavier |
| Custom native module (Android `MediaRecorder`) | Full control | Over-engineering; new native code to maintain |

**Decision:** go with **`expo-audio`**. It is the official Expo package, ships
inside Expo Go (so the team's `Expo Go + URL` dev loop keeps working), and
records our exact target format with no native code — `expo-audio` *is* the
native `MediaRecorder` call, wrapped. The one open risk was
**resume-after-pause** (O-6) — **settled: PASS.** The Phase-0 device spike (§7)
proved `record → pause → resume → stop` on a real Android device (Expo Go): a
3 s + 3 s take produced one ~6 s `.m4a` with both halves audible. The `react-native-nitro-sound` fallback is therefore **not needed**, and
we do **not** write a custom native module.

### D-2: Reuse the media-answer contract — **no new model, no DB migration**

The answer value is a **string** (`file://…` on device, `WEBDOMAIN/voice_notes/…`
on server), stored in `Answers.name`, exactly like image/attachment. No new
table, column, serializer path, or SQLite schema version bump. voice_note is
added to the existing type enums and string-branches only. *(See LLD §3–§6.)*

### D-3: Mobile-only via an `extra.mobileOnly` feature flag (default `true`)

**Decision (O-1 resolved):** each `voice_note` question carries
`extra.mobileOnly`, defaulting to `true`. The editor offers `voice_note` to form
builders; the web ARF renderer reads the flag — `mobileOnly: true` → *preview
only* (no browser capture/submit); the mobile app ignores the flag and always
records. The flag is the deliberate on-ramp for a **future webform submit**:
flipping it to `false` (once browser recording is built) enables web capture
without a schema change or a new cross-repo concept. Host `limitQuestionType`
still gates per-form availability as today.

### D-4: Record-time navigation lock — **net-new, deliberately explicit**

While a recording is active, the user must not leave the question. There is **no
existing "action-in-progress" lock** in the form. We add a single
`FormState.isRecording` flag OR-ed into the existing `disabled`/early-return
gates in `FormNavigation`, plus a hardware/header **back interception**
(`BackHandler` + navigation `beforeRemove`) — the one genuinely new mechanism.
The lock releases on stop/reset. A safety net auto-stops the recording if the
app is backgrounded. *(See LLD §7.)*

### D-5: Transcription & AI enrichment — **Phase 2, via the existing OpenAI integration**

Speech-to-text runs server-side after upload as a `django-q` task (the existing
worker pattern), writing a transcript alongside the answer. It **reuses the OpenAI
integration already in the backend** (`OPENAI_API_KEY`, the `openai` SDK, model
`gpt-4o-mini` — already powering the "Mira" chatbot and Data Onboarding): one
`client.audio.transcriptions` call, **no new model to host, no GPU**. Language is
**auto-detected** — the platform is multilingual (frontend `en`/`fr`/`es`), so the
transcript is not fixed to one locale. Because we have the full OpenAI API (not just
a bare Whisper model), the transcript also unlocks **optional LLM enrichment**
(summary, translate-to-any-language, structured extraction, tagging, PII redaction)
— a prioritised feature menu for product, not just raw text. It is **not** in MVP
because recording is valuable without it and it needs a new storage field + a
privacy decision (audio leaves our infra — ties O-5). *(Full capability menu and
integration in LLD §10; feature menu for the manager in the one-pager §4.)*

### D-6: Test fixtures — **generated, not committed binaries**

A reproducible script translates a public-domain English passage (Gutenberg
#22566) to Bahasa Indonesia and renders it to speech via `espeak -v id`, then
encodes to `.m4a`/Opus — producing a realistic 24 s Indonesian voice-note
(**87 KB m4a / 52 KB Opus**) for backend/mobile tests. We commit the **script**,
not the audio, so fixtures stay reproducible and the repo stays lean. *(LLD §9.)*

---

## 5. Non-Functional Notes

- **Storage:** ~3 KB/second of audio at AAC 24 kbps. A 60 s note ≈ 180 KB — in
  line with existing photo answers. No new storage tier needed; files land on
  local disk under `STORAGE_PATH/voice_notes/`, served by nginx (same as images).
- **Transfer:** capture-time AAC makes uploads small; the existing
  concurrency-limited uploader and 120 s timeout are sufficient.
- **Offline:** recording is fully local; upload/download follow the existing
  offline-first sync. Draft save/restore works for free (the `file://` URI lives
  in the `datapoints.json` blob).
- **Permissions:** microphone permission (new runtime permission on device).

---

## 6. Risks & Open Questions

| ID | Item |
|----|------|
| O-1 | ~~Mobile-only badge?~~ — **resolved: `extra.mobileOnly` flag, default `true`** (D-3); web is preview-only now, flag flips to `false` for a future webform submit. |
| O-2 | ~~Max recording duration / file-size cap?~~ — **decided: per-form setting** (`extra.maxDuration` in the editor, default 5 min), enforced on-device. Now an MVP item (was Phase 3). |
| O-3 | ~~iOS parity~~ — **resolved: Android only** (see §2 Platform). No iOS work. |
| O-4 | ~~`required`-able / `meta`?~~ — **decided: required = yes, meta = no** (audio can't name a datapoint). |
| O-5 | **Open (product):** retention/privacy of voice data (PII in speech) — tenant policy; out of scope here, must have a product stance before release. |
| O-6 | ~~Does `expo-audio` resume a paused recording?~~ — **resolved: PASS** (Phase-0 spike on Android/Expo Go; 3 s+3 s → ~6 s `.m4a`, both halves audible; evidence attached in Asana). Keep `expo-audio`; no fallback needed. |
| R-1 | New dependency `expo-audio` (replaces the deprecated `expo-av`) + runtime microphone permission (`RECORD_AUDIO`) + an `expo-audio` config-plugin entry. Main app-level risk (O-6 now cleared). |

---

## 7. Phasing

0. **Phase 0 — device spike (do first, ~½ day):** a throwaway Expo screen on a
   real Android device that proves `expo-audio` can **record → pause → resume →
   stop**, produces a playable `.m4a`, and reports duration. Settles O-6 and
   confirms the library before any production code. The compression + fixture
   POC is already done; this spike covers the one thing it could not — in-app
   recording on the device.
1. **MVP (this design):** record/play on mobile, nav lock, upload, dashboard
   playback, Sync Monitoring round-trip, editor + preview wiring, **per-form
   `extra.maxDuration`** (default 5 min) and a **live mic-level meter** while recording.
2. **Phase 2:** transcription via the **existing OpenAI integration** (async worker,
   no new model to host), transcript stored in a searchable table and shown in the
   dashboard; optional LLM enrichment (summary, translate-to-any-language, structured
   extraction, tagging, PII redaction) as a prioritised feature menu.
3. **Phase 3 (optional):** full rendered waveform of the clip. *(Server-side Opus
   archival transcode was dropped — the POC showed AAC ≈ Opus at 24 kbps, so it earns
   nothing. Per-form duration moved into MVP.)*

---

## 8. References

- Low-level design: [VOICE-655 (LLD)](./VOICE-655-voice-note-question-type-lld.md)
- Prior art (media answers): [APP-631](./APP-631-download-last-monitoring-submission.md),
  [APP-649 offline photo reliability](./APP-649-offline-photo-reliability.md)
- Sync monitoring branch: `feature/649-mobile-sync-monitoring`
