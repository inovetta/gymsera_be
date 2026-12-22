# Account-level gender (Release 1)

## Behavior and safeguards

`User.gender` is the canonical personal gender for an account holder. It uses the tenant profile values `MALE`, `FEMALE`, and `OTHER`. `GET /me/profile` continues to return `profile.gender`; `PUT` and `PATCH /me/profile` continue accepting the same `gender` field. A profile response includes the account gender even when that user has no tenant `MemberProfile`. Date of birth, height, weight, fitness goal, and other fitness fields remain tenant-scoped.

Each actual account gender change writes a platform `user_gender_changes` row with old/new values, source and timestamp. A no-op writes no history. The account update, history, and one outbox row for each tenant in `UserGymMembership` commit in one platform transaction. Every enqueue increments the outbox `version`. Workers claim rows as `PROCESSING` with a 60-second lease and unique token. Before a tenant write, the worker locks the platform outbox row, verifies token/version/lease, and reads current account gender while holding that lock through the tenant write and completion. A worker that lost its claim never writes; it requeues a fresh version for repair. An expired lease can be claimed again. A failed tenant write is stored as `FAILED` and is eligible for retry. Work scheduled after commit is tracked, and tests can wait for it with `drainUserGenderSync`. A failure for one tenant does not block other tenant copies. The worker writes only `MemberProfile.gender`, and only for a tenant where the account has a `UserGymMembership`. `previous_tenant_gender` stores the value replaced by a differing sync. No tenant schema change is needed.

At self-service membership creation, a tenant profile is created if absent and seeded from account gender. An existing `MemberProfile.gender` is preserved at this point. Family purchase/add-member code snapshots each participant’s own account gender with the same empty-only rule. Family members do not inherit the payer’s value.

One shared `src/services/effective-gender.service.js#resolveEffectiveGender` is used by plan audience enforcement, discovery, public plan list/detail, and (through `assertAudience`) family checks. For an account holder it reads `User.gender`; it does not fall back to a stale tenant mirror when the account value is null. For an accountless member, it reads the member's own tenant profile. For staff-managed plan checks, the existing branch value order is staff-set `MemberSubscription.gymGender`, then `MemberProfile.gender`. A platform lookup failure returns 503 `gender_lookup_unavailable` and refuses the restricted action. **For linked members the account gender governs; a staff edit of `MemberProfile.gender` is replaced at the next account change; branch-level overrides belong in `MemberSubscription.gymGender`.**

The remaining direct tenant-gender readers are intentional branch or maintenance views: `member-gender-scope.service#withEffectiveGymGender` filters staff visibility from `MemberSubscription.gymGender`, falling back to the tenant mirror; `host.controller.js` displays that same branch value. `user.service.js#getUserById` serializes the tenant copy for existing staff member details, and its staff update path still writes the staff-controlled member profile; neither is plan eligibility. `user-gender-maintenance.service.js` reads tenant values only for the agree-or-leave-empty backfill and drift audit. The new effective resolver is the tenant fallback for accountless eligibility. Existing branches and family members without account holders keep their own values.

`contactless-member.service#confirm` has two claim paths. A contactless account that adds its own contact is claimed in place. When an existing account confirms a contactless member, `moveTenantMemberRows` moves the tenant profile, subscriptions, and related rows to the account ID and `UserGymMembership.update` moves that tenant’s index row. The link step does not change gender. The preserved tenant gender remains available to branch operations, while subsequent audience checks use the target account’s `User.gender`. If that account gender is missing, a Men/Women plan still returns the existing 409 `profile_gender_required`; if it is present and differs from the plan, the check returns `plan_audience_mismatch`. A later account change queues sync and records any replaced tenant value.

`OTHER` is present. It is eligible for `EVERYONE`, and does not match a `MEN` or `WOMEN` plan. Missing account gender keeps the existing 409 code and message. Release 1 does not add purchase-time gender entry.

Discovery resolves the signed-in account gender and returns only `profileGenderMissing`, never the value. When gender is missing, it shows `EVERYONE`, `MEN`, and `WOMEN` plans with that flag; this is visibility only. Quote and purchase enforcement still returns the existing `profile_gender_required` error for restricted plans. Existing memberships are not invalidated by a profile change. A same-plan renewal checks current effective gender: a known mismatch returns `plan_audience_mismatch`, unknown gender is allowed so an existing member is not locked out, and a failed platform lookup returns 503 `gender_lookup_unavailable`. Family renewal applies that rule separately to every member. `EVERYONE` is never blocked; `OTHER` matches only `EVERYONE`.

