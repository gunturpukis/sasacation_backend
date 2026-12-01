// src/controllers/orgCrmController.js
// Fase 2A — CRM organization-scoped: customers, customer_notes, leads.
//
// Semua handler dipanggil SETELAH authMiddleware + organizationAccess, jadi
// req.organization & req.membership sudah tervalidasi. Setiap query tetap
// memfilter organization_id sebagai pertahanan berlapis terhadap IDOR.

const pool = require('../config/db');
const { recordAudit } = require('../services/auditLogService');
const { UUID_RE } = require('../middleware/organization');

const MAX_NAME = 200;
const MAX_EMAIL = 255;
const MAX_PHONE = 40;
const MAX_SOURCE = 80;
const MAX_NOTE = 5000;
const LEAD_STATUSES = ['new', 'contacted', 'qualified', 'won', 'lost'];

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

function optString(body, key, max, { trim = true } = {}) {
  const v = body[key];
  if (v === undefined) return { present: false };
  if (v === null) return { present: true, value: null };
  if (typeof v !== 'string') return { present: true, error: `${key} harus string` };
  const value = trim ? v.trim() : v;
  if (value.length > max) return { present: true, error: `${key} maks ${max} karakter` };
  return { present: true, value: value || null };
}

function parseTimestamp(value) {
  if (value === null) return { ok: true, value: null };
  if (typeof value !== 'string' && typeof value !== 'number') return { ok: false };
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return { ok: false };
  return { ok: true, value: d.toISOString() };
}

async function findCustomer(orgId, customerId) {
  if (!isUuid(customerId)) return null;
  const { rows } = await pool.query(
    `SELECT * FROM customers WHERE id = $1 AND organization_id = $2`,
    [customerId, orgId]
  );
  return rows[0] || null;
}

// ─── Customers ─────────────────────────────────────────────────────────────

