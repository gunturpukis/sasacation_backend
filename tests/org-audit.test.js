// tests/org-audit.test.js
// Integration test — Organization audit log lintas domain.
// Jalankan: node --test tests/org-audit.test.js
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
require('dotenv').config();
const { Pool } = require('pg');

const PORT = Number(process.env.TEST_PORT_ORG_AUDIT || 5133);
const BASE = `http://localhost:${PORT}`;
const EMAIL_A = 'test_audit_a@example.com';
const EMAIL_B = 'test_audit_b@example.com';
const EMAIL_C = 'test_audit_c@example.com';
const EMAIL_D = 'test_audit_d@example.com';
const EMAIL_E = 'test_audit_e@example.com';
const EMAILS = [EMAIL_A, EMAIL_B, EMAIL_C, EMAIL_D, EMAIL_E];

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
let server = null;
let tokenA, tokenB, tokenC, tokenD, tokenE;
let userIdA, userIdB;
let orgA, orgB;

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
    await pool.query(`DELETE FROM organizations WHERE created_by = ANY($1)`, [ids]);
    await pool.query(`DELETE FROM notifications WHERE user_id = ANY($1)`, [ids]);
  }
  await pool.query(`DELETE FROM users WHERE email = ANY($1)`, [EMAILS]);
}

async function listLogs(tok, org, query = '') {
  return api('GET', `/api/organizations/${org}/audit-logs${query}`, tok);
}

before(async () => {
  server = spawn('node', ['src/index.js'], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: String(PORT), AI_MOCK: 'true' },
    stdio: 'ignore',
  });
  await waitHealthy();
  await cleanup();

  const reg = async (name, email) => {
    const r = await api('POST', '/api/auth/register', null, { name, email, password: 'secret123' });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    return r.json.data;
  };
  const a = await reg('Audit A', EMAIL_A);
  const b = await reg('Audit B', EMAIL_B);
  const c = await reg('Audit C', EMAIL_C);
  const d = await reg('Audit D', EMAIL_D);
  const e = await reg('Audit E', EMAIL_E);
  tokenA = a.token; tokenB = b.token; tokenC = c.token; tokenD = d.token; tokenE = e.token;
  userIdA = a.user.id; userIdB = b.user.id;

  const orgAres = await api('POST', '/api/organizations', tokenA, { name: 'Audit Org A', slug: 'audit-org-a' });
  assert.equal(orgAres.status, 201, JSON.stringify(orgAres.json));
  orgA = orgAres.json.data.organization.id;

  const orgBres = await api('POST', '/api/organizations', tokenB, { name: 'Audit Org B', slug: 'audit-org-b' });
  assert.equal(orgBres.status, 201, JSON.stringify(orgBres.json));
  orgB = orgBres.json.data.organization.id;

  for (const [user, role] of [[c, 'operations'], [d, 'admin'], [e, 'staff']]) {
    await pool.query(
      `INSERT INTO organization_memberships (organization_id, user_id, role, status)
       VALUES ($1,$2,$3,'active')`,
      [orgA, user.user.id, role]
    );
  }
});

after(async () => {
  server.kill();
  await new Promise((r) => setTimeout(r, 250));
  await cleanup();
  await pool.end();
});

test('auth/role: audit hanya owner/admin member', async () => {
  assert.equal((await listLogs(null, orgA)).status, 401);
  assert.equal((await listLogs(tokenB, orgA)).status, 404);
  assert.equal((await listLogs(tokenC, orgA)).status, 403);
  assert.equal((await listLogs(tokenE, orgA)).status, 403);
  assert.equal((await listLogs(tokenA, orgA)).status, 200);
  assert.equal((await listLogs(tokenD, orgA)).status, 200);
});

