# Feature Design Document

## Feature: Show Last Reported Value for a Question (mobile monitoring forms)

**Task ID**: APP-606
**Author**: Mobile developer
**Date**: 2026-12-01
**Status**: Implemented

---

## 1. Context & Problem Statement

```
Currently:
- When an enumerator opens a monitoring form (a re-visit on an existing
  registration/datapoint), the fields render empty (or prefilled only where the
  form definition prefills). The enumerator has no in-form reference to what was
  reported in the previous round.
- To sanity-check a large change (e.g. "Number of students" jumping 40 -> 400),
  the enumerator must leave the form and look up the prior submission manually,
  which is slow and often skipped offline.
- The device already stores previous submissions for the same plot in SQLite
  (datapoints.json, keyed by question id), but nothing surfaces them beside the
  live field.

Goal:
- Below each supported question, show a read-only hint "Last reported value: xx"
  sourced from the single most-recent completed submission for the same plot and
  the same monitoring form, resolved once when the form opens, fully offline.
- The hint is advisory only: it never touches the current answer, prefill or
  validation. If it cannot be resolved, the form behaves exactly as today.
```

**User story**: As an enumerator filling a monitoring form, I see each question's last reported value so I can catch large changes before I submit.

### Where each element lives today

| Element | Location | Today |
|---|---|---|
| Form open / mount reads | `app/src/pages/FormPage.js` (`fetchSavedSubmission`, parent-name & overlap effects) | On-mount `useSQLiteContext()` reads already run here |
| Per-question render slot | `app/src/form/components/QuestionField.js` (`renderField()` switch + wrapper `View`) | Renders the field, then a validation-error `Text`; no helper slot below |
| Live answers / validation state | `app/src/store/forms.js` `FormState` (`currentValues`, `feedback`, `prefill`, `prevAdmAnswer`) | Keyed by question id; prefill is merged into `currentValues` |
| Answer storage | `app/src/database/crud/crud-datapoints.js` (`datapoints.json`, `parseAnswers`) | Stringified JSON keyed by question id |
| Family / previous lookups | `crud-datapoints.js` (`getByUUID`, `selectDataPointsByFormAndSubmitted`, `getMonitoringStats`) | Key on `uuid` + **local** `form`; none selects "previous completed, ordered by true submission time, user-scoped, across versions" |
| Option label / translation | `app/src/form/lib/index.js` `transformForm`, `app/src/lib/i18n/index.js` | Resolves option labels in `FormState.lang` |

---

## 2. Requirements

### User Acceptance Criteria
- [ ] Below a supported question (e.g. "Number of students"), show `Last reported value: xx`, read-only.
- [ ] The hint appears both when starting a **new** monitoring form and when **reopening a saved draft**. Works fully offline.
- [ ] `0` is a valid previous value and is shown (distinguish `0`/`""` from missing — only `null`/`undefined`/absent-key hides the hint).
- [ ] The hint is hidden when there is no previous answer for that question, or the value cannot be shown for that question type (see D-5).
- [ ] The previous value is read-only. The enumerator enters and submits the new answer exactly as today.
- [ ] If the local read fails for any reason, the form still works and shows no hints.

### Technical Acceptance Criteria
- [ ] Read SQLite **once** when the form opens (one selector, in a FormPage mount effect), not per-field and not on every keystroke.
- [ ] Match the signed-in user (`datapoints.user` = `UserState.id`), the same registration **UUID** (`datapoints.uuid`), and the same monitoring form **across form versions** — i.e. match on the backend `forms.formId` (stable), **not** the local `datapoints.form` (changes per version). Requires a JOIN `datapoints.form = forms.id`.
- [ ] Use **one** completed submission for the whole form. Pick the latest completed submission whose *original submission time* is **before** the current form began:
  - New monitoring form: before now (form open time).
  - Reopened draft: before the draft's first-created time (`datapoints.createdAt` of the draft).
  - Skip drafts (`submitted = 0`) and the current submission. Include completed-but-not-yet-synced rows (`submitted = 1`, `syncedAt` may be `NULL` for locally-created).
