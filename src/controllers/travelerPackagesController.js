// src/controllers/travelerPackagesController.js
// Permukaan PUBLIK untuk traveler: discovery paket published + booking paket.
//
// Prinsip:
//   - Additif: tidak mengubah route organization-scoped, hotel booking, atau
//     payment lama. Tabel yang dipakai sama (travel_packages, departures,
//     package_bookings, booking_participants, booking_status_history).
//   - Hanya paket `published` dari organisasi aktif yang terlihat.
//   - Booking milik traveler diotorisasi lewat `traveler_user_id` (= req.user.id),
//     BUKAN organization id dari client. organization_id diturunkan dari departure.
//   - Reservasi kursi memakai conditional UPDATE atomik yang sama (anti-oversell).
//   - Payment intent memakai ulang logika Midtrans yang sama, tetapi diotorisasi
//     lewat kepemilikan booking (bukan membership organisasi).

const crypto = require('crypto');
const pool = require('../config/db');
const { recordAudit } = require('../services/auditLogService');
const { notifyBookingEvent } = require('../services/orgBookingNotificationService');
const { UUID_RE } = require('../middleware/organization');
const {
  createPaymentIntentScoped,
  listBookingPaymentsScoped,
} = require('./orgPaymentsController');
const {
  expireOverdueBookings,
  isBookable,
  validateParticipants,
} = require('./orgDeparturesController');

const DEFAULT_HOLD_MINUTES = Number(process.env.BOOKING_HOLD_MINUTES || 30);
const MAX_HOLD_MINUTES = 1440;

const isUuid = (v) => typeof v === 'string' && UUID_RE.test(v);

function pagination(req) {
  let limit = Number.parseInt(req.query.limit, 10);
  let offset = Number.parseInt(req.query.offset, 10);
  if (!Number.isFinite(limit)) limit = 20;
  if (!Number.isFinite(offset)) offset = 0;
  limit = Math.min(Math.max(limit, 1), 100);
  offset = Math.max(offset, 0);
  return { limit, offset };
}

function newBookingCode() {
  return `PKGT-${Date.now().toString(36).toUpperCase()}-${crypto
    .randomBytes(3)
    .toString('hex')
    .toUpperCase()}`;
}

function departurePublicView(row) {
  const unit =
    row.price_override != null ? row.price_override : row.package_base_price;
  return {
    id: row.id,
    package_id: row.package_id,
    departure_at: row.departure_at,
    return_at: row.return_at,
    capacity: row.capacity,
    seats_taken: row.seats_taken,
    seats_available: Math.max(row.capacity - row.seats_taken, 0),
    unit_price: unit,
    currency: row.currency || row.package_currency || 'IDR',
    booking_open_at: row.booking_open_at,
    booking_close_at: row.booking_close_at,
    status: row.status,
  };
}

// ─── Discovery ─────────────────────────────────────────────────────────────

