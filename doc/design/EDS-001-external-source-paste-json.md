# Feature Design Document

> **Purpose**: Use this template when planning new features that require data model changes, API design, or architectural decisions. Complete this document BEFORE implementation begins. Claude can read this document for context during implementation.

---

## Feature: EDS-001: External Source, paste JSON in the Control Center

**Task ID**: EDS-001 (issue TBD, epic branch `epic/external-data-sources`)
**Author**: Zuhdil
**Date**: 2026-12-21
**Status**: Draft

First of five tickets in the External Sources epic:

| Ticket | Delivers | Blocked by |
|---|---|---|
| **EDS-001** | Model, JSON validator, source CRUD and the *External data* page | none |
| EDS-002 | KPI widget from a source (tracer bullet) | EDS-001 |
| EDS-003 | Bar, Pie, Line and Table from a source | EDS-002 |
| EDS-004 | CSV upload | EDS-001 |
| EDS-005 | Lifecycle: used-by, delete block, broken widgets | EDS-002 |

Brainstorm: `external-data-sources-plan.md`. Terms follow `GLOSSARY.md`
(**External Source**, **Tenant**; "workspace" appears only in UI copy).

---

## 1. Context & Problem Statement

```
Currently:
- Dashboards show only data collected through MIS forms.
- Authors who want context figures (the population of a region, a national
  target) next to their charts can either embed a whole external dashboard
  (VIZ-019) or create a form and type the figures in as fake submissions.

Goal (epic):
- A tenant keeps small tables, External Sources, that dashboard widgets
  can read. No developer and no deploy are needed.

Goal (this ticket):
- A dashboard author pastes JSON on a new Control Center "External data"
  page, validates it, saves it, edits it and deletes it while it is unused.
```

### Epic scope decisions (settled 2026-12-21)

- **Static sources only in v1.** Pasted JSON (this ticket) and uploaded
  CSV (EDS-004). Live API sources, together with the SSRF-safe fetcher,
  cache, TTL and stale fallback, move to v2, once someone names a real open
  API that an author needs. WorldPop, the motivating example, mostly serves
  gridded data and zonal statistics, and has no table of rows per region.
- **Tenant sources only.** Sources shared across tenants are deferred. When
  they come, they need an explicit platform flag. `tenant IS NULL` cannot
  be the marker: `tenant_fk` is nullable, and on single-host installs (no
  `BASE_DOMAIN`) every row is tenant-less.
- **No new permission and no entitlement flag** (D-3).
- No joining with collected data, no matching to administrations, and the
  filter bar does not apply to external widgets.

### Current state (verified in codebase)

- `tenant_fk(related_name)` in `utils/tenant_model.py` gives a nullable
  PROTECT FK to `Tenant`. All tenant-scoped roots use it together with
  `SoftDeletes` (`utils/soft_deletes_model.py`), whose queryset carries the
  tenant scoping (`TenantScopedQuerySetMixin`).
- Dashboard builder access is mapped per action in
  `DashboardBuilderViewSet.ACCESS_PER_ACTION`, enforced by
  `DashboardAccess(access)` (`utils/custom_permissions.py`). An action
  missing from the map is denied (`DenyUnmappedAction`).
- `FeatureAccessTypes` already includes `dashboard_view`, `dashboard_create`,
  `dashboard_edit`, `dashboard_publish` and `dashboard_delete`.
- The Control Center routes live in `App.js` under `/control-center`.
  Dashboards are at `dashboard` behind `Private alias="dashboard"`. The
  sidebar shows Dashboards when `ability.can("manage" | "read", "dashboard")`.
- The default Django cache is a per-pod FileBasedCache that is cleared on
  every form change, so it is unsuitable for anything durable. Sources are
  stored in the database.
- The builder already has a "sources" endpoint,
  `/manage/dashboards/<pk>/sources`, which returns the form family. The new
  endpoints use `external-sources` throughout so the two never get confused.

---

## 2. Requirements

### User Acceptance Criteria
- [ ] A user who can create or edit dashboards sees **External data** in
      the Control Center and a list of the tenant's sources (name, fields,
      last updated).
- [ ] **Add source**: name, description, attribution, and a Paste JSON
      text area. **Validate** shows the detected fields with their types
      and a preview of the first 10 rows, or the exact contract error.
- [ ] **Save** is enabled only after a successful Validate of the current
      text. Editing the text disables Save until the next Validate.
- [ ] The author can edit a source (metadata and re-pasted data) and
      delete it. In this ticket delete always succeeds; EDS-005 adds the
      in-use block.
- [ ] A user from another tenant never sees the source.

### Technical Acceptance Criteria
- [ ] The validator is pure, takes JSON text, and returns `{rows, fields}`
      or a contract error (D-1, D-2).
- [ ] Create and update re-validate on the server. Rows from the client
      are never trusted as already validated.
- [ ] A foreign, unknown or deleted id returns 404 on every endpoint.
- [ ] No mobile or SQLite impact.

---

## 3. Data Model Changes

### New Models

```python
class ExternalSource(SoftDeletes):
    TENANT_PATH = "tenant"
    tenant = tenant_fk("external_sources")
    name = models.CharField(max_length=255)
    description = models.TextField(null=True, default=None)
    attribution = models.CharField(max_length=255, null=True, default=None)
    rows = models.JSONField()                # validated rows
    fields = models.JSONField(default=list)  # [{"name": str, "type": "number"|"text"}]
    created_by = models.ForeignKey(SystemUser, on_delete=models.PROTECT)
    created = models.DateTimeField(auto_now_add=True)
    updated = models.DateTimeField(auto_now=True)
```

