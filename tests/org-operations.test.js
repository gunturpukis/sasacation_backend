// tests/org-operations.test.js
// Integration test Fase 4 — Trip Operations.
// Jalankan: node --test tests/org-operations.test.js
//
// Membutuhkan PostgreSQL dev (DATABASE_URL) + port TEST_PORT_ORG_OPS bebas.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
require('dotenv').config();
const { Pool } = require('pg');

const PORT = Number(process.env.TEST_PORT_ORG_OPS || 5131);
const BASE = `http://localhost:${PORT}`;
const EMAIL_A = 'test_ops_a@example.com';
const EMAIL_B = 'test_ops_b@example.com';
const EMAIL_C = 'test_ops_c@example.com';
const EMAIL_D = 'test_ops_d@example.com';
const EMAILS = [EMAIL_A, EMAIL_B, EMAIL_C, EMAIL_D];

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
let server = null;
let tokenA, tokenB, tokenC, tokenD;
let orgA;
let packageId;
let membershipB;
let membershipD;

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

async function cleanup() {
  const ids = (await pool.query(`SELECT id FROM users WHERE email = ANY($1)`, [EMAILS])).rows.map((r) => r.id);
  if (ids.length) {
    const orgIds = (await pool.query(`SELECT id FROM organizations WHERE created_by = ANY($1)`, [ids])).rows.map((r) => r.id);
    if (orgIds.length) {
      await pool.query(`DELETE FROM package_payment_events WHERE organization_id = ANY($1)`, [orgIds]);
      await pool.query(`DELETE FROM package_payment_attempts WHERE organization_id = ANY($1)`, [orgIds]);
      await pool.query(`DELETE FROM operational_tasks WHERE organization_id = ANY($1)`, [orgIds]);
      await pool.query(`DELETE FROM trips WHERE organization_id = ANY($1)`, [orgIds]);
      await pool.query(`DELETE FROM package_bookings WHERE organization_id = ANY($1)`, [orgIds]);
      await pool.query(`DELETE FROM organizations WHERE id = ANY($1)`, [orgIds]);
    }
  }
  await pool.query(`DELETE FROM users WHERE email = ANY($1)`, [EMAILS]);
}

const P1 = [{ full_name: 'Peserta Satu' }, { full_name: 'Peserta Dua' }];
const P_FULL = [{
  full_name: 'Budi Full',
  email: 'budi.full@example.com',
  phone: '08123456789',
  identity_number: 'KTP-123',
  special_requests: 'Vegetarian',
}];

async function makeDeparture(overrides = {}) {
  const r = await api('POST', `/api/organizations/${orgA}/departures`, tokenA, {
    package_id: packageId,
    departure_at: '2030-10-01T08:00:00.000Z',
    return_at: '2030-10-03T18:00:00.000Z',
    capacity: 20,
    status: 'open',
    ...overrides,
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json.data.id;
}

async function makeBooking(depId, participants = P1) {
  const r = await api('POST', `/api/organizations/${orgA}/departures/${depId}/bookings`, tokenA, { participants });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json.data.booking;
}

async function confirmBooking(bookingId) {
  const r = await api('POST', `/api/organizations/${orgA}/bookings/${bookingId}/confirm`, tokenA);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.data;
}

async function makeTrip(depId) {
  const r = await api('POST', `/api/organizations/${orgA}/trips`, tokenA, { departure_id: depId });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json.data;
}

async function assign(tripId, membershipId, assignmentType = 'guide') {
  return api('POST', `/api/organizations/${orgA}/trips/${tripId}/assignments`, tokenA, {
    membership_id: membershipId,
    assignment_type: assignmentType,
  });
}

async function createTask(tripId, body) {
  return api('POST', `/api/organizations/${orgA}/trips/${tripId}/tasks`, tokenA, body);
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
    assert.equal(r.status, 201, JSON.stringify(r.json));
    return r.json.data;
  };
  const a = await reg('Ops A', EMAIL_A);
  const b = await reg('Ops B', EMAIL_B);
  const c = await reg('Ops C', EMAIL_C);
  const d = await reg('Ops D', EMAIL_D);
  tokenA = a.token; tokenB = b.token; tokenC = c.token; tokenD = d.token;

  const org = await api('POST', '/api/organizations', tokenA, { name: 'Ops Org A', slug: 'ops-org-a' });
  assert.equal(org.status, 201, JSON.stringify(org.json));
  orgA = org.json.data.organization.id;

  const bm = await pool.query(
    `INSERT INTO organization_memberships (organization_id, user_id, role, status)
     VALUES ($1,$2,'staff','active') RETURNING id`,
    [orgA, b.user.id]
  );
  membershipB = bm.rows[0].id;
  const dm = await pool.query(
    `INSERT INTO organization_memberships (organization_id, user_id, role, status)
     VALUES ($1,$2,'finance','active') RETURNING id`,
    [orgA, d.user.id]
  );
  membershipD = dm.rows[0].id;

  const pkg = await api('POST', `/api/organizations/${orgA}/packages`, tokenA, {
    title: 'Paket Ops 3H2M', destination: 'Yogyakarta', duration_days: 3, base_price: 2500000,
  });
  assert.equal(pkg.status, 201, JSON.stringify(pkg.json));
  packageId = pkg.json.data.id;
  await api('POST', `/api/organizations/${orgA}/packages/${packageId}/publish`, tokenA);
});

