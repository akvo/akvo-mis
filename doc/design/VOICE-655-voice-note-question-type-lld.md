# VOICE-655 (LLD) — Voice Note Question Type (Low-Level Design)

**Task ID**: VOICE-655 (LLD)
**Author**: Mobile/Platform team
**Date**: 2026-12-31
**Status**: Draft
**Companion**: [VOICE-655 (HLD) — High-Level Design](./VOICE-655-voice-note-question-type-hld.md)

> This document lists exact file-level changes. Line numbers are at the time of
> writing (`feature/649-mobile-sync-monitoring`) — treat them as anchors, re-grep
> before editing.

---

## 1. Type/Constant Mappings

| ARF-Editor | ARF renderer | Mobile | Backend enum | DB value |
|------------|--------------|--------|--------------|----------|
| `voice_note` | `voice_note` | `voice_note` | `QuestionTypes.voice_note` | `18` |

The string `voice_note` is identical across every layer (matches the existing
`attachment`/`signature` convention). The answer value is a **string** stored in
`Answers.name` — no new column.

---

## 2. Backend — `backend/`

Storage is **local disk only** (`utils/storage.py`: `copyfile` + `chmod 0o644`
into `STORAGE_PATH`; served by nginx). No cloud client remains. voice_note adds
no new storage mechanism.

### 2.1 Question-type enum — `api/v1/v1_forms/constants.py`

```python
class QuestionTypes:
    # ...
    table = 17
    voice_note = 18          # NEW

FieldStr = {
    # ...
    QuestionTypes.voice_note: "Voice_Note",   # NEW
}
# _TYPE_STR_TO_INT / _TYPE_INT_TO_STR derive from FieldStr — no further edit.
```

### 2.2 Answer write path — `api/v1/v1_data/functions.py:67-75`

`answer_fields(question, value)` returns `(name, value, option)`. Add
`voice_note` to the branch that returns `(value, None, None)` (the string → `name`
group with image/attachment/signature/text/input/date).

### 2.3 Submission validation — `api/v1/v1_data/serializers.py:167-178`

Add `QuestionTypes.voice_note` to the "valid string required" branch so the file
URL string is accepted on submit.

### 2.4 Answer serialization — `api/v1/v1_data/models.py`

- `Answers.to_data_frame` (:268-277) — add `voice_note` to the `name` branch.
- `Answers.to_key` (:299-309) — add `voice_note` to the `name` branch. *(This is
  what the mobile monitoring payload reads — see §6.)*
- `utils/functions.py` `get_answer_value` (:35-61) — `else: return answer.name`
  already covers it; add an explicit branch only for readability.

### 2.5 Upload endpoint — `folder="voice_notes"`

The mobile attachments uploader `UploadAttachmentsView`
(`api/v1/v1_mobile/views.py:368-461`) **already accepts** `wav, mp3, ogg, flac,
aac, wma, m4a, opus, webm` and returns `{"file": f"{WEBDOMAIN}/attachments/<name>"}`
via `handle_upload(request, folder)` (`api/v1/v1_files/functions.py:17`).

**Decision D-7:** add a dedicated endpoint so files live under
`storage/voice_notes/` (keeps media types tidy for retention/transcription),
rather than mixing audio into `attachments/`.

```python
# api/v1/v1_mobile/views.py  (mirror UploadAttachmentsView)
class UploadVoiceNotesView(APIView):
    allowed_file_types = {"m4a": "audio/mp4", "aac": "...", "opus": "...",
                          "mp3": "...", "wav": "...", "ogg": "..."}
    def post(self, request):
        filename = handle_upload(request, folder="voice_notes")
        return Response({"file": f"{WEBDOMAIN}/voice_notes/{filename}"}, status=200)
```

Register the route (follow the attachments URL registration). Returned value is a
**full URL** — the device stores it as the answer and later re-fetches it.

### 2.6 What needs NO backend change

- **Sync Monitoring download** (`get_monitoring_datapoint_download_list`,
  `views.py:936`; `MobileMonitoringDataPointSerializer.get_answers`,
  `serializers.py:60-93`) relays `answer.to_key`/`.name` — once §2.4 is done the
  URL flows automatically.
- **Dashboard/web data** (`serializers.py` `get_value` → `get_answer_value`)
  returns `answer.name` (the URL) — automatic.

---

## 3. Mobile app — `app/` (primary work)

### 3.1 New dependency — `expo-audio`

Add **`expo-audio`** (`expo-av` is deprecated in SDK 53; `expo-audio` ships in
Expo Go, so the `Expo Go + URL` dev loop keeps working). Target platform is
**Android only** (release pipeline builds an APK via EAS — `apk-release.yml`).

`app.json` — add the config plugin (next to the existing plugins list):

