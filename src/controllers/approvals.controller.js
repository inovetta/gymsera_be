/**
 * Approvals controller — the inbox.
 *
 * The half of the loop most teams forget. Without it the REQUEST tier is a black
 * hole: staff submit, nothing visibly happens, and within a week everyone asks to
 * be made an admin instead.
 */
const { Op } = require('sequelize');
const approvalService = require('../services/approval.service');
const { sendSuccess, createError, parsePagination } = require('../utils/response.utils');
const { getPermission } = require('../constants/permissions');
const { buildCtx } = require('./team.controller');
const { hasBranchAccess } = require('../utils/branchAccess.utils');
const { redactGymGender } = require('../utils/gym-gender-response.utils');
const memberGenderScope = require('../services/member-gender-scope.service');

/**
 * Branches this caller can decide for.
 *
 * Null means "every branch" — an owner or an ORG-scoped approver. A branch-scoped
 * approver sees only their own branches, so one gym's manager never sees another's
 * cash requests.
 */
const decidableBranchIds = async (req) => {
  if (Object.prototype.hasOwnProperty.call(req, 'permittedBranchIds')) return req.permittedBranchIds;
  if (req.grants.isOwner) return null;

  const { RoleAssignment, RoleAssignmentBranch } = req.tenantDb.models;
  const userId = req.user.id || req.user.sub;

  const assignments = await RoleAssignment.findAll({
    where: { userId, status: 'ACTIVE' },
    include: [{ model: RoleAssignmentBranch, as: 'branchLinks', required: false }],
  });

  if (assignments.some((a) => a.scopeType === 'ORG')) return null;
  return [...new Set(assignments.flatMap((a) => (a.branchLinks || []).map((l) => l.branchId)))];
};

/** Shape a request for the inbox card. */
const serialize = (r) => {
  const perm = getPermission(r.actionKey);
  const payload = r.actionKey === 'members.create' && r.payload
    ? (() => { const copy = { ...r.payload }; delete copy.gymGender; return copy; })()
    : r.payload;
  return {
    id: r.id,
    actionKey: r.actionKey,
    actionLabel: perm ? perm.label : r.actionKey,
    module: perm ? perm.module : null,
    dangerous: perm ? perm.dangerous : false,
    summary: r.summary,
    payload,
    status: r.status,
    branch: r.branch ? { id: r.branch.id, name: r.branch.branchName } : null,
    requestedBy: r.requestedBy,
    requestedByName: r.requesterName || null,
    decidedBy: r.decidedBy,
    decidedAt: r.decidedAt,
    decisionReason: r.decisionReason,
    createdAt: r.createdAt,
    expiresAt: r.expiresAt,
    collectedBy: r.collectedBy,
    collectedAt: r.collectedAt,
    collectionMethod: r.collectionMethod,
  };
};

const attachGenderFlags = async (items, req) => Promise.all(items.map(async (item, index) => {
  const row = items[index];
  const branchId = row.branch?.id || row.branchId;
  return {
    ...item,
    canViewGender: Boolean(branchId && await hasBranchAccess(req, branchId, 'members.gender.view')),
    canEditGender: Boolean(branchId && await hasBranchAccess(req, branchId, 'members.gender.manage')),
  };
}));

const approvalMemberIds = (value, out = new Set()) => {
  if (!value || typeof value !== 'object') return out;
  for (const [key, child] of Object.entries(value)) {
    if (['memberId', 'memberUserId', 'userId', 'customerId'].includes(key) && typeof child === 'string') out.add(child);
    else approvalMemberIds(child, out);
  }
  return out;
};

const approvalInGenderScope = async (req, row) => {
  const branchScopes = await memberGenderScope.resolveBranchGenderScopes(req, {
    branchId: row.branchId || row.branch?.id || null,
  });
  if (branchScopes === null) return true;
  const ids = approvalMemberIds(row.payload);
  for (const memberId of ids) {
    try {
      await memberGenderScope.assertMemberInBranchGenderScopes(req.tenantDb, memberId, branchScopes);
    } catch (err) {
      if (err.status === 404 || err.statusCode === 404) return false;
      throw err;
    }
  }
  if (row.actionKey === 'members.create') {
    const requestedGender = row.payload?.gymGender ?? row.payload?.gender ?? null;
    return memberGenderScope.allows(branchScopes[0]?.genderScope, requestedGender);
  }
  return true;
};