The model has no `kind` or `url` field. v2 adds them together with live
API sources.

### Modified Models

None.

### Migration Strategy

```python
# One new table; no existing rows are touched. Reversible.
```

---

## 4. API Contract

### Endpoints

| Method | URL | Purpose | Auth |
|--------|-----|---------|------|
| GET | `/api/v1/external-sources` | List the tenant's sources | `dashboard_view` or any builder access |
| POST | `/api/v1/manage/external-sources/validate` | Validate without saving | `dashboard_create` or `dashboard_edit` |
| POST | `/api/v1/manage/external-sources` | Create | `dashboard_create` or `dashboard_edit` |
| GET/PUT | `/api/v1/manage/external-sources/<id>` | Read, update (re-validates) | `dashboard_create` or `dashboard_edit` |
| DELETE | `/api/v1/manage/external-sources/<id>` | Soft delete | `dashboard_create` or `dashboard_edit` |

### Request/Response Examples

```json
// POST /api/v1/manage/external-sources/validate
{ "json": "[{\"region\": \"Kanda\", \"population\": 12400}]" }

// 200
{ "fields": [{"name": "region", "type": "text"},
             {"name": "population", "type": "number"}],
  "preview": [{"region": "Kanda", "population": 12400}],
  "row_count": 1 }

// 400
{ "message": "Row 3, key \"meta\": nested objects and arrays are not allowed" }

// POST /api/v1/manage/external-sources
{ "name": "District population 2024", "description": null,
  "attribution": "National census 2024", "json": "[...]" }

// 201
{ "id": 7, "name": "District population 2024", "attribution": "National census 2024",
  "fields": [...], "row_count": 112, "updated": "2026-12-21T09:00:00Z" }
```

`rows` are never returned by list or detail responses, only `preview` by
validate. The full table never leaves the server through these endpoints.

---

## 5. Decision Log

### D-1: Source contract

**Decision**: The input is a JSON array of flat objects whose values are
string, number, boolean or null. Limits: at most 1 MB of input and at most
5,000 rows.

**Rationale**: This is the smallest contract that every widget type can
map. A nested value is **rejected** with a message naming the row and the
key, never silently dropped, because dropping it would hide data the
author thought they had loaded.

**Impact**: The error states which limit was hit. EDS-004's CSV path ends
in the same validator.

### D-2: Field inference

**Decision**: Fields are the union of keys across all rows. A field's type
is `number` when every non-null value is a JSON number (booleans are not
numbers), otherwise `text`. JSON text that looks numeric stays text.

**Options Considered**:
1. Infer from the first rows (the brainstorm's wording).
2. Infer across all rows.

**Rationale**: Option 2 is cheap at 5,000 rows, and an outlier in row 4,000
cannot later turn a summed field into a type error.

### D-3: Permission

**Options Considered**:
1. Reuse `dashboard_create` / `dashboard_edit`.
2. A new `external_source_manage` feature access.

**Decision**: Option 1.

**Rationale**: A pasted table is closer to a widget detail than to
infrastructure, and our server fetches nothing. Revisit this with v2 API
sources, when the server starts calling URLs that sources point at.

### D-4: The server validates on every save

**Decision**: Create and update send the raw JSON text and re-run the
validator. The validate endpoint exists only for the preview, and the
"validate before save" gate is a UI convenience.

---

## 6. Type/Constant Mappings

| Frontend | Backend | Stored |
|---|---|---|
| `"number"` | inferred | `fields[].type = "number"` |
| `"text"` | inferred | `fields[].type = "text"` |

---

## 7. Compatibility & Migration

### Backward Compatibility
- [x] Existing API consumers unaffected (new endpoints only)
- [x] Existing data preserved

### Mobile App Impact
- [x] Sync endpoints affected: none
- [x] SQLite schema changes: no

### Seeder/CLI Compatibility
- [x] Existing seeders work
- [ ] New seeder commands needed: none

---

## 8. Security Considerations

- [x] Permission model defined (D-3). Every new action is in an explicit
      access map, and an unmapped action is denied.
- [x] Input validation at the trust boundary: the size limit is checked
      before parsing, row and nesting checks run on the server.
- [x] Tenant isolation: queries go through the tenant-scoped manager, and
      a foreign id returns 404, the same as an unknown one.
- [x] Attribution and name are rendered as text, never as HTML.

---

## 9. Testing Strategy

| Test Type | Coverage |
|-----------|----------|
| Unit (table-driven) | Validator: top level not an array; empty array; nested object or array reported with row and key; mixed key sets (field union); number vs boolean vs numeric string; 1 MB and 5,000 rows at the boundary and one past it; invalid JSON. |
| Integration (HTTP) | `TenantIsolationTestCase`: list, validate, create, read, update, delete; cross-tenant 404 on every id endpoint; view-only user refused on writes; list and detail never return `rows`. |
| Frontend (RTL) | External data page: list renders; validate shows fields and preview or the error; Save disabled until a successful validation and disabled again after editing; delete. |

---

## 10. Open Questions

- [ ] GitHub issue number for the epic and for this ticket.

---

## 11. References

- Prior art: `tests_public_dashboard_access.py` and `TenantIsolationTestCase`
  for tenant tests.
- Related: VIZ-019 (embedded dashboards), VIZ-007 (publish snapshot),
  VIZ-018 (public dashboards).

---

## Approval

| Role | Name | Date | Status |
|------|------|------|--------|
| Developer | | | |
| Tech Lead | | | |
| Product | | | |
