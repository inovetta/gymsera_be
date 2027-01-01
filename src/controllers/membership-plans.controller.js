const membershipPlanService = require('../services/membership-plan.service');
const { sendSuccess } = require('../utils/response.utils');
const { resolveBranchScope } = require('../utils/branchAccess.utils');
const accessService = require('../services/access.service');
const approvalService = require('../services/approval.service');
require('../services/commands');
const { hasAllBranches } = require('../utils/branchAccess.utils');

const performPlanAction = async (req, actionKey, payload, branchId) => {
  const organizationId = req.user.organizationId || req.tenantDb.organizationId;
  const grants = await hasAllBranches(req)
    ? accessService.ownerGrants()
    : await accessService.resolve(req.tenantDb, organizationId, req.user.id || req.user.sub, branchId || null);
  return approvalService.perform({
    tenantDb: req.tenantDb,
    organizationId,
    userId: req.user.id || req.user.sub,
    branchId: branchId || null,
    grants,
    req,
  }, actionKey, payload);
};

const sendPlanAction = (res, outcome, message, resultKey = 'plan') => {
  if (outcome.status === 'PENDING') {
    return sendSuccess(res, { status: 'PENDING', requestId: outcome.request.id, summary: outcome.request.summary }, 'Sent for approval.', 202);
  }
  return sendSuccess(res, { status: 'EXECUTED', [resultKey]: outcome.result }, message, 200);
};

const planAudienceScope = async (req, branchId = null) => {
  const access = require('../services/access.service');
  const branchAccess = require('../utils/branchAccess.utils');
  if (await branchAccess.hasAllBranches(req)) return 'BOTH';
  const branches = branchId ? [branchId] : (await req.tenantDb.models.Branch.findAll({ where: { status: 'ACTIVE' }, attributes: ['id'] })).map((b) => b.id);
  if (!branches.length) return 'DENY_ALL';
  const scopes = await Promise.all(branches.map(async (id) => (await access.resolve(req.tenantDb, req.user.organizationId || req.tenantDb.organizationId, req.user.id || req.user.sub, id)).genderScope));
  if (scopes.includes('BOTH')) return 'BOTH';
  return scopes.every((v) => v === 'FEMALE_ONLY') ? 'WOMEN' : scopes.every((v) => v === 'MALE_ONLY') ? 'MEN' : 'DENY_ALL';
};
const assertPlanAudienceScope = async (req, plan, writeAudience = null) => {
  const scope = await planAudienceScope(req, plan.branchId || null);
  if (scope === 'BOTH') return true;
  const audience = writeAudience || plan.audience;
  const visible = scope === 'WOMEN' ? ['WOMEN', 'EVERYONE'] : scope === 'MEN' ? ['MEN', 'EVERYONE'] : [];
  if (!visible.includes(audience) || (writeAudience && writeAudience !== scope)) {
    const err = require('../utils/response.utils').createError('Not found', 404, 'not_found');
    throw err;
  }
  return true;
};
const ensurePlanEditScope = async (req, planId) => {
  const plan = await req.tenantDb.models.MembershipPlan.findByPk(planId);
  if (!plan) throw require('../utils/response.utils').createError('Not found', 404, 'not_found');
  await assertPlanAudienceScope(req, plan, plan.audience);
  return plan;
};

// ── GET /membership-plans?businessId=<uuid>&branchId=<uuid> (public) ────────
const listPublic = async (req, res, next) => {
  try {
    const { businessId, branchId } = req.query;
    const result = await membershipPlanService.listPublic(businessId, branchId, req.user?.id || null);
    return sendSuccess(res, Array.isArray(result) ? { plans: result } : result);
  } catch (err) {
    next(err);
  }
};

// ── GET /membership-plans/:id?businessId=<uuid> (public) ───────────────────
const getPublic = async (req, res, next) => {
  try {
    const result = await membershipPlanService.getPublic(req.params.id, req.query.businessId, req.user?.id || null);
    return sendSuccess(res, result?.plan ? result : { plan: result });
  } catch (err) {
    next(err);
  }
};

