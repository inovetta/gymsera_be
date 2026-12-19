const { Op } = require('sequelize');
const { GymListing, Tenant, UserGymMembership } = require('../models/platform');
const { SubscriptionStatus } = require('../constants/subscription-status');
const { PaymentStatus } = require('../constants/payment-status');
const revenueService = require('./revenue.service');
const { toMinorUnits, fromMinorUnits, toMajorUnitsNumber } = require('../utils/money.utils');
const { countActivatedMembersAcrossTenants, activatedMemberGrowthAcrossTenants } = require('./membership-eligibility.service');

// ── Host dashboard KPIs ────────────────────────────────────────────────────────
/**
 * Returns key metrics for a gym host's dashboard from the tenant DB.
 * All counts are fast aggregations; no heavy joins.
 */
const hostDashboard = async (tenantDb, { branchIds = null, genderWhere = {} } = {}) => {
  const { MemberSubscription, AttendanceLog, Payment, MembershipPlan, Branch } = tenantDb.models;
  const today = new Date().toISOString().split('T')[0];

  // `branchIds` (NEW-44): add up only these branches; null means every active branch.
  const activeBranches = (await Branch.findAll({ where: { status: 'ACTIVE' }, attributes: ['id'] }))
    .filter((b) => !branchIds || branchIds.includes(b.id));
  const activeBranchIds = activeBranches.map((b) => b.id);
  const branchFilter = { branchId: { [Op.in]: activeBranchIds } };

  if (activeBranchIds.length === 0) {
    return {
      members: { active: 0, frozen: 0, expiredThisMonth: 0 },
      attendance: { checkInsToday: 0 },
      revenue: { allTime: 0, thisMonth: 0, pendingCount: 0 },
      plans: { active: 0 },
      branches: { active: 0 },
    };
  }

  const [
    totalActiveMembers,
    totalFrozenMembers,
    totalExpiredThisMonth,
    checkInsToday,
    totalRevenue,
    revenueThisMonth,
    pendingPayments,
    activePlans,
  ] = await Promise.all([
    // Active subscriptions (distinct members)
    MemberSubscription.count({
      where: { ...branchFilter, ...genderWhere, status: SubscriptionStatus.ACTIVE, activatedAt: { [Op.ne]: null } },
      distinct: true,
      col: 'userId',
    }),

    // Frozen subscriptions
    MemberSubscription.count({ where: { ...branchFilter, ...genderWhere, status: SubscriptionStatus.FROZEN, activatedAt: { [Op.ne]: null } } }),

    // Expired this calendar month
    MemberSubscription.count({
      where: {
        ...branchFilter,
        ...genderWhere,
        status: SubscriptionStatus.EXPIRED,
        activatedAt: { [Op.ne]: null },
        endDate: {
          [Op.gte]: new Date(new Date().getFullYear(), new Date().getMonth(), 1)
            .toISOString().split('T')[0],
        },
      },
    }),

    // Attendance check-ins today
    AttendanceLog.count({
      where: {
        ...branchFilter,
        ...genderWhere,
        checkInAt: {
          [Op.gte]: new Date(`${today}T00:00:00.000Z`),
          [Op.lte]: new Date(`${today}T23:59:59.999Z`),
        },
        attendanceType: 'CHECK_IN',
      },
    }),

    // All-time revenue, refunds deducted once (NEW-252)
    revenueService.netRevenue(tenantDb, { branchIds: activeBranchIds, genderWhere }),

    // Revenue this calendar month (NEW-252: refunds recorded this month deducted)
    revenueService.netRevenue(tenantDb, {
      branchIds: activeBranchIds,
      window: { [Op.gte]: new Date(new Date().getFullYear(), new Date().getMonth(), 1) },
      genderWhere,
    }),

    // Pending payments count
    Payment.count({ where: { ...branchFilter, ...genderWhere, status: PaymentStatus.PENDING } }),

    // Active membership plans
    MembershipPlan.count({
      where: {
        status: 'ACTIVE',
        [Op.or]: [
          { branchId: { [Op.in]: activeBranchIds } },
          { branchId: null },
        ],
      },
    }),
  ]);

  return {
    members: {
      active: totalActiveMembers || 0,
      frozen: totalFrozenMembers || 0,
      expiredThisMonth: totalExpiredThisMonth || 0,
    },
    attendance: {
      checkInsToday: checkInsToday || 0,
    },
    revenue: {
      allTime: parseFloat(totalRevenue || 0),
      thisMonth: parseFloat(revenueThisMonth || 0),
      pendingCount: pendingPayments || 0,
    },
    plans: {
      active: activePlans || 0,
    },
    branches: {
      active: activeBranches.length || 0,
    },
  };
};

