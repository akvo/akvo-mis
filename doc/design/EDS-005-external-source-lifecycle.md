# Feature Design Document

> **Purpose**: Use this template when planning new features that require data model changes, API design, or architectural decisions. Complete this document BEFORE implementation begins. Claude can read this document for context during implementation.

---

## Feature: EDS-005: External Source lifecycle (used-by, delete block, broken widgets)

**Task ID**: EDS-005 (issue TBD, epic branch `epic/external-data-sources`)
**Author**: Zuhdil
**Date**: 2026-12-21
**Status**: Draft
**Blocked by**: EDS-002 (can run in parallel with EDS-003)

Epic context: EDS-001 §1.

---

## 1. Context & Problem Statement

```
Currently (after EDS-002):
- Widgets read External Sources live, but:
  - the External data page cannot say which dashboards use a source;
  - deleting a source in use strands its widgets with no warning;
  - an external widget whose source was deleted, or whose mapped field
    disappeared after a re-upload, has no broken state, so the viewer
    shows a request error instead of a clear reason.

Goal:
- The list and edit form show "used by N dashboards".
- Deleting a source in use is refused, with the list of dashboards.
- Re-uploading data shows on published dashboards immediately, without
  republishing.
- A widget that can no longer resolve shows the broken-widget placeholder
  with its reason. The rest of the dashboard is unaffected, for public
  visitors as well.
```

### Current state (verified in codebase)

- `annotate_broken(widgets, tenant)` (`dashboard_snapshot.py`) runs when a
  dashboard is served (`dashboard_read_views.py`), so it reflects
  deletions made after publishing. It asks which referenced ids are live
  in the tenant and sets `is_broken` / `broken_reason` (`form_deleted`, `question_deleted`,
  `stack_form_deleted`, `stack_question_deleted`), checking the widest
  cause first. It is scoped by tenant instead of by user, so it works for
  anonymous readers.
- `DashboardGrid` checks `widget.is_broken` before building a request,
  but it renders `form_deleted` as "form gone" and **every other reason**
  as "question gone". A new reason added without a frontend change would
  show the wrong message.
- `useWidgetData.buildRequest` returns `null` for broken widgets, so no
  request is made.
- `Dashboard` uses `SoftDeletes`. `DashboardWidget` is a plain model, and
  widget rows are replaced on save (`apply_widgets`).
- A published dashboard serves `published_config`. Its widgets can name a
  source even after the live draft has dropped that widget.

---

## 2. Requirements

### User Acceptance Criteria
- [ ] The External data list has a **Used by** column, and the edit form
      shows "used by N dashboards".
- [ ] Deleting a source in use is refused with a message listing the
      dashboards by name. Deleting an unused source succeeds.
- [ ] After a re-upload, published dashboards show the new figures on the
      next load, without republishing.
- [ ] An external widget whose source was deleted shows "This widget's
      external source no longer exists".
- [ ] An external widget whose mapped field is gone shows "Field
      \<name\> is no longer in the source".
- [ ] Saving a source is never blocked because a widget's field
      disappeared.

### Technical Acceptance Criteria
- [ ] "Used by" covers both live widget rows and published snapshots (D-1).
- [ ] `annotate_broken` gains `source_deleted` and `source_field_missing`,
      with the same tenant scoping and the same number of queries no
      matter how many widgets there are.
- [ ] The viewer endpoint answers a widget it cannot resolve without a
      500 (D-4).

---

## 3. Data Model Changes

None. "Used by" is computed through the `DashboardWidget.external_source`
FK (EDS-002) and a containment query on `published_config`.

---

## 4. API Contract

### Endpoints

| Method | URL | Change |
|--------|-----|--------|
| GET | `/api/v1/external-sources` | Each item gains `used_by` (a count) |
| GET | `/api/v1/manage/external-sources/<id>` | Gains `used_by` and `dashboards: [{id, name, slug}]` |
| DELETE | `/api/v1/manage/external-sources/<id>` | 409 when in use |
| GET | `/api/v1/dashboards/<slug>` | Widgets may carry the new `broken_reason` values |

### Request/Response Examples

```json
// DELETE /api/v1/manage/external-sources/7  → 409
{ "message": "This source is used by 2 dashboards",
  "dashboards": [{"id": 3, "name": "District overview", "slug": "district-overview"},
                 {"id": 9, "name": "Targets 2025", "slug": "targets-2025"}] }

// GET /api/v1/dashboards/district-overview  (widget excerpt)
{ "id": 41, "type": "kpi", "external_source": 7,
  "is_broken": true, "broken_reason": "source_field_missing",
  "broken_field": "population" }
```

