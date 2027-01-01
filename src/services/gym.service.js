const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const { GymListing, Tenant, User, UserGymMembership, sequelize } = require('../models/platform');
const { Op } = require('sequelize');
const { createError, buildPagination } = require('../utils/response.utils');
const { likeContains } = require('../utils/sql-like');
const { SubscriptionStatus } = require('../constants/subscription-status');
const { PaymentStatus, InvoiceStatus } = require('../constants/payment-status');
const subscriptionQuotaService = require('./subscription-quota.service');
const payoutAccountService = require('./payout-account.service');
const { getNextInvoiceNumber } = require('./invoice-sequence.service');
const { normalizeCurrency, isSupportedCurrency } = require('../utils/currency.utils');
const { assertAreaInCity } = require('./places.service');
const areaRequests = require('./area-requests.service');
const branchHours = require('./branch-hours.service');
const { activatedWhere } = require('./membership-eligibility.service');
const { isAccountGenderAuthoritative } = require('./effective-gender.service');
const planAvailability = require('./plan-availability.service');

/** A valid IANA timezone, or a 400. Intl throws on an unknown zone, which would break every date in the branch. */
const _assertTimezone = (timezone) => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: timezone });
  } catch (e) {
    throw createError(`Unknown timezone "${timezone}". Use an IANA name such as Asia/Karachi.`, 400);
  }
};

const _assertCurrency = (currency) => {
  if (!isSupportedCurrency(currency)) {
    throw createError(`Currency "${currency}" is not supported for a branch.`, 400);
  }
};

const { addPlanDuration: _calcEndDate } = require('../utils/business-date.utils');

const normalizeGymGender = (value) => {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const normalized = String(value).toUpperCase();
  if (!['MALE', 'FEMALE'].includes(normalized)) {
    throw createError('gymGender must be MALE, FEMALE, or null', 422, 'invalid_gender');
  }
  return normalized;
};

// ── Private helpers ───────────────────────────────────────────────────────────

/**
 * Runs a platform-DB capacity mutation (its own transaction, separate from
 * whatever tenant-DB transaction already committed) with a few retries on
 * transient failure — replaces the bare fire-and-forget try/catch this used
 * to be, which silently dropped a returned slot if the platform DB hiccuped
 * right after the tenant-DB commit succeeded. `fn` must be idempotent (via
 * subscriptionQuotaService.recordCapacityEvent) so a retry after a partial
 * failure can never double-apply. Only logs (never throws) on final
 * failure — the branch/org action itself already succeeded and committed;
 * losing the slot bookkeeping here is a data-integrity issue for the daily
 * reconciliation job to catch, not a reason to tell the host their delete
 * failed.
 */
const _applyPlatformCapacityStep = async (fn, failureLogPrefix, attempts = 3) => {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      await fn();
      return;
    } catch (err) {
      if (attempt === attempts) {
        console.error(`${failureLogPrefix}:`, err.message);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
    }
  }
};

/**
 * Recomputes the tenant's capacity flags after the number of real ACTIVE
 * branches changed (a delete or a restore), without changing their plan.
 *
 * Exists because `overQuotaCount` — the flag that blocks new branches and
 * restores once a downgrade leaves a host over their plan — was only ever
 * recalculated when a subscription synced or the daily cron ran. A host who
 * went over quota and then deleted a branch specifically to get back under
 * it stayed blocked until the next day, with nothing in the app they could
 * do about it.
 *
 * Passing `previousMaxBranches: null` is deliberate: the plan hasn't
 * changed, so reconcileCapacity must not treat this as an upgrade and
 * attribute phantom capacity. It only recomputes the overage.
 *
 * That recompute is also what makes deleting-while-over-quota behave
 * correctly. deleteBranch credits the freed unit back as an unbuilt slot,
 * which on its own would keep a 7-active/6-plan tenant at 7 committed and
 * still blocked. reconcileCapacity's existing downgrade-trim path then
 * trims exactly that unbuilt slot — never a real branch — so the freed unit
 * absorbs the overage instead of being banked, and the flag clears. Both
 * behaviours (bank the slot when in good standing, absorb it when over)
 * fall out of the same call; neither is special-cased here.
 *
 * Best-effort and never fatal: the branch action itself already committed.
 */
const _refreshCapacityFlags = async (organizationId, tenantDb, idempotencyPrefix, actorUserId, reasonLogPrefix) => {
  await _applyPlatformCapacityStep(async () => {
    const tenant = await Tenant.findByPk(organizationId);
    if (!tenant) return;

    const activeSub = await subscriptionQuotaService.getActiveSubscription(organizationId);
    const maxBranches = await subscriptionQuotaService.resolveMaxBranches(tenant, activeSub);

    const platformTx = await sequelize.transaction();
    try {
      await subscriptionQuotaService.reconcileCapacity(organizationId, tenantDb, maxBranches, {
        transaction: platformTx,
        previousMaxBranches: null,
        idempotencyPrefix,
        actorUserId: actorUserId || null,
        actorType: actorUserId ? 'HOST' : 'SYSTEM',
      });
      await platformTx.commit();
    } catch (err) {
      await platformTx.rollback();
      throw err;
    }
  }, reasonLogPrefix);
};

/**
 * Get the single Gym record from the tenant DB.
 * On first access (just after provisioning) there may be no Gym row yet —
 * we auto-create one from the Platform Tenant snapshot.
 */
const _getOrCreateGym = async (tenantDb, organizationId, businessId = null) => {
  const { Gym } = tenantDb.models;
  // R-120 NEW-308 (option S): a business row has the id of its business_listings row. With a `businessId` that row is
  // the one asked for (created with that id when missing); without one, the tenant's first business.
  let gym = businessId
    ? await Gym.findByPk(businessId)
    : await Gym.findOne({ order: [['createdAt', 'ASC']] });

  if (!gym) {
    let newId = businessId;
    if (!newId) {
      const firstListing = await GymListing.findOne({ where: { organizationId }, order: [['createdAt', 'ASC']], attributes: ['id'] });
      newId = firstListing ? firstListing.id : undefined;
    }
    // Seed initial data from the Platform Tenant record
    const tenant = await Tenant.findByPk(organizationId, {
      attributes: ['organizationName', 'firstBusinessName', 'firstBusinessDescription', 'genderType', 'logoUrl', 'coverImageUrl', 'phone', 'email'],
    });

    gym = await Gym.create({
      ...(newId ? { id: newId } : {}),
      name: (tenant && (tenant.firstBusinessName || tenant.organizationName)) || 'My Gym',
      description: (tenant && tenant.firstBusinessDescription) || null,
      contactPhone: (tenant && tenant.phone) || null,
      contactEmail: (tenant && tenant.email) || null,
      genderType: (tenant && tenant.genderType) || 'MIXED',
      logoUrl: (tenant && tenant.logoUrl) || null,
      coverImageUrl: (tenant && tenant.coverImageUrl) || null,
    });
  }

  return gym;
};

/**
 * Sync key public fields back to the platform GymListing record of this gym.
 * Called whenever the gym profile is updated.
 *
 * Phase 7 P5 (BUG-22): only the gym's own organization. This used to update every GymListing of
 * the tenant, so editing one organization renamed (and re-logoed) all of them. A gym not yet linked
 * to a listing (tenants from before organizations) belongs to the tenant's first organization.
 */
const _syncGymListing = async (organizationId, gym, patch) => {
  const syncFields = {};
  if (patch.name !== undefined) syncFields.name = patch.name;
  if (patch.description !== undefined) syncFields.description = patch.description;
  if (patch.logoUrl !== undefined) syncFields.logoUrl = patch.logoUrl;
  if (patch.coverImageUrl !== undefined) syncFields.coverImageUrl = patch.coverImageUrl;
  if (patch.genderType !== undefined) syncFields.genderType = patch.genderType;
  if (patch.contactPhone !== undefined) syncFields.contactPhone = patch.contactPhone;
  // phone is the alias the CMS profile form sends
  if (patch.phone !== undefined) syncFields.contactPhone = patch.phone;
  if (patch.website !== undefined) syncFields.website = patch.website;
  if (patch.imagesJson !== undefined) syncFields.imagesJson = patch.imagesJson;
  if (patch.latitude != null) syncFields.latitude = patch.latitude;
  if (patch.longitude != null) syncFields.longitude = patch.longitude;

  if (Object.keys(syncFields).length === 0) return;
  const listingId = gym && gym.id; // option S: the business id is the listing id
  if (listingId) await GymListing.update(syncFields, { where: { id: listingId, organizationId } });
};

// ── Gym profile ───────────────────────────────────────────────────────────────

// P7b (R-94): bank details are the tenant's payout account (payout-account.service), not part of an
// organization. /gyms/profile still reads and writes that tenant default for released app builds.
const getProfile = async (tenantDb, organizationId, businessId = null) => {
  const gym = await _getOrCreateGym(tenantDb, organizationId, businessId);
  const account = await payoutAccountService.getTenantDefault(organizationId);
  return {
    gym: {
      ...gym.toJSON(),
      paymentDetailsJson: account ? account.details : null,
      paymentDetailsUpdatedAt: account ? account.detailsUpdatedAt : null,
    }
  };
};

const updateProfile = async (tenantDb, organizationId, data, businessId = null) => {
  const gym = await _getOrCreateGym(tenantDb, organizationId, businessId);

  const fields = ['name', 'description', 'contactPhone', 'contactEmail', 'website', 'genderType', 'logoUrl', 'coverImageUrl', 'socialLinksJson', 'imagesJson', 'tagline', 'category', 'establishedYear'];
  fields.forEach((f) => {
    if (data[f] !== undefined) gym[f] = data[f];
  });
  await gym.save();

  // SEC-13 / P7b: the tenant default payout account (permission and re-auth checked by the controller).
  if (data.paymentDetailsJson !== undefined) {
    await payoutAccountService.saveTenantDefault(organizationId, data.paymentDetailsJson);
  }

  // Keep the public gym_listings record in sync
  await _syncGymListing(organizationId, gym, data);

  const account = await payoutAccountService.getTenantDefault(organizationId);
  return {
    gym: {
      ...gym.toJSON(),
      paymentDetailsJson: account ? account.details : null,
      paymentDetailsUpdatedAt: account ? account.detailsUpdatedAt : null,
    }
  };
};

// ── Branches ──────────────────────────────────────────────────────────────────

const listBranches = async (tenantDb, organizationId, businessId, { includeInactive = false, branchIds = null } = {}) => {
  const { Gym, Branch } = tenantDb.models;
  let gym = await Gym.findOne({ order: [['createdAt', 'ASC'], ['id', 'ASC']] });

  let whereClause = {};

  if (businessId) {
    whereClause = {
      businessId: businessId, // option S: one id per business (G11: no NULL-copy branch is listed under every business)
    };
  }

  const branches = await Branch.findAll({
    where: {
      ...whereClause,
      // NEW-44: only these branches (null = no restriction).
      ...(branchIds ? { id: { [Op.in]: branchIds } } : {}),
      // includeInactive surfaces deleted branches too (status ordering puts
      // ACTIVE ones first) — used only by the "restore a deleted branch" UI,
      // never by any default listing.
      ...(includeInactive ? {} : { status: { [Op.ne]: 'INACTIVE' } }),
    },
    order: [['status', 'ASC'], ['createdAt', 'ASC']],
  });

  const mappedBranches = branches.map((b) => b.toJSON());

  // NEW-265 (A4 reads): each branch's pending or rejected area request.
  return { gym, branches: await areaRequests.withPendingAreas('branch', organizationId, mappedBranches) };
};

/**
 * The tenant's total ACTIVE branch count across every organization it owns —
 * the branch-count subscription is one shared pool for the whole account,
 * not a separate allowance per organization (see the pricing model discussed
 * when the IAP staircase plans were built). Counting scoped to a single
 * businessId here would let a host exceed their real total simply by
 * spreading branches across multiple organizations.
 */
const _countActiveBranchesForTenant = async (tenantDb) => {
  return tenantDb.models.Branch.count({ where: { status: 'ACTIVE' } });
};

/** A plan number of the branch body, or undefined (the default) when blank, not a number or below `min`. */
const _atLeast = (value, min) => (value === null || value === undefined || value === '' || !(Number(value) >= min) ? undefined : Number(value));

/**
 * Creates the Branch row and its mandatory membership plan(s). No quota
 * check, no transaction/lock management — callers that already hold the
 * tenant's platformTx lock (createListing, below) call this directly instead
 * of going through createBranch's own lock, which would otherwise try to
 * acquire a second lock on the same already-locked tenant row and risk a
 * deadlock.
 *
 * `transaction` — the caller's own open platform-DB transaction, if any.
 * Forwarded to membershipPlanService.createPlan so its minPrice sync writes
 * through the SAME connection instead of a second one contending for a lock
 * this transaction already holds on the target GymListing — omitting this
 * doesn't error, it just silently costs ~50s per branch (MySQL's
 * innodb_lock_wait_timeout) waiting on itself before giving up. Both current
 * callers (createBranch, createListing) always have one open.
 */
const _createBranchRecord = async (tenantDb, gym, targetListingId, data, { transaction, allowNoPlan = false } = {}) => {
  const hoursValues = branchHours.resolveWrite(data, {}); // R-113 H4 / H5
  const { Branch } = tenantDb.models;

  // NEW-146: no plan is ever invented (it used to be "<branch> Membership" at 0, visible to
  // travellers). Only an administrator may add a branch without plans (the CMS form has none):
  // it is not live for travellers until the host adds a visible plan (R-77).
  const packages = Array.isArray(data.packages) ? data.packages : [];
  if (packages.length === 0 && !allowNoPlan) {
    throw createError('At least 1 membership package/plan is required to create a branch', 400);
  }

  // Phase 7 P5 (NEW-147, BUG-05): keep each plan's "Show to Travellers" (absent = visible, as
  // provisioning does), and refuse before anything is created when no plan would be visible.
  if (packages.length > 0 && !packages.some((pkg) => pkg && pkg.name && pkg.price != null && pkg.isPublic !== false)) {
    throw createError('Show at least one plan to travellers before you submit.', 422, 'visible_plan_required');
  }

  // Validate every wizard plan against the already-created Gym profile before creating the branch.
  // Otherwise an incompatible audience could leave a branch behind with only some plans created.
  require('./membership-audience.service').assertPlanAudiencesCompatible(gym.genderType, packages);

  // GLB-01 / GLB-02: timezone and currency per branch. A new branch inherits its organization's first branch,
  // so a host who set USD / America/New_York once is not asked again for every branch.
  const sibling = await Branch.findOne({
    where: { businessId: gym.id },
    order: [['createdAt', 'ASC']],
    attributes: ['timezone', 'currency'],
    // No `transaction`: the one passed in is the caller's PLATFORM-DB transaction, not a tenant-DB one.
  });
  const currency = normalizeCurrency(data.currency) || (sibling && sibling.currency) || 'PKR';
  const timezone = data.timezone || (sibling && sibling.timezone) || 'Asia/Karachi';
  _assertCurrency(currency);
  _assertTimezone(timezone);

  const branch = await Branch.create({
    businessId: gym.id,
    currency,
    timezone,
    branchName: data.branchName,
    address: data.address || data.addressLine1 || null,
    cityId: data.cityId || null,
    areaId: data.areaId || null,
    latitude: data.latitude || null,
    longitude: data.longitude || null,
    googlePlaceId: data.googlePlaceId || null,
    openingTime: hoursValues ? hoursValues.openingTime : null,
    closingTime: hoursValues ? hoursValues.closingTime : null,
    hoursJson: hoursValues ? hoursValues.hoursJson : null,
    phone: data.phone || null,
    facilitiesJson: Array.isArray(data.facilities) ? data.facilities : (data.facilitiesJson || null),
    imagesJson: Array.isArray(data.images) ? data.images : (data.imagesJson || null),
    tagline: data.tagline || null,
    category: data.category || null,
    description: data.description || null,
    establishedYear: data.establishedYear ? parseInt(data.establishedYear) : null,
    floorArea: data.floorArea ? parseInt(data.floorArea) : null,
    addressLine1: data.addressLine1 || data.address || null,
    addressLine2: data.addressLine2 || null,
    postalCode: data.postalCode || null,
    country: data.country || null,
    status: 'ACTIVE',
    travelerVisibilityStatus: 'active',
  });

  // Create initial membership packages (mandatory: at least 1)
  const membershipPlanService = require('./membership-plan.service');
  let createdPlansCount = 0;
  for (const pkg of packages) {
    if (!pkg.name || pkg.price === undefined || pkg.price === null) continue;
    try {
      await membershipPlanService.createPlan(tenantDb, {
        branchId: branch.id,
        name: pkg.name,
        price: pkg.price,
        audience: pkg.audience || 'EVERYONE',
        durationType: pkg.durationType || 'MONTHLY',
        durationValue: pkg.durationValue || 1,
        description: pkg.description || null,
        // NEW-370: every plan field the client sends. `packages.*` has no route rule for these, so the
        // bounds of the plan routes apply here; a value outside them takes createPlan's default.
        joiningFee: _atLeast(pkg.joiningFee, 0),
        securityFee: _atLeast(pkg.securityFee, 0),
        visitLimit: _atLeast(pkg.visitLimit, 1),
        freezeLimitDays: _atLeast(pkg.freezeLimitDays, 0),
        isTrial: pkg.isTrial === true || pkg.isTrial === 'true',
        isPublic: pkg.isPublic !== false,
      }, { transaction, gym });
      createdPlansCount++;
    } catch (pkgErr) {
      console.warn('[Branch Creation] Package creation error:', pkgErr.message);
      throw pkgErr;
    }
  }

  if (packages.length > 0 && createdPlansCount === 0) {
    throw createError('Failed to create initial membership plan for branch. At least 1 valid plan is required.', 400);
  }

  return branch;
};