```jsonc
["expo-audio", { "microphonePermission": "Allow Akvo AIMS to record voice notes." }]
// recordAudioAndroid defaults true → adds the RECORD_AUDIO permission on Android.
```

MIME: add `m4a: 'audio/mp4'` to `app/src/lib/mime_types.js` — currently absent;
needed by the uploader (§3.5) and the preview player.

**Recorder options — compression happens at capture, on the client (not the
backend).** The device records straight to compressed AAC `.m4a`; there is **no
raw/WAV intermediate** and **no server-side transcode** in MVP. These exact
options were proven by the Phase-0 device spike:

```js
import { RecordingPresets } from 'expo-audio';

const VOICE_OPTS = {
  ...RecordingPresets.HIGH_QUALITY, // sane defaults for any field left unset
  extension: '.m4a',
  sampleRate: 16000,        // speech
  numberOfChannels: 1,      // mono — halves size vs the stereo preset
  bitRate: 24000,           // ~24 kbps AAC ≈ 3 KB/s  (POC: 30 s → ~93 KB, 180 KB/min)
  android: { outputFormat: 'mpeg4', audioEncoder: 'aac' },
};
```

This is the audio analogue of `TypeImage.js` calling `compressImage()` before
upload — the device produces the small file; the backend stores it **unchanged**
(see §2, no transcode). Server-side Opus archival transcode is **dropped** — at
24 kbps the POC showed AAC (93 KB) ≈ Opus (95 KB), and AAC plays natively in every
dashboard browser, so it earns nothing. A **per-form max duration** (`extra.maxDuration`)
**is** in MVP (§3.3, §4). **Capture flow in §13.2.**

Enable metering so the recorder can drive a live level meter (§3.3):
`isMeteringEnabled: true` in `VOICE_OPTS`; read the level from `useAudioRecorderState`.

**Pause/resume (O-6 — resolved: PASS):** `expo-audio` documents `record()`,
`pause()`, `stop()`, `getStatus()` but no explicit `resume()`. The Phase-0 spike
(VOICE-655 (HLD) §7) confirmed that calling **`record()` after `pause()` continues the
same file** on Android/Expo Go (3 s + 3 s → one ~6 s `.m4a`, both halves
audible). So **Resume = `recorder.record()`** after a pause; no `react-native-nitro-sound`
fallback and no dev/EAS build needed.

### 3.2 Register the type — three edits

1. `app/src/lib/constants.js:35-49` — `QUESTION_TYPES.voice_note = 'voice_note'`.
2. `app/src/form/fields/index.js` — `export { default as TypeVoiceNote } from './TypeVoiceNote';`
3. `app/src/form/components/QuestionField.js:78` switch — add
   `case QUESTION_TYPES.voice_note:` rendering `<TypeVoiceNote {...} />`
   (model on `case QUESTION_TYPES.attachment:` at :165-172). Props:
   `{ keyform, onChange, value, ...questionField }`.

### 3.3 New component — `app/src/form/fields/TypeVoiceNote.js`

**Value contract (same as image/attachment):** value is a **string** `file://`
URI, or `null`. `onChange(id, uri)` on stop; `onChange(id, null)` on reset.
Persist via the shared `persistImage(uri, 'voice_notes')`
(`app/src/lib/image-compressor.js:88`) → moves the recording into
`documentDirectory/voice_notes/`.

