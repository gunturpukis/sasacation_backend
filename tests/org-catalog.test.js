// tests/org-catalog.test.js
// Integration test Fase 2B — Catalog paket organization-scoped.
// Jalankan: node --test tests/org-catalog.test.js
//
// Membutuhkan: PostgreSQL dev (DATABASE_URL) + port TEST_PORT_ORG_CAT bebas.
// Membuat 3 user temporer (test_cat_*) + organisasi, dibersihkan otomatis.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
require('dotenv').config();
const { Pool } = require('pg');

const PORT = Number(process.env.TEST_PORT_ORG_CAT || 5128);
const BASE = `http://localhost:${PORT}`;
const EMAIL_A = 'test_cat_a@example.com';
const EMAIL_B = 'test_cat_b@example.com';
const EMAIL_C = 'test_cat_c@example.com';
const EMAILS = [EMAIL_A, EMAIL_B, EMAIL_C];

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
let server = null;
let tokenA, tokenB, tokenC;
let userA, userB;
let orgA, orgC;
let pkgId;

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
  const a = await reg('Cat A', EMAIL_A);
  const b = await reg('Cat B', EMAIL_B);
  const c = await reg('Cat C', EMAIL_C);
  tokenA = a.token; userA = a.user.id;
  tokenB = b.token; userB = b.user.id;
  tokenC = c.token;

  const org = await api('POST', '/api/organizations', tokenA, { name: 'Catalog Org A', slug: 'catalog-org-a' });
  assert.equal(org.status, 201);
  orgA = org.json.data.organization.id;

  await pool.query(
    `INSERT INTO organization_memberships (organization_id, user_id, role, status)
     VALUES ($1,$2,'staff','active')`,
    [orgA, userB]
  );

  const orgCRes = await api('POST', '/api/organizations', tokenC, { name: 'Catalog Org C', slug: 'catalog-org-c' });
  assert.equal(orgCRes.status, 201);
  orgC = orgCRes.json.data.organization.id;
});

after(async () => {
  await cleanup();
  await pool.end();
  server.kill();
});

test('tanpa token: list packages 401', async () => {
  assert.equal((await api('GET', `/api/organizations/${orgA}/packages`, null)).status, 401);
});

test('non-member: akses catalog organisasi lain 404', async () => {
  assert.equal((await api('GET', `/api/organizations/${orgA}/packages`, tokenC)).status, 404);
});

test('create package: draft + IDR + validasi', async () => {
  const badTitle = await api('POST', `/api/organizations/${orgA}/packages`, tokenA, {});
  assert.equal(badTitle.status, 400);

  const badPrice = await api('POST', `/api/organizations/${orgA}/packages`, tokenA, { title: 'X', base_price: -1 });
  assert.equal(badPrice.status, 400);

  const ok = await api('POST', `/api/organizations/${orgA}/packages`, tokenA, {
    title: 'Paket Lombok 3H2M',
    slug: ' Paket Lombok 3H2M ',
    destination: 'Lombok',
    duration_days: 3,
    base_price: 3000000,
  });
  assert.equal(ok.status, 201);
  assert.equal(ok.json.data.status, 'draft');
  assert.equal(ok.json.data.slug, 'paket-lombok-3h2m');
  assert.equal(ok.json.data.currency, 'IDR');
  assert.equal(Number(ok.json.data.base_price), 3000000);
  pkgId = ok.json.data.id;
});

test('slug unik per organisasi, boleh sama di organisasi lain', async () => {
  const dup = await api('POST', `/api/organizations/${orgA}/packages`, tokenA, { title: 'Dup', slug: 'paket-lombok-3h2m' });
  assert.equal(dup.status, 409);

  const other = await api('POST', `/api/organizations/${orgC}/packages`, tokenC, { title: 'Lain', slug: 'paket-lombok-3h2m' });
  assert.equal(other.status, 201);
});

test('role: staff boleh baca, tapi tidak boleh create package', async () => {
  const read = await api('GET', `/api/organizations/${orgA}/packages`, tokenB);
  assert.equal(read.status, 200);
  assert.ok(read.json.data.some((p) => p.id === pkgId));

  const write = await api('POST', `/api/organizations/${orgA}/packages`, tokenB, { title: 'Nope' });
  assert.equal(write.status, 403);
});

test('list + filter status + search', async () => {
  const draft = await api('GET', `/api/organizations/${orgA}/packages?status=draft`, tokenA);
  assert.equal(draft.status, 200);
  assert.ok(draft.json.data.some((p) => p.id === pkgId));

  const q = await api('GET', `/api/organizations/${orgA}/packages?q=lombok`, tokenA);
  assert.equal(q.status, 200);
  assert.ok(q.json.data.some((p) => p.id === pkgId));

  const bad = await api('GET', `/api/organizations/${orgA}/packages?status=ngawur`, tokenA);
  assert.equal(bad.status, 400);
});

