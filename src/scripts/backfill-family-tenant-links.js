#!/usr/bin/env node
const { Op } = require('sequelize');
const { Tenant } = require('../models/platform');
const TenantDbManager = require('../database/TenantDbManager');
const { rememberMany } = require('../services/family-tenant-link.service');

const BATCH_SIZE = 500;

const backfillFamilyTenantLinks = async ({ apply = false, tenants = null } = {}) => {
  const provisioned = tenants || await Tenant.findAll({
    where: {
      status: { [Op.ne]: 'DELETED' },
      [Op.and]: [
        { connectionStringEncrypted: { [Op.ne]: null } },
        { connectionStringEncrypted: { [Op.ne]: 'PENDING_PROVISIONING' } },
      ],
    },
    attributes: ['id', 'connectionStringEncrypted'],
    order: [['id', 'ASC']],
  });
  const counts = { tenantsScanned: 0, tenantsWithoutFamilySchema: 0, familyRowsScanned: 0, invitationRowsScanned: 0, usersScanned: 0, linkRowsConsidered: 0, tenantErrors: 0 };
  const seenUsers = new Set();
  for (const tenant of provisioned) {
    counts.tenantsScanned += 1;
    try {
      const tenantDb = await TenantDbManager.getConnection(tenant.id, tenant.connectionStringEncrypted);
      const tables = await tenantDb.sequelize.getQueryInterface().showAllTables();
      const tableNames = new Set(tables.map((table) => typeof table === 'string' ? table : table.tableName));
      if (!['family_subscriptions', 'family_members', 'family_invitations'].every((name) => tableNames.has(name))) {
        counts.tenantsWithoutFamilySchema += 1;
        continue;
      }
      const [families, members, invitations] = await Promise.all([
        tenantDb.models.FamilySubscription.findAll({ attributes: ['id', 'primaryUserId'], raw: true, order: [['id', 'ASC']] }),
        tenantDb.models.FamilyMember.findAll({ attributes: ['familySubscriptionId', 'userId'], raw: true, order: [['familySubscriptionId', 'ASC'], ['id', 'ASC']] }),
        tenantDb.models.FamilyInvitation.findAll({ attributes: ['id', 'familySubscriptionId', 'recipientUserId'], raw: true, order: [['id', 'ASC']] }),
      ]);
      counts.familyRowsScanned += families.length;
      counts.invitationRowsScanned += invitations.length;
      const entries = [];
      const add = (userId, familyId, invitationId = null) => {
        if (!userId) return;
        seenUsers.add(userId);
        entries.push({ userId, organizationId: tenant.id, familyId, invitationId });
      };
      for (const family of families) add(family.primaryUserId, family.id);
      const familiesById = new Map(families.map((family) => [String(family.id), family]));
      const familyIds = new Set(familiesById.keys());
      for (const member of members) if (familyIds.has(String(member.familySubscriptionId))) add(member.userId, member.familySubscriptionId);
      for (const invitation of invitations) {
        add(invitation.recipientUserId, invitation.familySubscriptionId, invitation.id);
        const family = familiesById.get(String(invitation.familySubscriptionId));
        if (family) add(family.primaryUserId, invitation.familySubscriptionId, invitation.id);
      }
      counts.usersScanned = seenUsers.size;
      for (let index = 0; index < entries.length; index += BATCH_SIZE) {
        const batch = entries.slice(index, index + BATCH_SIZE);
        if (apply) counts.linkRowsConsidered += await rememberMany(batch);
        else {
          const uniqueKeys = new Set();
          for (const entry of batch) {
            uniqueKeys.add(`${entry.userId}:ORGANIZATION:${entry.organizationId}`);
            if (entry.familyId) uniqueKeys.add(`${entry.userId}:FAMILY:${entry.familyId}`);
            if (entry.invitationId) uniqueKeys.add(`${entry.userId}:INVITATION:${entry.invitationId}`);
          }
          counts.linkRowsConsidered += uniqueKeys.size;
        }
      }
    } catch (_) {
      counts.tenantErrors += 1;
    }
  }
  return counts;
};

if (require.main === module) {
  const apply = process.argv.includes('--apply');
  backfillFamilyTenantLinks({ apply })
    .then((counts) => {
      console.log(JSON.stringify({ mode: apply ? 'APPLY' : 'DRY_RUN', ...counts }));
      if (counts.tenantErrors > 0) process.exitCode = 2;
    })
    .catch(() => {
      console.error(JSON.stringify({ mode: apply ? 'APPLY' : 'DRY_RUN', failed: true }));
      process.exitCode = 2;
    })
    .finally(async () => {
      await TenantDbManager.releaseAll().catch(() => {});
      await require('../database/platform').sequelize.close().catch(() => {});
    });
}

module.exports = { backfillFamilyTenantLinks };