const _notifyBranchLimitReached = async (organizationId, tenant) => {
  try {
    const notificationsService = require('./notifications.service');
    if (tenant && tenant.ownerUserId) {
      await notificationsService.createNotification({
        userId: tenant.ownerUserId,
        role: 'host',
        type: 'branch_quota_reached',
        title: 'Branch Limit Reached',
        message: 'You have reached your branch listing quota! Upgrade your package to add more branch listings.',
        deepLink: '/host/businesses',
        metadataJson: { organizationId }
      });
    }
  } catch (notifErr) {
    console.warn('[Notification Error] Failed to create branch quota reached notification:', notifErr.message);
  }
};

/**
 * How many ACTIVE branches an organization still has. Used both for the
 * advisory "this is the last one" warning before a destructive action, and
 * for the cascade decision after it.
 */
const _countActiveBranchesInListing = async (tenantDb, listingId) => {
  if (!listingId) return 0;
  return tenantDb.models.Branch.count({ where: { businessId: listingId, status: 'ACTIVE' } });
};

/**
 * Business rule: an organization must never exist without at least one
 * branch. Called after the last branch leaves one (deleted)
 * to take the now-empty organization down with it.
 *
 * Deliberately re-counts rather than trusting the caller's earlier check:
 * branches live in the tenant DB and organizations in the platform DB, so
 * the two can't share a transaction (the same reason deleteBranch's capacity
 * step is already split out and made idempotent). Re-counting here, after
 * the branch change has committed, means two concurrent deletions of the
 * last two branches both arrive at the correct answer instead of each
 * seeing the other's branch as still alive — and the ORG_DELETED event's
 * idempotency key makes the duplicate attempt a no-op.
 *
 * Any reservedSlots left on the organization are intentionally left in
 * place and simply go inert: getUsedCapacity only sums reservedSlots for
 * organizations that aren't INACTIVE, so the capacity returns to the
 * tenant's shared pool — exactly the behaviour deleteOrganization already
 * documents and relies on. Nothing the host paid for is lost: what they can
 * still build is maxBranches - activeBranches, which this doesn't touch.
 */
const _deactivateOrganizationIfEmpty = async (tenantDb, listingId, actorUserId, reason) => {
  if (!listingId) return false;
  const remaining = await _countActiveBranchesInListing(tenantDb, listingId);
  if (remaining > 0) return false;

  // Looked up by id alone and the tenant read off the row itself — the
  // callers below are already operating on this organization's own branch,
  // so re-deriving the tenant here is both simpler and one less thing a
  // caller can get wrong.
  const listing = await GymListing.findByPk(listingId);
  if (!listing || listing.status === 'INACTIVE') return false;

  await listing.update({ status: 'INACTIVE', primaryBranchId: null });
  await subscriptionQuotaService.recordCapacityEvent(
    {
      organizationId: listing.organizationId,
      listingId,
      action: 'BUSINESS_DELETED',
      delta: 0,
      reservedSlotsBefore: listing.reservedSlots,
      reservedSlotsAfter: listing.reservedSlots,
      actorUserId: actorUserId || null,
      actorType: actorUserId ? 'HOST' : 'SYSTEM',
      reason,
      idempotencyKey: `org_deleted:${listingId}`,
    },
    { transaction: null }
  );
  return true;
};

/**
 * Advisory guard before deleting a branch. Throws a 409 the client can recognise and turn into an
 * "are you sure?" dialog, unless the caller has already confirmed. Purely a
 * warning mechanism — the actual cascade is decided by
 * _deactivateOrganizationIfEmpty after the fact, so losing this race just
 * means the host wasn't prompted, never that the data ends up wrong.
 */
const _guardLastBranchInOrganization = async (tenantDb, branch, confirmed) => {
  if (confirmed || !branch.businessId) return;
  const activeInListing = await _countActiveBranchesInListing(tenantDb, branch.businessId);
  if (activeInListing > 1) return;

  const listing = await GymListing.findByPk(branch.businessId);
  const err = createError(
    `This is the last branch in "${listing?.name || 'this organization'}". ` +
      'Continuing will also remove the organization.',
    409
  );
  err.code = 'last_branch_in_organization';
  // `data` (not `details`) — that's the key errorHandler.js actually
  // forwards to the client alongside `code`.
  err.data = { listingId: branch.businessId, businessName: listing?.name || null };
  throw err;
};

const createBranch = async (tenantDb, organizationId, data, createdByUserId = null, options = {}) => {
  // R-113 H4 / H5: the weekly schedule (or the old pair), checked before anything is created.
  branchHours.resolveWrite(data, {});
  const {
    transaction: callerTx = null,
    skipCapacityCheck = false,
    actorType = null,
    reason = null,
    isProvisioning = false,
    allowNoPlan = false,
  } = options;

  // NEW-259: the area must be one of the city's areas. Approval (isProvisioning) copies a draft that was
  // checked when the host saved it, and must not fail on older drafts (it moves the links itself, A9).
  // NEW-265 (A4): or a pending area request of the caller / the caller's tenant → a `branch` link.
  // Administrators pick real areas only (R-109 F7): their routes never pass areaRequestId here.
  let areaChoice = { kind: 'keep' };
  if (!isProvisioning) {
    areaChoice = await areaRequests.resolveAreaChoice(areaRequests.parseAreaChoice(data), {
      cityId: data.cityId, userId: createdByUserId, organizationId,
    });
    const values = areaRequests.rowValues(areaChoice);
    data = { ...data, areaId: values ? values.areaId : null };
  }

  const isLocalTx = !callerTx;
  const platformTx = callerTx || (await sequelize.transaction());
  try {
    // Acquire exclusive write lock on Tenant record in platform DB to serialize branch creations for this tenant.
    const tenant = isLocalTx
      ? await Tenant.findByPk(organizationId, { lock: true, transaction: platformTx })
      : await Tenant.findByPk(organizationId, { transaction: platformTx });
    if (!tenant) {
      throw createError('Tenant not found', 404);
    }

    let targetListingId = data.businessId;
    if (!targetListingId) {
      const firstListing = await GymListing.findOne({
        where: { organizationId },
        order: [['createdAt', 'ASC'], ['id', 'ASC']],
        transaction: platformTx,
      });
      if (firstListing) targetListingId = firstListing.id;
    }

    // Building into an organization that already has a reserved (paid,
    // unbuilt) slot converts that reservation into a real branch — it
    // doesn't consume any NEW capacity, since that unit was already counted
    // as used the moment it was reserved (see subscription-quota.service.js
    // #getUsedCapacity). Only check fresh capacity when there's no
    // reservation to draw on.
    let targetListing = null;
    if (targetListingId) {
      targetListing = await GymListing.findByPk(targetListingId, { lock: true, transaction: platformTx });
    }
    // NEW-303 M2 (Q2, enterprise §1.4): a branch is only added to an approved business. Building the held first
    // branch on approval (isProvisioning) is the one exception: it is how the business gets its first branch.
    if (targetListing && !isProvisioning && !(targetListing.status === 'ACTIVE' && targetListing.kycStatus === 'APPROVED')) {
      throw createError('This business has not been approved yet.', 409, 'business_not_approved');
    }
    let consumingReservedSlot = !!(targetListing && targetListing.reservedSlots > 0);

    if (!consumingReservedSlot && !skipCapacityCheck) {
      const activeSub = await subscriptionQuotaService.getActiveSubscription(organizationId, { transaction: platformTx });

      // A recent downgrade can leave real ACTIVE branches alone exceeding
      // the new plan (see subscription-quota.service.js#reconcileCapacity)
      // — never resolved by touching those branches, only by blocking
      // further NEW consumption until the host upgrades or closes some
      // themselves. Filling an already-reserved slot above is still allowed
      // even in this state since it doesn't add to the overage.
      if (activeSub && activeSub.overQuotaCount > 0 && !isProvisioning) {
        const err = createError(
          'Your account is over its current plan\'s branch capacity following a recent downgrade. Upgrade your plan or close another branch before adding a new one.',
          403
        );
        err.code = 'account_over_quota';
        throw err;
      }

      const maxBranches = await subscriptionQuotaService.resolveMaxBranches(tenant, activeSub, { transaction: platformTx });
      const usedCapacity = await subscriptionQuotaService.getUsedCapacity(organizationId, tenantDb, { transaction: platformTx });

      // NEW-303 M3 (walkthrough W4): the pool is organization-wide. When every unit is taken but one sits unbuilt on
      // another approved business, it moves to this business first (one ledger pair), then the build consumes it.
      let donated = false;
      if (usedCapacity >= maxBranches && !isProvisioning && targetListing) {
        const donor = await GymListing.findOne({
          where: { organizationId, status: 'ACTIVE', reservedSlots: { [Op.gt]: 0 }, id: { [Op.ne]: targetListing.id } },
          order: [['reservedSlots', 'DESC'], ['createdAt', 'ASC']],
          lock: true,
          transaction: platformTx,
        });
        if (donor) {
          const transferId = crypto.randomUUID();
          const actorUserId = createdByUserId;
          const actorKind = actorType || (actorUserId ? 'HOST' : 'SYSTEM');
          const { applied } = await subscriptionQuotaService.recordCapacityEvent({
            organizationId, listingId: donor.id, action: 'SLOT_TRANSFERRED', delta: -1,
            reservedSlotsBefore: donor.reservedSlots, reservedSlotsAfter: donor.reservedSlots - 1,
            actorUserId, actorType: actorKind,
            reason: `1 unbuilt slot moved to business ${targetListing.id} to build a branch`,
            idempotencyKey: `slot_transfer_out:${transferId}`,
          }, { transaction: platformTx });
          if (applied) {
            await subscriptionQuotaService.recordCapacityEvent({
              organizationId, listingId: targetListing.id, action: 'SLOT_TRANSFERRED', delta: 1,
              reservedSlotsBefore: targetListing.reservedSlots, reservedSlotsAfter: targetListing.reservedSlots + 1,
              actorUserId, actorType: actorKind,
              reason: `1 unbuilt slot received from business ${donor.id} to build a branch`,
              idempotencyKey: `slot_transfer_in:${transferId}`,
            }, { transaction: platformTx });
            await donor.decrement('reservedSlots', { by: 1, transaction: platformTx });
            await targetListing.increment('reservedSlots', { by: 1, transaction: platformTx });
            await targetListing.reload({ transaction: platformTx });
            consumingReservedSlot = true;
            donated = true;
          }
        }
      }

      if (usedCapacity >= maxBranches && !isProvisioning && !donated) {
        _notifyBranchLimitReached(organizationId, tenant).catch((notifErr) => {
          console.warn('[Notification Error] Failed to create branch quota reached notification:', notifErr.message);
        });
        const err = createError('Branch limit reached', 403);
        err.code = 'branch_limit_reached';
        throw err;
      }
    }

    const gym = await _getOrCreateGym(tenantDb, organizationId, targetListingId || null); // option S: gym.id = listing id

    const branch = await _createBranchRecord(tenantDb, gym, targetListingId, data, {
      transaction: platformTx,
      allowNoPlan,
    });
    await areaRequests.applyChoiceToLink(areaChoice, { organizationId, target: 'branch', targetId: branch.id }, { transaction: platformTx });

    if (consumingReservedSlot) {
      // Completes the audit trail for the reverse of BRANCH_DELETED: this
      // reserved slot — paid for, previously unbuilt — has now become a
      // real branch. Doesn't change usedCapacity (reservedSlots-1,
      // activeBranches+1, net zero) but every OTHER capacity-changing
      // action gets a capacity_events row, so this one should too.
      await subscriptionQuotaService.recordCapacityEvent(
        {
          organizationId,
          listingId: targetListing.id,
          branchId: branch.id,
          action: 'SLOT_CONSUMED_BUILD',
          delta: -1,
          reservedSlotsBefore: targetListing.reservedSlots,
          reservedSlotsAfter: targetListing.reservedSlots - 1,
          actorUserId: createdByUserId,
          actorType: actorType || (createdByUserId ? 'HOST' : 'SYSTEM'),
          reason: reason || `Branch "${branch.branchName}" built into a reserved slot`,
          idempotencyKey: `slot_consumed_build:${branch.id}`,
        },
        { transaction: platformTx }
      );
      await targetListing.decrement('reservedSlots', { by: 1, transaction: platformTx });
    }

    if (isLocalTx) {
      await platformTx.commit();
    }
    return { branch };
  } catch (err) {
    if (isLocalTx) {
      await platformTx.rollback();
    }
    throw err;
  }
};

const getBranch = async (tenantDb, branchId) => {
  const { Branch } = tenantDb.models;
  const branch = await Branch.findOne({
    where: { id: branchId, status: 'ACTIVE' },
  });
  if (!branch) throw createError('Branch not found or has been deleted', 404);
  return { branch };
};

/**
 * Moves `count` units of unbuilt (paid, reserved but not yet a real branch)
 * capacity from one organization to another. Doesn't change the tenant's
 * total usage: the slots already counted wherever they were.
 */
