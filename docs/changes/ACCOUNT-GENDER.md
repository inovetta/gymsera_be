# Account-level gender (Release 1)

## Behavior and safeguards

`User.gender` is the canonical personal gender for an account holder. It uses the tenant profile values `MALE`, `FEMALE`, and `OTHER`. `GET /me/profile` continues to return `profile.gender`; `PUT` and `PATCH /me/profile` continue accepting the same `gender` field. A profile response includes the account gender even when that user has no tenant `MemberProfile`. Date of birth, height, weight, fitness goal, and other fitness fields remain tenant-scoped.

Each actual account gender change writes a platform `user_gender_changes` row with old/new values, source and timestamp. A no-op writes no history. The account update, history, and one outbox row for each tenant in `UserGymMembership` commit in one platform transaction. Cross-tenant writes run after commit through `user_gender_sync`; one unavailable tenant stays pending and does not prevent other tenant copies from syncing. The worker reads the latest `User.gender`, so a later change supersedes an older queued target. It writes only `MemberProfile.gender`, and only for a tenant where the account has a `UserGymMembership`. `previous_tenant_gender` stores the value replaced by a differing sync. No tenant schema change is needed.

At self-service membership creation, a tenant profile is created if absent and seeded from account gender. An existing `MemberProfile.gender` is preserved at this point. Family purchase/add-member code snapshots each participant’s own account gender with the same empty-only rule. Family members do not inherit the payer’s value.

For staff-visible branch operations, use the tenant value in this order: staff-entered `MemberSubscription.gymGender` when set, otherwise the synced `MemberProfile.gender`. Scope filters, member lists/details, and reports follow that order. Sync never changes `gymGender`. **For linked members the account gender governs; a staff edit of `MemberProfile.gender` is replaced at the next account change; branch-level overrides belong in `MemberSubscription.gymGender`.**

`contactless-member.service#confirm` has two claim paths. A contactless account that adds its own contact is claimed in place. When an existing account confirms a contactless member, `moveTenantMemberRows` moves the tenant profile, subscriptions, and related rows to the account ID and `UserGymMembership.update` moves that tenant’s index row. The link step does not change gender. The preserved tenant gender remains available to branch operations, while subsequent audience checks use the target account’s `User.gender`. If that account gender is missing, a Men/Women plan still returns the existing 409 `profile_gender_required`; if it is present and differs from the plan, the check returns `plan_audience_mismatch`. A later account change queues sync and records any replaced tenant value.

`OTHER` is present. It is eligible for `EVERYONE`, and does not match a `MEN` or `WOMEN` plan. Missing account gender keeps the existing 409 code and message. Release 1 does not add purchase-time gender entry.

Discovery resolves the signed-in account gender and returns only `profileGenderMissing`, never the value. When gender is missing, it shows `EVERYONE`, `MEN`, and `WOMEN` plans with that flag; this is visibility only. Quote and purchase enforcement still returns the existing `profile_gender_required` error for restricted plans. Existing memberships are not invalidated by a profile change; renewal and new purchases re-check current account gender.

Generic `User` JSON serialization omits gender. The self-profile shape and authorized account export explicitly include it. Account export includes gender change history; account deletion clears `User.gender` and removes its change-log/outbox rows. Public APIs do not return gender.

## Maintenance commands

All commands run from the API checkout with the deployment service account’s existing environment. Do not put database credentials in command arguments.

```powershell
node src/scripts/run-platform-migrations.js --dry-run
node src/scripts/run-platform-migrations.js
node src/scripts/backfill-user-gender.js
node src/scripts/backfill-user-gender.js --apply
node src/scripts/process-gender-sync.js
node src/scripts/check-gender-drift.js
```

The backfill defaults to dry run. It reads all provisioned, non-deleted tenant profiles and fails closed before writing if any such tenant cannot be read. It only fills null account gender when all non-null tenant values agree, never overwrites an account value, and does not create sync rows because it is copying the agreed value into the canonical account. Output contains counts only.

