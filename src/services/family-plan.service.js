const { Op } = require('sequelize');
const { createError } = require('../utils/response.utils');

const METHODS = new Set(['PERCENT_BY_SIZE', 'FIXED_PACKAGE_BY_SIZE_AND_DURATION', 'PRIMARY_PLUS_PER_ADDITIONAL']);

const validateRules = (input) => {
  const { capacity, minMembers = capacity, maxMembers = capacity, pricingMethod, pricingRules } = input || {};
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 200
    || !Number.isInteger(minMembers) || minMembers < 1 || minMembers > capacity
    || !Number.isInteger(maxMembers) || maxMembers < minMembers || maxMembers > capacity) {
    throw createError('Family member limits must satisfy 1 <= minMembers <= maxMembers <= capacity <= 200.', 422, 'family_member_limits_invalid');
  }
  if (!METHODS.has(pricingMethod) || !Array.isArray(pricingRules) || pricingRules.length === 0) {
    throw createError('A supported pricing method and at least one pricing rule are required.', 422, 'family_pricing_rules_invalid');
  }
  const rules = pricingRules.map((rule) => ({ ...rule }));
  if (pricingMethod === 'PERCENT_BY_SIZE') {
    const sorted = rules.sort((a, b) => a.minMembers - b.minMembers);
    let previousMax = 0;
    for (const rule of sorted) {
      if (!Number.isInteger(rule.minMembers) || !Number.isInteger(rule.maxMembers)
        || rule.minMembers < minMembers || rule.maxMembers > maxMembers || rule.minMembers > rule.maxMembers
        || rule.minMembers <= previousMax || !Number.isFinite(rule.percent) || rule.percent < 0 || rule.percent > 100) {
        throw createError('Family percentage rules must be valid, non-overlapping size ranges.', 422, 'family_pricing_rules_invalid');
      }
      previousMax = rule.maxMembers;
    }
    if (sorted[0]?.minMembers !== minMembers || sorted[sorted.length - 1]?.maxMembers !== maxMembers
      || sorted.some((rule, index) => index > 0 && rule.minMembers !== sorted[index - 1].maxMembers + 1)) {
      throw createError('Family percentage rules must cover every purchasable member count.', 422, 'family_pricing_rules_invalid');
    }
  } else if (pricingMethod === 'FIXED_PACKAGE_BY_SIZE_AND_DURATION') {
    const keys = new Set();
    for (const rule of rules) {
      const key = `${rule.memberCount}:${rule.durationUnit}:${rule.durationValue}`;
      if (!Number.isInteger(rule.memberCount) || rule.memberCount < minMembers || rule.memberCount > maxMembers
        || !['DAY', 'WEEK', 'MONTH', 'YEAR'].includes(rule.durationUnit)
        || !Number.isInteger(rule.durationValue) || rule.durationValue < 1
        || !Number.isFinite(rule.amount) || rule.amount <= 0 || keys.has(key)) {
        throw createError('Fixed family package rules must have unique valid sizes, durations and positive amounts.', 422, 'family_pricing_rules_invalid');
      }
      keys.add(key);
    }
  } else {
    for (const rule of rules) {
      if (!['DAY', 'WEEK', 'MONTH', 'YEAR'].includes(rule.durationUnit)
        || !Number.isInteger(rule.durationValue) || rule.durationValue < 1
        || !Number.isFinite(rule.primaryAmount) || rule.primaryAmount <= 0
        || !Number.isFinite(rule.perAdditionalAmount) || rule.perAdditionalAmount <= 0) {
        throw createError('Family primary and additional prices and duration must be positive.', 422, 'family_pricing_rules_invalid');
      }
    }
  }
  return { capacity, minMembers, maxMembers, pricingMethod, pricingRules: rules };
};

const assertPlanBranch = (req, plan) => {
  if (!plan || !req.grants?.has('family.manage')) throw createError('Family plan not found', 404, 'family_plan_not_found');
  if (!req.grants.isOwner && plan.branchId !== req.branchId) throw createError('Family plan not found', 404, 'family_plan_not_found');
};

