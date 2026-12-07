// src/services/packagePaymentService.js
// Adapter pembayaran paket (Fase 3B). Menipiskan midtransService supaya:
//   1. bisa dites offline via MIDTRANS_MOCK=true (tanpa panggilan jaringan),
//   2. gagal jelas (503) bila kredensial Midtrans belum diisi.
// Settlement/payout/refund otomatis TIDAK ditangani di sini.

const crypto = require('crypto');
const midtransService = require('./midtransService');

function isMock() {
  return process.env.MIDTRANS_MOCK === 'true';
}

function isConfigured() {
  return Boolean(process.env.MIDTRANS_SERVER_KEY && process.env.MIDTRANS_CLIENT_KEY);
}

function notConfiguredError() {
  const err = new Error('Midtrans belum dikonfigurasi');
  err.code = 'MIDTRANS_NOT_CONFIGURED';
  return err;
}

/**
 * Tarif komisi Sasacation yang dipotong dari total booking sebelum payout ke
 * operator. Dikonfigurasi via PAYOUT_COMMISSION_RATE_PCT (default 12%).
 * Nilai dikembalikan sebagai integer (satuan terkecil mata uang, asumsi IDR).
 */
function commissionRatePct() {
  const r = Number(process.env.PAYOUT_COMMISSION_RATE_PCT);
  if (!Number.isFinite(r) || r < 0 || r > 100) return 12;
  return r;
}

function computeCommission(totalIdr) {
  const total = Math.max(Math.round(Number(totalIdr) || 0), 0);
  const rate = commissionRatePct();
  const commission = Math.round((total * rate) / 100);
  const net = Math.max(total - commission, 0);
  return { total, rate, commission, net };
}

/**
 * Buat transaksi Snap. Dalam mode mock tidak menyentuh jaringan dan
 * mengembalikan token/redirect palsu yang deterministik untuk test.
 */
async function createSnapTransaction(params) {
  if (isMock()) {
    const token = `mock-${crypto.randomBytes(8).toString('hex')}`;
    return {
      token,
      redirect_url: `https://mock.midtrans.local/pay/${encodeURIComponent(params.orderId)}?token=${token}`,
    };
  }
  if (!isConfigured()) throw notConfiguredError();
  return midtransService.createTransaction(params);
}

function verifySignature(payload) {
  if (!isConfigured()) return false;
  return midtransService.verifySignature(payload);
}

/**
 * Ajukan refund ke gateway. Mode mock tidak menyentuh jaringan dan
 * mengembalikan respons yang deterministik untuk test. Status final refund
 * tetap ditentukan oleh webhook Midtrans (sumber kebenaran).
 */
async function refundTransaction(orderId, amountIdr, reason) {
  if (isMock()) {
    return {
      refund_id: `mock-refund-${crypto.randomBytes(6).toString('hex')}`,
      status: 'processing',
    };
  }
  if (!isConfigured()) throw notConfiguredError();
  return midtransService.refundTransaction(orderId, amountIdr, reason);
}

module.exports = {
  isMock,
  isConfigured,
  createSnapTransaction,
  verifySignature,
  refundTransaction,
  commissionRatePct,
  computeCommission,
};
