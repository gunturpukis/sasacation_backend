// Router AI Copilot organization-scoped (Fase 5A).
const express = require('express');
const router = express.Router({ mergeParams: true });
const {
  createJob,
  listJobs,
  getJob,
  cancelJob,
  applyJob,
  listKnowledge,
  createKnowledge,
  updateKnowledge,
  deleteKnowledge,
  searchKnowledge,
  getUsage,
  getStatus,
} = require('../controllers/orgAiController');
const { organizationAccess, requireOrganizationRole } = require('../middleware/organization');
const { orgAiLimiter } = require('../middleware/rateLimiter');

router.use(organizationAccess);

const canManage = requireOrganizationRole('owner', 'admin', 'operations');
const canViewUsage = requireOrganizationRole('owner', 'admin', 'operations', 'finance');

router.get('/ai/usage', canViewUsage, getUsage);
router.get('/ai/status', canViewUsage, getStatus);

router.get('/ai/knowledge', canManage, listKnowledge);
router.post('/ai/knowledge', canManage, orgAiLimiter, createKnowledge);
router.post('/ai/knowledge/search', canManage, orgAiLimiter, searchKnowledge);
router.patch('/ai/knowledge/:knowledgeId', canManage, orgAiLimiter, updateKnowledge);
router.delete('/ai/knowledge/:knowledgeId', canManage, deleteKnowledge);

router.get('/ai/jobs', canManage, listJobs);
router.post('/ai/jobs', canManage, orgAiLimiter, createJob);
router.get('/ai/jobs/:jobId', canManage, getJob);
router.post('/ai/jobs/:jobId/cancel', canManage, cancelJob);
router.post('/ai/jobs/:jobId/apply', canManage, applyJob);

module.exports = router;
