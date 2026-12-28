# Feature Design Document

> **Purpose**: Use this template when planning new features that require data model changes, API design, or architectural decisions. Complete this document BEFORE implementation begins. Claude can read this document for context during implementation.

---

## Feature: FB-019 — Form Library Import (import a form file as a template)

**Task ID**: FB-019 (issue #633, branch `feature/633-form-library-import-form-json`)
**Author**: Iwan (with Claude)
**Date**: 2026-12-09
**Status**: Approved

---

## 1. Context & Problem Statement

```
Currently:
- The Form Library console (FB-018) gives curators two ways to create a
  template: "Promote from workspace" (snapshot an existing workspace form) and
  "From scratch" (author in the Form Builder on the /admin host).
- FB-007 (JSON) and FB-016 (XLSForm) already provide a full, validated,
  async file-import pipeline for WORKSPACE forms: ImportFormModal → preflight
  → confirm → job → poll → done, via POST /manage/forms/import[/xlsform].
- That pipeline stamps the new form's tenant from the caller and, for a
  tenant-less curator, already produces a tenant-less form in draft — but it
  never tags meta.template=true, so an imported form does NOT surface in the
  catalog. There is no UI entry to import a file as a template.

Goal:
- Add a third creation path to the Library console — "Import from file" —
  that turns an uploaded FB-007 JSON or FB-016 XLSForm into a Library TEMPLATE
  (tenant-less, meta.template=true, draft), curator-only.
- Reuse the existing import pipeline and ImportFormModal; do not re-implement
  parsing, validation, copying, or the job machinery.
```

This is a thin *entry + one-bit tag* layer on top of FB-007/FB-016 and FB-018.
The only backend behaviour that does not already exist is: tag the imported
registration root `meta.template=true` and gate the import on a curator — the
normal `create_or_update` id handling is kept. Everything else (tenant-less
stamping, draft status, parent
resolution, validation, async job, polling) is reused unchanged.

### Current state (verified in codebase)

- `import_form_definition(..., mode="create_copy")` takes the create path with
  `force_new_id=True` and honours the resolved parent
  ([functions.py:1579](../../backend/api/v1/v1_forms/functions.py#L1579),
  [functions.py:1640](../../backend/api/v1/v1_forms/functions.py#L1640)).
- `_apply_import_create_path` sets `status=draft`, `created_by=user`,
  `tenant=getattr(user, "tenant", None)` (→ **NULL** for a tenant-less
  curator), and **does not set `meta`** — the single gap.
- The **XLSForm** import job already calls `import_form_definition(...,
  mode="create_copy")` and the endpoint already requires `parent_id` for
  monitoring ([tasks.py:159](../../backend/api/v1/v1_forms/tasks.py#L159),
  [views.py:1790](../../backend/api/v1/v1_forms/views.py#L1790)).
- The **JSON** import job uses `mode = info.get("mode", "create_or_update")`
  ([tasks.py:45](../../backend/api/v1/v1_forms/tasks.py#L45)); the modal lets
  the user pick `create_copy`.
- `_resolve_import_parent` scopes the parent lookup to `Forms.objects.for_user(user)`
  ([functions.py:1657](../../backend/api/v1/v1_forms/functions.py#L1657)) —
  for a tenant-less curator that is exactly the tenant-null template rows, so a
  monitoring import's parent can only be a **template**, never a workspace form.
- Import endpoints are gated `FormBuilderAccess(form_create)`
  ([views.py:705-724](../../backend/api/v1/v1_forms/views.py#L705-L724)); a
  tenant-less platform admin passes via the FB-018 `FormBuilderAccess` bypass,
  so a curator can already reach them.
- `ImportFormModal` ([ImportFormModal.jsx](../../frontend/src/pages/form-builder/components/ImportFormModal.jsx))
  hard-codes the workspace done-navigation (`/control-center/form-builder/{id}/edit`)
  and always renders the JSON "update existing form / create copy" mode radio
  when a form-id match is reported.

---

## 2. Requirements

### User Acceptance Criteria
- [ ] A curator sees **Import from file** as a third item in the console's
      "+ New template" dropdown (beside Promote / From scratch).
- [ ] The curator can import a FB-007 **JSON** or FB-016 **XLSForm** file; the
      upload → preflight → confirm → progress → done flow is the familiar one.
- [ ] A successful import produces a **new draft template** in the catalog
      (registration root, or a monitoring sub-row under its chosen parent),
      visible to the curator immediately; categories can be assigned right in
      the import modal's success step (optional) or later via the inline
      Categories cell, and the template is published via the existing Form Builder.
- [ ] Importing a **monitoring** form requires the curator to pick a **published
      registration template** as parent; an orphan monitoring template cannot
      be created.
- [ ] A workspace user (non-curator) cannot create a template by import.

### Technical Acceptance Criteria
- [ ] Import-as-template uses `create_or_update`: the form id is **preserved**
      on first import and the matching template is **updated in place** on
      re-import (no duplicate). JSON carries the id natively; XLSForm recovers
      it from settings `form_id="form_{id}"` (non-numeric → fresh form).
- [ ] The created **registration root** is tagged `meta.template=true`;
      imported monitoring children are **not** tagged (discovered via the
      `parent` FK, per FB-018).
- [ ] The template is tenant-less (`tenant=NULL`) and `status=draft`.
- [ ] All FB-007/FB-016 server-side validation applies unchanged; the
      template path adds no new validation rules.
- [ ] No data-model migration (reuses `Forms.meta` from FB-018).
- [ ] No mobile / SQLite impact.

---

## 3. Data Model Changes

### New Models

None.

### Modified Models

| Model | Change | Reason |
|-------|--------|--------|
| — | none | `Forms.meta` (FB-018) already carries `meta.template`; import only writes it |

### Migration Strategy

```python
# No migration. meta.template is written at runtime by the import task on the
# created registration root, identical to the value FB-018's create() writes
# for a from-scratch curator template.
```

---

## 4. API Contract

No new routes. One optional multipart field, `as_template`, is added to the
two existing import actions; it is honoured **only** for a curator and does two
things: require a curator and tag the registration root. Mode stays
`create_or_update` (id-lock) for both formats: JSON carries the id natively;
XLSForm recovers it from settings `form_id="form_{id}"` (non-numeric → fresh).

### Endpoints

| Method | URL | Change | Auth |
|--------|-----|--------|------|
| POST | `/api/v1/manage/forms/import` | accept `as_template=true` | `form_create` + **in-body `IsCurator` when `as_template`** |
| POST | `/api/v1/manage/forms/import/xlsform` | accept `as_template=true` | `form_create` + **in-body `IsCurator` when `as_template`** |
| POST | `/api/v1/manage/forms/import/preflight` | unchanged (advisory; curator already passes) | `form_create` |
| POST | `/api/v1/manage/forms/import/xlsform/preflight` | now also returns `match` (id-lock warning, same shape as JSON) | `form_create` |
| GET | `/api/v1/manage/forms/import/status/{task_id}` | unchanged | `form_create` |

Behaviour when `as_template` is truthy:
1. If the caller is not a curator (`is_platform_admin` and `tenant_id is None`)
   → `403` (in-body check, mirroring the existing in-body `form_edit` gate at
   [views.py:1698](../../backend/api/v1/v1_forms/views.py#L1698)).
2. `mode` is `create_or_update`: the file's form id is preserved on first
   import and the matching template (scoped to the curator's tenant-null rows
   via `for_user`) is updated in place on re-import. JSON carries the id
   natively; the XLSForm template job recovers it from settings
   `form_id="form_{id}"` (non-numeric → a fresh template is created).
3. `as_template` is stored in `Jobs.info`; the import task sets
   `meta={"template": True}` on the returned form **iff** it is a registration
   root (`parent_id is None`), then saves `update_fields=["meta"]`.

### Request/Response Examples

```jsonc
// POST /api/v1/manage/forms/import   (multipart)
//   file=<form.json>
//   as_template=true
// Response 200
{ "task_id": "q-task-abc123", "job_id": 77 }

// GET /api/v1/manage/forms/import/status/q-task-abc123
// Response 200 (first import preserves the file id; re-import → "updated")
{ "status": "done",
  "form": { "id": 1781169836775, "name": "JMP Core WASH Household",
            "action": "created" } }

// POST /api/v1/manage/forms/import/xlsform   (multipart)
//   file=<form.xlsx>  form_type=monitoring  parent_id=901  as_template=true
//   → parent_id must reference a published registration TEMPLATE
//     (for_user(curator) = tenant-null rows); otherwise the job fails with
//     "parent_id {id} not found".
```

### Import sequence

```mermaid
sequenceDiagram
    participant U as Curator (FormLibraryConsole)
    participant M as ImportFormModal (asTemplate)
    participant API as FormBuilderViewSet
    participant Q as Django-Q worker
    participant DB as PostgreSQL

    U->>M: + New template → Import from file
    M->>API: POST import[/xlsform]/preflight (file)
    API-->>M: {valid, errors, warnings, match, parent}
    Note over M: template mode hides the "update existing" branch;<br/>monitoring → pick a published registration template
    M->>API: POST import[/xlsform] (file, as_template=true, [parent_id])
    API->>API: IsCurator? (mode stays create_or_update)
    API->>DB: Jobs.create(info={..., as_template:true})
    API->>Q: async_task(import[_xlsform]_job, job.id)
    API-->>M: {task_id, job_id}
    loop poll 2.5s
        M->>API: GET import/status/{task_id}
    end
    Q->>DB: import_form_definition(create_or_update) → (form, created|updated)
    Q->>DB: if as_template and form.parent_id is None:<br/>form.meta={"template":true}
    Q->>DB: Jobs.status=done, result={form_id, action}
    API-->>M: {status: done, form}
    M->>U: success → refresh console table (new draft template)
```

---

## 5. Decision Log

### D-1: Flag on the existing import endpoints, not new library routes

**Options Considered**:
1. Add curator-only `/manage/library/import[/xlsform]` actions that duplicate
   the import view bodies with `as_template` baked in.
2. Add an optional `as_template` field to the existing `import_definition` /
   `import_xlsform` actions, guarded in-body by `IsCurator`.

**Decision**: Option 2.

**Rationale**: The template path differs from the workspace path by exactly a
one-bit tag + a stricter permission (mode unchanged). Option 1 copies
two long multipart view bodies (size cap, parse, validate, storage, job
dispatch) to change one bit — the opposite of the FB-018 "thin layer" mandate.
Option 2 adds ~15 lines across view + task, no new routes, and reuses the whole
async pipeline. The one cost — two trust levels on one endpoint — is contained
by an explicit in-body `IsCurator` check, the same pattern the endpoint already
uses for its in-body `form_edit` gate on the update path.

**Impact**: `import_definition` / `import_xlsform` gain an `as_template` branch;
`Jobs.info` gains `as_template`; `import_form_job` / `import_xlsform_job` set
`meta.template` on the root. No URL, serializer-route, or permission-map change.

### D-2: Import preserves the file's form id and updates on re-import

**Options Considered**: (1) reuse `create_or_update` (a matching template id
updates in place — template env-sync); (2) force `create_copy` (always a fresh
template).

**Decision**: (1) `create_or_update` (JSON). This supersedes the earlier
always-new choice.

**Rationale**: The library's value case includes maintaining a canonical
template and syncing an updated definition onto the *same* template across
environments (staging→prod), i.e. FB-007's US-3. Preserving the file's form id
on first import and updating the matching template on re-import gives exactly
that, and avoids silent duplicate templates piling up on every re-upload. The
R-1 false-match risk (an unrelated template sharing the id) is negligible for
the editor's timestamp ids (e.g. `1796785355178`); the modal still shows a
"this will update template X" warning before the curator confirms.

**Impact**: template JSON import uses `create_or_update` (not `create_copy`);
the modal shows a template-specific "update existing" warning on an id match
(the FB-007 create-copy mode radio stays hidden). **XLSForm** gets the same
id-lock: the akvo exporter writes the pk as settings `form_id="form_{id}"`, so
the parser recovers it (`_parse_form_id`, strip `form_` → int; non-numeric /
hand-authored → `None`) and the template XLSForm job also runs
`create_or_update`. Workspace XLSForm import stays `create_copy` (it lacks the
in-body `form_edit` gate the update path needs).

### D-3: Monitoring import requires a published registration TEMPLATE parent

**Decision**: a monitoring file can be imported, but only as a child of an
existing **published registration template**; the curator selects it (FB-007's
parent step), and the imported child's `parent_id` is set to it.

**Rationale**: FB-018 forbids orphan monitoring templates (browse lists
registration roots only; monitoring appear as sub-rows). `_resolve_import_parent`
already scopes the parent to `for_user(curator)` = tenant-null rows, so the
picker can only ever resolve to a template — a workspace form can never become
the parent. The monitoring child is left untagged; it is reached via the FK.

**Impact**: the modal's parent `<Select>` (already hitting
`/manage/forms?type=registration`, which returns the curator's templates) must
filter to **published** registrations for the parent list.

### D-4: Entry lives in "+ New template", curator-only; done stays in console

**Decision**: add "Import from file" to the existing dropdown. On success,
**close the modal and refresh the console table** (OQ-1) — no redirect to the
workspace builder; the new draft is worked on from the console like any other
template. The success step also offers "Edit template" →
`/admin/form-library/{id}/edit` and an **optional category multi-select**
(OQ-2): for a registration root it posts to the existing curator-only
`POST /manage/forms/library/{id}/categories` ([views.py:968](../../backend/api/v1/v1_forms/views.py#L968))
once the template exists, so the curator can tag it at import time instead of
hunting the new row. Skipping it is fine — the inline Categories cell still
works later. No category step for a monitoring import (categories live on the
root). In template mode the FB-007 create-copy mode radio stays hidden;
instead, on a form-id match, a template-specific warning tells the curator the
re-import will **update** the matched template X (OQ-3, D-2).

**Rationale**: consistency with the other two creation paths, which all start
from that dropdown and stay on the `/admin` host; the category step reuses an
endpoint that already exists, adding no backend surface.

---

## 6. Type/Constant Mappings

Reuses FB-007/FB-016 mappings (question `type` strings, `FormTypes`,
`JobStatus`, `JobTypes.import_form`). No new constants.

| Frontend/Editor | Backend | DB |
|-----------------|---------|----|
| `as_template=true` (curator) | `Jobs.info["as_template"]` → `form.meta["template"]=True` | `form.meta = {"template": true}` |
| import done, `action` | `"created"` (first import) / `"updated"` (re-import by id) | — |

---

## 7. Compatibility & Migration

### Backward Compatibility
- [x] Existing API consumers unaffected — `as_template` is optional; omitted =
      today's workspace behaviour, unchanged.
- [x] Existing data preserved — no schema change; no existing form gains
      `meta.template`.
- [x] CLI/seeders unaffected (seeder uses `import_form_definition` directly and
      passes no `as_template`).

### Mobile App Impact
- [x] Sync endpoints affected: none. Templates are draft + tenant-less; only
      published tenant forms bundle to mobile.
- [x] SQLite schema changes: no.
- [x] Version detection: n/a.

### Seeder/CLI Compatibility
- [x] Existing seeders work unchanged.
- [ ] New seeder commands: none.

---

## 8. Security Considerations

- [x] **Permission model**: `as_template` is honoured only for a curator
      (`is_platform_admin` and `tenant_id is None`), enforced in-body → `403`
      otherwise. A workspace user cannot create a template (and could not make a
      tenant-less form anyway — tenant is stamped from the caller).
- [x] **Input validation**: unchanged full FR-6 suite (size cap, schema,
      intra-file refs, unknown types) runs server-side on preflight and job;
      `as_template` adds no file-content trust.
- [x] **Tenant isolation**: import runs as the tenant-less curator; parent
      resolution and any id lookup stay `for_user`-scoped to tenant-null
      template rows. No cross-tenant read or write is introduced.
- [x] **No new attack vectors**: no new routes, no dynamic eval, no URL fetch.
      The id-match that drives update-in-place is scoped to `for_user`
      (tenant-null template rows), so a curator import can only ever update a
      template, never a workspace form; the modal warns before updating a
      matched template (R-1 false-match, negligible for timestamp ids).

---

## 9. Testing Strategy

| Test Type | Coverage |
|-----------|----------|
| Unit | Import task sets `meta.template=true` on a registration root when `as_template`; leaves `meta` untouched (child discovered via FK) for a monitoring import; never tags when `as_template` absent. |
| Integration (backend) | Curator `POST /import` with `as_template=true` → `tenant=NULL`, `status=draft`, `meta.template=true`, file id **preserved**, appears in `library_list`; **re-import of the same file updates that template in place** (`action="updated"`, no duplicate). |
| Integration (authz) | Non-curator with `as_template=true` → `403`; curator import of a **monitoring** file without a resolvable published-registration-**template** parent → job `failed` with the parent error; with a valid template parent → monitoring sub-row under it. |
| Integration (isolation) | A workspace form can never be selected as the parent of an imported monitoring template (parent list is `for_user(curator)` = tenant-null). |
| Frontend (RTL) | `ImportFormModal` in `asTemplate` mode hides the create-copy mode radio and, on a form-id match (JSON **or** XLSForm), shows the template-specific "will update X" warning; done step offers "Edit template" → `/admin/form-library/{id}/edit`; console "+ New template" → "Import from file" opens it. |

Commands: `./dc.sh exec backend python manage.py test api.v1.v1_forms`,
`./dc.sh exec -T frontend npx eslint <changed files>`, `cd frontend && npm run test:ci`.

---

## 10. Open Questions

All resolved (see D-4):

- [x] **Done-step target** → close + refresh the console table; offer an
      "Edit template" link. No redirect to the workspace builder.
- [x] **Category assignment** → optional multi-select on the modal's success
      step, reusing `POST /manage/forms/library/{id}/categories` (registration
      root only); no auto-category; inline cell remains available later.
- [x] **Preflight `match` display in template mode** → the create-copy radio
      is hidden; on an id match a template-specific "will update X" warning is
      shown (D-2 id-lock).

---

## 11. Implementation Plan (file touch list)

**Backend**
1. [x] `api/v1/v1_forms/views.py` — `import_definition` + `import_xlsform`:
   read `as_template`; if truthy require `IsCurator` (403 else) and add
   `as_template` to `Jobs.info`. Mode stays `create_or_update` (id-lock). The
   parse-and-gate is a shared helper `_curator_template_flag`; the preflight
   match block is a shared helper `_import_match_info`, now called by **both**
   the JSON and XLSForm preflights so a template re-import warns before
   overwriting a live template.
2. [x] `api/v1/v1_forms/tasks.py` — `_tag_template_if_requested` called by
   `import_form_job` + `import_xlsform_job`: if `info.get("as_template")` and
   `form.parent_id is None` → `form.meta = {**(meta or {}), "template": True}`.
3. [x] `api/v1/v1_forms/serializers.py` — `as_template` added to the import
   multipart serializers for drf-spectacular (optional bool).
4. [x] `api/v1/v1_forms/services/xlsform_import.py` — `_parse_form_id` recovers
   the pk from settings `form_id="form_{id}"`; `parse_xlsform` returns it and
   `build_form_payload` carries it under key **`id`** — the key
   `normalize_form_definition` reads as the pk. (Emitting it as `form_id`
   silently dropped the id and made every XLSForm re-import create a duplicate;
   that was the bug.) `tasks.py` `import_xlsform_job` uses `create_or_update`
   for the template path only.
5. [x] Tests — `tests_form_library_import.py` (10 tests: curator gate on JSON +
   XLSForm, job flagged `create_or_update`, tenant-less/draft/tagged root with
   file id preserved, re-import updates the same template in place, monitoring
   child not tagged, no-flag leaves `meta` untouched, `_parse_form_id` variants,
   `build_form_payload` carries form_id, **and a job-level test that runs
   `import_xlsform_job` with a `form_id="form_{id}"` workbook: `as_template`
   id-locks (created → updated, no dup), workspace path copies to a fresh id**).

**Frontend**
6. [x] `src/pages/form-builder/components/ImportFormModal.jsx` — optional props
   `asTemplate` (send `as_template=true`, hide the create-copy mode radio, show
   a template "will update X" warning on an id match in **both** the JSON and
   XLSForm review steps), monitoring parent list sourced from the library
   endpoint (published registration templates) with `page_size=100` so the
   published roots are not hidden behind the default page of 10, `onEdit`/`title`
   to replace the hard-coded `/control-center/...` done-navigation, and (template
   mode, registration root) an optional category multi-select on the success
   step that POSTs to `library/{id}/categories` and, on failure, reverts the
   optimistic Select and notifies (`useNotification`).
7. [x] `src/pages/admin/FormLibraryConsole.jsx` — "Import from file" in
   `newTemplateItems`; renders `<ImportFormModal asTemplate .../>` passing the
   loaded `categories` and `onEdit` → `/admin/form-library/{id}/edit`; on close
   `loadTemplates()` + `loadCategories()`.
8. [x] `lib/i18n/{en,fr,es}/ui.js` — strings for the menu item / modal title /
   category step / "will update X" warning / category-save error
   (+ ui-text snapshot updated).
9. [ ] Frontend RTL test — deferred: the changes are prop wiring over the
   existing modal (backend holds the gated logic, covered in §9), and the
   App-integration RTL suite is pre-existing-red on a d3-scale ESM load issue.

---

## 12. References

- Issue #633 (branch `feature/633-form-library-import-form-json`).
- Related design docs:
  - [FB-007-form-import-export.md](FB-007-form-import-export.md) — JSON import pipeline (reused).
  - [FB-016-xlsform-import.md](FB-016-xlsform-import.md) — XLSForm import pipeline (reused).
  - [FB-018-form-library.md](FB-018-form-library.md) — templates, `meta.template`, `IsCurator`, console.
  - [FB-015-form-import-tenant-isolation.md](FB-015-form-import-tenant-isolation.md) — why `for_user()` stays the boundary.
- Code:
  - `import_form_definition` / `_apply_import_create_path` / `_resolve_import_parent` — [functions.py](../../backend/api/v1/v1_forms/functions.py)
  - `import_definition` / `import_xlsform` / permission map — [views.py](../../backend/api/v1/v1_forms/views.py)
  - `import_form_job` / `import_xlsform_job` — [tasks.py](../../backend/api/v1/v1_forms/tasks.py)
  - `ImportFormModal` — [ImportFormModal.jsx](../../frontend/src/pages/form-builder/components/ImportFormModal.jsx)
  - `FormLibraryConsole` — [FormLibraryConsole.jsx](../../frontend/src/pages/admin/FormLibraryConsole.jsx)

---

## Approval

| Role | Name | Date | Status |
|------|------|------|--------|
| Developer | Iwan Firmawan | 2026-12-09 | Approved |
| Tech Lead | | | |
| Product | | | |
