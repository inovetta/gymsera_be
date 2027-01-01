const userService = require('../services/user.service');
const { sendSuccess, parsePagination, createError } = require('../utils/response.utils');
const storageService = require('../services/storage.service');
const { hasBranchAccess, canViewMemberPii, hasAllBranches, branchIdsWithPermission } = require('../utils/branchAccess.utils');
const { stripPrivateContactFields, redactContactless } = require('../utils/pii.utils');
const accessService = require('../services/access.service');
const genderScope = require('../services/member-gender-scope.service');

const currentSubscriptionForMember = async (req, userId) => {
  if (!req.tenantDb) return null;
  const { MemberSubscription, MembershipPlan } = req.tenantDb.models;
  const requestedBranchId = req.query.branchId || null;
  let allowedBranchIds = await branchIdsWithPermission(req, 'members.view');
  if (requestedBranchId) {
    if (!(await hasBranchAccess(req, requestedBranchId, 'members.view'))) throw createError('You do not have permission to view members at this branch', 403, 'permission_denied');
    allowedBranchIds = [requestedBranchId];
  }
  const where = { userId };
  if (Array.isArray(allowedBranchIds)) where.branchId = { [require('sequelize').Op.in]: allowedBranchIds };
  let rows = await MemberSubscription.findAll({ where, order: [['updatedAt', 'DESC'], ['createdAt', 'DESC']], raw: true });
  const scopes = {};
  for (const row of rows) {
    if (scopes[row.branchId] === undefined) scopes[row.branchId] = (await accessService.resolve(req.tenantDb, req.tenantDb.organizationId || req.user.organizationId, req.user.id || req.user.sub, row.branchId)).genderScope;
  }
  rows = await genderScope.withEffectiveGymGender(req.tenantDb, rows);
  rows = rows.filter((row) => genderScope.allows(scopes[row.branchId], row.effectiveGymGender ?? row.gymGender));
  const chosen = rows.sort((a, b) => Number(b.status === 'ACTIVE') - Number(a.status === 'ACTIVE') || new Date(b.createdAt || b.updatedAt) - new Date(a.createdAt || a.updatedAt))[0];
  if (!chosen) return null;
  const plan = chosen.membershipPlanId ? await MembershipPlan.findByPk(chosen.membershipPlanId, { attributes: ['id', 'name'] }) : null;
  return { id: chosen.id, status: chosen.status, planId: chosen.membershipPlanId, planName: plan?.name || null, endDate: chosen.endDate || null, branchId: chosen.branchId };
};

const grantsAtBranch = async (req, branchId) => (await hasAllBranches(req))
  ? accessService.ownerGrants()
  : accessService.resolve(req.tenantDb, req.tenantDb.organizationId || req.user.organizationId, req.user.id || req.user.sub, branchId);

const memberBranch = async (req, targetUserId, requestedBranchId = null) => {
  const { Branch, MemberSubscription } = req.tenantDb.models;
  const selectedBranchId = requestedBranchId || req.branchId || req.user?.branchId || null;
  if (selectedBranchId) {
    const branch = await Branch.findOne({ where: { id: selectedBranchId, status: 'ACTIVE' } });
    if (!branch) throw createError('Branch not found', 404);
    if (targetUserId && !await MemberSubscription.findOne({ where: { userId: targetUserId, branchId: selectedBranchId } })) {
      throw createError('User is not a member of this branch', 404);
    }
    return selectedBranchId;
  }
  if (targetUserId) {
    const subscriptions = await MemberSubscription.findAll({ where: { userId: targetUserId }, attributes: ['branchId'], order: [['branchId', 'ASC']] });
    for (const row of subscriptions) {
      if (row.branchId && await hasBranchAccess(req, row.branchId, 'members.update')) return row.branchId;
    }
    throw createError('User is not a member of an accessible branch', 404);
  }
  const branches = await Branch.findAll({ where: { status: 'ACTIVE' }, order: [['id', 'ASC']], attributes: ['id'] });
  for (const branch of branches) {
    if (await hasBranchAccess(req, branch.id, 'members.create')) return branch.id;
  }
  throw createError('You do not have permission to create members at an active branch', 403, 'permission_denied');
};

const memberAction = async (req, actionKey, payload) => {
  const branchId = await memberBranch(req, payload.memberUserId || null, payload.branchId || null);
  const grants = await grantsAtBranch(req, branchId);
  const outcome = await require('../services/approval.service').perform({
    tenantDb: req.tenantDb,
    organizationId: req.tenantDb.organizationId || req.user.organizationId,
    userId: req.user.id || req.user.sub,
    branchId,
    grants,
    req,
  }, actionKey, { ...payload, branchId });
  return { branchId, outcome };
};