const transferReservedSlots = async (organizationId, fromListingId, toBusinessId, count = 1, actorUserId = null) => {
  if (fromListingId === toBusinessId) {
    throw createError('Source and target organization must be different', 400);
  }
  const t = await sequelize.transaction();
  try {
    const from = await GymListing.findOne({ where: { id: fromListingId, organizationId }, lock: true, transaction: t });
    const to = await GymListing.findOne({ where: { id: toBusinessId, organizationId }, lock: true, transaction: t });
    if (!from || !to) throw createError('Organization not found', 404);
    if (from.reservedSlots < count) throw createError('Not enough unbuilt slots on the source organization to move', 400);

    // Both sides of the move get their own event. A transfer mutates two
    // listings' reservedSlots, so recording only the source's -count (as
    // this did) left the target's +count with nothing in the ledger to
    // account for it — which meant Σ(events) for that listing no longer
    // equalled its reservedSlots, and any audit replaying the ledger would
    // report drift on a perfectly healthy tenant. See
    // subscription-quota.service.js#auditCapacity, which depends on the
    // ledger being a complete record of every mutation.
    //
    // Single-transaction, platform-DB-only action (unlike deleteBranch's
    // cross-DB step) — a failure rolls back everything atomically, so there's
    // no partial-failure state to dedupe against. The keys only need to be
    // unique; they share one transfer id so the pair can never half-apply.
    const transferId = crypto.randomUUID();
    const { applied } = await subscriptionQuotaService.recordCapacityEvent(
      {
        organizationId,
        listingId: fromListingId,
        action: 'SLOT_TRANSFERRED',
        delta: -count,
        reservedSlotsBefore: from.reservedSlots,
        reservedSlotsAfter: from.reservedSlots - count,
        actorUserId,
        actorType: actorUserId ? 'HOST' : 'SYSTEM',
        reason: `${count} slot(s) moved to organization ${toBusinessId}`,
        idempotencyKey: `slot_transfer_out:${transferId}`,
      },
      { transaction: t }
    );
    if (applied) {
      await subscriptionQuotaService.recordCapacityEvent(
        {
          organizationId,
          listingId: toBusinessId,
          action: 'SLOT_TRANSFERRED',
          delta: count,
          reservedSlotsBefore: to.reservedSlots,
          reservedSlotsAfter: to.reservedSlots + count,
          actorUserId,
          actorType: actorUserId ? 'HOST' : 'SYSTEM',
          reason: `${count} slot(s) received from organization ${fromListingId}`,
          idempotencyKey: `slot_transfer_in:${transferId}`,
        },
        { transaction: t }
      );
      await from.decrement('reservedSlots', { by: count, transaction: t });
      await to.increment('reservedSlots', { by: count, transaction: t });
    }
    await t.commit();

    await Promise.all([from.reload(), to.reload()]);
    return { from, to };
  } catch (err) {
    await t.rollback();
    throw err;
  }
};

const updateBranch = async (tenantDb, branchId, data, { organizationId = null, userId = null } = {}) => {
  const { Branch, MembershipPlan } = tenantDb.models;
  const branch = await Branch.findByPk(branchId);
  if (!branch) throw createError('Branch not found', 404);
  // R-113 H4 / H5: the week or the old pair, decided before anything changes (422 / 409).
  const hoursValues = branchHours.resolveWrite(data, branch);

  // NEW-259: a new city or area must still pair up (the city sent, else the branch's own).
  // NEW-265 (A4, R-109 F1): or a pending area request; kept when neither key is sent, cleared by null or
  // a real area. A kept request must stay in the branch's city.
  const nextCityId = data.cityId !== undefined ? data.cityId : branch.cityId;
  const areaChoice = await areaRequests.resolveAreaChoice(areaRequests.parseAreaChoice(data), {
    cityId: nextCityId, userId, organizationId,
  });
  if (areaChoice.kind === 'keep' && data.cityId !== undefined) {
    await assertAreaInCity({ cityId: nextCityId, areaId: branch.areaId });
    await areaRequests.assertKeptLinkInCity({ organizationId, target: 'branch', targetId: branch.id, cityId: nextCityId });
  }
  const areaValues = areaRequests.rowValues(areaChoice);
  data = { ...data };
  delete data.areaRequestId;
  if (areaValues) data.areaId = areaValues.areaId;
  else delete data.areaId;

  // `status` is NOT an editable field, and this is the single most important
  // rule in this file.
  //
  // A branch's ACTIVE/INACTIVE state is the thing branch-count billing is
  // sold against, so every transition has to go through the one path that
  // also settles capacity: deleteBranch (credits a reservedSlot back,
  // cascades member subscriptions/staff/plans, writes a CapacityEvent) or
  // restoreBranch (re-checks capacity against the plan, consumes a slot,
  // writes a CapacityEvent). This function does none of that.
  //
  // Leaving `status` in the writable list below was a live, exploitable
  // capacity bypass, reachable from PUT /gyms/branches/:branchId and
  // PATCH /host/branches/:branchId/listing-content, and actually triggered
  // in production by the CMS branch Edit form — which posted the branch's
  // whole shape back including status. Deleting a branch credits a slot,
  // building a new one spends it, and then flipping the deleted one back to
  // ACTIVE here handed the host a permanently free branch with the credit
  // still on the books: observed live as 7 active branches on a 6-branch
  // plan. The same class of bypass was already found and closed in
  // admin.service.js#updateTenantBranchStatus; this was the same hole one
  // function over.
  //
  // Rejected loudly rather than silently dropped, so a client still sending
  // it is a visible 400 instead of a silent no-op that looks like it worked.
  if (data.status !== undefined && data.status !== branch.status) {
    const err = createError(
      'A branch\'s status cannot be changed here. Use the delete/restore endpoints, which settle branch capacity as part of the transition.',
      400
    );
    err.code = 'branch_status_immutable_here';
    throw err;
  }

  // Traveler visibility can only be turned on for a branch that is actually
  // live. Previously this was blocked only incidentally — deleteBranch
  // cascades every membership plan to INACTIVE, so the plan check below
  // happened to fail for a deleted branch — which meant the guarantee
  // silently depended on an unrelated cascade rather than being stated.
  if (data.travelerVisibilityStatus === 'active' && branch.status !== 'ACTIVE') {
    throw createError('Cannot make a deleted branch visible to travelers — restore it first', 400);
  }

  if (data.travelerVisibilityStatus === 'active' && branch.adminSuspended) {
    throw createError('Cannot make a suspended branch visible to travelers — administrator review required', 403);
  }

  // Publishing to travelers requires at least 1 active public membership plan.
  if (data.travelerVisibilityStatus === 'active') {
    const activePublicPlansCount = await MembershipPlan.count({
      where: {
        branchId,
        status: 'ACTIVE',
        isPublic: true,
        isDeactivated: false,
      }
    });
    if (activePublicPlansCount === 0) {
      throw createError('Cannot publish or activate a branch without at least 1 active public membership plan', 400);
    }
  }

  // GLB-01 / GLB-02: timezone and currency are validated here, not trusted from the client.
  if (data.timezone !== undefined && data.timezone !== branch.timezone) {
    _assertTimezone(data.timezone);
    branch.timezone = data.timezone;
  }
  if (data.currency !== undefined && normalizeCurrency(data.currency) !== branch.currency) {
    const next = normalizeCurrency(data.currency);
    _assertCurrency(next);
    // Existing payments, invoices and payouts keep the old code (completed payments are immutable), so a branch
    // that already moved money cannot change currency: its ledger would mix two currencies.
    const { Payment, Payout } = tenantDb.models;
    const used = (await Payment.count({ where: { branchId } })) + (Payout ? await Payout.count({ where: { branchId } }) : 0);
    if (used > 0) {
      const err = createError('This branch already has payments, so its currency can no longer be changed.', 409);
      err.code = 'branch_currency_locked';
      throw err;
    }
    branch.currency = next;
  }

  // Deliberately no 'status' — see the guard above.
  // R-113: openingTime / closingTime are written from hoursValues (the schedule's summary), never directly.
  const fields = ['branchName', 'address', 'cityId', 'areaId', 'latitude', 'longitude', 'googlePlaceId', 'phone', 'facilitiesJson', 'imagesJson', 'travelerVisibilityStatus', 'tagline', 'category', 'tagsJson', 'description', 'establishedYear', 'floorArea', 'addressLine1', 'addressLine2', 'postalCode', 'country'];
  fields.forEach((f) => {
    if (data[f] !== undefined) branch[f] = data[f];
  });
  // Support sending facilities as plain array (CMS form sends it as 'facilities')
  if (Array.isArray(data.facilities)) branch.facilitiesJson = data.facilities;
  if (Array.isArray(data.images)) branch.imagesJson = data.images;
  if (Array.isArray(data.tags)) branch.tagsJson = data.tags;
  if (hoursValues) Object.assign(branch, hoursValues);
  await branch.save();
  await areaRequests.applyChoiceToLink(areaChoice, { organizationId, target: 'branch', targetId: branch.id });

  return { branch };
};

// ── Delete block (P5b item 3, R-81) ───────────────────────────────────────────
// A branch is never deleted while it still has paid-up members, upcoming
// bookings, or money in progress. No refunds are decided here: the host settles
// them (approves or rejects the payments) or waits until the memberships end, or
// pauses the branch instead, which hides it from travellers and loses nothing.

const DELETE_BLOCK_REASONS = [
  ['activeMemberships', 'active_memberships'],
  ['upcomingBookings', 'upcoming_bookings'],
  ['pendingPayments', 'pending_payments'],
  ['cashCollectedPayments', 'cash_collected_payments'],
];

const _emptyBlockCounts = () => ({ activeMemberships: 0, upcomingBookings: 0, pendingPayments: 0, cashCollectedPayments: 0 });

const _blockReasons = (counts) =>
  DELETE_BLOCK_REASONS.filter(([key]) => counts[key] > 0).map(([key, code]) => ({ code, count: counts[key] }));

/**
 * What still stops this branch from being deleted, counted on the branch's
 * own business date:
 * - activeMemberships: ACTIVE or FROZEN, started, not ended (paid, time left);
 * - upcomingBookings: a PENDING request, or a paid membership that starts later;
 * - pendingPayments / cashCollectedPayments: PENDING / STAFF_COLLECTED payments
 *   at the branch or for one of its memberships.
 */
const _branchDeleteBlockers = async (tenantDb, branch, transaction = null) => {
  const { MemberSubscription, Payment } = tenantDb.models;
  const { computeBusinessDate } = require('./ledger.service');
  const today = computeBusinessDate(new Date(), branch.timezone);
  const paid = [SubscriptionStatus.ACTIVE, SubscriptionStatus.FROZEN];

  const activeMemberships = await MemberSubscription.count({
    where: {
      branchId: branch.id,
      status: { [Op.in]: paid },
      activatedAt: { [Op.ne]: null },
      [Op.and]: [
        { [Op.or]: [{ startDate: null }, { startDate: { [Op.lte]: today } }] },
        { [Op.or]: [{ endDate: null }, { endDate: { [Op.gte]: today } }] },
      ],
    },
    transaction,
  });
  const upcomingBookings = await MemberSubscription.count({
    where: {
      branchId: branch.id,
      [Op.or]: [
        { status: SubscriptionStatus.PENDING },
        { status: { [Op.in]: paid }, startDate: { [Op.gt]: today } },
      ],
    },
    transaction,
  });

  const subscriptionIds = (
    await MemberSubscription.findAll({ where: { branchId: branch.id }, attributes: ['id'], raw: true, transaction })
  ).map((r) => r.id);
  const atBranch = {
    [Op.or]: [{ branchId: branch.id }, ...(subscriptionIds.length ? [{ referenceEntityId: { [Op.in]: subscriptionIds } }] : [])],
  };
  const paymentCount = (status) => Payment.count({ where: { [Op.and]: [atBranch, { status }] }, transaction });
  const pendingPayments = await paymentCount(PaymentStatus.PENDING);
  const cashCollectedPayments = await paymentCount(PaymentStatus.STAFF_COLLECTED);

  const counts = { activeMemberships, upcomingBookings, pendingPayments, cashCollectedPayments };
  return { counts, reasons: _blockReasons(counts) };
};

const _deleteBlockedError = (code, message, data) => {
  const err = createError(message, 409, code);
  err.data = { ...data, canPause: true };
  return err;
};

/**
 * Every branch's blockers, plus the organization totals. `branches` are only
 * the blocked ones.
 */
const _organizationDeleteBlockers = async (tenantDb, branches, transaction = null) => {
  const counts = _emptyBlockCounts();
  const blocked = [];
  for (const branch of branches) {
     
    const result = await _branchDeleteBlockers(tenantDb, branch, transaction);
    for (const key of Object.keys(counts)) counts[key] += result.counts[key];
    if (result.reasons.length > 0) {
      blocked.push({ branchId: branch.id, branchName: branch.branchName, counts: result.counts, reasons: result.reasons });
    }
  }
  return { counts, reasons: _blockReasons(counts), branches: blocked };
};

const BRANCH_DELETE_BLOCKED_MESSAGE =
  'This branch still has active members, upcoming bookings or payments to settle. ' +
  'Settle them or wait until they end, or pause the branch instead.';
const ORGANIZATION_DELETE_BLOCKED_MESSAGE =
  'Some branches in this organization still have active members, upcoming bookings or payments to settle. ' +
  'Settle them or wait until they end, or pause those branches instead.';

/**
 * The tenant-DB half of deleting one branch, inside the caller's transaction
 * `t` (deleteBranch: one branch; deleteOrganization: all of its branches in
 * one transaction). Returns what the platform-DB half needs after commit.
 */
