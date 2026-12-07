# Feature Design Document — Onboarding Wizard Logo (sent with /register)

> **Purpose**: Let a visitor pick a workspace logo **during the [[LP-002]]
> onboarding wizard** and have the new workspace show it. The logo is sent as a
> data URL **with the `/register` call** and stored on the tenant server-side at
> creation time. Design over two shipped systems ([[LP-002]] wizard + [[MT-026]]
> tenant logo) — one additive, optional, bounded field on an existing endpoint;
> **no new endpoint, no new public surface, no model/migration change**.

---

## Feature: Onboarding Wizard Logo — Carried on /register

**Task ID**: LP-005
**Author**: Iwan Firmawan
**Date**: 2026-12-04 (rev. 2 — **pivot during QA**: the original design held the
logo client-side and uploaded it at the first authenticated landing. That cannot
work: the wizard runs on the **base domain** but the activation link, activation,
auto-configure and workspace all live on the **workspace subdomain**
(`user_web_url` → `tenant_web_url`), a different origin. `localStorage` is
per-origin, so the pending logo written by the wizard is invisible where the
upload would happen — the logo stayed in base-domain storage and never uploaded.
The fix (this revision): carry the logo **in the `/register` payload**; the
privileged register view decodes and stores it on the tenant immediately, which
survives the origin hop for both multi-tenant and single-host installs. The
deferred `/onboarding/logo` screen + `Activate` branch are **removed**.)
**Status**: Draft
**Depends on**: [[LP-002]] (wizard, two-phase register→activate→auto-configure,
`Tenant.meta`, name-based step machine), [[MT-026]] (`Tenant.logo`,
`POST /upload/logo`, `PUT /tenant/branding`, `tenant-info.logo` — all shipped).

---

## 1. Context & Problem Statement

```
Currently:
- LP-002's wizard collects workspace fields while the visitor is ANONYMOUS,
  POSTs /register at the final step, then (after the email-activation link)
  auto-drives /register/configure UNATTENDED from server-side Tenant.meta
  (Activate.jsx::autoConfigure) — no user is present at configure time, and the
  link may be opened on a different device.
- MT-026 ships tenant logo end to end, but every write path is authenticated:
  POST /upload/logo is gated to the workspace superadmin, PUT /tenant/branding
  is IsAuthenticated, and the /configure `logo` field takes an already-uploaded
  path string. The only UIs that set a logo are the post-auth Configure.jsx and
  the Workspace Settings BrandingModal.
- So a brand-new workspace created through the wizard always starts with the
  default Akvo logo; there is no way to choose one during onboarding.

Goal:
- Add an OPTIONAL logo step to the wizard and have the new workspace show the
  chosen logo. Send the picked logo (a data URL) WITH the /register call; the
  privileged register view decodes and stores it on the tenant at creation time.
  Register is already public + Turnstile-protected, so this adds no new surface.
  This survives the base-domain -> workspace-subdomain origin hop that killed the
  client-storage approach (see rev. 2). Never block sign-up on a logo problem.
```

---

## 2. Requirements

### User Acceptance Criteria
- [ ] The wizard has an **optional, skippable** logo step (after the org step):
      pick an image, see a preview, replace or remove it, with inline type/size
      validation (PNG/JPG, ≤ 2 MB — mirrors MT-026).
- [ ] Finishing the wizard sends the logo with `/register`; the visitor still
      gets the "check your email" screen as today.
- [ ] After activation the new workspace already shows the chosen logo (header,
      login, admin console — wherever MT-026 shows it); no extra step.
- [ ] If no logo was picked, nothing changes — the workspace uses the default
      logo, still settable later in Workspace Settings.

### Technical Acceptance Criteria
- [ ] **One optional input** on the existing `POST /register`: a `logo` data
      URL. It is **not** a serializer field (a serializer field would 400 the
      whole sign-up on a null/non-string/oversized value); the view reads it from
      `request.data`. No new endpoint, **no new public surface** (register is
      already public + Turnstile), no model or migration change (`Tenant.logo`
      already exists, MT-026).
- [ ] `_save_tenant_logo` is fully defensive — non-string, oversized (> ~3 M
      chars), wrong mime, or undecodable all mean "no logo". A valid one is
      decoded, re-checked (≤ 2 MB), written via the existing `upload_file` helper
      to the `logo` folder, and set on `tenant.logo`. **Non-fatal**, outside the
      create transaction: a logo problem is logged and skipped, never failing
      sign-up.
