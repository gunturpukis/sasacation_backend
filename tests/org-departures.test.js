// tests/org-departures.test.js
// Integration test Fase 3A — Departures + Package Booking (TANPA payment).
// Jalankan: node --test tests/org-departures.test.js
//
// Membutuhkan: PostgreSQL dev (DATABASE_URL) + port TEST_PORT_ORG_DEP bebas.
// Membuat 3 user temporer (test_dep_*) + organisasi, dibersihkan otomatis.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
require('dotenv').config();
const { Pool } = require('pg');

const PORT = Number(process.env.TEST_PORT_ORG_DEP || 5129);
const BASE = `http://localhost:${PORT}`;
const EMAIL_A = 'test_dep_a@example.com';
const EMAIL_B = 'test_dep_b@example.com';
const EMAIL_C = 'test_dep_c@example.com';
const EMAILS = [EMAIL_A, EMAIL_B, EMAIL_C];

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
let server = null;
let tokenA, tokenB, tokenC;
let userB;
let orgA;
let packageId;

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
      // hapus booking dulu (FK departure RESTRICT)
      await pool.query(`DELETE FROM package_bookings WHERE organization_id = ANY($1)`, [orgIds]);
      await pool.query(`DELETE FROM organizations WHERE id = ANY($1)`, [orgIds]);
    }
  }
  await pool.query(`DELETE FROM users WHERE email = ANY($1)`, [EMAILS]);
}

const P1 = [{ full_name: 'Peserta Satu' }, { full_name: 'Peserta Dua' }];
const P3 = [{ full_name: 'A' }, { full_name: 'B' }, { full_name: 'C' }];

async function makeDeparture(overrides = {}) {
  const r = await api('POST', `/api/organizations/${orgA}/departures`, tokenA, {
    package_id: packageId,
    departure_at: '2030-06-01T08:00:00.000Z',
    return_at: '2030-06-03T18:00:00.000Z',
    capacity: 10,
    status: 'open',
    ...overrides,
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json.data;
}

before(async () => {
  server = spawn('node', ['src/index.js'], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: String(PORT) },
    stdio: 'ignore',
  });
  await waitHealthy();
  await cleanup();

  const reg = async (name, email) => {
    const r = await api('POST', '/api/auth/register', null, { name, email, password: 'secret123' });
    assert.equal(r.status, 201);
    return r.json.data;
  };
  const a = await reg('Dep A', EMAIL_A);
  const b = await reg('Dep B', EMAIL_B);
  const c = await reg('Dep C', EMAIL_C);
  tokenA = a.token; tokenB = b.token; tokenC = c.token;
  userB = b.user;

  const org = await api('POST', '/api/organizations', tokenA, { name: 'Dep Org A', slug: 'dep-org-a' });
  assert.equal(org.status, 201);
  orgA = org.json.data.organization.id;

  await pool.query(
    `INSERT INTO organization_memberships (organization_id, user_id, role, status)
     VALUES ($1,$2,'staff','active')`,
    [orgA, b.user.id]
  );

  const pkg = await api('POST', `/api/organizations/${orgA}/packages`, tokenA, {
    title: 'Paket Uji 3H2M', destination: 'Lombok', duration_days: 3, base_price: 3000000,
  });
  assert.equal(pkg.status, 201);
  packageId = pkg.json.data.id;
  await api('POST', `/api/organizations/${orgA}/packages/${packageId}/publish`, tokenA);
});

after(async () => {
  await cleanup();
  await pool.end();
  server.kill();
});

test('tanpa token: list departures 401', async () => {
  assert.equal((await api('GET', `/api/organizations/${orgA}/departures`, null)).status, 401);
});

test('non-member: akses departures org lain 404', async () => {
  assert.equal((await api('GET', `/api/organizations/${orgA}/departures`, tokenC)).status, 404);
});

