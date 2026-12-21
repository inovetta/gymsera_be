const { Op } = require('sequelize');
const { User, UserGymMembership, Tenant, UserGenderChange, UserGenderSync } = require('../models/platform');
const TenantDbManager = require('../database/TenantDbManager');

const GENDERS = Object.freeze(['MALE', 'FEMALE', 'OTHER']);
const normalizeStoredGender = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const normalized = String(value).trim().toUpperCase();
  return GENDERS.includes(normalized) ? normalized : undefined;
};

const setAccountGender = async (userId, genderValue, { source = 'PROFILE', now = new Date() } = {}) => {
  const gender = normalizeStoredGender(genderValue);
  if (gender === undefined) {
    const error = new Error('Gender must be MALE, FEMALE, OTHER, or null.');
    error.status = 422;
    error.code = 'invalid_gender';
    throw error;
  }
  const changed = await User.sequelize.transaction(async (transaction) => {
    const user = await User.findByPk(userId, { transaction, lock: transaction.LOCK?.UPDATE });
    if (!user) return { changed: false, hasMemberships: false };
    const oldGender = user.gender || null;
    if (oldGender === gender) return { changed: false, hasMemberships: false };
    await user.update({ gender }, { transaction });
    await UserGenderChange.create({ userId, oldGender, newGender: gender, source, changedAt: now }, { transaction });
    const memberships = await UserGymMembership.findAll({
      where: { userId }, attributes: ['organizationId'], group: ['organizationId'], raw: true, transaction,
    });
    for (const { organizationId } of memberships) {
      await UserGenderSync.upsert({
        userId, organizationId, targetGender: gender, status: 'PENDING', lastError: null, updatedAt: now,
      }, { transaction });
    }
    return { changed: true, hasMemberships: memberships.length > 0 };
  });
  if (changed.changed && changed.hasMemberships) processUserGenderSync({ userId }).catch(() => {});
  return changed.changed;
};

const snapshotTenantGender = async (tenantDb, userId, transaction = null) => {
  const account = await User.findByPk(userId, { attributes: ['id', 'gender', 'contactless', 'claimedAt'] });
  if (!account || (account.contactless && !account.claimedAt) || !account.gender) return false;
  const { MemberProfile } = tenantDb.models;
  let profile = await MemberProfile.findOne({ where: { userId }, transaction, lock: transaction?.LOCK?.UPDATE });
  if (!profile) {
    await MemberProfile.create({ userId, gender: account.gender }, { transaction });
    return true;
  }
  if (profile.gender) return false; // At creation time, a staff-entered value wins.
  await profile.update({ gender: account.gender }, { transaction });
  return true;
};

const processUserGenderSync = async ({ userId = null, limit = 100 } = {}) => {
  const rows = await UserGenderSync.findAll({
    where: { status: { [Op.in]: ['PENDING', 'FAILED'] }, ...(userId ? { userId } : {}) },
    order: [['updatedAt', 'ASC'], ['id', 'ASC']], limit: Math.max(1, Math.min(500, Number(limit) || 100)),
  });
  const result = { attempted: rows.length, done: 0, pending: 0 };
  for (const row of rows) {
    try {
      const current = await User.findByPk(row.userId, { attributes: ['id', 'gender', 'contactless', 'claimedAt'] });
      const targetGender = current?.gender ?? null; // latest account change wins, not stale payload
      const linked = await UserGymMembership.findOne({ where: { userId: row.userId, organizationId: row.organizationId }, attributes: ['id'] });
      if (!linked || (current?.contactless && !current?.claimedAt)) {
        await row.update({ targetGender, status: 'DONE', attempts: Number(row.attempts || 0) + 1, lastError: null });
        result.done += 1;
        continue;
      }
      const tenant = await Tenant.findByPk(row.organizationId, { attributes: ['id', 'connectionStringEncrypted', 'status'] });
      if (!tenant || tenant.status === 'DELETED' || !tenant.connectionStringEncrypted || tenant.connectionStringEncrypted === 'PENDING_PROVISIONING') {
        throw new Error('TENANT_UNAVAILABLE');
      }
      const tenantDb = await TenantDbManager.getConnection(tenant.id, tenant.connectionStringEncrypted);
      let previousTenantGender = row.previousTenantGender;
      await tenantDb.sequelize.transaction(async (transaction) => {
        const { MemberProfile } = tenantDb.models;
        let profile = await MemberProfile.findOne({ where: { userId: row.userId }, transaction, lock: transaction.LOCK?.UPDATE });
        if (!profile) {
          await MemberProfile.create({ userId: row.userId, gender: targetGender }, { transaction });
          return;
        }
        const oldTenantGender = profile.gender || null;
        if (oldTenantGender !== targetGender) {
          previousTenantGender = oldTenantGender;
          await profile.update({ gender: targetGender }, { transaction });
        }
      });
      await row.update({
        targetGender, previousTenantGender, status: 'DONE',
        attempts: Number(row.attempts || 0) + 1, lastError: null,
      });
      result.done += 1;
    } catch (error) {
      // Keep the generic machine code only; never persist a connection string or SQL text.
      await row.update({ status: 'PENDING', attempts: Number(row.attempts || 0) + 1, lastError: error?.message === 'TENANT_UNAVAILABLE' ? 'TENANT_UNAVAILABLE' : 'TENANT_SYNC_FAILED' }).catch(() => {});
      result.pending += 1;
    }
  }
  return result;
};

const effectiveGenderForAudience = async (tenantModels, userId, { staffManaged = false, gymGender = null } = {}) => {
  const account = await User.findByPk(userId, { attributes: ['id', 'gender', 'contactless', 'claimedAt'] });
  const unclaimed = account && account.contactless && !account.claimedAt;
  if (account && !unclaimed) return account.gender || null;
  if (staffManaged) {
    if (gymGender) return gymGender;
    const membership = userId && tenantModels.MemberSubscription
      ? await tenantModels.MemberSubscription.findOne({ where: { userId }, attributes: ['gymGender'], order: [['updatedAt', 'DESC']] })
      : null;
    if (membership?.gymGender) return membership.gymGender;
  }
  const profile = userId && await tenantModels.MemberProfile.findOne({ where: { userId }, attributes: ['gender'] });
  return profile?.gender || null;
};

module.exports = { GENDERS, normalizeStoredGender, setAccountGender, snapshotTenantGender, processUserGenderSync, effectiveGenderForAudience };
