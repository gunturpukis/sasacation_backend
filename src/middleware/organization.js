// src/middleware/organization.js
// Organization-scoped access control untuk Fase 1.
//
// Dipasang SETELAH authMiddleware (butuh req.user). Memvalidasi bahwa:
//   1. param :organizationId adalah UUID yang valid,
//   2. ada membership aktif untuk user tersebut,
//   3. organisasi berstatus aktif.
//
// Non-member / organisasi tidak ada sengaja dijawab 404 (anti-enumeration):
// pemanggil tidak bisa membedakan "tidak ada" vs "bukan milikmu".
//
// Tidak menggantikan adminMiddleware/partnerMiddleware legacy — keduanya tetap
// dipakai di route lama.

const pool = require('../config/db');

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function organizationAccess(req, res, next) {
  const organizationId = req.params.organizationId;
  if (!UUID_RE.test(organizationId || '')) {
    return res.status(404).json({ success: false, message: 'Organisasi tidak ditemukan' });
  }

  try {
    const { rows } = await pool.query(
      `SELECT o.id, o.name, o.slug, o.description, o.status, o.created_by,
              o.created_at, o.updated_at,
              m.id AS membership_id, m.role, m.status AS membership_status
       FROM organizations o
       JOIN organization_memberships m ON m.organization_id = o.id
       WHERE o.id = $1
         AND m.user_id = $2
         AND m.status = 'active'
         AND o.status = 'active'`,
      [organizationId, req.user.id]
    );

    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Organisasi tidak ditemukan' });
    }

    const row = rows[0];
    req.organization = {
      id: row.id,
      name: row.name,
      slug: row.slug,
      description: row.description,
      status: row.status,
      created_by: row.created_by,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
    req.membership = {
      id: row.membership_id,
      role: row.role,
      status: row.membership_status,
    };
    return next();
  } catch (e) {
    console.error('[organizationAccess] query gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
}

// Helper role check untuk endpoint lanjutan (Fase 1 belum memakainya di route,
// tapi disiapkan supaya pemeriksaan role tidak ditulis ulang ad-hoc).
function requireOrganizationRole(...allowedRoles) {
  const roles = allowedRoles.flat();
  return (req, res, next) => {
    if (!req.membership || !roles.includes(req.membership.role)) {
      return res.status(403).json({
        success: false,
        message: 'Akses ditolak untuk role organisasi ini',
      });
    }
    return next();
  };
}

module.exports = { organizationAccess, requireOrganizationRole, UUID_RE };
