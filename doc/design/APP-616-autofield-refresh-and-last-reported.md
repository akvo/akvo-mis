# Feature Design Document

## Feature: Fix autofield refresh/clear on mobile, and show its last reported value

**Task ID**: APP-616
**Author**: Mobile developer
**Date**: 2026-12-03
**Status**: Implemented

---

## 1. Context & Problem Statement

```
Currently (mobile app, app/src/form/fields/TypeAutofield.js):
- An `autofield` question renders a computed value from a fnString over other
  answers (e.g. the JMP "Sanitation Service Level" ladder: No service / Limited /
  Basic). Reproduced on tenant `putland`, form "JMP School WaSH Survey".
- Three defects, all observed in one screen recording (2026-12-02):
  1. NOT REFRESHING: after the computed result should change (e.g. toilet answers
     edited so the level should move off "No service"), the field keeps showing the
     old value. Editing the inputs does not update it.
  2. BECOMES EMPTY ON NAV: pressing Next then Back re-mounts the field and it shows
     empty, even though inputs are still answered.
  3. COPY INCONSISTENT: a second autofield on a later page that reads the same
     stored value shows "No service" while the original shows empty — the two
     disagree.

Root cause (single):
- The store subscription applies the recomputed answer only when it passes the
  guard `answer !== value && (answer || answer === 0)`. The service-level function
  legitimately returns an empty string `''` for intermediate edit states and for
  combinations that map to no level. That empty result is FALSY, so `setValue` is
  skipped:
  - stale value persists while editing  -> defect 1
  - local `value` starts at `null`; on re-mount the immediate recompute is empty
    and skipped, so it stays `null` -> defect 2 (renders empty)
  - the store-sync effect only writes `currentValues[id]` when `value !== null`,
    so the previously stored value is never cleared and still feeds the copy
    -> defect 3

Also (APP-606 follow-up):
- APP-606 shows "Last reported value: xx" below supported question types in
  monitoring forms, but D-5 EXCLUDED `autofield`. For WaSH, the prior round's
  service level is exactly the kind of value an enumerator wants to sanity-check
  against, so autofield should be included.

Goal:
- The autofield always reflects the live computation: it refreshes on every input
  change, clears correctly when the computed result is empty, and keeps the stored
  answer in sync so copies stay consistent.
- The autofield also shows the APP-606 "Last reported value" hint.
```

**User story**: As an enumerator filling a WaSH form, when I change the answers that drive a computed field, the computed value updates immediately (and clears when it no longer applies); and on a monitoring form I can see the field's last reported value.

### Where each element lives today

| Element | Location | Today |
|---|---|---|
| Autofield render + compute | [`app/src/form/fields/TypeAutofield.js`](../../app/src/form/fields/TypeAutofield.js) | Subscribes to `FormState`, computes via `strToFunction`, applies result behind a falsy guard |
| fn evaluation | [`app/src/form/lib/index.js`](../../app/src/form/lib/index.js) (`strToFunction`, `generateFnBody`) | Unanswered reference → `defaultVal` (`''` for non-numeric); result can legitimately be `''` |
| Live answers | [`app/src/store/forms.js`](../../app/src/store/forms.js) `FormState.currentValues` | Keyed by question id |
| Last-reported hint (APP-606) | [`app/src/form/lib/previous-value.js`](../../app/src/form/lib/previous-value.js), [`app/src/form/components/QuestionField.js`](../../app/src/form/components/QuestionField.js) | Generic slot below every field; `SCALAR_TYPES` allow-list excludes `autofield` |

---

## 2. Requirements

### User Acceptance Criteria
- [ ] Changing an input that drives the autofield updates the shown value immediately (including moving it off a previous value, e.g. "No service" → "Limited").
- [ ] When the computed result is empty/not-applicable, the field shows empty (no stale value).
- [ ] Navigating Next then Back shows the same value the inputs currently compute to, not empty.
- [ ] A second autofield (or any field) that reads the stored value shows the same value as the source field — no disagreement.
- [ ] `0` remains a valid computed value and is shown.
- [ ] On a monitoring form, a supported autofield shows `Last reported value: xx` (APP-606), read-only, offline.

### Technical Acceptance Criteria
- [x] Apply the normalized computed answer whenever it changes, including empty → `null`. Keep `0`. Collapse `''`/`NaN`/`false`/`null`/`undefined` to `null`.
- [x] Recompute `fnColor` on every tick (not only when the value changes), and reset it to `null` when there is no value/colour.
- [x] Keep `currentValues[id]` in sync with the shown value, including clearing it when the value becomes empty, so dependent fields/copies stay consistent. Never write when `displayOnly`.
- [x] No store update loop (the fn does not reference its own id; writing the synced value must settle).
- [x] Seed local state from the stored value (`useState(autofieldValue)`) so a re-mount shows the last value instead of flashing empty, and the mount pass does not clobber the store before the first recompute.
- [x] The `TypeAutofield` unit suite is green. Note: the existing fixtures were **pre-existing red** — they passed group-shaped `questions` and `#id` placeholders, but the renderer passes a **flat** list and `generateFnBody` resolves `#name#`. The fixtures were corrected to the real contract (so the TAC is "suite green", not "unchanged").
- [x] APP-606: add `autofield` to the `SCALAR_TYPES` allow-list in `previous-value.js`; the hint renders via the existing generic slot in `QuestionField.js` with no field-component change.
- [ ] Passes Airbnb ESLint + prettier (no `for…of`, no `await` in loops, arrow components, no param reassign except props/pullstate; no hardcoded hex).

