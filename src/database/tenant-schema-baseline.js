/**
 * Tenant schema baseline (NEW-127).
 *
 * A tenant database that has its tables but no `schema_migrations` (provisioned before the
 * runner existed, 2026-09-26, and never reached by a migration run) cannot be handed to
 * `runTenantMigrations`: with no record it would replay every migration from 001, including
 * the backfills and the collation conversion. This module looks at what the database
 * already has, migration by migration, read-only:
 *
 *   present   the migration's effect is already there: record it (baseline), run nothing
 *   missing   not there: run that migration's own `up` (the runner, unchanged)
 *   conflict  something is there in a shape the migration does not expect: refuse
 *
 * The repair also refuses when a table or column the models read is missing and no
 * missing migration adds it (NEW-126: those need a new migration first), and when the
 * database already has `schema_migrations` (that is the normal runner's job).
 *
 * Every probe is a pure function of one information_schema snapshot, plus three counts
 * for the data migrations (004, 005, 014). A test fails when a migration has no probe.
 */
const { QueryTypes } = require('sequelize');
const {
  MIGRATIONS, ensureMigrationTable, runTenantMigrations, missingTenantMigrations,
} = require('./tenant-migration-runner');

const CANONICAL_COLLATION = 'utf8mb4_unicode_ci';
const TEXT_TYPES = ['text', 'mediumtext', 'longtext'];
const INT_TYPES = ['int', 'smallint', 'tinyint', 'bigint', 'mediumint'];