const _cascadeBranchDeletion = async (tenantDb, branch, deletedByUserId, t) => {
  const {
    MembershipPlan,
    MemberSubscription,
    GymStaff,
    Trainer,
    Announcement,
    ClassSchedule,
    StaffActionRequest,
  } = tenantDb.models;
  const branchId = branch.id;

  // 1. Mark branch INACTIVE and traveler visibility deactivated
  await branch.update({
    status: 'INACTIVE',
    travelerVisibilityStatus: 'deactivated',
    deactivatedAt: new Date(),
    deactivatedBy: deletedByUserId || null,
    deactivationReason: 'Branch deleted by host/admin',
  }, { transaction: t });

  // 2. Cascade deactivation to all membership plans for this branch
  if (MembershipPlan) {
    await MembershipPlan.update(
      { status: 'INACTIVE', isPublic: false },
      { where: { branchId }, transaction: t }
    );
  }

  // 3. Cancel what is left of this branch's memberships. The delete block
  // above means none of them is paid-up or upcoming any more: these are
  // memberships whose time ran out before the expiry job marked them. Their
  // ids go to the platform copy after commit (P5b item 5).
  let cancelledSubscriptionIds = [];
  if (MemberSubscription) {
    cancelledSubscriptionIds = (
      await MemberSubscription.findAll({
        where: { branchId, status: { [Op.in]: ['ACTIVE', 'PENDING', 'FROZEN', 'PAST_DUE'] } },
        attributes: ['id'],
        raw: true,
        transaction: t,
      })
    ).map((r) => r.id);
    if (cancelledSubscriptionIds.length > 0) {
      await MemberSubscription.update(
        { status: 'CANCELLED' },
        { where: { id: { [Op.in]: cancelledSubscriptionIds } }, transaction: t }
      );
    }
  }

  // 4. Terminate active staff assignments on this branch and revoke branch RoleAssignments (RBAC-09)
  if (GymStaff) {
    await GymStaff.update(
      { employmentStatus: 'TERMINATED' },
      { where: { branchId, employmentStatus: 'ACTIVE' }, transaction: t }
    );
  }

  const teamService = require('./team.service');
  await teamService.revokeBranchAssignments(
    {
      tenantDb,
      organizationId: branch.organizationId || tenantDb.organizationId,
      userId: 'system:branch_deleted',
    },
    branchId,
    { transaction: t }
  );

  // 5. Cancel any pending staff action requests for this branch
  if (StaffActionRequest) {
    await StaffActionRequest.update(
      { status: 'CANCELLED' },
      { where: { branchId, status: 'PENDING' }, transaction: t }
    );
  }

  // 6. Deactivate/delete announcements, schedules, trainers for this branch
  if (Announcement) {
    await Announcement.destroy({ where: { branchId }, transaction: t });
  }
  if (ClassSchedule) {
    await ClassSchedule.destroy({ where: { branchId }, transaction: t });
  }
  if (Trainer) {
    await Trainer.update(
      { status: 'INACTIVE' },
      { where: { branchId }, transaction: t }
    );
  }

  // CAP-02: Write tenant-DB Outbox row inside tenant transaction t
  // so cross-database capacity credit can never be lost if the process
  // dies between the tenant commit and the platform credit.
  let outboxEntry = null;
  const deactivatedTimestamp = branch.deactivatedAt ? branch.deactivatedAt.getTime() : Date.now();
  const idempotencyKey = `branch_delete:${branch.id}:${deactivatedTimestamp}`;

  if (branch.businessId) {
    const listing = await GymListing.findByPk(branch.businessId, { attributes: ['id', 'organizationId'] });
    if (listing) {
      const capacityOutboxService = require('./capacity-outbox.service');
      outboxEntry = await capacityOutboxService.createOutboxEntry(
        tenantDb,
        {
          eventType: 'BRANCH_DELETED',
          payloadJson: {
            organizationId: listing.organizationId,
            listingId: listing.id,
            branchId: branch.id,
            action: 'BRANCH_DELETED',
            delta: 1,
            reservedSlotsDelta: 1,
            actorUserId: deletedByUserId || null,
            actorType: deletedByUserId ? 'HOST' : 'SYSTEM',
            reason: `Branch "${branch.branchName}" deleted`,
            idempotencyKey,
          },
          idempotencyKey,
        },
        { transaction: t }
      );
    }
  }

  return { outboxEntry, cancelledSubscriptionIds };
};

/**
 * The platform-DB half of deleting one branch, after the tenant transaction
 * committed. MySQL cannot share one transaction across two databases, so each
 * step here is idempotent and recovered by a sweep if it fails.
 */
const _afterBranchDeletion = async (tenantDb, branch, deletedByUserId, { outboxEntry, cancelledSubscriptionIds }) => {
  // P5b item 5: the platform copy members read their memberships from.
  if (cancelledSubscriptionIds.length > 0) {
    try {
      await UserGymMembership.update(
        { status: 'CANCELLED' },
        { where: { subscriptionId: { [Op.in]: cancelledSubscriptionIds } } }
      );
    } catch (syncErr) {
      console.warn('[Branch Deletion] Failed to cancel the platform membership copies:', syncErr.message);
    }
  }

  // 7. Give the organization back the capacity this branch was using, as an
  // unbuilt slot — applied via the Capacity Outbox processor. If this
  // immediate call fails or the process died, the daily sweep recovers it
  // using the exact same CapacityEvent.idempotencyKey.
  if (outboxEntry) {
    const capacityOutboxService = require('./capacity-outbox.service');
    await _applyPlatformCapacityStep(async () => {
      await capacityOutboxService.processOutboxEntry(tenantDb, outboxEntry.id);
    }, '[Branch Deletion] Failed to return capacity to the organization after 3 attempts — outbox sweep will process it');
  }

  // 7a. Recompute the over-quota flag now that one fewer branch is active,
  // so a host who deleted a branch specifically to get back under their plan
  // is unblocked immediately rather than at the next daily reconciliation.
  // Keyed on this exact delete so a retry can't double-trim.
  if (branch.businessId) {
    const listingForTenant = await GymListing.findByPk(branch.businessId);
    if (listingForTenant) {
      await _refreshCapacityFlags(
        listingForTenant.organizationId,
        tenantDb,
        `capacity_refresh_delete:${branch.id}:${branch.deactivatedAt.getTime()}`,
        deletedByUserId,
        '[Branch Deletion] Failed to refresh capacity flags after 3 attempts — overQuotaCount may be stale until the daily reconciliation runs'
      );
    }
  }

  // 7b. If that was the organization's last branch, the organization goes
  // with it — see _deactivateOrganizationIfEmpty for why the capacity the
  // host paid for survives this untouched.
  let businessDeleted = false;
  try {
    businessDeleted = await _deactivateOrganizationIfEmpty(
      tenantDb,
      branch.businessId,
      deletedByUserId,
      `Organization emptied by deletion of its last branch "${branch.branchName}"`
    );
  } catch (orgErr) {
    console.warn('[Branch Deletion] Failed to deactivate the now-empty organization:', orgErr.message);
  }

  // 8. Re-sync minPrice for the gym profile — this deleted branch's plans
  // are now INACTIVE and shouldn't factor into the gym's displayed minPrice.
  try {
    const membershipPlanService = require('./membership-plan.service');
    await membershipPlanService.syncMinPrice(tenantDb, branch.businessId);
  } catch (syncErr) {
    console.warn('[Branch Deletion] Warning re-syncing minPrice:', syncErr.message);
  }

  return { businessDeleted };
};

/**
 * P5b item 7 (R-81): deleting an organization never touches the GymsEra plan.
 * When that plan bills through the App Store or Google Play, the host is told
 * it keeps renewing and where to cancel it. Never cancels anything itself.
 * Same live statuses and store pages as the account-deletion preflight.
 */
const _storePlanNotice = async (organizationId) => {
  if (!organizationId) return null;
  const { LIVE_SUBSCRIPTION_STATUSES, STORE_MANAGE_URLS } = require('./account-deletion.service');
  const { TenantSubscription } = require('../models/platform');
  const sub = await TenantSubscription.findOne({
    where: { organizationId, platform: { [Op.in]: ['IOS', 'ANDROID'] }, status: { [Op.in]: LIVE_SUBSCRIPTION_STATUSES } },
    order: [['createdAt', 'DESC']],
  });
  if (!sub) return null;
  const store = sub.platform === 'IOS' ? 'the App Store' : 'Google Play';
  return {
    platform: sub.platform,
    manageUrl: STORE_MANAGE_URLS[sub.platform],
    message:
      `Your GymsEra plan still renews through ${store}. Deleting an organization does not cancel it. ` +
      `If you no longer need it, cancel it in your ${sub.platform === 'IOS' ? 'Apple ID' : 'Google Play'} subscriptions.`,
  };
};

const deleteBranch = async (tenantDb, branchId, deletedByUserId, { confirmBusinessDeletion = false } = {}) => {
  const { Branch } = tenantDb.models;

  const t = await tenantDb.sequelize.transaction();
  let branch;
  let cascade;
  try {
    // Row-locked fetch + guard, both inside the transaction — found via
    // concurrency testing that two near-simultaneous deletes of the same
    // branch (a duplicate client request, a retried tap) could BOTH pass an
    // unlocked "already deleted?" check before either committed, each then
    // independently crediting a reservedSlot for the same branch — a real
    // double-credit path, not just a display glitch. Locking here forces the
    // second call to wait for the first to commit, so it then correctly
    // sees INACTIVE and is rejected before ever reaching the capacity step.
    branch = await Branch.findByPk(branchId, { lock: true, transaction: t });
    if (!branch || branch.status === 'INACTIVE') {
      throw createError('Branch not found or already deleted', 404);
    }

    // P5b item 3: members or money in progress → refused, with what and how many.
    const { counts, reasons } = await _branchDeleteBlockers(tenantDb, branch, t);
    if (reasons.length > 0) {
      throw _deleteBlockedError('branch_delete_blocked', BRANCH_DELETE_BLOCKED_MESSAGE, {
        branchId: branch.id,
        branchName: branch.branchName,
        counts,
        reasons,
      });
    }

    // An organization must never be left without a branch — warn before
    // taking its last one, unless the host has already confirmed they
    // understand the organization goes with it. Runs before any mutation so
    // a declined confirmation changes nothing.
    await _guardLastBranchInOrganization(tenantDb, branch, confirmBusinessDeletion);

    cascade = await _cascadeBranchDeletion(tenantDb, branch, deletedByUserId, t);
    await t.commit();
  } catch (err) {
    await t.rollback();
    throw err;
  }

  const { businessDeleted } = await _afterBranchDeletion(tenantDb, branch, deletedByUserId, cascade);
  let storePlanNotice = null;
  if (businessDeleted) {
    const listing = await GymListing.findByPk(branch.businessId, { attributes: ['organizationId'] });
    storePlanNotice = await _storePlanNotice(listing?.organizationId || tenantDb.organizationId);
  }
  return { message: 'Branch deleted successfully', businessDeleted, storePlanNotice };
};

/**
 * P5b item 2 (R-81): pause a branch. Hidden from travellers (discovery,
 * TRAVELLER_VISIBLE_BRANCH), nothing else changes: it stays ACTIVE and keeps
 * its members, plans, staff, payments, capacity and review state
 * (travelerVisibilityStatus), so resuming shows it exactly as it was. Always
 * allowed for a branch that is not deleted, also with members or money in
 * progress: it is what a host does instead of deleting. Pausing again keeps
 * the first pause time.
 */
const pauseBranch = async (tenantDb, branchId, pausedByUserId) => {
  const branch = await tenantDb.models.Branch.findByPk(branchId);
  if (!branch || branch.status !== 'ACTIVE') throw createError('Branch not found or has been deleted', 404);
  if (!branch.pausedAt) {
    await branch.update({ pausedAt: new Date(), pausedBy: pausedByUserId || null });
  }
  return { branch };
};

/** Undoes pauseBranch. Resuming a branch that is not paused changes nothing. */
const resumeBranch = async (tenantDb, branchId) => {
  const branch = await tenantDb.models.Branch.findByPk(branchId);
  if (!branch || branch.status !== 'ACTIVE') throw createError('Branch not found or has been deleted', 404);
  if (branch.pausedAt) {
    await branch.update({ pausedAt: null, pausedBy: null });
  }
  return { branch };
};

/**
 * Restores a branch previously closed via deleteBranch, flipping it back to
 * ACTIVE. Re-consumes exactly one unit of capacity, through the identical
 * check createBranch uses (this organization's own reserved slot first, else
 * fresh tenant-wide capacity) — restoring is "build again", not a free
 * undo. Deliberately does NOT restore member subscriptions, staff
 * employment, or republish membership plans/schedules: those all carry real
 * consent/legal/pricing weight and must be deliberate follow-up actions, not
 * a side effect of un-archiving the branch shell. No time limit on how long
 * after deletion this can happen — the branch's data is never purged — the
 * only gate is whether the capacity it used to hold is still available.
 */
const restoreBranch = async (tenantDb, organizationId, branchId, restoredByUserId) => {
  const { Branch } = tenantDb.models;

  // Row-locked for the branch's entire duration (held across the platform-DB
  // work below too) — same reasoning as deleteBranch's lock: an unlocked
  // "is this still INACTIVE?" check let two concurrent restores of the same
  // branch both pass, each independently consuming a capacity unit for what
  // is logically a single restore.
  const tt = await tenantDb.sequelize.transaction();
  let branch;
  try {
    branch = await Branch.findByPk(branchId, { lock: true, transaction: tt });
    if (!branch || branch.status !== 'INACTIVE') {
      throw createError('Branch not found or not currently deleted', 404);
    }
    if (!branch.businessId) {
      throw createError('This branch has no organization to restore into', 400);
    }
  } catch (err) {
    await tt.rollback();
    throw err;
  }

  const platformTx = await sequelize.transaction();
  try {
    const tenant = await Tenant.findByPk(organizationId, { lock: true, transaction: platformTx });
    if (!tenant) throw createError('Tenant not found', 404);

    const listing = await GymListing.findByPk(branch.businessId, { lock: true, transaction: platformTx });
    if (!listing) {
      throw createError('This branch\'s organization no longer exists, so the branch cannot be restored', 404);
    }

    // CAP-06: Restoring a branch whose organization was auto-deactivated reactivates
    // the organization in the same flow and consumes that organization's preserved reservedSlots first.
    if (listing.status === 'INACTIVE') {
      await listing.update({
        status: 'ACTIVE',
        primaryBranchId: branch.id,
      }, { transaction: platformTx });
    } else if (!listing.primaryBranchId) {
      await listing.update({
        primaryBranchId: branch.id,
      }, { transaction: platformTx });
    }

    const activeSub = await subscriptionQuotaService.getActiveSubscription(organizationId, { transaction: platformTx });
    if (activeSub && activeSub.overQuotaCount > 0) {
      const err = createError(
        'Your account is over its current plan\'s branch capacity following a recent downgrade. Upgrade your plan or close another branch before restoring this one.',
        403
      );
      err.code = 'account_over_quota';
      throw err;
    }

    const consumingReservedSlot = listing.reservedSlots > 0;
    if (!consumingReservedSlot) {
      const maxBranches = await subscriptionQuotaService.resolveMaxBranches(tenant, activeSub, { transaction: platformTx });
      const usedCapacity = await subscriptionQuotaService.getUsedCapacity(organizationId, tenantDb, { transaction: platformTx });
      if (usedCapacity >= maxBranches) {
        const err = createError('No free capacity to restore this branch — move an unused slot here or add capacity first', 403);
        err.code = 'branch_limit_reached';
        throw err;
      }
    }

    const { applied } = await subscriptionQuotaService.recordCapacityEvent(
      {
        organizationId,
        listingId: listing.id,
        branchId: branch.id,
        action: 'BRANCH_RESTORED',
        delta: consumingReservedSlot ? -1 : 0,
        reservedSlotsBefore: listing.reservedSlots,
        reservedSlotsAfter: consumingReservedSlot ? listing.reservedSlots - 1 : listing.reservedSlots,
        actorUserId: restoredByUserId || null,
        actorType: restoredByUserId ? 'HOST' : 'SYSTEM',
        reason: `Branch "${branch.branchName}" restored`,
        // Not timestamp-based (found broken: tenant DBs store deactivatedAt
        // as plain DATETIME with no fractional seconds, so two delete-then-
        // restore cycles on the same branch within the same wall-clock
        // second produced the SAME key — the second restore silently read
        // as "already applied" and skipped its own reservedSlots decrement,
        // leaving a phantom slot stuck forever). A random key is safe here
        // — unlike deleteBranch's capacity step, this one is a single
        // all-or-nothing platform-DB transaction (`platformTx` + the tenant-
        // DB `tt` both roll back together on any failure), so there's no
        // cross-transaction retry that needs a stable key to deduplicate
        // against; the row lock on `branch` acquired above already prevents
        // two concurrent restores of the same branch from both proceeding.
        idempotencyKey: `branch_restore:${branch.id}:${crypto.randomUUID()}`,
      },
      { transaction: platformTx }
    );
    if (applied && consumingReservedSlot) {
      await listing.decrement('reservedSlots', { by: 1, transaction: platformTx });
    }

    await platformTx.commit();
  } catch (err) {
    await platformTx.rollback();
    await tt.rollback();
    throw err;
  }

  // Still inside `tt` — the branch row lock acquired above has been held
  // this whole time, so no concurrent restore of this same branch could
  // have gotten this far in the meantime.
  await branch.update({
    status: 'ACTIVE',
    travelerVisibilityStatus: 'deactivated', // host re-publishes visibility explicitly, same as a brand-new branch
    deactivatedAt: null,
    deactivatedBy: null,
    deactivationReason: null,
  }, { transaction: tt });
  await tt.commit();

  // Recompute the over-quota flag now that one more branch is active —
  // deliberately after the commit above, so the tenant-DB row lock isn't
  // held while this takes platform-DB listing locks. Keyed on this restore.
  await _refreshCapacityFlags(
    organizationId,
    tenantDb,
    `capacity_refresh_restore:${branch.id}:${Date.now()}`,
    restoredByUserId,
    '[Branch Restore] Failed to refresh capacity flags after 3 attempts — overQuotaCount may be stale until the daily reconciliation runs'
  );

  return { branch };
};

