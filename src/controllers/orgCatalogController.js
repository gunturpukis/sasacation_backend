// src/controllers/orgCatalogController.js
// Fase 2B — Catalog paket travel organization-scoped.
//
// Semua handler dipanggil SETELAH organizationAccess. Tabel child (media,
// inclusions, exclusions, itinerary) selalu diverifikasi lewat package yang
// dimiliki organization, sehingga tidak ada akses lintas-tenant via ID anak.

const pool = require('../config/db');
const { recordAudit } = require('../services/auditLogService');
const { UUID_RE } = require('../middleware/organization');

const MAX_TITLE = 200;
const MAX_SLUG = 80;
const MAX_DESC = 5000;
const MAX_DEST = 200;
const MAX_CURRENCY = 3;
const MAX_POLICY = 2000;
const MAX_STORAGE_KEY = 1000;
const MAX_CONTENT = 500;
const MAX_LOCATION = 200;
const MAX_TIME = 40;
const PACKAGE_STATUSES = ['draft', 'published', 'archived'];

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

function normalizeSlug(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return s || null;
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

function parsePrice(v) {
  if (v === undefined) return { present: false };
  if (v === null || v === '') return { present: true, error: 'base_price tidak valid' };
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return { present: true, error: 'base_price harus angka >= 0' };
  if (n > 999999999999.99) return { present: true, error: 'base_price terlalu besar' };
  return { present: true, value: n.toFixed(2) };
}

function parseIntField(v, { min = 0, name }) {
  if (v === null) return { present: true, value: null };
  const n = Number(v);
  if (!Number.isInteger(n) || n < min) return { present: true, error: `${name} harus integer >= ${min}` };
  return { present: true, value: n };
}

function currencyValue(v) {
  if (v === undefined) return { present: false };
  if (typeof v !== 'string') return { present: true, error: 'currency harus string' };
  const c = v.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(c)) return { present: true, error: 'currency harus 3 huruf (ISO 4217)' };
  return { present: true, value: c };
}

async function findPackage(orgId, packageId) {
  if (!isUuid(packageId)) return null;
  const { rows } = await pool.query(
    `SELECT * FROM travel_packages WHERE id = $1 AND organization_id = $2`,
    [packageId, orgId]
  );
  return rows[0] || null;
}

async function findDay(packageId, dayId) {
  if (!isUuid(dayId)) return null;
  const { rows } = await pool.query(
    `SELECT * FROM package_itinerary_days WHERE id = $1 AND package_id = $2`,
    [dayId, packageId]
  );
  return rows[0] || null;
}

async function findActivity(packageId, activityId) {
  if (!isUuid(activityId)) return null;
  const { rows } = await pool.query(
    `SELECT a.* FROM package_itinerary_activities a
     JOIN package_itinerary_days d ON d.id = a.package_day_id
     WHERE a.id = $1 AND d.package_id = $2`,
    [activityId, packageId]
  );
  return rows[0] || null;
}

// ─── Packages ──────────────────────────────────────────────────────────────

