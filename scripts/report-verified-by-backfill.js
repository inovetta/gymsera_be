#!/usr/bin/env node
/** Read-only NEW-423 report. Prints counts only; never updates data or secrets. */
require('dotenv').config();
const { Tenant } = require('../src/models/platform');
const TenantDbManager = require('../src/database/TenantDbManager');
const { QueryTypes } = require('sequelize');

const organizationCode = process.argv[2];
if (!organizationCode) throw new Error('usage: node scripts/report-verified-by-backfill.js ORGANIZATION_CODE');

async function main() {
  const tenant = await Tenant.findOne({ where: { organizationCode }, attributes: ['id', 'connectionStringEncrypted'] });
  if (!tenant) throw new Error('organization not found');
  const db = await TenantDbManager.getConnection(tenant.id, tenant.connectionStringEncrypted);
  const [before] = await db.sequelize.query(`SELECT COUNT(*) AS count
    FROM payments WHERE status = 'COMPLETED' AND verified_by IS NULL AND created_by IS NOT NULL`, { type: QueryTypes.SELECT });
  const [eligible] = await db.sequelize.query(`SELECT COUNT(*) AS count
    FROM payments WHERE status = 'COMPLETED' AND verified_by IS NULL AND created_by IS NOT NULL`, { type: QueryTypes.SELECT });
  console.log(JSON.stringify({ organizationCode, beforeMissingVerifiedBy: Number(before.count || 0), eligibleForBackfill: Number(eligible.count || 0), changes: 0 }, null, 2));
  await db.sequelize.close().catch(() => {});
}

if (require.main === module) main().catch((err) => { console.error(`Report failed: ${err.message}`); process.exitCode = 1; });
module.exports = { main };
