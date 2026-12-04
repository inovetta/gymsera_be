#!/usr/bin/env node
/** Read-only NEW-420 tenant audit. Prints ids and counts only; never updates data. */
require('dotenv').config();
const { Tenant } = require('../src/models/platform');
const TenantDbManager = require('../src/database/TenantDbManager');
const { QueryTypes } = require('sequelize');

const organizationCode = process.argv[2];
if (!organizationCode) throw new Error('usage: node scripts/audit-membership-ledger.js ORGANIZATION_CODE');

async function main() {
  const tenant = await Tenant.findOne({ where: { organizationCode }, attributes: ['id', 'connectionStringEncrypted'] });
  if (!tenant) throw new Error('organization not found');
  const db = await TenantDbManager.getConnection(tenant.id, tenant.connectionStringEncrypted);
  const q = (sql) => db.sequelize.query(sql, { type: QueryTypes.SELECT });
  const [badMembers, missingMembers, badLedger, mismatches, badRequests] = await Promise.all([
    q('SELECT DISTINCT user_id AS id FROM member_subscriptions WHERE activated_at IS NULL AND status IN (\'ACTIVE\',\'EXPIRED\')'),
    q(`SELECT DISTINCT ms.user_id AS id
       FROM member_subscriptions ms
       LEFT JOIN member_profiles mp ON mp.user_id = ms.user_id
       WHERE ms.activated_at IS NOT NULL AND mp.user_id IS NULL`),
    q("SELECT id FROM payments WHERE status NOT IN ('STAFF_COLLECTED','COMPLETED','PENDING','FAILED','REFUNDED','EXPIRED','CANCELLED')"),
    q(`SELECT ld.id FROM ledger_days ld LEFT JOIN payments p ON p.branch_id = ld.branch_id AND p.business_date = ld.business_date
       WHERE ld.status = 'CLOSED' GROUP BY ld.id, ld.closed_expected_total, ld.closed_verified_total
       HAVING COALESCE(SUM(CASE WHEN p.status IN ('STAFF_COLLECTED','COMPLETED') THEN p.amount ELSE 0 END), 0) <> COALESCE(ld.closed_expected_total, 0)
          OR COALESCE(SUM(CASE WHEN p.status = 'COMPLETED' THEN p.amount ELSE 0 END), 0) <> COALESCE(ld.closed_verified_total, 0)`),
    q(`SELECT id FROM member_subscriptions WHERE new_member_request = 1
       AND (created_by_role IN ('HOST','GYM_HOST','STAFF','ADMIN') OR activated_at IS NOT NULL)`),
  ]);
  console.log(JSON.stringify({ organizationCode, healthy: [badMembers, missingMembers, badLedger, mismatches, badRequests].every((x) => x.length === 0), counts: { membersWithoutActivation: badMembers.length, activatedMissingFromMembers: missingMembers.length, invalidLedgerEntries: badLedger.length, totalsMismatches: mismatches.length, invalidNewMemberRequests: badRequests.length }, ids: { membersWithoutActivation: badMembers.map((x) => x.id), invalidLedgerEntries: badLedger.map((x) => x.id), totalsMismatches: mismatches.map((x) => x.id), invalidNewMemberRequests: badRequests.map((x) => x.id) } }, null, 2));
  await db.sequelize.close().catch(() => {});
}

if (require.main === module) main().catch((err) => { console.error(`Audit failed: ${err.message}`); process.exitCode = 1; });
module.exports = { main };
