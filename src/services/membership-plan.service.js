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

// NEW-432 2e: additive plan presentation fields; legacy plan fields remain intact.
const withPricingSummary = async (tenantDb, plans) => {
  const list = (Array.isArray(plans) ? plans : [plans]).filter(Boolean);
  if (!tenantDb.models.MembershipPricingOption) return plans;
  const pricing = require('./membership-pricing.service');
  for (const plan of list) {
    const options = await tenantDb.models.MembershipPricingOption.findAll({ where: { membershipPlanId: plan.id, status: 'ACTIVE' }, order: [['price', 'ASC']] });
    const serialized = options.map((option) => {
      const value = option.toJSON();
      return { ...value, durationLabel: pricing.durationLabel(value), effectiveMonthly: value.durationUnit === 'MONTH' ? pricing.effectiveMonthlyMinor(require('../utils/money.utils').toMinorUnits(value.price), value) / 100 : null };
    });
    const monthly = serialized.find((option) => option.durationUnit === 'MONTH' && option.durationValue === 1);
    const savingsOption = monthly && serialized.find((option) => option.durationUnit === 'MONTH' && option.durationValue > 1 && Math.round(Number(monthly.price) * option.durationValue * 100) > Math.round(Number(option.price) * 100));
    const savings = savingsOption ? { amount: Number((Number(monthly.price) * savingsOption.durationValue - Number(savingsOption.price)).toFixed(2)), percent: Number((((Number(monthly.price) * savingsOption.durationValue - Number(savingsOption.price)) / (Number(monthly.price) * savingsOption.durationValue)) * 100).toFixed(2)), comparisonLabel: `${savingsOption.durationValue} months at monthly price` } : null;
    if (typeof plan.setDataValue === 'function') {
      plan.setDataValue('pricingOptions', serialized);
      plan.setDataValue('startingPrice', serialized.length ? serialized[0].price : null);
      plan.setDataValue('savings', savings);
    } else Object.assign(plan, { pricingOptions: serialized, startingPrice: serialized.length ? serialized[0].price : null, savings });
  }
  return plans;
};

// ── Public: list active + public plans for a gym ──────────────────────────────
const listPublic = async (businessId, branchId) => {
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
  const plans = await models.MembershipPlan.findAll({ where, order: [['price', 'ASC']] });
  await withCurrency(tenantDb, plans, targetBranchId);
  return withPricingSummary(tenantDb, plans);
};

