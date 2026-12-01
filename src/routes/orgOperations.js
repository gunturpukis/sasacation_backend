// Router Trip Operations organization-scoped (Fase 4).
const express = require('express');
const router = express.Router({ mergeParams: true });
const {
  listTrips,
  createTrip,
  getTrip,
  updateTrip,
  getManifest,
  listAssignments,
  createAssignment,
  deleteAssignment,
  listTasks,
  createTask,
  updateTask,
  getOperationsSummary,
} = require('../controllers/orgOperationsController');
const { organizationAccess, requireOrganizationRole } = require('../middleware/organization');

router.use(organizationAccess);

const canManage = requireOrganizationRole('owner', 'admin', 'operations');
const canReadSummary = requireOrganizationRole('owner', 'admin', 'operations', 'finance');

router.get('/operations/summary', canReadSummary, getOperationsSummary);

router.get('/trips', listTrips);
router.post('/trips', canManage, createTrip);
router.get('/trips/:tripId/manifest', getManifest);
router.get('/trips/:tripId', getTrip);
router.patch('/trips/:tripId', canManage, updateTrip);

router.get('/trips/:tripId/assignments', listAssignments);
router.post('/trips/:tripId/assignments', canManage, createAssignment);
router.delete('/trips/:tripId/assignments/:assignmentId', canManage, deleteAssignment);

router.get('/trips/:tripId/tasks', listTasks);
router.post('/trips/:tripId/tasks', canManage, createTask);
router.patch('/trips/:tripId/tasks/:taskId', updateTask);

module.exports = router;