// What each additive migration creates. Used by the probes and to tell a model gap that a
// pending migration will close from one that nothing closes.
const ADDS = {
  1: { tables: ['role_assignments', 'role_assignment_branches', 'assignment_overrides', 'approval_requests', 'approval_policies', 'audit_logs'] },
  2: { tables: ['ledger_days', 'ledger_adjustments'] },
  3: {
    columns: {
      member_subscriptions: ['created_by', 'created_by_role'],
      invoices: ['branch_id', 'created_by', 'created_by_role'],
      membership_plans: ['is_deactivated'],
      branches: ['timezone'], // `gym_listing_id` was added here and dropped by 031 (R-120 NEW-308)
      approval_requests: ['collected_by', 'collected_at', 'collection_method', 'collection_notes'],
      payments: ['business_date', 'idempotency_key', 'printed_at', 'printed_by'],
    },
    indexes: { payments: ['payments_branch_business_date', 'payments_idempotency_unique'] },
  },
  8: { columns: { branches: ['admin_suspended', 'admin_suspended_reason', 'admin_suspended_at', 'admin_suspended_by'] } },
  9: { tables: ['capacity_outbox'] },
  10: { columns: { branches: ['billing_locked_at', 'billing_lock_reason'] } },
  11: { tables: ['idempotency_records'] },
  12: { tables: ['payouts'] },
  13: { columns: { role_assignments: ['version'] } },
  14: { tables: ['invoice_sequences'] },
  15: { columns: { gym_staff: ['invite_token_hash', 'token_expires_at'] } },
  16: { columns: { payments: ['shift'], ledger_days: ['closed_collectors_json'] } },
  17: { columns: { payments: ['pending_change_json'] } },
  18: { columns: { payments: ['expires_at'] } },
  19: { columns: { branches: ['currency'] } },
  20: { columns: { branches: ['google_place_id'] } },
  21: { columns: { branches: ['paused_at', 'paused_by'] } },
  22: { tables: ['access_device_details', 'device_commands'] },
  23: {
    tables: [
      'device_pin_sequence', 'member_device_identity', 'member_biometrics', 'member_biometric_photos', 'member_biometric_consents',
      'device_member_sync', 'device_access_events', 'device_state', 'device_error_logs', 'device_unlinked_users', 'device_audits',
      'device_audit_pins',
    ],
    columns: {
      device_commands: ['batch_id'],
      access_device_details: ['last_sweep_at', 'offline_since', 'offline_notified_at'],
      gym_staff: ['device_access'],
    },
  },
  24: {
    tables: ['device_push_requests', 'device_capture_photos', 'device_branch_settings'],
    columns: {
      device_commands: ['merged_into'],
      device_unlinked_users: ['dismissed_at', 'linked_member_id', 'linked_at'],
      access_device_details: ['alerts_json'],
    },
  },
  25: {
    tables: ['device_imports', 'device_import_users', 'device_import_templates', 'device_import_packs'],
    columns: {
      access_device_details: ['import_hold', 'import_hold_since', 'live_at', 'gbs_stopped_at'],
      member_biometrics: ['import_id', 'import_hold'],
    },
  },
  26: {
    columns: {
      access_device_details: ['send_userauthorize', 'validity_mode', 'poll_delay_seconds', 'att_stamps_json', 'info_json', 'last_poll_at', 'poll_gap_seconds', 'user_command_form'],
    },
  },
  27: {
    tables: ['device_admin_pins'],
  },
  28: {
    tables: ['refund_requests'],
    columns: { businesses: ['refunds_allowed', 'refund_window_days'] },
  },
  32: { columns: { branches: ['refunds_allowed', 'refund_window_days'] } },
  29: {
    columns: { branches: ['hours_json'] },
  },
  // R-120 NEW-306: 030 renames gyms → businesses and the gym_id columns → business_id.
  30: {
    tables: ['businesses'],
    columns: { branches: ['business_id'], membership_plans: ['business_id'], expense_categories: ['business_id'] },
  },
  33: {
    tables: ['committees', 'committee_rounds', 'committee_payments'],
  },
  34: {
    tables: ['payment_provider_events'],
    columns: {
      member_subscriptions: ['activated_at', 'new_member_request'],
      payments: ['collected_by', 'source', 'provider', 'provider_reference', 'provider_status'],
    },
  },
  35: {
    columns: { payments: ['verified_by', 'verified_at'] },
  },
  38: {
    tables: ['membership_freezes', 'membership_reminders'],
    columns: {
      membership_freezes: ['pending_subscription_id'],
      member_subscriptions: ['freeze_from', 'freeze_to', 'expiry_warning_end_date'],
    },
    indexes: {
      membership_freezes: ['uq_membership_freezes_pending', 'uq_membership_freezes_idempotency', 'membership_freezes_subscription_status', 'membership_freezes_branch'],
      membership_reminders: ['uq_membership_reminders_subscription', 'membership_reminders_due'],
    },
  },
  39: { tables: ['membership_pricing_options', 'membership_pricing_discount_rules', 'membership_price_quotes', 'membership_pricing_snapshots', 'invoice_lines'], columns: { member_subscriptions: ['pricing_option_id', 'membership_type', 'pending_pricing_option_id'] } },
  40: { columns: { membership_plans: ['audience'], membership_pricing_snapshots: ['audience'] } },
  41: { tables: ['additional_services', 'additional_service_options', 'service_price_quotes', 'service_purchases', 'service_purchase_events'] },
  42: {
    tables: ['family_membership_plans', 'family_subscriptions', 'family_members', 'family_invitations', 'family_member_consents', 'family_roster_events'],
    indexes: { family_members: ['uq_family_members_live_identity'] },
  },
  43: { tables: ['referral_programmes', 'referral_partners', 'referral_invitations', 'referral_events'] },
  44: { indexes: { family_invitations: ['ix_family_invitations_recipient_expiry'] } },
  45: {
    tables: ['joining_fee_waiver_requests'],
    columns: { joining_fee_waiver_requests: ['id', 'target_type', 'target_id', 'branch_id', 'status', 'reason', 'requested_by', 'requested_at', 'decided_by', 'decided_at', 'decision_note', 'cancel_reason', 'joining_fee_amount', 'target_snapshot', 'open_target_id', 'created_at', 'updated_at'] },
    indexes: { joining_fee_waiver_requests: ['PRIMARY', 'joining_fee_waiver_open_target_unique', 'ix_joining_fee_waiver_branch_status_requested', 'ix_joining_fee_waiver_target_status'] },
  },
};

// R-120: a table renamed by a later migration, looked up under its old name on a database before that
// migration (new name → old name). Probes of older migrations name the new table; the snapshot finds the old.
const LEGACY_TABLES = Object.freeze({ businesses: 'gyms' });