- [ ] *Original submission time* is computed, not a single column: `submittedAt` for locally-created rows (`locallyCreated = 1`); `syncedAt` (server `last_updated`) for downloaded rows (`locallyCreated = 0`). A downloaded row with no original submission time (`syncedAt IS NULL`) does **not** qualify. See [APP-481 A18](APP-481-mobile-cards-list-items.md).
- [ ] Order candidates by original submission time DESC, breaking ties on local row id (`datapoints.id`) DESC.
- [ ] Match answers by **question id** against the chosen submission's parsed `json`. Display option answers as the translated option **label(s)** in the active form language (`FormState.lang`); fall back to the raw stored value when no label resolves.
- [ ] Keep previous values **separate** from current answers, prefill and validation: a new read-only `FormState.previousValues` map (keyed by question id). Never write to `currentValues`, `feedback` or `prefill`.
- [ ] No SQLite schema change. Use the existing database and sync flow (reads only).
- [ ] Questions in **repeatable** groups are supported by **repeat index** (D-6): the hint for repeat index *i* shows the prior submission's answer at the same index, if present. This is automatic — stored answers and live fields share the same key scheme (`qid` for index 0, `qid-repeatIndex` otherwise), so the per-question lookup matches by index with no extra logic.
- [ ] Passes the app's Airbnb ESLint (no `for…of`, no `await` in loops, arrow components, no param reassign except props/pullstate). No hardcoded hex (reuse theme tokens for the hint text style).

---

## 3. Data Model Changes

**No schema changes. No new tables or columns.** One new read-only SQLite selector (SELECT only):

### New query — `selectPreviousSubmission`
Added to `app/src/database/crud/crud-datapoints.js`. Conceptually:

```sql
SELECT dp.id, dp.json,
       dp.locallyCreated, dp.submittedAt, dp.syncedAt
FROM   datapoints dp
JOIN   forms f ON dp.form = f.id
WHERE  dp.uuid = :uuid
  AND  dp.user = :user
  AND  f.formId = :backendFormId      -- stable across form versions
  AND  dp.submitted = 1               -- completed only; includes pending-sync
  AND  ( (dp.locallyCreated = 1 AND dp.submittedAt IS NOT NULL
          AND dp.submittedAt < :cutoff)
      OR (dp.locallyCreated = 0 AND dp.syncedAt IS NOT NULL
          AND dp.syncedAt   < :cutoff) )
ORDER BY COALESCE(
           CASE WHEN dp.locallyCreated = 1 THEN dp.submittedAt
                ELSE dp.syncedAt END
         ) DESC,
         dp.id DESC
LIMIT 1;
```

Then `parseAnswers(row.json)` (already exported from `crud-datapoints.js`) yields the `{ questionId: value }` map. Returns `null` on no row / parse failure, so the caller falls back to "no hints".

**Reuse note**: `selectDataPointsByFormAndSubmitted` filters on the **local** `form` and orders by `id DESC`; it cannot match across form versions and mis-orders downloaded rows, so it is not reused here. `parseAnswers` and the `useSQLiteContext()` db are reused as-is.

### Cutoff and "current submission"
| Open mode | `cutoff` | Current submission excluded by |
|---|---|---|
| New monitoring (`route.params.newSubmission`, `selectedForm.parentId` set, no `dataPointId`) | now (form open time) | no completed current row exists yet |
| Reopen draft (`route.params.dataPointId` set) | the draft's `datapoints.createdAt` | draft is `submitted = 0`, excluded by `submitted = 1` |

### Modified Models

| Model | Change | Reason |
|---|---|---|
| — | none | reads only |

### Migration Strategy

Not applicable — SQLite schema and stored data are unchanged.

---

## 4. API Contract