**UI states & controls (from requirements):**

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Recording: Record
    Recording --> Paused: Pause
    Paused --> Recording: Resume
    Recording --> Saved: Stop  (persist file:// → onChange)
    Paused --> Saved: Stop
    Saved --> Playing: Play
    Playing --> Saved: ends / stop
    Saved --> Idle: Reset  (delete file → onChange null)
    Recording --> Idle: Reset (discard)
    Paused --> Idle: Reset (discard)
```

Buttons: **Record, Pause/Resume, Stop, Play, Reset**. Recorder uses `VOICE_OPTS`
(§3.1) → mono AAC `.m4a`. Read live duration / `isRecording` via
`useAudioRecorderState(recorder)`. Playback uses `expo-audio`'s player
(`useAudioPlayer`) in-app — **not** `Linking.openURL` (attachments use `Linking`,
but the requirement needs in-form Play/Pause, which leaving the app can't do; see
D-8). Resume is `recorder.record()` after `pause()` (O-6 confirmed, §3.1).

**Nav lock coupling:** on entering Recording/Paused set `FormState.isRecording =
true`; clear it on Stop/Reset and on unmount. (See §7.)

**Max duration (per-form, MVP):** read `question.extra.maxDuration` (seconds,
default 300). Auto-stop when `useAudioRecorderState().durationMillis >= maxDuration *
1000` and show "Maximum length reached". Resolves O-2 as a form-builder setting, not a
global constant.

**Live level meter (MVP):** with `isMeteringEnabled` on (§3.1), render a small bar
from `useAudioRecorderState().metering` while recording — a real amplitude cue. This is
the cheap part of "waveform"; the **full rendered waveform of the saved clip stays
Phase 3** (needs PCM decode on-device).

### 3.4 Local persistence — no change

Answers are one JSON blob in `datapoints.datapoints.json`
(`app/src/database/crud/crud-datapoints.js`); the `file://` string lives in that
blob like any media answer. **No SQLite migration** (`DATABASE_VERSION` stays 16).
Draft save/restore works for free.

### 3.5 Upload (submit side) — `app/src/lib/background-task.js`

`handleOnUploadFiles(data, apiURL, questionTypes)` (:157) already uploads answers
whose type ∈ `questionTypes` and whose value `startsWith('file://')`, builds the
multipart `file` part using the MIME map, and replaces the local URI with the
server `file` field (:408). In `processBatch` (:300) it is called once per media
type (:320 images, :322 attachments). **Add a third call:**

```js
await handleOnUploadFiles(data, '/voice-notes', [QUESTION_TYPES.voice_note]);
```

The guard at :366-377 already keeps a datapoint pending if any answer is still a
`file://` after upload — correct for voice_note with no change. **Order: images →
attachments → voice notes, then `/sync` per datapoint (§13.3); error paths §13.4.**

### 3.6 Download on sync — registration AND monitoring (one shared path)

Per **APP-631** (full "naked" monitoring sync) and **APP-649** (offline media
download control), media download is a **single, datapoint-agnostic stage**, so
voice_note needs the **same one extension** for both registration and monitoring
— there is no separate registration vs monitoring download code for media.

**How answers arrive (both kinds carry the URL, no per-kind change):**
- **Monitoring:** Stage A `syncMonitoringDatapoints` pulls the paginated list;
  answers are serialized by `Answer.to_key` (media = server URL) — voice_note is
  covered once §2.4 adds it to the `to_key` string-branch.
- **Registration:** the pre-existing download (`get_datapoint_download_list` →
  `{uuid}.json` via `save_to_file`; device `downloadDatapointsJson`) already
  serializes media answers as URLs — voice_note rides along as another URL in
  `name`. No registration-specific change.

**How files download (shared Stage B):** `downloadDatapointMedia`
(`app/src/lib/sync-monitoring.js`) selects **any** downloaded row via
`selectDownloadedRemoteMedia` (`crud-datapoints.js:457`, `json LIKE '%http%'`) —
registration and monitoring alike — and fetches every value matched by
`isRemoteMedia(v)`. The **only** change is `app/src/lib/media-path.js`:

- Add `/voice_notes/` to `MEDIA_PATHS` (:15).
- Teach `localSubDir()` to return `voice_notes`.

Then voice files download to `documentDirectory/voice_notes/` and the answer is
rewritten to the local path — identical to image/attachment, for both datapoint
kinds. **Flow + the public-URL privacy question in §13.5 / D-9.**

**Inherits APP-649 download control for free:** Stage B is already gated by
`media-gate.js` `autoMediaDownloadAllowed` (the `downloadMediaOnSync` toggle,
default-ON via `settings?.downloadMediaOnSync !== 0`, plus the Sync Wi-Fi gate),
and the manual "Download now" bypasses only the toggle. voice_note obeys both
automatically. **One small follow-up:** include voice notes in `countMedia`
(bottom of `sync-monitoring.js`) so the Offline-data screen's pending/missing
tally counts them — this just works once `/voice_notes/` is in `MEDIA_PATHS`,
but confirm the counter query isn't hard-scoped to `images`/`attachments`.

---

## 4. ARF-Editor — `akvo-react-form-editor`

**One functional edit:** `src/lib/store.js:18-35` — add
`voice_note: 'voice_note',` to the `questionType` map. The type dropdown
auto-generates from `Object.keys(questionType)` (`QuestionSetting.jsx:144-152`),
labelling it "voice note".

**Per-form max duration (MVP):** a `SettingVoiceNote.jsx` under
`src/components/question-type/`, exported in that folder's `index.js`, imported and
conditionally rendered at `QuestionSetting.jsx:23-35` and `:548-565` (mirror
`SettingAttachment.jsx`). One numeric field → `extra.maxDuration` (seconds, default
300). The mobile recorder reads it to auto-stop (§3.3); resolves O-2 per form.

**Mobile-only flag (VOICE-655 (HLD) D-3):** a `voice_note` question defaults
`extra.mobileOnly: true`. Seed it where the editor already seeds per-type `extra`
defaults for a new question (mirror how an existing type pre-fills `extra`); if
there is no such hook, the renderer/mobile both treat a missing flag as `true`,
so the default is safe either way. Builders can later set it `false` (future
webform submit). Host `limitQuestionType` still gates per-form availability.

---

## 5. ARF renderer — `akvo-react-form` (preview only)

Unknown types already fall back to `TypeInput` (`QuestionFields.jsx:197-206`), so
nothing *breaks* without changes. For a proper preview:

1. `src/fields/TypeVoiceNote.jsx` — read `extra.mobileOnly` (default `true` when
   absent). While `true`, a disabled/read-only stub (model on
   `TypeAttachment.jsx`): render a "Voice note (mobile only)" placeholder with a
   disabled record button. `false` is the future on-ramp for real browser capture
   (not built in this scope).
2. `src/fields/index.js` — `export { default as TypeVoiceNote } ...`.
3. `src/components/QuestionFields.jsx` — import it and add
   `case 'voice_note': return <TypeVoiceNote .../>` to the switch (:32-207).

---

## 6. Dashboard / Web data view — `frontend/`

Web serializers already expose the answer as the stored URL. Where image/
attachment answers are rendered in the data-point detail / dashboard, add a
branch: if the question type is `voice_note`, render

```jsx
<audio controls preload="none" src={value} />
```

`.m4a`/AAC plays in all target browsers (VOICE-655 (HLD) D-1). No new endpoint.

---

## 7. Navigation lock (net-new) — `app/src/form/`

| Location | Change |
|----------|--------|
| `FormState` store | Add `isRecording: false`. Set/clear from `TypeVoiceNote`. |
| `FormNavigation.js` | OR `FormState.isRecording` into the `disabled=` props on the group-jump FAB, Back, Next/Submit buttons (:191,:207,…) and into the early-`return` guards in `handleBack` (:118) and `handleNext` (:131). |
| Screen (`FormPage.js`) — hardware/bottom-bar back | **Extend the existing** `BackHandler` listener (`:501-511`): prepend `if (isRecording) { ToastAndroid.show('Finish/discard the recording first'); return true; }`. No new listener. |
| Screen (`FormPage.js`) — header back arrow | Guard the existing `handleOnPressArrowBackButton` (`:318`): early-return + toast while `isRecording`. |
| App background | Auto-stop recording on `AppState` → background (safety), which clears the lock and persists the file. |

Existing `showQuestionGroupList`/`submitting` flags are the pattern to copy for
the button-disable wiring. Full flow in **§13.1**.

---

## 8. API Contract

**How a voice note travels (data form):** the device uploads an **already-compressed
AAC `.m4a` binary** as `multipart/form-data` — **not** raw PCM, **not** base64,
**not** a JSON object (same shape as a photo/attachment). The server writes the
bytes to **disk** (`STORAGE_PATH/voice_notes/<name>`, nginx-served) and returns a
**URL string**. The **submission** then stores only that URL string in
`Answers.name`. **No audio BLOB in the database; no new column.**

**Three distinct APIs — do not conflate upload, submit, and download:**

| # | Method · URL | Direction | Carries | Response / effect | Change |
|---|---|---|---|---|---|
| A | POST `/api/v1/device/voice-notes` | sync **upload** | the `.m4a` **file** (multipart `file=<audio>`) | `200 {"file":"<WEBDOMAIN>/voice_notes/<name>"}` | **NEW** (§2.5) |
| B | POST `/api/v1/device/sync` | sync **upload** | answer value = **URL string** from A | datapoint saved; `Answers.name` = URL | existing — validation accepts voice_note (§2.3) |
| C | GET registration `…/datapoint-download-list` · monitoring `…/monitoring-datapoint-list/<form_id>` | sync **download** | — | answer value = same URL; device re-fetches the file (§3.6) | existing — no change once §2.4 lands |

Upload (A) ships bytes; submit (B) ships the URL only; download (C) returns the URL
for the device to fetch. A, B, C are separate round-trips. *(Exact route prefix
follows the attachments endpoint registration, `v1_mobile/views.py`.)*

---

## 9. Testing Strategy & Fixtures

| Layer | Tests |
|-------|-------|
| **Phase-0 device spike** (manual — ✅ **DONE, O-6 PASS**) | A throwaway Expo screen on a real Android device via Expo Go: record → **pause → resume** → stop produced one playable ~6 s `.m4a` with both halves audible → **keep `expo-audio`**, no fallback. Evidence attached in Asana. |
| Backend | voice_note accepted on submit (string → `Answers.name`); upload endpoint returns a `voice_notes/` URL; monitoring payload includes the URL; `to_data_frame`/`to_key` emit it. Patch `utils.storage.STORAGE_PATH` to a tmp dir (per existing media tests). |
| Mobile | `TypeVoiceNote` state machine (record→stop→value set; reset→null); `isRecording` toggles nav lock; `media-path` recognises `/voice_notes/` URLs; upload includes voice_note. |
| Editor/renderer | `voice_note` appears in the type dropdown; renderer preview renders the stub, not a text input. |

### POC fixture generator

Fixtures are **generated, not committed as binaries** — a reproducible shell
script (kept with the implementation, requires `ffmpeg` + `espeak`). Part 1 is
the compression benchmark (VOICE-655 (HLD) D-1 numbers). Part 2 builds a Bahasa
Indonesia voice-note fixture: a public-domain English passage (Gutenberg #22566,
Ch. 1) translated to Indonesian, rendered with `espeak -v id`, encoded to
`.m4a`/Opus — a 24 s clip, **87 KB m4a / 52 KB Opus**. Tests that need a real
audio file generate it on the fly (or a CI step runs the script into a tmp dir).

---

## 10. Phase 2 sketch — Transcription & AI enrichment (not MVP)

**Reuse the OpenAI integration already in the platform** — `OPENAI_API_KEY` +
`OPENAI_ASSISTANT_ID`/`OPENAI_VECTOR_STORE_ID` are configured, the official
`openai` SDK is already a dependency (`from openai import OpenAI`, used by the
chatbot "Mira" in `v1_chatbot/views.py` and Data Onboarding in
`dashboard_builder_views.py`), and a chat model is set
(`DATA_ONBOARDING_OPENAI_MODEL`, default `gpt-4o-mini`). So transcription needs
**no new model to host, no GPU, no 1–5 GB worker image** — it is one more call on
the client we already build.

After upload, enqueue a `django-q` task that calls the **OpenAI Audio API** on the
stored file and writes a transcript:

```python
client = OpenAI(api_key=settings.OPENAI_API_KEY)   # same pattern as v1_chatbot
tx = client.audio.transcriptions.create(
    model="whisper-1",            # or "gpt-4o-transcribe" for higher accuracy
    file=open(local_path, "rb"),  # the .m4a the device uploaded (§2.5)
)                                 # language auto-detected; no language= passed
```

**Language is auto-detected, not hardcoded** — the platform is multilingual
(frontend i18n ships `en`/`fr`/`es`, mobile has its own `ui-text`; Indonesian is
not a built-in locale), so a fixed `language="id"` would be wrong. The API detects
the spoken language per clip; a per-form or per-tenant override is a later
enhancement. **Storage for search (the "searchable" UAC):** the voice_note answer's
`name` holds the file URL; the transcript needs its own home. A dedicated **side
table** is recommended over overloading `Answers.options`:

- **`VoiceTranscript`** — `answer_id` FK (one-to-one), `text`, `language`, `created`,
  and a Postgres **`SearchVectorField`** maintained from `text`, with a **`GinIndex`**.
  Query via `django.contrib.postgres.search` (`SearchQuery`/`SearchRank`) exposed as a
  dashboard filter/endpoint. This is what makes search real (indexed, ranked) and keeps
  a long transcript out of the hot `Answers` row.
- Storing in `Answers.options` (JSON) also persists it, but "search" would then mean
  `icontains`/JSON scans — no index, no ranking, slow at scale. Acceptable only for a
  throwaway spike, **not** for the searchable requirement.

The dashboard reads the transcript from this table and renders it next to the player.
The §9 fixture (one Indonesian clip) is a transcription **test input only**, not the
product's language. Hook idempotency applies (re-delivered django-q tasks must not
double-transcribe — claim status + cap attempts, per existing worker guidance).
**Where it sits in the flow: §13.6.**

