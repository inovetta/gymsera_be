# Ledger follow-ups migration 035 (NEW-423)

Migration 035 is additive and idempotent. It adds the `CANCELLED` payment status where needed, ensures `verified_by` and `verified_at` exist, and attributes existing `COMPLETED` payments to a known creator only when verifier data is missing. It never rewrites a closed ledger day and does not alter ledger totals.

Before applying it, take the normal platform and tenant backups and run the read-only report for every organization:

```powershell
node scripts/report-verified-by-backfill.js ORGANIZATION_CODE
node src\scripts\run-tenant-migrations.js --dry-run
```

Review the reported eligible counts. Apply only after the owner approves the backfill, then verify:

```powershell
node src\scripts\run-tenant-migrations.js
node src\scripts\run-tenant-migrations.js --check
node scripts/report-verified-by-backfill.js ORGANIZATION_CODE
```

The report is read-only; it does not apply the backfill. Do not run it against production or a shared database without the approved release procedure. NEW-421 waiver work must use migration 036.
