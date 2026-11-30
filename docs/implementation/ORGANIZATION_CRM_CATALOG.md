# Organization CRM & Catalog — Implementation Notes (Fase 2)

> Status: **Implemented** (backend only) — 30 November 2026
> Depends on: `docs/implementation/ORGANIZATION_FOUNDATION.md`
> Principle: evolve existing codebase; additive only.

Scope implemented:

- 2A CRM: `customers`, `customer_notes`, `leads`
- 2B Catalog: `travel_packages`, `package_media`,
  `package_inclusions`, `package_exclusions`, `package_itinerary_days`,
  `package_itinerary_activities`
- organization-scoped APIs + role guard
- additive migrations + automated tests

Out of scope (unchanged): departures, package bookings, participants,
payments, operator workspace UI, Flutter UI.

## 1. Compatibility

- No existing table/route/middleware/contract modified.
- `itineraries` / `itinerary_items` (traveler, used by Flutter) are **not**
  reused or altered; package itinerary uses separate tables.
- `hotels`, `properties`, `bookings`, `payments`, `users` untouched.
- Tree under `/api/organizations` extended additively.

## 2. Migrations

Both are idempotent (`IF NOT EXISTS`), transactional, and additive only.

### `npm run db:migrate:org-crm` — `src/config/migrateOrgCrm.js`

`customers`
- id UUID PK, organization_id UUID FK `organizations` CASCADE,
  name NOT NULL, email, phone, source (default `manual`),
  traveler_user_id UUID FK `users` SET NULL, created_by UUID FK `users` SET NULL,
  created_at/updated_at.
- Indexes: `(organization_id)`, `(organization_id, email)`.

`customer_notes`
- id UUID PK, organization_id FK CASCADE, customer_id FK `customers` CASCADE,
  author_user_id FK `users` SET NULL, note NOT NULL, created_at.
- Indexes: `(customer_id, created_at DESC)`, `(organization_id)`.

`leads`
- id UUID PK, organization_id FK CASCADE, customer_id FK `customers` SET NULL,
  source, status `new|contacted|qualified|won|lost` (default `new`),
  assigned_user_id FK `users` SET NULL, next_follow_up_at, notes, created_by,
  created_at/updated_at.
- Indexes: `(organization_id,status)`, `(organization_id,next_follow_up_at)`,
  `(customer_id)`, `(assigned_user_id)`.

### `npm run db:migrate:org-catalog` — `src/config/migrateOrgCatalog.js`

`travel_packages`
- id UUID PK, organization_id FK CASCADE, title NOT NULL, slug,
  description, destination, status `draft|published|archived` (default `draft`),
  duration_days (>0), base_price `NUMERIC(14,2)` >= 0 default 0,
  currency default `IDR`, booking_cutoff_days >= 0, cancellation_policy,
  created_by, published_at, created_at/updated_at,
  `UNIQUE (organization_id, slug)`.
- Index: `(organization_id, status)`.

`package_media`, `package_inclusions`, `package_exclusions` — child of package
(CASCADE), with `sort_order`.

`package_itinerary_days` — `UNIQUE (package_id, day_number)`.

`package_itinerary_activities` — child of day (CASCADE), with `sort_order`.

### Impact & rollback

- Impact: new tables only; no backfill; no legacy query touched.
- Rollback (if feature removed; order matters):
  ```sql
  DROP TABLE IF EXISTS package_itinerary_activities;
  DROP TABLE IF EXISTS package_itinerary_days;
  DROP TABLE IF EXISTS package_exclusions;
  DROP TABLE IF EXISTS package_inclusions;
  DROP TABLE IF EXISTS package_media;
  DROP TABLE IF EXISTS travel_packages;
  DROP TABLE IF EXISTS leads;
  DROP TABLE IF EXISTS customer_notes;
  DROP TABLE IF EXISTS customers;
  ```

## 3. API

All routes require `Authorization: Bearer <JWT>` and pass `organizationAccess`
(active membership + active organization). Non-member → `404`.

### CRM (2A)

| Method | Path | Notes |
|---|---|---|
| GET | `/api/organizations/:id/customers?q=&limit=&offset=` | seach nama/email/phone |
| POST | `/api/organizations/:id/customers` | name wajib |
| GET | `/api/organizations/:id/customers/:customerId` | + notes |
| PATCH | `/api/organizations/:id/customers/:customerId` | field opsional |
| GET | `/api/organizations/:id/customers/:customerId/notes` | |
| POST | `/api/organizations/:id/customers/:customerId/notes` | note wajib |
| GET | `/api/organizations/:id/leads?status=&limit=&offset=` | |
| POST | `/api/organizations/:id/leads` | status default `new` |
| GET | `/api/organizations/:id/leads/:leadId` | |
| PATCH | `/api/organizations/:id/leads/:leadId` | status/assignee/follow-up |

Access: semua member aktif boleh baca/tulis CRM.

### Catalog (2B)

| Method | Path | Role |
|---|---|---|
| GET | `/api/organizations/:id/packages?status=&q=` | all members |
| POST | `/api/organizations/:id/packages` | owner/admin/operations |
| GET | `/api/organizations/:id/packages/:packageId` | all members (full detail) |
| PATCH | `/api/organizations/:id/packages/:packageId` | owner/admin/operations |
| POST | `/api/organizations/:id/packages/:packageId/publish` | owner/admin |
| POST | `/api/organizations/:id/packages/:packageId/archive` | owner/admin |
| POST/DELETE | `.../media[/:mediaId]` | owner/admin/operations |
| POST/DELETE | `.../inclusions[/:itemId]` | owner/admin/operations |
| POST/DELETE | `.../exclusions[/:itemId]` | owner/admin/operations |
| POST | `.../itinerary/days` | owner/admin/operations |
| PATCH/DELETE | `.../itinerary/days/:dayId` | owner/admin/operations |
| POST | `.../itinerary/days/:dayId/activities` | owner/admin/operations |
| PATCH/DELETE | `.../itinerary/activities/:activityId` | owner/admin/operations |

Package status is managed only via publish/archive (body `status` ignored on
create/update). Slug is optional, normalized to lowercase-hyphen, unique per
organization. Price is `NUMERIC(14,2)`, currency ISO-3 (default `IDR`) — no
floating-point arithmetic.

Errors: `400` validation, `403` insufficient org role, `404` not found /
cross-tenant, `409` duplicate slug/day_number, `500` generic (no internals).

## 4. Tests

- `tests/org-crm.test.js` — 9 tests: auth 401, non-member 404, customer CRUD,
  search, notes authorship, leads filter/patch, cross-tenant isolation.
- `tests/org-catalog.test.js` — 11 tests: auth/non-member, draft+IDR creation,
  unique slug per org (allowed across orgs), role guard (staff read-only,
  cannot publish/create), components (media/inclusions/exclusions/day/activity),
  update validation, publish/archive, cross-tenant, deletes.

Result: **20/20 pass** (`node --test tests/org-crm.test.js tests/org-catalog.test.js`).

Full suite (`npm test`): **74 pass / 11 fail**. All 11 failures are
`tests/money.test.js` because Midtrans sandbox credentials are not configured
(`/pay` → 500 in before-hook) — not runnable in this environment. All other
files pass (`organizations`, `org-crm`, `org-catalog`, `bookings-close`,
`reviews`, `loyalty`, `ai-features`).
