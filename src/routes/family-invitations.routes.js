const { Router } = require('express');
const authenticate = require('../middleware/authenticate');
const tenantContext = require('../middleware/tenantContext');
const validate = require('../middleware/validate');
const controller = require('../controllers/family-invitations.controller');

const router = Router();

router.post('/families', authenticate, tenantContext, validate.allowBody(['familyPlanId', 'branchId']), controller.createDraft);
router.get('/families', authenticate, tenantContext, controller.listFamilies);
router.get('/families/:familyId', authenticate, tenantContext, controller.getFamily);
router.post('/families/:familyId/cancel', authenticate, tenantContext, validate.allowBody(['reason']), controller.cancelFamilyAsPayer);
router.get('/families/:familyId/members/:memberId/qr', authenticate, tenantContext, controller.getFamilyMemberQr);
router.post('/families/:familyId/invitations', authenticate, tenantContext, validate.allowBody(['slotNumber', 'email', 'relationship']), controller.invite);
router.delete('/families/:familyId/invitations/:invitationId', authenticate, tenantContext, validate.allowBody([]), controller.remove);
router.get('/family-invitations', authenticate, tenantContext, controller.list);
router.post('/family-invitations/:invitationId/accept', authenticate, tenantContext, validate.allowBody([]), controller.accept);
router.post('/family-invitations/:invitationId/decline', authenticate, tenantContext, validate.allowBody([]), controller.decline);

module.exports = router;
