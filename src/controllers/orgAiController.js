// src/controllers/orgAiController.js
// Fase 5A — AI Copilot: async jobs, knowledge base tenant-scoped, usage,
// dan apply draft paket (human-in-the-loop; tidak publish otomatis).
//
// Semua endpoint organization-scoped; AI retrieval difilter organization_id.

const crypto = require('crypto');
const pool = require('../config/db');
const { UUID_RE } = require('../middleware/organization');
const aiCopilot = require('../services/aiCopilotService');
const aiWorker = require('../workers/aiWorker');
const { recordAudit } = require('../services/auditLogService');

const JOB_STATUSES = ['queued', 'running', 'succeeded', 'failed', 'cancelled'];
const SOURCE_TYPES = ['policy', 'faq', 'package', 'note'];
const MAX_TITLE = 200;
const MAX_CONTENT = 20000;
const MAX_NOTES = 2000;
const MAX_MESSAGE = 4000;
const MAX_PENDING_JOBS = Math.max(Number(process.env.AI_MAX_QUEUED_PER_ORG || 100), 1);

const isUuid = (v) => typeof v === 'string' && UUID_RE.test(v);

function pagination(req) {
  let limit = Number.parseInt(req.query.limit, 10);
  let offset = Number.parseInt(req.query.offset, 10);
  if (!Number.isFinite(limit)) limit = 50;
  if (!Number.isFinite(offset)) offset = 0;
  limit = Math.min(Math.max(limit, 1), 100);
  offset = Math.max(offset, 0);
  return { limit, offset };
}

function optString(body, key, max) {
  const v = body[key];
  if (v === undefined) return { present: false };
  if (v === null) return { present: true, value: null };
  if (typeof v !== 'string') return { present: true, error: `${key} harus string` };
  const value = v.trim();
  if (value.length > max) return { present: true, error: `${key} maks ${max} karakter` };
  return { present: true, value: value || null };
}

function parseIntField(v, { min, max, name }) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) {
    return { error: `${name} harus integer ${min}-${max}` };
  }
  return { value: n };
}

function capitalize(s) {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

function validateJobInput(jobType, raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'input wajib berupa object' };
  }
  const input = {};

  if (jobType === 'package_draft') {
    for (const [key, max] of [['destination', MAX_TITLE], ['audience', MAX_TITLE], ['tone', 100], ['notes', MAX_NOTES]]) {
      const r = optString(raw, key, max);
      if (r.error) return { error: r.error };
      input[key] = r.value ?? null;
    }
    if (!input.destination) return { error: 'input.destination wajib diisi' };
    const d = parseIntField(raw.duration_days, { min: 1, max: 60, name: 'duration_days' });
    if (d.error) return { error: d.error };
    input.duration_days = d.value;
    if (raw.price_hint !== undefined && raw.price_hint !== null) {
      const n = Number(raw.price_hint);
      if (!Number.isFinite(n) || n < 0) return { error: 'price_hint harus angka >= 0' };
      input.price_hint = n.toFixed(2);
    } else {
      input.price_hint = null;
    }
    return { value: input };
  }

  if (jobType === 'itinerary_draft') {
    const dest = optString(raw, 'destination', MAX_TITLE);
    if (dest.error) return { error: dest.error };
    if (!dest.value) return { error: 'input.destination wajib diisi' };
    input.destination = dest.value;
    const d = parseIntField(raw.duration_days, { min: 1, max: 60, name: 'duration_days' });
    if (d.error) return { error: d.error };
    input.duration_days = d.value;
    const pace = optString(raw, 'pace', 50);
    if (pace.error) return { error: pace.error };
    input.pace = pace.value ?? null;
    if (raw.interests !== undefined) {
      if (!Array.isArray(raw.interests)) return { error: 'interests harus array' };
      const interests = [];
      for (const it of raw.interests) {
        if (typeof it !== 'string') return { error: 'interests harus array string' };
        const v = it.trim();
        if (v.length > 80) return { error: 'interests item maks 80 karakter' };
        if (v) interests.push(v);
      }
      input.interests = interests.slice(0, 20);
    } else {
      input.interests = [];
    }
    return { value: input };
  }

  if (jobType === 'customer_reply') {
    const msg = optString(raw, 'customer_message', MAX_MESSAGE);
    if (msg.error) return { error: msg.error };
    if (!msg.value) return { error: 'input.customer_message wajib diisi' };
    input.customer_message = msg.value;
    const tone = optString(raw, 'tone', 100);
    if (tone.error) return { error: tone.error };
    input.tone = tone.value ?? null;
    return { value: input };
  }

  if (jobType === 'knowledge_answer') {
    const q = optString(raw, 'question', 2000);
    if (q.error) return { error: q.error };
    if (!q.value) return { error: 'input.question wajib diisi' };
    return { value: { question: q.value } };
  }

  return { error: 'job_type tidak valid' };
}