const listPackages = async (req, res) => {
  const { limit, offset } = pagination(req);
  const status = typeof req.query.status === 'string' ? req.query.status : null;
  if (status && !PACKAGE_STATUSES.includes(status)) {
    return res.status(400).json({ success: false, message: 'status package tidak valid' });
  }
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  try {
    const params = [req.organization.id];
    let where = 'organization_id = $1';
    if (status) {
      params.push(status);
      where += ` AND status = $${params.length}`;
    }
    if (q) {
      params.push(`%${q}%`);
      where += ` AND (title ILIKE $${params.length} OR destination ILIKE $${params.length})`;
    }
    params.push(limit, offset);
    const { rows } = await pool.query(
      `SELECT * FROM travel_packages
       WHERE ${where}
       ORDER BY created_at DESC, id DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    return res.json({ success: true, data: rows, meta: { limit, offset } });
  } catch (e) {
    console.error('[listPackages] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

const createPackage = async (req, res) => {
  const body = req.body || {};
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  if (!title || title.length > MAX_TITLE) {
    return res.status(400).json({ success: false, message: `title wajib diisi (maks ${MAX_TITLE})` });
  }

  let slug = null;
  if (body.slug !== undefined && body.slug !== null) {
    if (typeof body.slug !== 'string') return res.status(400).json({ success: false, message: 'slug harus string' });
    slug = normalizeSlug(body.slug);
    if (!slug) return res.status(400).json({ success: false, message: 'slug tidak valid' });
    if (slug.length > MAX_SLUG) return res.status(400).json({ success: false, message: `slug maks ${MAX_SLUG}` });
  }

  const description = optString(body, 'description', MAX_DESC);
  const destination = optString(body, 'destination', MAX_DEST);
  const policy = optString(body, 'cancellation_policy', MAX_POLICY);
  if (description.error || destination.error || policy.error) {
    return res.status(400).json({ success: false, message: description.error || destination.error || policy.error });
  }

  let durationDays = null;
  if (body.duration_days !== undefined && body.duration_days !== null) {
    const r = parseIntField(body.duration_days, { min: 1, name: 'duration_days' });
    if (r.error) return res.status(400).json({ success: false, message: r.error });
    durationDays = r.value;
  }

  let cutoffDays = null;
  if (body.booking_cutoff_days !== undefined && body.booking_cutoff_days !== null) {
    const r = parseIntField(body.booking_cutoff_days, { min: 0, name: 'booking_cutoff_days' });
    if (r.error) return res.status(400).json({ success: false, message: r.error });
    cutoffDays = r.value;
  }

  const price = parsePrice(body.base_price);
  if (price.error) return res.status(400).json({ success: false, message: price.error });
  const currency = currencyValue(body.currency);
  if (currency.error) return res.status(400).json({ success: false, message: currency.error });

  try {
    const { rows } = await pool.query(
      `INSERT INTO travel_packages
         (organization_id, title, slug, description, destination, status,
          duration_days, base_price, currency, booking_cutoff_days, cancellation_policy, created_by)
       VALUES ($1,$2,$3,$4,$5,'draft',$6,$7,$8,$9,$10,$11)
       RETURNING *`,
      [
        req.organization.id,
        title,
        slug,
        description.value ?? null,
        destination.value ?? null,
        durationDays,
        price.value ?? '0',
        currency.value ?? 'IDR',
        cutoffDays,
        policy.value ?? null,
        req.user.id,
      ]
    );
    await recordAudit({
      organizationId: req.organization.id,
      actorUserId: req.user.id,
      action: 'catalog.package.created',
      resourceType: 'package',
      resourceId: rows[0].id,
      metadata: { title: rows[0].title, status: rows[0].status, base_price: rows[0].base_price },
      req,
    });
    return res.status(201).json({ success: true, data: rows[0] });
  } catch (e) {
    if (e.code === '23505') {
      return res.status(409).json({ success: false, message: 'Slug sudah dipakai di organisasi ini' });
    }
    console.error('[createPackage] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

const getPackage = async (req, res) => {
  try {
    const pkg = await findPackage(req.organization.id, req.params.packageId);
    if (!pkg) return res.status(404).json({ success: false, message: 'Package tidak ditemukan' });

    const [media, inclusions, exclusions, days] = await Promise.all([
      pool.query(
        `SELECT * FROM package_media WHERE package_id = $1 ORDER BY sort_order, created_at`,
        [pkg.id]
      ),
      pool.query(
        `SELECT * FROM package_inclusions WHERE package_id = $1 ORDER BY sort_order, created_at`,
        [pkg.id]
      ),
      pool.query(
        `SELECT * FROM package_exclusions WHERE package_id = $1 ORDER BY sort_order, created_at`,
        [pkg.id]
      ),
      pool.query(
        `SELECT * FROM package_itinerary_days WHERE package_id = $1 ORDER BY day_number`,
        [pkg.id]
      ),
    ]);

    const dayIds = days.rows.map((d) => d.id);
    let activities = [];
    if (dayIds.length) {
      const r = await pool.query(
        `SELECT * FROM package_itinerary_activities
         WHERE package_day_id = ANY($1::uuid[])
         ORDER BY sort_order, created_at`,
        [dayIds]
      );
      activities = r.rows;
    }
    const itinerary = days.rows.map((d) => ({
      ...d,
      activities: activities.filter((a) => a.package_day_id === d.id),
    }));

    return res.json({
      success: true,
      data: {
        package: pkg,
        media: media.rows,
        inclusions: inclusions.rows,
        exclusions: exclusions.rows,
        itinerary,
      },
    });
  } catch (e) {
    console.error('[getPackage] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

const updatePackage = async (req, res) => {
  const body = req.body || {};
  const pkg = await findPackage(req.organization.id, req.params.packageId).catch(() => null);
  if (!pkg) return res.status(404).json({ success: false, message: 'Package tidak ditemukan' });

  const sets = [];
  const vals = [];
  const push = (col, val) => {
    vals.push(val);
    sets.push(`${col} = $${vals.length}`);
  };

  if ('title' in body) {
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (!title || title.length > MAX_TITLE) {
      return res.status(400).json({ success: false, message: `title tidak valid (maks ${MAX_TITLE})` });
    }
    push('title', title);
  }

  if ('slug' in body) {
    if (body.slug === null || body.slug === '') {
      push('slug', null);
    } else {
      if (typeof body.slug !== 'string') return res.status(400).json({ success: false, message: 'slug harus string' });
      const slug = normalizeSlug(body.slug);
      if (!slug || slug.length > MAX_SLUG) return res.status(400).json({ success: false, message: 'slug tidak valid' });
      push('slug', slug);
    }
  }

  for (const [key, max] of [['description', MAX_DESC], ['destination', MAX_DEST], ['cancellation_policy', MAX_POLICY]]) {
    const r = optString(body, key, max);
    if (r.error) return res.status(400).json({ success: false, message: r.error });
    if (r.present) push(key, r.value);
  }

  if ('duration_days' in body) {
    if (body.duration_days === null) push('duration_days', null);
    else {
      const r = parseIntField(body.duration_days, { min: 1, name: 'duration_days' });
      if (r.error) return res.status(400).json({ success: false, message: r.error });
      push('duration_days', r.value);
    }
  }

  if ('booking_cutoff_days' in body) {
    if (body.booking_cutoff_days === null) push('booking_cutoff_days', null);
    else {
      const r = parseIntField(body.booking_cutoff_days, { min: 0, name: 'booking_cutoff_days' });
      if (r.error) return res.status(400).json({ success: false, message: r.error });
      push('booking_cutoff_days', r.value);
    }
  }

  if ('base_price' in body) {
    const r = parsePrice(body.base_price);
    if (r.error) return res.status(400).json({ success: false, message: r.error });
    push('base_price', r.value);
  }

  if ('currency' in body) {
    const r = currencyValue(body.currency);
    if (r.error) return res.status(400).json({ success: false, message: r.error });
    push('currency', r.value);
  }

  if (!sets.length) return res.status(400).json({ success: false, message: 'Tidak ada field untuk diupdate' });
  sets.push('updated_at = NOW()');
  vals.push(req.organization.id, pkg.id);

  try {
    const { rows } = await pool.query(
      `UPDATE travel_packages SET ${sets.join(', ')}
       WHERE organization_id = $${vals.length - 1} AND id = $${vals.length}
       RETURNING *`,
      vals
    );
    await recordAudit({
      organizationId: req.organization.id,
      actorUserId: req.user.id,
      action: 'catalog.package.updated',
      resourceType: 'package',
      resourceId: rows[0].id,
      metadata: { fields: Object.keys(body) },
      req,
    });
    return res.json({ success: true, data: rows[0] });
  } catch (e) {
    if (e.code === '23505') {
      return res.status(409).json({ success: false, message: 'Slug sudah dipakai di organisasi ini' });
    }
    console.error('[updatePackage] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

const publishPackage = async (req, res) => {
  try {
    const pkg = await findPackage(req.organization.id, req.params.packageId);
    if (!pkg) return res.status(404).json({ success: false, message: 'Package tidak ditemukan' });
    const { rows } = await pool.query(
      `UPDATE travel_packages
       SET status = 'published', published_at = COALESCE(published_at, NOW()), updated_at = NOW()
       WHERE id = $1 AND organization_id = $2
       RETURNING *`,
      [pkg.id, req.organization.id]
    );
    await recordAudit({
      organizationId: req.organization.id,
      actorUserId: req.user.id,
      action: 'catalog.package.published',
      resourceType: 'package',
      resourceId: rows[0].id,
      metadata: { status: rows[0].status },
      req,
    });
    return res.json({ success: true, message: 'Package dipublikasikan', data: rows[0] });
  } catch (e) {
    console.error('[publishPackage] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

const archivePackage = async (req, res) => {
  try {
    const pkg = await findPackage(req.organization.id, req.params.packageId);
    if (!pkg) return res.status(404).json({ success: false, message: 'Package tidak ditemukan' });
    const { rows } = await pool.query(
      `UPDATE travel_packages SET status = 'archived', updated_at = NOW()
       WHERE id = $1 AND organization_id = $2 RETURNING *`,
      [pkg.id, req.organization.id]
    );
    await recordAudit({
      organizationId: req.organization.id,
      actorUserId: req.user.id,
      action: 'catalog.package.archived',
      resourceType: 'package',
      resourceId: rows[0].id,
      metadata: { status: rows[0].status },
      req,
    });
    return res.json({ success: true, message: 'Package diarsipkan', data: rows[0] });
  } catch (e) {
    console.error('[archivePackage] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─── Media ─────────────────────────────────────────────────────────────────

const createMedia = async (req, res) => {
  const body = req.body || {};
  const storageKey = typeof body.storage_key === 'string' ? body.storage_key.trim() : '';
  if (!storageKey || storageKey.length > MAX_STORAGE_KEY) {
    return res.status(400).json({ success: false, message: `storage_key wajib diisi (maks ${MAX_STORAGE_KEY})` });
  }
  const alt = optString(body, 'alt_text', 500);
  if (alt.error) return res.status(400).json({ success: false, message: alt.error });
  let sortOrder = 0;
  if (body.sort_order !== undefined) {
    const r = parseIntField(body.sort_order, { min: 0, name: 'sort_order' });
    if (r.error) return res.status(400).json({ success: false, message: r.error });
    sortOrder = r.value;
  }
  try {
    const pkg = await findPackage(req.organization.id, req.params.packageId);
    if (!pkg) return res.status(404).json({ success: false, message: 'Package tidak ditemukan' });
    const { rows } = await pool.query(
      `INSERT INTO package_media (package_id, storage_key, alt_text, sort_order)
       VALUES ($1,$2,$3,$4) RETURNING *`,
      [pkg.id, storageKey, alt.value ?? null, sortOrder]
    );
    return res.status(201).json({ success: true, data: rows[0] });
  } catch (e) {
    console.error('[createMedia] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

const deleteMedia = async (req, res) => {
  try {
    const pkg = await findPackage(req.organization.id, req.params.packageId);
    if (!pkg) return res.status(404).json({ success: false, message: 'Package tidak ditemukan' });
    if (!isUuid(req.params.mediaId)) return res.status(404).json({ success: false, message: 'Media tidak ditemukan' });
    const { rowCount } = await pool.query(
      `DELETE FROM package_media WHERE id = $1 AND package_id = $2`,
      [req.params.mediaId, pkg.id]
    );
    if (!rowCount) return res.status(404).json({ success: false, message: 'Media tidak ditemukan' });
    return res.json({ success: true, message: 'Media dihapus' });
  } catch (e) {
    console.error('[deleteMedia] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─── Inclusions / exclusions ───────────────────────────────────────────────

function makeTermHandlers(table) {
  const createTerm = async (req, res) => {
    const body = req.body || {};
    const content = typeof body.content === 'string' ? body.content.trim() : '';
    if (!content || content.length > MAX_CONTENT) {
      return res.status(400).json({ success: false, message: `content wajib diisi (maks ${MAX_CONTENT})` });
    }
    let sortOrder = 0;
    if (body.sort_order !== undefined) {
      const r = parseIntField(body.sort_order, { min: 0, name: 'sort_order' });
      if (r.error) return res.status(400).json({ success: false, message: r.error });
      sortOrder = r.value;
    }
    try {
      const pkg = await findPackage(req.organization.id, req.params.packageId);
      if (!pkg) return res.status(404).json({ success: false, message: 'Package tidak ditemukan' });
      const { rows } = await pool.query(
        `INSERT INTO ${table} (package_id, content, sort_order) VALUES ($1,$2,$3) RETURNING *`,
        [pkg.id, content, sortOrder]
      );
      return res.status(201).json({ success: true, data: rows[0] });
    } catch (e) {
      console.error(`[create ${table}] gagal:`, e.message);
      return res.status(500).json({ success: false, message: 'Server error' });
    }
  };

  const deleteTerm = async (req, res) => {
    try {
      const pkg = await findPackage(req.organization.id, req.params.packageId);
      if (!pkg) return res.status(404).json({ success: false, message: 'Package tidak ditemukan' });
      if (!isUuid(req.params.itemId)) return res.status(404).json({ success: false, message: 'Item tidak ditemukan' });
      const { rowCount } = await pool.query(
        `DELETE FROM ${table} WHERE id = $1 AND package_id = $2`,
        [req.params.itemId, pkg.id]
      );
      if (!rowCount) return res.status(404).json({ success: false, message: 'Item tidak ditemukan' });
      return res.json({ success: true, message: 'Item dihapus' });
    } catch (e) {
      console.error(`[delete ${table}] gagal:`, e.message);
      return res.status(500).json({ success: false, message: 'Server error' });
    }
  };

  return { createTerm, deleteTerm };
}

const inclusion = makeTermHandlers('package_inclusions');
const exclusion = makeTermHandlers('package_exclusions');

// ─── Itinerary days ────────────────────────────────────────────────────────

const createDay = async (req, res) => {
  const body = req.body || {};
  const dayNumber = parseIntField(body.day_number, { min: 1, name: 'day_number' });
  if (dayNumber.error) return res.status(400).json({ success: false, message: dayNumber.error });
  const title = optString(body, 'title', MAX_TITLE);
  const description = optString(body, 'description', MAX_DESC);
  if (title.error || description.error) {
    return res.status(400).json({ success: false, message: title.error || description.error });
  }
  try {
    const pkg = await findPackage(req.organization.id, req.params.packageId);
    if (!pkg) return res.status(404).json({ success: false, message: 'Package tidak ditemukan' });
    const { rows } = await pool.query(
      `INSERT INTO package_itinerary_days (package_id, day_number, title, description)
       VALUES ($1,$2,$3,$4) RETURNING *`,
      [pkg.id, dayNumber.value, title.value ?? null, description.value ?? null]
    );
    return res.status(201).json({ success: true, data: rows[0] });
  } catch (e) {
    if (e.code === '23505') {
      return res.status(409).json({ success: false, message: 'day_number sudah ada untuk package ini' });
    }
    console.error('[createDay] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

const updateDay = async (req, res) => {
  const body = req.body || {};
  try {
    const pkg = await findPackage(req.organization.id, req.params.packageId);
    if (!pkg) return res.status(404).json({ success: false, message: 'Package tidak ditemukan' });
    const day = await findDay(pkg.id, req.params.dayId);
    if (!day) return res.status(404).json({ success: false, message: 'Hari itinerary tidak ditemukan' });

    const sets = [];
    const vals = [];
    const push = (col, val) => { vals.push(val); sets.push(`${col} = $${vals.length}`); };

    if ('day_number' in body) {
      const r = parseIntField(body.day_number, { min: 1, name: 'day_number' });
      if (r.error) return res.status(400).json({ success: false, message: r.error });
      push('day_number', r.value);
    }
    for (const [key, max] of [['title', MAX_TITLE], ['description', MAX_DESC]]) {
      const r = optString(body, key, max);
      if (r.error) return res.status(400).json({ success: false, message: r.error });
      if (r.present) push(key, r.value);
    }
    if (!sets.length) return res.status(400).json({ success: false, message: 'Tidak ada field untuk diupdate' });
    sets.push('updated_at = NOW()');
    vals.push(pkg.id, day.id);

    const { rows } = await pool.query(
      `UPDATE package_itinerary_days SET ${sets.join(', ')}
       WHERE package_id = $${vals.length - 1} AND id = $${vals.length}
       RETURNING *`,
      vals
    );
    return res.json({ success: true, data: rows[0] });
  } catch (e) {
    if (e.code === '23505') {
      return res.status(409).json({ success: false, message: 'day_number sudah ada untuk package ini' });
    }
    console.error('[updateDay] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

const deleteDay = async (req, res) => {
  try {
    const pkg = await findPackage(req.organization.id, req.params.packageId);
    if (!pkg) return res.status(404).json({ success: false, message: 'Package tidak ditemukan' });
    const day = await findDay(pkg.id, req.params.dayId);
    if (!day) return res.status(404).json({ success: false, message: 'Hari itinerary tidak ditemukan' });
    await pool.query(`DELETE FROM package_itinerary_days WHERE id = $1 AND package_id = $2`, [day.id, pkg.id]);
    return res.json({ success: true, message: 'Hari itinerary dihapus' });
  } catch (e) {
    console.error('[deleteDay] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─── Itinerary activities ──────────────────────────────────────────────────

const createActivity = async (req, res) => {
  const body = req.body || {};
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  if (!title || title.length > MAX_TITLE) {
    return res.status(400).json({ success: false, message: `title wajib diisi (maks ${MAX_TITLE})` });
  }
  const time = optString(body, 'time', MAX_TIME);
  const description = optString(body, 'description', MAX_DESC);
  const location = optString(body, 'location', MAX_LOCATION);
  if (time.error || description.error || location.error) {
    return res.status(400).json({ success: false, message: time.error || description.error || location.error });
  }
  let sortOrder = 0;
  if (body.sort_order !== undefined) {
    const r = parseIntField(body.sort_order, { min: 0, name: 'sort_order' });
    if (r.error) return res.status(400).json({ success: false, message: r.error });
    sortOrder = r.value;
  }
  try {
    const pkg = await findPackage(req.organization.id, req.params.packageId);
    if (!pkg) return res.status(404).json({ success: false, message: 'Package tidak ditemukan' });
    const day = await findDay(pkg.id, req.params.dayId);
    if (!day) return res.status(404).json({ success: false, message: 'Hari itinerary tidak ditemukan' });
    const { rows } = await pool.query(
      `INSERT INTO package_itinerary_activities
         (package_day_id, time, title, description, location, sort_order)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [day.id, time.value ?? null, title, description.value ?? null, location.value ?? null, sortOrder]
    );
    return res.status(201).json({ success: true, data: rows[0] });
  } catch (e) {
    console.error('[createActivity] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

const updateActivity = async (req, res) => {
  const body = req.body || {};
  try {
    const pkg = await findPackage(req.organization.id, req.params.packageId);
    if (!pkg) return res.status(404).json({ success: false, message: 'Package tidak ditemukan' });
    const activity = await findActivity(pkg.id, req.params.activityId);
    if (!activity) return res.status(404).json({ success: false, message: 'Aktivitas tidak ditemukan' });

    const sets = [];
    const vals = [];
    const push = (col, val) => { vals.push(val); sets.push(`${col} = $${vals.length}`); };

    if ('title' in body) {
      const t = typeof body.title === 'string' ? body.title.trim() : '';
      if (!t || t.length > MAX_TITLE) return res.status(400).json({ success: false, message: 'title tidak valid' });
      push('title', t);
    }
    for (const [key, max] of [['time', MAX_TIME], ['description', MAX_DESC], ['location', MAX_LOCATION]]) {
      const r = optString(body, key, max);
      if (r.error) return res.status(400).json({ success: false, message: r.error });
      if (r.present) push(key, r.value);
    }
    if ('sort_order' in body) {
      const r = parseIntField(body.sort_order, { min: 0, name: 'sort_order' });
      if (r.error) return res.status(400).json({ success: false, message: r.error });
      push('sort_order', r.value);
    }
    if (!sets.length) return res.status(400).json({ success: false, message: 'Tidak ada field untuk diupdate' });
    sets.push('updated_at = NOW()');
    vals.push(activity.id);

    const { rows } = await pool.query(
      `UPDATE package_itinerary_activities SET ${sets.join(', ')}
       WHERE id = $${vals.length} RETURNING *`,
      vals
    );
    return res.json({ success: true, data: rows[0] });
  } catch (e) {
    console.error('[updateActivity] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

const deleteActivity = async (req, res) => {
  try {
    const pkg = await findPackage(req.organization.id, req.params.packageId);
    if (!pkg) return res.status(404).json({ success: false, message: 'Package tidak ditemukan' });
    const activity = await findActivity(pkg.id, req.params.activityId);
    if (!activity) return res.status(404).json({ success: false, message: 'Aktivitas tidak ditemukan' });
    await pool.query(`DELETE FROM package_itinerary_activities WHERE id = $1`, [activity.id]);
    return res.json({ success: true, message: 'Aktivitas dihapus' });
  } catch (e) {
    console.error('[deleteActivity] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

module.exports = {
  listPackages,
  createPackage,
  getPackage,
  updatePackage,
  publishPackage,
  archivePackage,
  createMedia,
  deleteMedia,
  createInclusion: inclusion.createTerm,
  deleteInclusion: inclusion.deleteTerm,
  createExclusion: exclusion.createTerm,
  deleteExclusion: exclusion.deleteTerm,
  createDay,
  updateDay,
  deleteDay,
  createActivity,
  updateActivity,
  deleteActivity,
};
