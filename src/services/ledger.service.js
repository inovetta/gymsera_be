/**
 * Ledger service — the financial reconciliation layer over `payments`.
 *
 * Deliberately holds no copy of "what was collected." A collection *is* a row in
 * `payments`; this service reads that table filtered by branch + business date and
 * layers two things on top that genuinely have no other home:
 *
 *   - LedgerDay        the OPEN/CLOSED state of one branch's one business date
 *   - LedgerAdjustment append-only reconciliation entries against a LedgerDay
 *
 * Weekly and monthly views are the identical query over a wider date range —
 * there is no separate weekly/monthly table to drift out of sync with reality.
 *
 * Business dates are computed once, at payment-creation time, from the branch's
 * own IANA timezone (see computeBusinessDate) — every read here just filters on
 * that stamped column. Nothing in this file recomputes a timezone conversion.
 */
const { DEFAULT_CURRENCY } = require('../utils/currency.utils');
const { Op, fn, col, literal } = require('sequelize');
const { createError, buildPagination } = require('../utils/response.utils');
const { PaymentStatus } = require('../constants/payment-status');
const { toMinorUnits, fromMinorUnits, toMajorUnitsNumber, sumMinor } = require('../utils/money.utils');
const auditService = require('./audit.service');

// Statuses that represent money genuinely in play for the day — everything a
// reconciler needs to see. FAILED/REFUNDED payments are excluded from every
// ledger total; they never represented a real collection.
const TERMINAL_PAYMENT_STATUSES = [PaymentStatus.COMPLETED, PaymentStatus.FAILED, PaymentStatus.CANCELLED, PaymentStatus.REFUNDED, PaymentStatus.EXPIRED];
const collectedLedgerWhere = {
  [Op.or]: [
    { status: PaymentStatus.COMPLETED },
    { status: { [Op.notIn]: TERMINAL_PAYMENT_STATUSES }, collectedAt: { [Op.ne]: null } },
  ],
};
// Physically collected — cash in hand or a transfer confirmed, whether or not the
// tenant has given it final sign-off yet.
const isCollectedPayment = (payment) => Boolean(
  payment.collectedAt || payment.collectedBy || payment.staffCollectedBy
  || payment.status === PaymentStatus.STAFF_COLLECTED || payment.status === PaymentStatus.COMPLETED
);

/**
 * The branch-local calendar date for `date`, as 'YYYY-MM-DD'. Zero-dependency —
 * Node's built-in ICU support handles arbitrary IANA timezones correctly,
 * including the day-rollover a naive UTC date would get wrong.
 */
const computeBusinessDate = (date, timezone) => {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone || 'Asia/Karachi',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return fmt.format(date instanceof Date ? date : new Date(date));
};

/**
 * Single authority for determining the physical/collection timestamp of a payment.
 *
 * Precedence rule (Step 2.11):
 * 1. collectedAt / collected_at is always authoritative when present.
 * 2. If collectedAt is empty:
 *    - For CASH payments: the EARLIER of created_at and paid_at.
 *      (Verification happens after creation, so normal rows still use created_at;
 *      backdated/seeded rows where created_at is import time and paid_at is the real date use paid_at).
 *    - For NON-CASH payments (bank transfer / online / card): paid_at if set, otherwise created_at.
 *
 * Accepts either a Sequelize Payment model instance or a plain DB row object.
 */
const getPaymentCollectionTime = (payment) => {
  if (!payment) return new Date();

  const getVal = (camel, snake) => {
    if (typeof payment.getDataValue === 'function') {
      const v = payment.getDataValue(camel);
      if (v !== undefined && v !== null) return v;
    }
    if (payment[camel] !== undefined && payment[camel] !== null) return payment[camel];
    if (snake && payment[snake] !== undefined && payment[snake] !== null) return payment[snake];
    if (typeof payment.previous === 'function') {
      const p = payment.previous(camel);
      if (p !== undefined && p !== null) return p;
    }
    return null;
  };

  const collectedAt = getVal('collectedAt', 'collected_at');
  if (collectedAt) return collectedAt;

  const rawMethod = getVal('method', 'method');
  const method = typeof rawMethod === 'string' ? rawMethod.trim().toUpperCase() : '';
  const isCash = method === 'CASH';

  const createdAt = getVal('createdAt', 'created_at');
  const paidAt = getVal('paidAt', 'paid_at');

  if (isCash) {
    if (createdAt && paidAt) {
      const cTime = new Date(createdAt).getTime();
      const pTime = new Date(paidAt).getTime();
      if (!isNaN(cTime) && !isNaN(pTime)) {
        return cTime <= pTime ? createdAt : paidAt;
      }
    }
    return createdAt || paidAt || new Date();
  }

  return paidAt || createdAt || new Date();
};