function jobView(j) {
  return {
    id: j.id,
    job_type: j.job_type,
    status: j.status,
    progress: j.progress,
    input: j.input,
    result: j.result,
    error: j.error,
    attempts: j.attempts,
    provider: j.provider,
    model: j.model,
    applied_at: j.applied_at,
    applied_resource_id: j.applied_resource_id,
    created_at: j.created_at,
    started_at: j.started_at,
    completed_at: j.completed_at,
  };
}

function normalizeItineraryDays(result) {
  if (!result || !Array.isArray(result.days) || result.days.length === 0 || result.days.length > 60) {
    return null;
  }
  return result.days.slice(0, 60).map((d, i) => {
    const rawActivities = Array.isArray(d?.activities) ? d.activities : [];
    const activities = rawActivities
      .filter((a) => typeof a === 'string' && a.trim())
      .slice(0, 50)
      .map((a) => ({ title: a.trim().slice(0, 200), description: null, location: null }));
    return {
      day: i + 1,
      title: typeof d?.title === 'string' && d.title.trim() ? d.title.trim().slice(0, 200) : `Hari ${i + 1}`,
      description: typeof d?.description === 'string' ? d.description.slice(0, 2000) : null,
      activities,
    };
  });
}

function slugify(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'paket';
}

// ─── Jobs ──────────────────────────────────────────────────────────────────

