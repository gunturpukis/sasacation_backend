// src/controllers/orgDeparturesController.js
// Fase 3A — Departures + Package Booking (TANPA payment).
//
// Reservasi kursi atomik memakai counter `seats_taken` + conditional UPDATE
// sehingga dua request paralel tidak bisa oversell kursi terakhir. Pelepasan
// kursi (cancel/expiry) dijaga transisi status di dalam transaksi, sehingga
// terjadi tepat sekali. Expiry dijalankan lazily sebelum operasi baca/tulis
// terkait booking; scheduler eksternal dapat memanggil helper yang sama.

const crypto = require('crypto');
const pool = require('../config/db');
const { recordAudit } = require('../services/auditLogService');
const { notifyBookingEvent } = require('../services/orgBookingNotificationService');
const { UUID_RE } = require('../middleware/organization');

const MAX_NAME = 200;
const MAX_EMAIL = 255;
const MAX_PHONE = 40;
const MAX_IDENTITY = 80;
const MAX_REQUESTS = 1000;
const MAX_POLICY = 2000;
const DEPARTURE_STATUSES = ['scheduled', 'open', 'closed', 'cancelled', 'completed'];
const BOOKING_STATUSES = ['pending', 'confirmed', 'cancelled', 'expired', 'completed'];
const DEFAULT_HOLD_MINUTES = Number(process.env.BOOKING_HOLD_MINUTES || 30);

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

function parseTimestamp(v) {
  if (v === null) return { ok: true, value: null };
  if (typeof v !== 'string' && typeof v !== 'number') return { ok: false };
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return { ok: false };
  return { ok: true, value: d.toISOString() };
}

function parseIntField(v, { min = 0, name }) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min) return { error: `${name} harus integer >= ${min}` };
  return { value: n };
}

function parsePrice(v) {
  if (v === null || v === undefined || v === '') return { value: null };
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return { error: 'harga harus angka >= 0' };
  if (n > 999999999999.99) return { error: 'harga terlalu besar' };
  return { value: n.toFixed(2) };
}

function currencyValue(v) {
  if (v === undefined) return { present: false };
  if (typeof v !== 'string') return { present: true, error: 'currency harus string' };
  const c = v.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(c)) return { present: true, error: 'currency harus 3 huruf (ISO 4217)' };
  return { present: true, value: c };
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

function newBookingCode() {
  return `PKG-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}

// Melepaskan kursi untuk booking pending yang sudah lewat expires_at, tepat
// sekali (dijaga status transition + row lock). Dipanggil lazily.
async function expireOverdueBookings(orgId) {
  const client = await pool.connect();
  const expiredBookingIds = [];
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT id, departure_id, participant_count
       FROM package_bookings
       WHERE organization_id = $1
         AND status = 'pending'
         AND expires_at IS NOT NULL
         AND expires_at < NOW()
       FOR UPDATE SKIP LOCKED`,
      [orgId]
    );
    for (const b of rows) {
      const upd = await client.query(
        `UPDATE package_bookings
         SET status = 'expired', updated_at = NOW()
         WHERE id = $1 AND status = 'pending'
         RETURNING id`,
        [b.id]
      );
      if (!upd.rowCount) continue;
      await client.query(
        `UPDATE departures
         SET seats_taken = GREATEST(seats_taken - $1, 0), updated_at = NOW()
         WHERE id = $2`,
        [b.participant_count, b.departure_id]
      );
      await client.query(
        `INSERT INTO booking_status_history (booking_id, from_status, to_status, reason)
         VALUES ($1, 'pending', 'expired', 'reservation expired')`,
        [b.id]
      );
      expiredBookingIds.push(b.id);
    }
    await client.query('COMMIT');

    // Setelah commit: notifikasi tidak boleh menunjuk state yang rollback.
    for (const bookingId of expiredBookingIds) {
      notifyBookingEvent(bookingId, 'booking_expired');
    }
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('[expireOverdueBookings] gagal:', e.message);
    throw e;
  } finally {
    client.release();
  }
}

