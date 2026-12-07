// tests/traveler-packages.test.js
// Integration test — public traveler package discovery + booking (tanpa payment).
// Jalankan: node --test tests/traveler-packages.test.js
//
// Membutuhkan: PostgreSQL dev (DATABASE_URL) + port TEST_PORT_TRAVELER bebas,
// dan migrasi org/catalog/departures/payments sudah dijalankan.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const crypto = require('crypto');
require('dotenv').config();
const { Pool } = require('pg');

const PORT = Number(process.env.TEST_PORT_TRAVELER || 5135);
const BASE = `http://localhost:${PORT}`;
const SERVER_KEY = 'test_server_key';
const EMAIL_OP = 'test_trv_op@example.com';
const EMAIL_A = 'test_trv_a@example.com';
const EMAIL_B = 'test_trv_b@example.com';
const EMAILS = [EMAIL_OP, EMAIL_A, EMAIL_B];

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
let server = null;
let tokenOp, tokenA, tokenB;
let userA, userB;
let orgId;
let packageId;
let draftPackageId;

async function api(method, path, tok, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(tok ? { Authorization: `Bearer ${tok}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* non-JSON */
  }
  return { status: res.status, json };
}

async function waitHealthy() {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${BASE}/health`);
      if (r.ok) return;
    } catch {
      /* belum nyala */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('server tidak nyala');
}

async function cleanup() {
  const ids = (
    await pool.query(`SELECT id FROM users WHERE email = ANY($1)`, [EMAILS])
  ).rows.map((r) => r.id);
  if (ids.length) {
    const orgIds = (
      await pool.query(`SELECT id FROM organizations WHERE created_by = ANY($1)`, [
        ids,
      ])
    ).rows.map((r) => r.id);
    if (orgIds.length) {
      await pool.query(
        `DELETE FROM package_payment_events WHERE organization_id = ANY($1)`,
        [orgIds]
      );
      await pool.query(
        `DELETE FROM package_payment_attempts WHERE organization_id = ANY($1)`,
        [orgIds]
      );
      await pool.query(
        `DELETE FROM package_bookings WHERE organization_id = ANY($1)`,
        [orgIds]
      );
      await pool.query(`DELETE FROM organizations WHERE id = ANY($1)`, [orgIds]);
    }
  }
  await pool.query(`DELETE FROM users WHERE email = ANY($1)`, [EMAILS]);
}

async function makeDeparture(pkgId, overrides = {}) {
  const r = await api('POST', `/api/organizations/${orgId}/departures`, tokenOp, {
    package_id: pkgId,
    departure_at: '2030-08-01T08:00:00.000Z',
    return_at: '2030-08-03T18:00:00.000Z',
    capacity: 10,
    status: 'open',
    ...overrides,
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json.data;
}

async function makeTravelerBooking(tok, { capacity = 5, pkgId = packageId } = {}) {
  const dep = await makeDeparture(pkgId, { capacity });
  const r = await api(
    'POST',
    `/api/traveler/packages/${pkgId}/departures/${dep.id}/bookings`,
    tok,
    { participants: [{ full_name: 'Traveler 1' }, { full_name: 'Traveler 2' }] }
  );
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return { dep, booking: r.json.data.booking };
}

function sign(orderId, statusCode, grossAmount) {
  return crypto
    .createHash('sha512')
    .update(`${orderId}${statusCode}${grossAmount}${SERVER_KEY}`)
    .digest('hex');
}

async function sendWebhook({
  orderId,
  statusCode = '200',
  grossAmount,
  transactionStatus,
  fraudStatus = 'accept',
}) {
  return api('POST', '/api/package-payments/webhook/midtrans', null, {
    order_id: orderId,
    status_code: statusCode,
    gross_amount: grossAmount,
    transaction_status: transactionStatus,
    fraud_status: fraudStatus,
    signature_key: sign(orderId, statusCode, grossAmount),
  });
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
    },
    stdio: 'ignore',
  });
  await waitHealthy();
  await cleanup();

  const reg = async (name, email) => {
    const r = await api('POST', '/api/auth/register', null, {
      name,
      email,
      password: 'secret123',
    });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    return r.json.data;
  };
  const op = await reg('Traveler Op', EMAIL_OP);
  const a = await reg('Traveler A', EMAIL_A);
  const b = await reg('Traveler B', EMAIL_B);
  tokenOp = op.token;
  tokenA = a.token;
  tokenB = b.token;
  userA = a.user;
  userB = b.user;

  const org = await api('POST', '/api/organizations', tokenOp, {
    name: 'Traveler Op Org',
    slug: 'traveler-op-org',
  });
  assert.equal(org.status, 201, JSON.stringify(org.json));
  orgId = org.json.data.organization.id;

  const pkg = await api('POST', `/api/organizations/${orgId}/packages`, tokenOp, {
    title: 'Paket Traveler 3H2M',
    destination: 'Lombok',
    duration_days: 3,
    base_price: 1000000,
  });
  assert.equal(pkg.status, 201, JSON.stringify(pkg.json));
  packageId = pkg.json.data.id;
  await api(
    'POST',
    `/api/organizations/${orgId}/packages/${packageId}/publish`,
    tokenOp
  );

  const draft = await api('POST', `/api/organizations/${orgId}/packages`, tokenOp, {
    title: 'Paket Draft Rahasia',
    destination: 'Bali',
    base_price: 500000,
  });
  assert.equal(draft.status, 201, JSON.stringify(draft.json));
  draftPackageId = draft.json.data.id;
});

