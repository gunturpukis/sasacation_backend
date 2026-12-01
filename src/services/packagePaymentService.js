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

module.exports = {
  isMock,
  isConfigured,
  createSnapTransaction,
  verifySignature,
};