/**
 * Deletes an organization (GymListing). Never silently drops branches: if it
 * has any real branches or unbuilt reserved slots, the caller must confirm
 * with 'deleteBranches', which soft-deletes all of its branches the same way
 * deleteBranch does above (never a hard delete), in one tenant transaction,
 * and only when none of them is blocked (P5b item 3). The organization itself
 * is soft-deleted (status INACTIVE), same as a branch. Moving branches to
 * another organization was removed (P5b, R-81): it is not a strategy any more.
 */
const deleteOrganization = async (tenantDb, organizationId, listingId, { strategy, deletedByUserId }) => {
  if (strategy !== undefined && strategy !== null && strategy !== 'deleteBranches') {
    const err = createError('Deleting an organization deletes its branches. Moving them is not available.', 400);
    err.code = 'invalid_strategy';
    throw err;
  }
  const listing = await GymListing.findOne({ where: { id: listingId, organizationId } });
  if (!listing || listing.status === 'INACTIVE') {
    throw createError('Organization not found or already deleted', 404);
  }

  const { Branch } = tenantDb.models;
  const branches = await Branch.findAll({ where: { businessId: listingId, status: 'ACTIVE' }, order: [['createdAt', 'ASC']] });

  // P5b item 3: what stops any of its branches from being deleted is said
  // first, before the host is asked to confirm deleting them.
  const blockers = await _organizationDeleteBlockers(tenantDb, branches);
  if (blockers.branches.length > 0) {
    throw _deleteBlockedError('organization_delete_blocked', ORGANIZATION_DELETE_BLOCKED_MESSAGE, { businessId: listingId, ...blockers });
  }

  if (branches.length > 0 || listing.reservedSlots > 0) {
    if (strategy !== 'deleteBranches') {
      const err = createError(
        `This organization has ${branches.length} branch(es)` +
          `${listing.reservedSlots > 0 ? ` and ${listing.reservedSlots} unbuilt slot(s)` : ''}. ` +
          'Deleting the organization deletes them too. Confirm to continue.',
        409
      );
      err.code = 'organization_has_branches';
      throw err;
    }

    // All of its branches in one tenant transaction: all deleted, or none.
    // The blockers are checked again under the row locks, so a membership
    // sold since the check above still stops it.
    const cascades = [];
    if (branches.length > 0) {
      const t = await tenantDb.sequelize.transaction();
      try {
        const locked = await Branch.findAll({
          where: { id: { [Op.in]: branches.map((b) => b.id) }, status: 'ACTIVE' },
          order: [['createdAt', 'ASC']],
          lock: true,
          transaction: t,
        });
        const lockedBlockers = await _organizationDeleteBlockers(tenantDb, locked, t);
        if (lockedBlockers.branches.length > 0) {
          throw _deleteBlockedError('organization_delete_blocked', ORGANIZATION_DELETE_BLOCKED_MESSAGE, { businessId: listingId, ...lockedBlockers });
        }
        for (const branch of locked) {
           
          cascades.push({ branch, cascade: await _cascadeBranchDeletion(tenantDb, branch, deletedByUserId, t) });
        }
        await t.commit();
      } catch (err) {
        await t.rollback();
        throw err;
      }
    }
    for (const { branch, cascade } of cascades) {
       
      await _afterBranchDeletion(tenantDb, branch, deletedByUserId, cascade);
    }
    // reservedSlots are simply released back to the shared pool by
    // deleting the organization itself below — getUsedCapacity only sums
    // reservedSlots for organizations that still exist.
  }

  await listing.update({ status: 'INACTIVE' });
  await subscriptionQuotaService.recordCapacityEvent(
    {
      organizationId,
      listingId,
      action: 'BUSINESS_DELETED',
      delta: 0,
      reservedSlotsBefore: listing.reservedSlots,
      reservedSlotsAfter: listing.reservedSlots,
      actorUserId: deletedByUserId || null,
      actorType: deletedByUserId ? 'HOST' : 'SYSTEM',
      reason: `Organization "${listing.name}" deleted`,
      idempotencyKey: `org_deleted:${listingId}`,
    },
    { transaction: null }
  );
  return { message: 'Organization deleted successfully', storePlanNotice: await _storePlanNotice(organizationId) };
};

// ── Staff ─────────────────────────────────────────────────────────────────────

const listStaff = async (tenantDb, branchId) => {
  const { Branch, GymStaff } = tenantDb.models;
  const branch = await Branch.findOne({
    where: { id: branchId, status: 'ACTIVE' },
  });
  if (!branch) throw createError('Branch not found or has been deleted', 404);

  const staff = await GymStaff.findAll({
    where: { branchId, employmentStatus: 'ACTIVE' },
    order: [['createdAt', 'ASC']],
  });

  return { branch, staff };
};

const assignStaff = async (tenantDb, branchId, userId, designation, actor = null) => {
  const { Branch, GymStaff } = tenantDb.models;
  const { User } = require('../models/platform');
  const teamService = require('./team.service');
  const accessService = require('./access.service');

  const branch = await Branch.findByPk(branchId);
  if (!branch) throw createError('Branch not found', 404);

  const { assertBranchNotBillingLocked } = require('./branch-billing-lock.service');
  assertBranchNotBillingLocked(branch);

  const user = await User.findByPk(userId);
  if (!user) throw createError('User not found', 404);

  const roleKey = mapDesignationToRoleKey(designation, false);
  const actorId = actor ? actor.id || actor.sub : null;
  let actorGrants = actor?.grants;
  if (!actorGrants) {
    const { Tenant } = require('../models/platform');
    const tenant = await Tenant.findByPk(tenantDb.organizationId);
    if (tenant && tenant.ownerUserId === actorId) {
      actorGrants = accessService.ownerGrants();
    } else if (actorId) {
      actorGrants = await accessService.resolve(tenantDb, tenantDb.organizationId, actorId, branchId);
    } else {
      actorGrants = accessService.emptyGrants();
    }
  }

  const ctx = {
    tenantDb,
    organizationId: tenantDb.organizationId,
    grants: actorGrants,
    userId: actorId,
  };

  const inviteResult = await teamService.inviteMember(ctx, {
    email: user.email,
    fullName: user.fullName,
    phone: user.phone,
    roleKey,
    scopeType: 'BRANCH',
    branchIds: [branchId],
    assignToAllBranches: false,
    jobTitle: designation || null,
  });

  // Sync GymStaff HR record
  let staffMember = null;
  if (GymStaff) {
    staffMember = await GymStaff.findOne({ where: { branchId, userId } });
    if (staffMember) {
      await staffMember.update({
        designation: designation || roleKey,
        employmentStatus: 'ACTIVE',
        status: 'active',
      });
    } else {
      staffMember = await GymStaff.create({
        branchId,
        userId,
        email: user.email,
        designation: designation || roleKey,
        employmentStatus: 'ACTIVE',
        status: 'active',
      });
    }
  }

  return { staffMember, assignment: inviteResult.assignment };
};

const removeStaff = async (tenantDb, branchId, staffId, actor = null) => {
  const { GymStaff, RoleAssignment, RoleAssignmentBranch } = tenantDb.models;
  const { Op } = require('sequelize');
  const membershipService = require('./membership.service');
  const accessService = require('./access.service');

  let staffMember = null;
  let targetUserId = null;

  if (GymStaff) {
    staffMember = await GymStaff.findOne({ where: { id: staffId, branchId } });
    if (staffMember) {
      targetUserId = staffMember.userId;
      await staffMember.update({ employmentStatus: 'TERMINATED', status: 'declined' });
    }
  }

  if (!staffMember && RoleAssignment) {
    const a = await RoleAssignment.findByPk(staffId);
    if (a) targetUserId = a.userId;
  }

  if (!targetUserId) throw createError('Staff assignment not found', 404);

  // Revoke branch RoleAssignment
  if (RoleAssignment && RoleAssignmentBranch) {
    const links = await RoleAssignmentBranch.findAll({ where: { branchId } });
    const assignmentIds = links.map((l) => l.assignmentId);

    const assignments = await RoleAssignment.findAll({
      where: {
        id: assignmentIds,
        userId: targetUserId,
        status: { [Op.in]: ['INVITED', 'ACTIVE', 'SUSPENDED'] },
      },
    });

    const now = new Date();
    const actorId = actor ? actor.id || actor.sub : 'system:legacy_remove';

    for (const a of assignments) {
      await RoleAssignmentBranch.destroy({ where: { assignmentId: a.id, branchId } });
      const remaining = await RoleAssignmentBranch.count({ where: { assignmentId: a.id } });
      if (remaining === 0) {
        await a.update({ status: 'REVOKED', revokedBy: actorId, revokedAt: now });
      }
      await membershipService.syncUserOrgIndex(tenantDb.organizationId, targetUserId, tenantDb);
      await accessService.bumpUserPermissionVersion(targetUserId);
    }
  }

  return { message: 'Staff member removed from branch' };
};

// ── Gym profile images ────────────────────────────────────────────────────────

const addGymImages = async (tenantDb, organizationId, newUrls, businessId = null) => {
  const gym = await _getOrCreateGym(tenantDb, organizationId, businessId);
  const existing = Array.isArray(gym.imagesJson) ? gym.imagesJson : [];
  const combined = [...existing, ...newUrls];
  await gym.update({ imagesJson: combined });
  await _syncGymListing(organizationId, gym, { imagesJson: combined });
  return { gym };
};

const removeGymImage = async (tenantDb, organizationId, imageUrl, businessId = null) => {
  const gym = await _getOrCreateGym(tenantDb, organizationId, businessId);
  const existing = Array.isArray(gym.imagesJson) ? gym.imagesJson : [];
  const updated = existing.filter((url) => url !== imageUrl);
  await gym.update({ imagesJson: updated });
  await _syncGymListing(organizationId, gym, { imagesJson: updated });
  return { gym };
};

// ── Branch images ─────────────────────────────────────────────────────────────

const addBranchImages = async (tenantDb, branchId, newUrls) => {
  const { Branch } = tenantDb.models;
  const branch = await Branch.findByPk(branchId);
  if (!branch) throw createError('Branch not found', 404);

  const existing = Array.isArray(branch.imagesJson) ? branch.imagesJson : [];
  const combined = [...existing, ...newUrls];
  await branch.update({ imagesJson: combined });
  return { branch };
};

const removeBranchImage = async (tenantDb, branchId, imageUrl) => {
  const { Branch } = tenantDb.models;
  const branch = await Branch.findByPk(branchId);
  if (!branch) throw createError('Branch not found', 404);

  const existing = Array.isArray(branch.imagesJson) ? branch.imagesJson : [];
  const updated = existing.filter((url) => url !== imageUrl);
  await branch.update({ imagesJson: updated });
  return { branch };
};

// ── Members (tenant-scoped) ───────────────────────────────────────────────────
/**
 * Returns platform users who have a subscription record in this gym's tenant DB.
 * Gym hosts only ever see their own gym's members.
 */
