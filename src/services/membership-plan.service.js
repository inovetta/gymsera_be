const { GymListing, Tenant } = require('../models/platform');
const TenantDbManager = require('../database/TenantDbManager');
const { createError } = require('../utils/response.utils');
const { Op, QueryTypes } = require('sequelize');
const { DEFAULT_CURRENCY } = require('../utils/currency.utils');

// ── Helpers ───────────────────────────────────────────────────────────────────

const _ensureSchema = async (tenantDb) => {
  const seq = tenantDb?.sequelize || tenantDb;
  if (!seq || typeof seq.getQueryInterface !== 'function') return;
  try {
    const queryInterface = seq.getQueryInterface();
    const planCols = await queryInterface.describeTable('membership_plans').catch(() => ({}));
    if (planCols && !planCols.is_deactivated) {
      await seq.query('ALTER TABLE membership_plans ADD COLUMN is_deactivated TINYINT(1) NOT NULL DEFAULT 0').catch(() => {});
    }
  } catch (err) {
    try {
      await seq.query('ALTER TABLE membership_plans ADD COLUMN is_deactivated BOOLEAN NOT NULL DEFAULT false').catch(() => {});
    } catch (_) { /* ignored on purpose */ }
  }
};

/**
 * Resolve a tenant DB connection from a GymListing UUID.
 * Used by public-facing routes that don't have JWT tenantContext.
 */
const _tenantFromGymListing = async (businessId) => {
  let listing = await GymListing.findOne({
    where: { id: businessId, status: 'ACTIVE' },
    attributes: ['id', 'organizationId', 'name', 'primaryBranchId'],
  });

  let organizationId = listing ? listing.organizationId : null;
  let branchId = listing ? listing.primaryBranchId : null;

  if (!listing) {
    // If listing not found, it could be a branch ID directly
    const tenants = await Tenant.findAll({
      where: { status: 'ACTIVE' },
      attributes: ['id', 'connectionStringEncrypted'],
    });

    for (const t of tenants) {
      try {
        if (!t.connectionStringEncrypted || t.connectionStringEncrypted === 'PENDING_PROVISIONING') continue;
        const tenantDb = await TenantDbManager.getConnection(t.id, t.connectionStringEncrypted);
        const { Branch } = tenantDb.models;
        const branch = await Branch.findByPk(businessId);
        if (branch) {
          organizationId = t.id;
          branchId = branch.id;
          if (branch.businessId) {
            listing = await GymListing.findOne({
              where: { id: branch.businessId, status: 'ACTIVE' },
              attributes: ['id', 'organizationId', 'name', 'primaryBranchId'],
            });
          }
          break;
        }
      } catch (err) {
        // Ignore
      }
    }
  }

  if (!organizationId) throw createError('Gym not found or not active', 404);

  const tenant = await Tenant.findOne({
    where: { id: organizationId, status: 'ACTIVE' },
    attributes: ['id', 'connectionStringEncrypted'],
  });
  if (!tenant) throw createError('Gym tenant not available', 503);

  const tenantDb = await TenantDbManager.getConnection(
    tenant.id,
    tenant.connectionStringEncrypted
  );
  await _ensureSchema(tenantDb);
  return { tenantDb, models: tenantDb.models, gymListing: listing, branchId };
};

/**
 * Resolve the tenant's Gym record (needed for new plan businessId).
 */
const _getGym = async (models) => {
  const gym = await models.Gym.findOne({ order: [['createdAt', 'ASC'], ['id', 'ASC']] });
  if (!gym) throw createError('Gym profile not found', 404);
  return gym;
};

/**
 * Recalculate and push minPrice to the platform GymListing.
 * Priority order:
 *   1. If a plan is marked isFeatured, use its price.
 *   2. Otherwise fall back to the cheapest ACTIVE + public plan.
 *   3. If no qualifying plans exist, set minPrice to null.
 *
 * `transaction` — pass the caller's own platform-DB transaction when one is
 * already open (e.g. gym.service.js#createBranch holds a row lock on this
 * exact GymListing via `FOR UPDATE` for its whole duration). Without this,
 * the plain UPDATE below opens a SECOND, unrelated connection and blocks on
 * its own caller's still-held lock until MySQL's innodb_lock_wait_timeout
 * (50s by default) — a real, reproducible ~50s tax on every branch creation
 * that includes a membership plan, found via live end-to-end testing, not
 * something the try/catch's silent failure ever surfaced. Passing the same
 * transaction through makes this UPDATE part of the same unit of work
 * instead of a competing one.
 */
const _syncMinPrice = async (tenantDb, businessId, { transaction } = {}) => {
  try {
    const { MembershipPlan } = tenantDb.models;

    // 1. Check for a manually featured plan
    let featured = await MembershipPlan.findOne({
      where: { businessId, isFeatured: true, status: 'ACTIVE', isDeactivated: false },
      attributes: ['price'],
    });

    // 2. Fall back to cheapest public plan
    if (!featured) {
      featured = await MembershipPlan.findOne({
        where: { businessId, status: 'ACTIVE', isPublic: true, isDeactivated: false },
        order: [['price', 'ASC']],
        attributes: ['price'],
      });
    }

    // Option S (R-120 NEW-308): the business id is the listing id.
    await GymListing.update(
      { minPrice: featured ? parseFloat(featured.price) : null },
      { where: { id: businessId }, transaction }
    );
  } catch (err) {
    // Non-fatal: log and continue — minPrice sync failure shouldn't block the plan operation
    console.error('[minPrice sync] Failed:', err.message);
  }
};

/**
 * BUG-09 (Phase 7 P4): set `currency` on each plan. A plan has no currency of its own; it is sold
 * in its branch's (GLB-02). A gym-wide plan uses `branchId` (the branch it is shown for), else the
 * organization's first branch, the one a new branch copies its currency from (gym.service.js).
 */
const withCurrency = async (tenantDb, plans, branchId = null) => {
  const list = (Array.isArray(plans) ? plans : [plans]).filter(Boolean);
  if (list.length === 0) return plans;
  const branches = await tenantDb.models.Branch.findAll({ attributes: ['id', 'currency'], order: [['createdAt', 'ASC']] });
  const byId = new Map(branches.map((b) => [b.id, b.currency]));
  const fallback = byId.get(branchId) || (branches[0] && branches[0].currency) || DEFAULT_CURRENCY;
  for (const p of list) {
    const currency = (p.branchId && byId.get(p.branchId)) || fallback;
    if (typeof p.setDataValue === 'function') p.setDataValue('currency', currency);
    else p.currency = currency;
  }
  return plans;
};