---

## 3. Data Model Changes

**No schema or store-shape changes.** `FormState.currentValues` and `FormState.previousValues` (added by APP-606) are reused as-is. The fix is local component logic plus one allow-list entry.

### Modified Models

| Model | Change | Reason |
|---|---|---|
| — | none | behaviour-only fix + allow-list entry |

### Migration Strategy

Not applicable.

---

## 4. API Contract

No backend or API changes. Mobile-only, offline, reads/writes existing local `FormState`.

---

## 5. Decision Log

### D-1: Apply the computed answer unconditionally vs keep the falsy guard

**Options Considered**:
1. Keep `(answer || answer === 0)` and special-case the "it should clear" paths.
2. Always apply the normalized answer (keep `0`, collapse other falsy to `null`), dropping the guard.

**Decision**: Option 2.

**Rationale**: The guard is the single root cause of all three defects — it conflates "no new value" with "the new value is empty". Empty is a legitimate computed result for the service-level ladder. Applying it (as `null`) makes the field reflect truth in every case; the display and store-sync already treat `null` as "no value", so no extra special-casing is needed. Option 1 would patch symptoms per-path and leave sibling combinations broken.

**Impact**: Rewrite the subscription body in `TypeAutofield.js`. Normalization: `answer === 0 ? 0 : answer || null`.

### D-2: Keep `currentValues[id]` in sync when the value clears

**Options Considered**:
1. Leave the existing effect (`if (value !== null && value !== autofieldValue) write`), which never clears a stored value.
2. Sync the store to the shown value whenever it differs (write the value, including an empty/cleared value), still gated by `!displayOnly`.

**Decision**: Option 2.

**Rationale**: Defect 3 (copy shows a stale value) is caused by the store never being cleared. Syncing on difference keeps dependent fields consistent. No loop results: the fn does not reference its own id, so writing the synced value does not change the computed answer, and the next tick is a no-op (`answer === value`).

**Impact**: Adjust the store-sync effect in `TypeAutofield.js` to also propagate a cleared value (`if (value !== autofieldValue && !displayOnly) write` — the old `value !== null` guard is dropped). `displayOnly` fields still never write. Paired with seeding `useState(autofieldValue)`: seeding keeps the mount pass a no-op (`value === autofieldValue`) so it never clobbers the store before the first recompute, while the dropped `null` guard lets a genuine clear propagate once the computation returns empty.

### D-3: Recompute colour every tick

**Options Considered**:
1. Keep colour computation nested inside the value-changed branch.
2. Compute colour on every subscription tick from the current answer; reset to `null` when none.

**Decision**: Option 2.

**Rationale**: With the guard gone, colour must track the answer independently; a value that stays the same but whose colour mapping changes (or clears) should update. Resetting to `null` avoids a stale background when the value clears.

**Impact**: Move the `fnColor` block out of the value gate; compute `nextColor` each tick and `setFieldColor(nextColor)` directly (React bails on an identical value, so no functional updater is needed).

### D-4: Include `autofield` in the APP-606 last-reported-value hint

**Options Considered**:
1. Leave APP-606 D-5 as-is (autofield excluded).
2. Add `autofield` to the scalar allow-list so its stored computed value shows as a one-line hint.

**Decision**: Option 2 (user decision, 2026-12-03).

**Rationale**: An autofield's stored value is a single computed scalar (string/number) — exactly the shape the scalar formatter already handles. For WaSH the prior service level is a meaningful sanity-check reference. The render slot in `QuestionField.js` is type-agnostic, so this is a one-entry allow-list change with no new rendering code.

**Impact**: Add `QUESTION_TYPES.autofield` to `SCALAR_TYPES` in `previous-value.js`; update its comment; move `autofield` from the "unsupported" test case to a positive case; amend APP-606 D-5 and §9 to record the inclusion.

---

## 6. Type/Constant Mappings

No new constants. Reuses `QUESTION_TYPES.autofield` ([`app/src/lib/constants.js`](../../app/src/lib/constants.js)) and the existing `lastReportedValue` i18n key (APP-606 §6).

---

## 7. Compatibility & Migration

### Backward Compatibility
- [x] No API consumers affected (mobile UI only)
- [x] Existing data preserved (no schema change)
- [x] CLI tools unaffected

### Mobile App Impact
- [ ] Sync endpoints affected: none
- [ ] SQLite schema changes: no
- [ ] Version detection: not needed; ships with the next app release. The store-sync change only affects how a computed field's own value is written; non-autofield fields are untouched.

### Seeder/CLI Compatibility
- [x] Not applicable

---

## 8. Security Considerations