const accountStatementScope = async (req, targetUserId) => {
  if (targetUserId === (req.user.id || req.user.sub) || await hasAllBranches(req)) {
    return { paymentBranchIds: null, subscriptionBranchIds: null };
  }
  const scopedBranches = async (permissionKey) => {
    const branchIds = await branchIdsWithPermission(req, permissionKey);
    if (branchIds === null) return null;
    const allowed = [];
    for (const branchId of branchIds) {
      const grants = await accessService.resolve(
        req.tenantDb,
        req.tenantDb.organizationId || req.user.organizationId,
        req.user.id || req.user.sub,
        branchId,
      );
      // `payments.view` can be OWN for Front Desk. That scope is valid for
      // their own account, but cannot expose another member's statement.
      if (grants.scopeFor(permissionKey) !== 'OWN') allowed.push(branchId);
    }
    return allowed;
  };
  const paymentBranchIds = await scopedBranches('payments.view');
  const subscriptionBranchIds = await scopedBranches('subscriptions.view');
  if (paymentBranchIds !== null && paymentBranchIds.length === 0) {
    throw createError('You do not have permission to view payments for this member', 403, 'permission_denied');
  }
  return { paymentBranchIds, subscriptionBranchIds };
};

const mayViewPii = (req) => canViewMemberPii(req, req.query?.branchId || null);

/**
 * Ensures the target user belongs to the caller's tenant (and authorized branch).
 * Throws 404 (not 403) if the user is not affiliated with the tenant to avoid leaking existence.
 */
const assertUserInTenant = async (req, targetUserId) => {
  if (req.user?.role === 'PLATFORM_ADMIN') return;
  if (!req.tenantDb) throw createError('Tenant context required', 400);

  // If the target user is the caller themselves
  if (targetUserId === req.user.id || targetUserId === req.user.sub) return;

  const { MemberProfile, MemberSubscription, Payment, AttendanceLog, RoleAssignment } = req.tenantDb.models;
  const { activatedWhere } = require('../services/membership-eligibility.service');

  const [profile, subscriptions, payment, attendance, staff] = await Promise.all([
    MemberProfile ? MemberProfile.findOne({ where: { userId: targetUserId } }) : null,
    MemberSubscription ? MemberSubscription.findAll({
      where: activatedWhere({ userId: targetUserId }),
      attributes: ['userId', 'branchId', 'gymGender', 'endDate', 'activatedAt', 'updatedAt'],
    }) : null,
    Payment ? Payment.findOne({ where: { userId: targetUserId } }) : null,
    AttendanceLog ? AttendanceLog.findOne({ where: { userId: targetUserId } }) : null,
    RoleAssignment ? RoleAssignment.findOne({ where: { userId: targetUserId } }) : null,
  ]);

  const existsInTenant = Boolean(profile || subscriptions?.length || payment || attendance || staff);
  if (!existsInTenant) {
    throw createError('User not found', 404);
  }

  // Branch scoping for non-host staff (e.g. BRANCH_MANAGER)
  if (req.user.role !== 'GYM_HOST' && !req.user.isHost) {
    const branchIds = new Set();
    for (const sub of subscriptions || []) if (sub.branchId) branchIds.add(sub.branchId);
    if (payment?.branchId) branchIds.add(payment.branchId);
    if (attendance?.branchId) branchIds.add(attendance.branchId);
    if (staff?.branchId) branchIds.add(staff.branchId);

    if (branchIds.size > 0) {
      let hasAccessToAny = false;
      for (const bId of branchIds) {
        if (await hasBranchAccess(req, bId, 'members.view')) {
          hasAccessToAny = true;
          break;
        }
      }
      if (!hasAccessToAny) {
        throw createError('User not found', 404);
      }

      // NEW-427: detail is a member-returning surface too. A caller may have
      // ordinary branch permission while still being restricted by the
      // per-assignment gender scope. Keep the response indistinguishable from
      // a missing user when every visible branch is out of scope.
      if (subscriptions?.length) {
        const membershipBranchIds = [...new Set(subscriptions.map((row) => row.branchId).filter(Boolean))];
        const branchScopes = [];
        for (const branchId of membershipBranchIds) {
          if (!await hasBranchAccess(req, branchId, 'members.view')) continue;
          const grants = await accessService.resolve(
            req.tenantDb,
            req.user.organizationId || req.tenantDb.organizationId,
            req.user.id || req.user.sub,
            branchId,
          );
          branchScopes.push({ branchId, genderScope: grants.genderScope });
        }
        await genderScope.assertMemberInBranchGenderScopes(req.tenantDb, targetUserId, branchScopes);
      }
    }
  }
};

