# Feature Design Document

> **Purpose**: Use this template when planning new features that require data model changes, API design, or architectural decisions. Complete this document BEFORE implementation begins. Claude can read this document for context during implementation.

---

## Feature: EDS-004: CSV upload for External Sources

**Task ID**: EDS-004 (issue TBD, epic branch `epic/external-data-sources`)
**Author**: Zuhdil
**Date**: 2026-12-21
**Status**: Draft
**Blocked by**: EDS-001 (can run in parallel with EDS-002)

Epic context: EDS-001 §1.

---

## 1. Context & Problem Statement

```
Currently (after EDS-001):
- An External Source can only be created by pasting JSON. Most context
  tables (census extracts, targets) live in spreadsheets, and authors
  would have to convert them to JSON by hand.

Goal:
- On the External data page, "Upload CSV" sits next to "Paste JSON" for
  both creating a source and replacing its data.
- The server parses the file, infers a type per column, and hands the
  result to the EDS-001 validator, so the same contract and limits apply.
```

### Current state (verified in codebase)

- The EDS-001 validator takes JSON text and returns `{rows, fields}` or a
  contract error, with a 1 MB and 5,000-row limit.
- Multipart uploads elsewhere use DRF `MultiPartParser` (`v1_files`
  views).
- `DATA_UPLOAD_MAX_MEMORY_SIZE` is 50 MB, so the 1 MB source limit must be
  checked by our code. Django's limit will not catch it.
- The frontend has no CSV library, and the backend has the standard
  library's `csv`.

---

## 2. Requirements

### User Acceptance Criteria
- [ ] The add and edit form offers **Paste JSON / Upload CSV**. With
      Upload CSV, the author picks a `.csv` file, and **Validate** shows
      the fields with their types and a preview of the first 10 rows, or an
      exact error.
- [ ] A column whose non-empty cells are all numbers becomes a `number`
      field; any other column becomes `text`. Empty cells become null.
- [ ] Codes such as `007` stay text, so leading zeros are never lost.
- [ ] Save works as in EDS-001: it is enabled only after a successful
      validation, and re-uploading replaces the source's data.

### Technical Acceptance Criteria
- [ ] CSV parsing runs on the server only. No frontend dependency is added.
- [ ] The parsed CSV reaches the same validator as JSON, so the limits
      and the flat-value rule are enforced in one place.
- [ ] The 1 MB limit applies to the uploaded bytes, before parsing.

---

## 3. Data Model Changes

None. A CSV source is stored the same way as a JSON source: `rows` and
`fields`. The model keeps no record of which input was used.

---

## 4. API Contract

### Endpoints

The validate, create and update endpoints from EDS-001 also accept
`multipart/form-data` with a `csv` file part. Metadata comes as form
fields. A request carries either `json` or `csv`, never both.

### Request/Response Examples

```text
POST /api/v1/manage/external-sources/validate
Content-Type: multipart/form-data
  csv=@district-population.csv
```

```json
// 200
{ "fields": [{"name": "region", "type": "text"},
             {"name": "code", "type": "text"},
             {"name": "population", "type": "number"}],
  "preview": [{"region": "Kanda", "code": "007", "population": 12400}],
  "row_count": 112 }

// 400
{ "message": "Row 14 has 5 cells; the header has 4" }
{ "message": "Header is empty in column 3" }
{ "message": "File is not UTF-8 text" }
```

---

## 5. Decision Log

### D-1: Type inference per column

**Options Considered**:
1. Everything is text. Simple, but useless for KPIs and charts.
2. Infer per cell.
3. Infer per column: `number` only when every non-empty cell parses.

**Decision**: Option 3.

**Rationale**: Per-cell inference would let one column hold both numbers
and text, which a value mapping cannot use. Per column, one odd cell turns
the whole column into text, which is visible at Validate time, so the
author can fix it.

**Number grammar**: an optional sign, digits, an optional decimal point
with digits, and an optional exponent. Ints become JSON integers and
others become floats. **Not** numbers: thousands separators (`12,400`),
leading zeros on integers (`007`), `NaN` and `Infinity`, currency
symbols, and surrounding text. Surrounding whitespace is trimmed before
the test.

### D-2: Header and shape rules

**Decision**:
- the first row is the header and is required;
- an empty or duplicate header name is rejected;
- a row whose cell count differs from the header's is rejected with its
  row number;
- a file with a header and no rows is an empty source, which the
  validator rejects;
- a leading BOM is stripped, and CRLF line endings and quoted cells
  (commas and newlines inside quotes) are accepted.

**Rationale**: Ragged rows usually mean a broken export. Padding or
truncating them would load wrong data with no warning.

### D-3: Encoding

**Decision**: The file must be UTF-8, with or without a BOM. Anything else
is rejected with a message. There is no encoding detection.

**Rationale**: A wrong encoding guess garbles names without any error. The error tells
the author to save the file as "CSV UTF-8", which every spreadsheet tool
offers.

### D-4: Parse on the server, one validator

**Decision**: The view decodes the bytes, parses them with `csv`, infers
types, and passes the rows to the EDS-001 validator.

**Rationale**: There is one trust boundary and one set of limit messages,
and no frontend dependency.

---

## 6. Type/Constant Mappings

| CSV cell | Inferred column type | Stored value |
|---|---|---|
| `12400`, `-3`, `1.5`, `2e3` (whole column numeric) | `number` | `12400`, `-3`, `1.5`, `2000.0` |
| `007`, `12,400`, `NaN`, `Kanda` | `text` | the cell text |
| empty | (any) | `null` |

---

## 7. Compatibility & Migration

- [x] JSON sources unchanged.
- [x] No migration.
- [x] No mobile impact.

---

## 8. Security Considerations

- [x] The size limit is checked on the raw bytes before decoding or
      parsing.
- [x] Only the `csv` module is used. Nothing is evaluated, and no formula
      cells are interpreted.
- [x] Cell text is rendered as text in widgets, never as HTML.

---

## 9. Testing Strategy

| Test Type | Coverage |
|-----------|----------|
| Unit (table-driven) | BOM; CRLF; quoted commas and newlines; empty file; header only; missing header; empty or duplicate header; ragged row (short and long); mixed column becomes text; all-empty column becomes text with nulls; negatives, decimals and exponents become numbers; leading zeros, `NaN`, `Infinity` and thousands separators stay text; surrounding whitespace; non-UTF-8 rejected; 1 MB and 5,000 rows at the boundary and one past it. |
| Integration (HTTP) | Validate, create and update with multipart; `json` and `csv` together refused; a CSV source feeds an existing KPI widget with numeric sums (once EDS-002 has landed; skip otherwise). |
| Frontend (RTL) | Upload CSV control; upload → validate → save flow; error shown; switching input type clears the validation state. |

---

## 10. Open Questions

- [ ] None.

---

## 11. References

- EDS-001 (validator, endpoints, page).

---

## Approval

| Role | Name | Date | Status |
|------|------|------|--------|
| Developer | | | |
| Tech Lead | | | |
| Product | | | |
