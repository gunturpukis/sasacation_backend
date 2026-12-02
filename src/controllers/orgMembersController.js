// src/controllers/orgMembersController.js
// Manajemen anggota organisasi: undangan via email, ubah role/status,
// keluarkan anggota, transfer ownership.
//
// Prinsip:
//   - Selalu organization-scoped; requester divalidasi middleware.
//   - Guard: tidak bisa mengubah akses sendiri, tidak bisa menghilangkan
//     owner aktif terakhir, admin hanya mengelola role di bawahnya.
//   - Semua perubahan sensitif dicatat ke audit log (best-effort).
//   - Token undangan hanya dikembalikan SEKALI saat dibuat (belum ada email
//     delivery); DB menyimpan hash, bukan token mentah.

const crypto = require('crypto');
const pool = require('../config/db');
const { UUID_RE } = require('../middleware/organization');
const { recordAudit } = require('../services/auditLogService');

const ROLES = ['owner', 'admin', 'operations', 'finance', 'staff'];
const INVITE_ROLES = ['admin', 'operations', 'finance', 'staff'];
const PATCH_ROLES = ['admin', 'operations', 'finance', 'staff'];
const INVITATION_STATUSES = ['pending', 'accepted', 'revoked', 'expired'];
const INVITE_TTL_DAYS = Math.max(Number(process.env.ORG_INVITE_TTL_DAYS || 7), 1);
const MAX_EMAIL = 320;
const MAX_NAME = 200;

const isUuid = (v) => typeof v === 'string' && UUID_RE.test(v);
const normalizeEmail = (v) => String(v || '').trim().toLowerCase();
const isValidEmail = (v) => v.length <= MAX_EMAIL && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

function pagination(req) {
  let limit = Number.parseInt(req.query.limit, 10);
  let offset = Number.parseInt(req.query.offset, 10);
  if (!Number.isFinite(limit)) limit = 50;
  if (!Number.isFinite(offset)) offset = 0;
  limit = Math.min(Math.max(limit, 1), 100);
  offset = Math.max(offset, 0);
  return { limit, offset };
}

function invitationView(i) {
  return {
    id: i.id,
    email: i.email,
    role: i.role,
    status: i.status,
    expires_at: i.expires_at,
    accepted_at: i.accepted_at,
    invited_by: i.invited_by
      ? { user_id: i.invited_by, name: i.invited_by_name, email: i.invited_by_email }
      : null,
    created_at: i.created_at,
  };
}

function membershipView(m) {
  return {
    id: m.id,
    user_id: m.user_id,
    role: m.role,
    status: m.status,
    user: { name: m.name, email: m.email },
    created_at: m.created_at,
    updated_at: m.updated_at,
  };
}

async function activeOwnerCount(client, organizationId, excludeMembershipId = null) {
  const { rows } = await client.query(
    `SELECT count(*)::int AS n FROM organization_memberships
     WHERE organization_id = $1 AND role = 'owner' AND status = 'active'
       AND ($2::uuid IS NULL OR id <> $2)`,
    [organizationId, excludeMembershipId]
  );
  return rows[0].n;
}

async function loadMembership(client, organizationId, membershipId) {
  const { rows } = await client.query(
    `SELECT m.*, u.name, u.email
     FROM organization_memberships m
     JOIN users u ON u.id = m.user_id
     WHERE m.id = $1 AND m.organization_id = $2
     FOR UPDATE OF m`,
    [membershipId, organizationId]
  );
  return rows[0] || null;
}

// Admin hanya boleh mengelola role di bawahnya (bukan owner/admin).
function canManageRole(requesterRole, targetRole) {
  if (requesterRole === 'owner') return true;
  if (requesterRole === 'admin') return ['operations', 'finance', 'staff'].includes(targetRole);
  return false;
}

// ─── Members ───────────────────────────────────────────────────────────────

