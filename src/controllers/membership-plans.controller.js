const membershipPlanService = require('../services/membership-plan.service');
const { sendSuccess } = require('../utils/response.utils');
const { resolveBranchScope } = require('../utils/branchAccess.utils');

// ── GET /membership-plans?businessId=<uuid>&branchId=<uuid> (public) ────────
const listPublic = async (req, res, next) => {
  try {
    const { businessId, branchId } = req.query;
    const plans = await membershipPlanService.listPublic(businessId, branchId);
    return sendSuccess(res, { plans });
  } catch (err) {
    next(err);
  }
};

// ── GET /membership-plans/:id?businessId=<uuid> (public) ───────────────────
const getPublic = async (req, res, next) => {
  try {
    const plan = await membershipPlanService.getPublic(req.params.id, req.query.businessId);
    return sendSuccess(res, { plan });
  } catch (err) {
    next(err);
  }
};

// ── GET /membership-plans/host (auth + tenantContext) ─────────────────────────
const listForHost = async (req, res, next) => {
  try {
    const organizationId = req.user?.organizationId || req.tenantDb?.organizationId;
    const scope = await resolveBranchScope(req, req.query.branchId, 'plans.view', 'plans');
    const plans = await membershipPlanService.listForHost(req.tenantDb, scope.branchId, organizationId, scope.branchIds);
    const permitted = await require('../utils/branchAccess.utils').branchIdsWithPermission(req, 'plans.pricing.manage');
    const branches = await req.tenantDb.models.Branch.count({ where: { status: 'ACTIVE' } });
    const setActions = async (plan) => {
      const planBranchId = plan.branchId || null;
      const allowed = permitted === null || (planBranchId ? permitted.includes(planBranchId) : permitted.length === branches);
      const action = (isAllowed, reasonCode = null) => ({ allowed: isAllowed, reasonCode: isAllowed ? null : reasonCode });
      const optionActions = {};
      for (const option of plan.pricingOptions || []) {
        const referenced = (await Promise.all([
          req.tenantDb.models.MembershipPricingSnapshot.count({ where: { pricingOptionId: option.id } }),
          req.tenantDb.models.MembershipPriceQuote.count({ where: { pricingOptionId: option.id, consumedAt: null, expiresAt: { [require('sequelize').Op.gt]: new Date() } } }),
        ])).some((count) => count > 0);
        optionActions[option.id] = {
          edit: action(allowed, 'permission_denied'), deactivate: action(allowed, 'permission_denied'), duplicate: action(allowed, 'permission_denied'),
          archive: action(allowed && !referenced, allowed ? (referenced ? 'referenced' : null) : 'permission_denied'),
        };
        option.allowedActions = optionActions[option.id];
      }
      if (typeof plan.setDataValue === 'function') plan.setDataValue('allowedActions', { pricingOptions: { add: action(allowed, 'permission_denied'), edit: action(allowed, 'permission_denied'), deactivate: action(allowed, 'permission_denied'), duplicate: action(allowed, 'permission_denied'), archive: action(allowed, 'permission_denied') }, pricingOptionsById: optionActions });
      else plan.allowedActions = { pricingOptions: { add: action(allowed, 'permission_denied'), edit: action(allowed, 'permission_denied'), deactivate: action(allowed, 'permission_denied'), duplicate: action(allowed, 'permission_denied'), archive: action(allowed, 'permission_denied') }, pricingOptionsById: optionActions };
    };
    await Promise.all((Array.isArray(plans) ? plans : [plans]).map(setActions));
    return sendSuccess(res, { plans });
  } catch (err) {
    next(err);
  }
};

// ── POST /membership-plans (auth + GYM_HOST|BRANCH_MANAGER + tenantContext) ──
const createPlan = async (req, res, next) => {
  try {
    const plan = await membershipPlanService.createPlan(req.tenantDb, req.body);
    return sendSuccess(res, { plan }, 'Plan created successfully', 201);
  } catch (err) {
    next(err);
  }
};

// ── PATCH /membership-plans/:id ───────────────────────────────────────────────
const updatePlan = async (req, res, next) => {
  try {
    const plan = await membershipPlanService.updatePlan(req.tenantDb, req.params.id, req.body);
    return sendSuccess(res, { plan }, 'Plan updated successfully');
  } catch (err) {
    next(err);
  }
};

// ── DELETE /membership-plans/:id (GYM_HOST only) ─────────────────────────────
const deletePlan = async (req, res, next) => {
  try {
    const result = await membershipPlanService.deletePlan(req.tenantDb, req.params.id);
    return sendSuccess(res, result);
  } catch (err) {
    next(err);
  }
};