const PUBLIC_PRICING_OPTION_FIELDS = [
  'id', 'membershipPlanId', 'durationUnit', 'durationValue', 'membershipType', 'label', 'displayName',
  'price', 'currency', 'maxDiscountAmount', 'status', 'effectiveFrom', 'effectiveTo', 'audience',
  'discountType', 'discountValue', 'durationLabel', 'effectiveMonthly', 'discount', 'savings', 'familyPlan',
];
const PUBLIC_DISCOUNT_FIELDS = ['type', 'value', 'label', 'amount', 'priceBefore', 'priceAfter', 'monthlyBefore', 'monthlyAfter'];
const PUBLIC_FAMILY_FIELDS = [
  'id', 'name', 'capacity', 'minMembers', 'maxMembers', 'allowUnderfilledActivation', 'pricingMethod', 'pricingRules', 'summary',
];
const PUBLIC_FAMILY_RULE_FIELDS = {
  PERCENT_BY_SIZE: ['minMembers', 'maxMembers', 'percent'],
  FIXED_PACKAGE_BY_SIZE_AND_DURATION: ['memberCount', 'durationUnit', 'durationValue', 'amount'],
  PRIMARY_PLUS_PER_ADDITIONAL: ['durationUnit', 'durationValue', 'primaryAmount', 'perAdditionalAmount'],
};
const projectFields = (value, fields) => Object.fromEntries(fields.map((field) => [field, value?.[field] ?? null]));
const publicFamilyPlan = (family) => {
  if (!family) return null;
  const ruleFields = PUBLIC_FAMILY_RULE_FIELDS[family.pricingMethod] || [];
  return {
    ...projectFields(family, PUBLIC_FAMILY_FIELDS),
    pricingRules: Array.isArray(family.pricingRules) ? family.pricingRules.map((rule) => projectFields(rule, ruleFields)) : [],
    summary: Array.isArray(family.summary) ? family.summary : [],
  };
};
const publicPricingOption = (option, currency) => {
  const projected = projectFields(option, PUBLIC_PRICING_OPTION_FIELDS);
  projected.currency = option.currency || currency || 'PKR';
  projected.discount = option.discount ? projectFields(option.discount, PUBLIC_DISCOUNT_FIELDS) : null;
  projected.familyPlan = publicFamilyPlan(option.familyPlan);
  return projected;
};

// NEW-432 2e: additive plan presentation fields; legacy plan fields remain intact.
const withPricingSummary = async (tenantDb, plans, targetBranchId = null, { publicResponse = false } = {}) => {
  const list = (Array.isArray(plans) ? plans : [plans]).filter(Boolean);
  if (!tenantDb.models.MembershipPricingOption) return plans;
  const pricing = require('./membership-pricing.service');
  const branches = tenantDb.models.Branch
    ? await tenantDb.models.Branch.findAll({ attributes: ['id', 'currency', 'timezone'], order: [['createdAt', 'ASC'], ['id', 'ASC']] })
    : [];
  const branchById = new Map(branches.map((branch) => [branch.id, branch]));
  const todayFor = (plan) => {
    const branch = branchById.get(plan.branchId || targetBranchId) || branches[0];
    return branch?.timezone ? require('./ledger.service').computeBusinessDate(new Date(), branch.timezone) : new Date().toISOString().slice(0, 10);
  };
  for (const plan of list) {
    const options = await tenantDb.models.MembershipPricingOption.findAll({ where: { membershipPlanId: plan.id, status: 'ACTIVE' }, order: [['price', 'ASC']] }).catch(() => []);
    const rules = options.length ? await tenantDb.models.MembershipPricingDiscountRule.findAll({ where: { pricingOptionId: { [Op.in]: options.map((row) => row.id) }, status: 'ACTIVE' } }).catch(() => []) : [];
    const today = todayFor(plan);
    const serialized = options.map((option) => {
      const value = option.toJSON();
      value.displayName = value.label;
      value.audience = plan.audience || 'EVERYONE';
      const currency = plan.currency || branchById.get(plan.branchId || targetBranchId)?.currency || 'PKR';
      value.currency = currency;
      const optionRules = rules.filter((row) => row.pricingOptionId === value.id);
      const rule = optionRules[0];
      if (rule) { value.discountType = rule.kind === 'FIXED' ? 'FIXED_AMOUNT' : rule.kind; value.discountValue = Number(rule.value); }
      else { value.discountType = null; value.discountValue = null; }
      try {
        value.discount = pricing.calculateOptionDiscount({ option: value, discountRules: optionRules, today, currency });
      } catch (_) {
        value.discount = null;
        console.warn('[Membership Pricing] Public option discount preview failed; returning null.');
      }
      return { ...value, durationLabel: pricing.durationLabel(value), effectiveMonthly: value.durationUnit === 'MONTH' ? pricing.effectiveMonthlyMinor(require('../utils/money.utils').toMinorUnits(value.price), value) / 100 : null };
    });
    if (tenantDb.models.FamilyMembershipPlan) {
      const familyPlans = await tenantDb.models.FamilyMembershipPlan.findAll({ where: { pricingOptionId: { [Op.in]: serialized.filter((o) => o.membershipType === 'FAMILY').map((o) => o.id) }, status: 'ACTIVE' }, order: [['id', 'ASC']] }).catch(() => []);
      for (const option of serialized.filter((o) => o.membershipType === 'FAMILY')) {
        const family = familyPlans.find((row) => row.pricingOptionId === option.id);
        if (!family) continue;
        const rules = Array.isArray(family.pricingRules) ? family.pricingRules : [];
        const summary = rules.map((rule) => {
          if (family.pricingMethod === 'PERCENT_BY_SIZE') {
            const size = Number(rule.minMembers) === Number(rule.maxMembers)
              ? `${rule.minMembers} members`
              : `${rule.minMembers} to ${rule.maxMembers} members`;
            return `${Number(rule.percent)}% off for ${size}`;
          }
          if (family.pricingMethod === 'FIXED_PACKAGE_BY_SIZE_AND_DURATION') return `${option.currency || plan.currency || 'PKR'} ${Number(rule.amount).toLocaleString('en')} for ${rule.memberCount} members / ${rule.durationValue} ${String(rule.durationUnit).toLowerCase()}${rule.durationValue === 1 ? '' : 's'}`;
          return `${option.currency || plan.currency || 'PKR'} ${Number(rule.primaryAmount).toLocaleString('en')} for the first member + ${option.currency || plan.currency || 'PKR'} ${Number(rule.perAdditionalAmount).toLocaleString('en')} per additional member / ${String(rule.durationUnit).toLowerCase()}`;
        });
        option.familyPlan = { id: family.id, name: family.name, capacity: family.capacity, minMembers: family.minMembers, maxMembers: family.maxMembers, allowUnderfilledActivation: family.allowUnderfilledActivation, pricingMethod: family.pricingMethod, pricingRules: family.pricingRules, summary };
      }
    }
    const savingsFor = (option, monthly) => {
      if (!monthly || option.durationUnit !== 'MONTH' || option.durationValue <= 1) return null;
      const regularMinor = require('../utils/money.utils').toMinorUnits(monthly.price) * option.durationValue;
      const optionMinor = require('../utils/money.utils').toMinorUnits(option.discount ? option.discount.priceAfter : option.price);
      if (regularMinor <= optionMinor) return null;
      const amount = Number(require('../utils/money.utils').fromMinorUnits(regularMinor - optionMinor));
      return { amount, percent: Number(((regularMinor - optionMinor) * 100 / regularMinor).toFixed(2)), comparisonLabel: `${option.durationValue} months at monthly price` };
    };
    for (const option of serialized) {
      const monthly = serialized.find((candidate) => candidate.durationUnit === 'MONTH' && candidate.durationValue === 1 && candidate.membershipType === option.membershipType);
      option.savings = savingsFor(option, monthly);
    }
    const monthly = serialized.find((option) => option.durationUnit === 'MONTH' && option.durationValue === 1);
    const savingsOption = monthly && serialized.find((option) => option.durationUnit === 'MONTH' && option.durationValue > 1 && option.membershipType === monthly.membershipType && savingsFor(option, monthly));
    const savings = savingsOption ? savingsFor(savingsOption, monthly) : null;
    const pricingOptions = publicResponse ? serialized.map((option) => publicPricingOption(option, plan.currency)) : serialized;
    if (typeof plan.setDataValue === 'function') {
      plan.setDataValue('pricingOptions', pricingOptions);
      plan.setDataValue('startingPrice', serialized.length ? serialized[0].price : null);
      plan.setDataValue('savings', savings);
    } else Object.assign(plan, { pricingOptions, startingPrice: serialized.length ? serialized[0].price : null, savings });
  }
  return plans;
};