/** One read of information_schema for the current database. */
async function readSnapshot(sequelize) {
  const rows = (sql) => sequelize.query(sql, { type: QueryTypes.SELECT });
  const tableRows = await rows(
    'SELECT TABLE_NAME, TABLE_COLLATION FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = \'BASE TABLE\''
  );
  const columnRows = await rows(
    'SELECT TABLE_NAME, COLUMN_NAME, DATA_TYPE, COLUMN_TYPE, IS_NULLABLE, CHARACTER_MAXIMUM_LENGTH, COLLATION_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()'
  );
  const indexRows = await rows(
    'SELECT TABLE_NAME, INDEX_NAME, NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX'
  );

  const tables = new Map(tableRows.map((r) => [r.TABLE_NAME, r]));
  const columns = new Map();
  for (const r of columnRows) {
    if (!columns.has(r.TABLE_NAME)) columns.set(r.TABLE_NAME, new Map());
    columns.get(r.TABLE_NAME).set(r.COLUMN_NAME, r);
  }
  const indexes = new Map();
  const indexDetails = new Map();
  for (const r of indexRows) {
    if (!indexes.has(r.TABLE_NAME)) indexes.set(r.TABLE_NAME, new Set());
    indexes.get(r.TABLE_NAME).add(r.INDEX_NAME);
    if (!indexDetails.has(r.TABLE_NAME)) indexDetails.set(r.TABLE_NAME, new Map());
    const tableIndexes = indexDetails.get(r.TABLE_NAME);
    if (!tableIndexes.has(r.INDEX_NAME)) tableIndexes.set(r.INDEX_NAME, []);
    tableIndexes.get(r.INDEX_NAME).push(r);
  }
  const resolve = (t) => (tables.has(t) || !LEGACY_TABLES[t] ? t : LEGACY_TABLES[t]);
  return {
    hasTable: (t) => tables.has(resolve(t)),
    hasTableExact: (t) => tables.has(t),
    tableName: resolve,
    col: (t, c) => columns.get(resolve(t))?.get(c) || null,
    hasIndex: (t, i) => Boolean(indexes.get(resolve(t))?.has(i)),
    index: (t, i) => indexDetails.get(resolve(t))?.get(i) || null,
    tables,
    columns,
  };
}

const type = (c) => String(c?.DATA_TYPE || '').toLowerCase();
const present = () => ({ state: 'present' });
const missing = (detail) => ({ state: 'missing', detail });
const conflict = (detail) => ({ state: 'conflict', detail });

/** All of `spec.tables` and `spec.columns` / `spec.indexes` exist → present, else missing. */
const allAdded = (s, spec) => {
  const absent = [];
  for (const t of spec.tables || []) if (!s.hasTable(t)) absent.push(t);
  for (const [t, cols] of Object.entries(spec.columns || {})) {
    for (const c of cols) if (!s.col(t, c)) absent.push(`${t}.${c}`);
  }
  for (const [t, idx] of Object.entries(spec.indexes || {})) {
    for (const i of idx) if (!s.hasIndex(t, i)) absent.push(`${t} index ${i}`);
  }
  return absent.length ? missing(`not found: ${absent.join(', ')}`) : present();
};

/** A table the migration creates, recognised by one column it must have (the migration's own skip rule). */
const tableWithColumn = (s, table, column) => {
  if (!s.hasTable(table)) return missing(`table ${table} not found`);
  if (!s.col(table, column)) return conflict(`table ${table} exists without column ${column}`);
  return present();
};

/** A column the migration adds, with the types the migration accepts as already done. */
const columnOfType = (s, table, column, okTypes, { tableOptional = false } = {}) => {
  if (!s.hasTable(table)) return tableOptional ? present() : missing(`table ${table} not found`);
  const c = s.col(table, column);
  if (!c) return missing(`${table}.${column} not found`);
  if (!okTypes(c)) return conflict(`${table}.${column} is ${c.COLUMN_TYPE}`);
  return present();
};

const count = async (sequelize, sql) => {
  const [row] = await sequelize.query(sql, { type: QueryTypes.SELECT });
  return Number(row?.n || 0);
};

