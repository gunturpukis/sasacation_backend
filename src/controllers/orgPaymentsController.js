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
    payout_paid_at: a.payout_paid_at,
    payout_reference: a.payout_reference,
    payout_note: a.payout_note,
    created_at: a.created_at,
    updated_at: a.updated_at,
  };
}

function refundView(r) {
  return {
    id: r.id,
    booking_id: r.booking_id,
    attempt_id: r.attempt_id,
    provider_order_id: r.provider_order_id,
    provider_refund_id: r.provider_refund_id,
    amount: r.amount,
    currency: r.currency,
    is_partial: r.is_partial,
    reason: r.reason,
    status: r.status,
    gateway_status: r.gateway_status,
    requested_by: r.requested_by,
    resolved_at: r.resolved_at,
    created_at: r.created_at,
    updated_at: r.updated_at,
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

// ─── Refund (operator-requested, webhook-reconciled) ───────────────────────

async function requestBookingRefundScoped(req, res, { bookingId, organizationId }) {
  if (!isUuid(bookingId)) {
    return res.status(404).json({ success: false, message: 'Booking tidak ditemukan' });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const bRes = await client.query(
      `SELECT * FROM package_bookings WHERE id = $1 AND organization_id = $2 FOR UPDATE`,
      [bookingId, organizationId]
    );
    if (!bRes.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Booking tidak ditemukan' });
    }
    const booking = bRes.rows[0];
    if (booking.currency !== 'IDR') {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: 'Refund paket saat ini hanya mendukung IDR' });
    }

    const aRes = await client.query(
      `SELECT * FROM package_payment_attempts
       WHERE booking_id = $1 AND organization_id = $2
         AND status IN ('settlement','capture','partial_refund')
       ORDER BY created_at DESC
       LIMIT 1
       FOR UPDATE`,
      [booking.id, organizationId]
    );
    if (!aRes.rowCount) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: 'Booking belum memiliki pembayaran lunas untuk direfund' });
    }
    const attempt = aRes.rows[0];

    const refunded = await client.query(
      `SELECT COALESCE(SUM(amount), 0)::numeric AS total
       FROM package_refunds
       WHERE attempt_id = $1 AND status IN ('succeeded')`,
      [attempt.id]
    );
    const alreadyRefunded = Number(refunded.rows[0].total) || 0;

    const active = await client.query(
      `SELECT 1 FROM package_refunds
       WHERE attempt_id = $1 AND status IN ('requested','processing')
       LIMIT 1`,
      [attempt.id]
    );
    if (active.rowCount) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: 'Refund untuk transaksi ini sedang diproses' });
    }

    const remaining = Math.max(Number(attempt.amount) - alreadyRefunded, 0);
    let amount = req.body && req.body.amount != null ? Math.round(Number(req.body.amount)) : Math.round(remaining);
    if (!Number.isFinite(amount) || amount <= 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: 'Nominal refund tidak valid' });
    }
    if (amount > remaining) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: `Nominal refund melebihi sisa yang bisa direfund (${remaining})` });
    }
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.slice(0, 500) : null;

    let gateway = null;
    try {
      gateway = await packagePaymentService.refundTransaction(attempt.provider_order_id, amount, reason);
    } catch (e) {
      await client.query('ROLLBACK');
      if (e.code === 'MIDTRANS_NOT_CONFIGURED') {
        return res.status(503).json({ success: false, message: 'Payment gateway belum dikonfigurasi' });
      }
      console.error('[requestBookingRefund] gateway gagal:', e.message);
      return res.status(502).json({ success: false, message: 'Gagal mengirim permintaan refund ke gateway' });
    }

    const ins = await client.query(
      `INSERT INTO package_refunds
         (organization_id, booking_id, attempt_id, provider, provider_order_id,
          provider_refund_id, amount, currency, is_partial, reason, status, raw_response)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'IDR',$8,$9,'processing',$10::jsonb)
       RETURNING *`,
      [
        organizationId,
        booking.id,
        attempt.id,
        PROVIDER,
        attempt.provider_order_id,
        gateway?.refund_id || null,
        amount,
        amount < Number(attempt.amount),
        reason,
        JSON.stringify(gateway || {}),
      ]
    );

    await client.query('COMMIT');
    await recordAudit({
      organizationId,
      actorUserId: req.user.id,
      action: 'payments.refund.requested',
      resourceType: 'payment_refund',
      resourceId: ins.rows[0].id,
      metadata: {
        booking_id: booking.id,
        attempt_id: attempt.id,
        amount,
        provider_order_id: attempt.provider_order_id,
      },
      req,
    });
    return res.status(201).json({ success: true, data: refundView(ins.rows[0]) });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[requestBookingRefund] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  } finally {
    client.release();
  }
}