// ── Public: list active + public plans for a gym ──────────────────────────────
const listPublic = async (businessId, branchId, userId = null) => {
  const { tenantDb, models, branchId: resolvedBranchId } = await _tenantFromGymListing(businessId);
  const targetBranchId = branchId || resolvedBranchId;

  const where = { status: 'ACTIVE', isDeactivated: false, isPublic: true };
  if (targetBranchId) {
    where.branchId = {
      [Op.or]: [targetBranchId, null],
    };
  } else {
    where.branchId = null;
  }
  // Gym-wide plans OR branch-specific plans for the requested branch
  let profileGenderMissing = false;
  if (userId) {
    const genderValue = await require('./effective-gender.service').resolveEffectiveGender(models, userId);
    const gender = require('./membership-audience.service').normalizeGender(genderValue);
    profileGenderMissing = !gender;
    where.audience = { [Op.in]: require('./membership-audience.service').allowedAudiences(gender) };
  }
  const plans = await models.MembershipPlan.findAll({ where, order: [['price', 'ASC']] });
  await withCurrency(tenantDb, plans, targetBranchId);
  await withPricingSummary(tenantDb, plans, targetBranchId, { publicResponse: true });
  return userId ? { plans, ...(profileGenderMissing ? { profileGenderMissing: true } : {}) } : plans;
};

// ── Public: single plan ───────────────────────────────────────────────────────
const getPublic = async (planId, businessId, userId = null) => {
  const { tenantDb, models, branchId } = await _tenantFromGymListing(businessId);
  const plan = await models.MembershipPlan.findOne({
    where: { id: planId, status: 'ACTIVE', isDeactivated: false, isPublic: true },
  });
  if (!plan) throw createError('Plan not found', 404);
  let effectiveGender = null;
  if (userId) {
    effectiveGender = await require('./effective-gender.service').resolveEffectiveGender(models, userId);
    const gender = require('./membership-audience.service').normalizeGender(effectiveGender);
    if (!require('./membership-audience.service').allowedAudiences(gender).includes(plan.audience || 'EVERYONE')) throw createError('Plan not found', 404, 'not_found');
  }
  await withCurrency(tenantDb, plan, branchId);
  await withPricingSummary(tenantDb, plan, branchId, { publicResponse: true });
  if (!userId) return plan;
  return { plan, ...(!require('./membership-audience.service').normalizeGender(effectiveGender) ? { profileGenderMissing: true } : {}) };
};

