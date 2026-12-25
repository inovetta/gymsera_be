const { Op } = require('sequelize');
const { createError } = require('../utils/response.utils');

const action = (allowed, reasonCode = null) => ({ allowed, reasonCode: allowed ? null : reasonCode });

const readActions = (family, grants, member = null) => {
  const pending = family.status === 'PENDING' && !family.paymentId;
  const active = family.status === 'ACTIVE';
  const subActive = member?.status === 'ACTIVE';
  const memberActive = member?.state === 'ACTIVE';
  const canManage = grants.has('family.manage');
  const canCreate = grants.has('members.create');
  const canCreateDirect = grants.has('members.create.direct');
  const canRefund = grants.has('payments.refund');
  const canView = grants.has('family.view');
  const deskDetailsState = Boolean(member) && ['NEEDS_DESK_COMPLETION', 'DESK_CONSENTED'].includes(member.state);
  const renewalState = ['ACTIVE', 'FROZEN', 'EXPIRED'].includes(family.status);
  const canRenew = !member && renewalState && grants.has('subscriptions.create');
  const canFreeze = Boolean(member) && active && subActive && grants.has('subscriptions.pause.direct');
  const cancellableFamily = ['ACTIVE', 'FROZEN'].includes(family.status)
    || (family.status === 'PENDING' && Boolean(family.paymentId));
  const canCancel = !member && cancellableFamily && grants.has('subscriptions.cancel');
  const actions = {
    invite: action(!member && (pending || active) && canManage && canCreateDirect,
      member ? 'not_applicable' : ((pending || active) ? 'permission_denied' : 'family_not_manageable')),
    completeDeskIdentity: action(Boolean(member) && (pending || active) && deskDetailsState && canManage && canCreateDirect,
      !member ? 'not_applicable' : (!(pending || active) ? 'family_not_active' : (!deskDetailsState ? 'member_not_ready' : 'permission_denied'))),
    add: action(!member && active && canManage && canCreate, member ? 'not_applicable' : (!active ? (pending ? 'family_not_active' : 'family_not_manageable') : 'permission_denied')),
    remove: action(active && canManage && subActive && memberActive && member?.slotNumber !== 1, !active ? 'family_not_active' : (member?.slotNumber === 1 ? 'primary_member' : (!subActive || !memberActive ? 'member_not_active' : 'permission_denied'))),
    replace: action(Boolean(member) && active && canManage && canCreate && subActive && memberActive && member?.slotNumber !== 1,
      !active ? (pending ? 'family_not_active' : 'family_not_manageable') : (member?.slotNumber === 1 ? 'primary_member' : (!subActive || !memberActive ? 'member_not_active' : 'permission_denied'))),
    freeze: action(canFreeze && memberActive, !member ? 'not_applicable' : (!active ? 'family_not_active' : (!subActive || !memberActive ? 'member_not_active' : (!grants.has('subscriptions.pause.direct') ? 'permission_denied' : 'not_applicable')))),
    activate: action(pending && canCreate, pending ? 'permission_denied' : 'family_not_pending'),
    qr: action(false, 'not_applicable'),
    printCard: action(active && memberActive && Boolean(member?.memberSubscriptionId) && canView, !canView ? 'permission_denied' : (active ? 'member_not_active' : 'family_not_active')),
    cancel: action(canCancel, member ? 'not_applicable' : (!cancellableFamily ? 'cancel_not_available' : (!grants.has('subscriptions.cancel') ? 'permission_denied' : 'not_applicable'))),
    refund: action(!member && Boolean(family.paymentId) && canRefund,
      member ? 'not_applicable' : (!family.paymentId ? 'family_payment_not_created' : 'permission_denied')),
    renew: action(canRenew, !renewalState ? 'renewal_not_available' : (!grants.has('subscriptions.create') ? 'permission_denied' : 'not_applicable')),
  };
  return actions;
};

const staffContext = async (req, family) => {
  const access = require('../services/access.service');
  const owner = await require('../utils/branchAccess.utils').hasAllBranches(req);
  const grants = owner
    ? access.ownerGrants()
    : await access.resolve(req.tenantDb, req.tenantDb.organizationId || req.user.organizationId, req.user.id || req.user.sub, family.branchId);
  if (!owner && !grants.keys().length) throw createError('Family not found.', 404, 'family_not_found');
  if (!grants.has('family.view')) throw createError('Family view permission is required.', 403, 'permission_denied');
  return grants;
};