- [ ] The logo rides `/register`, **not** `meta` (too large for the bounded meta)
      and **not** `/configure` (which runs cross-origin, unattended). It survives
      the base-domain → subdomain hop because it is stored at register time.
- [ ] The wizard keeps the picked logo as a data URL in a **dedicated**
      localStorage key for in-wizard resume (same origin); cleared on successful
      register and on "Start over". Every access in try/catch.
- [ ] Frontend passes eslint (curly, no-undefined, prefer-arrow-callback,
      prettier); backend passes `flake8`. i18n (en/es/fr, en fallback) for the
      new step chrome.

---

## 3. Data Model Changes

**None.** `Tenant.logo` (CharField path) and its migration already exist
([[MT-026]], migration `0013_tenant_logo`). No new fields, no migration, no
mobile/SQLite impact.

---

## 4. API Contract

**No new endpoints.** One existing endpoint gains one optional field.

| Method | URL | Purpose | Auth | Status |
|--------|-----|---------|------|--------|
| POST | `/api/v1/register` | Gains an optional `logo` data URL; the view decodes it and sets `tenant.logo` at creation (§4.1). | Public (Turnstile) | **Extended** |
| GET | `/api/v1/tenant-info` | Already returns `logo`; the workspace header renders with it. | Public | Existing (MT-026) |

### 4.1 `POST /register` — `logo` extension

```jsonc
// POST /register  (existing fields + one new optional field)
{
  "email": "...", "password": "...", "subdomain": "...",
  "name": "...", "language": "en", "captcha_token": "...",
  "meta": { … },
  "logo": "data:image/png;base64,iVBORw0KGgo…"   // NEW, optional
}
// 200 — unchanged body ("Check your email to activate your account")
```

- `logo` is **not** a serializer field. The view reads `request.data.get("logo")`
  and hands it to `_save_tenant_logo`, so a null / non-string / oversized value
  can never fail serializer validation and 400 the sign-up — it just yields no
  logo. (`DATA_UPLOAD_MAX_MEMORY_SIZE` is 50 MB, so a ~2.7 MB base64 body fits.)
- `_save_tenant_logo` guards type + length (≤ ~3 M chars) up front, then requires
  `image/png|jpeg|jpg`, base64-decodable, ≤ 2 MB decoded; it writes the bytes via
  the existing `upload_file(…, folder="logo")` helper and sets
  `tenant.logo = "/logo/<uuid>.<ext>"`.
- **Non-fatal**: run outside the create transaction in a `try/except` — a bad or
  oversized logo is logged and skipped, never failing sign-up.
