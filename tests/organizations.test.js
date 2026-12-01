// tests/organizations.test.js
// Integration test Fase 1 — Organization Foundation.
// Jalankan: node --test tests/organizations.test.js
//
// Membutuhkan: PostgreSQL dev (DATABASE_URL) + port TEST_PORT_ORGS bebas.
// TIDAK butuh Midtrans/Ollama/Firebase. Membuat 2 user temporer (test_org_*)
// yang beserta organisasinya DIBERSIHKAN otomatis.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
require('dotenv').config();
const { Pool } = require('pg');

const PORT = Number(process.env.TEST_PORT_ORGS || 5126);
const BASE = `http://localhost:${PORT}`;
const EMAIL_A = 'test_org_a@example.com';
const EMAIL_B = 'test_org_b@example.com';
const EMAILS = [EMAIL_A, EMAIL_B];

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
let server = null;
let tokenA = null;
let tokenB = null;
let userA = null;
let userB = null;
let ORG_A = null;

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
    await pool.query(`DELETE FROM organizations WHERE created_by = ANY($1)`, [ids]); // cascade membership
  }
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

  const regA = await api('POST', '/api/auth/register', null, {
    name: 'Org User A', email: EMAIL_A, password: 'secret123',
  });
  assert.equal(regA.status, 201);
  tokenA = regA.json.data.token;
  userA = regA.json.data.user.id;

  const regB = await api('POST', '/api/auth/register', null, {
    name: 'Org User B', email: EMAIL_B, password: 'secret123',
  });
  assert.equal(regB.status, 201);
  tokenB = regB.json.data.token;
  userB = regB.json.data.user.id;
});

after(async () => {
  await cleanup();
  await pool.end();
  server.kill();
});

test('tanpa token: create/list/detail ditolak 401', async () => {
  const c = await api('POST', '/api/organizations', null, { name: 'X' });
  assert.equal(c.status, 401);
  const l = await api('GET', '/api/organizations', null);
  assert.equal(l.status, 401);
  const d = await api('GET', '/api/organizations/00000000-0000-0000-0000-000000000000', null);
  assert.equal(d.status, 401);
});

test('create: creator jadi owner, created_by diambil dari token bukan body', async () => {
  const { status, json } = await api('POST', '/api/organizations', tokenA, {
    name: 'Test Org A',
    slug: '  Test Org A!! ',
    description: 'Workspace uji A',
    created_by: userB, // harus diabaikan
    role: 'admin',     // harus diabaikan
  });
  assert.equal(status, 201);
  assert.equal(json.data.organization.name, 'Test Org A');
  assert.equal(json.data.organization.slug, 'test-org-a'); // dinormalisasi
  assert.equal(json.data.organization.created_by, userA);
  assert.equal(json.data.role, 'owner');
  assert.equal(json.data.membership.role, 'owner');
  assert.equal(json.data.membership.user_id, userA);
  ORG_A = json.data.organization.id;

  const m = await pool.query(
    `SELECT role, status FROM organization_memberships WHERE organization_id = $1 AND user_id = $2`,
    [ORG_A, userA]
  );
  assert.equal(m.rowCount, 1);
  assert.equal(m.rows[0].role, 'owner');
  assert.equal(m.rows[0].status, 'active');
});

test('list: hanya organisasi dengan membership aktif + role pemanggil', async () => {
  const a = await api('GET', '/api/organizations', tokenA);
  assert.equal(a.status, 200);
  const row = a.json.data.find((o) => o.id === ORG_A);
  assert.ok(row, 'org A harus muncul');
  assert.equal(row.membership_role, 'owner');

  const b = await api('GET', '/api/organizations', tokenB);
  assert.equal(b.status, 200);
  assert.equal(b.json.data.length, 0);
});

