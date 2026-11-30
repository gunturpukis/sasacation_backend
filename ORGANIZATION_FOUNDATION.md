# Sasacation --- Organization Foundation Implementation Specification

> Status: Implementation specification / draft pending repository and
> live-schema re-audit\
> Scope: Backend only\
> Principle: Evolve existing codebase; do not rewrite from scratch.

## 1. Purpose

Introduce organization-based tenancy so a travel operator can own a
workspace and manage access for its team. This is the first backend
foundation for the Sasacation Operator Workspace.

The organization model must coexist with current users, global roles,
partner/property functionality, hotel inventory, hotel bookings,
payments, and Flutter API contracts.

## 2. Scope boundary

### In scope

1.  Organization persistence.
2.  Organization membership persistence.
3.  Creator becomes organization owner.
4.  Authenticated organization create/list/detail APIs.
5.  Organization-scoped access middleware/service.
6.  Validation, error handling, and automated tests.
7.  Migration and backward-compatibility documentation.

### Out of scope

-   Invitations and email delivery.
-   Full role/permission administration UI.
-   Packages, departures, package bookings, participants.
-   Midtrans/payment schema or webhook changes.
-   Flutter UI changes.
-   Next.js Operator Workspace implementation.
-   Replacing the global user role system.
-   Replacing `properties` or `hotels`.

Do not expand scope without explicit approval.

## 3. Required audit before implementation

The previous review identified a Node.js + Express 4 + CommonJS backend,
PostgreSQL through `pg`, JWT authentication, and migration scripts under
`src/config`. These observations may be stale.

Before coding, inspect: - Current branch, commit, `git status`, and
repository instructions. - `package.json` scripts and dependencies. -
`src/index.js` route mounting. - Existing auth middleware and `req.user`
shape. - Existing route/controller/service/validation/error
conventions. - Database connection and transaction helpers. - Actual
`users` table definition and ID type. - Existing migration
naming/order/idempotency conventions. - Existing partner middleware and
`properties` ownership model. - Existing test setup and fixtures. -
Deployed schema where access is available; do not assume local
initialization equals production.

Deliver an audit report and proposed file list before modifying code. If
the task owner requests approval-first, stop and wait for approval.

## 4. Domain concepts

### Organization

A tenant/workspace representing a travel operator business.

Proposed fields, subject to schema audit: - `id`: use the repository's
established primary-key convention and compatible type. - `name`:
required display name. - `slug`: optional or required unique
URL-friendly identifier; define normalization and collision handling. -
`description`: nullable. - `status`: controlled lifecycle, initially for
example `active` or `suspended`. - `created_by`: FK to `users` using the
actual user ID type. - `created_at`, `updated_at`: follow existing
timestamp conventions.

### Organization membership

Associates a user with an organization and grants an organization-scoped
role.

Proposed fields: - `id` or composite key, following repository
conventions. - `organization_id`: FK to organizations. - `user_id`: FK
to users. - `role`: initially `owner`, `admin`, `operations`, `finance`,
or `staff`. - `status`: initially `active`; invitation states are out of
scope unless existing conventions require otherwise. - `created_at`,
`updated_at`.

Required invariant: one active membership per organization/user pair.
Enforce uniqueness at the database level, not only in application code.

A user can belong to multiple organizations and can hold different roles
in each. Do not mutate the user's global role to represent organization
membership.

## 5. Authorization rules

All endpoints in this specification require the existing authentication
middleware.

-   Organization creation: authenticated user only. The creator is
    automatically inserted as `owner` in the same database transaction
    as organization creation.
-   Organization list: return only organizations where the authenticated
    user has an active membership.
-   Organization detail: require active membership in that organization.
-   Missing/non-member organization should not disclose whether another
    tenant's organization exists; choose a consistent 404/403 policy
    aligned with existing API conventions.
-   Never authorize using only a client-provided organization ID.
-   Do not treat global `partner` role as automatic membership.
-   Do not replace or weaken existing `admin`/`partner` middleware
    behavior for legacy routes.

For this first slice, membership checks may be implemented as a small
middleware/service that can later support permission checks. Avoid
creating an elaborate generic policy engine before there are concrete
use cases.

## 6. Proposed API contract

Adapt paths, response envelopes, validation libraries, and naming to
actual backend conventions. These are target semantics, not claims about
existing endpoints.

### `POST /api/organizations`

Authentication required.

Example request:

``` json
{
  "name": "Example Travel",
  "slug": "example-travel",
  "description": "Travel operator workspace"
}
```

Behavior: 1. Validate and normalize input. 2. Create organization. 3.
Create owner membership for `req.user.id`. 4. Commit both writes
atomically. 5. Return the created organization and the creator's
membership role.

Do not accept `created_by`, owner user ID, or privileged role from the
request body.

### `GET /api/organizations`

