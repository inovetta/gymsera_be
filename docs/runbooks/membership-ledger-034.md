# Membership and ledger migration 034

Migration 034 adds the first-activation membership marker, new-member request flag, canonical collection/provider fields, and `payment_provider_events`.

Before any write, use the read-only preview on each tenant and record the counts by organization code. On Windows use the C: drive and the secure dump configuration exactly as shown below; do not substitute `dump-tenant.cnf` or D:.

```powershell
node src/scripts/preview-membership-ledger-034.js
node src/scripts/audit-membership-ledger.js ORG-CODE
mysqldump --defaults-extra-file=C:\gymsera-secure\dump.cnf --single-transaction --quick --routines --triggers --events platform_db > C:\gymsera-secure\membership-ledger-034-platform.sql
```

Run the tenant migration in dry-run mode, review every tenant, then run it. Closed ledger days are never updated by this migration. The backfill only marks ACTIVE/EXPIRED subscriptions or subscriptions with a COMPLETED payment, using the best available timestamp. Existing COMPLETED staff payments remain collected and verified; failed, cancelled, expired, or uncollected payments remain excluded from the ledger.

After migration, run the audit script again for every tenant. A healthy tenant has zero findings in all five categories.