test('create departure: validasi + sukses', async () => {
  assert.equal((await api('POST', `/api/organizations/${orgA}/departures`, tokenA, {})).status, 400);
  assert.equal((await api('POST', `/api/organizations/${orgA}/departures`, tokenA, {
    package_id: packageId, departure_at: '2030-01-01T00:00:00Z', capacity: 0,
  })).status, 400);
  assert.equal((await api('POST', `/api/organizations/${orgA}/departures`, tokenA, {
    package_id: packageId, departure_at: '2030-01-03T00:00:00Z', return_at: '2030-01-01T00:00:00Z', capacity: 5,
  })).status, 400);

  const dep = await makeDeparture();
  assert.equal(dep.capacity, 10);
  assert.equal(dep.seats_taken, 0);
  assert.equal(dep.seats_available, 10);
  assert.equal(dep.status, 'open');
});

test('role: staff tidak boleh create departure, boleh baca', async () => {
  assert.equal((await api('POST', `/api/organizations/${orgA}/departures`, tokenB, {
    package_id: packageId, departure_at: '2030-07-01T00:00:00Z', capacity: 5,
  })).status, 403);
  assert.equal((await api('GET', `/api/organizations/${orgA}/departures`, tokenB)).status, 200);
});

test('create booking: validasi + sukses, kursi berkurang, snapshot tersimpan', async () => {
  const dep = await makeDeparture({ capacity: 10 });

  const empty = await api('POST', `/api/organizations/${orgA}/departures/${dep.id}/bookings`, tokenB, { participants: [] });
  assert.equal(empty.status, 400);

  const created = await api('POST', `/api/organizations/${orgA}/departures/${dep.id}/bookings`, tokenB, { participants: P1 });
  assert.equal(created.status, 201);
  const booking = created.json.data.booking;
  assert.equal(booking.status, 'pending');
  assert.equal(booking.participant_count, 2);
  assert.ok(booking.booking_code.startsWith('PKG-'));
  assert.ok(booking.expires_at);
  assert.equal(Number(booking.subtotal), 6000000);
  assert.equal(Number(booking.total), 6000000);
  assert.equal(booking.currency, 'IDR');
  assert.equal(booking.package_snapshot.package.title, 'Paket Uji 3H2M');

  const avail = await api('GET', `/api/organizations/${orgA}/departures/${dep.id}/availability`, tokenA);
  assert.equal(avail.status, 200);
  assert.equal(avail.json.data.seats_taken, 2);
  assert.equal(avail.json.data.seats_available, 8);
});

test('snapshot tidak berubah saat package diedit', async () => {
  const dep = await makeDeparture({ capacity: 5 });
  const created = await api('POST', `/api/organizations/${orgA}/departures/${dep.id}/bookings`, tokenA, { participants: P1 });
  const bookingId = created.json.data.booking.id;

  await api('PATCH', `/api/organizations/${orgA}/packages/${packageId}`, tokenA, { base_price: 9999999 });
  const got = await api('GET', `/api/organizations/${orgA}/bookings/${bookingId}`, tokenA);
  assert.equal(Number(got.json.data.booking.subtotal), 6000000);

  await api('PATCH', `/api/organizations/${orgA}/packages/${packageId}`, tokenA, { base_price: 3000000 });
});

test('confirm: staff 403, owner 200 tanpa ubah kursi, idempotent tanpa history ganda', async () => {
  const dep = await makeDeparture({ capacity: 5 });
  const created = await api('POST', `/api/organizations/${orgA}/departures/${dep.id}/bookings`, tokenA, { participants: P1 });
  const bookingId = created.json.data.booking.id;

  assert.equal((await api('POST', `/api/organizations/${orgA}/bookings/${bookingId}/confirm`, tokenB)).status, 403);

  const ok = await api('POST', `/api/organizations/${orgA}/bookings/${bookingId}/confirm`, tokenA);
  assert.equal(ok.status, 200);
  assert.equal(ok.json.data.status, 'confirmed');

  const again = await api('POST', `/api/organizations/${orgA}/bookings/${bookingId}/confirm`, tokenA);
  assert.equal(again.status, 200);
  assert.equal(again.json.data.status, 'confirmed');

  const avail = await api('GET', `/api/organizations/${orgA}/departures/${dep.id}/availability`, tokenA);
  assert.equal(avail.json.data.seats_taken, 2);

  const detail = await api('GET', `/api/organizations/${orgA}/bookings/${bookingId}`, tokenA);
  const confirmEntries = detail.json.data.history.filter((h) => h.to_status === 'confirmed');
  assert.equal(confirmEntries.length, 1);
});

