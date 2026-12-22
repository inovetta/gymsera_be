const { Op } = require('sequelize');
const { User, Tenant, UserGymMembership, UserGenderChange, UserGenderSync } = require('../models/platform');
const TenantDbManager = require('../database/TenantDbManager');

const provisionedTenants = async () => (await Tenant.findAll({
  where: { status: { [Op.ne]: 'DELETED' } }, attributes: ['id', 'connectionStringEncrypted'],
})).filter((tenant) => tenant.connectionStringEncrypted && tenant.connectionStringEncrypted !== 'PENDING_PROVISIONING');

const runGenderBackfill = async ({ apply = false, now = new Date() } = {}) => {
  const users = await User.findAll({ attributes: ['id', 'gender', 'contactless', 'claimedAt', 'status'] });
  const eligible = users.filter((user) => user.status !== 'DELETED' && !(user.contactless && !user.claimedAt));
  const byUser = new Map(eligible.map((user) => [user.id, new Set()]));
  for (const tenant of await provisionedTenants()) {
    let tenantDb;
    try {
      tenantDb = await TenantDbManager.getConnection(tenant.id, tenant.connectionStringEncrypted);
      const profiles = await tenantDb.models.MemberProfile.findAll({
        where: { gender: { [Op.ne]: null } }, attributes: ['userId', 'gender'], raw: true,
      });
      for (const profile of profiles) if (byUser.has(profile.userId)) byUser.get(profile.userId).add(profile.gender);
    } catch (_) {
      // Fail closed: a partial tenant read cannot establish consensus. Do not print tenant identity.
      throw new Error('Backfill stopped because a provisioned tenant could not be read. No changes were applied.');
    }
  }
  const counts = { usersScanned: eligible.length, set: 0, conflict: 0, noData: 0, alreadySet: 0 };
  for (const user of eligible) {
    if (user.gender) { counts.alreadySet += 1; continue; }
    const values = byUser.get(user.id) || new Set();
    if (values.size === 0) { counts.noData += 1; continue; }
    if (values.size > 1) { counts.conflict += 1; continue; }
    const gender = [...values][0];
    if (!apply) { counts.set += 1; continue; }
    let wrote = false;
    await User.sequelize.transaction(async (transaction) => {
      const locked = await User.findByPk(user.id, { transaction, lock: transaction.LOCK?.UPDATE });
      if (!locked || locked.gender) return;
      await locked.update({ gender }, { transaction });
      await UserGenderChange.create({ userId: user.id, oldGender: null, newGender: gender, source: 'BACKFILL', changedAt: now }, { transaction });
      wrote = true;
    });
    if (wrote) counts.set += 1;
    else counts.alreadySet += 1;
  }
  return counts;
};

const checkGenderDrift = async ({ repair = false, now = new Date() } = {}) => {
  const links = await UserGymMembership.findAll({ attributes: ['userId', 'organizationId'], group: ['userId', 'organizationId'], raw: true });
  const userIds = [...new Set(links.map((link) => link.userId))];
  const users = userIds.length ? await User.findAll({ where: { id: { [Op.in]: userIds } }, attributes: ['id', 'gender', 'contactless', 'claimedAt'] }) : [];
  const userById = new Map(users.map((user) => [user.id, user]));
  const stats = { accountsChecked: 0, gymCopiesInSync: 0, outOfSync: 0, unreadableTenant: 0 };
  const checked = new Set();
  const byTenant = new Map();
  for (const link of links) {
    const user = userById.get(link.userId);
    if (!user || (user.contactless && !user.claimedAt)) continue;
    checked.add(user.id);
    if (!byTenant.has(link.organizationId)) byTenant.set(link.organizationId, []);
    byTenant.get(link.organizationId).push(link);
  }
  stats.accountsChecked = checked.size;
  const tenantById = new Map((await provisionedTenants()).map((tenant) => [tenant.id, tenant]));
  for (const [organizationId, tenantLinks] of byTenant) {
    const tenant = tenantById.get(organizationId);
    if (!tenant) { stats.unreadableTenant += 1; continue; }
    try {
      const tenantDb = await TenantDbManager.getConnection(tenant.id, tenant.connectionStringEncrypted);
      const profiles = await tenantDb.models.MemberProfile.findAll({
        where: { userId: { [Op.in]: tenantLinks.map((link) => link.userId) } }, attributes: ['userId', 'gender'], raw: true,
      });
      const genderByUser = new Map(profiles.map((profile) => [profile.userId, profile.gender || null]));
      for (const link of tenantLinks) {
        const accountGender = userById.get(link.userId)?.gender || null;
        if (accountGender === (genderByUser.get(link.userId) || null)) stats.gymCopiesInSync += 1;
        else {
          stats.outOfSync += 1;
          if (repair) {
            await User.sequelize.transaction(async (transaction) => {
              const current = await User.findByPk(link.userId, { attributes: ['id', 'gender'], transaction, lock: transaction.LOCK?.UPDATE });
              if (!current) return;
              const sync = await UserGenderSync.findOne({ where: { userId: link.userId, organizationId }, transaction, lock: transaction.LOCK?.UPDATE });
              if (sync) {
                await sync.update({
                  targetGender: current.gender || null, version: Number(sync.version || 0) + 1,
                  status: 'PENDING', leaseUntil: null, leaseToken: null, lastError: null, updatedAt: now,
                }, { transaction });
              } else {
                await UserGenderSync.create({
                  userId: link.userId, organizationId, targetGender: current.gender || null,
                  version: 1, status: 'PENDING', leaseUntil: null, leaseToken: null, lastError: null,
                }, { transaction });
              }
            });
            stats.requeued = (stats.requeued || 0) + 1;
          }
        }
      }
    } catch (_) { stats.unreadableTenant += 1; }
  }
  return stats;
};

module.exports = { runGenderBackfill, checkGenderDrift };