test('komponen paket: media, in/exclusion, itinerary day + activity', async () => {
  const media = await api('POST', `/api/organizations/${orgA}/packages/${pkgId}/media`, tokenA, {
    storage_key: 'packages/lombok/cover.jpg', sort_order: 1,
  });
  assert.equal(media.status, 201);

  const inc = await api('POST', `/api/organizations/${orgA}/packages/${pkgId}/inclusions`, tokenA, { content: 'Hotel 3 malam' });
  assert.equal(inc.status, 201);
  const exc = await api('POST', `/api/organizations/${orgA}/packages/${pkgId}/exclusions`, tokenA, { content: 'Tiket pesawat' });
  assert.equal(exc.status, 201);

  const day = await api('POST', `/api/organizations/${orgA}/packages/${pkgId}/itinerary/days`, tokenA, {
    day_number: 1, title: 'Kedatangan',
  });
  assert.equal(day.status, 201);

  const dupDay = await api('POST', `/api/organizations/${orgA}/packages/${pkgId}/itinerary/days`, tokenA, { day_number: 1 });
  assert.equal(dupDay.status, 409);

  const act = await api('POST', `/api/organizations/${orgA}/packages/${pkgId}/itinerary/days/${day.json.data.id}/activities`, tokenA, {
    time: '14:00', title: 'Check-in hotel', location: 'Senggigi',
  });
  assert.equal(act.status, 201);

  const full = await api('GET', `/api/organizations/${orgA}/packages/${pkgId}`, tokenA);
  assert.equal(full.status, 200);
  assert.equal(full.json.data.media.length, 1);
  assert.equal(full.json.data.inclusions.length, 1);
  assert.equal(full.json.data.exclusions.length, 1);
  assert.equal(full.json.data.itinerary.length, 1);
  assert.equal(full.json.data.itinerary[0].activities.length, 1);
  assert.equal(full.json.data.itinerary[0].activities[0].title, 'Check-in hotel');

  // simpan id untuk test hapus
  globalThis.__mediaId = media.json.data.id;
  globalThis.__dayId = day.json.data.id;
  globalThis.__activityId = act.json.data.id;
});

test('update package: valid + validasi harga/currency', async () => {
  const bad = await api('PATCH', `/api/organizations/${orgA}/packages/${pkgId}`, tokenA, { base_price: -5 });
  assert.equal(bad.status, 400);
  const badCur = await api('PATCH', `/api/organizations/${orgA}/packages/${pkgId}`, tokenA, { currency: 'RUPIAH' });
  assert.equal(badCur.status, 400);

  const ok = await api('PATCH', `/api/organizations/${orgA}/packages/${pkgId}`, tokenA, {
    base_price: 3250000, currency: 'idr', booking_cutoff_days: 7,
  });
  assert.equal(ok.status, 200);
  assert.equal(Number(ok.json.data.base_price), 3250000);
  assert.equal(ok.json.data.currency, 'IDR');
  assert.equal(ok.json.data.booking_cutoff_days, 7);
});

test('publish/archive: staff 403, owner 200', async () => {
  assert.equal((await api('POST', `/api/organizations/${orgA}/packages/${pkgId}/publish`, tokenB)).status, 403);

  const pub = await api('POST', `/api/organizations/${orgA}/packages/${pkgId}/publish`, tokenA);
  assert.equal(pub.status, 200);
  assert.equal(pub.json.data.status, 'published');
  assert.ok(pub.json.data.published_at);

  const arch = await api('POST', `/api/organizations/${orgA}/packages/${pkgId}/archive`, tokenA);
  assert.equal(arch.status, 200);
  assert.equal(arch.json.data.status, 'archived');
});

test('cross-tenant: package A tidak bisa dibaca/ditambah komponen oleh C', async () => {
  assert.equal((await api('GET', `/api/organizations/${orgA}/packages/${pkgId}`, tokenC)).status, 404);
  assert.equal((await api('POST', `/api/organizations/${orgA}/packages/${pkgId}/media`, tokenC, { storage_key: 'x' })).status, 404);
});

test('hapus komponen: media, activity, day', async () => {
  const m = await api('DELETE', `/api/organizations/${orgA}/packages/${pkgId}/media/${globalThis.__mediaId}`, tokenA);
  assert.equal(m.status, 200);
  const a = await api('DELETE', `/api/organizations/${orgA}/packages/${pkgId}/itinerary/activities/${globalThis.__activityId}`, tokenA);
  assert.equal(a.status, 200);
  const d = await api('DELETE', `/api/organizations/${orgA}/packages/${pkgId}/itinerary/days/${globalThis.__dayId}`, tokenA);
  assert.equal(d.status, 200);

  const full = await api('GET', `/api/organizations/${orgA}/packages/${pkgId}`, tokenA);
  assert.equal(full.json.data.media.length, 0);
  assert.equal(full.json.data.itinerary.length, 0);
});