- [x] No permission changes; operates only on in-form state already on the device.
- [x] No new input paths; `strToFunction` evaluation is unchanged and still wrapped in try/catch so a bad fn cannot break the form.
- [x] APP-606 hint stays read-only and never feeds submission.

---

## 9. Testing Strategy

| Test Type | Coverage | Status |
|---|---|---|
| Unit (fixtures corrected) | `TypeAutofield.test.js` was rewritten to the real contract (flat `questions`, `#name#` placeholders) — the previous fixtures were pre-existing red. Covers: label + compute; keeps `0`; error-fn and empty-fn → `null` | ✅ green |
| Unit (new, APP-616) | value refreshes when a driving input changes (not sticking); display **and** `currentValues[id]` clear when the result becomes empty; a **copy** that reads the stored value stays consistent when the source clears; re-mount seeds the stored value instead of empty; `displayOnly` never writes; colour tracks the computed value | ✅ green |
| Unit (update) | `previous-value.test.js`: `autofield` formats as a scalar (positive case); removed from the "unsupported types" list | ✅ green |
| Manual (device) | tenant `putland`, "JMP School WaSH Survey": edit sanitation answers → level refreshes; Next/Back → value persists (not empty); copy field matches source; monitoring form shows the autofield's last reported value; light/dark | ⏳ pending |

Total unit: 17 passed (10 `TypeAutofield` + 7 `previous-value`); ESLint + prettier clean on touched files. jest runs in the mobile container (`./dc-mobile.sh exec mobileapp npx jest`), not on the host.

**Field note**: a common real-world trigger for an "empty" autofield is a **malformed** `fnString` (e.g. a nested ternary missing its second `?`), which makes `new Function` throw and the field compute nothing. This fix makes a *valid* formula refresh/clear correctly; an *invalid* one still shows empty (caught safely, form not broken). Author the formula as `a ? x : (b ? y : z)`.

---

## 10. Open Questions

- [ ] None outstanding. (Expected service-level mapping, e.g. when exactly "Limited" applies, is a form-definition concern in the form library, not this component.)

---

## 11. References

- [APP-606 — last reported value](APP-606-last-reported-value.md) (D-5 allow-list this amends; `previous-value.js`, `QuestionField.js`)
- Issue #616 — autofield question refresh/clear
- Component: [`app/src/form/fields/TypeAutofield.js`](../../app/src/form/fields/TypeAutofield.js); fn eval: [`app/src/form/lib/index.js`](../../app/src/form/lib/index.js)

---

## 12. Implementation Plan

```mermaid
flowchart LR
  P1[Phase 1<br/>TypeAutofield<br/>refresh + clear + colour] --> P2
  P2[Phase 2<br/>Store sync<br/>consistency] --> P4
  P3[Phase 3<br/>APP-606<br/>autofield allow-list] --> P4
  P4[Phase 4<br/>Tests + verify]
```

**Execution order**: P1 and P2 are the same file and done together; P3 is independent; P4 last.

### Phase 1+2 — `TypeAutofield.js` (done)
| # | Change |
|---|---|
| 1.1 | In the subscription, compute `answer`, normalize `const nextValue = answer === 0 ? 0 : answer || null;`, and `setValue(nextValue)` directly — no falsy guard (React bails on an identical value). Keep the `surveyStart`/`typeof === 'function'`/try-catch guards. |
| 1.2 | Recompute `fnColor` every tick from `nextValue`; reset to `null` when none; `setFieldColor(nextColor)` directly. |
| 1.3 | Seed `useState(autofieldValue)`. Store-sync effect: when `value !== autofieldValue && !displayOnly`, write `currentValues[id] = value` (including a cleared/empty value). Settles without looping (fn never references its own id). |
| 1.4 | Drop `value`/`fieldColor` from the subscription effect deps (keep `[fnColor, nameFnString, questions]`). |

### Phase 3 — APP-606 inclusion
| # | Change |
|---|---|
| 3.1 | [`app/src/form/lib/previous-value.js`](../../app/src/form/lib/previous-value.js): add `QUESTION_TYPES.autofield` to `SCALAR_TYPES`; update the comment (autofield no longer "shows no hint"). |
| 3.2 | [`doc/design/APP-606-last-reported-value.md`](APP-606-last-reported-value.md): amend D-5 (autofield moves to the allow-list) and §9. |

### Phase 4 — Tests + verification
1. ✅ Update `previous-value.test.js` (autofield positive; remove from unsupported).
2. ✅ Rewrite `TypeAutofield.test.js` fixtures to the real contract and add refresh/clear/sync/copy/seed/colour tests.
3. ✅ `./dc-mobile.sh exec mobileapp npx jest …` — 17 passed, no new regressions.
4. ✅ `npx eslint` + `npx prettier --check` — clean on touched files.
5. ⏳ Manual device check (§9) — pending on-device confirmation.

---

## Approval

| Role | Name | Date | Status |
|------|------|------|--------|
| Developer | Iwan Firmawan | 2026-12-03 | Approved |
| Tech Lead | | | |
| Product | | | |
