# Organization Foundation — Implementation Notes (Fase 1)

> Status: **Implemented** (backend only) — 30 November 2026
> Principle: evolve existing codebase; no rewrite of legacy domains.

Scope implemented:

- `organizations`, `organization_memberships` (persistence)
- organization access middleware
- create/list/detail APIs
- additive migration
- automated tests

Out of scope (unchanged): packages, departures, package bookings, payment
changes, Flutter UI, invitation/email flow, global role changes.

## 1. Compatibility statement

No existing table, route, middleware, or API contract was modified:

- `users` global roles (`user`, `admin`, `partner`) are untouched.
- `properties`, `hotels`, `bookings`, `payments` are untouched.
- Existing `/api/*` routes and Flutter contracts remain as-is.
- Only additive: two new tables, one new route mount, one npm script.

## 2. Migration

File: `src/config/migrateOrganizations.js`
Command: `npm run db:migrate:organizations`

Idempotent (`CREATE TABLE/INDEX IF NOT EXISTS`), runs inside a transaction,
and is safe to re-run. It is **additive only** — no `ALTER`/`DROP` on legacy
tables, so it cannot alter or delete existing rows.

### `organizations`

| Column | Type | Notes |
|---|---|---|
| id | UUID PK | `gen_random_uuid()` (same convention as `users`) |
| name | TEXT NOT NULL | display name |
| slug | TEXT UNIQUE NULL | optional; globally unique when present |
| description | TEXT NULL | |
| status | TEXT NOT NULL | `active` \| `suspended`, default `active` |
| created_by | UUID NULL | FK `users(id) ON DELETE SET NULL` |
| created_at / updated_at | TIMESTAMPTZ | default `NOW()` |

`created_by` is nullable + `SET NULL` so deleting a legacy user account is not
blocked by the new FK, and does not cascade-delete tenant data.

### `organization_memberships`

| Column | Type | Notes |
|---|---|---|
| id | UUID PK | `gen_random_uuid()` |
| organization_id | UUID NOT NULL | FK `organizations(id) ON DELETE CASCADE` |
| user_id | UUID NOT NULL | FK `users(id) ON DELETE CASCADE` |
| role | TEXT NOT NULL | `owner`/`admin`/`operations`/`finance`/`staff`, default `staff` |
| status | TEXT NOT NULL | `active` \| `suspended`, default `active` |
| created_at / updated_at | TIMESTAMPTZ | default `NOW()` |

Constraints/indexes:

- `UNIQUE (organization_id, user_id)` — one membership row per user per org.
- `idx_org_memberships_user(user_id)` — fast lookup "my organizations".
- `idx_org_memberships_org_status(organization_id, status)` — tenant listing.
- `idx_organizations_created_by(created_by)`.

### Impact & rollback

- Impact: two new tables + three indexes; no data migration/backfill; no change
  to existing queries because nothing references the new tables yet.
- Rollback (only if the feature is rolled back and the tables can be dropped):
  ```sql
  DROP TABLE IF EXISTS organization_memberships;
  DROP TABLE IF EXISTS organizations;
  ```
  Dropping `organization_memberships` cascades nothing else. Existing domains
  are unaffected.

## 3. API

Base path: `/api/organizations` (follows current `/api` convention, not `/v1`).
All endpoints require `Authorization: Bearer <JWT>` (`authMiddleware`).

### `POST /api/organizations`

Body: `{ "name": "Example Travel", "slug": "example-travel", "description": "..." }`
`slug`/`description` optional. `created_by` and `role` are **never** read from
the body — creator identity comes from the JWT and the role is forced to
`owner`.

- `201` → `{ success, data: { organization, membership, role: "owner" } }`
- `400` invalid `name`/`slug`/`description`
- `401` missing/invalid token
- `409` slug already used
- `500` generic error (no internal details)

Organization insert + owner membership insert happen in **one transaction**
(`BEGIN/COMMIT`, `ROLLBACK` on failure), so a failure leaves no orphan row.

### `GET /api/organizations?limit=50`

Returns only organizations where the caller has an **active membership**,
including the caller's `membership_role`/`membership_status`.
`limit` clamped to 1–100.

- `200` → `{ success, data: [ { ...org, membership_role, membership_status } ] }`
- `401` missing/invalid token

### `GET /api/organizations/:organizationId`

Requires active membership in that organization.

- `200` → `{ success, data: { organization, membership, role } }`
- `401` missing/invalid token
- `404` invalid UUID, non-member, unknown org, suspended org (anti-enumeration)

## 4. Authorization model

`src/middleware/organization.js`:

- `organizationAccess` — validates `:organizationId` is a UUID, then requires
  `organization_memberships.status='active'` AND `organizations.status='active'`
  for `req.user.id`. Non-members get `404` (never reveal existence). Attaches
  `req.organization` and `req.membership`.
- `requireOrganizationRole(...roles)` — reusable role guard for future
  organization-scoped endpoints. A user's global role (`partner`) grants **no**
  organization access.

## 5. Files

- `src/config/migrateOrganizations.js` — migration
- `src/controllers/organizationsController.js` — create/list/detail
- `src/middleware/organization.js` — access + role guard
- `src/routes/organizations.js` — routes
- `src/index.js` — route mount + root endpoint listing
- `package.json` — `db:migrate:organizations`
- `tests/organizations.test.js` — automated tests

## 6. Tests

Command: `node --test tests/organizations.test.js`

Covers: unauthenticated access (401), creator becomes `owner`, `created_by`
ignored from body, slug normalization, list scoping by active membership,
detail access, cross-tenant isolation (404), global `partner` role does not grant
access, staff-role access/reporting, multiple orgs per user, duplicate-slug 409
with no leftover row (atomicity), and input validation (400).

Result: **9/9 pass**.

Full suite (`npm test`): **54 pass / 11 fail**, where all 11 failures are in
`tests/money.test.js` because Midtrans sandbox credentials are not configured in
this environment (the `money.test` before-hook calls `/pay` → 500). All other
files (`organizations`, `bookings-close`, `reviews`, `loyalty`, `ai-features`)
pass. `money.test` is not runnable here until `MIDTRANS_SERVER_KEY` is set.
