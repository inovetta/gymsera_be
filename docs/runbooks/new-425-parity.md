# NEW-425 parity runbook

1. Back up the platform database and each tenant database using the existing
   production backup procedure. Never run the test harness against production.
2. On an isolated checkout, run:

```text
node src/scripts/run-tenant-migrations.js --dry-run
```

Expected result for this change: no new tenant migration is listed; the
target remains the existing latest tenant version (035). No migration file is
added and migration 035 is not edited.

3. Deploy the API before any client that consumes `allowedActions` or the
   collection preview. Old clients continue to use the existing payment and
   detail fields.
4. Verify owner/org-admin waiver and start-date flows, then manager with each
   permission on and off, and front desk. Confirm audit rows include actor,
   reason, waived amount or start date; invoices show the discount; reports
   expose waived totals separately from revenue.
5. Confirm payment `businessDate` is branch-local today while
   `periodStartDate`/`periodEndDate` carry the selected back-dated period.