const create = async (req, input) => {
  if (typeof input.name !== 'string' || !input.name.trim() || input.name.trim().length > 160) {
    throw createError('Family plan name is required and must be at most 160 characters.', 422, 'family_plan_name_invalid');
  }
  if (input.status !== undefined && !['DRAFT', 'ACTIVE', 'INACTIVE'].includes(input.status)) {
    throw createError('Family plan status is invalid.', 422, 'family_plan_status_invalid');
  }
  const values = validateRules(input);
  const { Branch, MembershipPricingOption, MembershipPlan, FamilyMembershipPlan } = req.tenantDb.models;
  const branch = await Branch.findOne({ where: { id: input.branchId, status: 'ACTIVE' }, order: [['id', 'ASC']] });
  if (!branch) throw createError('Branch not found', 404, 'branch_not_found');
  const option = await MembershipPricingOption.findOne({ where: { id: input.pricingOptionId, membershipType: 'FAMILY', status: 'ACTIVE' }, order: [['id', 'ASC']] });
  if (!option) throw createError('An active FAMILY pricing option is required.', 422, 'family_pricing_option_required');
  const plan = await MembershipPlan.findOne({ where: { id: option.membershipPlanId, isDeactivated: false, status: 'ACTIVE', [Op.or]: [{ branchId: branch.id }, { branchId: null, businessId: branch.businessId }] }, order: [['id', 'ASC']] });
  if (!plan) throw createError('Pricing option is not available for this branch.', 422, 'family_pricing_option_branch_mismatch');
  await require('../controllers/membership-plans.controller').assertPlanAudienceScope(req, plan);
  return FamilyMembershipPlan.create({ ...values, branchId: branch.id, pricingOptionId: option.id, name: String(input.name || '').trim(), allowUnderfilledActivation: input.allowUnderfilledActivation === true, status: input.status || 'DRAFT', createdBy: req.user.id });
};

const list = async (req, { branchId, status } = {}) => {
  const { FamilyMembershipPlan } = req.tenantDb.models;
  const forSale = req.query?.forSale === 'true';
  const where = {};
  if (branchId) where.branchId = branchId;
  else if (Array.isArray(req.permittedBranchIds)) where.branchId = { [Op.in]: req.permittedBranchIds };
  if (forSale) where.status = 'ACTIVE';
  else if (status) where.status = status;
  if (!req.grants?.isOwner && !branchId && !where.branchId) return [];
  const plans = await FamilyMembershipPlan.findAll({ where, order: [['createdAt', 'DESC'], ['id', 'ASC']] });
  const visible = [];
  for (const familyPlan of plans) {
    const option = await req.tenantDb.models.MembershipPricingOption.findOne({ where: { id: familyPlan.pricingOptionId, membershipType: 'FAMILY', ...(forSale ? { status: 'ACTIVE' } : {}) }, order: [['id', 'ASC']] });
    const membershipPlan = option && await req.tenantDb.models.MembershipPlan.findOne({ where: { id: option.membershipPlanId, ...(forSale ? { status: 'ACTIVE', isDeactivated: false } : {}) }, order: [['id', 'ASC']] });
    if (!membershipPlan) continue;
    try {
      await require('../controllers/membership-plans.controller').assertPlanAudienceScope(req, membershipPlan);
      if (!forSale) visible.push(familyPlan);
      else {
        const currency = (await req.tenantDb.models.Branch.findOne({ where: { id: familyPlan.branchId }, order: [['id', 'ASC']], attributes: ['currency'] }))?.currency || 'PKR';
        const summary = (Array.isArray(familyPlan.pricingRules) ? familyPlan.pricingRules : []).map((rule) => {
          if (familyPlan.pricingMethod === 'PERCENT_BY_SIZE') return `${Number(rule.percent)}% off for ${require('../utils/family-plan.utils').memberRangeLabel(rule.minMembers, rule.maxMembers)}`;
          if (familyPlan.pricingMethod === 'FIXED_PACKAGE_BY_SIZE_AND_DURATION') return `${currency} ${Number(rule.amount).toLocaleString('en')} for ${rule.memberCount} members / ${rule.durationValue} ${String(rule.durationUnit).toLowerCase()}`;
          return `${currency} ${Number(rule.primaryAmount).toLocaleString('en')} for the first member + ${currency} ${Number(rule.perAdditionalAmount).toLocaleString('en')} per additional member / ${String(rule.durationUnit).toLowerCase()}`;
        });
        visible.push({ id: familyPlan.id, name: familyPlan.name, branchId: familyPlan.branchId, pricingOptionId: familyPlan.pricingOptionId, capacity: familyPlan.capacity, minMembers: familyPlan.minMembers, maxMembers: familyPlan.maxMembers, allowUnderfilledActivation: familyPlan.allowUnderfilledActivation, pricingMethod: familyPlan.pricingMethod, pricingRules: familyPlan.pricingRules, summary });
      }
    } catch (err) {
      if (err.statusCode !== 404) throw err;
    }
  }
  return visible;
};