### 10.1 Capability menu — STT plus what GPT unlocks

Because we have the **full OpenAI API** (not just a bare Whisper model), Phase 2 is a
**menu**, not a single feature. Two layers, both on the client we already build:

**Layer A — Audio/STT endpoints** (`client.audio.*`, model `whisper-1` or
`gpt-4o-transcribe`):
- **Transcription** — speech → text in the **same spoken language** (~99 languages). Core job.
- **Language identification** — auto-detects the spoken language (what §10 relies on).
- **Translation → English** — the `/translations` endpoint renders any supported
  language's speech as **English text** (English target only at this layer).
- **Timestamps** — segment-level; word-level on the `gpt-4o-transcribe`/`verbose_json`
  path. Enables captions, **seek-to-word**, transcript highlighting during playback.
- **Punctuation & capitalization**, reasonable noise/accent robustness.

**Layer B — LLM enrichment on the transcript** (`client.chat.completions`, our
existing `gpt-4o-mini`): the transcript text is just a prompt input, so each of these
is one extra cheap call — **this is where the "summary and other advanced info" ask
lives**:
- **Summary / TL;DR** — 1–2 sentence gist per note for fast review.
- **Translation to _any_ language** — e.g. local field language → the reviewer's
  language. **Beyond bare Whisper**, which only translates to English.
