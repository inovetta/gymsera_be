const { Op } = require('sequelize');
const { SubscriptionStatus } = require('../constants/subscription-status');

/**
 * The only membership rule used by tenant features.
 * A user is a member of a branch forever after the first activated subscription
 * at that exact branch. Current status is deliberately not part of eligibility.
 */
const ACTIVATED_STATUSES = [SubscriptionStatus.ACTIVE, SubscriptionStatus.EXPIRED];

const activatedWhere = ({ userId, branchId, branchIds } = {}) => {
  const where = { activatedAt: { [Op.ne]: null } };
  if (userId) where.userId = userId;
  if (branchId) where.branchId = branchId;
  else if (Array.isArray(branchIds)) where.branchId = { [Op.in]: branchIds };
  return where;
};

const hasActivatedSubscription = async (tenantDb, userId, branchId, options = {}) => {
  if (!userId || !branchId) return false;
  const row = await tenantDb.models.MemberSubscription.findOne({
    where: activatedWhere({ userId, branchId }),
    attributes: ['id'],
    ...options,
  });
  return !!row;
};

const listActivatedUserIds = async (tenantDb, { branchId, branchIds, userId, options = {} } = {}) => {
  const rows = await tenantDb.models.MemberSubscription.findAll({
    where: activatedWhere({ branchId, branchIds, userId }),
    attributes: ['userId'],
    group: ['userId'],
    raw: true,
    ...options,
  });
  return new Set(rows.map((r) => r.userId));
};

const isNewMemberRequest = async (tenantDb, userId, branchId, options = {}) =>
  !(await hasActivatedSubscription(tenantDb, userId, branchId, options));

module.exports = { ACTIVATED_STATUSES, activatedWhere, hasActivatedSubscription, listActivatedUserIds, isNewMemberRequest };
