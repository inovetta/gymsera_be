#!/usr/bin/env node
/** Read-only NEW-423 report: invoices that cannot be branch-filtered. */
require('dotenv').config();
const { Tenant } = require('../src/models/platform');
const TenantDbManager = require('../src/database/TenantDbManager');
const { QueryTypes } = require('sequelize');

async function main() {
  const tenants = await Tenant.findAll({ where: { status: 'ACTIVE' }, attributes: ['id', 'organizationCode', 'connectionStringEncrypted'] });
  const report = [];
  for (const tenant of tenants) {
    const db = await TenantDbManager.getConnection(tenant.id, tenant.connectionStringEncrypted);
    const [row] = await db.sequelize.query(
      'SELECT COUNT(*) AS count FROM invoices WHERE branch_id IS NULL',
      { type: QueryTypes.SELECT }
    );
    report.push({ organizationCode: tenant.organizationCode, nullBranchInvoiceCount: Number(row.count || 0) });
    await db.sequelize.close().catch(() => {});
  }
  console.log(JSON.stringify({ changes: 0, organizations: report }, null, 2));
}

if (require.main === module) main().catch((err) => {
  console.error(`Report failed: ${err.message}`);
  process.exitCode = 1;
});

module.exports = { main };
