const { Op } = require('sequelize');
const { User, UserGymMembership, Tenant, UserGenderChange, UserGenderSync } = require('../models/platform');
const TenantDbManager = require('../database/TenantDbManager');
const crypto = require('crypto');

const GENDERS = Object.freeze(['MALE', 'FEMALE', 'OTHER']);
const SYNC_LEASE_MS = 60 * 1000;
const activeGenderSyncPromises = new Set();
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
      const sync = await UserGenderSync.findOne({ where: { userId, organizationId }, transaction, lock: transaction.LOCK?.UPDATE });
      if (sync) {
        await sync.update({
          targetGender: gender, version: Number(sync.version || 0) + 1, status: 'PENDING',
          leaseUntil: null, leaseToken: null, lastError: null, updatedAt: now,
        }, { transaction });
      } else {
        await UserGenderSync.create({
          userId, organizationId, targetGender: gender, version: 1, status: 'PENDING',
          leaseUntil: null, leaseToken: null, lastError: null, updatedAt: now,
        }, { transaction });
      }
    }
    return { changed: true, hasMemberships: memberships.length > 0 };
  });
  if (changed.changed && changed.hasMemberships) scheduleUserGenderSync({ userId });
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

const affectedCount = (result) => Array.isArray(result) ? Number(result[0] || 0) : Number(result || 0);