No backend or API changes. Mobile-only, offline, reads existing local data. No sync-endpoint change.

---

## 5. Decision Log

### D-1: New read-only selector vs reuse `selectDataPointsByFormAndSubmitted`

**Options Considered**:
1. Reuse `selectDataPointsByFormAndSubmitted(db, { form, submitted: 1, user, uuid })` and take `rows[0]`/`rows[1]`.
2. Add a dedicated `selectPreviousSubmission` that JOINs `forms` and orders by computed original submission time.

**Decision**: Option 2.

**Rationale**: Option 1 filters on the **local** `datapoints.form`, which changes with every form version, so a prior round submitted under an older version is silently missed — it violates the "across form versions" TAC. It also orders by `id DESC`, which for **downloaded** rows is download order, not submission order, violating the ordering TAC. A single scoped `SELECT ... LIMIT 1` is simpler at the call site than post-filtering a list and is the smallest change that satisfies both TACs.

**Impact**: One new function in `crud-datapoints.js`. No schema change. One real-SQL unit test (see §9).

### D-2: "Original submission time" definition

**Options Considered**:
1. Use `submittedAt` for all rows.
2. Use `submittedAt` for locally-created rows and `syncedAt` (server `last_updated`) for downloaded rows; a downloaded row with `syncedAt IS NULL` does not qualify.

**Decision**: Option 2.

**Rationale**: Per [APP-481 A18](APP-481-mobile-cards-list-items.md), a downloaded row's `submittedAt`/`createdAt` are the **download** time, not the true server submission time; only `syncedAt` carries the backend `last_updated`. Using `submittedAt` for downloaded rows would order by when the device happened to sync, not when the datapoint was reported.

**Impact**: The `CASE` in the `ORDER BY` and the qualifying `WHERE`. Downloaded rows missing `syncedAt` are excluded from candidacy.

### D-3: Where the hint renders and how previous values are stored

**Options Considered**:
1. Per-type: add a hint line inside each `Type*.js` field component.
2. Type-agnostic: render once in `QuestionField.js`, in the wrapper `View` just after `{renderField()}`, mirroring the existing validation-error `Text`.

**Decision**: Option 2, reading from a new `FormState.previousValues` map.

**Rationale**: Every question type flows through `QuestionField.js`; one slot covers all supported types with no duplication and naturally sits below the input. A dedicated `previousValues` map (keyed by question id, populated once on mount, read-only) keeps the hint fully separate from `currentValues`/`feedback`/`prefill`, as the TAC requires. (`store/forms.js` also has a `previousForm` field, but it is live navigation state used by `Submission.js`/`FormOptions.js` — **not** reused here; `previousValues` is a new, separate field.)

**Repeatable groups (D-6)**: no special handling in `QuestionField`. Both the stored answers and the live fields are keyed `qid` (repeat index 0) or `qid-repeatIndex` (`transformAnswers` / `transformForm` in `form/lib/index.js`), so `previousValues[questionField.id]` matches by repeat index automatically. A current-round repeat index with no answer in the prior submission simply yields no hint.

**Impact**: `store/forms.js` gains `previousValues`; `FormPage.js` populates it in a mount effect; `QuestionField.js` renders the hint. No field component changes.

### D-4: Value formatting and "zero is valid"

**Options Considered**:
1. Show the raw stored value for every type.
2. Format per type and treat empty/missing carefully.

**Decision**: Option 2.
- number / text: show the stored value directly (including `0` and `"0"`).
- option / multiple_option: resolve to the translated option **label(s)** via the active-language option list; join multiple with a separator; fall back to the raw stored value if an option value no longer exists in the current form version (Q-3).
- date: format it the same way the date field itself displays values (Q-1).
- Hide when the key is absent, the value is `null`/`undefined`, an empty string `""`, or an empty array (Q-2). Show `0` and `"0"` — they are valid answers.

**Rationale**: Matches the UAC ("show zero as a valid answer", "show answer option labels where available", "use the app's translations").

