// src/services/orgBookingNotificationService.js
// Notifikasi in-app + push untuk package booking/payment (Fase 3A/3B).
//
// Prinsip:
//   - Hanya penerima yang sah: `package_bookings.traveler_user_id`.
//     Operator (created_by) TIDAK di-notify lewat jalur ini.
//   - Best-effort: kegagalan notifikasi tidak boleh menggagalkan transaksi
//     booking/payment. Semua error ditelan & di-log.
//   - Dipanggil SETELAH commit, supaya notifikasi tidak pernah menunjuk ke
//     state yang akhirnya rollback.
//   - Riwayat in-app tetap tersimpan walau user belum punya FCM token.

const pool = require('../config/db');
const { notifyUser, buildAction } = require('./notificationService');

const MAX_REASON = 200;

function truncate(value, max) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max - 1)}…`;
}

function formatDateTime(value) {
  if (!value) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat('id-ID', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'Asia/Jakarta',
  }).format(d);
}

function formatMoney(amount, currency) {
  const n = Number(amount);
  if (!Number.isFinite(n)) return null;
  try {
    return new Intl.NumberFormat('id-ID', {
      style: 'currency',
      currency: currency || 'IDR',
      maximumFractionDigits: 0,
    }).format(n);
  } catch {
    return `${currency || 'IDR'} ${n}`;
  }
}

async function loadBooking(bookingId) {
  const { rows } = await pool.query(
    `SELECT b.id, b.organization_id, b.booking_code, b.traveler_user_id, b.status,
            b.total, b.currency, b.expires_at, u.fcm_token,
            p.title AS package_title, d.departure_at
     FROM package_bookings b
     JOIN departures d ON d.id = b.departure_id
     JOIN travel_packages p ON p.id = d.package_id
     LEFT JOIN users u ON u.id = b.traveler_user_id
     WHERE b.id = $1`,
    [bookingId]
  );
  return rows[0] || null;
}

function buildMessage(event, booking, extra) {
  const code = booking.booking_code;
  const pkg = truncate(booking.package_title || 'paket', 120);
  const amount = formatMoney(booking.total, booking.currency);

  switch (event) {
    case 'booking_created': {
      const expiry = formatDateTime(booking.expires_at);
      return {
        title: 'Booking berhasil dibuat',
        body: expiry
          ? `Booking ${code} untuk ${pkg} sudah dibuat. Selesaikan pembayaran sebelum ${expiry}.`
          : `Booking ${code} untuk ${pkg} sudah dibuat. Selesaikan pembayaran untuk mengonfirmasi.`,
      };
    }
    case 'booking_confirmed':
      return {
        title: 'Booking dikonfirmasi',
        body: `Booking ${code} untuk ${pkg} telah dikonfirmasi.${amount ? ` Total: ${amount}.` : ''}`,
      };
    case 'booking_cancelled': {
      const reason = truncate(extra.reason, MAX_REASON);
      return {
        title: 'Booking dibatalkan',
        body: `Booking ${code} untuk ${pkg} telah dibatalkan.${reason ? ` Alasan: ${reason}.` : ''}`,
      };
    }
    case 'booking_expired':
      return {
        title: 'Booking kedaluwarsa',
        body: `Booking ${code} untuk ${pkg} telah kedaluwarsa karena pembayaran belum diselesaikan.`,
      };
    case 'payment_success':
      return {
        title: 'Pembayaran berhasil',
        body: `Pembayaran booking ${code} untuk ${pkg} berhasil. Booking telah dikonfirmasi.${amount ? ` Total: ${amount}.` : ''}`,
      };
    case 'payment_failed':
      return {
        title: 'Pembayaran gagal',
        body: `Pembayaran booking ${code} untuk ${pkg} gagal. Booking dibatalkan dan kursi telah dilepas.`,
      };
    case 'payment_expired':
      return {
        title: 'Pembayaran kedaluwarsa',
        body: `Pembayaran booking ${code} untuk ${pkg} kedaluwarsa. Kursi telah dilepas.`,
      };
    case 'payment_refunded':
      return {
        title: 'Refund dicatat',
        body: `Refund untuk booking ${code} (${pkg}) telah dicatat. Hubungi operator untuk detail pengembalian dana.`,
      };
    default:
      return null;
  }
}

/**
 * Kirim notifikasi untuk satu event booking/payment ke traveler.
 * Selalu aman dipanggil tanpa await (fire-and-forget): error ditangkap di sini.
 *
 * @param {string} bookingId
 * @param {'booking_created'|'booking_confirmed'|'booking_cancelled'|'booking_expired'|'payment_success'|'payment_failed'|'payment_expired'|'payment_refunded'} event
 * @param {{reason?: string|null}} [extra]
 * @returns {Promise<boolean>} true kalau notifikasi tersimpan/terkirim.
 */
async function notifyBookingEvent(bookingId, event, extra = {}) {
  try {
    if (!bookingId) return false;

    const booking = await loadBooking(bookingId);
    if (!booking || !booking.traveler_user_id) return false;

    const message = buildMessage(event, booking, extra);
    if (!message) return false;

    const data = {
      type: event,
      bookingId: String(booking.id),
      bookingCode: booking.booking_code,
      bookingType: 'package',
      organizationId: String(booking.organization_id),
      status: booking.status,
      action: buildAction('Lihat Booking', 'booking_detail', { bookingId: booking.id }),
    };

    await notifyUser(booking.traveler_user_id, booking.fcm_token || null, message, data);
    return true;
  } catch (e) {
    console.error(`[notifyBookingEvent:${event}] gagal:`, e.message);
    return false;
  }
}

module.exports = { notifyBookingEvent };
