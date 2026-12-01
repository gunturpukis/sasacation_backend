# Organization Trip Operations — Implementation Notes (Fase 4)

> Status: **Implemented** (backend)
> Depends on: Organization Foundation, CRM, Catalog, Departures & Booking, Payment
> Principle: additive only; traveler `tasks`, hotel bookings, and legacy routes untouched.

Scope: trip instance, manifest, guide/operations assignment, operational tasks,
readiness/completion lifecycle, and an operations summary for reports.

## 1. Assumptions

- One **active** trip per departure (partial unique index on non-cancelled trips).
  After a trip is `cancelled`, a new trip for the same departure may be created.
- The current membership roles are `owner|admin|operations|finance|staff`
  (unchanged). There is no separate `guide` role yet; guide/field access is
  **assignment-based**:
  - privileged read (`owner/admin/operations/finance`) → all org trips, full data;
  - `staff` → only trips where the member has a `trip_assignments` row, and a
    redacted manifest.
- No new global roles or changes to `organization_memberships` constraints.
- No notifications, traveler-facing trip app, finance ledger, or audit log in
  this phase.

## 2. Migration

File: `src/config/migrateOrgOperations.js`
Command: `npm run db:migrate:org-operations` (idempotent, transactional).

### `trips`
- id, organization_id FK CASCADE, departure_id FK CASCADE,
  status `planning|ready|in_progress|completed|cancelled` default `planning`,
  notes, started_at, completed_at, cancelled_at, created_by, timestamps.
- Partial unique index: one non-cancelled trip per departure.
- Indexes: `(organization_id,status)`, `(departure_id)`.

### `trip_assignments`
- id, trip_id FK CASCADE, membership_id FK `organization_memberships` CASCADE,
  assignment_type `guide|coordinator|operations|driver|other` default `guide`,
  created_by, created_at.
- Unique `(trip_id, membership_id, assignment_type)`.
- Indexes on `trip_id`, `membership_id`.
- Controller validates that the membership is active in the same organization.

### `operational_tasks`
- id, organization_id FK CASCADE, trip_id FK CASCADE, title, description,
  status `todo|in_progress|done|cancelled`, priority `low|normal|high|urgent`,
  required bool, due_at, assigned_to_membership_id (SET NULL), completed_at,
  created_by, timestamps.
- Indexes: `(trip_id,status)`, `(organization_id,status,due_at)`, `(assignee)`.

### `trip_status_history`
- id, trip_id FK CASCADE, from_status, to_status, reason, actor_user_id, created_at.
- Index `(trip_id, created_at)`.

### Impact & rollback
- Impact: new tables only; no backfill; legacy traveler tasks untouched.
- Rollback (children first):
  ```sql
  DROP TABLE IF EXISTS trip_status_history;
  DROP TABLE IF EXISTS operational_tasks;
  DROP TABLE IF EXISTS trip_assignments;
  DROP TABLE IF EXISTS trips;
  ```

## 3. Access matrix

| Action | owner/admin/operations | finance | staff (assigned) | staff (not assigned) |
|---|---|---|---|---|
| List/detail trips | all trips | all trips | assigned only | 404 / empty |
| Manifest | full | full | redacted | 404 |
| Create/update trip | yes | no (403) | no (403) | no |
| Assign member | yes | no | no | no |
| Create task | yes | no | no | no |
| Update task | any field | no | own task: `status` only | 403 |
| Operations summary | yes | yes | 403 | 403 |

Redacted manifest (staff/guide) keeps: `booking_code`, `participant_count`,
`status`, participant `full_name`, `phone`, `special_requests`. It hides:
booking totals/currency, participant `email`, `identity_number`.

## 4. Trip lifecycle

```
planning ──> ready ──> in_progress ──> completed
    \          \            \
     `----------`------------`--> cancelled
```

- `planning → ready`: blocked if any `required` task is not `done`/`cancelled`.
  `owner`/`admin` may override with `{ "force": true }`.
- `ready → in_progress`: sets `started_at` (idempotent `COALESCE`).
- `in_progress → completed`: sets `completed_at` (and `started_at` if missing).
- `→ cancelled`: sets `cancelled_at`; reason stored in history.
- `completed`/`cancelled` are terminal (further transitions → 409).
- Every real transition writes `trip_status_history`; setting the same status is
  a no-op (200, no duplicate history).
- `notes` can be updated independently of status.

## 5. API (under `/api/organizations/:organizationId`)

Requires JWT + `organizationAccess` (non-member → 404).

| Method | Path | Access |
|---|---|---|
| GET | `/operations/summary` | owner/admin/operations/finance |
| GET | `/trips?status=&departure_id=&limit=&offset=` | members (scoped) |
| POST | `/trips` `{ departure_id, notes? }` | owner/admin/operations |
| GET | `/trips/:tripId` | members (scoped) |
| PATCH | `/trips/:tripId` `{ status?, reason?, force?, notes? }` | owner/admin/operations |
| GET | `/trips/:tripId/manifest` | members (scoped, redacted for staff) |
| GET | `/trips/:tripId/assignments` | members (scoped) |
| POST | `/trips/:tripId/assignments` `{ membership_id, assignment_type? }` | owner/admin/operations |
| DELETE | `/trips/:tripId/assignments/:assignmentId` | owner/admin/operations |
| GET | `/trips/:tripId/tasks?status=&assigned_to_me=&limit=&offset=` | members (scoped) |
| POST | `/trips/:tripId/tasks` `{ title, description?, status?, priority?, required?, due_at?, assigned_to_membership_id? }` | owner/admin/operations |
| PATCH | `/trips/:tripId/tasks/:taskId` | manage (all fields) / assignee (status only) |

`GET /operations/summary` returns:
- `trips`: counts per status,
- `tasks`: `{ open_tasks, overdue_tasks }`,
- `bookings`: `{ bookings, participants, confirmed_value }`,
- `next_departures`: up to 5 upcoming departures with seats available.

## 6. Manifest

- Source: `package_bookings` for the trip's departure with status
  `confirmed` or `completed` (pending/expired/cancelled excluded).
- Participants come from `booking_participants`.
- One trip instance reads live confirmed bookings; the booking snapshot remains
  the source for purchased terms (Fase 3A).

## 7. Tests

`tests/org-operations.test.js` — **7 tests, all pass**:

- auth 401 / non-member 404; cross-tenant isolation
- create trip validation, success, duplicate 409, staff 403
- staff sees only assigned trips; unassigned detail/manifest 404
- manifest redaction for staff vs full data for privileged roles
- assignment validation/duplicate/delete revokes access
- task manage-only create; assignee can set status only; other fields 403;
  `completed_at` set/cleared correctly
- readiness guard with `force` override; full lifecycle; illegal transitions 409
- cancellation allows recreating a trip for the same departure
- summary shape and role restrictions (finance allowed, staff 403)

Combined organization suite (Fase 1–4): **60/60 pass**.
Full `npm test`: **105 pass / 11 fail**, all failures remain in
`tests/money.test.js` due to missing Midtrans credentials (environmental).

## 8. Known limitations / next

- No guide notifications, check-in, attendance, or field offline support.
- No dedicated `guide`/`sales` membership role yet; assignment-based access is
  the interim model.
- No trip-level financial ledger; summary uses booking totals only.
- No audit log table for assignment/task changes (only trip status history).
- Reports are a summary endpoint; richer occupancy/revenue reports can build on it.
