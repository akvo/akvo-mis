# Feature Design Document

> **Purpose**: Use this template when planning new features that require data model changes, API design, or architectural decisions. Complete this document BEFORE implementation begins. Claude can read this document for context during implementation.

---

## Feature: EDS-002: KPI widget from an External Source (tracer bullet)

**Task ID**: EDS-002 (issue TBD, epic branch `epic/external-data-sources`)
**Author**: Zuhdil
**Date**: 2026-12-21
**Status**: Draft
**Blocked by**: EDS-001

Epic context and scope decisions: EDS-001 §1.

---

## 1. Context & Problem Statement

```
Currently (after EDS-001):
- A tenant can store External Sources, but no widget can read one.
- Every widget's data comes from a form: the inspector picks a form and a
  question, and the widget data hook calls the /visualization/* endpoints
  with ids that the public allowlist checks.

Goal:
- In the inspector, a dashboard author switches a KPI to "External
  source", picks a source, adds fixed row filters and chooses sum or count.
- The KPI renders in the builder preview, on published dashboards, and for
  anonymous visitors of public dashboards.
- Viewers only ever receive the computed figure, never the source rows.
```

This ticket cuts the whole path once: schema, builder validation,
shaping, two endpoints, the data hook and the inspector. EDS-003 widens it
to four more widget types. EDS-005 adds broken states.

### Current state (verified in codebase)

- `DashboardWidget.form` and `.question` are already nullable.
- `_validate_widget` (`dashboard_functions.py`) only checks the form family
  **when `form` is given**. A widget with `form = None` already skips the
  family check, so external widgets need no exemption, only a rule that
  `form` and `question` stay null when a source is set.
- `apply_widgets` writes widget rows from an explicit set of columns
  (`form_id`, `question_id`, `config`, ...), so a new column must be added
  there.
- `DashboardBuilderViewSet.duplicate` copies widgets with an explicit
  column list in `bulk_create`, so a new column must be added there too.
- `build_snapshot` serializes widgets with `DashboardWidgetSerializer`,
  which lists its fields explicitly and includes `id`.
- `resolve_view_scope(request)` returns `(tenant, ALLOW_ANY)` for
  authenticated callers. For anonymous callers it needs a published, public
  `dashboard_slug` on this host and returns `allowlist_from(dashboard)`.
  The allowlist is built from `published_config`, never from live rows.
- `useWidgetData(widget, filters, { rootFormId, dashboardSlug })`:
  `DashboardGrid` passes `dashboardSlug`, and `BuilderCanvas` does not.
  `buildRequest` returns `null` for broken and section-title widgets.
- `BuilderInspector` picks a form per widget ("Select a form").

---

## 2. Requirements

### User Acceptance Criteria
- [ ] For a KPI, the inspector offers **Data from: Form / External
      source**. With External source selected, the author picks a source,
      then `sum` of a number field or `count` of rows, and adds zero or
      more row filters (field equals value).
- [ ] The preview updates as the mapping changes, before saving.
- [ ] Saving refuses an external widget whose fields are not in the source,
      whose sum field is not a number, or whose source belongs to another
      tenant.
- [ ] After publishing, the KPI renders on the dashboard, including for
      anonymous visitors of a public dashboard. A caption reads
      "Source: \<attribution or name\> · updated \<date\>", and a small
      **external** tag marks the widget, because the filter bar does not
      apply to it.
- [ ] Duplicating the dashboard keeps the widget pointing at the same
      source.

### Technical Acceptance Criteria
- [ ] Responses carry only the shaped figure. No endpoint returns source
      rows to a viewer.
- [ ] The viewer endpoint reads the widget mapping from the **published
      snapshot** and takes no mapping from the caller.
- [ ] Anonymous access is possible only for a widget that is in a published
      public dashboard's snapshot. A widget that exists only in the draft
      returns 404.
- [ ] Filter-bar parameters are ignored for external widgets.

---

## 3. Data Model Changes

### Modified Models

| Model | Change | Reason |
|-------|--------|--------|
| `DashboardWidget` | Add `external_source = FK(ExternalSource, null=True, on_delete=PROTECT, related_name="widgets")` | "Used by" is a join (EDS-005), and PROTECT backs up the delete block. |

`config` for an external KPI:

```json
{ "filter": [{"field": "region", "value": "Kanda"}],
  "aggregate": "sum",
  "value_field": "population" }
```

`DashboardWidgetSerializer` gains `external_source`, so the snapshot
carries it. `apply_widgets` and `duplicate` copy it.

### Migration Strategy

```python
# AddField, nullable, default None. Existing widgets are unaffected. Reversible.
```

---

## 4. API Contract

### Endpoints

| Method | URL | Purpose | Auth |
|--------|-----|---------|------|
| POST | `/api/v1/manage/external-sources/<id>/preview` | Shape an unsaved mapping | `dashboard_create` or `dashboard_edit` |
| GET | `/api/v1/visualization/external/<widget_id>?dashboard_slug=` | Shaped figure for a published widget | `resolve_view_scope`: authenticated, or anonymous on a public dashboard |

### Request/Response Examples

