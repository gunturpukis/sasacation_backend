// Router CRM organization-scoped. Di-mount oleh routes/organizations.js pada
// path '/:organizationId', setelah authMiddleware. mergeParams mengambil
// :organizationId dari parent.
const express = require('express');
const router = express.Router({ mergeParams: true });
const {
  listCustomers,
  createCustomer,
  getCustomer,
  updateCustomer,
  listCustomerNotes,
  createCustomerNote,
  listLeads,
  createLead,
  getLead,
  updateLead,
} = require('../controllers/orgCrmController');
const { organizationAccess } = require('../middleware/organization');

router.use(organizationAccess);

router.get('/customers', listCustomers);
router.post('/customers', createCustomer);
router.get('/customers/:customerId/notes', listCustomerNotes);
router.post('/customers/:customerId/notes', createCustomerNote);
router.get('/customers/:customerId', getCustomer);
router.patch('/customers/:customerId', updateCustomer);

router.get('/leads', listLeads);
router.post('/leads', createLead);
router.get('/leads/:leadId', getLead);
router.patch('/leads/:leadId', updateLead);

module.exports = router;
