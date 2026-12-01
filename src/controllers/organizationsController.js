// src/controllers/organizationsController.js
// Fase 1 — Organization Foundation.
//
// Hanya mengelola organizations + organization_memberships. Tidak menyentuh
// properties/hotels/bookings/payments maupun global role user.

const pool = require('../config/db');
const { recordAudit } = require('../services/auditLogService');

const MAX_NAME = 120;
const MAX_SLUG = 80;
const MAX_DESC = 2000;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 100;

function normalizeSlug(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return s || null;
}

function clampLimit(value) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return DEFAULT_LIST_LIMIT;
  return Math.min(Math.max(n, 1), MAX_LIST_LIMIT);
}

// ─── POST /api/organizations ────────────────────────────────────────────────
// Auth: user login. Body: { name, slug?, description? }
// Creator otomatis jadi 'owner'. Organisasi + membership dibuat dalam SATU
// transaksi: kalau salah satu gagal, tidak ada sisa data.
const createOrganization = async (req, res) => {
  const body = req.body || {};

  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > MAX_NAME) {
    return res.status(400).json({
      success: false,
      message: `name wajib diisi (maks ${MAX_NAME} karakter)`,
    });
  }

  let description = null;
  if (body.description !== undefined && body.description !== null) {
    if (typeof body.description !== 'string') {
      return res.status(400).json({ success: false, message: 'description harus string' });
    }
    description = body.description.trim() || null;
    if (description && description.length > MAX_DESC) {
      return res.status(400).json({ success: false, message: `description maks ${MAX_DESC} karakter` });
    }
  }

  let slug = null;
  if (body.slug !== undefined && body.slug !== null) {
    if (typeof body.slug !== 'string') {
      return res.status(400).json({ success: false, message: 'slug harus string' });
    }
    slug = normalizeSlug(body.slug);
    if (!slug) {
      return res.status(400).json({ success: false, message: 'slug tidak valid' });
    }
    if (slug.length > MAX_SLUG) {
      return res.status(400).json({ success: false, message: `slug maks ${MAX_SLUG} karakter` });
    }
  }

  // created_by dan role sengaja TIDAK dibaca dari body.
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const orgResult = await client.query(
      `INSERT INTO organizations (name, slug, description, created_by)
       VALUES ($1, $2, $3, $4)
       RETURNING id, name, slug, description, status, created_by, created_at, updated_at`,
      [name, slug, description, req.user.id]
    );
    const organization = orgResult.rows[0];

    const membershipResult = await client.query(
      `INSERT INTO organization_memberships (organization_id, user_id, role, status)
       VALUES ($1, $2, 'owner', 'active')
       RETURNING id, organization_id, user_id, role, status, created_at, updated_at`,
      [organization.id, req.user.id]
    );

    await client.query('COMMIT');

    await recordAudit({
      organizationId: organization.id,
      actorUserId: req.user.id,
      action: 'organization.created',
      resourceType: 'organization',
      resourceId: organization.id,
      metadata: { name: organization.name, slug: organization.slug },
      req,
    });

    return res.status(201).json({
      success: true,
      message: 'Organisasi berhasil dibuat',
      data: {
        organization,
        membership: membershipResult.rows[0],
        role: membershipResult.rows[0].role,
      },
    });
  } catch (e) {
    await client.query('ROLLBACK');
    // UNIQUE violation pada organizations.slug.
    if (e.code === '23505') {
      return res.status(409).json({ success: false, message: 'Slug sudah dipakai' });
    }
    console.error('[createOrganization] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  } finally {
    client.release();
  }
};

// ─── GET /api/organizations ────────────────────────────────────────────────
// Auth: user login. Hanya mengembalikan organisasi dengan membership aktif.
// Menyertakan role membership milik pemanggil.
const listOrganizations = async (req, res) => {
  const limit = clampLimit(req.query.limit);
  try {
    const { rows } = await pool.query(
      `SELECT o.id, o.name, o.slug, o.description, o.status, o.created_by,
              o.created_at, o.updated_at,
              m.id AS membership_id, m.role AS membership_role,
              m.status AS membership_status
       FROM organization_memberships m
       JOIN organizations o ON o.id = m.organization_id
       WHERE m.user_id = $1 AND m.status = 'active'
       ORDER BY o.created_at DESC, o.id DESC
       LIMIT $2`,
      [req.user.id, limit]
    );
    return res.json({ success: true, data: rows });
  } catch (e) {
    console.error('[listOrganizations] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─── GET /api/organizations/:organizationId ────────────────────────────────
// Auth + active membership. organizationAccess sudah mengisi req.organization
// dan req.membership; non-member dijawab 404 oleh middleware.
const getOrganization = async (req, res) => {
  return res.json({
    success: true,
    data: {
      organization: req.organization,
      membership: req.membership,
      role: req.membership.role,
    },
  });
};

module.exports = {
  createOrganization,
  listOrganizations,
  getOrganization,
  normalizeSlug,
};
