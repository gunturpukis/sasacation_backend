// Router Departures + Package Booking organization-scoped (Fase 3A, no payment).
const express = require('express');
const router = express.Router({ mergeParams: true });
const {
  listDepartures,
  createDeparture,
  getDeparture,
  updateDeparture,
  getAvailability,
  createBooking,
  listBookings,
  getBooking,
  confirmBooking,
  cancelBooking,
} = require('../controllers/orgDeparturesController');
const { organizationAccess, requireOrganizationRole } = require('../middleware/organization');

router.use(organizationAccess);

const canManage = requireOrganizationRole('owner', 'admin', 'operations');

router.get('/departures', listDepartures);
router.post('/departures', canManage, createDeparture);
router.get('/departures/:departureId/availability', getAvailability);
router.get('/departures/:departureId', getDeparture);
router.patch('/departures/:departureId', canManage, updateDeparture);
router.post('/departures/:departureId/bookings', createBooking);

router.get('/bookings', listBookings);
router.get('/bookings/:bookingId', getBooking);
router.post('/bookings/:bookingId/confirm', canManage, confirmBooking);
router.post('/bookings/:bookingId/cancel', canManage, cancelBooking);

module.exports = router;
