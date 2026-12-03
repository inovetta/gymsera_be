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

const countActivatedMembersAcrossTenants = async () => {
  const { Tenant } = require('../models/platform');
  const TenantDbManager = require('../database/TenantDbManager');
  const tenants = await Tenant.findAll({ where: { status: 'ACTIVE' }, attributes: ['id', 'connectionStringEncrypted'] });
  let count = 0;
  for (const tenant of tenants) {
    if (!tenant.connectionStringEncrypted || tenant.connectionStringEncrypted === 'PENDING_PROVISIONING') continue;
    const db = await TenantDbManager.getConnection(tenant.id, tenant.connectionStringEncrypted);
    count += await db.models.MemberSubscription.count({ where: activatedWhere(), distinct: true, col: 'userId' });
  }
  return count;
};

const activatedMemberGrowthAcrossTenants = async (year) => {
  const { Tenant } = require('../models/platform');
  const TenantDbManager = require('../database/TenantDbManager');
  const tenants = await Tenant.findAll({ where: { status: 'ACTIVE' }, attributes: ['id', 'connectionStringEncrypted'] });
  const byMonth = new Array(12).fill(0);
  for (const tenant of tenants) {
    if (!tenant.connectionStringEncrypted || tenant.connectionStringEncrypted === 'PENDING_PROVISIONING') continue;
    const db = await TenantDbManager.getConnection(tenant.id, tenant.connectionStringEncrypted);
    const rows = await db.models.MemberSubscription.findAll({
      where: { ...activatedWhere(), createdAt: { [Op.gte]: new Date(`${year}-01-01`), [Op.lt]: new Date(`${year + 1}-01-01`) } },
      attributes: ['userId', 'createdAt'], raw: true,
    });
    const seen = new Set();
    for (const row of rows) {
      const key = `${row.userId}:${new Date(row.createdAt).toISOString().slice(0, 7)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      byMonth[new Date(row.createdAt).getUTCMonth()] += 1;
    }
  }
  return byMonth;
};

module.exports = { ACTIVATED_STATUSES, activatedWhere, hasActivatedSubscription, listActivatedUserIds, isNewMemberRequest, countActivatedMembersAcrossTenants, activatedMemberGrowthAcrossTenants };
