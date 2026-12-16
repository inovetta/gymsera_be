const { Op } = require('sequelize');
const TenantDbManager = require('../database/TenantDbManager');
const { Tenant } = require('../models/platform');
const { withDistributedLock } = require('../utils/distributed-lock');

const processTenantReferrals = async (tenantDb, { now = new Date() } = {}) => require('../services/referral.service').expireInvitations(tenantDb, { now });

const runReferralExpiry = async ({ now = new Date() } = {}) => withDistributedLock('cron:referral-expiry', 300000, async () => {
  const tenants = await Tenant.findAll({ where: { status: 'ACTIVE', connectionStringEncrypted: { [Op.ne]: null } }, attributes: ['id', 'connectionStringEncrypted'] });
  const totals = { tenants: 0, expiredPending: 0, releasedReserved: 0, errors: 0 };
  for (const tenant of tenants) {
    if (!tenant.connectionStringEncrypted || tenant.connectionStringEncrypted === 'PENDING_PROVISIONING') continue;
    try {
      const tenantDb = await TenantDbManager.getConnection(tenant.id, tenant.connectionStringEncrypted);
      const result = await processTenantReferrals(tenantDb, { now });
      totals.tenants += 1; totals.expiredPending += result.expiredPending; totals.releasedReserved += result.releasedReserved;
    } catch (err) {
      totals.errors += 1;
      console.error(`[ReferralExpiry] Tenant ${tenant.id}:`, err.message);
    }
  }
  return totals;
});

module.exports = { processTenantReferrals, runReferralExpiry };