Authentication required.

Return only organizations with active membership for the current user.
Include the caller's membership role/status where useful. Apply
pagination if consistent with existing list APIs.

### `GET /api/organizations/:organizationId`

Authentication and active membership required.

Return organization details and caller's membership role. Do not expose
private data from unrelated organizations.

### Response and error behavior

Follow existing API response conventions. At minimum distinguish: - 400:
invalid input. - 401: missing/invalid authentication. - 404 or 403:
organization unavailable to caller, following a consistent
anti-enumeration policy. - 409: unique slug or membership conflict, if
that is the established convention. - 500: unexpected server error
without internal details.

## 7. Database migration requirements

The exact SQL must be designed only after inspecting actual schema
conventions.

Required: - Foreign keys to the correct `users` primary-key type. -
Unique constraint for organization slug if slug is globally unique. -
Unique constraint on `(organization_id, user_id)`. - Indexes supporting
membership lookup by `user_id` and organization membership listing. -
Appropriate delete/update behavior, explicitly reasoned about. -
Transactional migration where supported. - Safe handling of existing
rows and deployment order. - Rollback or recovery notes.

Do not: - Change `users` global roles. - Rename or repurpose
`properties`. - Automatically create organizations for every partner
user. - Backfill organization ownership from global role alone. - Alter
existing hotel booking/payment relationships. - Assume
`payments.booking_id` can reference package bookings.

## 8. Suggested implementation boundaries

Use the actual repository structure; do not force these names if current
conventions differ. Possible components: - Migration under the existing
`src/config` migration convention. - Organization routes. - Organization
controller. - Small organization service/repository if the existing
architecture uses these layers. - Organization membership/access
middleware or service. - Tests under the current test convention. -
Route registration in the existing central router/bootstrap.

Avoid unrelated directory reorganizations.

## 9. Transaction and failure handling

Organization creation and owner membership creation must be atomic: - If
organization insert fails, no membership remains. - If membership insert
fails, organization creation is rolled back. - Release checked-out DB
clients in `finally`. - Use the repository's transaction helper if one
exists. - Handle unique slug conflicts predictably. - Do not return
success until the transaction commits.

## 10. Test plan and acceptance criteria

### Authentication

-   Unauthenticated requests cannot create/list/read organizations.
-   Authenticated user can create an organization.

### Membership

-   Creator receives `owner` membership.
-   Organization and owner membership are created atomically.
-   User can belong to more than one organization.
-   Duplicate membership cannot be inserted.

### Tenant isolation

-   User A can list only organizations where A is an active member.
-   User A cannot read Organization B when A is not a member.
-   Guessing/changing `organizationId` does not bypass access checks.
-   Global `partner` role alone does not grant organization access.

### Compatibility

-   Existing auth behavior remains unchanged.
-   Existing partner/property routes remain operational.
-   Existing hotel booking and payment routes remain untouched.
-   Existing Flutter API contracts remain unchanged.

### Quality

-   Migration applies against a representative schema.
-   Tests cover success, validation, conflicts, authorization, and
    rollback.
-   Lint/test commands are run and results reported.
-   No secrets or personal data are added to logs.

## 11. Definition of done

The task is complete when: 1. Current implementation and schema have
been audited. 2. Approved additive migration is implemented. 3.
Organization create/list/detail endpoints work. 4. Creator is owner
atomically. 5. Membership access is enforced server-side. 6.
Cross-tenant tests pass. 7. Legacy routes and contracts are preserved.
8. Documentation and final diff report are provided.

## 12. Open decisions

Resolve during audit/design review, not by guessing: - Whether slug is
mandatory and whether it is globally unique. - Exact organization status
lifecycle. - Whether suspended organizations are hidden or returned with
restricted access. - Whether organization deletion is soft-delete
only. - Whether organization IDs are UUID, integer, or another existing
convention. - Whether API route prefix should remain `/api` for this
first slice or align with a versioned API strategy. - Exact response
envelope and validation/error conventions.

## 13. Execution prompt for OpenCode

Paste this prompt after placing this file and the backend `AGENTS.md` in
the backend repository:

> Read `AGENTS.md`, `SASACATION_MASTER_SPEC.md` (if available), and
> `docs/implementation/ORGANIZATION_FOUNDATION.md`.
>
> Task: implement the Organization Foundation within the scope of this
> specification.
>
> First perform an audit only. Do not modify code or database files yet.
> Report the current architecture, actual user/schema conventions, auth
> behavior, migration approach, proposed files, API contract mapping,
> backward-compatibility risks, and test plan. Identify anything in this
> specification that conflicts with the current repository.
>
> Wait for approval before implementation.
>
> Mandatory: evolve the existing codebase; do not rewrite from scratch.
> Do not implement packages, departures, package bookings, payment
> changes, or Flutter UI as part of this task.
