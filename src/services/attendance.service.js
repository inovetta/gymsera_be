const { Op } = require('sequelize');
const { createError, buildPagination } = require('../utils/response.utils');
const { SubscriptionStatus } = require('../constants/subscription-status');
const { businessDayRange, DEFAULT_TIMEZONE } = require('../utils/business-date.utils');

// Resolve each requested calendar date in every branch's timezone. A tenant-wide
// query may span branches whose local dates differ at the same instant.
const branchDateWhere = async (tenantDb, { branchId, branchIds, from, to, now = new Date() }) => {
  const { Branch } = tenantDb.models;
  const scopedIds = branchId ? [branchId] : Array.isArray(branchIds) ? branchIds : null;
  const branches = await Branch.findAll({
    ...(scopedIds ? { where: { id: { [Op.in]: scopedIds } } } : {}),
    attributes: ['id', 'timezone'],
    raw: true,
  });
  const rows = branches.length ? branches : (branchId ? [{ id: branchId, timezone: DEFAULT_TIMEZONE }] : []);
  const byTimezone = new Map();
  for (const branch of rows) {
    const timezone = branch.timezone || DEFAULT_TIMEZONE;
    const startDate = from || require('./ledger.service').computeBusinessDate(now, timezone);
    const endDate = to || startDate;
    const start = businessDayRange(startDate, timezone).start;
    const end = businessDayRange(endDate, timezone).end;
    const group = byTimezone.get(timezone) || { branchIds: [], start, end };
    group.branchIds.push(branch.id);
    byTimezone.set(timezone, group);
  }
  return {
    [Op.or]: [...byTimezone.values()].map(({ branchIds: ids, start, end }) => ({
      branchId: { [Op.in]: ids },
      checkInAt: { [Op.gte]: start, [Op.lt]: end },
    })),
  };
};

// NEW-363: branch name per row, one read for the whole page. A closed branch keeps its name.
const branchesById = async (tenantDb, rows) => {
  const ids = [...new Set(rows.map((row) => row.branchId).filter(Boolean))];
  if (!ids.length) return new Map();
  const branches = await tenantDb.models.Branch.findAll({
    where: { id: { [Op.in]: ids } },
    attributes: ['id', 'branchName'],
  });
  return new Map(branches.map((b) => [b.id, { id: b.id, branchName: b.branchName }]));
};

// NEW-367 (R-129): email and phone only where the caller holds members.pii.view at the row's branch.
// `piiBranchIds`: that list, or null for every branch. Left out, they are withheld.
const _withDetails = async (tenantDb, rows, piiBranchIds = []) => {
  const userIds = [...new Set(rows.map((row) => row.userId).filter(Boolean))];
  const { User } = require('../models/platform');
  const [users, branches] = await Promise.all([
    userIds.length
      ? User.findAll({
        where: { id: { [Op.in]: userIds } },
        attributes: ['id', 'fullName', 'email', 'phone', 'profileImageUrl'],
        raw: true,
      })
      : [],
    branchesById(tenantDb, rows),
  ]);
  const byId = new Map(users.map((user) => [user.id, user]));
  const userFor = (row) => {
    const user = byId.get(row.userId);
    if (!user) return null;
    if (piiBranchIds === null || piiBranchIds.includes(row.branchId)) return user;
    const { email, phone, ...rest } = user;
    return rest;
  };
  return rows.map((row) => ({
    ...row.toJSON(),
    user: userFor(row),
    branch: branches.get(row.branchId) || null,
  }));
};