- `meta` is **not** used for the logo (the image far exceeds meta's 4 KB bound);
  `/register/configure` is **unchanged**.

---

## 5. Decision Log

### D-1: Carry the logo on `/register` (not a deferred client-side upload)

**Options Considered**
1. In-wizard upload to a **new public/anonymous** endpoint; carry the path in
   `meta.logo`; `autoConfigure` applies it. (Opens a public upload surface:
   Turnstile, caps, isolated storage, orphan cleanup — the LP-003 risk.)
2. Logo only in post-auth Workspace Settings (MT-026.7) — not part of onboarding.
3. Capture in the wizard, hold client-side, upload at the first authenticated
   landing via the existing authenticated endpoints. **(rev. 1 — withdrawn.)**
4. **Send the logo as a data URL with the existing `/register` call; the
   privileged register view decodes and stores it on the tenant at creation.**

**Decision**: Option 4.

**Rationale**: Option 3 was implemented and failed QA: the wizard runs on the
**base domain** but activation/auto-configure/the workspace run on the
**workspace subdomain** (`user_web_url` → `tenant_web_url`), a different origin.
`localStorage` is per-origin, so the pending logo was never visible where the
upload would run — it stayed in base-domain storage and never uploaded. Carrying
it on `/register` stores it server-side **before** the origin hop, so it works
for multi-tenant and single-host alike. Register is already a public,
Turnstile-protected write, so an optional logo field adds no new surface; the
view decodes with privileges, so no authenticated `upload/logo` call is needed.

**Impact**: One additive serializer field + a non-fatal save in the register
view; the wizard adds `logo` to its register payload. The rev. 1
`/onboarding/logo` screen, its route, and the `Activate` branch are **removed**.

### D-2: Dedicated localStorage key for in-wizard resume only

**Decision**: Store the picked logo as a **data URL** under its own key
(`akvo_onboarding_pending_logo`), separate from `akvo_onboarding_draft`.

**Rationale**: Keeps the (larger) data URL out of the frequently-rewritten
draft, and lets the step restore its preview on a wizard reload. Same-origin only
(base domain); cleared on successful register and on "Start over".

### D-3: Non-fatal server-side logo handling

**Decision**: The register view decodes/stores the logo **outside** the create
transaction in a `try/except`; any failure (bad data URL, wrong mime, decode
error, > 2 MB, storage error) is logged and skipped — the workspace + superadmin
are still created and the activation email still sent.

**Rationale**: The logo is cosmetic and optional; it must never cost someone
their workspace. Mirrors LP-004's non-fatal starter-form clone.

### D-4: Validate on both sides; store as a path

**Decision**: The wizard validates type/size at pick time (fast feedback), and
the view **re-validates** mime + decoded size (the client is untrusted). Stored
as `tenant.logo = "/logo/<uuid>.<ext>"` via the existing `upload_file` helper —
the same shape MT-026's `upload/logo` + `tenant/branding` produce, so
`tenant-info` and the header render it unchanged.

---

## 6. Component / Backend Design

### 6.1 Flow

```mermaid
flowchart TD
    A[Wizard: optional Logo step<br/>pick file + preview + validate] -->|data URL in state + localStorage| B[... rest of wizard ...]
    B --> C[POST /register<br/>payload includes logo data URL]
    C --> D[register view: create tenant + superadmin]
    D --> E[_save_tenant_logo: re-validate,<br/>decode, upload_file, set tenant.logo<br/>non-fatal, outside txn]
    E --> F[send activation email → Done: check your email]
    F --> G[Email activation link on the workspace subdomain]
    G --> H[Activate.jsx: activate → session → autoConfigure → /control-center]
    H --> I[Workspace header shows tenant.logo via tenant-info]
```

### 6.2 Touchpoints

| File | Change |
|------|--------|
| `backend/api/v1/v1_users/serializers.py` | `RegisterSerializer` deliberately does **not** add a `logo` field (a comment says why); logo is read from `request.data` so it cannot 400 sign-up. |
| `backend/api/v1/v1_users/views.py` | `_save_tenant_logo(tenant, data_url)` — defensive (type/length guard), re-validate mime/size, base64-decode, `upload_file(ContentFile, folder="logo")`, set `tenant.logo`. Called in `register` from `request.data.get("logo")`, non-fatal. |
| `backend/api/v1/v1_files/functions.py` | `upload_file` now closes the staging file (flushing it) **before** `storage.upload` copies it — a small buffered logo was being stored as 0 bytes. |
| `backend/api/v1/v1_users/tasks.py` | `_purge_one` removes the tenant's logo file after a real (non-dry-run) purge commit, so an abandoned registration does not orphan storage. |
| `frontend/src/pages/onboarding/Onboarding.jsx` | Optional `"logo"` step after `"org"` (`INPUT_STEPS = 8`). Image picker + preview + replace + remove; the file input is `sr-only` (focusable, in the a11y tree) with a `focus-within` ring on the label. `submit()` adds `logo` to the register payload; the key is cleared on success and on "Start over". |
| `frontend/src/lib/i18n/{en,es,fr}/onboarding.json` | Chrome for the logo step (title, hint, choose/replace/remove, validation). en fallback; `i18n.test.js` parity. |

> **Removed vs rev. 1**: `OnboardingLogo.jsx`, the `/onboarding/logo` route, the
> `Activate.jsx` pending-logo branch, and the post-landing screen's i18n strings.

### 6.3 State / storage

- `PENDING_LOGO_KEY = "akvo_onboarding_pending_logo"` — a single data-URL string
  for **in-wizard resume** only (same origin). Cleared on successful register and
  on "Start over". The authoritative copy is on the tenant after register.

---

## 7. Compatibility & Migration

### Backward Compatibility
- [x] `register` gains one optional field; `activate` / `configure` signatures
      unchanged. A client that sends no `logo` behaves exactly as before.
- [x] Manual `/configure` (Configure.jsx logo field) and Workspace Settings
      branding still work, independently.
- [x] Direct `/register` (no wizard) unaffected.

### Mobile App Impact
- [x] None. No sync endpoint, no SQLite change; web-only onboarding surface.

### Seeder/CLI Compatibility
- [x] Unaffected.

### Storage lifecycle
- [x] A logo is written at register time, before activation. If the
      registration is never completed, `purge_uninitiated_tenants` removes the
      logo file alongside the tenant (non-dry-run only), so no orphan remains.

---

## 8. Security Considerations

- [x] **No new surface** — the logo rides the existing `/register`, already
      public and Turnstile-protected. No new or widened endpoint; no anonymous
      `upload/logo`.
- [x] **Server re-validation** — the client is untrusted: the view re-checks the
      mime (png/jpeg/jpg) and the **decoded** size (≤ 2 MB), and only accepts a
      `data:image/...;base64,...` URL. A bad/oversized logo is dropped.
- [x] **Bounded** — `_save_tenant_logo` rejects a value over ~3 M chars before
      decoding; the ≤ 2 MB decoded cap bounds what is written to storage.
- [x] **Cannot block sign-up** — because `logo` is not a serializer field, a
      null / non-string / oversized value never fails validation; it is just
      dropped. Handling is non-fatal and outside the create transaction, so it
      cannot roll back the workspace.
- [x] **No storage orphan** — an abandoned registration's logo file is removed
      when its tenant is purged (§7 Storage lifecycle).
- [x] **Tenant isolation** — the logo is written only to the tenant the register
      call just created; there is no path to set another tenant's logo.

---

## 9. Testing Strategy

| Test Type | Coverage |
|-----------|----------|
| Unit (backend) | `POST /register` with a valid logo → decoded, `upload_file` called, `tenant.logo` = `/logo/*.png`. (`RegisterLogoTestCase`, `upload_file` mocked.) |
| Unit (backend) | Malformed / null / non-string / oversized logo → `upload_file` not called, `tenant.logo` unset, **200** (sign-up never blocked). |
| Unit (backend) | No logo → `tenant.logo` unset, 200. |
| Unit (backend) | `upload_file` round-trips a small file's bytes (regression for the 0-byte flush bug). (`UploadFileBytesTest`) |
| Unit (backend) | Purge removes the tenant's logo file on a real purge; a dry run leaves it. (`tests_purge_uninitiated_tenants`, `storage.delete` mocked.) |
| Unit (frontend) | Logo step: type/size validation; pick writes the dedicated key + shows preview (button flips to "Replace"); step is optional (advance without a pick). (`Onboarding.test.js`) |
| Unit (frontend) | Step-count renumbering with the logo step present (`of 8`, skip `of 7`); i18n parity (`i18n.test.js`). |
| Integration | Full path on a local stack: pick logo → register (logo in payload) → activate → `tenant-info.logo` set → workspace header shows it. (`HTTP_HOST` override per CLAUDE.md for the workspace host.) |

---

## 10. Open Questions — resolved 2026-12-04

- [x] **Where is the logo captured / uploaded?** **Sent with `/register`** (D-1,
      rev. 2). The rev. 1 "upload at first authenticated landing" was withdrawn
      after QA proved the base-domain → subdomain origin hop breaks per-origin
      client storage.
- [x] **Logo step position** in `STEPS`: **after `"org"`** → `["category",
      "forms", "org", "logo", "place", "address", "language", "admin"]`, so
      `INPUT_STEPS = 8`. The step-count assertions in `Onboarding.test.js` move
      (`of 7`→`of 8`, skip `of 6`→`of 7`); all related frontend tests updated.
- [x] **Replace / remove in the wizard step?** **Yes.** The step lets the visitor
      replace or remove the picked image before continuing.

---

## 11. References

- [[LP-002]] (wizard, name-based step machine, `Activate.jsx::autoConfigure`,
  onboarding i18n namespace), [[LP-004]] (starter-forms step precedent),
  [[LP-001]] (public shell, scoped Tailwind), [[LP-003]] (why a public upload
  surface is deliberately avoided here).
- [[MT-026]] (`Tenant.logo` + migration; `tenant-info.logo`; the header /
  Configure.jsx / BrandingModal rendering the logo).
- Code: `backend/api/v1/v1_users/serializers.py` (`RegisterSerializer.logo`),
  `backend/api/v1/v1_users/views.py` (`_save_tenant_logo`, `register`),
  `backend/api/v1/v1_files/functions.py` (`upload_file`, reused),
  `frontend/src/pages/onboarding/Onboarding.jsx` (logo step + register payload),
  `backend/api/v1/v1_users/tests/tests_onboarding_starter_forms.py`
  (`RegisterLogoTestCase`).
- `user_web_url` → `tenant_web_url` (`backend/utils/tenant_host.py`) — the
  subdomain activation host that makes the origin hop, the crux of rev. 2.

---

## Approval

| Role | Name | Date | Status |
|------|------|------|--------|
| Developer | Iwan Firmawan | 2026-12-04 | Draft |
| Tech Lead | | | |
| Product | | | |