test('detail: member 200, non-member/asing/invalid UUID 404', async () => {
  const mine = await api('GET', `/api/organizations/${ORG_A}`, tokenA);
  assert.equal(mine.status, 200);
  assert.equal(mine.json.data.organization.id, ORG_A);
  assert.equal(mine.json.data.role, 'owner');

  const other = await api('GET', `/api/organizations/${ORG_A}`, tokenB);
  assert.equal(other.status, 404);

  const random = await api('GET', '/api/organizations/00000000-0000-0000-0000-000000000000', tokenA);
  assert.equal(random.status, 404);

  const invalid = await api('GET', '/api/organizations/not-a-uuid', tokenA);
  assert.equal(invalid.status, 404);
});

test('cross-tenant: global role partner saja tidak memberi akses organisasi', async () => {
  await pool.query(`UPDATE users SET role = 'partner' WHERE id = $1`, [userB]);
  try {
    const detail = await api('GET', `/api/organizations/${ORG_A}`, tokenB);
    assert.equal(detail.status, 404);
    const list = await api('GET', '/api/organizations', tokenB);
    assert.equal(list.json.data.length, 0);
  } finally {
    await pool.query(`UPDATE users SET role = 'user' WHERE id = $1`, [userB]);
  }
});

test('role: staff (bukan owner) bisa akses dan role dilaporkan benar', async () => {
  await pool.query(
    `INSERT INTO organization_memberships (organization_id, user_id, role, status)
     VALUES ($1, $2, 'staff', 'active')`,
    [ORG_A, userB]
  );

  const detail = await api('GET', `/api/organizations/${ORG_A}`, tokenB);
  assert.equal(detail.status, 200);
  assert.equal(detail.json.data.role, 'staff');

  const list = await api('GET', '/api/organizations', tokenB);
  const row = list.json.data.find((o) => o.id === ORG_A);
  assert.ok(row);
  assert.equal(row.membership_role, 'staff');
});

test('multi-org: satu user boleh punya lebih dari satu organisasi', async () => {
  const second = await api('POST', '/api/organizations', tokenA, { name: 'Test Org A2' });
  assert.equal(second.status, 201);
  assert.equal(second.json.data.organization.slug, null); // slug opsional

  const list = await api('GET', '/api/organizations', tokenA);
  assert.equal(list.status, 200);
  assert.ok(list.json.data.length >= 2);
});

test('duplicate slug: 409 dan tidak menyisakan organisasi baru (atomic)', async () => {
  // Scope hitungan ke slug/name yang diuji agar tidak bentrok dengan test file
  // lain yang berjalan paralel dan membuat/menghapus organisasi lain.
  const scope = `WHERE slug = 'test-org-a' OR name = 'Test Org Dup'`;
  const before = await pool.query(`SELECT COUNT(*)::int AS n FROM organizations ${scope}`);
  const dup = await api('POST', '/api/organizations', tokenA, {
    name: 'Test Org Dup', slug: 'test-org-a',
  });
  assert.equal(dup.status, 409);

  const after = await pool.query(`SELECT COUNT(*)::int AS n FROM organizations ${scope}`);
  assert.equal(after.rows[0].n, before.rows[0].n);
  const leftover = await pool.query(`SELECT COUNT(*)::int AS n FROM organizations WHERE name = $1`, ['Test Org Dup']);
  assert.equal(leftover.rows[0].n, 0);
});

test('validasi input: 400 untuk name kosong/terlalu panjang & tipe salah', async () => {
  const noName = await api('POST', '/api/organizations', tokenA, {});
  assert.equal(noName.status, 400);

  const blank = await api('POST', '/api/organizations', tokenA, { name: '   ' });
  assert.equal(blank.status, 400);

  const longName = await api('POST', '/api/organizations', tokenA, { name: 'x'.repeat(121) });
  assert.equal(longName.status, 400);

  const badSlug = await api('POST', '/api/organizations', tokenA, { name: 'X', slug: 123 });
  assert.equal(badSlug.status, 400);

  const badDesc = await api('POST', '/api/organizations', tokenA, { name: 'X', description: 123 });
  assert.equal(badDesc.status, 400);
});