- **Structured extraction** — pull named values from the spoken answer (numbers, dates,
  names, yes/no) and **suggest form-field values** — turns a voice note into structured data.
- **Classification / tagging** — topic, sentiment, complaint-vs-feedback, quality flags
  (empty/noise/off-topic detection).
- **Keyword / entity extraction** for filtering and analytics.
- **PII redaction** — mask personal names in the **stored transcript** (mitigates the
  §5.1 / D-9 privacy concern for the text, though raw audio still transits — see §10.2).

**NOT available this way (out of scope):**
- **Speaker diarization** ("who said what") — needs a specialised model; not needed
  (one respondent per note).
- **Real-time streaming transcription** — batch per clip is sufficient here.

**Realistic Phase-2 pipeline:** transcript (Layer A) → *optional* summary /
translate / extract / classify (Layer B). Each is its own sub-task; **VOICE-05's MVP is
the transcript only** — the rest are a prioritised backlog (see one-pager §4 feature menu).

### 10.2 Where it runs, how it integrates, who accesses it

It runs **server-side in the backend worker tier only** — never on the device, never
in the frontend, never inside the Django request/response cycle. The worker makes an
**HTTPS call to OpenAI** (the integration we already ship) instead of loading a local
model, so the worker stays light.

```mermaid
flowchart LR
    DEV[Mobile device] -->|POST /sync + uploaded .m4a| API[Django API]
    API -->|save answer URL| DB[(PostgreSQL + storage/voice_notes)]
    API -->|async_task enqueue| Q[django-q queue]
    Q --> WRK[Worker: akvo-mis-worker]
    WRK -->|read file from storage| DB
    WRK -->|openai SDK: audio.transcriptions + chat.completions| OAI[OpenAI API]
    OAI --> WRK
    WRK -->|write transcript + enrichment| DB
    DASH[Web dashboard / export] -->|read transcript| DB
```

