const { Router } = require('express');
const authenticate = require('../middleware/authenticate');
const tenantContext = require('../middleware/tenantContext');
const validate = require('../middleware/validate');
const controller = require('../controllers/family-invitations.controller');
const access = require('../services/access.service');
const { createError } = require('../utils/response.utils');

const router = Router();
const staffQuoteAccess = async (req, _res, next) => {
  try {
    let branchId = req.body.branchId || req.branchId;
    if (req.body.familyId) {
      const family = await req.tenantDb.models.FamilySubscription.findOne({ where: { id: req.body.familyId }, order: [['id', 'ASC']] });
      if (!family) return next(createError('Family not found.', 404, 'family_not_found'));
      branchId = family.branchId;
    }
    if (!branchId) return next(createError('branchId is required.', 422, 'validation_failed'));
    const grants = await access.resolve(req.tenantDb, req.tenantDb.organizationId || req.user.organizationId, req.user.id || req.user.sub, branchId);
    if (!grants.has('members.create')) return next(createError('Member creation permission is required.', 403, 'permission_denied'));
    req.grants = grants;
    req.branchId = branchId;
    return next();
  } catch (err) { return next(err); }
};
router.post('/families/staff/quote', authenticate, tenantContext, validate.allowBody(['familyId', 'familyPlanId', 'pricingOptionId', 'branchId', 'primaryMemberId', 'members', 'concession']), staffQuoteAccess, controller.staffQuote);
router.post('/families/:familyId/members/contactless', authenticate, tenantContext, validate.allowBody(['slotNumber', 'relationship', 'contactlessMember', 'deskConsent']), controller.addDeskMember);
module.exports = router;