const requestBookingRefund = (req, res) => {
  const { organizationId, bookingId } = req.params;
  return requestBookingRefundScoped(req, res, { bookingId, organizationId });
};

async function listBookingRefundsScoped(req, res, { bookingId, organizationId }) {
  if (!isUuid(bookingId)) {
    return res.status(404).json({ success: false, message: 'Booking tidak ditemukan' });
  }
  try {
    const b = await pool.query(
      `SELECT id FROM package_bookings WHERE id = $1 AND organization_id = $2`,
      [bookingId, organizationId]
    );
    if (!b.rowCount) {
      return res.status(404).json({ success: false, message: 'Booking tidak ditemukan' });
    }
    const r = await pool.query(
      `SELECT * FROM package_refunds
       WHERE booking_id = $1 AND organization_id = $2
       ORDER BY created_at DESC
       LIMIT 50`,
      [bookingId, organizationId]
    );
    return res.json({ success: true, data: { refunds: r.rows.map(refundView) } });
  } catch (e) {
    console.error('[listBookingRefunds] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
}

const listBookingRefunds = (req, res) => {
  const { organizationId, bookingId } = req.params;
  return listBookingRefundsScoped(req, res, { bookingId, organizationId });
};

// ─── Payout finalization (operator) ────────────────────────────────────────

async function listOrgPayoutsScoped(req, res, { organizationId }) {
  try {
    const r = await pool.query(
      `SELECT a.*, b.booking_code
       FROM package_payment_attempts a
       JOIN package_bookings b ON b.id = a.booking_id
       WHERE a.organization_id = $1
         AND a.payout_status IN ('pending','paid','failed')
       ORDER BY a.updated_at DESC
       LIMIT 100`,
      [organizationId]
    );
    const rows = r.rows.map((a) => ({ ...attemptView(a), booking_code: a.booking_code }));
    const summary = rows.reduce(
      (acc, a) => {
        const net = Number(a.net_amount) || 0;
        if (a.payout_status === 'pending') acc.pending_net += net;
        else if (a.payout_status === 'paid') acc.paid_net += net;
        else if (a.payout_status === 'failed') acc.failed_net += net;
        acc.count[a.payout_status] = (acc.count[a.payout_status] || 0) + 1;
        return acc;
      },
      { pending_net: 0, paid_net: 0, failed_net: 0, count: {} }
    );
    return res.json({ success: true, data: { payouts: rows, summary } });
  } catch (e) {
    console.error('[listOrgPayouts] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
}

const listOrgPayouts = (req, res) => {
  const { organizationId } = req.params;
  return listOrgPayoutsScoped(req, res, { organizationId });
};

async function settleOrgPayoutScoped(req, res, { organizationId, attemptId }) {
  if (!isUuid(attemptId)) {
    return res.status(404).json({ success: false, message: 'Payout tidak ditemukan' });
  }
  const status = req.body?.status;
  if (status !== 'paid' && status !== 'failed') {
    return res.status(400).json({ success: false, message: "status harus 'paid' atau 'failed'" });
  }
  const reference = typeof req.body?.reference === 'string' ? req.body.reference.slice(0, 200) : null;
  const note = typeof req.body?.note === 'string' ? req.body.note.slice(0, 500) : null;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const aRes = await client.query(
      `SELECT * FROM package_payment_attempts
       WHERE id = $1 AND organization_id = $2
       FOR UPDATE`,
      [attemptId, organizationId]
    );
    if (!aRes.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Payout tidak ditemukan' });
    }
    const attempt = aRes.rows[0];
    if (attempt.payout_status !== 'pending') {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: `Payout berstatus '${attempt.payout_status}' tidak bisa diproses` });
    }
    if (!SUCCESS_STATUSES.includes(attempt.status)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: 'Transaksi belum lunas; payout tidak bisa diproses' });
    }

    const upd = await client.query(
      `UPDATE package_payment_attempts
       SET payout_status = $1,
           payout_paid_at = CASE WHEN $1 = 'paid' THEN NOW() ELSE payout_paid_at END,
           payout_reference = COALESCE($2, payout_reference),
           payout_note = COALESCE($3, payout_note),
           updated_at = NOW()
       WHERE id = $4
       RETURNING *`,
      [status, reference, note, attempt.id]
    );

    await client.query(
      `INSERT INTO package_payouts
         (organization_id, attempt_id, booking_id, gross_amount, commission_amount,
          net_amount, status, reference, note, marked_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        organizationId,
        attempt.id,
        attempt.booking_id,
        attempt.amount,
        attempt.commission_amount || 0,
        attempt.net_amount || 0,
        status,
        reference,
        note,
        req.user.id,
      ]
    );

    await client.query('COMMIT');
    await recordAudit({
      organizationId,
      actorUserId: req.user.id,
      action: `payments.payout.${status}`,
      resourceType: 'payment_attempt',
      resourceId: attempt.id,
      metadata: { booking_id: attempt.booking_id, net_amount: attempt.net_amount, reference },
      req,
    });
    return res.json({ success: true, data: attemptView(upd.rows[0]) });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[settleOrgPayout] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  } finally {
    client.release();
  }
}

const settleOrgPayout = (req, res) => {
  const { organizationId, attemptId } = req.params;
  return settleOrgPayoutScoped(req, res, { organizationId, attemptId });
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

    // Jangan regresi attempt yang sudah sukses/refund hanya karena event telat/duplikat.
    const incomingRegressesSuccess =
      SUCCESS_STATUSES.includes(attempt.status) &&
      (mapped === 'pending' || FAILURE_STATUSES.includes(mapped));
    const incomingRegressesRefund =
      REFUND_STATUSES.includes(attempt.status) && !REFUND_STATUSES.includes(mapped);
    const nextAttemptStatus =
      incomingRegressesSuccess || incomingRegressesRefund ? attempt.status : mapped;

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
      // Rekonsiliasi ledger refund: permintaan operator -> hasil gateway.
      const refundId = body.refund_key || body.refund_id || null;
      await client.query(
        `UPDATE package_refunds
         SET status = 'succeeded',
             gateway_status = $1,
             provider_refund_id = COALESCE(provider_refund_id, $2),
             resolved_at = NOW(),
             raw_response = $3::jsonb,
             updated_at = NOW()
         WHERE provider_order_id = $4 AND status IN ('requested','processing')`,
        [mapped, refundId, JSON.stringify(body), orderId]
      );
      // Refund penuh membatalkan kewajiban payout yang belum dibayarkan.
      if (mapped === 'refund') {
        await client.query(
          `UPDATE package_payment_attempts
           SET payout_status = 'failed', updated_at = NOW()
           WHERE id = $1 AND payout_status = 'pending'`,
          [attempt.id]
        );
      }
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
  requestBookingRefund,
  listBookingRefunds,
  requestBookingRefundScoped,
  listBookingRefundsScoped,
  listOrgPayouts,
  settleOrgPayout,
  listOrgPayoutsScoped,
  settleOrgPayoutScoped,
  handlePackageMidtransWebhook,
};