// ── Shared: validate subscription + decrement visit count ────────────────────
const _validateSubscription = async (models, subscription) => {
  if (!subscription) throw createError('Subscription not found', 404);
  if (subscription.status !== SubscriptionStatus.ACTIVE) {
    throw createError(`Subscription is ${subscription.status.toLowerCase()}`, 403);
  }

  // NEW-429: entitlement boundaries follow the member's branch calendar. This
  // replaces the old UTC-date comparison only for expiry/freeze eligibility.
  const branch = subscription.branch || (subscription.branchId && await models.Branch.findByPk(subscription.branchId, { attributes: ['id', 'timezone'] }));
  const today = require('./ledger.service').computeBusinessDate(new Date(), branch?.timezone);
  const freezeFrom = subscription.freezeFrom && String(subscription.freezeFrom).slice(0, 10);
  const freezeTo = subscription.freezeTo && String(subscription.freezeTo).slice(0, 10);
  if (freezeFrom && freezeTo && freezeFrom <= today && today <= freezeTo) {
    throw createError('Membership is frozen', 403, 'membership_frozen');
  }
  if (today > subscription.endDate) {
    await subscription.update({ status: SubscriptionStatus.EXPIRED });
    throw createError('Subscription has expired', 403);
  }

  // Decrement remaining visits if the plan has a visit limit
  if (subscription.remainingVisits !== null) {
    if (subscription.remainingVisits <= 0) {
      throw createError('No remaining visits on this subscription', 403);
    }
    await subscription.decrement('remainingVisits', { by: 1 });
  }
};

// NEW-56: the same three rules as _validateSubscription, as a read-only predicate, so the
// member lookup lists only subscriptions that POST /attendance/manual would accept.
// Keep the two in step.
const isCheckinValid = (subscription, today = null, timezone = DEFAULT_TIMEZONE) =>
  subscription.status === SubscriptionStatus.ACTIVE
  && (today || require('./ledger.service').computeBusinessDate(new Date(), timezone)) <= subscription.endDate
  && (subscription.remainingVisits === null || subscription.remainingVisits > 0);

// The branch rule of a check-in, shared by the QR scan and the access devices (ZKTeco spec §7.1):
// the subscription's own branch, or another branch of the same organization (gym).
const subscriptionCoversBranch = async (models, subscription, branch) => {
  if (!subscription.branchId || subscription.branchId === branch.id) return true;
  const subBranch = await models.Branch.findByPk(subscription.branchId);
  return Boolean(subBranch && (!subBranch.businessId || subBranch.businessId === branch.businessId));
};