---

## 5. Decision Log

### D-1: "Used by" includes published snapshots

**Options Considered**:
1. Live widget rows only (an FK join).
2. Live widget rows plus published snapshots.

**Decision**: Option 2. A dashboard uses a source when it is not
soft-deleted and either a live widget row references the source, or its
`published_config.widgets` contains `{"external_source": <id>}` (a
Postgres JSONB containment query).

**Rationale**: An author can drop a widget from the draft and not
republish. The public page still shows that widget. With option 1, the
source would look unused, a delete would succeed, and the published widget
would break.

### D-2: Block the delete while a source is in use

**Options Considered**:
1. Allow the delete and let `annotate_broken` show `source_deleted`.
2. Refuse the delete while in use (D-1) and list the dashboards.

**Decision**: Option 2, agreed when the epic was planned.
`on_delete=PROTECT` backs this up for hard deletes. `source_deleted` still
exists, for a source deleted outside the API or a race between delete and
publish.

### D-3: Live rows, no save-time field check

**Decision**: A re-upload replaces `rows` and `fields` immediately.
Widgets are not checked when the source is saved. The edit form shows
`used_by` so the author knows who is affected, and widgets whose fields
disappeared turn into `source_field_missing` placeholders on the next
read.

**Rationale**: Blocking the save would force the author to edit every
dashboard before fixing a renamed column. The broken state names the
missing field and affects only that widget.

### D-4: Broken checks in `annotate_broken`

**Decision**: These checks follow the existing ones, widest first:
- `source_deleted`: `external_source` is set but not live in the tenant;
- `source_field_missing`: a field named by the mapping (filter fields,
  `value_field`, `label_field`, table column fields) is not in the
  source's `fields`. `broken_field` names the first missing one.

This adds one query for all the sources the widgets reference. The
mapping-to-fields helper is shared with builder validation (EDS-002 D-5).
The viewer endpoint returns 404 for a deleted source and 409 with
`broken_reason` for a missing field. It is not normally called for a
broken widget, because the client skips broken widgets.

### D-5: The grid has a message per reason

**Decision**: `DashboardGrid` maps `broken_reason` to a message and falls
back to a generic "This widget can no longer be shown". This replaces the
current form-or-else-question ternary, so a future reason cannot show a
wrong message.

---

## 6. Type/Constant Mappings

| `broken_reason` | UI text key | English |
|---|---|---|
| `source_deleted` | `dashboardWidgetSourceGone` | This widget's external source no longer exists. |
| `source_field_missing` | `dashboardWidgetSourceFieldGone` | Field {field} is no longer in the source. |
| (unknown) | `dashboardWidgetBroken` | This widget can no longer be shown. |

---

## 7. Compatibility & Migration

- [x] Existing reasons and their messages are unchanged.
- [x] No migration.
- [x] No mobile impact.

---

## 8. Security Considerations

- [x] The `dashboards` list in the 409 and detail responses only names
      dashboards in the caller's tenant.
- [x] Broken annotation is scoped by tenant, as today. An anonymous reader
      learns only the reason and the field name, never row data.

---

## 9. Testing Strategy

| Test Type | Coverage |
|-----------|----------|
| Integration (HTTP) | `used_by` counts live widgets and published snapshots; a soft-deleted dashboard is excluded; delete refused with the list (409); delete of an unused source succeeds; a snapshot-only reference blocks delete; a re-upload is visible on a published dashboard without republishing; `source_field_missing` with `broken_field` on authenticated and public reads; `source_deleted` when a source is deleted outside the API; annotation query count flat in widget count. |
| Frontend (RTL) | `DashboardGrid` renders each reason and the generic fallback; the list shows Used by; a refused delete shows the dashboards; the edit form shows "used by N". |

---

## 10. Open Questions

- [ ] None.

---

## 11. References

- EDS-002 (FK, viewer endpoint, validation helper), VIZ-007 D-5
  (`annotate_broken`), VIZ-018 (public reads).

---

## Approval

| Role | Name | Date | Status |
|------|------|------|--------|
| Developer | | | |
| Tech Lead | | | |
| Product | | | |