const processUserGenderSync = async ({ userId = null, limit = 100, now = () => new Date() } = {}) => {
  const currentTime = now();
  const rows = await UserGenderSync.findAll({
    where: {
      ...(userId ? { userId } : {}),
      [Op.or]: [
        { status: { [Op.in]: ['PENDING', 'FAILED'] } },
        { status: 'PROCESSING', leaseUntil: { [Op.lte]: currentTime } },
      ],
    },
    order: [['updatedAt', 'ASC'], ['id', 'ASC']], limit: Math.max(1, Math.min(500, Number(limit) || 100)),
  });
  const result = { attempted: rows.length, done: 0, pending: 0 };
  for (const candidate of rows) {
    let rowId = candidate.id;
    let passes = 0;
    while (rowId && passes++ < 100) {
      const row = await UserGenderSync.findByPk(rowId);
      if (!row) break;
      if (row.status === 'DONE') break;
      if (row.status === 'PROCESSING' && row.leaseUntil && new Date(row.leaseUntil) > now()) break;
      const version = Number(row.version || 1);
      const leaseToken = crypto.randomUUID();
      const leaseUntil = new Date(now().getTime() + SYNC_LEASE_MS);
      const claimed = await UserGenderSync.update({
        status: 'PROCESSING', leaseUntil, leaseToken, attempts: Number(row.attempts || 0) + 1,
      }, {
        where: {
          id: row.id, version,
          [Op.or]: [
            { status: { [Op.in]: ['PENDING', 'FAILED'] } },
            { status: 'PROCESSING', leaseUntil: { [Op.lte]: now() } },
          ],
        },
      });
      if (!affectedCount(claimed)) break; // another worker owns the unexpired lease

      let failureCode = null;
      try {
        const outcome = await User.sequelize.transaction(async (platformTransaction) => {
          // The platform outbox lock fences expired workers across tenant I/O. A
          // takeover cannot claim or finish until this guarded write completes.
          const locked = await UserGenderSync.findByPk(row.id, {
            transaction: platformTransaction, lock: platformTransaction.LOCK?.UPDATE,
          });
          const leaseStillOwned = locked && Number(locked.version) === version
            && locked.status === 'PROCESSING' && locked.leaseToken === leaseToken
            && locked.leaseUntil && new Date(locked.leaseUntil) > now();
          if (!leaseStillOwned) {
            if (locked) {
              const latest = await User.findByPk(locked.userId, {
                attributes: ['id', 'gender'], transaction: platformTransaction,
              });
              await UserGenderSync.update({
                targetGender: latest?.gender ?? null,
                version: Number(locked.version || 0) + 1,
                status: 'PENDING', leaseUntil: null, leaseToken: null, lastError: null, updatedAt: now(),
              }, { where: { id: locked.id }, transaction: platformTransaction });
            }
            return 'lost';
          }

          // Read the canonical value only after taking the outbox lock, so the
          // value written cannot predate a queued account change.
          const current = await User.findByPk(locked.userId, {
            attributes: ['id', 'gender', 'contactless', 'claimedAt'], transaction: platformTransaction,
          });
          const targetGender = current?.gender ?? null;
          let previousTenantGender = locked.previousTenantGender || null;
          const linked = await UserGymMembership.findOne({
            where: { userId: locked.userId, organizationId: locked.organizationId },
            attributes: ['id'], transaction: platformTransaction,
          });
          if (linked && !(current?.contactless && !current?.claimedAt)) {
            const tenant = await Tenant.findByPk(locked.organizationId, {
              attributes: ['id', 'connectionStringEncrypted', 'status'], transaction: platformTransaction,
            });
            if (!tenant || tenant.status === 'DELETED' || !tenant.connectionStringEncrypted || tenant.connectionStringEncrypted === 'PENDING_PROVISIONING') {
              failureCode = 'TENANT_UNAVAILABLE';
              throw new Error(failureCode);
            }
            const tenantDb = await TenantDbManager.getConnection(tenant.id, tenant.connectionStringEncrypted);
            await tenantDb.sequelize.transaction(async (tenantTransaction) => {
              const { MemberProfile } = tenantDb.models;
              const profile = await MemberProfile.findOne({ where: { userId: locked.userId }, transaction: tenantTransaction, lock: tenantTransaction.LOCK?.UPDATE });
              if (!profile) await MemberProfile.create({ userId: locked.userId, gender: targetGender }, { transaction: tenantTransaction });
              else {
                const oldTenantGender = profile.gender || null;
                if (oldTenantGender !== targetGender) {
                  previousTenantGender = oldTenantGender;
                  await profile.update({ gender: targetGender }, { transaction: tenantTransaction });
                }
              }
            });
          }
          const completed = await UserGenderSync.update({
            targetGender, previousTenantGender, status: 'DONE', leaseUntil: null,
            leaseToken: null, lastError: null, updatedAt: now(),
          }, { where: { id: locked.id, version, status: 'PROCESSING', leaseToken }, transaction: platformTransaction });
          if (!affectedCount(completed)) {
            const latest = await User.findByPk(locked.userId, {
              attributes: ['id', 'gender'], transaction: platformTransaction,
            });
            await UserGenderSync.update({
              targetGender: latest?.gender ?? null, version: Number(locked.version || 0) + 1,
              status: 'PENDING', leaseUntil: null, leaseToken: null, lastError: null, updatedAt: now(),
            }, { where: { id: locked.id }, transaction: platformTransaction });
            return 'lost';
          }
          return 'done';
        });
        if (outcome === 'done') { result.done += 1; break; }
        // Lost/expired ownership is explicitly re-enqueued under lock. Loop so
        // this worker also repairs it when no other worker is scheduled.
      } catch (_) {
        const failed = await UserGenderSync.update({
          status: 'FAILED', leaseUntil: null, leaseToken: null,
          lastError: failureCode || 'TENANT_SYNC_FAILED', updatedAt: now(),
        }, { where: { id: row.id, version, status: 'PROCESSING', leaseToken } }).catch(() => [0]);
        if (affectedCount(failed)) { result.pending += 1; break; }
        // A newer version is pending; retry it instead of failing it with an old error.
      }
    }
  }
  return result;
};

const scheduleUserGenderSync = ({ userId }) => {
  const promise = processUserGenderSync({ userId }).catch(() => null);
  activeGenderSyncPromises.add(promise);
  promise.finally(() => activeGenderSyncPromises.delete(promise));
  return promise;
};

const drainUserGenderSync = async () => {
  while (activeGenderSyncPromises.size) await Promise.all([...activeGenderSyncPromises]);
};

module.exports = { GENDERS, normalizeStoredGender, setAccountGender, snapshotTenantGender, processUserGenderSync, scheduleUserGenderSync, drainUserGenderSync };
