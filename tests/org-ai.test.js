// tests/org-ai.test.js
// Integration test Fase 5A — AI Copilot (async jobs, tenant RAG, usage, apply).
// Jalankan: node --test tests/org-ai.test.js
//
// Offline: AI_MOCK=true (tanpa Ollama) + worker interval cepat.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
require('dotenv').config();
const { Pool } = require('pg');

const PORT = Number(process.env.TEST_PORT_ORG_AI || 5132);
const BASE = `http://localhost:${PORT}`;
const EMAIL_A = 'test_ai_a@example.com';
const EMAIL_B = 'test_ai_b@example.com';
const EMAIL_C = 'test_ai_c@example.com';
const EMAIL_D = 'test_ai_d@example.com';
const EMAIL_E = 'test_ai_e@example.com';
const EMAILS = [EMAIL_A, EMAIL_B, EMAIL_C, EMAIL_D, EMAIL_E];

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
let server = null;
let tokenA, tokenB, tokenC, tokenD, tokenE;
let userIdA;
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
    const orgIds = (await pool.query(`SELECT id FROM organizations WHERE created_by = ANY($1)`, [ids])).rows.map((r) => r.id);
    if (orgIds.length) {
      await pool.query(`DELETE FROM ai_usage WHERE organization_id = ANY($1)`, [orgIds]);
      await pool.query(`DELETE FROM ai_jobs WHERE organization_id = ANY($1)`, [orgIds]);
      await pool.query(`DELETE FROM ai_knowledge_sources WHERE organization_id = ANY($1)`, [orgIds]);
      await pool.query(`DELETE FROM package_bookings WHERE organization_id = ANY($1)`, [orgIds]);
      await pool.query(`DELETE FROM organizations WHERE id = ANY($1)`, [orgIds]);
    }
    await pool.query(`DELETE FROM notifications WHERE user_id = ANY($1)`, [ids]);
  }
  await pool.query(`DELETE FROM users WHERE email = ANY($1)`, [EMAILS]);
}

async function createJob(tok, body, org = orgA) {
  return api('POST', `/api/organizations/${org}/ai/jobs`, tok, body);
}

async function getJob(tok, jobId, org = orgA) {
  return api('GET', `/api/organizations/${org}/ai/jobs/${jobId}`, tok);
}

async function waitJob(tok, jobId, org = orgA, timeoutMs = 8000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const r = await getJob(tok, jobId, org);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    if (['succeeded', 'failed', 'cancelled'].includes(r.json.data.status)) return r.json.data;
    await new Promise((res) => setTimeout(res, 50));
  }
  throw new Error(`job ${jobId} tidak selesai tepat waktu`);
}

async function createKnowledge(tok, body, org = orgA) {
  return api('POST', `/api/organizations/${org}/ai/knowledge`, tok, body);
}

