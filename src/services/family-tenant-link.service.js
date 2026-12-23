const crypto = require('crypto');
const { createError } = require('../utils/response.utils');
const { UserFamilyTenantLink } = require('../models/platform');

const LIST_TENANT_CAP = 100;

const rememberMany = async (entries) => {
  const valuesByKey = new Map();
  for (const { userId, organizationId, familyId = null, invitationId = null } of entries) {
    const add = (targetType, targetId) => {
      if (!userId || !organizationId || !targetId) return;
      const key = `${userId}:${targetType}:${targetId}`;
      if (valuesByKey.has(key)) return;
      valuesByKey.set(key, {
        id: crypto.randomUUID(), userId, organizationId, targetType, targetId,
        createdAt: new Date(), updatedAt: new Date(),
      });
    };
    add('ORGANIZATION', organizationId);
    add('FAMILY', familyId);
    add('INVITATION', invitationId);
  }
  const values = [...valuesByKey.values()];
  if (values.length) {
    try {
      await UserFamilyTenantLink.bulkCreate(values, { ignoreDuplicates: true });
    } catch (_) {
      throw createError('Family gym lookup is temporarily unavailable.', 503, 'family_tenant_lookup_unavailable');
    }
  }
  return values.length;
};

const remember = async (entry) => rememberMany([entry]);

const rememberFamilyRoster = async ({ tenantDb, organizationId = tenantDb?.organizationId, familyId }) => {
  if (!tenantDb?.models?.FamilyMember || !familyId) return 0;
  const rows = await tenantDb.models.FamilyMember.findAll({
    where: { familySubscriptionId: familyId }, attributes: ['userId'], raw: true,
  });
  const users = [...new Set(rows.map((row) => row.userId).filter(Boolean))];
  return rememberMany(users.map((userId) => ({ userId, organizationId, familyId })));
};

const hasOrganization = async (userId, organizationId) => Boolean(await UserFamilyTenantLink.findOne({
  where: { userId, organizationId, targetType: 'ORGANIZATION', targetId: organizationId },
  attributes: ['id'],
}));

const findOrganization = async (userId, targetType, targetId) => {
  if (!['FAMILY', 'INVITATION'].includes(targetType) || !targetId) return null;
  const row = await UserFamilyTenantLink.findOne({
    where: { userId, targetType, targetId }, attributes: ['organizationId'],
  });
  return row?.organizationId || null;
};

const listOrganizations = async (userId) => {
  const rows = await UserFamilyTenantLink.findAll({
    where: { userId, targetType: 'ORGANIZATION' },
    attributes: ['organizationId', 'createdAt'],
    order: [['createdAt', 'DESC'], ['organizationId', 'ASC']],
    limit: LIST_TENANT_CAP + 1,
  });
  if (rows.length > LIST_TENANT_CAP) {
    const error = new Error('Too many linked gyms to list family records in one request.');
    error.statusCode = 503;
    error.code = 'family_tenant_limit_exceeded';
    throw error;
  }
  return [...new Set(rows.map((row) => row.organizationId))];
};

module.exports = { LIST_TENANT_CAP, remember, rememberMany, rememberFamilyRoster, hasOrganization, findOrganization, listOrganizations };