const assertApprovalInGenderScope = async (req, requestId) => {
  const row = await req.tenantDb.models.ApprovalRequest.findByPk(requestId);
  if (!row || !await approvalInGenderScope(req, row)) throw createError('Approval not found', 404, 'not_found');
};

/**
 * Attach requester names, and — for an approved `members.create` request —
 * the status of the Payment it created, both in one batched query rather
 * than N each.
 *
 * "Approved" on this request only means the member got enrolled; it says
 * nothing about whether their payment was verified. A pre-collected payment
 * stays STAFF_COLLECTED until someone with `payments.verify` acts on it
 * separately (see approval.service.js#decide and member.commands.js), so a
 * bare "Approved" badge is misleading on its own — this is what lets the
 * inbox/mine list show the gap instead of hiding it.
 */
const withRequesterNames = async (rows, tenantDb) => {
  const { User } = require('../models/platform');
  const ids = [...new Set(rows.map((r) => r.requestedBy).filter(Boolean))];
  const namesById = {};
  if (ids.length > 0) {
    const users = await User.findAll({
      where: { id: { [Op.in]: ids } },
      attributes: ['id', 'fullName', 'email'],
    });
    for (const u of users) namesById[u.id] = u.fullName || u.email;
  }

  const paymentStatusById = {};
  if (tenantDb) {
    const paymentIds = [
      ...new Set(
        rows
          .filter((r) => r.actionKey === 'members.create' && r.status === 'APPROVED' && r.resultRef && r.resultRef.id)
          .map((r) => r.resultRef.id)
      ),
    ];
    if (paymentIds.length > 0) {
      const { Payment } = tenantDb.models;
      const payments = await Payment.findAll({ where: { id: { [Op.in]: paymentIds } }, attributes: ['id', 'status'] });
      for (const p of payments) paymentStatusById[p.id] = p.status;
    }
  }

  return rows.map((r) => ({
    ...serialize(r),
    requestedByName: namesById[r.requestedBy] || null,
    paymentStatus: r.resultRef && r.resultRef.id ? paymentStatusById[r.resultRef.id] || null : null,
  }));
};

/**
 * GET /approvals
 */
const list = async (req, res, next) => {
  try {
    const ctx = buildCtx(req);
    const { limit, offset, page } = parsePagination(req.query, 50, 200);
    const branchIds = await decidableBranchIds(req);

    const result = await approvalService.listForApprover(ctx, {
      status: (req.query.status || 'PENDING').toUpperCase(),
      branchIds,
      limit: 10000,
      offset: 0,
    });
    const visible = [];
    for (const row of result.rows) if (await approvalInGenderScope(req, row)) visible.push(row);
    const rows = visible.slice(offset, offset + limit);
    const count = visible.length;
    const items = await attachGenderFlags(await withRequesterNames(rows, req.tenantDb), req);
    return sendSuccess(res, items, 'Approvals retrieved', 200, {
      total: count,
      page,
      limit,
      totalPages: Math.ceil(count / limit),
    });
  } catch (err) {
    return next(err);
  }
};

/**
 * GET /approvals/mine — what the caller has submitted and is waiting on.
 */
const listMine = async (req, res, next) => {
  try {
    const ctx = buildCtx(req);
    const { limit, offset, page } = parsePagination(req.query, 50, 200);
    const result = await approvalService.listMine(ctx, {
      status: req.query.status ? req.query.status.toUpperCase() : null,
      limit: 10000,
      offset: 0,
    });
    const visible = [];
    for (const row of result.rows) if (await approvalInGenderScope(req, row)) visible.push(row);
    const rows = visible.slice(offset, offset + limit);
    const count = visible.length;
    const items = await attachGenderFlags(await withRequesterNames(rows, req.tenantDb), req);
    return sendSuccess(res, items, 'Your requests retrieved', 200, {
      total: count,
      page,
      limit,
      totalPages: Math.ceil(count / limit),
    });
  } catch (err) {
    return next(err);
  }
};

/**
 * POST /approvals/:id/approve
 */
