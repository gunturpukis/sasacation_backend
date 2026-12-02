// src/controllers/orgPaymentsController.js
// Fase 3B — Payment untuk Package Booking via Midtrans Snap.
//
// Alur:
//   1. staff membuat payment intent untuk booking `pending` (Snap token/redirect),
//   2. Midtrans mengirim webhook server-to-server ke endpoint publik,
//   3. webhook diverifikasi signature-nya, didedupe, lalu menggerakkan status
//      booking secara idempoten (pending -> confirmed / cancelled / expired).
//
// Batasan Fase 3B: TIDAK ada settlement/payout, refund otomatis, atau pajak.
// Event refund hanya dicatat sebagai status attempt, booking tidak diubah.

const crypto = require('crypto');
const pool = require('../config/db');
const { recordAudit } = require('../services/auditLogService');
const { UUID_RE } = require('../middleware/organization');
const { expireOverdueBookings } = require('./orgDeparturesController');
const { notifyBookingEvent } = require('../services/orgBookingNotificationService');
const packagePaymentService = require('../services/packagePaymentService');

const PROVIDER = 'midtrans';
const SUCCESS_STATUSES = ['settlement', 'capture'];
const FAILURE_STATUSES = ['deny', 'cancel', 'expire', 'failure'];
const REFUND_STATUSES = ['refund', 'partial_refund'];
const SNAP_HOLD_MINUTES = 15;
const MAX_ORDER_ID = 50;

const isUuid = (v) => typeof v === 'string' && UUID_RE.test(v);

function normalizeAmount(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 100);
}

function mapMidtransToAttempt(transactionStatus, fraudStatus) {
  switch (transactionStatus) {
    case 'settlement':
      return 'settlement';
    case 'capture':
      return fraudStatus === 'accept' ? 'capture' : 'pending';
    case 'pending':
      return 'pending';
    case 'deny':
    case 'cancel':
    case 'expire':
    case 'failure':
    case 'refund':
    case 'partial_refund':
      return transactionStatus;
    default:
      return null;
  }
}

function eventKey({ orderId, statusCode, grossAmount, signatureKey, transactionStatus, fraudStatus }) {
  // Midtrans signature TIDAK memuat transaction_status, sehingga settlement dan
  // refund untuk order yang sama bisa punya signature identik. event_key wajib
  // menyertakan status (dan fraud_status) supaya event berbeda tidak dianggap
  // duplikat, sementara retry payload yang benar-benar sama tetap terdedupe.
  return crypto
    .createHash('sha256')
    .update(`${orderId}|${statusCode}|${grossAmount}|${signatureKey}|${transactionStatus}|${fraudStatus || ''}`)
    .digest('hex');
}

function buildOrderId(bookingCode) {
  const suffix = crypto.randomBytes(2).toString('hex').toUpperCase();
  return `PKGPAY-${bookingCode}-${suffix}`.slice(0, MAX_ORDER_ID);
}

function attemptView(a) {
  return {
    id: a.id,
    booking_id: a.booking_id,
    provider: a.provider,
    provider_order_id: a.provider_order_id,
    status: a.status,
    amount: a.amount,
    currency: a.currency,
    snap_token: a.snap_token,
    redirect_url: a.redirect_url,
    expires_at: a.expires_at,
    paid_at: a.paid_at,
    commission_amount: a.commission_amount,
    net_amount: a.net_amount,
    payout_status: a.payout_status,
    created_at: a.created_at,
    updated_at: a.updated_at,
  };
}

async function resolveCustomer(client, organizationId, booking) {
  let customer = { name: 'Guest', email: null };
  if (booking.traveler_user_id) {
    const u = await client.query(`SELECT name, email FROM users WHERE id = $1`, [booking.traveler_user_id]);
    if (u.rowCount) {
      customer = { id: booking.traveler_user_id, name: u.rows[0].name || 'Guest', email: u.rows[0].email || null };
    }
  }
  if (!customer.email && booking.customer_id) {
    const c = await client.query(
      `SELECT name, email, phone FROM customers WHERE id = $1 AND organization_id = $2`,
      [booking.customer_id, organizationId]
    );
    if (c.rowCount) {
      customer = { id: booking.customer_id, name: c.rows[0].name || 'Guest', email: c.rows[0].email || null };
    }
  }
  return customer;
}

// ─── Payment intent (organization- or traveler-scoped) ─────────────────────

/**
 * Membuat intent pembayaran untuk booking.
 *
 * `organizationId` (staff) atau `travelerUserId` (pemilik booking) menentukan
 * scope otorisasi. Booking selalu dikunci dengan filter kepemilikan tersebut;
 * nilai kepemilikan dari client tidak pernah dipercaya.
 */