after(async () => {
  await cleanup();
  await pool.end();
  server.kill();
});

test('auth & scope: trips butuh login dan member organisasi', async () => {
  assert.equal((await api('GET', `/api/organizations/${orgA}/trips`, null)).status, 401);
  assert.equal((await api('GET', `/api/organizations/${orgA}/trips`, tokenC)).status, 404);
  assert.equal((await api('POST', `/api/organizations/${orgA}/trips`, tokenC, {})).status, 404);
  assert.equal((await api('GET', `/api/organizations/${orgA}/operations/summary`, tokenC)).status, 404);
});

test('create trip: validasi, sukses planning, duplikat 409, staff 403', async () => {
  const dep = await makeDeparture();
  assert.equal((await api('POST', `/api/organizations/${orgA}/trips`, tokenA, {})).status, 400);
  assert.equal((await api('POST', `/api/organizations/${orgA}/trips`, tokenA, {
    departure_id: '00000000-0000-4000-8000-000000000000',
  })).status, 400);

  const trip = await makeTrip(dep);
  assert.equal(trip.status, 'planning');
  assert.equal(trip.departure_id, dep);

  assert.equal((await api('POST', `/api/organizations/${orgA}/trips`, tokenA, { departure_id: dep })).status, 409);
  assert.equal((await api('POST', `/api/organizations/${orgA}/trips`, tokenB, { departure_id: dep })).status, 403);
});

test('guide/staff: hanya trip yang di-assign + manifest dibatasi', async () => {
  const dep = await makeDeparture();
  const pending = await makeBooking(dep);
  const confirmed = await makeBooking(dep, P_FULL);
  await confirmBooking(confirmed.id);

  const trip = await makeTrip(dep);

  assert.equal((await api('GET', `/api/organizations/${orgA}/trips`, tokenB)).status, 200);
  assert.equal((await api('GET', `/api/organizations/${orgA}/trips`, tokenB)).json.data.length, 0);
  assert.equal((await api('GET', `/api/organizations/${orgA}/trips/${trip.id}`, tokenB)).status, 404);
  assert.equal((await api('GET', `/api/organizations/${orgA}/trips/${trip.id}/manifest`, tokenB)).status, 404);

  const asg = await assign(trip.id, membershipB);
  assert.equal(asg.status, 201, JSON.stringify(asg.json));

  const listB = await api('GET', `/api/organizations/${orgA}/trips`, tokenB);
  assert.equal(listB.json.data.length, 1);
  assert.equal(listB.json.data[0].id, trip.id);

  const detailB = await api('GET', `/api/organizations/${orgA}/trips/${trip.id}`, tokenB);
  assert.equal(detailB.status, 200);
  assert.equal(detailB.json.data.history, undefined);
  assert.equal(detailB.json.data.assignments[0].user_email, undefined);

  const detailA = await api('GET', `/api/organizations/${orgA}/trips/${trip.id}`, tokenA);
  assert.ok(Array.isArray(detailA.json.data.history));
  assert.ok(detailA.json.data.assignments[0].user_email);

  const full = await api('GET', `/api/organizations/${orgA}/trips/${trip.id}/manifest`, tokenA);
  assert.equal(full.status, 200);
  assert.equal(full.json.data.bookings.length, 1);
  assert.equal(full.json.data.bookings[0].id, confirmed.id);
  assert.notEqual(full.json.data.bookings[0].id, pending.id);
  assert.ok(full.json.data.bookings[0].total);
  assert.equal(full.json.data.bookings[0].participants[0].email, 'budi.full@example.com');
  assert.equal(full.json.data.bookings[0].participants[0].identity_number, 'KTP-123');

  const restricted = await api('GET', `/api/organizations/${orgA}/trips/${trip.id}/manifest`, tokenB);
  assert.equal(restricted.status, 200);
  const rb = restricted.json.data.bookings[0];
  assert.equal(rb.total, undefined);
  assert.equal(rb.participants[0].email, undefined);
  assert.equal(rb.participants[0].identity_number, undefined);
  assert.equal(rb.participants[0].full_name, 'Budi Full');
  assert.equal(rb.participants[0].phone, '08123456789');
});