after(async () => {
  await cleanup();
  await pool.end();
  server.kill();
});

test('discovery publik: hanya paket published yang tampil', async () => {
  const r = await api('GET', '/api/traveler/packages');
  assert.equal(r.status, 200);
  const titles = r.json.data.map((p) => p.title);
  assert.ok(titles.includes('Paket Traveler 3H2M'));
  assert.ok(!titles.includes('Paket Draft Rahasia'));
});

test('detail paket published publik; draft 404', async () => {
  const ok = await api('GET', `/api/traveler/packages/${packageId}`);
  assert.equal(ok.status, 200);
  assert.equal(ok.json.data.package.id, packageId);

  const draft = await api('GET', `/api/traveler/packages/${draftPackageId}`);
  assert.equal(draft.status, 404);
});

test('departures publik: mengembalikan departure bookable', async () => {
  await makeDeparture(packageId, { capacity: 5 });
  const r = await api('GET', `/api/traveler/packages/${packageId}/departures`);
  assert.equal(r.status, 200);
  assert.ok(r.json.data.length >= 1);
  assert.ok(r.json.data.every((d) => d.seats_available > 0));
});

test('booking tanpa token 401', async () => {
  const dep = await makeDeparture(packageId, { capacity: 5 });
  const r = await api(
    'POST',
    `/api/traveler/packages/${packageId}/departures/${dep.id}/bookings`,
    null,
    { participants: [{ full_name: 'X' }] }
  );
  assert.equal(r.status, 401);
});

test('traveler membuat booking: pending, traveler_user_id server-side, organisasi dari departure', async () => {
  const dep = await makeDeparture(packageId, { capacity: 5 });
  const r = await api(
    'POST',
    `/api/traveler/packages/${packageId}/departures/${dep.id}/bookings`,
    tokenA,
    {
      // Upaya spoof: traveler_user_id/org id diabaikan server.
      traveler_user_id: userB.id,
      organization_id: '00000000-0000-0000-0000-000000000000',
      participants: [{ full_name: 'Peserta A1' }, { full_name: 'Peserta A2' }],
    }
  );
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const booking = r.json.data.booking;
  assert.equal(booking.status, 'pending');
  assert.equal(booking.traveler_user_id, userA.id);
  assert.equal(booking.organization_id, orgId);
  assert.equal(booking.participant_count, 2);
  assert.equal(Number(booking.total), 2000000);
  assert.equal(r.json.data.participants.length, 2);
});

test('ownership: traveler B tidak bisa melihat/membatalkan booking A (404)', async () => {
  const dep = await makeDeparture(packageId, { capacity: 5 });
  const created = await api(
    'POST',
    `/api/traveler/packages/${packageId}/departures/${dep.id}/bookings`,
    tokenA,
    { participants: [{ full_name: 'Milik A' }] }
  );
  assert.equal(created.status, 201);
  const bookingId = created.json.data.booking.id;

  const read = await api('GET', `/api/traveler/package-bookings/${bookingId}`, tokenB);
  assert.equal(read.status, 404);

  const cancel = await api(
    'POST',
    `/api/traveler/package-bookings/${bookingId}/cancel`,
    tokenB
  );
  assert.equal(cancel.status, 404);
});