/** Today's business date for a branch, resolving its timezone from the DB. */
const todayBusinessDate = async (tenantDb, branchId) => {
  const { Branch } = tenantDb.models;
  const branch = await Branch.findByPk(branchId, { attributes: ['id', 'timezone'] });
  if (!branch) throw createError('Branch not found', 404);
  return computeBusinessDate(new Date(), branch.timezone);
};

/**
 * The currency (ISO 4217) of a branch, from the DB (GLB-02). `tenantDb` is anything with `.models`.
 * Falls back to the default currency for a missing branch id, so a caller never writes a null currency.
 */
const branchCurrency = async (tenantDb, branchId, options = {}) => {
  if (!branchId) return DEFAULT_CURRENCY;
  const branch = await tenantDb.models.Branch.findByPk(branchId, {
    attributes: ['id', 'currency'],
    transaction: options.transaction,
  });
  return (branch && branch.currency) || DEFAULT_CURRENCY;
};

/**
 * Stamp the branch-local business date onto a payload about to become a Payment
 * row. Called from payment.service.js at every point a Payment is created —
 * never computed later, never recomputed on read.
 */
const stampBusinessDate = async (tenantDb, branchId, date = new Date(), options = {}) => {
  if (!branchId) return null;
  const { Branch } = tenantDb.models;
  const branch = await Branch.findByPk(branchId, {
    attributes: ['id', 'timezone'],
    transaction: options?.transaction,
  });
  return computeBusinessDate(date, branch ? branch.timezone : 'Asia/Karachi');
};

/**
 * The LedgerDay row for a branch + business date, creating it OPEN on first
 * touch. Safe under concurrent first-collections of the day: the unique
 * (branch_id, business_date) index makes a losing second INSERT a duplicate-key
 * error, which is caught and re-read as the winner's row.
 */
const getOrCreateLedgerDay = async (tenantDb, branchId, businessDate) => {
  const { LedgerDay } = tenantDb.models;
  const existing = await LedgerDay.findOne({ where: { branchId, businessDate } });
  if (existing) return existing;

  try {
    return await LedgerDay.create({ branchId, businessDate, status: 'OPEN', openedAt: new Date() });
  } catch (err) {
    const retry = await LedgerDay.findOne({ where: { branchId, businessDate } });
    if (retry) return retry;
    throw err;
  }
};

/** Sum + group payments for a branch over a business-date range in one query. */
const paymentEntryCapabilities = (payment, subscriptionStatus, permissions = {}) => {
  const collected = !!(payment.status === PaymentStatus.STAFF_COLLECTED || payment.collectedBy || payment.staffCollectedBy || payment.collectedAt);
  const uncollected = payment.status === PaymentStatus.PENDING && !collected;
  const terminal = [PaymentStatus.COMPLETED, PaymentStatus.FAILED, PaymentStatus.CANCELLED, PaymentStatus.REFUNDED, PaymentStatus.EXPIRED].includes(payment.status);
  const cancelled = ['CANCELLED', 'REJECTED', 'FAILED'].includes(String(subscriptionStatus || '').toUpperCase());
  return {
    canRecordCollection: uncollected && !cancelled && permissions.record !== false,
    canVerify: collected && !terminal && permissions.verify !== false,
    canReject: collected && !terminal && permissions.verify !== false,
  };
};