const _ensureTenantOnboardingPlans = async (tenantDb, organizationId) => {
  if (!organizationId) return;
  try {
    const { MembershipPlan, Branch, Gym } = tenantDb.models;
    const planCount = await MembershipPlan.count();
    if (planCount > 0) return;

    const tenant = await Tenant.findByPk(organizationId);
    if (!tenant) return;

    let b = tenant.firstBranchDraft;
    if (typeof b === 'string') {
      try { b = JSON.parse(b); } catch (e) { b = {}; }
    }
    b = b || {};

    const rawPlans = Array.isArray(b.packages) ? b.packages : []; // FirstBranch names only (S3)

    let gym = await Gym.findOne({ order: [['createdAt', 'ASC'], ['id', 'ASC']] });
    if (!gym && tenant.firstBusinessName) {
      const firstListing = await GymListing.findOne({ where: { organizationId }, order: [['createdAt', 'ASC']], attributes: ['id'] });
      gym = await Gym.create({
        ...(firstListing ? { id: firstListing.id } : {}), // option S: the business id is the listing id
        name: tenant.firstBusinessName,
        description: tenant.firstBusinessDescription || null,
        contactPhone: tenant.phone || null,
        genderType: tenant.genderType || 'MIXED',
      });
    }

    if (gym) {
      let branch = await Branch.findOne({ where: { businessId: gym.id }, order: [['createdAt', 'ASC'], ['id', 'ASC']] }) || await Branch.findOne({ order: [['createdAt', 'ASC'], ['id', 'ASC']] });
      if (!branch) {
        const gymService = require('./gym.service');
        branch = await gymService.createBranch(
          tenantDb,
          gym.id,
          {
            branchName: b.branchName || tenant.firstBusinessName || 'Main Branch',
            address: b.address || tenant.address || null,
            cityId: b.cityId || tenant.cityId || null,
          },
          organizationId,
          {
            skipCapacityCheck: true,
            skipCapacityEvent: true,
            isProvisioning: true,
            allowNoPlan: false,
          }
        );
      }

      if (branch && rawPlans.length > 0) {
        for (const p of rawPlans) {
          if (!p || !p.name || p.price === undefined || p.price === null) continue;
          try {
            const pPrice = parseFloat(p.price) || 0;
            let durationType = String(p.durationType || 'MONTHLY').toUpperCase();
            if (!['DAILY', 'WEEKLY', 'MONTHLY', 'QUARTERLY', 'YEARLY'].includes(durationType)) {
              if (durationType.includes('DAY') || durationType.includes('DAILY')) durationType = 'DAILY';
              else if (durationType.includes('WEEK')) durationType = 'WEEKLY';
              else if (durationType.includes('QUART')) durationType = 'QUARTERLY';
              else if (durationType.includes('YEAR') || durationType.includes('ANNUAL')) durationType = 'YEARLY';
              else durationType = 'MONTHLY';
            }
            const durationValue = parseInt(p.durationValue, 10) || 1;
            const joiningFee = parseFloat(p.joiningFee) || 0;
            const securityFee = parseFloat(p.securityFee) || 0;
            const visitLimit = (p.visitLimit !== undefined && p.visitLimit !== null && p.visitLimit !== '')
              ? parseInt(p.visitLimit, 10) : null;
            const freezeLimitDays = parseInt(p.freezeLimitDays, 10) || 0;
            const isTrial = Boolean(p.isTrial);
            const isPublic = p.isPublic !== undefined ? Boolean(p.isPublic) : true;

            await MembershipPlan.create({
              businessId: gym.id,
              branchId: branch.id,
              name: p.name.trim(),
              description: p.description || null,
              durationType,
              durationValue,
              price: pPrice,
              joiningFee,
              securityFee,
              visitLimit,
              freezeLimitDays,
              isTrial,
              isPublic,
              isDeactivated: false,
              status: 'ACTIVE',
            });
            console.log(`[MembershipPlan] Auto-synced onboarding plan '${p.name}' for tenant ${organizationId}`);
          } catch (err) {
            console.warn('[MembershipPlan] Auto-sync plan error:', err.message);
          }
        }
        await _syncMinPrice(tenantDb, gym.id).catch(() => {});
      }
    }
  } catch (syncErr) {
    console.warn('[MembershipPlan] Auto-sync check failed:', syncErr.message);
  }
};

// ── Host: list all active and inactive plans for the gym ──────────────────────
const listForHost = async (tenantDb, branchId, organizationId, branchIds, audience = null, { includeInactive = false } = {}) => {
  await _ensureSchema(tenantDb);
  await _ensureTenantOnboardingPlans(tenantDb, organizationId);

  const { MembershipPlan, Branch } = tenantDb.models;
  const activeBranches = await Branch.findAll({ where: { status: 'ACTIVE' }, attributes: ['id'] });
  const activeBranchIds = activeBranches.map((b) => b.id);

  // The endpoint serves both pickers and management screens. `status: INACTIVE`
  // is the soft-archive state and never appears. Management can opt into
  // deactivated (otherwise ACTIVE) plans with includeInactive=true.
  const where = { status: 'ACTIVE' };
  if (!includeInactive) where.isDeactivated = false;
  if (branchId) {
    where.branchId = {
      [Op.or]: [branchId, null],
    };
  } else if (Array.isArray(branchIds)) {
    // NEW-49: a branch-scoped caller sees plans at their branches plus tenant-wide
    // (branchId null) plans, which apply at every branch.
    where.branchId = {
      [Op.or]: [
        { [Op.in]: branchIds.filter((id) => activeBranchIds.includes(id)) },
        null,
      ],
    };
  } else if (activeBranchIds.length > 0) {
    where.branchId = {
      [Op.or]: [
        { [Op.in]: activeBranchIds },
        null,
      ],
    };
  }
  if (audience) {
    if (!['EVERYONE', 'WOMEN', 'MEN'].includes(audience)) throw createError('Invalid audience', 400, 'validation_failed');
    where.audience = audience;
  }
  const plans = await MembershipPlan.findAll({ where, order: [['createdAt', 'DESC']] });
  await withCurrency(tenantDb, plans, branchId);
  return withPricingSummary(tenantDb, plans);
};

// ── Host: create plan ─────────────────────────────────────────────────────────
// `transaction` — forwarded to _syncMinPrice; pass the caller's open
// platform-DB transaction when creating a plan as part of a larger unit of
// work that already holds a lock on this gym's GymListing (see
// _syncMinPrice's doc comment for exactly why this matters).
const createPlan = async (tenantDb, data, { transaction, gym: suppliedGym = null } = {}) => {
  await _ensureSchema(tenantDb);
  const { MembershipPlan, Branch } = tenantDb.models;
  const gym = suppliedGym || await _getGym(tenantDb.models);
  const audience = data.audience || 'EVERYONE';
  if (!['EVERYONE', 'WOMEN', 'MEN'].includes(audience)) throw createError('Plan audience must be EVERYONE, WOMEN, or MEN.', 422, 'validation_failed');
  require('./membership-audience.service').assertGymAudienceCompatible(gym.genderType, audience);

  // Validate branchId belongs to this gym and is active
  if (data.branchId) {
    const branch = await Branch.findOne({ where: { id: data.branchId, status: 'ACTIVE' } });
    if (!branch) throw createError('Branch not found or has been deleted', 404);
    const { assertBranchNotBillingLocked } = require('./branch-billing-lock.service');
    assertBranchNotBillingLocked(branch);
  }

  const plan = await MembershipPlan.create({
    businessId: gym.id,
    branchId: data.branchId || null,
    name: data.name,
    audience,
    description: data.description || null,
    durationType: data.durationType,
    durationValue: data.durationValue,
    price: data.price,
    joiningFee: data.joiningFee ?? 0,
    securityFee: data.securityFee ?? 0,
    visitLimit: data.visitLimit ?? null,
    freezeLimitDays: data.freezeLimitDays ?? 0,
    isTrial: data.isTrial ?? false,
    isPublic: data.isPublic ?? false,
    isDeactivated: false,
    status: 'ACTIVE',
  });

  await _syncMinPrice(tenantDb, gym.id, { transaction });
  return withCurrency(tenantDb, plan);
};