// ── GET /users — paginated search ─────────────────────────────────────────────
const search = async (req, res, next) => {
  try {
    const { page, limit, offset } = parsePagination(req.query, 20, 100);
    const { q, role, status } = req.query;
    let scopedMemberIds = null;
    if (req.tenantDb && req.user?.role !== 'PLATFORM_ADMIN'
      && req.user?.role !== 'GYM_HOST' && req.user?.isHost !== true) {
      const { Branch, MemberSubscription } = req.tenantDb.models;
      const branches = await Branch.findAll({ where: { status: 'ACTIVE' }, attributes: ['id'], raw: true });
      const scopeByBranch = {};
      for (const { id: branchId } of branches) {
        const grants = await accessService.resolve(
          req.tenantDb,
          req.user.organizationId || req.tenantDb.organizationId,
          req.user.id || req.user.sub,
          branchId,
        );
        if (grants.has('members.view')) scopeByBranch[branchId] = grants.genderScope;
      }
      const authoritative = await genderScope.findAuthoritativeSubscriptions(req.tenantDb, {
        where: { branchId: Object.keys(scopeByBranch) },
        genderScope: 'BOTH',
      });
      const visible = authoritative.filter((row) => genderScope.allows(scopeByBranch[row.branchId], row.effectiveGymGender ?? row.gymGender));
      const visiblePairs = new Set(visible.map((row) => `${row.branchId}:${row.userId}`));
      const activatedPairs = new Set(authoritative.map((row) => `${row.branchId}:${row.userId}`));
      const pending = MemberSubscription ? await MemberSubscription.findAll({
        where: { branchId: Object.keys(scopeByBranch), newMemberRequest: true },
        attributes: ['userId', 'branchId', 'gymGender'], raw: true,
      }) : [];
      const pendingEffective = await genderScope.withEffectiveGymGender(req.tenantDb, pending);
      for (const row of pendingEffective) {
        const key = `${row.branchId}:${row.userId}`;
        if (visiblePairs.has(key)) continue;
        // A pending-only request uses its submitted gender. Renewal request rows
        // cannot replace the authoritative gender of an activated membership.
        if (!activatedPairs.has(key) && genderScope.allows(scopeByBranch[row.branchId], row.effectiveGymGender ?? row.gymGender)) {
          visible.push(row);
          visiblePairs.add(key);
        }
      }
      scopedMemberIds = [...new Set(visible.map((row) => row.userId))];
    }

    const result = await userService.searchUsers(
      { q, role, status, page, limit, offset, scopedMemberIds },
      req.user?.role === 'PLATFORM_ADMIN' ? null : req.tenantDb
    );
    const data = { users: result.users };
    return sendSuccess(res, redactContactless(await mayViewPii(req) ? data : stripPrivateContactFields(data)), 'OK', 200, result.pagination);
  } catch (err) {
    next(err);
  }
};

// ── GET /users/:id ─────────────────────────────────────────────────────────────
const getById = async (req, res, next) => {
  try {
    await assertUserInTenant(req, req.params.id);
    const user = await userService.getUserById(req.params.id, req.tenantDb || null);
    user.currentSubscription = await currentSubscriptionForMember(req, req.params.id);
    const organizationId = req.tenantDb?.organizationId || req.user.organizationId;
    const contactClaim = await require('../services/contactless-member.service')
      .getStaffClaimState(req.params.id, organizationId);
    return sendSuccess(res, redactContactless(await mayViewPii(req)
      ? { user: { ...user, contactClaim } }
      : stripPrivateContactFields({ user: { ...user, contactClaim } })), 'User retrieved');
  } catch (err) {
    next(err);
  }
};

// ── POST /users — staff creates member ────────────────────────────────────────
const create = async (req, res, next) => {
  try {
    const { outcome } = await memberAction(req, 'members.create', { ...req.body, accountOnly: true });
    if (outcome.status === 'PENDING') {
      return sendSuccess(res, { status: 'PENDING', requestId: outcome.request.id, summary: outcome.request.summary }, 'Member creation sent for approval', 202);
    }
    return sendSuccess(res, redactContactless({ user: outcome.result }), 'Member account created', 201);
  } catch (err) {
    next(err);
  }
};

const addContact = async (req, res, next) => {
  try {
    await assertUserInTenant(req, req.params.id);
    const { outcome } = await memberAction(req, 'members.update', { ...req.body, memberUserId: req.params.id, contactClaim: true });
    if (outcome.status === 'PENDING') {
      return sendSuccess(res, { status: 'PENDING', requestId: outcome.request.id, summary: outcome.request.summary }, 'Contact claim sent for approval', 202);
    }
    return sendSuccess(res, outcome.result, 'Contact claim issued');
  } catch (err) { next(err); }
};

