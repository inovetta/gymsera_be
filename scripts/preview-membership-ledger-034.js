#!/usr/bin/env node
/** SELECT-only migration 034 preview. Prints organization codes and counts, never names or values. */
require('dotenv').config();
const { Tenant } = require('../src/models/platform');
const TenantDbManager = require('../src/database/TenantDbManager');

async function main() {
  const tenants = await Tenant.findAll({ where: { connectionStringEncrypted: { [require('sequelize').Op.ne]: null } }, attributes: ['id', 'organizationCode', 'connectionStringEncrypted'] });
  const report = [];
  for (const tenant of tenants) {
    const db = await TenantDbManager.getConnection(tenant.id, tenant.connectionStringEncrypted);
    const [rows] = await db.sequelize.query(`SELECT
      SUM(activated_at IS NULL AND status IN ('ACTIVE','EXPIRED')) AS activeWithoutMarker,
      SUM(activated_at IS NULL AND EXISTS (SELECT 1 FROM payments p WHERE p.reference_entity_id = member_subscriptions.id AND p.status = 'COMPLETED')) AS completedPaymentBackfill,
      SUM(status IN ('ACTIVE','EXPIRED') AND activated_at IS NOT NULL) AS alreadyMarked,
      (SELECT COUNT(*) FROM payments WHERE status = 'COMPLETED' AND created_by_role IN ('GYM_HOST','STAFF','ADMIN')) AS completedStaffPayments
      FROM member_subscriptions`);
    report.push({ organizationCode: tenant.organizationCode, ...(rows[0] || {}) });
    await db.sequelize.close().catch(() => {});
  }
  console.log(JSON.stringify({ dryRun: true, tenants: report }, null, 2));
}
if (require.main === module) main().catch((err) => { console.error(`Preview failed: ${err.message}`); process.exitCode = 1; });
module.exports = { main };
