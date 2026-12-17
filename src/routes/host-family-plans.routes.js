const { Router } = require('express');
const authenticate = require('../middleware/authenticate');
const tenantContext = require('../middleware/tenantContext');
const can = require('../middleware/can');
const validate = require('../middleware/validate');
const accessService = require('../services/access.service');
const { hasAllBranches } = require('../utils/branchAccess.utils');
const { createError } = require('../utils/response.utils');
const controller = require('../controllers/family-plans.controller');

const router = Router();
const bodyFields = ['branchId', 'name', 'pricingOptionId', 'pricingMethod', 'pricingRules', 'capacity', 'minMembers', 'maxMembers', 'allowUnderfilledActivation', 'status'];

const canForFamilyPlan = (permissionKey) => async (req, _res, next) => {
  try {
    const plan = await req.tenantDb.models.FamilyMembershipPlan.findOne({ where: { id: req.params.planId }, order: [['id', 'ASC']] });
    if (!plan) return next(createError('Family plan not found', 404, 'family_plan_not_found'));
    const organizationId = req.tenantDb.organizationId || req.user.organizationId;
    const userId = req.user.id || req.user.sub;
    const owner = await hasAllBranches(req);
    const grants = owner ? accessService.ownerGrants() : await accessService.resolve(req.tenantDb, organizationId, userId, plan.branchId);
    if (!grants.has(permissionKey)) return next(createError('You do not have permission to access family plans here', 403, 'permission_denied'));
    req.grants = grants;
    req.branchId = plan.branchId;
    return next();
  } catch (err) { return next(err); }
};

router.get('/family-plans', authenticate, tenantContext, can.atAnyBranch('family.view'), controller.list);
router.get('/family-plans/:planId', authenticate, tenantContext, canForFamilyPlan('family.view'), controller.get);
router.post('/family-plans', authenticate, tenantContext, can('family.manage', { branch: 'body.branchId' }), validate.allowBody(bodyFields), controller.create);
router.patch('/family-plans/:planId', authenticate, tenantContext, canForFamilyPlan('family.manage'), validate.allowBody(bodyFields.filter((field) => field !== 'branchId')), controller.update);

module.exports = router;