test('mencatat perubahan sensitif lintas domain', async () => {
  const packageRes = await api('POST', `/api/organizations/${orgA}/packages`, tokenA, {
    title: 'Paket Audit', destination: 'Bali', base_price: 1500000,
  });
  assert.equal(packageRes.status, 201, JSON.stringify(packageRes.json));
  const pkgId = packageRes.json.data.id;

  assert.equal((await api('POST', `/api/organizations/${orgA}/packages/${pkgId}/publish`, tokenA)).status, 200);

  const customerRes = await api('POST', `/api/organizations/${orgA}/customers`, tokenA, {
    name: 'Pelanggan Audit', email: 'pelanggan@example.com',
  });
  assert.equal(customerRes.status, 201, JSON.stringify(customerRes.json));
  const customerId = customerRes.json.data.id;
  assert.equal((await api('PATCH', `/api/organizations/${orgA}/customers/${customerId}`, tokenA, {
    phone: '08123456789',
  })).status, 200);

  const depRes = await api('POST', `/api/organizations/${orgA}/departures`, tokenA, {
    package_id: pkgId,
    departure_at: new Date(Date.now() + 7 * 86400000).toISOString(),
    capacity: 10,
  });
  assert.equal(depRes.status, 201, JSON.stringify(depRes.json));
  const depId = depRes.json.data.id;

  const tripRes = await api('POST', `/api/organizations/${orgA}/trips`, tokenA, { departure_id: depId });
  assert.equal(tripRes.status, 201, JSON.stringify(tripRes.json));

  const knowledgeRes = await api('POST', `/api/organizations/${orgA}/ai/knowledge`, tokenA, {
    title: 'Kebijakan Audit', content: 'Kebijakan refund audit.', source_type: 'policy',
  });
  assert.equal(knowledgeRes.status, 201, JSON.stringify(knowledgeRes.json));

  const orgCreated = await listLogs(tokenA, orgA, '?action=organization.created');
  assert.equal(orgCreated.status, 200, JSON.stringify(orgCreated.json));
  assert.ok(orgCreated.json.data.some((l) => l.resource_id === orgA && l.actor?.user_id === userIdA));

  const catalog = await listLogs(tokenA, orgA, `?resource_type=package&resource_id=${pkgId}`);
  assert.equal(catalog.status, 200);
  const actions = catalog.json.data.map((l) => l.action);
  assert.ok(actions.includes('catalog.package.created'));
  assert.ok(actions.includes('catalog.package.published'));

  const crm = await listLogs(tokenA, orgA, '?resource_type=customer');
  assert.ok(crm.json.data.some((l) => l.action === 'crm.customer.created' && l.resource_id === customerId));
  assert.ok(crm.json.data.some((l) => l.action === 'crm.customer.updated' && l.resource_id === customerId));

  const ops = await listLogs(tokenA, orgA, '?resource_type=trip');
  assert.ok(ops.json.data.some((l) => l.action === 'operations.trip.created'));

  const dep = await listLogs(tokenA, orgA, '?resource_type=departure');
  assert.ok(dep.json.data.some((l) => l.action === 'departures.departure.created' && l.resource_id === depId));

  const ai = await listLogs(tokenA, orgA, '?resource_type=ai_knowledge');
  assert.ok(ai.json.data.some((l) => l.action === 'ai.knowledge.created'));
});

test('filter dan validasi query', async () => {
  assert.equal((await listLogs(tokenA, orgA, '?from=not-a-date')).status, 400);
  assert.equal((await listLogs(tokenA, orgA, '?resource_id=nope')).status, 400);
  assert.equal((await listLogs(tokenA, orgA, '?actor_user_id=nope')).status, 400);
  assert.equal((await listLogs(tokenA, orgA, '?action=' + 'x'.repeat(101))).status, 400);

  const byActor = await listLogs(tokenA, orgA, `?actor_user_id=${userIdA}&limit=5`);
  assert.equal(byActor.status, 200);
  assert.ok(byActor.json.data.every((l) => l.actor?.user_id === userIdA));
  assert.equal(byActor.json.meta.limit, 5);
  assert.ok(byActor.json.meta.total >= byActor.json.data.length);

  const byAction = await listLogs(tokenA, orgA, '?action=catalog.package.published');
  assert.ok(byAction.json.data.every((l) => l.action === 'catalog.package.published'));
});

test('tenant isolation: log organisasi lain tidak terlihat', async () => {
  const ownA = await listLogs(tokenA, orgA, '?limit=100');
  assert.equal(ownA.status, 200);
  assert.ok(ownA.json.data.every((l) => l.resource_id !== orgB));

  const ownB = await listLogs(tokenB, orgB, '?limit=100');
  assert.equal(ownB.status, 200);
  assert.ok(ownB.json.data.some((l) => l.action === 'organization.created' && l.resource_id === orgB));
  assert.ok(ownB.json.data.every((l) => l.action !== 'catalog.package.published'));
  assert.ok(ownB.json.data.every((l) => l.resource_id !== orgA));

  assert.equal((await listLogs(tokenB, orgA)).status, 404);
  assert.equal((await listLogs(tokenA, orgB)).status, 404);
});
