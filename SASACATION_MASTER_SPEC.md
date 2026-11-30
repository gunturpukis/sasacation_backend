# SASACATION — Product & Existing-to-Target Architecture

> Version: 0.2-draft | Date: 24 November 2026  
> Direction: B2B2C travel operations platform | Market: Indonesia first  
> Strategy: evolve existing Flutter and Node.js repositories; do not rewrite.

## 1. Executive summary

Sasacation will evolve from a traveler-oriented travel app into a **B2B2C platform for travel operators**. Operators are the primary paying customers and manage customers, packages, departures, bookings, payments, and trip execution. Travelers remain the end users who discover packages, book, pay, receive updates, and access itineraries.

The first business wedge should be package-based travel operations for Indonesian operators. Do not initially attempt to become a full OTA with airline/GDS, hotel channel-manager, supplier settlement, and complex marketplace capabilities.

**Product statement:** Sasacation helps travel operators run their travel business end-to-end while giving travelers a consistent digital journey from discovery to post-trip engagement.

## 2. Documentation recommendation

Use this as a **single master handover document during planning**. As implementation grows, split it into focused documents:
- `docs/product/PRD.md`
- `docs/architecture/EXISTING_VS_TARGET.md`
- `docs/architecture/DOMAIN_MODEL.md`
- `docs/architecture/DATA_MODEL.md`
- `docs/architecture/API_CONTRACTS.md`
- `docs/architecture/SECURITY.md`
- `docs/delivery/ROADMAP.md`
- `docs/delivery/ADR.md`
- `docs/delivery/CHANGELOG.md`

This balances easy handover now with maintainability later. Keep `docs/README.md` as the index once the split happens.

## 3. Business model and users

| Actor | Role |
|---|---|
| Sasacation | Platform provider |
| Travel operator | Primary B2B customer |
| Operator staff | Owner, Admin, Sales, Operations, Finance, Guide |
| Traveler | B2C end user |
| Supplier/partner | Optional service provider; later scope |

Revenue hypotheses to validate: SaaS subscription, booking/service fee, paid AI tier, and later supplier marketplace commission. Do not hard-code pricing strategy into the schema until validated.

### Personas
- **Owner:** workspace, subscription, business settings, reporting.
- **Admin:** staff, roles, configuration.
- **Sales:** leads, customer records, booking follow-up.
- **Operations:** departures, manifests, logistics, tasks.
- **Finance:** invoices, payments, refunds, reconciliation.
- **Guide:** assigned trips, itinerary, permitted participant information.
- **Traveler:** discovery, booking, payment, trip information.

### Product surfaces
1. Operator workspace — web-first recommendation for dense back-office workflows.
2. Traveler Flutter app — discovery, package detail, booking, payment, itinerary, notifications, AI.
3. Backend API — business rules, identity, tenancy, booking, payment, operations.
4. AI services — traveler assistant and operator productivity.
5. Supplier portal — later, if validated.

## 4. MVP scope

| Capability | Scope | Priority |
|---|---|---|
| Organization workspace | Create organization, invite staff, role assignment | P0 |
| Identity/RBAC | Membership, organization context, permission checks | P0 |
| CRM | Customers, contact details, notes, lead status | P0 |
| Package catalog | Draft/publish, descriptions, destination, inclusions/exclusions, price | P0 |
| Itinerary builder | Day-by-day itinerary | P0 |
| Departures | Date, capacity, price, cutoff, status | P0 |
| Package booking | Booking, multiple participants, seat allocation, status history | P0 |
| Payment | IDR pricing, gateway status, webhook idempotency | P0 |
| Traveler app | Package discovery, booking, payment, itinerary | P0 |
| Trip operations | Manifest, staff/guide assignment, tasks, trip status | P1 |
| Notifications | Booking/payment/departure updates | P1 |
| Reporting | Bookings, collected revenue, outstanding payments, occupancy | P1 |
| AI copilot | Draft package/itinerary, customer response assistance | P2 |