// ── Public: single plan ───────────────────────────────────────────────────────
const getPublic = async (planId, businessId) => {
  const { tenantDb, models, branchId } = await _tenantFromGymListing(businessId);
  const plan = await models.MembershipPlan.findOne({
    where: { id: planId, status: 'ACTIVE', isDeactivated: false, isPublic: true },
  });
  if (!plan) throw createError('Plan not found', 404);
  await withCurrency(tenantDb, plan, branchId);
  return withPricingSummary(tenantDb, plan);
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
const listForHost = async (tenantDb, branchId, organizationId, branchIds) => {
  await _ensureSchema(tenantDb);
  await _ensureTenantOnboardingPlans(tenantDb, organizationId);

  const { MembershipPlan, Branch } = tenantDb.models;
  const activeBranches = await Branch.findAll({ where: { status: 'ACTIVE' }, attributes: ['id'] });
  const activeBranchIds = activeBranches.map((b) => b.id);

  const where = {};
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
  const plans = await MembershipPlan.findAll({ where, order: [['createdAt', 'DESC']] });
  await withCurrency(tenantDb, plans, branchId);
  return withPricingSummary(tenantDb, plans);
};

// ── Host: create plan ─────────────────────────────────────────────────────────
// `transaction` — forwarded to _syncMinPrice; pass the caller's open
// platform-DB transaction when creating a plan as part of a larger unit of
// work that already holds a lock on this gym's GymListing (see
// _syncMinPrice's doc comment for exactly why this matters).
const createPlan = async (tenantDb, data, { transaction } = {}) => {
  await _ensureSchema(tenantDb);
  const { MembershipPlan, Branch } = tenantDb.models;
  const gym = await _getGym(tenantDb.models);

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

  if (plan.branchId) {
    const branch = await Branch.findByPk(plan.branchId);
    if (branch) {
      const { assertBranchNotBillingLocked } = require('./branch-billing-lock.service');
      assertBranchNotBillingLocked(branch);
    }
  }

  const allowed = ['name', 'description', 'durationType', 'durationValue', 'price',
    'joiningFee', 'securityFee', 'visitLimit', 'freezeLimitDays', 'isTrial', 'isPublic', 'isDeactivated', 'status'];
  const patch = {};
  for (const key of allowed) {
    if (data[key] !== undefined) patch[key] = data[key];
  }

  await _updateKeepingVisiblePlan(tenantDb, plan, patch);
  await _syncMinPrice(tenantDb, gym.id);
  return withCurrency(tenantDb, await plan.reload());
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
  return { durationUnit: unit, durationValue: value, membershipType: input.membershipType, status: input.status && ['DRAFT', 'ACTIVE', 'INACTIVE'].includes(input.status) ? input.status : 'ACTIVE', maxDiscountAmount: input.maxDiscountAmount == null ? null : require('../utils/money.utils').fromMinorUnits(require('../utils/money.utils').toMinorUnits(input.maxDiscountAmount)), label: String(input.label).trim(), price: require('../utils/money.utils').fromMinorUnits(priceMinor), effectiveFrom: input.effectiveFrom || null, effectiveTo: input.effectiveTo || null };
};
const savePricingRules = async (models, optionId, rules, actorId) => {
  if (!Array.isArray(rules)) return;
  for (const rule of rules) {
    if (!['PERCENT', 'FIXED'].includes(rule.kind) || !['OPTION_DURATION', 'MANUAL_CONCESSION'].includes(rule.eligibilityKind) || !Number.isFinite(Number(rule.value)) || Number(rule.value) < 0 || (rule.kind === 'PERCENT' && Number(rule.value) > 100)) throw createError('Pricing option fields are invalid.', 400, 'validation_failed');
    await models.MembershipPricingDiscountRule.create({ pricingOptionId: optionId, kind: rule.kind, value: rule.value, eligibility: { kind: rule.eligibilityKind, ...(rule.eligibility || {}) }, priority: Number(rule.priority || 0), status: 'ACTIVE', createdBy: actorId || null });
  }
};
const listPricingOptions = async (tenantDb, planId) => {
  await pricingPlan(tenantDb, planId);
  return tenantDb.models.MembershipPricingOption.findAll({ where: { membershipPlanId: planId }, order: [['createdAt', 'ASC']] });
};
const createPricingOption = async (tenantDb, planId, input, actorId) => {
  await pricingPlan(tenantDb, planId);
  const payload = pricingOptionPayload(input);
  const option = await tenantDb.models.MembershipPricingOption.create({ ...payload, membershipPlanId: planId, status: input.status || 'ACTIVE', createdBy: actorId || null });
  await savePricingRules(tenantDb.models, option.id, input.discountRules, actorId);
  return option;
};
const updatePricingOption = async (tenantDb, planId, optionId, input, actorId) => {
  const { MembershipPricingOption, MembershipPricingDiscountRule } = tenantDb.models;
  await pricingPlan(tenantDb, planId);
  const option = await MembershipPricingOption.findOne({ where: { id: optionId, membershipPlanId: planId } });
  if (!option) throw createError('Pricing option not found.', 404, 'pricing_option_not_found');
  const payload = pricingOptionPayload({ ...option.get({ plain: true }), ...input });
  await option.update({ ...payload, updatedBy: actorId || null });
  if (input.discountRules) {
    await MembershipPricingDiscountRule.destroy({ where: { pricingOptionId: option.id } });
    await savePricingRules(tenantDb.models, option.id, input.discountRules, actorId);
  }
  return option;
};
const changePricingOptionStatus = async (tenantDb, planId, optionId, status) => {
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
  return option;
};
const duplicatePricingOption = async (tenantDb, planId, optionId, input, actorId) => {
  await pricingPlan(tenantDb, planId);
  const original = await tenantDb.models.MembershipPricingOption.findOne({ where: { id: optionId, membershipPlanId: planId } });
  if (!original) throw createError('Pricing option not found.', 404, 'pricing_option_not_found');
  return createPricingOption(tenantDb, planId, { ...original.get({ plain: true }), ...input, label: input.label || `${original.label} copy`, status: 'DRAFT', discountRules: [] }, actorId);
};
const previewPricingOption = async (tenantDb, planId, optionId, branchId) => {
  await pricingPlan(tenantDb, planId);
  const option = optionId ? await tenantDb.models.MembershipPricingOption.findOne({ where: { id: optionId, membershipPlanId: planId, status: 'ACTIVE' } }) : await tenantDb.models.MembershipPricingOption.findOne({ where: { membershipPlanId: planId, status: 'ACTIVE' }, order: [['price', 'ASC']] });
  if (!option) throw createError(optionId ? 'This pricing option is not available for purchase.' : 'Pricing option not found.', 409, 'pricing_option_inactive');
  const branch = branchId ? await tenantDb.models.Branch.findByPk(branchId) : null;
  const result = require('./membership-pricing.service').calculateQuote({ option: { ...option.get({ plain: true }), currency: branch?.currency || 'PKR' } });
  return { ...result, pricingOptionId: option.id, planId };
};
module.exports.listPricingOptions = listPricingOptions;
module.exports.createPricingOption = createPricingOption;
module.exports.updatePricingOption = updatePricingOption;
module.exports.changePricingOptionStatus = changePricingOptionStatus;
module.exports.duplicatePricingOption = duplicatePricingOption;
module.exports.previewPricingOption = previewPricingOption;
