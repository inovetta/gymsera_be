#!/usr/bin/env node
require('dotenv').config();
const { Op } = require('sequelize');
const { Tenant } = require('../models/platform');
const TenantDbManager = require('../database/TenantDbManager');
const { rememberMany } = require('../services/family-tenant-link.service');

const BATCH_SIZE = 500;

const safeErrorMessage = (error, env = process.env) => {
  const message = typeof error?.message === 'string' && error.message.trim()
    ? error.message.replace(/[\r\n\t]+/g, ' ').trim()
    : 'Unknown error';
  const sensitiveValues = Object.entries(env)
    .filter(([name, value]) => value !== undefined && value !== null && String(value) !== ''
      && /(?:DB|DATABASE|MYSQL|CONNECTION|URL|SECRET|KEY|TOKEN|PASSWORD|PASS)/i.test(name))
    .map(([, value]) => String(value))
    .sort((a, b) => b.length - a.length);
  let safeMessage = message
    .replace(/\b(?:mysql|mariadb|postgres(?:ql)?):\/\/[^\s'"<>]+/gi, '[database connection redacted]')
    .replace(/\b(user\s+)'[^']+'@'[^']+'/gi, '$1[database account redacted]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}:\d{1,5}\b/g, '[database endpoint redacted]')
    .replace(/\b(?:localhost|[a-z0-9_.-]+):\d{1,5}\b/gi, '[database endpoint redacted]')
    .replace(/\b(password|passwd|pwd|secret|token)\s*([:=])\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1$2[redacted]');
  for (const value of sensitiveValues) safeMessage = safeMessage.split(value).join('[redacted]');
  return safeMessage.slice(0, 1000);
};
const formatFailureOutput = (error, apply = false, env = process.env) => JSON.stringify({
  mode: apply ? 'APPLY' : 'DRY_RUN',
  failed: true,
  message: safeErrorMessage(error, env),
});

const commitEntries = async (entries, apply, counts) => {
  if (!entries.length) return;
  if (apply) {
    counts.linkRowsConsidered += await rememberMany(entries);
    return;
  }
  const keys = new Set();
  for (const entry of entries) {
    keys.add(`${entry.userId}:ORGANIZATION:${entry.organizationId}`);
    if (entry.familyId) keys.add(`${entry.userId}:FAMILY:${entry.familyId}`);
    if (entry.invitationId) keys.add(`${entry.userId}:INVITATION:${entry.invitationId}`);
  }
  counts.linkRowsConsidered += keys.size;
};

const backfillFamilyTenantLinks = async ({ apply = false, tenants = null } = {}) => {
  const counts = { tenantsScanned: 0, tenantsWithoutFamilySchema: 0, familyRowsScanned: 0, draftRowsScanned: 0, memberRowsScanned: 0, invitationRowsScanned: 0, userReferencesScanned: 0, linkRowsConsidered: 0, tenantErrors: 0 };
  let tenantCursor = '';
  while (true) {
    const batch = tenants
      ? tenants.slice(counts.tenantsScanned, counts.tenantsScanned + BATCH_SIZE)
      : await Tenant.findAll({
        where: { id: { [Op.gt]: tenantCursor }, status: { [Op.ne]: 'DELETED' },
          [Op.and]: [{ connectionStringEncrypted: { [Op.ne]: null } }, { connectionStringEncrypted: { [Op.ne]: 'PENDING_PROVISIONING' } }] },
        attributes: ['id', 'connectionStringEncrypted'], order: [['id', 'ASC']], limit: BATCH_SIZE,
      });
    if (!batch.length) break;
    for (const tenant of batch) {
      tenantCursor = tenant.id;
      counts.tenantsScanned += 1;
      try {
        const tenantDb = await TenantDbManager.getConnection(tenant.id, tenant.connectionStringEncrypted);
        const tables = await tenantDb.sequelize.getQueryInterface().showAllTables();
        const tableNames = new Set(tables.map((table) => typeof table === 'string' ? table : table.tableName));
        if (!['family_subscriptions', 'family_members', 'family_invitations'].every((name) => tableNames.has(name))) {
          counts.tenantsWithoutFamilySchema += 1;
          continue;
        }
        let familyCursor = '';
        while (true) {
          const families = await tenantDb.models.FamilySubscription.findAll({
            where: { id: { [Op.gt]: familyCursor } }, attributes: ['id', 'primaryUserId', 'status', 'paymentId'], raw: true,
            order: [['id', 'ASC']], limit: BATCH_SIZE,
          });
          if (!families.length) break;
          familyCursor = families[families.length - 1].id;
          counts.familyRowsScanned += families.length;
          counts.draftRowsScanned += families.filter((family) => family.status === 'PENDING' && !family.paymentId).length;
          const familyById = new Map(families.map((family) => [String(family.id), family]));
          const familyIds = families.map((family) => family.id);
          const entries = families.filter((family) => family.primaryUserId)
            .map((family) => ({ userId: family.primaryUserId, organizationId: tenant.id, familyId: family.id }));
          counts.userReferencesScanned += entries.length;

          let memberCursor = '';
          while (true) {
            const members = await tenantDb.models.FamilyMember.findAll({
              where: { familySubscriptionId: { [Op.in]: familyIds }, id: { [Op.gt]: memberCursor } },
              attributes: ['id', 'familySubscriptionId', 'userId'], raw: true,
              order: [['id', 'ASC']], limit: BATCH_SIZE,
            });
            if (!members.length) break;
            memberCursor = members[members.length - 1].id;
            counts.memberRowsScanned += members.length;
            for (const member of members) if (member.userId) entries.push({ userId: member.userId, organizationId: tenant.id, familyId: member.familySubscriptionId });
            counts.userReferencesScanned += members.filter((member) => Boolean(member.userId)).length;
            await commitEntries(entries.splice(0, BATCH_SIZE), apply, counts);
          }
          await commitEntries(entries, apply, counts);

          let invitationCursor = '';
          while (true) {
            const invitations = await tenantDb.models.FamilyInvitation.findAll({
              where: { familySubscriptionId: { [Op.in]: familyIds }, id: { [Op.gt]: invitationCursor } },
              attributes: ['id', 'familySubscriptionId', 'recipientUserId'], raw: true,
              order: [['id', 'ASC']], limit: BATCH_SIZE,
            });
            if (!invitations.length) break;
            invitationCursor = invitations[invitations.length - 1].id;
            counts.invitationRowsScanned += invitations.length;
            const invitationEntries = [];
            for (const invitation of invitations) {
              const family = familyById.get(String(invitation.familySubscriptionId));
              if (invitation.recipientUserId) invitationEntries.push({ userId: invitation.recipientUserId, organizationId: tenant.id, familyId: invitation.familySubscriptionId, invitationId: invitation.id });
              if (family?.primaryUserId) invitationEntries.push({ userId: family.primaryUserId, organizationId: tenant.id, familyId: invitation.familySubscriptionId, invitationId: invitation.id });
            }
            counts.userReferencesScanned += invitationEntries.length;
            await commitEntries(invitationEntries, apply, counts);
          }
        }
      } catch { counts.tenantErrors += 1; }
    }
    if (tenants) break;
    if (batch.length < BATCH_SIZE) break;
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
    .catch((error) => {
      console.error(formatFailureOutput(error, apply));
      process.exitCode = 2;
    })
    .finally(async () => {
      await TenantDbManager.releaseAll().catch(() => {});
      await require('../database/platform').sequelize.close().catch(() => {});
    });
}

module.exports = { BATCH_SIZE, backfillFamilyTenantLinks, formatFailureOutput, safeErrorMessage };