**Impact**: A small formatter keyed on question type, used by the hint renderer.

### D-5: Which question types show the hint

**Options Considered**: numbers only; number+text+choice(+date); all types best-effort.

**Decision**: `number`, `text`, `input` (plain text), `option`, `multiple_option`, `date`, and `autofield` (added by [APP-616](APP-616-autofield-refresh-and-last-reported.md), 2026-12-03). Hidden for `photo`, `signature`, `attachment`, `geo`, `geoshape`/`geotrace`, `cascade` (incl. administration/entity), `table`.

**Rationale** (user decision, 2026-12-01): these types have a meaningful one-line prior value; media/spatial/cascade types do not, and raw coordinates or file refs would be noise. The render slot is type-agnostic, so this is a scope allow-list, not a technical limit. **APP-616 update**: `autofield` is included — its stored value is a single computed scalar (e.g. the JMP service level), shown raw like text/number, and the prior round's computed value is a useful sanity-check reference.

**Impact**: An allow-list check in the hint renderer; unsupported types simply render no hint.

### D-6: Repeatable question groups — match by repeat index

**Options Considered**: non-repeatable only; match by repeat index; defer entirely.

**Decision**: **Match by repeat index** (user decision, revised 2026-12-01; real case: acme tenant EPS monitoring, form `1749632545233`). The hint for each repeat follows the questions available in the current round, aligned by repeat index.

**Rationale**: Stored answers and live fields already share one key scheme — `qid` for repeat index 0, `${qid}-${repeatIndex}` otherwise (`transformForm` id assignment and `transformAnswers`/`transformMonitoringData` in `form/lib/index.js`). So reading `previousValues[questionField.id]` is index-aligned by construction: repeat index 1's field id `qid-1` matches the prior submission's `qid-1` answer. A current repeat index the prior submission didn't have yields no key, hence no hint — which is the desired "only for questions available in the current round" behavior. No positional re-pairing, no extra state.

**Impact**: The hint renderer needs **no** repeatable-specific branch; the earlier gate is removed. Edge: repeat indices are the stored `repeatIndex` identities, so a gap left by a deleted repeat (indices `[0, 2]`) matches by that identity, not by position — acceptable and consistent with how the app keys repeats everywhere else.

---

## 6. Type/Constant Mappings

New i18n key (`app/src/lib/i18n/ui-text.js`), EN + FR:

| Purpose | Key (new) | EN | FR |
|---|---|---|---|
| Hint prefix | `lastReportedValue` | `Last reported value` | `Dernière valeur rapportée` |

Rendered as `{lastReportedValue}: {formattedValue}`. Option labels and the formatted value reuse existing form translations (no new keys per option).

---

## 7. Compatibility & Migration

### Backward Compatibility
- [x] No API consumers affected (mobile UI only)
- [x] Existing data preserved (no schema change; reads only)
- [x] CLI tools unaffected

### Mobile App Impact
- [ ] Sync endpoints affected: none
- [ ] SQLite schema changes: no
- [ ] Version detection: not needed; ships with the next app release. Degrades gracefully where no previous submission exists on the device.

### Seeder/CLI Compatibility
- [x] Not applicable

---

## 8. Security Considerations

- [x] No permission changes: shows data already on the device for the signed-in user; the selector filters `dp.user = :user`.
- [x] No new input paths; the hint is read-only and never feeds submission.
- [x] No new attack vectors. `parseAnswers` already tolerates corrupt JSON (returns `null`), and a failed read yields no hints.

---

## 9. Testing Strategy