`check-gender-drift.js` is read-only and prints aggregate counts only. `process-gender-sync.js` handles pending/failed outbox rows and prints aggregate counts only. Run the latter every five minutes as a Windows Task Scheduler task; do not also run it from an API timer. The task is not created by this change.

## Windows/IIS deploy runbook

Run from the deployed backend checkout, for example `C:\HostingSpaces\admin\api.gymsera.com\wwwroot`. Use the existing protected MySQL option file; never paste a password into a command or log.

1. Back up the platform database and every provisioned tenant database. The following all-databases dump includes both platform and tenant databases on this MySQL server. Verify the dump completed, has nonzero size, and record its hash; restore-test it on a separate isolated MySQL test instance before migration.

```powershell
$ErrorActionPreference = 'Stop'
$api = 'C:\HostingSpaces\admin\api.gymsera.com\wwwroot'
$stamp = Get-Date -Format 'yyyy-MM-dd-HHmm'
$backup = "D:\gymsera-backups\account-gender-$stamp"
New-Item -ItemType Directory -Path $backup -Force | Out-Null
mysqldump.exe --defaults-extra-file='C:\gymsera-secure\dump.cnf' --single-transaction --routines --events --all-databases --result-file="$backup\all-databases.sql"
if ($LASTEXITCODE -ne 0) { throw 'Database backup failed; stop deployment.' }
$dump = Get-Item "$backup\all-databases.sql"
if ($dump.Length -le 0) { throw 'Database backup is empty; stop deployment.' }
Get-FileHash $dump.FullName -Algorithm SHA256
```

2. Preview and apply platform migration v40. The migration is additive and idempotent.

```powershell
Set-Location $api
node src\scripts\run-platform-migrations.js --dry-run
node src\scripts\run-platform-migrations.js
```

3. Preview the agreement-based backfill. Review only the aggregate counts. Apply after the preview is accepted.

```powershell
node src\scripts\backfill-user-gender.js
node src\scripts\backfill-user-gender.js --apply
```

4. Check current drift and run the outbox processor once. Register the repeating task below after the server code is deployed. Use the host’s approved Task Scheduler identity and verify it can read the existing API `.env` and connect to the databases.

```powershell
node src\scripts\process-gender-sync.js
node src\scripts\check-gender-drift.js
$node = (Get-Command node.exe -ErrorAction Stop).Source
$action = New-ScheduledTaskAction -Execute $node -Argument 'src\scripts\process-gender-sync.js' -WorkingDirectory $api
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5) -RepetitionDuration (New-TimeSpan -Days 3650)
```

In Task Scheduler, register the action and trigger as `\GymsEra\gender-sync` under the host's approved service identity. Do not use the interactive administrator by default. Confirm the configured identity can read the API environment and access the platform and tenant databases. No password is part of this runbook.

5. After deployment, run the drift check and inspect only aggregate counts. If tenant connections fail, leave rows pending and repair connectivity before retrying. Never edit `MemberSubscription.gymGender` as part of sync recovery.

## Rollback

Revert application code and stop the scheduled task. Leave platform migration v40 and its data in place after any gender/history data has been written. Do not drop `users.gender`, `user_gender_changes`, or `user_gender_sync` after data exists. Before data is written, an operator with a verified backup may reverse the additive migration by dropping the two new tables and `users.gender`, then deleting platform schema-migration version 40. Tenant schema is unchanged.

## Regression coverage

`account-gender-core.test.js` covers transactional writes/no-op, no-tenant profile response compatibility, serialization redaction, own-gender audience enforcement, missing/OTHER behavior, snapshot empty-only behavior, outbox independence/retry state, previous-value audit, unlinked-member isolation, and backfill agreement/conflict/no-data/already-set/unreadable cases. `platform-migrations-p040.test.js` covers dry-run, old-value preservation, enum/table/index shape, idempotence, and migration target. Existing contactless-claim coverage now proves claim-time preservation and account-gender audience precedence. Existing export and deletion suites cover gender history export and removal.