// ── POST /membership-plans/:id/status — toggle ACTIVE / INACTIVE ──────────────
const toggleStatus = async (req, res, next) => {
  try {
    const plan = await membershipPlanService.toggleStatus(req.tenantDb, req.params.id);
    return sendSuccess(res, { plan }, `Plan is now ${plan.status}`);
  } catch (err) {
    next(err);
  }
};

// ── POST /membership-plans/:id/public — toggle traveller visibility ────────────
const togglePublic = async (req, res, next) => {
  try {
    const plan = await membershipPlanService.togglePublic(req.tenantDb, req.params.id);
    const msg = plan.isPublic ? 'Plan is now visible to travellers' : 'Plan is now hidden from travellers';
    return sendSuccess(res, { plan, isPublic: plan.isPublic }, msg);
  } catch (err) {
    next(err);
  }
};

// ── POST /membership-plans/:id/featured — set as "Starting from" price plan ───
const setFeatured = async (req, res, next) => {
  try {
    const plan = await membershipPlanService.setFeatured(req.tenantDb, req.params.id);
    const msg = plan.isFeatured
      ? 'Plan set as the featured "Starting from" price'
      : 'Plan unfeatured — starting price reverts to cheapest public plan';
    return sendSuccess(res, { plan, isFeatured: plan.isFeatured }, msg);
  } catch (err) {
    next(err);
  }
};

// ── POST /membership-plans/:id/poster — upload plan poster ───────────────────
const uploadPoster = async (req, res, next) => {
  try {
    if (!req.file) {
      const err = new Error('Image file is required');
      err.statusCode = 422;
      return next(err);
    }

    // NEW-223: the service stores the image (it only saved a made-up path before).
    const result = await membershipPlanService.updatePoster(req.tenantDb, req.params.id, req.file);
    return sendSuccess(res, result, 'Poster updated');
  } catch (err) {
    next(err);
  }
};

module.exports = { listPublic, getPublic, listForHost, createPlan, updatePlan, deletePlan, toggleStatus, togglePublic, setFeatured, uploadPoster };


const listPricingOptions = async (req, res, next) => { try { const pricingOptions = await membershipPlanService.listPricingOptions(req.tenantDb, req.params.planId); const action = { allowed: true, reasonCode: null }; for (const option of pricingOptions) { const inUse = await req.tenantDb.models.MembershipPricingSnapshot.count({ where: { pricingOptionId: option.id } }); option.setDataValue('allowedActions', { edit: action, deactivate: action, duplicate: action, archive: inUse ? { allowed: false, reasonCode: 'referenced' } : action }); } return sendSuccess(res, { pricingOptions }); } catch (err) { next(err); } };
const createPricingOption = async (req, res, next) => { try { const pricingOption = await membershipPlanService.createPricingOption(req.tenantDb, req.params.planId, req.body, req.user?.id); return sendSuccess(res, { pricingOption }, 'Pricing option created', 201); } catch (err) { next(err); } };
const updatePricingOption = async (req, res, next) => { try { const pricingOption = await membershipPlanService.updatePricingOption(req.tenantDb, req.params.planId, req.params.optionId, req.body, req.user?.id); return sendSuccess(res, { pricingOption }); } catch (err) { next(err); } };
const statusPricingOption = (status) => async (req, res, next) => { try { const pricingOption = await membershipPlanService.changePricingOptionStatus(req.tenantDb, req.params.planId, req.params.optionId, status, req.user?.id); return sendSuccess(res, { pricingOption }); } catch (err) { next(err); } };
const duplicatePricingOption = async (req, res, next) => { try { const pricingOption = await membershipPlanService.duplicatePricingOption(req.tenantDb, req.params.planId, req.params.optionId, req.body, req.user?.id); return sendSuccess(res, { pricingOption }, 'Pricing option duplicated', 201); } catch (err) { next(err); } };
const previewPricingOption = async (req, res, next) => { try { const quote = await membershipPlanService.previewPricingOption(req.tenantDb, req.params.planId, req.query.pricingOptionId, req.query.branchId); return sendSuccess(res, { quote }); } catch (err) { next(err); } };
module.exports.listPricingOptions = listPricingOptions;
module.exports.createPricingOption = createPricingOption;
module.exports.updatePricingOption = updatePricingOption;
module.exports.deactivatePricingOption = statusPricingOption('INACTIVE');
module.exports.archivePricingOption = statusPricingOption('ARCHIVED');
module.exports.duplicatePricingOption = duplicatePricingOption;
module.exports.previewPricingOption = previewPricingOption;