// BUG-05 (Phase 7 P4): discovery hides a branch with no plan travellers can see, so the last one
// cannot be hidden, deactivated or deleted. A plan counts for a branch when it is ACTIVE, not
// deactivated and public, and is either for that branch or for every branch (branchId null).
const isTravellerVisible = (p) => p.status === 'ACTIVE' && !p.isDeactivated && Boolean(p.isPublic);

/**
 * Apply `patch` to `plan`, refusing 422 `last_visible_plan` when the plan stops being visible and
 * an ACTIVE branch it applies to would have no visible plan left. The branch rows are locked for
 * the check and the write, so two hides at the same time cannot both remove the last two.
 */
const _updateKeepingVisiblePlan = async (tenantDb, plan, patch) => {
  if (!isTravellerVisible(plan) || isTravellerVisible({ ...plan.get({ plain: true }), ...patch })) {
    return plan.update(patch);
  }
  const { Branch, MembershipPlan } = tenantDb.models;
  return tenantDb.sequelize.transaction(async (transaction) => {
    const branches = await Branch.findAll({
      where: plan.branchId ? { id: plan.branchId, status: 'ACTIVE' } : { status: 'ACTIVE' },
      attributes: ['id'],
      order: [['id', 'ASC']], // one lock order, so two gym-wide hides cannot deadlock
      lock: transaction.LOCK.UPDATE,
      transaction,
    });
    for (const branch of branches) {
      const others = await MembershipPlan.count({
        where: {
          id: { [Op.ne]: plan.id },
          status: 'ACTIVE',
          isDeactivated: false,
          isPublic: true,
          [Op.or]: [{ branchId: branch.id }, { branchId: null }],
        },
        transaction,
      });
      if (others === 0) {
        throw createError(
          'Travellers must always see at least one plan at each branch. Show another plan first, then hide this one.',
          422,
          'last_visible_plan'
        );
      }
    }
    return plan.update(patch, { transaction });
  });
};

// ── Host: update plan ─────────────────────────────────────────────────────────
const updatePlan = async (tenantDb, planId, data) => {
  await _ensureSchema(tenantDb);
  const { MembershipPlan, Branch } = tenantDb.models;
  const gym = await _getGym(tenantDb.models);

  const plan = await MembershipPlan.findOne({ where: { id: planId, businessId: gym.id, status: 'ACTIVE' } });
  if (!plan) throw createError('Plan not found', 404);

  const audienceChanged = data.audience !== undefined && data.audience !== plan.audience;
  if (data.audience !== undefined) {
    if (!['EVERYONE', 'WOMEN', 'MEN'].includes(data.audience)) throw createError('Plan audience must be EVERYONE, WOMEN, or MEN.', 422, 'validation_failed');
    require('./membership-audience.service').assertGymAudienceCompatible(gym.genderType, data.audience);
  }

  if (plan.branchId) {
    const branch = await Branch.findByPk(plan.branchId);
    if (branch) {
      const { assertBranchNotBillingLocked } = require('./branch-billing-lock.service');
      assertBranchNotBillingLocked(branch);
    }
  }

  const allowed = ['name', 'description', 'durationType', 'durationValue', 'price', 'audience',
    'joiningFee', 'securityFee', 'visitLimit', 'freezeLimitDays', 'isTrial', 'isPublic', 'isDeactivated', 'status'];
  const patch = {};
  for (const key of allowed) {
    if (data[key] !== undefined) patch[key] = data[key];
  }

  await _updateKeepingVisiblePlan(tenantDb, plan, patch);
  await _syncMinPrice(tenantDb, gym.id);
  const updated = await plan.reload();
  updated.setDataValue('activeSubscriptionCount', await tenantDb.models.MemberSubscription.count({ where: { membershipPlanId: plan.id, status: ['ACTIVE', 'FROZEN'] } }));
  if (audienceChanged) {
    const branch = plan.branchId ? await Branch.findByPk(plan.branchId) : null;
    {
      const notifications = require('./notifications.service');
      const tenant = await Tenant.findByPk(gym.organizationId, { attributes: ['ownerUserId'] });
      const notificationBranchId = branch?.id || (await Branch.findOne({ where: { businessId: gym.id, status: 'ACTIVE' }, order: [['createdAt', 'ASC']], attributes: ['id'] }))?.id || null;
      if (tenant?.ownerUserId) await notifications.createNotification({ userId: tenant.ownerUserId, role: 'host', type: 'membership_plan_audience_changed', title: 'Membership plan audience changed', message: 'A membership plan audience was changed.', deepLink: `/membership-plans/host/${plan.id}`, metadataJson: { event: 'membership_plan_audience_changed', planId: plan.id, audience: patch.audience, branchId: notificationBranchId, actorId: data.actorId || null, activeSubscriptionCount: updated.getDataValue('activeSubscriptionCount'), occurredAt: new Date().toISOString() } });
    }
  }
  return withCurrency(tenantDb, updated);
};

// ── Host: delete (soft delete: set status to INACTIVE) ────────────────────────
const deletePlan = async (tenantDb, planId) => {
  await _ensureSchema(tenantDb);
  const { MembershipPlan } = tenantDb.models;
  const gym = await _getGym(tenantDb.models);

  const plan = await MembershipPlan.findOne({
    where: { id: planId, businessId: gym.id, status: 'ACTIVE' },
  });
  if (!plan) throw createError('Plan not found', 404);

  // Soft delete: set status to INACTIVE and remove from public listings
  await _updateKeepingVisiblePlan(tenantDb, plan, {
    status: 'INACTIVE',
    isPublic: false,
    isFeatured: false,
  });

  await _syncMinPrice(tenantDb, gym.id);
  return { message: 'Plan deleted successfully' };
};

