// tests/org-crm.test.js
// Integration test Fase 2A — CRM organization-scoped.
// Jalankan: node --test tests/org-crm.test.js
//
// Membutuhkan: PostgreSQL dev (DATABASE_URL) + port TEST_PORT_ORG_CRM bebas.
// Membuat 3 user temporer (test_crm_*) + organisasi, dibersihkan otomatis.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
require('dotenv').config();
const { Pool } = require('pg');

const PORT = Number(process.env.TEST_PORT_ORG_CRM || 5127);
const BASE = `http://localhost:${PORT}`;
const EMAIL_A = 'test_crm_a@example.com';
const EMAIL_B = 'test_crm_b@example.com';
const EMAIL_C = 'test_crm_c@example.com';
const EMAILS = [EMAIL_A, EMAIL_B, EMAIL_C];

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
let server = null;
let tokenA, tokenB, tokenC;
let userA, userB, userC;
let orgA, orgC;
let customerId;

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
  if (ids.length) await pool.query(`DELETE FROM organizations WHERE created_by = ANY($1)`, [ids]);
  await pool.query(`DELETE FROM users WHERE email = ANY($1)`, [EMAILS]);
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
  const a = await reg('CRM A', EMAIL_A);
  const b = await reg('CRM B', EMAIL_B);
  const c = await reg('CRM C', EMAIL_C);
  tokenA = a.token; userA = a.user.id;
  tokenB = b.token; userB = b.user.id;
  tokenC = c.token; userC = c.user.id;

  const org = await api('POST', '/api/organizations', tokenA, { name: 'CRM Org A', slug: 'crm-org-a' });
  assert.equal(org.status, 201);
  orgA = org.json.data.organization.id;

  // B = staff (member aktif), C = outsider (tidak punya membership di org A)
  await pool.query(
    `INSERT INTO organization_memberships (organization_id, user_id, role, status)
     VALUES ($1,$2,'staff','active')`,
    [orgA, userB]
  );

  const orgCRes = await api('POST', '/api/organizations', tokenC, { name: 'CRM Org C', slug: 'crm-org-c' });
  assert.equal(orgCRes.status, 201);
  orgC = orgCRes.json.data.organization.id;
});

after(async () => {
  await cleanup();
  await pool.end();
  server.kill();
});

test('tanpa token: list customers & create lead 401', async () => {
  assert.equal((await api('GET', `/api/organizations/${orgA}/customers`, null)).status, 401);
  assert.equal((await api('POST', `/api/organizations/${orgA}/leads`, null, {})).status, 401);
});

test('non-member: akses CRM organisasi lain 404', async () => {
  assert.equal((await api('GET', `/api/organizations/${orgA}/customers`, tokenC)).status, 404);
  assert.equal((await api('POST', `/api/organizations/${orgA}/leads`, tokenC, {})).status, 404);
});

test('create customer: owner 201, validasi 400', async () => {
  const bad = await api('POST', `/api/organizations/${orgA}/customers`, tokenA, { phone: '0812' });
  assert.equal(bad.status, 400);

  const ok = await api('POST', `/api/organizations/${orgA}/customers`, tokenA, {
    name: 'Budi Traveler', email: 'budi.crm@example.com', phone: '0812000000', source: 'referral',
  });
  assert.equal(ok.status, 201);
  assert.equal(ok.json.data.name, 'Budi Traveler');
  assert.equal(ok.json.data.organization_id, orgA);
  assert.equal(ok.json.data.created_by, userA);
  customerId = ok.json.data.id;
});

test('list + search customer oleh staff member', async () => {
  const all = await api('GET', `/api/organizations/${orgA}/customers`, tokenB);
  assert.equal(all.status, 200);
  assert.ok(all.json.data.some((c) => c.id === customerId));

  const search = await api('GET', `/api/organizations/${orgA}/customers?q=budi`, tokenB);
  assert.equal(search.status, 200);
  assert.ok(search.json.data.every((c) => /budi/i.test(`${c.name} ${c.email || ''}`)));
  assert.ok(search.json.data.some((c) => c.id === customerId));
});

