const TenantDbManager = require('../database/TenantDbManager');
const { Tenant, TenantSubscription, GymListing, User, PlatformAuditLog } = require('../models/platform');
const { sendSuccess, createError, buildPagination } = require('../utils/response.utils');
const { likeContains } = require('../utils/sql-like');
const { Op, fn, col } = require('sequelize');
const gymService = require('../services/gym.service');
const { assertAreaInCity } = require('../services/places.service');
const areaRequests = require('../services/area-requests.service');
const attendanceService = require('../services/attendance.service');
const inboxService = require('../services/inbox.service');
const accessService = require('../services/access.service');
const subscriptionQuotaService = require('../services/subscription-quota.service');
const branchQuotaService = require('../services/branch-quota.service');
const hostStatusService = require('../services/host-status.service');
const subscriptionMigrationService = require('../services/subscription-migration.service');
const storageService = require('../services/storage.service');
const authService = require('../services/auth.service');
const { SubscriptionStatus } = require('../constants/subscription-status');
const { hasBranchAccess } = require('../utils/branchAccess.utils');
const { redactGymGender } = require('../utils/gym-gender-response.utils');
const { computeBusinessDate } = require('../services/ledger.service');
const { activatedWhere } = require('../services/membership-eligibility.service');
const { businessDayRange, startOfBusinessDay, monthStartOf, addDays } = require('../utils/business-date.utils');
const { membershipDisplayStatus } = require('../utils/membership-status.utils');
const { stripPrivateContactFields } = require('../utils/pii.utils');
const { isAccountGenderAuthoritative } = require('../services/effective-gender.service');
const { redactContactless } = require('../utils/pii.utils');

/**
 * Check-ins per day for the 7 business days ending at `todayStr`, days cut at the branch's local midnight
 * (GLB-01). `where` is the branch filter. The label is the weekday of the business date itself.
 */