const _paymentTotals = async (tenantDb, branchId, fromDate, toDate, { includePii = false, permissions = {}, genderScope = 'BOTH' } = {}) => {
  const { Payment } = tenantDb.models;
  const where = {
    branchId,
    businessDate: { [Op.between]: [fromDate, toDate] },
    ...collectedLedgerWhere,
  };

  let rows = await Payment.findAll({
    where,
    attributes: ['id', 'userId', 'paymentFor', 'referenceEntityId', 'amount', 'method', 'status', 'businessDate', 'staffCollectedBy', 'collectedBy', 'createdBy', 'createdByRole', 'paidAt', 'collectedAt', 'verifiedAt', 'verifiedBy', 'source', 'provider', 'providerReference', 'providerStatus', 'shift'],
    order: [['createdAt', 'DESC']],
  });
  if (genderScope !== 'BOTH') {
    const visible = await require('./member-gender-scope.service').visibleMemberIdsForBranch(tenantDb, branchId, genderScope);
    rows = rows.filter((payment) => visible.has(payment.userId));
  }

  const expectedMinor = sumMinor(rows.map((p) => p.amount));
  const collectedMinor = expectedMinor;
  const verifiedMinor = sumMinor(rows.filter((p) => p.status === PaymentStatus.COMPLETED).map((p) => p.amount));
  const awaitingMinor = sumMinor(rows.filter((p) => p.status !== PaymentStatus.COMPLETED).map((p) => p.amount));

  const byMethodMinor = {};
  for (const p of rows) {
    const amtMinor = toMinorUnits(p.amount);
    byMethodMinor[p.method] = (byMethodMinor[p.method] || 0) + amtMinor;
  }

  const byCollectorMinor = {};
  for (const p of rows) {
    const isCollected = isCollectedPayment(p);
    const isCash = p.method === 'CASH';
    const collectorId = p.collectedBy || p.staffCollectedBy || p.createdBy || 'unknown';

    if (!byCollectorMinor[collectorId]) {
      byCollectorMinor[collectorId] = {
        collectorId,
        totalMinor: 0,
        count: 0,
        cashCollectedMinor: 0,
        cashExpectedMinor: 0,
        shifts: {},
      };
    }

    const rec = byCollectorMinor[collectorId];
    const amtMinor = toMinorUnits(p.amount);
    const shiftName = p.shift || 'DEFAULT';

    if (!rec.shifts[shiftName]) {
      rec.shifts[shiftName] = {
        shift: shiftName,
        totalMinor: 0,
        cashCollectedMinor: 0,
        cashExpectedMinor: 0,
        count: 0,
      };
    }
    const shiftRec = rec.shifts[shiftName];

    if (isCash) {
      rec.cashExpectedMinor += amtMinor;
      shiftRec.cashExpectedMinor += amtMinor;
    }

    if (isCollected) {
      rec.totalMinor += amtMinor;
      rec.count += 1;
      shiftRec.totalMinor += amtMinor;
      shiftRec.count += 1;

      if (isCash) {
        rec.cashCollectedMinor += amtMinor;
        shiftRec.cashCollectedMinor += amtMinor;
      }
    }
  }

  // Names for the collector-wise breakdown — platform users, cross-DB, so a
  // second cheap lookup rather than a join.
  const collectorIds = Object.keys(byCollectorMinor).filter((id) => id !== 'unknown');
  const verifierIds = rows.map((p) => p.verifiedBy).filter(Boolean);
  const userIds = [...new Set([...collectorIds, ...verifierIds])];
  const memberIds = [...new Set(rows.map((p) => p.userId).filter(Boolean))];
  const userNames = new Map();
  if (userIds.length > 0 || memberIds.length > 0) {
    try {
    const { User } = require('../models/platform');
      const users = await User.findAll({ where: { id: [...new Set([...userIds, ...memberIds])] }, attributes: includePii ? ['id', 'fullName', 'email', 'phone'] : ['id', 'fullName'] });
      for (const u of users) {
        if (byCollectorMinor[u.id]) byCollectorMinor[u.id].collectorName = u.fullName;
        userNames.set(u.id, u);
      }
    } catch (_) { /* names are a display nicety, never worth failing the ledger over */ }
  }

  const subscriptions = tenantDb.models.MemberSubscription?.findAll ? await tenantDb.models.MemberSubscription.findAll({
    where: { id: [...new Set(rows.filter((p) => p.paymentFor === 'MEMBERSHIP').map((p) => p.referenceEntityId).filter(Boolean))] },
    attributes: ['id', 'status'],
    raw: true,
  }) : [];
  const subscriptionStatus = new Map(subscriptions.map((s) => [s.id, s.status]));

  return {
    payments: rows.map((p) => {
      const member = userNames.get(p.userId) || {};
      const entry = { ...(typeof p.toJSON === 'function' ? p.toJSON() : p), status: p.status === PaymentStatus.COMPLETED ? 'VERIFIED' : 'COLLECTED_AWAITING_VERIFICATION', paymentStatus: p.status, memberName: member.fullName || 'Member', collectedBy: p.collectedBy || p.staffCollectedBy || p.createdBy || null, collectedByName: userNames.get(p.collectedBy || p.staffCollectedBy || p.createdBy)?.fullName || null, verifiedByName: userNames.get(p.verifiedBy)?.fullName || null, ...paymentEntryCapabilities(p, subscriptionStatus.get(p.referenceEntityId), permissions) };
      if (includePii) { entry.email = member.email || null; entry.phone = member.phone || null; }
      return entry;
    }),
    totals: {
      expected: toMajorUnitsNumber(expectedMinor),
      collected: toMajorUnitsNumber(collectedMinor),
      verified: toMajorUnitsNumber(verifiedMinor),
      pending: toMajorUnitsNumber(awaitingMinor),
      variance: toMajorUnitsNumber(awaitingMinor),
      awaitingVerification: { count: rows.filter((p) => p.status !== PaymentStatus.COMPLETED).length, amount: toMajorUnitsNumber(awaitingMinor) },
      verifiedBucket: { count: rows.filter((p) => p.status === PaymentStatus.COMPLETED).length, amount: toMajorUnitsNumber(verifiedMinor) },
      totalBucket: { count: rows.length, amount: toMajorUnitsNumber(expectedMinor) },
      total: toMajorUnitsNumber(expectedMinor),
    },
    byMethod: Object.fromEntries(Object.entries(byMethodMinor).map(([k, v]) => [k, toMajorUnitsNumber(v)])),
    byCollector: Object.values(byCollectorMinor).map((c) => ({
      collectorId: c.collectorId,
      ...(c.collectorName ? { collectorName: c.collectorName } : {}),
      total: toMajorUnitsNumber(c.totalMinor),
      cashCollected: toMajorUnitsNumber(c.cashCollectedMinor),
      cashExpected: toMajorUnitsNumber(c.cashExpectedMinor),
      count: c.count,
      shifts: Object.fromEntries(
        Object.entries(c.shifts).map(([k, s]) => [
          k,
          {
            shift: s.shift,
            total: toMajorUnitsNumber(s.totalMinor),
            cashCollected: toMajorUnitsNumber(s.cashCollectedMinor),
            cashExpected: toMajorUnitsNumber(s.cashExpectedMinor),
            count: s.count,
          },
        ])
      ),
    })),
  };
};