**Integration point (exact):**
- **Trigger:** right after `sync_pending_form_data` saves a submission that contains a
  voice_note answer (`v1_mobile/views.py` — the same spot that already fires
  `async_task("utils.matomo.track_submission_task", …)`). Enqueue
  `async_task("utils.transcribe.transcribe_voice_note", answer_id=…)`. Do **not** run
  it inline in the request — submission must return immediately (UAC: never blocked).
- **Executor:** the **django-q worker** (`akvo-mis-worker`, `./run_worker.sh`) picks up
  the task and calls OpenAI via the **existing `OpenAI(api_key=settings.OPENAI_API_KEY)`
  client pattern** from `v1_chatbot/views.py`.
- **Input:** the worker reads the audio from local storage
  (`STORAGE_PATH/voice_notes/<name>` — the file the device uploaded, §2.5).
- **Output:** writes the transcript (and any Layer-B enrichment) to the DB, keyed by
  answer id.

**Who accesses it:**
- **Only the worker** calls OpenAI. **End users / devices never call it.**
- The **web dashboard** and **data export** read the **stored transcript from the DB**
  — not from OpenAI. The **mobile app does not receive transcripts** in this scope
  (could be synced down later as another string field; out of VOICE-05).

**Infra decision — now mostly settled by the existing integration:**
- **Primary (recommended): OpenAI API, key already configured.** Near-zero infra — no
  model host, no GPU, no heavy worker image; the `openai` SDK and settings are already
  in the backend. Cost is **per minute** (~$0.006/min for `whisper-1`); our clips are
  ~180 KB/min, so it is pennies per note.
- **Trade-off — privacy (ties O-5 / D-9):** audio **leaves our infra** to OpenAI. By
  OpenAI's API policy, request data is **not used to train models** and is retained
  **≤30 days** for abuse monitoring (zero-retention available for eligible accounts) —
  **verify the current policy before release.** Layer-B PII redaction can scrub names
  from the stored text, but the **raw audio still transits**.
- **Fallback if a tenant forbids audio leaving our infra:** self-hosted
  `faster-whisper` in a **dedicated** worker (model ~1–5 GB RAM, optional GPU) — no
  per-minute cost, PII stays on-prem, but real infra to run. Same task interface, swap
  the executor.

---

## 11. Compatibility & Migration

- **Backward compatible:** new enum value; existing forms/answers untouched.
- **SQLite:** no schema change (value in JSON blob) — `DATABASE_VERSION` unchanged.
- **Mobile version detection:** older app builds that don't know `voice_note`
  fall back to `TypeInput` (renderer) / skip rendering — forms using it should be
  gated to app versions that support recording (host `limitQuestionType` + a
  min-version note on the form).
