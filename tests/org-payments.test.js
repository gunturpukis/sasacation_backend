// tests/org-payments.test.js
// Integration test Fase 3B — Payment Package Booking via Midtrans (mock).
// Jalankan: node --test tests/org-payments.test.js
//
// Offline: server dijalankan dengan MIDTRANS_MOCK=true + server key dummy,
// sehingga pembuatan Snap dan verifikasi signature tidak memanggil jaringan.
// Membutuhkan PostgreSQL dev (DATABASE_URL) + port TEST_PORT_ORG_PAY bebas.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const crypto = require('crypto');
require('dotenv').config();
const { Pool } = require('pg');

const PORT = Number(process.env.TEST_PORT_ORG_PAY || 5130);
const BASE = `http://localhost:${PORT}`;
const SERVER_KEY = 'test_server_key';
const EMAIL_A = 'test_pay_a@example.com';
const EMAIL_B = 'test_pay_b@example.com';
const EMAIL_C = 'test_pay_c@example.com';
const EMAILS = [EMAIL_A, EMAIL_B, EMAIL_C];

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
let server = null;
let tokenA, tokenB, tokenC;
let userA, userB;
let orgA;
let packageId;
let departureId;

async function api(method, path, tok, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: `Bearer ${tok}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: res.status, json };
}

async function waitHealthy() {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${BASE}/health`);
      if (r.ok) return;
    } catch { /* belum nyala */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('server tidak nyala');
}

async function waitNotification(bookingId, type, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { rows } = await pool.query(
      `SELECT id, user_id, title, body, type, data FROM notifications
       WHERE data->>'bookingId' = $1 AND type = $2
       ORDER BY created_at ASC`,
      [bookingId, type]
    );
    if (rows.length) return rows;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`notifikasi ${type} untuk booking ${bookingId} tidak muncul`);
}

async function cleanup() {
  const ids = (await pool.query(`SELECT id FROM users WHERE email = ANY($1)`, [EMAILS])).rows.map((r) => r.id);
  if (ids.length) {
    const orgIds = (await pool.query(`SELECT id FROM organizations WHERE created_by = ANY($1)`, [ids])).rows.map((r) => r.id);
    if (orgIds.length) {
      await pool.query(`DELETE FROM package_payment_events WHERE organization_id = ANY($1)`, [orgIds]);
      await pool.query(`DELETE FROM package_payment_attempts WHERE organization_id = ANY($1)`, [orgIds]);
      await pool.query(`DELETE FROM package_bookings WHERE organization_id = ANY($1)`, [orgIds]);
      await pool.query(`DELETE FROM organizations WHERE id = ANY($1)`, [orgIds]);
    }
  }
  await pool.query(`DELETE FROM users WHERE email = ANY($1)`, [EMAILS]);
}

const P1 = [{ full_name: 'Peserta Satu' }, { full_name: 'Peserta Dua' }];