const listPackages = async (req, res) => {
  const { limit, offset } = pagination(req);
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const destination =
    typeof req.query.destination === 'string'
      ? req.query.destination.trim()
      : '';

  try {
    const params = [];
    let where = `p.status = 'published' AND o.status = 'active'`;
    if (q) {
      params.push(`%${q}%`);
      where += ` AND (p.title ILIKE $${params.length} OR p.destination ILIKE $${params.length} OR p.description ILIKE $${params.length})`;
    }
    if (destination) {
      params.push(`%${destination}%`);
      where += ` AND p.destination ILIKE $${params.length}`;
    }
    params.push(limit, offset);
    const { rows } = await pool.query(
      `SELECT p.*, o.name AS organization_name, o.slug AS organization_slug,
              (SELECT m.storage_key FROM package_media m
                WHERE m.package_id = p.id
                ORDER BY m.sort_order, m.created_at LIMIT 1) AS cover_image
       FROM travel_packages p
       JOIN organizations o ON o.id = p.organization_id
       WHERE ${where}
       ORDER BY p.published_at DESC NULLS LAST, p.created_at DESC, p.id DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    return res.json({ success: true, data: rows, meta: { limit, offset } });
  } catch (e) {
    console.error('[traveler.listPackages] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

async function findPublishedPackage(packageId) {
  if (!isUuid(packageId)) return null;
  const { rows } = await pool.query(
    `SELECT p.*, o.name AS organization_name, o.slug AS organization_slug,
            o.status AS organization_status
     FROM travel_packages p
     JOIN organizations o ON o.id = p.organization_id
     WHERE p.id = $1 AND p.status = 'published' AND o.status = 'active'`,
    [packageId]
  );
  return rows[0] || null;
}

const getPackage = async (req, res) => {
  try {
    const pkg = await findPublishedPackage(req.params.packageId);
    if (!pkg) {
      return res
        .status(404)
        .json({ success: false, message: 'Paket tidak ditemukan' });
    }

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

    const dep = await pool.query(
      `SELECT d.*, p.base_price AS package_base_price, p.currency AS package_currency
       FROM departures d
       JOIN travel_packages p ON p.id = d.package_id
       WHERE d.package_id = $1
         AND d.status IN ('scheduled','open')
         AND d.departure_at > NOW()
         AND (d.booking_open_at IS NULL OR d.booking_open_at <= NOW())
         AND (d.booking_close_at IS NULL OR d.booking_close_at >= NOW())
         AND d.seats_taken < d.capacity
       ORDER BY d.departure_at ASC
       LIMIT 50`,
      [pkg.id]
    );

    return res.json({
      success: true,
      data: {
        package: pkg,
        media: media.rows,
        inclusions: inclusions.rows,
        exclusions: exclusions.rows,
        itinerary,
        departures: dep.rows.map(departurePublicView),
      },
    });
  } catch (e) {
    console.error('[traveler.getPackage] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

const listDepartures = async (req, res) => {
  const { limit, offset } = pagination(req);
  try {
    const pkg = await findPublishedPackage(req.params.packageId);
    if (!pkg) {
      return res
        .status(404)
        .json({ success: false, message: 'Paket tidak ditemukan' });
    }

    // Expiry lazy untuk organisasi pemilik paket agar kursi yang sudah
    // kedaluwarsa tidak mengurangi ketersediaan.
    await expireOverdueBookings(pkg.organization_id);

    const params = [pkg.id];
    let where = `d.package_id = $1
      AND d.status IN ('scheduled','open')
      AND d.departure_at > NOW()
      AND (d.booking_open_at IS NULL OR d.booking_open_at <= NOW())
      AND (d.booking_close_at IS NULL OR d.booking_close_at >= NOW())
      AND d.seats_taken < d.capacity`;

    if (typeof req.query.from === 'string' && req.query.from) {
      const from = new Date(req.query.from);
      if (Number.isNaN(from.getTime())) {
        return res
          .status(400)
          .json({ success: false, message: 'from tidak valid' });
      }
      params.push(from.toISOString());
      where += ` AND d.departure_at >= $${params.length}`;
    }
    if (typeof req.query.to === 'string' && req.query.to) {
      const to = new Date(req.query.to);
      if (Number.isNaN(to.getTime())) {
        return res
          .status(400)
          .json({ success: false, message: 'to tidak valid' });
      }
      params.push(to.toISOString());
      where += ` AND d.departure_at <= $${params.length}`;
    }

    params.push(limit, offset);
    const { rows } = await pool.query(
      `SELECT d.*, p.base_price AS package_base_price, p.currency AS package_currency
       FROM departures d
       JOIN travel_packages p ON p.id = d.package_id
       WHERE ${where}
       ORDER BY d.departure_at ASC, d.id ASC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    return res.json({
      success: true,
      data: rows.map(departurePublicView),
      meta: { limit, offset },
    });
  } catch (e) {
    console.error('[traveler.listDepartures] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─── Booking ───────────────────────────────────────────────────────────────

const createBooking = async (req, res) => {
  const { packageId, departureId } = req.params;
  if (!isUuid(packageId) || !isUuid(departureId)) {
    return res
      .status(404)
      .json({ success: false, message: 'Paket atau departure tidak ditemukan' });
  }

  const body = req.body || {};
  const check = validateParticipants(body.participants);
  if (check.error) {
    return res.status(400).json({ success: false, message: check.error });
  }
  const participants = check.participants;
  const count = participants.length;

  let holdMinutes = DEFAULT_HOLD_MINUTES;
  if (body.expires_in_minutes !== undefined) {
    const n = Number(body.expires_in_minutes);
    if (!Number.isInteger(n) || n < 1) {
      return res.status(400).json({
        success: false,
        message: 'expires_in_minutes harus integer >= 1',
      });
    }
    holdMinutes = Math.min(n, MAX_HOLD_MINUTES);
  }

  try {
    const lookup = await pool.query(
      `SELECT d.id, d.organization_id, p.status AS package_status
       FROM departures d
       JOIN travel_packages p ON p.id = d.package_id
       WHERE d.id = $1 AND d.package_id = $2`,
      [departureId, packageId]
    );
    if (
      !lookup.rowCount ||
      lookup.rows[0].package_status !== 'published'
    ) {
      return res
        .status(404)
        .json({ success: false, message: 'Paket atau departure tidak ditemukan' });
    }
    const organizationId = lookup.rows[0].organization_id;

    await expireOverdueBookings(organizationId);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const depRes = await client.query(
        `SELECT d.*, p.title AS package_title, p.slug AS package_slug,
                p.destination, p.duration_days, p.base_price AS package_base_price,
                p.cancellation_policy, p.currency AS package_currency,
                p.status AS package_status
         FROM departures d
         JOIN travel_packages p ON p.id = d.package_id
         WHERE d.id = $1 AND d.package_id = $2 AND d.organization_id = $3
         FOR UPDATE OF d`,
        [departureId, packageId, organizationId]
      );
      if (!depRes.rowCount || depRes.rows[0].package_status !== 'published') {
        await client.query('ROLLBACK');
        return res
          .status(404)
          .json({ success: false, message: 'Paket atau departure tidak ditemukan' });
      }
      const dep = depRes.rows[0];

      if (!isBookable(dep)) {
        await client.query('ROLLBACK');
        return res
          .status(409)
          .json({ success: false, message: 'Departure tidak sedang menerima booking' });
      }

      let customerId = null;
      try {
        const existing = await client.query(
          `SELECT id FROM customers
           WHERE organization_id = $1 AND traveler_user_id = $2
           ORDER BY created_at LIMIT 1`,
          [organizationId, req.user.id]
        );
        if (existing.rowCount) {
          customerId = existing.rows[0].id;
        } else {
          const u = await client.query(`SELECT name, email FROM users WHERE id = $1`, [req.user.id]);
          const row = u.rows[0] || {};
          const ins = await client.query(
            `INSERT INTO customers (organization_id, name, email, traveler_user_id, source, created_by)
             VALUES ($1,$2,$3,$4,'booking',$5) RETURNING id`,
            [organizationId, row.name || null, row.email || null, req.user.id, req.user.id]
          );
          customerId = ins.rows[0].id;
        }
      } catch (e) {
        console.error('[traveler.createBooking] customer link gagal:', e.message);
      }

      const reserve = await client.query(
        `UPDATE departures
         SET seats_taken = seats_taken + $1, updated_at = NOW()
         WHERE id = $2 AND organization_id = $3 AND seats_taken + $1 <= capacity
         RETURNING seats_taken, capacity`,
        [count, dep.id, organizationId]
      );
      if (!reserve.rowCount) {
        await client.query('ROLLBACK');
        return res
          .status(409)
          .json({ success: false, message: 'Kapasitas tidak mencukupi' });
      }

      const unitPrice =
        dep.price_override != null ? dep.price_override : dep.package_base_price;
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
       VALUES ($1,$2,$10,$3,$4,'pending',$5,
               ($6::numeric * $5::int), 0, 0, ($6::numeric * $5::int), $7, $8::jsonb,
               NOW() + ($9::int * INTERVAL '1 minute'), $3)
       RETURNING *`,
      [
        organizationId,
        dep.id,
        req.user.id,
        code,
        count,
        unitPrice,
        currency,
        JSON.stringify(snapshot),
        holdMinutes,
        customerId,
      ]
      );
      const booking = bookingRes.rows[0];

      const insertedParticipants = [];
      for (const p of participants) {
        const ins = await client.query(
          `INSERT INTO booking_participants
             (booking_id, full_name, email, phone, identity_number, special_requests)
           VALUES ($1,$2,$3,$4,$5,$6)
           RETURNING *`,
          [booking.id, p.full_name, p.email, p.phone, p.identity_number, p.special_requests]
        );
        insertedParticipants.push(ins.rows[0]);
      }

      await client.query(
        `INSERT INTO booking_status_history (booking_id, from_status, to_status, reason, actor_user_id)
         VALUES ($1, NULL, 'pending', 'traveler booking created', $2)`,
        [booking.id, req.user.id]
      );

      await client.query('COMMIT');

      recordAudit({
        organizationId,
        actorUserId: req.user.id,
        action: 'traveler.package_booking.created',
        resourceType: 'booking',
        resourceId: booking.id,
        metadata: {
          departure_id: booking.departure_id,
          participant_count: booking.participant_count,
          total: booking.total,
        },
        req,
      });
      try {
        notifyBookingEvent(booking.id, 'booking_created');
      } catch (e) {
        console.error('[traveler.createBooking] notify gagal:', e.message);
      }

      return res.status(201).json({
        success: true,
        data: { booking, participants: insertedParticipants },
      });
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  } catch (e) {
    console.error('[traveler.createBooking] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

async function expireForTraveler(userId) {
  const { rows } = await pool.query(
    `SELECT DISTINCT organization_id FROM package_bookings
     WHERE traveler_user_id = $1 AND status = 'pending'`,
    [userId]
  );
  for (const r of rows) {
    try {
      await expireOverdueBookings(r.organization_id);
    } catch (e) {
      console.error('[traveler.expire] gagal:', e.message);
    }
  }
}

const listMyBookings = async (req, res) => {
  const { limit, offset } = pagination(req);
  try {
    await expireForTraveler(req.user.id);
    const { rows } = await pool.query(
      `SELECT b.*, d.departure_at, d.return_at, d.package_id,
              p.title AS package_title, p.destination, p.slug AS package_slug
       FROM package_bookings b
       JOIN departures d ON d.id = b.departure_id
       JOIN travel_packages p ON p.id = d.package_id
       WHERE b.traveler_user_id = $1
       ORDER BY b.created_at DESC, b.id DESC
       LIMIT $2 OFFSET $3`,
      [req.user.id, limit, offset]
    );
    return res.json({ success: true, data: rows, meta: { limit, offset } });
  } catch (e) {
    console.error('[traveler.listMyBookings] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

const getMyBooking = async (req, res) => {
  const { bookingId } = req.params;
  if (!isUuid(bookingId)) {
    return res
      .status(404)
      .json({ success: false, message: 'Booking tidak ditemukan' });
  }
  try {
    const owner = await pool.query(
      `SELECT organization_id FROM package_bookings
       WHERE id = $1 AND traveler_user_id = $2`,
      [bookingId, req.user.id]
    );
    if (!owner.rowCount) {
      return res
        .status(404)
        .json({ success: false, message: 'Booking tidak ditemukan' });
    }
    await expireOverdueBookings(owner.rows[0].organization_id);

    const b = await pool.query(
      `SELECT b.*, d.departure_at, d.return_at, d.package_id,
              p.title AS package_title, p.destination, p.slug AS package_slug
       FROM package_bookings b
       JOIN departures d ON d.id = b.departure_id
       JOIN travel_packages p ON p.id = d.package_id
       WHERE b.id = $1 AND b.traveler_user_id = $2`,
      [bookingId, req.user.id]
    );
    if (!b.rowCount) {
      return res
        .status(404)
        .json({ success: false, message: 'Booking tidak ditemukan' });
    }

    const [participants, history, payments] = await Promise.all([
      pool.query(
        `SELECT * FROM booking_participants WHERE booking_id = $1 ORDER BY created_at, id`,
        [bookingId]
      ),
      pool.query(
        `SELECT * FROM booking_status_history WHERE booking_id = $1 ORDER BY created_at, id`,
        [bookingId]
      ),
      pool.query(
        `SELECT id, status, amount, currency, provider, provider_order_id,
                snap_token, redirect_url, expires_at, paid_at, created_at
         FROM package_payment_attempts
         WHERE booking_id = $1
         ORDER BY created_at DESC`,
        [bookingId]
      ),
    ]);

    return res.json({
      success: true,
      data: {
        booking: b.rows[0],
        participants: participants.rows,
        history: history.rows,
        payments: payments.rows,
      },
    });
  } catch (e) {
    console.error('[traveler.getMyBooking] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

const getMyBookingTrip = async (req, res) => {
  const { bookingId } = req.params;
  if (!isUuid(bookingId)) {
    return res
      .status(404)
      .json({ success: false, message: 'Booking tidak ditemukan' });
  }
  try {
    const b = await pool.query(
      `SELECT b.id, b.status, d.id AS departure_id,
              d.departure_at, d.return_at,
              p.title AS package_title, p.destination
       FROM package_bookings b
       JOIN departures d ON d.id = b.departure_id
       JOIN travel_packages p ON p.id = d.package_id
       WHERE b.id = $1 AND b.traveler_user_id = $2`,
      [bookingId, req.user.id]
    );
    if (!b.rowCount) {
      return res
        .status(404)
        .json({ success: false, message: 'Booking tidak ditemukan' });
    }
    const row = b.rows[0];

    const tripRes = await pool.query(
      `SELECT t.id, t.status, t.started_at, t.completed_at, t.cancelled_at,
              t.created_at, t.updated_at
       FROM trips t
       JOIN package_bookings b ON b.organization_id = t.organization_id
       WHERE b.id = $1 AND t.departure_id = $2
       ORDER BY CASE WHEN t.status = 'cancelled' THEN 1 ELSE 0 END, t.created_at DESC
       LIMIT 1`,
      [bookingId, row.departure_id]
    );

    return res.json({
      success: true,
      data: {
        booking_id: row.id,
        booking_status: row.status,
        departure: {
          id: row.departure_id,
          departure_at: row.departure_at,
          return_at: row.return_at,
          package_title: row.package_title,
          destination: row.destination,
        },
        trip: tripRes.rowCount ? tripRes.rows[0] : null,
      },
    });
  } catch (e) {
    console.error('[traveler.getMyBookingTrip] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

const cancelMyBooking = async (req, res) => {
  const { bookingId } = req.params;
  if (!isUuid(bookingId)) {
    return res
      .status(404)
      .json({ success: false, message: 'Booking tidak ditemukan' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const found = await client.query(
      `SELECT * FROM package_bookings
       WHERE id = $1 AND traveler_user_id = $2
       FOR UPDATE`,
      [bookingId, req.user.id]
    );
    if (!found.rowCount) {
      await client.query('ROLLBACK');
      return res
        .status(404)
        .json({ success: false, message: 'Booking tidak ditemukan' });
    }
    const booking = found.rows[0];

    // Fase ini: traveler hanya boleh membatalkan booking yang masih pending.
    if (booking.status !== 'pending') {
      await client.query('ROLLBACK');
      return res.status(409).json({
        success: false,
        message: `Booking berstatus '${booking.status}' tidak bisa dibatalkan`,
      });
    }

    const upd = await client.query(
      `UPDATE package_bookings
       SET status = 'cancelled', updated_at = NOW()
       WHERE id = $1 AND status = 'pending'
       RETURNING *`,
      [booking.id]
    );
    if (!upd.rowCount) {
      await client.query('ROLLBACK');
      return res
        .status(409)
        .json({ success: false, message: 'Booking tidak bisa dibatalkan' });
    }

    await client.query(
      `UPDATE departures
       SET seats_taken = GREATEST(seats_taken - $1, 0), updated_at = NOW()
       WHERE id = $2`,
      [booking.participant_count, booking.departure_id]
    );
    await client.query(
      `INSERT INTO booking_status_history (booking_id, from_status, to_status, reason, actor_user_id)
       VALUES ($1, 'pending', 'cancelled', $2, $3)`,
      [booking.id, req.body?.reason || 'cancelled by traveler', req.user.id]
    );

    await client.query('COMMIT');

    recordAudit({
      organizationId: booking.organization_id,
      actorUserId: req.user.id,
      action: 'traveler.package_booking.cancelled',
      resourceType: 'booking',
      resourceId: booking.id,
      metadata: { status: 'cancelled' },
      req,
    });
    try {
      notifyBookingEvent(booking.id, 'booking_cancelled', {
        reason: req.body?.reason || null,
      });
    } catch (e) {
      console.error('[traveler.cancelMyBooking] notify gagal:', e.message);
    }

    return res.json({
      success: true,
      message: 'Booking dibatalkan',
      data: upd.rows[0],
    });
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('[traveler.cancelMyBooking] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  } finally {
    client.release();
  }
};

// ─── Payment (ownership by traveler_user_id) ───────────────────────────────

const createMyPaymentIntent = (req, res) =>
  createPaymentIntentScoped(req, res, {
    bookingId: req.params.bookingId,
    travelerUserId: req.user.id,
  });

const listMyPayments = (req, res) =>
  listBookingPaymentsScoped(req, res, {
    bookingId: req.params.bookingId,
    travelerUserId: req.user.id,
  });

module.exports = {
  listPackages,
  getPackage,
  listDepartures,
  createBooking,
  listMyBookings,
  getMyBooking,
  getMyBookingTrip,
  cancelMyBooking,
  createMyPaymentIntent,
  listMyPayments,
};
