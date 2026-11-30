// Router Catalog organization-scoped. Di-mount oleh routes/organizations.js
// pada path '/:organizationId', setelah authMiddleware.
const express = require('express');
const router = express.Router({ mergeParams: true });
const {
  listPackages,
  createPackage,
  getPackage,
  updatePackage,
  publishPackage,
  archivePackage,
  createMedia,
  deleteMedia,
  createInclusion,
  deleteInclusion,
  createExclusion,
  deleteExclusion,
  createDay,
  updateDay,
  deleteDay,
  createActivity,
  updateActivity,
  deleteActivity,
} = require('../controllers/orgCatalogController');
const { organizationAccess, requireOrganizationRole } = require('../middleware/organization');

router.use(organizationAccess);

const canWrite = requireOrganizationRole('owner', 'admin', 'operations');
const canPublish = requireOrganizationRole('owner', 'admin');

router.get('/packages', listPackages);
router.post('/packages', canWrite, createPackage);
router.get('/packages/:packageId', getPackage);
router.patch('/packages/:packageId', canWrite, updatePackage);
router.post('/packages/:packageId/publish', canPublish, publishPackage);
router.post('/packages/:packageId/archive', canPublish, archivePackage);

router.post('/packages/:packageId/media', canWrite, createMedia);
router.delete('/packages/:packageId/media/:mediaId', canWrite, deleteMedia);

router.post('/packages/:packageId/inclusions', canWrite, createInclusion);
router.delete('/packages/:packageId/inclusions/:itemId', canWrite, deleteInclusion);
router.post('/packages/:packageId/exclusions', canWrite, createExclusion);
router.delete('/packages/:packageId/exclusions/:itemId', canWrite, deleteExclusion);

router.post('/packages/:packageId/itinerary/days', canWrite, createDay);
router.patch('/packages/:packageId/itinerary/days/:dayId', canWrite, updateDay);
router.delete('/packages/:packageId/itinerary/days/:dayId', canWrite, deleteDay);
router.post('/packages/:packageId/itinerary/days/:dayId/activities', canWrite, createActivity);
router.patch('/packages/:packageId/itinerary/activities/:activityId', canWrite, updateActivity);
router.delete('/packages/:packageId/itinerary/activities/:activityId', canWrite, deleteActivity);

module.exports = router;
