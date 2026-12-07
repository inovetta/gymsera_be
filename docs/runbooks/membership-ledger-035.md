# Ledger follow-ups migration 035 (NEW-423)

The hotfix does not backfill payments or invoices. Use the existing read-only
report commands before proposing any repair; do not run a repair without the
owner's explicit approval.

For the invoice branch audit, run from the API checkout:

```text
node scripts/report-null-invoice-branches.js
```

Migration 035 is additive and idempotent. It adds the `CANCELLED` payment status where needed, ensures `verified_by` and `verified_at` exist, and attributes existing `COMPLETED` payments to a known creator only when verifier data is missing. It never rewrites a closed ledger day and does not alter ledger totals.

Production order (PowerShell, from the deployed API directory; use only the C: drive and `C:\gymsera-secure\dump.cnf`):

```powershell
$ErrorActionPreference = 'Stop'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$backup = "C:\gymsera-secure\membership-ledger-035-$stamp"
New-Item -ItemType Directory -Force $backup | Out-Null

# 1. Back up the platform and every organization database.
mysqldump --defaults-extra-file=C:\gymsera-secure\dump.cnf --single-transaction --quick --routines --triggers --events gymsera > "$backup\platform.sql"
$dbs = mysql --defaults-extra-file=C:\gymsera-secure\dump.cnf gymsera -N -B -e "SELECT db_name FROM organizations WHERE db_name IS NOT NULL AND db_name <> ''"
foreach ($db in $dbs) {
  mysqldump --defaults-extra-file=C:\gymsera-secure\dump.cnf --single-transaction --quick --routines --triggers --events $db > "$backup\$db.sql"
}

# 2. Merge the reviewed feature branch through the normal release process, then pull main.
git fetch origin
git pull --ff-only origin main

# 3. Read-only report. Both forms are supported; use the explicit form in automation.
node scripts\report-verified-by-backfill.js --organization-code ORGANIZATION_CODE

# 4. Preview and apply tenant migration 035.
node src\scripts\run-tenant-migrations.js --dry-run
node src\scripts\run-tenant-migrations.js

# 5. Restart the already-running worker after migration succeeds.
(Get-Item .\web.config).LastWriteTime = Get-Date

# 6. Health check.
Invoke-RestMethod -Uri "https://api.gymsera.com/api/v1/health/tenant-schema" | ConvertTo-Json -Depth 4

# 7. Read-only audit (this script intentionally keeps the plain positional form).
node scripts\audit-membership-ledger.js ORGANIZATION_CODE
```

Before applying it, take the normal platform and tenant backups and run the read-only report for every organization:

```powershell
node scripts/report-verified-by-backfill.js --organization-code ORGANIZATION_CODE
node src\scripts\run-tenant-migrations.js --dry-run
```

Review the reported eligible counts. Apply only after the owner approves the backfill, then verify:

```powershell
node src\scripts\run-tenant-migrations.js
node src\scripts\run-tenant-migrations.js --check
node scripts/report-verified-by-backfill.js --organization-code ORGANIZATION_CODE
```

The report is read-only; it does not apply the backfill. Do not run it against production or a shared database without the approved release procedure. NEW-421 waiver work must use migration 036.

The report output also contains `pendingCollected` (the IDs and count of `PENDING` payments that already have `collected_at`) and `closedDaysExcludingPendingCollected` (closed ledger-day IDs, branch/date, payment IDs, and count where those payments were excluded). This is a read-only audit. If either count is non-zero, propose a reviewed repair to normalize each affected payment to `STAFF_COLLECTED`, reconcile the corresponding ledger day, and reopen/reclose only through the owner-approved ledger process; do not change data until the owner says “go”.

The report command accepts either `node scripts/report-verified-by-backfill.js ORGANIZATION_CODE` or the explicit `--organization-code ORGANIZATION_CODE` form. Do not run the proposed repair until the owner says “go”.

Round-9 audit note: rejecting or cancelling a pre-approval Add Member or assign-plan request
creates one immutable terminal payment record linked to the approval request. Explicit
`paymentCollected: true` retains the requester as collector and the current branch business date;
legacy requests without the marker remain uncollected. These terminal records are excluded from
verified revenue and Close Day blocking. Do not edit or delete them; use the approval audit event
and notification history for review.

Round-11 lifecycle note: host-approved Renew applies the new period immediately (member
self-renewal remains payment-gated). A payment recorded afterward attaches to that current
period and never moves its dates; collection applies a member-created renewal marker once.
Later verification changes only the money state. Request audit payments are
created only for positive-amount money actions; plan changes and cancellations create none.

Operational hotfix note: approval requests do not imply cash collection. Only an explicit
`paymentCollected: true` marker (or the documented nested collected marker) creates
`STAFF_COLLECTED`; released clients that omit it remain uncollected `PENDING`. Collection
activates a renewal once, stamps the current branch business day, and verification does not
extend the period again. Rejected payments retain membership access and are reported with the
additive `paymentRejected` flag; do not repair or rewrite rejected money from this runbook.

Round-8 operational note: completed payments from ended periods do not block a new renewal
collection. All collection routes apply a renewal once at collection, clear the pending marker,
and stamp the current branch-local business date. A legacy provisional date may be corrected on
first collection; historical closed days are not reopened. Member lookup exposes the subscription
choices needed by payment clients, and ambiguous reference-less payments are rejected without
creating a row.
