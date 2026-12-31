const { Router } = require('express');
const authenticate = require('../middleware/authenticate');
const familyTenant = require('../middleware/familyTenantContext');
const idempotency = require('../middleware/idempotency');
const validate = require('../middleware/validate');
const controller = require('../controllers/family-invitations.controller');

const router = Router();

router.post('/families', authenticate, familyTenant.forFamilyDraftRoutes, validate.allowBody(['familyPlanId', 'branchId']), controller.createDraft);
router.get('/families', authenticate, familyTenant.forFamilyListRoutes, controller.listFamilies);
router.get('/families/:familyId', authenticate, familyTenant.forFamilyRoutes, controller.getFamily);
router.post('/families/:familyId/cancel', authenticate, familyTenant.forFamilyRoutes, validate.allowBody(['reason']), controller.cancelFamilyAsPayer);
router.get('/families/:familyId/members/:memberId/qr', authenticate, familyTenant.forFamilyRoutes, controller.getFamilyMemberQr);
router.post('/families/:familyId/invitations', authenticate, familyTenant.forFamilyRoutes, validate.allowBody(['slotNumber', 'email', 'phone', 'relationship']), controller.invite);
router.post('/families/:familyId/contactless-members', authenticate, familyTenant.forFamilyRoutes, idempotency({ required: true }), validate.allowBody(['slotNumber', 'relationship', 'fullName', 'gender', 'dateOfBirth', 'allowedToAdd']), controller.addContactlessSibling);
router.delete('/families/:familyId/invitations/:invitationId', authenticate, familyTenant.forFamilyRoutes, validate.allowBody([]), controller.remove);
router.get('/family-invitations', authenticate, familyTenant.forFamilyListRoutes, controller.list);
router.post('/family-invitations/:invitationId/accept', authenticate, familyTenant.forFamilyRoutes, validate.allowBody([]), controller.accept);
router.post('/family-invitations/:invitationId/decline', authenticate, familyTenant.forFamilyRoutes, validate.allowBody([]), controller.decline);

module.exports = router;