// NEW-432 2e: transaction-time option/audience revenue. Legacy payments retain their
// original amount and group as LEGACY/EVERYONE; no historical row is reclassified.
const membershipRevenueByPricing = async (tenantDb, { branchId = null, branchIds = null, from = null, to = null, pricingOptionId = null, durationUnit = null, durationValue = null, membershipType = null, audience = null, groupBy = 'option' } = {}) => {
  if (!['option', 'duration', 'audience'].includes(groupBy)) throw require('../utils/response.utils').createError('Invalid groupBy', 400, 'validation_failed');
  if (audience && !['EVERYONE', 'WOMEN', 'MEN'].includes(audience)) throw require('../utils/response.utils').createError('Invalid audience', 400, 'validation_failed');
  const { Payment, MembershipPricingSnapshot } = tenantDb.models;
  const where = { paymentFor: 'MEMBERSHIP', status: PaymentStatus.COMPLETED };
  if (branchId) where.branchId = branchId;
  else if (Array.isArray(branchIds)) where.branchId = { [Op.in]: branchIds };
  if (from || to) { where.createdAt = {}; if (from) where.createdAt[Op.gte] = new Date(from); if (to) where.createdAt[Op.lte] = new Date(to); }
  const payments = await Payment.findAll({ where, attributes: ['id', 'branchId', 'amount', 'currency'], raw: true });
  const snapshots = payments.length && MembershipPricingSnapshot ? await MembershipPricingSnapshot.findAll({ where: { paymentId: { [Op.in]: payments.map((p) => p.id) } }, attributes: ['paymentId', 'pricingOptionId', 'durationUnit', 'durationValue', 'membershipType', 'audience'], raw: true }) : [];
  const byPayment = new Map(snapshots.map((row) => [row.paymentId, row]));
  const groups = new Map();
  for (const payment of payments) {
    const snapshot = byPayment.get(payment.id) || { pricingOptionId: null, durationUnit: 'LEGACY', durationValue: null, membershipType: null, audience: 'EVERYONE' };
    if (pricingOptionId && snapshot.pricingOptionId !== pricingOptionId) continue;
    if (durationUnit && snapshot.durationUnit !== durationUnit) continue;
    if (durationValue != null && Number(snapshot.durationValue) !== Number(durationValue)) continue;
    if (membershipType && snapshot.membershipType !== membershipType) continue;
    if (audience && (snapshot.audience || 'EVERYONE') !== audience) continue;
    const value = groupBy === 'option' ? (snapshot.pricingOptionId || 'LEGACY') : groupBy === 'duration' ? `${snapshot.durationUnit || 'LEGACY'}:${snapshot.durationValue || ''}` : (snapshot.audience || 'EVERYONE');
    const key = `${payment.currency}:${value}`;
    const group = groups.get(key) || { groupKey: value, optionId: snapshot.pricingOptionId || null, durationUnit: snapshot.durationUnit || 'LEGACY', durationValue: snapshot.durationValue ?? null, durationLabel: snapshot.durationUnit === 'LEGACY' ? 'LEGACY' : require('./membership-pricing.service').durationLabel(snapshot), membershipType: snapshot.membershipType || null, audience: snapshot.audience || 'EVERYONE', amountMinor: 0, currency: payment.currency, paymentCount: 0 };
    group.amountMinor += toMinorUnits(payment.amount); group.paymentCount += 1; groups.set(key, group);
  }
  return { rows: [...groups.values()].map(({ amountMinor, ...row }) => ({ ...row, amount: Number(fromMinorUnits(amountMinor)) })) };
};