async function createPaymentIntentScoped(
  req,
  res,
  { bookingId, organizationId, travelerUserId }
) {
  if (!isUuid(bookingId)) {
    return res.status(404).json({ success: false, message: 'Booking tidak ditemukan' });
  }

  let scopeOrganizationId = organizationId;
  if (!scopeOrganizationId) {
    if (!travelerUserId) {
      return res.status(404).json({ success: false, message: 'Booking tidak ditemukan' });
    }
    const owner = await pool.query(
      `SELECT organization_id FROM package_bookings
       WHERE id = $1 AND traveler_user_id = $2`,
      [bookingId, travelerUserId]
    );
    if (!owner.rowCount) {
      return res.status(404).json({ success: false, message: 'Booking tidak ditemukan' });
    }
    scopeOrganizationId = owner.rows[0].organization_id;
  }

  try {
    await expireOverdueBookings(scopeOrganizationId);
  } catch {
    return res.status(500).json({ success: false, message: 'Server error' });
  }

  const ownerColumn = organizationId ? 'organization_id' : 'traveler_user_id';
  const ownerValue = organizationId || travelerUserId;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const bRes = await client.query(
      `SELECT * FROM package_bookings
       WHERE id = $1 AND ${ownerColumn} = $2
       FOR UPDATE`,
      [bookingId, ownerValue]
    );
    if (!bRes.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Booking tidak ditemukan' });
    }
    const booking = bRes.rows[0];
    const bookingOrganizationId = booking.organization_id;

    if (booking.status !== 'pending') {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: `Booking berstatus '${booking.status}' tidak bisa dibayar` });
    }
    if (booking.currency !== 'IDR') {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: 'Pembayaran paket saat ini hanya mendukung IDR' });
    }
    const total = Number(booking.total);
    if (!Number.isFinite(total) || total <= 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: 'Total booking tidak valid untuk dibayar' });
    }

    // Reuse intent aktif supaya klik ganda tidak membuat transaksi baru.
    const existing = await client.query(
      `SELECT * FROM package_payment_attempts
       WHERE booking_id = $1 AND provider = $2 AND status = 'pending'
         AND snap_token IS NOT NULL
         AND (expires_at IS NULL OR expires_at > NOW())
       ORDER BY created_at DESC
       LIMIT 1`,
      [booking.id, PROVIDER]
    );
    if (existing.rowCount) {
      await client.query('COMMIT');
      return res.json({ success: true, message: 'Payment intent aktif', data: attemptView(existing.rows[0]) });
    }

    const customer = await resolveCustomer(client, bookingOrganizationId, booking);
    const orderId = buildOrderId(booking.booking_code);
    const grossAmount = Math.round(total);

    const snap = await packagePaymentService.createSnapTransaction({
      orderId,
      grossAmount,
      customer,
      itemName: `Booking ${booking.booking_code}`,
    });

    const snapExpiry = Date.now() + SNAP_HOLD_MINUTES * 60 * 1000;
    const bookingExpiry = booking.expires_at ? new Date(booking.expires_at).getTime() : Infinity;
    const expiresAt = new Date(Math.min(snapExpiry, bookingExpiry));
    if (expiresAt.getTime() <= Date.now()) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: 'Booking sudah kedaluwarsa' });
    }

    const ins = await client.query(
      `INSERT INTO package_payment_attempts
         (organization_id, booking_id, provider, provider_order_id, status, amount, currency,
          snap_token, redirect_url, expires_at, raw_response)
       VALUES ($1,$2,$3,$4,'pending',$5,'IDR',$6,$7,$8,$9::jsonb)
       RETURNING *`,
      [
        bookingOrganizationId,
        booking.id,
        PROVIDER,
        orderId,
        booking.total,
        snap.token,
        snap.redirect_url,
        expiresAt,
        JSON.stringify(snap),
      ]
    );

    await client.query('COMMIT');
    await recordAudit({
      organizationId: bookingOrganizationId,
      actorUserId: req.user.id,
      action: 'payments.intent.created',
      resourceType: 'payment_attempt',
      resourceId: ins.rows[0].id,
      metadata: {
        booking_id: booking.id,
        provider_order_id: ins.rows[0].provider_order_id,
        amount: ins.rows[0].amount,
        status: ins.rows[0].status,
      },
      req,
    });
    return res.status(201).json({ success: true, data: attemptView(ins.rows[0]) });
  } catch (e) {
    await client.query('ROLLBACK');
    if (e.code === 'MIDTRANS_NOT_CONFIGURED') {
      return res.status(503).json({ success: false, message: 'Payment gateway belum dikonfigurasi' });
    }
    console.error('[createPaymentIntent] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  } finally {
    client.release();
  }
};