const round2 = (n) => toMajorUnitsNumber(toMinorUnits(n));

/**
 * Today's Ledger for a branch: the day's collections, its OPEN/CLOSED state, and
 * any reconciliation adjustments already logged against it.
 */
const getTodayLedger = async (tenantDb, branchId, options = {}) => {
  const businessDate = await todayBusinessDate(tenantDb, branchId);
  return getDayLedger(tenantDb, branchId, businessDate, options);
};

/** The full ledger view for one specific business date — today or a past/missed one. */
const getDayLedger = async (tenantDb, branchId, businessDate, options = {}) => {
  const { LedgerAdjustment } = tenantDb.models;
  const ledgerDay = await getOrCreateLedgerDay(tenantDb, branchId, businessDate);
  const { payments, totals, byMethod, byCollector } = await _paymentTotals(tenantDb, branchId, businessDate, businessDate, options);
  const adjustments = await LedgerAdjustment.findAll({
    where: { ledgerDayId: ledgerDay.id },
    order: [['createdAt', 'ASC']],
  });

  let closedCollectors = null;
  if (ledgerDay.status === 'CLOSED' && ledgerDay.closedCollectorsJson) {
    try {
      closedCollectors = typeof ledgerDay.closedCollectorsJson === 'string'
        ? JSON.parse(ledgerDay.closedCollectorsJson)
        : ledgerDay.closedCollectorsJson;
    } catch (_) {
      closedCollectors = null;
    }
  }

  return {
    ledgerDay,
    businessDate,
    isMissed: ledgerDay.status === 'OPEN' && businessDate < (await todayBusinessDate(tenantDb, branchId)),
    payments,
    totals,
    byMethod,
    byCollector: closedCollectors || byCollector,
    closedCollectors,
    adjustments,
  };
};

/**
 * Every OPEN day for a branch older than today — the reconciliation queue.
 * Never disappears on its own; only an explicit close removes a day from here.
 */
const listOpenDays = async (tenantDb, branchId, options = {}) => {
  const { LedgerDay } = tenantDb.models;
  const today = await todayBusinessDate(tenantDb, branchId);
  const days = await LedgerDay.findAll({
    where: { branchId, status: 'OPEN', businessDate: { [Op.lt]: today } },
    order: [['businessDate', 'ASC']],
  });
  if (options.genderScope && options.genderScope !== 'BOTH') {
    const { Payment } = tenantDb.models;
    const visible = await require('./member-gender-scope.service').visibleMemberIdsForBranch(tenantDb, branchId, options.genderScope);
    const kept = [];
    for (const day of days) {
      const payments = await Payment.findAll({ where: { branchId, businessDate: day.businessDate, ...collectedLedgerWhere }, attributes: ['userId'] });
      if (payments.some((payment) => visible.has(payment.userId))) kept.push(day);
    }
    return kept;
  }
  return days;
};

/**
 * Weekly or monthly ledger: identical shape to the daily one, aggregated over a
 * wider range and broken down per business date. Nothing here is stored —
 * re-derived from `payments` on every call.
 */
