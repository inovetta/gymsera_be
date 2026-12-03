# Membership and ledger migration 034

Migration 034 adds the first-activation membership marker, new-member request flag, canonical collection/provider fields, and `payment_provider_events`.

The migration is additive and resumable, but it is not one database transaction: MySQL DDL may commit independently. Migration 034 is written so every `ADD COLUMN`, index, table creation, and backfill is safe to re-run; `schema_migrations` is recorded only after the complete migration finishes. If an interruption occurs, re-run the migration before restarting the application and verify the target version.

Use only the C: drive and `C:\gymsera-secure\dump.cnf`. Do not substitute `dump-tenant.cnf` or D:. The exact production order is:

```powershell
$ErrorActionPreference = 'Stop'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$backup = "C:\gymsera-secure\membership-ledger-034-$stamp"
New-Item -ItemType Directory -Force $backup | Out-Null

# 1. Back up the platform and every tenant database. The cnf file supplies credentials.
mysqldump --defaults-extra-file=C:\gymsera-secure\dump.cnf --single-transaction --quick --routines --triggers --events gymsera > "$backup\platform.sql"
$tenantDbs = mysql --defaults-extra-file=C:\gymsera-secure\dump.cnf gymsera -N -B -e "SELECT db_name FROM organizations WHERE db_name IS NOT NULL AND db_name <> ''"
foreach ($db in $tenantDbs) {
  mysqldump --defaults-extra-file=C:\gymsera-secure\dump.cnf --single-transaction --quick --routines --triggers --events $db > "$backup\$db.sql"
}

# 2. Pull the approved feature branch; do not use a force operation.
git fetch origin
git pull --ff-only origin feat/new-420-membership-ledger

# 3. Read-only report before migration, once per organization code.
$orgCodes = mysql --defaults-extra-file=C:\gymsera-secure\dump.cnf gymsera -N -B -e "SELECT organization_code FROM organizations WHERE status IN ('ACTIVE','SUSPENDED','PENDING_DELETION')"
foreach ($code in $orgCodes) {
  node scripts/report-membership-backfill.js --organization-code $code
}

# 4. Read-only migration preview, then apply.
node src\scripts\run-tenant-migrations.js --dry-run
node src\scripts\run-tenant-migrations.js

# 5. Restart the already-running old worker only after migration succeeds.
(Get-Item .\web.config).LastWriteTime = Get-Date

# 6. Health checks.
node src\scripts\run-tenant-migrations.js --check
Invoke-RestMethod -Uri "https://api.gymsera.com/api/v1/health/tenant-schema" | ConvertTo-Json -Depth 4

# 7. Read-only post-migration audit, once per organization code.
foreach ($code in $orgCodes) {
  node scripts/audit-membership-ledger.js $code
}
```

Review every pre-migration report before continuing. Closed ledger days are never updated by this migration. The backfill only marks ACTIVE/EXPIRED subscriptions or subscriptions with a COMPLETED payment, using the best available timestamp. Existing COMPLETED staff payments remain collected and verified; failed, cancelled, expired, or uncollected payments remain excluded from the ledger. Require migration `--check` to report target version 34 and the health endpoint to return HTTP 200 before accepting traffic. Every audit must report `healthy: true` and zero findings in all five categories.

After migration, run the audit script again for every tenant. A healthy tenant has zero findings in all five categories.