```json
// POST /api/v1/manage/external-sources/7/preview
{ "type": "kpi",
  "config": { "filter": [{"field": "region", "value": "Kanda"}],
              "aggregate": "sum", "value_field": "population" } }

// 200 (same shape from the viewer endpoint)
{ "type": "kpi",
  "data": { "value": 12400 },
  "source": { "name": "District population 2024",
              "attribution": "National census 2024",
              "updated": "2026-12-21T09:00:00Z" } }
```

`data` is `{ "value": <number> }`, the shape `VizKPI` already reads
(`data?.value`). An unknown, foreign or not-in-snapshot id returns 404.

---

## 5. Decision Log

### D-1: Shape on the server, per widget

**Options Considered**:
1. Return the source's rows and filter and sum in the browser.
2. Apply the filter and aggregate on the server and return only the figure.

**Decision**: Option 2.

**Rationale**: With option 1, a public dashboard would publish the whole
table even when its KPI shows one number. A pasted "targets" table is not
necessarily public data. Option 2 also keeps the renderers unchanged.

### D-2: The viewer endpoint is keyed by widget and reads the snapshot

**Options Considered**:
1. `GET /visualization/external/<source_id>?filter=...&aggregate=...`,
   adding `permits_source` to `Allowlist`.
2. `GET /visualization/external/<widget_id>?dashboard_slug=`, reading the
   mapping from `published_config`.

**Decision**: Option 2.

**Rationale**: Under option 1, an anonymous caller could vary the filter
and read every row, which defeats D-1. Under option 2, the snapshot lookup
does the allowlist's job, so `Allowlist` gains no new field. It also follows the
VIZ-018 rule that public scope is bounded by the snapshot.

**Impact**: Authenticated viewers also read the snapshot mapping. The
builder uses preview instead (D-3).

### D-3: The builder uses a separate preview endpoint

**Decision**: Unsaved widgets are shaped by `POST .../<source_id>/preview`
with the mapping in the body, which needs builder access. The data hook
picks preview when no `dashboardSlug` is given, which is the
`BuilderCanvas` case, and the viewer endpoint otherwise.

### D-4: Shaping module

**Decision**: A pure function `shape(rows, type, config)` returns either
`data` or a `field_missing` result naming the field. For this ticket:
- `filter` is equality, conditions joined with AND, compared by type
  (`"2024"` does not equal `2024`);
- `sum` skips nulls;
- `count` counts the rows left after filtering.

There is **no** `first` aggregate, because it depends on row order.

**Impact**: Preview and the viewer endpoint call the same function.
EDS-003 extends it, and EDS-005 maps `field_missing` to a broken reason.

### D-5: Builder validation for external widgets

**Decision**: In `_validate_widget`, when `external_source` is set:
- the source must be live and in the dashboard's tenant, otherwise
  "external source not found", the same message pattern as a foreign form;
- `form` and `question` must be null;
- the type must be one the ticket supports (KPI here, plus EDS-003's
  types later);
- every `filter[].field` and `value_field` must be in `source.fields`;
- `value_field` must be `number` when `aggregate` is `sum`.

The family check needs no change, because it already only runs for a
non-null `form`.

---

## 6. Type/Constant Mappings

| Inspector | `config.aggregate` | Result |
|---|---|---|
| Sum | `"sum"` | Sum of `value_field` over the filtered rows, nulls skipped |
| Count rows | `"count"` | Number of filtered rows |

---

## 7. Compatibility & Migration

### Backward Compatibility
- [x] Existing widgets, snapshots and endpoints unchanged. The new
      serializer field is null for them.
- [x] Published dashboards need no republish.

### Mobile App Impact
- [x] None.

---

## 8. Security Considerations

- [x] Anonymous access only through `resolve_view_scope` plus a lookup in
      the snapshot. The caller cannot supply a mapping.
- [x] A builder payload pointing at another tenant's source is refused at
      save, and the viewer endpoint scopes the source by tenant again when
      it reads.
- [x] Raw rows are never serialized to any viewer.

---

## 9. Testing Strategy

| Test Type | Coverage |
|-----------|----------|
| Unit (table-driven) | `shape` for KPI: typed equality filters, several conditions, `sum` with nulls, `count`, empty result after filtering, `field_missing`. |
| Integration (HTTP) | Builder save: valid external KPI; foreign source refused; missing field refused; text sum field refused; form or question set together with a source refused. Duplicate keeps the source. Preview: needs builder access, cross-tenant 404. Viewer: authenticated read; anonymous read on a public dashboard; anonymous 404 for an unpublished, private, foreign-host or draft-only widget; query parameters cannot change the result; the response holds no rows. |
| Frontend (RTL) | Inspector "Data from" switch for KPI; source picker, filter rows and aggregate; preview request on change; caption and external tag in `DashboardGrid`. |

---

## 10. Open Questions

- [ ] None.

---

## 11. References

- EDS-001 (model, validator), VIZ-007 (snapshot), VIZ-018 (public scope),
  VIZ-003 (foreign id is 404).

---

## Approval

| Role | Name | Date | Status |
|------|------|------|--------|
| Developer | | | |
| Tech Lead | | | |
| Product | | | |