// ── GET /membership-plans/host (auth + tenantContext) ─────────────────────────
const listForHost = async (req, res, next) => {
  try {
    const organizationId = req.user?.organizationId || req.tenantDb?.organizationId;
    const includeInactiveRaw = req.query.includeInactive;
    if (includeInactiveRaw !== undefined && !['true', 'false'].includes(String(includeInactiveRaw).toLowerCase())) {
      throw require('../utils/response.utils').createError('includeInactive must be true or false', 422, 'validation_failed');
    }
    const includeInactive = String(includeInactiveRaw).toLowerCase() === 'true';
    const scope = await resolveBranchScope(req, req.query.branchId, 'plans.view', 'plans');
    let memberUserId = null;
    if (req.query.forUserId) {
      try {
        await require('./users.controller').assertUserInTenant(req, req.query.forUserId);
      } catch (err) {
        if (err.statusCode === 404) throw require('../utils/response.utils').createError('Not found', 404, 'not_found');
        throw err;
      }
      const member = await require('../models/platform').User.findOne({ where: { id: req.query.forUserId, role: 'MEMBER' }, attributes: ['id'] });
      if (!member) throw require('../utils/response.utils').createError('Not found', 404, 'not_found');
      const memberBranches = await req.tenantDb.models.MemberSubscription.findAll({ where: { userId: member.id }, attributes: ['branchId'], raw: true });
      const visibleMemberBranches = await require('../utils/branchAccess.utils').branchIdsWithPermission(req, 'members.view');
      if (!memberBranches.some(({ branchId }) => branchId && (visibleMemberBranches === null || visibleMemberBranches.includes(branchId)))) {
        throw require('../utils/response.utils').createError('Not found', 404, 'not_found');
      }
      memberUserId = member.id;
    }
    const plans = await membershipPlanService.listForHost(req.tenantDb, scope.branchId, organizationId, scope.branchIds, req.query.audience || null, { includeInactive });
    const scopedPlans = [];
    for (const plan of (Array.isArray(plans) ? plans : [plans])) {
      try { await assertPlanAudienceScope(req, plan); scopedPlans.push(plan); } catch (err) { if (err.statusCode !== 404) throw err; }
    }
    if (memberUserId) {
      const audience = require('../services/membership-audience.service');
      await require('../services/effective-gender.service').resolveEffectiveGender(req.tenantDb.models, memberUserId, { staffManaged: true });
      const memberPlans = [];
      for (const plan of scopedPlans) {
        try {
          await audience.assertAudience(req.tenantDb.models, plan, memberUserId, { staffManaged: true });
          memberPlans.push(plan);
        } catch (err) {
          if (err.statusCode === 409 && ['plan_audience_mismatch', 'profile_gender_required'].includes(err.code)) continue;
          throw err;
        }
      }
      scopedPlans.splice(0, scopedPlans.length, ...memberPlans);
    }
    const permitted = await require('../utils/branchAccess.utils').branchIdsWithPermission(req, 'plans.pricing.manage');
    const branches = await req.tenantDb.models.Branch.count({ where: { status: 'ACTIVE' } });
    const setActions = async (plan) => {
      const planBranchId = plan.branchId || null;
      const branchPermission = permitted === null || (planBranchId ? permitted.includes(planBranchId) : permitted.length === branches);
      const audienceScope = await planAudienceScope(req, planBranchId);
      const audiencePermission = audienceScope === 'BOTH' || plan.audience === audienceScope;
      const allowed = branchPermission && audiencePermission;
      const actionReason = !audiencePermission ? 'not_found' : 'permission_denied';
      const action = (isAllowed, reasonCode = actionReason) => ({ allowed: isAllowed, reasonCode: isAllowed ? null : reasonCode });
      const optionActions = {};
      for (const option of plan.pricingOptions || []) {
        const referenced = (await Promise.all([
          req.tenantDb.models.MembershipPricingSnapshot.count({ where: { pricingOptionId: option.id } }),
          req.tenantDb.models.MembershipPriceQuote.count({ where: { pricingOptionId: option.id, consumedAt: null, expiresAt: { [require('sequelize').Op.gt]: new Date() } } }),
        ])).some((count) => count > 0);
        optionActions[option.id] = {
          edit: action(allowed), deactivate: action(allowed), duplicate: action(allowed),
          archive: action(allowed && !referenced, allowed ? (referenced ? 'referenced' : null) : actionReason),
        };
        option.allowedActions = optionActions[option.id];
      }
      const pricingActions = {
        add: action(allowed), edit: action(allowed), deactivate: action(allowed),
        duplicate: action(allowed), archive: action(allowed),
      };
      if (typeof plan.setDataValue === 'function') plan.setDataValue('allowedActions', { pricingOptions: pricingActions, pricingOptionsById: optionActions });
      else plan.allowedActions = { pricingOptions: pricingActions, pricingOptionsById: optionActions };
    };
    await Promise.all(scopedPlans.map(setActions));
    const branchIdsForMeta = scope.branchId ? [scope.branchId] : (scope.branchIds || []);
    const staffScopes = await Promise.all(branchIdsForMeta.map(async (id) => (await require('../services/access.service').resolve(req.tenantDb, req.user.organizationId || req.tenantDb.organizationId, req.user.id || req.user.sub, id)).genderScope));
    const genderScope = staffScopes.length && staffScopes.every((value) => value === 'FEMALE_ONLY') ? 'WOMEN' : staffScopes.length && staffScopes.every((value) => value === 'MALE_ONLY') ? 'MEN' : null;
    return sendSuccess(res, { plans: scopedPlans, meta: { genderScope } });
  } catch (err) {
    next(err);
  }
};