before(async () => {
  server = spawn('node', ['src/index.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(PORT),
      AI_MOCK: 'true',
      AI_WORKER_ENABLED: 'true',
      AI_WORKER_INTERVAL_MS: '100',
      AI_RAG_MIN_SIMILARITY: '0',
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
  const a = await reg('AI A', EMAIL_A);
  const b = await reg('AI B', EMAIL_B);
  const c = await reg('AI C', EMAIL_C);
  const d = await reg('AI D', EMAIL_D);
  const e = await reg('AI E', EMAIL_E);
  tokenA = a.token; tokenB = b.token; tokenC = c.token; tokenD = d.token; tokenE = e.token;
  userIdA = a.user.id;

  const orgAres = await api('POST', '/api/organizations', tokenA, { name: 'AI Org A', slug: 'ai-org-a' });
  assert.equal(orgAres.status, 201, JSON.stringify(orgAres.json));
  orgA = orgAres.json.data.organization.id;

  const orgBres = await api('POST', '/api/organizations', tokenB, { name: 'AI Org B', slug: 'ai-org-b' });
  assert.equal(orgBres.status, 201, JSON.stringify(orgBres.json));
  orgB = orgBres.json.data.organization.id;

  for (const [user, role] of [[c, 'operations'], [d, 'finance'], [e, 'staff']]) {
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

test('auth/role/scope: job & knowledge terbatas member berwenang', async () => {
  const body = { job_type: 'package_draft', input: { destination: 'Lombok', duration_days: 3 } };
  assert.equal((await createJob(null, body)).status, 401);
  assert.equal((await createJob(tokenB, body)).status, 404);
  assert.equal((await api('GET', `/api/organizations/${orgA}/ai/jobs`, tokenB)).status, 404);
  assert.equal((await api('GET', `/api/organizations/${orgA}/ai/usage`, tokenB)).status, 404);

  assert.equal((await createJob(tokenE, body)).status, 403);
  assert.equal((await createJob(tokenD, body)).status, 403);
  assert.equal((await api('GET', `/api/organizations/${orgA}/ai/usage`, tokenE)).status, 403);
  assert.equal((await api('GET', `/api/organizations/${orgA}/ai/jobs`, tokenE)).status, 403);
});

test('validasi input job', async () => {
  assert.equal((await createJob(tokenA, { job_type: 'nope', input: {} })).status, 400);
  assert.equal((await createJob(tokenA, { job_type: 'package_draft', input: {} })).status, 400);
  assert.equal((await createJob(tokenA, {
    job_type: 'package_draft', input: { destination: 'Bali', duration_days: 0 },
  })).status, 400);
  assert.equal((await createJob(tokenA, {
    job_type: 'itinerary_draft', input: { destination: 'Bali', duration_days: 3, interests: 'x' },
  })).status, 400);
  assert.equal((await createJob(tokenA, { job_type: 'customer_reply', input: {} })).status, 400);
  assert.equal((await createJob(tokenA, { job_type: 'knowledge_answer', input: {} })).status, 400);
});

test('package_draft: async worker menyelesaikan + usage tercatat', async () => {
  const created = await createJob(tokenC, {
    job_type: 'package_draft',
    input: { destination: 'Lombok', duration_days: 3, price_hint: 2500000, notes: 'Fokus budaya' },
  });
  assert.equal(created.status, 202, JSON.stringify(created.json));
  assert.equal(created.json.data.status, 'queued');

  const job = await waitJob(tokenA, created.json.data.id);
  assert.equal(job.status, 'succeeded', JSON.stringify(job));
  assert.equal(job.progress, 100);
  assert.ok(job.result.title.includes('Lombok'));
  assert.ok(Array.isArray(job.result.inclusions) && job.result.inclusions.length > 0);

  const usage = await api('GET', `/api/organizations/${orgA}/ai/usage`, tokenA);
  assert.equal(usage.status, 200);
  assert.ok(usage.json.data.summary.jobs >= 1);
  assert.ok(usage.json.data.summary.total_tokens > 0);
  assert.ok(usage.json.data.recent.some((u) => u.job_id === job.id && u.job_type === 'package_draft'));
});

test('apply: membuat draft package sekali, tidak publish otomatis', async () => {
  const created = await createJob(tokenA, {
    job_type: 'package_draft',
    input: { destination: 'Sumba', duration_days: 4, price_hint: 3200000 },
  });
  const job = await waitJob(tokenA, created.json.data.id);

  const applied = await api('POST', `/api/organizations/${orgA}/ai/jobs/${job.id}/apply`, tokenA);
  assert.equal(applied.status, 201, JSON.stringify(applied.json));
  assert.equal(applied.json.data.status, 'draft');
  assert.equal(applied.json.data.currency, 'IDR');
  assert.equal(Number(applied.json.data.base_price), 3200000);

  const inc = await pool.query(`SELECT count(*)::int AS n FROM package_inclusions WHERE package_id = $1`, [applied.json.data.id]);
  const exc = await pool.query(`SELECT count(*)::int AS n FROM package_exclusions WHERE package_id = $1`, [applied.json.data.id]);
  assert.ok(inc.rows[0].n > 0);
  assert.ok(exc.rows[0].n > 0);

  const again = await api('POST', `/api/organizations/${orgA}/ai/jobs/${job.id}/apply`, tokenA);
  assert.equal(again.status, 409);
});

test('apply itinerary: ke paket draft, replace eksplisit, tidak ke published', async () => {
  const pkgRes = await api('POST', `/api/organizations/${orgA}/packages`, tokenA, {
    title: 'Paket Flores AI', destination: 'Flores', duration_days: 2,
  });
  assert.equal(pkgRes.status, 201, JSON.stringify(pkgRes.json));
  const pkgId = pkgRes.json.data.id;

  const mkItin = async (days) => {
    const created = await createJob(tokenA, {
      job_type: 'itinerary_draft',
      input: { destination: 'Flores', duration_days: days },
    });
    assert.equal(created.status, 202, JSON.stringify(created.json));
    return waitJob(tokenA, created.json.data.id);
  };

  const job2 = await mkItin(2);
  assert.equal((await api('POST', `/api/organizations/${orgA}/ai/jobs/${job2.id}/apply`, tokenA, {})).status, 400);
  assert.equal((await api('POST', `/api/organizations/${orgA}/ai/jobs/${job2.id}/apply`, tokenA, { package_id: 'nope' })).status, 400);
  assert.equal((await api('POST', `/api/organizations/${orgA}/ai/jobs/${job2.id}/apply`, tokenA, {
    package_id: '11111111-1111-4111-8111-111111111111',
  })).status, 404);

  const applied = await api('POST', `/api/organizations/${orgA}/ai/jobs/${job2.id}/apply`, tokenA, { package_id: pkgId });
  assert.equal(applied.status, 201, JSON.stringify(applied.json));
  assert.equal(applied.json.data.package.id, pkgId);
  assert.equal(applied.json.data.itinerary.length, 2);
  assert.equal(applied.json.data.itinerary[0].day_number, 1);
  assert.ok(applied.json.data.itinerary[0].activities.length > 0);

  const countDays = async () => (await pool.query(
    `SELECT count(*)::int AS n FROM package_itinerary_days WHERE package_id = $1`, [pkgId]
  )).rows[0].n;
  const countActs = async () => (await pool.query(
    `SELECT count(*)::int AS n FROM package_itinerary_activities a
     JOIN package_itinerary_days d ON d.id = a.package_day_id WHERE d.package_id = $1`, [pkgId]
  )).rows[0].n;
  assert.equal(await countDays(), 2);
  assert.ok(await countActs() > 0);

  assert.equal((await api('POST', `/api/organizations/${orgA}/ai/jobs/${job2.id}/apply`, tokenA, { package_id: pkgId })).status, 409);

  const job3 = await mkItin(3);
  assert.equal((await api('POST', `/api/organizations/${orgA}/ai/jobs/${job3.id}/apply`, tokenA, { package_id: pkgId })).status, 409);
  const replaced = await api('POST', `/api/organizations/${orgA}/ai/jobs/${job3.id}/apply`, tokenA, { package_id: pkgId, replace: true });
  assert.equal(replaced.status, 201, JSON.stringify(replaced.json));
  assert.equal(replaced.json.data.itinerary.length, 3);
  assert.equal(await countDays(), 3);

  const pub = await api('POST', `/api/organizations/${orgA}/packages/${pkgId}/publish`, tokenA);
  assert.equal(pub.status, 200, JSON.stringify(pub.json));
  const job4 = await mkItin(1);
  assert.equal((await api('POST', `/api/organizations/${orgA}/ai/jobs/${job4.id}/apply`, tokenA, { package_id: pkgId })).status, 409);
});

test('itinerary_draft: jumlah hari sesuai durasi', async () => {
  const created = await createJob(tokenC, {
    job_type: 'itinerary_draft',
    input: { destination: 'Yogyakarta', duration_days: 3, interests: ['budaya', 'kuliner'] },
  });
  const job = await waitJob(tokenA, created.json.data.id);
  assert.equal(job.status, 'succeeded');
  assert.equal(job.result.days.length, 3);
  assert.equal(job.result.days[0].day, 1);
  assert.ok(Array.isArray(job.result.days[0].activities));
});

test('customer_reply memakai knowledge tenant sendiri', async () => {
  const k = await createKnowledge(tokenA, {
    title: 'Kebijakan Refund A',
    content: 'Refund penuh jika pembatalan dilakukan 7 hari sebelum keberangkatan. Refund policy berlaku untuk semua paket.',
    source_type: 'policy',
  });
  assert.equal(k.status, 201, JSON.stringify(k.json));

  const created = await createJob(tokenC, {
    job_type: 'customer_reply',
    input: { customer_message: 'Bagaimana kebijakan refund paket saya?' },
  });
  const job = await waitJob(tokenA, created.json.data.id);
  assert.equal(job.status, 'succeeded');
  assert.ok(job.result.reply.length > 0);
  assert.ok(job.result.sources.some((s) => s.title === 'Kebijakan Refund A'));

  const search = await api('POST', `/api/organizations/${orgA}/ai/knowledge/search`, tokenA, { query: 'refund policy' });
  assert.equal(search.status, 200);
  assert.ok(search.json.data.some((d) => d.title === 'Kebijakan Refund A'));
});

test('tenant isolation: retrieval/knowledge tidak bocor antar organisasi', async () => {
  const kB = await createKnowledge(tokenB, {
    title: 'Kebijakan Refund B',
    content: 'Refund policy organisasi B: tidak ada refund sama sekali.',
    source_type: 'policy',
  }, orgB);
  assert.equal(kB.status, 201, JSON.stringify(kB.json));

  const searchA = await api('POST', `/api/organizations/${orgA}/ai/knowledge/search`, tokenA, { query: 'refund policy' });
  assert.equal(searchA.status, 200);
  assert.ok(searchA.json.data.length > 0);
  assert.ok(searchA.json.data.every((d) => d.title !== 'Kebijakan Refund B'));

  const searchB = await api('POST', `/api/organizations/${orgB}/ai/knowledge/search`, tokenB, { query: 'refund policy' });
  assert.equal(searchB.status, 200);
  assert.ok(searchB.json.data.every((d) => d.title !== 'Kebijakan Refund A'));
  assert.ok(searchB.json.data.some((d) => d.title === 'Kebijakan Refund B'));

  const jobA = await createJob(tokenA, {
    job_type: 'knowledge_answer',
    input: { question: 'Bagaimana refund policy?' },
  });
  const done = await waitJob(tokenA, jobA.json.data.id);
  assert.ok(done.result.sources.every((s) => s.title !== 'Kebijakan Refund B'));

  assert.equal((await getJob(tokenB, jobA.json.data.id, orgB)).status, 404);
  assert.equal((await api('POST', `/api/organizations/${orgB}/ai/jobs/${jobA.json.data.id}/apply`, tokenB)).status, 404);
});

test('knowledge CRUD + role guard', async () => {
  assert.equal((await createKnowledge(tokenE, { title: 'X', content: 'Y' })).status, 403);
  assert.equal((await createKnowledge(tokenD, { title: 'X', content: 'Y' })).status, 403);
  assert.equal((await createKnowledge(tokenA, {})).status, 400);
  assert.equal((await createKnowledge(tokenA, { title: 'X', content: 'Y', source_type: 'nope' })).status, 400);

  const created = await createKnowledge(tokenC, {
    title: 'FAQ Transport', content: 'Transport tersedia dari bandara ke hotel.', source_type: 'faq',
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));

  const upd = await api('PATCH', `/api/organizations/${orgA}/ai/knowledge/${created.json.data.id}`, tokenA, {
    content: 'Transport bandara tersedia 24 jam dengan biaya tambahan.',
  });
  assert.equal(upd.status, 200, JSON.stringify(upd.json));

  const del = await api('DELETE', `/api/organizations/${orgA}/ai/knowledge/${created.json.data.id}`, tokenA);
  assert.equal(del.status, 200);
  assert.equal((await api('DELETE', `/api/organizations/${orgA}/ai/knowledge/${created.json.data.id}`, tokenA)).status, 404);
});

test('usage & list: akses finance, filter validasi', async () => {
  const usage = await api('GET', `/api/organizations/${orgA}/ai/usage`, tokenD);
  assert.equal(usage.status, 200);
  assert.ok(usage.json.data.summary.jobs >= 1);
  assert.ok(Array.isArray(usage.json.data.recent));

  assert.equal((await api('GET', `/api/organizations/${orgA}/ai/usage?from=not-a-date`, tokenA)).status, 400);
  assert.equal((await api('GET', `/api/organizations/${orgA}/ai/jobs?status=nope`, tokenA)).status, 400);
  assert.equal((await api('GET', `/api/organizations/${orgA}/ai/jobs?job_type=nope`, tokenA)).status, 400);

  const ok = await api('GET', `/api/organizations/${orgA}/ai/jobs?status=succeeded&limit=5`, tokenA);
  assert.equal(ok.status, 200);
  assert.ok(ok.json.data.every((j) => j.status === 'succeeded'));
});

test('status: mode mock, worker aktif, ringkasan queue/usage', async () => {
  const r = await api('GET', `/api/organizations/${orgA}/ai/status`, tokenA);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const s = r.json.data;
  assert.equal(s.mode, 'mock');
  assert.equal(s.worker_enabled, true);
  assert.equal(s.worker_running, true);
  assert.equal(s.ai.reachable, null);
  assert.ok(typeof s.ai.model === 'string' && s.ai.model.length > 0);
  assert.ok(s.queue.succeeded >= 1);
  assert.ok(s.queue.failed >= 0);
  assert.ok(s.knowledge_sources >= 1);
  assert.ok(s.usage_24h.jobs >= 1);
  assert.ok(s.performance_7d.completed >= 1);
  assert.ok(s.performance_7d.success_rate > 0);
  assert.ok(s.performance_7d.avg_duration_ms >= 0);

  assert.equal((await api('GET', `/api/organizations/${orgA}/ai/status`, tokenD)).status, 200);
  assert.equal((await api('GET', `/api/organizations/${orgA}/ai/status`, tokenE)).status, 403);
  assert.equal((await api('GET', `/api/organizations/${orgA}/ai/status`, tokenB)).status, 404);
});

test('notifikasi in-app tercatat saat job selesai', async () => {
  const created = await createJob(tokenA, {
    job_type: 'knowledge_answer',
    input: { question: 'Apa kebijakan refund?' },
  });
  assert.equal(created.status, 202, JSON.stringify(created.json));
  const job = await waitJob(tokenA, created.json.data.id);
  assert.equal(job.status, 'succeeded');

  let row = null;
  for (let i = 0; i < 40 && !row; i++) {
    const r = await pool.query(
      `SELECT title, body, type, data FROM notifications
       WHERE user_id = $1 AND type = 'ai_job' AND data->>'job_id' = $2`,
      [userIdA, job.id]
    );
    if (r.rows.length) row = r.rows[0];
    else await new Promise((res) => setTimeout(res, 50));
  }

  assert.ok(row, 'notifikasi job tidak ditemukan');
  assert.equal(row.type, 'ai_job');
  assert.equal(row.data.status, 'succeeded');
  assert.equal(row.data.job_type, 'knowledge_answer');
  assert.ok(row.title.length > 0);
  assert.ok(row.body.includes('knowledge_answer'));
});

test('queue cap: menolak job baru saat pending mencapai batas', async () => {
  await pool.query(
    `INSERT INTO ai_jobs
       (organization_id, created_by, job_type, status, input, provider, model, started_at)
     SELECT $1, $2, 'knowledge_answer', 'running', '{}'::jsonb, 'mock', 'mock-copilot', NOW()
     FROM generate_series(1, 100)`,
    [orgA, userIdA]
  );

  const res = await createJob(tokenA, {
    job_type: 'knowledge_answer',
    input: { question: 'Apa kebijakan refund?' },
  });
  assert.equal(res.status, 429, JSON.stringify(res.json));
  assert.ok(res.json.message.includes('pending'));
});