const listMembers = async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT m.id, m.user_id, m.role, m.status, m.created_at, m.updated_at,
              u.name, u.email
       FROM organization_memberships m
       JOIN users u ON u.id = m.user_id
       WHERE m.organization_id = $1
       ORDER BY (m.role = 'owner') DESC, (m.role = 'admin') DESC, u.name ASC`,
      [req.organization.id]
    );
    return res.json({ success: true, data: rows.map(membershipView) });
  } catch (e) {
    console.error('[listOrgMembers] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

const updateMembership = async (req, res) => {
  if (!isUuid(req.params.membershipId)) {
    return res.status(404).json({ success: false, message: 'Anggota tidak ditemukan' });
  }
  const body = req.body || {};
  if (!('role' in body) && !('status' in body)) {
    return res.status(400).json({ success: false, message: 'Tidak ada field untuk diupdate' });
  }
  if ('role' in body && !PATCH_ROLES.includes(body.role)) {
    if (body.role === 'owner') {
      return res.status(400).json({ success: false, message: 'Gunakan endpoint transfer ownership untuk role owner' });
    }
    return res.status(400).json({ success: false, message: 'role tidak valid' });
  }
  if ('status' in body && !['active', 'suspended'].includes(body.status)) {
    return res.status(400).json({ success: false, message: 'status tidak valid' });
  }

  const client = await pool.connect();
  let result;
  try {
    await client.query('BEGIN');
    await client.query(`SELECT id FROM organizations WHERE id = $1 FOR UPDATE`, [req.organization.id]);
    const target = await loadMembership(client, req.organization.id, req.params.membershipId);
    if (!target) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Anggota tidak ditemukan' });
    }
    if (target.user_id === req.user.id) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: 'Tidak bisa mengubah akses sendiri' });
    }
    if (!canManageRole(req.membership.role, target.role)) {
      await client.query('ROLLBACK');
      return res.status(403).json({ success: false, message: 'Tidak berwenang mengubah anggota ini' });
    }
    if (req.membership.role === 'admin' && body.role === 'admin') {
      await client.query('ROLLBACK');
      return res.status(403).json({ success: false, message: 'Hanya owner yang bisa menetapkan admin' });
    }

    const newRole = 'role' in body ? body.role : target.role;
    const newStatus = 'status' in body ? body.status : target.status;
    const losingOwner = target.role === 'owner' && target.status === 'active'
      && (newRole !== 'owner' || newStatus !== 'active');
    if (losingOwner && (await activeOwnerCount(client, req.organization.id, target.id)) === 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: 'Organisasi harus punya minimal satu owner aktif' });
    }

    const { rows } = await client.query(
      `UPDATE organization_memberships
       SET role = $1, status = $2, updated_at = NOW()
       WHERE id = $3 AND organization_id = $4
       RETURNING *`,
      [newRole, newStatus, target.id, req.organization.id]
    );
    await client.query('COMMIT');
    result = { before: target, after: rows[0] };
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('[updateOrgMembership] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  } finally {
    client.release();
  }

  await recordAudit({
    organizationId: req.organization.id,
    actorUserId: req.user.id,
    action: 'members.membership.updated',
    resourceType: 'membership',
    resourceId: result.after.id,
    metadata: {
      user_id: result.after.user_id,
      from: { role: result.before.role, status: result.before.status },
      to: { role: result.after.role, status: result.after.status },
    },
    req,
  });
  return res.json({ success: true, data: membershipView({ ...result.after, name: result.before.name, email: result.before.email }) });
};

const removeMembership = async (req, res) => {
  if (!isUuid(req.params.membershipId)) {
    return res.status(404).json({ success: false, message: 'Anggota tidak ditemukan' });
  }
  const client = await pool.connect();
  let removed;
  try {
    await client.query('BEGIN');
    await client.query(`SELECT id FROM organizations WHERE id = $1 FOR UPDATE`, [req.organization.id]);
    const target = await loadMembership(client, req.organization.id, req.params.membershipId);
    if (!target) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Anggota tidak ditemukan' });
    }
    if (target.user_id === req.user.id) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: 'Tidak bisa mengeluarkan diri sendiri' });
    }
    if (!canManageRole(req.membership.role, target.role)) {
      await client.query('ROLLBACK');
      return res.status(403).json({ success: false, message: 'Tidak berwenang mengeluarkan anggota ini' });
    }
    if (target.role === 'owner' && target.status === 'active'
      && (await activeOwnerCount(client, req.organization.id, target.id)) === 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: 'Organisasi harus punya minimal satu owner aktif' });
    }

    await client.query(`DELETE FROM organization_memberships WHERE id = $1 AND organization_id = $2`, [target.id, req.organization.id]);
    await client.query('COMMIT');
    removed = target;
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('[removeOrgMembership] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  } finally {
    client.release();
  }

  await recordAudit({
    organizationId: req.organization.id,
    actorUserId: req.user.id,
    action: 'members.membership.removed',
    resourceType: 'membership',
    resourceId: removed.id,
    metadata: { user_id: removed.user_id, role: removed.role },
    req,
  });
  return res.json({ success: true, message: 'Anggota dikeluarkan' });
};

const transferOwnership = async (req, res) => {
  const targetId = req.body?.membership_id;
  if (!isUuid(targetId)) {
    return res.status(400).json({ success: false, message: 'membership_id wajib UUID' });
  }
  if (targetId === req.membership.id) {
    return res.status(409).json({ success: false, message: 'Tidak bisa transfer ke diri sendiri' });
  }

  const client = await pool.connect();
  let moved;
  try {
    await client.query('BEGIN');
    await client.query(`SELECT id FROM organizations WHERE id = $1 FOR UPDATE`, [req.organization.id]);
    const target = await loadMembership(client, req.organization.id, targetId);
    if (!target) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Anggota tidak ditemukan' });
    }
    if (target.status !== 'active') {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: 'Target transfer harus anggota aktif' });
    }
    if (target.role === 'owner') {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: 'Target sudah menjadi owner' });
    }

    const ownerRes = await client.query(
      `UPDATE organization_memberships SET role = 'owner', updated_at = NOW()
       WHERE id = $1 AND organization_id = $2 RETURNING *`,
      [target.id, req.organization.id]
    );
    const selfRes = await client.query(
      `UPDATE organization_memberships SET role = 'admin', updated_at = NOW()
       WHERE id = $1 AND organization_id = $2 RETURNING *`,
      [req.membership.id, req.organization.id]
    );
    await client.query('COMMIT');
    moved = { target: ownerRes.rows[0], self: selfRes.rows[0] };
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('[transferOwnership] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  } finally {
    client.release();
  }

  await recordAudit({
    organizationId: req.organization.id,
    actorUserId: req.user.id,
    action: 'members.ownership.transferred',
    resourceType: 'membership',
    resourceId: moved.target.id,
    metadata: {
      from_membership_id: moved.self.id,
      to_user_id: moved.target.user_id,
    },
    req,
  });
  return res.json({
    success: true,
    message: 'Ownership berhasil ditransfer',
    data: { previous_owner_membership_id: moved.self.id, new_owner_membership_id: moved.target.id },
  });
};

// ─── Invitations ───────────────────────────────────────────────────────────

const createInvitation = async (req, res) => {
  const body = req.body || {};
  const email = normalizeEmail(body.email);
  if (!email || !isValidEmail(email)) {
    return res.status(400).json({ success: false, message: 'email tidak valid' });
  }
  if (!INVITE_ROLES.includes(body.role)) {
    return res.status(400).json({ success: false, message: 'role undangan tidak valid' });
  }
  if (req.membership.role === 'admin' && body.role === 'admin') {
    return res.status(403).json({ success: false, message: 'Hanya owner yang bisa mengundang admin' });
  }

  const token = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashToken(token);
  const expiresAt = new Date(Date.now() + INVITE_TTL_DAYS * 86400000);

  const client = await pool.connect();
  let invitation;
  try {
    await client.query('BEGIN');
    await client.query(`SELECT id FROM organizations WHERE id = $1 FOR UPDATE`, [req.organization.id]);
    await client.query(
      `UPDATE organization_invitations SET status = 'expired', updated_at = NOW()
       WHERE organization_id = $1 AND status = 'pending' AND expires_at <= NOW()`,
      [req.organization.id]
    );

    const existingMember = await client.query(
      `SELECT m.id, m.status FROM organization_memberships m
       JOIN users u ON u.id = m.user_id
       WHERE m.organization_id = $1 AND lower(u.email) = $2`,
      [req.organization.id, email]
    );
    if (existingMember.rowCount) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: 'Email sudah menjadi anggota organisasi ini' });
    }

    const pending = await client.query(
      `SELECT id FROM organization_invitations
       WHERE organization_id = $1 AND lower(email) = $2 AND status = 'pending'`,
      [req.organization.id, email]
    );
    if (pending.rowCount) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: 'Sudah ada undangan pending untuk email ini' });
    }

    const { rows } = await client.query(
      `INSERT INTO organization_invitations
         (organization_id, email, role, status, token_hash, invited_by, expires_at)
       VALUES ($1,$2,$3,'pending',$4,$5,$6)
       RETURNING *`,
      [req.organization.id, email, body.role, tokenHash, req.user.id, expiresAt]
    );
    invitation = rows[0];
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    if (e.code === '23505') {
      return res.status(409).json({ success: false, message: 'Sudah ada undangan pending untuk email ini' });
    }
    console.error('[createOrgInvitation] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  } finally {
    client.release();
  }

  await recordAudit({
    organizationId: req.organization.id,
    actorUserId: req.user.id,
    action: 'members.invitation.created',
    resourceType: 'invitation',
    resourceId: invitation.id,
    metadata: { email, role: invitation.role },
    req,
  });
  return res.status(201).json({
    success: true,
    message: 'Undangan dibuat. Kirim token ini ke email tujuan (belum ada email delivery otomatis).',
    data: { invitation: invitationView(invitation), token },
  });
};

const listInvitations = async (req, res) => {
  const { limit, offset } = pagination(req);
  const status = typeof req.query.status === 'string' ? req.query.status : null;
  if (status && !INVITATION_STATUSES.includes(status)) {
    return res.status(400).json({ success: false, message: 'status undangan tidak valid' });
  }
  try {
    await pool.query(
      `UPDATE organization_invitations SET status = 'expired', updated_at = NOW()
       WHERE organization_id = $1 AND status = 'pending' AND expires_at <= NOW()`,
      [req.organization.id]
    );
    const params = [req.organization.id];
    let where = 'i.organization_id = $1';
    if (status) {
      params.push(status);
      where += ` AND i.status = $${params.length}`;
    }
    params.push(limit, offset);
    const { rows } = await pool.query(
      `SELECT i.*, u.name AS invited_by_name, u.email AS invited_by_email
       FROM organization_invitations i
       LEFT JOIN users u ON u.id = i.invited_by
       WHERE ${where}
       ORDER BY i.created_at DESC, i.id DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    return res.json({ success: true, data: rows.map(invitationView), meta: { limit, offset } });
  } catch (e) {
    console.error('[listOrgInvitations] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

const revokeInvitation = async (req, res) => {
  if (!isUuid(req.params.invitationId)) {
    return res.status(404).json({ success: false, message: 'Undangan tidak ditemukan' });
  }
  try {
    const { rows } = await pool.query(
      `UPDATE organization_invitations
       SET status = 'revoked', updated_at = NOW()
       WHERE id = $1 AND organization_id = $2 AND status = 'pending'
       RETURNING *`,
      [req.params.invitationId, req.organization.id]
    );
    if (!rows.length) {
      return res.status(404).json({ success: false, message: 'Undangan pending tidak ditemukan' });
    }
    await recordAudit({
      organizationId: req.organization.id,
      actorUserId: req.user.id,
      action: 'members.invitation.revoked',
      resourceType: 'invitation',
      resourceId: rows[0].id,
      metadata: { email: rows[0].email, role: rows[0].role },
      req,
    });
    return res.json({ success: true, message: 'Undangan dicabut' });
  } catch (e) {
    console.error('[revokeOrgInvitation] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

// Tidak memakai organizationAccess: penerima undangan belum tentu member.
const acceptInvitation = async (req, res) => {
  const organizationId = req.params.organizationId;
  if (!isUuid(organizationId)) {
    return res.status(404).json({ success: false, message: 'Undangan tidak ditemukan' });
  }
  const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
  if (!token || token.length > 200) {
    return res.status(400).json({ success: false, message: 'token wajib diisi' });
  }

  const client = await pool.connect();
  let accepted;
  try {
    await client.query('BEGIN');
    const org = await client.query(
      `SELECT id, name, slug, status FROM organizations WHERE id = $1 FOR UPDATE`,
      [organizationId]
    );
    if (!org.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Undangan tidak ditemukan' });
    }

    const found = await client.query(
      `SELECT * FROM organization_invitations
       WHERE organization_id = $1 AND token_hash = $2 FOR UPDATE`,
      [organizationId, hashToken(token)]
    );
    if (!found.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Undangan tidak ditemukan' });
    }
    const invitation = found.rows[0];
    if (invitation.status !== 'pending') {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: `Undangan berstatus '${invitation.status}'` });
    }
    if (new Date(invitation.expires_at) <= new Date()) {
      await client.query(`UPDATE organization_invitations SET status = 'expired', updated_at = NOW() WHERE id = $1`, [invitation.id]);
      await client.query('COMMIT');
      return res.status(410).json({ success: false, message: 'Undangan sudah kedaluwarsa' });
    }
    if (org.rows[0].status !== 'active') {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: 'Organisasi tidak aktif' });
    }

    const user = await client.query(`SELECT id, email, name FROM users WHERE id = $1`, [req.user.id]);
    if (!user.rowCount || normalizeEmail(user.rows[0].email) !== normalizeEmail(invitation.email)) {
      await client.query('ROLLBACK');
      return res.status(403).json({ success: false, message: 'Undangan ini bukan untuk akun Anda' });
    }

    const existing = await client.query(
      `SELECT id FROM organization_memberships WHERE organization_id = $1 AND user_id = $2`,
      [organizationId, req.user.id]
    );
    if (existing.rowCount) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: 'Anda sudah menjadi anggota organisasi ini' });
    }

    const membership = await client.query(
      `INSERT INTO organization_memberships (organization_id, user_id, role, status)
       VALUES ($1,$2,$3,'active') RETURNING *`,
      [organizationId, req.user.id, invitation.role]
    );
    await client.query(
      `UPDATE organization_invitations
       SET status = 'accepted', accepted_by = $1, accepted_at = NOW(), updated_at = NOW()
       WHERE id = $2`,
      [req.user.id, invitation.id]
    );
    await client.query('COMMIT');
    accepted = { membership: membership.rows[0], invitation, organization: org.rows[0] };
  } catch (e) {
    await client.query('ROLLBACK');
    if (e.code === '23505') {
      return res.status(409).json({ success: false, message: 'Anda sudah menjadi anggota organisasi ini' });
    }
    console.error('[acceptOrgInvitation] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  } finally {
    client.release();
  }

  await recordAudit({
    organizationId,
    actorUserId: req.user.id,
    action: 'members.invitation.accepted',
    resourceType: 'membership',
    resourceId: accepted.membership.id,
    metadata: { invitation_id: accepted.invitation.id, role: accepted.membership.role },
    req,
  });
  return res.status(201).json({
    success: true,
    message: 'Undangan diterima. Anda sekarang anggota organisasi.',
    data: {
      organization: {
        id: accepted.organization.id,
        name: accepted.organization.name,
        slug: accepted.organization.slug,
      },
      membership: {
        id: accepted.membership.id,
        role: accepted.membership.role,
        status: accepted.membership.status,
      },
    },
  });
};

module.exports = {
  ROLES,
  listMembers,
  updateMembership,
  removeMembership,
  transferOwnership,
  createInvitation,
  listInvitations,
  revokeInvitation,
  acceptInvitation,
};
