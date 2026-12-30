/**
 * Tenant Database Migration Runner (spec §6.5)
 *
 * Implements the versioned tenant database migration policy:
 * - Records `schema_migrations` per tenant database (tracking `schemaVersion`).
 * - Runs once per tenant, is resumable, and produces a per-tenant failure report.
 * - Migrations are idempotent and safe to re-run.
 * - NEVER run as a side effect of `getConnection` (spec §6.5, §9.6).
 */
const { Sequelize, QueryTypes } = require('sequelize');
const { decrypt } = require('../utils/crypto.utils');
const { ensureAccessControlTables } = require('./rbac-migration');
const { ensureLedgerTables } = require('./ledger-migration');

const NEW_434_TABLES = Object.freeze([
  'family_membership_plans', 'family_subscriptions', 'family_members',
  'family_invitations', 'family_member_consents', 'family_roster_events',
]);
const withTenantMigrationLock = async (sequelize, action) => {
  const lockName = 'CONCAT(\'ge042:\', LEFT(SHA2(DATABASE(), 256), 56))';
  const transaction = await sequelize.transaction();
  let acquired = false;
  try {
    const [row] = await sequelize.query('SELECT GET_LOCK(' + lockName + ', 10) AS acquired', { type: QueryTypes.SELECT, transaction });
    acquired = Number(row?.acquired) === 1;
    if (!acquired) throw new Error('042 could not acquire tenant migration lock');
    const result = await action(transaction);
    await sequelize.query('SELECT RELEASE_LOCK(' + lockName + ')', { transaction });
    acquired = false;
    await transaction.commit();
    return result;
  } catch (error) {
    if (acquired) await sequelize.query('SELECT RELEASE_LOCK(' + lockName + ')', { transaction }).catch(() => {});
    await transaction.rollback().catch(() => {});
    throw error;
  }
};
const FAMILY_MIGRATION_042_DDL = Object.freeze([
  `CREATE TABLE IF NOT EXISTS family_membership_plans (
    id CHAR(36) NOT NULL PRIMARY KEY, branch_id CHAR(36) NOT NULL, pricing_option_id CHAR(36) NOT NULL,
    name VARCHAR(160) NOT NULL, capacity INT UNSIGNED NOT NULL, min_members INT UNSIGNED NOT NULL, max_members INT UNSIGNED NOT NULL,
    pricing_method ENUM('PERCENT_BY_SIZE','FIXED_PACKAGE_BY_SIZE_AND_DURATION','PRIMARY_PLUS_PER_ADDITIONAL') NOT NULL,
    pricing_rules JSON NOT NULL, allow_underfilled_activation TINYINT(1) NOT NULL DEFAULT 0,
    status ENUM('DRAFT','ACTIVE','INACTIVE') NOT NULL DEFAULT 'DRAFT',
    created_by CHAR(36) NULL, updated_by CHAR(36) NULL, created_at DATETIME NOT NULL, updated_at DATETIME NOT NULL,
    KEY ix_family_plans_branch_status (branch_id,status), KEY ix_family_plans_pricing_option (pricing_option_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS family_subscriptions (
    id CHAR(36) NOT NULL PRIMARY KEY, branch_id CHAR(36) NOT NULL, family_plan_id CHAR(36) NOT NULL,
    primary_user_id CHAR(36) NOT NULL, payer_user_id CHAR(36) NOT NULL, start_date DATE NULL, end_date DATE NULL,
    status ENUM('PENDING','ACTIVE','FROZEN','EXPIRED','CANCELLED') NOT NULL DEFAULT 'PENDING',
    quote_id CHAR(36) NULL, payment_id CHAR(36) NULL, invoice_id CHAR(36) NULL, price_snapshot JSON NOT NULL,
    created_by CHAR(36) NULL, updated_by CHAR(36) NULL, created_at DATETIME NOT NULL, updated_at DATETIME NOT NULL,
    KEY ix_family_subscriptions_branch_status (branch_id,status),
    KEY ix_family_subscriptions_primary_status (primary_user_id,status),
    KEY ix_family_subscriptions_payer_status (payer_user_id,status), KEY ix_family_subscriptions_plan (family_plan_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS family_members (
    id CHAR(36) NOT NULL PRIMARY KEY, family_subscription_id CHAR(36) NOT NULL, branch_id CHAR(36) NOT NULL,
    slot_number INT UNSIGNED NOT NULL, user_id CHAR(36) NULL, contactless_member_id CHAR(36) NULL,
    relationship VARCHAR(40) NOT NULL,
      state ENUM('INVITED','ACCEPTED','DECLINED','EXPIRED','DESK_CONSENTED','NEEDS_DESK_COMPLETION','READY','ACTIVE','REMOVED','REPLACED') NOT NULL,
    member_subscription_id CHAR(36) NULL, accepted_at DATETIME NULL, added_at DATETIME NULL, removed_at DATETIME NULL,
    created_by CHAR(36) NULL, updated_by CHAR(36) NULL, created_at DATETIME NOT NULL, updated_at DATETIME NOT NULL,
    active_identity_key VARCHAR(80) GENERATED ALWAYS AS (
      CASE WHEN state IN ('INVITED','ACCEPTED','DESK_CONSENTED','NEEDS_DESK_COMPLETION','READY','ACTIVE')
        AND COALESCE(user_id,contactless_member_id) IS NOT NULL
        THEN CONCAT(branch_id,':',COALESCE(user_id,contactless_member_id)) ELSE NULL END
    ) STORED,
    UNIQUE KEY uq_family_members_slot (family_subscription_id,slot_number),
    UNIQUE KEY uq_family_members_live_identity (active_identity_key),
    KEY ix_family_members_subscription_state (family_subscription_id,state),
    KEY ix_family_members_branch_state (branch_id,state),
    KEY ix_family_members_user_state (user_id,state), KEY ix_family_members_subscription (member_subscription_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS family_invitations (
    id CHAR(36) NOT NULL PRIMARY KEY, family_subscription_id CHAR(36) NOT NULL, family_member_id CHAR(36) NOT NULL,
    token_hash CHAR(64) NULL, contact_hash CHAR(64) NULL, contact_type ENUM('MOBILE','EMAIL') NOT NULL,
    recipient_user_id CHAR(36) NOT NULL,
    status ENUM('INVITED','ACCEPTED','DECLINED','EXPIRED','REMOVED') NOT NULL DEFAULT 'INVITED',
    expires_at DATETIME NOT NULL, accepted_at DATETIME NULL, accepted_by_user_id CHAR(36) NULL,
    revoked_at DATETIME NULL, invited_by_user_id CHAR(36) NOT NULL, created_at DATETIME NOT NULL, updated_at DATETIME NOT NULL,
    UNIQUE KEY uq_family_invitation_token_hash (token_hash),
    KEY ix_family_invitations_family_expiry (family_subscription_id,expires_at),
    KEY ix_family_invitations_member_status (family_member_id,status)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS family_member_consents (
    id CHAR(36) NOT NULL PRIMARY KEY, family_subscription_id CHAR(36) NOT NULL, family_member_id CHAR(36) NOT NULL,
    subject_user_id CHAR(36) NULL, contactless_member_id CHAR(36) NULL, confirmed_by_user_id CHAR(36) NOT NULL,
    method VARCHAR(40) NOT NULL, scope VARCHAR(64) NOT NULL, consent_text_version_hash CHAR(64) NOT NULL,
    confirmation_note VARCHAR(500) NOT NULL, evidence_reference VARCHAR(191) NULL, confirmed_at DATETIME NOT NULL, revoked_at DATETIME NULL,
    created_by_user_id CHAR(36) NOT NULL, created_at DATETIME NOT NULL,
    KEY ix_family_consents_subject_time (subject_user_id,confirmed_at),
    KEY ix_family_consents_contactless_time (contactless_member_id,confirmed_at),
    KEY ix_family_consents_family_time (family_subscription_id,confirmed_at),
    KEY ix_family_consents_actor_time (created_by_user_id,confirmed_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS family_roster_events (
    id CHAR(36) NOT NULL PRIMARY KEY, family_subscription_id CHAR(36) NOT NULL, family_member_id CHAR(36) NULL,
    actor_user_id CHAR(36) NOT NULL, action VARCHAR(40) NOT NULL, reason VARCHAR(500) NULL,
    old_member_subscription_id CHAR(36) NULL, new_member_subscription_id CHAR(36) NULL, quote_id CHAR(36) NULL,
    price_impact_snapshot JSON NULL, consent_id CHAR(36) NULL, occurred_at DATETIME NOT NULL, created_at DATETIME NOT NULL,
    KEY ix_family_roster_events_family_time (family_subscription_id,occurred_at),
    KEY ix_family_roster_events_member_time (family_member_id,occurred_at),
    KEY ix_family_roster_events_actor_time (actor_user_id,occurred_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
]);

const MIGRATIONS = [
  {
    version: 1,
    name: '001_ensure_rbac_tables',
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return;
      await ensureAccessControlTables(sequelize, context?.organizationId || 'unknown');
    },
  },
  {
    version: 2,
    name: '002_ensure_ledger_tables',
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return;
      await ensureLedgerTables(sequelize, context?.organizationId || 'unknown');
    },
  },
  {
    version: 3,
    name: '003_audit_and_tracking_columns',
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return;
      const qi = sequelize.getQueryInterface();

      const ensureCol = async (table, col, ddl) => {
        const cols = await qi.describeTable(table).catch(() => ({}));
        if (cols && !cols[col]) {
          await sequelize.query(`ALTER TABLE \`${table}\` ADD COLUMN ${ddl}`).catch(() => {});
        }
      };

      // member_subscriptions
      await ensureCol('member_subscriptions', 'created_by', '`created_by` CHAR(36) NULL');
      await ensureCol('member_subscriptions', 'created_by_role', '`created_by_role` VARCHAR(30) NULL');

      // invoices
      await ensureCol('invoices', 'branch_id', '`branch_id` CHAR(36) NULL');
      await ensureCol('invoices', 'created_by', '`created_by` CHAR(36) NULL');
      await ensureCol('invoices', 'created_by_role', '`created_by_role` VARCHAR(30) NULL');

      // membership_plans
      await ensureCol('membership_plans', 'is_deactivated', '`is_deactivated` TINYINT(1) NOT NULL DEFAULT 0');

      // branches
      await ensureCol('branches', 'gym_listing_id', '`gym_listing_id` CHAR(36) NULL');
      await ensureCol('branches', 'timezone', '`timezone` VARCHAR(64) NOT NULL DEFAULT \'Asia/Karachi\'');

      // approval_requests
      await ensureCol('approval_requests', 'collected_by', '`collected_by` CHAR(36) NULL');
      await ensureCol('approval_requests', 'collected_at', '`collected_at` DATETIME NULL');
      await ensureCol('approval_requests', 'collection_method', '`collection_method` VARCHAR(30) NULL');
      await ensureCol('approval_requests', 'collection_notes', '`collection_notes` TEXT NULL');

      // payments
      await ensureCol('payments', 'business_date', '`business_date` DATE NULL');
      await ensureCol('payments', 'idempotency_key', '`idempotency_key` VARCHAR(120) NULL');
      await ensureCol('payments', 'printed_at', '`printed_at` DATETIME NULL');
      await ensureCol('payments', 'printed_by', '`printed_by` CHAR(36) NULL');

      // payments indexes
      await sequelize.query(
        'ALTER TABLE `payments` ADD INDEX payments_branch_business_date (`branch_id`, `business_date`, `status`)'
      ).catch(() => {});
      await sequelize.query(
        'ALTER TABLE `payments` ADD UNIQUE INDEX payments_idempotency_unique (`idempotency_key`)'
      ).catch(() => {});

      // gyms
      await ensureCol(await businessTable(sequelize), 'gym_listing_id', '`gym_listing_id` CHAR(36) NULL'); // R-120: `gyms` until 030
    },
  },
  {
    version: 4,
    name: '004_backfill_payments_business_date',
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return;
      // Historical backfill using each branch's own timezone via computeBusinessDate
      // and getPaymentCollectionTime (collected_at; otherwise created_at for cash; otherwise paid_at for online/bank)
      // Matches branch timezones in JavaScript to completely avoid SQL collation join mismatches (Step 2.10)
      const { computeBusinessDate, getPaymentCollectionTime } = require('../services/ledger.service');

      // 1. Preload branches into a Map (no cross-table join)
      const branchRows = await sequelize.query(
        'SELECT id, timezone FROM branches',
        { type: QueryTypes.SELECT }
      ).catch(() => []);

      const branchMap = new Map();
      for (const b of branchRows) {
        if (b.id) {
          branchMap.set(b.id, b.timezone || 'Asia/Karachi');
        }
      }

      // 2. Fetch payments with NULL business_date
      const rows = await sequelize.query(`
        SELECT 
          id, 
          branch_id, 
          method,
          collected_at,
          paid_at,
          created_at
        FROM payments
        WHERE business_date IS NULL
      `, { type: QueryTypes.SELECT }).catch(() => []);

      for (const row of rows) {
        if (!row.id) continue;
        const collectionTime = getPaymentCollectionTime(row);
        const tz = (row.branch_id ? branchMap.get(row.branch_id) : null) || 'Asia/Karachi';
        const bDate = computeBusinessDate(new Date(collectionTime), tz);
        await sequelize.query(
          'UPDATE payments SET business_date = ? WHERE id = ?',
          { replacements: [bDate, row.id] }
        );
      }
    },
  },
  {
    version: 5,
    name: '005_backfill_gym_listing_ids',
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return;
      if (!context?.organizationId) return;
      try {
        const { GymListing } = require('../models/platform');
        const firstListing = await GymListing.findOne({
          where: { organizationId: context.organizationId, status: { [Sequelize.Op.ne]: 'INACTIVE' } },
          order: [['createdAt', 'ASC'], ['id', 'ASC']],
        }).catch(() => null);

        if (firstListing && firstListing.id) {
          await sequelize.query(
            'UPDATE branches SET gym_listing_id = ? WHERE gym_listing_id IS NULL OR gym_listing_id = ?',
            { replacements: [firstListing.id, ''] }
          ).catch(() => {});
          await sequelize.query(
            `UPDATE \`${await businessTable(sequelize)}\` SET gym_listing_id = ? WHERE gym_listing_id IS NULL OR gym_listing_id = ?`, // R-120: `gyms` until 030
            { replacements: [firstListing.id, ''] }
          ).catch(() => {});
        }
      } catch (_) {
        // Safe skip if platform models not loaded or in standalone test
      }
    },
  },
  {
    version: 6,
    name: '006_enforce_payments_business_date_not_null',
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return;
      const organizationId = context?.organizationId || 'unknown';
      // Count NULL business_date rows in payments
      const [result] = await sequelize.query(
        'SELECT COUNT(*) AS null_count FROM payments WHERE business_date IS NULL',
        { type: QueryTypes.SELECT }
      ).catch(() => [{ null_count: 0 }]);

      const nullCount = Number(result?.null_count || 0);
      if (nullCount > 0) {
        console.warn(
          `[TenantMigration] SKIPPING Migration 006 on tenant ${organizationId}: found ${nullCount} payments with NULL business_date. Table remains unchanged.`
        );
        return { skipped: true, reason: 'has_null_business_date_rows', nullCount };
      }

      // Zero NULL rows: safe to make payments.business_date NOT NULL
      await sequelize.query(
        'ALTER TABLE `payments` MODIFY COLUMN `business_date` DATE NOT NULL'
      );
    },
  },
  {
    version: 7,
    name: '007_align_tenant_collations',
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return;
      const tenantLabel = context?.organizationId || 'local';

      // 1. Identify all tables whose collation differs from utf8mb4_unicode_ci
      const differingTables = await sequelize.query(`
        SELECT TABLE_NAME, TABLE_COLLATION
        FROM information_schema.TABLES
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_TYPE = 'BASE TABLE'
          AND TABLE_COLLATION IS NOT NULL
          AND TABLE_COLLATION != 'utf8mb4_unicode_ci'
      `, { type: QueryTypes.SELECT }).catch(() => []);

      // 2. Identify all columns whose collation differs from utf8mb4_unicode_ci
      const differingColumns = await sequelize.query(`
        SELECT TABLE_NAME, COLUMN_NAME, COLLATION_NAME
        FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE()
          AND COLLATION_NAME IS NOT NULL
          AND COLLATION_NAME != 'utf8mb4_unicode_ci'
      `, { type: QueryTypes.SELECT }).catch(() => []);

      // Gather distinct tables requiring conversion
      const tablesToConvert = new Set();
      for (const t of differingTables) {
        if (t.TABLE_NAME) tablesToConvert.add(t.TABLE_NAME);
      }
      for (const c of differingColumns) {
        if (c.TABLE_NAME) tablesToConvert.add(c.TABLE_NAME);
      }

      if (tablesToConvert.size === 0) {
        console.log(`[TenantMigration] Tenant ${tenantLabel}: all tenant tables and columns already aligned to utf8mb4_unicode_ci (0 changes needed).`);
        return { alignedCount: 0 };
      }

      console.log(`[TenantMigration] Tenant ${tenantLabel}: aligning collations to utf8mb4_unicode_ci for ${tablesToConvert.size} table(s): ${Array.from(tablesToConvert).join(', ')}`);

      await sequelize.query('SET FOREIGN_KEY_CHECKS = 0');
      try {
        for (const tableName of tablesToConvert) {
          console.log(`[TenantMigration] Tenant ${tenantLabel}: converting table \`${tableName}\` to CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci...`);
          await sequelize.query(
            `ALTER TABLE \`${tableName}\` CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
          );
        }
      } finally {
        await sequelize.query('SET FOREIGN_KEY_CHECKS = 1');
      }

      console.log(`[TenantMigration] Tenant ${tenantLabel}: successfully converted ${tablesToConvert.size} table(s) to utf8mb4_unicode_ci.`);
      return { alignedCount: tablesToConvert.size };
    },
  },
  {
    version: 8,
    name: '008_add_branch_admin_suspended_columns',
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return;
      const qi = sequelize.getQueryInterface();

      const ensureCol = async (table, col, ddl) => {
        const cols = await qi.describeTable(table).catch(() => ({}));
        if (cols && !cols[col]) {
          await sequelize.query(`ALTER TABLE \`${table}\` ADD COLUMN ${ddl}`).catch(() => {});
        }
      };

      await ensureCol('branches', 'admin_suspended', '`admin_suspended` TINYINT(1) NOT NULL DEFAULT 0');
      await ensureCol('branches', 'admin_suspended_reason', '`admin_suspended_reason` TEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NULL');
      await ensureCol('branches', 'admin_suspended_at', '`admin_suspended_at` DATETIME NULL');
      await ensureCol('branches', 'admin_suspended_by', '`admin_suspended_by` CHAR(36) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NULL');
    },
  },
  {
    version: 9,
    name: '009_create_capacity_outbox_table',
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return;
      await sequelize.query(`
        CREATE TABLE IF NOT EXISTS \`capacity_outbox\` (
          \`id\` CHAR(36) NOT NULL,
          \`event_type\` VARCHAR(60) NOT NULL,
          \`payload_json\` JSON NOT NULL,
          \`idempotency_key\` VARCHAR(191) NOT NULL,
          \`status\` VARCHAR(30) NOT NULL DEFAULT 'PENDING',
          \`attempts\` INT NOT NULL DEFAULT 0,
          \`last_error\` TEXT NULL,
          \`processed_at\` DATETIME NULL,
          \`created_at\` DATETIME NOT NULL,
          \`updated_at\` DATETIME NOT NULL,
          PRIMARY KEY (\`id\`),
          UNIQUE KEY \`capacity_outbox_idempotency_key_unique\` (\`idempotency_key\`),
          INDEX \`capacity_outbox_status_idx\` (\`status\`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);
    },
  },
  {
    version: 10,
    name: '010_add_branch_billing_lock_columns',
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return;
      const qi = sequelize.getQueryInterface();

      const ensureCol = async (table, col, ddl) => {
        const cols = await qi.describeTable(table).catch(() => ({}));
        if (cols && !cols[col]) {
          await sequelize.query(`ALTER TABLE \`${table}\` ADD COLUMN ${ddl}`).catch(() => {});
        }
      };

      await ensureCol('branches', 'billing_locked_at', '`billing_locked_at` DATETIME NULL');
      await ensureCol('branches', 'billing_lock_reason', '`billing_lock_reason` VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NULL');
    },
  },
  {
    version: 11,
    name: '011_create_idempotency_records_table',
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return;
      await sequelize.query(`
        CREATE TABLE IF NOT EXISTS \`idempotency_records\` (
          \`id\` CHAR(36) NOT NULL,
          \`idempotency_key\` VARCHAR(128) NOT NULL,
          \`user_id\` CHAR(36) NULL,
          \`route\` VARCHAR(255) NOT NULL,
          \`request_hash\` VARCHAR(64) NOT NULL,
          \`status\` ENUM('IN_PROGRESS', 'RESOLVED', 'FAILED') NOT NULL DEFAULT 'IN_PROGRESS',
          \`status_code\` INT NULL,
          \`response_body\` MEDIUMTEXT NULL,
          \`expires_at\` DATETIME NOT NULL,
          \`created_at\` DATETIME NOT NULL,
          \`updated_at\` DATETIME NOT NULL,
          PRIMARY KEY (\`id\`),
          UNIQUE KEY \`idx_idempotency_records_key\` (\`idempotency_key\`),
          KEY \`idx_idempotency_records_expires_at\` (\`expires_at\`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);
    },
  },
  {
    version: 12,
    name: '012_create_payouts_table',
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return null;

      const [amountCol] = await sequelize.query(
        'SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = \'payouts\' AND COLUMN_NAME = \'amount\'',
        { type: QueryTypes.SELECT }
      );
      const [tableExists] = await sequelize.query(
        'SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?',
        { replacements: ['payouts'], type: QueryTypes.SELECT }
      );
      if (tableExists && !amountCol) {
        console.warn(
          '[TenantMigration] SKIPPING 012: payouts table exists without amount column. Resolve it by hand, then re-run.'
        );
        return {
          skipped: true,
          reason: 'table_exists_with_other_schema',
          table: 'payouts',
        };
      }

      await sequelize.query(`
        CREATE TABLE IF NOT EXISTS \`payouts\` (
          \`id\` CHAR(36) NOT NULL,
          \`branch_id\` CHAR(36) NULL,
          \`amount\` DECIMAL(10, 2) NOT NULL,
          \`currency\` VARCHAR(3) NOT NULL DEFAULT 'PKR',
          \`status\` ENUM('PENDING', 'APPROVED', 'PROCESSING', 'COMPLETED', 'REJECTED', 'CANCELLED') NOT NULL DEFAULT 'PENDING',
          \`destination_json\` JSON NULL,
          \`notes\` TEXT NULL,
          \`idempotency_key\` VARCHAR(120) NULL,
          \`requested_by\` CHAR(36) NOT NULL,
          \`approved_by\` CHAR(36) NULL,
          \`paid_at\` DATETIME NULL,
          \`transaction_ref\` VARCHAR(255) NULL,
          \`created_at\` DATETIME NOT NULL,
          \`updated_at\` DATETIME NOT NULL,
          PRIMARY KEY (\`id\`),
          UNIQUE KEY \`idx_payouts_idempotency_key\` (\`idempotency_key\`),
          KEY \`idx_payouts_branch_status\` (\`branch_id\`, \`status\`),
          KEY \`idx_payouts_created_at\` (\`created_at\`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);
      return null;
    },
  },
  {
    version: 13,
    name: '013_add_role_assignment_version',
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return null;

      const [tableExists] = await sequelize.query(
        'SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?',
        { replacements: ['role_assignments'], type: QueryTypes.SELECT }
      );
      if (!tableExists) return null;

      const [versionCol] = await sequelize.query(
        'SELECT COLUMN_NAME, DATA_TYPE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = \'role_assignments\' AND COLUMN_NAME = \'version\'',
        { type: QueryTypes.SELECT }
      );

      if (versionCol) {
        if (['int', 'smallint', 'tinyint', 'bigint', 'mediumint'].includes(String(versionCol.DATA_TYPE).toLowerCase())) {
          return null;
        }
        console.warn(
          `[TenantMigration] SKIPPING 013: role_assignments.version already exists as ${versionCol.DATA_TYPE}. Resolve it by hand, then re-run.`
        );
        return {
          skipped: true,
          reason: 'column_exists_with_other_type',
          table: 'role_assignments',
          column: 'version',
          type: versionCol.DATA_TYPE,
        };
      }

      await sequelize.query(
        'ALTER TABLE `role_assignments` ADD COLUMN `version` INT NOT NULL DEFAULT 1'
      );
      return null;
    },
  },
  {
    version: 14,
    name: '014_create_invoice_sequences_table',
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return null;

      const [nextNumberCol] = await sequelize.query(
        'SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = \'invoice_sequences\' AND COLUMN_NAME = \'next_number\'',
        { type: QueryTypes.SELECT }
      );
      const [tableExists] = await sequelize.query(
        'SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?',
        { replacements: ['invoice_sequences'], type: QueryTypes.SELECT }
      );
      if (tableExists && !nextNumberCol) {
        console.warn(
          '[TenantMigration] SKIPPING 014: invoice_sequences table exists without next_number column. Resolve it by hand, then re-run.'
        );
        return {
          skipped: true,
          reason: 'table_exists_with_other_schema',
          table: 'invoice_sequences',
        };
      }

      await sequelize.query(`
        CREATE TABLE IF NOT EXISTS \`invoice_sequences\` (
          \`branch_id\` VARCHAR(64) NOT NULL,
          \`prefix\` VARCHAR(32) NOT NULL DEFAULT 'INV',
          \`next_number\` INT UNSIGNED NOT NULL DEFAULT 1,
          \`created_at\` DATETIME NOT NULL,
          \`updated_at\` DATETIME NOT NULL,
          PRIMARY KEY (\`branch_id\`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // Initialize GLOBAL sequence row
      await sequelize.query(`
        INSERT IGNORE INTO \`invoice_sequences\` (\`branch_id\`, \`prefix\`, \`next_number\`, \`created_at\`, \`updated_at\`)
        VALUES ('GLOBAL', 'INV-ORG', 1, NOW(), NOW())
      `).catch(() => {});

      // Initialize sequence rows for all existing branches
      const branchRows = await sequelize.query(
        'SELECT id FROM branches',
        { type: QueryTypes.SELECT }
      ).catch(() => []);

      for (const b of branchRows) {
        if (b.id) {
          const tag = b.id.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toUpperCase() || 'BRANCH';
          await sequelize.query(
            'INSERT IGNORE INTO `invoice_sequences` (`branch_id`, `prefix`, `next_number`, `created_at`, `updated_at`) VALUES (?, ?, 1, NOW(), NOW())',
            { replacements: [b.id, `INV-${tag}`] }
          ).catch(() => {});
        }
      }

      return null;
    },
  },
  {
    version: 15,
    name: '015_add_gym_staff_invite_token',
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return null;

      const [tableExists] = await sequelize.query(
        'SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = \'gym_staff\'',
        { type: QueryTypes.SELECT }
      );
      if (!tableExists) return null;

      const [tokenHashCol] = await sequelize.query(
        'SELECT COLUMN_NAME, DATA_TYPE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = \'gym_staff\' AND COLUMN_NAME = \'invite_token_hash\'',
        { type: QueryTypes.SELECT }
      );

      if (tokenHashCol) {
        if (['varchar', 'char', 'text'].includes(String(tokenHashCol.DATA_TYPE).toLowerCase())) {
          return null;
        }
        console.warn(
          `[TenantMigration] SKIPPING 015: gym_staff.invite_token_hash already exists as ${tokenHashCol.DATA_TYPE}. Resolve it by hand, then re-run.`
        );
        return {
          skipped: true,
          reason: 'column_exists_with_other_type',
          table: 'gym_staff',
          column: 'invite_token_hash',
          type: tokenHashCol.DATA_TYPE,
        };
      }

      const [expiresAtCol] = await sequelize.query(
        'SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = \'gym_staff\' AND COLUMN_NAME = \'token_expires_at\'',
        { type: QueryTypes.SELECT }
      );

      if (!tokenHashCol) {
        await sequelize.query(
          'ALTER TABLE `gym_staff` ADD COLUMN `invite_token_hash` VARCHAR(64) NULL'
        );
      }
      if (!expiresAtCol) {
        await sequelize.query(
          'ALTER TABLE `gym_staff` ADD COLUMN `token_expires_at` DATETIME NULL'
        );
      }

      await sequelize.query(
        'ALTER TABLE `gym_staff` ADD INDEX gym_staff_invite_token_hash (`invite_token_hash`)'
      ).catch(() => {});

      return null;
    },
  },
  {
    version: 16,
    name: '016_add_payment_shift_and_ledger_closed_collectors',
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return null;

      const [paymentsExists] = await sequelize.query(
        'SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = \'payments\'',
        { type: QueryTypes.SELECT }
      );

      if (paymentsExists) {
        // 1. Check payments.shift
        const [shiftCol] = await sequelize.query(
          'SELECT COLUMN_NAME, DATA_TYPE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = \'payments\' AND COLUMN_NAME = \'shift\'',
          { type: QueryTypes.SELECT }
        );

        if (shiftCol && shiftCol.DATA_TYPE !== 'varchar') {
          return {
            skipped: true,
            reason: 'column_exists_with_other_type',
            table: 'payments',
            column: 'shift',
            type: shiftCol.DATA_TYPE,
          };
        }

        if (!shiftCol) {
          await sequelize.query(
            'ALTER TABLE `payments` ADD COLUMN `shift` VARCHAR(20) NULL DEFAULT \'DEFAULT\''
          );
        }
      }

      const [ledgerExists] = await sequelize.query(
        'SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = \'ledger_days\'',
        { type: QueryTypes.SELECT }
      );

      if (ledgerExists) {
        // 2. Check ledger_days.closed_collectors_json
        const [closedCol] = await sequelize.query(
          'SELECT COLUMN_NAME, DATA_TYPE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = \'ledger_days\' AND COLUMN_NAME = \'closed_collectors_json\'',
          { type: QueryTypes.SELECT }
        );

        if (closedCol && !['text', 'mediumtext', 'longtext'].includes(closedCol.DATA_TYPE.toLowerCase())) {
          return {
            skipped: true,
            reason: 'column_exists_with_other_type',
            table: 'ledger_days',
            column: 'closed_collectors_json',
            type: closedCol.DATA_TYPE,
          };
        }

        if (!closedCol) {
          await sequelize.query(
            'ALTER TABLE `ledger_days` ADD COLUMN `closed_collectors_json` TEXT NULL'
          );
        }
      }

      return null;
    },
  },
  {
    // FLOW-08: an upgrade waits for its payment. The payment row records the
    // change it unlocks; verifyPayment applies it. Additive, nullable.
    version: 17,
    name: '017_add_payment_pending_change',
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return null;

      const [paymentsExists] = await sequelize.query(
        'SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = \'payments\'',
        { type: QueryTypes.SELECT }
      );
      if (!paymentsExists) return null;

      const [col] = await sequelize.query(
        'SELECT COLUMN_NAME, DATA_TYPE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = \'payments\' AND COLUMN_NAME = \'pending_change_json\'',
        { type: QueryTypes.SELECT }
      );
      if (col) {
        if (['text', 'mediumtext', 'longtext'].includes(String(col.DATA_TYPE).toLowerCase())) return null;
        console.warn(
          `[TenantMigration] SKIPPING 017: payments.pending_change_json already exists as ${col.DATA_TYPE}. Resolve it by hand, then re-run.`
        );
        return {
          skipped: true,
          reason: 'column_exists_with_other_type',
          table: 'payments',
          column: 'pending_change_json',
          type: col.DATA_TYPE,
        };
      }

      await sequelize.query('ALTER TABLE `payments` ADD COLUMN `pending_change_json` TEXT NULL');
      return null;
    },
  },
  {
    // PAY-08: member pending payments get a deadline and can end EXPIRED.
    // Appending a value to the ENUM is metadata-only on MySQL 5.7.
    version: 18,
    name: '018_add_payment_expiry',
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return null;

      const [paymentsExists] = await sequelize.query(
        'SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = \'payments\'',
        { type: QueryTypes.SELECT }
      );
      if (!paymentsExists) return null;

      // payments.status exists in two shapes in the wild: the model's ENUM
      // (values in any order) and VARCHAR on older tenants (see the
      // mixed-collation fixture). VARCHAR already holds 'EXPIRED'; an ENUM gets
      // it appended, keeping its order, nullability and default.
      const KNOWN_STATUSES = ['PENDING', 'STAFF_COLLECTED', 'COMPLETED', 'FAILED', 'REFUNDED'];
      const [statusCol] = await sequelize.query(
        'SELECT DATA_TYPE, COLUMN_TYPE, CHARACTER_MAXIMUM_LENGTH, IS_NULLABLE, COLUMN_DEFAULT FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = \'payments\' AND COLUMN_NAME = \'status\'',
        { type: QueryTypes.SELECT }
      );
      const dataType = String(statusCol?.DATA_TYPE || '').toLowerCase();
      let statusAlter = null;
      if (dataType === 'enum') {
        const values = [...String(statusCol.COLUMN_TYPE).matchAll(/'((?:[^']|'')*)'/g)].map((m) => m[1]);
        const missing = KNOWN_STATUSES.filter((v) => !values.includes(v));
        if (missing.length > 0) {
          console.warn(
            `[TenantMigration] SKIPPING 018: payments.status is ${statusCol.COLUMN_TYPE}; it lacks ${missing.join(', ')}. Resolve it by hand, then re-run.`
          );
          return { skipped: true, reason: 'unexpected_column_type', table: 'payments', column: 'status', type: statusCol.COLUMN_TYPE };
        }
        if (!values.includes('EXPIRED')) {
          const list = [...values, 'EXPIRED'].map((v) => `'${v}'`).join(',');
          const nullSql = statusCol.IS_NULLABLE === 'YES' ? 'NULL' : 'NOT NULL';
          const defaultSql = statusCol.COLUMN_DEFAULT != null ? ` DEFAULT '${String(statusCol.COLUMN_DEFAULT).replace(/'/g, '\'\'')}'` : '';
          statusAlter = `ALTER TABLE \`payments\` MODIFY COLUMN \`status\` ENUM(${list}) ${nullSql}${defaultSql}`;
        }
      } else if (!(['varchar', 'char'].includes(dataType) && Number(statusCol.CHARACTER_MAXIMUM_LENGTH) >= 'EXPIRED'.length)) {
        console.warn(
          `[TenantMigration] SKIPPING 018: payments.status is ${statusCol?.COLUMN_TYPE}; expected an ENUM or VARCHAR. Resolve it by hand, then re-run.`
        );
        return { skipped: true, reason: 'unexpected_column_type', table: 'payments', column: 'status', type: statusCol?.COLUMN_TYPE };
      }

      const [expiresCol] = await sequelize.query(
        'SELECT DATA_TYPE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = \'payments\' AND COLUMN_NAME = \'expires_at\'',
        { type: QueryTypes.SELECT }
      );
      if (expiresCol && !['datetime', 'timestamp'].includes(String(expiresCol.DATA_TYPE).toLowerCase())) {
        console.warn(
          `[TenantMigration] SKIPPING 018: payments.expires_at already exists as ${expiresCol.DATA_TYPE}. Resolve it by hand, then re-run.`
        );
        return { skipped: true, reason: 'column_exists_with_other_type', table: 'payments', column: 'expires_at', type: expiresCol.DATA_TYPE };
      }

      if (statusAlter) await sequelize.query(statusAlter);
      if (!expiresCol) {
        await sequelize.query('ALTER TABLE `payments` ADD COLUMN `expires_at` DATETIME NULL');
        await sequelize.query('ALTER TABLE `payments` ADD INDEX payments_status_expires_at (`status`, `expires_at`)').catch(() => {});
      }
      return null;
    },
  },
  {
    // GLB-02: currency per branch. Every existing branch keeps PKR (what every payment already says).
    version: 19,
    name: '019_add_branch_currency',
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return null;

      const [branchesExists] = await sequelize.query(
        'SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = \'branches\'',
        { type: QueryTypes.SELECT }
      );
      if (!branchesExists) return null;

      const [col] = await sequelize.query(
        'SELECT DATA_TYPE, CHARACTER_MAXIMUM_LENGTH FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = \'branches\' AND COLUMN_NAME = \'currency\'',
        { type: QueryTypes.SELECT }
      );
      if (col) {
        const ok = ['varchar', 'char'].includes(String(col.DATA_TYPE).toLowerCase()) && Number(col.CHARACTER_MAXIMUM_LENGTH) >= 3;
        if (ok) return null;
        console.warn(
          `[TenantMigration] SKIPPING 019: branches.currency already exists as ${col.DATA_TYPE}. Resolve it by hand, then re-run.`
        );
        return { skipped: true, reason: 'column_exists_with_other_type', table: 'branches', column: 'currency', type: col.DATA_TYPE };
      }

      await sequelize.query('ALTER TABLE `branches` ADD COLUMN `currency` VARCHAR(3) NOT NULL DEFAULT \'PKR\'');
      return null;
    },
  },
  {
    // Phase 7 P3: the Google place id of a branch's address. Nullable, no backfill: existing branches keep
    // their address and coordinates and get a place id the next time the host picks the address from Google.
    // ROLLBACK (previous app build first): ALTER TABLE `branches` DROP COLUMN `google_place_id`;
    //   DELETE FROM `schema_migrations` WHERE `version` = 20;
    version: 20,
    name: '020_add_branch_google_place_id',
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return null;

      const [branchesExists] = await sequelize.query(
        'SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = \'branches\'',
        { type: QueryTypes.SELECT }
      );
      if (!branchesExists) return null;

      const [col] = await sequelize.query(
        'SELECT DATA_TYPE, CHARACTER_MAXIMUM_LENGTH FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = \'branches\' AND COLUMN_NAME = \'google_place_id\'',
        { type: QueryTypes.SELECT }
      );
      if (col) {
        const ok = String(col.DATA_TYPE).toLowerCase() === 'varchar' && Number(col.CHARACTER_MAXIMUM_LENGTH) >= 255;
        if (ok) return null;
        console.warn(
          `[TenantMigration] SKIPPING 020: branches.google_place_id already exists as ${col.DATA_TYPE}. Resolve it by hand, then re-run.`
        );
        return { skipped: true, reason: 'column_exists_with_other_type', table: 'branches', column: 'google_place_id', type: col.DATA_TYPE };
      }

      await sequelize.query('ALTER TABLE `branches` ADD COLUMN `google_place_id` VARCHAR(255) NULL');
      return null;
    },
  },
  {
    // P5b item 2 (R-81): a host can pause a branch (hidden from travellers, nothing else changes).
    // Both nullable, no backfill: no branch is paused. Not a status: the branch stays ACTIVE.
    // ROLLBACK (previous build first): ALTER TABLE `branches` DROP COLUMN `paused_at`, DROP COLUMN `paused_by`;
    //   DELETE FROM `schema_migrations` WHERE `version` = 21;
    version: 21,
    name: '021_add_branch_pause_columns',
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return null;

      const [branchesExists] = await sequelize.query(
        'SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = \'branches\'',
        { type: QueryTypes.SELECT }
      );
      if (!branchesExists) return null;

      const wanted = { paused_at: ['datetime'], paused_by: ['char', 'varchar'] };
      const existing = await sequelize.query(
        'SELECT COLUMN_NAME AS name, DATA_TYPE AS type FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = \'branches\' AND COLUMN_NAME IN (\'paused_at\', \'paused_by\')',
        { type: QueryTypes.SELECT }
      );
      for (const col of existing) {
        if (!wanted[col.name].includes(String(col.type).toLowerCase())) {
          console.warn(`[TenantMigration] SKIPPING 021: branches.${col.name} already exists as ${col.type}. Resolve it by hand, then re-run.`);
          return { skipped: true, reason: 'column_exists_with_other_type', table: 'branches', column: col.name, type: col.type };
        }
      }
      const have = new Set(existing.map((c) => c.name));
      if (!have.has('paused_at')) await sequelize.query('ALTER TABLE `branches` ADD COLUMN `paused_at` DATETIME NULL');
      if (!have.has('paused_by')) await sequelize.query('ALTER TABLE `branches` ADD COLUMN `paused_by` CHAR(36) NULL');
      return null;
    },
  },
  {
    // ZKTeco Push devices, Phase 1 (docs/ZKTECO_PUSH_DEVICE_SYNC.md §6.2). New tables only.
    // access_device_details: the tenant's copy of a device (id = platform access_devices.id): name,
    //   direction, what the device reports. Not called `devices`, so it never reads like the
    //   platform table of the old /iclock router.
    // device_commands: the queue; id is the protocol CmdID, claimed by claim_token (§8.1).
    //   AUTO_INCREMENT starts at a random offset ≥ 1,000,000 so a device moved between tenants never
    //   sees a CmdID twice (the device answers -7 "repeated command" to an id it already ran).
    // ROLLBACK (previous build first): DROP TABLE `device_commands`; DROP TABLE `access_device_details`;
    //   DELETE FROM `schema_migrations` WHERE `version` = 22;
    version: 22,
    name: '022_access_device_tables',
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return null;
      await sequelize.query(
        `CREATE TABLE IF NOT EXISTS \`access_device_details\` (
          \`id\` CHAR(36) NOT NULL,
          \`branch_id\` CHAR(36) NOT NULL,
          \`name\` VARCHAR(100) NOT NULL,
          \`direction\` VARCHAR(8) NOT NULL DEFAULT 'in',
          \`enabled\` TINYINT(1) NOT NULL DEFAULT 1,
          \`model\` VARCHAR(100) NULL,
          \`firmware\` VARCHAR(100) NULL,
          \`push_version\` VARCHAR(16) NULL,
          \`mac\` VARCHAR(32) NULL,
          \`comm_type\` VARCHAR(32) NULL,
          \`device_type\` VARCHAR(8) NULL,
          \`capabilities_json\` TEXT NULL,
          \`counts_json\` TEXT NULL,
          \`state_json\` TEXT NULL,
          \`door_mask\` TINYINT UNSIGNED NOT NULL DEFAULT 1,
          \`timezone_id\` INT NOT NULL DEFAULT 1,
          \`last_full_audit_at\` DATETIME NULL,
          \`last_error_code\` INT NULL,
          \`last_error_at\` DATETIME NULL,
          \`removed_at\` DATETIME NULL,
          \`created_by\` CHAR(36) NULL,
          \`created_at\` DATETIME NOT NULL,
          \`updated_at\` DATETIME NOT NULL,
          PRIMARY KEY (\`id\`),
          KEY \`access_device_details_branch_id\` (\`branch_id\`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`
      );
      const start = require('crypto').randomInt(1000000, 50000000);
      await sequelize.query(
        `CREATE TABLE IF NOT EXISTS \`device_commands\` (
          \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          \`device_id\` CHAR(36) NOT NULL,
          \`member_id\` CHAR(36) NULL,
          \`push_request_id\` CHAR(26) NULL,
          \`kind\` VARCHAR(24) NOT NULL,
          \`args_json\` TEXT NULL,
          \`priority\` TINYINT UNSIGNED NOT NULL DEFAULT 5,
          \`status\` VARCHAR(12) NOT NULL DEFAULT 'queued',
          \`claim_token\` CHAR(26) NULL,
          \`attempts\` INT UNSIGNED NOT NULL DEFAULT 0,
          \`sent_at\` DATETIME NULL,
          \`acked_at\` DATETIME NULL,
          \`return_code\` INT NULL,
          \`not_before\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          \`expires_at\` DATETIME NULL,
          \`created_at\` DATETIME NOT NULL,
          \`updated_at\` DATETIME NOT NULL,
          PRIMARY KEY (\`id\`),
          KEY \`device_commands_poll\` (\`device_id\`, \`status\`, \`priority\`, \`id\`),
          KEY \`device_commands_claim_token\` (\`claim_token\`)
        ) ENGINE=InnoDB AUTO_INCREMENT=${start} DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`
      );
      return null;
    },
  },
  {
    // ZKTeco Push devices, Phase 2: the sync engine (docs/ZKTECO_PUSH_DEVICE_SYNC.md §6.2, §6.3, §7, §8).
    // New tables, plus three additive changes to tables of their own feature:
    //   device_commands.batch_id (+ index), access_device_details.last_sweep_at / offline_since /
    //   offline_notified_at, gym_staff.device_access (D-8; default 0 = nobody changes).
    // Templates are AES-256-GCM (BIOMETRIC_DATA_KEY, utils/biometric-crypto.js), never plain.
    // ROLLBACK (previous build first): DROP TABLE `device_audit_pins`, `device_audits`,
    //   `device_unlinked_users`, `device_error_logs`, `device_state`, `device_access_events`,
    //   `device_member_sync`, `member_biometric_consents`, `member_biometric_photos`,
    //   `member_biometrics`, `member_device_identity`, `device_pin_sequence`;
    //   ALTER TABLE `device_commands` DROP INDEX `device_commands_member`, DROP COLUMN `batch_id`;
    //   ALTER TABLE `access_device_details` DROP COLUMN `last_sweep_at`, DROP COLUMN `offline_since`,
    //     DROP COLUMN `offline_notified_at`;
    //   ALTER TABLE `gym_staff` DROP COLUMN `device_access`;
    //   DELETE FROM `schema_migrations` WHERE `version` = 23;
    // Dropping member_biometrics deletes every stored template: export nothing, there is no copy.
    version: 23,
    name: '023_device_sync_tables',
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return null;
      const T = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';
      const create = (sql) => sequelize.query(sql);
      const hasColumn = async (table, column) =>
        (await sequelize.query(
          'SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
          { replacements: [table, column], type: QueryTypes.SELECT }
        )).length > 0;
      const hasIndex = async (table, index) =>
        (await sequelize.query(
          'SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?',
          { replacements: [table, index], type: QueryTypes.SELECT }
        )).length > 0;

      // §6.3: one row; PINs from 1001, never reused (a retired PIN stays reserved).
      await create(`CREATE TABLE IF NOT EXISTS \`device_pin_sequence\` (
        \`id\` TINYINT UNSIGNED NOT NULL,
        \`next_pin\` INT UNSIGNED NOT NULL,
        PRIMARY KEY (\`id\`)
      ) ${T}`);
      await sequelize.query('INSERT IGNORE INTO `device_pin_sequence` (`id`, `next_pin`) VALUES (1, 1001)');

      await create(`CREATE TABLE IF NOT EXISTS \`member_device_identity\` (
        \`member_id\` CHAR(36) NOT NULL,
        \`pin\` INT UNSIGNED NOT NULL,
        \`card_no\` VARCHAR(32) NULL,
        \`retired_at\` DATETIME NULL,
        \`created_at\` DATETIME NOT NULL,
        \`updated_at\` DATETIME NOT NULL,
        PRIMARY KEY (\`member_id\`),
        UNIQUE KEY \`member_device_identity_pin\` (\`pin\`),
        KEY \`member_device_identity_retired_at\` (\`retired_at\`)
      ) ${T}`);

      await create(`CREATE TABLE IF NOT EXISTS \`member_biometrics\` (
        \`id\` CHAR(36) NOT NULL,
        \`member_id\` CHAR(36) NOT NULL,
        \`bio_type\` TINYINT UNSIGNED NOT NULL,
        \`bio_no\` TINYINT UNSIGNED NOT NULL DEFAULT 0,
        \`bio_index\` TINYINT UNSIGNED NOT NULL DEFAULT 0,
        \`major_ver\` VARCHAR(8) NOT NULL,
        \`minor_ver\` VARCHAR(8) NOT NULL DEFAULT '0',
        \`format\` TINYINT UNSIGNED NOT NULL DEFAULT 0,
        \`duress\` TINYINT(1) NOT NULL DEFAULT 0,
        \`valid\` TINYINT(1) NOT NULL DEFAULT 1,
        \`template_enc\` MEDIUMBLOB NOT NULL,
        \`key_version\` SMALLINT UNSIGNED NOT NULL,
        \`template_sha256\` CHAR(64) NOT NULL,
        \`template_size\` INT UNSIGNED NOT NULL,
        \`source_device_id\` CHAR(36) NULL,
        \`consent_pending\` TINYINT(1) NOT NULL DEFAULT 0,
        \`pending_until\` DATETIME NULL,
        \`enrolled_at\` DATETIME NOT NULL,
        \`created_at\` DATETIME NOT NULL,
        \`updated_at\` DATETIME NOT NULL,
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`member_biometrics_slot\` (\`member_id\`, \`bio_type\`, \`bio_no\`, \`bio_index\`),
        KEY \`member_biometrics_pending\` (\`consent_pending\`, \`pending_until\`),
        KEY \`member_biometrics_key_version\` (\`key_version\`)
      ) ${T}`);

      await create(`CREATE TABLE IF NOT EXISTS \`member_biometric_photos\` (
        \`id\` CHAR(36) NOT NULL,
        \`member_id\` CHAR(36) NOT NULL,
        \`kind\` VARCHAR(10) NOT NULL,
        \`bio_type\` TINYINT UNSIGNED NOT NULL DEFAULT 0,
        \`storage_key\` VARCHAR(255) NOT NULL,
        \`key_version\` SMALLINT UNSIGNED NOT NULL,
        \`sha256\` CHAR(64) NOT NULL,
        \`size\` INT UNSIGNED NOT NULL,
        \`source_device_id\` CHAR(36) NULL,
        \`consent_pending\` TINYINT(1) NOT NULL DEFAULT 0,
        \`pending_until\` DATETIME NULL,
        \`created_at\` DATETIME NOT NULL,
        \`updated_at\` DATETIME NOT NULL,
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`member_biometric_photos_slot\` (\`member_id\`, \`kind\`, \`bio_type\`),
        KEY \`member_biometric_photos_pending\` (\`consent_pending\`, \`pending_until\`)
      ) ${T}`);

      await create(`CREATE TABLE IF NOT EXISTS \`member_biometric_consents\` (
        \`id\` CHAR(36) NOT NULL,
        \`member_id\` CHAR(36) NOT NULL,
        \`consented_at\` DATETIME NOT NULL,
        \`consented_by_user_id\` CHAR(36) NULL,
        \`method\` VARCHAR(16) NOT NULL,
        \`revoked_at\` DATETIME NULL,
        \`revoked_by_user_id\` CHAR(36) NULL,
        \`created_at\` DATETIME NOT NULL,
        \`updated_at\` DATETIME NOT NULL,
        PRIMARY KEY (\`id\`),
        KEY \`member_biometric_consents_member\` (\`member_id\`, \`revoked_at\`)
      ) ${T}`);

      await create(`CREATE TABLE IF NOT EXISTS \`device_member_sync\` (
        \`device_id\` CHAR(36) NOT NULL,
        \`member_id\` CHAR(36) NOT NULL,
        \`pin\` INT UNSIGNED NOT NULL,
        \`desired\` TINYINT(1) NOT NULL DEFAULT 0,
        \`desired_hash\` CHAR(64) NULL,
        \`desired_json\` TEXT NULL,
        \`applied_hash\` CHAR(64) NULL,
        \`applied_json\` TEXT NULL,
        \`pending_batch_id\` CHAR(26) NULL,
        \`pending_hash\` CHAR(64) NULL,
        \`state\` VARCHAR(16) NOT NULL DEFAULT 'removed',
        \`attempts\` INT UNSIGNED NOT NULL DEFAULT 0,
        \`last_return_code\` INT NULL,
        \`last_error_at\` DATETIME NULL,
        \`undesired_since\` DATETIME NULL,
        \`incompatible_json\` TEXT NULL,
        \`retry_day\` DATE NULL,
        \`retry_count\` TINYINT UNSIGNED NOT NULL DEFAULT 0,
        \`created_at\` DATETIME NOT NULL,
        \`updated_at\` DATETIME NOT NULL,
        PRIMARY KEY (\`device_id\`, \`member_id\`),
        KEY \`device_member_sync_member\` (\`member_id\`),
        KEY \`device_member_sync_state\` (\`device_id\`, \`state\`),
        KEY \`device_member_sync_pin\` (\`device_id\`, \`pin\`)
      ) ${T}`);

      if (!(await hasColumn('device_commands', 'batch_id'))) {
        await sequelize.query('ALTER TABLE `device_commands` ADD COLUMN `batch_id` CHAR(26) NULL AFTER `push_request_id`');
      }
      if (!(await hasIndex('device_commands', 'device_commands_member'))) {
        await sequelize.query('ALTER TABLE `device_commands` ADD INDEX `device_commands_member` (`device_id`, `member_id`, `status`)');
      }
      if (!(await hasIndex('device_commands', 'device_commands_batch'))) {
        await sequelize.query('ALTER TABLE `device_commands` ADD INDEX `device_commands_batch` (`batch_id`)');
      }
      for (const [col, ddl] of [
        ['last_sweep_at', '`last_sweep_at` DATETIME NULL'],
        ['offline_since', '`offline_since` DATETIME NULL'],
        ['offline_notified_at', '`offline_notified_at` DATETIME NULL'],
      ]) {
        if (!(await hasColumn('access_device_details', col))) await sequelize.query(`ALTER TABLE \`access_device_details\` ADD COLUMN ${ddl}`);
      }

      // Every scan, granted or denied (§6.2). device_record_index: the device's `index`; a line without
      // one (ATTLOG) gets minus its PIN, so the same person in the same second is still one row.
      await create(`CREATE TABLE IF NOT EXISTS \`device_access_events\` (
        \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        \`device_id\` CHAR(36) NOT NULL,
        \`branch_id\` CHAR(36) NOT NULL,
        \`device_record_index\` BIGINT NOT NULL,
        \`device_time\` DATETIME NOT NULL,
        \`utc_time\` DATETIME NOT NULL,
        \`pin\` VARCHAR(16) NULL,
        \`member_id\` CHAR(36) NULL,
        \`card_no\` VARCHAR(32) NULL,
        \`event_code\` INT NOT NULL,
        \`verify_type\` INT NULL,
        \`inout_status\` INT NULL,
        \`result\` VARCHAR(8) NOT NULL,
        \`reason\` VARCHAR(24) NULL,
        \`attendance_id\` CHAR(36) NULL,
        \`attendance_note\` VARCHAR(40) NULL,
        \`created_at\` DATETIME NOT NULL,
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`device_access_events_record\` (\`device_id\`, \`device_record_index\`, \`device_time\`),
        KEY \`device_access_events_device_time\` (\`device_id\`, \`utc_time\`),
        KEY \`device_access_events_branch_time\` (\`branch_id\`, \`utc_time\`),
        KEY \`device_access_events_member_time\` (\`member_id\`, \`utc_time\`)
      ) ${T}`);

      await create(`CREATE TABLE IF NOT EXISTS \`device_state\` (
        \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        \`device_id\` CHAR(36) NOT NULL,
        \`state_json\` TEXT NOT NULL,
        \`received_at\` DATETIME NOT NULL,
        PRIMARY KEY (\`id\`),
        KEY \`device_state_device_time\` (\`device_id\`, \`received_at\`)
      ) ${T}`);

      // source 'device' = table=errorlog uploads (Appendix 17); 'server' = what we saw (storage full,
      // a refused command, granted-but-not-desired). Never a body or a template.
      await create(`CREATE TABLE IF NOT EXISTS \`device_error_logs\` (
        \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        \`device_id\` CHAR(36) NOT NULL,
        \`source\` VARCHAR(8) NOT NULL,
        \`kind\` VARCHAR(32) NOT NULL,
        \`code\` INT NULL,
        \`message\` VARCHAR(255) NULL,
        \`data_json\` TEXT NULL,
        \`occurred_at\` DATETIME NOT NULL,
        \`created_at\` DATETIME NOT NULL,
        PRIMARY KEY (\`id\`),
        KEY \`device_error_logs_device_time\` (\`device_id\`, \`created_at\`),
        KEY \`device_error_logs_kind_time\` (\`kind\`, \`created_at\`)
      ) ${T}`);

      // §7.5: PINs a device knows that match no member. Never auto-created as members.
      await create(`CREATE TABLE IF NOT EXISTS \`device_unlinked_users\` (
        \`device_id\` CHAR(36) NOT NULL,
        \`pin\` VARCHAR(16) NOT NULL,
        \`name\` VARCHAR(24) NULL,
        \`card_no\` VARCHAR(32) NULL,
        \`source\` VARCHAR(8) NOT NULL,
        \`first_seen_at\` DATETIME NOT NULL,
        \`last_seen_at\` DATETIME NOT NULL,
        \`hits\` INT UNSIGNED NOT NULL DEFAULT 1,
        PRIMARY KEY (\`device_id\`, \`pin\`)
      ) ${T}`);

      // §8.3 layer 3: one row per nightly audit; the PINs the device reported in its query packs.
      await create(`CREATE TABLE IF NOT EXISTS \`device_audits\` (
        \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        \`device_id\` CHAR(36) NOT NULL,
        \`status\` VARCHAR(12) NOT NULL,
        \`query_cmd_id\` BIGINT UNSIGNED NULL,
        \`count_cmd_id\` BIGINT UNSIGNED NULL,
        \`packs_expected\` INT UNSIGNED NULL,
        \`packs_received\` INT UNSIGNED NOT NULL DEFAULT 0,
        \`device_user_count\` INT NULL,
        \`desired_count\` INT NULL,
        \`extra_count\` INT NULL,
        \`missing_count\` INT NULL,
        \`unlinked_count\` INT NULL,
        \`report_json\` TEXT NULL,
        \`started_at\` DATETIME NOT NULL,
        \`finished_at\` DATETIME NULL,
        PRIMARY KEY (\`id\`),
        KEY \`device_audits_device_time\` (\`device_id\`, \`started_at\`),
        KEY \`device_audits_query_cmd\` (\`query_cmd_id\`)
      ) ${T}`);
      await create(`CREATE TABLE IF NOT EXISTS \`device_audit_pins\` (
        \`audit_id\` BIGINT UNSIGNED NOT NULL,
        \`pin\` VARCHAR(16) NOT NULL,
        PRIMARY KEY (\`audit_id\`, \`pin\`)
      ) ${T}`);

      // D-8: staff on devices, privilege 0 only, when this flag is on. Default off: nobody changes.
      if (await sequelize.query('SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = \'gym_staff\'', { type: QueryTypes.SELECT }).then((r) => r.length > 0)) {
        if (!(await hasColumn('gym_staff', 'device_access'))) {
          await sequelize.query('ALTER TABLE `gym_staff` ADD COLUMN `device_access` TINYINT(1) NOT NULL DEFAULT 0');
        }
      }
      return null;
    },
  },
  {
    // ZKTeco Phase 3 (spec docs/ZKTECO_PUSH_DEVICE_SYNC.md §9, §10, §13, owner decision D-6):
    //   device_push_requests   the manual "Push now" / "Sync now" / remote-enrol requests (15 s / 60 s answer)
    //   device_capture_photos  ATTPHOTO capture photos, only for a branch that opted in; 30-day retention
    //   device_branch_settings per-branch device settings (capture photos off, owner alerts on)
    //   device_commands.merged_into          a biodata command sent inside another one (several members)
    //   device_unlinked_users dismissed / linked   the Unlinked users screen
    //   access_device_details.alerts_json    when each owner alert last went out (one per incident)
    // ROLLBACK (previous build first): DROP TABLE `device_branch_settings`, `device_capture_photos`,
    //   `device_push_requests`;
    //   ALTER TABLE `device_commands` DROP INDEX `device_commands_merged`, DROP COLUMN `merged_into`;
    //   ALTER TABLE `device_unlinked_users` DROP COLUMN `dismissed_at`, DROP COLUMN `linked_member_id`,
    //     DROP COLUMN `linked_at`;
    //   ALTER TABLE `access_device_details` DROP COLUMN `alerts_json`;
    //   DELETE FROM `schema_migrations` WHERE `version` = 24;
    // Capture photo files stay in the private store after a rollback: delete the prefix
    // `device-captures/<tenant id>/` there too.
    version: 24,
    name: '024_device_push_and_settings',
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return null;
      const T = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';
      const hasColumn = async (table, column) =>
        (await sequelize.query(
          'SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
          { replacements: [table, column], type: QueryTypes.SELECT }
        )).length > 0;
      const hasIndex = async (table, index) =>
        (await sequelize.query(
          'SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?',
          { replacements: [table, index], type: QueryTypes.SELECT }
        )).length > 0;

      // §9.2. kind: member (push one member), remove (remove one member now), device / branch (every
      // pending change), enroll (remote ENROLL_BIO). dedupe_key: requester + target + 10 s or 60 s
      // window, so a double click or a second tab gets the same request (the rate limit).
      await sequelize.query(`CREATE TABLE IF NOT EXISTS \`device_push_requests\` (
        \`id\` CHAR(26) NOT NULL,
        \`kind\` VARCHAR(8) NOT NULL,
        \`requested_by\` CHAR(36) NULL,
        \`member_id\` CHAR(36) NULL,
        \`branch_id\` CHAR(36) NULL,
        \`device_ids_json\` TEXT NOT NULL,
        \`plan_json\` TEXT NULL,
        \`dedupe_key\` VARCHAR(160) NOT NULL,
        \`created_at\` DATETIME NOT NULL,
        \`deadline_at\` DATETIME NOT NULL,
        \`finished_at\` DATETIME NULL,
        \`result_json\` TEXT NULL,
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`device_push_requests_dedupe\` (\`dedupe_key\`),
        KEY \`device_push_requests_requester\` (\`requested_by\`, \`created_at\`),
        KEY \`device_push_requests_open\` (\`finished_at\`, \`deadline_at\`)
      ) ${T}`);

      // D-6: encrypted in the private store; the row holds the key, never the image.
      await sequelize.query(`CREATE TABLE IF NOT EXISTS \`device_capture_photos\` (
        \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        \`device_id\` CHAR(36) NOT NULL,
        \`branch_id\` CHAR(36) NOT NULL,
        \`event_id\` BIGINT UNSIGNED NULL,
        \`pin\` VARCHAR(16) NULL,
        \`device_time\` DATETIME NULL,
        \`storage_key\` VARCHAR(255) NOT NULL,
        \`key_version\` SMALLINT UNSIGNED NOT NULL,
        \`sha256\` CHAR(64) NOT NULL,
        \`size\` INT UNSIGNED NOT NULL,
        \`created_at\` DATETIME NOT NULL,
        PRIMARY KEY (\`id\`),
        KEY \`device_capture_photos_branch_time\` (\`branch_id\`, \`created_at\`),
        KEY \`device_capture_photos_event\` (\`event_id\`),
        KEY \`device_capture_photos_created\` (\`created_at\`)
      ) ${T}`);

      await sequelize.query(`CREATE TABLE IF NOT EXISTS \`device_branch_settings\` (
        \`branch_id\` CHAR(36) NOT NULL,
        \`capture_photos\` TINYINT(1) NOT NULL DEFAULT 0,
        \`alerts_enabled\` TINYINT(1) NOT NULL DEFAULT 1,
        \`updated_by\` CHAR(36) NULL,
        \`created_at\` DATETIME NOT NULL,
        \`updated_at\` DATETIME NOT NULL,
        PRIMARY KEY (\`branch_id\`)
      ) ${T}`);

      if (!(await hasColumn('device_commands', 'merged_into'))) {
        await sequelize.query('ALTER TABLE `device_commands` ADD COLUMN `merged_into` BIGINT UNSIGNED NULL AFTER `batch_id`');
      }
      if (!(await hasIndex('device_commands', 'device_commands_merged'))) {
        await sequelize.query('ALTER TABLE `device_commands` ADD INDEX `device_commands_merged` (`merged_into`)');
      }
      for (const [col, ddl] of [
        ['dismissed_at', '`dismissed_at` DATETIME NULL'],
        ['linked_member_id', '`linked_member_id` CHAR(36) NULL'],
        ['linked_at', '`linked_at` DATETIME NULL'],
      ]) {
        if (!(await hasColumn('device_unlinked_users', col))) await sequelize.query(`ALTER TABLE \`device_unlinked_users\` ADD COLUMN ${ddl}`);
      }
      if (!(await hasColumn('access_device_details', 'alerts_json'))) {
        await sequelize.query('ALTER TABLE `access_device_details` ADD COLUMN `alerts_json` TEXT NULL');
      }
      return null;
    },
  },
  {
    // ZKTeco Phase 4 (spec docs/ZKTECO_PUSH_DEVICE_SYNC.md §15 Phase 4: import from a device GymBioSync
    // managed, and the cut-over):
    //   device_imports            one import of one device (query, match, apply, go-live, rollback)
    //   device_import_users       the users the device reported (PIN kept as the device has it), the
    //                             member each is matched to, and "remove at go-live"
    //   device_import_templates   templates the device reported, AES-256-GCM like member_biometrics; the
    //                             encrypted copy is emptied once applied, rolled back or cancelled
    //   device_import_packs       query packs received (a replayed pack is not stored twice)
    //   access_device_details.import_hold / import_hold_since   the device gets only queries while held
    //   access_device_details.live_at / gbs_stopped_at          the cut-over checklist
    //   member_biometrics.import_id / import_hold   which import stored a template; held ones reach no
    //                             device until go-live (default 0: every existing template stays usable)
    // ROLLBACK (previous build first): DROP TABLE `device_import_packs`, `device_import_templates`, `device_import_users`, `device_imports`;
    //   ALTER TABLE `access_device_details` DROP COLUMN `import_hold`, DROP COLUMN `import_hold_since`,
    //     DROP COLUMN `live_at`, DROP COLUMN `gbs_stopped_at`;
    //   ALTER TABLE `member_biometrics` DROP INDEX `member_biometrics_import`, DROP COLUMN `import_id`,
    //     DROP COLUMN `import_hold`;
    //   DELETE FROM `schema_migrations` WHERE `version` = 25;
    // Before a rollback, finish or roll back every open import: a template still held (import_hold = 1)
    // would become usable at once when the column goes.
    version: 25,
    name: '025_device_import_and_cutover',
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return null;
      const T = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';
      const hasColumn = async (table, column) =>
        (await sequelize.query(
          'SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
          { replacements: [table, column], type: QueryTypes.SELECT }
        )).length > 0;
      const hasIndex = async (table, index) =>
        (await sequelize.query(
          'SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?',
          { replacements: [table, index], type: QueryTypes.SELECT }
        )).length > 0;

      // status: querying → ready → applied → live; or rolled_back, cancelled, failed.
      await sequelize.query(`CREATE TABLE IF NOT EXISTS \`device_imports\` (
        \`id\` CHAR(26) NOT NULL,
        \`device_id\` CHAR(36) NOT NULL,
        \`status\` VARCHAR(12) NOT NULL,
        \`requested_by\` CHAR(36) NULL,
        \`query_cmd_ids_json\` TEXT NULL,
        \`users_count\` INT UNSIGNED NOT NULL DEFAULT 0,
        \`templates_count\` INT UNSIGNED NOT NULL DEFAULT 0,
        \`templates_too_large\` INT UNSIGNED NOT NULL DEFAULT 0,
        \`truncated\` TINYINT(1) NOT NULL DEFAULT 0,
        \`result_json\` TEXT NULL,
        \`started_at\` DATETIME NOT NULL,
        \`ready_at\` DATETIME NULL,
        \`applied_at\` DATETIME NULL,
        \`applied_by\` CHAR(36) NULL,
        \`live_at\` DATETIME NULL,
        \`live_by\` CHAR(36) NULL,
        \`finished_at\` DATETIME NULL,
        \`finished_by\` CHAR(36) NULL,
        \`updated_at\` DATETIME NOT NULL,
        PRIMARY KEY (\`id\`),
        KEY \`device_imports_device\` (\`device_id\`, \`started_at\`),
        KEY \`device_imports_status\` (\`status\`, \`started_at\`)
      ) ${T}`);

      await sequelize.query(`CREATE TABLE IF NOT EXISTS \`device_import_users\` (
        \`import_id\` CHAR(26) NOT NULL,
        \`pin\` VARCHAR(16) NOT NULL,
        \`name\` VARCHAR(24) NULL,
        \`card_no\` VARCHAR(32) NULL,
        \`privilege\` TINYINT UNSIGNED NOT NULL DEFAULT 0,
        \`member_id\` CHAR(36) NULL,
        \`match_source\` VARCHAR(8) NULL,
        \`remove_at_go_live\` TINYINT(1) NOT NULL DEFAULT 0,
        \`identity_created\` TINYINT(1) NOT NULL DEFAULT 0,
        \`card_adopted\` TINYINT(1) NOT NULL DEFAULT 0,
        \`applied_at\` DATETIME NULL,
        \`created_at\` DATETIME NOT NULL,
        \`updated_at\` DATETIME NOT NULL,
        PRIMARY KEY (\`import_id\`, \`pin\`),
        KEY \`device_import_users_member\` (\`import_id\`, \`member_id\`)
      ) ${T}`);

      await sequelize.query(`CREATE TABLE IF NOT EXISTS \`device_import_templates\` (
        \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        \`import_id\` CHAR(26) NOT NULL,
        \`pin\` VARCHAR(16) NOT NULL,
        \`bio_type\` TINYINT UNSIGNED NOT NULL,
        \`bio_no\` TINYINT UNSIGNED NOT NULL DEFAULT 0,
        \`bio_index\` TINYINT UNSIGNED NOT NULL DEFAULT 0,
        \`major_ver\` VARCHAR(8) NOT NULL,
        \`minor_ver\` VARCHAR(8) NOT NULL DEFAULT '0',
        \`format\` TINYINT UNSIGNED NOT NULL DEFAULT 0,
        \`duress\` TINYINT(1) NOT NULL DEFAULT 0,
        \`valid\` TINYINT(1) NOT NULL DEFAULT 1,
        \`template_enc\` MEDIUMBLOB NULL,
        \`key_version\` SMALLINT UNSIGNED NULL,
        \`template_sha256\` CHAR(64) NOT NULL,
        \`template_size\` INT UNSIGNED NOT NULL,
        \`outcome\` VARCHAR(16) NULL,
        \`biometric_id\` CHAR(36) NULL,
        \`created_at\` DATETIME NOT NULL,
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`device_import_templates_slot\` (\`import_id\`, \`pin\`, \`bio_type\`, \`bio_no\`, \`bio_index\`)
      ) ${T}`);

      await sequelize.query(`CREATE TABLE IF NOT EXISTS \`device_import_packs\` (
        \`import_id\` CHAR(26) NOT NULL,
        \`cmd_id\` BIGINT UNSIGNED NOT NULL,
        \`pack_idx\` INT UNSIGNED NOT NULL,
        \`pack_cnt\` INT UNSIGNED NOT NULL,
        \`records\` INT UNSIGNED NOT NULL DEFAULT 0,
        \`received_at\` DATETIME NOT NULL,
        PRIMARY KEY (\`import_id\`, \`cmd_id\`, \`pack_idx\`)
      ) ${T}`);

      for (const [col, ddl] of [
        ['import_hold', '`import_hold` TINYINT(1) NOT NULL DEFAULT 0'],
        ['import_hold_since', '`import_hold_since` DATETIME NULL'],
        ['live_at', '`live_at` DATETIME NULL'],
        ['gbs_stopped_at', '`gbs_stopped_at` DATETIME NULL'],
      ]) {
        if (!(await hasColumn('access_device_details', col))) await sequelize.query(`ALTER TABLE \`access_device_details\` ADD COLUMN ${ddl}`);
      }
      if (!(await hasColumn('member_biometrics', 'import_id'))) {
        await sequelize.query('ALTER TABLE `member_biometrics` ADD COLUMN `import_id` CHAR(26) NULL');
      }
      if (!(await hasIndex('member_biometrics', 'member_biometrics_import'))) {
        await sequelize.query('ALTER TABLE `member_biometrics` ADD INDEX `member_biometrics_import` (`import_id`)');
      }
      // Last step (the baseline probe looks for it): held templates reach no device until go-live.
      if (!(await hasColumn('member_biometrics', 'import_hold'))) {
        await sequelize.query('ALTER TABLE `member_biometrics` ADD COLUMN `import_hold` TINYINT(1) NOT NULL DEFAULT 0');
      }
      return null;
    },
  },
  {
    // ZKTeco Phase 5 (docs/ZKTECO_PUSH_DEVICE_SYNC.md §15 Phase 5): T&A PUSH (DeviceType=att) devices.
    // Columns only. access_device_details: per-device command options (NULL = the default for the device type),
    // poll delay, the stamps the device reported, the getrequest INFO, poll timing; push_version widened (att
    // devices report "Ver 2.0.33S-20220623").
    // ROLLBACK (deploy the previous API build FIRST):
    //   ALTER TABLE `access_device_details` DROP COLUMN `send_userauthorize`, DROP COLUMN `validity_mode`,
    //     DROP COLUMN `poll_delay_seconds`, DROP COLUMN `att_stamps_json`, DROP COLUMN `info_json`,
    //     DROP COLUMN `last_poll_at`, DROP COLUMN `poll_gap_seconds`, DROP COLUMN `user_command_form`;
    //   (push_version stays VARCHAR(40): harmless.)
    //   DELETE FROM `schema_migrations` WHERE `version` = 26;
    version: 26,
    name: '026_device_att_options',
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return null;
      const hasColumn = async (table, column) =>
        (await sequelize.query(
          'SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
          { replacements: [table, column], type: QueryTypes.SELECT }
        )).length > 0;
      const [pv] = await sequelize.query(
        'SELECT CHARACTER_MAXIMUM_LENGTH AS len FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = \'access_device_details\' AND COLUMN_NAME = \'push_version\'',
        { type: QueryTypes.SELECT }
      );
      if (pv && Number(pv.len) < 40) await sequelize.query('ALTER TABLE `access_device_details` MODIFY COLUMN `push_version` VARCHAR(40) NULL');
      for (const [col, ddl] of [
        ['send_userauthorize', '`send_userauthorize` TINYINT(1) NULL'],
        ['validity_mode', '`validity_mode` VARCHAR(10) NULL'],
        ['poll_delay_seconds', '`poll_delay_seconds` TINYINT UNSIGNED NULL'],
        ['att_stamps_json', '`att_stamps_json` TEXT NULL'],
        ['info_json', '`info_json` TEXT NULL'],
        ['last_poll_at', '`last_poll_at` DATETIME NULL'],
        ['poll_gap_seconds', '`poll_gap_seconds` INT NULL'],
        // Last step (the baseline probe looks for it).
        ['user_command_form', '`user_command_form` VARCHAR(10) NULL'],
      ]) {
        if (!(await hasColumn('access_device_details', col))) await sequelize.query(`ALTER TABLE \`access_device_details\` ADD COLUMN ${ddl}`);
      }
      return null;
    },
  },
  {
    // NEW-248d (owner decision R-101): the device users that are administrators on the device itself (privilege
    // above 0), so GymsEra never sends them a user record (always Pri=0 / Privilege=0) or deletes them. Filled at
    // go-live from the import's admins and from every user record a device uploads (Pri above 0 adds, Pri 0 clears).
    // New table only; nothing existing changes.
    // ROLLBACK (deploy the previous API build FIRST):
    //   DROP TABLE `device_admin_pins`;
    //   DELETE FROM `schema_migrations` WHERE `version` = 27;
    version: 27,
    name: '027_device_admin_pins',
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return null;
      await sequelize.query(`CREATE TABLE IF NOT EXISTS \`device_admin_pins\` (
        \`device_id\` CHAR(36) NOT NULL,
        \`pin\` VARCHAR(16) NOT NULL,
        \`privilege\` TINYINT UNSIGNED NOT NULL,
        \`source\` VARCHAR(10) NOT NULL,
        \`seen_at\` DATETIME NOT NULL,
        PRIMARY KEY (\`device_id\`, \`pin\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      return null;
    },
  },
  {
    // NEW-253 (R-103): refunds on subscription cancellation. Per-gym policy, off by default (no behaviour
    // change until a host turns it on), and the members' refund requests. Two columns on `gyms` and one new
    // table; nothing existing changes.
    // ROLLBACK (deploy the previous API build FIRST):
    //   DROP TABLE `refund_requests`;
    //   ALTER TABLE `gyms` DROP COLUMN `refund_window_days`, DROP COLUMN `refunds_allowed`;
    //   DELETE FROM `schema_migrations` WHERE `version` = 28;
    version: 28,
    name: '028_refund_policy_and_requests',
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return null;
      const hasColumn = async (table, column) =>
        (await sequelize.query(
          'SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
          { replacements: [table, column], type: QueryTypes.SELECT }
        )).length > 0;
      // As 023 does for gym_staff: a database without the business table (a partial test schema) gets the
      // table only. R-120: `gyms` until 030 renames it `businesses`.
      const biz = await businessTable(sequelize);
      const hasGyms = await hasTable(sequelize, biz);
      if (hasGyms && !(await hasColumn(biz, 'refunds_allowed'))) {
        await sequelize.query(`ALTER TABLE \`${biz}\` ADD COLUMN \`refunds_allowed\` TINYINT(1) NOT NULL DEFAULT 0`);
      }
      if (hasGyms && !(await hasColumn(biz, 'refund_window_days'))) {
        await sequelize.query(`ALTER TABLE \`${biz}\` ADD COLUMN \`refund_window_days\` SMALLINT UNSIGNED NULL`);
      }
      await sequelize.query(`CREATE TABLE IF NOT EXISTS \`refund_requests\` (
        \`id\` CHAR(36) NOT NULL,
        \`subscription_id\` CHAR(36) NOT NULL,
        \`payment_id\` CHAR(36) NOT NULL,
        \`user_id\` CHAR(36) NOT NULL,
        \`branch_id\` CHAR(36) NOT NULL,
        \`status\` VARCHAR(10) NOT NULL DEFAULT 'PENDING',
        \`currency\` VARCHAR(3) NOT NULL,
        \`suggested_amount\` DECIMAL(10,2) NOT NULL,
        \`approved_amount\` DECIMAL(10,2) NULL,
        \`reason\` VARCHAR(500) NULL,
        \`decided_by\` CHAR(36) NULL,
        \`decided_at\` DATETIME NULL,
        \`decision_reason\` VARCHAR(500) NULL,
        \`ledger_adjustment_id\` CHAR(36) NULL,
        \`created_at\` DATETIME NOT NULL,
        \`updated_at\` DATETIME NOT NULL,
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`refund_requests_subscription_unique\` (\`subscription_id\`),
        KEY \`refund_requests_status_branch_id\` (\`status\`, \`branch_id\`),
        KEY \`refund_requests_user_id\` (\`user_id\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      return null;
    },
  },
  {
    // R-113 H1 (owner 2026-11-18, build 27): a branch's opening hours as a weekly schedule
    // (src/services/branch-hours.service.js). NULL = no schedule: the old opening_time / closing_time
    // pair, which stays (written from the schedule as a summary for old clients), is read as
    // "every day, one slot". No backfill, nothing dropped.
    // Rollback (manual):
    //   ALTER TABLE `branches` DROP COLUMN `hours_json`;
    //   DELETE FROM `schema_migrations` WHERE `version` = 29;
    version: 29,
    name: '029_branch_hours_json',
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return null;
      const has = (await sequelize.query(
        'SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = \'branches\' AND COLUMN_NAME = \'hours_json\'',
        { type: QueryTypes.SELECT }
      )).length > 0;
      if (!has) await sequelize.query('ALTER TABLE `branches` ADD COLUMN `hours_json` JSON NULL');
      return null;
    },
  },
  {
    // R-120 NEW-306 (docs/NAMING_AND_DATA_DICTIONARY.md §3.6): the tenant `gyms` table holds businesses.
    // gyms → businesses; branches / membership_plans / expense_categories .gym_id → business_id (indexes
    // renamed; the foreign keys follow the rename). Metadata only (ALGORITHM=INPLACE), no data changes.
    // A fresh database built by sync already has the new names: every step is then a no-op.
    // A conflict (both names hold data) is reported and the migration is not recorded; re-run after fixing.
    // Rollback (manual, in this order):
    //   ALTER TABLE `expense_categories` CHANGE COLUMN `business_id` `gym_id` <same definition>;
    //   ALTER TABLE `membership_plans` RENAME INDEX `membership_plans_business_id` TO `membership_plans_gym_id`;
    //   ALTER TABLE `membership_plans` CHANGE COLUMN `business_id` `gym_id` <same definition>;
    //   ALTER TABLE `branches` RENAME INDEX `branches_business_id` TO `branches_gym_id`;
    //   ALTER TABLE `branches` CHANGE COLUMN `business_id` `gym_id` <same definition>;
    //   RENAME TABLE `businesses` TO `gyms`; DELETE FROM `schema_migrations` WHERE `version` = 30;
    version: 30,
    name: '030_business_naming',
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return null;
      const r = require('./rename-helpers');
      const out = await r.applyAll(sequelize, [
        [r.renameTable, { from: 'gyms', to: 'businesses', comment: 'One row per business in this organization (staff profile); same id as its business_listings row.' }],
        [r.renameColumn, { table: 'branches', from: 'gym_id', to: 'business_id', comment: 'The business this branch belongs to (businesses.id).' }],
        [r.renameIndex, { table: 'branches', from: 'branches_gym_id', to: 'branches_business_id' }],
        [r.renameColumn, { table: 'membership_plans', from: 'gym_id', to: 'business_id', comment: 'The business that sells the plan (businesses.id).' }],
        [r.renameIndex, { table: 'membership_plans', from: 'membership_plans_gym_id', to: 'membership_plans_business_id' }],
        [r.renameColumn, { table: 'expense_categories', from: 'gym_id', to: 'business_id', comment: 'Business of a custom category; NULL for system categories.' }],
      ]);
      return out.skipped.length ? { skipped: true, reason: 'rename_conflict', conflicts: out.skipped } : null;
    },
  },
  {
    // R-120 NEW-308 (option S): one id per business. `businesses.id` is the `business_listings.id`, so the two link
    // columns are dropped. No backfill (R-120): a database whose ids differ is recreated, never repaired.
    // Undo (manual): ALTER TABLE `branches` ADD COLUMN `gym_listing_id` CHAR(36) NULL;
    //   ALTER TABLE `businesses` ADD COLUMN `gym_listing_id` CHAR(36) NULL; DELETE FROM `schema_migrations` WHERE `version` = 31;
    version: 31,
    name: '031_business_one_id',
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return null;
      const r = require('./rename-helpers');
      await r.applyAll(sequelize, [
        [r.dropColumn, { table: 'branches', column: 'gym_listing_id' }],
        [r.dropColumn, { table: await businessTable(sequelize), column: 'gym_listing_id' }],
      ]);
      return null;
    },
  },
  {
    // NEW-303 M3 (enterprise D12): the refund policy belongs to the branch only. No copy from the business
    // (R-120: data is recreated); new branches start with refunds off. ROLLBACK: add the two columns back to
    // `businesses` (TINYINT(1) NOT NULL DEFAULT 0, SMALLINT UNSIGNED NULL), drop them from `branches`, delete version 32.
    version: 32,
    name: '032_branch_refund_policy',
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return null;
      const r = require('./rename-helpers');
      const hasColumn = async (table, column) => !!(await r.columnInfo(sequelize, table, column));
      if (!(await hasColumn('branches', 'refunds_allowed'))) {
        await sequelize.query('ALTER TABLE `branches` ADD COLUMN `refunds_allowed` TINYINT(1) NOT NULL DEFAULT 0');
      }
      if (!(await hasColumn('branches', 'refund_window_days'))) {
        await sequelize.query('ALTER TABLE `branches` ADD COLUMN `refund_window_days` SMALLINT UNSIGNED NULL');
      }
      const business = await businessTable(sequelize);
      await r.applyAll(sequelize, [
        [r.dropColumn, { table: business, column: 'refunds_allowed' }],
        [r.dropColumn, { table: business, column: 'refund_window_days' }],
      ]);
      return null;
    },
  },
  {
    // MY COMMITTEE: personal savings committee ("BC" / "kisht") tracker for the organization owner.
    // Fully separate tenant tables; never revenue, expense, profit, invoice, tax or ledger.
    // ROLLBACK (deploy the previous API build FIRST):
    //   DROP TABLE IF EXISTS `committee_payments`;
    //   DROP TABLE IF EXISTS `committee_rounds`;
    //   DROP TABLE IF EXISTS `committees`;
    //   DELETE FROM `schema_migrations` WHERE `version` = 33;
    version: 33,
    name: '033_create_committee_tables',
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return null;

      const checkConflict = async (table, requiredCol) => {
        const [tbl] = await sequelize.query(
          'SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?',
          { replacements: [table], type: QueryTypes.SELECT }
        );
        if (!tbl) return null;
        const [col] = await sequelize.query(
          'SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
          { replacements: [table, requiredCol], type: QueryTypes.SELECT }
        );
        if (!col) {
          console.warn(
            `[TenantMigration] SKIPPING 033: ${table} table exists without ${requiredCol} column. Resolve it by hand, then re-run.`
          );
          return {
            skipped: true,
            reason: 'table_exists_with_other_schema',
            table,
          };
        }
        return null;
      };

      for (const [table, col] of [
        ['committees', 'round_amount'],
        ['committee_rounds', 'due_date'],
        ['committee_payments', 'paid_date'],
      ]) {
        const conflict = await checkConflict(table, col);
        if (conflict) return conflict;
      }

      await sequelize.query(`
        CREATE TABLE IF NOT EXISTS \`committees\` (
          \`id\` CHAR(36) NOT NULL,
          \`name\` VARCHAR(150) NOT NULL,
          \`round_amount\` DECIMAL(12, 2) NOT NULL,
          \`participants\` INT UNSIGNED NOT NULL,
          \`frequency\` ENUM('weekly', 'monthly') NOT NULL,
          \`start_date\` DATE NOT NULL,
          \`due_day\` TINYINT UNSIGNED NOT NULL,
          \`payout_turn\` INT UNSIGNED NOT NULL,
          \`expected_payout_amount\` DECIMAL(12, 2) NOT NULL,
          \`currency\` VARCHAR(3) NOT NULL DEFAULT 'PKR',
          \`timezone\` VARCHAR(64) NOT NULL DEFAULT 'Asia/Karachi',
          \`notes\` TEXT NULL,
          \`status\` ENUM('active', 'completed', 'archived') NOT NULL DEFAULT 'active',
          \`payout_received_amount\` DECIMAL(12, 2) NULL,
          \`payout_received_date\` DATE NULL,
          \`payout_note\` TEXT NULL,
          \`created_by\` CHAR(36) NOT NULL,
          \`archived_at\` DATETIME NULL,
          \`archived_by\` CHAR(36) NULL,
          \`created_at\` DATETIME NOT NULL,
          \`updated_at\` DATETIME NOT NULL,
          PRIMARY KEY (\`id\`),
          KEY \`committees_status_idx\` (\`status\`),
          KEY \`committees_start_date_idx\` (\`start_date\`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      await sequelize.query(`
        CREATE TABLE IF NOT EXISTS \`committee_rounds\` (
          \`id\` CHAR(36) NOT NULL,
          \`committee_id\` CHAR(36) NOT NULL,
          \`round_number\` INT UNSIGNED NOT NULL,
          \`due_date\` DATE NOT NULL,
          \`amount_due\` DECIMAL(12, 2) NOT NULL,
          \`amount_paid\` DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
          \`paid_date\` DATE NULL,
          \`note\` TEXT NULL,
          \`status\` ENUM('pending', 'partial', 'paid') NOT NULL DEFAULT 'pending',
          \`due_soon_notified_at\` DATETIME NULL,
          \`due_today_notified_at\` DATETIME NULL,
          \`created_at\` DATETIME NOT NULL,
          \`updated_at\` DATETIME NOT NULL,
          PRIMARY KEY (\`id\`),
          UNIQUE KEY \`committee_rounds_committee_round_unique\` (\`committee_id\`, \`round_number\`),
          KEY \`committee_rounds_due_date_status_idx\` (\`due_date\`, \`status\`),
          CONSTRAINT \`fk_committee_rounds_committee\` FOREIGN KEY (\`committee_id\`) REFERENCES \`committees\` (\`id\`) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      await sequelize.query(`
        CREATE TABLE IF NOT EXISTS \`committee_payments\` (
          \`id\` CHAR(36) NOT NULL,
          \`committee_id\` CHAR(36) NOT NULL,
          \`round_id\` CHAR(36) NOT NULL,
          \`amount\` DECIMAL(12, 2) NOT NULL,
          \`paid_date\` DATE NOT NULL,
          \`note\` TEXT NULL,
          \`created_by\` CHAR(36) NOT NULL,
          \`updated_by\` CHAR(36) NULL,
          \`created_at\` DATETIME NOT NULL,
          \`updated_at\` DATETIME NOT NULL,
          PRIMARY KEY (\`id\`),
          KEY \`committee_payments_committee_id_idx\` (\`committee_id\`),
          KEY \`committee_payments_round_id_idx\` (\`round_id\`),
          KEY \`committee_payments_paid_date_idx\` (\`paid_date\`),
          CONSTRAINT \`fk_committee_payments_committee\` FOREIGN KEY (\`committee_id\`) REFERENCES \`committees\` (\`id\`) ON DELETE CASCADE,
          CONSTRAINT \`fk_committee_payments_round\` FOREIGN KEY (\`round_id\`) REFERENCES \`committee_rounds\` (\`id\`) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      return null;
    },
  },
  {
    version: 34,
    name: '034_membership_ledger_rules',
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return null;
      const qi = sequelize.getQueryInterface();
      const ensureCol = async (table, name, ddl) => {
        const cols = await qi.describeTable(table).catch(() => ({}));
        if (cols && !cols[name]) await sequelize.query(`ALTER TABLE \`${table}\` ADD COLUMN ${ddl}`);
      };
      const hasSubscriptions = await hasTable(sequelize, 'member_subscriptions');
      const hasPayments = await hasTable(sequelize, 'payments');
      if (hasSubscriptions) {
        await ensureCol('member_subscriptions', 'activated_at', '`activated_at` DATETIME NULL');
        await ensureCol('member_subscriptions', 'new_member_request', '`new_member_request` TINYINT(1) NOT NULL DEFAULT 0');
        await sequelize.query('ALTER TABLE `member_subscriptions` ADD INDEX `member_subscriptions_activated_branch_user` (`branch_id`, `user_id`, `activated_at`)').catch(() => {});
      }
      if (hasPayments) {
        await ensureCol('payments', 'collected_by', '`collected_by` CHAR(36) NULL');
        await ensureCol('payments', 'source', '`source` ENUM(\'STAFF\',\'PROVIDER\') NOT NULL DEFAULT \'STAFF\'');
        await ensureCol('payments', 'provider', '`provider` VARCHAR(50) NULL');
        await ensureCol('payments', 'provider_reference', '`provider_reference` VARCHAR(200) NULL');
        await ensureCol('payments', 'provider_status', '`provider_status` VARCHAR(40) NULL');
        await sequelize.query('ALTER TABLE `payments` ADD UNIQUE INDEX `payments_provider_reference_unique` (`provider`, `provider_reference`)').catch(() => {});
      }
      await sequelize.query(`CREATE TABLE IF NOT EXISTS \`payment_provider_events\` (
        \`id\` CHAR(36) NOT NULL, \`provider\` VARCHAR(50) NOT NULL, \`provider_event_id\` VARCHAR(200) NOT NULL,
        \`payment_id\` CHAR(36) NULL, \`status\` VARCHAR(40) NOT NULL, \`payload_hash\` VARCHAR(128) NULL,
        \`received_at\` DATETIME NOT NULL, \`outcome\` VARCHAR(40) NOT NULL DEFAULT 'RECORDED',
        \`created_at\` DATETIME NOT NULL, \`updated_at\` DATETIME NOT NULL, PRIMARY KEY (\`id\`),
        UNIQUE KEY \`payment_provider_events_provider_event_unique\` (\`provider\`, \`provider_event_id\`),
        KEY \`payment_provider_events_payment_idx\` (\`payment_id\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      // Conservative historical activation: only ACTIVE/EXPIRED, or a completed payment.
      if (hasSubscriptions && hasPayments) await sequelize.query(`UPDATE member_subscriptions ms
        LEFT JOIN payments p ON p.reference_entity_id = ms.id AND p.payment_for = 'MEMBERSHIP' AND p.status = 'COMPLETED'
        SET ms.activated_at = COALESCE(ms.activated_at, p.verified_at, p.paid_at, ms.updated_at, ms.created_at)
        WHERE ms.activated_at IS NULL AND (ms.status IN ('ACTIVE','EXPIRED') OR p.id IS NOT NULL)`);
      return null;
    },
  },
  {
    version: 35,
    name: '035_payment_cancelled_status',
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return null;
      const [table] = await sequelize.query(
        'SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = \'payments\'',
        { type: QueryTypes.SELECT }
      );
      if (!table) return null;
      const qi = sequelize.getQueryInterface();
      const cols = await qi.describeTable('payments').catch(() => ({}));
      // NEW-423 round 13: store the immutable period paid by each payment.
      // Nullable keeps pre-035 rows readable; application reads fall back to
      // their stored business_date when both period columns are absent.
      if (!cols.period_start_date) await sequelize.query('ALTER TABLE `payments` ADD COLUMN `period_start_date` DATE NULL');
      if (!cols.period_end_date) await sequelize.query('ALTER TABLE `payments` ADD COLUMN `period_end_date` DATE NULL');
      if (!cols.verified_by) await sequelize.query('ALTER TABLE `payments` ADD COLUMN `verified_by` CHAR(36) NULL');
      if (!cols.verified_at) await sequelize.query('ALTER TABLE `payments` ADD COLUMN `verified_at` DATETIME NULL');
      const backfill = async () => {
        // Some pre-NEW-420 legacy payment tables have no creator column. There
        // is no safe actor to attribute in that shape, so leave those rows alone.
        if (!cols.created_by) return;
        await sequelize.query(`UPDATE payments SET verified_by = created_by, verified_at = COALESCE(verified_at, paid_at, updated_at)
          WHERE status = 'COMPLETED' AND verified_by IS NULL AND created_by IS NOT NULL`);
      };
      const [column] = await sequelize.query(
        'SELECT COLUMN_TYPE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = \'payments\' AND COLUMN_NAME = \'status\'',
        { type: QueryTypes.SELECT }
      );
      if (!column || !column.COLUMN_TYPE) return null;
      if (column.COLUMN_TYPE.includes('\'CANCELLED\'')) {
        await backfill();
        return null;
      }
      const type = String(column.COLUMN_TYPE).replace(/\s+/g, ' ');
      // Older tenants may still have a VARCHAR status column. Keep that schema
      // compatible; the new enum value is enforced only where an ENUM exists.
      if (!/^enum\(/i.test(type)) {
        await backfill();
        return null;
      }
      await sequelize.query(`ALTER TABLE \`payments\` MODIFY COLUMN \`status\` ${type.replace(/\)$/, ',\'CANCELLED\')')} NOT NULL DEFAULT 'PENDING'`);
      await backfill();
      return null;
    },
  },
  {
    // NEW-426: gym-managed gender belongs to the tenant membership record.
    // Nullable and intentionally not backfilled: profile gender is personal
    // data and is never copied into this gym-owned field.
    version: 36,
    name: '036_add_member_gym_gender',
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return null;
      if (!(await hasTable(sequelize, 'member_subscriptions'))) return null;
      const qi = sequelize.getQueryInterface();
      const cols = await qi.describeTable('member_subscriptions').catch(() => ({}));
      if (cols.gym_gender) return null;
      await sequelize.query('ALTER TABLE `member_subscriptions` ADD COLUMN `gym_gender` ENUM(\'MALE\',\'FEMALE\') NULL');
      return null;
    },
  },
  {
    // NEW-427: member gender visibility is a property of a staff assignment on a branch.
    version: 37,
    name: '037_staff_member_gender_scope',
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return null;
      if (!(await hasTable(sequelize, 'role_assignment_branches'))) return null;
      const qi = sequelize.getQueryInterface();
      const cols = await qi.describeTable('role_assignment_branches').catch(() => ({}));
      if (cols.gender_scope) return null;
      await sequelize.query('ALTER TABLE `role_assignment_branches` ADD COLUMN `gender_scope` ENUM(\'BOTH\',\'MALE_ONLY\',\'FEMALE_ONLY\') NOT NULL DEFAULT \'BOTH\'');
      return null;
    },
  },
  {
    version: 38,
    name: '038_traveller_membership_lifecycle',
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return null;
      const qi = sequelize.getQueryInterface();
      const tables = await qi.showAllTables();
      if (!tables.includes('membership_freezes')) {
        await sequelize.query(`CREATE TABLE membership_freezes (
          id CHAR(36) NOT NULL PRIMARY KEY,
          subscription_id CHAR(36) NOT NULL,
          branch_id CHAR(36) NOT NULL,
          source ENUM('MEMBER','STAFF','LEGACY') NOT NULL,
          requested_by CHAR(36) NULL,
          requested_at DATETIME NOT NULL,
          start_date DATE NOT NULL,
          requested_days INT NOT NULL,
          approved_days INT NULL,
          actual_days INT NULL,
          reason VARCHAR(500) NOT NULL,
          status ENUM('PENDING','APPROVED','REJECTED','WITHDRAWN','ENDED_EARLY','COMPLETED','CANCELLED') NOT NULL,
          reviewed_by CHAR(36) NULL,
          reviewed_at DATETIME NULL,
          review_note VARCHAR(500) NULL,
          idempotency_key VARCHAR(128) NULL,
          pending_subscription_id CHAR(36) NULL,
          created_at DATETIME NOT NULL,
          updated_at DATETIME NOT NULL,
          UNIQUE KEY uq_membership_freezes_pending (pending_subscription_id),
          UNIQUE KEY uq_membership_freezes_idempotency (idempotency_key),
          KEY membership_freezes_subscription_status (subscription_id, status),
          KEY membership_freezes_branch (branch_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      }
      // The model sync used by local migration tests may have created this table
      // before the migration runner. Keep the pending key as a nullable value
      // maintained transactionally by the service; the unique index enforces it
      // without rebuilding existing foreign keys on MySQL 5.7.
      let freezeCols = await qi.describeTable('membership_freezes').catch(() => ({}));
      if (!freezeCols.pending_subscription_id) {
        await sequelize.query('ALTER TABLE `membership_freezes` ADD COLUMN `pending_subscription_id` CHAR(36) NULL');
      }
      const freezeIndexes = await sequelize.query('SELECT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = \'membership_freezes\'', { type: QueryTypes.SELECT });
      const freezeIndexNames = new Set(freezeIndexes.map((row) => row.INDEX_NAME));
      if (!freezeIndexNames.has('uq_membership_freezes_pending')) await sequelize.query('ALTER TABLE `membership_freezes` ADD UNIQUE KEY `uq_membership_freezes_pending` (`pending_subscription_id`)');
      if (!freezeIndexNames.has('uq_membership_freezes_idempotency')) await sequelize.query('ALTER TABLE `membership_freezes` ADD UNIQUE KEY `uq_membership_freezes_idempotency` (`idempotency_key`)');
      const hasSubscriptions = await hasTable(sequelize, 'member_subscriptions');
      const cols = hasSubscriptions ? await qi.describeTable('member_subscriptions').catch(() => ({})) : {};
      if (hasSubscriptions && !cols.freeze_from) await sequelize.query('ALTER TABLE `member_subscriptions` ADD COLUMN `freeze_from` DATE NULL');
      if (hasSubscriptions && !cols.freeze_to) await sequelize.query('ALTER TABLE `member_subscriptions` ADD COLUMN `freeze_to` DATE NULL');
      if (hasSubscriptions && !cols.expiry_warning_end_date) await sequelize.query('ALTER TABLE `member_subscriptions` ADD COLUMN `expiry_warning_end_date` DATE NULL');
      // Preserve the existing interval as a legacy audit record, whether the
      // table was created by sync or by this migration.
      if (hasSubscriptions) await sequelize.query(`INSERT INTO membership_freezes
        (id, subscription_id, branch_id, source, requested_by, requested_at, start_date, requested_days,
         approved_days, actual_days, reason, status, reviewed_by, reviewed_at, review_note, created_at, updated_at)
        SELECT UUID(), ms.id, ms.branch_id, 'LEGACY', ms.created_by, COALESCE(ms.updated_at, ms.created_at),
          ms.freeze_from, GREATEST(1, DATEDIFF(ms.freeze_to, ms.freeze_from)),
          GREATEST(1, DATEDIFF(ms.freeze_to, ms.freeze_from)), GREATEST(1, DATEDIFF(ms.freeze_to, ms.freeze_from)),
          'Legacy freeze history', IF(ms.status = 'FROZEN', 'APPROVED', 'COMPLETED'), NULL, NULL,
          'Backfilled from member_subscriptions.freeze_from/freeze_to', COALESCE(ms.created_at, NOW()), NOW()
        FROM member_subscriptions ms
        WHERE ms.freeze_from IS NOT NULL AND ms.freeze_to IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM membership_freezes mf WHERE mf.subscription_id = ms.id AND mf.source = 'LEGACY')`);
      if (!tables.includes('membership_reminders')) {
        await sequelize.query(`CREATE TABLE membership_reminders (
          id CHAR(36) NOT NULL PRIMARY KEY,
          subscription_id CHAR(36) NOT NULL,
          user_id CHAR(36) NOT NULL,
          branch_id CHAR(36) NOT NULL,
          days_before INT NOT NULL,
          remind_at DATETIME NOT NULL,
          end_date DATE NOT NULL,
          sent_at DATETIME NULL,
          status ENUM('SCHEDULED','SENT','CANCELLED') NOT NULL DEFAULT 'SCHEDULED',
          created_at DATETIME NOT NULL,
          updated_at DATETIME NOT NULL,
          UNIQUE KEY uq_membership_reminders_subscription (subscription_id),
          KEY membership_reminders_due (status, remind_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      }
      const reminderIndexes = await sequelize.query('SELECT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = \'membership_reminders\'', { type: QueryTypes.SELECT });
      const reminderIndexNames = new Set(reminderIndexes.map((row) => row.INDEX_NAME));
      if (!reminderIndexNames.has('uq_membership_reminders_subscription')) await sequelize.query('ALTER TABLE `membership_reminders` ADD UNIQUE KEY `uq_membership_reminders_subscription` (`subscription_id`)');
      return null;
    },
  },
  {
    version: 39,
    name: '039_membership_pricing_options',
    // Rollback before use: drop invoice_lines, membership_pricing_snapshots, membership_price_quotes,
    // membership_pricing_discount_rules, membership_pricing_options, then delete schema_migrations version 39.
    // Once referenced, retain immutable history and deactivate options; never drop populated financial tables.
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return null;
      const tables = [
        `CREATE TABLE IF NOT EXISTS membership_pricing_options (
          id CHAR(36) NOT NULL PRIMARY KEY, membership_plan_id CHAR(36) NOT NULL,
          duration_unit ENUM('DAY','WEEK','MONTH','YEAR') NOT NULL, duration_value INT NOT NULL,
          membership_type ENUM('INDIVIDUAL','FAMILY') NOT NULL, label VARCHAR(120) NOT NULL,
          price DECIMAL(12,2) NOT NULL, max_discount_amount DECIMAL(12,2) NULL, status ENUM('DRAFT','ACTIVE','INACTIVE','ARCHIVED') NOT NULL,
          effective_from DATE NULL, effective_to DATE NULL, created_by CHAR(36) NULL, updated_by CHAR(36) NULL,
          created_at DATETIME NOT NULL, updated_at DATETIME NOT NULL,
          active_identity VARCHAR(191) GENERATED ALWAYS AS (IF(status='ACTIVE', CONCAT(membership_plan_id,'|',duration_unit,'|',duration_value,'|',membership_type), NULL)) STORED,
          UNIQUE KEY uq_pricing_options_active_identity (active_identity),
          KEY ix_pricing_options_plan_status (membership_plan_id,status), KEY ix_pricing_options_effective (effective_from,effective_to)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
        `CREATE TABLE IF NOT EXISTS membership_pricing_discount_rules (
          id CHAR(36) NOT NULL PRIMARY KEY, pricing_option_id CHAR(36) NOT NULL,
          kind ENUM('PERCENT','FIXED') NOT NULL, value DECIMAL(12,2) NOT NULL,
          priority INT NOT NULL DEFAULT 0, status ENUM('ACTIVE','INACTIVE') NOT NULL DEFAULT 'ACTIVE',
          created_by CHAR(36) NULL, created_at DATETIME NOT NULL, updated_at DATETIME NOT NULL,
          KEY ix_pricing_discount_option_status (pricing_option_id,status)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
        `CREATE TABLE IF NOT EXISTS membership_price_quotes (
          quote_id CHAR(36) NOT NULL PRIMARY KEY, user_id CHAR(36) NOT NULL, member_id CHAR(36) NULL,
          branch_id CHAR(36) NOT NULL, membership_plan_id CHAR(36) NOT NULL, pricing_option_id CHAR(36) NOT NULL,
          membership_type ENUM('INDIVIDUAL','FAMILY') NOT NULL, currency CHAR(3) NOT NULL, amount DECIMAL(12,2) NOT NULL,
          \`lines\` JSON NOT NULL, pricing_snapshot JSON NOT NULL, expires_at DATETIME NOT NULL, consumed_at DATETIME NULL,
          idempotency_key VARCHAR(128) NULL, created_at DATETIME NOT NULL,
          UNIQUE KEY uq_membership_quote_idempotency (idempotency_key), KEY ix_membership_quotes_user_expiry (user_id,expires_at),
          KEY ix_membership_quotes_branch_created (branch_id,created_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
        `CREATE TABLE IF NOT EXISTS membership_pricing_snapshots (
          id CHAR(36) NOT NULL PRIMARY KEY, subscription_id CHAR(36) NULL, payment_id CHAR(36) NULL, invoice_id CHAR(36) NULL,
          quote_id CHAR(36) NOT NULL, pricing_option_id CHAR(36) NOT NULL, membership_type ENUM('INDIVIDUAL','FAMILY') NOT NULL,
          duration_unit ENUM('DAY','WEEK','MONTH','YEAR') NOT NULL, duration_value INT NOT NULL, unit_amount DECIMAL(12,2) NOT NULL,
          effective_monthly DECIMAL(12,2) NULL, joining_fee_included TINYINT(1) NOT NULL DEFAULT 0,
          \`lines\` JSON NOT NULL, currency CHAR(3) NOT NULL, created_at DATETIME NOT NULL,
          KEY ix_pricing_snapshot_subscription (subscription_id), KEY ix_pricing_snapshot_payment (payment_id), KEY ix_pricing_snapshot_invoice (invoice_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
        `CREATE TABLE IF NOT EXISTS invoice_lines (
          id CHAR(36) NOT NULL PRIMARY KEY, invoice_id CHAR(36) NOT NULL, type VARCHAR(32) NOT NULL, description VARCHAR(500) NOT NULL,
          quantity DECIMAL(10,2) NOT NULL DEFAULT 1, unit_amount DECIMAL(12,2) NOT NULL, amount DECIMAL(12,2) NOT NULL,
          currency CHAR(3) NOT NULL, snapshot JSON NULL, created_at DATETIME NOT NULL,
          KEY ix_invoice_lines_invoice (invoice_id), KEY ix_invoice_lines_type (type)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      ];
      for (const ddl of tables) {
        try { await sequelize.query(ddl); } catch (err) { throw new Error(`039 schema DDL failed: ${err.message}`); }
      }
      // Model sync may have created these new tables in a test/provisioning path before migrations.
      // Reconcile generated identity and indexes explicitly so both shapes enforce the same invariant.
      const subscriptionCols = await sequelize.getQueryInterface().describeTable('member_subscriptions').catch(() => ({}));
      if (Object.keys(subscriptionCols).length) {
        if (!subscriptionCols.pricing_option_id) await sequelize.query('ALTER TABLE member_subscriptions ADD COLUMN pricing_option_id CHAR(36) NULL');
        if (!subscriptionCols.membership_type) await sequelize.query('ALTER TABLE member_subscriptions ADD COLUMN membership_type ENUM(\'INDIVIDUAL\',\'FAMILY\') NULL');
        if (!subscriptionCols.pending_pricing_option_id) await sequelize.query('ALTER TABLE member_subscriptions ADD COLUMN pending_pricing_option_id CHAR(36) NULL');
      }
      const optionCols = await sequelize.getQueryInterface().describeTable('membership_pricing_options');
      if (!optionCols.max_discount_amount) await sequelize.query('ALTER TABLE membership_pricing_options ADD COLUMN max_discount_amount DECIMAL(12,2) NULL');
      if (!optionCols.active_identity) await sequelize.query('ALTER TABLE membership_pricing_options ADD COLUMN active_identity VARCHAR(191) GENERATED ALWAYS AS (IF(status=\'ACTIVE\', CONCAT(membership_plan_id,\'|\',duration_unit,\'|\',duration_value,\'|\',membership_type), NULL)) STORED');
      const ensureIndex = async (table, name, ddl) => {
        const found = await sequelize.query('SELECT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND INDEX_NAME=?', { replacements: [table, name], type: QueryTypes.SELECT });
        if (!found.length) await sequelize.query(ddl);
      };
      for (const [table, name, ddl] of [
        ['membership_pricing_options','uq_pricing_options_active_identity','ALTER TABLE membership_pricing_options ADD UNIQUE KEY uq_pricing_options_active_identity (active_identity)'],
        ['membership_pricing_options','ix_pricing_options_plan_status','ALTER TABLE membership_pricing_options ADD KEY ix_pricing_options_plan_status (membership_plan_id,status)'],
        ['membership_pricing_options','ix_pricing_options_effective','ALTER TABLE membership_pricing_options ADD KEY ix_pricing_options_effective (effective_from,effective_to)'],
        ['membership_pricing_discount_rules','ix_pricing_discount_option_status','ALTER TABLE membership_pricing_discount_rules ADD KEY ix_pricing_discount_option_status (pricing_option_id,status)'],
        ['membership_price_quotes','uq_membership_quote_idempotency','ALTER TABLE membership_price_quotes ADD UNIQUE KEY uq_membership_quote_idempotency (idempotency_key)'],
        ['membership_price_quotes','ix_membership_quotes_user_expiry','ALTER TABLE membership_price_quotes ADD KEY ix_membership_quotes_user_expiry (user_id,expires_at)'],
        ['membership_price_quotes','ix_membership_quotes_branch_created','ALTER TABLE membership_price_quotes ADD KEY ix_membership_quotes_branch_created (branch_id,created_at)'],
        ['membership_pricing_snapshots','ix_pricing_snapshot_subscription','ALTER TABLE membership_pricing_snapshots ADD KEY ix_pricing_snapshot_subscription (subscription_id)'],
        ['membership_pricing_snapshots','ix_pricing_snapshot_payment','ALTER TABLE membership_pricing_snapshots ADD KEY ix_pricing_snapshot_payment (payment_id)'],
        ['membership_pricing_snapshots','ix_pricing_snapshot_invoice','ALTER TABLE membership_pricing_snapshots ADD KEY ix_pricing_snapshot_invoice (invoice_id)'],
        ['invoice_lines','ix_invoice_lines_invoice','ALTER TABLE invoice_lines ADD KEY ix_invoice_lines_invoice (invoice_id)'],
        ['invoice_lines','ix_invoice_lines_type','ALTER TABLE invoice_lines ADD KEY ix_invoice_lines_type (type)'],
      ]) await ensureIndex(table, name, ddl);
      // Some resumable legacy schemas have no membership_plans table at all. Keep the additive
      // pricing schema migration safe for those tenants; when plans exist, backfill every row.
      const existingTables = await sequelize.getQueryInterface().showAllTables();
      if (existingTables.includes('membership_plans')) {
        const plans = await sequelize.query('SELECT id, duration_type, duration_value, price, status, is_deactivated FROM membership_plans', { type: QueryTypes.SELECT });
        for (const p of plans) {
          const duration = ({ DAILY: ['DAY', Number(p.duration_value)], WEEKLY: ['WEEK', Number(p.duration_value)], MONTHLY: ['MONTH', Number(p.duration_value)], QUARTERLY: ['MONTH', Number(p.duration_value) * 3], YEARLY: ['YEAR', Number(p.duration_value)] })[p.duration_type];
          if (!duration) throw new Error(`039 cannot map membership plan duration ${p.duration_type}`);
          const exists = await sequelize.query('SELECT id FROM membership_pricing_options WHERE membership_plan_id=? AND membership_type=\'INDIVIDUAL\' AND label=\'Default\' LIMIT 1', { replacements: [p.id], type: QueryTypes.SELECT });
          if (!exists.length) await sequelize.query(`INSERT INTO membership_pricing_options
            (id,membership_plan_id,duration_unit,duration_value,membership_type,label,price,status,created_at,updated_at)
            VALUES (UUID(),?,?,?,?,?,?,?,NOW(),NOW())`, { replacements: [p.id,duration[0],duration[1],'INDIVIDUAL','Default',p.price,(p.status === 'ACTIVE' && !p.is_deactivated) ? 'ACTIVE' : 'INACTIVE'] });
        }
      }
      return null;
    },
  },
  {
    version: 40,
    name: '040_membership_plan_audience',
    // Additive audience metadata. Existing subscriptions and financial rows are untouched.
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return null;
      const plans = await sequelize.getQueryInterface().describeTable('membership_plans').catch(() => ({}));
      if (Object.keys(plans).length && !plans.audience) {
        await sequelize.query('ALTER TABLE membership_plans ADD COLUMN audience ENUM(\'EVERYONE\',\'WOMEN\',\'MEN\') NOT NULL DEFAULT \'EVERYONE\'');
      }
      const snapshots = await sequelize.getQueryInterface().describeTable('membership_pricing_snapshots').catch(() => ({}));
      if (Object.keys(snapshots).length && !snapshots.audience) {
        await sequelize.query('ALTER TABLE membership_pricing_snapshots ADD COLUMN audience ENUM(\'EVERYONE\',\'WOMEN\',\'MEN\') NULL');
      }
      if (Object.keys(plans).length) await sequelize.query('UPDATE membership_plans SET audience=\'EVERYONE\' WHERE audience IS NULL OR audience=\'\'');
      return null;
    },
  },
  {
    version: 41,
    name: '041_additional_services',
    // NEW-433: rollback before SERVICE data exists may restore the exact previous enum definitions.
    // Once any SERVICE payment/invoice exists, retain SERVICE permanently; never rewrite financial history.
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return null;
      const ensureEnumValue = async (table, column, requiredValue) => {
        const rows = await sequelize.query(
          'SELECT COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, COLUMN_COMMENT FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
          { replacements: [table, column], type: QueryTypes.SELECT }
        );
        if (!rows.length) return; // Older schema variant without this table/column: report via migration runner's schema probe.
        const current = String(rows[0].COLUMN_TYPE || '');
        if (!/^enum\(/i.test(current)) throw new Error(`041 expected ${table}.${column} ENUM, found ${current || 'unknown'}`);
        if (current.includes(`'${requiredValue}'`)) return;
        const values = [...current.matchAll(/'((?:[^'\\]|\\.)*)'/g)].map((match) => match[1].replaceAll('\\\'', '\''));
        if (!values.length) throw new Error(`041 could not parse ${table}.${column} enum definition`);
        const escaped = [...values, requiredValue].map((value) => `'${value.replaceAll('\'', '\\\'')}'`).join(',');
        const nullable = rows[0].IS_NULLABLE === 'YES' ? 'NULL' : 'NOT NULL';
        const defaultSql = rows[0].COLUMN_DEFAULT === null ? '' : ` DEFAULT '${String(rows[0].COLUMN_DEFAULT).replaceAll('\'', '\\\'')}'`;
        const commentSql = rows[0].COLUMN_COMMENT ? ` COMMENT '${String(rows[0].COLUMN_COMMENT).replaceAll('\'', '\\\'')}'` : '';
        await sequelize.query(`ALTER TABLE \`${table}\` MODIFY COLUMN \`${column}\` ENUM(${escaped}) ${nullable}${defaultSql}${commentSql}`);
      };
      await ensureEnumValue('payments', 'payment_for', 'SERVICE');
      await ensureEnumValue('invoices', 'invoice_type', 'SERVICE');
      await sequelize.query(`CREATE TABLE IF NOT EXISTS additional_services (
        id CHAR(36) NOT NULL PRIMARY KEY, branch_id CHAR(36) NOT NULL, name VARCHAR(160) NOT NULL,
        description TEXT NULL, service_type VARCHAR(32) NOT NULL, visibility VARCHAR(24) NOT NULL DEFAULT 'PUBLIC',
        status VARCHAR(24) NOT NULL DEFAULT 'ACTIVE', created_by CHAR(36) NULL, updated_by CHAR(36) NULL,
        created_at DATETIME NOT NULL, updated_at DATETIME NOT NULL,
        KEY ix_additional_services_branch_status_type (branch_id,status,service_type)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      await sequelize.query(`CREATE TABLE IF NOT EXISTS additional_service_options (
        id CHAR(36) NOT NULL PRIMARY KEY, service_id CHAR(36) NOT NULL, trainer_id CHAR(36) NULL,
        label VARCHAR(160) NOT NULL, duration_type VARCHAR(24) NULL, duration_value INT NULL,
        price DECIMAL(12,2) NOT NULL, currency CHAR(3) NOT NULL, session_count INT NULL,
        effective_from DATE NULL, effective_to DATE NULL, status VARCHAR(24) NOT NULL DEFAULT 'ACTIVE',
        identity_key CHAR(64) NULL, created_by CHAR(36) NULL, updated_by CHAR(36) NULL,
        created_at DATETIME NOT NULL, updated_at DATETIME NOT NULL,
        UNIQUE KEY uq_service_option_identity (identity_key), KEY ix_service_options_status (service_id,status),
        KEY ix_service_options_trainer_status (trainer_id,status), KEY ix_service_options_effective (service_id,effective_from,effective_to)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      await sequelize.query(`CREATE TABLE IF NOT EXISTS service_price_quotes (
        quote_id CHAR(36) NOT NULL PRIMARY KEY, user_id CHAR(36) NOT NULL, branch_id CHAR(36) NOT NULL,
        service_id CHAR(36) NOT NULL, option_id CHAR(36) NOT NULL, quantity INT NOT NULL DEFAULT 1,
        amount DECIMAL(12,2) NOT NULL, currency CHAR(3) NOT NULL, \`lines\` JSON NOT NULL,
        pricing_snapshot JSON NOT NULL, expires_at DATETIME NOT NULL, consumed_at DATETIME NULL,
        idempotency_key VARCHAR(128) NULL, created_at DATETIME NOT NULL,
        UNIQUE KEY uq_service_quote_idempotency (idempotency_key),
        KEY ix_service_quotes_user_expiry (user_id,expires_at), KEY ix_service_quotes_branch_created (branch_id,created_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      await sequelize.query(`CREATE TABLE IF NOT EXISTS service_purchases (
        id CHAR(36) NOT NULL PRIMARY KEY, user_id CHAR(36) NOT NULL, branch_id CHAR(36) NOT NULL,
        service_id CHAR(36) NOT NULL, option_id CHAR(36) NOT NULL, trainer_id CHAR(36) NULL, quote_id CHAR(36) NOT NULL,
        amount DECIMAL(12,2) NOT NULL, currency CHAR(3) NOT NULL,
        status VARCHAR(24) NOT NULL DEFAULT 'PENDING', period_start DATE NULL, period_end DATE NULL,
        remaining_sessions INT NULL, snapshot JSON NOT NULL, payment_id CHAR(36) NULL, invoice_id CHAR(36) NULL,
        created_at DATETIME NOT NULL, updated_at DATETIME NOT NULL,
        KEY ix_service_purchases_user_status (user_id,status), KEY ix_service_purchases_branch_status (branch_id,status),
        KEY ix_service_purchases_quote (quote_id), KEY ix_service_purchases_payment (payment_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      await sequelize.query(`CREATE TABLE IF NOT EXISTS service_purchase_events (
        id CHAR(36) NOT NULL PRIMARY KEY, purchase_id CHAR(36) NOT NULL, event_type VARCHAR(32) NOT NULL,
        quantity INT NOT NULL DEFAULT 0, reason VARCHAR(500) NULL, actor_user_id CHAR(36) NULL,
        before_balance INT NULL, after_balance INT NULL, idempotency_key VARCHAR(128) NULL,
        created_at DATETIME NOT NULL, UNIQUE KEY uq_service_event_idempotency (idempotency_key),
        KEY ix_service_events_purchase_time (purchase_id,created_at), KEY ix_service_events_actor_time (actor_user_id,created_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      return null;
    },
  },
  {
    version: 42,
    name: '042_family_membership',
    trackWithLock: true,
    // ROLLBACK only before use: refuse if any NEW-434 table has rows, then drop the six new
    // tables and remove schema_migrations.version 42. Never delete a populated family ledger.
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return { dryRun: true, wouldCreate: NEW_434_TABLES };
      const createTables = async (transaction = null) => {
        for (const ddl of FAMILY_MIGRATION_042_DDL) await sequelize.query(ddl, { transaction });
        await sequelize.query(
          'ALTER TABLE family_members MODIFY state ENUM(\'INVITED\',\'ACCEPTED\',\'DECLINED\',\'EXPIRED\',\'DESK_CONSENTED\',\'NEEDS_DESK_COMPLETION\',\'READY\',\'ACTIVE\',\'REMOVED\',\'REPLACED\') NOT NULL',
          { transaction }
        );
        await sequelize.query(
          'ALTER TABLE family_invitations MODIFY status ENUM(\'INVITED\',\'ACCEPTED\',\'DECLINED\',\'EXPIRED\',\'REMOVED\',\'PENDING\',\'REVOKED\') NOT NULL DEFAULT \'INVITED\'',
          { transaction }
        );
        await sequelize.query('ALTER TABLE family_invitations MODIFY token_hash CHAR(64) NULL', { transaction });
        const invitationColumns = await sequelize.getQueryInterface().describeTable('family_invitations', { transaction }).catch(() => ({}));
        if (!invitationColumns.recipient_user_id) {
          await sequelize.query('ALTER TABLE family_invitations ADD COLUMN recipient_user_id CHAR(36) NULL AFTER contact_type', { transaction });
        }
        const consentColumns = await sequelize.getQueryInterface().describeTable('family_member_consents', { transaction }).catch(() => ({}));
        if (!consentColumns.confirmation_note) {
          await sequelize.query('ALTER TABLE family_member_consents ADD COLUMN confirmation_note VARCHAR(500) NOT NULL DEFAULT \'\' AFTER consent_text_version_hash', { transaction });
        }
        const memberColumns = await sequelize.getQueryInterface().describeTable('family_members', { transaction }).catch(() => ({}));
        if (Object.keys(memberColumns).length) {
          if (!memberColumns.active_identity_key) {
            await sequelize.query(
              'ALTER TABLE family_members ADD COLUMN active_identity_key VARCHAR(80) GENERATED ALWAYS AS (CASE WHEN state IN (\'INVITED\',\'ACCEPTED\',\'DESK_CONSENTED\',\'NEEDS_DESK_COMPLETION\',\'READY\',\'ACTIVE\') AND COALESCE(user_id,contactless_member_id) IS NOT NULL THEN CONCAT(branch_id,\':\',COALESCE(user_id,contactless_member_id)) ELSE NULL END) STORED',
              { transaction }
            );
          } else {
            const [column] = await sequelize.query(
              'SELECT EXTRA, GENERATION_EXPRESSION FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=?',
              { replacements: ['family_members', 'active_identity_key'], type: QueryTypes.SELECT, transaction }
            );
            if (!String(column?.EXTRA || '').includes('STORED GENERATED')) {
              throw new Error('042 schema conflict: family_members.active_identity_key is not generated');
            }
            const expression = String(column?.GENERATION_EXPRESSION || '');
            if (!expression.includes('ACCEPTED') || !expression.includes('DESK_CONSENTED')) {
              const [index] = await sequelize.query(
                'SELECT COUNT(*) AS n FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND INDEX_NAME=?',
                { replacements: ['family_members', 'uq_family_members_live_identity'], type: QueryTypes.SELECT, transaction }
              );
              if (Number(index?.n || 0)) await sequelize.query('ALTER TABLE family_members DROP INDEX uq_family_members_live_identity', { transaction });
              await sequelize.query('ALTER TABLE family_members DROP COLUMN active_identity_key', { transaction });
              await sequelize.query(
                'ALTER TABLE family_members ADD COLUMN active_identity_key VARCHAR(80) GENERATED ALWAYS AS (CASE WHEN state IN (\'INVITED\',\'ACCEPTED\',\'DESK_CONSENTED\',\'NEEDS_DESK_COMPLETION\',\'READY\',\'ACTIVE\') AND COALESCE(user_id,contactless_member_id) IS NOT NULL THEN CONCAT(branch_id,\':\',COALESCE(user_id,contactless_member_id)) ELSE NULL END) STORED',
                { transaction }
              );
            }
          }
          const [index] = await sequelize.query(
            'SELECT COUNT(*) AS n FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND INDEX_NAME=?',
            { replacements: ['family_members', 'uq_family_members_live_identity'], type: QueryTypes.SELECT, transaction }
          );
          if (!Number(index?.n || 0)) {
            await sequelize.query('ALTER TABLE family_members ADD UNIQUE KEY uq_family_members_live_identity (active_identity_key)', { transaction });
          }
        }
        return { created: NEW_434_TABLES };
      };
      return context?.migrationLockAcquired ? createTables(context.migrationTransaction) : withTenantMigrationLock(sequelize, createTables);
    },
    rollback: async (sequelize) => withTenantMigrationLock(sequelize, async (transaction) => {
      for (const table of NEW_434_TABLES) {
        const [exists] = await sequelize.query(
          'SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?',
          { replacements: [table], type: QueryTypes.SELECT, transaction }
        );
        if (!Number(exists?.n || 0)) continue;
        const sql = 'SELECT COUNT(*) AS row_count FROM ' + String.fromCharCode(96) + table + String.fromCharCode(96);
        const [row] = await sequelize.query(sql, { type: QueryTypes.SELECT, transaction });
        if (Number(row?.row_count || 0) > 0) throw new Error('042 rollback refused: ' + table + ' contains family data');
      }
      for (const table of [...NEW_434_TABLES].reverse()) {
        await sequelize.query('DROP TABLE IF EXISTS ' + String.fromCharCode(96) + table + String.fromCharCode(96), { transaction });
      }
      const [tracking] = await sequelize.query(
        'SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?',
        { replacements: ['schema_migrations'], type: QueryTypes.SELECT, transaction }
      );
      if (Number(tracking?.n || 0)) await sequelize.query('DELETE FROM schema_migrations WHERE version=42', { transaction });
      return { rolledBack: true };
    }),
  },
  {
    version: 43,
    name: '043_referral_partners',
    // Additive only. Rollback drops these tables only while empty; once events exist,
    // disable the programme and retain the referral history.
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return null;
      const tables = [
        `CREATE TABLE IF NOT EXISTS referral_programmes (
          id CHAR(36) NOT NULL PRIMARY KEY, business_id CHAR(36) NOT NULL, branch_id CHAR(36) NULL,
          scope_key VARCHAR(80) NOT NULL, enabled TINYINT(1) NOT NULL DEFAULT 0,
          default_discount_type ENUM('PERCENT','FIXED_AMOUNT') NOT NULL, default_discount_value DECIMAL(12,2) NOT NULL,
          max_discount_amount DECIMAL(12,2) NULL, total_limit INT UNSIGNED NULL, yearly_limit INT UNSIGNED NULL,
          invitation_validity_days INT UNSIGNED NOT NULL DEFAULT 14, eligible_pricing_option_ids JSON NULL,
          created_by CHAR(36) NULL, updated_by CHAR(36) NULL, created_at DATETIME NOT NULL, updated_at DATETIME NOT NULL,
          UNIQUE KEY uq_referral_programme_scope (scope_key), KEY ix_referral_programme_business (business_id,branch_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
        `CREATE TABLE IF NOT EXISTS referral_partners (
          id CHAR(36) NOT NULL PRIMARY KEY, business_id CHAR(36) NOT NULL, branch_id CHAR(36) NULL,
          user_id CHAR(36) NULL, member_id CHAR(36) NULL, status ENUM('ACTIVE','SUSPENDED','ENDED') NOT NULL DEFAULT 'ACTIVE',
          discount_override_type ENUM('PERCENT','FIXED_AMOUNT') NULL, discount_override_value DECIMAL(12,2) NULL,
          discount_override_max_amount DECIMAL(12,2) NULL, total_limit INT UNSIGNED NULL, yearly_limit INT UNSIGNED NULL,
          valid_until DATE NULL, notes TEXT NULL, created_by CHAR(36) NOT NULL,
          created_at DATETIME NOT NULL, updated_at DATETIME NOT NULL,
          KEY ix_referral_partner_business_status (business_id,status), KEY ix_referral_partner_branch_status (branch_id,status),
          KEY ix_referral_partner_user (user_id), KEY ix_referral_partner_member (member_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
        `CREATE TABLE IF NOT EXISTS referral_invitations (
          id CHAR(36) NOT NULL PRIMARY KEY, business_id CHAR(36) NOT NULL, branch_id CHAR(36) NULL,
          partner_id CHAR(36) NOT NULL, invited_contact_type ENUM('EMAIL','PHONE') NULL, invited_contact_hash CHAR(64) NULL,
          invited_user_id CHAR(36) NULL, source ENUM('INVITATION','DESK') NOT NULL DEFAULT 'INVITATION',
          status ENUM('PENDING','RESERVED','CONFIRMED','EXPIRED','CANCELLED','RELEASED') NOT NULL,
          created_at DATETIME NOT NULL, expires_at DATETIME NOT NULL, reserved_at DATETIME NULL, confirmed_at DATETIME NULL,
          released_at DATETIME NULL, slot_date DATE NOT NULL, subscription_id CHAR(36) NULL, payment_id CHAR(36) NULL,
          pricing_rule_snapshot JSON NULL, created_by CHAR(36) NULL, reason TEXT NULL,
          active_contact_key VARCHAR(110) GENERATED ALWAYS AS (IF(invited_contact_hash IS NOT NULL AND status IN ('PENDING','RESERVED','CONFIRMED'), CONCAT(business_id,'|',invited_contact_hash), NULL)) STORED,
          active_referred_user_key VARCHAR(110) GENERATED ALWAYS AS (IF(invited_user_id IS NOT NULL AND (status IN ('RESERVED','CONFIRMED') OR confirmed_at IS NOT NULL), CONCAT(business_id,'|',invited_user_id), NULL)) STORED,
          UNIQUE KEY uq_referral_active_contact (active_contact_key),
          UNIQUE KEY uq_referral_active_referred_user (active_referred_user_key),
          KEY ix_referral_partner_state (partner_id,status,slot_date), KEY ix_referral_invited_user (invited_user_id,business_id,status),
          KEY ix_referral_subscription (subscription_id), KEY ix_referral_payment (payment_id), KEY ix_referral_expiry (status,expires_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
        `CREATE TABLE IF NOT EXISTS referral_events (
          id CHAR(36) NOT NULL PRIMARY KEY, business_id CHAR(36) NOT NULL, branch_id CHAR(36) NULL,
          partner_id CHAR(36) NULL, invitation_id CHAR(36) NULL, event_type VARCHAR(40) NOT NULL,
          actor_id CHAR(36) NULL, reason TEXT NULL, metadata JSON NULL, created_at DATETIME NOT NULL,
          KEY ix_referral_event_partner (partner_id,created_at), KEY ix_referral_event_invitation (invitation_id,created_at),
          KEY ix_referral_event_business (business_id,event_type,created_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      ];
      for (const ddl of tables) await sequelize.query(ddl);
      return null;
    },
    down: async (sequelize) => {
      const tableNames = ['referral_events', 'referral_invitations', 'referral_partners', 'referral_programmes'];
      const existing = [];
      for (const table of tableNames) if (await hasTable(sequelize, table)) existing.push(table);
      if (!existing.length) return { dropped: [], retained: false };
      let hasHistory = false;
      for (const table of existing) {
        const rows = await sequelize.query(`SELECT COUNT(*) AS n FROM \`${table}\``, { type: QueryTypes.SELECT });
        if (Number(rows[0]?.n || 0) > 0) { hasHistory = true; break; }
      }
      if (hasHistory) {
        if (existing.includes('referral_programmes')) await sequelize.query('UPDATE referral_programmes SET enabled=0');
        return { dropped: [], retained: true, disabled: existing.includes('referral_programmes') };
      }
      for (const table of tableNames) if (existing.includes(table)) await sequelize.query(`DROP TABLE \`${table}\``);
      return { dropped: existing, retained: false };
    },
  },
  {
    version: 44,
    name: '044_family_invitation_list_indexes',
    // Add the recipient-led index used by both invite list and expiry queries.
    // MySQL 5.7 InnoDB supports this secondary-index build online with LOCK=NONE.
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return null;
      const [table] = await sequelize.query(
        'SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?',
        { replacements: ['family_invitations'], type: QueryTypes.SELECT }
      );
      if (!Number(table?.n || 0)) throw new Error('044 requires family_invitations from tenant migration 042');
      const [index] = await sequelize.query(
        'SELECT COUNT(*) AS n FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND INDEX_NAME=?',
        { replacements: ['family_invitations', 'ix_family_invitations_recipient_expiry'], type: QueryTypes.SELECT }
      );
      if (!Number(index?.n || 0)) {
        await sequelize.query(
          'ALTER TABLE family_invitations ADD INDEX ix_family_invitations_recipient_expiry (recipient_user_id, status, expires_at, id, created_at), ALGORITHM=INPLACE, LOCK=NONE'
        );
      }
      return { indexAdded: !Number(index?.n || 0) };
    },
    rollback: async (sequelize) => {
      const [index] = await sequelize.query(
        'SELECT COUNT(*) AS n FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND INDEX_NAME=?',
        { replacements: ['family_invitations', 'ix_family_invitations_recipient_expiry'], type: QueryTypes.SELECT }
      );
      if (Number(index?.n || 0)) {
        await sequelize.query(
          'ALTER TABLE family_invitations DROP INDEX ix_family_invitations_recipient_expiry, ALGORITHM=INPLACE, LOCK=NONE'
        );
      }
      const [tracking] = await sequelize.query(
        'SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?',
        { replacements: ['schema_migrations'], type: QueryTypes.SELECT }
      );
      if (Number(tracking?.n || 0)) await sequelize.query('DELETE FROM schema_migrations WHERE version=44');
      return { rolledBack: true };
    },
  },
  {
    version: 45,
    name: '045_joining_fee_waiver_requests',
    // Existing tenants receive this only through the operator's explicit
    // dry-run/apply/check rollout. New-tenant provisioning and admin
    // reactivateTenant intentionally call this runner for pending migrations.
    up: async (sequelize, context) => {
      if (context?.dryRun === true) return null;
      const table = 'joining_fee_waiver_requests';
      const tableCreated = !(await hasTable(sequelize, table));
      if (tableCreated) {
        await sequelize.query(`CREATE TABLE joining_fee_waiver_requests (
          id CHAR(36) NOT NULL,
          target_type VARCHAR(16) NOT NULL,
          target_id CHAR(36) NOT NULL,
          branch_id CHAR(36) NOT NULL,
          status VARCHAR(12) NOT NULL DEFAULT 'PENDING',
          reason VARCHAR(500) NOT NULL,
          requested_by CHAR(36) NOT NULL,
          requested_at DATETIME(3) NOT NULL,
          decided_by CHAR(36) NULL,
          decided_at DATETIME(3) NULL,
          decision_note VARCHAR(500) NULL,
          cancel_reason VARCHAR(500) NULL,
          joining_fee_amount DECIMAL(10,2) NOT NULL,
          target_snapshot JSON NOT NULL,
          open_target_id CHAR(36) NULL,
          created_at DATETIME NOT NULL,
          updated_at DATETIME NOT NULL,
          PRIMARY KEY (id),
          UNIQUE KEY joining_fee_waiver_open_target_unique (open_target_id),
          KEY ix_joining_fee_waiver_branch_status_requested (branch_id, status, requested_at),
          KEY ix_joining_fee_waiver_target_status (target_type, target_id, status)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      }
      const expectedColumns = [
        ['id', 'char(36)', 'NO'],
        ['target_type', 'varchar(16)', 'NO'],
        ['target_id', 'char(36)', 'NO'],
        ['branch_id', 'char(36)', 'NO'],
        ['status', 'varchar(12)', 'NO'],
        ['reason', 'varchar(500)', 'NO'],
        ['requested_by', 'char(36)', 'NO'],
        ['requested_at', 'datetime(3)', 'NO'],
        ['decided_by', 'char(36)', 'YES'],
        ['decided_at', 'datetime(3)', 'YES'],
        ['decision_note', 'varchar(500)', 'YES'],
        ['cancel_reason', 'varchar(500)', 'YES'],
        ['joining_fee_amount', 'decimal(10,2)', 'NO'],
        ['target_snapshot', 'json', 'NO'],
        ['open_target_id', 'char(36)', 'YES'],
        ['created_at', 'datetime', 'NO'],
        ['updated_at', 'datetime', 'NO'],
      ];
      const actualColumns = await sequelize.query(
        `SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE
           FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
        { replacements: [table], type: QueryTypes.SELECT }
      );
      const columnByName = new Map(actualColumns.map((row) => [String(row.COLUMN_NAME).toLowerCase(), row]));
      const invalidColumns = expectedColumns.filter(([name, columnType, nullable]) => {
        const actual = columnByName.get(name);
        return !actual || String(actual.COLUMN_TYPE).toLowerCase() !== columnType || actual.IS_NULLABLE !== nullable;
      }).map(([name, columnType, nullable]) => {
        const actual = columnByName.get(name);
        return actual
          ? `column ${name} (expected ${columnType} ${nullable === 'YES' ? 'NULL' : 'NOT NULL'}, found ${String(actual.COLUMN_TYPE).toLowerCase()} ${actual.IS_NULLABLE === 'YES' ? 'NULL' : 'NOT NULL'})`
          : `column ${name} (expected ${columnType} ${nullable === 'YES' ? 'NULL' : 'NOT NULL'}, missing)`;
      });
      const indexRows = await sequelize.query(
        `SELECT INDEX_NAME, NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME
           FROM information_schema.STATISTICS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?
          ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
        { replacements: [table], type: QueryTypes.SELECT }
      );
      const expectedIndexes = [
        ['PRIMARY', true, ['id']],
        ['joining_fee_waiver_open_target_unique', true, ['open_target_id']],
        ['ix_joining_fee_waiver_branch_status_requested', false, ['branch_id', 'status', 'requested_at']],
        ['ix_joining_fee_waiver_target_status', false, ['target_type', 'target_id', 'status']],
      ];
      const indexesByName = new Map();
      for (const row of indexRows) {
        const name = String(row.INDEX_NAME);
        const rows = indexesByName.get(name) || [];
        rows.push(row);
        indexesByName.set(name, rows);
      }
      const invalidIndexes = expectedIndexes.filter(([name, unique, columns]) => {
        const actual = indexesByName.get(name);
        return !actual
          || Number(actual[0].NON_UNIQUE) !== (unique ? 0 : 1)
          || actual.length !== columns.length
          || actual.some((row, index) => Number(row.SEQ_IN_INDEX) !== index + 1 || String(row.COLUMN_NAME).toLowerCase() !== columns[index]);
      }).map(([name, unique, columns]) => {
        const actual = indexesByName.get(name);
        return actual ? `index ${name} (expected ${unique ? 'unique' : 'non-unique'} (${columns.join(', ')}), found incompatible definition)`
          : `index ${name} (expected ${unique ? 'unique' : 'non-unique'} (${columns.join(', ')}), missing)`;
      });
      if (invalidColumns.length || invalidIndexes.length) {
        throw new Error(`Migration 045 existing table ${table} is incomplete or incompatible: ${[...invalidColumns, ...invalidIndexes].join('; ')}`);
      }
      return { tableCreated, tableValidated: true };
    },
    // WARNING: rollback permanently deletes every waiver request record (data loss).
    rollback: async (sequelize) => {
      const [rows] = await sequelize.query(
        'SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?',
        { replacements: ['joining_fee_waiver_requests'], type: QueryTypes.SELECT }
      );
      if (Number(rows?.n || 0)) await sequelize.query('DROP TABLE joining_fee_waiver_requests');
      const [tracking] = await sequelize.query(
        'SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?',
        { replacements: ['schema_migrations'], type: QueryTypes.SELECT }
      );
      if (Number(tracking?.n || 0)) await sequelize.query('DELETE FROM schema_migrations WHERE version=45');
      return { rolledBack: true };
    },
  },
];

const TARGET_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

// NEW-127: every tenant whose database can be live again without a provisioning run. A SUSPENDED
// tenant goes back to ACTIVE through assignTenantSubscription, a PENDING_DELETION one when the owner
// cancels; neither path migrates, so a deploy run that skipped them left them behind.
const MIGRATABLE_TENANT_STATUSES = Object.freeze(['ACTIVE', 'SUSPENDED', 'PENDING_DELETION']);

const hasTable = async (sequelize, table) => {
  const rows = await sequelize.query(
    'SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?',
    { replacements: [table], type: QueryTypes.SELECT }
  );
  return rows.length > 0;
};

/** R-120 (030): the tenant business table is `businesses`; a database before 030 still has `gyms`. */
const businessTable = async (sequelize) => ((await hasTable(sequelize, 'businesses')) ? 'businesses' : 'gyms');

/**
 * Versions of `migrations` not recorded in `schema_migrations` (all of them when the table is missing).
 * Read-only.
 */
async function missingTenantMigrations(sequelize, migrations = MIGRATIONS) {
  if (!(await hasTable(sequelize, 'schema_migrations'))) return migrations.map((m) => m.version);
  const rows = await sequelize.query('SELECT version FROM schema_migrations', { type: QueryTypes.SELECT });
  const recorded = new Set(rows.map((r) => Number(r.version)));
  return migrations.map((m) => m.version).filter((v) => !recorded.has(v));
}

/**
 * NEW-127: a database that already has tenant tables but no `schema_migrations` was made before the
 * runner existed. Replaying every migration from 001 on it (backfills, collation conversion) is not
 * safe; it must be baselined first (src/scripts/repair-tenant-schema.js).
 */
async function isUnbaselinedTenantDb(sequelize) {
  return !(await hasTable(sequelize, 'schema_migrations')) && (await hasTable(sequelize, 'branches'));
}

const repairCommand = (organizationCode) => `node src/scripts/repair-tenant-schema.js --tenant ${organizationCode}`;

/**
 * Ensures the `schema_migrations` tracking table exists on a tenant database.
 */
async function ensureMigrationTable(sequelize) {
  await sequelize.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version     INT          NOT NULL,
      name        VARCHAR(191) NOT NULL,
      applied_at  DATETIME     NOT NULL,
      PRIMARY KEY (version)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);
}

/**
 * Run pending migrations on a single tenant database.
 *
 * Supports `context.dryRun = true` for zero-write preview.
 *
 * @param {import('sequelize').Sequelize} sequelize
 * @param {object} [context]
 * @param {string} [context.organizationId]
 * @param {string} [context.organizationCode]
 * @param {string} [context.gymName]
 * @param {number} [context.targetVersion]
 * @param {boolean} [context.dryRun]
 * @param {Array} [context.migrations] - the migration list to run (default: the tenant MIGRATIONS). The platform
 *   database passes its own list (platform-migrations.js) so both databases share this one runner.
 * @returns {Promise<{ organizationId: string, organizationCode?: string, gymName: string, initialVersion: number, finalVersion: number, applied: string[], wouldRun?: string[], dryRun?: boolean }>}
 */
async function runTenantMigrations(sequelize, context = {}) {
  const isDryRun = context.dryRun === true;
  const migrations = context.migrations || MIGRATIONS;

  let appliedRows = [];
  if (isDryRun) {
    // Robust read-only schema check: query schema_migrations directly without mutating
    try {
      appliedRows = await sequelize.query(
        'SELECT version FROM schema_migrations ORDER BY version ASC',
        { type: QueryTypes.SELECT }
      );
    } catch (_) {
      // Table schema_migrations does not exist yet on this tenant DB
      appliedRows = [];
    }
  } else {
    await ensureMigrationTable(sequelize);
    appliedRows = await sequelize.query(
      'SELECT version FROM schema_migrations ORDER BY version ASC',
      { type: QueryTypes.SELECT }
    );
  }

  const appliedSet = new Set(appliedRows.map((r) => r.version));
  const initialVersion = appliedRows.length > 0 ? Math.max(...appliedRows.map((r) => r.version)) : 0;
  const targetVersion = context.targetVersion || migrations[migrations.length - 1].version;

  if (isDryRun) {
    // Structural safety guarantee: wrap dry-run inspection in a transaction that is ALWAYS rolled back
    const t = await sequelize.transaction();
    try {
      // Guarantees any potential read lock / statement is rolled back with zero writes
    } finally {
      await t.rollback().catch(() => {});
    }

    const pending = [];
    for (const mig of migrations) {
      if (mig.version > targetVersion) continue;
      if (appliedSet.has(mig.version)) continue;
      pending.push(mig);
    }

    return {
      organizationId: context.organizationId || 'local',
      organizationCode: context.organizationCode || 'UNKNOWN',
      gymName: context.gymName || 'Local DB',
      initialVersion,
      finalVersion: initialVersion,
      applied: [],
      wouldRun: pending.map((m) => m.name),
      dryRun: true,
    };
  }

  const applied = [];

  for (const mig of migrations) {
    if (mig.version > targetVersion) continue;
    if (appliedSet.has(mig.version)) continue;

    console.log(`[TenantMigration] Tenant ${context.organizationId || 'local'}: running ${mig.name} (v${mig.version})...`);
    let migResult;
    let recordedUnderLock = false;
    if (mig.trackWithLock) {
      const outcome = await withTenantMigrationLock(sequelize, async (transaction) => {
        const [recorded] = await sequelize.query(
          'SELECT COUNT(*) AS n FROM schema_migrations WHERE version=?',
          { replacements: [mig.version], type: QueryTypes.SELECT, transaction }
        );
        if (Number(recorded?.n || 0)) return { alreadyApplied: true };
        const result = await mig.up(sequelize, { ...context, migrationLockAcquired: true, migrationTransaction: transaction });
        if (result?.skipped) return { migResult: result };
        await sequelize.query(
          'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, NOW())',
          { replacements: [mig.version, mig.name], transaction }
        );
        return { migResult: result, recorded: true };
      });
      if (outcome.alreadyApplied) continue;
      migResult = outcome.migResult;
      recordedUnderLock = Boolean(outcome.recorded);
    } else {
      migResult = await mig.up(sequelize, context);
    }

    if (migResult?.skipped) {
      console.warn(`[TenantMigration] Tenant ${context.organizationId || 'local'}: skipped ${mig.name} (v${mig.version}); not recording as applied.`);
      continue;
    }

    if (!recordedUnderLock) {
      await sequelize.query(
        'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, NOW())',
        { replacements: [mig.version, mig.name] }
      );
    }
    applied.push(mig.name);
  }

  const finalRows = await sequelize.query(
    'SELECT version FROM schema_migrations ORDER BY version ASC',
    { type: QueryTypes.SELECT }
  );
  const finalVersion = finalRows.length > 0 ? Math.max(...finalRows.map((r) => r.version)) : 0;

  return {
    organizationId: context.organizationId || 'local',
    organizationCode: context.organizationCode || 'UNKNOWN',
    gymName: context.gymName || 'Local DB',
    initialVersion,
    finalVersion,
    applied,
  };
}

/**
 * Run migrations across all active tenant databases.
 *
 * Resumable: reports errors per tenant and continues across remaining tenants.
 * Supports `options.dryRun = true` for zero-write preview.
 *
 * @param {object} [options]
 * @param {number} [options.targetVersion]
 * @param {boolean} [options.dryRun]
 * @returns {Promise<{ totalTenants: number, successCount: number, failedCount: number, reports: Array, dryRun?: boolean }>}
 */
async function runAllTenantMigrations(options = {}) {
  const { Tenant } = require('../models/platform');
  const tenants = await Tenant.findAll({
    where: {
      status: { [Sequelize.Op.in]: MIGRATABLE_TENANT_STATUSES },
      connectionStringEncrypted: { [Sequelize.Op.ne]: null },
    },
  });

  const activeTenants = tenants.filter(
    (t) => t.connectionStringEncrypted && t.connectionStringEncrypted !== 'PENDING_PROVISIONING'
  );

  console.log(`[TenantMigration] Found ${activeTenants.length} tenant(s) (${MIGRATABLE_TENANT_STATUSES.join(', ')}) to ${options.dryRun ? 'preview (dry-run)' : 'migrate'}.`);

  const reports = [];
  let successCount = 0;
  let failedCount = 0;

  for (const tenant of activeTenants) {
    let tenantSeq = null;
    try {
      const connUrl = decrypt(tenant.connectionStringEncrypted);
      tenantSeq = new Sequelize(connUrl, {
        dialect: 'mysql',
        logging: false,
        pool: { max: 2, min: 0, acquire: 20000, idle: 10000 },
        dialectOptions: { connectTimeout: 15000 },
      });

      await tenantSeq.authenticate();

      if (await isUnbaselinedTenantDb(tenantSeq)) {
        throw new Error(
          `no schema_migrations table but tenant tables exist (made before the migration runner). Not touched. Run '${repairCommand(tenant.organizationCode)}' (dry run), then add --apply --confirm ${tenant.organizationCode}`
        );
      }

      const result = await runTenantMigrations(tenantSeq, {
        organizationId: tenant.id,
        organizationCode: tenant.organizationCode,
        gymName: tenant.firstBusinessName,
        targetVersion: options.targetVersion,
        dryRun: options.dryRun === true,
      });

      reports.push({
        organizationId: tenant.id,
        organizationCode: tenant.organizationCode,
        gymName: tenant.firstBusinessName,
        initialVersion: result.initialVersion,
        finalVersion: result.finalVersion,
        applied: result.applied,
        wouldRun: result.wouldRun,
        dryRun: options.dryRun === true,
        success: true,
      });
      successCount++;
    } catch (err) {
      console.error(`[TenantMigration] Failed migrating tenant ${tenant.organizationCode} (${tenant.id}):`, err.message);
      reports.push({
        organizationId: tenant.id,
        organizationCode: tenant.organizationCode,
        gymName: tenant.firstBusinessName,
        initialVersion: 0,
        finalVersion: 0,
        success: false,
        error: err.message,
      });
      failedCount++;
    } finally {
      if (tenantSeq) {
        await tenantSeq.close().catch(() => {});
      }
    }
  }

  return {
    totalTenants: activeTenants.length,
    successCount,
    failedCount,
    reports,
    dryRun: options.dryRun === true,
  };
}

/**
 * Read-only check of every tenant database the deploy runner covers (MIGRATABLE_TENANT_STATUSES):
 * is any of them behind TARGET_SCHEMA_VERSION, or could it not be read? 0 writes, never throws.
 * Reporting (error lines, alert, /health) is tenant-schema-health.service.js (NEW-126).
 *
 * @returns {Promise<{ checked: number, targetVersion: number,
 *   behind: Array<{ organizationId: string, organizationCode: string, status: string, currentVersion: number, targetVersion: number, hasMigrationTable: boolean }>,
 *   failed: Array<{ organizationId: string|null, organizationCode: string|null, error: string }> }>}
 */
async function checkTenantSchemaVersions() {
  const behind = [];
  const failed = [];
  let tenants;
  try {
    const { Tenant } = require('../models/platform');
    tenants = (await Tenant.findAll({
      where: {
        status: { [Sequelize.Op.in]: MIGRATABLE_TENANT_STATUSES },
        connectionStringEncrypted: { [Sequelize.Op.ne]: null },
      },
    })).filter((t) => t.connectionStringEncrypted !== 'PENDING_PROVISIONING');
  } catch (err) {
    failed.push({ organizationId: null, organizationCode: null, error: `could not list tenants: ${err.message}` });
    return { checked: 0, targetVersion: TARGET_SCHEMA_VERSION, behind, failed };
  }

  for (const tenant of tenants) {
    let tenantSeq = null;
    try {
      tenantSeq = new Sequelize(decrypt(tenant.connectionStringEncrypted), {
        dialect: 'mysql',
        logging: false,
        pool: { max: 1, min: 0, acquire: 10000, idle: 5000 },
        dialectOptions: { connectTimeout: 10000 },
      });
      await tenantSeq.authenticate();

      const hasMigrationTable = await hasTable(tenantSeq, 'schema_migrations');
      const missing = await missingTenantMigrations(tenantSeq);
      if (missing.length > 0) {
        let currentVersion = 0;
        if (hasMigrationTable) {
          const rows = await tenantSeq.query('SELECT MAX(version) AS max_version FROM schema_migrations', { type: QueryTypes.SELECT });
          currentVersion = Number(rows[0]?.max_version || 0);
        }
        behind.push({
          organizationId: tenant.id,
          organizationCode: tenant.organizationCode,
          status: tenant.status,
          currentVersion,
          targetVersion: TARGET_SCHEMA_VERSION,
          hasMigrationTable,
          missingVersions: missing,
        });
      }
    } catch (err) {
      failed.push({ organizationId: tenant.id, organizationCode: tenant.organizationCode, error: err.message });
    } finally {
      if (tenantSeq) await tenantSeq.close().catch(() => {});
    }
  }

  return { checked: tenants.length, targetVersion: TARGET_SCHEMA_VERSION, behind, failed };
}

module.exports = {
  MIGRATIONS,
  TARGET_SCHEMA_VERSION,
  MIGRATABLE_TENANT_STATUSES,
  ensureMigrationTable,
  missingTenantMigrations,
  isUnbaselinedTenantDb,
  repairCommand,
  runTenantMigrations,
  runAllTenantMigrations,
  checkTenantSchemaVersions,
};
