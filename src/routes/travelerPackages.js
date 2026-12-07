// src/routes/travelerPackages.js
// Router PUBLIK traveler untuk discovery + booking + payment paket.
//
// Dipasang pada `/api/traveler`. Discovery tidak butuh login; booking/payment/
// lihat/batal milik traveler memakai authMiddleware dan diotorisasi lewat
// `traveler_user_id` di controller.

const express = require('express');
const router = express.Router();
const {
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
} = require('../controllers/travelerPackagesController');
const { authMiddleware } = require('../middleware/auth');
const { moneyLimiter } = require('../middleware/rateLimiter');

// Discovery (publik).
router.get('/packages', listPackages);
router.get('/packages/:packageId', getPackage);
router.get('/packages/:packageId/departures', listDepartures);

// Booking & riwayat (butuh login; ownership dicek di controller).
router.post(
  '/packages/:packageId/departures/:departureId/bookings',
  authMiddleware,
  moneyLimiter,
  createBooking
);
router.get('/package-bookings', authMiddleware, listMyBookings);
router.get('/package-bookings/:bookingId', authMiddleware, getMyBooking);
router.get('/package-bookings/:bookingId/trip', authMiddleware, getMyBookingTrip);
router.post(
  '/package-bookings/:bookingId/cancel',
  authMiddleware,
  moneyLimiter,
  cancelMyBooking
);

// Payment (Snap redirect; webhook Midtrans tetap satu-satunya sumber status).
router.post(
  '/package-bookings/:bookingId/payment-intents',
  authMiddleware,
  moneyLimiter,
  createMyPaymentIntent
);
router.get(
  '/package-bookings/:bookingId/payments',
  authMiddleware,
  listMyPayments
);

module.exports = router;
