# Feature Design Document

> **Purpose**: Use this template when planning new features that require data model changes, API design, or architectural decisions. Complete this document BEFORE implementation begins. Claude can read this document for context during implementation.

---

## Feature: EDS-003: Bar, Pie, Line and Table from an External Source

**Task ID**: EDS-003 (issue TBD, epic branch `epic/external-data-sources`)
**Author**: Zuhdil
**Date**: 2026-12-21
**Status**: Draft
**Blocked by**: EDS-002

Epic context: EDS-001 §1.

---

## 1. Context & Problem Statement

```
Currently (after EDS-002):
- Only a KPI can read an External Source. The shaping module, the preview
  and viewer endpoints, the inspector switch and the data hook branch all
  exist, but they handle the KPI type only.

Goal:
- Bar, Pie and Line chart a source by a label field and a number value
  field.
- Table shows a chosen subset of a source's columns.
- All four work in the builder preview, on published dashboards and on
  public dashboards, with the same row filters, caption and tag as the
  KPI.
```

### Current state (verified in codebase)

- **Bar and Line** (category, unstacked) read `data` as an array of
  `{label, value}`.
- **Pie** reads `{name ?? label, value}`.
- **Table** reads `data` as an array of row objects keyed by
  `config.columns[].key`, and titles each column with `label || key`.
- `normalize_table_columns` runs on every table widget save. It keeps an
  existing non-empty string `key`, assigns `col_N` only when `key` is
  missing, and makes keys unique.
- Stacked Bar and Line (`stack_by` / `stackMapping`) need a second
  grouping question, so they do not apply here.
- The inspector's form-based Table restricts the form to monitoring forms
  (`monitoringForms(forms)`). External Tables bypass the form selector
  entirely.

---

## 2. Requirements

### User Acceptance Criteria
- [ ] The inspector's **Data from: External source** switch is offered for
      KPI, Bar, Pie, Line and Table, and for nothing else (Map, Scatter
      and Section title never show it).
- [ ] Bar, Pie and Line: pick a label field and a number value field. Rows
      sharing a label are summed into one bar, slice or point, null values
      are skipped, and labels appear in the order they first appear in the
      source.
- [ ] Table: pick one or more columns, optionally relabel them, and see the
      filtered rows.
- [ ] Row filters, the caption and the external tag behave as for the KPI.

### Technical Acceptance Criteria
- [ ] `shape` handles `bar`, `pie`, `line` and `table` and returns each
      component's existing input shape, so the components are unchanged.
- [ ] Builder validation covers the new mappings (D-3).
- [ ] Stacking options are refused for external widgets.

---

## 3. Data Model Changes

None. Mappings live in `DashboardWidget.config` (EDS-002).

```json
// bar | pie | line
{ "filter": [{"field": "year", "value": 2024}],
  "label_field": "region", "value_field": "population" }

// table
{ "filter": [],
  "columns": [{"key": "region", "field": "region", "label": "Region"},
              {"key": "population", "field": "population"}] }
```

Table columns set `key` to the field name, so `normalize_table_columns`
keeps it, and shaped rows are keyed by it.

---

## 4. API Contract

No new endpoints. The preview and viewer endpoints from EDS-002 accept the
new types.

```json
// bar | line
{ "type": "bar", "data": [{"label": "Kanda", "value": 12400},
                          {"label": "Tobi",  "value": 8100}],
  "source": { ... } }

// pie
{ "type": "pie", "data": [{"name": "Kanda", "value": 12400}, ...], "source": { ... } }

// table
{ "type": "table", "data": [{"region": "Kanda", "population": 12400}, ...],
  "source": { ... } }
```

---

## 5. Decision Log

### D-1: Repeated labels are summed

**Options Considered**:
1. One bar per row, duplicates included.
2. Sum values per label.
3. Refuse the mapping when labels repeat.

**Decision**: Option 2. Null values are skipped, and a label whose values
are all null is dropped. Drawing it as 0 would claim a value the source
does not have. Authors
who want one year add a row filter (`year = 2024`).

**Rationale**: Duplicate categories read as a rendering bug. Refusing
would block the common "several years per region" table.

### D-2: Labels keep their first-appearance order

**Decision**: Labels are ordered as they first appear in the source. There
is no sorting, and no ordering option in v1.

**Rationale**: The author controls the order by ordering their rows: years
ascending, regions ranked. Any sorting rule we pick would be wrong for
someone.

**Impact**: Line charts over years need the rows in year order, which the
inspector hint says.

### D-3: Builder validation

**Decision**: For external widgets:
- `bar`, `pie` and `line` require `label_field` and `value_field` in
  `source.fields`, and `value_field` must be `number`;
- `table` requires non-empty `columns`, each column's `field` must be in
  `source.fields`, and fields must not repeat;
- `stack_by` and `stackMapping` are refused;
- `map`, `scatter` and `section_title` are refused with an external
  source.

### D-4: A table returns the filtered rows, projected to its columns

**Decision**: The table response holds only the selected columns of the
rows that pass the filter, at most the source's 5,000 rows, paginated by
the existing Table component on the client.

**Rationale**: Choosing a Table means the author chose to publish those
rows. Projecting to the chosen columns keeps D-1 of EDS-002 (no data
beyond what the widget shows).

### D-5: No Map or Scatter

**Decision**: Map and Scatter refuse external sources.

**Rationale**: `VizMap` needs a geo point on every row, which would mean
lat/lng columns or administration matching. Matching is an epic non-goal.
Scatter is built around one point per datapoint, and nobody has asked for
it. Either can be added later.

---

## 6. Type/Constant Mappings

| Widget type | Mapping keys | `data` shape |
|---|---|---|
| `kpi` (EDS-002) | `aggregate`, `value_field` | `{value}` |
| `bar`, `line` | `label_field`, `value_field` | `[{label, value}]` |
| `pie` | `label_field`, `value_field` | `[{name, value}]` |
| `table` | `columns[{key, field, label?}]` | `[{<key>: value}]` |

---

## 7. Compatibility & Migration

- [x] Form-based widgets of these types are unchanged, and their shaping
      path is not touched.
- [x] No migration.
- [x] No mobile impact.

---

## 8. Security Considerations

- [x] Same viewer path as EDS-002: snapshot-keyed and tenant-scoped, with
      no caller-supplied mapping.
- [x] The Table response is limited to the author's chosen columns and
      filtered rows.

---

## 9. Testing Strategy

| Test Type | Coverage |
|-----------|----------|
| Unit (table-driven) | `shape` for bar, pie and line: summing per label, nulls skipped, an all-null label dropped, first-appearance order, filter applied first, empty result. `shape` for table: projection to columns, filter, column keys. |
| Integration (HTTP) | Builder save per type: valid; missing field; text value field; empty or duplicate table columns; stacking refused; map and scatter refused. Viewer and preview per type, including anonymous public access. A table response holds only the selected columns. |
| Frontend (RTL) | The switch is offered for the five supported types only; mapping controls change per type; existing `VizBar`, `VizLine` and `VizPie` tests still pass. |

---

## 10. Open Questions

- [ ] None.

---

## 11. References

- EDS-002 (shaping module, endpoints, inspector switch).

---

## Approval

| Role | Name | Date | Status |
|------|------|------|--------|
| Developer | | | |
| Tech Lead | | | |
| Product | | | |