Later scope: full OTA aggregation, airline/GDS, channel manager, automated supplier payout, multi-country tax, microservices, and autonomous AI actions that publish products or move money.

## 5. Existing system baseline

### Repositories
- Flutter: https://github.com/gunturpukis/sasacation_app/tree/v2
- Backend: https://github.com/gunturpukis/sasacation_backend/tree/main

### Backend technology observed
- Node.js, Express 4, PostgreSQL via `pg` and raw SQL.
- pgvector, JWT, Firebase Admin/FCM, Midtrans, Ollama.
- Existing tests and `npm test` script (`node --test tests/`).
- Current backend is JavaScript Express, not Prisma/NestJS/TypeScript.

### Existing domains/data areas identified
Users/profiles, properties, hotels, destinations, restaurants, hotel bookings, payments, itineraries/items, trip groups/members/expenses, polls/votes, travel tasks, notifications/device tokens, AI chat, preferences/memory, embeddings/RAG, wallets, loyalty ledger, and partner approval/property ownership.

### Existing-state findings
**Identity:** `src/middleware/auth.js` verifies JWT and loads the user. Access is mainly global-role based (`admin`, `partner`, `user`). Organization-scoped memberships and RBAC were not identified in reviewed paths.

**Partner/property:** `properties.owner_id` references a user; `hotels.property_id` links hotel inventory to a property and is nullable. This is a useful legacy partner foundation, not a full operator workspace with multiple staff and scoped permissions.

**Booking:** current booking is hotel-centric (hotel, check-in/out, guest count, price). It does not establish package + departure + multi-participant booking. A reschedule flow uses a transaction and row lock for the booking being changed; departure capacity and concurrent reservation need dedicated safeguards.

**Payment:** Midtrans Snap and webhook-related flows exist, including pending payment and gateway response storage. End-to-end production readiness is not established. Review duplicate/out-of-order webhook processing, refunds, reconciliation, and state transitions. Existing pricing includes USD-oriented behavior; Indonesia-first transactions should use IDR as canonical currency.

**AI:** traveler chat/planning, smart search, description generation, preference extraction, RAG, pgvector, and Ollama exist. Long-running requests should move toward asynchronous jobs.

**Migrations/tests:** multiple migration scripts exist under `src/config`. A test command and tests exist, but they were not run during this review.

### Branch status
At review time, `feat/ai-personalization` was **14 commits behind `main` and had no unique commits ahead**. It was not a newer implementation than `main`; re-check before using it as a base.

## 6. Existing vs target gap

| Domain | Existing | Target | Work |
|---|---|---|---|
| Tenancy | User-centric, partner/property owner | Organization workspace | organizations + memberships |
| RBAC | Global roles | Organization-scoped roles | permissions + policy checks |
| CRM | Traveler profile context | Operator-owned CRM | customers, leads, notes |
| Catalog | Hotels/destinations | Operator travel packages | package catalog |
| Itinerary | Traveler itinerary | Template + booked-trip snapshot | separate template/instance |
| Inventory | Hotel date overlap | Departure seats/capacity | atomic reservation |
| Booking | Hotel booking | Package booking + participants | new package booking aggregate |
| Payment | Existing Midtrans flow | IDR lifecycle + finance records | idempotency, refunds, reconciliation |
| Operations | Traveler tasks/groups | Trip execution | trips, assignments, operational tasks |
| AI | Traveler-centric | Traveler AI + operator copilot | jobs, tenant-aware RAG, usage |
| Reporting | Limited | Operator dashboard | scoped aggregates |

## 7. Target architecture

Use a **modular monolith** initially: one backend deployment, clear domain modules, PostgreSQL, and a background worker for AI/notifications. Put external systems behind adapters. Do not introduce microservices before measured operational needs justify them.

