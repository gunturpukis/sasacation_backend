# AGENTS.md --- Sasacation Backend

## Project context

This repository contains the Sasacation backend, currently audited as
Node.js + Express + PostgreSQL. It serves the Flutter Traveler App and
will also serve the separate Next.js Operator Workspace.

Read `SASACATION_MASTER_SPEC.md` before product- or architecture-level
changes. For Organization Foundation work, also read
`docs/implementation/ORGANIZATION_FOUNDATION.md`.

## Mandatory engineering principle

**Evolve the existing codebase; do not rewrite from scratch.**

1.  Audit the actual checked-out branch and current implementation
    before editing.
2.  Preserve existing routes, middleware, database tables, integrations,
    and client contracts unless a change is explicitly required and
    approved.
3.  Prefer additive migrations, new bounded modules, and
    backward-compatible API evolution.
4.  Reuse existing PostgreSQL `pg` access, validation, error handling,
    middleware, and migration conventions where appropriate.
5.  Do not introduce a new ORM, framework, language, or service
    architecture just for stylistic preference.
6.  Do not rename, repurpose, or drop legacy tables as a shortcut.
7.  Do not infer that a previously audited implementation is still
    current; inspect the source and live schema again.

## Existing-system compatibility

The reviewed backend uses Node.js, Express 4, CommonJS, PostgreSQL
through `pg`/SQL, JWT authentication, Firebase services, Midtrans, and
AI/RAG integrations. These are audit observations and must be verified
in the current checkout.

-   Preserve the existing JWT authentication contract and
    `authMiddleware`.
-   Existing global roles (`user`, `admin`, `partner`) are not
    substitutes for organization-scoped membership roles.
-   Existing `properties` and `hotels` domains must not be replaced by
    `organizations`.
-   Existing hotel `bookings` must remain operational; package bookings
    are a distinct domain unless a reviewed migration plan proves
    otherwise.
-   Existing `payments.booking_id` relationships must be inspected
    before connecting package bookings to payment infrastructure. Do not
    assume a new package booking ID can be written there.
-   Preserve Midtrans routes and webhook contracts while hardening
    behavior incrementally.
-   Keep existing AI/RAG and notification functionality working.

## Database and migrations

-   Inspect actual schema definitions, data types, constraints, indexes,
    migration scripts, and deployment process before writing SQL.
-   Follow the repository's existing migration conventions.
-   Prefer additive migrations with safe defaults and explicit
    rollback/operational notes.
-   Do not drop or rewrite tables, alter primary-key types, or perform
    destructive backfills without explicit approval.
-   Use transactions where supported and ensure migrations are safe to
    rerun when the existing convention expects idempotency.
-   Never assume production schema equals a local initialization script.
-   Do not backfill organization ownership based only on a user's global
    `partner` role. Ownership must be verified.
-   Use exact money representations; do not introduce floating-point
    money calculations. Indonesia-first transaction amounts should use
    IDR when the product contract specifies it.

## Organization tenancy and authorization

-   An organization is a tenant/business workspace, not a replacement
    for a user identity or legacy property.
-   A user may have different roles in different organizations.
-   Every organization-owned resource must be scoped to the authorized
    organization.
-   Every request must validate authenticated user + active membership +
    permission + resource ownership/scope.
-   Never trust a client-supplied `organizationId` without checking
    membership and resource scope.
-   Avoid IDOR: test cross-organization reads, updates, deletes, and
    nested resource access.
-   Do not use `partnerMiddleware` as a substitute for organization
    membership authorization.
-   Keep platform-admin privileges explicit and separate from
    organization roles.
-   Audit sensitive actions such as membership/role changes, package
    publication, price/capacity changes, booking overrides, and refunds.

## Payments and booking safety

-   Backend state is authoritative; client redirects are not proof of
    payment.
-   Verify gateway webhook signatures and deduplicate events.
-   Handle duplicate and out-of-order webhook events without duplicate
    side effects or state regression.
-   Use transactions/locking or safe conditional updates for inventory
    and payment state transitions.
-   Define reservation expiry and release capacity exactly once.
-   Do not equate booking cancellation with a completed gateway refund.
-   Do not change existing payment schema or Midtrans behavior without
    tracing all callers and constraints.

## API design

-   Preserve existing `/api` routes and response contracts.
-   Add new versioned routes when appropriate; do not silently change
    old semantics.
-   Validate request bodies, path parameters, and query parameters
    server-side.
-   Apply pagination and bounded filtering to list endpoints.
-   Use consistent error responses and avoid leaking stack traces,
    secrets, or internal SQL details.
-   Document authentication, authorization, tenant scope, status codes,
    and idempotency behavior.

## Tests and validation

Inspect `package.json`, test configuration, and existing tests before
choosing commands. The reviewed project had a `node --test tests/` test
script, but verify current scripts.

Add tests for: - Authentication and unauthenticated access. -
Organization membership and role permissions. - Cross-tenant
isolation. - Validation and not-found behavior. - Transaction rollback
and duplicate requests where relevant. - Backward compatibility of
affected legacy routes. - Payment/webhook idempotency and state ordering
when payment code changes.

Never claim tests passed unless they were run. Record skipped tests and
environmental blockers.

## Change workflow

1.  Inspect `git status`, branch, recent commits, and repository
    instructions.
2.  Trace relevant routes, controllers, services, middleware, SQL, and
    callers.
3.  Inspect the actual database schema before proposing migrations.
4.  Report existing behavior, proposed files, migration plan, API
    changes, compatibility risks, and tests.
5.  Wait for approval before implementation when the task requests an
    audit-first workflow or when changes are destructive/high-risk.
6.  Implement the smallest viable additive change.
7.  Run tests and inspect the final diff.
8.  Report changed files, migrations, commands/results, compatibility
    notes, and unresolved risks.

## Explicit non-goals unless requested

-   Do not rewrite Express into NestJS/Fastify.
-   Do not migrate JavaScript to TypeScript as an incidental cleanup.
-   Do not introduce Prisma or another ORM without an approved technical
    decision.
-   Do not split the backend into microservices for the MVP.
-   Do not rewrite hotel booking or payment flows to fit the new package
    domain.
-   Do not implement package booking/payment changes during the
    Organization Foundation task.