test('assignment: validasi, duplikat, hapus mencabut akses guide', async () => {
  const dep = await makeDeparture();
  const trip = await makeTrip(dep);

  assert.equal((await api('POST', `/api/organizations/${orgA}/trips/${trip.id}/assignments`, tokenA, {
    membership_id: '00000000-0000-4000-8000-000000000000',
  })).status, 400);
  assert.equal((await assign(trip.id, membershipB, 'nope')).status, 400);

  const ok = await assign(trip.id, membershipB);
  assert.equal(ok.status, 201);
  assert.equal((await assign(trip.id, membershipB)).status, 409);
  assert.equal((await api('POST', `/api/organizations/${orgA}/trips/${trip.id}/assignments`, tokenB, {
    membership_id: membershipB,
  })).status, 403);

  const list = await api('GET', `/api/organizations/${orgA}/trips/${trip.id}/assignments`, tokenA);
  assert.equal(list.json.data.length, 1);

  const del = await api('DELETE', `/api/organizations/${orgA}/trips/${trip.id}/assignments/${ok.json.data.id}`, tokenA);
  assert.equal(del.status, 200);
  assert.equal((await api('GET', `/api/organizations/${orgA}/trips/${trip.id}`, tokenB)).status, 404);
  assert.equal((await api('DELETE', `/api/organizations/${orgA}/trips/${trip.id}/assignments/${ok.json.data.id}`, tokenA)).status, 404);
});

test('tasks: manage-only create, assignee update status, field lain 403', async () => {
  const dep = await makeDeparture();
  const trip = await makeTrip(dep);
  await assign(trip.id, membershipB);

  assert.equal((await api('POST', `/api/organizations/${orgA}/trips/${trip.id}/tasks`, tokenB, {
    title: 'X',
  })).status, 403);

  assert.equal((await createTask(trip.id, {})).status, 400);
  assert.equal((await createTask(trip.id, { title: 'T', priority: 'nope' })).status, 400);
  assert.equal((await createTask(trip.id, { title: 'T', due_at: 'bukan-tanggal' })).status, 400);

  const t1 = await createTask(trip.id, {
    title: 'Briefing peserta',
    required: true,
    priority: 'high',
    due_at: '2030-09-30T10:00:00Z',
    assigned_to_membership_id: membershipB,
  });
  assert.equal(t1.status, 201, JSON.stringify(t1.json));
  assert.equal(t1.json.data.status, 'todo');
  assert.equal(t1.json.data.required, true);

  const mine = await api('GET', `/api/organizations/${orgA}/trips/${trip.id}/tasks?assigned_to_me=true`, tokenB);
  assert.equal(mine.status, 200);
  assert.equal(mine.json.data.length, 1);
  assert.equal(mine.json.data[0].assignee_name, 'Ops B');

  const other = await createTask(trip.id, { title: 'Task tanpa assignee' });
  assert.equal(other.status, 201);
  assert.equal((await api('PATCH', `/api/organizations/${orgA}/trips/${trip.id}/tasks/${other.json.data.id}`, tokenB, {
    status: 'done',
  })).status, 403);

  const badStatus = await api('PATCH', `/api/organizations/${orgA}/trips/${trip.id}/tasks/${t1.json.data.id}`, tokenB, {
    status: 'nope',
  });
  assert.equal(badStatus.status, 400);

  const extra = await api('PATCH', `/api/organizations/${orgA}/trips/${trip.id}/tasks/${t1.json.data.id}`, tokenB, {
    status: 'done',
    title: 'Ganti',
  });
  assert.equal(extra.status, 403);

  const done = await api('PATCH', `/api/organizations/${orgA}/trips/${trip.id}/tasks/${t1.json.data.id}`, tokenB, {
    status: 'done',
  });
  assert.equal(done.status, 200);
  assert.equal(done.json.data.status, 'done');
  assert.ok(done.json.data.completed_at);

  const reopen = await api('PATCH', `/api/organizations/${orgA}/trips/${trip.id}/tasks/${t1.json.data.id}`, tokenA, {
    status: 'in_progress',
  });
  assert.equal(reopen.status, 200);
  assert.equal(reopen.json.data.completed_at, null);
});