const createPaymentIntent = (req, res) => {
  const { organizationId, bookingId } = req.params;
  return createPaymentIntentScoped(req, res, { bookingId, organizationId });
};

async function listBookingPaymentsScoped(
  req,
  res,
  { bookingId, organizationId, travelerUserId }
) {
  if (!isUuid(bookingId)) {
    return res.status(404).json({ success: false, message: 'Booking tidak ditemukan' });
  }
  const ownerColumn = organizationId ? 'organization_id' : 'traveler_user_id';
  const ownerValue = organizationId || travelerUserId;
  try {
    const b = await pool.query(
      `SELECT id, status, total, currency, organization_id FROM package_bookings
       WHERE id = $1 AND ${ownerColumn} = $2`,
      [bookingId, ownerValue]
    );
    if (!b.rowCount) {
      return res.status(404).json({ success: false, message: 'Booking tidak ditemukan' });
    }
    const row = b.rows[0];
    const [attempts, events] = await Promise.all([
      pool.query(
        `SELECT * FROM package_payment_attempts
         WHERE booking_id = $1 AND organization_id = $2
         ORDER BY created_at DESC
         LIMIT 50`,
        [bookingId, row.organization_id]
      ),
      pool.query(
        `SELECT id, provider_order_id, transaction_status, status_code, fraud_status,
                gross_amount, created_at
         FROM package_payment_events
         WHERE booking_id = $1 AND organization_id = $2
         ORDER BY created_at DESC, id DESC
         LIMIT 100`,
        [bookingId, row.organization_id]
      ),
    ]);
    return res.json({
      success: true,
      data: {
        booking: {
          id: row.id,
          status: row.status,
          total: row.total,
          currency: row.currency,
        },
        attempts: attempts.rows.map(attemptView),
        events: events.rows,
      },
    });
  } catch (e) {
    console.error('[listBookingPayments] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
}

const listBookingPayments = (req, res) => {
  const { organizationId, bookingId } = req.params;
  return listBookingPaymentsScoped(req, res, { bookingId, organizationId });
};

// ─── Midtrans webhook (publik, signature-verified) ─────────────────────────

const handlePackageMidtransWebhook = async (req, res) => {
  const body = req.body || {};
  const {
    order_id: orderId,
    status_code: statusCode,
    gross_amount: grossAmount,
    signature_key: signatureKey,
    transaction_status: transactionStatus,
    fraud_status: fraudStatus,
  } = body;

  if (!orderId || !statusCode || !grossAmount || !signatureKey || !transactionStatus) {
    return res.status(200).json({ success: false, message: 'Invalid payload' });
  }

  if (!packagePaymentService.verifySignature({ orderId, statusCode, grossAmount, signatureKey })) {
    console.warn(`[package midtrans webhook] signature tidak valid untuk order_id=${orderId}`);
    return res.status(200).json({ success: false, message: 'Invalid signature' });
  }

  const mapped = mapMidtransToAttempt(transactionStatus, fraudStatus);
  if (!mapped) {
    return res.status(200).json({ success: false, message: 'Unknown transaction status' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const attemptRes = await client.query(
      `SELECT * FROM package_payment_attempts
       WHERE provider = $1 AND provider_order_id = $2
       FOR UPDATE`,
      [PROVIDER, orderId]
    );
    if (!attemptRes.rowCount) {
      await client.query('ROLLBACK');
      console.warn(`[package midtrans webhook] order_id=${orderId} tidak dikenal`);
      return res.status(200).json({ success: false, message: 'Unknown order' });
    }
    const attempt = attemptRes.rows[0];

    if (normalizeAmount(grossAmount) !== normalizeAmount(attempt.amount)) {
      await client.query('ROLLBACK');
      console.warn(`[package midtrans webhook] amount mismatch order_id=${orderId}`);
      return res.status(200).json({ success: false, message: 'Amount mismatch' });
    }

    const key = eventKey({ orderId, statusCode, grossAmount, signatureKey, transactionStatus, fraudStatus });
    const eventIns = await client.query(
      `INSERT INTO package_payment_events
         (organization_id, booking_id, attempt_id, provider_order_id, transaction_status,
          status_code, fraud_status, gross_amount, event_key, payload)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)
       ON CONFLICT (event_key) DO NOTHING
       RETURNING id`,
      [
        attempt.organization_id,
        attempt.booking_id,
        attempt.id,
        orderId,
        transactionStatus,
        String(statusCode),
        fraudStatus || null,
        String(grossAmount),
        key,
        JSON.stringify(body),
      ]
    );
    if (!eventIns.rowCount) {
      await client.query('COMMIT');
      return res.status(200).json({ success: true, duplicate: true });
    }

    const bookingRes = await client.query(
      `SELECT * FROM package_bookings WHERE id = $1 FOR UPDATE`,
      [attempt.booking_id]
    );
    if (!bookingRes.rowCount) {
      await client.query('COMMIT');
      return res.status(200).json({ success: false, message: 'Booking not found' });
    }
    const booking = bookingRes.rows[0];

    // Jangan regresi attempt yang sudah sukses hanya karena event telat/duplikat.
    const incomingRegressesSuccess =
      SUCCESS_STATUSES.includes(attempt.status) &&
      (mapped === 'pending' || FAILURE_STATUSES.includes(mapped));
    const nextAttemptStatus = incomingRegressesSuccess ? attempt.status : mapped;

    await client.query(
      `UPDATE package_payment_attempts
       SET status = $1,
           paid_at = CASE
             WHEN $1 IN ('settlement','capture') THEN COALESCE(paid_at, NOW())
             ELSE paid_at
           END,
           raw_response = $2::jsonb,
           updated_at = NOW()
       WHERE id = $3`,
      [nextAttemptStatus, JSON.stringify(body), attempt.id]
    );

    const reason = `midtrans ${transactionStatus}${fraudStatus ? ` (${fraudStatus})` : ''}`;
    let bookingStatus = booking.status;
    let notificationEvent = null;

    if (SUCCESS_STATUSES.includes(mapped) && booking.status === 'pending') {
      const upd = await client.query(
        `UPDATE package_bookings SET status = 'confirmed', updated_at = NOW()
         WHERE id = $1 AND status = 'pending'
         RETURNING id`,
        [booking.id]
      );
      if (upd.rowCount) {
        bookingStatus = 'confirmed';
        notificationEvent = 'payment_success';
        await client.query(
          `INSERT INTO booking_status_history (booking_id, from_status, to_status, reason)
           VALUES ($1, 'pending', 'confirmed', $2)`,
          [booking.id, reason]
        );
        // Catat komisi Sasacation & jumlah bersih untuk payout ke operator.
        // Simpan di savepoint supaya gagalnya tidak membatalkan konfirmasi booking.
        try {
          await client.query('SAVEPOINT commission_sp');
          const { commission, net } = packagePaymentService.computeCommission(
            booking.total
          );
          await client.query(
            `UPDATE package_payment_attempts
             SET commission_amount = $1, net_amount = $2, payout_status = 'pending'
             WHERE id = $3`,
            [commission, net, attempt.id]
          );
          await client.query('RELEASE SAVEPOINT commission_sp');
        } catch (e) {
          await client.query('ROLLBACK TO SAVEPOINT commission_sp').catch(() => {});
          console.error('[webhook] komisi gagal dicatat:', e.message);
        }
      }
    } else if (FAILURE_STATUSES.includes(mapped) && booking.status === 'pending') {
      const toStatus = mapped === 'expire' ? 'expired' : 'cancelled';
      const upd = await client.query(
        `UPDATE package_bookings SET status = $1, updated_at = NOW()
         WHERE id = $2 AND status = 'pending'
         RETURNING id`,
        [toStatus, booking.id]
      );
      if (upd.rowCount) {
        bookingStatus = toStatus;
        notificationEvent = mapped === 'expire' ? 'payment_expired' : 'payment_failed';
        await client.query(
          `UPDATE departures
           SET seats_taken = GREATEST(seats_taken - $1, 0), updated_at = NOW()
           WHERE id = $2`,
          [booking.participant_count, booking.departure_id]
        );
        await client.query(
          `INSERT INTO booking_status_history (booking_id, from_status, to_status, reason)
           VALUES ($1, 'pending', $2, $3)`,
          [booking.id, toStatus, reason]
        );
      }
    }

    if (REFUND_STATUSES.includes(mapped)) {
      notificationEvent = 'payment_refunded';
    }

    await client.query('COMMIT');

    if (notificationEvent) {
      notifyBookingEvent(booking.id, notificationEvent);
    }

    return res.status(200).json({
      success: true,
      data: { order_id: orderId, attempt_status: nextAttemptStatus, booking_status: bookingStatus },
    });
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('[package midtrans webhook] error:', e.message);
    // 5xx agar Midtrans melakukan retry pada error transien (DB down, dsb).
    return res.status(500).json({ success: false, message: 'Internal error' });
  } finally {
    client.release();
  }
};

module.exports = {
  createPaymentIntent,
  listBookingPayments,
  createPaymentIntentScoped,
  listBookingPaymentsScoped,
  handlePackageMidtransWebhook,
};
