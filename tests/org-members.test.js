// tests/org-members.test.js
// Integration test — undangan & manajemen anggota organisasi.
// Jalankan: node --test tests/org-members.test.js
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
require('dotenv').config();
const { Pool } = require('pg');

const PORT = Number(process.env.TEST_PORT_ORG_MEMBERS || 5134);
const BASE = `http://localhost:${PORT}`;
const EMAIL_A = 'test_members_a@example.com';
const EMAIL_B = 'test_members_b@example.com';
const EMAIL_C = 'test_members_c@example.com';
const EMAIL_D = 'test_members_d@example.com';
const EMAIL_E = 'test_members_e@example.com';
const EMAIL_F = 'test_members_f@example.com';
const EMAIL_G = 'test_members_g@example.com';
const EMAIL_UNREG = 'test_members_unreg@example.com';
const EMAILS = [EMAIL_A, EMAIL_B, EMAIL_C, EMAIL_D, EMAIL_E, EMAIL_F, EMAIL_G, EMAIL_UNREG];

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
let server = null;
let tokenA, tokenB, tokenC, tokenD, tokenE, tokenF, tokenG;
let userC, userD, userE, userF, userG;
let orgA, orgB;
let ownerMembershipA, adminMembershipD, staffMembershipE;
let inviteTokenC, inviteTokenUnreg, inviteTokenG;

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
    await pool.query(`DELETE FROM organization_memberships WHERE user_id = ANY($1)`, [ids]);
    await pool.query(`DELETE FROM notifications WHERE user_id = ANY($1)`, [ids]);
  }
  await pool.query(`DELETE FROM users WHERE email = ANY($1)`, [EMAILS]);
}

const invite = (tok, body) => api('POST', `/api/organizations/${orgA}/members/invitations`, tok, body);
const accept = (tok, token) => api('POST', `/api/organizations/${orgA}/members/invitations/accept`, tok, { token });
const members = (tok) => api('GET', `/api/organizations/${orgA}/members`, tok);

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
  const a = await reg('Members A', EMAIL_A);
  const b = await reg('Members B', EMAIL_B);
  const c = await reg('Members C', EMAIL_C);
  const d = await reg('Members D', EMAIL_D);
  const e = await reg('Members E', EMAIL_E);
  const f = await reg('Members F', EMAIL_F);
  const g = await reg('Members G', EMAIL_G);
  tokenA = a.token; tokenB = b.token; tokenC = c.token; tokenD = d.token; tokenE = e.token;
  tokenF = f.token; tokenG = g.token;
  userC = c.user; userD = d.user; userE = e.user; userF = f.user; userG = g.user;

  const orgAres = await api('POST', '/api/organizations', tokenA, { name: 'Members Org A', slug: 'members-org-a' });
  assert.equal(orgAres.status, 201, JSON.stringify(orgAres.json));
  orgA = orgAres.json.data.organization.id;
  ownerMembershipA = orgAres.json.data.membership.id;

  const orgBres = await api('POST', '/api/organizations', tokenB, { name: 'Members Org B', slug: 'members-org-b' });
  assert.equal(orgBres.status, 201, JSON.stringify(orgBres.json));
  orgB = orgBres.json.data.organization.id;

  const dmem = await pool.query(
    `INSERT INTO organization_memberships (organization_id, user_id, role, status)
     VALUES ($1,$2,'admin','active') RETURNING id`,
    [orgA, userD.id]
  );
  adminMembershipD = dmem.rows[0].id;
  const emem = await pool.query(
    `INSERT INTO organization_memberships (organization_id, user_id, role, status)
     VALUES ($1,$2,'staff','active') RETURNING id`,
    [orgA, userE.id]
  );
  staffMembershipE = emem.rows[0].id;
});

after(async () => {
  server.kill();
  await new Promise((r) => setTimeout(r, 250));
  await cleanup();
  await pool.end();
});