test('cancel: lepas kursi sekali, cancel kedua 409', async () => {
  const dep = await makeDeparture({ capacity: 5 });
  const created = await api('POST', `/api/organizations/${orgA}/departures/${dep.id}/bookings`, tokenA, { participants: P1 });
  const bookingId = created.json.data.booking.id;

  const c1 = await api('POST', `/api/organizations/${orgA}/bookings/${bookingId}/cancel`, tokenA, { reason: 'test' });
  assert.equal(c1.status, 200);
  assert.equal(c1.json.data.status, 'cancelled');

  const avail = await api('GET', `/api/organizations/${orgA}/departures/${dep.id}/availability`, tokenA);
  assert.equal(avail.json.data.seats_taken, 0);

  const c2 = await api('POST', `/api/organizations/${orgA}/bookings/${bookingId}/cancel`, tokenA, {});
  assert.equal(c2.status, 409);
  const avail2 = await api('GET', `/api/organizations/${orgA}/departures/${dep.id}/availability`, tokenA);
  assert.equal(avail2.json.data.seats_taken, 0);
});

test('kapasitas: booking melebihi capacity 409', async () => {
  const dep = await makeDeparture({ capacity: 2 });
  const first = await api('POST', `/api/organizations/${orgA}/departures/${dep.id}/bookings`, tokenA, { participants: P1 });
  assert.equal(first.status, 201);
  const over = await api('POST', `/api/organizations/${orgA}/departures/${dep.id}/bookings`, tokenA, { participants: [{ full_name: 'X' }] });
  assert.equal(over.status, 409);

  const avail = await api('GET', `/api/organizations/${orgA}/departures/${dep.id}/availability`, tokenA);
  assert.equal(avail.json.data.seats_available, 0);
  assert.equal(avail.json.data.bookable, false);
});

test('konkurensi: kursi terakhir tidak oversell', async () => {
  const dep = await makeDeparture({ capacity: 1 });
  const path = `/api/organizations/${orgA}/departures/${dep.id}/bookings`;
  const [r1, r2] = await Promise.all([
    api('POST', path, tokenA, { participants: [{ full_name: 'A' }] }),
    api('POST', path, tokenB, { participants: [{ full_name: 'B' }] }),
  ]);
  const statuses = [r1.status, r2.status].sort();
  assert.deepEqual(statuses, [201, 409]);

  const avail = await api('GET', `/api/organizations/${orgA}/departures/${dep.id}/availability`, tokenA);
  assert.equal(avail.json.data.seats_taken, 1);
});

test('expiry lazy: kursi dilepas & status expired', async () => {
  const dep = await makeDeparture({ capacity: 5 });
  const created = await api('POST', `/api/organizations/${orgA}/departures/${dep.id}/bookings`, tokenA, { participants: P3 });
  const bookingId = created.json.data.booking.id;

  await pool.query(`UPDATE package_bookings SET expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1`, [bookingId]);

  const avail = await api('GET', `/api/organizations/${orgA}/departures/${dep.id}/availability`, tokenA);
  assert.equal(avail.json.data.seats_taken, 0);
  assert.equal(avail.json.data.seats_available, 5);

  const got = await api('GET', `/api/organizations/${orgA}/bookings/${bookingId}`, tokenA);
  assert.equal(got.json.data.booking.status, 'expired');
  assert.ok(got.json.data.history.some((h) => h.to_status === 'expired'));
});