```text
Traveler Flutter App       Operator Workspace (web-first)
          \                  /
             Backend API
                  |
        Authentication + Tenant Context
                  |
  Identity | CRM | Catalog | Departures
                  |
       Booking | Payment | Finance
                  |
           Trip Operations
                  |
       Notifications | AI Jobs
                  |
       PostgreSQL + pgvector
                  |
      Worker / Scheduled Processing
                  |
       Midtrans | Firebase | AI
```

Suggested logical backend modules:

```text
src/
  modules/
    identity/ organizations/ crm/ catalog/
    itinerary/ departures/ bookings/ payments/
    finance/ operations/ notifications/ ai/
  shared/ database/ http/ validation/ errors/
  integrations/ midtrans/ firebase/ ai-providers/
  workers/
```

Extract domain services incrementally. Avoid a directory-only refactor with no behavior or test benefit.

## 8. Proposed domain/data model

This is a conceptual target, not a final ERD. Inspect the complete live schema and production data before writing migrations.

### Organization and access
- `organizations`: id, name, slug, legal/business profile, status, default_currency, timezone.
- `organization_memberships`: organization_id, user_id, role_id, status, joined_at.
- `organization_invitations`: organization_id, email, role_id, token_hash, expires_at, accepted_at.
- `roles` / `permissions`: explicit capabilities such as `package.manage`, `booking.read`, `refund.manage`, `staff.manage`.

A user may belong to multiple organizations. Every operator request must resolve an active organization and verify membership. Never trust a client-supplied organization ID without authorization.

### CRM
- `customers`: organization_id, name, email/phone, source, created_at.
- `customer_notes`: customer_id, author_membership_id, note.
- `leads`: organization_id, customer_id, source, status, assigned_to, next_follow_up_at.

A CRM customer need not have a Sasacation login. Link traveler identity only when explicitly connected or booked.

### Catalog and itinerary
- `travel_packages`: organization_id, title, slug, description, destination, status, duration_days, base_price_minor, currency, booking_cutoff, cancellation_policy.
- `package_media`: package_id, storage_key, sort_order, alt_text.
- `package_inclusions` / `package_exclusions`.
- `package_itinerary_days` and `package_itinerary_activities`.

Separate reusable package itinerary templates from actual trip itineraries. Snapshot relevant package/itinerary terms at booking confirmation so later package edits do not silently change a purchased trip.

### Departures and booking
- `departures`: organization_id, package_id, departure_at, return_at, capacity, price_override_minor, currency, booking_open/close, status.
- `package_bookings`: organization_id, departure_id, customer_id, traveler_user_id nullable, booking_code, status, participant_count, subtotal/discount/tax/total minor units, currency, package_snapshot, expires_at.
- `booking_participants`: booking_id, full_name, required contact/identity data, special_requests.
- `booking_status_history`: booking_id, from_status, to_status, reason, actor, created_at.

Keep existing hotel `bookings` as a legacy/parallel domain. Do not overload hotel-night semantics and package-departure semantics into one table.

Capacity must be enforced atomically (transaction + row lock or safe conditional update), not by a prior read alone. Define pending reservation expiry and release seats exactly once.

### Operations
- `trips`: organization_id, departure_id, status, started_at, completed_at.
- `trip_assignments`: trip_id, membership_id, assignment_type.
- `operational_tasks`: organization_id, trip_id, assigned_to_membership_id, status, due_at, completed_at.

Keep personal traveler tasks separate from operator-assigned work.

### Payment and finance
Keep payment separate from booking. Consider `payment_attempts`, `payment_events`, `refunds`, `organization_ledger_entries`, and `audit_logs`. Add `payouts` only if Sasacation actually collects funds and disburses operator proceeds.

Use integer minor units or a clearly documented exact numeric representation; never floating-point arithmetic for money. IDR should be canonical for Indonesia launch. Store currency per transaction.

### AI
Keep chat/messages/embeddings/RAG. Add:
- `ai_jobs`: organization_id nullable, user_id, job_type, status, input/result references, progress, error, timestamps.
- `ai_usage`: organization_id, user_id, provider/model, token usage, cost estimate.
- Tenant-aware knowledge sources and retrieval filters.