test('detail customer memuat notes array', async () => {
  const r = await api('GET', `/api/organizations/${orgA}/customers/${customerId}`, tokenB);
  assert.equal(r.status, 200);
  assert.equal(r.json.data.customer.id, customerId);
  assert.deepEqual(r.json.data.notes, []);
});

test('customer notes: create + list, author tercatat', async () => {
  const n = await api('POST', `/api/organizations/${orgA}/customers/${customerId}/notes`, tokenB, {
    note: 'Tertarik paket Lombok 3 hari',
  });
  assert.equal(n.status, 201);
  assert.equal(n.json.data.author_user_id, userB);

  const list = await api('GET', `/api/organizations/${orgA}/customers/${customerId}/notes`, tokenA);
  assert.equal(list.status, 200);
  assert.ok(list.json.data.some((x) => x.note.includes('Lombok')));

  const bad = await api('POST', `/api/organizations/${orgA}/customers/${customerId}/notes`, tokenA, { note: '  ' });
  assert.equal(bad.status, 400);

  const missing = await api('POST', `/api/organizations/${orgA}/customers/00000000-0000-0000-0000-000000000000/notes`, tokenA, { note: 'x' });
  assert.equal(missing.status, 404);
});

test('update customer: 200, nama kosong/invalid 400', async () => {
  const ok = await api('PATCH', `/api/organizations/${orgA}/customers/${customerId}`, tokenA, { email: 'budi.updated@example.com' });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.data.email, 'budi.updated@example.com');

  const bad = await api('PATCH', `/api/organizations/${orgA}/customers/${customerId}`, tokenA, { name: '   ' });
  assert.equal(bad.status, 400);

  const none = await api('PATCH', `/api/organizations/${orgA}/customers/${customerId}`, tokenA, {});
  assert.equal(none.status, 400);
});

test('leads: create + filter status + patch', async () => {
  const created = await api('POST', `/api/organizations/${orgA}/leads`, tokenB, {
    customer_id: customerId, source: 'instagram', notes: 'Tanya harga grup',
    next_follow_up_at: '2030-01-02T03:04:05.000Z',
  });
  assert.equal(created.status, 201);
  assert.equal(created.json.data.status, 'new');
  assert.equal(created.json.data.customer_id, customerId);

  const badStatus = await api('POST', `/api/organizations/${orgA}/leads`, tokenB, { status: 'ngawur' });
  assert.equal(badStatus.status, 400);

  const list = await api('GET', `/api/organizations/${orgA}/leads?status=new`, tokenA);
  assert.equal(list.status, 200);
  assert.ok(list.json.data.some((l) => l.id === created.json.data.id && l.customer_name === 'Budi Traveler'));

  const patched = await api('PATCH', `/api/organizations/${orgA}/leads/${created.json.data.id}`, tokenA, { status: 'qualified' });
  assert.equal(patched.status, 200);
  assert.equal(patched.json.data.status, 'qualified');

  const badPatch = await api('PATCH', `/api/organizations/${orgA}/leads/${created.json.data.id}`, tokenA, { status: 'x' });
  assert.equal(badPatch.status, 400);

  const missing = await api('PATCH', `/api/organizations/${orgA}/leads/00000000-0000-0000-0000-000000000000`, tokenA, { status: 'won' });
  assert.equal(missing.status, 404);
});

test('cross-tenant: customer organisasi C tidak bisa diakses A', async () => {
  const org = await api('GET', '/api/organizations', tokenC);
  const cOrg = org.json.data[0].id;
  const cCust = await api('POST', `/api/organizations/${cOrg}/customers`, tokenC, { name: 'Customer C' });
  assert.equal(cCust.status, 201);

  assert.equal((await api('GET', `/api/organizations/${cOrg}/customers/${cCust.json.data.id}`, tokenA)).status, 404);
  assert.equal((await api('GET', `/api/organizations/${cOrg}/customers/${cCust.json.data.id}`, tokenC)).status, 200);
});
