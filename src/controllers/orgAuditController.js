// src/controllers/orgAuditController.js
// Read-only audit trail per organisasi. Hanya owner/admin.

const pool = require('../config/db');
const { UUID_RE } = require('../middleware/organization');

const isUuid = (v) => typeof v === 'string' && UUID_RE.test(v);

function parseDate(value, name) {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return { error: `${name} tidak valid` };
  return { value: d.toISOString() };
}

function auditView(row) {
  return {
    id: row.id,
    action: row.action,
    resource_type: row.resource_type,
    resource_id: row.resource_id,
    metadata: row.metadata,
    ip: row.ip,
    user_agent: row.user_agent,
    actor: row.actor_user_id
      ? { user_id: row.actor_user_id, name: row.actor_name, email: row.actor_email }
      : null,
    created_at: row.created_at,
  };
}

const listAuditLogs = async (req, res) => {
  let limit = Number.parseInt(req.query.limit, 10);
  let offset = Number.parseInt(req.query.offset, 10);
  if (!Number.isFinite(limit)) limit = 50;
  if (!Number.isFinite(offset)) offset = 0;
  limit = Math.min(Math.max(limit, 1), 100);
  offset = Math.max(offset, 0);

  const params = [req.organization.id];
  let where = 'a.organization_id = $1';

  const action = typeof req.query.action === 'string' ? req.query.action.trim() : '';
  if (action) {
    if (action.length > 100) return res.status(400).json({ success: false, message: 'action maks 100 karakter' });
    params.push(action);
    where += ` AND a.action = $${params.length}`;
  }

  const resourceType = typeof req.query.resource_type === 'string' ? req.query.resource_type.trim() : '';
  if (resourceType) {
    if (resourceType.length > 50) {
      return res.status(400).json({ success: false, message: 'resource_type maks 50 karakter' });
    }
    params.push(resourceType);
    where += ` AND a.resource_type = $${params.length}`;
  }

  if (req.query.resource_id !== undefined) {
    if (!isUuid(req.query.resource_id)) {
      return res.status(400).json({ success: false, message: 'resource_id harus UUID' });
    }
    params.push(req.query.resource_id);
    where += ` AND a.resource_id = $${params.length}`;
  }

  if (req.query.actor_user_id !== undefined) {
    if (!isUuid(req.query.actor_user_id)) {
      return res.status(400).json({ success: false, message: 'actor_user_id harus UUID' });
    }
    params.push(req.query.actor_user_id);
    where += ` AND a.actor_user_id = $${params.length}`;
  }

  for (const [key, op] of [['from', '>='], ['to', '<=']]) {
    if (req.query[key] === undefined) continue;
    const parsed = parseDate(req.query[key], key);
    if (parsed.error) return res.status(400).json({ success: false, message: parsed.error });
    params.push(parsed.value);
    where += ` AND a.created_at ${op} $${params.length}`;
  }

  try {
    const totalRes = await pool.query(
      `SELECT count(*)::int AS total FROM organization_audit_logs a WHERE ${where}`,
      params
    );
    const listParams = [...params, limit, offset];
    const { rows } = await pool.query(
      `SELECT a.*, u.name AS actor_name, u.email AS actor_email
       FROM organization_audit_logs a
       LEFT JOIN users u ON u.id = a.actor_user_id
       WHERE ${where}
       ORDER BY a.created_at DESC, a.id DESC
       LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams
    );
    return res.json({
      success: true,
      data: rows.map(auditView),
      meta: { limit, offset, total: totalRes.rows[0].total },
    });
  } catch (e) {
    console.error('[listAuditLogs] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

module.exports = { listAuditLogs };