RAG must never retrieve another organization's documents.

## 9. Proposed API evolution

These are proposed routes, not existing endpoints. Preserve old `/api` contracts while adding versioned operator APIs.

```http
GET    /api/v1/me
GET    /api/v1/organizations
POST   /api/v1/organizations
GET    /api/v1/organizations/:organizationId/members
POST   /api/v1/organizations/:organizationId/invitations

GET    /api/v1/organizations/:organizationId/customers
POST   /api/v1/organizations/:organizationId/customers
GET    /api/v1/organizations/:organizationId/packages
POST   /api/v1/organizations/:organizationId/packages
POST   /api/v1/organizations/:organizationId/packages/:packageId/publish

GET    /api/v1/organizations/:organizationId/departures
POST   /api/v1/organizations/:organizationId/departures
POST   /api/v1/packages/:packageId/availability
POST   /api/v1/packages/:packageId/bookings
GET    /api/v1/bookings/:bookingId

POST   /api/v1/bookings/:bookingId/payment-intents
GET    /api/v1/payments/:paymentId
POST   /api/v1/payments/:paymentId/refund-requests

GET    /api/v1/organizations/:organizationId/trips
GET    /api/v1/trips/:tripId/manifest
POST   /api/v1/trips/:tripId/assignments
POST   /api/v1/trips/:tripId/tasks
```

API rules:
- Server-side validation and permission checks.
- Explicit organization context and tenant scope.
- Pagination/filter/sort for lists.
- Idempotency keys for booking/payment creation.
- Verify webhook signatures and deduplicate gateway events.
- Consistent error envelope and OpenAPI contract.
- Never expose stack traces or secrets in production responses.

## 10. Critical workflows

### Operator onboarding
1. Register/login.
2. Create organization; creator becomes Owner.
3. Invite staff and assign roles.
4. Complete business profile/verification.
5. Create package and itinerary.
6. Create departure and open booking.

### Booking and payment
1. Traveler selects published package and departure.
2. Backend returns authoritative price and availability.
3. Traveler submits participant data.
4. Backend atomically reserves seats and creates pending booking with expiry.
5. Backend creates gateway payment intent.
6. Traveler pays.
7. Gateway webhook is signature-verified and deduplicated.
8. Payment and booking transition atomically.
9. Confirmation and itinerary reach traveler/operator.
10. Failed/expired payment releases inventory exactly once.

The client redirect is not proof of payment. Gateway webhook/status query is authoritative. Late/duplicate notifications must not regress terminal states or duplicate ledger entries.

### Trip operations
1. Operations reviews confirmed manifest.
2. Assign guide and staff.
3. Complete pre-trip tasks.
4. Mark trip ready/in progress.
5. Guide accesses assigned-trip information only.
6. Complete trip and trigger feedback/post-trip actions.

## 11. Security, tenancy, reliability

- Every organization-owned record must be scoped to an organization.
- Every operator action checks membership and permission in backend.
- Add cross-tenant tests for each domain.
- Audit membership/role changes, package price/publish changes, booking overrides, payment/refund actions, capacity changes, and trip assignments.
- Use transactions for reservations, payment transitions, and ledger writes.
- Add unique/idempotency constraints for gateway event processing.
- Structured logs with correlation IDs; redact credentials and personal data.
- Define data retention, deletion, and AI data-sharing rules.
- RLS may be considered as defense-in-depth after application scoping is correct; it is not a substitute for authorization.

## 12. Flutter/client strategy

### Traveler Flutter app
Continue from `v2`, retaining BLoC/Cubit and repository patterns where useful. Add package discovery, departure selection, participant booking, payment states, and itinerary. Reuse notifications and AI selectively. Move hardcoded development base URLs to environment/flavor configuration. Review FCM token refresh registration. Backend is source of truth for price and payment state.

### Operator workspace
Build web-first for dense tables, forms, bulk actions, and business administration. Validate operator workflows before choosing Flutter Web or another frontend. Guide/field staff may later need focused mobile screens.

