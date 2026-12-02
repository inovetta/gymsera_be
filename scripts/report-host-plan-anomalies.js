#!/usr/bin/env node
/**
 * NEW-359: read-only, cross-tenant membership-plan anomaly report.
 *
 * Output is one JSON line per business and contains identifiers, counts and
 * plan IDs only. It never prints names, people, database names, credentials,
 * connection strings or raw error messages. It changes nothing.
 *
 * Usage: node scripts/report-host-plan-anomalies.js
 */
require('dotenv').config();
const { Sequelize, QueryTypes } = require('sequelize');
const dbConfig = require('../src/config/database.config');
const { decrypt } = require('../src/utils/crypto.utils');

const READ_QUERIES = Object.freeze({
  organizations: `SELECT id, first_branch_draft_json AS firstBranchDraft,
                         connection_string_encrypted AS encryptedConnection
                  FROM organizations
                  WHERE status = 'ACTIVE'
                    AND connection_string_encrypted IS NOT NULL
                    AND connection_string_encrypted <> 'PENDING_PROVISIONING'
                  ORDER BY id`,
  businesses: 'SELECT id, created_at AS createdAt FROM businesses ORDER BY created_at, id',
  plans: `SELECT id, business_id AS businessId, branch_id AS branchId, name,
                 duration_type AS durationType, duration_value AS durationValue,
                 price, joining_fee AS joiningFee
          FROM membership_plans
          ORDER BY business_id, id`,
});

const normalizeType = (value) => {
  const raw = String(value || 'MONTHLY').toUpperCase();
  if (['DAILY', 'WEEKLY', 'MONTHLY', 'QUARTERLY', 'YEARLY'].includes(raw)) return raw;
  if (raw.includes('DAY')) return 'DAILY';
  if (raw.includes('WEEK')) return 'WEEKLY';
  if (raw.includes('QUART')) return 'QUARTERLY';
  if (raw.includes('YEAR') || raw.includes('ANNUAL')) return 'YEARLY';
  return 'MONTHLY';
};

const cents = (value) => Math.round(Number(value || 0) * 100);
const draftPackages = (draft) => {
  let value = draft;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { value = {}; }
  }
  return Array.isArray(value?.packages) ? value.packages : [];
};

const cameFromBecomeHost = (plan, firstBusinessId, packages) => {
  if (!firstBusinessId || plan.businessId !== firstBusinessId) return false;
  return packages.some((pkg) =>
    String(pkg?.name || '').trim() === String(plan.name || '').trim()
    && cents(pkg?.price) === cents(plan.price)
    && normalizeType(pkg?.durationType) === normalizeType(plan.durationType)
    && (parseInt(pkg?.durationValue, 10) || 1) === (parseInt(plan.durationValue, 10) || 1));
};

const classifyPlans = ({ organizationId, businesses, plans, firstBranchDraft }) => {
  const firstBusinessId = businesses[0]?.id || null;
  const packages = draftPackages(firstBranchDraft);
  const byBusiness = new Map(businesses.map((business) => [business.id, []]));
  for (const plan of plans) {
    if (!byBusiness.has(plan.businessId)) byBusiness.set(plan.businessId, []);
    byBusiness.get(plan.businessId).push(plan);
  }

  return [...byBusiness.entries()].map(([gymId, gymPlans]) => {
    const ids = {
      joiningFeeZeroBecomeHost: [],
      quarterlyDurationAbove4: [],
      yearlyDurationAbove1: [],
      weeklyOrDailyDurationAbove12: [],
    };
    for (const plan of gymPlans) {
      const type = normalizeType(plan.durationType);
      const duration = Number(plan.durationValue);
      if (Number(plan.joiningFee) === 0 && Number(plan.price) > 0
        && cameFromBecomeHost(plan, firstBusinessId, packages)) ids.joiningFeeZeroBecomeHost.push(plan.id);
      if (type === 'QUARTERLY' && duration > 4) ids.quarterlyDurationAbove4.push(plan.id);
      if (type === 'YEARLY' && duration > 1) ids.yearlyDurationAbove1.push(plan.id);
      if ((type === 'WEEKLY' || type === 'DAILY') && duration > 12) ids.weeklyOrDailyDurationAbove12.push(plan.id);
    }
    for (const values of Object.values(ids)) values.sort();
    return {
      organizationId,
      gymId,
      counts: Object.fromEntries(Object.entries(ids).map(([key, values]) => [key, values.length])),
      planIds: ids,
    };
  });
};

const connection = (configOrUrl) => new Sequelize(
  ...(typeof configOrUrl === 'string'
    ? [configOrUrl]
    : [configOrUrl.database, configOrUrl.username, configOrUrl.password, {
      host: configOrUrl.host, port: configOrUrl.port, dialect: 'mysql', logging: false,
      pool: { max: 1, min: 0, acquire: 20000, idle: 1000 },
    }]),
  ...(typeof configOrUrl === 'string'
    ? [{ dialect: 'mysql', logging: false, pool: { max: 1, min: 0, acquire: 20000, idle: 1000 } }]
    : [])
);

const makeReadOnly = (sequelize) => sequelize.query('SET SESSION TRANSACTION READ ONLY');

const runReport = async ({ output = console.log, errorOutput = console.error } = {}) => {
  const platform = connection(dbConfig.platform);
  let organizations = [];
  let scanned = 0;
  let failed = 0;
  try {
    await makeReadOnly(platform);
    organizations = await platform.query(READ_QUERIES.organizations, { type: QueryTypes.SELECT });
    for (const organization of organizations) {
      let tenant = null;
      try {
        tenant = connection(decrypt(organization.encryptedConnection));
        await makeReadOnly(tenant);
        const [businesses, plans] = await Promise.all([
          tenant.query(READ_QUERIES.businesses, { type: QueryTypes.SELECT }),
          tenant.query(READ_QUERIES.plans, { type: QueryTypes.SELECT }),
        ]);
        for (const row of classifyPlans({
          organizationId: organization.id,
          businesses,
          plans,
          firstBranchDraft: organization.firstBranchDraft,
        })) output(JSON.stringify(row));
        scanned += 1;
      } catch {
        failed += 1;
        errorOutput(JSON.stringify({ organizationId: organization.id, scanFailedCount: 1, planIds: [] }));
      } finally {
        if (tenant) await tenant.close().catch(() => {});
      }
    }
    output(JSON.stringify({ summary: { organizationsScanned: scanned, organizationsFailed: failed } }));
    return { organizationsScanned: scanned, organizationsFailed: failed };
  } finally {
    await platform.close().catch(() => {});
  }
};

if (require.main === module) {
  runReport().catch(() => {
    console.error(JSON.stringify({ fatalScanFailureCount: 1, planIds: [] }));
    process.exitCode = 1;
  });
}

module.exports = { READ_QUERIES, classifyPlans, runReport };