const getRangeLedger = async (tenantDb, branchId, fromDate, toDate, options = {}) => {
  const { Payment } = tenantDb.models;
  const { totals, byMethod, byCollector } = await _paymentTotals(tenantDb, branchId, fromDate, toDate, options);

  let perDay = await Payment.findAll({
    where: {
      branchId,
      businessDate: { [Op.between]: [fromDate, toDate] },
      ...collectedLedgerWhere,
    },
    attributes: ['businessDate', 'amount', 'status', 'userId'],
    order: [['businessDate', 'ASC']],
    raw: true,
  });
  if (options.genderScope && options.genderScope !== 'BOTH') {
    const visible = await require('./member-gender-scope.service').visibleMemberIdsForBranch(tenantDb, branchId, options.genderScope);
    perDay = perDay.filter((row) => visible.has(row.userId));
  }
  const perDayMap = new Map();
  for (const row of perDay) {
    const day = perDayMap.get(row.businessDate) || { businessDate: row.businessDate, collected: 0, verified: 0, expected: 0 };
    day.expected += Number(row.amount || 0);
    day.collected += Number(row.amount || 0);
    if (row.status === PaymentStatus.COMPLETED) day.verified += Number(row.amount || 0);
    perDayMap.set(row.businessDate, day);
  }
  perDay = [...perDayMap.values()];

  const { LedgerDay } = tenantDb.models;
  const days = await LedgerDay.findAll({
    where: { branchId, businessDate: { [Op.between]: [fromDate, toDate] } },
    attributes: ['businessDate', 'status'],
    raw: true,
  });
  const statusByDate = Object.fromEntries(days.map((d) => [d.businessDate, d.status]));

  return {
    fromDate,
    toDate,
    totals,
    byMethod,
    byCollector,
    perDay: perDay.map((d) => ({
      businessDate: d.businessDate,
      status: statusByDate[d.businessDate] || 'OPEN',
      expected: round2(parseFloat(d.expected || 0)),
      collected: round2(parseFloat(d.collected || 0)),
      verified: round2(parseFloat(d.verified || 0)),
    })),
  };
};

/** Paged ledger entries for table views. Uncollected submissions never appear. */
const getLedgerEntries = async (tenantDb, branchId, fromDate, toDate, { page = 1, limit = 50, offset = 0, includePii = false, permissions = {}, genderScope = 'BOTH' } = {}) => {
  const { Payment } = tenantDb.models;
  const query = await Payment.findAndCountAll({
    where: { branchId, businessDate: { [Op.between]: [fromDate, toDate] }, ...collectedLedgerWhere },
    order: [['businessDate', 'DESC'], ['createdAt', 'DESC']],
  });
  let rows = query.rows;
  let count = query.count;
  if (genderScope !== 'BOTH') {
    const visible = await require('./member-gender-scope.service').visibleMemberIdsForBranch(tenantDb, branchId, genderScope);
    rows = rows.filter((row) => visible.has(row.userId));
    count = rows.length;
    rows = rows.slice(offset, offset + limit);
  }
  const { enrichAuditDetails } = require('../utils/audit.utils');
  const entries = await enrichAuditDetails(tenantDb, rows);
  const subscriptions = tenantDb.models.MemberSubscription?.findAll ? await tenantDb.models.MemberSubscription.findAll({
    where: { id: [...new Set(rows.filter((p) => p.paymentFor === 'MEMBERSHIP').map((p) => p.referenceEntityId).filter(Boolean))] },
    attributes: ['id', 'status'],
    raw: true,
  }) : [];
  const subscriptionStatus = new Map(subscriptions.map((s) => [s.id, s.status]));
  const { User } = require('../models/platform');
  const ids = [...new Set(rows.flatMap((p) => [p.userId, p.collectedBy, p.staffCollectedBy, p.verifiedBy]).filter(Boolean))];
  const people = ids.length ? await User.findAll({ where: { id: ids }, attributes: includePii ? ['id', 'fullName', 'email', 'phone'] : ['id', 'fullName'], raw: true }) : [];
  const peopleById = new Map(people.map((p) => [p.id, p]));
  return {
    entries: entries.map((entry) => ({
      ...(typeof entry.toJSON === 'function' ? entry.toJSON() : entry),
      status: entry.status === PaymentStatus.COMPLETED ? 'VERIFIED' : 'COLLECTED_AWAITING_VERIFICATION',
      paymentStatus: entry.status,
      memberName: peopleById.get(entry.userId)?.fullName || 'Member',
      collectedByName: peopleById.get(entry.collectedBy || entry.staffCollectedBy)?.fullName || null,
      verifiedByName: peopleById.get(entry.verifiedBy)?.fullName || null,
      ...paymentEntryCapabilities(entry, subscriptionStatus.get(entry.referenceEntityId), permissions),
      ...(includePii ? { email: peopleById.get(entry.userId)?.email || null, phone: peopleById.get(entry.userId)?.phone || null } : {}),
    })),
    pagination: buildPagination(count, page, limit),
    fromDate,
    toDate,
    branchId,
  };
};