test('auth/role: hanya owner/admin member yang bisa kelola anggota', async () => {
  assert.equal((await members(null)).status, 401);
  assert.equal((await members(tokenB)).status, 404);
  assert.equal((await members(tokenE)).status, 403);
  assert.equal((await members(tokenD)).status, 200);
  assert.equal((await members(tokenA)).status, 200);

  assert.equal((await invite(tokenE, { email: EMAIL_F, role: 'staff' })).status, 403);
  assert.equal((await api('GET', `/api/organizations/${orgB}/members`, tokenA)).status, 404);
});

test('undangan: owner invite, duplikat, anggota aktif, lalu accept user terdaftar', async () => {
  assert.equal((await invite(tokenA, { email: EMAIL_C, role: 'owner' })).status, 400);
  assert.equal((await invite(tokenA, { email: 'bukan-email', role: 'staff' })).status, 400);
  assert.equal((await invite(tokenA, { email: EMAIL_E, role: 'staff' })).status, 409);

  const created = await invite(tokenA, { email: EMAIL_C, role: 'operations' });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  inviteTokenC = created.json.data.token;
  const invitationId = created.json.data.invitation.id;
  assert.equal(created.json.data.invitation.status, 'pending');
  assert.ok(inviteTokenC.length >= 32);
  assert.equal(created.json.data.invitation.token, undefined);

  assert.equal((await invite(tokenA, { email: EMAIL_C, role: 'staff' })).status, 409);

  const list = await api('GET', `/api/organizations/${orgA}/members/invitations?status=pending`, tokenA);
  assert.equal(list.status, 200);
  assert.ok(list.json.data.some((i) => i.id === invitationId && i.email === EMAIL_C));
  assert.ok(list.json.data.every((i) => i.token === undefined));

  // user lain tidak bisa menerima undangan ini
  assert.equal((await accept(tokenD, inviteTokenC)).status, 403);
  assert.equal((await accept(tokenC, 'token-palsu')).status, 404);

  const acc = await accept(tokenC, inviteTokenC);
  assert.equal(acc.status, 201, JSON.stringify(acc.json));
  assert.equal(acc.json.data.membership.role, 'operations');
  assert.equal((await accept(tokenC, inviteTokenC)).status, 409);

  const listMembers = await members(tokenA);
  assert.ok(listMembers.json.data.some((m) => m.user_id === userC.id && m.role === 'operations'));
  assert.equal((await members(tokenC)).status, 403);
});

test('undangan untuk email belum terdaftar + accept setelah register', async () => {
  const created = await invite(tokenA, { email: EMAIL_UNREG, role: 'finance' });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  inviteTokenUnreg = created.json.data.token;

  const reg = await api('POST', '/api/auth/register', null, {
    name: 'Members Unreg', email: EMAIL_UNREG, password: 'secret123',
  });
  assert.equal(reg.status, 201, JSON.stringify(reg.json));

  const acc = await accept(reg.json.data.token, inviteTokenUnreg);
  assert.equal(acc.status, 201, JSON.stringify(acc.json));
  assert.equal(acc.json.data.membership.role, 'finance');

  const pending = await api('GET', `/api/organizations/${orgA}/members/invitations?status=pending`, tokenA);
  assert.ok(pending.json.data.every((i) => i.email !== EMAIL_UNREG));
});