| Test Type | Coverage |
|---|---|
| Unit (real SQL) | `selectPreviousSubmission`: picks the latest completed row by computed original submission time; cross-version match via `forms.formId`; excludes drafts and the current submission; includes pending-sync rows; downloaded row with `NULL` syncedAt excluded; tie broken by `id`; cutoff respected for new vs draft open; user scoping |
| Unit | Value formatter: `0` shown, empty/missing hidden, option value → translated label, multi-option join, `autofield` shown as scalar (APP-616), unsupported types render nothing (D-5) |
| Unit (real SQL) | `selectPreviousSubmission` preserves `qid-repeatIndex` answer keys, so repeatable fields match by index (D-6) |
| Unit | `QuestionField.js` renders the hint from `FormState.previousValues` below the input, and nothing when absent; does not alter `currentValues`/`feedback` |
| Manual (device) | New monitoring form and reopened draft show prior values offline; `0` shows; theme light/dark; large-change visual check; read failure path (no hints, form usable) |

Notes: real-SQL crud tests use the better-sqlite3 in-memory harness; the jest suite runs in the mobile container (`./dc-mobile.sh exec mobile npx jest`), not on the host.

---

## 10. Open Questions — Answered

All resolved (user, 2026-12-01).

| # | Question | Answer |
|---|---|---|
| Q-1 | Date format for a prior `date` value | Match how the date field already displays values |
| Q-2 | Stored `""` / empty array — shown or missing? | Hide `""` and empty arrays; show `0`/`"0"` |
| Q-3 | Prior option value no longer in the current form version | Show the raw stored value |
| Q-4 | No prior completed monitoring submission (new plots) | No hints — the design already yields this no-op |

---

## 11. References

- [APP-481 — mobile cards & list items](APP-481-mobile-cards-list-items.md) (A18: downloaded rows carry download time, not original submission time; `locallyCreated`, `syncedAt` semantics)
- Data layer: `app/src/database/crud/crud-datapoints.js` (`parseAnswers`, `selectDataPointsByFormAndSubmitted`, `getByUUID`), `app/src/database/tables.js` (`datapoints`, `forms`)
- Form render: `app/src/pages/FormPage.js`, `app/src/form/components/QuestionField.js`, `app/src/form/lib/index.js` (`transformForm`), `app/src/lib/i18n/index.js`
- State: `app/src/store/forms.js` (`FormState`), `app/src/store/users.js` (`UserState.id`)

---

## 12. Implementation Plan

```mermaid
flowchart LR
  P1[Phase 1<br/>Primitives:<br/>i18n + store + formatter] --> P3
  P2[Phase 2<br/>DB selector<br/>+ real-SQL test] --> P3[Phase 3<br/>FormPage<br/>mount read]
  P3 --> P4[Phase 4<br/>QuestionField<br/>hint render + tests]
  P4 --> P5[Phase 5<br/>Verification]
```

**Execution order**: P1 and P2 are independent and can be done in either order (or in parallel). P3 depends on both. P4 depends on P3. P5 last. Each phase ends at a checkpoint that must pass before the next begins.

### Phase 1 — Primitives (no dependencies)
| # | File | Change |
|---|---|---|
| 1.1 | `app/src/lib/i18n/ui-text.js` | Add `lastReportedValue` — EN `Last reported value`, FR `Dernière valeur rapportée` (§6) |
| 1.2 | `app/src/store/forms.js` | Add read-only `previousValues: {}` to `FormState` (keyed by question id). Replace the unused `previousForm` field rather than add alongside (D-3) |
| 1.3 | `app/src/form/lib/previous-value.js` (new) | Pure, exported `formatPreviousValue(question, value, activeLang)`: allow-list by type (D-5); hide `null`/`undefined`/`""`/empty array, show `0`/`"0"` (D-4, Q-2); option → translated label(s), stale value → raw (Q-3); date → field display format (Q-1). Returns a display string or `null` (hide). Standalone so Phase 4 tests import it directly |

**Checkpoint 1**: `formatPreviousValue` unit test green (the §9 "Value formatter" row); lint clean on touched files.