const createJob = async (req, res) => {
  const body = req.body || {};
  if (!aiCopilot.JOB_TYPES.includes(body.job_type)) {
    return res.status(400).json({ success: false, message: 'job_type tidak valid' });
  }
  const check = validateJobInput(body.job_type, body.input);
  if (check.error) return res.status(400).json({ success: false, message: check.error });

  try {
    const pending = await pool.query(
      `SELECT count(*)::int AS n FROM ai_jobs
       WHERE organization_id = $1 AND status IN ('queued','running')`,
      [req.organization.id]
    );
    if (pending.rows[0].n >= MAX_PENDING_JOBS) {
      return res.status(429).json({
        success: false,
        message: `Terlalu banyak job AI pending (maks ${MAX_PENDING_JOBS}). Tunggu sampai sebagian selesai.`,
      });
    }

    const { rows } = await pool.query(
      `INSERT INTO ai_jobs (organization_id, created_by, job_type, status, input, provider, model)
       VALUES ($1,$2,$3,'queued',$4::jsonb,$5,$6)
       RETURNING *`,
      [
        req.organization.id,
        req.user.id,
        body.job_type,
        JSON.stringify(check.value),
        aiCopilot.isMock() ? 'mock' : 'ollama',
        aiCopilot.isMock() ? 'mock-copilot' : null,
      ]
    );
    return res.status(202).json({ success: true, data: jobView(rows[0]) });
  } catch (e) {
    console.error('[createAiJob] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

const listJobs = async (req, res) => {
  const { limit, offset } = pagination(req);
  const status = typeof req.query.status === 'string' ? req.query.status : null;
  if (status && !JOB_STATUSES.includes(status)) {
    return res.status(400).json({ success: false, message: 'status job tidak valid' });
  }
  const jobType = typeof req.query.job_type === 'string' ? req.query.job_type : null;
  if (jobType && !aiCopilot.JOB_TYPES.includes(jobType)) {
    return res.status(400).json({ success: false, message: 'job_type tidak valid' });
  }
  try {
    const params = [req.organization.id];
    let where = 'organization_id = $1';
    if (status) {
      params.push(status);
      where += ` AND status = $${params.length}`;
    }
    if (jobType) {
      params.push(jobType);
      where += ` AND job_type = $${params.length}`;
    }
    params.push(limit, offset);
    const { rows } = await pool.query(
      `SELECT * FROM ai_jobs WHERE ${where}
       ORDER BY created_at DESC, id DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    return res.json({ success: true, data: rows.map(jobView), meta: { limit, offset } });
  } catch (e) {
    console.error('[listAiJobs] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

const getJob = async (req, res) => {
  if (!isUuid(req.params.jobId)) {
    return res.status(404).json({ success: false, message: 'Job tidak ditemukan' });
  }
  try {
    const { rows } = await pool.query(
      `SELECT * FROM ai_jobs WHERE id = $1 AND organization_id = $2`,
      [req.params.jobId, req.organization.id]
    );
    if (!rows.length) return res.status(404).json({ success: false, message: 'Job tidak ditemukan' });
    return res.json({ success: true, data: jobView(rows[0]) });
  } catch (e) {
    console.error('[getAiJob] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

const cancelJob = async (req, res) => {
  if (!isUuid(req.params.jobId)) {
    return res.status(404).json({ success: false, message: 'Job tidak ditemukan' });
  }
  try {
    const { rows } = await pool.query(
      `UPDATE ai_jobs
       SET status = 'cancelled', completed_at = NOW(), updated_at = NOW()
       WHERE id = $1 AND organization_id = $2 AND status = 'queued'
       RETURNING *`,
      [req.params.jobId, req.organization.id]
    );
    if (!rows.length) {
      const cur = await pool.query(
        `SELECT status FROM ai_jobs WHERE id = $1 AND organization_id = $2`,
        [req.params.jobId, req.organization.id]
      );
      if (!cur.rowCount) return res.status(404).json({ success: false, message: 'Job tidak ditemukan' });
      return res.status(409).json({ success: false, message: `Job berstatus '${cur.rows[0].status}' tidak bisa dibatalkan` });
    }
    return res.json({ success: true, data: jobView(rows[0]) });
  } catch (e) {
    console.error('[cancelAiJob] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

// Apply = tindakan manusia eksplisit; AI tidak publish otomatis.
const applyJob = async (req, res) => {
  if (!isUuid(req.params.jobId)) {
    return res.status(404).json({ success: false, message: 'Job tidak ditemukan' });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const found = await client.query(
      `SELECT * FROM ai_jobs WHERE id = $1 AND organization_id = $2 FOR UPDATE`,
      [req.params.jobId, req.organization.id]
    );
    if (!found.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Job tidak ditemukan' });
    }
    const job = found.rows[0];
    if (job.status !== 'succeeded') {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: `Job berstatus '${job.status}' belum bisa di-apply` });
    }
    if (!['package_draft', 'itinerary_draft'].includes(job.job_type)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: 'Hanya job package_draft/itinerary_draft yang bisa di-apply' });
    }
    if (job.applied_at) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: 'Job sudah pernah di-apply' });
    }

    if (job.job_type === 'itinerary_draft') {
      const body = req.body || {};
      if (!isUuid(body.package_id)) {
        await client.query('ROLLBACK');
        return res.status(400).json({ success: false, message: 'body.package_id wajib UUID' });
      }
      if (body.replace !== undefined && typeof body.replace !== 'boolean') {
        await client.query('ROLLBACK');
        return res.status(400).json({ success: false, message: 'body.replace harus boolean' });
      }
      const replace = body.replace === true;

      const pkgRes = await client.query(
        `SELECT * FROM travel_packages WHERE id = $1 AND organization_id = $2 FOR UPDATE`,
        [body.package_id, req.organization.id]
      );
      if (!pkgRes.rowCount) {
        await client.query('ROLLBACK');
        return res.status(404).json({ success: false, message: 'Paket tidak ditemukan' });
      }
      const pkg = pkgRes.rows[0];
      if (pkg.status !== 'draft') {
        await client.query('ROLLBACK');
        return res.status(409).json({ success: false, message: 'Itinerary hanya bisa di-apply ke paket berstatus draft' });
      }

      const days = normalizeItineraryDays(job.result);
      if (!days) {
        await client.query('ROLLBACK');
        return res.status(422).json({ success: false, message: 'Hasil itinerary AI tidak valid' });
      }

      const existing = await client.query(
        `SELECT count(*)::int AS n FROM package_itinerary_days WHERE package_id = $1`,
        [pkg.id]
      );
      if (existing.rows[0].n > 0 && !replace) {
        await client.query('ROLLBACK');
        return res.status(409).json({ success: false, message: 'Paket sudah punya itinerary; kirim replace:true untuk menimpa' });
      }
      if (existing.rows[0].n > 0) {
        await client.query(`DELETE FROM package_itinerary_days WHERE package_id = $1`, [pkg.id]);
      }

      const itinerary = [];
      for (const day of days) {
        const dres = await client.query(
          `INSERT INTO package_itinerary_days (package_id, day_number, title, description)
           VALUES ($1,$2,$3,$4) RETURNING *`,
          [pkg.id, day.day, day.title, day.description]
        );
        const activities = [];
        let order = 0;
        for (const act of day.activities) {
          const ares = await client.query(
            `INSERT INTO package_itinerary_activities
               (package_day_id, title, description, location, sort_order)
             VALUES ($1,$2,$3,$4,$5) RETURNING *`,
            [dres.rows[0].id, act.title, act.description, act.location, order++]
          );
          activities.push(ares.rows[0]);
        }
        itinerary.push({ ...dres.rows[0], activities });
      }

      const appliedItinerary = await client.query(
        `UPDATE ai_jobs SET applied_at = NOW(), applied_resource_id = $1, updated_at = NOW()
         WHERE id = $2 AND applied_at IS NULL
         RETURNING id`,
        [pkg.id, job.id]
      );
      if (!appliedItinerary.rowCount) {
        await client.query('ROLLBACK');
        return res.status(409).json({ success: false, message: 'Job sudah pernah di-apply' });
      }

      await client.query('COMMIT');
      await recordAudit({
        organizationId: req.organization.id,
        actorUserId: req.user.id,
        action: 'ai.job.applied',
        resourceType: 'package',
        resourceId: pkg.id,
        metadata: { job_id: job.id, job_type: job.job_type, itinerary_days: itinerary.length, replace },
        req,
      });
      return res.status(201).json({
        success: true,
        message: 'Itinerary diterapkan ke draft paket. Review & publish lewat endpoint katalog.',
        data: { package: pkg, itinerary },
      });
    }

    const input = job.input || {};
    const result = job.result || {};
    const title = String(result.title || `${input.destination || 'Paket'} Draft`).slice(0, MAX_TITLE);
    const slug = `${slugify(title)}-${crypto.randomBytes(3).toString('hex')}`;

    const pkgRes = await client.query(
      `INSERT INTO travel_packages
         (organization_id, title, slug, description, destination, status,
          duration_days, base_price, currency, created_by)
       VALUES ($1,$2,$3,$4,$5,'draft',$6,$7,'IDR',$8)
       RETURNING *`,
      [
        req.organization.id,
        title,
        slug,
        typeof result.description === 'string' ? result.description : null,
        input.destination || null,
        input.duration_days || null,
        input.price_hint || 0,
        req.user.id,
      ]
    );
    const pkg = pkgRes.rows[0];

    const inclusions = Array.isArray(result.inclusions) ? result.inclusions.slice(0, 50) : [];
    const exclusions = Array.isArray(result.exclusions) ? result.exclusions.slice(0, 50) : [];
    let order = 0;
    for (const content of inclusions) {
      if (typeof content !== 'string' || !content.trim()) continue;
      await client.query(
        `INSERT INTO package_inclusions (package_id, content, sort_order) VALUES ($1,$2,$3)`,
        [pkg.id, content.trim().slice(0, 500), order++]
      );
    }
    order = 0;
    for (const content of exclusions) {
      if (typeof content !== 'string' || !content.trim()) continue;
      await client.query(
        `INSERT INTO package_exclusions (package_id, content, sort_order) VALUES ($1,$2,$3)`,
        [pkg.id, content.trim().slice(0, 500), order++]
      );
    }

    const applied = await client.query(
      `UPDATE ai_jobs SET applied_at = NOW(), applied_resource_id = $1, updated_at = NOW()
       WHERE id = $2 AND applied_at IS NULL
       RETURNING id`,
      [pkg.id, job.id]
    );
    if (!applied.rowCount) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: 'Job sudah pernah di-apply' });
    }

    await client.query('COMMIT');
    await recordAudit({
      organizationId: req.organization.id,
      actorUserId: req.user.id,
      action: 'ai.job.applied',
      resourceType: 'package',
      resourceId: pkg.id,
      metadata: { job_id: job.id, job_type: job.job_type },
      req,
    });
    return res.status(201).json({
      success: true,
      message: `Draft paket dibuat (${capitalize(pkg.status)}). Review & publish lewat endpoint katalog.`,
      data: pkg,
    });
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('[applyAiJob] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  } finally {
    client.release();
  }
};

// ─── Knowledge base (tenant-scoped RAG) ────────────────────────────────────

function knowledgeView(k, { withContent = true } = {}) {
  return {
    id: k.id,
    title: k.title,
    ...(withContent ? { content: k.content } : {}),
    source_type: k.source_type,
    metadata: k.metadata,
    created_at: k.created_at,
    updated_at: k.updated_at,
  };
}

const listKnowledge = async (req, res) => {
  const { limit, offset } = pagination(req);
  const sourceType = typeof req.query.source_type === 'string' ? req.query.source_type : null;
  if (sourceType && !SOURCE_TYPES.includes(sourceType)) {
    return res.status(400).json({ success: false, message: 'source_type tidak valid' });
  }
  try {
    const params = [req.organization.id];
    let where = 'organization_id = $1';
    if (sourceType) {
      params.push(sourceType);
      where += ` AND source_type = $${params.length}`;
    }
    params.push(limit, offset);
    const { rows } = await pool.query(
      `SELECT * FROM ai_knowledge_sources WHERE ${where}
       ORDER BY updated_at DESC, id DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    return res.json({ success: true, data: rows.map((k) => knowledgeView(k)), meta: { limit, offset } });
  } catch (e) {
    console.error('[listKnowledge] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

function validateKnowledgeBody(body) {
  const title = optString(body, 'title', MAX_TITLE);
  if (title.error) return { error: title.error };
  if (!title.value) return { error: 'title wajib diisi' };
  const content = optString(body, 'content', MAX_CONTENT);
  if (content.error) return { error: content.error };
  if (!content.value) return { error: 'content wajib diisi' };
  const sourceType = body.source_type === undefined ? 'note' : body.source_type;
  if (!SOURCE_TYPES.includes(sourceType)) return { error: 'source_type tidak valid' };
  let metadata = {};
  if (body.metadata !== undefined) {
    if (!body.metadata || typeof body.metadata !== 'object' || Array.isArray(body.metadata)) {
      return { error: 'metadata harus object' };
    }
    metadata = body.metadata;
  }
  return { value: { title: title.value, content: content.value, source_type: sourceType, metadata } };
}

const createKnowledge = async (req, res) => {
  const check = validateKnowledgeBody(req.body || {});
  if (check.error) return res.status(400).json({ success: false, message: check.error });
  try {
    const vector = await aiCopilot.embedText(check.value.content);
    const { rows } = await pool.query(
      `INSERT INTO ai_knowledge_sources
         (organization_id, title, content, source_type, metadata, embedding, created_by)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6::vector,$7)
       RETURNING *`,
      [
        req.organization.id,
        check.value.title,
        check.value.content,
        check.value.source_type,
        JSON.stringify(check.value.metadata),
        JSON.stringify(vector),
        req.user.id,
      ]
    );
    await recordAudit({
      organizationId: req.organization.id,
      actorUserId: req.user.id,
      action: 'ai.knowledge.created',
      resourceType: 'ai_knowledge',
      resourceId: rows[0].id,
      metadata: { title: rows[0].title, source_type: rows[0].source_type },
      req,
    });
    return res.status(201).json({ success: true, data: knowledgeView(rows[0], { withContent: false }) });
  } catch (e) {
    console.error('[createKnowledge] gagal:', e.message);
    return res.status(503).json({ success: false, message: 'Gagal membuat embedding knowledge' });
  }
};

const updateKnowledge = async (req, res) => {
  if (!isUuid(req.params.knowledgeId)) {
    return res.status(404).json({ success: false, message: 'Knowledge tidak ditemukan' });
  }
  const body = req.body || {};
  try {
    const found = await pool.query(
      `SELECT * FROM ai_knowledge_sources WHERE id = $1 AND organization_id = $2`,
      [req.params.knowledgeId, req.organization.id]
    );
    if (!found.rowCount) return res.status(404).json({ success: false, message: 'Knowledge tidak ditemukan' });
    const current = found.rows[0];

    const sets = [];
    const vals = [];
    const push = (col, val) => { vals.push(val); sets.push(`${col} = $${vals.length}`); };

    if ('title' in body) {
      const t = optString(body, 'title', MAX_TITLE);
      if (!t.value) return res.status(400).json({ success: false, message: 'title wajib diisi' });
      push('title', t.value);
    }
    if ('source_type' in body) {
      if (!SOURCE_TYPES.includes(body.source_type)) {
        return res.status(400).json({ success: false, message: 'source_type tidak valid' });
      }
      push('source_type', body.source_type);
    }
    if ('metadata' in body) {
      if (!body.metadata || typeof body.metadata !== 'object' || Array.isArray(body.metadata)) {
        return res.status(400).json({ success: false, message: 'metadata harus object' });
      }
      push('metadata', JSON.stringify(body.metadata));
      sets[sets.length - 1] += '::jsonb';
    }
    if ('content' in body) {
      const c = optString(body, 'content', MAX_CONTENT);
      if (!c.value) return res.status(400).json({ success: false, message: 'content wajib diisi' });
      const vector = await aiCopilot.embedText(c.value);
      push('content', c.value);
      vals.push(JSON.stringify(vector));
      sets.push(`embedding = $${vals.length}::vector`);
    }

    if (!sets.length) return res.status(400).json({ success: false, message: 'Tidak ada field untuk diupdate' });
    sets.push('updated_at = NOW()');
    vals.push(current.id);
    const { rows } = await pool.query(
      `UPDATE ai_knowledge_sources SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING *`,
      vals
    );
    await recordAudit({
      organizationId: req.organization.id,
      actorUserId: req.user.id,
      action: 'ai.knowledge.updated',
      resourceType: 'ai_knowledge',
      resourceId: rows[0].id,
      metadata: { fields: Object.keys(body) },
      req,
    });
    return res.json({ success: true, data: knowledgeView(rows[0], { withContent: false }) });
  } catch (e) {
    console.error('[updateKnowledge] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

const deleteKnowledge = async (req, res) => {
  if (!isUuid(req.params.knowledgeId)) {
    return res.status(404).json({ success: false, message: 'Knowledge tidak ditemukan' });
  }
  try {
    const { rowCount } = await pool.query(
      `DELETE FROM ai_knowledge_sources WHERE id = $1 AND organization_id = $2`,
      [req.params.knowledgeId, req.organization.id]
    );
    if (!rowCount) return res.status(404).json({ success: false, message: 'Knowledge tidak ditemukan' });
    await recordAudit({
      organizationId: req.organization.id,
      actorUserId: req.user.id,
      action: 'ai.knowledge.deleted',
      resourceType: 'ai_knowledge',
      resourceId: req.params.knowledgeId,
      metadata: {},
      req,
    });
    return res.json({ success: true, message: 'Knowledge dihapus' });
  } catch (e) {
    console.error('[deleteKnowledge] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

const searchKnowledge = async (req, res) => {
  const body = req.body || {};
  const q = optString(body, 'query', 2000);
  if (q.error) return res.status(400).json({ success: false, message: q.error });
  if (!q.value) return res.status(400).json({ success: false, message: 'query wajib diisi' });
  const topK = body.top_k === undefined ? 5 : Number(body.top_k);
  if (!Number.isInteger(topK) || topK < 1 || topK > 20) {
    return res.status(400).json({ success: false, message: 'top_k harus integer 1-20' });
  }
  try {
    const docs = await aiCopilot.retrieveKnowledge(req.organization.id, q.value, { topK });
    return res.json({
      success: true,
      data: docs.map((d) => ({
        id: d.id,
        title: d.title,
        content: d.content,
        source_type: d.source_type,
        metadata: d.metadata,
        similarity: Number(Number(d.similarity).toFixed(4)),
      })),
    });
  } catch (e) {
    console.error('[searchKnowledge] gagal:', e.message);
    return res.status(503).json({ success: false, message: 'Gagal melakukan retrieval' });
  }
};

// ─── Usage ─────────────────────────────────────────────────────────────────

const getUsage = async (req, res) => {
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 20, 1), 100);
  const params = [req.organization.id];
  let where = 'organization_id = $1';
  for (const [key, op] of [['from', '>='], ['to', '<=']]) {
    const v = req.query[key];
    if (v === undefined) continue;
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) {
      return res.status(400).json({ success: false, message: `${key} tidak valid` });
    }
    params.push(d.toISOString());
    where += ` AND created_at ${op} $${params.length}`;
  }
  try {
    const summary = await pool.query(
      `SELECT count(*)::int AS jobs,
              COALESCE(sum(prompt_tokens),0)::int AS prompt_tokens,
              COALESCE(sum(completion_tokens),0)::int AS completion_tokens,
              COALESCE(sum(total_tokens),0)::int AS total_tokens,
              COALESCE(sum(cost_estimate),0) AS cost_estimate
       FROM ai_usage WHERE ${where}`,
      params
    );
    const recent = await pool.query(
      `SELECT u.id, u.job_id, u.provider, u.model, u.prompt_tokens, u.completion_tokens,
              u.total_tokens, u.cost_estimate, u.created_at, j.job_type
       FROM ai_usage u
       LEFT JOIN ai_jobs j ON j.id = u.job_id
       WHERE u.organization_id = $1
       ORDER BY u.created_at DESC, u.id DESC
       LIMIT $2`,
      [req.organization.id, limit]
    );
    return res.json({ success: true, data: { summary: summary.rows[0], recent: recent.rows } });
  } catch (e) {
    console.error('[getAiUsage] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─── Status / observability ────────────────────────────────────────────────

const getStatus = async (req, res) => {
  const orgId = req.organization.id;
  const ollamaUrl = process.env.OLLAMA_BASE_URL || 'http://localhost:11434';
  const model = process.env.OLLAMA_MODEL || 'llama3.1:latest';
  const embedModel = process.env.OLLAMA_EMBED_MODEL || 'nomic-embed-text';

  try {
    const [queueRows, knowledgeRow, usageRow, perfRow] = await Promise.all([
      pool.query(
        `SELECT status, count(*)::int AS count
         FROM ai_jobs WHERE organization_id = $1 GROUP BY status`,
        [orgId]
      ),
      pool.query(
        `SELECT count(*)::int AS count FROM ai_knowledge_sources WHERE organization_id = $1`,
        [orgId]
      ),
      pool.query(
        `SELECT count(*)::int AS jobs,
                COALESCE(sum(total_tokens),0)::int AS total_tokens,
                COALESCE(sum(cost_estimate),0) AS cost_estimate
         FROM ai_usage
         WHERE organization_id = $1 AND created_at >= now() - interval '24 hours'`,
        [orgId]
      ),
      pool.query(
        `SELECT count(*) FILTER (WHERE status = 'succeeded')::int AS succeeded,
                count(*) FILTER (WHERE status = 'failed')::int AS failed,
                count(*)::int AS completed,
                round(avg(EXTRACT(EPOCH FROM (completed_at - started_at)) * 1000))::int AS avg_duration_ms,
                round(percentile_cont(0.95) WITHIN GROUP (
                  ORDER BY EXTRACT(EPOCH FROM (completed_at - started_at)) * 1000
                ))::int AS p95_duration_ms
         FROM ai_jobs
         WHERE organization_id = $1
           AND started_at IS NOT NULL AND completed_at IS NOT NULL
           AND completed_at >= now() - interval '7 days'`,
        [orgId]
      ),
    ]);

    const queue = Object.fromEntries(JOB_STATUSES.map((s) => [s, 0]));
    for (const row of queueRows.rows) queue[row.status] = row.count;

    let ollama = { base_url: ollamaUrl, model, embed_model: embedModel, reachable: null };
    if (!aiCopilot.isMock()) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 1500);
      try {
        const r = await fetch(`${ollamaUrl}/api/tags`, { signal: controller.signal });
        ollama.reachable = r.ok;
      } catch {
        ollama.reachable = false;
      } finally {
        clearTimeout(timeout);
      }
    }

    const perf = perfRow.rows[0];
    const successRate = perf.completed > 0
      ? Math.round((perf.succeeded / perf.completed) * 1000) / 10
      : null;

    return res.json({
      success: true,
      data: {
        mode: aiCopilot.isMock() ? 'mock' : 'ollama',
        worker_enabled: process.env.AI_WORKER_ENABLED === 'true',
        worker_running: aiWorker.isRunning(),
        worker_interval_ms: Math.max(Number(process.env.AI_WORKER_INTERVAL_MS || 2000), 50),
        ai: ollama,
        queue,
        knowledge_sources: knowledgeRow.rows[0].count,
        usage_24h: usageRow.rows[0],
        performance_7d: {
          completed: perf.completed,
          succeeded: perf.succeeded,
          failed: perf.failed,
          success_rate: successRate,
          avg_duration_ms: perf.avg_duration_ms,
          p95_duration_ms: perf.p95_duration_ms,
        },
      },
    });
  } catch (e) {
    console.error('[getAiStatus] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

module.exports = {
  createJob,
  listJobs,
  getJob,
  cancelJob,
  applyJob,
  listKnowledge,
  createKnowledge,
  updateKnowledge,
  deleteKnowledge,
  searchKnowledge,
  getUsage,
  getStatus,
};