async function makeDeparture(overrides = {}) {
  const r = await api('POST', `/api/organizations/${orgA}/departures`, tokenA, {
    package_id: packageId,
    departure_at: '2030-08-01T08:00:00.000Z',
    return_at: '2030-08-03T18:00:00.000Z',
    capacity: 20,
    status: 'open',
    ...overrides,
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json.data.id;
}

async function makeBooking(depId = departureId, overrides = {}) {
  const r = await api('POST', `/api/organizations/${orgA}/departures/${depId}/bookings`, tokenA, {
    participants: P1,
    ...overrides,
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json.data.booking;
}

async function makeIntent(bookingId, tok = tokenA) {
  return api('POST', `/api/organizations/${orgA}/bookings/${bookingId}/payment-intents`, tok);
}

async function requestRefund(bookingId, body, tok = tokenA) {
  return api('POST', `/api/organizations/${orgA}/bookings/${bookingId}/refunds`, tok, body);
}

async function listRefunds(bookingId, tok = tokenA) {
  return api('GET', `/api/organizations/${orgA}/bookings/${bookingId}/refunds`, tok);
}

async function listPayouts(tok = tokenA) {
  return api('GET', `/api/organizations/${orgA}/payouts`, tok);
}

async function settlePayout(attemptId, body, tok = tokenA) {
  return api('POST', `/api/organizations/${orgA}/payouts/${attemptId}/settle`, tok, body);
}

function sign(orderId, statusCode, grossAmount) {
  return crypto.createHash('sha512').update(`${orderId}${statusCode}${grossAmount}${SERVER_KEY}`).digest('hex');
}

async function sendWebhook({ orderId, statusCode = '200', grossAmount, transactionStatus, fraudStatus = 'accept' }) {
  const payload = {
    order_id: orderId,
    status_code: statusCode,
    gross_amount: grossAmount,
    transaction_status: transactionStatus,
    fraud_status: fraudStatus,
    signature_key: sign(orderId, statusCode, grossAmount),
  };
  return api('POST', '/api/package-payments/webhook/midtrans', null, payload);
}

async function getBooking(bookingId) {
  const r = await api('GET', `/api/organizations/${orgA}/bookings/${bookingId}`, tokenA);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.data;
}

async function availability(depId = departureId) {
  const r = await api('GET', `/api/organizations/${orgA}/departures/${depId}/availability`, tokenA);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.data;
}

async function setupIntent() {
  const depId = await makeDeparture();
  const booking = await makeBooking(depId);
  const intent = await makeIntent(booking.id);
  assert.equal(intent.status, 201, JSON.stringify(intent.json));
  return { booking, attempt: intent.json.data, departureId: depId };
}

before(async () => {
  server = spawn('node', ['src/index.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(PORT),
      MIDTRANS_MOCK: 'true',
      MIDTRANS_SERVER_KEY: SERVER_KEY,
      MIDTRANS_CLIENT_KEY: 'test_client_key',
      GENERAL_RATE_LIMIT_MAX: '100000',
    },
    stdio: 'ignore',
  });
  await waitHealthy();
  await cleanup();

  const reg = async (name, email) => {
    const r = await api('POST', '/api/auth/register', null, { name, email, password: 'secret123' });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    return r.json.data;
  };
  const a = await reg('Pay A', EMAIL_A);
  const b = await reg('Pay B', EMAIL_B);
  const c = await reg('Pay C', EMAIL_C);
  tokenA = a.token; tokenB = b.token; tokenC = c.token;
  userA = a.user; userB = b.user;

  const org = await api('POST', '/api/organizations', tokenA, { name: 'Pay Org A', slug: 'pay-org-a' });
  assert.equal(org.status, 201, JSON.stringify(org.json));
  orgA = org.json.data.organization.id;

  await pool.query(
    `INSERT INTO organization_memberships (organization_id, user_id, role, status)
     VALUES ($1,$2,'staff','active')`,
    [orgA, b.user.id]
  );

  const pkg = await api('POST', `/api/organizations/${orgA}/packages`, tokenA, {
    title: 'Paket Bayar 3H2M', destination: 'Bali', duration_days: 3, base_price: 3000000,
  });
  assert.equal(pkg.status, 201, JSON.stringify(pkg.json));
  packageId = pkg.json.data.id;
  await api('POST', `/api/organizations/${orgA}/packages/${packageId}/publish`, tokenA);

  const dep = await api('POST', `/api/organizations/${orgA}/departures`, tokenA, {
    package_id: packageId,
    departure_at: '2030-08-01T08:00:00.000Z',
    return_at: '2030-08-03T18:00:00.000Z',
    capacity: 20,
    status: 'open',
  });
  assert.equal(dep.status, 201, JSON.stringify(dep.json));
  departureId = dep.json.data.id;
});

after(async () => {
  await cleanup();
  await pool.end();
  server.kill();
});

test('auth & scope: intent butuh login dan member organisasi', async () => {
  const booking = await makeBooking();
  assert.equal((await makeIntent(booking.id, null)).status, 401);
  assert.equal((await makeIntent(booking.id, tokenC)).status, 404);
  assert.equal((await api('GET', `/api/organizations/${orgA}/bookings/${booking.id}/payments`, null)).status, 401);
  assert.equal((await api('GET', `/api/organizations/${orgA}/bookings/${booking.id}/payments`, tokenC)).status, 404);
});

test('create intent: mock Snap, IDR, staff boleh, klik ganda reuse intent', async () => {
  const booking = await makeBooking();
  const first = await makeIntent(booking.id, tokenB);
  assert.equal(first.status, 201, JSON.stringify(first.json));
  const a = first.json.data;
  assert.equal(a.status, 'pending');
  assert.equal(a.currency, 'IDR');
  assert.equal(Number(a.amount), 6000000);
  assert.ok(a.provider_order_id.startsWith('PKGPAY-'));
  assert.ok(a.snap_token.startsWith('mock-'));
  assert.ok(a.redirect_url.includes(encodeURIComponent(a.provider_order_id)));
  assert.ok(a.expires_at);

  const again = await makeIntent(booking.id, tokenA);
  assert.equal(again.status, 200, JSON.stringify(again.json));
  assert.equal(again.json.data.provider_order_id, a.provider_order_id);
  assert.equal(again.json.data.snap_token, a.snap_token);
});

test('webhook: signature salah & amount mismatch tidak mengubah state', async () => {
  const { booking, attempt } = await setupIntent();
  const gross = String(attempt.amount);

  const badSig = await api('POST', '/api/package-payments/webhook/midtrans', null, {
    order_id: attempt.provider_order_id,
    status_code: '200',
    gross_amount: gross,
    transaction_status: 'settlement',
    signature_key: 'deadbeef',
  });
  assert.equal(badSig.status, 200);
  assert.equal(badSig.json.success, false);

  const mismatch = await sendWebhook({
    orderId: attempt.provider_order_id,
    grossAmount: '1.00',
    transactionStatus: 'settlement',
  });
  assert.equal(mismatch.status, 200);
  assert.equal(mismatch.json.success, false);

  const detail = await getBooking(booking.id);
  assert.equal(detail.booking.status, 'pending');
  const pay = await api('GET', `/api/organizations/${orgA}/bookings/${booking.id}/payments`, tokenA);
  assert.equal(pay.json.data.attempts[0].status, 'pending');
});

test('settlement: booking confirmed, kursi tetap, idempoten, history sekali', async () => {
  const { booking, attempt, departureId: depId } = await setupIntent();
  const payload = {
    orderId: attempt.provider_order_id,
    grossAmount: String(attempt.amount),
    transactionStatus: 'settlement',
  };

  const ok = await sendWebhook(payload);
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.data.booking_status, 'confirmed');

  const dup = await sendWebhook(payload);
  assert.equal(dup.status, 200);
  assert.equal(dup.json.duplicate, true);

  const detail = await getBooking(booking.id);
  assert.equal(detail.booking.status, 'confirmed');
  assert.equal(detail.history.filter((h) => h.to_status === 'confirmed').length, 1);

  const avail = await availability(depId);
  assert.equal(avail.seats_taken, 2);

  const pay = await api('GET', `/api/organizations/${orgA}/bookings/${booking.id}/payments`, tokenA);
  assert.equal(pay.json.data.attempts[0].status, 'settlement');
  assert.ok(pay.json.data.attempts[0].paid_at);
});

test('expire: booking expired, kursi dilepas sekali, event duplikat tidak dobel', async () => {
  const { booking, attempt, departureId: depId } = await setupIntent();
  assert.equal((await availability(depId)).seats_taken, 2);
  const payload = {
    orderId: attempt.provider_order_id,
    grossAmount: String(attempt.amount),
    transactionStatus: 'expire',
  };

  const ok = await sendWebhook(payload);
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.data.booking_status, 'expired');
  assert.equal((await availability(depId)).seats_taken, 0);

  const dup = await sendWebhook(payload);
  assert.equal(dup.json.duplicate, true);
  assert.equal((await availability(depId)).seats_taken, 0);

  const detail = await getBooking(booking.id);
  assert.equal(detail.booking.status, 'expired');
  assert.equal(detail.history.filter((h) => h.to_status === 'expired').length, 1);
});

test('cancel/deny: booking cancelled & kursi dilepas', async () => {
  const { booking, attempt, departureId: depId } = await setupIntent();
  const ok = await sendWebhook({
    orderId: attempt.provider_order_id,
    grossAmount: String(attempt.amount),
    transactionStatus: 'deny',
    fraudStatus: 'deny',
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.data.booking_status, 'cancelled');
  assert.equal((await availability(depId)).seats_taken, 0);
  assert.equal((await getBooking(booking.id)).booking.status, 'cancelled');
});

test('late expire setelah settlement tidak meregresi booking/attempt', async () => {
  const { booking, attempt, departureId: depId } = await setupIntent();
  const gross = String(attempt.amount);
  await sendWebhook({ orderId: attempt.provider_order_id, grossAmount: gross, transactionStatus: 'settlement' });
  const late = await sendWebhook({ orderId: attempt.provider_order_id, grossAmount: gross, transactionStatus: 'expire' });
  assert.equal(late.status, 200);

  const detail = await getBooking(booking.id);
  assert.equal(detail.booking.status, 'confirmed');
  assert.equal((await availability(depId)).seats_taken, 2);

  const pay = await api('GET', `/api/organizations/${orgA}/bookings/${booking.id}/payments`, tokenA);
  assert.equal(pay.json.data.attempts[0].status, 'settlement');
});

test('unknown order: signature valid tapi order tidak dikenal diabaikan', async () => {
  const r = await sendWebhook({
    orderId: 'PKGPAY-TIDAK-ADA-0000',
    grossAmount: '100.00',
    transactionStatus: 'settlement',
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.success, false);
});

test('booking confirmed tidak bisa membuat intent baru', async () => {
  const { booking, attempt } = await setupIntent();
  await sendWebhook({
    orderId: attempt.provider_order_id,
    grossAmount: String(attempt.amount),
    transactionStatus: 'settlement',
  });
  const again = await makeIntent(booking.id);
  assert.equal(again.status, 409);
});

test('booking non-IDR ditolak untuk pembayaran', async () => {
  const dep = await api('POST', `/api/organizations/${orgA}/departures`, tokenA, {
    package_id: packageId,
    departure_at: '2030-09-01T08:00:00.000Z',
    capacity: 5,
    status: 'open',
    currency: 'USD',
  });
  assert.equal(dep.status, 201, JSON.stringify(dep.json));
  const created = await api('POST', `/api/organizations/${orgA}/departures/${dep.json.data.id}/bookings`, tokenA, {
    participants: P1,
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(created.json.data.booking.currency, 'USD');

  const r = await makeIntent(created.json.data.booking.id);
  assert.equal(r.status, 400);
});

test('notifikasi traveler: success, failed, expired, refund + dedupe', async () => {
  const dep = await makeDeparture();
  const booking = await makeBooking(dep, { traveler_user_id: userA.id });
  const intent = await makeIntent(booking.id, tokenB);
  assert.equal(intent.status, 201, JSON.stringify(intent.json));
  const attempt = intent.json.data;
  const gross = String(attempt.amount);

  const settlePayload = {
    orderId: attempt.provider_order_id,
    grossAmount: gross,
    transactionStatus: 'settlement',
  };
  await sendWebhook(settlePayload);
  let notif = await waitNotification(booking.id, 'payment_success');
  assert.equal(notif.length, 1);
  assert.equal(notif[0].user_id, userA.id);
  assert.equal(notif[0].data.action.route, 'booking_detail');
  assert.equal(notif[0].data.bookingType, 'package');
  assert.equal(notif[0].data.organizationId, orgA);

  await sendWebhook(settlePayload);
  await new Promise((r) => setTimeout(r, 300));
  const dup = await pool.query(
    `SELECT COUNT(*)::int AS n FROM notifications WHERE data->>'bookingId' = $1 AND type = 'payment_success'`,
    [booking.id]
  );
  assert.equal(dup.rows[0].n, 1);

  const failedBooking = await makeBooking(await makeDeparture(), { traveler_user_id: userA.id });
  const failedIntent = (await makeIntent(failedBooking.id, tokenB)).json.data;
  await sendWebhook({
    orderId: failedIntent.provider_order_id,
    grossAmount: String(failedIntent.amount),
    transactionStatus: 'deny',
    fraudStatus: 'deny',
  });
  notif = await waitNotification(failedBooking.id, 'payment_failed');
  assert.equal(notif[0].user_id, userA.id);

  const expiredBooking = await makeBooking(await makeDeparture(), { traveler_user_id: userA.id });
  const expiredIntent = (await makeIntent(expiredBooking.id, tokenB)).json.data;
  await sendWebhook({
    orderId: expiredIntent.provider_order_id,
    grossAmount: String(expiredIntent.amount),
    transactionStatus: 'expire',
  });
  notif = await waitNotification(expiredBooking.id, 'payment_expired');
  assert.equal(notif[0].user_id, userA.id);

  const refundBooking = await makeBooking(await makeDeparture(), { traveler_user_id: userA.id });
  const refundIntent = (await makeIntent(refundBooking.id, tokenB)).json.data;
  const refundGross = String(refundIntent.amount);
  await sendWebhook({
    orderId: refundIntent.provider_order_id,
    grossAmount: refundGross,
    transactionStatus: 'settlement',
  });
  await waitNotification(refundBooking.id, 'payment_success');
  await sendWebhook({
    orderId: refundIntent.provider_order_id,
    grossAmount: refundGross,
    transactionStatus: 'refund',
  });
  notif = await waitNotification(refundBooking.id, 'payment_refunded');
  assert.equal(notif[0].user_id, userA.id);
});

test('list payments mengembalikan attempt & event', async () => {
  const { booking, attempt } = await setupIntent();
  await sendWebhook({
    orderId: attempt.provider_order_id,
    grossAmount: String(attempt.amount),
    transactionStatus: 'pending',
  });
  const r = await api('GET', `/api/organizations/${orgA}/bookings/${booking.id}/payments`, tokenA);
  assert.equal(r.status, 200);
  assert.equal(r.json.data.attempts.length, 1);
  assert.ok(r.json.data.events.some((e) => e.transaction_status === 'pending'));
});

test('refund: traceable request -> gateway -> ledger, payout dibatalkan', async () => {
  const { booking, attempt } = await setupIntent();
  const gross = String(attempt.amount);
  await sendWebhook({ orderId: attempt.provider_order_id, grossAmount: gross, transactionStatus: 'settlement' });

  const req = await requestRefund(booking.id, { reason: 'Batal karena sakit' });
  assert.equal(req.status, 201, JSON.stringify(req.json));
  const refund = req.json.data;
  assert.equal(refund.status, 'processing');
  assert.equal(refund.is_partial, false);
  assert.equal(Number(refund.amount), Number(attempt.amount));
  assert.ok(refund.provider_refund_id, 'refund id gateway tercatat');

  const list1 = await listRefunds(booking.id);
  assert.equal(list1.status, 200);
  assert.equal(list1.json.data.refunds.length, 1);
  assert.equal(list1.json.data.refunds[0].status, 'processing');

  const wh = await sendWebhook({
    orderId: attempt.provider_order_id,
    grossAmount: gross,
    transactionStatus: 'refund',
  });
  assert.equal(wh.status, 200, JSON.stringify(wh.json));

  const list2 = await listRefunds(booking.id);
  assert.equal(list2.json.data.refunds[0].status, 'succeeded');
  assert.equal(list2.json.data.refunds[0].gateway_status, 'refund');
  assert.ok(list2.json.data.refunds[0].resolved_at);

  const pay = await api('GET', `/api/organizations/${orgA}/bookings/${booking.id}/payments`, tokenA);
  assert.equal(pay.json.data.attempts[0].status, 'refund');
  assert.equal(pay.json.data.attempts[0].payout_status, 'failed');

  // Refund penuh sudah selesai -> tidak bisa mengajukan lagi.
  const again = await requestRefund(booking.id, {});
  assert.equal(again.status, 409);
});

test('refund parsial: status partial_refund, payout tetap pending', async () => {
  const { booking, attempt } = await setupIntent();
  const gross = String(attempt.amount);
  await sendWebhook({ orderId: attempt.provider_order_id, grossAmount: gross, transactionStatus: 'settlement' });

  const req = await requestRefund(booking.id, { amount: 1000000, reason: 'Potong biaya admin' });
  assert.equal(req.status, 201, JSON.stringify(req.json));
  assert.equal(req.json.data.is_partial, true);

  const wh = await sendWebhook({
    orderId: attempt.provider_order_id,
    grossAmount: gross,
    transactionStatus: 'partial_refund',
  });
  assert.equal(wh.status, 200, JSON.stringify(wh.json));

  const list = await listRefunds(booking.id);
  assert.equal(list.json.data.refunds[0].status, 'succeeded');

  const pay = await api('GET', `/api/organizations/${orgA}/bookings/${booking.id}/payments`, tokenA);
  assert.equal(pay.json.data.attempts[0].status, 'partial_refund');
  assert.equal(pay.json.data.attempts[0].payout_status, 'pending');
});

test('refund: butuh membership organisasi', async () => {
  const { booking } = await setupIntent();
  assert.equal((await requestRefund(booking.id, {}, null)).status, 401);
  assert.equal((await requestRefund(booking.id, {}, tokenC)).status, 404);
});

test('payout: list pending, tandai paid, ledger tercatat, tidak bisa dobel', async () => {
  const { booking, attempt } = await setupIntent();
  await sendWebhook({
    orderId: attempt.provider_order_id,
    grossAmount: String(attempt.amount),
    transactionStatus: 'settlement',
  });

  const list = await listPayouts();
  assert.equal(list.status, 200);
  const found = list.json.data.payouts.find((p) => p.id === attempt.id);
  assert.ok(found);
  assert.equal(found.payout_status, 'pending');
  assert.ok(Number(found.commission_amount) > 0);
  assert.equal(Number(found.net_amount), Number(found.amount) - Number(found.commission_amount));

  const paid = await settlePayout(attempt.id, { status: 'paid', reference: 'TRF-2026-0001' });
  assert.equal(paid.status, 200, JSON.stringify(paid.json));
  assert.equal(paid.json.data.payout_status, 'paid');
  assert.equal(paid.json.data.payout_reference, 'TRF-2026-0001');
  assert.ok(paid.json.data.payout_paid_at);

  const ledger = await pool.query(`SELECT status, net_amount, reference FROM package_payouts WHERE attempt_id = $1`, [attempt.id]);
  assert.equal(ledger.rowCount, 1);
  assert.equal(ledger.rows[0].status, 'paid');
  assert.equal(ledger.rows[0].reference, 'TRF-2026-0001');

  const again = await settlePayout(attempt.id, { status: 'paid' });
  assert.equal(again.status, 409);
});

test('payout: tandai failed, dan transaksi refunded tidak bisa dipayout', async () => {
  const { booking, attempt } = await setupIntent();
  await sendWebhook({
    orderId: attempt.provider_order_id,
    grossAmount: String(attempt.amount),
    transactionStatus: 'settlement',
  });

  const failed = await settlePayout(attempt.id, { status: 'failed', note: 'Rekening operator invalid' });
  assert.equal(failed.status, 200, JSON.stringify(failed.json));
  assert.equal(failed.json.data.payout_status, 'failed');
  assert.equal(failed.json.data.payout_note, 'Rekening operator invalid');

  // Booking lain yang direfund penuh: payout_status menjadi failed & tidak bisa diproses.
  const { booking: b2, attempt: a2 } = await setupIntent();
  const gross2 = String(a2.amount);
  await sendWebhook({ orderId: a2.provider_order_id, grossAmount: gross2, transactionStatus: 'settlement' });
  await requestRefund(b2.id, {});
  await sendWebhook({ orderId: a2.provider_order_id, grossAmount: gross2, transactionStatus: 'refund' });

  const rejected = await settlePayout(a2.id, { status: 'paid' });
  assert.equal(rejected.status, 409);
});