/** version → async (snapshot, sequelize) → { state, detail? }. Each mirrors that migration's `up`. */
const PROBES = {
  1: async (s) => allAdded(s, ADDS[1]),
  2: async (s) => allAdded(s, ADDS[2]),
  3: async (s) => allAdded(s, ADDS[3]),
  4: async (s, seq) => {
    if (!s.col('payments', 'business_date')) return missing('payments.business_date not found');
    const n = await count(seq, 'SELECT COUNT(*) AS n FROM payments WHERE business_date IS NULL');
    return n ? missing(`${n} payment(s) without business_date`) : present();
  },
  5: async (s, seq) => {
    // R-120 NEW-308: 031 drops both columns (one id per business), so a database without them has nothing left to fill.
    if (!s.col('branches', 'gym_listing_id') && !s.col('businesses', 'gym_listing_id')) return present();
    if (!s.col('branches', 'gym_listing_id') || !s.col('businesses', 'gym_listing_id')) return missing('gym_listing_id not found');
    const n = await count(
      seq,
      'SELECT (SELECT COUNT(*) FROM branches WHERE gym_listing_id IS NULL OR gym_listing_id = \'\') + ' +
        `(SELECT COUNT(*) FROM \`${s.tableName('businesses')}\` WHERE gym_listing_id IS NULL OR gym_listing_id = '') AS n`
    );
    return n ? missing(`${n} branch / gym row(s) without gym_listing_id`) : present();
  },
  6: async (s) => {
    const c = s.col('payments', 'business_date');
    if (!c) return missing('payments.business_date not found');
    return c.IS_NULLABLE === 'NO' ? present() : missing('payments.business_date is nullable');
  },
  7: async (s) => {
    const off = new Set();
    for (const [name, t] of s.tables) if (t.TABLE_COLLATION && t.TABLE_COLLATION !== CANONICAL_COLLATION) off.add(name);
    for (const [name, cols] of s.columns) {
      if (!s.hasTable(name)) continue; // views
      for (const c of cols.values()) if (c.COLLATION_NAME && c.COLLATION_NAME !== CANONICAL_COLLATION) off.add(name);
    }
    return off.size ? missing(`${off.size} table(s) not ${CANONICAL_COLLATION}: ${[...off].sort().join(', ')}`) : present();
  },
  8: async (s) => allAdded(s, ADDS[8]),
  9: async (s) => tableWithColumn(s, 'capacity_outbox', 'idempotency_key'),
  10: async (s) => allAdded(s, ADDS[10]),
  11: async (s) => tableWithColumn(s, 'idempotency_records', 'idempotency_key'),
  12: async (s) => tableWithColumn(s, 'payouts', 'amount'),
  13: async (s) => columnOfType(s, 'role_assignments', 'version', (c) => INT_TYPES.includes(type(c))),
  14: async (s, seq) => {
    const t = tableWithColumn(s, 'invoice_sequences', 'next_number');
    if (t.state !== 'present') return t;
    const n = await count(seq, 'SELECT COUNT(*) AS n FROM invoice_sequences WHERE branch_id = \'GLOBAL\'');
    return n ? present() : missing('invoice_sequences has no GLOBAL row');
  },
  15: async (s) => {
    const r = columnOfType(s, 'gym_staff', 'invite_token_hash', (c) => ['varchar', 'char', 'text'].includes(type(c)), { tableOptional: true });
    if (r.state !== 'present' || !s.hasTable('gym_staff')) return r;
    return s.col('gym_staff', 'token_expires_at') ? present() : missing('gym_staff.token_expires_at not found');
  },
  16: async (s) => {
    const shift = columnOfType(s, 'payments', 'shift', (c) => type(c) === 'varchar', { tableOptional: true });
    if (shift.state === 'conflict') return shift;
    const closed = columnOfType(s, 'ledger_days', 'closed_collectors_json', (c) => TEXT_TYPES.includes(type(c)), { tableOptional: true });
    if (closed.state === 'conflict') return closed;
    return shift.state === 'present' && closed.state === 'present' ? present() : missing([shift.detail, closed.detail].filter(Boolean).join('; '));
  },
  17: async (s) => columnOfType(s, 'payments', 'pending_change_json', (c) => TEXT_TYPES.includes(type(c)), { tableOptional: true }),
  18: async (s) => {
    if (!s.hasTable('payments')) return present();
    const status = s.col('payments', 'status');
    const known = ['PENDING', 'STAFF_COLLECTED', 'COMPLETED', 'FAILED', 'REFUNDED'];
    let hasExpired = true;
    if (type(status) === 'enum') {
      const values = [...String(status.COLUMN_TYPE).matchAll(/'((?:[^']|'')*)'/g)].map((m) => m[1]);
      const lacking = known.filter((v) => !values.includes(v));
      if (lacking.length) return conflict(`payments.status is ${status.COLUMN_TYPE}; it lacks ${lacking.join(', ')}`);
      hasExpired = values.includes('EXPIRED');
    } else if (!(['varchar', 'char'].includes(type(status)) && Number(status?.CHARACTER_MAXIMUM_LENGTH) >= 'EXPIRED'.length)) {
      return conflict(`payments.status is ${status?.COLUMN_TYPE}`);
    }
    const expires = s.col('payments', 'expires_at');
    if (expires && !['datetime', 'timestamp'].includes(type(expires))) return conflict(`payments.expires_at is ${expires.COLUMN_TYPE}`);
    if (!hasExpired) return missing('payments.status has no EXPIRED');
    return expires ? present() : missing('payments.expires_at not found');
  },
  19: async (s) => columnOfType(
    s, 'branches', 'currency',
    (c) => ['varchar', 'char'].includes(type(c)) && Number(c.CHARACTER_MAXIMUM_LENGTH) >= 3
  ),
  20: async (s) => columnOfType(
    s, 'branches', 'google_place_id',
    (c) => type(c) === 'varchar' && Number(c.CHARACTER_MAXIMUM_LENGTH) >= 255
  ),
  21: async (s) => {
    const at = await columnOfType(s, 'branches', 'paused_at', (c) => ['datetime', 'timestamp'].includes(type(c)));
    if (at.state !== 'present') return at;
    return columnOfType(s, 'branches', 'paused_by', (c) => ['char', 'varchar'].includes(type(c)) && Number(c.CHARACTER_MAXIMUM_LENGTH) >= 36);
  },
  22: async (s) => {
    const details = tableWithColumn(s, 'access_device_details', 'direction');
    if (details.state !== 'present') return details;
    return tableWithColumn(s, 'device_commands', 'claim_token');
  },
  // 023 creates its tables and adds columns to 022's tables and gym_staff; the last step is
  // gym_staff.device_access, so present means every step ran.
  23: async (s) => {
    for (const [table, column] of [
      ['device_member_sync', 'pending_batch_id'], ['member_biometrics', 'template_enc'], ['member_device_identity', 'pin'],
      ['device_access_events', 'device_record_index'], ['device_audit_pins', 'pin'],
    ]) {
      const r = tableWithColumn(s, table, column);
      if (r.state !== 'present') return r;
    }
    const batch = columnOfType(s, 'device_commands', 'batch_id', (c) => ['char', 'varchar'].includes(type(c)));
    if (batch.state !== 'present') return batch;
    return columnOfType(s, 'gym_staff', 'device_access', (c) => INT_TYPES.includes(type(c)), { tableOptional: true });
  },
  // 024 creates three tables, then adds columns; the last step is access_device_details.alerts_json.
  24: async (s) => {
    for (const [table, column] of [
      ['device_push_requests', 'dedupe_key'], ['device_capture_photos', 'storage_key'], ['device_branch_settings', 'capture_photos'],
    ]) {
      const r = tableWithColumn(s, table, column);
      if (r.state !== 'present') return r;
    }
    const merged = columnOfType(s, 'device_commands', 'merged_into', (c) => INT_TYPES.includes(type(c)));
    if (merged.state !== 'present') return merged;
    const linked = columnOfType(s, 'device_unlinked_users', 'linked_member_id', (c) => ['char', 'varchar'].includes(type(c)));
    if (linked.state !== 'present') return linked;
    return columnOfType(s, 'access_device_details', 'alerts_json', (c) => TEXT_TYPES.includes(type(c)));
  },
  37: async (s) => columnOfType(s, 'role_assignment_branches', 'gender_scope', (c) => type(c) === 'enum'),
  // 025 creates four tables, then adds columns; the last step is member_biometrics.import_hold.
  25: async (s) => {
    for (const [table, column] of [
      ['device_imports', 'status'], ['device_import_users', 'remove_at_go_live'], ['device_import_templates', 'template_enc'], ['device_import_packs', 'pack_idx'],
    ]) {
      const r = tableWithColumn(s, table, column);
      if (r.state !== 'present') return r;
    }
    const hold = columnOfType(s, 'access_device_details', 'import_hold', (c) => INT_TYPES.includes(type(c)));
    if (hold.state !== 'present') return hold;
    return columnOfType(s, 'member_biometrics', 'import_hold', (c) => INT_TYPES.includes(type(c)));
  },
  // 026 adds columns only; the last step is access_device_details.user_command_form.
  26: async (s) => columnOfType(s, 'access_device_details', 'user_command_form', (c) => ['char', 'varchar'].includes(type(c))),
  // 027 creates one table (NEW-248d).
  27: async (s) => tableWithColumn(s, 'device_admin_pins', 'privilege'),
  // 028 adds two business-table columns (`gyms` until 030), then creates refund_requests (NEW-253); the last step is the table.
  28: async (s) => {
    // NEW-303 M3 (032): the two columns moved from the business table to branches; a database after 032 has them there.
    const movedToBranches = ['refunds_allowed', 'refund_window_days'].every((c) => s.col('branches', c) && !s.col('businesses', c));
    for (const column of ['refunds_allowed', 'refund_window_days']) {
      if (movedToBranches) break;
      const r = columnOfType(s, 'businesses', column, (c) => INT_TYPES.includes(type(c)), { tableOptional: true });
      if (r.state !== 'present') return r;
    }
    return tableWithColumn(s, 'refund_requests', 'ledger_adjustment_id');
  },
  // 029 adds branches.hours_json (R-113 H1); MySQL reports JSON as json (MariaDB as longtext).
  29: async (s) => columnOfType(s, 'branches', 'hours_json', (c) => ['json', 'longtext'].includes(type(c))),
  // 030 (R-120): the new names exist and the old ones are gone.
  30: async (s) => {
    if (!s.hasTableExact('businesses')) return missing('table businesses not found (still gyms)');
    for (const t of ['branches', 'membership_plans']) {
      if (!s.col(t, 'business_id')) return missing(`${t}.business_id not found`);
      if (s.col(t, 'gym_id')) return conflict(`${t} has both gym_id and business_id`);
    }
    if (s.hasTableExact('gyms')) return conflict('both gyms and businesses exist');
    return present();
  },
  // 031 (R-120 NEW-308, option S): the two gym_listing_id link columns are gone.
  31: async (s) => {
    for (const [t, tbl] of [['branches', 'branches'], ['businesses', 'businesses']]) {
      if (s.col(t, 'gym_listing_id')) return missing(`${tbl}.gym_listing_id still exists`);
    }
    return present();
  },
  // 032 (NEW-303 M3, D12): the refund policy columns are on branches and gone from the business table.
  32: async (s) => {
    for (const column of ['refunds_allowed', 'refund_window_days']) {
      const r = columnOfType(s, 'branches', column, (c) => INT_TYPES.includes(type(c)));
      if (r.state !== 'present') return r;
      if (s.col('businesses', column)) return missing(`businesses.${column} still exists`);
    }
    return present();
  },
  // 033: personal committee tracker tables.
  33: async (s) => {
    for (const [table, column] of [
      ['committees', 'round_amount'],
      ['committee_rounds', 'due_date'],
      ['committee_payments', 'paid_date'],
    ]) {
      const r = tableWithColumn(s, table, column);
      if (r.state !== 'present') return r;
    }
    return present();
  },
  34: async (s) => {
    const eventTable = tableWithColumn(s, 'payment_provider_events', 'provider_event_id');
    if (eventTable.state !== 'present') return eventTable;
    for (const [table, column] of [['member_subscriptions', 'activated_at'], ['member_subscriptions', 'new_member_request'], ['payments', 'collected_by'], ['payments', 'source'], ['payments', 'provider'], ['payments', 'provider_reference'], ['payments', 'provider_status']]) {
      const result = columnOfType(s, table, column, () => true);
      if (result.state !== 'present') return result;
    }
    return present();
  },
  35: async (s) => {
    const columns = allAdded(s, ADDS[35]);
    if (columns.state !== 'present') return columns;
    const status = s.col('payments', 'status');
    if (!status) return missing('payments.status not found');
    // 035 preserves legacy VARCHAR status columns; only ENUM columns need the
    // additive CANCELLED member checked here.
    if (type(status) === 'enum' && !String(status.COLUMN_TYPE).includes('\'CANCELLED\'')) {
      return missing('payments.status does not contain CANCELLED');
    }
    if (!['enum', 'varchar', 'char'].includes(type(status))) return conflict(`payments.status is ${status.COLUMN_TYPE}`);
    return present();
  },
  36: async (s) => columnOfType(
    s,
    'member_subscriptions',
    'gym_gender',
    (c) => type(c) === 'enum'
      && String(c.COLUMN_TYPE).includes('\'MALE\'')
      && String(c.COLUMN_TYPE).includes('\'FEMALE\'')
      && c.IS_NULLABLE === 'YES'
  ),
  38: async (s) => allAdded(s, ADDS[38]),
  39: async (s) => allAdded(s, ADDS[39]),
  40: async (s) => allAdded(s, ADDS[40]),
  41: async (s) => {
    const added = await allAdded(s, ADDS[41]);
    if (added.state === 'conflict') return added;
    const paymentFor = columnOfType(s, 'payments', 'payment_for', (c) => type(c) === 'enum' && String(c.COLUMN_TYPE).includes('\'SERVICE\''), { tableOptional: true });
    if (paymentFor.state === 'conflict') return paymentFor;
    const invoiceType = columnOfType(s, 'invoices', 'invoice_type', (c) => type(c) === 'enum' && String(c.COLUMN_TYPE).includes('\'SERVICE\''), { tableOptional: true });
    if (invoiceType.state === 'conflict') return invoiceType;
    if ([added, paymentFor, invoiceType].some((result) => result.state === 'missing')) {
      return missing('service quote/purchase tables or SERVICE payment/invoice enum values are missing');
    }
    return present();
  },
  42: async (s) => allAdded(s, ADDS[42]),
  43: async (s) => allAdded(s, ADDS[43]),
  44: async (s) => allAdded(s, ADDS[44]),
  45: async (s) => {
    const added = allAdded(s, ADDS[45]);
    if (added.state !== 'present') return added;
    const expectedColumns = [
      ['id', 'char(36)', 'NO'], ['target_type', 'varchar(16)', 'NO'], ['target_id', 'char(36)', 'NO'],
      ['branch_id', 'char(36)', 'NO'], ['status', 'varchar(12)', 'NO'], ['reason', 'varchar(500)', 'NO'],
      ['requested_by', 'char(36)', 'NO'], ['requested_at', 'datetime(3)', 'NO'], ['decided_by', 'char(36)', 'YES'],
      ['decided_at', 'datetime(3)', 'YES'], ['decision_note', 'varchar(500)', 'YES'], ['cancel_reason', 'varchar(500)', 'YES'],
      ['joining_fee_amount', 'decimal(10,2)', 'NO'], ['target_snapshot', 'json', 'NO'], ['open_target_id', 'char(36)', 'YES'],
      ['created_at', 'datetime', 'NO'], ['updated_at', 'datetime', 'NO'],
    ];
    for (const [name, columnType, nullable] of expectedColumns) {
      const column = s.col('joining_fee_waiver_requests', name);
      if (String(column?.COLUMN_TYPE || '').toLowerCase() !== columnType || column?.IS_NULLABLE !== nullable) {
        return conflict(`joining_fee_waiver_requests.${name} must be ${columnType} ${nullable === 'YES' ? 'NULL' : 'NOT NULL'}`);
      }
    }
    const expectedIndexes = [
      ['PRIMARY', true, ['id']],
      ['joining_fee_waiver_open_target_unique', true, ['open_target_id']],
      ['ix_joining_fee_waiver_branch_status_requested', false, ['branch_id', 'status', 'requested_at']],
      ['ix_joining_fee_waiver_target_status', false, ['target_type', 'target_id', 'status']],
    ];
    for (const [name, unique, columns] of expectedIndexes) {
      const index = s.index('joining_fee_waiver_requests', name);
      if (!index || Number(index[0].NON_UNIQUE) !== (unique ? 0 : 1) || index.length !== columns.length
        || index.some((row, i) => Number(row.SEQ_IN_INDEX) !== i + 1 || String(row.COLUMN_NAME).toLowerCase() !== columns[i])) {
        return conflict(`joining_fee_waiver_requests index ${name} has an incompatible definition`);
      }
    }
    return present();
  },
};