// ── POST /membership-plans (auth + GYM_HOST|BRANCH_MANAGER + tenantContext) ──
const createPlan = async (req, res, next) => {
  try {
    const branchId = req.body.branchId || (await req.tenantDb.models.Branch.findOne({ where: { status: 'ACTIVE' }, order: [['createdAt', 'ASC']], attributes: ['id'] }))?.id;
    await assertPlanAudienceScope(req, { branchId: req.body.branchId || branchId, audience: req.body.audience || 'EVERYONE' }, req.body.audience || 'EVERYONE');
    const outcome = await performPlanAction(req, 'plans.create', { ...req.body, branchId }, branchId);
    if (outcome.status === 'PENDING') return sendPlanAction(res, outcome, 'Plan created successfully');
    return sendSuccess(res, { plan: outcome.result }, 'Plan created successfully', 201);
  } catch (err) {
    next(err);
  }
};

// ── PATCH /membership-plans/:id ───────────────────────────────────────────────
const updatePlan = async (req, res, next) => {
  try {
    const existing = await req.tenantDb.models.MembershipPlan.findByPk(req.params.id);
    if (!existing) throw require('../utils/response.utils').createError('Not found', 404, 'not_found');
    await assertPlanAudienceScope(req, existing, req.body.audience === undefined ? existing.audience : req.body.audience);
    const hasPriceChange = ['price', 'joiningFee', 'securityFee'].some((key) => req.body[key] !== undefined);
    const actionKey = hasPriceChange ? 'plans.price.update' : 'plans.update';
    const outcome = await performPlanAction(req, actionKey, { planId: existing.id, operation: 'update', patch: req.body }, existing.branchId);
    if (outcome.status === 'PENDING') return sendPlanAction(res, outcome, 'Plan updated successfully');
    return sendSuccess(res, { plan: outcome.result }, 'Plan updated successfully');
  } catch (err) {
    next(err);
  }
};