// NEW-244: every member with a subscription at a permitted branch, including expired ones, each
// with the plan status the app shows (`membershipStatus`, utils/membership-status.utils.js).
// `status` stays the platform account status; `?status=` filters on it, `?membershipStatus=` on
// the plan status.
const listMembers = async (tenantDb, organizationId, { q, status, membershipStatus, gymGender, noContact = false, branchId, branchIds, genderBranchIds, genderManageBranchIds, genderScope = 'BOTH', genderScopes = null, page, limit, offset }) => {
  const { MemberSubscription, Branch, MembershipPlan } = tenantDb.models;
  const { MembershipDisplayStatus, membershipDisplayStatus, isBetterMembership } = require('../utils/membership-status.utils');
  const { computeBusinessDate } = require('./ledger.service');

  const wantedPlanStatus = membershipStatus ? String(membershipStatus).toUpperCase() : null;
  if (wantedPlanStatus && !Object.values(MembershipDisplayStatus).includes(wantedPlanStatus)) {
    throw createError(
      `membershipStatus must be one of ${Object.values(MembershipDisplayStatus).join(', ')}`,
      422,
      'invalid_membership_status'
    );
  }

  const activeBranches = await Branch.findAll({ where: { status: 'ACTIVE' }, attributes: ['id', 'branchName', 'timezone'] });
  const activeBranchIds = activeBranches.map((b) => b.id);
  if (activeBranchIds.length === 0) {
    return { members: [], pagination: buildPagination(0, page, limit) };
  }

  const { activatedWhere } = require('./membership-eligibility.service');
  const subWhere = activatedWhere();
  const normalizedGender = normalizeGymGender(gymGender);
  if (branchId) {
    if (!activeBranchIds.includes(branchId)) {
      return { members: [], pagination: buildPagination(0, page, limit) };
    }
    subWhere.branchId = branchId;
  } else if (Array.isArray(branchIds)) {
    const allowed = branchIds.filter((id) => activeBranchIds.includes(id));
    if (allowed.length === 0) {
      return { members: [], pagination: buildPagination(0, page, limit) };
    }
    subWhere.branchId = { [Op.in]: allowed };
  } else {
    subWhere.branchId = { [Op.in]: activeBranchIds };
  }

  const subscriptions = await MemberSubscription.findAll({
    where: subWhere,
    attributes: ['id', 'userId', 'branchId', 'membershipPlanId', 'status', 'endDate', 'activatedAt', 'gymGender', 'updatedAt', 'createdAt'],
    order: [['endDate', 'DESC'], ['activatedAt', 'DESC'], ['updatedAt', 'DESC']],
    raw: true,
  });
  // One subscription speaks for each member: select the best current row before
  // applying gender scope. Filtering rows first lets an old NULL-gender row
  // resurrect a member whose current subscription is out of scope.
  const branchById = new Map(activeBranches.map((b) => [b.id, b]));
  const scope = require('./member-gender-scope.service');
  const allGenderEnriched = await scope.withEffectiveGymGender(tenantDb, subscriptions);
  const inScope = allGenderEnriched.filter((row) => scope.allows(genderScopes ? genderScopes[row.branchId] : genderScope, row.effectiveGymGender ?? row.gymGender));
  const currentByUser = new Map();
  for (const row of inScope.sort((a, b) => new Date(b.createdAt || b.updatedAt || 0) - new Date(a.createdAt || a.updatedAt || 0))) {
    const prior = currentByUser.get(row.userId);
    if (!prior || (row.status === 'ACTIVE' && prior.status !== 'ACTIVE')) currentByUser.set(row.userId, row);
  }
  const todayByBranch = new Map();
  const todayAt = (id) => {
    if (!todayByBranch.has(id)) todayByBranch.set(id, computeBusinessDate(new Date(), branchById.get(id)?.timezone));
    return todayByBranch.get(id);
  };
  const shown = new Map();
  for (const s of subscriptions) {
    const candidate = { ...s, displayStatus: membershipDisplayStatus(s, todayAt(s.branchId)) };
    const current = shown.get(s.userId);
    if (!current || isBetterMembership(candidate, current)) shown.set(s.userId, candidate);
  }

  const genderEnriched = await scope.withEffectiveGymGender(tenantDb, [...shown.values()]);
  const visibleSubscriptions = scope.selectAuthoritativeSubscriptions(genderEnriched, { genderScope, genderScopes });
  shown.clear();
  for (const subscription of visibleSubscriptions) shown.set(subscription.userId, subscription);

  // Filters apply to the authoritative subscription only. Applying them in SQL
  // first can select a historical NULL-gender/expired row and resurrect a member.
  for (const [userId, subscription] of shown) {
    if (normalizedGender !== undefined && normalizeGymGender(subscription.effectiveGymGender ?? subscription.gymGender) !== normalizedGender) shown.delete(userId);
    else if (membershipStatus && subscription.displayStatus !== wantedPlanStatus) shown.delete(userId);
  }

  const userIds = [...shown.values()].map((s) => s.userId);

  if (userIds.length === 0) {
    return { members: [], pagination: buildPagination(0, page, limit) };
  }

  const identities = await require('./devices/device-identity.service').identitiesOf(tenantDb, userIds);
  const where = { id: { [Op.in]: userIds } };
  if (status) where.status = status;
  if (q) {
    where[Op.or] = [
      { fullName: { [Op.like]: likeContains(q) } },
      { [Op.and]: [{ contactless: false }, { email: { [Op.like]: likeContains(q) } }] },
      { phone: { [Op.like]: likeContains(q) } },
    ];
    const matchingCodeIds = userIds.filter((id) => {
      const pin = identities.get(id)?.pin;
      return pin != null && `M-${String(pin).padStart(6, '0')}`.toLowerCase().includes(String(q).toLowerCase());
    });
    if (matchingCodeIds.length) where[Op.or].push({ id: { [Op.in]: matchingCodeIds } });
  }

  if (noContact) where.contactless = true;

  const { count, rows } = await User.findAndCountAll({
    where,
    // NEW-404: isVerified too, the same column GET /users/:id reports (the list's Verified column).
    attributes: ['id', 'fullName', 'email', 'phone', 'status', 'isVerified', 'profileImageUrl', 'createdAt', 'contactless', 'claimedAt', 'deletedAt'],
    order: [['createdAt', 'DESC']],
    limit,
    offset,
  });

  const planIds = [...new Set(rows.flatMap((u) => [shown.get(u.id)?.membershipPlanId, currentByUser.get(u.id)?.membershipPlanId]).filter(Boolean))];
  const plans = planIds.length
    ? await MembershipPlan.findAll({ where: { id: { [Op.in]: planIds } }, attributes: ['id', 'name'], paranoid: false })
    : [];
  const planName = new Map(plans.map((p) => [p.id, p.name]));
  const members = rows.map((u) => {
    const s = shown.get(u.id);
    const identity = identities.get(u.id);
    return {
      id: u.id,
      fullName: u.fullName,
      email: u.contactless ? null : u.email,
      phone: u.phone,
      status: u.status,
      isVerified: u.isVerified,
      profileImageUrl: u.profileImageUrl,
      createdAt: u.createdAt,
      contactless: u.contactless,
      genderManagedByAccount: isAccountGenderAuthoritative(u),
      noContact: !!u.contactless,
      memberCode: identity?.pin == null ? null : `M-${String(identity.pin).padStart(6, '0')}`,
      membershipStatus: s.displayStatus,
      subscriptionStatus: s.status,
      planName: planName.get(s.membershipPlanId) || null, // NEW-187: never an invented plan
      endDate: s.endDate || null,
      currentSubscription: (() => {
        const current = currentByUser.get(u.id);
        return current ? {
          id: current.id,
          status: current.status,
          planId: current.membershipPlanId,
          planName: planName.get(current.membershipPlanId) || null,
          endDate: current.endDate || null,
          branchId: current.branchId,
        } : null;
      })(),
      branchName: branchById.get(s.branchId)?.branchName || null,
      ...(genderBranchIds === null || genderBranchIds === undefined || genderBranchIds.includes(s.branchId) ? { gymGender: s.effectiveGymGender ?? s.gymGender ?? null } : {}),
      canViewGender: genderBranchIds === null || genderBranchIds === undefined || genderBranchIds.includes(s.branchId),
      canEditGender: genderManageBranchIds === null || genderManageBranchIds === undefined || genderManageBranchIds.includes(s.branchId),
    };
  });

  return { members, pagination: buildPagination(count, page, limit) };
};

// ── Member search (by email) ──────────────────────────────────────────────────
const searchMember = async (email) => {
  const user = await User.findOne({
    where: { email: email.toLowerCase().trim(), contactless: false },
    attributes: ['id', 'fullName', 'email', 'phone', 'status', 'profileImageUrl', 'isVerified', 'contactless', 'claimedAt', 'deletedAt'],
  });
  return {
    user: user
      ? {
        id: user.id,
        fullName: user.fullName,
        email: user.email,
        phone: user.phone,
        status: user.status,
        profileImageUrl: user.profileImageUrl,
        isVerified: user.isVerified,
        contactless: user.contactless,
        genderManagedByAccount: isAccountGenderAuthoritative(user),
      }
      : null,
  };
};

// ── Enroll member (walk-in or staff-assigned) ─────────────────────────────────
/**
 * @param {object|null} collection  Set when a REQUEST-tier submission was
 *   already marked collected before approval (see approval.service.js
 *   #markCollected). `{ collectedBy, collectedAt, collectionMethod }`.
 *   When present, the resulting Payment is attributed to the real collector
 *   and starts at STAFF_COLLECTED — awaiting the normal payments.verify step —
 *   instead of fabricating a COMPLETED payment credited to whoever approved
 *   the member. The subscription likewise stays PENDING until that verify,
 *   the same as any other collected-not-yet-verified payment in this app.
 */