/** Tables and columns the tenant models read (Sequelize field names, no VIRTUAL attributes). */
function modelColumns() {
  const { Sequelize } = require('sequelize');
  const registerTenantModels = require('../models/tenant');
  const offline = new Sequelize('mysql://offline@127.0.0.1:1/offline', { dialect: 'mysql', logging: false });
  const models = registerTenantModels(offline);
  const out = new Map();
  for (const model of Object.values(models)) {
    if (!model || typeof model.getTableName !== 'function') continue;
    const table = String(model.getTableName());
    const cols = out.get(table) || new Set();
    for (const attr of Object.values(model.rawAttributes)) {
      if (attr.type && attr.type.key === 'VIRTUAL') continue;
      cols.add(attr.field || attr.fieldName);
    }
    out.set(table, cols);
  }
  return out;
}

/**
 * Read-only inspection. Nothing is written.
 * @returns {Promise<{ hasMigrationTable: boolean, recordedVersions: number[], probes: Array<{version:number,name:string,state:string,detail?:string}>,
 *   modelGaps: string[], refusals: string[], baseline: number[], toApply: number[] }>}
 */
async function inspectTenantSchema(sequelize) {
  const s = await readSnapshot(sequelize);
  const hasMigrationTable = s.hasTable('schema_migrations');
  const recordedVersions = hasMigrationTable
    ? (await sequelize.query('SELECT version FROM schema_migrations ORDER BY version', { type: QueryTypes.SELECT })).map((r) => Number(r.version))
    : [];

  const refusals = [];
  if (hasMigrationTable) {
    refusals.push('schema_migrations already exists: use node src/scripts/run-tenant-migrations.js (--dry-run first)');
  }
  if (!s.hasTable('branches') || !s.hasTable('businesses')) {
    refusals.push('no branches / businesses (gyms) table: this is not a provisioned tenant database');
  }

  const probes = [];
  for (const mig of MIGRATIONS) {
    const probe = PROBES[mig.version];
    if (!probe) {
      refusals.push(`migration ${mig.name} has no baseline probe`);
      continue;
    }
    const r = await probe(s, sequelize);
    probes.push({ version: mig.version, name: mig.name, ...r });
    if (r.state === 'conflict') refusals.push(`${mig.name}: ${r.detail}`);
  }

  // What the pending migrations will add; anything else the models read must exist already.
  const willAdd = new Set();
  for (const p of probes.filter((x) => x.state === 'missing')) {
    const spec = ADDS[p.version] || {};
    for (const t of spec.tables || []) willAdd.add(t);
    for (const [t, cols] of Object.entries(spec.columns || {})) for (const c of cols) willAdd.add(`${t}.${c}`);
  }
  const modelGaps = [];
  for (const [table, cols] of modelColumns()) {
    if (!s.hasTable(table)) {
      if (!willAdd.has(table)) modelGaps.push(table);
      continue;
    }
    for (const c of cols) {
      if (!s.col(table, c) && !willAdd.has(`${table}.${c}`)) modelGaps.push(`${table}.${c}`);
    }
  }
  if (modelGaps.length) {
    refusals.push(`the models read ${modelGaps.length} table(s) / column(s) that no tenant migration adds (NEW-126, a new migration is needed first): ${modelGaps.join(', ')}`);
  }

  return {
    hasMigrationTable,
    recordedVersions,
    probes,
    modelGaps,
    refusals,
    baseline: probes.filter((p) => p.state === 'present').map((p) => p.version),
    toApply: probes.filter((p) => p.state === 'missing').map((p) => p.version),
  };
}