test('cross-tenant: C tidak bisa lihat/book departure A', async () => {
  const dep = await makeDeparture({ capacity: 5 });
  const created = await api('POST', `/api/organizations/${orgA}/departures/${dep.id}/bookings`, tokenA, { participants: P1 });
  const bookingId = created.json.data.booking.id;

  assert.equal((await api('GET', `/api/organizations/${orgA}/bookings/${bookingId}`, tokenC)).status, 404);
  assert.equal((await api('GET', `/api/organizations/${orgA}/departures/${dep.id}`, tokenC)).status, 404);
  assert.equal((await api('POST', `/api/organizations/${orgA}/departures/${dep.id}/bookings`, tokenC, { participants: P1 })).status, 404);
});

test('notifikasi traveler: created, confirmed, cancelled, expired', async () => {
  const dep = await makeDeparture({ capacity: 10 });

  const created = await api('POST', `/api/organizations/${orgA}/departures/${dep.id}/bookings`, tokenB, {
    participants: P1,
    traveler_user_id: userB.id,
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const bookingId = created.json.data.booking.id;

  let notif = await waitNotification(bookingId, 'booking_created');
  assert.equal(notif.length, 1);
  assert.equal(notif[0].user_id, userB.id);
  assert.equal(notif[0].data.action.route, 'booking_detail');
  assert.equal(notif[0].data.bookingType, 'package');
  assert.equal(notif[0].data.bookingId, bookingId);

  const inbox = await api('GET', '/api/notifications?limit=50', tokenB);
  assert.equal(inbox.status, 200);
  assert.ok(inbox.json.data.some(
    (n) => n.type === 'booking_created' && n.data.bookingId === bookingId
  ));

  const confirmed = await api('POST', `/api/organizations/${orgA}/bookings/${bookingId}/confirm`, tokenA);
  assert.equal(confirmed.status, 200);
  notif = await waitNotification(bookingId, 'booking_confirmed');
  assert.equal(notif.length, 1);
  assert.equal(notif[0].user_id, userB.id);

  const cancelDep = await makeDeparture({ capacity: 10 });
  const toCancel = await api('POST', `/api/organizations/${orgA}/departures/${cancelDep.id}/bookings`, tokenB, {
    participants: P1,
    traveler_user_id: userB.id,
  });
  const cancelId = toCancel.json.data.booking.id;
  await api('POST', `/api/organizations/${orgA}/bookings/${cancelId}/cancel`, tokenA, { reason: 'uji cancel' });
  notif = await waitNotification(cancelId, 'booking_cancelled');
  assert.match(notif[0].body, /uji cancel/);

  const expireDep = await makeDeparture({ capacity: 10 });
  const toExpire = await api('POST', `/api/organizations/${orgA}/departures/${expireDep.id}/bookings`, tokenB, {
    participants: P1,
    traveler_user_id: userB.id,
  });
  const expireId = toExpire.json.data.booking.id;
  await pool.query(`UPDATE package_bookings SET expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1`, [expireId]);
  await api('GET', `/api/organizations/${orgA}/departures/${expireDep.id}/availability`, tokenA);
  notif = await waitNotification(expireId, 'booking_expired');
  assert.equal(notif[0].user_id, userB.id);
});

test('booking dengan traveler_user_id tidak dikenal ditolak', async () => {
  const dep = await makeDeparture({ capacity: 5 });
  const r = await api('POST', `/api/organizations/${orgA}/departures/${dep.id}/bookings`, tokenA, {
    participants: P1,
    traveler_user_id: '00000000-0000-4000-8000-000000000000',
  });
  assert.equal(r.status, 400);
});

test('update departure: capacity < seats_taken ditolak', async () => {
  const dep = await makeDeparture({ capacity: 5 });
  await api('POST', `/api/organizations/${orgA}/departures/${dep.id}/bookings`, tokenA, { participants: P3 });

  const bad = await api('PATCH', `/api/organizations/${orgA}/departures/${dep.id}`, tokenA, { capacity: 2 });
  assert.equal(bad.status, 409);

  const ok = await api('PATCH', `/api/organizations/${orgA}/departures/${dep.id}`, tokenA, { capacity: 6 });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.data.capacity, 6);
});
