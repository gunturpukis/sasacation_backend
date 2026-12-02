const express = require('express');
const router = express.Router();
const {
  createOrganization,
  listOrganizations,
  getOrganization,
} = require('../controllers/organizationsController');
const { acceptInvitation } = require('../controllers/orgMembersController');
const { authMiddleware } = require('../middleware/auth');
const { organizationAccess } = require('../middleware/organization');

// Semua endpoint organisasi wajib login.
router.use(authMiddleware);

router.post('/', createOrganization);
router.get('/', listOrganizations);
router.get('/:organizationId', organizationAccess, getOrganization);

// Penerima undangan belum menjadi member, jadi accept TIDAK memakai
// organizationAccess. Harus didaftarkan sebelum subrouter ber-access.
router.post('/:organizationId/members/invitations/accept', acceptInvitation);

// Fase 2 — sub-resource organization-scoped (CRM + Catalog).
router.use('/:organizationId', require('./orgMembers'));
router.use('/:organizationId', require('./orgCrm'));
router.use('/:organizationId', require('./orgCatalog'));
router.use('/:organizationId', require('./orgDepartures'));
router.use('/:organizationId', require('./orgPayments'));
router.use('/:organizationId', require('./orgOperations'));
router.use('/:organizationId', require('./orgAi'));
router.use('/:organizationId', require('./orgAudit'));

module.exports = router;