// ── DELETE /membership-plans/:id (GYM_HOST only) ─────────────────────────────
const deletePlan = async (req, res, next) => {
  try {
    const existing = await ensurePlanEditScope(req, req.params.id);
    const outcome = await performPlanAction(req, 'plans.archive', { planId: existing.id }, existing.branchId);
    if (outcome.status === 'PENDING') return sendPlanAction(res, outcome, 'Plan archived successfully', 'result');
    return sendSuccess(res, outcome.result);
  } catch (err) {
    next(err);
  }
};

// ── POST /membership-plans/:id/status — toggle ACTIVE / INACTIVE ──────────────
const toggleStatus = async (req, res, next) => {
  try {
    const existing = await ensurePlanEditScope(req, req.params.id);
    const outcome = await performPlanAction(req, 'plans.update', { planId: existing.id, operation: 'status' }, existing.branchId);
    if (outcome.status === 'PENDING') return sendPlanAction(res, outcome, 'Plan status updated');
    return sendSuccess(res, { plan: outcome.result }, `Plan is now ${outcome.result.status}`);
  } catch (err) {
    next(err);
  }
};

// ── POST /membership-plans/:id/public — toggle traveller visibility ────────────
const togglePublic = async (req, res, next) => {
  try {
    const existing = await ensurePlanEditScope(req, req.params.id);
    const outcome = await performPlanAction(req, 'plans.update', { planId: existing.id, operation: 'public' }, existing.branchId);
    if (outcome.status === 'PENDING') return sendPlanAction(res, outcome, 'Plan visibility updated');
    return sendSuccess(res, { plan: outcome.result, isPublic: outcome.result.isPublic }, outcome.result.isPublic ? 'Plan is now visible to travellers' : 'Plan is now hidden from travellers');
  } catch (err) {
    next(err);
  }
};

// ── POST /membership-plans/:id/featured — set as "Starting from" price plan ───
const setFeatured = async (req, res, next) => {
  try {
    const existing = await ensurePlanEditScope(req, req.params.id);
    const outcome = await performPlanAction(req, 'plans.update', { planId: existing.id, operation: 'featured' }, existing.branchId);
    if (outcome.status === 'PENDING') return sendPlanAction(res, outcome, 'Plan featured status updated');
    return sendSuccess(res, { plan: outcome.result, isFeatured: outcome.result.isFeatured }, outcome.result.isFeatured ? 'Plan set as the featured "Starting from" price' : 'Plan unfeatured — starting price reverts to cheapest public plan');
  } catch (err) {
    next(err);
  }
};

// ── POST /membership-plans/:id/poster — upload plan poster ───────────────────
const uploadPoster = async (req, res, next) => {
  try {
    const existing = await ensurePlanEditScope(req, req.params.id);
    if (!req.file) {
      const err = new Error('Image file is required');
      err.statusCode = 422;
      return next(err);
    }

    // Store the uploaded public object first; approval only changes the plan URL.
    const storageService = require('../services/storage.service');
    const posterUrl = await storageService.uploadImage(req.file.buffer, req.file.mimetype, 'plans/posters', `plan-${existing.id}-${Date.now()}`);
    const outcome = await performPlanAction(req, 'plans.update', { planId: existing.id, operation: 'posterUrl', posterUrl }, existing.branchId);
    if (outcome.status === 'PENDING') return sendPlanAction(res, outcome, 'Poster updated');
    // Preserve the legacy direct-upload response: clients read data.posterUrl.
    return sendSuccess(res, outcome.result, 'Poster updated');
  } catch (err) {
    next(err);
  }
};

module.exports = { listPublic, getPublic, listForHost, createPlan, updatePlan, deletePlan, toggleStatus, togglePublic, setFeatured, uploadPoster, planAudienceScope, assertPlanAudienceScope };


