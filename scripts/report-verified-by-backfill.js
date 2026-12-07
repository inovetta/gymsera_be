#!/usr/bin/env node
/** Read-only NEW-423 report. Prints counts only; never updates data or secrets. */
require('dotenv').config();
const { Tenant } = require('../src/models/platform');
const TenantDbManager = require('../src/database/TenantDbManager');
const { QueryTypes } = require('sequelize');

const args = process.argv.slice(2);
const flagIndex = args.indexOf('--organization-code');
const organizationCode = flagIndex >= 0 ? args[flagIndex + 1] : args[0];
if (!organizationCode) throw new Error('usage: node scripts/report-verified-by-backfill.js ORGANIZATION_CODE');

async function main() {
  const tenant = await Tenant.findOne({ where: { organizationCode }, attributes: ['id', 'connectionStringEncrypted'] });
  if (!tenant) throw new Error('organization not found');
  const db = await TenantDbManager.getConnection(tenant.id, tenant.connectionStringEncrypted);
  const columns = await db.sequelize.query(
    `SELECT COLUMN_NAME FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'payments'
       AND COLUMN_NAME IN ('verified_by', 'created_by')`,
    { type: QueryTypes.SELECT }
  );
  const available = new Set(columns.map((column) => column.COLUMN_NAME));
  // Migration 034 databases may not yet have the verifier/creator columns.
  // A pre-migration report must remain read-only and useful in that state.
  if (!available.has('verified_by') || !available.has('created_by')) {
    const oldUncollected = await db.sequelize.query(`SELECT p.id AS paymentId, p.reference_entity_id AS subscriptionId
      FROM payments p JOIN member_subscriptions s ON s.id = p.reference_entity_id
      WHERE p.payment_for = 'MEMBERSHIP' AND p.status = 'PENDING'
        AND p.collected_by IS NULL AND p.staff_collected_by IS NULL AND p.collected_at IS NULL
        AND s.status IN ('CANCELLED', 'REJECTED', 'FAILED')`, { type: QueryTypes.SELECT });
    const pendingCollected = await db.sequelize.query(`SELECT id AS paymentId
      FROM payments WHERE status = 'PENDING' AND collected_at IS NOT NULL`, { type: QueryTypes.SELECT });
    const closedExcluded = await db.sequelize.query(`SELECT DISTINCT d.id AS ledgerDayId, d.branch_id AS branchId, d.business_date AS businessDate, p.id AS paymentId
      FROM ledger_days d JOIN payments p ON p.branch_id = d.branch_id AND p.business_date = d.business_date
      WHERE d.status = 'CLOSED' AND p.status = 'PENDING' AND p.collected_at IS NOT NULL`, { type: QueryTypes.SELECT });
    console.log(JSON.stringify({
      organizationCode,
      beforeMissingVerifiedBy: 0,
      eligibleForBackfill: 0,
      changes: 0,
      oldUncollectedCancelled: { count: oldUncollected.length, paymentIds: oldUncollected.map((row) => row.paymentId) },
      pendingCollected: { count: pendingCollected.length, paymentIds: pendingCollected.map((row) => row.paymentId) },
      closedDaysExcludingPendingCollected: { count: closedExcluded.length, rows: closedExcluded },
      columnsAvailable: [...available].sort(),
    }, null, 2));
    await db.sequelize.close().catch(() => {});
    return;
  }
  const [before] = await db.sequelize.query(`SELECT COUNT(*) AS count
    FROM payments WHERE status = 'COMPLETED' AND verified_by IS NULL AND created_by IS NOT NULL`, { type: QueryTypes.SELECT });
  const [eligible] = await db.sequelize.query(`SELECT COUNT(*) AS count
    FROM payments WHERE status = 'COMPLETED' AND verified_by IS NULL AND created_by IS NOT NULL`, { type: QueryTypes.SELECT });
  const oldUncollected = await db.sequelize.query(`SELECT p.id AS paymentId
    FROM payments p JOIN member_subscriptions s ON s.id = p.reference_entity_id
    WHERE p.payment_for = 'MEMBERSHIP' AND p.status = 'PENDING'
      AND p.collected_by IS NULL AND p.staff_collected_by IS NULL AND p.collected_at IS NULL
      AND s.status IN ('CANCELLED', 'REJECTED', 'FAILED')`, { type: QueryTypes.SELECT });
  const pendingCollected = await db.sequelize.query(`SELECT id AS paymentId
    FROM payments WHERE status = 'PENDING' AND collected_at IS NOT NULL`, { type: QueryTypes.SELECT });
  const closedExcluded = await db.sequelize.query(`SELECT DISTINCT d.id AS ledgerDayId, d.branch_id AS branchId, d.business_date AS businessDate, p.id AS paymentId
    FROM ledger_days d JOIN payments p ON p.branch_id = d.branch_id AND p.business_date = d.business_date
    WHERE d.status = 'CLOSED' AND p.status = 'PENDING' AND p.collected_at IS NOT NULL`, { type: QueryTypes.SELECT });
  console.log(JSON.stringify({ organizationCode, beforeMissingVerifiedBy: Number(before.count || 0), eligibleForBackfill: Number(eligible.count || 0), changes: 0, oldUncollectedCancelled: { count: oldUncollected.length, paymentIds: oldUncollected.map((row) => row.paymentId) }, pendingCollected: { count: pendingCollected.length, paymentIds: pendingCollected.map((row) => row.paymentId) }, closedDaysExcludingPendingCollected: { count: closedExcluded.length, rows: closedExcluded } }, null, 2));
  await db.sequelize.close().catch(() => {});
}

if (require.main === module) main().catch((err) => { console.error(`Report failed: ${err.message}`); process.exitCode = 1; });
module.exports = { main };