Generic `User` JSON serialization omits gender. The self-profile shape and authorized account export explicitly include it. Account export includes gender change history; account deletion clears `User.gender` and removes its change-log/outbox rows. Public APIs do not return gender.

## CMS account-gender management flag

CMS staff responses use one additive boolean at the top level of each user object: `user.genderManagedByAccount`. It is never placed inside `profile` and it carries no account gender value. `GET /users/:id` always returns it even when `profile` is null. `PUT /users/:id` deliberately keeps it because the write response returns the same user shape as the GET detail; tests cover that response and the existing profile write. The field does not alter or trigger any write.

The field is returned at `data.user.genderManagedByAccount` for `GET /users/:id`, `PUT /users/:id`, `GET /host/branches/:branchId/members/lookup`, and `GET /organizations/me/members/search`. It is returned at `data.users[].genderManagedByAccount` for `GET /host/branches/:branchId/members`, and `data.members[].genderManagedByAccount` for `GET /organizations/me/members` (that endpoint's member rows are under `data.members`, not `data.users`). The organization search route returns `{ user }` in its data envelope; the organization list returns `{ members, pagination, callerCapabilities }` in its data envelope.

The predicate is shared with `effective-gender.service.js`: true when a platform User exists, is not deleted/anonymized (`status !== DELETED` and no `deletedAt`), and is not an unclaimed contactless identity. False for missing/deleted accounts and unclaimed contactless identities. A linked account with null gender is still true because the account remains the eligibility source. Staff and other non-contactless live accounts follow the resolver exactly: the resolver treats their account gender as authoritative, so the flag is true. One account linked in multiple gyms has the same true flag in each; account gender is global. Tenant schema is unchanged, and no MemberSubscription.gymGender write path is changed.

The host branch member-list query count was measured against isolated MySQL 5.7 with 5 and then 50 matching members. Both sizes issued 3 platform queries and 7 tenant queries (10 total), so the flag adds no per-member query.

## Maintenance commands

All commands run from the API checkout with the deployment service account’s existing environment. Do not put database credentials in command arguments.

```powershell
node src/scripts/run-platform-migrations.js --dry-run
node src/scripts/run-platform-migrations.js
node src/scripts/backfill-user-gender.js
node src/scripts/backfill-user-gender.js --apply
node src/scripts/process-gender-sync.js
node src/scripts/check-gender-drift.js
node src/scripts/check-gender-drift.js --repair
```

The backfill defaults to dry run. It reads all provisioned, non-deleted tenant profiles and fails closed before writing if any such tenant cannot be read. It only fills null account gender when all non-null tenant values agree, never overwrites an account value, and does not create sync rows because it is copying the agreed value into the canonical account. Output contains counts only.

`check-gender-drift.js` prints aggregate counts only. Its default mode is read-only. Optional `--repair` requeues mismatched account-to-tenant copies by incrementing their outbox version; it does not write tenant data directly. `process-gender-sync.js` handles pending/failed outbox rows and prints aggregate counts only. Run the latter every five minutes as a Windows Task Scheduler task; do not also run it from an API timer. The task is not created by this change.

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

## Regression coverage and verification

`account-gender-core.test.js` covers transactional writes/no-op, monotonic enqueue versions, no-tenant profile response compatibility, serialization redaction, own-gender audience enforcement, missing/OTHER behavior, empty-only snapshots, PATCH/worker interleaving, concurrent workers, expired leases, FAILED-row retry, previous-value audit, unlinked-member isolation, backfill agreement/conflict/no-data/already-set/unreadable cases, expired-worker takeover after a newer worker completes, and drift repair requeue. `new-432-plan-audience.test.js` covers same-plan renewal with matching, mismatched, unknown and unavailable effective gender; EVERYONE and OTHER; and the fixed safe discovery warning. `new-434-family-renewal-quote.test.js` proves each family member is checked during renewal. `new-434-family-checkout-atomicity.test.js` uses conflicting account and tenant gender values to verify family add and replacement check the individual member. `platform-migrations-p040.test.js` covers dry-run, old-value preservation, enum/table/index shape, direct migration replay, and migration target.

Round 2 verification on Node 20.19.5, isolated MySQL 5.7, Redis disabled: shard 1 passed 178 suites / 1,578 tests in 1,099.293 s; shard 2 passed 177 / 1,499 in 864.790 s; shard 3 passed 177 / 2,224 in 1,187.259 s. The targeted unit batch passed 4 suites / 48 tests, the focused database batch passed 5 suites / 20 tests, and the family checkout integration suite passed 4 / 4 with the new account/tenant conflict scenarios. Changed-file ESLint: 0 errors / 16 warnings; full `lint:src`: 0 errors / 232 warnings. Hosted CI is checked after push.
