# Organization Package Payment — Implementation Notes (Fase 3B)

> Status: **Implemented** (backend, Midtrans Snap; **no settlement/payout/refund**)
> Depends on: Organization Foundation, CRM, Catalog, Departures & Booking (3A)
> Principle: additive only; legacy hotel `payments`/`bookings` and
> `/api/checkout` contracts untouched.

## 1. Assumptions (explicit)

Payment is high-risk and the master spec leaves merchant/payout/tax open.
This phase therefore implements **collection + status reconciliation only**:

- **Merchant of record:** the existing Sasacation Midtrans account. No
  per-operator Midtrans credentials.
- **No settlement/payout** to operators.
- **No automatic refund** via gateway. Refund events from Midtrans are recorded
  on the attempt, but booking state and money movement are not changed.
- **No tax logic**.
- Package payment supports **IDR only** (Midtrans region constraint); non-IDR
  bookings are rejected with `400`.
- Snap link lifetime is fixed at **15 minutes**; the attempt expiry is the
  earlier of Snap expiry and the booking hold `expires_at`.

## 2. Compatibility

- New tables only; no `ALTER`/`DROP` on legacy tables.
- New public webhook path `/api/package-payments/webhook/midtrans`; the legacy
  `/api/checkout/webhook/midtrans` is unchanged.
- No change to existing `/api/*` contracts or Flutter payloads.

## 3. Migration

File: `src/config/migrateOrgPayments.js`
Command: `npm run db:migrate:org-payments` (idempotent, transactional).

### `package_payment_attempts`
- id UUID PK, organization_id FK `organizations` CASCADE,
  booking_id FK `package_bookings` CASCADE,
  provider default `midtrans`,
  provider_order_id (unique per provider),
  status `pending|settlement|capture|deny|cancel|expire|failure|refund|partial_refund`,
  amount NUMERIC(14,2) >= 0, currency default `IDR`,
  snap_token, redirect_url, expires_at, paid_at, raw_response JSONB, timestamps.
- Indexes: `(organization_id, booking_id)`, `(status)`.
- Unique: `(provider, provider_order_id)`.

### `package_payment_events`
- id UUID PK, organization_id FK CASCADE, booking_id FK CASCADE,
  attempt_id FK `package_payment_attempts` SET NULL,
  provider_order_id, transaction_status, status_code, fraud_status,
  gross_amount (text), event_key **UNIQUE**, payload JSONB, created_at.
- Indexes: `(booking_id, created_at)`, `(provider_order_id)`.
- `event_key = sha256(order_id|status_code|gross_amount|signature_key|transaction_status|fraud_status)`
  → dedupe exact retry, tetapi settlement/refund dengan signature sama tetap
  dianggap event berbeda.

### Impact & rollback
- Impact: new tables only; no backfill; legacy flows unaffected.
- Rollback (children first):
  ```sql
  DROP TABLE IF EXISTS package_payment_events;
  DROP TABLE IF EXISTS package_payment_attempts;
  ```

## 4. API

### Organization-scoped (JWT + `organizationAccess`)
| Method | Path | Role |
|---|---|---|
| POST | `/api/organizations/:organizationId/bookings/:bookingId/payment-intents` | any active member |
| GET | `/api/organizations/:organizationId/bookings/:bookingId/payments` | any active member |

`POST payment-intents`:
- booking must be `pending`, currency `IDR`, total > 0 → else `409`/`400`.
- reuses an active pending attempt (same `snap_token`, not expired) → `200`.
- otherwise creates a Snap transaction and an attempt → `201`.
- response: `{ id, booking_id, provider_order_id, status, amount, currency,
  snap_token, redirect_url, expires_at }`.
- `503` if Midtrans is not configured and not in mock mode.
- Order id format: `PKGPAY-<booking_code>-<random>` (max 50 chars).

`GET payments` returns `{ booking, attempts[], events[] }`.

### Public webhook
`POST /api/package-payments/webhook/midtrans` — server-to-server, no JWT.

## 5. Webhook processing

1. **Signature:** `SHA512(order_id + status_code + gross_amount + ServerKey)`.
   Invalid signature → `200 { success:false }` (no state change, no retry spam).
2. **Attempt lookup** by `(provider, provider_order_id)` with `FOR UPDATE`.
   Unknown order → `200 { success:false }`.
