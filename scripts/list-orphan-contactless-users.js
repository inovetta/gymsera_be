#!/usr/bin/env node
/**
 * Read-only contactless enrollment audit. Prints numeric counts only; it does
 * not mutate platform or tenant records. Run with Node after a normal server
 * environment has been configured.
 */
require('dotenv').config();
const { Op } = require('sequelize');
const TenantDbManager = require('../src/database/TenantDbManager');

const BATCH_SIZE = 250;

const countOrphanContactlessUsers = async ({
  User,
  Tenant,
  UserGymMembership,
  tenantDbManager = TenantDbManager,
} = {}) => {
  const platform = User && Tenant && UserGymMembership ? null : require('../src/models/platform');
  User = User || platform.User;
  Tenant = Tenant || platform.Tenant;
  UserGymMembership = UserGymMembership || platform.UserGymMembership;
  const tenantRows = await Tenant.findAll({
    where: { connectionStringEncrypted: { [Op.ne]: null } },
    attributes: ['id', 'connectionStringEncrypted'],
    order: [['id', 'ASC']],
  });
  const provisionedTenants = tenantRows.filter((tenant) =>
    tenant.connectionStringEncrypted && tenant.connectionStringEncrypted !== 'PENDING_PROVISIONING');
  const connections = [];
  let contactlessUsersScanned = 0;
  let contactlessUsersWithoutTenantRows = 0;
  let tenantRowsMissingPlatformIndex = 0;
  let afterId = null;

  try {
    for (const tenant of provisionedTenants) {
      connections.push({ id: tenant.id, db: await tenantDbManager.getConnection(tenant.id, tenant.connectionStringEncrypted) });
    }
    while (true) {
      const where = { contactless: true };
      if (afterId) where.id = { [Op.gt]: afterId };
      const users = await User.findAll({
        where,
        attributes: ['id'],
        order: [['id', 'ASC']],
        limit: BATCH_SIZE,
        raw: true,
      });
      if (users.length === 0) break;
      contactlessUsersScanned += users.length;
      afterId = users[users.length - 1].id;
      const userIds = users.map((user) => user.id);
      const usersWithTenantRows = new Set();

      for (const { id: organizationId, db } of connections) {
        const [profiles, subscriptions] = await Promise.all([
          db.models.MemberProfile.findAll({ where: { userId: { [Op.in]: userIds } }, attributes: ['userId'], raw: true }),
          db.models.MemberSubscription.findAll({ where: { userId: { [Op.in]: userIds } }, attributes: ['userId'], raw: true }),
        ]);
        const tenantUserIds = new Set([...profiles, ...subscriptions].map((row) => row.userId));
        tenantUserIds.forEach((id) => usersWithTenantRows.add(id));
        if (tenantUserIds.size === 0) continue;
        const links = await UserGymMembership.findAll({
          where: { organizationId, userId: { [Op.in]: [...tenantUserIds] } },
          attributes: ['userId'],
          raw: true,
        });
        const linkedIds = new Set(links.map((row) => row.userId));
        for (const id of tenantUserIds) if (!linkedIds.has(id)) tenantRowsMissingPlatformIndex += 1;
      }

      contactlessUsersWithoutTenantRows += users.filter((user) => !usersWithTenantRows.has(user.id)).length;
      if (users.length < BATCH_SIZE) break;
    }
    return {
      dryRun: true,
      contactlessUsersScanned,
      contactlessUsersWithoutTenantRows,
      tenantRowsMissingPlatformIndex,
      provisionedTenantsScanned: connections.length,
    };
  } finally {
    await Promise.all(connections.map(({ id }) => tenantDbManager.release(id).catch(() => {})));
  }
};

const main = async () => {
  if (process.argv.includes('--apply')) {
    process.stderr.write('This audit is read-only; --apply is not supported.\n');
    process.exitCode = 2;
    return;
  }
  const platform = require('../src/models/platform');
  try {
    const counts = await countOrphanContactlessUsers();
    process.stdout.write(`${JSON.stringify(counts)}\n`);
  } catch {
    process.stderr.write('Contactless audit failed; no counts emitted.\n');
    process.exitCode = 1;
  } finally {
    await platform.sequelize.close().catch(() => {});
  }
};

if (require.main === module) main().catch(() => { process.exitCode = 1; });
module.exports = { BATCH_SIZE, countOrphanContactlessUsers };