// ── Host: toggle plan deactivation (isDeactivated: true ↔ false) ─────────────
const toggleStatus = async (tenantDb, planId) => {
  await _ensureSchema(tenantDb);
  const { MembershipPlan, Branch } = tenantDb.models;
  const gym = await _getGym(tenantDb.models);

  const plan = await MembershipPlan.findOne({ where: { id: planId, businessId: gym.id, status: 'ACTIVE' } });
  if (!plan) throw createError('Plan not found', 404);

  if (plan.branchId) {
    const branch = await Branch.findByPk(plan.branchId);
    if (branch) {
      const { assertBranchNotBillingLocked } = require('./branch-billing-lock.service');
      assertBranchNotBillingLocked(branch);
    }
  }

  const newIsDeactivated = !plan.isDeactivated;
  const patch = { isDeactivated: newIsDeactivated };
  if (newIsDeactivated) {
    // If deactivating, unpublish and unfeature
    patch.isPublic = false;
    patch.isFeatured = false;
  }

  await _updateKeepingVisiblePlan(tenantDb, plan, patch);
  await _syncMinPrice(tenantDb, gym.id);
  return withCurrency(tenantDb, await plan.reload());
};

// ── Host: toggle public visibility (isPublic) ─────────────────────────────────
const togglePublic = async (tenantDb, planId) => {
  await _ensureSchema(tenantDb);
  const { MembershipPlan, Branch } = tenantDb.models;
  const gym = await _getGym(tenantDb.models);

  const plan = await MembershipPlan.findOne({ where: { id: planId, businessId: gym.id } });
  if (!plan) throw createError('Plan not found', 404);

  if (plan.branchId) {
    const branch = await Branch.findByPk(plan.branchId);
    if (branch) {
      const { assertBranchNotBillingLocked } = require('./branch-billing-lock.service');
      assertBranchNotBillingLocked(branch);
    }
  }

  await _updateKeepingVisiblePlan(tenantDb, plan, { isPublic: !plan.isPublic });
  await _syncMinPrice(tenantDb, gym.id);
  return withCurrency(tenantDb, await plan.reload());
};

// ── Host: update plan poster image ────────────────────────────────────────────
/**
 * Stores a plan poster and saves its URL (NEW-223, P9d). A poster is public, so it goes to the image
 * store gym logos use (storage.service: R2_BUCKET, or public/uploads outside production), never the
 * private bucket. The plan and its branch are checked before anything is stored; a replaced poster
 * is deleted after the new URL is saved.
 */
const updatePoster = async (tenantDb, planId, file) => {
  const { MembershipPlan, Branch } = tenantDb.models;
  const gym = await _getGym(tenantDb.models);

  const plan = await MembershipPlan.findOne({ where: { id: planId, businessId: gym.id } });
  if (!plan) throw createError('Plan not found', 404);

  if (plan.branchId) {
    const branch = await Branch.findByPk(plan.branchId);
    if (branch) {
      const { assertBranchNotBillingLocked } = require('./branch-billing-lock.service');
      assertBranchNotBillingLocked(branch);
    }
  }

  const storageService = require('./storage.service');
  const previous = plan.posterUrl;
  const posterUrl = await storageService.uploadImage(file.buffer, file.mimetype, 'plans/posters', `plan-${plan.id}-${Date.now()}`);
  await plan.update({ posterUrl });
  if (previous && previous !== posterUrl) await storageService.deleteImage(previous);
  return withCurrency(tenantDb, await plan.reload());
};

const setPosterUrl = async (tenantDb, planId, posterUrl) => {
  const { MembershipPlan } = tenantDb.models;
  const gym = await _getGym(tenantDb.models);
  const plan = await MembershipPlan.findOne({ where: { id: planId, businessId: gym.id } });
  if (!plan) throw createError('Plan not found', 404);
  const previous = plan.posterUrl;
  await plan.update({ posterUrl });
  if (previous && previous !== posterUrl) await require('./storage.service').deleteImage(previous);
  return withCurrency(tenantDb, await plan.reload());
};

// ── Host: set a plan as the featured ("Starting from") plan ──────────────────
// Unfeatures all other plans for this gym, then features the requested one.
// Calling this on an already-featured plan unfeatures it (toggle behaviour).
const setFeatured = async (tenantDb, planId) => {
  const { MembershipPlan, Branch } = tenantDb.models;
  const gym = await _getGym(tenantDb.models);

  const plan = await MembershipPlan.findOne({ where: { id: planId, businessId: gym.id } });
  if (!plan) throw createError('Plan not found', 404);

  if (plan.branchId) {
    const branch = await Branch.findByPk(plan.branchId);
    if (branch) {
      const { assertBranchNotBillingLocked } = require('./branch-billing-lock.service');
      assertBranchNotBillingLocked(branch);
    }
  }

  const newIsFeatured = !plan.isFeatured;

  // Clear featured flag on all other plans for this gym
  await MembershipPlan.update(
    { isFeatured: false },
    { where: { businessId: gym.id } }
  );

  // Set featured on this plan (if toggling ON)
  if (newIsFeatured) {
    await plan.update({ isFeatured: true });
  }

  await _syncMinPrice(tenantDb, gym.id);
  return withCurrency(tenantDb, await plan.reload());
};

module.exports = {
  listPublic, getPublic, listForHost,
  createPlan, updatePlan, deletePlan,
  toggleStatus, togglePublic, setFeatured, updatePoster,
  setPosterUrl,
  // Exported so other services (gym.service.js#deleteBranch/restoreBranch)
  // can re-sync minPrice after an operation that changes which plans are
  // active, without duplicating this logic.
  syncMinPrice: _syncMinPrice,
  isTravellerVisible,
  withCurrency,
};