const attachOptionAudience = async (req, option) => {
  const plan = await req.tenantDb.models.MembershipPlan.findByPk(req.params.planId, { attributes: ['audience'] });
  if (option?.setDataValue) { option.setDataValue('audience', plan?.audience || 'EVERYONE'); option.setDataValue('displayName', option.label); }
  else if (option) { option.audience = plan?.audience || 'EVERYONE'; option.displayName = option.label; }
  return option;
};
const ensureOptionPlanScope = async (req, write = false) => {
  const plan = await req.tenantDb.models.MembershipPlan.findByPk(req.params.planId);
  if (!plan) throw require('../utils/response.utils').createError('Not found', 404, 'not_found');
  if (write && !(await hasAllBranches(req))) {
    const grants = await accessService.resolve(
      req.tenantDb,
      req.user.organizationId || req.tenantDb.organizationId,
      req.user.id || req.user.sub,
      plan.branchId || null
    );
    if (!grants.has('plans.pricing.manage')) {
      throw require('../utils/response.utils').createError('You do not have permission to manage pricing here', 403);
    }
  }
  await assertPlanAudienceScope(req, plan, write ? plan.audience : null);
  return plan;
};
const listPricingOptions = async (req, res, next) => { try { await ensureOptionPlanScope(req); const pricingOptions = await membershipPlanService.listPricingOptions(req.tenantDb, req.params.planId); const action = { allowed: true, reasonCode: null }; for (const option of pricingOptions) { option.setDataValue('audience', (await req.tenantDb.models.MembershipPlan.findByPk(req.params.planId, { attributes: ['audience'] }))?.audience || 'EVERYONE'); option.setDataValue('displayName', option.label); const inUse = await req.tenantDb.models.MembershipPricingSnapshot.count({ where: { pricingOptionId: option.id } }); option.setDataValue('allowedActions', { edit: action, deactivate: action, duplicate: action, archive: inUse ? { allowed: false, reasonCode: 'referenced' } : action }); } return sendSuccess(res, { pricingOptions }); } catch (err) { next(err); } };
const createPricingOption = async (req, res, next) => { try { await ensureOptionPlanScope(req, true); const pricingOption = await membershipPlanService.createPricingOption(req.tenantDb, req.params.planId, req.body, req.user?.id); await attachOptionAudience(req, pricingOption); return sendSuccess(res, { pricingOption }, 'Pricing option created', 201); } catch (err) { next(err); } };
const updatePricingOption = async (req, res, next) => { try { await ensureOptionPlanScope(req, true); const pricingOption = await membershipPlanService.updatePricingOption(req.tenantDb, req.params.planId, req.params.optionId, req.body, req.user?.id); await attachOptionAudience(req, pricingOption); return sendSuccess(res, { pricingOption }); } catch (err) { next(err); } };
const statusPricingOption = (status) => async (req, res, next) => { try { await ensureOptionPlanScope(req, true); const pricingOption = await membershipPlanService.changePricingOptionStatus(req.tenantDb, req.params.planId, req.params.optionId, status, req.user?.id); await attachOptionAudience(req, pricingOption); return sendSuccess(res, { pricingOption }); } catch (err) { next(err); } };
const duplicatePricingOption = async (req, res, next) => { try { await ensureOptionPlanScope(req, true); const pricingOption = await membershipPlanService.duplicatePricingOption(req.tenantDb, req.params.planId, req.params.optionId, req.body, req.user?.id); await attachOptionAudience(req, pricingOption); return sendSuccess(res, { pricingOption }, 'Pricing option duplicated', 201); } catch (err) { next(err); } };
const previewPricingOption = async (req, res, next) => { try { await ensureOptionPlanScope(req); const quote = await membershipPlanService.previewPricingOption(req.tenantDb, req.params.planId, req.query.pricingOptionId, req.query.branchId); return sendSuccess(res, { quote }); } catch (err) { next(err); } };
module.exports.listPricingOptions = listPricingOptions;
module.exports.createPricingOption = createPricingOption;
module.exports.updatePricingOption = updatePricingOption;
module.exports.deactivatePricingOption = statusPricingOption('INACTIVE');
module.exports.archivePricingOption = statusPricingOption('ARCHIVED');
module.exports.duplicatePricingOption = duplicatePricingOption;
module.exports.previewPricingOption = previewPricingOption;