/**
 * Baseline a tenant database that has no `schema_migrations`, then apply only what is missing.
 * Dry run unless `apply: true`. Refuses (writes nothing) when `inspectTenantSchema` finds a refusal.
 * @returns {Promise<{ applied: boolean, refused: boolean, inspection: object, migrationResult?: object, missingAfter?: number[] }>}
 */
async function repairTenantSchema(sequelize, { apply = false, organizationId, organizationCode, gymName } = {}) {
  const inspection = await inspectTenantSchema(sequelize);
  if (inspection.refusals.length) return { applied: false, refused: true, inspection };
  if (!apply) return { applied: false, refused: false, inspection };

  const names = new Map(MIGRATIONS.map((m) => [m.version, m.name]));
  // DDL commits on its own in MySQL, so the table is made first; the baseline rows are one unit.
  await ensureMigrationTable(sequelize);
  await sequelize.transaction(async (transaction) => {
    for (const v of inspection.baseline) {
      await sequelize.query(
        'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, NOW())',
        { replacements: [v, names.get(v)], transaction }
      );
    }
  });

  const migrationResult = await runTenantMigrations(sequelize, { organizationId, organizationCode, gymName });
  const missingAfter = await missingTenantMigrations(sequelize);
  return { applied: true, refused: false, inspection, migrationResult, missingAfter };
}

module.exports = { PROBES, ADDS, inspectTenantSchema, repairTenantSchema, readSnapshot };