// NEW-432 2c: tenant-scoped pricing-option administration. Historical plan fields remain intact.
const pricingPlan = async (tenantDb, planId) => {
  const plan = await tenantDb.models.MembershipPlan.findByPk(planId);
  if (!plan) throw createError('Membership plan not found.', 404, 'plan_not_found');
  return plan;
};
const pricingOptionPayload = (input) => {
  const unit = input.durationUnit;
  const value = Number(input.durationValue);
  const priceMinor = require('../utils/money.utils').toMinorUnits(input.price);
  if (!['DAY', 'WEEK', 'MONTH', 'YEAR'].includes(unit) || !Number.isInteger(value) || value < 1 || !['INDIVIDUAL', 'FAMILY'].includes(input.membershipType) || !String(input.label || '').trim() || priceMinor < 0 || (input.effectiveFrom && input.effectiveTo && input.effectiveFrom > input.effectiveTo)) {
    throw createError('Pricing option fields are invalid.', 400, 'validation_failed');
  }
  if (input.discountType != null && !['PERCENT', 'FIXED_AMOUNT'].includes(input.discountType)) throw createError('Pricing option fields are invalid.', 400, 'validation_failed');
  let discountValue = input.discountValue == null ? null : Number(input.discountValue);
  let discountType = input.discountType || null;
  if (discountType && discountValue != null && (!Number.isFinite(discountValue) || discountValue < 0 || (discountType === 'PERCENT' && discountValue > 100))) throw createError('Pricing option fields are invalid.', 400, 'validation_failed');
  if (discountType === 'FIXED_AMOUNT' && discountValue != null && (discountValue <= 0 || require('../utils/money.utils').toMinorUnits(discountValue) >= priceMinor)) {
    throw createError('A fixed discount must be greater than zero and lower than the pricing option price.', 422, 'pricing_option_discount_invalid');
  }
  if ((discountType === 'PERCENT' && discountValue === 0) || discountType === null) { discountType = null; discountValue = null; }
  if (discountType && discountValue == null) throw createError('Pricing option fields are invalid.', 400, 'validation_failed');
  return { durationUnit: unit, durationValue: value, membershipType: input.membershipType, status: input.status && ['DRAFT', 'ACTIVE', 'INACTIVE'].includes(input.status) ? input.status : 'ACTIVE', maxDiscountAmount: input.maxDiscountAmount == null ? null : require('../utils/money.utils').fromMinorUnits(require('../utils/money.utils').toMinorUnits(input.maxDiscountAmount)), label: String(input.label).trim(), price: require('../utils/money.utils').fromMinorUnits(priceMinor), effectiveFrom: input.effectiveFrom || null, effectiveTo: input.effectiveTo || null, discountType, discountValue };
};
const notifyPricingManagers = async (tenantDb, planId, option, actorId, changedFields) => {
  try {
    const plan = await tenantDb.models.MembershipPlan.findByPk(planId, { attributes: ['branchId'] });
    const branches = plan?.branchId
      ? await tenantDb.models.Branch.findAll({ where: { id: plan.branchId, status: 'ACTIVE' }, attributes: ['id'] })
      : await tenantDb.models.Branch.findAll({ where: { status: 'ACTIVE' }, attributes: ['id'] });
    const assignments = await tenantDb.models.RoleAssignment.findAll({ where: { status: 'ACTIVE', userId: { [Op.ne]: null } }, attributes: ['userId'], raw: true });
    const tenant = tenantDb.organizationId ? await Tenant.findByPk(tenantDb.organizationId, { attributes: ['ownerUserId'] }) : null;
    const userIds = [...new Set([...assignments.map((row) => row.userId), tenant?.ownerUserId].filter((id) => id && id !== actorId))];
    const notifications = require('./notifications.service');
    const access = require('./access.service');
    const sent = new Set();
    for (const branch of branches) {
      for (const userId of userIds) {
        const grants = await access.resolve(tenantDb, tenantDb.organizationId, userId, branch.id);
        if (!grants.has('plans.pricing.manage') || sent.has(`${userId}:${branch.id}`)) continue;
        sent.add(`${userId}:${branch.id}`);
        await notifications.createNotification({ userId, role: 'host', type: 'membership_pricing_option_changed', title: 'Membership pricing updated', message: 'A membership pricing option was changed.', deepLink: `/membership-plans/host/${planId}/pricing-options/${option.id}`, metadataJson: { event: 'membership_pricing_option_changed', planId, pricingOptionId: option.id, branchId: branch.id, actorId, changedFields, occurredAt: new Date().toISOString() } });
      }
    }
  } catch (err) { console.warn('[Membership Pricing] manager notification failed:', err.message); }
};
const savePricingRules = async (models, optionId, rules, actorId, price) => {
  if (!Array.isArray(rules)) return;
  for (const rule of rules) {
    const kind = rule.kind || (rule.discountType === 'PERCENT' ? 'PERCENT' : 'FIXED');
    const value = rule.value ?? rule.discountValue;
    if (!['PERCENT', 'FIXED'].includes(kind) || !Number.isFinite(Number(value)) || Number(value) < 0 || (kind === 'PERCENT' && Number(value) > 100)) throw createError('Pricing option fields are invalid.', 400, 'validation_failed');
    if (kind === 'FIXED' && (Number(value) <= 0 || require('../utils/money.utils').toMinorUnits(value) >= require('../utils/money.utils').toMinorUnits(price))) {
      throw createError('A fixed discount must be greater than zero and lower than the pricing option price.', 422, 'pricing_option_discount_invalid');
    }
    await models.MembershipPricingDiscountRule.create({ pricingOptionId: optionId, kind, value, priority: 0, status: 'ACTIVE', createdBy: actorId || null });
  }
};
const listPricingOptions = async (tenantDb, planId) => {
  await pricingPlan(tenantDb, planId);
  const options = await tenantDb.models.MembershipPricingOption.findAll({ where: { membershipPlanId: planId }, order: [['createdAt', 'ASC']] });
  const rules = await tenantDb.models.MembershipPricingDiscountRule.findAll({ where: { pricingOptionId: { [Op.in]: options.map((row) => row.id) }, status: 'ACTIVE' } });
  return options.map((option) => { const rule = rules.find((row) => row.pricingOptionId === option.id); option.setDataValue('discountType', rule ? (rule.kind === 'FIXED' ? 'FIXED_AMOUNT' : rule.kind) : null); option.setDataValue('discountValue', rule ? Number(rule.value) : null); option.setDataValue('displayName', option.label); return option; });
};
const createPricingOption = async (tenantDb, planId, input, actorId) => {
  await pricingPlan(tenantDb, planId);
  const payload = pricingOptionPayload(input);
  const option = await tenantDb.models.MembershipPricingOption.create({ ...payload, membershipPlanId: planId, status: input.status || 'ACTIVE', createdBy: actorId || null });
  await savePricingRules(tenantDb.models, option.id, payload.discountType ? [{ kind: payload.discountType === 'FIXED_AMOUNT' ? 'FIXED' : 'PERCENT', value: payload.discountValue }] : [], actorId, payload.price);
  option.setDataValue('discountType', payload.discountType); option.setDataValue('discountValue', payload.discountValue); option.setDataValue('displayName', option.label);
  await notifyPricingManagers(tenantDb, planId, option, actorId, Object.keys(input));
  return option;
};
const updatePricingOption = async (tenantDb, planId, optionId, input, actorId) => {
  const { MembershipPricingOption, MembershipPricingDiscountRule } = tenantDb.models;
  await pricingPlan(tenantDb, planId);
  const option = await MembershipPricingOption.findOne({ where: { id: optionId, membershipPlanId: planId } });
  if (!option) throw createError('Pricing option not found.', 404, 'pricing_option_not_found');
  const payload = pricingOptionPayload({ ...option.get({ plain: true }), ...input });
  const replacingRules = input.discountType !== undefined || input.discountValue !== undefined;
  if (!replacingRules && input.price !== undefined) {
    const activeFixedRule = await MembershipPricingDiscountRule.findOne({ where: { pricingOptionId: option.id, kind: 'FIXED', status: 'ACTIVE' } });
    if (activeFixedRule && require('../utils/money.utils').toMinorUnits(activeFixedRule.value) >= require('../utils/money.utils').toMinorUnits(payload.price)) {
      throw createError('The pricing option price cannot be lower than its active fixed discount. Update or remove the discount first.', 422, 'pricing_option_price_below_fixed_discount');
    }
  }
  if (replacingRules && input.discountType === undefined && input.discountValue !== undefined) {
    const activeFixedRule = await MembershipPricingDiscountRule.findOne({ where: { pricingOptionId: option.id, kind: 'FIXED', status: 'ACTIVE' } });
    if (activeFixedRule && (Number(input.discountValue) <= 0 || require('../utils/money.utils').toMinorUnits(input.discountValue) >= require('../utils/money.utils').toMinorUnits(payload.price))) {
      throw createError('A fixed discount must be greater than zero and lower than the pricing option price.', 422, 'pricing_option_discount_invalid');
    }
  }
  await option.update({ ...payload, updatedBy: actorId || null });
  if (input.discountType !== undefined || input.discountValue !== undefined) {
    await MembershipPricingDiscountRule.destroy({ where: { pricingOptionId: option.id } });
    await savePricingRules(tenantDb.models, option.id, payload.discountType ? [{ kind: payload.discountType === 'FIXED_AMOUNT' ? 'FIXED' : 'PERCENT', value: payload.discountValue }] : [], actorId, payload.price);
  }
  const activeRule = await MembershipPricingDiscountRule.findOne({ where: { pricingOptionId: option.id, status: 'ACTIVE' } });
  option.setDataValue('discountType', activeRule ? (activeRule.kind === 'FIXED' ? 'FIXED_AMOUNT' : activeRule.kind) : null);
  option.setDataValue('discountValue', activeRule ? Number(activeRule.value) : null);
  option.setDataValue('displayName', option.label);
  await notifyPricingManagers(tenantDb, planId, option, actorId, Object.keys(input));
  return option;
};
const changePricingOptionStatus = async (tenantDb, planId, optionId, status, actorId = null) => {
  await pricingPlan(tenantDb, planId);
  const option = await tenantDb.models.MembershipPricingOption.findOne({ where: { id: optionId, membershipPlanId: planId } });
  if (!option) throw createError('Pricing option not found.', 404, 'pricing_option_not_found');
  if (status === 'ARCHIVED') {
    const [quoteCount, snapshotCount] = await Promise.all([
      tenantDb.models.MembershipPriceQuote.count({ where: { pricingOptionId: optionId, consumedAt: null, expiresAt: { [Op.gt]: new Date() } } }),
      tenantDb.models.MembershipPricingSnapshot.count({ where: { pricingOptionId: optionId } }),
    ]);
    if (quoteCount || snapshotCount) throw createError('This pricing option is still referenced.', 409, 'pricing_option_in_use');
  }
  await option.update({ status });
  await notifyPricingManagers(tenantDb, planId, option, actorId, ['status']);
  return option;
};
const duplicatePricingOption = async (tenantDb, planId, optionId, input, actorId) => {
  await pricingPlan(tenantDb, planId);
  const original = await tenantDb.models.MembershipPricingOption.findOne({ where: { id: optionId, membershipPlanId: planId } });
  if (!original) throw createError('Pricing option not found.', 404, 'pricing_option_not_found');
  const rule = await tenantDb.models.MembershipPricingDiscountRule.findOne({ where: { pricingOptionId: original.id, status: 'ACTIVE' } });
  return createPricingOption(tenantDb, planId, { ...original.get({ plain: true }), ...input, label: input.label || `${original.label} copy`, status: 'DRAFT', discountType: input.discountType ?? (rule ? (rule.kind === 'FIXED' ? 'FIXED_AMOUNT' : rule.kind) : null), discountValue: input.discountValue ?? (rule ? Number(rule.value) : null) }, actorId);
};
const previewPricingOption = async (tenantDb, planId, optionId, branchId) => {
  const plan = await pricingPlan(tenantDb, planId);
  require('./plan-availability.service').assertPlanAvailable(plan);
  const option = optionId
    ? await require('./plan-availability.service').getPricingOption(tenantDb.models, optionId)
    : await tenantDb.models.MembershipPricingOption.findOne({ where: { membershipPlanId: planId, status: 'ACTIVE' }, order: [['price', 'ASC']] });
  if (!option || option.membershipPlanId !== planId) throw createError(optionId ? 'This pricing option is not available for purchase.' : 'Pricing option not found.', 409, 'pricing_option_inactive');
  const branch = branchId ? await tenantDb.models.Branch.findByPk(branchId) : null;
  const rule = await tenantDb.models.MembershipPricingDiscountRule.findOne({ where: { pricingOptionId: option.id, status: 'ACTIVE' } });
  const result = require('./membership-pricing.service').calculateQuote({ option: { ...option.get({ plain: true }), currency: branch?.currency || 'PKR' }, joiningFeeMinor: require('../utils/money.utils').toMinorUnits(plan.joiningFee || 0), joiningFeeIncluded: Number(plan.joiningFee || 0) > 0, securityDepositMinor: require('../utils/money.utils').toMinorUnits(plan.securityFee || 0), discountCandidates: rule ? [{ eligibilityKind: 'OPTION_DURATION', kind: rule.kind, value: rule.value }] : [], maxDiscountMinor: option.maxDiscountAmount == null ? null : require('../utils/money.utils').toMinorUnits(option.maxDiscountAmount) });
  return { ...result, pricingOptionId: option.id, planId };
};
module.exports.listPricingOptions = listPricingOptions;
module.exports.createPricingOption = createPricingOption;
module.exports.updatePricingOption = updatePricingOption;
module.exports.changePricingOptionStatus = changePricingOptionStatus;
module.exports.duplicatePricingOption = duplicatePricingOption;
module.exports.previewPricingOption = previewPricingOption;
module.exports.withPricingSummary = withPricingSummary;
