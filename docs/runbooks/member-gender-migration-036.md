# Tenant migration 036 — gym-managed member gender (NEW-426)

After the normal platform/tenant backups, run from the deployed API checkout:

```text
node src/scripts/run-tenant-migrations.js --dry-run
node src/scripts/run-tenant-migrations.js
node src/scripts/run-tenant-migrations.js --check
```

The dry run must list `036_add_member_gym_gender` as pending and target schema
version `36`, with no ALTER and no backfill. Apply adds only nullable
`member_subscriptions.gym_gender` (`MALE|FEMALE|NULL`); existing rows remain
NULL and profile gender is never consulted. Re-running must be idempotent and
the final check must be `OK` with target `36`.

Rollback only after the previous API build and owner approval:

```sql
ALTER TABLE `member_subscriptions` DROP COLUMN `gym_gender`;
DELETE FROM `schema_migrations` WHERE `version` = 36;
```