/** Monday-start week containing `businessDate` (YYYY-MM-DD), as [from, to]. */
const weekRange = (businessDate) => {
  const d = new Date(`${businessDate}T00:00:00Z`);
  const day = d.getUTCDay(); // 0=Sun..6=Sat
  const diffToMonday = day === 0 ? 6 : day - 1;
  const monday = new Date(d);
  monday.setUTCDate(d.getUTCDate() - diffToMonday);
  const sunday = new Date(monday);
  sunday.setUTCDate(monday.getUTCDate() + 6);
  const iso = (x) => x.toISOString().split('T')[0];
  return [iso(monday), iso(sunday)];
};

/** Calendar month containing `businessDate`, as [from, to]. */
const monthRange = (businessDate) => {
  const [y, m] = businessDate.split('-').map(Number);
  const from = `${y}-${String(m).padStart(2, '0')}-01`;
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const to = `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
  return [from, to];
};

/**
 * Log a reconciliation adjustment against a ledger day. Never edits a payment or
 * the ledger day's own totals directly — the day's live totals always include
 * whatever's in ledger_adjustments as an addend, computed at read time.
 */
const addAdjustment = async (ctx, { ledgerDayId, type, relatedPaymentId, amount, reason }) => {
  if (!reason || !reason.trim()) throw createError('A reason is required for a ledger adjustment', 422);
  const { LedgerDay, LedgerAdjustment } = ctx.tenantDb.models;

  const ledgerDay = await LedgerDay.findByPk(ledgerDayId);
  if (!ledgerDay) throw createError('Ledger day not found', 404);
  if (ledgerDay.status === 'CLOSED') {
    const err = createError(
      `Ledger day ${ledgerDay.businessDate} is closed. Late adjustments must be posted against an open business day referencing the closed day.`,
      409
    );
    err.code = 'ledger_day_closed';
    throw err;
  }
  // The permission check upstream resolved grants against ctx.branchId (a
  // client-supplied value) — cross-check it actually matches this day's real
  // branch, the same "never trust the client's branch claim" rule payments and
  // expenses already enforce.
  if (ctx.branchId && ledgerDay.branchId !== ctx.branchId) {
    throw createError('That ledger day does not belong to this branch', 403);
  }

  const adjustment = await LedgerAdjustment.create({
    ledgerDayId,
    type,
    relatedPaymentId: relatedPaymentId || null,
    amount: amount != null ? amount : null,
    reason: reason.trim(),
    createdBy: ctx.userId,
  });

  await auditService.record(ctx, {
    action: 'ledger.adjustment.create',
    branchId: ledgerDay.branchId,
    targetType: 'ledger_day',
    targetId: ledgerDay.id,
    after: auditService.snapshot(adjustment),
  });

  return adjustment;
};

/**
 * Close a business day. Race-safe: the conditional UPDATE only succeeds if the
 * day is still OPEN, exactly the pattern approval.service.js#decide already uses
 * for approval_requests — two people racing to close the same day, only one
 * wins, the other gets a clean 409 instead of a double-closed or corrupted row.
 *
 * Idempotent: closing an already closed day returns the existing closed day.
 * Immutable afterward: nothing in this codebase updates a CLOSED LedgerDay.
 */
const closeDay = async (ctx, { ledgerDayId }) => {
  const { LedgerDay, Payment } = ctx.tenantDb.models;
  const ledgerDay = await LedgerDay.findByPk(ledgerDayId);
  if (!ledgerDay) throw createError('Ledger day not found', 404);
  if (ledgerDay.status === 'CLOSED') {
    const err = createError('This day is already closed', 409);
    err.code = 'ledger_day_closed';
    throw err;
  }

  const awaiting = await unverifiedPaymentBlock(ctx.tenantDb, ledgerDay.branchId, ledgerDay.businessDate);
  if (awaiting.length) {
    const err = createError('Unverified payments block closing this day', 409, 'unverified_payments_block_close');
    err.code = 'unverified_payments_block_close';
    err.details = {
      count: awaiting.length,
      totalAmount: toMajorUnitsNumber(sumMinor(awaiting.map((p) => p.amount))),
      paymentIds: awaiting.map((p) => p.id),
    };
    throw err;
  }

  const { totals, byCollector } = await _paymentTotals(ctx.tenantDb, ledgerDay.branchId, ledgerDay.businessDate, ledgerDay.businessDate);

  const [affected] = await LedgerDay.update(
    {
      status: 'CLOSED',
      closedBy: ctx.userId,
      closedAt: new Date(),
      closedExpectedTotal: totals.expected,
      closedVerifiedTotal: totals.verified,
      closedCollectorsJson: JSON.stringify(byCollector),
    },
    { where: { id: ledgerDayId, status: 'OPEN' } }
  );
  if (affected === 0) {
    const err = createError('This day was just closed by someone else', 409);
    err.code = 'ledger_day_closed';
    throw err;
  }

  await ledgerDay.reload();

  await auditService.record(ctx, {
    action: 'ledger.close',
    branchId: ledgerDay.branchId,
    targetType: 'ledger_day',
    targetId: ledgerDay.id,
    after: { businessDate: ledgerDay.businessDate, ...totals, collectors: byCollector },
  });

  try {
    const { emitToBranch } = require('../socket');
    emitToBranch(ctx.organizationId, ledgerDay.branchId, 'ledger_updated', {
      branchId: ledgerDay.branchId,
      businessDate: ledgerDay.businessDate,
      status: 'CLOSED',
    });
  } catch (_) { /* socket layer optional at call sites without an io instance */ }

  return ledgerDay;
};

/** Same close guard used when a close request is submitted and when it executes. */
const unverifiedPaymentBlock = async (tenantDb, branchId, businessDate) => {
  const { Payment } = tenantDb.models;
  if (!Payment) return [];
  return Payment.findAll({
    where: { branchId, businessDate, status: { [Op.notIn]: TERMINAL_PAYMENT_STATUSES }, collectedAt: { [Op.ne]: null } },
    attributes: ['id', 'amount'], raw: true,
  });
};

/**
 * Combine several branches' ledger results (each already shaped by
 * getTodayLedger/getDayLedger/getRangeLedger) into one gym-wide view — the
 * host's "all collections" read. Each input branch result gets `branchId` +
 * `branchName` attached by the caller before it reaches here.
 */
const mergeBranchLedgers = (perBranch, extra = {}) => {
  // NEW-63: every amount is added in integer minor units and converted back once, so the result is the exact
  // decimal sum (PAY-02). Adding the JS floats first drifted (0.1 + 0.2 + 0.3 = 0.6000000000000001).
  const m = (v) => toMinorUnits(v || 0);
  const out = (minor) => toMajorUnitsNumber(minor);

  const totals = { expected: 0, collected: 0, verified: 0, pending: 0, variance: 0 };
  const buckets = { awaitingVerification: { count: 0, amount: 0 }, verifiedBucket: { count: 0, amount: 0 }, totalBucket: { count: 0, amount: 0 } };
  const byMethod = {};
  const byCollector = {};
  const payments = [];
  const perDayByDate = {};

  for (const b of perBranch) {
    // Weekly/monthly branch results carry perDay (no payments list): sum them by date.
    for (const d of b.perDay || []) {
      const t = perDayByDate[d.businessDate] || (perDayByDate[d.businessDate] = {
        businessDate: d.businessDate, status: 'CLOSED', expected: 0, collected: 0, verified: 0,
      });
      if (d.status !== 'CLOSED') t.status = 'OPEN';
      t.expected += m(d.expected);
      t.collected += m(d.collected);
      t.verified += m(d.verified);
    }
    for (const k of Object.keys(totals)) totals[k] += m(b.totals[k]);
    for (const key of Object.keys(buckets)) {
      const source = b.totals[key];
      if (!source) continue;
      buckets[key].count += Number(source.count || 0);
      buckets[key].amount += m(source.amount);
    }
    for (const [method, amount] of Object.entries(b.byMethod)) {
      byMethod[method] = (byMethod[method] || 0) + m(amount);
    }
    for (const c of b.byCollector) {
      if (!byCollector[c.collectorId]) {
        byCollector[c.collectorId] = {
          collectorId: c.collectorId,
          collectorName: c.collectorName,
          total: 0,
          cashCollected: 0,
          cashExpected: 0,
          count: 0,
          shifts: {},
        };
      }
      const col = byCollector[c.collectorId];
      col.total += m(c.total);
      col.cashCollected += m(c.cashCollected);
      col.cashExpected += m(c.cashExpected);
      col.count += c.count || 0;
      if (c.shifts) {
        for (const [sName, sData] of Object.entries(c.shifts)) {
          if (!col.shifts[sName]) {
            col.shifts[sName] = { shift: sName, total: 0, cashCollected: 0, cashExpected: 0, count: 0 };
          }
          const tgt = col.shifts[sName];
          tgt.total += m(sData.total);
          tgt.cashCollected += m(sData.cashCollected);
          tgt.cashExpected += m(sData.cashExpected);
          tgt.count += sData.count || 0;
        }
      }
    }
    for (const p of b.payments || []) {
      const plain = typeof p.get === 'function' ? p.get({ plain: true }) : p;
      payments.push({ ...plain, branchId: b.branchId, branchName: b.branchName });
    }
  }

  payments.sort((a, c) => new Date(c.paidAt || c.businessDate || 0) - new Date(a.paidAt || a.businessDate || 0));

  return {
    ...extra,
    branches: perBranch.map((b) => ({
      branchId: b.branchId,
      branchName: b.branchName,
      businessDate: b.businessDate,
      isMissed: b.isMissed,
      totals: b.totals,
    })),
    totals: {
      ...Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, out(v)])),
      awaitingVerification: { count: buckets.awaitingVerification.count, amount: out(buckets.awaitingVerification.amount) },
      verifiedBucket: { count: buckets.verifiedBucket.count, amount: out(buckets.verifiedBucket.amount) },
      totalBucket: { count: buckets.totalBucket.count, amount: out(buckets.totalBucket.amount) },
      total: out(totals.expected),
    },
    byMethod: Object.fromEntries(Object.entries(byMethod).map(([k, v]) => [k, out(v)])),
    byCollector: Object.values(byCollector).map((c) => ({
      ...c,
      total: out(c.total),
      cashCollected: out(c.cashCollected),
      cashExpected: out(c.cashExpected),
      shifts: Object.fromEntries(
        Object.entries(c.shifts).map(([name, s]) => [
          name,
          { ...s, total: out(s.total), cashCollected: out(s.cashCollected), cashExpected: out(s.cashExpected) },
        ])
      ),
    })),
    ...(Object.keys(perDayByDate).length > 0
      ? {
        perDay: Object.values(perDayByDate)
          .map((d) => ({ ...d, expected: out(d.expected), collected: out(d.collected), verified: out(d.verified) }))
          .sort((a, c) => (a.businessDate < c.businessDate ? -1 : 1)),
      }
      : {}),
    payments: payments.slice(0, 300),
  };
};

/** Every active branch — the scope of every gym-wide (host) ledger read below. */
const _activeBranches = async (tenantDb) => {
  const { Branch } = tenantDb.models;
  return Branch.findAll({ where: { status: 'ACTIVE' }, attributes: ['id', 'branchName'] });
};

/**
 * Gym-wide Today's Ledger — every active branch's today, merged. This is what
 * "host sees all collections" means: not one branch filtered in, everything.
 * Each branch still resolves "today" in its own timezone (see
 * computeBusinessDate) before the merge, so a branch that rolled over to a new
 * business date already reflects that.
 */
const getTodayLedgerAllBranches = async (tenantDb, options = {}) => {
  const branches = await _activeBranches(tenantDb);
  const perBranch = await Promise.all(
    branches.map(async (b) => ({ branchId: b.id, branchName: b.branchName, ...(await getTodayLedger(tenantDb, b.id, options)) }))
  );
  return mergeBranchLedgers(perBranch);
};

/** Gym-wide weekly/monthly ledger — identical per-branch reads, merged. */
const getRangeLedgerAllBranches = async (tenantDb, fromDate, toDate, options = {}) => {
  const branches = await _activeBranches(tenantDb);
  const perBranch = await Promise.all(
    branches.map(async (b) => ({ branchId: b.id, branchName: b.branchName, ...(await getRangeLedger(tenantDb, b.id, fromDate, toDate, options)) }))
  );
  return mergeBranchLedgers(perBranch, { fromDate, toDate });
};

/** Gym-wide reconciliation queue — every OPEN day older than today, any branch. */
const listOpenDaysAllBranches = async (tenantDb) => {
  const branches = await _activeBranches(tenantDb);
  const perBranch = await Promise.all(
    branches.map(async (b) => {
      const days = await listOpenDays(tenantDb, b.id);
      return days.map((d) => ({ ...d.get({ plain: true }), branchId: b.id, branchName: b.branchName }));
    })
  );
  return perBranch.flat().sort((a, c) => (a.businessDate < c.businessDate ? -1 : 1));
};

/** Broadcast used by payment.service.js on every collection/verify/reject. */
const notifyLedgerUpdated = (organizationId, branchId, businessDate) => {
  try {
    const { emitToBranch } = require('../socket');
    emitToBranch(organizationId, branchId, 'ledger_updated', { branchId, businessDate, status: 'OPEN' });
  } catch (_) { /* non-fatal — a missed real-time nudge, not a data problem */ }
};

module.exports = {
  computeBusinessDate,
  branchCurrency,
  getPaymentCollectionTime,
  todayBusinessDate,
  stampBusinessDate,
  getOrCreateLedgerDay,
  getTodayLedger,
  getDayLedger,
  getRangeLedger,
  getLedgerEntries,
  listOpenDays,
  getTodayLedgerAllBranches,
  getRangeLedgerAllBranches,
  listOpenDaysAllBranches,
  weekRange,
  monthRange,
  addAdjustment,
  closeDay,
  unverifiedPaymentBlock,
  notifyLedgerUpdated,
  mergeBranchLedgers,
};