test('lifecycle: readiness wajib task, force owner, start/complete, transisi ilegal', async () => {
  const dep1 = await makeDeparture();
  const trip1 = await makeTrip(dep1);
  const req = await createTask(trip1.id, { title: 'Task wajib', required: true });
  assert.equal(req.status, 201);

  const blocked = await api('PATCH', `/api/organizations/${orgA}/trips/${trip1.id}`, tokenA, { status: 'ready' });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.json.meta.pending_required_tasks, 1);

  await api('PATCH', `/api/organizations/${orgA}/trips/${trip1.id}/tasks/${req.json.data.id}`, tokenA, { status: 'done' });
  const ready = await api('PATCH', `/api/organizations/${orgA}/trips/${trip1.id}`, tokenA, { status: 'ready' });
  assert.equal(ready.status, 200);
  assert.equal(ready.json.data.status, 'ready');

  const started = await api('PATCH', `/api/organizations/${orgA}/trips/${trip1.id}`, tokenA, { status: 'in_progress' });
  assert.equal(started.status, 200);
  assert.ok(started.json.data.started_at);

  const completed = await api('PATCH', `/api/organizations/${orgA}/trips/${trip1.id}`, tokenA, { status: 'completed' });
  assert.equal(completed.status, 200);
  assert.ok(completed.json.data.completed_at);

  assert.equal((await api('PATCH', `/api/organizations/${orgA}/trips/${trip1.id}`, tokenA, { status: 'cancelled' })).status, 409);
  assert.equal((await api('PATCH', `/api/organizations/${orgA}/trips/${trip1.id}`, tokenA, { status: 'ready' })).status, 409);

  const dep2 = await makeDeparture();
  const trip2 = await makeTrip(dep2);
  await createTask(trip2.id, { title: 'Wajib 2', required: true });
  const force = await api('PATCH', `/api/organizations/${orgA}/trips/${trip2.id}`, tokenA, { status: 'ready', force: true });
  assert.equal(force.status, 200);
  assert.equal((await api('PATCH', `/api/organizations/${orgA}/trips/${trip2.id}`, tokenB, { status: 'in_progress' })).status, 403);

  const dep3 = await makeDeparture();
  const trip3 = await makeTrip(dep3);
  assert.equal((await api('PATCH', `/api/organizations/${orgA}/trips/${trip3.id}`, tokenA, { status: 'completed' })).status, 409);
  const cancelled = await api('PATCH', `/api/organizations/${orgA}/trips/${trip3.id}`, tokenA, { status: 'cancelled', reason: 'cuaca' });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.json.data.status, 'cancelled');
  assert.ok(cancelled.json.data.cancelled_at);
  assert.equal((await api('POST', `/api/organizations/${orgA}/trips`, tokenA, { departure_id: dep3 })).status, 201);
});

test('summary: finance boleh baca, staff 403, bentuk data sesuai', async () => {
  assert.equal((await api('GET', `/api/organizations/${orgA}/operations/summary`, tokenD)).status, 200);
  assert.equal((await api('GET', `/api/organizations/${orgA}/operations/summary`, tokenB)).status, 403);

  const s = await api('GET', `/api/organizations/${orgA}/operations/summary`, tokenA);
  assert.equal(s.status, 200);
  for (const k of ['planning', 'ready', 'in_progress', 'completed', 'cancelled']) {
    assert.equal(typeof s.json.data.trips[k], 'number');
  }
  assert.equal(typeof s.json.data.tasks.open_tasks, 'number');
  assert.equal(typeof s.json.data.bookings.bookings, 'number');
  assert.ok(Array.isArray(s.json.data.next_departures));
  assert.equal((await api('POST', `/api/organizations/${orgA}/trips`, tokenD, {})).status, 403);
});