test('batas admin: tidak bisa kelola owner/admin, tidak bisa ubah akses sendiri', async () => {
  assert.equal((await invite(tokenD, { email: EMAIL_G, role: 'admin' })).status, 403);
  const adminInvite = await invite(tokenD, { email: EMAIL_G, role: 'staff' });
  assert.equal(adminInvite.status, 201, JSON.stringify(adminInvite.json));
  inviteTokenG = adminInvite.json.data.token;

  const patchOwner = await api('PATCH', `/api/organizations/${orgA}/members/${ownerMembershipA}`, tokenD, { role: 'staff' });
  assert.equal(patchOwner.status, 403);

  const patchOwn = await api('PATCH', `/api/organizations/${orgA}/members/${adminMembershipD}`, tokenD, { role: 'staff' });
  assert.equal(patchOwn.status, 409);

  const promoteStaff = await api('PATCH', `/api/organizations/${orgA}/members/${staffMembershipE}`, tokenD, { role: 'admin' });
  assert.equal(promoteStaff.status, 403);

  const demote = await api('PATCH', `/api/organizations/${orgA}/members/${staffMembershipE}`, tokenD, { role: 'finance' });
  assert.equal(demote.status, 200, JSON.stringify(demote.json));
  assert.equal(demote.json.data.role, 'finance');

  const suspend = await api('PATCH', `/api/organizations/${orgA}/members/${staffMembershipE}`, tokenD, { status: 'suspended' });
  assert.equal(suspend.status, 200);
  assert.equal(suspend.json.data.status, 'suspended');

  const ownerUpdates = await api('PATCH', `/api/organizations/${orgA}/members/${staffMembershipE}`, tokenA, { status: 'active', role: 'staff' });
  assert.equal(ownerUpdates.status, 200);

  const changeC = await api('PATCH', `/api/organizations/${orgA}/members/${(await pool.query(
    `SELECT id FROM organization_memberships WHERE organization_id=$1 AND user_id=$2`, [orgA, userC.id]
  )).rows[0].id}`, tokenA, { role: 'finance' });
  assert.equal(changeC.status, 200, JSON.stringify(changeC.json));
});

test('revoke & expired: token tidak bisa dipakai', async () => {
  const created = await invite(tokenA, { email: EMAIL_F, role: 'staff' });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const rev = await api('DELETE', `/api/organizations/${orgA}/members/invitations/${created.json.data.invitation.id}`, tokenA);
  assert.equal(rev.status, 200, JSON.stringify(rev.json));
  assert.equal((await accept(tokenF, created.json.data.token)).status, 409);

  await pool.query(
    `UPDATE organization_invitations SET expires_at = NOW() - interval '1 day' WHERE organization_id = $1 AND lower(email) = $2 AND status = 'pending'`,
    [orgA, EMAIL_G]
  );
  assert.equal((await accept(tokenG, inviteTokenG)).status, 410);
});

test('keluarkan anggota & transfer ownership', async () => {
  const remove = await api('DELETE', `/api/organizations/${orgA}/members/${staffMembershipE}`, tokenA);
  assert.equal(remove.status, 200, JSON.stringify(remove.json));
  assert.equal((await api('DELETE', `/api/organizations/${orgA}/members/${staffMembershipE}`, tokenA)).status, 404);
  assert.equal((await api('DELETE', `/api/organizations/${orgA}/members/${ownerMembershipA}`, tokenA)).status, 409);

  assert.equal((await api('POST', `/api/organizations/${orgA}/members/transfer-ownership`, tokenD, {
    membership_id: adminMembershipD,
  })).status, 403);

  const transfer = await api('POST', `/api/organizations/${orgA}/members/transfer-ownership`, tokenA, {
    membership_id: adminMembershipD,
  });
  assert.equal(transfer.status, 200, JSON.stringify(transfer.json));

  const now = await members(tokenD);
  assert.equal(now.status, 200);
  assert.ok(now.json.data.some((m) => m.id === adminMembershipD && m.role === 'owner' && m.user_id === userD.id));
  assert.ok(now.json.data.some((m) => m.id === ownerMembershipA && m.role === 'admin'));

  const adminCantManageOwner = await api('PATCH', `/api/organizations/${orgA}/members/${adminMembershipD}`, tokenA, { role: 'staff' });
  assert.equal(adminCantManageOwner.status, 403);
});

test('audit: aksi manajemen anggota tercatat', async () => {
  const logs = await api('GET', `/api/organizations/${orgA}/audit-logs?limit=100`, tokenD);
  assert.equal(logs.status, 200, JSON.stringify(logs.json));
  const actions = logs.json.data.map((l) => l.action);
  assert.ok(actions.includes('members.invitation.created'));
  assert.ok(actions.includes('members.invitation.accepted'));
  assert.ok(actions.includes('members.invitation.revoked'));
  assert.ok(actions.includes('members.membership.updated'));
  assert.ok(actions.includes('members.membership.removed'));
  assert.ok(actions.includes('members.ownership.transferred'));
});
