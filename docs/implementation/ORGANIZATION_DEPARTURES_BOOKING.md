# Organization Departures & Package Booking — Implementation Notes (Fase 3A)

> Status: **Implemented** (backend only, **no payment**) — 30 November 2026
> Depends on: Organization Foundation, CRM, Catalog
> Principle: additive only; legacy hotel `bookings`/`payments` untouched.

Scope implemented:

- `departures` (jadwal keberangkatan + kapasitas + harga override)
- `package_bookings` + `booking_participants` + `booking_status_history`
- atomic seat reservation (anti-oversell)
- reservation expiry (lazy, exactly-once) + cancel/confirm
- notifikasi traveler in-app + push (created/confirmed/cancelled/expired)
- organization-scoped APIs + role guard + tests

Out of scope: payment gateway/webhook/refund, trips/manifest (Fase 4),
participant check-in, Flutter UI.

## 1. Compatibility

- New tables only; no `ALTER`/`DROP` on legacy tables.
- Hotel `bookings` and `payments` are **not** used or changed.
- No change to existing `/api/*` contracts.
- `package_bookings` deliberately separate from hotel bookings (different
  semantics: departure + participants).

## 2. Migration

File: `src/config/migrateOrgDepartures.js`
Command: `npm run db:migrate:org-departures` (idempotent, transactional).

### `departures`
- id UUID PK, organization_id FK `organizations` CASCADE,
  package_id FK `travel_packages` CASCADE,
  departure_at NOT NULL, return_at,
  capacity INT > 0, `seats_taken` INT >= 0 default 0 (counter reservasi),
  price_override NUMERIC(14,2) >= 0, currency default `IDR`,
  booking_open_at/booking_close_at,
  status `scheduled|open|closed|cancelled|completed` default `scheduled`,
  created_by, timestamps.
- Indexes: `(organization_id,status)`, `(organization_id,package_id)`,
  `(departure_at)`.

### `package_bookings`
- id UUID PK, organization_id FK CASCADE,
  departure_id FK `departures` **RESTRICT**,
  customer_id FK `customers` SET NULL,
  traveler_user_id FK `users` SET NULL,
  booking_code TEXT UNIQUE,
  status `pending|confirmed|cancelled|expired|completed` default `pending`,
  participant_count > 0,
  subtotal/discount/tax/total NUMERIC(14,2) >= 0, currency,
  package_snapshot JSONB, expires_at, created_by, timestamps.
- Indexes: `(organization_id,status)`, `(departure_id)`, `(customer_id)`,
  partial `(expires_at) WHERE status='pending'`.

### `booking_participants`
- id, booking_id FK CASCADE, full_name NOT NULL, email, phone,
  identity_number, special_requests, created_at.

### `booking_status_history`
- id, booking_id FK CASCADE, from_status, to_status, reason,
  actor_user_id, created_at.

### Impact & rollback
- Impact: new tables only, no backfill; legacy flows unaffected.
- Rollback (drop children first):
  ```sql
  DROP TABLE IF EXISTS booking_status_history;
  DROP TABLE IF EXISTS booking_participants;
  DROP TABLE IF EXISTS package_bookings;
  DROP TABLE IF EXISTS departures;
  ```

## 3. Booking safety model

- **Anti-oversell:** seat reservation is a single conditional update:
  ```sql
  UPDATE departures
  SET seats_taken = seats_taken + :n
  WHERE id = :id AND seats_taken + :n <= capacity
  ```
  One winning transaction; the loser gets `409`. Verified by a concurrency test
  (2 parallel bookings for the last seat → exactly one `201`).
- **Expiry exactly-once:** `expireOverdueBookings(orgId)` selects `pending`
  bookings with `expires_at < NOW()` using `FOR UPDATE SKIP LOCKED`, flips each
  via guarded `UPDATE ... WHERE status='pending'`, releases seats only when the
  update actually affected a row, and records history. Invoked lazily before
  booking/departure reads & writes; a scheduler can call the same helper.
- **Cancel exactly-once:** row locked with `FOR UPDATE`; only `pending|confirmed`
  can transition to `cancelled`; seats released once by `GREATEST(... - n, 0)`.
- **Snapshot:** `package_snapshot` stores package/departure terms + unit price at
  booking time, so later package edits do not change a booking's totals.

## 4. API (all under `/api/organizations/:organizationId`)

Requires JWT + `organizationAccess` (non-member → 404).

| Method | Path | Role |
|---|---|---|
| GET | `/departures?status=&package_id=&limit=&offset=` | all members |
| POST | `/departures` | owner/admin/operations |
| GET | `/departures/:departureId` | all members |
| PATCH | `/departures/:departureId` | owner/admin/operations |
| GET | `/departures/:departureId/availability` | all members |
| POST | `/departures/:departureId/bookings` | all active members |
| GET | `/bookings?status=&departure_id=&limit=&offset=` | all members |
| GET | `/bookings/:bookingId` | all members (booking+participants+history) |
| POST | `/bookings/:bookingId/confirm` | owner/admin/operations |
| POST | `/bookings/:bookingId/cancel` | owner/admin/operations |

Create booking body:
```json
{
  "customer_id": "optional-uuid",
  "traveler_user_id": "optional-uuid",
  "expires_in_minutes": 30,
  "participants": [
    { "full_name": "Nama", "email": "", "phone": "", "identity_number": "", "special_requests": "" }
  ]
}
```

Behaviour:
- unit price = `COALESCE(departure.price_override, package.base_price)`.
- `subtotal/total = unit_price * participant_count` computed in SQL (NUMERIC,
  no float).
- booking starts `pending`, `expires_at = NOW() + hold`.
- Errors: `400` validation, `403` role, `404` not found/tenant, `409` capacity
  or invalid status transition, `500` generic.

## 5. Notifikasi traveler

Service: `src/services/orgBookingNotificationService.js`.

- Recipient: **hanya `package_bookings.traveler_user_id`**. Booking tanpa
  traveler user (mis. customer CRM tanpa akun) tidak menghasilkan notifikasi.
- In-app selalu disimpan ke `notifications`; push FCM hanya jika `fcm_token`
  tersedia. Kegagalan push tidak menggagalkan booking/transaksi.
- Dipanggil **setelah commit** (create/confirm/cancel/expiry) agar tidak pernah
  menunjuk state yang rollback.
- Payload `data`: `type`, `bookingId`, `bookingCode`, `bookingType='package'`,
  `organizationId`, `status`, dan `action`
  (`booking_detail`, params `{ bookingId }`).
- Event Fase 3A: `booking_created`, `booking_confirmed`, `booking_cancelled`,
  `booking_expired`. Event pembayaran didefinisikan di
  `ORGANIZATION_PACKAGE_PAYMENT.md`.
- `traveler_user_id` tidak dikenal sekarang ditolak `400` (bukan FK 500).

Catatan: endpoint traveler-facing untuk membuka detail booking package belum
ada; Flutter perlu resolver untuk `bookingType='package'`.

## 6. Tests

- `tests/org-departures.test.js` — **15 tests**: auth 401, non-member 404,
  departure validation/creation, staff role guard, booking creation + snapshot,
  snapshot immutability vs package edit, confirm idempotency, cancel releases
  seats once, capacity overflow 409, **concurrent last-seat (one 201/one 409)**,
  lazy expiry releases seats + status `expired`, cross-tenant isolation,
  capacity cannot drop below `seats_taken`, notifikasi traveler
  created/confirmed/cancelled/expired, invalid `traveler_user_id`.

Result: **15/15 pass**. Combined organization suite: **87/87 pass**.
