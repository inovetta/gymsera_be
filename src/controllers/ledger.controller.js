const ledgerService = require('../services/ledger.service');
const approvalService = require('../services/approval.service');
const { sendSuccess, createError } = require('../utils/response.utils');
const { stripPrivateContactFields } = require('../utils/pii.utils');
const { canViewMemberPii } = require('../utils/branchAccess.utils');

const paymentPermissions = (req) => ({
  record: !!req.grants?.has?.('payments.record'),
  verify: !!req.grants?.has?.('payments.verify'),
});
const memberGenderScope = async (req, branchId) => branchId
  ? (await require('../services/access.service').resolve(req.tenantDb, req.user.organizationId, req.user.id || req.user.sub, branchId)).genderScope
  : 'BOTH';

// ── GET /ledger/today ────────────────────────────────────────────────────────
// Omitting branchId asks for the gym-wide view — every active branch, merged.
// The route's permission check already restricts that to the owner (see
// ledger.routes.js): a non-owner without a branchId resolves no grants at all.
const getToday = async (req, res, next) => {
  try {
    const includePii = await canViewMemberPii(req, req.branchId || null);
    const options = { includePii, permissions: paymentPermissions(req), genderScope: await memberGenderScope(req, req.branchId) };
    const data = req.branchId
      ? await ledgerService.getTodayLedger(req.tenantDb, req.branchId, options)
      : await ledgerService.getTodayLedgerAllBranches(req.tenantDb, options);
    return sendSuccess(res, includePii ? data : stripPrivateContactFields(data), 'Today\'s ledger retrieved');
  } catch (err) {
    next(err);
  }
};

// ── GET /ledger/day/:businessDate ───────────────────────────────────────────
// Views any specific business date — how a missed/open day gets reconciled.
const getDay = async (req, res, next) => {
  try {
    const includePii = await canViewMemberPii(req, req.branchId || null);
    const options = { includePii, permissions: paymentPermissions(req), genderScope: await memberGenderScope(req, req.branchId) };
    const { businessDate } = req.params;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(businessDate)) {
      throw createError('businessDate must be YYYY-MM-DD', 400);
    }
    const data = req.branchId
      ? await ledgerService.getDayLedger(req.tenantDb, req.branchId, businessDate, options)
      : await ledgerService.getRangeLedgerAllBranches(req.tenantDb, businessDate, businessDate, options);
    return sendSuccess(res, includePii ? data : stripPrivateContactFields(data), 'Ledger day retrieved');
  } catch (err) {
    next(err);
  }
};

// ── GET /ledger/open-days ───────────────────────────────────────────────────
// Every OPEN day older than today — the reconciliation queue.
const getOpenDays = async (req, res, next) => {
  try {
    const days = req.branchId
      ? await ledgerService.listOpenDays(req.tenantDb, req.branchId, { genderScope: await memberGenderScope(req, req.branchId) })
      : await ledgerService.listOpenDaysAllBranches(req.tenantDb);
    return sendSuccess(res, { days }, 'Open ledger days retrieved');
  } catch (err) {
    next(err);
  }
};

// ── GET /ledger/weekly ───────────────────────────────────────────────────────
const getWeekly = async (req, res, next) => {
  try {
    const includePii = await canViewMemberPii(req, req.branchId || null);
    const options = { includePii, permissions: paymentPermissions(req), genderScope: await memberGenderScope(req, req.branchId) };
    const anchor = req.query.businessDate
      || (req.branchId ? await ledgerService.todayBusinessDate(req.tenantDb, req.branchId) : ledgerService.computeBusinessDate(new Date()));
    const [from, to] = ledgerService.weekRange(anchor);
    const data = req.branchId
      ? await ledgerService.getRangeLedger(req.tenantDb, req.branchId, from, to, options)
      : await ledgerService.getRangeLedgerAllBranches(req.tenantDb, from, to, options);
    return sendSuccess(res, includePii ? data : stripPrivateContactFields(data), 'Weekly ledger retrieved');
  } catch (err) {
    next(err);
  }
};

// ── GET /ledger/monthly ──────────────────────────────────────────────────────
const getMonthly = async (req, res, next) => {
  try {
    const includePii = await canViewMemberPii(req, req.branchId || null);
    const options = { includePii, permissions: paymentPermissions(req), genderScope: await memberGenderScope(req, req.branchId) };
    const anchor = req.query.businessDate
      || (req.branchId ? await ledgerService.todayBusinessDate(req.tenantDb, req.branchId) : ledgerService.computeBusinessDate(new Date()));
    const [from, to] = ledgerService.monthRange(anchor);
    const data = req.branchId
      ? await ledgerService.getRangeLedger(req.tenantDb, req.branchId, from, to, options)
      : await ledgerService.getRangeLedgerAllBranches(req.tenantDb, from, to, options);
    return sendSuccess(res, includePii ? data : stripPrivateContactFields(data), 'Monthly ledger retrieved');
  } catch (err) {
    next(err);
  }
};

const getEntries = async (req, res, next) => {
  try {
    const { branchId, from, to } = req.query;
    if (!branchId) throw createError('branchId is required', 400);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from || '') || !/^\d{4}-\d{2}-\d{2}$/.test(to || '')) {
      throw createError('from and to must be YYYY-MM-DD', 400);
    }
    const page = Math.max(1, Number(req.query.page || 1));
    const limit = Math.min(100, Math.max(1, Number(req.query.limit || 50)));
    const includePii = await canViewMemberPii(req, branchId);
    const data = await ledgerService.getLedgerEntries(req.tenantDb, branchId, from, to, { page, limit, offset: (page - 1) * limit, includePii, permissions: paymentPermissions(req), genderScope: await memberGenderScope(req, branchId) });
    return sendSuccess(res, includePii ? data : stripPrivateContactFields(data), 'Ledger entries retrieved');
  } catch (err) {
    next(err);
  }
};

// ── POST /ledger/:ledgerDayId/adjustments ───────────────────────────────────
const createAdjustment = async (req, res, next) => {
  try {
    const ctx = {
      tenantDb: req.tenantDb,
      organizationId: req.organizationId,
      userId: req.user.id || req.user.sub,
      branchId: req.branchId || req.body.branchId,
      grants: req.grants,
      roleKey: (req.grants.roleKeys || [])[0] || null,
      req,
    };
    const outcome = await approvalService.perform(
      ctx,
      'ledger.verify',
      {
        ledgerDayId: req.params.ledgerDayId,
        type: req.body.type,
        relatedPaymentId: req.body.relatedPaymentId,
        amount: req.body.amount,
        reason: req.body.reason,
        branchId: req.branchId || req.body.branchId,
      },
      {
        idempotencyKey:
          req.headers['x-idempotency-key'] ||
          req.headers['idempotency-key'] ||
          req.body?.idempotencyKey ||
          null,
      }
    );

    if (outcome.status === 'EXECUTED') {
      return sendSuccess(res, { adjustment: outcome.result }, 'Adjustment recorded', 201);
    }

    return sendSuccess(
      res,
      {
        approvalRequestId: outcome.request.id,
        status: 'PENDING',
        summary: outcome.request.summary,
      },
      'Adjustment request submitted for approval',
      202
    );
  } catch (err) {
    next(err);
  }
};

module.exports = { getToday, getDay, getOpenDays, getWeekly, getMonthly, getEntries, createAdjustment };