const enrollMember = async (tenantDb, organizationId, { email, fullName, phone, planId, branchId, startDate, reason, notes, paymentMethod, waiveJoiningFee = false, gymGender, noContact = false, dateOfBirth, pricingOptionId = null, membershipType = 'INDIVIDUAL', quoteId = null }, enroller = { role: 'GYM_HOST' }, collection = null) => {
  const { MemberSubscription, MemberProfile } = tenantDb.models;
  const waiverReason = waiveJoiningFee ? require('./joining-fee-waiver.service').validateReason(reason) : null;
  const normalizedGymGender = normalizeGymGender(gymGender);
  const requestedPaymentMethod = collection?.collectionMethod || paymentMethod;
  if (requestedPaymentMethod === 'TEST' && process.env.NODE_ENV === 'production') {
    throw createError('TEST payment method is not allowed in production', 403, 'test_payment_forbidden');
  }
  const enrollerRole = typeof enroller === 'string' ? enroller : (enroller?.role || 'GYM_HOST');
  const enrollerId = typeof enroller === 'object' && enroller !== null
    ? (enroller.id || enroller.sub || enroller.userId || null)
    : null;
  const preCollected = !!(collection && collection.collectedBy);

  const normalizedEmail = String(email || '').trim().toLowerCase();
  const normalizedPhone = String(phone || '').trim();
  if (noContact && (normalizedEmail || normalizedPhone)) throw createError('A contactless member cannot have an email or phone.', 422, 'contactless_identity_incomplete');
  const matchingAccounts = [];
  if (normalizedEmail) matchingAccounts.push(await User.findOne({ where: { email: normalizedEmail } }));
  if (normalizedPhone) matchingAccounts.push(...await User.findAll({ where: { phone: normalizedPhone } }));
  const matchedAccounts = [...new Map(matchingAccounts.filter(Boolean).map((account) => [account.id, account])).values()];
  if (matchedAccounts.length > 1) throw createError('The supplied email and phone belong to different accounts.', 409, 'member_identity_conflict');
  const existingPlatformUser = matchedAccounts[0] || null;
  if (existingPlatformUser && (existingPlatformUser.role !== 'MEMBER' || existingPlatformUser.status !== 'ACTIVE' || existingPlatformUser.deletedAt)) {
    throw createError('The matching account is not an active member account.', 409, 'member_account_unavailable');
  }
  if (!existingPlatformUser && !normalizedEmail && normalizedPhone) throw createError('No active member account matches this phone.', 404, 'member_account_not_found');
  const contactless = existingPlatformUser ? existingPlatformUser.contactless === true : Boolean(noContact || (!normalizedEmail && !normalizedPhone));
  if (contactless && (!fullName || !String(fullName).trim())) throw createError('Full name is required for a no-contact member', 422, 'name_required');
  const memberId = uuidv4();
  const tenantShort = String(organizationId || 'tenant').replace(/[^a-z0-9]/gi, '').slice(0, 12).toLowerCase() || 'tenant';
  const storedEmail = existingPlatformUser?.email || (contactless ? `m-${tenantShort}-${memberId}@no-contact.gymsera.invalid` : normalizedEmail);

  // Resolve identity without creating it. All business preflight checks below
  // use this id; a contactless platform user is created only after they pass.
  const targetUserId = existingPlatformUser?.id || memberId;

  const branch = await tenantDb.models.Branch.findOne({ where: { id: branchId } });
  if (!branch) throw createError('Branch not found', 404);
  if (branch.status !== 'ACTIVE') throw createError(`Branch is not active (current status: ${branch.status})`, 404);

  const normalizedName = String(fullName || '').trim().replace(/\s+/g, ' ').toLowerCase();
  let duplicateWarning = false;
  if (normalizedName) {
    const existingSubs = await MemberSubscription.findAll({ where: { branchId }, attributes: ['userId'], raw: true });
    const existingIds = existingSubs.map((row) => row.userId).filter(Boolean);
    if (existingIds.length) {
      const sameNames = await User.findAll({ where: { id: { [Op.in]: existingIds } }, attributes: ['id', 'fullName'], raw: true });
      const nameIds = sameNames.filter((row) => String(row.fullName || '').trim().replace(/\s+/g, ' ').toLowerCase() === normalizedName).map((row) => row.id);
      if (nameIds.length && !dateOfBirth) duplicateWarning = true;
      if (nameIds.length && dateOfBirth) {
        const matchingDob = await MemberProfile.findAll({ where: { userId: { [Op.in]: nameIds }, dateOfBirth }, attributes: ['id'], raw: true });
        duplicateWarning = matchingDob.length > 0;
      }
    }
  }

  const { assertBranchNotBillingLocked } = require('./branch-billing-lock.service');
  assertBranchNotBillingLocked(branch);

  const plan = await planAvailability.getPlan(tenantDb.models, planId);
  await require('./membership-audience.service').assertAudience(tenantDb.models, plan, targetUserId, { staffManaged: true, gymGender: normalizedGymGender });
  let pricingOption = null; let boundPricingQuote = null;
  if (pricingOptionId || quoteId) {
    pricingOption = pricingOptionId && await planAvailability.getPricingOption(tenantDb.models, pricingOptionId);
    if (pricingOption && (pricingOption.membershipPlanId !== plan.id || pricingOption.membershipType !== membershipType)) throw createError('This quote expired or no longer matches the current membership price. Request a new quote.', 409, 'stale_quote');
    boundPricingQuote = quoteId && await tenantDb.models.MembershipPriceQuote.findOne({ where: { quoteId, branchId, membershipPlanId: plan.id, pricingOptionId, membershipType, consumedAt: null, expiresAt: { [Op.gt]: new Date() } } });
    if (!pricingOption || !boundPricingQuote) throw createError('This quote expired or no longer matches the current membership price. Request a new quote.', 409, 'stale_quote');
    const staffIdentityQuote = boundPricingQuote.userId === enrollerId
      && !boundPricingQuote.memberId
      && boundPricingQuote.pricingSnapshot?.staffCreated === true;
    if (staffIdentityQuote) {
      const intendedIdentityHash = require('crypto').createHash('sha256').update([email || '', phone || '', String(fullName || '').trim().toLowerCase()].map((v) => String(v).trim().toLowerCase()).join('|')).digest('hex');
      if (boundPricingQuote.pricingSnapshot?.intendedMemberHash !== intendedIdentityHash) {
        throw createError('This quote was prepared for a different member. Request a new quote.', 409, 'quote_member_mismatch');
      }
    } else if (boundPricingQuote.userId !== targetUserId || boundPricingQuote.memberId !== targetUserId) {
      throw createError('This quote expired or no longer matches the current membership price. Request a new quote.', 409, 'stale_quote');
    }
    const quotedOption = boundPricingQuote.pricingSnapshot?.option;
    if (!quotedOption
      || require('../utils/money.utils').toMinorUnits(pricingOption.price) !== require('../utils/money.utils').toMinorUnits(quotedOption.price)
      || pricingOption.durationUnit !== quotedOption.durationUnit
      || Number(pricingOption.durationValue) !== Number(quotedOption.durationValue)
      || pricingOption.membershipType !== quotedOption.membershipType) {
      throw createError('This quote expired or no longer matches the current membership price. Request a new quote.', 409, 'stale_quote');
    }
  }

  // GLB-01: "today" is the branch's today, not the server's.
  const { computeBusinessDate } = require('./ledger.service');
  const today = computeBusinessDate(new Date(), branch.timezone);
  require('../utils/business-date.utils').assertStartDateWithinWindow(startDate, today);
  if (startDate && startDate < today) {
    const { addDays, addPlanDuration } = require('../utils/business-date.utils');
    if (!reason || String(reason).trim().length < 10) throw createError('A reason of at least 10 characters is required for a custom start date', 422, 'reason_required');
    if (startDate < addDays(today, -30)) throw createError('The start date is more than 30 days old', 422, 'start_date_too_old');
    const requestedEnd = addPlanDuration(startDate, plan.durationType, plan.durationValue);
    if (requestedEnd < today) throw createError('The resulting period has already ended', 422, 'period_already_ended');
  }
  // NEW-355: the traveller and manual paths share exactly one rule. Price this
  // before a superseded PENDING row is cancelled below; pending never counts as
  // an earlier membership merely because this request cancels it.
  const priced = await require('./subscription.service').priceFirstPayment(
    tenantDb.models,
    plan,
    targetUserId,
    branchId,
    { waiveJoiningFee }
  );
  if (boundPricingQuote) {
    if (Boolean(boundPricingQuote.pricingSnapshot?.joiningFeeWaived) !== Boolean(waiveJoiningFee)) throw createError('This quote expired or no longer matches the current membership price. Request a new quote.', 409, 'stale_quote');
    priced.subtotalMinor = require('../utils/money.utils').toMinorUnits(pricingOption.price);
    priced.totalAmountMinor = require('../utils/money.utils').toMinorUnits(boundPricingQuote.amount);
    priced.joiningMinor = Math.max(0, priced.totalAmountMinor - priced.subtotalMinor - priced.securityMinor);
    priced.joiningFeeWaived = Boolean(boundPricingQuote.pricingSnapshot?.joiningFeeWaived);
    priced.waivedJoiningMinor = Number(boundPricingQuote.pricingSnapshot?.waivedJoiningMinor || 0);
  }
  const boundReferral = boundPricingQuote?.pricingSnapshot?.referral || null;
  if (boundReferral && (boundReferral.source !== 'DESK' || !boundReferral.invitationId || boundReferral.partnerId == null)) {
    throw createError('This quote expired or no longer matches the current membership price. Request a new quote.', 409, 'stale_quote');
  }
  // A historical period still blocks an overlapping back-dated approval even
  // after its row has transitioned to EXPIRED. Do not limit this guard to the
  // currently active/pending states used by the entitlement guard below.
  const previousPeriod = startDate && startDate < today
    ? (await MemberSubscription.findAll({
      where: {
        userId: targetUserId,
        branchId,
        endDate: { [Op.ne]: null },
      },
      order: [['endDate', 'DESC']],
      attributes: ['endDate', 'status'],
    })).find((row) => ![SubscriptionStatus.CANCELLED, SubscriptionStatus.REJECTED, SubscriptionStatus.FAILED].includes(row.status))
    : null;
  if (startDate && previousPeriod?.endDate && startDate < String(previousPeriod.endDate).slice(0, 10)) {
    throw createError('The start date overlaps the member’s previous period', 422, 'start_date_overlaps_previous_period');
  }

  const existing = await MemberSubscription.findOne({
    where: { userId: targetUserId, branchId, status: [SubscriptionStatus.ACTIVE, SubscriptionStatus.FROZEN, SubscriptionStatus.PENDING] },
    order: [['createdAt', 'DESC']],
  });

  if (startDate && existing?.endDate && startDate < String(existing.endDate).slice(0, 10)) {
    throw createError('The start date overlaps the member’s previous period', 422, 'start_date_overlaps_previous_period');
  }

  // Claim the quote and create its tenant records in one tenant transaction.
  // Platform users use a separate database and are cleaned up if this fails.
  const transaction = await tenantDb.sequelize.transaction();
  let createdPlatformUserId = null;
  try {
  if (boundPricingQuote) {
    const [claimed] = await tenantDb.models.MembershipPriceQuote.update({ userId: targetUserId, memberId: targetUserId, consumedAt: new Date() }, {
      where: { quoteId: boundPricingQuote.quoteId, consumedAt: null, expiresAt: { [Op.gt]: new Date() } },
      transaction,
    });
    if (claimed !== 1) throw createError('This quote expired or no longer matches the current membership price. Request a new quote.', 409, 'stale_quote');
  }

  // Find or create the platform user only after the quote, audience, dates,
  // price, referral and existing-membership checks have all passed.
  const [user, userCreated] = existingPlatformUser
    ? [existingPlatformUser, false]
    : await User.findOrCreate({
      where: { email: storedEmail },
      defaults: {
        id: memberId,
        fullName: fullName || storedEmail.split('@')[0],
        phone: phone || null,
        status: 'ACTIVE',
        isVerified: true,
        role: 'MEMBER',
        contactless,
        loginDisabled: contactless,
        claimedAt: null,
      },
    });
  if (userCreated) createdPlatformUserId = user.id;

  if (existing) {
    if (existing.status === SubscriptionStatus.ACTIVE && existing.endDate && existing.endDate < today) {
      // Prior subscription has passed its end date, mark expired so new subscription can be enrolled
      await existing.update({ status: SubscriptionStatus.EXPIRED }, { transaction });
    } else if (existing.status === SubscriptionStatus.PENDING && enrollerRole === 'GYM_HOST') {
      // Pending subscription being enrolled by host: cancel previous pending record
      await existing.update({ status: SubscriptionStatus.CANCELLED, cancelledAt: new Date() }, { transaction });
    } else {
      throw createError(`Member already has an active subscription at this branch (valid until ${existing.endDate || 'active'}). Please use Renew or Change Plan instead.`, 409);
    }
  }

  const start = startDate || today;
  const end = pricingOption
    ? _calcEndDate(start, ({ DAY: 'DAILY', WEEK: 'WEEKLY', MONTH: 'MONTHLY', YEAR: 'YEARLY' })[pricingOption.durationUnit], pricingOption.durationValue)
    : _calcEndDate(start, plan.durationType, plan.durationValue);
  // A pre-collected payment isn't verified yet — the member and its
  // subscription can't be more "active" than the payment behind them, no
  // matter who approved the enrollment itself.
  const verifiesPayment = (enrollerRole === 'GYM_HOST' && !preCollected && enroller.canVerify !== false)
    || (preCollected && enroller.canVerify === true);
  const activatesMembership = (enrollerRole === 'GYM_HOST' && !preCollected) || preCollected;
  const qrCode = activatesMembership ? `GE-${crypto.randomBytes(20).toString('hex').toUpperCase()}` : null;

  await MemberProfile.findOrCreate({ where: { userId: user.id }, defaults: { userId: user.id, dateOfBirth: dateOfBirth || null }, transaction });

  const { resolveCreatorRole } = require('../utils/audit.utils');
  const creatorRole = await resolveCreatorRole(tenantDb, enrollerId, enrollerRole, branchId);
  // On the approval-execute path `enroller` is always the approver (see
  // member.commands.js), never the person who actually collected the cash —
  // resolveCreatorRole has no way to know that and resolves 'HOST' every
  // time. Same fix as the Payment record below: attribute pre-collected
  // enrollments to the real collector, not whoever approved them.
  const recordCreatedBy = preCollected ? collection.collectedBy : (enrollerId || null);
  const recordCreatedByRole = preCollected ? 'STAFF' : creatorRole;

  const subscription = await MemberSubscription.create({
    userId: user.id,
    branchId,
    membershipPlanId: planId,
    ...(pricingOption ? { pricingOptionId: pricingOption.id, membershipType } : {}),
    startDate: start,
    endDate: end,
    status: activatesMembership ? SubscriptionStatus.ACTIVE : SubscriptionStatus.PENDING,
    autoRenew: false,
    qrCode,
    subscribedAt: new Date(),
    remainingVisits: plan.visitLimit ?? null,
    sourceChannel: 'WALK_IN',
    notes: notes || null,
    createdBy: recordCreatedBy,
    createdByRole: recordCreatedByRole,
    newMemberRequest: false,
    gymGender: normalizedGymGender === undefined ? null : normalizedGymGender,
    activatedAt: activatesMembership ? new Date() : null,
  }, { transaction });

  if (normalizedGymGender !== undefined && normalizedGymGender !== null) {
    await require('./audit.service').record({ tenantDb, userId: enrollerId, roleKey: creatorRole, branchId, transaction }, {
      action: 'members.gender.updated',
      branchId,
      targetType: 'member_subscription',
      targetId: subscription.id,
      before: { gymGender: null },
      after: { gymGender: normalizedGymGender },
    });
  }

  // Walk-in enrollment: create payment record.
  // GYM_HOST enrollments auto-complete; staff enrollments go to PENDING (collect box).
  const { Payment, Invoice } = tenantDb.models;
  // Integer minor units, never float sums (PAY-02, FLOW-08).
  const { fromMinorUnits } = require('../utils/money.utils');
  const subtotalMinor = priced.subtotalMinor;
  const totalAmountMinor = priced.totalAmountMinor;
  const subtotal = fromMinorUnits(subtotalMinor);
  const totalAmount = fromMinorUnits(totalAmountMinor);

  const ledgerService = require('./ledger.service');
  const collectionDate = (preCollected && collection?.collectedAt) ? collection.collectedAt : new Date();
  const businessDate = await ledgerService.stampBusinessDate(tenantDb, branchId, collectionDate, { transaction });

  const paymentStatus = preCollected
    ? PaymentStatus.STAFF_COLLECTED
    : (verifiesPayment ? PaymentStatus.COMPLETED : PaymentStatus.PENDING);

  let reservedDeskReferral = null;
  if (boundReferral) {
    try {
      const partner = await tenantDb.models.ReferralPartner.findByPk(boundReferral.partnerId, { transaction, lock: transaction.LOCK.UPDATE });
      const invitation = await tenantDb.models.ReferralInvitation.findByPk(boundReferral.invitationId, { transaction, lock: transaction.LOCK.UPDATE });
      if (!partner || partner.status !== 'ACTIVE' || !invitation || invitation.source !== 'DESK' || invitation.status !== 'PENDING' || new Date(invitation.expiresAt) <= new Date()) {
        throw createError('This quote expired or no longer matches the current membership price. Request a new quote.', 409, 'stale_quote');
      }
      await require('./referral.service').assertProgrammeAllowsPartner(tenantDb.models, partner, branchId, transaction);
      const referralService = require('./referral.service');
      const branchRows = await tenantDb.models.Branch.findAll({ where: { businessId: partner.businessId }, attributes: ['id'], transaction });
      const priorMembership = await MemberSubscription.findOne({ where: { userId: user.id, id: { [Op.ne]: subscription.id }, branchId: { [Op.in]: branchRows.map((row) => row.id) } }, attributes: ['id'], transaction });
      const priorReferral = await tenantDb.models.ReferralInvitation.findOne({ where: { invitedUserId: user.id, businessId: partner.businessId, status: 'CONFIRMED' }, attributes: ['id'], transaction });
      const activeReferral = await tenantDb.models.ReferralInvitation.findOne({ where: { invitedUserId: user.id, businessId: partner.businessId, status: 'RESERVED', id: { [Op.ne]: invitation.id } }, attributes: ['id'], transaction });
      if (priorMembership || priorReferral || activeReferral) throw createError('This member is not eligible for a referral.', 409, 'referral_member_ineligible');
      const limitCounts = await referralService.countPartnerSlots(tenantDb.models, partner, { timezone: branch.timezone, transaction });
      if ((limitCounts.totalLimit != null && limitCounts.totalUsed > limitCounts.totalLimit) || (limitCounts.yearlyLimit != null && limitCounts.yearlyUsed > limitCounts.yearlyLimit)) throw createError('This referral partner has reached the referral limit.', 409, 'referral_limit_reached');
      invitation.status = 'RESERVED'; invitation.invitedUserId = user.id; invitation.reservedAt = new Date(); invitation.slotDate = today; invitation.expiresAt = boundPricingQuote.expiresAt;
      invitation.subscriptionId = subscription.id; await invitation.save({ transaction });
      await referralService.event(tenantDb.models, { businessId: invitation.businessId, branchId, partnerId: partner.id, invitationId: invitation.id, eventType: 'INVITATION_RESERVED', actorId: enrollerId, reason: invitation.reason }, transaction);
        reservedDeskReferral = invitation;
    } catch (err) {
      if (err.name === 'SequelizeUniqueConstraintError') throw createError('This member is not eligible for a referral.', 409, 'referral_member_ineligible');
      throw err;
    }
  }

  const payment = await Payment.create({
    userId: user.id,
    paymentFor: 'MEMBERSHIP',
    referenceEntityId: subscription.id,
    branchId,
    method: (preCollected && collection.collectionMethod) || paymentMethod || 'CASH',
    amount: totalAmount,
    currency: branch.currency || 'PKR',
    status: paymentStatus,
    verifiedBy: verifiesPayment ? enrollerId : null,
    verifiedAt: verifiesPayment ? new Date() : null,
    paidAt: verifiesPayment ? new Date() : null,
    // Pre-collected: the real collector, not the approver. Otherwise unchanged.
    createdBy: recordCreatedBy,
    createdByRole: recordCreatedByRole,
    staffCollectedBy: preCollected ? collection.collectedBy : null,
    collectedBy: preCollected ? collection.collectedBy : (verifiesPayment ? enrollerId : null),
    source: 'STAFF',
    collectedAt: preCollected ? collection.collectedAt : null,
    periodStartDate: subscription.startDate,
    periodEndDate: subscription.endDate,
    ...(boundReferral ? { expiresAt: require('./payment.service').memberPaymentExpiresAt() } : {}),
    notes: preCollected ? 'Collected prior to member approval' : null,
    businessDate,
  }, { transaction });
  if (reservedDeskReferral) {
    await reservedDeskReferral.update({ paymentId: payment.id, expiresAt: payment.expiresAt || boundPricingQuote.expiresAt }, { transaction });
    if (paymentStatus === PaymentStatus.COMPLETED) await require('./referral.service').transitionForPayment(tenantDb, payment, { action: 'CONFIRM', actorId: enrollerId, transaction });
  }
  if (activatesMembership || preCollected) ledgerService.notifyLedgerUpdated(organizationId, branchId, businessDate);

  const invoiceNo = await getNextInvoiceNumber(tenantDb, branchId, transaction);
  const invoice = await Invoice.create({
    userId: user.id,
    invoiceNo,
    invoiceType: 'MEMBERSHIP',
    referenceEntityId: subscription.id,
    branchId,
    subtotal,
    discountAmount: fromMinorUnits(priced.waivedJoiningMinor + (boundPricingQuote ? require('../utils/money.utils').toMinorUnits(boundPricingQuote.pricingSnapshot?.discountTotal || 0) : 0)),
    taxAmount: 0,
    totalAmount,
    dueDate: today,
    paidAt: verifiesPayment ? new Date() : null,
    status: verifiesPayment ? InvoiceStatus.PAID : InvoiceStatus.ISSUED,
    createdBy: recordCreatedBy,
    createdByRole: recordCreatedByRole,
  }, { transaction });

  if (boundPricingQuote) {
    for (const line of boundPricingQuote.lines || []) await tenantDb.models.InvoiceLine.create({ invoiceId: invoice.id, type: line.type, description: line.description, quantity: line.quantity || 1, unitAmount: line.unitAmount, amount: line.amount, currency: boundPricingQuote.currency, snapshot: line }, { transaction });
    await tenantDb.models.MembershipPricingSnapshot.create({ subscriptionId: subscription.id, paymentId: payment.id, invoiceId: invoice.id, quoteId: boundPricingQuote.quoteId, pricingOptionId: pricingOption.id, membershipType, durationUnit: pricingOption.durationUnit, durationValue: pricingOption.durationValue, audience: plan.audience || 'EVERYONE', unitAmount: pricingOption.price, effectiveMonthly: boundPricingQuote.pricingSnapshot.effectiveMonthly, joiningFeeIncluded: Boolean(boundPricingQuote.pricingSnapshot.joiningFeeIncluded), lines: boundPricingQuote.lines, currency: boundPricingQuote.currency }, { transaction });
  }

  let devicePin = null;
  if (contactless) {
    devicePin = await require('./devices/device-identity.service').ensurePin(tenantDb, user.id, transaction);
  }

  if (priced.joiningFeeWaived) {
    await require('./audit.service').record(
      { tenantDb, userId: enrollerId, roleKey: recordCreatedByRole, branchId, transaction },
      {
        action: 'payments.waive_joining_fee',
        targetType: 'Payment',
        targetId: payment.id,
        after: { waivedAmount: fromMinorUnits(priced.waivedJoiningMinor), paymentAmount: totalAmount, reason: waiverReason },
      }
    );
  }

  await transaction.commit();
  const result = {
    user: contactless ? { ...user.toJSON(), email: null, noContact: true } : user,
    subscription,
    userCreated,
    payment,
    invoice,
    price: require('../utils/money.utils').toMajorUnitsNumber(priced.subtotalMinor),
    joiningFee: require('../utils/money.utils').toMajorUnitsNumber(priced.joiningMinor),
    securityFee: require('../utils/money.utils').toMajorUnitsNumber(priced.securityMinor),
    total: require('../utils/money.utils').toMajorUnitsNumber(priced.totalAmountMinor),
    isNewMember: priced.isNewMember,
    joiningFeeWaived: priced.joiningFeeWaived,
    duplicateWarning,
    ...(contactless ? { noContact: true, memberCode: `M-${String(devicePin).padStart(6, '0')}`, devicePin } : {}),
  };
  const gymListing = await GymListing.findOne({ where: { organizationId }, order: [['createdAt', 'ASC'], ['id', 'ASC']] });
  if (gymListing) {
    try {
      await UserGymMembership.create({
        userId: user.id, organizationId, businessId: gymListing.id, branchId,
        subscriptionId: subscription.id, businessName: gymListing.name, planName: plan.name,
        startDate: start, endDate: end,
        status: activatesMembership ? SubscriptionStatus.ACTIVE : SubscriptionStatus.PENDING,
      });
    } catch (err) {
      // Preserve the post-commit enrollment result, but surface non-duplicate
      // index failures. The read-only orphan audit can find missing links later.
      if (err.name !== 'SequelizeUniqueConstraintError' && err.code !== 'ER_DUP_ENTRY') {
        console.error(JSON.stringify({
          event: 'enrollment_platform_membership_index_write_failed',
          errorType: /^[A-Za-z][A-Za-z0-9]*$/.test(String(err.name || '')) ? err.name : 'Error',
          errorCode: /^[A-Z0-9_]+$/.test(String(err.code || '')) ? err.code : null,
        }));
      }
    }
  }
  if (!activatesMembership) {
    try {
      const { Tenant, User: PlatformUser } = require('../models/platform');
      const tenant = await Tenant.findByPk(organizationId);
      const staffUser = enrollerId ? await PlatformUser.findByPk(enrollerId) : null;
      if (tenant?.ownerUserId) await require('./notifications.service').createNotification({
        userId: tenant.ownerUserId, role: 'host', type: 'staff_action_pending', title: 'Pending Staff Action',
        message: `${staffUser?.fullName || 'Staff'} requested to add member for ${user.fullName} at ${branch.branchName} — needs approval.`,
        deepLink: '/host/subscriptions', metadataJson: { subscriptionId: subscription.id, branchId },
      });
    } catch (notifErr) {
      console.warn('[Notification Error] Failed to create staff enrollment pending notification:', notifErr.message);
    }
  }
  if (reservedDeskReferral) await require('./referral.service').notifyPartnerJoined(tenantDb.models, reservedDeskReferral.partnerId, reservedDeskReferral.id);
  if (activatesMembership || preCollected) ledgerService.notifyLedgerUpdated(organizationId, branchId, businessDate);
  return result;
  } catch (err) {
    if (!transaction.finished) await transaction.rollback().catch(() => {});
    if (createdPlatformUserId) await User.destroy({ where: { id: createdPlatformUserId } }).catch(() => {});
    throw err;
  }
};