// ── PUT /users/:id ─────────────────────────────────────────────────────────────
const update = async (req, res, next) => {
  try {
    await assertUserInTenant(req, req.params.id);
    const { outcome } = await memberAction(req, 'members.update', { ...req.body, memberUserId: req.params.id, accountProfile: true });
    if (outcome.status === 'PENDING') {
      return sendSuccess(res, { status: 'PENDING', requestId: outcome.request.id, summary: outcome.request.summary }, 'Profile update sent for approval', 202);
    }
    return sendSuccess(res, { user: outcome.result }, 'User updated');
  } catch (err) {
    next(err);
  }
};

// ── POST /users/:id/status ─────────────────────────────────────────────────────
const setStatus = async (req, res, next) => {
  try {
    await assertUserInTenant(req, req.params.id);
    const result = await userService.setStatus(req.params.id, req.body.status);
    return sendSuccess(res, result, 'User status updated');
  } catch (err) {
    next(err);
  }
};

// ── POST /users/:id/password ───────────────────────────────────────────────────
const adminResetPassword = async (req, res, next) => {
  try {
    await assertUserInTenant(req, req.params.id);
    const result = await userService.adminResetPassword(req.params.id, req.body.newPassword);
    return sendSuccess(res, null, result.message);
  } catch (err) {
    next(err);
  }
};

// ── POST /users/:id/profile-image ─────────────────────────────────────────────
const uploadProfileImage = async (req, res, next) => {
  try {
    await assertUserInTenant(req, req.params.id);
    const branchId = await memberBranch(req, req.params.id, req.query.branchId || null);
    const grants = await grantsAtBranch(req, branchId);
    if (grants.tierFor('members.update') !== 'DIRECT') {
      throw createError('Profile image uploads require direct member update permission at this branch', 403, 'permission_denied');
    }
    if (!req.file) {
      const err = new Error('Image file is required');
      err.statusCode = 422;
      return next(err);
    }

    const imageUrl = await storageService.uploadImage(req.file.buffer, req.file.mimetype, 'profiles', req.params.id);
    const result = await userService.updateProfileImage(req.params.id, imageUrl);
    return sendSuccess(res, result, 'Profile image updated');
  } catch (err) {
    next(err);
  }
};

// ── GET /users/:id/account-statement ──────────────────────────────────────────
const accountStatement = async (req, res, next) => {
  try {
    await assertUserInTenant(req, req.params.id);
    const { page, limit, offset } = parsePagination(req.query, 20, 100);
    const { from, to } = req.query;
    const scope = await accountStatementScope(req, req.params.id);

    const result = await userService.getAccountStatement(
      req.params.id,
      req.tenantDb || null,
      { page, limit, offset, from, to, ...scope }
    );
    return sendSuccess(res, result, 'Account statement retrieved');
  } catch (err) {
    next(err);
  }
};

// ── GET /users/:id/account-statement/export ────────────────────────────────────
const accountStatementExport = async (req, res, next) => {
  try {
    await assertUserInTenant(req, req.params.id);
    const { from, to } = req.query;
    const { page, limit, offset } = parsePagination({ page: 1, limit: 1000 }, 1000, 1000);
    const scope = await accountStatementScope(req, req.params.id);

    const { subscriptions, payments } = await userService.getAccountStatement(
      req.params.id,
      req.tenantDb || null,
      { page, limit, offset, from, to, ...scope }
    );

    const PDFDocument = require('pdfkit');
    const doc = new PDFDocument({ margin: 40 });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="account-statement-${req.params.id}.pdf"`);
    doc.pipe(res);

    doc.fontSize(18).text('Account Statement', { align: 'center' });
    doc.moveDown();

    // Subscriptions section
    doc.fontSize(14).text('Memberships', { underline: true });
    doc.moveDown(0.5);
    if (!subscriptions.length) {
      doc.fontSize(11).text('No memberships found.');
    } else {
      subscriptions.forEach((s) => {
        doc.fontSize(11).text(
          `• ${s.plan?.name || 'Plan'} | ${s.startDate} → ${s.endDate} | ${s.status}`
        );
      });
    }

    doc.moveDown();

    // Payments section
    doc.fontSize(14).text('Payments', { underline: true });
    doc.moveDown(0.5);
    if (!payments.length) {
      doc.fontSize(11).text('No payments found.');
    } else {
      payments.forEach((p) => {
        doc.fontSize(11).text(
          `• ${p.amount} ${p.currency} | ${p.method} | ${p.status} | ${p.paidAt ? new Date(p.paidAt).toLocaleDateString() : 'Pending'}`
        );
      });
    }

    doc.end();
  } catch (err) {
    next(err);
  }
};

module.exports = {
  search,
  getById,
  assertUserInTenant,
  create,
  addContact,
  update,
  setStatus,
  adminResetPassword,
  uploadProfileImage,
  accountStatement,
  accountStatementExport,
};