async function findDeparture(orgId, departureId) {
  if (!isUuid(departureId)) return null;
  const { rows } = await pool.query(
    `SELECT d.*, p.title AS package_title, p.slug AS package_slug,
            p.destination, p.duration_days, p.base_price AS package_base_price,
            p.currency AS package_currency, p.cancellation_policy, p.status AS package_status
     FROM departures d
     JOIN travel_packages p ON p.id = d.package_id
     WHERE d.id = $1 AND d.organization_id = $2`,
    [departureId, orgId]
  );
  return rows[0] || null;
}

function departureView(row) {
  const unit = row.price_override != null ? row.price_override : row.package_base_price;
  return {
    ...row,
    unit_price: unit,
    seats_available: Math.max(row.capacity - row.seats_taken, 0),
  };
}

function isBookable(row, now = new Date()) {
  if (!['scheduled', 'open'].includes(row.status)) return false;
  if (new Date(row.departure_at).getTime() <= now.getTime()) return false;
  if (row.booking_open_at && now < new Date(row.booking_open_at)) return false;
  if (row.booking_close_at && now > new Date(row.booking_close_at)) return false;
  if (row.seats_taken >= row.capacity) return false;
  return true;
}

// ─── Departures ────────────────────────────────────────────────────────────

const listDepartures = async (req, res) => {
  const { limit, offset } = pagination(req);
  const status = typeof req.query.status === 'string' ? req.query.status : null;
  if (status && !DEPARTURE_STATUSES.includes(status)) {
    return res.status(400).json({ success: false, message: 'status departure tidak valid' });
  }
  const packageId = typeof req.query.package_id === 'string' ? req.query.package_id : null;
  if (packageId && !isUuid(packageId)) {
    return res.status(400).json({ success: false, message: 'package_id harus UUID' });
  }
  try {
    await expireOverdueBookings(req.organization.id);
    const params = [req.organization.id];
    let where = 'd.organization_id = $1';
    if (status) {
      params.push(status);
      where += ` AND d.status = $${params.length}`;
    }
    if (packageId) {
      params.push(packageId);
      where += ` AND d.package_id = $${params.length}`;
    }
    params.push(limit, offset);
    const { rows } = await pool.query(
      `SELECT d.*, p.title AS package_title, p.destination,
              p.base_price AS package_base_price,
              COALESCE(d.price_override, p.base_price) AS unit_price,
              GREATEST(d.capacity - d.seats_taken, 0) AS seats_available
       FROM departures d
       JOIN travel_packages p ON p.id = d.package_id
       WHERE ${where}
       ORDER BY d.departure_at ASC, d.id ASC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    return res.json({ success: true, data: rows, meta: { limit, offset } });
  } catch (e) {
    console.error('[listDepartures] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

const createDeparture = async (req, res) => {
  const body = req.body || {};
  if (!isUuid(body.package_id)) {
    return res.status(400).json({ success: false, message: 'package_id wajib UUID' });
  }

  const depAt = parseTimestamp(body.departure_at);
  if (body.departure_at === undefined || !depAt.ok) {
    return res.status(400).json({ success: false, message: 'departure_at wajib berupa tanggal valid' });
  }

  let returnAt = null;
  if (body.return_at !== undefined && body.return_at !== null) {
    const r = parseTimestamp(body.return_at);
    if (!r.ok) return res.status(400).json({ success: false, message: 'return_at tidak valid' });
    returnAt = r.value;
    if (new Date(returnAt) <= new Date(depAt.value)) {
      return res.status(400).json({ success: false, message: 'return_at harus setelah departure_at' });
    }
  }

  const capacity = parseIntField(body.capacity, { min: 1, name: 'capacity' });
  if (capacity.error) return res.status(400).json({ success: false, message: capacity.error });

  const price = parsePrice(body.price_override);
  if (price.error) return res.status(400).json({ success: false, message: price.error });
  const currency = currencyValue(body.currency);
  if (currency.error) return res.status(400).json({ success: false, message: currency.error });

  let openAt = null;
  let closeAt = null;
  for (const [key, setter] of [['booking_open_at', (v) => { openAt = v; }], ['booking_close_at', (v) => { closeAt = v; }]]) {
    if (body[key] !== undefined && body[key] !== null) {
      const r = parseTimestamp(body[key]);
      if (!r.ok) return res.status(400).json({ success: false, message: `${key} tidak valid` });
      setter(r.value);
    }
  }
  if (openAt && closeAt && new Date(closeAt) <= new Date(openAt)) {
    return res.status(400).json({ success: false, message: 'booking_close_at harus setelah booking_open_at' });
  }

  const status = body.status === undefined ? 'scheduled' : body.status;
  if (!DEPARTURE_STATUSES.includes(status)) {
    return res.status(400).json({ success: false, message: 'status departure tidak valid' });
  }

  try {
    const pkg = await pool.query(
      `SELECT id FROM travel_packages WHERE id = $1 AND organization_id = $2`,
      [body.package_id, req.organization.id]
    );
    if (!pkg.rowCount) {
      return res.status(400).json({ success: false, message: 'package_id tidak ditemukan di organisasi ini' });
    }

    const { rows } = await pool.query(
      `INSERT INTO departures
         (organization_id, package_id, departure_at, return_at, capacity,
          price_override, currency, booking_open_at, booking_close_at, status, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       RETURNING *`,
      [
        req.organization.id,
        body.package_id,
        depAt.value,
        returnAt,
        capacity.value,
        price.value,
        currency.value ?? 'IDR',
        openAt,
        closeAt,
        status,
        req.user.id,
      ]
    );
    await recordAudit({
      organizationId: req.organization.id,
      actorUserId: req.user.id,
      action: 'departures.departure.created',
      resourceType: 'departure',
      resourceId: rows[0].id,
      metadata: { package_id: rows[0].package_id, departure_at: rows[0].departure_at, capacity: rows[0].capacity },
      req,
    });
    return res.status(201).json({
      success: true,
      data: { ...rows[0], unit_price: rows[0].price_override, seats_available: rows[0].capacity },
    });
  } catch (e) {
    console.error('[createDeparture] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

const getDeparture = async (req, res) => {
  try {
    await expireOverdueBookings(req.organization.id);
    const row = await findDeparture(req.organization.id, req.params.departureId);
    if (!row) return res.status(404).json({ success: false, message: 'Departure tidak ditemukan' });
    return res.json({ success: true, data: departureView(row) });
  } catch (e) {
    console.error('[getDeparture] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

const updateDeparture = async (req, res) => {
  const body = req.body || {};
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (!isUuid(req.params.departureId)) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Departure tidak ditemukan' });
    }
    const found = await client.query(
      `SELECT * FROM departures WHERE id = $1 AND organization_id = $2 FOR UPDATE`,
      [req.params.departureId, req.organization.id]
    );
    if (!found.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Departure tidak ditemukan' });
    }
    const dep = found.rows[0];

    const sets = [];
    const vals = [];
    const push = (col, val) => { vals.push(val); sets.push(`${col} = $${vals.length}`); };

    let nextDep = dep.departure_at;
    let nextReturn = dep.return_at;
    let nextOpen = dep.booking_open_at;
    let nextClose = dep.booking_close_at;

    if ('departure_at' in body) {
      const r = parseTimestamp(body.departure_at);
      if (!r.ok || !r.value) {
        await client.query('ROLLBACK');
        return res.status(400).json({ success: false, message: 'departure_at tidak valid' });
      }
      nextDep = r.value;
      push('departure_at', r.value);
    }
    if ('return_at' in body) {
      const r = parseTimestamp(body.return_at);
      if (!r.ok) {
        await client.query('ROLLBACK');
        return res.status(400).json({ success: false, message: 'return_at tidak valid' });
      }
      nextReturn = r.value;
      push('return_at', r.value);
    }
    if ('booking_open_at' in body) {
      const r = parseTimestamp(body.booking_open_at);
      if (!r.ok) {
        await client.query('ROLLBACK');
        return res.status(400).json({ success: false, message: 'booking_open_at tidak valid' });
      }
      nextOpen = r.value;
      push('booking_open_at', r.value);
    }
    if ('booking_close_at' in body) {
      const r = parseTimestamp(body.booking_close_at);
      if (!r.ok) {
        await client.query('ROLLBACK');
        return res.status(400).json({ success: false, message: 'booking_close_at tidak valid' });
      }
      nextClose = r.value;
      push('booking_close_at', r.value);
    }

    if (nextReturn && new Date(nextReturn) <= new Date(nextDep)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: 'return_at harus setelah departure_at' });
    }
    if (nextOpen && nextClose && new Date(nextClose) <= new Date(nextOpen)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: 'booking_close_at harus setelah booking_open_at' });
    }

    if ('capacity' in body) {
      const r = parseIntField(body.capacity, { min: 1, name: 'capacity' });
      if (r.error) {
        await client.query('ROLLBACK');
        return res.status(400).json({ success: false, message: r.error });
      }
      if (r.value < dep.seats_taken) {
        await client.query('ROLLBACK');
        return res.status(409).json({ success: false, message: `capacity tidak boleh < kursi terisi (${dep.seats_taken})` });
      }
      push('capacity', r.value);
    }
    if ('price_override' in body) {
      const r = parsePrice(body.price_override);
      if (r.error) {
        await client.query('ROLLBACK');
        return res.status(400).json({ success: false, message: r.error });
      }
      push('price_override', r.value);
    }
    if ('currency' in body) {
      const r = currencyValue(body.currency);
      if (r.error) {
        await client.query('ROLLBACK');
        return res.status(400).json({ success: false, message: r.error });
      }
      push('currency', r.value);
    }
    if ('status' in body) {
      if (!DEPARTURE_STATUSES.includes(body.status)) {
        await client.query('ROLLBACK');
        return res.status(400).json({ success: false, message: 'status departure tidak valid' });
      }
      push('status', body.status);
    }

    if (!sets.length) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: 'Tidak ada field untuk diupdate' });
    }
    sets.push('updated_at = NOW()');
    vals.push(dep.id);

    const { rows } = await client.query(
      `UPDATE departures SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING *`,
      vals
    );
    await client.query('COMMIT');
    await recordAudit({
      organizationId: req.organization.id,
      actorUserId: req.user.id,
      action: 'departures.departure.updated',
      resourceType: 'departure',
      resourceId: rows[0].id,
      metadata: { fields: Object.keys(req.body || {}) },
      req,
    });
    return res.json({ success: true, data: rows[0] });
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('[updateDeparture] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  } finally {
    client.release();
  }
};

const getAvailability = async (req, res) => {
  try {
    await expireOverdueBookings(req.organization.id);
    const row = await findDeparture(req.organization.id, req.params.departureId);
    if (!row) return res.status(404).json({ success: false, message: 'Departure tidak ditemukan' });
    return res.json({
      success: true,
      data: {
        departure_id: row.id,
        capacity: row.capacity,
        seats_taken: row.seats_taken,
        seats_available: Math.max(row.capacity - row.seats_taken, 0),
        bookable: isBookable(row),
        departure_at: row.departure_at,
        unit_price: row.price_override != null ? row.price_override : row.package_base_price,
        currency: row.currency,
      },
    });
  } catch (e) {
    console.error('[getAvailability] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─── Package bookings ──────────────────────────────────────────────────────

function validateParticipants(raw) {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { error: 'participants wajib diisi (minimal 1)' };
  }
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const p = raw[i] || {};
    const fullName = typeof p.full_name === 'string' ? p.full_name.trim() : '';
    if (!fullName || fullName.length > MAX_NAME) {
      return { error: `participants[${i}].full_name wajib diisi (maks ${MAX_NAME})` };
    }
    const fields = {
      email: optString(p, 'email', MAX_EMAIL),
      phone: optString(p, 'phone', MAX_PHONE),
      identity_number: optString(p, 'identity_number', MAX_IDENTITY),
      special_requests: optString(p, 'special_requests', MAX_REQUESTS),
    };
    for (const [k, r] of Object.entries(fields)) {
      if (r.error) return { error: `participants[${i}].${k}: ${r.error}` };
    }
    out.push({
      full_name: fullName,
      email: fields.email.value ?? null,
      phone: fields.phone.value ?? null,
      identity_number: fields.identity_number.value ?? null,
      special_requests: fields.special_requests.value ?? null,
    });
  }
  return { participants: out };
}

const createBooking = async (req, res) => {
  const body = req.body || {};
  const check = validateParticipants(body.participants);
  if (check.error) return res.status(400).json({ success: false, message: check.error });
  const participants = check.participants;
  const count = participants.length;

  let holdMinutes = DEFAULT_HOLD_MINUTES;
  if (body.expires_in_minutes !== undefined) {
    const r = parseIntField(body.expires_in_minutes, { min: 1, name: 'expires_in_minutes' });
    if (r.error) return res.status(400).json({ success: false, message: r.error });
    holdMinutes = Math.min(r.value, 1440);
  }

  if (body.customer_id !== undefined && body.customer_id !== null && !isUuid(body.customer_id)) {
    return res.status(400).json({ success: false, message: 'customer_id harus UUID' });
  }
  if (body.traveler_user_id !== undefined && body.traveler_user_id !== null && !isUuid(body.traveler_user_id)) {
    return res.status(400).json({ success: false, message: 'traveler_user_id harus UUID' });
  }

  try {
    await expireOverdueBookings(req.organization.id);
  } catch {
    return res.status(500).json({ success: false, message: 'Server error' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const depRes = await client.query(
      `SELECT d.*, p.title AS package_title, p.slug AS package_slug,
              p.destination, p.duration_days, p.base_price AS package_base_price,
              p.cancellation_policy, p.currency AS package_currency
       FROM departures d
       JOIN travel_packages p ON p.id = d.package_id
       WHERE d.id = $1 AND d.organization_id = $2`,
      [req.params.departureId, req.organization.id]
    );
    if (!depRes.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Departure tidak ditemukan' });
    }
    const dep = depRes.rows[0];

    if (!isBookable(dep)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: 'Departure tidak sedang menerima booking' });
    }

    if (body.customer_id) {
      const c = await client.query(
        `SELECT id FROM customers WHERE id = $1 AND organization_id = $2`,
        [body.customer_id, req.organization.id]
      );
      if (!c.rowCount) {
        await client.query('ROLLBACK');
        return res.status(400).json({ success: false, message: 'customer_id tidak ditemukan di organisasi ini' });
      }
    }

    if (body.traveler_user_id) {
      const t = await client.query(`SELECT id FROM users WHERE id = $1`, [body.traveler_user_id]);
      if (!t.rowCount) {
        await client.query('ROLLBACK');
        return res.status(400).json({ success: false, message: 'traveler_user_id tidak ditemukan' });
      }
    }

    const reserve = await client.query(
      `UPDATE departures
       SET seats_taken = seats_taken + $1, updated_at = NOW()
       WHERE id = $2 AND organization_id = $3 AND seats_taken + $1 <= capacity
       RETURNING seats_taken, capacity`,
      [count, dep.id, req.organization.id]
    );
    if (!reserve.rowCount) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: 'Kapasitas tidak mencukupi' });
    }

    const unitPrice = dep.price_override != null ? dep.price_override : dep.package_base_price;
    const currency = dep.currency || dep.package_currency || 'IDR';
    const snapshot = {
      package: {
        id: dep.package_id,
        title: dep.package_title,
        slug: dep.package_slug,
        destination: dep.destination,
        duration_days: dep.duration_days,
        base_price: dep.package_base_price,
        cancellation_policy: dep.cancellation_policy,
      },
      departure: {
        id: dep.id,
        departure_at: dep.departure_at,
        return_at: dep.return_at,
        capacity: dep.capacity,
        price_override: dep.price_override,
        currency,
      },
      unit_price: unitPrice,
      participant_count: count,
      captured_at: new Date().toISOString(),
    };

    const code = newBookingCode();
    const bookingRes = await client.query(
      `INSERT INTO package_bookings
         (organization_id, departure_id, customer_id, traveler_user_id, booking_code, status,
          participant_count, subtotal, discount, tax, total, currency, package_snapshot,
          expires_at, created_by)
       VALUES ($1,$2,$3,$4,$5,'pending',$6,
               ($7::numeric * $6::int), 0, 0, ($7::numeric * $6::int), $8, $9::jsonb,
               NOW() + ($10::int * INTERVAL '1 minute'), $11)
       RETURNING *`,
      [
        req.organization.id,
        dep.id,
        body.customer_id ?? null,
        body.traveler_user_id ?? null,
        code,
        count,
        unitPrice,
        currency,
        JSON.stringify(snapshot),
        holdMinutes,
        req.user.id,
      ]
    );
    const booking = bookingRes.rows[0];

    for (const p of participants) {
      await client.query(
        `INSERT INTO booking_participants
           (booking_id, full_name, email, phone, identity_number, special_requests)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [booking.id, p.full_name, p.email, p.phone, p.identity_number, p.special_requests]
      );
    }

    await client.query(
      `INSERT INTO booking_status_history (booking_id, from_status, to_status, reason, actor_user_id)
       VALUES ($1, NULL, 'pending', 'booking created', $2)`,
      [booking.id, req.user.id]
    );

    await client.query('COMMIT');
    await recordAudit({
      organizationId: req.organization.id,
      actorUserId: req.user.id,
      action: 'departures.booking.created',
      resourceType: 'booking',
      resourceId: booking.id,
      metadata: {
        departure_id: booking.departure_id,
        participant_count: booking.participant_count,
        total: booking.total,
      },
      req,
    });
    notifyBookingEvent(booking.id, 'booking_created');
    return res.status(201).json({ success: true, data: { booking, participants } });
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('[createBooking] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  } finally {
    client.release();
  }
};

const listBookings = async (req, res) => {
  const { limit, offset } = pagination(req);
  const status = typeof req.query.status === 'string' ? req.query.status : null;
  if (status && !BOOKING_STATUSES.includes(status)) {
    return res.status(400).json({ success: false, message: 'status booking tidak valid' });
  }
  const departureId = typeof req.query.departure_id === 'string' ? req.query.departure_id : null;
  if (departureId && !isUuid(departureId)) {
    return res.status(400).json({ success: false, message: 'departure_id harus UUID' });
  }
  try {
    await expireOverdueBookings(req.organization.id);
    const params = [req.organization.id];
    let where = 'b.organization_id = $1';
    if (status) {
      params.push(status);
      where += ` AND b.status = $${params.length}`;
    }
    if (departureId) {
      params.push(departureId);
      where += ` AND b.departure_id = $${params.length}`;
    }
    params.push(limit, offset);
    const { rows } = await pool.query(
      `SELECT b.*, d.departure_at, d.package_id, c.name AS customer_name
       FROM package_bookings b
       JOIN departures d ON d.id = b.departure_id
       LEFT JOIN customers c ON c.id = b.customer_id
       WHERE ${where}
       ORDER BY b.created_at DESC, b.id DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    return res.json({ success: true, data: rows, meta: { limit, offset } });
  } catch (e) {
    console.error('[listBookings] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

const getBooking = async (req, res) => {
  try {
    await expireOverdueBookings(req.organization.id);
    if (!isUuid(req.params.bookingId)) {
      return res.status(404).json({ success: false, message: 'Booking tidak ditemukan' });
    }
    const b = await pool.query(
      `SELECT b.*, d.departure_at, d.return_at, d.package_id, c.name AS customer_name
       FROM package_bookings b
       JOIN departures d ON d.id = b.departure_id
       LEFT JOIN customers c ON c.id = b.customer_id
       WHERE b.id = $1 AND b.organization_id = $2`,
      [req.params.bookingId, req.organization.id]
    );
    if (!b.rowCount) return res.status(404).json({ success: false, message: 'Booking tidak ditemukan' });

    const [participants, history] = await Promise.all([
      pool.query(
        `SELECT * FROM booking_participants WHERE booking_id = $1 ORDER BY created_at, id`,
        [req.params.bookingId]
      ),
      pool.query(
        `SELECT h.*, u.name AS actor_name
         FROM booking_status_history h
         LEFT JOIN users u ON u.id = h.actor_user_id
         WHERE h.booking_id = $1
         ORDER BY h.created_at, h.id`,
        [req.params.bookingId]
      ),
    ]);

    return res.json({
      success: true,
      data: { booking: b.rows[0], participants: participants.rows, history: history.rows },
    });
  } catch (e) {
    console.error('[getBooking] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

const confirmBooking = async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (!isUuid(req.params.bookingId)) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Booking tidak ditemukan' });
    }
    const found = await client.query(
      `SELECT * FROM package_bookings WHERE id = $1 AND organization_id = $2 FOR UPDATE`,
      [req.params.bookingId, req.organization.id]
    );
    if (!found.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Booking tidak ditemukan' });
    }
    const booking = found.rows[0];

    if (booking.status === 'confirmed') {
      await client.query('COMMIT');
      return res.json({ success: true, message: 'Booking sudah confirmed', data: booking });
    }
    if (booking.status !== 'pending') {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: `Booking berstatus '${booking.status}' tidak bisa dikonfirmasi` });
    }

    const { rows } = await client.query(
      `UPDATE package_bookings SET status = 'confirmed', updated_at = NOW()
       WHERE id = $1 RETURNING *`,
      [booking.id]
    );
    await client.query(
      `INSERT INTO booking_status_history (booking_id, from_status, to_status, reason, actor_user_id)
       VALUES ($1, 'pending', 'confirmed', 'manual confirmation', $2)`,
      [booking.id, req.user.id]
    );
    await client.query('COMMIT');
    await recordAudit({
      organizationId: req.organization.id,
      actorUserId: req.user.id,
      action: 'departures.booking.confirmed',
      resourceType: 'booking',
      resourceId: rows[0].id,
      metadata: { status: rows[0].status },
      req,
    });
    notifyBookingEvent(rows[0].id, 'booking_confirmed');
    return res.json({ success: true, message: 'Booking dikonfirmasi', data: rows[0] });
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('[confirmBooking] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  } finally {
    client.release();
  }
};

const cancelBooking = async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (!isUuid(req.params.bookingId)) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Booking tidak ditemukan' });
    }
    const found = await client.query(
      `SELECT * FROM package_bookings WHERE id = $1 AND organization_id = $2 FOR UPDATE`,
      [req.params.bookingId, req.organization.id]
    );
    if (!found.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Booking tidak ditemukan' });
    }
    const booking = found.rows[0];

    if (!['pending', 'confirmed'].includes(booking.status)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: `Booking berstatus '${booking.status}' tidak bisa dibatalkan` });
    }

    const { rows } = await client.query(
      `UPDATE package_bookings SET status = 'cancelled', updated_at = NOW()
       WHERE id = $1 AND status IN ('pending','confirmed') RETURNING *`,
      [booking.id]
    );
    if (!rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: 'Booking tidak bisa dibatalkan' });
    }

    // Lepas kursi tepat sekali (status transition di atas sudah mengunci baris).
    await client.query(
      `UPDATE departures
       SET seats_taken = GREATEST(seats_taken - $1, 0), updated_at = NOW()
       WHERE id = $2`,
      [booking.participant_count, booking.departure_id]
    );
    await client.query(
      `INSERT INTO booking_status_history (booking_id, from_status, to_status, reason, actor_user_id)
       VALUES ($1, $2, 'cancelled', $3, $4)`,
      [booking.id, booking.status, req.body?.reason || 'cancelled', req.user.id]
    );

    await client.query('COMMIT');
    await recordAudit({
      organizationId: req.organization.id,
      actorUserId: req.user.id,
      action: 'departures.booking.cancelled',
      resourceType: 'booking',
      resourceId: rows[0].id,
      metadata: { status: rows[0].status, reason: req.body?.reason || null },
      req,
    });
    notifyBookingEvent(rows[0].id, 'booking_cancelled', { reason: req.body?.reason || null });
    return res.json({ success: true, message: 'Booking dibatalkan', data: rows[0] });
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('[cancelBooking] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  } finally {
    client.release();
  }
};

module.exports = {
  listDepartures,
  createDeparture,
  getDeparture,
  updateDeparture,
  getAvailability,
  createBooking,
  listBookings,
  getBooking,
  confirmBooking,
  cancelBooking,
  expireOverdueBookings,
  // Dipakai ulang oleh travelerPackagesController agar aturan validasi dan
  // kelayakan booking tidak terduplikasi/berbeda.
  isBookable,
  validateParticipants,
};