### Domain cleanup
Move booking repository responsibilities out of unrelated explore repository code as a bounded cleanup, not a rewrite.

## 13. AI strategy

Preserve traveler chat, trip planning, recommendations, and RAG. Add operator copilot use cases:
1. Draft package descriptions from structured inputs.
2. Generate itinerary drafts.
3. Draft customer replies based on approved package/policy data.
4. Summarize customer questions and trip feedback.
5. Search operator-owned policies, package details, and FAQs.

AI output requires human review before publishing/sending. AI must not autonomously change price, capacity, booking/payment state, or issue refunds.

Long-running AI flow: create job → return `job_id` → worker executes → client polls or receives SSE/WebSocket/notification → persist result and usage. Tenant-aware retrieval is mandatory.

## 14. Migration and backward compatibility

Use additive changes first:
1. Preserve existing users, properties, hotels, hotel bookings, payments, itineraries, notifications, chat, and embeddings.
2. Add organizations and memberships.
3. Add organization ownership to new operator domains.
4. Link legacy partner/property records only where mapping is unambiguous.
5. Keep hotel booking routes operational while package booking is introduced separately.
6. Add `/api/v1`; do not silently change old endpoint semantics.
7. Backfill only verified ownership; do not infer organization ownership from a global role.
8. Deprecate old endpoints only after client migration and usage telemetry.

| Existing | Target relationship |
|---|---|
| `users` | Global identity |
| `properties` | Preserve as legacy partner/business profile; optionally link to organization |
| `hotels` | Keep inventory; add organization ownership only when needed |
| `bookings` | Keep hotel booking flow |
| `payments` | Evolve shared payment infrastructure carefully |
| `itineraries` | Keep traveler itinerary; add package template/trip snapshot |
| `tasks` | Keep traveler tasks; add operational tasks |
| `notifications` | Extend event and recipient targeting |
| `chat_sessions`, embeddings | Keep; enforce tenant-aware retrieval |
| groups/polls/expenses | Retain traveler/group features; link to trip only when rules are clear |

## 15. Delivery roadmap

### Phase 0 — Baseline and safety
- Pin Flutter/backend commit SHAs.
- Run backend tests and Flutter analyze/tests/build; record results.
- Inventory actual database schema, constraints, indexes, and migration order.
- Audit partner/operator authorization.
- Test Midtrans signature, duplicate/out-of-order webhooks, retries, refunds, and reconciliation.
- Load-test concurrent booking/capacity.
- Re-check branch status.

**Exit:** reproducible baseline, known test status, schema inventory, prioritized risk register.

### Phase 1 — Organization foundation
- Organizations, memberships, invitations.
- Organization context resolution.
- Role/permission catalog and checks.
- Cross-tenant authorization tests.
- Audit log foundation.

**Exit:** one user can own an organization, invite staff, and access only authorized resources.

### Phase 2 — CRM and catalog
- Customers/leads.
- Packages/media/inclusions/exclusions.
- Package itinerary templates.
- Draft/publish lifecycle.
- Operator workspace screens.

**Exit:** operator can publish a package and itinerary.

### Phase 3 — Departures, booking, payment
- Departure inventory and atomic reservation.
- Package booking and participants.
- Status history and reservation expiry.
- IDR-first pricing.
- Payment attempts/events/refunds as needed.
- Webhook idempotency and reconciliation.
- Traveler Flutter booking flow.

**Exit:** end-to-end booking reserves seats, pays, confirms once, and releases seats on expiry.

### Phase 4 — Trip operations
- Trip instance and manifest.
- Guide/operations assignments.
- Operational tasks.
- Trip readiness/completion lifecycle.
- Role-scoped guide experience and operator reports.

**Exit:** operator can prepare, execute, and close a real departure.

### Phase 5 — AI copilot and scale
- Async AI jobs.
- Tenant-aware RAG and usage tracking.
- Package/itinerary drafting.
- Customer response assistant.
- Observability and measured performance improvements.