const serviceRevenueReport = async (tenantDb, { branchId, from, to, groupBy = 'service' } = {}) => {
  const { createError } = require('../utils/response.utils');
  const isDateOnly = (value) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return false;
    const parsed = new Date(`${value}T00:00:00.000Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
  };
  if (!branchId || !isDateOnly(from) || !isDateOnly(to) || from > to) {
    throw createError('branchId, from and to are required as ISO dates, and from must not be after to.', 400, 'validation_failed');
  }
  if (!['service', 'option'].includes(groupBy)) throw createError('groupBy must be service or option.', 400, 'validation_failed');
  const { Branch, Payment, ServicePurchase, LedgerAdjustment, LedgerDay } = tenantDb.models;
  const branch = await Branch.findByPk(branchId, { attributes: ['id', 'currency'] });
  if (!branch) throw createError('Branch not found', 404, 'not_found');
  const paymentWhere = {
    paymentFor: 'SERVICE', branchId,
    businessDate: { [Op.between]: [from, to] },
    status: { [Op.in]: [PaymentStatus.COMPLETED, PaymentStatus.REFUNDED, PaymentStatus.PENDING, PaymentStatus.STAFF_COLLECTED] },
  };
  const payments = await Payment.findAll({ where: paymentWhere, attributes: ['id', 'referenceEntityId', 'branchId', 'amount', 'currency', 'status', 'businessDate'], raw: true });
  const reportPayments = payments.filter((payment) => [PaymentStatus.COMPLETED, PaymentStatus.REFUNDED].includes(payment.status));
  const unverifiedPayments = payments.filter((payment) => [PaymentStatus.PENDING, PaymentStatus.STAFF_COLLECTED].includes(payment.status));
  const refundRows = await LedgerAdjustment.findAll({
    where: { type: 'REVERSAL' },
    include: [{ model: LedgerDay, as: 'ledgerDay', where: { branchId, businessDate: { [Op.between]: [from, to] } }, required: true, attributes: [] }],
    attributes: ['amount', 'relatedPaymentId'],
  });
  const refundIds = [...new Set(refundRows.map((row) => row.relatedPaymentId).filter(Boolean))];
  const refundedPayments = refundIds.length ? await Payment.findAll({
    where: { id: { [Op.in]: refundIds }, paymentFor: 'SERVICE', branchId },
    attributes: ['id', 'referenceEntityId'], raw: true,
  }) : [];
  const allPurchaseIds = [...new Set([
    ...reportPayments.map((payment) => payment.referenceEntityId),
    ...refundedPayments.map((payment) => payment.referenceEntityId),
  ].filter(Boolean))];
  const purchases = allPurchaseIds.length ? await ServicePurchase.findAll({
    where: { id: { [Op.in]: allPurchaseIds }, branchId },
    attributes: ['id', 'serviceId', 'optionId', 'branchId', 'snapshot'], raw: true,
  }) : [];
  const paymentPurchase = new Map([...reportPayments, ...refundedPayments].map((payment) => [payment.id, payment.referenceEntityId]));
  const purchaseById = new Map(purchases.map((purchase) => [purchase.id, purchase]));
  const groups = new Map();
  const unclassified = { amountMinor: 0, paymentCount: 0 };
  const totalPurchaseIds = new Set();
  let totalMinor = 0;
  let paymentCount = 0;

  const add = (payment, minor, isPayment) => {
    totalMinor += minor;
    if (isPayment) paymentCount += 1;
    const purchaseId = paymentPurchase.get(payment.id) || payment.referenceEntityId;
    const purchase = purchaseById.get(purchaseId);
    if (!purchase || purchase.branchId !== branchId) {
      unclassified.amountMinor += minor;
      if (isPayment) unclassified.paymentCount += 1;
      return;
    }
    const snapshot = typeof purchase.snapshot === 'string' ? JSON.parse(purchase.snapshot || '{}') : (purchase.snapshot || {});
    const service = snapshot.service || {};
    const option = snapshot.option || {};
    const keyValue = groupBy === 'option' ? `${purchase.serviceId}:${purchase.optionId}` : purchase.serviceId;
    const group = groups.get(keyValue) || {
      serviceId: purchase.serviceId, serviceName: service.name || snapshot.serviceName || 'Service',
      optionId: groupBy === 'option' ? purchase.optionId : null,
      optionName: groupBy === 'option' ? (option.label || snapshot.optionName || null) : null,
      amountMinor: 0, paymentCount: 0, purchaseIds: new Set(),
    };
    group.amountMinor += minor;
    if (isPayment) {
      group.paymentCount += 1;
      group.purchaseIds.add(purchaseId);
      totalPurchaseIds.add(purchaseId);
    }
    groups.set(keyValue, group);
  };

  for (const payment of reportPayments) add(payment, toMinorUnits(payment.amount), true);
  for (const refund of refundRows) {
    const payment = refundedPayments.find((row) => row.id === refund.relatedPaymentId);
    if (!payment) continue;
    add(payment, -Math.abs(toMinorUnits(refund.amount || 0)), false);
  }
  const rows = [...groups.values()].map((group) => ({
    serviceId: group.serviceId, serviceName: group.serviceName, optionId: group.optionId, optionName: group.optionName,
    revenue: toMajorUnitsNumber(group.amountMinor), paymentCount: group.paymentCount, purchaseCount: group.purchaseIds.size,
  })).sort((a, b) => b.revenue - a.revenue || a.serviceName.localeCompare(b.serviceName));
  const unverifiedMinor = unverifiedPayments.reduce((sum, payment) => sum + toMinorUnits(payment.amount), 0);
  return {
    from, to, branchId, currency: branch.currency || 'PKR', groupBy,
    totals: { revenue: toMajorUnitsNumber(totalMinor), paymentCount, purchaseCount: totalPurchaseIds.size },
    rows,
    unclassified: { revenue: toMajorUnitsNumber(unclassified.amountMinor), paymentCount: unclassified.paymentCount },
    unverified: { paymentCount: unverifiedPayments.length, amount: toMajorUnitsNumber(unverifiedMinor) },
  };
};

// ── Platform admin summary ─────────────────────────────────────────────────────
/**
 * Returns platform-wide aggregates for the admin reports view.
 * Runs entirely on Platform DB — no tenant DB access needed.
 */
const platformSummary = async () => {
  const today = new Date().toISOString().split('T')[0];
  const monthStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1)
    .toISOString().split('T')[0];

  const [
    totalActiveGyms,
    totalPendingGyms,
    totalSuspendedGyms,
    gymsAddedThisMonth,
    totalActiveMembers,
    membersAddedThisMonth,
  ] = await Promise.all([
    Tenant.count({ where: { status: 'ACTIVE' } }),
    Tenant.count({ where: { status: 'PENDING_REVIEW' } }),
    Tenant.count({ where: { status: 'SUSPENDED' } }),
    Tenant.count({
      where: {
        status: 'ACTIVE',
        createdAt: { [Op.gte]: new Date(monthStart) },
      },
    }),
    countActivatedMembersAcrossTenants(),
    activatedMemberGrowthAcrossTenants(new Date().getFullYear()).then((months) => months[new Date().getMonth()]),
  ]);

  return {
    gyms: {
      active: totalActiveGyms,
      pendingReview: totalPendingGyms,
      suspended: totalSuspendedGyms,
      addedThisMonth: gymsAddedThisMonth,
    },
    members: {
      totalActive: totalActiveMembers,
      addedThisMonth: membersAddedThisMonth,
    },
  };
};

// ── Host dashboard with optional filters ───────────────────────────────────────
/**
 * Enhanced dashboard — accepts year/month/packageId/paymentMethod/paymentStatus
 * query filters for drill-down reporting.
 */
const hostDashboardFiltered = async (tenantDb, { year, month, packageId, paymentMethod, paymentStatus, branchIds = null, genderWhere = {} }) => {
  const { MemberSubscription, AttendanceLog, Payment, MembershipPlan, Invoice } = tenantDb.models;
  // NEW-44: null = every branch; otherwise only these.
  const scope = branchIds ? { branchId: { [Op.in]: branchIds } } : {};

  const now = new Date();
  const y = parseInt(year) || now.getFullYear();
  const m = month ? parseInt(month) - 1 : now.getMonth(); // 0-indexed

  const periodStart = new Date(y, m, 1);
  const periodEnd = new Date(y, m + 1, 0, 23, 59, 59); // last day of month

  const subWhere = { ...scope, ...genderWhere, startDate: { [Op.between]: [periodStart.toISOString().split('T')[0], periodEnd.toISOString().split('T')[0]] } };
  if (packageId) subWhere.membershipPlanId = packageId;

  const payWhere = { ...scope, ...genderWhere, paidAt: { [Op.between]: [periodStart, periodEnd] } };
  if (paymentMethod) payWhere.method = paymentMethod;
  if (paymentStatus) payWhere.status = paymentStatus;
  else payWhere.status = { [Op.in]: revenueService.COLLECTED_REVENUE_STATUSES };

  const [newSubscriptions, periodRevenue, activeMembers, checkIns, periodWaived] = await Promise.all([
    MemberSubscription.count({ where: subWhere }),
    Payment.sum('amount', { where: payWhere }),
    MemberSubscription.count({
      where: { ...scope, ...genderWhere, status: SubscriptionStatus.ACTIVE, activatedAt: { [Op.ne]: null } },
      distinct: true,
      col: 'userId',
    }),
    AttendanceLog.count({
      where: {
        ...scope,
        ...genderWhere,
        checkInAt: { [Op.between]: [periodStart, periodEnd] },
        attendanceType: 'CHECK_IN',
      },
    }),
    Invoice ? Invoice.sum('discountAmount', { where: { ...scope, ...genderWhere, dueDate: { [Op.between]: [periodStart.toISOString().slice(0, 10), periodEnd.toISOString().slice(0, 10)] } } }) : 0,
  ]);

  // NEW-252: without a status filter this is revenue, so refunds recorded in the period come off once.
  let periodRevenueMinor = toMinorUnits(periodRevenue || 0);
  if (!paymentStatus) {
    periodRevenueMinor -= await revenueService.refundedMinor(tenantDb, {
      branchIds,
      window: { [Op.between]: [periodStart, periodEnd] },
      method: paymentMethod || null,
      genderWhere,
    });
  }

  return {
    period: { year: y, month: m + 1 },
    newSubscriptions: newSubscriptions || 0,
    periodRevenue: toMajorUnitsNumber(periodRevenueMinor),
    totalWaived: toMajorUnitsNumber(toMinorUnits(periodWaived || 0)),
    activeMembers: activeMembers || 0,
    checkIns: checkIns || 0,
  };
};

// ── Monthly breakdown ──────────────────────────────────────────────────────────
/**
 * Detailed daily-granular breakdown for a given month.
 */
const monthlyBreakdown = async (tenantDb, { year, month, branchId, branchIds, genderWhere = {} } = {}) => {
  const { Payment, MemberSubscription, AttendanceLog, sequelize } = tenantDb;
  const models = tenantDb.models;
  const seq = tenantDb.sequelize;

  const y = parseInt(year) || new Date().getFullYear();
  const m = parseInt(month) || new Date().getMonth() + 1;
  const periodStart = new Date(y, m - 1, 1);
  const periodEnd = new Date(y, m, 0, 23, 59, 59);

  const branchWhere = branchId
    ? { branchId }
    : Array.isArray(branchIds)
    ? { branchId: { [Op.in]: branchIds } }
    : {};

  const [revenueByDay, subscriptionsByDay, checkInsByDay] = await Promise.all([
    models.Payment.findAll({
      attributes: [
        [seq.fn('DATE', seq.col('paid_at')), 'day'],
        [seq.fn('SUM', seq.col('amount')), 'totalRevenue'],
        [seq.fn('COUNT', seq.col('id')), 'count'],
      ],
      where: {
        status: { [Op.in]: revenueService.COLLECTED_REVENUE_STATUSES },
        paidAt: { [Op.between]: [periodStart, periodEnd] },
        ...branchWhere,
        ...genderWhere,
      },
      group: [seq.fn('DATE', seq.col('paid_at'))],
      order: [[seq.fn('DATE', seq.col('paid_at')), 'ASC']],
      raw: true,
    }),
    models.MemberSubscription.findAll({
      attributes: [
        [seq.fn('DATE', seq.col('subscribed_at')), 'day'],
        [seq.fn('COUNT', seq.col('id')), 'count'],
      ],
      where: {
        subscribedAt: { [Op.between]: [periodStart, periodEnd] },
        ...branchWhere,
        ...genderWhere,
      },
      group: [seq.fn('DATE', seq.col('subscribed_at'))],
      raw: true,
    }),
    models.AttendanceLog.findAll({
      attributes: [
        [seq.fn('DATE', seq.col('check_in_at')), 'day'],
        [seq.fn('COUNT', seq.col('id')), 'count'],
      ],
      where: {
        attendanceType: 'CHECK_IN',
        checkInAt: { [Op.between]: [periodStart, periodEnd] },
        ...branchWhere,
        ...genderWhere,
      },
      group: [seq.fn('DATE', seq.col('check_in_at'))],
      raw: true,
    }),
  ]);

  // NEW-252: a refund comes off the day it was recorded.
  const refunds = await revenueService.refundRows(tenantDb, {
    branchIds: branchId ? [branchId] : Array.isArray(branchIds) ? branchIds : null,
    window: { [Op.between]: [periodStart, periodEnd] },
    genderWhere,
  });

  return {
    period: { year: y, month: m },
    revenueByDay: revenueService.subtractRefunds(revenueByDay, refunds, { keyField: 'day', sumField: 'totalRevenue', keyOf: revenueService.utcDay }),
    subscriptionsByDay,
    checkInsByDay,
  };
};

// ── Yearly revenue by month ────────────────────────────────────────────────────
const yearlyRevenue = async (tenantDb, year, { branchIds = null, genderWhere = {} } = {}) => {
  const seq = tenantDb.sequelize;
  const y = parseInt(year) || new Date().getFullYear();

  const rows = await tenantDb.models.Payment.findAll({
    attributes: [
      [seq.fn('MONTH', seq.col('paid_at')), 'month'],
      [seq.fn('SUM', seq.col('amount')), 'revenue'],
    ],
    where: {
      // NEW-44: null = every branch; otherwise only the branches the caller holds revenue at.
      ...(branchIds ? { branchId: { [Op.in]: branchIds } } : {}),
      ...genderWhere,
      status: { [Op.in]: revenueService.COLLECTED_REVENUE_STATUSES },
      paidAt: { [Op.between]: [new Date(y, 0, 1), new Date(y, 11, 31, 23, 59, 59)] },
    },
    group: [seq.fn('MONTH', seq.col('paid_at'))],
    order: [[seq.fn('MONTH', seq.col('paid_at')), 'ASC']],
    raw: true,
  });

  // NEW-252: refunds come off the month they were recorded (MONTH(paid_at) reads UTC, so does this).
  const refunds = await revenueService.refundRows(tenantDb, {
    branchIds,
    window: { [Op.between]: [new Date(y, 0, 1), new Date(y, 11, 31, 23, 59, 59)] },
    genderWhere,
  });
  for (const ref of refunds) {
    const monthNo = new Date(ref.at).getUTCMonth() + 1;
    const row = rows.find((r) => parseInt(r.month) === monthNo);
    if (row) row.revenue = fromMinorUnits(toMinorUnits(row.revenue || 0) - ref.amountMinor);
    else rows.push({ month: monthNo, revenue: fromMinorUnits(-ref.amountMinor) });
  }

  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const data = MONTHS.map((month, i) => {
    const row = rows.find((r) => parseInt(r.month) === i + 1);
    return { month, revenue: parseFloat(row?.revenue || 0) };
  });

  return { year: y, data };
};

// ── Weekly attendance (last 7 days) ───────────────────────────────────────────
const weeklyAttendance = async (tenantDb, { branchId = null, branchIds = null, genderWhere = {} } = {}) => {
  const seq = tenantDb.sequelize;
  const now = new Date();
  const days = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(now);
    d.setDate(d.getDate() - i);
    days.push(d.toISOString().split('T')[0]);
  }

  const rows = await tenantDb.models.AttendanceLog.findAll({
    attributes: [
      [seq.fn('DATE', seq.col('check_in_at')), 'day'],
      [seq.fn('COUNT', seq.col('id')), 'count'],
    ],
    where: {
      attendanceType: 'CHECK_IN',
      checkInAt: { [Op.gte]: new Date(`${days[0]}T00:00:00Z`) },
      ...genderWhere,
      // NEW-51: one checked branch, else the caller's permitted set; null branchIds = every branch.
      ...(branchId ? { branchId } : Array.isArray(branchIds) ? { branchId: { [Op.in]: branchIds } } : {}),
    },
    group: [seq.fn('DATE', seq.col('check_in_at'))],
    raw: true,
  });

  const LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const data = days.map((dateStr) => {
    const row = rows.find((r) => r.day === dateStr);
    const d = new Date(dateStr);
    return { day: LABELS[d.getDay()], date: dateStr, count: parseInt(row?.count || 0) };
  });

  return { data };
};

// ── Branch-level report ────────────────────────────────────────────────────────
/**
 * Returns KPIs scoped to a single branch: members, revenue, attendance, and plan distribution.
 */
const branchReport = async (tenantDb, branchId, { genderWhere = {} } = {}) => {
  const { MemberSubscription, AttendanceLog, Payment, MembershipPlan, GymStaff, Branch } = tenantDb.models;
  const seq = tenantDb.sequelize;
  const today = new Date().toISOString().split('T')[0];
  const monthStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1);

  const branch = await Branch.findOne({ where: { id: branchId, status: 'ACTIVE' } });
  if (!branch) {
    const { createError } = require('../utils/response.utils');
    throw createError('Branch not found or has been deleted', 404);
  }

  const [
    activeMembers,
    frozenMembers,
    pendingMembers,
    expiredThisMonth,
    totalRevenue,
    revenueThisMonth,
    staffCollectedPending,
    pendingCount,
    checkInsToday,
    checkInsThisMonth,
    activeStaff,
    planDistribution,
    revenueByDay,
  ] = await Promise.all([
    MemberSubscription.count({ where: { branchId, ...genderWhere, status: SubscriptionStatus.ACTIVE, activatedAt: { [Op.ne]: null } }, distinct: true, col: 'userId' }),
    MemberSubscription.count({ where: { branchId, ...genderWhere, status: SubscriptionStatus.FROZEN, activatedAt: { [Op.ne]: null } } }),
    MemberSubscription.count({ where: { branchId, ...genderWhere, status: SubscriptionStatus.PENDING } }),
    MemberSubscription.count({
      where: {
        branchId,
        ...genderWhere,
        status: SubscriptionStatus.EXPIRED,
        activatedAt: { [Op.ne]: null },
        endDate: { [Op.gte]: monthStart.toISOString().split('T')[0] },
      },
    }),
    revenueService.netRevenue(tenantDb, { branchIds: [branchId], genderWhere }),
    revenueService.netRevenue(tenantDb, { branchIds: [branchId], window: { [Op.gte]: monthStart }, genderWhere }),
    Payment.count({ where: { branchId, ...genderWhere, status: PaymentStatus.STAFF_COLLECTED } }),
    Payment.count({ where: { branchId, ...genderWhere, status: PaymentStatus.PENDING } }),
    AttendanceLog.count({
      where: {
        branchId,
        ...genderWhere,
        attendanceType: 'CHECK_IN',
        checkInAt: { [Op.between]: [new Date(`${today}T00:00:00Z`), new Date(`${today}T23:59:59Z`)] },
      },
    }),
    AttendanceLog.count({
      where: {
        branchId,
        ...genderWhere,
        attendanceType: 'CHECK_IN',
        checkInAt: { [Op.gte]: monthStart },
      },
    }),
    GymStaff.count({ where: { branchId, employmentStatus: 'ACTIVE' } }),
    MemberSubscription.findAll({
      attributes: ['membershipPlanId', [seq.fn('COUNT', seq.col('id')), 'count']],
      where: { branchId, ...genderWhere, status: SubscriptionStatus.ACTIVE, activatedAt: { [Op.ne]: null } },
      group: ['membershipPlanId'],
      raw: true,
    }),
    Payment.findAll({
      attributes: [
        [seq.fn('DATE', seq.col('paid_at')), 'day'],
        [seq.fn('SUM', seq.col('amount')), 'totalRevenue'],
        [seq.fn('COUNT', seq.col('id')), 'count'],
      ],
      where: {
        branchId,
        ...genderWhere,
        status: { [Op.in]: revenueService.COLLECTED_REVENUE_STATUSES },
        paidAt: { [Op.gte]: monthStart },
      },
      group: [seq.fn('DATE', seq.col('paid_at'))],
      order: [[seq.fn('DATE', seq.col('paid_at')), 'ASC']],
      raw: true,
    }),
  ]);

  // Enrich plan distribution with plan names
  const planIds = planDistribution.map((p) => p.membershipPlanId);
  const plans = planIds.length
    ? await MembershipPlan.findAll({ where: { id: planIds }, attributes: ['id', 'name'] })
    : [];
  const planMap = Object.fromEntries(plans.map((p) => [p.id, p.name]));

  return {
    branch: { id: branch.id, name: branch.branchName, status: branch.status },
    members: {
      active: activeMembers || 0,
      frozen: frozenMembers || 0,
      pending: pendingMembers || 0,
      expiredThisMonth: expiredThisMonth || 0,
    },
    revenue: {
      allTime: parseFloat(totalRevenue || 0),
      thisMonth: parseFloat(revenueThisMonth || 0),
      pendingCount: pendingCount || 0,
      staffCollectedCount: staffCollectedPending || 0,
    },
    attendance: {
      checkInsToday: checkInsToday || 0,
      checkInsThisMonth: checkInsThisMonth || 0,
    },
    staff: {
      active: activeStaff || 0,
    },
    planDistribution: planDistribution.map((p) => ({
      planId: p.membershipPlanId,
      planName: planMap[p.membershipPlanId] || 'Unknown',
      count: parseInt(p.count || 0),
    })),
    // NEW-252: a refund comes off the day it was recorded.
    revenueByDay: revenueService.subtractRefunds(
      revenueByDay,
      await revenueService.refundRows(tenantDb, { branchIds: [branchId], window: { [Op.gte]: monthStart }, genderWhere }),
      { keyField: 'day', sumField: 'totalRevenue', keyOf: revenueService.utcDay }
    ),
  };
};

module.exports = {
  hostDashboard,
  hostDashboardFiltered,
  monthlyBreakdown,
  platformSummary,
  yearlyRevenue,
  weeklyAttendance,
  branchReport,
  membershipRevenueByPricing,
  serviceRevenueReport,
};
