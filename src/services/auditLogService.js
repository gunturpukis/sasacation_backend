// src/services/auditLogService.js
// Audit trail organization-scoped untuk perubahan sensitif lintas domain.
//
// Prinsip:
//   - Best-effort: kegagalan menulis audit TIDAK boleh menggagalkan operasi
//     bisnis utama (selalu try/catch + log).
//   - Metadata dibatasi ukurannya dan tidak boleh berisi secret/PII berlebih.
//   - Actor boleh NULL untuk aksi sistem/webhook.

const pool = require('../config/db');

const MAX_ACTION = 100;
const MAX_RESOURCE_TYPE = 50;
const MAX_META_BYTES = 4000;

async function recordAudit({
  organizationId,
  actorUserId = null,
  action,
  resourceType,
  resourceId = null,
  metadata = {},
  req = null,
}) {
  if (!organizationId || !action || !resourceType) return;

  try {
    let safeMeta = metadata || {};
    const serialized = JSON.stringify(safeMeta);
    if (Buffer.byteLength(serialized) > MAX_META_BYTES) {
      safeMeta = { truncated: true };
    }

    await pool.query(
      `INSERT INTO organization_audit_logs
         (organization_id, actor_user_id, action, resource_type, resource_id, metadata, ip, user_agent)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8)`,
      [
        organizationId,
        actorUserId,
        String(action).slice(0, MAX_ACTION),
        String(resourceType).slice(0, MAX_RESOURCE_TYPE),
        resourceId,
        JSON.stringify(safeMeta),
        req?.ip || null,
        req?.get?.('user-agent')?.slice(0, 500) || null,
      ]
    );
  } catch (e) {
    console.error('[auditLog] gagal menulis audit:', e.message);
  }
}

module.exports = { recordAudit };