const listCustomers = async (req, res) => {
  const { limit, offset } = pagination(req);
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  try {
    const params = [req.organization.id];
    let where = 'c.organization_id = $1';
    if (q) {
      params.push(`%${q}%`);
      const p = params.length;
      where += ` AND (c.name ILIKE $${p} OR c.email ILIKE $${p} OR c.phone ILIKE $${p})`;
    }
    params.push(limit, offset);
    const { rows } = await pool.query(
      `SELECT c.*,
              (SELECT COUNT(*)::int FROM customer_notes n WHERE n.customer_id = c.id) AS note_count,
              (SELECT COUNT(*)::int FROM leads l WHERE l.customer_id = c.id) AS lead_count
       FROM customers c
       WHERE ${where}
       ORDER BY c.created_at DESC, c.id DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    return res.json({ success: true, data: rows, meta: { limit, offset } });
  } catch (e) {
    console.error('[listCustomers] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

const createCustomer = async (req, res) => {
  const body = req.body || {};
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > MAX_NAME) {
    return res.status(400).json({ success: false, message: `name wajib diisi (maks ${MAX_NAME})` });
  }

  const email = optString(body, 'email', MAX_EMAIL);
  const phone = optString(body, 'phone', MAX_PHONE);
  const source = optString(body, 'source', MAX_SOURCE);
  if (email.error || phone.error || source.error) {
    return res.status(400).json({ success: false, message: (email.error || phone.error || source.error) });
  }
  if (body.traveler_user_id !== undefined && body.traveler_user_id !== null && !isUuid(body.traveler_user_id)) {
    return res.status(400).json({ success: false, message: 'traveler_user_id harus UUID' });
  }

  try {
    const { rows } = await pool.query(
      `INSERT INTO customers
         (organization_id, name, email, phone, source, traveler_user_id, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [
        req.organization.id,
        name,
        email.value ?? null,
        phone.value ?? null,
        source.value ?? 'manual',
        body.traveler_user_id ?? null,
        req.user.id,
      ]
    );
    await recordAudit({
      organizationId: req.organization.id,
      actorUserId: req.user.id,
      action: 'crm.customer.created',
      resourceType: 'customer',
      resourceId: rows[0].id,
      metadata: { name: rows[0].name, source: rows[0].source },
      req,
    });
    return res.status(201).json({ success: true, data: rows[0] });
  } catch (e) {
    if (e.code === '23503') {
      return res.status(400).json({ success: false, message: 'traveler_user_id tidak valid' });
    }
    console.error('[createCustomer] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

const getCustomer = async (req, res) => {
  try {
    const customer = await findCustomer(req.organization.id, req.params.customerId);
    if (!customer) return res.status(404).json({ success: false, message: 'Customer tidak ditemukan' });

    const { rows: notes } = await pool.query(
      `SELECT n.id, n.customer_id, n.note, n.author_user_id, u.name AS author_name, n.created_at
       FROM customer_notes n
       LEFT JOIN users u ON u.id = n.author_user_id
       WHERE n.customer_id = $1 AND n.organization_id = $2
       ORDER BY n.created_at DESC`,
      [customer.id, req.organization.id]
    );
    return res.json({ success: true, data: { customer, notes } });
  } catch (e) {
    console.error('[getCustomer] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

const updateCustomer = async (req, res) => {
  const body = req.body || {};
  const customer = await findCustomer(req.organization.id, req.params.customerId).catch((e) => {
    console.error('[updateCustomer] load gagal:', e.message);
    return null;
  });
  if (!customer) return res.status(404).json({ success: false, message: 'Customer tidak ditemukan' });

  const sets = [];
  const vals = [];
  const push = (col, val) => {
    vals.push(val);
    sets.push(`${col} = $${vals.length}`);
  };

  if ('name' in body) {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > MAX_NAME) {
      return res.status(400).json({ success: false, message: `name tidak valid (maks ${MAX_NAME})` });
    }
    push('name', name);
  }

  for (const [key, max] of [['email', MAX_EMAIL], ['phone', MAX_PHONE], ['source', MAX_SOURCE]]) {
    const r = optString(body, key, max);
    if (r.error) return res.status(400).json({ success: false, message: r.error });
    if (r.present) push(key, r.value);
  }

  if ('traveler_user_id' in body) {
    const v = body.traveler_user_id;
    if (v !== null && !isUuid(v)) {
      return res.status(400).json({ success: false, message: 'traveler_user_id harus UUID' });
    }
    push('traveler_user_id', v);
  }

  if (!sets.length) return res.status(400).json({ success: false, message: 'Tidak ada field untuk diupdate' });
  sets.push('updated_at = NOW()');
  vals.push(req.organization.id, customer.id);

  try {
    const { rows } = await pool.query(
      `UPDATE customers SET ${sets.join(', ')}
       WHERE organization_id = $${vals.length - 1} AND id = $${vals.length}
       RETURNING *`,
      vals
    );
    await recordAudit({
      organizationId: req.organization.id,
      actorUserId: req.user.id,
      action: 'crm.customer.updated',
      resourceType: 'customer',
      resourceId: rows[0].id,
      metadata: { fields: Object.keys(body) },
      req,
    });
    return res.json({ success: true, data: rows[0] });
  } catch (e) {
    if (e.code === '23503') {
      return res.status(400).json({ success: false, message: 'traveler_user_id tidak valid' });
    }
    console.error('[updateCustomer] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─── Customer notes ────────────────────────────────────────────────────────

const listCustomerNotes = async (req, res) => {
  try {
    const customer = await findCustomer(req.organization.id, req.params.customerId);
    if (!customer) return res.status(404).json({ success: false, message: 'Customer tidak ditemukan' });

    const { rows } = await pool.query(
      `SELECT n.id, n.customer_id, n.note, n.author_user_id, u.name AS author_name, n.created_at
       FROM customer_notes n
       LEFT JOIN users u ON u.id = n.author_user_id
       WHERE n.customer_id = $1 AND n.organization_id = $2
       ORDER BY n.created_at DESC`,
      [customer.id, req.organization.id]
    );
    return res.json({ success: true, data: rows });
  } catch (e) {
    console.error('[listCustomerNotes] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

const createCustomerNote = async (req, res) => {
  const body = req.body || {};
  const note = typeof body.note === 'string' ? body.note.trim() : '';
  if (!note || note.length > MAX_NOTE) {
    return res.status(400).json({ success: false, message: `note wajib diisi (maks ${MAX_NOTE})` });
  }
  try {
    const customer = await findCustomer(req.organization.id, req.params.customerId);
    if (!customer) return res.status(404).json({ success: false, message: 'Customer tidak ditemukan' });

    const { rows } = await pool.query(
      `INSERT INTO customer_notes (organization_id, customer_id, author_user_id, note)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [req.organization.id, customer.id, req.user.id, note]
    );
    return res.status(201).json({ success: true, data: rows[0] });
  } catch (e) {
    console.error('[createCustomerNote] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─── Leads ─────────────────────────────────────────────────────────────────

async function findLead(orgId, leadId) {
  if (!isUuid(leadId)) return null;
  const { rows } = await pool.query(
    `SELECT l.*, c.name AS customer_name
     FROM leads l LEFT JOIN customers c ON c.id = l.customer_id
     WHERE l.id = $1 AND l.organization_id = $2`,
    [leadId, orgId]
  );
  return rows[0] || null;
}

const listLeads = async (req, res) => {
  const { limit, offset } = pagination(req);
  const status = typeof req.query.status === 'string' ? req.query.status : null;
  if (status && !LEAD_STATUSES.includes(status)) {
    return res.status(400).json({ success: false, message: 'status lead tidak valid' });
  }
  try {
    const params = [req.organization.id];
    let where = 'l.organization_id = $1';
    if (status) {
      params.push(status);
      where += ` AND l.status = $${params.length}`;
    }
    params.push(limit, offset);
    const { rows } = await pool.query(
      `SELECT l.*, c.name AS customer_name
       FROM leads l LEFT JOIN customers c ON c.id = l.customer_id
       WHERE ${where}
       ORDER BY l.created_at DESC, l.id DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    return res.json({ success: true, data: rows, meta: { limit, offset } });
  } catch (e) {
    console.error('[listLeads] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

const createLead = async (req, res) => {
  const body = req.body || {};
  const status = body.status === undefined ? 'new' : body.status;
  if (!LEAD_STATUSES.includes(status)) {
    return res.status(400).json({ success: false, message: 'status lead tidak valid' });
  }

  let customerId = null;
  if (body.customer_id !== undefined && body.customer_id !== null) {
    if (!isUuid(body.customer_id)) {
      return res.status(400).json({ success: false, message: 'customer_id harus UUID' });
    }
    const customer = await findCustomer(req.organization.id, body.customer_id).catch(() => null);
    if (!customer) return res.status(400).json({ success: false, message: 'customer_id tidak ditemukan di organisasi ini' });
    customerId = customer.id;
  }

  if (body.assigned_user_id !== undefined && body.assigned_user_id !== null && !isUuid(body.assigned_user_id)) {
    return res.status(400).json({ success: false, message: 'assigned_user_id harus UUID' });
  }

  const source = optString(body, 'source', MAX_SOURCE);
  const notes = optString(body, 'notes', MAX_NOTE);
  if (source.error || notes.error) {
    return res.status(400).json({ success: false, message: source.error || notes.error });
  }

  let followUp = null;
  if (body.next_follow_up_at !== undefined && body.next_follow_up_at !== null) {
    const parsed = parseTimestamp(body.next_follow_up_at);
    if (!parsed.ok) return res.status(400).json({ success: false, message: 'next_follow_up_at tidak valid' });
    followUp = parsed.value;
  }

  try {
    const { rows } = await pool.query(
      `INSERT INTO leads
         (organization_id, customer_id, source, status, assigned_user_id, next_follow_up_at, notes, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       RETURNING *`,
      [
        req.organization.id,
        customerId,
        source.value ?? null,
        status,
        body.assigned_user_id ?? null,
        followUp,
        notes.value ?? null,
        req.user.id,
      ]
    );
    await recordAudit({
      organizationId: req.organization.id,
      actorUserId: req.user.id,
      action: 'crm.lead.created',
      resourceType: 'lead',
      resourceId: rows[0].id,
      metadata: { status: rows[0].status, source: rows[0].source },
      req,
    });
    return res.status(201).json({ success: true, data: rows[0] });
  } catch (e) {
    if (e.code === '23503') {
      return res.status(400).json({ success: false, message: 'customer_id/assigned_user_id tidak valid' });
    }
    console.error('[createLead] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

const getLead = async (req, res) => {
  try {
    const lead = await findLead(req.organization.id, req.params.leadId);
    if (!lead) return res.status(404).json({ success: false, message: 'Lead tidak ditemukan' });
    return res.json({ success: true, data: lead });
  } catch (e) {
    console.error('[getLead] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

const updateLead = async (req, res) => {
  const body = req.body || {};
  const lead = await findLead(req.organization.id, req.params.leadId).catch(() => null);
  if (!lead) return res.status(404).json({ success: false, message: 'Lead tidak ditemukan' });

  const sets = [];
  const vals = [];
  const push = (col, val) => {
    vals.push(val);
    sets.push(`${col} = $${vals.length}`);
  };

  if ('status' in body) {
    if (!LEAD_STATUSES.includes(body.status)) {
      return res.status(400).json({ success: false, message: 'status lead tidak valid' });
    }
    push('status', body.status);
  }

  if ('customer_id' in body) {
    if (body.customer_id === null) {
      push('customer_id', null);
    } else {
      if (!isUuid(body.customer_id)) {
        return res.status(400).json({ success: false, message: 'customer_id harus UUID' });
      }
      const customer = await findCustomer(req.organization.id, body.customer_id).catch(() => null);
      if (!customer) return res.status(400).json({ success: false, message: 'customer_id tidak ditemukan di organisasi ini' });
      push('customer_id', customer.id);
    }
  }

  if ('assigned_user_id' in body) {
    const v = body.assigned_user_id;
    if (v !== null && !isUuid(v)) {
      return res.status(400).json({ success: false, message: 'assigned_user_id harus UUID' });
    }
    push('assigned_user_id', v);
  }

  if ('next_follow_up_at' in body) {
    const parsed = parseTimestamp(body.next_follow_up_at);
    if (!parsed.ok) return res.status(400).json({ success: false, message: 'next_follow_up_at tidak valid' });
    push('next_follow_up_at', parsed.value);
  }

  for (const [key, max] of [['source', MAX_SOURCE], ['notes', MAX_NOTE]]) {
    const r = optString(body, key, max);
    if (r.error) return res.status(400).json({ success: false, message: r.error });
    if (r.present) push(key, r.value);
  }

  if (!sets.length) return res.status(400).json({ success: false, message: 'Tidak ada field untuk diupdate' });
  sets.push('updated_at = NOW()');
  vals.push(req.organization.id, lead.id);

  try {
    const { rows } = await pool.query(
      `UPDATE leads SET ${sets.join(', ')}
       WHERE organization_id = $${vals.length - 1} AND id = $${vals.length}
       RETURNING *`,
      vals
    );
    await recordAudit({
      organizationId: req.organization.id,
      actorUserId: req.user.id,
      action: 'crm.lead.updated',
      resourceType: 'lead',
      resourceId: rows[0].id,
      metadata: { fields: Object.keys(body) },
      req,
    });
    return res.json({ success: true, data: rows[0] });
  } catch (e) {
    if (e.code === '23503') {
      return res.status(400).json({ success: false, message: 'customer_id/assigned_user_id tidak valid' });
    }
    console.error('[updateLead] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

module.exports = {
  listCustomers,
  createCustomer,
  getCustomer,
  updateCustomer,
  listCustomerNotes,
  createCustomerNote,
  listLeads,
  createLead,
  getLead,
  updateLead,
};