3. **Amount check:** `gross_amount` must equal attempt amount (cents compare).
   Mismatch → `200 { success:false }`, no state change.
4. **Dedupe:** insert event with `ON CONFLICT (event_key) DO NOTHING`; duplicate
   → `200 { success:true, duplicate:true }`. `event_key` menyertakan
   `transaction_status` + `fraud_status` karena signature Midtrans tidak memuat
   status.
5. **State machine** (booking locked `FOR UPDATE`, transitions guarded by
   `status='pending'`):
   - `settlement`, `capture` (fraud `accept`) → booking `confirmed` (seats kept).
   - `capture` with fraud `challenge` → attempt stays `pending`, booking unchanged.
   - `expire` → booking `expired`, seats released once.
   - `deny`/`cancel`/`failure` → booking `cancelled`, seats released once.
   - `refund`/`partial_refund` → attempt status only; booking unchanged.
6. **No regression:** once an attempt is `settlement`/`capture`, late
   `pending`/failure events do not downgrade it (event still recorded). Booking
   transitions only from `pending`, so confirmed/expired/cancelled never regress.
7. **Error handling:** transient errors roll back (event insert included) and
   return `500` so Midtrans retries.

Seat release uses the guarded update + `GREATEST(seats_taken - n, 0)` exactly
once, consistent with Fase 3A cancel/expiry.

## 6. Notifikasi traveler

Service: `src/services/orgBookingNotificationService.js` (shared dengan 3A).

Event pembayaran → tipe notifikasi:

| Kondisi | Type | Kapan |
|---|---|---|
| settlement/capture | `payment_success` | booking `pending` baru menjadi `confirmed` |
| deny/cancel/failure | `payment_failed` | booking `pending` menjadi `cancelled` |
| expire | `payment_expired` | booking `pending` menjadi `expired` |
| refund/partial_refund | `payment_refunded` | event refund baru dicatat |

- Hanya ke `traveler_user_id`; best-effort, disimpan in-app dulu lalu push.
- Duplicate webhook yang terdedupe **tidak** mengirim notifikasi kedua.
- Late failure setelah settlement tidak mengirim notifikasi kegagalan.
- Payload `action` = `booking_detail` (`bookingId`), plus `bookingType='package'`
  dan `organizationId`.
- Event refund kini diproses sebagai event berbeda walau signature-nya sama
  dengan settlement (perbaikan `event_key`).

## 7. Configuration

| Env | Purpose |
|---|---|
| `MIDTRANS_SERVER_KEY` | Snap auth + webhook signature verification |
| `MIDTRANS_CLIENT_KEY` | Snap client key |
| `MIDTRANS_IS_PRODUCTION` | `true` for production Midtrans |
| `MIDTRANS_MOCK` | **test only** — returns fake Snap token, no network |

If server/client key are absent and mock is off, payment-intent returns `503`;
webhooks are rejected (signature cannot be verified).

## 8. Tests

`tests/org-payments.test.js` — **12 tests, all pass** (offline via
`MIDTRANS_MOCK=true` + dummy server key):

- auth 401 / non-member 404 for intent and payment list
- create intent (mock Snap, IDR, staff allowed, double-click reuses intent)
- invalid signature and amount mismatch do not change state
- settlement confirms booking, keeps seats, idempotent duplicate, one history
- expire releases seats exactly once; duplicate event does not double-release
- deny/cancel cancels booking and releases seats
- late expire after settlement does not regress booking/attempt
- unknown order ignored
- confirmed booking cannot create a new intent (409)
- non-IDR booking rejected (400)
- payment list returns attempts + events
- notifikasi traveler success/failed/expired/refunded, termasuk dedupe webhook
  dan refund setelah settlement

Combined organization suite: **87/87 pass**.
Full `npm test`: **132 pass / 11 fail**, all failures remain in
`tests/money.test.js` due to missing Midtrans credentials (environmental).

## 9. Known limitations / next

- No settlement/payout to operators; no tax.
- No automatic gateway refund; refund events are recorded only (notification
  wording says "dicatat", not "dana sudah kembali").
- No reconciliation job for "paid after booking expired" (event is recorded;
  needs manual refund/ops decision).
- Traveler-facing package booking detail endpoint belum ada; action
  `booking_detail` + `bookingType='package'` perlu resolver di Flutter.
- Payment intent holds a booking row lock during the Midtrans call; acceptable
  for MVP, revisit if gateway latency becomes an issue.