- **Seeders/CLI:** a form seeded with a `voice_note` question needs the enum
  present; no other seeder change.

---

## 12. Decision Log (local)

### D-7: Dedicated `voice_notes` upload folder vs reuse `attachments`
**Decision:** dedicated `voice_notes/` folder + endpoint.
**Rationale:** the mobile attachments endpoint already accepts audio, but keeping
audio in its own folder matches the sample path, eases retention/privacy policy
and future transcription (scan one folder), and keeps the dashboard's type-based
player wiring clean. Cost is one small endpoint + one `MEDIA_PATHS` entry.
**Impact:** §2.5, §3.5, §3.6.

### D-8: In-app player vs `Linking.openURL`
**Decision:** in-app `expo-audio` player in `TypeVoiceNote`.
**Rationale:** requirement calls for Play/Pause of the recording inside the form;
`Linking` (as attachments use) leaves the app and can't pause. Minor extra UI.
**Impact:** §3.3.

### D-9: Serving of voice files — **OPEN, needs a product decision (ties O-5)**
Today all mobile media (images, attachments) is served by **nginx as a public,
unauthenticated URL** under `STORAGE_PATH/<folder>/<name>` — the only protection
is the unguessable filename (security by obscurity). Voice notes carry **speech
PII**, and the ask ("bukan konsumsi publik") suggests public-by-URL is not
acceptable here. Options (§13.5 shows the current flow):
- **(a) Keep parity with images** — public URL. Lazy, zero backend work, but the
  audio is reachable by anyone with the link.
- **(b) Auth-gate `/voice_notes/`** — serve via an authenticated Django view
  (token-checked) or short-lived signed URLs instead of static nginx. More work,
  diverges from the image/attachment path, and the device downloader must send
  its token on the Stage-B GET.

**Not decided here.** Pending O-5. See §13.5. *(Impact if (b): §2.5, §3.6, §8.)*

---

## 13. Sequence Diagrams (flows)

### 13.1 Recording & navigation lock (mobile)

Who blocks what: `FormState.isRecording` is OR-ed into `FormNavigation`'s
button `disabled`/guards, and read by the **existing** back handlers in
`FormPage.js` (the hardware/bottom-bar back at `:501-511` and the header-arrow
back `handleOnPressArrowBackButton` at `:318`). No new listener is added — the
guard is prepended to what is already there.

```mermaid
sequenceDiagram
    actor U as Enumerator
    participant VN as TypeVoiceNote
    participant FS as FormState.isRecording
    participant NAV as FormNavigation
    participant FP as FormPage (back handlers)

    U->>VN: Tap Record
    VN->>FS: set true
    Note over NAV: Next / Back / group-jump FAB<br/>disabled = (existing || isRecording)
    U->>NAV: Tap Next / Back / jump to group
    NAV-->>U: no-op (disabled + early-return guard)
    U->>FP: Hardware back (bottom bar)
    FP->>FS: read
    FS-->>FP: true
    FP-->>U: return true (block) + toast "Finish/discard recording first"
    U->>FP: Header back arrow
    FP->>FS: read
    FS-->>FP: true
    FP-->>U: blocked + toast
    U->>VN: Stop / Reset (or app backgrounded → auto-stop)
    VN->>FS: set false
    Note over NAV,FP: navigation unlocked
```

### 13.2 Compression at capture (client-side)

The device never holds raw PCM/WAV; `expo-audio` hands `VOICE_OPTS` to Android's
`MediaRecorder`, which encodes to AAC live. The backend stores the file byte-for-byte.

```mermaid
sequenceDiagram
    participant VN as TypeVoiceNote
    participant R as expo-audio recorder
    participant MR as Android MediaRecorder
    participant F as expo-file-system

    VN->>R: prepareToRecordAsync(VOICE_OPTS)
    Note right of R: AAC · mono · 16 kHz · 24 kbps · .m4a
    VN->>R: record()
    R->>MR: encode to AAC on the fly (no PCM/WAV kept)
    VN->>R: stop()
    R->>F: file://…/xxx.m4a  (~3 KB/s, 180 KB/min)
    Note over VN,F: already compressed — no server transcode
```

### 13.3 Upload order on submit (image → attachment → voice note)

In `processBatch` (per batch of 20 datapoints), `handleOnUploadFiles` runs once
per media type **in order: images, attachments, then voice notes (new 3rd call)**.
Each call is concurrency-limited to 3 and chunked. Only after every file is
replaced by its server URL is the datapoint `POST /sync`-ed.