/**
 * Update a member's own profile fields — the "Edit member" action behind
 * `members.update`. `memberUserId` must already have some subscription at
 * `branchId`; the caller checked that in validate() before this ever runs, so
 * it isn't re-checked here.
 */
const updateMemberProfile = async (tenantDb, memberUserId, { fullName, email, phone, notes }) => {
  const user = await User.findByPk(memberUserId);
  if (!user) throw createError('Member not found', 404);

  const patch = {};
  if (fullName !== undefined && fullName !== null && fullName.trim() !== '') patch.fullName = fullName.trim();
  if (phone !== undefined) patch.phone = phone ? phone.trim() : null;
  if (email !== undefined && email !== null && email.trim() !== '') {
    const normalized = email.trim().toLowerCase();
    if (normalized !== user.email) {
      const taken = await User.findOne({ where: { email: normalized } });
      if (taken && taken.id !== user.id) {
        throw createError('That email address is already in use by another account', 409);
      }
      patch.email = normalized;
    }
  }
  if (Object.keys(patch).length > 0) await user.update(patch);

  if (notes !== undefined) {
    const { MemberProfile } = tenantDb.models;
    const [profile] = await MemberProfile.findOrCreate({
      where: { userId: memberUserId },
      defaults: { userId: memberUserId },
    });
    await profile.update({ medicalNotes: notes || null });
  }

  return user.reload();
};

const updateMemberGymGender = async (tenantDb, memberUserId, branchId, gymGender, actor = {}) => {
  const normalized = normalizeGymGender(gymGender);
  const { MemberSubscription } = tenantDb.models;
  const subscription = await MemberSubscription.findOne({
    where: {
      userId: memberUserId,
      branchId,
      status: { [Op.notIn]: [SubscriptionStatus.CANCELLED, SubscriptionStatus.REJECTED, SubscriptionStatus.FAILED].filter(Boolean) },
    },
    order: [['updatedAt', 'DESC']],
  });
  if (!subscription) throw createError('Member not found at this branch', 404);
  const oldValue = subscription.gymGender || null;
  if (oldValue !== normalized) {
    await subscription.update({ gymGender: normalized });
    await require('./audit.service').record({ tenantDb, userId: actor.id || actor.sub, roleKey: actor.roleKey, branchId, req: actor.req }, {
      action: 'members.gender.updated',
      branchId,
      targetType: 'member_subscription',
      targetId: subscription.id,
      before: { gymGender: oldValue },
      after: { gymGender: normalized },
    });
  }
  return subscription;
};

const memberGenderSummary = async (tenantDb, { branchId, branchIds, genderScope = 'BOTH', genderScopes = null } = {}) => {
  const { MemberSubscription } = tenantDb.models;
  const where = activatedWhere({ branchId, branchIds });
  const scope = require('./member-gender-scope.service');
  const rows = await scope.findAuthoritativeSubscriptions(tenantDb, {
    where,
    attributes: ['userId', 'branchId', 'gymGender', 'endDate', 'activatedAt', 'updatedAt'],
    genderScope,
    genderScopes,
  });
  const latest = new Map();
  for (const row of rows) latest.set(row.userId, row);
  const byGender = { male: 0, female: 0, notSet: 0, total: latest.size };
  for (const row of latest.values()) {
    const effectiveGender = row.effectiveGymGender ?? row.gymGender;
    if (effectiveGender === 'MALE') byGender.male++;
    else if (effectiveGender === 'FEMALE') byGender.female++;
    else byGender.notSet++;
  }
  return byGender;
};

// ── Gym-wide staff management (GYM_HOST) ─────────────────────────────────────

/**
 * List all active staff across all branches for this gym.
 * Enriches each GymStaff record with platform user data.
 */
const listAllStaff = async (tenantDb) => {
  const { GymStaff, Branch } = tenantDb.models;

  const activeBranches = await Branch.findAll({ where: { status: 'ACTIVE' }, attributes: ['id', 'branchName'] });
  const activeBranchIds = activeBranches.map((b) => b.id);
  if (activeBranchIds.length === 0) return { staff: [] };

  const staffRecords = await GymStaff.findAll({
    where: {
      employmentStatus: 'ACTIVE',
      branchId: { [Op.in]: activeBranchIds },
    },
    order: [['createdAt', 'ASC']],
  });

  if (staffRecords.length === 0) return { staff: [] };

  const uniqueUserIds = [...new Set(staffRecords.map((s) => s.userId))];
  const users = await User.findAll({
    where: { id: uniqueUserIds },
    attributes: ['id', 'fullName', 'email', 'phone', 'status', 'role', 'profileImageUrl'],
  });
  const userMap = Object.fromEntries(users.map((u) => [u.id, u]));
  const branchMap = Object.fromEntries(activeBranches.map((b) => [b.id, b]));

  const staff = staffRecords.map((s) => ({
    id: s.id,
    userId: s.userId,
    branchId: s.branchId,
    designation: s.designation,
    employmentStatus: s.employmentStatus,
    createdAt: s.createdAt,
    user: userMap[s.userId] || null,
    branch: branchMap[s.branchId] || null,
  }));

  return { staff };
};

/**
 * Create a new staff user (BRANCH_MANAGER) and assign them to branches.
 * assignToAllBranches: if true, assign to every active branch in the gym.
 * branchIds: specific branch UUIDs to assign to (used when assignToAllBranches is false).
 */
const mapDesignationToRoleKey = (designation, assignToAllBranches = false) => {
  if (!designation) return 'DESK';
  const clean = String(designation).trim().toUpperCase();
  if (['OWNER', 'ORG_ADMIN', 'MANAGER', 'BR_ADMIN', 'DESK', 'TRAINER', 'SUPPORT'].includes(clean)) {
    return clean;
  }
  const lower = clean.toLowerCase();
  if (lower.includes('manager')) return 'MANAGER';
  if (lower.includes('trainer')) return 'TRAINER';
  if (lower.includes('cleaner') || lower.includes('support')) return 'SUPPORT';
  if (lower.includes('admin')) return assignToAllBranches ? 'ORG_ADMIN' : 'MANAGER';
  return 'DESK';
};

/**
 * Create a new staff user and assign them to branches via team service and RoleAssignment.
 * assignToAllBranches: if true, assign to every active branch in the gym.
 * branchIds: specific branch UUIDs to assign to (used when assignToAllBranches is false).
 */
const createStaffUser = async (
  tenantDb,
  { fullName, email, phone, password, designation, branchIds, assignToAllBranches },
  actor = null
) => {
  const { GymStaff, Branch } = tenantDb.models;
  const teamService = require('./team.service');
  const accessService = require('./access.service');

  if (!email) throw createError('An email address is required', 400);
  const emailClean = email.toLowerCase().trim();

  let targetBranchIds = branchIds || [];
  if (assignToAllBranches) {
    const allBranches = await Branch.findAll({ where: { status: 'ACTIVE' }, attributes: ['id'] });
    targetBranchIds = allBranches.map((b) => b.id);
  }

  const roleKey = mapDesignationToRoleKey(designation, assignToAllBranches);
  const effectiveScope = assignToAllBranches ? 'ORG' : 'BRANCH';

  const actorId = actor ? actor.id || actor.sub : null;
  const actorGrants =
    actor && (actor.role === 'GYM_HOST' || actor.isHost)
      ? accessService.ownerGrants()
      : actor?.grants || accessService.ownerGrants();

  const ctx = {
    tenantDb,
    organizationId: tenantDb.organizationId,
    grants: actorGrants,
    userId: actorId,
  };

  const inviteResult = await teamService.inviteMember(ctx, {
    email: emailClean,
    fullName,
    phone,
    roleKey,
    scopeType: effectiveScope,
    branchIds: targetBranchIds,
    assignToAllBranches,
    jobTitle: designation || null,
  });

  const { assignment, user, tempPassword, emailSent } = inviteResult;

  // Also sync GymStaff HR records for backwards-compatible HR listing
  if (GymStaff) {
    for (const branchId of targetBranchIds) {
      const existing = await GymStaff.findOne({
        where: { branchId, userId: user.id },
      });
      if (existing) {
        await existing.update({
          email: emailClean,
          designation: designation || roleKey,
          employmentStatus: 'ACTIVE',
          status: 'active',
        });
      } else {
        await GymStaff.create({
          userId: user.id,
          email: emailClean,
          branchId,
          designation: designation || roleKey,
          employmentStatus: 'ACTIVE',
          status: 'active',
        });
      }
    }
  }

  return {
    user: {
      id: user.id,
      fullName: user.fullName,
      email: user.email,
      phone: user.phone || null,
      role: user.role, // Kept as MEMBER (or whatever platform role)
      status: user.status,
    },
    tempPassword,
    emailSent,
    assignedBranches: targetBranchIds.length,
    assignmentId: assignment.id,
  };
};

/**
 * Remove a staff user from all branches (revokes RoleAssignments and soft-deactivates GymStaff HR records).
 */
const removeStaffUser = async (tenantDb, staffUserId, actor = null) => {
  const { GymStaff, RoleAssignment } = tenantDb.models;
  const { Op } = require('sequelize');
  const membershipService = require('./membership.service');
  const accessService = require('./access.service');

  let updatedStaff = 0;
  if (GymStaff) {
    const [u] = await GymStaff.update(
      { employmentStatus: 'TERMINATED', status: 'declined' },
      {
        where: {
          [Op.or]: [
            { userId: staffUserId },
            { email: String(staffUserId).toLowerCase().trim() },
          ],
          employmentStatus: 'ACTIVE',
        },
      }
    );
    updatedStaff = u;
  }

  let updatedAssignments = 0;
  if (RoleAssignment) {
    const assignments = await RoleAssignment.findAll({
      where: {
        [Op.or]: [
          { userId: staffUserId },
          { email: String(staffUserId).toLowerCase().trim() },
        ],
        status: { [Op.in]: ['INVITED', 'ACTIVE', 'SUSPENDED'] },
      },
    });

    const now = new Date();
    const actorId = actor ? actor.id || actor.sub : 'system:legacy_remove';

    for (const a of assignments) {
      await a.update({
        status: 'REVOKED',
        revokedBy: actorId,
        revokedAt: now,
      });
      updatedAssignments++;
      if (a.userId) {
        await membershipService.syncUserOrgIndex(tenantDb.organizationId, a.userId, tenantDb);
        await accessService.bumpUserPermissionVersion(a.userId);
      }
    }
  }

  if (updatedStaff === 0 && updatedAssignments === 0) {
    throw createError('No active staff assignments found for this user', 404);
  }

  return { message: 'Staff user removed from all branches' };
};

const checkAndTriggerPendingStaffInvites = async (user) => {
  try {
    const { Tenant } = require('../models/platform');
    const TenantDbManager = require('../database/TenantDbManager');
    const notificationsService = require('./notifications.service');

    const tenants = await Tenant.findAll({ where: { status: 'ACTIVE' } });
    for (const tenant of tenants) {
      try {
        const { models } = await TenantDbManager.getConnection(tenant.id, tenant.connectionStringEncrypted);
        const { GymStaff, Branch } = models;

        const invites = await GymStaff.findAll({
          where: {
            email: user.email.toLowerCase().trim(),
            status: 'pending',
            userId: null
          }
        });

        for (const invite of invites) {
          await invite.update({ userId: user.id });

          const br = await Branch.findByPk(invite.branchId);
          const brName = br ? br.branchName : 'branch';
          const gymName = tenant.firstBusinessName || 'your gym';

          await notificationsService.createNotification({
            userId: user.id,
            role: 'traveler',
            type: 'staff_invite',
            title: 'Staff Invitation',
            message: `You've been invited to join ${brName} as staff by ${gymName}. Tap to view details.`,
            priority: 'high',
            deepLink: `/traveler/staff-invite-confirmation?staffId=${invite.id}&organizationId=${tenant.id}`,
            metadataJson: { staffId: invite.id, branchId: invite.branchId, organizationId: tenant.id }
          });
        }
      } catch (err) {
        console.warn(`[Staff Invite Sync] Failed for tenant ${tenant.id}:`, err.message);
      }
    }
  } catch (err) {
    console.error('[Staff Invite Sync Error] Failed to scan pending invites:', err);
  }
};

module.exports = {
  getProfile,
  updateProfile,
  addGymImages,
  removeGymImage,
  listBranches,
  createBranch,
  getBranch,
  updateBranch,
  deleteBranch,
  restoreBranch,
  transferReservedSlots,
  deleteOrganization,
  listStaff,
  assignStaff,
  removeStaff,
  addBranchImages,
  removeBranchImage,
  pauseBranch,
  resumeBranch,
  listMembers,
  searchMember,
  enrollMember,
  updateMemberProfile,
  updateMemberGymGender,
  memberGenderSummary,
  listAllStaff,
  createStaffUser,
  removeStaffUser,
  mapDesignationToRoleKey,
  checkAndTriggerPendingStaffInvites,
  _countActiveBranchesForTenant,
  _createBranchRecord,
  _getOrCreateGym,
};