### Phase 2 — DB selector (no dependencies)
| # | File | Change |
|---|---|---|
| 2.1 | `app/src/database/crud/crud-datapoints.js` | Add `selectPreviousSubmission(db, { uuid, user, backendFormId, cutoff })` (§3 SQL): JOIN `forms`, match `uuid`+`user`+`forms.formId`, `submitted=1`, computed original-submission-time `< cutoff` with the `locallyCreated` CASE, `ORDER BY ... DESC, id DESC`, `LIMIT 1`. Run result through the existing `parseAnswers`; return the `{questionId: value}` map or `null` |
| 2.2 | `app/src/database/crud/__tests__/…` (real-SQL) | Test the §9 "Unit (real SQL)" row: version-crossing match, draft/current excluded, pending-sync included, downloaded `NULL` syncedAt excluded, tie on `id`, cutoff for new vs draft, user scoping |

**Checkpoint 2**: real-SQL selector test green in the mobile container.

### Phase 3 — FormPage mount read (depends on P1.2, P2.1)
| # | File | Change |
|---|---|---|
| 3.1 | `app/src/pages/FormPage.js` | In a mount `useEffect` (beside `fetchSavedSubmission`), when `isMonitoring` (`selectedForm.parentId` set): resolve `backendFormId = selectedForm.formId`, `uuid = submissionUuidRef`, `user = UserState.id`, and `cutoff` (draft → the draft row's `createdAt`; new → now). Call `selectPreviousSubmission`, set `FormState.previousValues`. Wrap in try/catch → on any failure leave `previousValues` empty (UAC: form still works, no hints). Reset `previousValues` on unmount |

**Checkpoint 3**: on-device (or integration) smoke — opening a monitoring form with a known prior submission populates `previousValues`; a registration form and a first-round plot leave it empty (Q-4); a forced read error yields a usable form with no hints.

### Phase 4 — QuestionField hint render (depends on P1, P3)
| # | File | Change |
|---|---|---|
| 4.1 | `app/src/form/components/QuestionField.js` | Read `FormState.previousValues[questionField.id]` — index-aligned for repeatable groups by the shared key scheme (D-6). Compute `formatPreviousValue(...)`; if non-null, render a muted read-only `Text` (`{lastReportedValue}: {value}`) in the wrapper `View` just after `{renderField()}`, mirroring the validation-error `Text`. Theme tokens only, no hex (§2 TAC). Must not touch `currentValues`/`feedback`/`prefill` (D-3) |
| 4.2 | `app/src/form/components/__tests__/…` | §9 "Unit" row: hint renders below input from `previousValues`, nothing when absent, does not mutate current answers/validation |

**Checkpoint 4**: both unit suites green; lint + prettier clean on all touched files.

### Phase 5 — Verification
1. `./dc-mobile.sh exec mobile npm run lint` and `npm run prettier-check` — 0 new errors.
2. `./dc-mobile.sh exec mobile npx jest` — new suites pass; no regressions beyond the known pre-existing failures.
3. Grep touched files for `#[0-9a-fA-F]{3,6}` — none unless theme-sourced.
4. **Manual device check** (§9 "Manual"): new monitoring form and reopened draft show prior values offline; `0` shows; option labels in active language; large-change visual check; light/dark; read-failure path. Report with screenshots.
5. Commit only after the device check is approved; do not push without explicit confirmation.

### Risks / watch-items
- `submissionUuidRef` must already hold the family UUID at the time of the read (new monitoring forms seed it from `route.params.uuid`). If it is still a fresh random UUID, the match returns nothing — verify the read runs after the uuid is seeded.
- `selectedForm.formId` is the backend id on the `forms` row; confirm it is loaded before the effect runs (it drives the version-crossing match).
- Draft `cutoff` uses the draft row's `createdAt`; confirm `fetchSavedSubmission`/the draft row is available (or read `createdAt` directly in the selector path) before computing the cutoff.

---

## Approval

| Role | Name | Date | Status |
|------|------|------|--------|
| Developer | Iwan Firmawan | 2026-12-01 | Approved |
| Tech Lead | | | |
| Product | | | |
