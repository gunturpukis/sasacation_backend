// Router Payment Package Booking organization-scoped (Fase 3B).
const express = require('express');
const router = express.Router({ mergeParams: true });
const { createPaymentIntent, listBookingPayments } = require('../controllers/orgPaymentsController');
const { organizationAccess } = require('../middleware/organization');

router.use(organizationAccess);

router.get('/bookings/:bookingId/payments', listBookingPayments);
router.post('/bookings/:bookingId/payment-intents', createPaymentIntent);

module.exports = router;