test('anti-oversell: dua booking paralel untuk kursi terakhir hanya satu yang 201', async () => {
  const dep = await makeDeparture(packageId, { capacity: 2 });
  const bookTwo = (tok) =>
    api(
      'POST',
      `/api/traveler/packages/${packageId}/departures/${dep.id}/bookings`,
      tok,
      { participants: [{ full_name: 'P1' }, { full_name: 'P2' }] }
    );
  const [r1, r2] = await Promise.all([bookTwo(tokenA), bookTwo(tokenB)]);
  const statuses = [r1.status, r2.status].sort();
  assert.deepEqual(statuses, [201, 409], `${r1.status}/${r2.status}`);
});

test('cancel pending melepas kursi tepat sekali', async () => {
  const dep = await makeDeparture(packageId, { capacity: 2 });
  const created = await api(
    'POST',
    `/api/traveler/packages/${packageId}/departures/${dep.id}/bookings`,
    tokenA,
    { participants: [{ full_name: 'A' }, { full_name: 'B' }] }
  );
  assert.equal(created.status, 201);
  const bookingId = created.json.data.booking.id;

  const before = await pool.query(
    `SELECT seats_taken FROM departures WHERE id = $1`,
    [dep.id]
  );
  assert.equal(before.rows[0].seats_taken, 2);

  const cancel = await api(
    'POST',
    `/api/traveler/package-bookings/${bookingId}/cancel`,
    tokenA
  );
  assert.equal(cancel.status, 200);

  const afterRow = await pool.query(
    `SELECT seats_taken FROM departures WHERE id = $1`,
    [dep.id]
  );
  assert.equal(afterRow.rows[0].seats_taken, 0);

  // Cancel kedua tidak boleh mengurangi kursi lagi.
  const again = await api(
    'POST',
    `/api/traveler/package-bookings/${bookingId}/cancel`,
    tokenA
  );
  assert.equal(again.status, 409);
  const finalRow = await pool.query(
    `SELECT seats_taken FROM departures WHERE id = $1`,
    [dep.id]
  );
  assert.equal(finalRow.rows[0].seats_taken, 0);
});

test('booking ke paket draft 404', async () => {
  const dep = await makeDeparture(draftPackageId, { capacity: 5 });
  const r = await api(
    'POST',
    `/api/traveler/packages/${draftPackageId}/departures/${dep.id}/bookings`,
    tokenA,
    { participants: [{ full_name: 'X' }] }
  );
  assert.equal(r.status, 404);
});

test('expiry lazy melepas kursi dan menandai booking expired saat di-list', async () => {
  const dep = await makeDeparture(packageId, { capacity: 2 });
  const created = await api(
    'POST',
    `/api/traveler/packages/${packageId}/departures/${dep.id}/bookings`,
    tokenA,
    { participants: [{ full_name: 'A' }, { full_name: 'B' }] }
  );
  assert.equal(created.status, 201);
  const bookingId = created.json.data.booking.id;

  await pool.query(
    `UPDATE package_bookings SET expires_at = NOW() - INTERVAL '5 minutes' WHERE id = $1`,
    [bookingId]
  );

  const list = await api('GET', '/api/traveler/package-bookings', tokenA);
  assert.equal(list.status, 200);
  const b = list.json.data.find((x) => x.id === bookingId);
  assert.equal(b.status, 'expired');

  const depRow = await pool.query(
    `SELECT seats_taken FROM departures WHERE id = $1`,
    [dep.id]
  );
  assert.equal(depRow.rows[0].seats_taken, 0);
});

test('payment intent traveler: 401 tanpa login, 404 bukan pemilik', async () => {
  const { booking } = await makeTravelerBooking(tokenA);

  const noAuth = await api(
    'POST',
    `/api/traveler/package-bookings/${booking.id}/payment-intents`,
    null
  );
  assert.equal(noAuth.status, 401);

  const notOwner = await api(
    'POST',
    `/api/traveler/package-bookings/${booking.id}/payment-intents`,
    tokenB
  );
  assert.equal(notOwner.status, 404);

  const listNoAuth = await api(
    'GET',
    `/api/traveler/package-bookings/${booking.id}/payments`,
    null
  );
  assert.equal(listNoAuth.status, 401);

  const listNotOwner = await api(
    'GET',
    `/api/traveler/package-bookings/${booking.id}/payments`,
    tokenB
  );
  assert.equal(listNotOwner.status, 404);
});

