const { Router } = require('express');
const authenticate = require('../middleware/authenticate');
const tenantContext = require('../middleware/tenantContext');
const can = require('../middleware/can');
const validate = require('../middleware/validate');
const validators = require('../validators/referral.validator');
const controller = require('../controllers/referral.controller');

const router = Router();
const team = [authenticate, tenantContext.forTeamRoutes, can.attachGrants()];

router.get('/host/referrals/programme', ...team, can.atAnyBranch('referrals.view'), validate(validators.programmeRead), controller.getProgramme);
router.put('/host/referrals/programme', ...team, can.atAnyBranch('referrals.manage'), validate.strict(validators.programmeWrite, { stage: 1 }), controller.putProgramme);
router.get('/host/referrals/partners', ...team, can.atAnyBranch('referrals.view'), validate(validators.partnerList), controller.getPartners);
router.post('/host/referrals/partners', ...team, can.atAnyBranch('referrals.manage'), validate.strict(validators.partnerCreate, { stage: 1 }), controller.postPartner);
router.get('/host/referrals/partners/:partnerId', ...team, can.atAnyBranch('referrals.view'), validate(validators.partnerDetail), controller.getPartner);
router.patch('/host/referrals/partners/:partnerId', ...team, can.atAnyBranch('referrals.manage'), validate.strict(validators.partnerUpdate, { stage: 1 }), controller.patchPartner);
router.post('/host/referrals/partners/:partnerId/suspend', ...team, can.atAnyBranch('referrals.manage'), validate.strict(validators.partnerReason, { stage: 1 }), controller.suspendPartner);
router.post('/host/referrals/partners/:partnerId/end', ...team, can.atAnyBranch('referrals.manage'), validate.strict(validators.partnerReason, { stage: 1 }), controller.endPartner);
router.post('/host/referrals/partners/:partnerId/invitations', ...team, can.atAnyBranch('referrals.manage'), validate.strict(validators.invitationCreate, { allow: ['contact'], stage: 1 }), controller.staffInvitation);
router.post('/host/referrals/invitations/:invitationId/cancel', ...team, can.atAnyBranch('referrals.manage'), validate.strict(validators.invitationCancel, { stage: 1 }), controller.cancelInvitation);
router.get('/host/referrals/report', ...team, can.atAnyBranch('referrals.view'), validate(validators.report), controller.report);

router.get('/me/referrals', authenticate, tenantContext.forMemberRoutes, controller.me);
router.post('/me/referrals/invitations', authenticate, tenantContext.forMemberRoutes, validate.strict(validators.invitationCreate, { allow: ['contact'], stage: 1 }), controller.createMyInvitation);
router.get('/me/referrals/offer', authenticate, tenantContext.forMemberRoutes, validate(validators.offer), controller.getOffer);

module.exports = router;
