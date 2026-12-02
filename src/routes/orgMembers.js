// Router manajemen anggota organisasi. Owner/admin.
const express = require('express');
const router = express.Router({ mergeParams: true });
const {
  listMembers,
  updateMembership,
  removeMembership,
  transferOwnership,
  createInvitation,
  listInvitations,
  revokeInvitation,
} = require('../controllers/orgMembersController');
const { organizationAccess, requireOrganizationRole } = require('../middleware/organization');

router.use(organizationAccess);
const canManage = requireOrganizationRole('owner', 'admin');
const ownerOnly = requireOrganizationRole('owner');

router.get('/members', canManage, listMembers);

router.get('/members/invitations', canManage, listInvitations);
router.post('/members/invitations', canManage, createInvitation);
router.delete('/members/invitations/:invitationId', canManage, revokeInvitation);

router.post('/members/transfer-ownership', ownerOnly, transferOwnership);
router.patch('/members/:membershipId', canManage, updateMembership);
router.delete('/members/:membershipId', canManage, removeMembership);

module.exports = router;