const _weeklyCheckins = async (AttendanceLog, where, todayStr, timezone) => {
  const out = [];
  for (let i = 6; i >= 0; i--) {
    const dateStr = addDays(todayStr, -i);
    const { start, end } = businessDayRange(dateStr, timezone);
    const count = await AttendanceLog.count({
      where: { ...where, checkInAt: { [Op.gte]: start, [Op.lt]: end }, attendanceType: 'CHECK_IN' },
    });
    const day = new Date(`${dateStr}T00:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' }).toUpperCase();
    out.push({ day, count });
  }
  return out;
};


/**
 * GET /host/status — where the caller stands as a host (Phase 7 P2). Only
 * `authenticate`: the answer is about the gym the caller owns, found by ownership,
 * so a token issued before they became a host (role MEMBER, no organizationId) still gets
 * the right answer (BUG-11). A non-host gets NONE.
 */
/**
 * NEW-187 (P10): the plan each check-in was made on, by log id; null when there is none. Never an
 * invented plan (it used to say "Daily Pass"). The check-in's own subscription first (a plan the
 * host deleted keeps its name: plans are soft-deleted); for a device / iClock check-in saved
 * without one, the member's subscription at that branch that covered the check-in day. Two
 * queries for the whole page, not one per row.
 */
const _checkinPlanNames = async (models, logs) => {
  const { MemberSubscription, MembershipPlan } = models;
  const names = new Map(logs.map((l) => [l.id, null]));
  const include = [{ model: MembershipPlan, as: 'plan', attributes: ['name'] }];
  const subIds = [...new Set(logs.map((l) => l.memberSubscriptionId).filter(Boolean))];
  const subs = subIds.length
    ? await MemberSubscription.findAll({ where: { id: { [Op.in]: subIds } }, attributes: ['id'], include })
    : [];
  const byId = new Map(subs.map((sub) => [sub.id, sub.plan ? sub.plan.name : null]));
  const without = logs.filter((l) => !l.memberSubscriptionId);
  const covering = without.length
    ? await MemberSubscription.findAll({
      where: {
        userId: { [Op.in]: [...new Set(without.map((l) => l.userId))] },
        branchId: { [Op.in]: [...new Set(without.map((l) => l.branchId))] },
      },
      attributes: ['id', 'userId', 'branchId', 'startDate', 'endDate', 'subscribedAt'],
      include,
      order: [['subscribedAt', 'DESC']],
    })
    : [];
  for (const log of logs) {
    if (log.memberSubscriptionId) {
      names.set(log.id, byId.get(log.memberSubscriptionId) ?? null);
      continue;
    }
    const dayOf = new Date(log.checkInAt).toISOString().slice(0, 10);
    const sub = covering.find((c) => c.userId === log.userId && c.branchId === log.branchId && c.plan &&
      (!c.startDate || String(c.startDate) <= dayOf) && (!c.endDate || String(c.endDate) >= dayOf));
    names.set(log.id, sub ? sub.plan.name : null);
  }
  return names;
};

const getHostStatus = async (req, res, next) => {
  try {
    return sendSuccess(res, await hostStatusService.getHostStatus(req.user.id || req.user.sub));
  } catch (err) {
    next(err);
  }
};

const getTodaySummary = async (req, res, next) => {
  try {
    // P2 / BUG-11: the host's own tenant by ownership, not the token's organizationId, which
    // is null in a token issued before the tenant existed and then answered "DRAFT"
    // for a host already under review.
    const hostStatus = await hostStatusService.getHostStatus(req.user.id || req.user.sub);
    const organizationId = hostStatus.organizationId;

    if (!organizationId) {
      return sendSuccess(res, {
        state: 'A',
        applicationStatus: 'DRAFT',
        hasActiveBranch: false,
        hostStatus,
      });
    }

    const tenant = await Tenant.findByPk(organizationId);
    if (!tenant || tenant.status === 'DRAFT') {
      return sendSuccess(res, {
        state: 'A',
        applicationStatus: 'DRAFT',
        hasActiveBranch: false,
        hostStatus,
      });
    }

    if (tenant.status === 'PENDING_REVIEW' || tenant.status === 'UNDER_REVIEW' || tenant.status === 'REJECTED') {
      return sendSuccess(res, {
        state: 'B',
        applicationStatus: tenant.status,
        hasActiveBranch: false,
        hostStatus,
      });
    }

    // ACTIVE status: connect to tenant DB. A failure is an error the app shows with
    // Try again; it used to answer "APPROVED" with no data, drawn as an empty dashboard
    // until the app was reloaded (BUG-11).
    let tenantDb;
    try {
      tenantDb = await TenantDbManager.getConnection(organizationId, tenant.connectionStringEncrypted);
    } catch (err) {
      console.warn(`[today-summary] tenant ${organizationId} database unavailable: ${err.message}`);
      const unavailable = createError('We could not load your gym right now. Please try again.', 503);
      unavailable.code = 'tenant_unavailable';
      throw unavailable;
    }

    const { Branch, AttendanceLog, MemberSubscription, MembershipPlan, Expense } = tenantDb.models;

    const activeBranches = await Branch.findAll({ where: { status: 'ACTIVE' }, attributes: ['id', 'timezone'] });
    const activeBranchIds = activeBranches.map((b) => b.id);
    if (activeBranchIds.length === 0) {
      return sendSuccess(res, {
        state: 'C',
        applicationStatus: 'APPROVED',
        hasActiveBranch: false,
        hostStatus,
        activeBranchesCount: 0,
        todaysCheckins: 0,
        monthlyRevenue: 0,
        grossRevenue: 0,
        totalExpenses: 0,
        netProfit: 0,
        activeMembers: 0,
        newSubs: 0,
        recentCheckins: [],
        weeklyPerformance: [
          { day: 'MON', count: 0 },
          { day: 'TUE', count: 0 },
          { day: 'WED', count: 0 },
          { day: 'THU', count: 0 },
          { day: 'FRI', count: 0 },
          { day: 'SAT', count: 0 },
          { day: 'SUN', count: 0 },
        ],
      });
    }

    // State C: Approved & active with at least 1 branch
    const branchFilter = { branchId: { [Op.in]: activeBranchIds } };
    // GLB-01: "today" and "this month" are the branch's, not the server's. The aggregate view counts each
    // branch's own day; revenue and expenses use the first branch's month start (an org normally sits in one zone).
    let todaysCheckins = 0;
    for (const b of activeBranches) {
      const { start, end } = businessDayRange(computeBusinessDate(new Date(), b.timezone), b.timezone);
      todaysCheckins += await AttendanceLog.count({
        where: {
          branchId: b.id,
          checkInAt: { [Op.gte]: start, [Op.lt]: end },
          attendanceType: 'CHECK_IN'
        }
      });
    }
    const primaryTz = activeBranches[0].timezone;
    const startOfMonthStr = monthStartOf(computeBusinessDate(new Date(), primaryTz));
    const startOfMonth = startOfBusinessDay(startOfMonthStr, primaryTz);

    // 2. This Month Revenue & Expenses
    // NEW-252: collected (COMPLETED or REFUNDED) minus refunds recorded this month, counted once.
    const monthlyRevenue = await require('../services/revenue.service').netRevenue(tenantDb, {
      branchIds: activeBranchIds,
      window: { [Op.gte]: startOfMonth },
    });
    const grossRevenue = monthlyRevenue;

    let totalExpenses = 0;
    if (Expense) {
      const expenseSum = await Expense.sum('amount', {
        where: {
          ...branchFilter,
          status: 'approved',
          expenseDate: { [Op.gte]: startOfMonthStr }
        }
      });
      totalExpenses = parseFloat(expenseSum || 0);
    }
    const netProfit = grossRevenue - totalExpenses;

    // 3. Active Members (distinct member count)
    const activeMembers = await MemberSubscription.count({
      where: {
        ...branchFilter,
        status: 'ACTIVE',
        ...activatedWhere()
      },
      distinct: true,
      col: 'userId'
    });

    // 4. New Subs (this period / last 7 days)
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 3600 * 1000);
    const newSubs = await MemberSubscription.count({
      where: {
        ...branchFilter,
        status: 'ACTIVE',
        ...activatedWhere(),
        subscribedAt: { [Op.gte]: sevenDaysAgo }
      }
    });

    // 5. Weekly Performance chart (last 7 days, per-day aggregate)
    const weeklyPerformance = await _weeklyCheckins(
      AttendanceLog, branchFilter, computeBusinessDate(new Date(), primaryTz), primaryTz
    );

    // 6. Membership inquiries unanswered: query platform database
    let pendingInquiries = 0;
    try {
      pendingInquiries = await inboxService.countPendingInquiries(organizationId);
    } catch (e) {
      pendingInquiries = 0;
    }

    return sendSuccess(res, {
      state: 'C',
      applicationStatus: 'APPROVED',
      hasActiveBranch: true,
      hostStatus,
      activeBranchesCount: activeBranches.length,
      todaysCheckins,
      monthlyRevenue,
      grossRevenue,
      totalExpenses,
      netProfit,
      activeMembers,
      newSubs,
      weeklyPerformance,
      pendingInquiries,
    });
  } catch (err) {
    next(err);
  }
};

const getBranchQuota = async (req, res, next) => {
  try {
    const organizationId = req.user.organizationId;
    const { businessId } = req.query;

    if (!organizationId) {
      return sendSuccess(res, {
        maxBranches: 1,
        usedBranches: 0,
        remainingBranches: 1
      });
    }

    const data = await branchQuotaService.getBranchQuota(organizationId, { businessId });
    return sendSuccess(res, data);
  } catch (err) {
    next(err);
  }
};

const getOrganizationQuota = async (req, res, next) => {
  try {
    const organizationId = req.user.organizationId;
    if (!organizationId) return sendSuccess(res, {
      pool: { max: 0, used: 0, reserved: 0, free: 0 },
      canAddBusiness: false, blockingBusinessStatus: null,
    });
    const tenant = await Tenant.findByPk(organizationId);
    if (!tenant) throw createError('Organization not found', 404);
    const activeSub = await subscriptionQuotaService.getActiveSubscription(organizationId);
    const max = await subscriptionQuotaService.resolveMaxBranches(tenant, activeSub);
    const maxBusinesses = await subscriptionQuotaService.resolveMaxOrganizations(tenant, activeSub);
    const businesses = await GymListing.findAll({
      where: { organizationId, status: { [Op.ne]: 'INACTIVE' } },
      attributes: ['id', 'status', 'reservedSlots'],
      order: [['createdAt', 'ASC']],
    });
    const reserved = businesses.reduce((sum, business) => sum + Number(business.reservedSlots || 0), 0);
    let used = 0;
    if (tenant.connectionStringEncrypted && tenant.connectionStringEncrypted !== 'PENDING_PROVISIONING') {
      const tenantDb = await TenantDbManager.getConnection(tenant.id, tenant.connectionStringEncrypted);
      used = await tenantDb.models.Branch.count({ where: { status: 'ACTIVE' } });
    }
    const free = Math.max(0, max - used - reserved);
    const blocking = tenant.status === 'ACTIVE'
      ? businesses.find((b) => ['DRAFT', 'PENDING'].includes(b.status))?.status || null
      : tenant.status;
    const donorAvailable = businesses.some((b) => b.status === 'ACTIVE' && b.reservedSlots > 0);
    return sendSuccess(res, {
      pool: { max, used, reserved, free },
      canAddBusiness: !blocking && businesses.length < maxBusinesses && (free > 0 || donorAvailable),
      blockingBusinessStatus: blocking,
    });
  } catch (err) { next(err); }
};

const _branchCountsByBusiness = async (organizationId) => {
  const tenant = await Tenant.findByPk(organizationId, { attributes: ['id', 'connectionStringEncrypted'] });
  if (!tenant?.connectionStringEncrypted || tenant.connectionStringEncrypted === 'PENDING_PROVISIONING') return {};
  try {
    const tenantDb = await TenantDbManager.getConnection(tenant.id, tenant.connectionStringEncrypted);
    const rows = await tenantDb.models.Branch.findAll({
      where: { status: 'ACTIVE' },
      attributes: ['businessId', [fn('COUNT', col('id')), 'count']],
      group: ['businessId'],
      raw: true,
    });
    return Object.fromEntries(rows.map((r) => [r.businessId, parseInt(r.count, 10) || 0]));
  } catch (_) {
    return {};
  }
};

const getListings = async (req, res, next) => {
  try {
    const organizationId = req.user.organizationId;
    if (!organizationId) {
      // FLOW-05 diagnostic: the only way this endpoint answers an empty list
      // to a host. Seen right after onboarding, it means a stale token.
      console.warn('[FLOW-05] GET /host/listings: token has no organizationId; returning an empty list');
      return sendSuccess(res, []);
    }

    // Return every non-deleted listing (any status but INACTIVE) so hosts
    // still see DRAFT/PENDING listings under review — INACTIVE is a deleted
    // organization (gym.service.js#deleteOrganization), which should
    // disappear from here the same way a deleted branch disappears from
    // its own list.
    const listings = await GymListing.findAll({
      where: { organizationId, status: { [Op.ne]: 'INACTIVE' } },
      order: [['updated_at', 'DESC']]
    });

    // FLOW-05 diagnostic (temporary, DEBUG_FLOW05=true): counts only, no ids.
    if (process.env.DEBUG_FLOW05 === 'true') {
      const byStatus = {};
      for (const l of listings) byStatus[l.status] = (byStatus[l.status] || 0) + 1;
      const header = req.headers['x-organization-id'];
      const headerVsToken = !header ? 'absent' : (header === organizationId ? 'matches' : 'differs');
      console.log(`[FLOW-05] GET /host/listings: ${listings.length} listing(s) ${JSON.stringify(byStatus)}; X-Organization-Id ${headerVsToken}`);
    }

    // NEW-265 (A4 reads): each organization's pending or rejected area request; S4: active branchCount per business.
    const [withPending, branchCounts] = await Promise.all([
      areaRequests.withPendingAreas('business', organizationId, listings),
      listings.length ? _branchCountsByBusiness(organizationId) : {},
    ]);
    const withCounts = withPending.map((b) => ({ ...b, branchCount: branchCounts[b.id] || 0 }));
    return sendSuccess(res, await subscriptionQuotaService.attachCanReceiveBranches(withCounts, { organizationId }));
  } catch (err) {
    next(err);
  }
};

/**
 * POST /host/listings/staging-images
 *
 * Uploads photos to storage and hands back their URLs — nothing else.
 * Deliberately writes to no database field at all. This exists specifically
 * for the "create a new organization" wizard: the organization (and its
 * first branch, which is what the photos actually belong to) doesn't exist
 * yet while the host is still filling out the form, so there's no real
 * entity to attach photos to until createListing runs. Reusing the
 * tenant-level onboarding-images staging field here (as this briefly did)
 * was wrong — that field is a single shared blob for the whole tenant, so a
 * second organization's photos ended up merged with the first organization's
 * already-live photos. Each call here is independent and stateless;
 * whatever URLs the client collects across calls, it holds client-side and
 * sends as `images` to createListing itself.
 */
const uploadListingStagingImages = async (req, res, next) => {
  try {
    const organizationId = req.user.organizationId;
    if (!organizationId) throw createError('Tenant not found', 404);
    if (!req.files || req.files.length === 0) throw createError('At least one image is required', 422);

    const urls = await storageService.uploadImages(req.files, `hosts/${organizationId}/organizations/staging`);
    return sendSuccess(res, { urls }, 'Images uploaded');
  } catch (err) {
    next(err);
  }
};

/**
 * R-120 A3 J13: stateless image upload for a first-time host, who has no organization yet. Stores the files under the
 * caller's own folder and returns the URLs; saves nothing about a business, an organization or a draft.
 */
const uploadStagingImages = async (req, res, next) => {
  try {
    if (!req.files || req.files.length === 0) throw createError('At least one image is required', 422);
    const userId = req.user.sub || req.user.id;
    const urls = await storageService.uploadImages(req.files, `users/${userId}/staging`);
    return sendSuccess(res, { urls }, 'Images uploaded');
  } catch (err) {
    next(err);
  }
};

const createListing = async (req, res, next) => {
  try {
    const organizationId = req.user.organizationId;
    if (!organizationId) throw createError('Tenant not found', 404);
    // R-113 H4: the first branch's week, checked before the organisation is created.
    // NEW-297 (R-117): the old opening / closing pair too (H5), checked by the same rules, never dropped.
    const firstBranch = req.body.firstBranch;
    const hoursBody = {};
    for (const k of ['hours', 'openingTime', 'closingTime']) {
      if (Object.prototype.hasOwnProperty.call(firstBranch, k)) hoursBody[k] = firstBranch[k];
    }
    const hasHours = Object.keys(hoursBody).length > 0;
    if (hasHours) require('../services/branch-hours.service').resolveWrite(hoursBody, {});

    const platformTx = await Tenant.sequelize.transaction();
    try {
      // Lock tenant row in platform DB to serialize creations
      const tenant = await Tenant.findByPk(organizationId, {
        lock: true,
        transaction: platformTx,
      });
      if (!tenant) throw createError('Tenant not found', 404);

      // Only ACTIVE tenants (admin-approved) may create additional listings
      if (tenant.status !== 'ACTIVE') {
        const statusMsg = {
          PENDING_REVIEW: 'Your gym listing is currently under review. You can add a new listing once the admin approves your current application.',
          UNDER_REVIEW: 'Your gym listing is currently under review. You can add a new listing once the admin approves your current application.',
          DRAFT: 'Please complete your gym onboarding first before creating additional listings.',
          REJECTED: 'Your previous application was rejected. Please contact support.',
        };
        throw createError(
          statusMsg[tenant.status] || 'Cannot create listing at this stage.',
          400
        );
      }

      // Check organization quota and sequential approval gate
      const activeSub = await subscriptionQuotaService.getActiveSubscription(organizationId, { transaction: platformTx });
      const maxBusinesses = await subscriptionQuotaService.resolveMaxOrganizations(tenant, activeSub, { transaction: platformTx });

      const existingListings = await GymListing.findAll({
        where: {
          organizationId,
          status: { [Op.ne]: 'INACTIVE' },
        },
        attributes: ['id', 'status'],
        transaction: platformTx,
      });

      // Sequential gate: block if any listing is DRAFT or PENDING
      const blockingListing = existingListings.find(
        (l) => l.status === 'DRAFT' || l.status === 'PENDING'
      );
      if (blockingListing) {
        const msg = blockingListing.status === 'DRAFT'
          ? 'Please complete and submit your current organization setup before creating a new one.'
          : 'Your previous organization is currently under review. You can create a new one once it is approved.';
        const err = createError(msg, 403);
        err.code = 'approval_pending';
        throw err;
      }

      if (existingListings.length >= maxBusinesses) {
        const err = createError('Organization limit reached', 403);
        err.code = 'organization_limit_reached';
        throw err;
      }

      const { businessName, businessDescription, genderType, logoUrl, coverImageUrl, contactPhone } = req.body;
      const { cityId, latitude, longitude, packages } = firstBranch;
      if (!businessName) throw createError('businessName is required', 400);
      // NEW-259: a real area belongs to the city sent. NEW-265 (A4, R-109 F5): or a pending request of the
      // organization's city (the one saved below), linked to the listing and to its first branch.
      const areaChoice = await areaRequests.resolveAreaChoice(areaRequests.parseAreaChoice(firstBranch), {
        cityId: firstBranch.areaRequestId ? (cityId || tenant.cityId) : cityId,
        userId: req.user.sub || req.user.id,
        organizationId,
      });
      const areaValues = areaRequests.rowValues(areaChoice) || { areaId: null, areaStatus: null, areaRequestId: null };

      if (!packages.some((pkg) => pkg && pkg.name && pkg.price != null && pkg.isPublic !== false)) {
        throw createError('Show at least one plan to travellers before you submit.', 422, 'visible_plan_required');
      }
      // The wizard has the business gender in this request; reject incompatible plans before persisting its draft.
      require('../services/membership-audience.service').assertPlanAudiencesCompatible(genderType || 'MIXED', packages);
      const targetCityId = cityId || tenant.cityId;
      if (!targetCityId) throw createError('cityId is required', 422, 'city_required');

      // One reserved unit holds the submitted first branch until business approval.
      const maxBranches = await subscriptionQuotaService.resolveMaxBranches(tenant, activeSub, { transaction: platformTx });
      const usedCapacity = await subscriptionQuotaService.getUsedCapacity(organizationId, req.tenantDb, { transaction: platformTx });
      let slotDonorListing = null;
      if (usedCapacity >= maxBranches) {
        slotDonorListing = await GymListing.findOne({
          where: { organizationId, status: 'ACTIVE', reservedSlots: { [Op.gt]: 0 } },
          order: [['reservedSlots', 'DESC']],
          lock: true,
          transaction: platformTx,
        });
        if (!slotDonorListing) throw createError('Branch limit reached', 403, 'branch_limit_reached');
      }

      const listing = await GymListing.create({
        organizationId,
        cityId: targetCityId,
        ...areaValues,
        name: businessName,
        description: businessDescription || null,
        genderType: genderType || 'MIXED',
        logoUrl: logoUrl || null, // F9: a new business never borrows another business's logo
        coverImageUrl: coverImageUrl || null, // F9: nor its cover
        contactPhone: contactPhone || tenant.phone || null,
        latitude: latitude || null,
        longitude: longitude || null,
        status: 'PENDING',
        reservedSlots: 1,
        firstBranchDraft: { ...firstBranch, cityId: targetCityId, areaId: areaValues.areaId, ...(areaValues.areaRequestId && { areaRequestId: areaValues.areaRequestId }), submittedBy: req.user.sub || req.user.id, submittedAt: new Date().toISOString() },
      }, { transaction: platformTx });

      await areaRequests.applyChoiceToLink(areaChoice, { organizationId, target: 'business', targetId: listing.id }, { transaction: platformTx });

      await subscriptionQuotaService.recordCapacityEvent({
        organizationId, listingId: listing.id, action: 'SLOT_ATTRIBUTED_UPGRADE', delta: 1,
        reservedSlotsBefore: 0, reservedSlotsAfter: 1,
        actorUserId: req.user.sub || req.user.id, actorType: 'HOST',
        reason: `Business "${businessName}" submitted with its first branch held until approval`,
        idempotencyKey: `slot_attribute_reserve:${listing.id}`,
      }, { transaction: platformTx });

      if (slotDonorListing) {
        // The other half of the transfer decided during the capacity check
        // above. Same action/shape gym.service.js#transferReservedSlots
        // records, so a slot moved automatically is indistinguishable in the
        // audit trail from one a host moved by hand — one ledger, one story.
        // Keyed on the new listing so a retried create can never release two.
        const { applied } = await subscriptionQuotaService.recordCapacityEvent(
          {
            organizationId,
            listingId: slotDonorListing.id,
            action: 'SLOT_TRANSFERRED',
            delta: -1,
            reservedSlotsBefore: slotDonorListing.reservedSlots,
            reservedSlotsAfter: slotDonorListing.reservedSlots - 1,
            actorUserId: req.user.sub || req.user.id,
            actorType: 'HOST',
            reason: `1 unbuilt slot released to new organization "${businessName}" (${listing.id})`,
            idempotencyKey: `slot_transfer:new_org:${listing.id}`,
          },
          { transaction: platformTx }
        );
        if (applied) {
          await slotDonorListing.decrement('reservedSlots', { by: 1, transaction: platformTx });
        }
      }

      // Every organization gets its own Gym row immediately, regardless of
      // branchSource — gym.service.js#_getOrCreateGym's fallback (used when
      // building a branch into an organization with no dedicated Gym row
      // yet) grabs the tenant's FIRST Gym row with no listing filter at all,
      // which would misattribute a branch built later into this organization
      // to a completely different one if this step were skipped for
      // 'reserve'/'none'.
      const gym = await req.tenantDb.models.Gym.create({
        id: listing.id, // R-120 NEW-308 (option S): one id per business
        name: businessName,
        description: businessDescription || null,
        contactPhone: contactPhone || tenant.phone || null,
        genderType: genderType || 'MIXED',
        logoUrl: logoUrl || null, // F9: a new business never borrows another business's logo
        coverImageUrl: coverImageUrl || null, // F9: nor its cover
      });

      await platformTx.commit();
      require('../services/review-queue-events.service').publish({ kind: 'BUSINESS', change: 'submitted', organizationId, businessId: listing.id, status: 'PENDING' });
      return sendSuccess(res, {
        business: await subscriptionQuotaService.attachCanReceiveBranches(listing, { organizationId, tenantDb: req.tenantDb }),
        branch: null,
        heldFirstBranch: true,
      }, 'Business submitted for review', 201);
    } catch (err) {
      await platformTx.rollback();
      throw err;
    }
  } catch (err) {
    next(err);
  }
};

const updateHeldFirstBranch = async (req, res, next) => {
  try {
    const organizationId = req.user.organizationId;
    const listing = await GymListing.findOne({ where: { id: req.params.businessId, organizationId } });
    if (!listing) throw createError('Business not found', 404);
    if (listing.status === 'ACTIVE' || !listing.firstBranchDraft) {
      throw createError('The first branch has already been built', 409, 'first_branch_already_built');
    }
    // NEW-322: `areaStatus` (and a read view's `pendingArea`) are written by the server, not FirstBranch keys; left
    // in, the merged check refused every edit after the first one ("Unknown firstBranch field: areaStatus").
    // The write below puts the current area values back.
    // eslint-disable-next-line no-unused-vars
    const { submittedBy, submittedAt, areaStatus, pendingArea, ...stored } = listing.firstBranchDraft;
    const merged = { ...stored, ...req.body };
    if (req.body.areaId != null) delete merged.areaRequestId;
    if (req.body.areaRequestId != null) delete merged.areaId;
    require('../validators/first-branch.validator').assertFirstBranch(merged);
    require('../services/membership-audience.service').assertPlanAudiencesCompatible(listing.genderType || 'MIXED', merged.packages);
    const hoursBody = {};
    for (const key of ['hours', 'openingTime', 'closingTime']) {
      if (Object.prototype.hasOwnProperty.call(req.body, key)) hoursBody[key] = req.body[key];
    }
    if (Object.keys(hoursBody).length) require('../services/branch-hours.service').resolveWrite(hoursBody, stored);
    const areaChoice = await areaRequests.resolveAreaChoice(areaRequests.parseAreaChoice(merged), {
      cityId: merged.cityId, userId: req.user.sub || req.user.id, organizationId,
    });
    const areaValues = areaRequests.rowValues(areaChoice) || {};
    await GymListing.sequelize.transaction(async (transaction) => {
      await listing.update({
        cityId: merged.cityId,
        ...areaValues,
        firstBranchDraft: { ...merged, ...areaValues, submittedBy, submittedAt },
      }, { transaction });
      await areaRequests.applyChoiceToLink(areaChoice, { organizationId, target: 'business', targetId: listing.id }, { transaction });
    });
    return sendSuccess(res, {
      business: await subscriptionQuotaService.attachCanReceiveBranches(listing, { organizationId, tenantDb: req.tenantDb }),
    }, 'First branch updated');
  } catch (err) { next(err); }
};

// ── NEW-303 M2: business KYC documents (D10, A2 H3, J11) ───────────────────────
const _ownBusiness = async (req) => {
  const listing = await GymListing.findOne({ where: { id: req.params.businessId, organizationId: req.user.organizationId } });
  if (!listing) throw createError('Business not found', 404);
  return listing;
};

const uploadBusinessKycDocuments = async (req, res, next) => {
  try {
    const listing = await _ownBusiness(req);
    const files = Array.isArray(req.files) ? req.files : (req.file ? [req.file] : []);
    const documents = await require('../services/business-kyc.service').uploadDocuments({
      listing, files, type: req.body.type, userId: req.user.sub || req.user.id,
    });
    return sendSuccess(res, { documents }, 'Documents uploaded', 201);
  } catch (err) { next(err); }
};

const listBusinessKycDocuments = async (req, res, next) => {
  try {
    const listing = await _ownBusiness(req);
    return sendSuccess(res, { documents: require('../services/business-kyc.service').publicDocuments(listing) });
  } catch (err) { next(err); }
};

const streamBusinessKycDocument = async (req, res, next) => {
  try {
    const listing = await _ownBusiness(req);
    const { stream, contentType, contentLength } = await require('../services/business-kyc.service').streamDocument({
      listing, documentId: req.params.documentId, userId: req.user.sub || req.user.id, isPlatformAdmin: false,
      reqInfo: { ip: req.ip, userAgent: req.get('user-agent') },
    });
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', 'inline');
    res.setHeader('Cache-Control', 'private, no-store, no-cache, must-revalidate');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (contentLength) res.setHeader('Content-Length', contentLength);
    if (stream.pipe) stream.pipe(res); else res.send(stream);
  } catch (err) { next(err); }
};

/** The tenant-DB gym of one organization: option S (R-120 NEW-308), the same id as its listing. */
const _organizationGym = async (tenantDb, listing) => tenantDb.models.Gym.findByPk(listing.id);

/**
 * GET /host/listings/:id — one organization and its own gym details (Phase 7 P5, BUG-22: Edit
 * Organization read /gyms/profile, which is whichever gym comes first, not the one being edited).
 */
const getListing = async (req, res, next) => {
  try {
    const organizationId = req.user.organizationId;
    if (!organizationId) throw createError('Tenant not found', 404);
    const listing = await GymListing.findOne({ where: { id: req.params.businessId, organizationId } });
    if (!listing) throw createError('Organization not found or access denied', 404);
    const gym = await _organizationGym(req.tenantDb, listing);
    const [pendingArea, branchCount] = await Promise.all([
      areaRequests.pendingAreaFor('business', organizationId, listing.id), // NEW-265
      req.tenantDb.models.Branch.count({ where: { businessId: listing.id, status: 'ACTIVE' } }),
    ]);
    const payload = await subscriptionQuotaService.attachCanReceiveBranches(
      { ...listing.toJSON(), branchCount, pendingArea, gym: gym ? gym.toJSON() : null },
      { organizationId, tenantDb: req.tenantDb }
    );
    return sendSuccess(res, payload);
  } catch (err) {
    next(err);
  }
};

const updateListing = async (req, res, next) => {
  try {
    const organizationId = req.user.organizationId;
    if (!organizationId) throw createError('Tenant not found', 404);

    const { businessId: id } = req.params;
    if (!id) throw createError('Business ID is required', 400);

    const listing = await GymListing.findOne({
      where: { id, organizationId }
    });

    if (!listing) {
      throw createError('Organization not found or access denied', 404);
    }

    const { businessName, businessDescription, genderType, cityId, logoUrl, coverImageUrl, contactPhone, latitude, longitude } = req.body;
    // Phase 7 P5 (BUG-22): the rest of Edit Organization, for this organization only.
    // category and establishedYear live on the organization; the gym has no columns for them.
    const { category, establishedYear, contactEmail, website, imagesJson } = req.body;

    // NEW-259: a new city or area must still pair up (the city sent, else the organization's own).
    // NEW-265 (A4, R-109 F1): an area request, kept when neither key is sent, cleared by null or a real area.
    const nextCityId = cityId !== undefined ? cityId : listing.cityId;
    const areaChoice = await areaRequests.resolveAreaChoice(areaRequests.parseAreaChoice(req.body), {
      cityId: nextCityId, userId: req.user.sub || req.user.id, organizationId,
    });
    if (areaChoice.kind === 'keep' && cityId !== undefined) {
      await assertAreaInCity({ cityId: nextCityId, areaId: listing.areaId });
      await areaRequests.assertKeptLinkInCity({ organizationId, target: 'business', targetId: listing.id, cityId: nextCityId });
    }

    const updates = {};
    if (businessName !== undefined) updates.name = businessName;
    if (businessDescription !== undefined) updates.description = businessDescription;
    if (genderType !== undefined) updates.genderType = genderType;
    if (cityId !== undefined) updates.cityId = cityId;
    Object.assign(updates, areaRequests.rowValues(areaChoice) || {});
    if (logoUrl !== undefined) updates.logoUrl = logoUrl || null;
    if (coverImageUrl !== undefined) updates.coverImageUrl = coverImageUrl || null;
    if (contactPhone !== undefined) updates.contactPhone = contactPhone || null;
    if (latitude !== undefined) updates.latitude = latitude || null;
    if (longitude !== undefined) updates.longitude = longitude || null;
    if (category !== undefined) updates.category = category || null;
    if (establishedYear !== undefined) updates.establishedYear = establishedYear ? parseInt(establishedYear, 10) : null;
    if (website !== undefined) updates.website = website || null;
    if (imagesJson !== undefined) updates.imagesJson = imagesJson || [];

    // NEW-196 (R-89): every organization edit is in the platform audit log with its actor (field
    // names only, no values), in the same transaction: an edit that cannot be audited is not saved.
    const fields = ['businessName', 'businessDescription', 'genderType', 'cityId', 'areaId', 'areaRequestId', 'logoUrl', 'coverImageUrl',
      'contactPhone', 'latitude', 'longitude', 'category', 'establishedYear', 'contactEmail', 'website', 'imagesJson']
      .filter((f) => req.body[f] !== undefined);
    await GymListing.sequelize.transaction(async (transaction) => {
      await listing.update(updates, { transaction });
      await areaRequests.applyChoiceToLink(areaChoice, { organizationId, target: 'business', targetId: listing.id }, { transaction });
      await PlatformAuditLog.create({
        actorUserId: req.user.id || req.user.sub,
        action: 'organization.profile_updated',
        targetType: 'GymListing',
        targetId: listing.id,
        details: { organizationId, fields, asOwner: req.user.isOwner === true },
        createdAt: new Date(),
      }, { transaction });
    });

    // Update corresponding Gym in tenant DB
    const gym = await _organizationGym(req.tenantDb, listing);
    if (gym) {
      const gymUpdates = {};
      if (businessName !== undefined) gymUpdates.name = businessName;
      if (businessDescription !== undefined) gymUpdates.description = businessDescription;
      if (genderType !== undefined) gymUpdates.genderType = genderType;
      if (contactPhone !== undefined) gymUpdates.contactPhone = contactPhone || null;
      if (logoUrl !== undefined) gymUpdates.logoUrl = logoUrl || null;
      if (coverImageUrl !== undefined) gymUpdates.coverImageUrl = coverImageUrl || null;
      if (contactEmail !== undefined) gymUpdates.contactEmail = contactEmail || null;
      if (website !== undefined) gymUpdates.website = website || null;
      if (imagesJson !== undefined) gymUpdates.imagesJson = imagesJson || [];
      await gym.update(gymUpdates);
    }

    return sendSuccess(res, await subscriptionQuotaService.attachCanReceiveBranches(listing, { organizationId, tenantDb: req.tenantDb }), 'Organization updated successfully');
  } catch (err) {
    next(err);
  }
};

/**
 * DELETE /host/listings/:id
 * Body:
 *   Re-auth (required unless exempt): { password } or { provider, idToken } / { reauthProvider, reauthIdToken }
 *     - Exempt ONLY if ALL of these hold (NEW-38 rollback window):
 *       1. Belongs to caller (listing.organizationId === organizationId)
 *       2. Zero branches (zero ACTIVE or INACTIVE in tenant DB)
 *       3. Created < 5 minutes ago
 *       4. No strategy/cascade flag set
 *   Optional strategy (only required if the organization has branches or unbuilt slots):
 *   { strategy: 'deleteBranches' }. Moving branches out was removed (P5b, R-81).
 */
const deleteListing = async (req, res, next) => {
  try {
    const organizationId = req.user.organizationId;
    if (!organizationId) throw createError('Tenant not found', 404);
    const { businessId: id } = req.params;
    const { strategy, password, provider, reauthProvider, idToken, reauthIdToken } = req.body || {};

    const userId = req.user.sub || req.user.id;

    // Check exemption from re-auth: empty organization rollback within 5 minutes of creation
    const listing = await GymListing.findByPk(id);
    const belongsToCaller = Boolean(listing && listing.organizationId === organizationId && listing.status !== 'INACTIVE');

    let hasZeroBranches = false;
    if (belongsToCaller && req.tenantDb && req.tenantDb.models && req.tenantDb.models.Branch) {
      const branchCount = await req.tenantDb.models.Branch.count({
        where: {
          businessId: id,
          status: { [Op.in]: ['ACTIVE', 'INACTIVE'] },
        },
      });
      hasZeroBranches = branchCount === 0;
    }

    const ROLLBACK_WINDOW_MS = 5 * 60 * 1000;
    const createdAtMs = listing && listing.createdAt ? new Date(listing.createdAt).getTime() : 0;
    const isRecent = Boolean(
      listing && (Date.now() - createdAtMs) < ROLLBACK_WINDOW_MS && (Date.now() - createdAtMs) >= 0
    );
    const noCascadeOrStrategy = !strategy && !req.body?.cascade && !req.body?.cascadeDelete;

    const isExempt = belongsToCaller && hasZeroBranches && isRecent && noCascadeOrStrategy;
    const hasCredentials = Boolean(password || provider || reauthProvider || idToken || reauthIdToken);
    const allowWithoutReauth = !hasCredentials && isExempt;

    if (!allowWithoutReauth) {
      await authService.assertReauth(userId, {
        password,
        provider: provider || reauthProvider,
        idToken: idToken || reauthIdToken,
      });
    }

    const result = await gymService.deleteOrganization(req.tenantDb, organizationId, id, {
      strategy,
      deletedByUserId: userId,
    });
    return sendSuccess(res, result, result.message);
  } catch (err) {
    next(err);
  }
};

/**
 * POST /host/branches/:branchId/pause and /resume (P5b item 2, R-81).
 * Hidden from travellers while paused; nothing else changes.
 */
const pauseBranch = async (req, res, next) => {
  try {
    const result = await gymService.pauseBranch(req.tenantDb, req.params.branchId, req.user.sub || req.user.id);
    return sendSuccess(res, result, 'Branch paused');
  } catch (err) {
    next(err);
  }
};

const resumeBranch = async (req, res, next) => {
  try {
    const result = await gymService.resumeBranch(req.tenantDb, req.params.branchId);
    return sendSuccess(res, result, 'Branch resumed');
  } catch (err) {
    next(err);
  }
};

/**
 * POST /host/branches/:branchId/restore
 * Re-activates a previously deleted branch. Re-consumes one unit of
 * capacity the same way building a new branch does — see
 * gymService.restoreBranch for exactly what is and isn't restored (member
 * subscriptions and staff employment are deliberately NOT resurrected).
 */
const restoreBranch = async (req, res, next) => {
  try {
    const organizationId = req.user.organizationId;
    if (!organizationId) throw createError('Tenant not found', 404);
    const { branchId } = req.params;

    const result = await gymService.restoreBranch(req.tenantDb, organizationId, branchId, req.user.sub || req.user.id);
    return sendSuccess(res, result, 'Branch restored successfully');
  } catch (err) {
    next(err);
  }
};

/**
 * POST /host/listings/:id/reserved-slots/transfer
 * Body: { toBusinessId, count }
 * Moves unbuilt (paid, not-yet-a-real-branch) capacity from :id to
 * toBusinessId — used both from the Gyms tab's "swap branches between
 * organizations" and from the "create new organization" wizard's option to
 * assign an already-owned unused slot to the new organization instead of
 * building/buying a fresh branch.
 */
const transferReservedSlots = async (req, res, next) => {
  try {
    const organizationId = req.user.organizationId;
    if (!organizationId) throw createError('Tenant not found', 404);
    const { businessId: id } = req.params;
    const { toBusinessId, count } = req.body;
    if (!toBusinessId) throw createError('toBusinessId is required', 400);

    const result = await gymService.transferReservedSlots(
      organizationId,
      id,
      toBusinessId,
      count ? parseInt(count, 10) : 1,
      req.user.sub || req.user.id
    );
    return sendSuccess(res, result, 'Slot moved successfully');
  } catch (err) {
    next(err);
  }
};

const getCurrentSubscription = async (req, res, next) => {
  try {
    const organizationId = req.user.organizationId;
    if (!organizationId) throw createError('Tenant not found', 404);

    // Read-only (NEW-15, owner decision R-21): this endpoint never creates a
    // plan. It used to create a 30-day ACTIVE/PAID row whenever there was no
    // ACTIVE one, which handed refunded/lapsed tenants a free month. The first
    // plan comes only from onboarding (submission / approval).
    // The entitling row: ACTIVE, or GRACE while a failed renewal is retried —
    // then `paymentIssue` carries the provider's own page to fix the payment
    // (BILL-04, spec §7.4). Null otherwise.
    const subscription = await subscriptionQuotaService.getActiveSubscription(organizationId);

    if (!subscription) {
      // P7c item 5 (NEW-174, R-82): a plan that ended, is on hold, paused or refunded is still
      // this host's plan: answered as it is (entitled: false, why, where to fix it, when the
      // branches lock), never as "no subscription". 404 only when there never was one.
      const lapsed = await subscriptionQuotaService.getLapsedSubscription(organizationId);
      if (!lapsed) throw createError('No active subscription found', 404);
      const tenant = await Tenant.findByPk(organizationId, { attributes: ['id', 'status', 'connectionStringEncrypted'] });
      const tenantDb =
        tenant?.status === 'ACTIVE' && tenant.connectionStringEncrypted
          ? await TenantDbManager.getConnection(organizationId, tenant.connectionStringEncrypted)
          : null;
      const state = await require('../services/branch-billing-lock.service').getOverQuotaState(organizationId, tenantDb, {
        readOnly: true,
      });
      return sendSuccess(res, {
        ...lapsed.toJSON(),
        entitled: false,
        lapse: subscriptionMigrationService.lapseFor(lapsed, state),
        paymentIssue: null,
      });
    }

    const overquotaGraceDays = require('../config/billing.config').overquotaGraceDays;
    const graceDays = overquotaGraceDays();
    let overQuotaGraceRemainingDays = null;
    let isOverQuotaGraceExpired = false;
    if (subscription.overQuotaCount > 0) {
      const change = subscription.pendingChange;
      const appliedAt = change?.appliedAt ? new Date(change.appliedAt) : new Date(subscription.updatedAt);
      const graceExpiry = new Date(appliedAt.getTime() + graceDays * 24 * 60 * 60 * 1000);
      isOverQuotaGraceExpired = Date.now() >= graceExpiry.getTime();
      overQuotaGraceRemainingDays = Math.max(0, Math.ceil((graceExpiry.getTime() - Date.now()) / (24 * 60 * 60 * 1000)));
    }

    // BILL-09: Check if any superseded subscription for this tenant is still billing at the store
    const duplicateRow = await TenantSubscription.findOne({
      where: { organizationId, duplicateBilling: true },
      attributes: ['id', 'platform', 'externalOriginalTransactionId'],
    });

    const storeManageUrls = {
      IOS: 'https://apps.apple.com/account/subscriptions',
      ANDROID: 'https://play.google.com/store/account/subscriptions',
      STRIPE: 'https://gymsera.com/billing',
    };

    return sendSuccess(res, {
      ...subscription.toJSON(),
      entitled: true,
      lapse: null,
      overQuotaGraceDays: graceDays,
      overQuotaGraceRemainingDays,
      isOverQuotaGraceExpired,
      paymentIssue: subscriptionMigrationService.paymentIssueFor(subscription),
      duplicateBilling: !!duplicateRow,
      duplicateBillingPlatform: duplicateRow?.platform || null,
      duplicateBillingManageUrl: duplicateRow ? (storeManageUrls[duplicateRow.platform] || null) : null,
    });
  } catch (err) {
    next(err);
  }
};

// NEW-06 (P0): this route used to cancel the tenant's ACTIVE plan and create an ACTIVE / PAID
// PlatformPackage row with no payment, so any host could give itself any plan. Entitlement now
// comes only from a verified store purchase (the /billing sync routes and webhooks) or from a
// platform admin who has seen the money (admin assign, pay-later verify). The route stays so old
// clients get a clear answer; it reads nothing and writes nothing.
const upgradeSubscription = async (req, res, next) => {
  try {
    const err = createError(
      'Plans can no longer be requested here. Buy a plan in the GymsEra app, or contact support to pay by bank transfer.',
      410
    );
    err.code = 'manual_plan_removed';
    throw err;
  } catch (err) {
    next(err);
  }
};

const getBranchDashboard = async (req, res, next) => {
  try {
    const { branchId } = req.params;
    const { Branch, AttendanceLog, MemberSubscription, Expense } = req.tenantDb.models;

    const branch = await Branch.findOne({ where: { id: branchId, status: 'ACTIVE' } });
    if (!branch) {
      throw createError('Branch not found or has been deleted', 404);
    }
    // GLB-01: the branch's own day and month.
    const todayStr = computeBusinessDate(new Date(), branch.timezone);
    const { start: startOfDay, end: endOfDay } = businessDayRange(todayStr, branch.timezone);

    const todaysCheckins = await AttendanceLog.count({
      where: {
        branchId,
        checkInAt: { [Op.gte]: startOfDay, [Op.lt]: endOfDay },
        attendanceType: 'CHECK_IN'
      }
    });

    const startOfMonthStr = monthStartOf(todayStr);
    const startOfMonth = startOfBusinessDay(startOfMonthStr, branch.timezone);
    // NEW-252: collected (COMPLETED or REFUNDED) minus refunds recorded this month, counted once.
    const monthlyRevenue = await require('../services/revenue.service').netRevenue(req.tenantDb, {
      branchIds: [branchId],
      window: { [Op.gte]: startOfMonth },
    });
    const grossRevenue = monthlyRevenue;

    let totalExpenses = 0;
    if (Expense) {
      const expenseSum = await Expense.sum('amount', {
        where: {
          branchId,
          status: 'approved',
          expenseDate: { [Op.gte]: startOfMonthStr }
        }
      });
      totalExpenses = parseFloat(expenseSum || 0);
    }
    const netProfit = grossRevenue - totalExpenses;

    const memberGenderScope = require('../services/member-gender-scope.service');
    let dashboardGrants = { genderScope: 'BOTH' };
    if (req.user.role !== 'GYM_HOST' && req.user.isHost !== true) {
      try {
        dashboardGrants = await accessService.resolve(req.tenantDb, req.user.organizationId || req.tenantDb.organizationId, req.user.id || req.user.sub, branchId);
      } catch (err) {
        console.warn('[dashboard] gender-scope resolution failed, member totals hidden:', err.message);
        dashboardGrants = { genderScope: 'DENY_ALL' };
      }
    }
    const authoritative = await memberGenderScope.findAuthoritativeSubscriptions(req.tenantDb, {
      where: { branchId }, genderScope: dashboardGrants.genderScope,
      attributes: ['userId', 'branchId', 'gymGender', 'endDate', 'activatedAt', 'updatedAt', 'status', 'subscribedAt'],
    });
    const activeMembers = authoritative.filter((sub) => sub.status === 'ACTIVE').length;

    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 3600 * 1000);
    const newSubs = authoritative.filter((sub) => sub.status === 'ACTIVE' && new Date(sub.subscribedAt) >= sevenDaysAgo).length;

    const weeklyPerformance = await _weeklyCheckins(AttendanceLog, { branchId }, todayStr, branch.timezone);

    const logs = await AttendanceLog.findAll({
      where: { branchId, attendanceType: 'CHECK_IN' },
      order: [['checkInAt', 'DESC']],
      limit: 10
    });

    const recentCheckins = [];
    const userIds = [...new Set(logs.map((log) => log.userId))];

    if (userIds.length > 0) {
      const users = await User.findAll({
        where: { id: { [Op.in]: userIds } },
        attributes: ['id', 'fullName', 'profileImageUrl']
      });
      const userMap = new Map(users.map((u) => [u.id, u]));
      const planNames = await _checkinPlanNames(req.tenantDb.models, logs);

      for (const log of logs) {
        const u = userMap.get(log.userId);
        recentCheckins.push({
          id: log.id,
          name: u ? u.fullName : null, // NEW-188: the app shows a dash, never an invented name
          profileImageUrl: u ? u.profileImageUrl : null,
          time: log.checkInAt,
          passType: planNames.get(log.id),
          status: 'ACTIVE'
        });
      }
    }

    // `dashboard.view` and `dashboard.revenue.view` are deliberately separate
    // permissions in the catalogue — a Trainer or Front Desk clerk should see
    // today's check-ins without ever seeing takings. The owner fast-path in
    // resolve() means an owner never pays for this extra query.
    let canSeeRevenue = true;
    if (req.user.role !== 'GYM_HOST' && req.user.isHost !== true) {
      try {
        const userId = req.user.id || req.user.sub;
        const organizationId = req.user.organizationId || req.tenantDb?.organizationId;
        const grants = await accessService.resolve(req.tenantDb, organizationId, userId, branchId);
        canSeeRevenue = grants.has('dashboard.revenue.view');
      } catch (err) {
        console.warn('[dashboard] revenue-permission check failed, defaulting to hidden:', err.message);
        canSeeRevenue = false;
      }
    }

    return sendSuccess(res, {
      todaysCheckins,
      monthlyRevenue: canSeeRevenue ? monthlyRevenue : null,
      grossRevenue: canSeeRevenue ? grossRevenue : null,
      totalExpenses: canSeeRevenue ? totalExpenses : null,
      netProfit: canSeeRevenue ? netProfit : null,
      activeMembers,
      newSubs,
      weeklyPerformance,
      recentCheckins
    });
  } catch (err) {
    next(err);
  }
};

const getBranchMembers = async (req, res, next) => {
  try {
    const { branchId } = req.params;
    const { q, status, gymGender, page = 1, limit = 20 } = req.query;
    const { Branch, MemberSubscription, MembershipPlan } = req.tenantDb.models;

    const branch = await Branch.findOne({ where: { id: branchId, status: 'ACTIVE' } });
    if (!branch) {
      throw createError('Branch not found or has been deleted', 404);
    }

    const canViewGender = await hasBranchAccess(req, branchId, 'members.gender.view');
    const canEditGender = await hasBranchAccess(req, branchId, 'members.gender.manage');
    const genderScope = (await require('../services/access.service').resolve(
      req.tenantDb, req.user.organizationId || req.tenantDb.organizationId, req.user.id || req.user.sub, branchId
    )).genderScope;
    if (gymGender !== undefined && !canViewGender) throw createError('You do not have permission to view member gender at this branch', 403, 'permission_denied');

    const membershipToday = computeBusinessDate(new Date(), branch.timezone);
    const genderScopeService = require('../services/member-gender-scope.service');
    if (gymGender !== undefined) {
      if (gymGender !== 'unset' && !['male', 'female', 'MALE', 'FEMALE'].includes(gymGender)) throw createError('Invalid gymGender filter', 422, 'invalid_gender');
    }

    let matchingUserIds = [];
    if (q) {
      const users = await User.findAll({
        where: {
          role: 'MEMBER',
          [Op.or]: [
            { fullName: { [Op.like]: likeContains(q) } },
            { [Op.and]: [{ contactless: false }, { email: { [Op.like]: likeContains(q) } }] },
            { phone: { [Op.like]: likeContains(q) } }
          ]
        },
        attributes: ['id']
      });
      matchingUserIds = users.map(u => u.id);
    }

    const offset = (page - 1) * limit;
    let subs = await genderScopeService.findAuthoritativeSubscriptions(req.tenantDb, {
      where: { branchId }, genderScope, branchId,
      attributes: ['id', 'userId', 'branchId', 'membershipPlanId', 'status', 'endDate', 'activatedAt', 'updatedAt', 'gymGender'],
    });
    if (status) subs = subs.filter((sub) => sub.status === status);
    if (gymGender === 'unset') subs = subs.filter((sub) => (sub.effectiveGymGender ?? sub.gymGender) == null);
    else if (gymGender !== undefined) subs = subs.filter((sub) => String(sub.effectiveGymGender ?? sub.gymGender).toLowerCase() === String(gymGender).toLowerCase());
    const branchUserIds = [...new Set(subs.map((sub) => sub.userId))];
    const identities = q
      ? await require('../services/devices/device-identity.service').identitiesOf(req.tenantDb, branchUserIds)
      : new Map();
    if (q) {
      const needle = String(q).toLowerCase();
      const matchingCodeIds = branchUserIds.filter((id) => {
        const pin = identities.get(id)?.pin;
        return pin != null && `M-${String(pin).padStart(6, '0')}`.toLowerCase().includes(needle);
      });
      matchingUserIds = [...new Set([...matchingUserIds, ...matchingCodeIds])];
      subs = subs.filter((sub) => matchingUserIds.includes(sub.userId));
    }
    const count = subs.length;
    const pageSubs = subs.slice(offset, offset + Number(limit));
    const planIds = [...new Set(pageSubs.map((sub) => sub.membershipPlanId).filter(Boolean))];
    const plans = planIds.length ? await MembershipPlan.findAll({ where: { id: { [Op.in]: planIds } }, attributes: ['id', 'name'] }) : [];
    const planMap = new Map(plans.map((plan) => [plan.id, plan]));
    subs = pageSubs.map((sub) => ({ ...sub, plan: planMap.get(sub.membershipPlanId) || null }));

    const userIds = [...new Set(subs.map(s => s.userId))];
    const users = userIds.length
      ? await User.findAll({
        where: { id: { [Op.in]: userIds } },
        attributes: ['id', 'fullName', 'email', 'phone', 'role', 'status', 'isVerified', 'profileImageUrl', 'createdAt', 'contactless', 'claimedAt', 'deletedAt']
      })
      : [];

    const userMap = new Map(users.map(u => [u.id, u.toJSON()]));

    const usersList = [];
    const seenUserIds = new Set();
    const pageIdentities = q ? identities : await require('../services/devices/device-identity.service').identitiesOf(req.tenantDb, userIds);
    for (const sub of subs) {
      if (seenUserIds.has(sub.userId)) continue;
      seenUserIds.add(sub.userId);
      const u = userMap.get(sub.userId);
      if (u) {
        usersList.push({
          id: u.id,
          fullName: u.fullName,
          email: u.contactless ? null : u.email,
          phone: u.phone,
          role: u.role,
          isVerified: u.isVerified,
          profileImageUrl: u.profileImageUrl,
          createdAt: u.createdAt,
          contactless: u.contactless,
          noContact: !!u.contactless,
          genderManagedByAccount: isAccountGenderAuthoritative(u),
          memberCode: pageIdentities.get(u.id)?.pin == null ? null : `M-${String(pageIdentities.get(u.id).pin).padStart(6, '0')}`,
          status: sub.status === 'ACTIVE' ? 'ACTIVE' : (sub.status || u.status),
          planName: sub.plan ? sub.plan.name : null, // NEW-187: never an invented plan
          endDate: sub.endDate,
          subscriptionStatus: sub.status,
          membershipStatus: membershipDisplayStatus(sub, membershipToday),
          currentSubscription: {
            id: sub.id,
            status: sub.status,
            planId: sub.membershipPlanId,
            planName: sub.plan ? sub.plan.name : null,
            endDate: sub.endDate || null,
            branchId: sub.branchId,
          },
          gymGender: sub.effectiveGymGender ?? sub.gymGender ?? null,
        });
      }
    }

    const pii = await hasBranchAccess(req, branchId, 'members.pii.view');
    const memberUsers = pii ? usersList : stripPrivateContactFields(usersList);
    if (!canViewGender) memberUsers.forEach((u) => delete u.gymGender);
    memberUsers.forEach((u) => { u.canViewGender = canViewGender; u.canEditGender = canEditGender; });
    return sendSuccess(res, {
      users: memberUsers,
      callerCapabilities: { canViewGender, canEditGender, genderScope },
      pagination: buildPagination(count, page, limit)
    });
  } catch (err) {
    next(err);
  }
};

const getBranchCheckins = async (req, res, next) => {
  try {
    const { branchId } = req.params;
    const { page = 1, limit = 20, date } = req.query;
    const { Branch, AttendanceLog } = req.tenantDb.models;

    const branch = await Branch.findOne({ where: { id: branchId, status: 'ACTIVE' } });
    if (!branch) {
      throw createError('Branch not found or has been deleted', 404);
    }

    // Build the where clause — optionally filter by a specific date
    const logWhere = { branchId, attendanceType: 'CHECK_IN' };
    if (date) {
      const dayStart = new Date(`${date}T00:00:00.000Z`);
      const dayEnd = new Date(`${date}T23:59:59.999Z`);
      logWhere.checkInAt = { [Op.between]: [dayStart, dayEnd] };
    }

    const offset = (page - 1) * limit;

    const { count, rows: logs } = await AttendanceLog.findAndCountAll({
      where: logWhere,
      order: [['checkInAt', 'DESC']],
      limit: parseInt(limit),
      offset: parseInt(offset)
    });

    const userIds = [...new Set(logs.map(l => l.userId))];
    const users = userIds.length
      ? await User.findAll({
        where: { id: { [Op.in]: userIds } },
        attributes: ['id', 'fullName', 'profileImageUrl']
      })
      : [];
    const userMap = new Map(users.map(u => [u.id, u.toJSON()]));

    const logsList = [];
    const planNames = await _checkinPlanNames(req.tenantDb.models, logs);
    // NEW-363: additive fields; `createdAt` stays the check-in time older app builds read.
    const branches = await require('../services/attendance.service').branchesById(req.tenantDb, logs);
    for (const log of logs) {
      const u = userMap.get(log.userId);
      logsList.push({
        checkInAt: log.checkInAt,
        checkOutAt: log.checkOutAt,
        branch: branches.get(log.branchId) || null,
        id: log.id,
        createdAt: log.checkInAt,
        userName: u ? u.fullName : null, // NEW-188
        planName: planNames.get(log.id),
        user: u
      });
    }

    return sendSuccess(res, {
      logs: logsList,
      pagination: buildPagination(count, page, limit)
    });
  } catch (err) {
    next(err);
  }
};

const updateBranchMemberPhoto = async (req, res, next) => {
  try {
    const { branchId, memberUserId } = req.params;
    if (!req.file) throw createError('Image file is required', 422, 'image_required');

    const { Branch, MemberSubscription } = req.tenantDb.models;
    const [branch, membership, user] = await Promise.all([
      Branch.findOne({ where: { id: branchId, status: 'ACTIVE' }, attributes: ['id'] }),
      MemberSubscription.findOne({ where: activatedWhere({ branchId, userId: memberUserId }), attributes: ['id'] }),
      User.findByPk(memberUserId, { attributes: ['id', 'profileImageUrl'] }),
    ]);
    if (!branch || !membership || !user) throw createError('Member not found', 404);

    const previousUrl = user.profileImageUrl || null;
    const profileImageUrl = await storageService.uploadImage(
      req.file.buffer,
      req.file.mimetype,
      'profiles',
      memberUserId
    );
    await user.update({ profileImageUrl });
    if (previousUrl && previousUrl !== profileImageUrl) {
      await storageService.deleteImage(previousUrl).catch(() => {});
    }
    await require('../services/audit.service').record(
      { tenantDb: req.tenantDb, userId: req.user.id || req.user.sub, roleKey: req.user.role, branchId, req },
      {
        action: 'members.photo.update',
        targetType: 'User',
        targetId: memberUserId,
        before: { hadPhoto: Boolean(previousUrl) },
        after: { hadPhoto: true },
      }
    );
    return sendSuccess(res, { profileImageUrl }, 'Member photo updated');
  } catch (err) {
    next(err);
  }
};

const getBranchAnnouncements = async (req, res, next) => {
  try {
    const { branchId } = req.params;
    const { Branch, Announcement } = req.tenantDb.models;

    const branch = await Branch.findOne({ where: { id: branchId, status: 'ACTIVE' } });
    if (!branch) {
      throw createError('Branch not found or has been deleted', 404);
    }

    const announcements = await Announcement.findAll({
      where: { branchId },
      order: [['createdAt', 'DESC']]
    });

    return sendSuccess(res, announcements);
  } catch (err) {
    next(err);
  }
};

const createBranchAnnouncement = async (req, res, next) => {
  try {
    const { branchId } = req.params;
    const { title, message, tag, status } = req.body;
    const { Branch, Announcement } = req.tenantDb.models;

    const branch = await Branch.findOne({ where: { id: branchId, status: 'ACTIVE' } });
    if (!branch) {
      throw createError('Branch not found or has been deleted', 404);
    }

    // The route gate is announcements.create (drafting). A post that goes out to members
    // (status 'sent', the default) is publishing, which is a separate permission.
    const finalStatus = status || 'sent';
    if (finalStatus !== 'draft' && !(await hasBranchAccess(req, branchId, 'announcements.publish'))) {
      throw createError('You do not have permission to publish to members here', 403);
    }

    const announcement = await Announcement.create({
      branchId,
      title,
      message,
      tag: tag || 'SENT TO ALL MEMBERS',
      status: finalStatus,
      createdBy: req.user.id
    });

    return sendSuccess(res, announcement, 'Announcement posted successfully');
  } catch (err) {
    next(err);
  }
};

const deleteBranchAnnouncement = async (req, res, next) => {
  try {
    const { branchId, announcementId } = req.params;
    const { Branch, Announcement } = req.tenantDb.models;

    const branch = await Branch.findOne({ where: { id: branchId, status: 'ACTIVE' } });
    if (!branch) {
      throw createError('Branch not found or has been deleted', 404);
    }

    const announcement = await Announcement.findOne({ where: { id: announcementId, branchId } });
    if (!announcement) {
      throw createError('Announcement not found', 404);
    }

    await announcement.destroy();

    return sendSuccess(res, null, 'Announcement deleted successfully');
  } catch (err) {
    next(err);
  }
};

const getBranchSchedule = async (req, res, next) => {
  try {
    const { branchId } = req.params;
    const { Branch, ClassSchedule } = req.tenantDb.models;

    const branch = await Branch.findOne({ where: { id: branchId, status: 'ACTIVE' } });
    if (!branch) {
      throw createError('Branch not found or has been deleted', 404);
    }

    const schedule = await ClassSchedule.findAll({
      where: { branchId },
      order: [['createdAt', 'DESC']]
    });

    return sendSuccess(res, schedule);
  } catch (err) {
    next(err);
  }
};

const createBranchSchedule = async (req, res, next) => {
  try {
    const { branchId } = req.params;
    const { name, instructor, time, day, maxCapacity } = req.body;
    const { Branch, ClassSchedule } = req.tenantDb.models;

    const branch = await Branch.findOne({ where: { id: branchId, status: 'ACTIVE' } });
    if (!branch) {
      throw createError('Branch not found or has been deleted', 404);
    }

    const cls = await ClassSchedule.create({
      branchId,
      name,
      instructor,
      time,
      day,
      maxCapacity: maxCapacity || 20,
      currentCapacity: 0
    });

    return sendSuccess(res, cls, 'Class scheduled successfully');
  } catch (err) {
    next(err);
  }
};

const lookupBranchMember = async (req, res, next) => {
  try {
    const { branchId } = req.params;
    const { email } = req.query;

    if (!email) {
      return res.status(422).json({ success: false, message: 'Email query parameter is required' });
    }

    const { MemberSubscription, MembershipPlan } = req.tenantDb.models;

    // 1. Check globally if user exists
    const user = await User.findOne({ where: { email: email.toLowerCase().trim() } });
    if (!user) {
      return sendSuccess(res, { exists: false, subscriptions: [] });
    }

    // 2. Check if they have subscription in this branch
    const subscription = await MemberSubscription.findOne({
      where: {
        userId: user.id,
        branchId,
        [Op.or]: [
          { status: [SubscriptionStatus.ACTIVE, SubscriptionStatus.FROZEN], activatedAt: { [Op.ne]: null } },
          { status: SubscriptionStatus.EXPIRED, activatedAt: { [Op.ne]: null } },
          { status: SubscriptionStatus.PENDING, activatedAt: { [Op.ne]: null } },
          { status: SubscriptionStatus.PENDING, newMemberRequest: true },
        ],
      },
    });

    // NEW-56: what the CMS Manual Check-in needs, so a team member with checkins.manual.create
    // but not subscriptions.view need not call GET /subscriptions/staff. Same validity as
    // POST /attendance/manual; id, plan name, end date and visits left only, nothing financial.
    const activeSubs = await MemberSubscription.findAll({
      where: {
        userId: user.id,
        branchId,
        status: [SubscriptionStatus.ACTIVE, SubscriptionStatus.FROZEN, SubscriptionStatus.EXPIRED, SubscriptionStatus.PENDING],
        [Op.or]: [{ activatedAt: { [Op.ne]: null } }, { newMemberRequest: true }],
      },
      include: [{ model: MembershipPlan, as: 'plan', attributes: ['id', 'name'] }],
      order: [['subscribedAt', 'DESC']],
    });
    const lookupBranch = await req.tenantDb.models.Branch.findByPk(branchId, { attributes: ['id', 'timezone'] });
    const today = computeBusinessDate(new Date(), lookupBranch ? lookupBranch.timezone : undefined);
    const subscriptions = activeSubs.map((s) => ({
        id: s.id,
        status: s.status,
        plan: s.plan ? { id: s.plan.id, name: s.plan.name } : null,
        planName: s.plan ? s.plan.name : null,
        startDate: s.startDate,
        endDate: s.endDate,
        remainingVisits: s.remainingVisits,
      }));

    if (subscription) {
      const pii = await hasBranchAccess(req, branchId, 'members.pii.view');
      const response = {
        exists: true,
        user: {
          id: user.id,
          fullName: user.fullName,
          email: user.email,
          contactless: !!user.contactless,
          genderManagedByAccount: isAccountGenderAuthoritative(user),
          phone: user.phone || null,
          profileImageUrl: user.profileImageUrl || null,
          status: subscription.status,
          membershipStatus: membershipDisplayStatus(subscription, today),
          gymGender: (await hasBranchAccess(req, branchId, 'members.gender.view')) ? (subscription.gymGender || (await req.tenantDb.models.MemberProfile.findOne({ where: { userId: subscription.userId }, attributes: ['gender'] }))?.gender || null) : undefined,
          allowedActions: {
            canViewGender: await hasBranchAccess(req, branchId, 'members.gender.view'),
            canEditGender: await hasBranchAccess(req, branchId, 'members.gender.manage'),
          },
        },
        subscriptions,
      };
      return sendSuccess(res, redactContactless(pii ? response : stripPrivateContactFields(response)), 'OK');
    }

    // Exist globally, but not subscribed in this branch
    const pii = await hasBranchAccess(req, branchId, 'members.pii.view');
    return sendSuccess(res, redactContactless(pii ? {
      exists: false,
      user: {
        id: user.id,
        fullName: user.fullName,
        email: user.email,
        contactless: !!user.contactless,
        phone: user.phone || null,
        profileImageUrl: user.profileImageUrl || null,
      },
      subscriptions,
    } : stripPrivateContactFields({ exists: false, user: { id: user.id, fullName: user.fullName, profileImageUrl: user.profileImageUrl, contactless: user.contactless }, subscriptions })));
  } catch (err) {
    next(err);
  }
};

const getBranchMemberDuplicateCheck = async (req, res, next) => {
  try {
    const { branchId } = req.params;
    const name = String(req.query.name || '').trim().replace(/\s+/g, ' ');
    const dateOfBirth = req.query.dob ? String(req.query.dob).trim() : null;
    const phone = req.query.phone ? String(req.query.phone).replace(/\D/g, '') : null;
    if (!name) throw createError('Name query parameter is required', 422, 'name_required');
    if (dateOfBirth && !/^\d{4}-\d{2}-\d{2}$/.test(dateOfBirth)) {
      throw createError('dob must use YYYY-MM-DD', 422, 'invalid_date');
    }
    const branch = await req.tenantDb.models.Branch.findOne({ where: { id: branchId, status: 'ACTIVE' }, attributes: ['id'] });
    if (!branch) throw createError('Branch not found', 404, 'branch_not_found');

    const grants = await accessService.resolve(
      req.tenantDb,
      req.user.organizationId || req.tenantDb.organizationId,
      req.user.id || req.user.sub,
      branchId,
    );
    const scopeService = require('../services/member-gender-scope.service');
    const { MemberSubscription, MemberProfile } = req.tenantDb.models;
    const active = await scopeService.findAuthoritativeSubscriptions(req.tenantDb, {
      where: { branchId }, branchId, genderScope: 'BOTH',
      attributes: ['userId', 'branchId', 'gymGender', 'endDate', 'activatedAt', 'updatedAt'],
    });
    const activatedPairs = new Set(active.map((row) => `${row.branchId}:${row.userId}`));
    const visibleIds = new Set(active
      .filter((row) => scopeService.allows(grants.genderScope, row.effectiveGymGender ?? row.gymGender))
      .map((row) => row.userId));
    const pending = await MemberSubscription.findAll({
      where: { branchId, newMemberRequest: true },
      attributes: ['userId', 'branchId', 'gymGender'], raw: true,
    });
    const pendingEffective = await scopeService.withEffectiveGymGender(req.tenantDb, pending);
    for (const row of pendingEffective) {
      if (activatedPairs.has(`${row.branchId}:${row.userId}`)) continue;
      if (scopeService.allows(grants.genderScope, row.effectiveGymGender ?? row.gymGender)) visibleIds.add(row.userId);
    }

    const visibleUserIds = [...visibleIds];
    const users = visibleUserIds.length ? await User.findAll({
      where: { id: { [Op.in]: visibleUserIds }, role: 'MEMBER' },
      attributes: ['id', 'fullName', 'phone'], raw: true,
    }) : [];
    const normalizedName = name.toLocaleLowerCase();
    const matching = users.filter((user) => String(user.fullName || '').trim().replace(/\s+/g, ' ').toLocaleLowerCase() === normalizedName);
    const matchingIds = matching.map((user) => user.id);
    const profiles = matchingIds.length ? await MemberProfile.findAll({
      where: { userId: { [Op.in]: matchingIds } }, attributes: ['userId', 'dateOfBirth'], raw: true,
    }) : [];
    const dobByUser = new Map(profiles.map((profile) => [profile.userId, profile.dateOfBirth || null]));
    const duplicates = [];
    const identities = await require('../services/devices/device-identity.service').identitiesOf(req.tenantDb, matchingIds);
    for (const user of matching) {
      const dobMatch = Boolean(dateOfBirth && dobByUser.get(user.id) === dateOfBirth);
      const phoneMatch = Boolean(phone && String(user.phone || '').replace(/\D/g, '') === phone);
      if (dateOfBirth && !dobMatch && !phoneMatch) continue;
      const identity = identities.get(user.id);
      duplicates.push({
        memberId: user.id,
        fullName: user.fullName,
        memberCode: identity?.pin == null ? null : `M-${String(identity.pin).padStart(6, '0')}`,
        dobMatch,
      });
    }
    return sendSuccess(res, { duplicates }, 'Duplicate check complete');
  } catch (err) { next(err); }
};

const createBranchMember = async (req, res, next) => {
  try {
    const { branchId } = req.params;
    if (!(await hasBranchAccess(req, branchId, 'members.create.direct'))) {
      throw createError('Direct member creation permission is required; submit an action request instead', 403, 'permission_denied');
    }
    if (req.body.startDate) {
      const branch = await req.tenantDb.models.Branch.findByPk(branchId, { attributes: ['id', 'timezone'] });
      const today = require('../services/ledger.service').computeBusinessDate(new Date(), branch?.timezone);
      if (req.body.startDate < today && !(await hasBranchAccess(req, branchId, 'subscriptions.set_start_date'))) {
        throw createError('You do not have permission to set a past membership start date.', 403, 'permission_denied');
      }
    }
    if (req.body.waiveJoiningFee === true && !(await hasBranchAccess(req, branchId, 'payments.waive_joining_fee'))) {
      throw createError('You do not have permission to waive the joining fee here', 403, 'permission_denied');
    }
    if (Object.prototype.hasOwnProperty.call(req.body, 'gymGender') && !(await hasBranchAccess(req, branchId, 'members.gender.manage'))) {
      throw createError('You do not have permission to manage gym gender at this branch', 403, 'permission_denied');
    }
    const canVerify = await hasBranchAccess(req, branchId, 'payments.verify');
    const result = await gymService.enrollMember(
      req.tenantDb,
      req.user.organizationId,
      { ...req.body, branchId },
      { ...req.user, canVerify },
      req.body.paymentCollected === true || req.body.collected === true || req.body.payment?.collected === true
        ? { collectedBy: req.user.id, collectedAt: new Date(), collectionMethod: req.body.collectionMethod || req.body.paymentMethod || 'CASH' }
        : null
    );
    const pii = await hasBranchAccess(req, branchId, 'members.pii.view');
    const responseResult = redactGymGender(pii ? result : stripPrivateContactFields(result), await hasBranchAccess(req, branchId, 'members.gender.view'));
    return sendSuccess(res, redactContactless({ ...responseResult, callerCapabilities: {
      canViewGender: await hasBranchAccess(req, branchId, 'members.gender.view'),
      canEditGender: await hasBranchAccess(req, branchId, 'members.gender.manage'),
    } }), 'Member enrolled successfully', 201);
  } catch (err) {
    next(err);
  }
};

const updateBranchMemberGender = async (req, res, next) => {
  try {
    const { branchId, memberUserId } = req.params;
    if (!(await hasBranchAccess(req, branchId, 'members.gender.manage'))) {
      throw createError('You do not have permission to manage gym gender at this branch', 403, 'permission_denied');
    }
    await require('../services/member-gender-scope.service').assertInScope(req.tenantDb, {
      memberId: memberUserId,
      branchId,
      genderScope: req.grants?.genderScope || (await require('../services/access.service').resolve(req.tenantDb, req.user.organizationId, req.user.id || req.user.sub, branchId)).genderScope,
    });
    if (!Object.prototype.hasOwnProperty.call(req.body, 'gymGender')) {
      throw createError('gymGender is required (MALE, FEMALE, or null)', 422, 'invalid_gender');
    }
    const result = await gymService.updateMemberGymGender(req.tenantDb, memberUserId, branchId, req.body.gymGender, {
      ...req.user,
      id: req.user.id || req.user.sub,
      branchId,
      req,
    });
    return sendSuccess(res, { gymGender: result.gymGender || null }, 'Member gender updated');
  } catch (err) { next(err); }
};

const getMemberGenderSummary = async (req, res, next) => {
  try {
    const { branchId } = req.params;
    if (!(await hasBranchAccess(req, branchId, 'members.gender.view'))) return sendSuccess(res, {}, 'OK');
    const genderScope = (await require('../services/access.service').resolve(
      req.tenantDb, req.user.organizationId || req.tenantDb.organizationId, req.user.id || req.user.sub, branchId
    )).genderScope;
    return sendSuccess(res, { byGender: await gymService.memberGenderSummary(req.tenantDb, { branchId, genderScope }) });
  } catch (err) { next(err); }
};

const resubmitBranchReview = async (req, res, next) => {
  try {
    const { branchId } = req.params;
    const { Branch, BranchVisibilityHistory } = req.tenantDb.models;

    const branch = await Branch.findByPk(branchId);
    if (!branch) {
      throw createError('Branch not found', 404);
    }

    await branch.update({
      travelerVisibilityStatus: 'pending',
      deactivationReason: null,
      deactivatedAt: null,
      deactivatedBy: null,
    });

    if (BranchVisibilityHistory) {
      await BranchVisibilityHistory.create({
        branchId,
        status: 'pending',
        reason: 'Resubmitted by host',
        changedBy: req.user.id,
        changedAt: new Date(),
      });
    }

    return sendSuccess(res, { branch }, 'Branch listing resubmitted for review.');
  } catch (err) {
    next(err);
  }
};

const listInquiries = async (req, res, next) => {
  try {
    const organizationId = req.user.organizationId;
    if (!organizationId) {
      return sendSuccess(res, [], 'No inquiries found');
    }
    const inquiries = await inboxService.shapeConversations(await inboxService.listInquiries(organizationId));
    return sendSuccess(res, inquiries, 'Inquiries retrieved');
  } catch (err) {
    next(err);
  }
};

const getInquiryDetail = async (req, res, next) => {
  try {
    const organizationId = req.user.organizationId;
    const { inquiryId } = req.params;
    const result = await inboxService.getInquiryDetail(inquiryId, organizationId);
    return sendSuccess(res, { ...result, conversation: await inboxService.shapeConversations(result.conversation) }, 'Inquiry details retrieved');
  } catch (err) {
    next(err);
  }
};

const replyToInquiry = async (req, res, next) => {
  try {
    const organizationId = req.user.organizationId;
    const { inquiryId } = req.params;
    const { text } = req.body;
    if (!text || !text.trim()) {
      throw createError('Message text is required', 400);
    }
    const message = await inboxService.replyToInquiry(inquiryId, req.user.id, text.trim(), organizationId, {
      clientMessageId: req.body.clientMessageId,
    });
    return sendSuccess(res, message, 'Reply sent successfully', 201);
  } catch (err) {
    next(err);
  }
};

const markInquiryRead = async (req, res, next) => {
  try {
    const organizationId = req.user.organizationId;
    const { inquiryId } = req.params;
    const result = await inboxService.markInquiryRead(inquiryId, organizationId);
    return sendSuccess(res, result, 'Inquiry marked as read');
  } catch (err) {
    next(err);
  }
};

const findOrCreateConversation = async (req, res, next) => {
  try {
    const { userId, branchId, initialMessage } = req.body;
    if (!userId) {
      throw createError('userId is required to start a conversation', 400);
    }
    const organizationId = req.user.organizationId;
    if (!organizationId) {
      throw createError('Tenant not found for host', 404);
    }
    const conversation = await inboxService.findOrCreateHostConversation(
      organizationId,
      userId,
      branchId,
      initialMessage
    );
    return sendSuccess(res, conversation, 'Conversation ready', 200);
  } catch (err) {
    next(err);
  }
};

module.exports = {
  getHostStatus,
  getTodaySummary,
  getBranchQuota,
  getOrganizationQuota,
  getListings,
  uploadListingStagingImages,
  uploadStagingImages,
  createListing,
  updateHeldFirstBranch,
  uploadBusinessKycDocuments,
  listBusinessKycDocuments,
  streamBusinessKycDocument,
  getListing,
  updateListing,
  deleteListing,
  restoreBranch,
  pauseBranch,
  resumeBranch,
  transferReservedSlots,
  getCurrentSubscription,
  upgradeSubscription,
  getBranchDashboard,
  getBranchMembers,
  getMemberGenderSummary,
  getBranchCheckins,
  updateBranchMemberPhoto,
  getBranchAnnouncements,
  createBranchAnnouncement,
  deleteBranchAnnouncement,
  getBranchSchedule,
  createBranchSchedule,
  lookupBranchMember,
  getBranchMemberDuplicateCheck,
  createBranchMember,
  updateBranchMemberGender,
  resubmitBranchReview,
  listInquiries,
  getInquiryDetail,
  replyToInquiry,
  markInquiryRead,
  findOrCreateConversation,
};