const approve = async (req, res, next) => {
  try {
    await assertApprovalInGenderScope(req, req.params.id);
    const ctx = buildCtx(req);
    const { request, result } = await approvalService.decide(
      ctx,
      req.params.id,
      'APPROVE',
      req.body.reason || null,
      Object.prototype.hasOwnProperty.call(req.body, 'gymGender') ? { gymGender: req.body.gymGender } : {}
    );
    return sendSuccess(
      res,
      { request: serialize(request), result: redactGymGender(result, await hasBranchAccess(req, request.branchId, 'members.gender.view')) },
      'Request approved'
    );
  } catch (err) {
    return next(err);
  }
};

/**
 * POST /approvals/:id/reject
 */
const reject = async (req, res, next) => {
  try {
    await assertApprovalInGenderScope(req, req.params.id);
    if (!req.body.reason) {
      throw createError('A reason is required when rejecting a request', 400);
    }
    const ctx = buildCtx(req);
    const { request } = await approvalService.decide(ctx, req.params.id, 'REJECT', req.body.reason);
    return sendSuccess(res, { request: serialize(request) }, 'Request rejected');
  } catch (err) {
    return next(err);
  }
};

/**
 * POST /approvals/:id/collect — mark a still-PENDING request as collected.
 *
 * The point of this endpoint: whoever is physically holding the cash for a
 * REQUEST-tier "Add member" submission shouldn't have to wait for someone
 * else to approve it before that collection is attributed to them. See
 * approval.service.js#markCollected for why this can't just create a Payment
 * row directly.
 */
const collect = async (req, res, next) => {
  try {
    await assertApprovalInGenderScope(req, req.params.id);
    const ctx = buildCtx(req);
    const request = await approvalService.markCollected(ctx, req.params.id, {
      method: req.body.method,
      notes: req.body.notes,
    });
    return sendSuccess(res, { request: serialize(request) }, 'Marked as collected');
  } catch (err) {
    return next(err);
  }
};

/**
 * POST /approvals/:id/cancel — the requester withdrawing their own request.
 */
const cancel = async (req, res, next) => {
  try {
    await assertApprovalInGenderScope(req, req.params.id);
    const ctx = buildCtx(req);
    const request = await approvalService.cancel(ctx, req.params.id);
    return sendSuccess(res, { request: serialize(request) }, 'Request cancelled');
  } catch (err) {
    return next(err);
  }
};

/**
 * GET /approvals/policies — who decides what, and how fast.
 */
const listPolicies = async (req, res, next) => {
  try {
    const { ApprovalPolicy } = req.tenantDb.models;
    const policies = await ApprovalPolicy.findAll({ order: [['actionKey', 'ASC']] });
    return sendSuccess(
      res,
      { policies, defaults: approvalService.DEFAULT_POLICY },
      'Approval policies retrieved'
    );
  } catch (err) {
    return next(err);
  }
};

/**
 * PUT /approvals/policies/:actionKey
 */
const upsertPolicy = async (req, res, next) => {
  try {
    const { ApprovalPolicy } = req.tenantDb.models;
    const { actionKey } = req.params;
    if (!getPermission(actionKey)) {
      throw createError(`Unknown action: ${actionKey}`, 400);
    }

    const branchId = req.body.branchId || null;
    const values = {
      branchId,
      actionKey,
      approverPermission: req.body.approverPermission || 'approvals.decide',
      minApproverLevel: req.body.minApproverLevel ?? 40,
      quorum: 1, // v1 — the column exists, the feature does not
      slaHours: req.body.slaHours ?? null,
      escalateToLevel: req.body.escalateToLevel ?? null,
      autoExpireHours: req.body.autoExpireHours ?? null,
    };

    const existing = await ApprovalPolicy.findOne({ where: { actionKey, branchId } });
    const policy = existing ? await existing.update(values) : await ApprovalPolicy.create(values);

    return sendSuccess(res, policy, 'Approval policy saved');
  } catch (err) {
    return next(err);
  }
};

module.exports = {
  list,
  listMine,
  approve,
  reject,
  collect,
  cancel,
  listPolicies,
  upsertPolicy,
  decidableBranchIds,
  assertApprovalInGenderScope,
};