const get = async (req, id) => {
  const familyPlan = await req.tenantDb.models.FamilyMembershipPlan.findOne({ where: { id }, order: [['id', 'ASC']] });
  if (!familyPlan || !req.grants?.has('family.view') || (!req.grants.isOwner && familyPlan.branchId !== req.branchId)) {
    throw createError('Family plan not found', 404, 'family_plan_not_found');
  }
  const option = await req.tenantDb.models.MembershipPricingOption.findOne({ where: { id: familyPlan.pricingOptionId, membershipType: 'FAMILY' }, order: [['id', 'ASC']] });
  const membershipPlan = option && await req.tenantDb.models.MembershipPlan.findOne({ where: { id: option.membershipPlanId }, order: [['id', 'ASC']] });
  if (!membershipPlan) throw createError('Family plan not found', 404, 'family_plan_not_found');
  await require('../controllers/membership-plans.controller').assertPlanAudienceScope(req, membershipPlan);
  return { plan: familyPlan, pricingOptions: [option], branch: await req.tenantDb.models.Branch.findOne({ where: { id: familyPlan.branchId }, order: [['id', 'ASC']] }) };
};

const update = async (req, id, input) => {
  const { FamilyMembershipPlan } = req.tenantDb.models;
  const plan = await FamilyMembershipPlan.findOne({ where: { id }, order: [['id', 'ASC']] });
  assertPlanBranch(req, plan);
  if (input.name !== undefined && (typeof input.name !== 'string' || !input.name.trim() || input.name.trim().length > 160)) {
    throw createError('Family plan name must be at most 160 characters.', 422, 'family_plan_name_invalid');
  }
  if (input.status !== undefined && !['DRAFT', 'ACTIVE', 'INACTIVE'].includes(input.status)) {
    throw createError('Family plan status is invalid.', 422, 'family_plan_status_invalid');
  }
  const values = validateRules({ ...plan.get({ plain: true }), ...input });
  if (input.pricingOptionId) {
    const option = await req.tenantDb.models.MembershipPricingOption.findOne({ where: { id: input.pricingOptionId, membershipType: 'FAMILY', status: 'ACTIVE' }, order: [['id', 'ASC']] });
    if (!option) throw createError('An active FAMILY pricing option is required.', 422, 'family_pricing_option_required');
    values.pricingOptionId = option.id;
    const familyOptionPlan = await req.tenantDb.models.MembershipPlan.findOne({ where: { id: option.membershipPlanId }, order: [['id', 'ASC']] });
    if (!familyOptionPlan || (familyOptionPlan.branchId && familyOptionPlan.branchId !== plan.branchId)) {
      throw createError('Pricing option is not available for this branch.', 422, 'family_pricing_option_branch_mismatch');
    }
    await require('../controllers/membership-plans.controller').assertPlanAudienceScope(req, familyOptionPlan);
  }
  if (input.name !== undefined) values.name = String(input.name).trim();
  if (input.allowUnderfilledActivation !== undefined) values.allowUnderfilledActivation = input.allowUnderfilledActivation === true;
  if (input.status !== undefined) values.status = input.status;
  values.updatedBy = req.user.id;
  await plan.update(values);
  return plan;
};

module.exports = { validateRules, create, list, get, update, assertPlanBranch };
