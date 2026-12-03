#!/usr/bin/env node
/**
 * SELECT-only NEW-420 migration report. It deliberately does not run migrations
 * and works against both pre-034 and post-034 tenant schemas.
 */
require('dotenv').config();
const { Op, QueryTypes } = require('sequelize');
const { Tenant } = require('../src/models/platform');
const TenantDbManager = require('../src/database/TenantDbManager');

const arg = process.argv.indexOf('--organization-code');
const organizationCode = arg >= 0 ? process.argv[arg + 1] : null;
if (!organizationCode) throw new Error('usage: node scripts/report-membership-backfill.js --organization-code CODE');

async function main() {
  const tenant = await Tenant.findOne({ where: { organizationCode }, attributes: ['id', 'organizationCode', 'connectionStringEncrypted'] });
  if (!tenant) throw new Error('organization not found');
  const db = await TenantDbManager.getConnection(tenant.id, tenant.connectionStringEncrypted);
  const q = (sql, replacements) => db.sequelize.query(sql, { type: QueryTypes.SELECT, replacements });
  const cols = await q("SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'member_subscriptions'");
  const hasActivation = cols.some((c) => c.name === 'activated_at');
  const activationExpr = hasActivation
    ? 'ms.activated_at IS NOT NULL'
    : "(ms.status IN ('ACTIVE','EXPIRED') OR EXISTS (SELECT 1 FROM payments p0 WHERE p0.reference_entity_id = ms.id AND p0.status = 'COMPLETED'))";
  const candidateRule = hasActivation
    ? "(ms.activated_at IS NULL AND (ms.status IN ('ACTIVE','EXPIRED') OR EXISTS (SELECT 1 FROM payments p0 WHERE p0.reference_entity_id = ms.id AND p0.status = 'COMPLETED')))"
    : "(ms.status IN ('ACTIVE','EXPIRED') OR EXISTS (SELECT 1 FROM payments p0 WHERE p0.reference_entity_id = ms.id AND p0.status = 'COMPLETED'))";

  const [activationCandidates, leavingMembers, countedPayments, stoppedPayments, dayTotals, weekTotals, monthTotals, closedChanges] = await Promise.all([
    q(`SELECT ms.id, CASE WHEN ms.status IN ('ACTIVE','EXPIRED') THEN 'status_ACTIVE_or_EXPIRED' ELSE 'completed_or_verified_payment' END AS rule
        FROM member_subscriptions ms WHERE ${candidateRule}`),
    q(`SELECT DISTINCT ms.user_id AS id FROM member_subscriptions ms
        WHERE ${hasActivation ? 'ms.activated_at IS NULL AND' : ''} NOT EXISTS (SELECT 1 FROM member_subscriptions m2 WHERE m2.user_id = ms.user_id AND m2.branch_id = ms.branch_id AND ${activationExpr.replace('ms.', 'm2.')})`),
    q("SELECT id FROM payments WHERE status IN ('STAFF_COLLECTED','COMPLETED')"),
    q("SELECT id FROM payments WHERE status NOT IN ('STAFF_COLLECTED','COMPLETED')"),
    q("SELECT business_date AS day, SUM(CASE WHEN status IN ('STAFF_COLLECTED','COMPLETED') THEN amount ELSE 0 END) AS beforeRule, SUM(CASE WHEN status IN ('STAFF_COLLECTED','COMPLETED') THEN amount ELSE 0 END) AS afterRule FROM payments GROUP BY business_date ORDER BY business_date"),
    q("SELECT YEARWEEK(business_date, 3) AS week, SUM(CASE WHEN status IN ('STAFF_COLLECTED','COMPLETED') THEN amount ELSE 0 END) AS beforeRule, SUM(CASE WHEN status IN ('STAFF_COLLECTED','COMPLETED') THEN amount ELSE 0 END) AS afterRule FROM payments GROUP BY YEARWEEK(business_date, 3) ORDER BY week"),
    q("SELECT DATE_FORMAT(business_date, '%Y-%m') AS month, SUM(CASE WHEN status IN ('STAFF_COLLECTED','COMPLETED') THEN amount ELSE 0 END) AS beforeRule, SUM(CASE WHEN status IN ('STAFF_COLLECTED','COMPLETED') THEN amount ELSE 0 END) AS afterRule FROM payments GROUP BY DATE_FORMAT(business_date, '%Y-%m') ORDER BY month"),
    q("SELECT ld.id, ld.business_date AS day, COALESCE(ld.closed_expected_total, 0) AS storedTotal, COALESCE(x.total, 0) AS afterRule FROM ledger_days ld LEFT JOIN (SELECT branch_id, business_date, SUM(CASE WHEN status IN ('STAFF_COLLECTED','COMPLETED') THEN amount ELSE 0 END) total FROM payments GROUP BY branch_id, business_date) x ON x.branch_id = ld.branch_id AND x.business_date = ld.business_date WHERE ld.status = 'CLOSED' AND COALESCE(ld.closed_expected_total, 0) <> COALESCE(x.total, 0)")
  ]);

  console.log(JSON.stringify({ dryRun: true, organizationCode, schema: hasActivation ? '034-or-later' : 'pre-034', activationCandidates: { count: activationCandidates.length, ids: activationCandidates.map((x) => x.id), rules: activationCandidates.reduce((a, x) => { a[x.rule] = (a[x.rule] || 0) + 1; return a; }, {}) }, peopleLeavingMembers: { count: leavingMembers.length, ids: leavingMembers.map((x) => x.id) }, paymentsCountedAsCollectedAndVerified: { count: countedPayments.length, ids: countedPayments.map((x) => x.id) }, paymentsStoppedCounting: { count: stoppedPayments.length, ids: stoppedPayments.map((x) => x.id) }, totals: { day: dayTotals, week: weekTotals, month: monthTotals }, closedDaysChanged: { count: closedChanges.length, ids: closedChanges.map((x) => x.id), rows: closedChanges } }, null, 2));
  await db.sequelize.close().catch(() => {});
}

if (require.main === module) main().catch((err) => { console.error(`Backfill report failed: ${err.message}`); process.exitCode = 1; });
module.exports = { main };