// ── POST /attendance/qr-scan ──────────────────────────────────────────────────
const qrScan = async (tenantDb, { qrCode, branchId, deviceId }, { assertMemberScope = null } = {}) => {
  const { MemberSubscription, AttendanceLog, Branch, MembershipPlan } = tenantDb.models;

  const branch = await Branch.findOne({ where: { id: branchId, status: 'ACTIVE' } });
  if (!branch) throw createError('Branch not found or inactive', 404);

  const { assertBranchCheckinAllowed } = require('./branch-billing-lock.service');
  assertBranchCheckinAllowed(branch);

  // Grace mode for legacy static QR / raw ID format
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const isLegacyFormat = !qrCode || typeof qrCode !== 'string' || uuidRegex.test(qrCode) || qrCode.startsWith('GE-');

  let subscription;

  if (isLegacyFormat) {
    if (!qrCode || typeof qrCode !== 'string') {
      throw createError('Invalid QR code. QR code is required.', 400);
    }

    let legacyGraceActive = false;
    if (process.env.ATTENDANCE_LEGACY_QR_UNTIL) {
      const legacyUntil = new Date(process.env.ATTENDANCE_LEGACY_QR_UNTIL);
      if (!isNaN(legacyUntil.getTime()) && Date.now() <= legacyUntil.getTime()) {
        legacyGraceActive = true;
      }
    }

    if (!legacyGraceActive) {
      throw createError('Invalid QR code. Raw subscription or user IDs are not permitted for check-in. Please use the rotating QR code in the app.', 400);
    }

    // Grace window is active: resolve subscription using legacy resolution logic
    subscription = await MemberSubscription.findOne({ where: { qrCode } });
    if (!subscription) {
      subscription = await MemberSubscription.findByPk(qrCode);
    }
    if (!subscription) {
      subscription = await MemberSubscription.findOne({
        where: { userId: qrCode, status: SubscriptionStatus.ACTIVE, activatedAt: { [Op.ne]: null } },
        order: [['subscribedAt', 'DESC']]
      });
    }

    if (!subscription) {
      throw createError('Invalid QR code. No active subscription found for this code.', 404);
    }

    // Log each legacy scan (branch, subscription id, no personal data)
    console.log(`[Attendance] Legacy QR scan accepted under grace mode: branchId=${branchId}, subscriptionId=${subscription.id}`);
  } else {
    const { verifyAttendanceQrToken } = require('../utils/qr.utils');
    const decoded = await verifyAttendanceQrToken(qrCode);

    subscription = await MemberSubscription.findOne({
      where: { id: decoded.subscriptionId, userId: decoded.userId }
    });

    if (!subscription) {
      throw createError('Invalid QR code. No active subscription found for this code.', 404);
    }
  }

  if (assertMemberScope) await assertMemberScope(subscription.userId, branchId);

  const { User } = require('../models/platform');
  const user = await User.findByPk(subscription.userId, {
    attributes: ['id', 'fullName', 'email', 'phone', 'profileImageUrl']
  }).catch(() => null);

  const plan = subscription.membershipPlanId
    ? await MembershipPlan.findByPk(subscription.membershipPlanId, { attributes: ['id', 'name', 'durationDays'] }).catch(() => null)
    : null;

  // Configurable duplicate check-in window (branch setting, fallback env DUPLICATE_CHECKIN_WINDOW_MINUTES, default 5 mins)
  const windowMinutes = branch.duplicateCheckinWindowMinutes !== undefined && branch.duplicateCheckinWindowMinutes !== null
    ? branch.duplicateCheckinWindowMinutes
    : (parseInt(process.env.DUPLICATE_CHECKIN_WINDOW_MINUTES, 10) || 5);
  const windowStart = new Date(Date.now() - windowMinutes * 60 * 1000);

  const recentLog = await AttendanceLog.findOne({
    where: {
      userId: subscription.userId,
      branchId,
      checkInAt: { [Op.gte]: windowStart },
    },
    order: [['checkInAt', 'DESC']],
  });

  if (recentLog) {
    const timeStr = new Date(recentLog.checkInAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const err = createError(`Member already checked in at ${timeStr}`, 409);
    err.code = 'ALREADY_CHECKED_IN';
    err.data = {
      log: recentLog,
      user: user ? user.toJSON() : null,
      plan: plan ? plan.toJSON() : null,
      branchName: branch.branchName || branch.name || 'Branch',
    };
    throw err;
  }

  await _validateSubscription(tenantDb.models, subscription);

  // Ensure subscription belongs to this branch (or is gym-wide / belongs to same gym)
  if (!(await subscriptionCoversBranch(tenantDb.models, subscription, branch))) {
    throw createError('QR code is not valid for this branch', 403);
  }

  const log = await AttendanceLog.create({
    branchId,
    userId:                subscription.userId,
    memberSubscriptionId:  subscription.id,
    attendanceType:        'CHECK_IN',
    checkInAt:             new Date(),
    entryMethod:           'QR_SCAN',
    deviceId:              deviceId || null,
  });

  return {
    ...log.toJSON(),
    user: user ? user.toJSON() : null,
    plan: plan ? plan.toJSON() : null,
    branchName: branch.branchName || branch.name || 'Branch',
    remainingVisits: subscription.remainingVisits,
  };
};

// ── POST /attendance/manual ───────────────────────────────────────────────────
const manual = async (tenantDb, staffUserId, { userId, branchId, subscriptionId, notes }) => {
  const { MemberSubscription, AttendanceLog, Branch } = tenantDb.models;

  const branch = await Branch.findOne({ where: { id: branchId, status: 'ACTIVE' } });
  if (!branch) throw createError('Branch not found or inactive', 404);

  const { assertBranchCheckinAllowed } = require('./branch-billing-lock.service');
  assertBranchCheckinAllowed(branch);

  const subscription = await MemberSubscription.findOne({
    where: { id: subscriptionId, userId, branchId },
  });
  await _validateSubscription(tenantDb.models, subscription);

  const log = await AttendanceLog.create({
    branchId,
    userId,
    memberSubscriptionId: subscriptionId,
    attendanceType:       'CHECK_IN',
    checkInAt:            new Date(),
    entryMethod:          'MANUAL',
    notes:                notes || null,
  });

  return log;
};

// NEW-50: one branch filter for the read endpoints. `branchId` is a single branch the
// controller already checked; `branchIds` is the caller's permitted set, or null for
// owner/org-wide ("do not filter").
const applyBranchScope = (where, branchId, branchIds) => {
  if (branchId) where.branchId = branchId;
  else if (Array.isArray(branchIds)) where.branchId = { [Op.in]: branchIds };
};

// ── GET /attendance ────────────────────────────────────────────────────────────
const list = async (tenantDb, { branchId, branchIds, date, userId, page, limit, offset, piiBranchIds, genderWhere = {} }) => {
  const { AttendanceLog } = tenantDb.models;
  const where = {};
  Object.assign(where, genderWhere);

  if (branchId) where.branchId = branchId;
  else if (Array.isArray(branchIds)) where.branchId = { [Op.in]: branchIds };
  if (userId)   where.userId   = userId;

  if (date) Object.assign(where, await branchDateWhere(tenantDb, { branchId, branchIds, from: date, to: date }));

  const { count, rows } = await AttendanceLog.findAndCountAll({
    where,
    order:  [['checkInAt', 'DESC']],
    limit,
    offset,
  });

  return { logs: await _withDetails(tenantDb, rows, piiBranchIds), pagination: buildPagination(count, page, limit) };
};

// ── POST /attendance/device-notify — biometric device push ────────────────────
/**
 * Accepts ZKTeco/biometric device pushes (no JWT — secured by API key).
 * Payload: { deviceId, userId, eventTime, branchId }
 */
const deviceNotify = async (tenantDb, { deviceId, userId, eventTime, branchId }) => {
  const { AttendanceLog, Branch, MemberSubscription } = tenantDb.models;

  const branch = await Branch.findByPk(branchId);
  if (!branch) throw createError('Branch not found', 404);

  const { assertBranchCheckinAllowed } = require('./branch-billing-lock.service');
  assertBranchCheckinAllowed(branch);

  // Find the user's active subscription for this branch
  const subscription = await MemberSubscription.findOne({
    where: { userId, branchId, status: SubscriptionStatus.ACTIVE, activatedAt: { [Op.ne]: null } },
    order: [['subscribedAt', 'DESC']],
  });
  // Device events are best-effort — don't throw if no active subscription found
  const memberSubscriptionId = subscription ? subscription.id : null;

  const log = await AttendanceLog.create({
    branchId,
    userId,
    memberSubscriptionId,
    attendanceType: 'CHECK_IN',
    checkInAt:      eventTime ? new Date(eventTime) : new Date(),
    entryMethod:    'DEVICE',
    deviceId:       deviceId || null,
  });

  return log;
};

// ── Access device scan (ZKTeco Push, spec docs/ZKTECO_PUSH_DEVICE_SYNC.md §7.3) ──
/**
 * A scan the device already let through (it opened the door): recorded, never refused for the
 * subscription (the person is inside). Same rules as the QR scan where they still apply:
 *   - the branch billing lock (assertBranchCheckinAllowed) refuses past the members' grace (403);
 *   - a second check-in inside the branch's duplicate window is not recorded (`duplicate: true`);
 *   - a visit is counted on a visit-limited subscription (never below 0).
 * direction 'out' closes the member's open check-in at this branch (or records a CHECK_OUT).
 * → { log, duplicate }
 */
const deviceScan = async (tenantDb, { deviceId, userId, branchId, eventTime, direction = 'in' }) => {
  const { AttendanceLog, Branch, MemberSubscription } = tenantDb.models;
  const branch = await Branch.findByPk(branchId);
  if (!branch) throw createError('Branch not found', 404);
  const { assertBranchCheckinAllowed } = require('./branch-billing-lock.service');
  assertBranchCheckinAllowed(branch);
  const at = eventTime ? new Date(eventTime) : new Date();

  if (direction === 'out') {
    const open = await AttendanceLog.findOne({
      where: { userId, branchId, attendanceType: 'CHECK_IN', checkOutAt: null, checkInAt: { [Op.lte]: at, [Op.gte]: new Date(at.getTime() - 24 * 3600000) } },
      order: [['checkInAt', 'DESC']],
    });
    if (open) {
      await open.update({ checkOutAt: at, attendanceType: 'CHECK_OUT' });
      return { log: open, duplicate: false };
    }
    const log = await AttendanceLog.create({
      branchId, userId, attendanceType: 'CHECK_OUT', checkInAt: at, checkOutAt: at, entryMethod: 'DEVICE', deviceId: deviceId || null,
    });
    return { log, duplicate: false };
  }

  const windowMinutes = branch.duplicateCheckinWindowMinutes !== undefined && branch.duplicateCheckinWindowMinutes !== null
    ? branch.duplicateCheckinWindowMinutes
    : (parseInt(process.env.DUPLICATE_CHECKIN_WINDOW_MINUTES, 10) || 5);
  const recent = await AttendanceLog.findOne({
    where: { userId, branchId, checkInAt: { [Op.gte]: new Date(at.getTime() - windowMinutes * 60000), [Op.lte]: new Date(at.getTime() + windowMinutes * 60000) } },
    order: [['checkInAt', 'DESC']],
  });
  if (recent) return { log: recent, duplicate: true };

  const candidates = await MemberSubscription.findAll({
    where: { userId, status: SubscriptionStatus.ACTIVE, activatedAt: { [Op.ne]: null } },
    order: [['endDate', 'DESC']],
  });
  let subscription = null;
  // A door counts visits of the subscription bound to ITS branch only (DEVICE-SYNC-BRANCH-SCOPE), not of the
  // same organization's other branches, as the QR scan still does.
  for (const sub of candidates) {
    if (require('./devices/sync-rules').coversDeviceBranch(sub, branch.id)) { subscription = sub; break; }
  }
  let visitsLeft = null;
  if (subscription && subscription.remainingVisits !== null && subscription.remainingVisits > 0) {
    await subscription.decrement('remainingVisits', { by: 1 });
    visitsLeft = subscription.remainingVisits - 1;
  }
  const log = await AttendanceLog.create({
    branchId,
    userId,
    memberSubscriptionId: subscription ? subscription.id : null,
    attendanceType: 'CHECK_IN',
    checkInAt: at,
    entryMethod: 'DEVICE',
    deviceId: deviceId || null,
  });
  return { log, duplicate: false, visitsLeft };
};

// ── GET /attendance/today ─────────────────────────────────────────────────────
const today = async (tenantDb, { branchId, branchIds, page, limit, offset, piiBranchIds, genderWhere = {}, now = new Date() }) => {
  const { AttendanceLog } = tenantDb.models;
  const where = await branchDateWhere(tenantDb, { branchId, branchIds, now });
  Object.assign(where, genderWhere);

  const { count, rows } = await AttendanceLog.findAndCountAll({
    where,
    order: [['checkInAt', 'DESC']],
    limit,
    offset,
  });

  return { logs: await _withDetails(tenantDb, rows, piiBranchIds), pagination: buildPagination(count, page, limit) };
};

// ── GET /attendance/range ─────────────────────────────────────────────────────
const range = async (tenantDb, { from, to, branchId, branchIds, userId, page, limit, offset, piiBranchIds, genderWhere = {} }) => {
  const { AttendanceLog } = tenantDb.models;

  if (!from || !to) throw createError('from and to query params are required', 400);

  const where = await branchDateWhere(tenantDb, { branchId, branchIds, from, to });
  Object.assign(where, genderWhere);
  if (userId)   where.userId   = userId;

  const { count, rows } = await AttendanceLog.findAndCountAll({
    where,
    order: [['checkInAt', 'DESC']],
    limit,
    offset,
  });

  return { logs: await _withDetails(tenantDb, rows, piiBranchIds), pagination: buildPagination(count, page, limit) };
};

const memberHistory = async (tenantDb, userId, { branchId, branchIds, page, limit, offset, piiBranchIds, genderWhere = {} }) => {
  const { AttendanceLog } = tenantDb.models;

  const where = { userId };
  applyBranchScope(where, branchId, branchIds);
  Object.assign(where, genderWhere);

  const { count, rows } = await AttendanceLog.findAndCountAll({
    where,
    order: [['checkInAt', 'DESC']],
    limit,
    offset,
  });

  return { logs: await _withDetails(tenantDb, rows, piiBranchIds), pagination: buildPagination(count, page, limit) };
};

// ── GET /attendance/report/:period ─────────────────────────────────────────────
/**
 * Aggregate attendance report grouped by period.
 * period: 'daily' | 'weekly' | 'monthly' | 'yearly'
 */
const aggregateReport = async (tenantDb, period, { branchId, branchIds, year, month, genderWhere = {} }) => {
  const { AttendanceLog, sequelize } = tenantDb;
  const seq = tenantDb.sequelize;
  const models = tenantDb.models;

  const now = new Date();
  const y = parseInt(year) || now.getFullYear();
  let fromDate, toDate, groupExpr, groupAlias;

  switch (period) {
    case 'daily':
      fromDate = new Date(y, (parseInt(month) || now.getMonth() + 1) - 1, 1);
      toDate   = new Date(y, (parseInt(month) || now.getMonth() + 1), 0, 23, 59, 59);
      groupExpr  = seq.fn('DATE', seq.col('check_in_at'));
      groupAlias = 'day';
      break;
    case 'weekly':
      fromDate = new Date(y, 0, 1);
      toDate   = new Date(y, 11, 31, 23, 59, 59);
      groupExpr  = seq.fn('WEEK', seq.col('check_in_at'), 1);
      groupAlias = 'week';
      break;
    case 'monthly':
      fromDate = new Date(y, 0, 1);
      toDate   = new Date(y, 11, 31, 23, 59, 59);
      groupExpr  = seq.fn('MONTH', seq.col('check_in_at'));
      groupAlias = 'month';
      break;
    case 'yearly':
      fromDate = new Date(y - 2, 0, 1);
      toDate   = new Date(y, 11, 31, 23, 59, 59);
      groupExpr  = seq.fn('YEAR', seq.col('check_in_at'));
      groupAlias = 'year';
      break;
    default:
      throw createError('Invalid period. Use: daily, weekly, monthly, yearly', 400);
  }

  const where = { checkInAt: { [Op.between]: [fromDate, toDate] } };
  applyBranchScope(where, branchId, branchIds);
  Object.assign(where, genderWhere);

  const rows = await models.AttendanceLog.findAll({
    attributes: [
      [groupExpr, groupAlias],
      [seq.fn('COUNT', seq.col('id')), 'checkIns'],
    ],
    where,
    group: [groupExpr],
    order: [[groupExpr, 'ASC']],
    raw: true,
  });

  return { period, rows };
};

// ── PATCH /attendance/:id/check-out ──────────────────────────────────────────
const checkOut = async (tenantDb, logId) => {
  const { AttendanceLog } = tenantDb.models;

  const log = await AttendanceLog.findByPk(logId);
  if (!log) throw createError('Attendance log not found', 404);
  if (log.checkOutAt) throw createError('Already checked out', 409);

  await log.update({ checkOutAt: new Date(), attendanceType: 'CHECK_OUT' });
  return log;
};

module.exports = { isCheckinValid, subscriptionCoversBranch, qrScan, manual, list, deviceNotify, deviceScan, today, range, memberHistory, aggregateReport, checkOut, branchesById };

