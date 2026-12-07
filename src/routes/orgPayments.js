// Router Payment Package Booking organization-scoped (Fase 3B/3C/3D).
const express = require('express');
const router = express.Router({ mergeParams: true });
const {
  createPaymentIntent,
  listBookingPayments,
  requestBookingRefund,
  listBookingRefunds,
  listOrgPayouts,
  settleOrgPayout,
} = require('../controllers/orgPaymentsController');
const { organizationAccess } = require('../middleware/organization');

router.use(organizationAccess);

// Payment intent & riwayat.
router.get('/bookings/:bookingId/payments', listBookingPayments);
router.post('/bookings/:bookingId/payment-intents', createPaymentIntent);

// Refund (operator-requested; hasil akhir dari webhook Midtrans).
router.get('/bookings/:bookingId/refunds', listBookingRefunds);
router.post('/bookings/:bookingId/refunds', requestBookingRefund);

// Payout operator (mark paid/failed).
router.get('/payouts', listOrgPayouts);
router.post('/payouts/:attemptId/settle', settleOrgPayout);

module.exports = router;
