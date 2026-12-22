const { Router } = require('express');
const authenticate = require('../middleware/authenticate');
const tenantContext = require('../middleware/tenantContext');
const familyTenantContext = tenantContext.forFamilyRoutes;
const familyDraftTenantContext = tenantContext.forFamilyDraftRoutes;
const validate = require('../middleware/validate');
const controller = require('../controllers/family-invitations.controller');

const router = Router();

router.post('/families', authenticate, familyDraftTenantContext, validate.allowBody(['familyPlanId', 'branchId']), controller.createDraft);
router.get('/families', authenticate, familyTenantContext, controller.listFamilies);
router.get('/families/:familyId', authenticate, familyTenantContext, controller.getFamily);
router.post('/families/:familyId/cancel', authenticate, familyTenantContext, validate.allowBody(['reason']), controller.cancelFamilyAsPayer);
router.get('/families/:familyId/members/:memberId/qr', authenticate, familyTenantContext, controller.getFamilyMemberQr);
router.post('/families/:familyId/invitations', authenticate, familyTenantContext, validate.allowBody(['slotNumber', 'email', 'relationship']), controller.invite);
router.delete('/families/:familyId/invitations/:invitationId', authenticate, familyTenantContext, validate.allowBody([]), controller.remove);
router.get('/family-invitations', authenticate, familyTenantContext, controller.list);
router.post('/family-invitations/:invitationId/accept', authenticate, familyTenantContext, validate.allowBody([]), controller.accept);
router.post('/family-invitations/:invitationId/decline', authenticate, familyTenantContext, validate.allowBody([]), controller.decline);

module.exports = router;