test('payment intent traveler: pemilik membuat intent IDR, klik ganda reuse', async () => {
  const { booking } = await makeTravelerBooking(tokenA);

  const first = await api(
    'POST',
    `/api/traveler/package-bookings/${booking.id}/payment-intents`,
    tokenA
  );
  assert.equal(first.status, 201, JSON.stringify(first.json));
  const attempt = first.json.data;
  assert.equal(attempt.status, 'pending');
  assert.equal(attempt.currency, 'IDR');
  assert.equal(Number(attempt.amount), Number(booking.total));
  assert.ok(attempt.provider_order_id.startsWith('PKGPAY-'));
  assert.ok(attempt.snap_token.startsWith('mock-'));

  const again = await api(
    'POST',
    `/api/traveler/package-bookings/${booking.id}/payment-intents`,
    tokenA
  );
  assert.equal(again.status, 200, JSON.stringify(again.json));
  assert.equal(again.json.data.provider_order_id, attempt.provider_order_id);

  const list = await api(
    'GET',
    `/api/traveler/package-bookings/${booking.id}/payments`,
    tokenA
  );
  assert.equal(list.status, 200, JSON.stringify(list.json));
  assert.equal(list.json.data.booking.id, booking.id);
  assert.equal(list.json.data.attempts.length, 1);
});

test('webhook settlement mengonfirmasi booking traveler, kursi tetap', async () => {
  const { dep, booking } = await makeTravelerBooking(tokenA);
  const intent = await api(
    'POST',
    `/api/traveler/package-bookings/${booking.id}/payment-intents`,
    tokenA
  );
  assert.equal(intent.status, 201, JSON.stringify(intent.json));
  const attempt = intent.json.data;

  const wh = await sendWebhook({
    orderId: attempt.provider_order_id,
    grossAmount: String(attempt.amount),
    transactionStatus: 'settlement',
  });
  assert.equal(wh.status, 200, JSON.stringify(wh.json));
  assert.equal(wh.json.data.booking_status, 'confirmed');

  const detail = await api(
    'GET',
    `/api/traveler/package-bookings/${booking.id}`,
    tokenA
  );
  assert.equal(detail.status, 200, JSON.stringify(detail.json));
  assert.equal(detail.json.data.booking.status, 'confirmed');

  const pay = await api(
    'GET',
    `/api/traveler/package-bookings/${booking.id}/payments`,
    tokenA
  );
  assert.equal(pay.status, 200);
  assert.equal(pay.json.data.attempts[0].status, 'settlement');
  assert.ok(pay.json.data.attempts[0].paid_at);
  assert.ok(Number(pay.json.data.attempts[0].commission_amount) > 0);
  assert.equal(
    Number(pay.json.data.attempts[0].net_amount),
    Number(booking.total) -
      Number(pay.json.data.attempts[0].commission_amount)
  );
  assert.equal(pay.json.data.attempts[0].payout_status, 'pending');

  const depRow = await pool.query(
    `SELECT seats_taken FROM departures WHERE id = $1`,
    [dep.id]
  );
  assert.equal(depRow.rows[0].seats_taken, 2);
});

test('trip info traveler: null sebelum ada trip, status setelah dibuat, ownership 404', async () => {
  const { dep, booking } = await makeTravelerBooking(tokenA);

  assert.equal(
    (await api('GET', `/api/traveler/package-bookings/${booking.id}/trip`, null)).status,
    401
  );
  assert.equal(
    (await api('GET', `/api/traveler/package-bookings/${booking.id}/trip`, tokenB)).status,
    404
  );

  const none = await api(
    'GET',
    `/api/traveler/package-bookings/${booking.id}/trip`,
    tokenA
  );
  assert.equal(none.status, 200, JSON.stringify(none.json));
  assert.equal(none.json.data.trip, null);
  assert.equal(none.json.data.departure.id, dep.id);
  assert.equal(none.json.data.departure.package_title, 'Paket Traveler 3H2M');

  const trip = await api('POST', `/api/organizations/${orgId}/trips`, tokenOp, {
    departure_id: dep.id,
  });
  assert.equal(trip.status, 201, JSON.stringify(trip.json));

  const info = await api(
    'GET',
    `/api/traveler/package-bookings/${booking.id}/trip`,
    tokenA
  );
  assert.equal(info.status, 200, JSON.stringify(info.json));
  assert.equal(info.json.data.trip.id, trip.json.data.id);
  assert.equal(info.json.data.trip.status, 'planning');
  // Data internal operator tidak boleh bocor.
  assert.equal(info.json.data.trip.notes, undefined);
  assert.equal(info.json.data.trip.payout_status, undefined);
});