const recordsFor = async (req, family, grants, { primaryUser = null } = {}) => {
  const { FamilyMember, MemberSubscription } = req.tenantDb.models;
  const members = await FamilyMember.findAll({ where: { familySubscriptionId: family.id, branchId: family.branchId }, order: [['slotNumber', 'ASC'], ['id', 'ASC']] });
  const visible = [];
  for (const member of members) {
    const userId = member.userId || member.contactlessMemberId;
    try {
      await require('./member-gender-scope.service').assertInScope(req.tenantDb, { memberId: userId, branchId: family.branchId, genderScope: grants.genderScope });
    } catch (err) {
      if (err.statusCode === 404 || err.status === 404) continue;
      throw err;
    }
    const subscription = member.memberSubscriptionId && await MemberSubscription.findOne({ where: { id: member.memberSubscriptionId, userId, branchId: family.branchId }, order: [['id', 'ASC']] });
    visible.push({ member, userId, subscription });
  }
  if (primaryUser) {
    const primaryVisible = visible.some((row) => String(row.userId) === String(family.primaryUserId));
    if (!primaryVisible) throw createError('Family not found.', 404, 'family_not_found');
  }
  return visible;
};

const namesFor = async (ids, grants) => {
  if (!grants?.has('members.pii.view')) return new Map();
  const { User } = require('../models/platform');
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Map();
  const users = await User.findAll({ where: { id: { [Op.in]: unique } }, attributes: ['id', 'fullName'], order: [['id', 'ASC']] });
  return new Map(users.map((user) => [user.id, user.fullName]));
};

const familyShape = (family, plan, members, primaryName, grants) => ({
  id: family.id,
  state: family.status,
  familyPlanId: family.familyPlanId,
  planName: plan?.name || null,
  pricingOptionId: plan?.pricingOptionId || null,
  primaryUserId: family.primaryUserId,
  primaryName: grants.has('members.pii.view') ? (primaryName || null) : null,
  primarySubscriptionId: members.find((row) => row.member.slotNumber === 1)?.member.memberSubscriptionId || null,
  paymentId: family.paymentId,
  invoiceId: family.invoiceId,
  memberCount: members.length,
  branchId: family.branchId,
  createdAt: family.createdAt,
  allowedActions: readActions(family, grants),
});

const memberShape = (row, name, family, grants) => ({
  familyMemberId: row.member.id,
  slotNumber: row.member.slotNumber,
  displayName: grants.has('members.pii.view') ? (name || null) : null,
  relationship: row.member.relationship,
  state: row.member.state,
  status: row.subscription?.status || null,
  memberSubscriptionId: row.member.memberSubscriptionId,
  branchId: row.member.branchId,
  allowedActions: readActions(family, grants, { ...row.member.toJSON(), status: row.subscription?.status || null }),
});

const list = async (req, { branchId = null, status = null, page = 1, limit = 20 } = {}) => {
  const where = {};
  if (branchId) where.branchId = branchId;
  else if (Array.isArray(req.permittedBranchIds)) where.branchId = { [Op.in]: req.permittedBranchIds };
  if (status) {
    if (!['PENDING', 'ACTIVE', 'FROZEN', 'EXPIRED', 'CANCELLED'].includes(status)) throw createError('Invalid family status filter.', 422, 'validation_failed');
    where.status = status;
  }
  const rows = await req.tenantDb.models.FamilySubscription.findAll({ where, order: [['createdAt', 'DESC'], ['id', 'ASC']] });
  const visibleFamilies = [];
  for (const family of rows) {
    const grants = branchId && req.grants ? req.grants : await staffContext(req, family);
    if (!grants.has('family.view')) continue;
    const memberRows = await recordsFor(req, family, grants, { primaryUser: true }).catch((err) => {
      if (err.statusCode === 404 || err.status === 404) return null;
      throw err;
    });
    if (!memberRows) continue;
    const [plan, names] = await Promise.all([
      req.tenantDb.models.FamilyMembershipPlan.findOne({ where: { id: family.familyPlanId }, order: [['id', 'ASC']] }),
      namesFor([family.primaryUserId], grants),
    ]);
    visibleFamilies.push(familyShape(family, plan, memberRows, names.get(family.primaryUserId), grants));
  }
  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 20));
  const offset = (safePage - 1) * safeLimit;
  return { families: visibleFamilies.slice(offset, offset + safeLimit), pagination: { page: safePage, limit: safeLimit, total: visibleFamilies.length, totalPages: Math.ceil(visibleFamilies.length / safeLimit) } };
};

const detail = async (req, familyId) => {
  const family = await req.tenantDb.models.FamilySubscription.findOne({ where: { id: familyId }, order: [['id', 'ASC']] });
  if (!family) throw createError('Family not found.', 404, 'family_not_found');
  const grants = await staffContext(req, family);
  const rows = await recordsFor(req, family, grants, { primaryUser: true });
  const [plan, names] = await Promise.all([
    req.tenantDb.models.FamilyMembershipPlan.findOne({ where: { id: family.familyPlanId }, order: [['id', 'ASC']] }),
    namesFor(rows.map((row) => row.userId), grants),
  ]);
  return {
    family: familyShape(family, plan, rows, names.get(family.primaryUserId), grants),
    members: rows.map((row) => memberShape(row, names.get(row.userId), family, grants)),
    allowedActions: readActions(family, grants),
  };
};

module.exports = { list, detail };