**Exit:** AI reduces operator workload without bypassing approvals or tenant boundaries.

## 16. Definition of done and critical tests

A feature is complete only when acceptance criteria, authorization, tests, API contract, error states, and documentation are in place.

Critical tests:
1. Organization A cannot access Organization B data.
2. Sales cannot perform Finance-only or staff-admin actions.
3. Concurrent requests cannot reserve the final seat twice.
4. Duplicate Midtrans webhook cannot duplicate confirmation or ledger entries.
5. Late webhook cannot regress terminal payment state.
6. Expired pending booking releases inventory once.
7. Package edits do not mutate confirmed booking snapshots.
8. Guide sees assigned trips and permitted participant data only.
9. AI retrieval cannot return another organization's documents.
10. Refund is traceable from request to gateway outcome and ledger.

## 17. Proposed architecture decisions

| ID | Decision | Status |
|---|---|---|
| ADR-001 | Evolve existing repositories, do not rewrite | Accepted direction |
| ADR-002 | B2B2C; travel operators are primary customers | Accepted direction |
| ADR-003 | Organization-based tenancy | Proposed |
| ADR-004 | Modular monolith initially | Proposed |
| ADR-005 | PostgreSQL remains primary database | Proposed |
| ADR-006 | IDR canonical currency for Indonesia launch | Proposed |
| ADR-007 | Separate package booking from hotel booking | Proposed |
| ADR-008 | Operator workspace web-first | Recommendation |
| ADR-009 | Async jobs for long-running AI | Proposed |
| ADR-010 | Human approval for sensitive AI-assisted actions | Proposed |

## 18. Open questions before final schema

1. Does Sasacation collect traveler funds as merchant of record, or does each operator collect directly?
2. If Sasacation collects funds, who owns refunds, chargebacks, tax documents, and operator payout?
3. Is MVP package/group travel only, or must operator-owned hotel inventory also be included?
4. Can an organization have multiple branches/legal entities?
5. Can a booking include participants without Sasacation accounts?
6. How long is a seat held while payment is pending?
7. Which cancellation/refund policy is platform-wide versus operator-configurable?
8. Which operator workflows must be mobile for guides/field staff?
9. What verification documents are required for Indonesian operators?
10. Which subscription/transaction pricing model will be tested?

Do not finalize settlement/payout or tax logic before questions 1–2 are answered.

## 19. Review limitations

- Selective source-code review, not a complete audit of both repositories.
- No production database introspection or migration execution.
- Backend tests exist but were not run in this review.
- Flutter build/analyze/tests were not run.
- No Midtrans sandbox replay, load/concurrency test, or penetration test.
- Target schema and API routes are proposals pending validation.

## 20. Source references

- Flutter `v2`: https://github.com/gunturpukis/sasacation_app/tree/v2
- Backend `main`: https://github.com/gunturpukis/sasacation_backend/tree/main
- Backend package/scripts: https://github.com/gunturpukis/sasacation_backend/blob/main/package.json
- Auth middleware: https://github.com/gunturpukis/sasacation_backend/blob/main/src/middleware/auth.js
- Partner migration: https://github.com/gunturpukis/sasacation_backend/blob/main/src/config/migratePartners.js
- Payment migration: https://github.com/gunturpukis/sasacation_backend/blob/main/src/config/migratePaymentGateway.js
- Flutter handoff/API notes: https://github.com/gunturpukis/sasacation_backend/blob/main/FLUTTER_HANDOFF.md
- Booking controller: https://github.com/gunturpukis/sasacation_backend/blob/main/src/controllers/bookingsController.js
- Checkout controller: https://github.com/gunturpukis/sasacation_backend/blob/main/src/controllers/checkoutController.js
- AI controller: https://github.com/gunturpukis/sasacation_backend/blob/main/src/controllers/aiController.js

---

**Next engineering step:** execute Phase 0 before implementing organization or booking migrations. The schema must be based on the actual deployed database and tested behavior, not solely on this conceptual design.
