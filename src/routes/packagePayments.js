// Router publik untuk webhook Midtrans pembayaran paket (Fase 3B).
// Dipanggil server-ke-server oleh Midtrans, TIDAK memakai JWT. Keamanan
// bergantung pada verifikasi signature_key (SHA512) di controller.
const express = require('express');
const router = express.Router();
const { handlePackageMidtransWebhook } = require('../controllers/orgPaymentsController');

router.post('/webhook/midtrans', handlePackageMidtransWebhook);

module.exports = router;
