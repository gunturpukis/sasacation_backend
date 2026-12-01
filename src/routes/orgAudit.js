// Router audit log organization-scoped. Hanya owner/admin.
const express = require('express');
const router = express.Router({ mergeParams: true });
const { listAuditLogs } = require('../controllers/orgAuditController');
const { organizationAccess, requireOrganizationRole } = require('../middleware/organization');

router.use(organizationAccess);
const canRead = requireOrganizationRole('owner', 'admin');

router.get('/audit-logs', canRead, listAuditLogs);

module.exports = router;