```mermaid
sequenceDiagram
    participant PB as processBatch
    participant API as backend

    PB->>API: handleOnUploadFiles(/images, [image])
    API-->>PB: image URLs
    PB->>API: handleOnUploadFiles(/attachments, [attachment])
    API-->>PB: attachment URLs
    PB->>API: handleOnUploadFiles(/voice-notes, [voice_note])  
    API-->>PB: voice_note URLs
    Note over PB: all file:// in answers → server URLs
    loop each datapoint in batch
        PB->>API: POST /sync (answers w/ URLs)
        API-->>PB: 200
        PB->>PB: markSynced + delete local media
    end
```

### 13.4 Error handling on submit

A voice-note upload failure keeps the **whole datapoint** pending (not a partial
submit); the `file://` guard then refuses to `/sync` it. Batch recursion stops on
any failure, so retries (timer / manual / background) pick it up later.

```mermaid
flowchart TD
    A[Datapoint in batch] --> B{local audio file exists?}
    B -- no --> S["skip — counts.skipped++<br/>row stays pending, badged 'File missing'"]
    B -- yes --> C[upload image + attachment + voice-note]
    C --> D{all uploads ok?}
    D -- no --> P1["saveAsPending — counts.failed++<br/>transient retry"]
    D -- yes --> E{any file:// left in answers?}
    E -- yes --> P2["saveAsPending + Sentry<br/>never send file:// to server"]
    E -- no --> F[POST /sync]
    F --> G{response}
    G -- 200 --> OK[markSynced + delete local files]
    G -- 4xx --> R["saveAsDraft — counts.rejected++<br/>enumerator fixes & resubmits"]
    G -- 5xx / timeout / none --> P3[saveAsPending — transient retry]
```

### 13.5 Download on sync (+ the public-URL question, D-9)

Answers already carry the voice URL (reg + monitoring alike). The shared Stage-B
downloader fetches it, gated by APP-649. **Today the GET hits a public nginx URL
with no auth** — the open privacy decision (D-9).

```mermaid
sequenceDiagram
    participant DEV as Device sync
    participant API as backend (list)
    participant GATE as media-gate (APP-649)
    participant SRV as media server
    participant F as documentDirectory/voice_notes

    DEV->>API: Stage A: pull list (registration + monitoring)
    API-->>DEV: answers, voice_note = WEBDOMAIN/voice_notes/&lt;name&gt;
    DEV->>GATE: autoMediaDownloadAllowed? (toggle + Wi-Fi)
    GATE-->>DEV: yes
    rect rgb(255,244,229)
    Note over DEV,SRV: D-9 OPEN: today public nginx (no auth);<br/>option (b) = token-checked view / signed URL
    DEV->>SRV: Stage B: GET voice_notes/&lt;name&gt;
    end
    SRV-->>F: audio bytes → local file
    DEV->>DEV: rewrite answer to local path
```

### 13.6 Transcription position (Phase 2, OpenAI)

Transcription is **not on the device and not inline in `/sync`** — it is an async
`django-q` task enqueued **after** the datapoint is stored, so the OpenAI round-trip
never blocks submission. The dashboard reads the transcript when ready.

```mermaid
sequenceDiagram
    participant DEV as Device
    participant API as POST /sync
    participant DB as Answers
    participant Q as django-q worker
    participant O as OpenAI API (existing key)
    participant DASH as Dashboard

    DEV->>API: submit (voice_note URL)
    API->>DB: store answer.name = URL
    API->>Q: enqueue transcribe(answer_id)  
    Note over Q: idempotent — claim status, cap attempts
    Q->>O: audio.transcriptions (whisper-1, auto-detect language)
    O-->>Q: transcript text
    opt Layer-B enrichment
        Q->>O: chat.completions (gpt-4o-mini): summary / translate / extract
        O-->>Q: enrichment
    end
    Q->>DB: write transcript (VoiceTranscript + full-text index)
    DASH->>DB: read answer + transcript
    DASH-->>DASH: render <audio> + transcript
```

### 13.7 Transcript search (Phase 2)

How "searchable" actually works: the dashboard sends a query to a backend search
endpoint, which runs a Postgres full-text match against the indexed `VoiceTranscript`
rows and returns ranked hits. Whisper is **not** in this path — it only populated the
text earlier (§13.6).

```mermaid
sequenceDiagram
    actor U as Reviewer
    participant DASH as Dashboard
    participant API as Search endpoint
    participant VT as VoiceTranscript (GIN full-text)
    participant DP as Datapoint detail

    U->>DASH: type search term
    DASH->>API: GET ?q=term (scoped to tenant/form access)
    API->>VT: SearchQuery over SearchVector (ranked)
    VT-->>API: matching answer_ids + snippets (SearchRank)
    API-->>DASH: results (datapoint, snippet)
    U->>DASH: open a result
    DASH->>DP: show <audio> + highlighted transcript
```
