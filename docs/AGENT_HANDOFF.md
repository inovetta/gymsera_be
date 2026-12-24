# GymsEra — Agent Handoff (live state)

**This file is the shared memory between AI agents** (Claude Code, Gemini, Codex, Cursor, or a human).
Whichever agent works next reads this first and continues from **Next action**. No agent may rely on
its own chat history or its tool's built-in memory: if it isn't written here, in spec §13, or in git, the
next agent won't know it.

- Permanent rules: `AGENTS.md` in each repo.
- Master spec: `GYMSERA_PRODUCTION_ARCHITECTURE.md` (this folder). §13 holds finished work; §14 holds owner decisions.
- Prompts in order: `GYMSERA_AGENT_PLAYBOOK.md` (this folder).

---

## 1. Current position

<!-- The active agent overwrites this whole section at every checkpoint. Keep it short and exact. -->

| Field | Value |
|---|---|
| Last updated | 2026-12-24 (backfill family tenant links environment fix) |
| Updated by | Codex (GPT-6) |
| Current prompt | Backfill family-link environment fix on `fix/backfill-family-links-env`, based on `origin/main` `53054f40`. Commit `5a68f128` is pushed and confirmed on origin. |
| Prompt status | `IN PROGRESS` |
| Issue in progress | Hosted CI verification for the backfill CLI environment fix. |
| Step within issue | Verified the backfill imported models before dotenv; audit also found `audit-branch-limits.js`, `debug-branch.js`, and `device-token-mode.js` missing early dotenv. Added bootstrap calls and a safe message sanitizer plus regression coverage. Focused MySQL 5.7 tests and lint passed; commit `5a68f128` was pushed and confirmed with `git ls-remote`. Next: check hosted CI. |

| Field | Value |
|---|---|
| Last updated | 2026-12-24 (family tenant-link backfill environment fix) |
| Updated by | Codex (GPT-6) |
| Current prompt | `fix/backfill-family-links-env` from `origin/main` `53054f40`: load dotenv before DB imports in database scripts and print sanitized backfill failure messages. |
| Prompt status | `IN PROGRESS` |
| Issue in progress | Family backfill CLI environment bootstrap and safe error output. |
| Step within issue | Audited 43 DB-touching scripts; four lacked dotenv before database imports and now load it first. Backfill failures print a sanitized `message` field only; dry-run remains default and `--apply` is still the write switch. Regression passes 4/4; focused real MySQL family and tenant migration suites pass 12/12 (64 tests); lint 0 errors / 238 warnings. Next: commit and push, confirm with `git ls-remote`, then await hosted CI. |

### Family (NEW-434) handoff snapshot
| Field | Value |
|---|---|
| Last updated | 2026-12-24 (NEW-434 review follow-up complete) |
| Updated by | Codex (GPT-6) |
| Current prompt | NEW-434 follow-up fixes on `fix/family-tenant-selection`, based on confirmed head `53ecbb0c`. All three fixes are pushed; final head `82ed5b3b` was confirmed with `git ls-remote`. |
| Prompt status | `DONE` |
| Issue in progress | none |
| Step within issue | Pre-connection tenant cap: query at most 21 ordered routing links (20 allowed plus overflow marker) and return existing 503 `family_tenant_limit_exceeded` before tenant lookup/connection. Users with 25 and 100 links get zero tenant connection calls; cap-after-connect mutation was killed. Pushed `ee058bc710f51fdfa51438f457c30c2dd2a57a5b`. Removal lock order is family → member → invitation; lock trace and concurrent remove-vs-accept pass, and other family mutation paths were reviewed. Pushed `3c202e3da222bf6e7d59e65d7dc41db6955e74bb`. Supplied empty/whitespace cursors return standard-body 422 `family_cursor_invalid`; absent cursor starts page one. Pushed `82ed5b3bb4bd215642ac6d17c54f2c36b1d1bca6`. Lint: 0 errors / 238 warnings. Focused MySQL 5.7: 6 suites / 51 tests. Serial shards: 179/1,549; 179/1,546; 178/2,245 with `zkteco-p4-push-load` exceeding its 5-second threshold at 5,599 ms. It passed alone on this branch and clean `origin/main` `491d16cc` (1/1 each), so verdict is timing under load. The temporary MySQL 5.7 container `codex-family-tenant-cap-mysql57-3392` used a 7 GiB cap with Redis disabled. |

### Joining-fee waiver handoff snapshot
| Field | Value |
|---|---|
| Last updated | 2026-12-24 (joining-fee waiver fail-closed field audit) |
| Updated by | Codex (GPT-6) |
| Current prompt | Post-invoice joining-fee waiver, branch `fix/waive-joining-fee-on-quoted-request`, based on `origin/main` `491d16cc`. |
| Prompt status | `DONE` |
| Issue in progress | none |
| Step within issue | A3 gateway-field blocker fixed and pushed in `9973fc07` (see row 270). Only CASH/BANK_TRANSFER with no gateway identifiers are eligible; the full serial Node 20 shards passed. Owned MySQL 5.7 container was removed after verification. Hosted CI remains the authority for the pushed commit. |

## 2. Done in the current prompt (checklist)

**NEW-434 A3 paging review and final rebuild (done):**
- [x] Filter invitation eligibility in SQL before top-K; bound and pre-filter family roster eligibility.
- [x] Cursor pages for family and invitation lists; test insertion, removal, expiry, ties, and cross-tenant ordering.
- [x] Reconcile bounded totals, roster/candidate/expiry work, expired-family invitation policy, and one unpaid draft per payer/branch.
- [x] Item 1: HMAC cursor contract and tests, pushed as `7886740a`.
- [x] Item 2: family → member → invitation lock order and cron recovery, pushed as `3ef4fc76`.
- [x] Item 3: canceled-family invitation cannot crowd out eligible rows; focused family integration suite 11/11; pushed as `124fcb0f`.
- [x] Item 4: migration 044/20-tenant cap and tests, pushed as `c4ecc0ee`.
- [x] Item 5: draft/list self-heal and pending-draft backfill, pushed as `3f7dfc2c`.
- [x] Item 6: conditional expiry and one-notification test, pushed as `c89005bb`.
- [x] Item 7: valid invitee identity fixture; family integration 13/13; pushed as `950d7ac6`.
- [x] Item 8 mutation checks: all six targeted mutants were killed; new conditional-expiry zero-row regression passes (invitation regression 15/15).
- [x] Item 8 validation from the earlier rebuild is recorded above; new follow-up work continues below.

**Account-level gender Release 1 (active):**
- [x] Created v40 platform schema, User audit/outbox models, account profile integration, per-user audience resolution, empty-only membership snapshots, independent tenant sync with `previous_tenant_gender`, account export/deletion, dry-run backfill, drift check and scheduled worker.
- [x] Preserved unlinked/unclaimed staff-created members; sync scope is `UserGymMembership` only, and tenant `MemberSubscription.gymGender` is never written. Claiming an existing contactless profile preserves its branch values; audience checks then use the linked account gender.
- [x] Added focused regression and migration coverage; 6 suites / 76 tests pass. Full serial Jest run crashed in Node/V8 and gave no final summary (inconclusive). Repository-wide lint reports 322 errors in the checkout; lint over touched files has 0 errors (36 existing warnings).
- [x] Pushed core commit `373d17cf` and discovery commit `4fce3253` to `feat/account-gender-core`.
- [x] Fixed plan list/detail to use account gender for linked accounts, with conflicting account/tenant regression coverage.
- [x] Added monotonic outbox versions, PROCESSING lease claims, compare-and-set completion, retryable failure state, tracked sync promises, and interleaving/lease tests.
- [x] Added family purchase and member-add tests proving each roster member is checked with their own gender; lifecycle tests cover mismatch, accountless tenant fallback, and fail-closed platform lookup.
- [x] Fixed v39-to-v40 migration expectations and documented `GENDER_SYNC_BATCH_SIZE=100` in `.env.example`.
- [x] Full CI-style Node 20.19.5 shard runs passed: shard 1 178 suites / 1,574 tests (18:35), shard 2 177 / 1,495 (14:44), shard 3 177 / 2,224 (20:59).
- [x] Clean `origin/main` `0b8e9454` shard 1 passed 177 suites / 1,546 tests (19:49), confirming branch runtime is not a regression.
- [x] Final focused run after version-increment, FAILED retry, and direct p040 replay coverage: 7 suites / 58 tests passed in 13 seconds. Changed-file ESLint: 0 errors / 21 warnings; `git diff --check` clean.

**NEW-434 first-time traveller tenant selection:**
- [x] Audited traveller family handlers: service reads and writes remain scoped to the payer, caller's own roster member, or authenticated invitation recipient.
- [x] Added platform migration p041 for indexed caller→organization/family/invitation links and a dry-run-default, idempotent backfill. No tenant migration or platform membership rows.
- [x] Added a dedicated resolver for the 12 traveller family routes; headers must match caller-linked organizations, family/invitation IDs resolve by caller only, and headerless lists merge at most 100 active/provisioned linked gyms. Added context to family/invitation rows, notification metadata and email links. Generic SEC-02 stays unchanged.
- [x] Updated account and tenant deletion to remove routing links. Old app 1.1 follow-up requests work without a header or default gym.
- [x] Hardened non-payer family reads to ACCEPTED/PENDING or ACTIVE/ACTIVE-or-FROZEN only; stale declined/removed links no longer authorize detail or QR access. Non-payers receive their own row and payer display name only; payer retains full roster.
- [x] Headerless family and invitation lists fetch each gym's exact top `offset + limit` rows, merge by `createdAt DESC, organizationId ASC, id ASC`, then slice. Cap each list window at 200 and each caller at 100 linked gyms; ordinary paging is `hasMore`, while `partial` means skipped inactive/unprovisioned gyms only. Cursor candidates cap at 101 per gym; legacy candidates cap at 201 per gym; bounded count and caller-roster probes cap at 201 per gym, and expiry side effects cap at 20 per request. `totalCapped` marks capped totals; caller roster eligibility is filtered before family page limits. Detail member projection includes `branchName`. Backfill uses 500-row keyset batches in dry-run and apply.
- [x] A3 regressions and p041 rerun: focused 5 suites / 25 tests pass. Final CI-style full shards all pass: 179/1,547 (21:21), 178/1,537 (19:20), 178/2,237 (21:42); changed-file ESLint 0 errors / 0 warnings. One earlier shard 1 rerun timed out in two unrelated beforeAll migration hooks; both suites passed alone and final shard 1 passed.
- [x] Focused real MySQL 5.7 checks: 5 suites / 41 tests. `npm run lint:src`: 0 errors / 234 warnings.
- [x] Ran all three full CI-style shards in order on clean owned MySQL 5.7 containers. Shards 1 and 3 passed; shard 2 had only `zkteco-p2-load` and `new-06-host-upgrade-no-free-plan` timeouts after long accumulated execution. Both suites pass alone on clean main and this branch.
- [x] Added all-route ownership audit, p041/backfill deploy/rollback commands, caps, app 1.1 behavior and remaining local-shard limitation to `docs/changes/NEW-434.md` and §13.
- [x] Committed and pushed `21e41f5b` to `fix/family-tenant-selection`; no PR, merge or deployment. Hosted CI is not triggered for `fix/**` by the workflow, and this task prohibits a PR. Owned MySQL container and detached baseline worktree removed.

**NEW-436 guest service catalogue:**
- [x] Verified existing service catalogue required authentication and that no `GET /services/:id` route or mobile detail-route dependency exists.
- [x] Made list authentication optional and enforced public branch visibility; safe response projection and guest/private-route regression coverage added.
- [x] Focused route, integration, and unauthenticated-route guard tests: 3 suites / 13 tests passed.
- [x] CI lint: `npm run lint:src`, 0 errors / 227 warnings.
- [x] Full test shards: 529 suites / 5,255 tests passed; shard times 1,251s / 902s / 1,292s.
- [x] Gitleaks 8.30.1 over `origin/main..HEAD`: 0 findings; implementation `cee616c9` pushed to `feat/new-436-guest-services`.
- [ ] Push final handoff checkpoint and remove the owned container; hosted CI remains pending. No PR, merge, or deployment.
- [ ] Push `feat/new-436-guest-services`; no PR, merge, or deployment.

**NEW-433 Phase 3 services:** merged to main in PR #280; migration 041 remains the service migration and the services implementation/guard tests are now part of main.

**Post-invoice joining-fee waiver:** implementation is complete in worktree `/private/tmp/gymsera-waive-joining-fee` on `fix/waive-joining-fee-on-quoted-request`, forked directly from `origin/main` `491d16cc`. No migration is required. Original pricing snapshots stay immutable; invoice and payment amounts, invoice lines, and append-only quote/collect/verify audit entries stay aligned. Strict boolean validation and gateway refusal are in `f1026b8a`; row-locked amount refresh, atomic batch waiver/collection and audit rollback are in `70923dd2`; fail-closed gateway field coverage and ordered batch locks are in `9973fc07`. Eligible methods are only CASH/BANK_TRANSFER. Provider/gateway identifiers must be empty; `providerStatus` may be empty/NONE/CANCELLED and `source` may be empty/STAFF. Focused tests passed 2 suites / 13; each of six field-specific mutations was caught; changed-file ESLint 0 errors / 2 warnings. Full serial shards passed: 1/3 178 suites / 1,578 tests (1,658.428s), 2/3 178 / 1,512 (1,123.606s), 3/3 177 / 2,228 (1,453.418s). Owned container removed; hosted CI pending.

**NEW-434 Phase 4 family membership:** migration 042 and family implementation are retained with NEW-433 services and NEW-435 referrals. The 041/042/043 baseline and feature/conflicted-file tests pass locally; lint and gitleaks pass. Merge `40ce0e4d` is pushed to both aliases.

**NEW-429 Phase 1:** [contract](changes/NEW-429.md); commits `2c47c4b`, `67cc454`, `72c07a8`; migration 038; pushed to both aliases. Full CI run `49571387917` passed lint and all three shards. Duplicate alias-triggered run `49571370311` has shard 1 pending. No merge/deploy.

**NEW-427 last routes (`fix/new-427-scope-last-routes`, from merged main `9221df5`):**
- [ ] Attendance/check-in lists, history, reports and mutations use the authoritative member-gender scope; test-first commits `cdde67b`, `091a4e8` are pushed to both aliases; fix is in progress.
- [ ] Reports/exports tests `58f1e98` and implementation are in progress; approvals, notifications, device screens, member detail/history, and registry-driven route classification remain.
- [ ] All five CI jobs plus gitleaks complete successfully; then continue NEW-424.

**ZKTeco Phase 5 (`feat/zkteco-phase5` in be and CMS; not pushed):**
- [x] Sanitized fixture from the capture's structure; pure tests red first (19 / 22)
- [x] Migrations p030 / 026 with dry run, re-run, rollback test
- [x] Activation without registry, att option answer, options / INFO stored, units
- [x] Polling: Delay fields, per-device delay, poll gap, optional SET OPTION
- [x] OPERLOG USER / FP / OPLOG, BIODATA, positional ATTLOG; uploads into the import and the audit
- [x] ATTLOG: verify in the duplicate key; history never check-ins, bulk, idempotent
- [x] att commands per device (no userauthorize, validity none, user form); acc unchanged
- [x] Token: att in log mode; enforce script refuses att and never-sent-cookie
- [x] CMS device page and live-feed copy; Vitest, tsc, lint, build, Playwright
- [x] Simulator `--att`; integration tests (activation, history, 356 import, same second, polling, push between polls)
- [x] Spec D-9, §15 Phase 5 as built, device-test list; master §13; runbook; handoff
- [ ] Owner: push / PRs; device tests; then defaults

**Phase 7 Prompt P11 (`fix/p11-app-release-candidate` in be, CMS, app; not pushed):**
- [x] Step 0 list of open mobile / MIN_APP_VERSION items (ledger "P11 status")
- [x] A NEW-218 app Payout & Banking on `/host/payout-account` (app `1bb7a8d`)
- [x] B NEW-227 CMS poster field `image` (CMS `d13f53b`)
- [x] C NEW-221 403 on the five payout routes (be `8d1b588`)
- [x] D build-22 device checklist (`runbooks/build-22-device-checklist.md`)
- [x] E NEW-220 removal plan (ledger), nothing removed
- [x] Full suites, spec §13 P11, NEW-228 to NEW-230
- [ ] Owner: merge docs, push, PRs, deploy, build 22, device checklist, NEW-228 decision

**Phase 7 Prompt P7b (`fix/p7b-payout-accounts` in be, CMS, app; not pushed):**
- [x] NEW-217 payout accounts per tenant, organization override in schema and resolver, `/host/payout-account`, consumers moved (be `18d26f9`)
- [x] p027 migration, read-only preview script, dry run on a local scratch database; not run anywhere live (be `18d26f9`)
- [x] NEW-217 CMS Payouts page (CMS `2f2ebf6`)
- [x] NEW-213 Edit Organization uploads on Save for the edited organization (app `08bb278`)
- [x] §13 P7b, §14 R-94, NEW-61 / NEW-62 status, prompt pack note, handoff
- [ ] Owner: push, PRs, p027, deploy; build 21; device checklist

**Phase 7 Prompt P10b (`fix/p10b-release-gate` in every repo; not pushed):**
- [x] NEW-207 test date bombs, relative dates, guard, 2027-01-02 proof run (be `3e95d05`)
- [x] NEW-203 connection-string rebuild tool, runbook section 3b (be `b55e2bb`)
- [x] NEW-196 every organization in the CMS profile, R-89 with audit (be `0638731`, `e151def`; CMS `863ae13`)
- [x] NEW-200 auth status in Redis and its invalidation (be `e6df6ae`)
- [x] NEW-204 lint: src/ clean, CI lint in all repos, NEW-212 and the seeder bug (be `b3c7ac6`, `3291007`, `ee8d2f5`, `e37eba6`; CMS `40d3f8e`; web `7a39739`; app `ae051af`)
- [x] NEW-206 `.env.example` (be `ca06351`)
- [x] NEW-208 Sentry CMS / web / app (CMS `dc93424`, web `c8d83a9`, app `c00c520`)
- [x] §13, §14 (R-71 ext., R-89 to R-93), runbooks (secrets 3b, NEW-210, test date bombs), handoff
- [ ] Owner: push, PRs, deploy, Sentry DSNs

<!-- Copy the issue list of the current prompt here when you start it. Tick items as they are committed. -->

**Phase 7 Prompt P9: CMS and website parity (`fix/p9-cms-web-parity` in every repo; not pushed):**
- [x] NEW-158 / R-84: photo check at CMS approval (be `e4a7a55`, CMS `6d212bf`)
- [x] NEW-185 / R-85: KYC documents by type (be `b1c32d5`, app `a8829b8`, `661a969`; two app parsing defects fixed)
- [x] NEW-140: be `a4f436d`, `0778b74`; CMS `f536c01`; web `e19018f`, `6a9fc75`
- [x] NEW-167: CMS move-branch option removed, last-branch copy, delete-block 409 with "Pause instead", pause / resume, store-plan notice (CMS `a45d3e8`)
- [x] NEW-180: CMS with R-86 `9029f3e`; web `8333a46`, `9de5922`
- [x] `visible_plan_required` / `last_visible_plan` copy: be `d8abe69`, CMS `2da24ea`, web `0ff63b2`, app `2ffb5ac`
- [x] Spec §13 P9 section, ledger, handoff close-out
- [ ] Owner: push, deploy (backend then CMS), `BANK_TRANSFER_*`, web key, mobile build
- [ ] Rest of BUG-37 (not in the owner's list): next prompt

**Phase 7 Prompt P5b: branch lifecycle, R-81 revised (be and app `fix/p5b-branch-lifecycle`; not pushed):**
- [x] Item 1: cross-tenant GYM_HOST: NOT REPRODUCED, regression guard (be `f22e9b4`, `4f02922`)
- [x] Item 8: Move branch removed (be `9e3e231`, app `f3d5078`)
- [x] Items 3, 4, 5: delete block (branch, organization all or nothing), no approval at a closed branch, platform membership copy (be `116c78d`; app `538e538`)
- [x] Item 2: pause / resume, tenant migration 021 (be `276719b`, app `538e538`)
- [x] Item 7: store-plan notice (be `9706b1a`, app `538e538`)
- [x] Item 6: wording (be `c09ad61`, app `538e538`)
- [x] Item 9: R-81 (revised) in §14, §13 section, ledger, prompt pack, NEW-166 to NEW-178
- [ ] Owner: push, migration 021, deploy, device check
- [ ] CMS half: P9 (NEW-167)

**Phase 7 Prompt P7a: booking and payment (be and app `fix/p7a-booking-payment`; not pushed):**
- [x] BUG-34 / NEW-150: `GET /subscriptions/quote`; app shows the server total, no fee, no promo (be `c9de1e4`, app `ff8d8a0`)
- [x] BUG-35 + item 4: payment details only real fields or null; app loading / error / none added / details, only configured wallets (be `c9de1e4`, app `ff8d8a0`)
- [x] BUG-31: a request starts on the approval day (be `c9de1e4`); screens hide pending dates (app `ff8d8a0`)
- [x] NEW-159: not-live gym 404 `gym_not_available` / 409 `gym_not_bookable` (be `c9de1e4`, app copy `ff8d8a0`)
- [x] Item 5: add-card route confirmed gone (SEC-09)
- [ ] Item 6: iOS sandbox purchase and Restore Purchases (owner, device)
- [ ] CMS / web pending dates (BUG-31): P9

**Phase 7 Prompt P6: traveller discovery (be, app, web `fix/p6-traveller-discovery`; not pushed):**
- [x] BUG-26 backend: R-77 live rule in the snapshot, cities with a live gym only, organizations from the snapshot, subscription writes drop the cache (be `ccaf07b`)
- [x] BUG-27, BUG-28, BUG-29, NEW-145 backend: reviewCount, branch-photo fallback, display name, currency (be `ccaf07b`); top hosts review count (be `4f021af`)
- [x] BUG-26 / NEW-138, BUG-27, BUG-28, NEW-145, NEW-139 (traveller part) app (app `835d060`)
- [x] BUG-26 web registration on `GET /cities`; BUG-27 / NEW-145 web cards and plan prices (web `e05a6e0`)
- [x] BUG-30: NOT REPRODUCED in code; cause is a screenshot uploaded as a gym photo (NEW-158)
- [ ] Owner: remove the screenshot photo on branch `0d3c9766`; device and staging checks
- [ ] CMS half (BUG-29 name rule on CMS lists, NEW-158 photo check): P9

**Phase 7 Prompt P4: membership plans (be and app `fix/p4-membership-plans`; not pushed):**
- [x] BUG-05 backend: one rule, 422 `last_visible_plan` / `visible_plan_required`, branch lock (be `b163f3e`)
- [x] BUG-09 backend: `currency` on every plan payload, `mainBranchCurrency` (be `d70a984`)
- [x] BUG-05 app: switch locked on the last visible plan, plans tab and step 5 use the rule (app `2c39c23`)
- [x] BUG-09 app: price field and every plan amount in the branch currency (app `2e9286c`)
- [x] BUG-33 app: name as typed + one duration label, no invented badges / stand-in plan (app `050a625`)
- [ ] BUG-05 existing data: owner runs `phase7-open-data-checks.sql` (BUG-05, 05b)
- [ ] CMS half of P4: P9 (R-80)
- [ ] Device and staging checks (owner)

**Phase 7 Prompt P3: Google Maps, Places and location (be `fix/p3-google-places`, app `fix/p3-google-maps-places`; not pushed):**
- [x] NEW-109: Maps key out of source into build config, same key (app `dc63359`)
- [x] BUG-01 to BUG-04 backend: `/places` proxy, upsert, p024, tenant 020, ranges, `googlePlaceId` (be `fa8b134`)
- [x] BUG-01 to BUG-04 Become a Host (app `ecb82d2`)
- [x] Traveller: current location, city search, maps (app `ef4c7a1`)
- [x] Add Branch, Edit Location, invented-coordinates guard (app `e00da68`)
- [ ] CMS branch create/edit form with Places + Playwright: not done, P9 (NEW-140)
- [ ] Device and staging checks (owner); real Google not called in any test

**Prompt 5A-4: Security (gymsera_be PRs #128 to #133, gymsera_web #18, gymsera_cms #30 and #31; docs in be):**
- [x] SEC-05: `/system` routes deleted, committed secrets removed, seeders refuse production, gitleaks, key rotation script (be `accd58c`, PR #128)
- [x] SEC-18 + SEC-14: security headers and a nonce-based Report-Only CSP (web `6ae234f`, cms `6190fe7`)
- [x] SEC-04: per-route rate limits with `Retry-After` (be `25d9a54`, PR #129)
- [x] SEC-08: signature check, `sharp` re-encode, fail closed in production (be `ea29ba2`, PR #130)
- [x] SEC-17: masked member contact details, audited reveal (be `d43ba9a`, PR #131; cms `72f9c52`)
- [x] SEC-16: LIKE escaping and a SQL guard test (be `f9c226a`, PR #132)
- [x] BILL-15: Play Console price read-back, p023 (be `0722f15`, PR #133; cms `88778bb`)
- [x] Full-protocol run once after PR 7; spec §13 rows, R-35 to R-38, deploy notes, "Prompt 5A-4 close-out notes"
- [ ] SEC-15 stays open (tokens in localStorage; CSP is Report-Only). Presigned uploads, virus scan, Redis rate-limit store, Apple price check: later work
- [ ] Not measured: staging, load test of the limits, real Play API, `sharp` on Windows, the IIS / Cloudflare layer

**Prompt 5A-3: Observability (gymsera_be PRs #119 to #126, gymsera_cms PRs #28 and #29, gymsera_web PR #17, gyms_era PR #16; docs in be):**
- [x] OBS-01: JSON logs, request context, capped inbound id (be `db790e0`); clients send `X-Request-Id` (app `3324c3f`, cms `21723b1`, web `731dba5`)
- [x] OBS-06: alert helper and nightly capacity alerts (be `e4ef191`, lint fix `467e5dd`)
- [x] OBS-05: billing events per tenant and alerts (be `1e67547`, p022; cms `4d6d729`)
- [x] OBS-07: append-only audit trails, `GET /admin/audit-logs` (be `fe6aa4c`)
- [x] OBS-03: key-protected `/metrics` (be `8ce1c72`)
- [x] OBS-02 backend: Sentry behind the error-tracker seam (be `43f6e0b`, `1ec1141`); CI heap and timeout fixes (be `e8a71b3`, `181d54a`)
- [x] OBS-04: slow query runbook and in-app fallback (be `bd7cf04`); MySQL settings are an owner action
- [x] OBS-09: runbooks for six alert codes (PR11 folded into the above)
- [x] NEW-86 (be `9c6f710`); NEW-87 to NEW-94 recorded; R-32 to R-34 recorded in §14
- [ ] PR9 client Sentry (CMS, web, mobile): needs the DSN. PR12 OBS-08 client performance: needs the DSN
- [ ] Not measured: real Sentry project, real Prometheus scrape, MySQL slow log on a server, anything on staging

**Prompt 4A: Speed (gymsera_be PRs #97 to #105, gyms_era PR #8; docs in be):**
- [x] NEW-79: gym-wide ledger reads no longer 500 (be `800ecc7`, PR #97)
- [x] B1 PERF-07: tenant pool cap 200 x 3, idle-only LRU eviction, metrics, single-flight creation (be `46930d9`, PR #98)
- [x] NEW-80: expiry cron iterates ACTIVE tenants from the platform DB (be `1fb5d83`, PR #99)
- [x] B2 PERF-06 / API-04: discovery snapshot, 60 s TTL, immediate invalidation, `s-maxage=60` (be `3dbe022`, PR #100)
- [x] B3 API-06: content-based ETag, 304, `private, no-cache` (be `bd7eae4`, `4fb51e4`, PR #101)
- [x] B4 API-07 / API-08: slim `/payments` and `/subscriptions/staff` rows, parallel reads (be `374fc57`, PR #102)
- [x] B5: per-request tenant memo in `tenantContext` (be `2263a2b`, PR #103)
- [x] B6 API-03: `GET /me/bootstrap` (be `6d295bb`, PR #104)
- [x] C1 PERF-01: mobile bootstrap at launch, inbox / staff-status after the first frame (app `7f90bb6`, PR #8)
- [x] B7 API-04 / PERF-08: admin tenants list, batched first-listing check, SQL LIMIT (be `d985529`, PR #105)
- [x] Spec §13 rows with before / after numbers and the "Prompt 4A close-out notes" (this close-out); NEW-81, NEW-82 recorded
- [ ] Held back as separate prompts: API-05, PERF-03, PERF-05, PERF-09, PERF-02 / PERF-11
- [ ] Not measured: device cold start, Lighthouse, production p95, 200 RPS discovery load, 1,000-tenant pool soak

---

**Prompt 3E: screen-state and design-system pass (cms, web, gyms_era; docs in be):**
- [x] CMS foundation: design tokens (`design/design-tokens.json` → `src/styles/tokens.css`), shared `ErrorState` / `OfflineBanner` / `SkeletonList`, `SkipLink`, axe harness (UX-08, UX-10, cms `198119b`, PR #25)
- [x] CMS state sweep: a failed load shows `ErrorState` instead of an empty list or blank page (UX-08, cms `cc03e1a`, PR #26)
- [x] CMS admin tenant detail split into seven lazy tab components, 1,505 → 403 lines (UX-17, PERF-10, cms `3199089`, PR #27)
- [x] Web: tokens, shared states, skip link, axe harness, error states on data screens (UX-08, UX-10, web `f4a7afd`, PR #16)
- [x] Mobile: tokens (`AppTokens`), `ErrorStateView` / `EmptyStateView`, `ServerException.requestId`, 161 icon-button tooltips, `primary` button colour (UX-08, UX-10, app `3dab631`, PR #7)
- [x] Canonical `docs/design-tokens.json` added to this folder; spec §2.4, §3.3, §13 and §14 (R-29 to R-31) updated (this close-out)
- [ ] **UX-09 string conversion: NOT STARTED.** String infrastructure PRs, the CI hard-coded-string check and the 3A-3D screen conversion are pending (scope: R-31)
- Not done, recorded: NEW-74, NEW-75, NEW-76, NEW-77, NEW-78

---

**Prompt 3D: listing editor, signup unification, website cleanup (be, web, cms, gyms_era):**
- [x] Backend: `GET /billing/bank-instructions` from `BANK_TRANSFER_*` env (UX-15, be `5bfd0d0`, PR #93)
- [x] Web: `/onboarding` removed with 301, 14-day copy, bank instructions from the API, 422 field errors (UX-01, UX-07, UX-15, web `86ec525`, pushed straight to `main`); `/gym-owner/register` page-props build fix (PR #10)
- [x] Web: dashboard guard and thin Stripe return page (UX-02, BILL-14 respected, web `ccda9d8`, PR #11)
- [x] Web: plans step (M1 `423f63c`, PR #12), card option behind `NEXT_PUBLIC_WEB_CARD_PAYMENTS_ENABLED` (M2 `e6d69ce`, PR #13), photos step and mobile step order (`70e24ee`, PR #14), terms checkbox and dead-method removal (`5d75cb6`, PR #15)
- [x] CMS: branch listing editor at `/gym/branches/[id]/listing` (UX-21, cms `4d193ca`..`51a33c4`, PR #24); UX-20 NOT REPRODUCED (cms `ae3f093`)
- [x] Mobile: Boost replaced by a disabled "Coming soon" state (BILL-18, R-15, app `909f3cb`, PR #5)
- [x] Contract tests for `/tenants/*` signup, web and mobile shapes (M3, be `230c978`, PR #94)
- [x] Dependency work: NEW-54 (PR #90), bcrypt 6 / multer 2 / audit fix (PR #91), nodemailer 10.1.0 (PR #92)
- [x] Spec §13 rows, §3.3 parity rows, corrected UX-24 audit row; NEW-69 to NEW-73 recorded (this close-out)
- Not done, recorded: NEW-69, NEW-70, NEW-71, NEW-72, NEW-73

---

**Prompt 3C — Ledger, payouts, dashboard, reports, notifications in the CMS (gymsera_cms, branch `phase-3/prompt-3c-cms-money`):**
- [x] 1. Shared helpers: integer-minor-unit money, Idempotency-Key, server-message-first errors, tier from effective permissions, `NoAccess`, `ReauthDialog` (cms 34fd5b4)
- [x] 2. `/dashboard`: skeletons, no zeros for what did not load, revenue hidden without `dashboard.revenue.view`, error and no-access states (cms 9ef9a29)
- [x] 3. `/gym/payments`: Idempotency-Key on POST /payments (3 callers), Collected tab no longer 422, reject reason, shift, two-decimal amounts (cms ae46875)
- [x] 4. `/gym/ledger`: today / open days / week / month, cash per collector, close day, reconciliation notes, 202 notice (cms 756d7d2)
- [x] 5. Refunds (`POST /payments/:id/refund`, 200 or 202) and branch-scoped `/gym/invoices` (cms 143c3df)
- [x] 6. `/gym/payouts`: balance, requests, masked bank details, re-auth (password or Google) (cms 4c0a8a2)
- [x] 7. `/gym/reports`: real response shapes, branch report, org-wide monthly only for org-wide holders (cms 59b4329)
- [x] 8. Notifications: bell, `/notifications`, socket, mapped deep links (cms 2374126)
- [x] 9. Playwright flows, `docs/changes/PROMPT-3C.md`, spec §13 and §3.3 rows (cms 6f35745)
- [x] Vitest 3× 44 files / 320 tests, Playwright 21/21, `tsc --noEmit` clean, `npm run build` exit 0
- [x] Owner review, push, PRs (CMS PR #23 merged)
- Proposed backend issues, not fixed: NEW-58 … NEW-67 (spec §13, `cms/docs/changes/PROMPT-3C.md`)

---

**Prompt 3A — Team & Access + Approvals in the CMS (gymsera_cms, branch `phase-3/prompt-3a-team-approvals`):**
- [x] 1. `/gym/team` on the mobile `/team` endpoints: chips, 3-choice editor, preset labels, diff, revoke keeps the record, expectedVersion / 409, disabled higher roles (cms 3c28b96)
- [x] 2. `/gym/approvals` on `/approvals`: Waiting on you / Your requests, sidebar count, 202 helper and notice (cms 52f374c)
- [x] 3. `/gym/staff` redirects to `/gym/team`; legacy staff calls removed from the CMS client (cms 71f36df)
- [x] 4. Trainers page linked to the person's team record (cms b09e776)
- [x] Spec §13 (UX-12, UX-13, Prompt 3A notes), §3.3 parity rows, §8.3.3 wording, NEW-41, NEW-42
- [ ] Owner review, push, PRs (owner said: do not push)

---

**Prompt 2B — Group 1: RBAC & Access Control (RBAC-04, RBAC-05, RBAC-08, RBAC-09):**
- [x] 1. RBAC-09 — Branch deletion revokes branch-scoped `RoleAssignment`s and cleans up junctions (`be/src/services/gym.service.js:deleteBranch`) (be 43851fa)
- [x] 2. RBAC-05 — Level rule strictly enforced on invite, update, and acceptance (`accessService.canAssignRole`, `gym.service.js:assignStaff`, `team.service.js:acceptStaffInvite`) (be 4dfa4c4)
- [x] 3. RBAC-08 — Concurrency versioning on role assignments (`version` column via tenant migration 013, optimistic concurrency checks with `expectedVersion` in `team.service.js`, 409 `grants_changed`) (be 5233633)
- [x] 4. RBAC-04 — Approval execution re-checks requester existence/membership and approver grants, idempotent execution by `approvalId` (`be/src/services/approval.service.js:decide`) (be 4370db4)

---

**Prompt 2A — Reliability (API-01, API-02, REL-02, REL-03, REL-04, REL-05, BILL-07, BILL-09, AUTH-02, AUTH-03, AUTH-08):**
- [x] 1. API-01 — One response/error envelope (§4.1) with backward compatibility + shared error-copy table (§4.2) (be bfaf8fb, app 406e690, cms 3dcf23a, web 41b167c)
- [x] 2. API-02 — Timeouts + retry policy (§4.1) (dio/fetch interceptors; server timeouts 15s) (be bfaf8fb, app 406e690)
- [x] 3. REL-02 — Busy state on mutating controls (`AppButton.busy` / `isLoading` debounce timer) (app 406e690)
- [x] 4. REL-03 — Cron/sweeps safe with >1 instance (distributed lock per job, resumable & batched) (be dd52c24)
- [x] 5. REL-04 — Billing cron skips SUSPENDED/deleted tenants and never mutates tenant status (be dd52c24)
- [x] 6. REL-05 — Graceful shutdown (drain in-flight requests, flush buffers, clean exit) (be dd52c24)
- [x] 7. BILL-07 — Cross-provider double billing prevention (`POST /billing/purchase-intent`) (be 495c827)
- [x] 8. BILL-09 — Superseded row still billing visibility (`duplicateBilling` flag & banner) (be 495c827)
- [x] 9. AUTH-02 — Sessions & devices (`UserSession` model, session list/revoke, `POST /auth/logout`) (be bedc13f)
- [x] 11. AUTH-08 — Immediate permission revocation (`ver` claim checking & NEW-37 immediate token invalidation) (be bedc13f)
- [x] 12. Review Blocker 1: Upload route timeout (120s) exemption & idempotency retry protection across 408 timeouts (be dc394e4)
- [x] 13. Review Blocker 2: In-process bounded cache for `permissionVersion` & user status without Redis (30s TTL, 5000 max entries) (be 7b21589)
- [x] 14. Review Blocker 3: Log `unhandledRejection` without process termination (be 158b3ed)

---

**Prompt 1I — Account and tenant deletion (AUTH-07) + NEW-34:**
- [x] Plan approved through the question tool; decisions recorded as R-28 (df17932)
- [x] p014/p015 migrations (f2c6598), request / preflight / undo + auth guards (6f3ab27), day-30 sweep (3043e1d)
- [x] NEW-34: reject 409 during a live lease, listing INACTIVE, manual orphan-database drop (27ed2a5)
- [x] Apple Sign-In revoke behind config, p016 (0ca2b99, fix 462e561); read-only check script (3c75de1)
- [x] Clients: mobile 7705380, web privacy copy 4b83fbe, CMS statuses b0ae3f8
- [x] §13 rows (AUTH-07, NEW-34); new findings NEW-35, NEW-36, NEW-37
- [x] Backend 3× 84/84 suites 625/625 tests; Flutter 3× 29/29; CMS vitest 3× 12/12, Playwright 1/1; web vitest 3× 10/10, Playwright 1/1

---

**Prompt 1F — Remaining P0 security and provisioning (scope per R-24):**
- [x] 1. SEC-03 — Google RTDN OIDC (884713b)
- [x] 2. SEC-07 — log redaction (d50216b)
- [x] 3. RT-04 — socket room authorization (2bddcae)
- [x] 4. R-25 — remove hard-coded DB credential fallback in provisioning (d9520b8) + read-only check script
- [x] 5. SEC-09 — remove raw card fields and the fake saved card (gyms_era 4ca8277)
- [x] 6. UX-12 — plan only, §13 PLANNED (5bf2fff)
- [x] §13 rows with hashes; backend 3× 71/71 suites 439/439 tests; Flutter 3× 19/19
- Split out (not in 1F): FLOW-02 → Prompt 1G, SEC-10 → 1H, AUTH-07 → 1I

---

**Prompt 1G — Resumable tenant provisioning:**
- [x] FLOW-02 verified again (still open, 3 defects proven on 7e2b246), fixed (be d326909, cms 355b29f), §13 row
- [x] p013 migration with dry-run / conflict / re-run tests; read-only `gymsera-flow02-provisioning-check.js`
- [x] Backend 3× 77/77 suites 516/516; CMS 3× vitest 8/8, Playwright 1/1

## 3. Notes for the next agent

### NEW-435 merge of Phase 3 and Phase 4 (2026-12-19)

Merged current `origin/main` into `feat/new-435-referral`, keeping migrations 041 (services), 042 (family), and 043 (referrals) in order. Tenant migration target and baseline end at 43 with probes for all three. Combined route/model/permission/member-scope registries and payment/subscription/report paths retain all features. Regression suites: migration plus NEW-433/434/435 set 52 suites / 205 tests; suites importing conflicted modules 132 / 981. Lint: `npm run lint:src`, 0 errors and 227 warnings. A fresh private MySQL 5.7 container used port 3391 with Redis disabled; remove only `codex-new435-merge-mysql57` after the gitleaks scan. Do not touch other Docker containers. CI gitleaks passed with no findings. Merge commit `40ce0e4d` is pushed to both aliases; this prompt is complete.


### NEW-435 Agent A2 code/guard and full-suite follow-up (2026-12-17)

Backend worktree: `/private/tmp/gymera-new435`, branch `feat/new-435-referral`, based on `origin/main` `2e176b2`. Fix commit `661a525` is pushed to both `feat/new-435-referral` and `feature/new-435-referral`; it includes `d3ef261` and the run #752 corrections. Focused MySQL 5.7 validation passed 7 suites / 100 tests; source lint passed. Final serial feature results on a fresh MySQL 5.7 container: shard 1 160/161 suites, 1,516/1,517 tests; its only failure was `tenant-provisioning-migrations.test.js` expecting 43 recorded versions and finding 41. Shard 2 159/161 suites, 1,461/1,463 tests; its only failures were `tenant-migration-runner.test.js` and `tenant-migration-dry-run-safety.test.js`, also expecting 43 and finding 41. Shard 3 159/160 suites, 2,071/2,072 tests; its only failure was `new-127-fresh-approval-invariant.test.js`, same expected version gap. The local migration 043 test passed. The clean `origin/main` full rerun passed shards 1 (160 suites / 1,514 tests) and 2 (160 / 1,455); shard 3 failed only `zkteco-p4-push-load.test.js` under parallel execution (9.26 s against <5 s). Backend CI #759 (`661a525`) completed failed: lint passed, all three test shards exited 1; GitHub's public run page does not expose job logs here. Secret scan #582 passed. No merge, deploy, or shared-database migration occurred. R-146 remains email-only invitations, no phone OTP/SMS; mobile-number referral is reception-only through `referrals.attach` with a 10+ character reason and audit.

Next: after migrations 041/042 are present on the feature branch, rerun Backend CI and confirm green. No merge, deployment, or shared-database migration was performed by this task.
**NEW-434 active continuation (2026-12-18):** Worktree `/private/tmp/gymsera-new434`, branch `feat/new-434-family`; both aliases are pushed through `cb72afc`. Contract is `60410b7`; implementation includes FAMILY plan metadata, payer draft reads, for-sale family listing, staff initial family quote, member invite/consent slot handling and relationship validation. Focused tests passed: prior read batch 5 / 24, sales batch 4 / 15, staff quote/invitation/pricing/route batch 5 / 24. The new-303 allow-list test passed 6/6 on the private MySQL 5.7 container at 3381, which was removed. Primary checkout now mirrors individual subscription/payment/invoice/QR fields, includes BANK_TRANSFER instructions, and omits `paymentRequired`. Atomic integration passed 1/1 on private MySQL 5.7 port 3381, then the container was removed; the test exposed and fixed MySQL JSON key-order comparison. Next: staff direct/request checkout, group rejection/expiry/refund, QR/check-in, add/remove/replace, renew/freeze/cancel and report routes. Never use production DB or modify device code; Phase 3 and Phase 5 agents own their branches/migrations.


### NEW-432 Phase 2 audience / final CI continuation (2026-12-16)

Server work is on `/tmp/gymera-new432`, branch `feat/new-432-pricing-options`, clean after `c5f655d`; both remote aliases point there. Plan audience migration 040 is additive and defaults/backfills EVERYONE; staff gender source is the NEW-426 `MemberSubscription.gymGender`, not `MemberProfile`. Report aggregate route is `GET /reports/membership-revenue`. Staff lifecycle quote paths: `POST /host/subscriptions/:id/renew-quote`, `/change-plan-quote`, `/upgrade-quote`; staff enrolment quote: `POST /host/subscriptions/quote`. Full request/response contracts and verification matrix are in `docs/changes/NEW-432.md` §10. Private MySQL 5.7 container was removed. No Phase 3/4 or device code touched. Current CI: Backend `49777078848`, secret scan `49777078751`; contract docs commit `44324f8`, CI `49774540482`; all were running when last checked. Continue polling, compare any failing suite with clean origin/main, then update §10 and handoff.

### NEW-429 Phase 1 (2026-12-15)

Backend branch `feat/new-429-traveller-lifecycle` in `../gymsera_be_new429`, based on `origin/main` `292ac5d`. Phase 1 has tenant migration 038; contract at `docs/changes/NEW-429.md`; queue date-name fix is `7aea701`, pushed to both aliases. Affected suites (`new-250-staff-subscription-cancel-freeze`, `new-427-restricted-staff-crawl`, and `sec-16-sql-guard`) passed 52/52 on private MySQL 5.7. Owner directed that full local shard reruns stop; hosted CI is authoritative. No merge or deploy. Device sync was not changed.


### NEW-427 last routes — active continuation (2026-12-14)

Work only in `/Users/powertech/Developer/Apps/InovettaTech/SaaS/gymsera_be_scope_last_routes`; the original backend checkout has owner `.vscode/` changes and must remain untouched. Main at branch creation was merge `9221df5` (PR #272). Node v20.17.0 is available through `source ~/.nvm/nvm.sh && nvm use 20.17.0`; `node_modules` is absent and Docker is unavailable. Disk had 1.9 GB free at start, so do not install dependencies or pull images locally. CI is the runtime proof. The first failing-first tests seed members whose gender changed after creation and older NULL-gender subscriptions; run each later route as FEMALE_ONLY and MALE_ONLY.

Current pushed test commits: `cdde67b` (attendance list/today/range/report, hidden history and manual check-in) and `091a4e8` (out-of-scope check-out must 404 without mutation). Both aliases exist. Current uncommitted implementation changes the shared selector/assertion and attendance routes; run `node --check` and `git diff --check` before committing. Do not begin NEW-424 until this branch's CI is green.

### M1 triage of the 57 failures (2026-11-25, before fixes)

Source: `/tmp/gymsera-m1-flow-affected.log`, 29 files / 304 tests: 18 files and 57 tests failed. A = contract-obsolete test setup/expectation; B = proven code regression; C = unclear. **Observed-failure classification: A 57, B 0, C 0.** A rows must retain their original guard intent using the current contract; reclassify to B if a valid request exposes a server defect. No test may be deleted or weakened to get green. `J14` in the owner task is documented as §4 row 46 and §12 J10–J13 in the checked-in API contract.

| # | Failing file and test | Group | Observed cause and contract basis |
|---:|---|:---:|---|
| 1 | `regression/new-265-area-writes.test.js` — A4: Become a Host (tenant and draft first branch) › gym-profile: firstBranchDraft.areaRequestId → main_branch link; a save without area keys keeps it; areaId: null clears it (R-109, F1) | A | J10/J12: flat draft and partial saves replaced by complete firstBranch; retain area-link behavior in new flow. |
| 2 | `regression/new-265-area-writes.test.js` — A4: Become a Host (tenant and draft first branch) › gym-profile: a real area replaces a link; a request of another city than the branch → 422 | A | J10/J12: flat draft and partial saves replaced; retain area replacement and wrong-city guard. |
| 3 | `regression/new-265-area-writes.test.js` — A4: Become a Host (tenant and draft first branch) › GET /tenants/me: pendingArea for the tenant and firstBranchDraft.pendingArea for the draft first branch | A | J10/J12: old draft setup never persisted; use complete firstBranch before reading pendingArea. |
| 4 | `regression/new-265-area-writes.test.js` — A4: "Choose your area again" (rejected marker, GET /host/status) › a rejected draft first branch area: target main_branch | A | J10/J12, J5: old draft setup fails; preserve rejected area in HostStatus.area. |
| 5 | `regression/new-265-area-writes.test.js` — A4: host listing and branch routes › POST /host/businesses with areaRequestId writes two links (listing and its first branch) and the listing marker (R-109, F5) | A | H2/J10: Add Business requires nested firstBranch; branch is held before approval. |
| 6 | `regression/r-113-hours.test.js` — H4: the writes that take a weekly schedule › POST /host/businesses (another organisation) gives its first branch the week | A | H2/J10: flat schedule body replaced by firstBranch.hours; branch is held. |
| 7 | `regression/r-113-hours.test.js` — H4: Become a Host keeps the week and approval copies it › gym-profile checks firstBranchDraft.hoursJson and stores it with its summary pair | A | J10/H2: firstBusiness now takes firstBranch.hours; preserve hours_invalid after valid shape. |
| 8 | `regression/p3-google-places.test.js` — P3: branch coordinates are in range and keep the Google place id › onboarding refuses an out-of-range main-branch coordinate | A | J10: coordinate is firstBranch.latitude, not firstBranchDraft.latitude. |
| 9 | `regression/new-259-area-city-restriction.test.js` — NEW-259: every write that takes an areaId checks it belongs to the city › POST /tenants/:id/first-business: the main branch area must be in the main branch city | A | J10: areaId belongs in complete firstBranch; preserve area_not_listed guard. |
| 10 | `regression/new-259-area-city-restriction.test.js` — NEW-259: every write that takes an areaId checks it belongs to the city › POST /host/businesses (new organization) | A | H2/J10: Add Business areaId belongs in firstBranch; preserve area_not_listed guard. |
| 11 | `regression/ux-24-tenant-signup-contract.test.js` — UX-24: /tenants/* signup contract (web and mobile shapes) › M1: web shape (gym-profile without plans) cannot finalize › finalize BANK_TRANSFER is refused with 400 when no membership plan was sent | A | §4 row 46, J10/J12: no planless partial firstBusiness save; submit complete FirstBranch. |
| 12 | `regression/ux-24-tenant-signup-contract.test.js` — UX-24: /tenants/* signup contract (web and mobile shapes) › web shape with plans (target for the web wizard) › register -> gym-profile(plans) -> select-package -> finalize BANK_TRANSFER submits for review | A | §4 row 46, J10/J12: old web profile body replaced by complete FirstBranch. |
| 13 | `regression/ux-24-tenant-signup-contract.test.js` — UX-24: /tenants/* signup contract (web and mobile shapes) › web shape with plans (target for the web wizard) › register -> gym-profile(plans) -> select-package -> finalize PAY_LATER submits for review | A | §4 row 46, J10/J12: old web profile body replaced by complete FirstBranch. |
| 14 | `regression/ux-24-tenant-signup-contract.test.js` — UX-24: /tenants/* signup contract (web and mobile shapes) › mobile shape › three gym-profile saves, then finalize IN_APP_PURCHASE with no select-package | A | §4 row 46, J10/J12: three partial profile saves have no server contract. |
| 15 | `regression/ux-24-tenant-signup-contract.test.js` — UX-24: /tenants/* signup contract (web and mobile shapes) › mobile shape › the first-business body replaces the staged images and keeps plans (images come through POST /host/staging-images, J12) | A | §4 row 46, J10/J13: images are firstBranch.imagesJson; old flat body rejected. |
| 16 | `regression/ux-24-tenant-signup-contract.test.js` — UX-24: /tenants/* signup contract (web and mobile shapes) › request validation both clients rely on › another host cannot write to someone else's tenant (404) | A | §4 row 46, J10: old body fails validation before ownership check; use valid body to keep 404 guard. |
| 17 | `regression/r-112-brand-name.test.js` — R-112: brand name › C3: gym-profile saves the brand (cleaned) and the gym name; GET /tenants/me returns both | A | §4 row 46, J10: brand test sends obsolete flat firstBusiness body. |
| 18 | `regression/r-112-brand-name.test.js` — R-112: brand name › C1: real brands pass: Gold's Gym | A | §4 row 46, J10: brand test sends obsolete firstBusiness body; preserve brand validation with valid FirstBranch. |
| 19 | `regression/r-112-brand-name.test.js` — R-112: brand name › C1: real brands pass: F45 Training | A | §4 row 46, J10: brand test sends obsolete firstBusiness body; preserve brand validation with valid FirstBranch. |
| 20 | `regression/r-112-brand-name.test.js` — R-112: brand name › C1: real brands pass: 24/7 Fitness | A | §4 row 46, J10: brand test sends obsolete firstBusiness body; preserve brand validation with valid FirstBranch. |
| 21 | `regression/r-112-brand-name.test.js` — R-112: brand name › C1: real brands pass: Fit+ Club | A | §4 row 46, J10: brand test sends obsolete firstBusiness body; preserve brand validation with valid FirstBranch. |
| 22 | `regression/r-112-brand-name.test.js` — R-112: brand name › C1: real brands pass: Zorba & Sons | A | §4 row 46, J10: brand test sends obsolete firstBusiness body; preserve brand validation with valid FirstBranch. |
| 23 | `regression/r-112-brand-name.test.js` — R-112: brand name › C1 / C3: gym-profile refuses ab → brand_name_invalid, nothing saved | A | §4 row 46, J10: brand error is masked by obsolete firstBusiness body; keep error assertion after valid body. |
| 24 | `regression/r-112-brand-name.test.js` — R-112: brand name › C1 / C3: gym-profile refuses xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx → brand_name_invalid, nothing saved | A | §4 row 46, J10: brand test sends obsolete firstBusiness body; preserve brand validation with valid FirstBranch. |
| 25 | `regression/r-112-brand-name.test.js` — R-112: brand name › C1 / C3: gym-profile refuses 123 → brand_name_invalid, nothing saved | A | §4 row 46, J10: brand test sends obsolete firstBusiness body; preserve brand validation with valid FirstBranch. |
| 26 | `regression/r-112-brand-name.test.js` — R-112: brand name › C1 / C3: gym-profile refuses Visit www.mygym.com → brand_name_invalid, nothing saved | A | §4 row 46, J10: brand test sends obsolete firstBusiness body; preserve brand validation with valid FirstBranch. |
| 27 | `regression/r-112-brand-name.test.js` — R-112: brand name › C1 / C3: gym-profile refuses Call 03001234567 → brand_name_invalid, nothing saved | A | §4 row 46, J10: brand test sends obsolete firstBusiness body; preserve brand validation with valid FirstBranch. |
| 28 | `regression/r-112-brand-name.test.js` — R-112: brand name › C1 / C3: gym-profile refuses <script>alert(1)</script> → brand_name_invalid, nothing saved | A | §4 row 46, J10: brand test sends obsolete firstBusiness body; preserve brand validation with valid FirstBranch. |
| 29 | `regression/r-112-brand-name.test.js` — R-112: brand name › C1 / C3: gym-profile refuses Fuck Fitness → brand_name_blocked, nothing saved | A | §4 row 46, J10: brand test sends obsolete firstBusiness body; preserve brand validation with valid FirstBranch. |
| 30 | `regression/r-112-brand-name.test.js` — R-112: brand name › C3: without organizationName gym-profile behaves as before (old apps) | A | J10/J12: no old-build partial firstBusiness compatibility; assert current contract behavior. |
| 31 | `regression/r-112-brand-name.test.js` — R-112: brand name › C3: the draft first branch name follows the gym name, unless the host typed another one | A | J10/H2: branchName is explicit and required; old implicit name-follow behavior has no contract. |
| 32 | `regression/r-112-brand-name.test.js` — R-112: brand name › C5: GET /host/status returns organizationName (null while empty) | A | §4 row 46, J10/J5: brand setup uses obsolete body, so HostStatus.area/name are not populated. |
| 33 | `regression/flow-04-reapply-after-rejection.test.js` — FLOW-04: re-apply after rejection › the host can edit the profile, then submit again: PENDING_REVIEW | A | §4 row 46, J10/J12: reapply setup sends obsolete flat/partial firstBusiness body. |
| 34 | `regression/flow-05-listings-after-create.test.js` — FLOW-05: a created organization is in the next GET /host/businesses › create → list (same token, no restart) shows the new PENDING organization | A | H2/J10: Add Business requires firstBranch and answers { business, branch:null, heldFirstBranch:true }. |
| 35 | `regression/flow-05-listings-after-create.test.js` — FLOW-05: a created organization is in the next GET /host/businesses › REPRODUCED only with a tenant-less host token: create succeeds, the list stays empty | A | H2/J10: tenant-less create uses obsolete body; keep listing visibility assertion with valid body. |
| 36 | `regression/flow-05-listings-after-create.test.js` — FLOW-05: a created organization is in the next GET /host/businesses › DEBUG_FLOW05 logs counts by status only (no ids, no names) | A | H2/J10: DEBUG_FLOW05 setup uses obsolete Add Business body; keep log redaction guard. |
| 37 | `regression/p9-new-140-admin-branch-place.test.js` — NEW-140: admin branch create / edit keep the Google place › New Organization (POST /host/businesses) keeps the first branch's googlePlaceId | A | H2/J10: googlePlaceId moved into firstBranch; branch built after approval. |
| 38 | `regression/new-147-show-to-travellers-on-create.test.js` — NEW-147: "Show to Travellers" is kept when a branch is built › New Organization: a hidden plan stays hidden, a visible one stays visible | A | H2/J10: plans moved into firstBranch.packages; branch built after approval. |
| 39 | `regression/new-147-show-to-travellers-on-create.test.js` — NEW-147: "Show to Travellers" is kept when a branch is built › New Organization: no isPublic sent = visible (what provisioning does) | A | H2/J10: plans moved into firstBranch.packages; branch built after approval. |
| 40 | `regression/new-147-show-to-travellers-on-create.test.js` — NEW-147: "Show to Travellers" is kept when a branch is built › New Organization: every plan hidden = 422 visible_plan_required, nothing created | A | H2/J10: hidden-plan guard must be exercised with valid nested firstBranch. |
| 41 | `regression/new-296-hours-message.test.js` — NEW-296: Become a Host step 3 (POST /tenants/:id/first-business, the old pair) › 18:00-14:00 is refused with the new sentence; 06:00-00:00 (12 AM closing) is stored | A | §4 row 46, J10: old flat hours pair is now inside firstBranch; preserve hours_invalid. |
| 42 | `integration/new-308-one-id-per-business.test.js` — NEW-308: the business id is the listing id › POST /host/businesses builds the business with the listing id, and its branch under it | A | H2/J10: Add Business holds firstBranch; assert matching business id after approval. |
| 43 | `regression/new-297-create-listing-pair.test.js` — NEW-297: POST /host/businesses keeps the old pair › 06:00-00:00 (12 AM closing) is stored on the first branch as the pair and a uniform week | A | H2/J10: old pair moved into firstBranch; branch exists after approval. |
| 44 | `regression/new-297-create-listing-pair.test.js` — NEW-297: POST /host/businesses keeps the old pair › a refused pair is 422 hours_invalid before anything is created | A | H2/J10: invalid pair must be submitted inside valid firstBranch to reach hours_invalid. |
| 45 | `regression/new-297-create-listing-pair.test.js` — NEW-297: POST /host/businesses keeps the old pair › the week and the pair together are refused (as on every other route) | A | H2/J10: week and pair now belong in firstBranch; preserve conflict guard. |
| 46 | `regression/new-297-create-listing-pair.test.js` — NEW-297: POST /host/businesses keeps the old pair › the week alone still works (R-113 H4), and no hours at all leaves the branch without hours | A | H2/J10: week moved into firstBranch; no-hours default is §11 H2. |
| 47 | `regression/p8-new-168-organization-needs-branch.test.js` — NEW-168: no organization without a branch › branchSource 'none': 422 organization_needs_branch and no organization is created | A | H2/J10/J12: branchSource:none removed; a complete firstBranch is required. |
| 48 | `regression/cap-08-capacity-concurrency.test.js` — CAP-08: Branch Capacity Concurrency Controls › Parallel new-organization creation competing for one donor slot: exactly one succeeds | A | H2/J10, G5: parallel Add Business bodies are obsolete; retain one-slot winner invariant with held branches. |
| 49 | `regression/new-282-create-idempotency.test.js` — NEW-282: brand and branch creates are idempotent › POST /host/businesses › a retry with the same key answers the first result and creates nothing more | A | H2/J10: idempotent Add Business requires nested firstBranch; preserve retry assertion. |
| 50 | `regression/new-282-create-idempotency.test.js` — NEW-282: brand and branch creates are idempotent › POST /host/businesses › the same key with a different body is refused (422 idempotency_key_reuse) | A | H2/J10: idempotency key reuse requires two valid nested bodies. |
| 51 | `regression/new-282-create-idempotency.test.js` — NEW-282: brand and branch creates are idempotent › POST /host/businesses › without the header (old builds) every request still creates, as before | A | H2/J10: no-header create uses obsolete body; preserve create semantics with current shape. |
| 52 | `regression/p5-bug-22-edit-organization.test.js` — BUG-22 L8: Edit Organization reads and writes only that organization › GET /host/businesses/:id answers that organization and its own gym details | A | H2/J10: BUG-22 setup creates businesses with obsolete Add Business body. |
| 53 | `regression/p5-bug-22-edit-organization.test.js` — BUG-22 L8: Edit Organization reads and writes only that organization › PUT /host/businesses/:id changes that organization and its gym, never the other one | A | H2/J10: BUG-22 setup creates businesses with obsolete Add Business body; retain cross-business isolation checks. |
| 54 | `regression/p5-bug-22-edit-organization.test.js` — BUG-22 L8: Edit Organization reads and writes only that organization › PUT /host/businesses/:id validates the new fields (bad website / year: 422) | A | H2/J10: BUG-22 setup creates businesses with obsolete Add Business body; retain cross-business isolation checks. |
| 55 | `regression/p5-bug-22-edit-organization.test.js` — BUG-22 L8: Edit Organization reads and writes only that organization › PATCH /organizations/me/businesses/{businessId}/profile renames only its own organization (the first one), not every one of the tenant | A | H2/J10: BUG-22 setup creates businesses with obsolete Add Business body; retain cross-business isolation checks. |
| 56 | `regression/p5-bug-22-edit-organization.test.js` — BUG-22 L8: Edit Organization reads and writes only that organization › personas: only the owner reads or edits; another tenant's owner gets 404 | A | H2/J10: BUG-22 setup creates businesses with obsolete Add Business body; retain cross-business isolation checks. |
| 57 | `regression/cap-03-branch-lifecycle-source-scan.test.js` — CAP-03: Branch Lifecycle and Source Scan Guard › Lifecycle Enforcement: createAdminTenantBranch and createListing › createListing with branchSource: new consumes capacity or donor slots via createBranch | A | H2/J10, G5: source scan assumes immediate createBranch; contract holds branch and reserves capacity. |

**Release notes:** `0f01ebe` fixes a production-relevant discovery defect: an unordered branch lookup could select another branch when resolving a business’s plan currency and omit the requested branch’s plan. Include this fix in the API release notes; the BUG-09 focused file passed 20/20 runs and the clean full suite passed 385/385 files, 3931/3931 tests on `43e5b76`.

**M1b triage annex (new failures after contract-valid setup):** B1 — `p9-new-140-admin-branch-place` invalid `googlePlaceId` received 201 because `src/validators/first-branch.validator.js` did not reuse the existing branch Google Place ID rule; the rule is now shared and that file passes 8/8. B2 — `r-113-hours` invalid schedule received generic `validation_error` because express-validator swallowed the existing `hours_invalid` code; hours validation now occurs in the controller/service path, and that file passes 24/24. B3 — `new-297-create-listing-pair` found no H2 default hours on a held branch; approval now applies 06:00–22:00. The original 57 observed failures remain A=57, B=0, C=0; these three are additional B cases exposed during repair. The first-business route now rejects removed top-level fields per J10/J12; `ux-24-tenant-signup-contract` and the new M1b regression file pass 16/16. Broad affected run passed 19/19 files, 189/189 tests.

**First M1b full-suite triage:** A beyond the original 57: RBAC-09 expected removed flat `staff-status.branches` (G11); two SEC-06 fixture rows still described old flat J10/H2 bodies and stage 2 unknown-field logging. Their tests and fixtures now assert the contract. B documentation inventory: NEW-206 detected `TEST_LOCAL_UPLOAD_DIR` in the test-only upload fallback but absent from `.env.example`; it is now listed there. First full run on `c890a22`: 383/387 files, 3936/3940 tests, 2526 s; these four focused files pass 4/4, 105/105 after corrections. No test was removed or skipped.

**Second M1b full-suite attempt:** on amended `916aba6`, the affected set passed 24/24 files, 299/299 tests. The full run ended 350/387 files, 3765/3940 tests after the local MySQL container was OOM-killed (`ExitCode 137`, `OOMKilled=true`); late failures are `ECONNREFUSED` and cannot be treated as code failures or green. The container has been restarted and tuned after readiness. No code change was made for this environment failure; rerun the full suite before pushing.

**Final M1 gate:** after a fresh MySQL start and `tools/mysql-tune.sh`, the full suite on M1b code passed 387/387 files and 3940/3940 tests in 2595 seconds. The only subsequent edit is this documentation checkpoint. M1a and M1b remain separate commits. The original 57-case triage table stays A=57, B=0, C=0; subsequent newly exposed issues are recorded in the annex above.

**M1b code defects exposed by contract-valid tests (three lines each):**

1. File: `src/validators/first-branch.validator.js:26-28` (new FirstBranch validator).
   Wrong: it accepted malformed `googlePlaceId` values that the established branch validator rejects.
   Fixed: `41db4a0`; **production data impact:** yes, invalid Place IDs could be stored with a submitted branch.
2. File: `src/validators/first-branch.validator.js` (hours validation, moved to `src/controllers/host.controller.js`/`src/services/tenant.service.js`).
   Wrong: express-validator converted `hours_invalid` into generic `validation_error`, losing the established error code; invalid hours were still rejected.
   Fixed: `41db4a0`; **production data impact:** no invalid hours were saved, but clients could display the wrong error.
3. File: `src/services/admin.service.js:375-384` (`buildHeldFirstBranch`).
   Wrong: approval created an omitted-hours first branch with NULL hours instead of H2's daily 06:00–22:00 default.
   Fixed: `41db4a0`; **production data impact:** yes, approved branch rows could persist missing hours.
### Work in progress that is NOT committed — session 168, NEW-303 M1

The named feature worktree was clean at the start of session 168. That M1 WIP was stashed as `m1-wip` while the baseline was repaired. BUG-09/F2 was fixed in `0f01ebe`; the unrelated ZK-P2 month-boundary test was corrected in `43e5b76`. The full suite then passed at `43e5b76` (385/385 files, 3931/3931 tests). The WIP is now restored for review and completion; it has not passed all affected tests or a milestone full suite. Do not push it as a milestone yet. The stash remains as a safety copy because this handoff merge conflicted. First M1 focused run: 9/11 files, 73/76 tests passed; the NEW-266 test was written for the removed flat/partial draft API, and the new temp-directory staging test compared transformed PNG bytes to source bytes. After updating those contract cases and checking decoded image content, both files passed 9/9. A broader 29-file first-business/Add Business run passed 11 files and 247 tests, failed 18 files and 57 tests. Failure set is in `/tmp/gymsera-m1-flow-affected.log`; inspect each before changing it. CAP-03 source-scan expects `createBranch` during Add Business submission, which now holds the first branch until approval; preserve the guard intent while updating it. This expansion triggers the AGENTS.md stop-and-report rule.

Purpose of the changed files: `tools/mysql-tune.sh` records the required local MySQL settings; `storage.service.js` and `new-309-staging-images.test.js` direct the test's fallback files into a temporary directory. The host, tenant, admin, model, migration, route and validator files begin the nested FirstBranch / held-branch flow; this path is incomplete and unverified. The quota, capacity, deletion, billing, export, discovery, staff and notification files begin A1-A3 response shape changes; the listed test files update old response-key expectations. The scripts and cron consume renamed capacity audit fields. The handoff file records this state.

Changed files (all are this session's WIP; the `public/uploads/users/` folder in the suite worktree was already present and is untouched):

- `scripts/diagnose-tenant-capacity.js`
- `scripts/staging/lib/checks.js`
- `src/controllers/expenses.controller.js`
- `src/controllers/gyms.controller.js`
- `src/controllers/host.controller.js`
- `src/controllers/me.controller.js`
- `src/database/platform-migrations.js`
- `src/jobs/subscription-expiry.cron.js`
- `src/models/platform/GymListing.model.js`
- `src/routes/host.routes.js`
- `src/routes/staff-actions.routes.js`
- `src/routes/staff-invites.routes.js`
- `src/services/admin.service.js`
- `src/services/billing-event.service.js`
- `src/services/data-export.service.js`
- `src/services/discovery.service.js`
- `src/services/gym.service.js`
- `src/services/plan-payment.service.js`
- `src/services/storage.service.js`
- `src/services/subscription-quota.service.js`
- `src/services/subscription.service.js`
- `src/services/tenant.service.js`
- `src/validators/tenants.validator.js`
- `tests/integration/new-309-staging-images.test.js`
- `tests/regression/new-266-onboarding-amenities.test.js`
- `tests/regression/cap-02-capacity-outbox.test.js`
- `tests/regression/cap-06-restore-auto-deactivated-org.test.js`
- `tests/regression/cap-07-organization-never-empty.test.js`
- `tests/regression/obs-05-billing-events-admin.test.js`
- `tests/regression/p10-capacity-ledger-audit.test.js`
- `tests/regression/p5b-03-branch-delete-block.test.js`
- `tests/regression/p5b-07-store-plan-notice.test.js`
- `tests/regression/p9b-admin-plan-currency-review-names.test.js`
- `tests/regression/staging-script.test.js`
- `src/validators/first-branch.validator.js`
- `tools/mysql-tune.sh`


**Sandbox plans on production (2026-11-19, read-only analysis, owner decision pending).** Facts at `origin/main` `5c9eb4d`:
(a) A SANDBOX Apple or Google row is verified and **entitles** like a real one (`apple-billing.service.js#syncSubscriptionFromTransaction` stores `environment`; `subscription-quota.service.js` `ENTITLING_STATUSES` ignores it): host area, branches and approval all work. R-87 (`discovery.service.js:72-83`): it **never makes the gym live for travellers** unless `SANDBOX_PURCHASES_GO_LIVE=true` (staging only). So a real gym on a sandbox plan is approved but invisible.
(b) When it lapses, Apple sends EXPIRED (if the sandbox notification URL is set), or the 01:00 daily job finds it: `reconcileStoreSubscriptions` re-fetches store rows (EXPIRED ones for 7 more days), and the date pass marks `ACTIVE` rows with `endDate < today` EXPIRED (`subscription-expiry.cron.js:225-257`). The tenant stays ACTIVE (REL-04). With no entitling plan, every active branch is over quota: 7 days of grace from `entitlementEndedAt` (`OVERQUOTA_GRACE_DAYS`), then branches lock; members can still check in for 7 more days (`MEMBER_CHECKIN_GRACE_DAYS`). It unlocks automatically when a plan entitles again (R-82).
(c) Bank transfer (R-95) while the store row exists: refused with 409 `store_plan_active` while it entitles **and** auto-renews (`plan-payment.service.js#storeBlock`, also checked at approval). Allowed as soon as auto-renew is off (cancelled in the store) or the row has ended. On approval, the MANUAL PAID row supersedes it: a store row with auto-renew off is closed `CANCELLED` "no action needed" (`subscription-migration.service.js` `newPlatform === 'MANUAL' && autoRenew === false`). The period starts at the end of a running store plan (store rows count as paid in `periodFor`), which for a sandbox row is today or tomorrow.
**Proposal (not decided):** keep accepting sandbox transactions on production (App Review requires it), but a SANDBOX row never stands in the way of a real plan: `storeBlock` and approval ignore SANDBOX rows; a real plan closes a SANDBOX row `CANCELLED` "test purchase replaced, no action needed" (never `PENDING_CANCEL`); `periodFor` never extends from a SANDBOX row; and the CMS shows "Test purchase (Sandbox)" on such rows. Record the answer in spec §14 before building it.

<!-- Things you learned that are not obvious from the code or §13: commands that work, test DB setup quirks,
     files that look relevant but aren't, dead ends already tried. Append; delete only when no longer true. -->

- **Exact commands to run each test suite:**
  - `gymsera_be`:
    - Command: `npm test`
    - Cwd: `/Users/powertech/Developer/Apps/InovettaTech/SaaS/gymsera_be`
    - Runs isolated test DBs (`gymsera_test_platform`, `gymsera_test_tenant_1`, `gymsera_test_tenant_2`) on local MySQL 5.7 (port 3308 locally via `gymsera-test-mysql57` docker container, 3306 in CI). Never touches live or staging DBs (R-19).
    - Status (2026-09-27, after Prompt 1A): 19 suites, 88 tests PASS (see the intermittent-failure note below).
  - `gyms_era` (Flutter):
    - Command: `flutter test test/regression/`
    - Cwd: `/Users/powertech/Developer/Apps/InovettaTech/SaaS/GymsEraApp/gyms_era`
    - Status: 4 suites PASS (5 tests total: §9.2, §9.3, §9.5, §9.8).
    - Note on `flutter test`: runs all tests; all 5 regression tests pass, but `test/widget_test.dart` ("Counter increments smoke test") fails because it is the unused Flutter default template counter test.
  - `gymsera_cms`:
    - Unit/Component: `npm test` (runs Vitest jsdom tests in `tests/`) -> PASS (2/2)
    - E2E: `npx playwright test` (runs against local port 3001) -> PASS (1/1)
  - `gymsera_web`:
    - Unit/Component: `npm test` (runs Vitest jsdom tests in `tests/`) -> PASS (2/2)
    - E2E: `npx playwright test` (runs against local port 3002) -> PASS (1/1)
- Local MySQL port is 3308 for MySQL 5.7 container (`gymsera-test-mysql57`), fallback 3306.
- Test safety guard: `tests/harness/test-db.js` exports `assertTestEnvironmentSafety` which enforces `NODE_ENV === 'test'`, DB hosts within `{localhost, 127.0.0.1, ::1, mysql}`, and DB names starting with `gymsera_test_`.
- Tenant migrations: `src/database/tenant-migration-runner.js` manages versioned tenant DB migrations (target version 7). To preview across all active tenants, use `node src/scripts/run-tenant-migrations.js --dry-run`. To apply, use `node src/scripts/run-tenant-migrations.js`.

---

- **Prompt 1A additions (2026-09-27):**
  - Platform DB migrations: `src/database/platform-migrations.js` (reuses `runTenantMigrations` with a migration
    list). CLI `node src/scripts/run-platform-migrations.js [--dry-run]`; it only `authenticate()`s, because
    `platform.js#connect` runs boot-time ALTERs. Proof: `tests/integration/platform-migration-runner.test.js`.
  - Every store/webhook change goes through ONE function: `subscription-migration.service.js#applyVerifiedSubscription`.
    Entry points: `syncFromApple` / `syncFromGoogle` / `syncFromStripe` (used by `/billing/*/sync`, the inbox
    processor `billing-event.service.js`, and the daily cron).
  - Provider calls live in `appleApi` / `playApi` / `stripeApi` objects; tests fake them with
    `tests/harness/billing-fakes.js`. The test harness blanks all provider credentials (`test-db.js`) — before that,
    one test run sent a real acknowledge call to Google Play with a fake token (rejected, no effect).
  - Backend suite now 19 suites / 88 tests. Flutter `flutter test`: 9 tests, all pass (the old counter-template
    failure is gone). Web: vitest 6, Playwright 1.
  - **Intermittent backend failure — NOT diagnosed, next agent should look first**: in 3 of ~14 full `npm test`
    runs one test failed that passes alone: `harness.test.js`; the BILL-14 "another tenant's session" check (got
    400); and the BILL-06 RTDN-acknowledge test (ack not called — the inbox event most likely ended FAILED; print
    its `lastError` to see why). Always the full run, never the file alone. Suspect cross-file leakage of background
    work (the provisioning test's emails/notifications, open pools) or a lock race — could be a real bug in the
    1A code, so treat it as open.
  - Existing tests reach real services: the tenant-provisioning test sends a real e-mail
    (`[Email] Successfully sent email to host-prov@gymsera.test`), and a mobile regression test issues a real
    `GET https://apistaging.gymsera.com/api/v1/tenants/me`. Not touched in 1A; worth fixing under R-19.
  - ESLint: test files fail lint repo-wide (no Jest env in the config); pre-existing. Changed `src/` files add no
    new lint errors.

- **Prompt 1B additions (2026-09-28):**
  - Entitling set: `subscription-quota.service.js#ENTITLING_STATUSES = ['ACTIVE','GRACE']`. The one-ACTIVE-row
    invariant now means one *entitling* row. `ENDED_STATUSES` (REVOKED, ON_HOLD, PAUSED) reconcile capacity when a
    row leaves the entitling set; `NO_FALLBACK_STATUSES` (+ EXPIRED) never fall back to the legacy package.
  - `applyVerifiedSubscription` now also handles: provider charge (`chargedAmount`/`chargedCurrency`), the provider's
    upcoming plan (`upcomingChange` → `pendingChange`), first-seen non-entitling rows (recorded, not activated), and
    MANUAL rows (pay-later, keyed `pay-later:<tenantId>`).
  - Migration tests for p004+ live in `tests/integration/platform-migrations-1b.test.js` (scratch DB
    `gymsera_test_platform_mig_1b`, shaped like production after 1A). Add each new migration there: dry-run, conflict,
    apply + re-run.
  - `subscription-expiry.cron.js` computes "today" as local midnight printed in UTC, so east of UTC (Pakistan) a plan
    expires one day late. Pre-existing; not changed. The pay-later tests advance the clock 16 days because of it.
  - **Intermittent full-suite failure — cause proven and fixed (TEST-FLAKE-1B, be e9feaf7, §13):** supertest ran the
    bare app on a random port on every address but called 127.0.0.1; on macOS that port can belong to another program
    bound to 127.0.0.1 only. Tests now call `tests/harness/test-server.js#startTestServer` (listening on 127.0.0.1);
    `tests/harness/loopback-listen.js` refuses a bare `request(app)` with a clear message. **New test files: use
    `startTestServer`, never `request(require('../../app'))`.**
  - Still open (not the flake): Jest needs `--forceExit` — 33 Redis sockets (Bull queues, `src/jobs/queues.js:36`, never
    closed; tests use the developer's local Redis on 6379) and 3 MySQL sockets remain; `src/models/platform/index.js:46`
    runs `DeviceToken.sync()` un-awaited at require time.
  - Security, still live on production (already tracked P0, not fixed): NEW-04 `/debug-sync-db` (unauthenticated
    `sync({alter:true})` on every database) and NEW-05 `/system/recycle` etc. behind a key committed in git
    (`src/routes/index.js:326-470`).
  - Remaining client work from 1B: mobile "choose branches to keep" screen (API exists: `GET /billing/downgrade-preview`,
    `PUT /billing/downgrade-choice`); CMS admin "Verify payment" button (`POST /admin/tenants/:id/subscriptions/:subId/verify-payment`);
    host countdown/banner from `paymentIssue` on `GET /host/subscription/current` (mobile, CMS, web).

- **Prompt 1G additions (2026-10-01):**
  - Provisioning = `tenant-provisioning.service.js` step machine; test seam `provisioningHooks.onStep(step, phase)`.
    Lease writes: MySQL returns *changed* rows, and DATETIME has 1-second precision, so a same-second renewal
    reports 0 rows — `writeUnderLease` re-reads before deciding the lease was lost. Keep that in mind for any
    other conditional UPDATE used as a lock.
  - `jest.restoreAllMocks()` in a test also removes `installMailFake()`; reinstall it after, or restore spies one by one.
  - Mobile `admin_repository.dart#approveTenant` has no caller in the UI; nothing to update there.
  - Full backend suite now takes ~11 minutes.

- **Prompt 1I additions (2026-10-02):**
  - Deletion = statuses, not a new gate: `PENDING_DELETION` tenants are already closed by `tenantContext` (ACTIVE only) and discovery (ACTIVE only). A pending USER's token carries `dp: true` and `middleware/authenticate.js` allows only profile / preflight / cancel-deletion / refresh / logout.
  - Services: `account-deletion.service.js` (request / preflight / undo), `account-deletion-finalize.service.js` (day 30; anonymize in place; never drops), `apple-signin-revoke.service.js`, `orphan-database.service.js` (manual drop with hard refusals). Scripts: `run-account-deletion-sweep.js`, `drop-orphan-tenant-database.js`; read-only `gymsera-auth07-deletion-check.js`.
  - Test-harness gotchas: all factory tenants share `gymsera_test_tenant_1` unless given another connection string; a sweep that scrubs a whole tenant DB (`where: {}`) must use tenant 2. MySQL DATETIME keeps whole seconds: compare timestamps the database returned, not `new Date()` with milliseconds.
  - A migration test that pins an older version must pass `targetVersion` (1G's test now does); every new platform migration must skip a missing table (the full suite, not the targeted tests, caught p016 without it).
  - Full backend suite now ~13 minutes.

- **Prompt 2A additions (2026-10-03/04):**
  - Platform migration `p018_create_audit_logs` manages `audit_logs` creation on Platform DB with full dry-run and conflict-skip tests (`tests/integration/platform-migrations-p018.test.js`). Boot-time table creation removed from `platform.js#connect`.
  - Redis resilience (spec §0.1 Rule 10 & §15): all tests touching Redis must also pass with `DISABLE_REDIS=true`. In `tests/regression/new-26-suspended-tenant-blocking.test.js`, Redis cache checks are conditional on Redis availability (`DISABLE_REDIS !== 'true' && ensureRedisReady() !== null`).

- **Prompt 3A (2026-10-06) — endpoints the mobile Team & Access and Approvals screens call** (the CMS must call the same ones):
  - Repository: `gyms_era/lib/features/host/data/repositories/team_repository.dart`; providers `presentation/providers/team_provider.dart`;
    screens `team_access_screen.dart`, `permission_editor_screen.dart`, `add_team_member_screen.dart`, `approvals_inbox_screen.dart`.
  - `GET /team/meta/roles` (`:33`; each role carries `assignableByMe` and its `preset`), `GET /team/meta/permissions` (`:43`),
    `GET /team` (`:58`), `GET /team/:assignmentId` (`:71`; returns `overrides`, `effectivePermissions`, `effectiveScopes`, `version`),
    `POST /team/invites` (`:92`), `PATCH /team/:assignmentId` (`:121`; in the repository but no mobile screen calls it),
    `PUT /team/:assignmentId/permissions` (`:144`; whole-set replace), `DELETE /team/:assignmentId` (`:153`; revoke, row kept).
  - `GET /approvals?status=PENDING` (`:160`), `GET /approvals/mine` (`:170`), `POST /approvals/:id/approve` (`:180`),
    `POST /approvals/:id/reject` (`:188`, reason required), `POST /approvals/:id/cancel` (`:195`).
  - The host screens send no `X-Tenant-Id` (server default); only the team-member workspace passes one.
  - Mobile does NOT send `expectedVersion` yet and has no 409 `grants_changed` handling (RBAC-08 is backend-only so far).
  - None of the `/team` or `/approvals` routes asks for re-auth, and none answers 202 (team permissions are not approvable).
    202 comes from `/actions/:key`, ledger adjustments, payouts and `POST /payments/:id/refund`.
  - **3A results and gotchas (2026-10-06):**
    - CMS suites after 3A: `npx vitest run` 14 files / 86 tests (3 runs, all pass); `npx playwright test` 3/3; `npm run build` OK.
      Run them from `gymsera_cms` itself: `npm test` from another folder picks up an unrelated `package.json`.
    - `tsc --noEmit` rewrites the tracked `tsconfig.tsbuildinfo`; restore it (`git checkout tsconfig.tsbuildinfo`) before committing.
    - A Next.js `page.tsx` may export only the page (a second named export fails the build); shared constants live in `src/lib`.
    - CMS component tests mock the API with `vi.spyOn(<api object>, …)`; fixtures for team shapes are in `tests/fixtures/team.ts`.
      Playwright tests answer `**/api/v1/**` with `page.route` and seed the session in `localStorage` + the `gymsera_session` cookie
      (placeholder values only). An open Radix dialog hides the page behind it from role queries (`{ hidden: true }`).
    - Server 403 / 409 without an explicit code arrive as `forbidden` / `conflict`; the shared resolver then returns the generic table
      text. `src/lib/team/access.ts#teamErrorMessage` keeps the server's own sentence in that case.
    - Spec §13 has no rows for Prompt 2B groups 2–4 (they are recorded under `docs/changes/*.md` instead), and this file's §2 checklist
      stops at group 1. Git is right; the files were not back-filled in 3A.

- **Prompt 3E (2026-10-13) — design tokens and shared states:**
  - Token source of truth is `docs/design-tokens.json` in this folder. Clients hold a verbatim copy at `design/design-tokens.json`; edit here first, copy, regenerate (`npm run tokens` in cms and web, `dart run tool/generate_tokens.dart` in `gyms_era`), run the drift test. Do not run `dart format` on `app_tokens.g.dart`.
  - Use `primary` (`#C2410C`) for buttons and text, `brand` (`#FF5C00`) only for logo, icons and large text (R-29). `AppColors.brand` and raw Tailwind palette colours are still used directly in many screens (NEW-76, NEW-77).
  - Shared states: CMS and web `ErrorState` / `OfflineBanner` / `SkeletonList` / `SkipLink`; mobile `lib/core/widgets/state_views.dart`. Use them for any new data screen; a failed load must never render as an empty list.
  - axe tests: `tests/helpers/axe.ts` in cms and web. jsdom has no layout, so colour contrast is covered by the token test, not by axe.
  - Admin tenant detail: add a new tab as a component in `cms/src/components/features/admin-tenant/` that fetches only while open; do not add queries back to `page.tsx`.
  - Mobile still has about 40 error handlers on `SizedBox.shrink()`, one-off `Text` or dummy data (NEW-74), no offline banner (NEW-75, R-10), and an old test that reaches the real staging API (NEW-78, R-19).
  - Per-repo detail: `docs/changes/PROMPT-3E.md` in `gymsera_cms`, `gymsera_web` and `gyms_era`. Test-suite run counts for 3E are not recorded in those notes; re-run the suites before relying on them.

- **Prompt 4A additions (2026-10-14):**
  - **Run the backend suite locally.** Start Docker, `docker start gymsera-test-mysql57` (port 3308), then `npm test` from the repo (about 15 minutes). Set the CI-style env: `MYSQL_HOST`, `PLATFORM_DB_HOST`, `TENANT_DB_HOST` = `127.0.0.1`, user `root`, empty passwords, `TEST_MYSQL_PORT=3308`, one 64-hex `TENANT_CONN_ENCRYPTION_KEY`, `JWT_SECRET`, `JWT_REFRESH_SECRET`. Redis on (local) is the CI shape; `DISABLE_REDIS=true` must also pass.
  - **Suite size after 4A:** 161 suites (B7); Flutter `flutter test` 66 tests; `flutter analyze` has 126 pre-existing info-level findings and 0 errors (do not add new ones).
  - **Query-count tests.** Patch `Sequelize.prototype.query` in a test to count queries per request; warm the per-user auth caches with one request first, or the first request pays an extra query. `asPersona(persona, headers)` takes headers when the caller is created, not on `.get(path)`; it also adds `X-Tenant-Id` = the persona's tenant by default.
  - **Mutation checks.** For a guard test, temporarily break the guard (an always-idle pool, hooks off, header trusted, memo shared across requests) and confirm the test goes red; revert before committing.
  - **Discovery snapshot.** Anything that changes what the public listing shows must invalidate it: `discovery-cache.service.js#watchModels` is called in `src/models/tenant/index.js` and `src/models/platform/index.js`. A new model that feeds discovery must be added there. A write that bypasses model hooks (raw SQL) will not invalidate. Reads that authorize a write pass `{ fresh: true }`. Snapshot objects are frozen: copy before sorting or annotating.
  - **tenantContext memo.** Request-scoped only (`newRequestMemo`, passed by hand). Never move it onto `req`, a module or Redis. The NEW-26 source guard needs `where: { ... status: 'ACTIVE' ... }` to stay in `tenantContext.js`.
  - **Bootstrap.** `buildContext` in `context.controller.js` is shared by `/me/context` and `/me/bootstrap`; keep both responses' shapes. `X-Tenant-Id` on bootstrap is verified with `userBelongsToTenant` and answers 404 for a tenant the caller does not belong to.
  - **Mobile.** `startupReadyProvider` is set by the shells in a post-frame callback and reset in `resetIdentityScopedCache`. New first-frame reads belong behind it. `MeRepository.getBootstrap` returns null on any failure by design.
  - **Environment.** The sandbox may be offline (no `git fetch`); a scratch worktree deleted under a running suite invalidates that run (`ENOENT` on files inside it): keep the branch, re-create the worktree and repeat. B7's 3x ended with runs 1 and 2 green and run 3 interrupted this way (see spec §13).
  - **Exact measurement numbers** are in spec §13 (rows for PERF-07 through API-04 / PERF-08); the throwaway harness is not committed.

---

### NEW-424 contract follow-up (2026-12-14)

Worktree: `/Users/powertech/Developer/Apps/InovettaTech/SaaS/gymsera_be_new424_contract`, branch `fix/new-424-contract`. Test-first contract commit `df9e201` and implementation are pushed to aliases. For CI #665, exact list keys and SEC-16 SQL review fixes are locally tested; 195 regression suites (2247 tests), focused NEW-424/NEW-427 tests, and lint pass. Current edits are not committed yet. Next: commit and push to `fix/`, `feat/`, and `feature/new-424-contract`; inspect all CI jobs. NEW-428 remains untouched.

## 4. Session log (append-only, newest at the bottom)

| # | Date | Agent (tool + model) | Prompt | Issues finished | Ended because | Handoff clean? |
|---|---|---|---|---|---|---|
| 217 | 2026-12-17 | Codex (exec + GPT-6) | NEW-434 family contract checkpoint | Completed full route/field/permission/error/lifecycle/notification contract and recorded owner decision R-146; commit `f36e64d` pushed to both aliases; continuing implementation | in progress | no |
| 218 | 2026-12-17 | Codex (exec + GPT-6) | NEW-434 family activation slice | Added family-linked activation validation/hook; 2 focused suites / 6 tests pass; commit `4cc759b` pushed to both aliases | in progress | no |
| 219 | 2026-12-17 | Codex (exec + GPT-6) | NEW-434 FAMILY checkout boundary | Ordinary quote/purchase now reject FAMILY as a single-member membership; focused boundary suite passes 2/2 | in progress | no |
| 220 | 2026-12-17 | Codex (exec + GPT-6) | NEW-434 atomic family verification | Payment + invoice + linked subscriptions + family state now settle atomically; audience and desk-consent are rechecked. Six suites / 18 tests pass on isolated MySQL 5.7; an additional contactless-consent test passes. | in progress | no |
| 221 | 2026-12-17 | Codex (exec + GPT-6) | NEW-434 ordinary subscription association | Added explicit `FamilyMember.subscription` ORM relation to ordinary membership; migration integration passes 1/1. | in progress | no |
| 222 | 2026-12-17 | Codex (exec + GPT-6) | NEW-434 local 041+042 validation | Temporary local merge `00cd256` (never pushed): SEC-06 stage2c 86/86; migration/provisioning/new-127 batch 4 suites / 23 tests; temporary branch/worktree/container deleted. SEC-16 still has 12 HTTP 500 user-search failures. | waiting for pre-payment invitation decision | no |
| 216 | 2026-12-14 | Codex (exec + GPT-6) | NEW-424 CI #665 fixes | Updated exact member response keys and narrowly reviewed frozen SQL identifier allowlist; targeted and selected regression tests plus lint pass, awaiting pushed CI | in progress | no |
| 217 | 2026-12-17 | Codex (exec + GPT-6) | NEW-433 Phase 3 continuation | Pushed service member payment history, full-refund entitlement revoke, and migration/model/schema-baseline additions; focused MySQL 5.7 and Jest tests pass; hosted CI pending | in progress | no |
| 234 | 2026-12-17 | Codex (exec + GPT-6) | NEW-433 Phase 3 continuation | Catalog, public listing, quote, purchase, staff payment ownership, reception sale, expiry job and revenue report are pushed. Expiry focused tests 2/2; revenue report tests 4/4. Report commit `dd8c43f` CI is queued. | monitor CI and finish route/field, guard and delivery audit | no |
| 235 | 2026-12-17 | Codex (functions.exec + GPT-6) | NEW-433 CI and staff read endpoints | Pushed CI/scope fix `bfcafbf`, docs contract `690ef43`, and staff purchase reads/trainer display `555c91e`; full requested focused guard set plus NEW-433 passed 72 suites / 556 tests. Public branch-only tenant resolution and logged-out catalog behavior are implemented locally and their focused tests pass 5/5. | lint, then push public catalog access slice; continue member reads/renewal/cancel routes | no |
| 236 | 2026-12-17 | Codex (functions.exec + GPT-6) | NEW-433 member service reads | Added member-owned service list/detail, payment/invoice owner-link checks, route contract, and explicit member route inventory. Required named local focus set passed 73 suites / 560 tests; related registries and crawl passed 5 suites / 20 tests. ESLint 0 errors / 3 existing warnings. e5524fb CI run 50073614720 success; duplicate 50073615060 failed on shards 1 and 3 with suite names unavailable. Implementation pushed as `411f957`; CI run 50078447081 queued. | check CI, then continue renewals, cancellation and notifications | no |
| 237 | 2026-12-17 | Codex (functions.exec + GPT-6) | NEW-433 member renewal | Added owner-bound renewal quote/apply. New purchase links to its source in its internal snapshot; `PURCHASE_RENEWED` is appended and idempotent retry returns the same purchase. Existing active purchase remains intact. Required focus set passed 73 suites / 563 tests on local MySQL 5.7; renewal/registry/crawl/SEC-06 passed 6 suites / 107 tests. ESLint 0 errors / 3 existing `me.service.js` warnings. Pushed as `a1f5565`; CI 50083365403 green and 50083365009 in progress. | continue cancellation, notifications and route/field inventory | no |
| 238 | 2026-12-17 | Codex (functions.exec + GPT-6) | NEW-433 staff cancellation | Implemented cancellation route, service lifecycle, audit/notifications, route and body guards. Local cancellation/route/crawl/SEC-06/SEC-16/response-shape set passed 9 suites / 141 tests; pushed `0b5cb35` to both aliases. Backend CI #801 50086516409 failed shards 1/3 and 3/3; logs unavailable in this session. | in progress | no |
| 239 | 2026-12-25 | Codex (functions.exec + GPT-6) | Enrollment contract fix round, item 1 | Added a tenant transaction around quote claim and enrollment records; added a failure-injection regression proving rollback, quote reuse and platform-user cleanup. Full NEW-432 pricing/enrollment integration file passes 16/16 on isolated MySQL 5.7. | continue with item 2 after pushing this item | no |
| 240 | 2026-12-25 | Codex (functions.exec + GPT-6) | Enrollment contract fix round, item 2 | Added branch-local past-start-date permission checks to direct staff enrollment and renewal apply; renewal approval validates the approver. Added owner/org-admin allow and branch-manager/front-desk denial coverage; NEW-432 integration file passes 18/18. | commit and push item 2, verify origin, then item 3 | no |
| 241 | 2026-12-25 | Codex (functions.exec + GPT-6) | Enrollment contract fix round, item 3 | Updated two requested regression expectations without weakening them; NEW-432 and NEW-434 focused regressions pass 23/23. | commit and push item 3, verify origin, then reproduce NEW-358 on clean origin/main | no |
| 242 | 2026-12-25 | Codex (functions.exec + GPT-6) | Enrollment atomicity follow-up | Device PIN allocation now accepts the enrollment transaction so PIN state rolls back with quote and enrollment writes. NEW-432 integration passes 18/18; changed-file ESLint 0 errors. | push follow-up, then record NEW-358 baseline comparison | no |
| 243 | 2026-12-25 | Codex (functions.exec + GPT-6) | Enrollment contract fix round, item 4 | NEW-358 passed 2/2 on clean `origin/main` `e2b885da` and 2/2 on the feature branch with the same isolated MySQL 5.7/Node 20/Redis-off environment. Failure not reproduced; no code change. Requested enrollment, waiver, renewal, approval, family and discovery focused suites passed. | commit and push item 4 docs, then final test/result report; A2 merge remains deferred | no |
| 239 | 2026-12-17 | Codex (functions.exec + GPT-6) | NEW-433 pending and option notifications | Local commit `6079d5b` adds idempotent pending-purchase notices and host-owner option-change notices. Focused tests: 5 suites / 21 passed; complete requested selection 75 suites / 572 tests passed; CI hold. | in progress | no |
| 240 | 2026-12-17 | Codex (functions.exec + GPT-6) | NEW-433 payment/cancellation invariant | Local commit `32d6a12` prevents cancellation from stranding PENDING/STAFF_COLLECTED SERVICE payments. Focused cancellation/crawl/route: 3 suites / 12 tests; complete requested selection 75 suites / 572 passed; CI hold. | in progress | no |
| 241 | 2026-12-22 | Codex (functions.exec + GPT-6) | Account-level gender Release 1 | Added platform migration v40, canonical account gender and audit, membership-scoped tenant outbox, branch fallback, audience enforcement, account data rights, dry-run backfill/drift/worker scripts and runbook. Focused integration/regression: 3 suites / 44 tests pass; full test suite running on isolated MySQL 5.7 at port 3383. | in progress | no |
| 242 | 2026-12-22 | Codex (functions.exec + GPT-6) | Account gender blocking review fixes | Shared effective-gender resolution, versioned/leased outbox CAS, list/detail and family regressions, v40 test assertions and `.env.example` fix. Full local shards 1–3 and clean-main shard 1 passed; final focused batch 7 / 58 passed; ESLint 0 errors / 21 warnings. Commit `7a2b2971` pushed normally to `feat/account-gender-core`; hosted CI pending. | in progress | no |
| 244 | 2026-12-22 | Codex (functions.exec + GPT-6) | Account gender review round 2 | Fenced platform outbox locks around current-gender reads/tenant writes; same-plan ordinary/family renewal now rejects known mismatches, allows unknown gender and fails closed on lookup errors. Added stale lease takeover, drift repair, family renewal/replacement and safe discovery warning regressions. Focused unit 4 suites / 48 tests; focused DB batch 5 / 20; family checkout integration 4 / 4. CI-style shards: 1 (178 / 1,578, 18:19), 2 (177 / 1,499, 14:24), 3 (177 / 2,224, 19:47). Changed-file lint 0 errors / 16 warnings. Commit `36b9dded` pushed; Backend CI runs `51035069648` and `51035069676` queued. | check hosted CI for `36b9dded` and report outcomes | no |
| 241 | 2026-12-17 | Codex (functions.exec + GPT-6) | NEW-433 CI #801 triage | #801 has lint/shard 2 green, shards 1 and 3 red; exposed annotations only give exit 1 and run logs require admin. Clean `origin/main` at `2e176b2` passes the shared required focus selection, 56 suites / 500 tests; branch passes 75 / 572. | obtain failing suite names and compare baseline before any further push | no |
| 215 | 2026-12-14 | Codex (exec + GPT-6) | NEW-424 contract follow-up | Added the test-first transfer, scoped duplicate-check and claim-state contract; implementation awaits CI | context still active | no |
| 161 | 2026-12-09 | Codex (exec + GPT-5) | NEW-424 | Contract pushed first (`6cb401a`); implementation and failing-first tests locally pass 11/11 on isolated MySQL 5.7; awaiting final commit and CI | in progress | no |
| 0 | 2026-09-26 | Claude Code (Opus 5.5) | setup | — (created docs, AGENTS.md / CLAUDE.md / GEMINI.md in all 4 repos) | task complete | yes |
| 1 | 2026-09-26 | Claude Code (Opus 5.5) | setup | — (recorded owner decisions R-1…R-19 in §14; DB rule R-19 in AGENTS.md; GO prompt in playbook) | task complete | yes |
| 2 | 2026-09-26 | Claude Code (Opus 5.5) | Prompt 0 | Audit written to spec §1.8, §3.3, §12.13 (164 issues + 17 NEW) | task complete | yes |
| 3 | 2026-09-26 | Gemini (Gemini 3.8 Flash) | Prompt 1 | test harness, factories, personas, mobile fakes, CMS/web vitest+playwright, CI workflows, §9.1–§9.8 regressions | task complete | yes |
| 4 | 2026-09-26 | Gemini (Gemini 3.8 Flash) | Step 2.5 | NEW-10 (§9.6 getConnection side effects), test safety guard, Playwright smoke tests | task complete | yes |
| 5 | 2026-09-26 | Gemini (Gemini 3.8 Flash) | Step 2.7 | Payment business_date immutable from collection time; model hooks; Migration 006; raw SQL audit; backfill-payments.js removed | task complete | yes |
| 6 | 2026-09-26 | Gemini (Gemini 3.8 Flash) | Step 2.8 | One rule for collection time (getPaymentCollectionTime): cash -> created_at, online -> paid_at; unified model hooks, Migration 004, and Query B | task complete | yes |
| 7 | 2026-09-26 | Gemini (Gemini 3.8 Flash) | Step 2.9 | Maintenance repair script for payment business_date (repair-payment-business-dates.js), collation audit, demo tenant audit | task complete | yes |
| 8 | 2026-09-26 | Gemini (Gemini 3.8 Flash) | Step 2.11 | Fix collection-time rule (earlier of created_at/paid_at for CASH; pending non-cash provisional date finalization on completion) | task complete | yes |
| 9 | 2026-09-26 | Gemini (Gemini 3.8 Flash) | Step 2.10 | Step 2.10: MySQL 5.7 CI/Docker, mixed-collation fixture, Migration 004 JS join, Migration 007 collation align, runner dry-run & error isolation, reactivateTenant migration | task complete | yes |
| 10 | 2026-09-26 | Gemini (Gemini 3.8 Flash) | Step 2.10b | Collation mismatch re-audit: explained owner failure, verified Migration 007 dynamic table/column scan, added ledger_days join failure & success tests | task complete | yes |
| 11 | 2026-09-27 | Gemini (Gemini 3.8 Flash) | P0 Urgent | NEW-17: --dry-run safety, rollback transaction wrapper, individual migration dryRun guards, Migration 004 non-null isolation audit & tests | task complete | yes |


| 12 | 2026-09-27 | Claude Code (Opus 5.5) | Prompt 1A | BILL-12, BILL-02, BILL-06, BILL-01, BILL-14 (transfer endpoint for BILL-01 deferred) | task complete | yes |
| 13 | 2026-09-28 | Claude Code (Opus 5.5) | NEW-15 (1A follow-up) | NEW-15 (R-21 raised for owner) | task complete | yes |
| 14 | 2026-09-28 | Claude Code (Opus 5.5) | R-21 (1A follow-up) | R-21 read-only endpoint; NEW-18 recorded | task complete | yes |
| 15 | 2026-09-28 | Claude Code (Opus 5.5) | docs: owner decisions 1B | R-2, R-3, R-4 marked DECIDED 2026-09-28; R-22 pay-later grace added (owner confirmation pending) | task complete | yes |
| 16 | 2026-09-28 | Gemini (Gemini 3.8 Flash) | Hotfix: close open routes | NEW-04, NEW-05, audit unauthenticated routes, suspended tenant report & NEW-26/27/28 recorded | task complete | yes |
| 17 | 2026-09-28 | Gemini (Gemini 3.8 Flash) | Hotfix part 2 | NEW-29, NEW-30, NEW-31 (resolves NEW-01), Part 2 report, Part 3 unauthenticated-routes-guard test | task complete | yes |
| 18 | 2026-09-28 | Claude Code (Opus 5.5) | Prompt 1B | BILL-04, BILL-05, BILL-03 (lock = CAP-01), BILL-13, FLOW-03, BILL-08 | task complete | yes |
| 19 | 2026-09-28 | Claude Code (Opus 5.5) | 1B close-out | TEST-FLAKE-1B (cause proven, fixed); backward-compat report; NEW-19…NEW-25 + §16 sandbox list | task complete | yes |
| 20 | 2026-09-28 | Gemini (Gemini 3.8 Flash) | Merge: 1B + Hotfix PR #48 | Resolve docs merge conflicts in AGENT_HANDOFF.md and GYMSERA_PRODUCTION_ARCHITECTURE.md | task complete | yes |
| 21 | 2026-09-29 | Gemini (Gemini 3.8 Flash) | Prompt 1C (Branch capacity) | CAP-01..CAP-08 (branch billing lock, capacity outbox, lifecycle doors, admin suspend, reject pending org, restore auto-deactivated org, org never empty, concurrency controls) | task complete | yes |
| 22 | 2026-09-29 | Gemini (Gemini 3.8 Flash) | NEW-26 | NEW-26 (suspended tenant complete blocking, cache invalidation, updateMyTenant, webhook audit-only R-23, cron sweep, platform admin exception verified) | task complete | yes |
| 23 | 2026-09-29 | Gemini (Gemini 3.8 Flash) | NEW-28 (Option B) | NEW-28 (removed Bull/Redis queue dependency for member notifications PAYMENT_FAILED, SUBSCRIPTION_RENEWED, SUBSCRIPTION_EXPIRING_SOON; direct in-app/push/email dispatch; deleted queues.js & notifications.processor.js) | task complete | yes |
| 24 | 2026-09-29 | Gemini (Gemini 3.8 Flash) | Prompt 1D (Access control) | RBAC-07, AUTH-01, AUTH-04, AUTH-09, SEC-02, SEC-01, RBAC-03 (permissions doc & test matrix) | task complete | yes |
| 25 | 2026-09-30 | Gemini (Gemini 3.8 Flash) | Prompt 1E (Member money) | REL-01, PAY-01, PAY-02, PAY-03, PAY-04, PAY-07, PAY-10, SEC-13 | task complete | yes |
| 26 | 2026-09-30 | Claude Code (Opus 5.5) | Prompt 1F | SEC-03, SEC-07, RT-04, R-25, SEC-09, UX-12 (plan); FLOW-02/SEC-10/AUTH-07 split to 1G–1I (R-24) | task complete | yes |
| 27 | 2026-09-30 | Claude Code (Opus 5.5) | Owner task: NEW-02 + NEW-03 | NEW-03 (Google: fallback removed), NEW-02 (Apple: JWKS verification, identity only from the token) | task complete | yes |
| 28 | 2026-09-30 | Claude Code (Opus 5.5) | Prompt 1G | FLOW-02 (be d326909, cms 355b29f); read-only check script | task complete | yes |
| 29 | 2026-10-01 | Gemini (Gemini 3.8 Flash) | Prompt 1H | SEC-10 (KYC data protection, private AES-256 storage, audit logging, CMS watermark viewer, 90-day retention purge sweep, read-only audit script) | task complete | yes |
| 30 | 2026-10-02 | Claude Code (Sonnet 5.5) | Prompt 1I | AUTH-07 (be f2c6598, 6f3ab27, 3043e1d, 0ca2b99, 462e561, 3c75de1; cms b0ae3f8; web 4b83fbe; app 7705380), NEW-34 (be 27ed2a5); NEW-35/36/37 recorded | task complete | yes |
| 31 | 2026-10-02 | Gemini (Gemini 3.8 Flash) | NEW-35 | NEW-35: social account re-auth on payout bank details and branch deletion routed through assertReauth | task complete | yes |
| 32 | 2026-10-02 | Gemini (Gemini 3.8 Flash) | NEW-38 | Organization deletion re-authentication via assertReauth | task complete | yes |
| 33 | 2026-10-03 | Gemini (Gemini 3.8 Flash) | NEW-38 (Rollback gap fix) | Empty-organization rollback promptless exemption (< 5m, 0 branches, caller-owned, no cascade); honest error on cleanup failure | task complete | yes |
| 34 | 2026-10-02 | Gemini (Gemini 3.8 Flash) | Prompt 2A (Reliability) | API-01, API-02, REL-02..05, BILL-07/09, AUTH-02/03/08, NEW-37 | task complete | yes |
| 35 | 2026-10-03 | Gemini (Gemini 3.8 Flash) | Prompt 2A Review Blockers | 2A Blockers 1, 2, 3 (upload timeout exemption & idempotency protection, in-process permissionVersion cache, unhandledRejection logging), p017 deploy prerequisite, GET_LOCK note | task complete | yes |
| 36 | 2026-10-03 | Gemini (Gemini 3.8 Flash) | Merge: Prompt 2A + origin/main (NEW-38) | Merged origin/main into phase-2/prompt-2a-reliability after NEW-38; resolved doc conflicts; kept all spec & handoff rows; verified platform migrations p014-p017; ran full backend suite 3x | task complete | yes |
| 37 | 2026-10-04 | Gemini (Gemini 3.8 Flash) | Production Hotfix | REL-03: MySQL GET_LOCK raw query wrapper and releaseConnection fix (be 979dc9c); SEC-12: platform AuditLog persistence (be 83e8cff) | task complete | yes |
| 38 | 2026-10-04 | Gemini (Gemini 3.8 Flash) | Redis Independence & p018 Migration | new-26 Redis resilience for DISABLE_REDIS=true; audit_logs field/security/latency/retention analysis; p018 platform migration with dry-run/conflict-skip tests (be); spec §0.1 Rule 10 & §15 matrix | task complete | yes |
| 39 | 2026-10-04 | Gemini (Antigravity) | Prompt 2B (Group 1: RBAC) | RBAC-04, RBAC-05, RBAC-08, RBAC-09 | task complete | yes |
| 40 | 2026-10-05 | Gemini (Antigravity) | PAY-08a & gitignore | PAY-08a (reject method TEST in production with 403, ignore in payment service, test harness regression tests), gitignore (firebase-service-account.json, iisnode/) | task complete | yes |
| 41 | 2026-10-05 | Gemini (Antigravity) | Merge: Prompt 2B Group 1 + origin/main (PAY-08a) | Merged origin/main into phase-2/prompt-2b-rbac after PAY-08a; resolved doc conflicts in spec §13 and handoff; verified platform p001-p018 and tenant 001-013 migrations; ran full suite twice | task complete | yes |
| 42 | 2026-10-05 | Gemini (Antigravity) | Hotfix: RBAC-09 check script | Fixed Unknown column 'name' (tenants.business_name) and 'rab.role_assignment_id' (rab.assignment_id) in gymsera-rbac09-stale-branch-assignments-check.js; added regression test against migrated schema | task complete | yes |
| 43 | 2026-10-06 | Gemini (Antigravity) | Hotfix: Prompt 2B Group 3 check script | Fixed Unknown column 'name' in check-prompt-2b-group3-data.js (business_name, tenant_code, user_gym_memberships schema) & check-tenant-entitlement.js (title); fixed regression test with real migration runners & zero writes; audited 15 scripts; ran full test suite twice (normal + DISABLE_REDIS=true) | task complete | yes |
| 44 | 2026-10-06 | Gemini (Antigravity) | Fix regression test raw SQL inserts | Fixed CI failure on fresh DB (ER_NO_DEFAULT_FOR_FIELD business_date due to Migration 006 NOT NULL & STRICT_TRANS_TABLES); converted test to Payment.create, User.create, GymReview.create; ran full suite twice | task complete | yes |
| 45 | 2026-10-06 | Claude Code (Opus 5.5) | Prompt 3A (CMS Team & Access + Approvals) | UX-12 (cms 3c28b96, 71f36df, b09e776), UX-13 approvals part (cms 52f374c); CMS side of RBAC-04/05/08; NEW-41, NEW-42 recorded | task complete (not pushed, owner review) | yes |
| 46 | 2026-10-06 | Claude Code (Opus 5.5) | NEW-42 (CMS menu by permissions) | NEW-42 (cms 86fdbd0) | task complete (not pushed, owner review) | yes |
| 47 | 2026-10-08 | Gemini (Antigravity) | NEW-46 | CMS catalog, capacity banner, loading state, isTenantOwner, map, cities, and savesto investigation (items a–g) | task complete | yes |
| 48 | 2026-10-08 | (backfilled in NEW-52; original agent not recorded) | NEW-47 | owner with account role MEMBER gets all branches and members (be `478347a`) | task complete (not pushed at the time) | yes |
| 49 | 2026-10-09 | (backfilled in NEW-52; original agent not recorded) | NEW-48 | multi-branch Branch Manager members list (be `5638190`) | task complete | yes |
| 50 | 2026-10-09 | (backfilled in NEW-52; original agent not recorded) | NEW-49 | branch-scoped staff lists (be `789862e`) | task complete | yes |
| 51 | 2026-10-09 | (backfilled in NEW-52; original agent not recorded) | NEW-50 | attendance read routes scope, listForStaff shape (be `d19b112`) | task complete | yes |
| 52 | 2026-10-09 | (backfilled in NEW-52; original agent not recorded) | NEW-51 | attendance write routes, weekly-attendance, host dashboard/checkins scope (be `3af6de0`) | task complete | yes |
| 53 | 2026-10-09 | Claude Code (Sonnet 5.5) | NEW-52 | host branch members/announcements/schedule/resubmit routes and `GET /reports/branch/:branchId` scoped by permission at `:branchId` (be branch `fix/new-52`, not pushed); `dashboard-access.test.js` now runs | task complete (not pushed, owner review) | yes |
| 54 | 2026-10-10 | Claude Code (Sonnet 5.5) | NEW-53 | 7 root-level test files moved into `tests/regression/` (3 updated to current behaviour); 6 live-server smoke files left out as NEW-54 (be branch `fix/new-53`, not pushed) | task complete (not pushed, owner review) | yes |
| 55 | 2026-10-10 | Claude Code (Sonnet 5.5) | Prompt 3C (CMS ledger, payouts, dashboard, reports, notifications) | UX-13 ledger/payouts/refunds (cms 34fd5b4, ae46875, 756d7d2, 143c3df, 4c0a8a2, 6f35745), UX-18 (cms 9ef9a29, 59b4329), UX-23 (cms 2374126), NEW-68; NEW-58…NEW-67 proposed (backend, not fixed). | task complete (CMS PR #23 merged) | yes |
| 56 | 2026-10-10 | Claude Code (Sonnet 5.5) | NEW-55/56/57 (CMS check-in and member lookup) | NEW-55: manual check-in sends {userId, subscriptionId, branchId} with email lookup (cms 0cbbb76); NEW-56: member lookup returns active check-in subscriptions (be ab125f2); NEW-57: manual check-in and record payment use member lookup (cms 12598f7) | task complete | yes |
| 57 | 2026-10-10 | (backfilled; original agent not recorded) | NEW-58/59/60 (PR #88) | NEW-58 (status=STAFF_COLLECTED accepted in payments validator), NEW-59 (can('payouts.view', {orgWide: true}) on /host/payouts routes), NEW-60 (dashboard.revenue.view & resolveBranchScope on monthly report and export routes) (be 22f7d69, PR #88) | task complete | yes |
| 58 | 2026-10-10 | (not recorded; backfilled in the 3D close-out) | NEW-54 (PR #90) | six live-server smoke tests and `tests/helpers.js` deleted per owner decision (be `23d0b3b`) | task complete | yes |
| 59 | 2026-10-10 to 2026-10-12 | (not recorded; backfilled in the 3D close-out) | Dependency work (PRs #91, #92) | bcrypt 6, multer 2, `npm audit fix` (be `7ee6a6e`); nodemailer 10.1.0 (be `37ee57a`, `docs/changes/NODEMAILER-10.md`) | task complete | yes |
| 60 | 2026-10-12 | (not recorded; backfilled in the 3D close-out) | Prompt 3D, backend PR 1 (PR #93) | UX-15 `GET /billing/bank-instructions` (be `5bfd0d0`) | task complete | yes |
| 61 | 2026-10-12 | (not recorded; backfilled in the 3D close-out) | Prompt 3D, web (no PR, PRs #10, #11) | UX-01, UX-07, UX-15, 422 errors (web `86ec525`, direct push to `main`); page-props fix (`88c2304`); UX-02 (web `ccda9d8`) | task complete | yes |
| 62 | 2026-10-12 | (not recorded; backfilled in the 3D close-out) | Prompt 3D, web PRs A to D (PRs #12 to #15) | M1 plans step `423f63c`; M2 card flag `e6d69ce`; photos step and step order `70e24ee`; terms checkbox and dead-method removal `5d75cb6` | task complete | yes |
| 63 | 2026-10-12 | (not recorded; backfilled in the 3D close-out) | Prompt 3D, CMS PR 4 (PR #24) | UX-21 listing editor (cms `4d193ca`..`51a33c4`); UX-20 NOT REPRODUCED | task complete | yes |
| 64 | 2026-10-12 | (not recorded; backfilled in the 3D close-out) | Prompt 3D, mobile PR 5 (PR #5, `Amirhaiderkhan/gyms_era`) | BILL-18 / R-15 Boost "Coming soon" (app `909f3cb`) | task complete | yes |
| 65 | 2026-10-12 | (not recorded; backfilled in the 3D close-out) | Prompt 3D, contract tests PR E (PR #94) | M3 `/tenants/*` signup contract tests (be `230c978`) | task complete | yes |
| 66 | 2026-10-12 | Claude Code (Sonnet 5.5) | Prompt 3D close-out (docs only) | Spec §13 and §3.3 updated, UX-24 audit row corrected, NEW-69 to NEW-73 recorded, end-of-project checklist added | task complete | yes |
| 67 | 2026-10-12 | Claude Code (Sonnet 5.5, from the commit trailer; session not otherwise recorded) | Prompt 3E, CMS PR 1 foundation (PR #25) | tokens, shared states, skip link, axe harness (UX-08, UX-10; cms `198119b`) | task complete | yes |
| 68 | 2026-10-12 | Claude Code (Sonnet 5.5, from the commit trailer) | Prompt 3E, CMS PR 2 state sweep (PR #26) | failed loads show `ErrorState` (UX-08; cms `cc03e1a`) | task complete | yes |
| 69 | 2026-10-12 | Claude Code (Sonnet 5.5, from the commit trailer) | Prompt 3E, CMS PR 3 admin tenant split (PR #27) | UX-17, PERF-10 (cms `3199089`) | task complete | yes |
| 70 | 2026-10-13 | Claude Code (Sonnet 5.5, from the commit trailer) | Prompt 3E, web PR 4 (PR #16) | tokens, states, skip link, axe, state sweep (UX-08, UX-10; web `f4a7afd`) | task complete | yes |
| 71 | 2026-10-13 | Claude Code (Sonnet 5.5, from the commit trailer) | Prompt 3E, mobile PR 5 (PR #7, `Amirhaiderkhan/gyms_era`) | tokens, `ErrorStateView` / `EmptyStateView`, request id, tooltips (UX-08, UX-10; app `3dab631`) | task complete | yes |
| 72 | 2026-10-13 | Claude Code (Sonnet 5.5) | Prompt 3E close-out (docs only) | Spec §2.4, §3.3, §13, §14 (R-29 to R-31) updated; `docs/design-tokens.json` added; NEW-74 to NEW-78 recorded; UX-09 recorded as not started | task complete | yes |
| 73 | 2026-10-13 | Claude Code (Sonnet 5.5) | Prompt 4A, NEW-79 | Gym-wide ledger reads 500 (be `800ecc7`, PR #97); found while measuring list routes | task complete (agent did not push; owner pushed and merged) | yes |
| 74 | 2026-10-13 | Claude Code (Sonnet 5.5) | Prompt 4A, B1 | PERF-07 tenant pool cap and idle-only LRU eviction (be `46930d9`, PR #98) | task complete | yes |
| 75 | 2026-10-14 | Claude Code (Sonnet 5.5) | Prompt 4A, NEW-80 | Expiry cron iterates ACTIVE tenants from the platform DB (be `1fb5d83`, PR #99) | task complete | yes |
| 76 | 2026-10-14 | Claude Code (Sonnet 5.5) | Prompt 4A, B2 | PERF-06 / API-04 discovery snapshot with immediate invalidation (be `3dbe022`, PR #100) | task complete | yes |
| 77 | 2026-10-14 | Claude Code (Sonnet 5.5) | Prompt 4A, B3 | API-06 content ETag, 304, private cache policy (be `bd7eae4`, `4fb51e4`, PR #101) | task complete | yes |
| 78 | 2026-10-14 | Claude Code (Sonnet 5.5) | Prompt 4A, B4 | API-07 / API-08 slim list rows, parallel reads (be `374fc57`, PR #102) | task complete | yes |
| 79 | 2026-10-14 | Claude Code (Sonnet 5.5) | Prompt 4A, B5 | Per-request tenant memo in `tenantContext` (be `2263a2b`, PR #103) | task complete | yes |
| 80 | 2026-10-14 | Claude Code (Sonnet 5.5) | Prompt 4A, B6 | API-03 `GET /me/bootstrap` (be `6d295bb`, PR #104) | task complete | yes |
| 81 | 2026-10-14 | Claude Code (Sonnet 5.5) | Prompt 4A, C1 (`Amirhaiderkhan/gyms_era`) | PERF-01 mobile startup (app `7f90bb6`, PR #8); not tested on a device | task complete | yes |
| 82 | 2026-10-14 | Claude Code (Sonnet 5.5) | Prompt 4A, B7 | API-04 / PERF-08 admin tenants list (be `d985529`, PR #105); runs 1 and 2 green locally (161 suites, 1503/1503 each), run 3 interrupted by a deleted scratch worktree (306 ENOENT, no test failure), CI 4/4 (PR #105) | task complete (3x not completed: run 3 interrupted by a deleted scratch worktree; see the suite note in the same row) | yes |
| 83 | 2026-10-14 | Claude Code (Sonnet 5.5) | Prompt 4A close-out (docs only) | Spec §13 rows with before / after numbers, "Prompt 4A close-out notes", NEW-81 and NEW-82 recorded, held-back prompts listed; handoff moved to Prompt 5A | task complete (not pushed) | yes |
| 84 | 2026-10-14 | Claude Code (Sonnet 5.5) | Prompt 5A, sub-prompt 5A-1 | GLB-01 (be `a77b9d1`), GLB-02 (be `ebec891`), BILL-11 + BILL-17 (be, next commit on the branch); full backend suite 168 suites / 1539 tests green; not pushed | stopped by plan: owner chose four sub-prompts; 5A-2 to 5A-4 not started | yes |
| 85 | 2026-10-15 to 2026-10-16 | Claude Code (Sonnet 5.5) | Prompt 5A-2, backend | RT-01 (be `ef43bb1`), RT-02/03 (`b20a4c9`), RT-05 (`de88c47`), RT-08 (`739b559`), NEW-84 (`1282c89`), NEW-84b (`167505b`), NEW-85 (`5435ae1`); full suite green x3 plus one `DISABLE_REDIS=true` run per PR (last counts 176 suites / 1576 tests); two NEW-85 runs discarded because the laptop slept (logs kept). Agent name for RT-01 to RT-05 taken from the commit trailers | task complete (NEW-84b and NEW-85 not merged; nothing pushed by the agent) | yes |
| 86 | 2026-10-15 to 2026-10-16 | Claude Code (Sonnet 5.5) | Prompt 5A-2, mobile (`Amirhaiderkhan/gyms_era`) | RT-01 (`3e556ac`), RT-05 (`730f89f`), RT-02 (`3b73ef0`), RT-03 (`3953a51`), RT-06 (`c41948b`), RT-08 (`6706df4`), RT-07 + RT-09 (`956cc6d`); `flutter test` x3 per PR, analyze with no new findings | task complete (all merged, PRs #9 to #15) | yes |
| 87 | 2026-10-16 | Claude Code (Sonnet 5.5) | Prompt 5A-2 close-out (docs only) | Spec §13 rows RT-01 to RT-09, NEW-84, NEW-84b, NEW-85, NEW-86; NEW-83 re-test; "Prompt 5A-2 close-out notes" (deploy notes p020/p021, P3 follow-ups); handoff moved to 5A-3 | task complete (not pushed) | yes |
| 88 | 2026-10-16 to 2026-10-19 | Claude Code (Sonnet 5.5) | Prompt 5A-3, implementation (be, cms, web, `Amirhaiderkhan/gyms_era`) | OBS-01 (be `db790e0`; app `3324c3f`, cms `21723b1`, web `731dba5`), OBS-06 (`e4ef191`), OBS-05 (`1e67547`; cms `4d6d729`), OBS-07 (`fe6aa4c`), OBS-03 (`8ce1c72`), OBS-02 backend (`43f6e0b`, `1ec1141`, `e8a71b3`, `181d54a`), OBS-04 (`bd7cf04`), OBS-09, NEW-86 (`9c6f710`); owner pushed and merged | task complete; PR9 and PR12 left for the DSN | yes |
| 89 | 2026-10-20 | Claude Code (Sonnet 5.5) | Prompt 5A-3 close-out (docs only) | Spec §13 rows and "Prompt 5A-3 close-out notes", corrected OBS-01 and OBS-06 audit rows, R-32 to R-34, NEW-87 to NEW-94, §16 checklist notes; handoff moved to 5A-4 | task complete (not pushed) | yes |
| 90 | 2026-10-20 | Claude Code (Sonnet 5.5) | Prompt 5A-4, implementation (be, web, cms) | SEC-05 (be `accd58c`), SEC-18 + SEC-14 (web `6ae234f`, cms `6190fe7`), SEC-04 (`25d9a54`), SEC-08 (`ea29ba2`), SEC-17 (`d43ba9a`; cms `72f9c52`), SEC-16 (`f9c226a`), BILL-15 (`0722f15`; cms `88778bb`); SEC-15 recorded as an open risk; owner pushed and merged all but the CMS BILL-15 commit | task complete | yes |
| 91 | 2026-10-20 | Claude Code (Sonnet 5.5) | Prompt 5A-4, full-protocol verification | Full protocol after PR 7: backend 200 suites / 1888 tests x3 green plus one `DISABLE_REDIS=true` run green (be `0722f15`, Mac on AC power, lid open, no sleep event in the window); web Vitest 95, build, lint, Playwright 15 + 3; CMS Vitest 439, build, lint, Playwright 9 + 26 | task complete | yes |
| 92 | 2026-10-20 | Claude Code (Sonnet 5.5) | Prompt 5A-4 close-out (docs only) | Spec §13 rows SEC-14 / SEC-15 / SEC-18 / NEW-95 / NEW-96, real hashes in the SEC-04 / 05 / 08 / 16 / 17 and BILL-15 rows, "Prompt 5A-4 close-out notes" (deploy, later work), §16 notes; handoff moved to Prompt 6A | task complete (not pushed) | yes |
| 93 | 2026-10-20 | Claude Code (Sonnet 5.5) | Prompt 6A, gap check (docs only) | Spec §13 "Prompt 6A gap check": open-issue list by severity, §15 matrix row by row, §17 criteria (all 12 NOT MET), owner-action and deferred lists, NEW-97 recorded, §13 back-fill list; test runs: backend 200 suites / 1888 tests green with Redis on and off, CMS Vitest 436 + Playwright 26, web Vitest 95 + Playwright 3, Flutter 110; no code changed | task complete (not pushed) | yes |
| 94 | 2026-10-21 | Claude Code (Sonnet 5.5) | Prompt 6A re-run (docs only) | Spec §13 "Prompt 6A re-run": test runs (backend 207 suites / 2002 tests, CMS 458 + 26, web 98 + 3, Flutter 182), ten back-filled rows spot-checked against the code, §17 verdict (all 12 NOT MET, one P0 open), what remains; R-39+ not recorded because the filled P1 table was not in the repo | task complete (not pushed) | yes |
| 95 | 2026-10-22/23 | Claude Code (Sonnet 5.5) | Owner batch: status report, UX-08, GLB-09, SEC-06 tier 3, UX-22 analysis, nodemon, consolidated docs | UX-08 (app `e76df1d`), GLB-09 (be `7d56349`, app `7a31906`, web `d502290`), SEC-06 tier 3 (be `935c38a`), nodemon (be `6011e58`), staging-script test port (be `5d0096e`); UX-22 stopped for an owner decision (NEW-105); NEW-103, NEW-104 recorded; tests in "Branches and last commits" | task complete except UX-22 (blocked) (not pushed) | no |
| 96 | 2026-10-23 | Claude Code (Sonnet 5.5) | Owner batch 2: NEW-103/106, NEW-104, UX-22 option B, 6A gap check re-run 2 | be `cdb9ff6`, app `74ff500`, be `7e7d7ef`, docs branch `docs/gap-check-2026-10-23`; backend full suite 218 / 2230 green; all 12 §17 criteria still NOT MET, launch blockers 1, 2, 4, 6, 9 | task complete (not pushed) | no |
| 97 | 2026-10-23 | Claude Code (Sonnet 5.5) | Owner batch 3: R-70 / R-71, NEW-21 / NEW-32 CMS and web banners | cms `88b7cc5`, web `0a64f67`, docs branch `docs/decisions-notices-2026-10-23`; CMS 475 and web 111 tests green | task complete (not pushed) | no |
| 98 | 2026-10-24 | Claude Code (Sonnet 5.5) | 6A gap check re-run 3 (light, docs only) | Spec §13 REL-ENV row and "Prompt 6A re-run 3" (merge state: NEW-21/32 CMS + web, NEW-107, UX-22, NEW-104/106 merged; REL-ENV app `5672417` still unmerged), this file | task complete | yes |
| 99 | 2026-10-24 | Claude Code (Opus 5.5) | Phase 7 P0 (intake, docs only) | `docs/changes/PHASE7_BUG_LEDGER.md`: BUG-01..38 traced; NEW-108 (P0) to NEW-116 recorded; spec §13 "Phase 7, P0"; no code changed (be branch `docs/phase7-p0-bug-ledger`, not pushed) | task complete | yes |
| 100 | 2026-10-26 | Claude Code (Opus 5.5) | Phase 7 P1 + D1–D7 | NEW-108/BUG-16 (+NEW-117), BUG-14/15, NEW-110 (+NEW-118 web), NEW-111, BUG-38 host profile; D1–D7 = R-72..R-78; BUG-23 needs log; new NEW-119, NEW-120 | task complete (not pushed) | yes |
| 101 | 2026-10-26 | Claude Code (Opus 5.5) | Phase 7 P2 (+NEW-113/114/115) | BUG-10, 11, 12, 13, 18, 24 fixed (be host status + plan tiers, app status panel, store-only price); NEW-113, NEW-114 fixed; NEW-115 NOT REPRODUCED; NEW-121 found and fixed, NEW-122 noted; `docs/sql/phase7-open-data-checks.sql` | task complete (not pushed) | yes |
| 102 | 2026-10-26 | Claude Code (Opus 5.5) | Incident: Gyms tab database error (NEW-124), API logs missing (NEW-123) | NEW-124 reproduced (be `ff3e385`, fix = tenant migration 019 in production, owner check SQL); NEW-123 fixed (be `f457114`); NEW-125, NEW-126 noted; full suite 228 / 2316 green | blocked on owner check (not pushed) | yes |
| 103 | 2026-10-27 | Claude Code (Opus 5.5) | NEW-123 reopened: no log files on production after `d023bc3` | Reproduced with the real iisnode interceptor: stdout `fd` is always 1, so the `f457114` check never fired; journal swallowed its write errors. Second fix on be `fix/new-123-iisnode-real` (own-`write` detection, temp-folder fallback with a printed failure, boot line); NEW-123 NOT VERIFIED until a boot line is on the server | blocked on owner deploy and check (not pushed) | yes |
| 104 | 2026-10-27 | Claude Code (Opus 5.5) | NEW-124: read-only SQL check runner (no mysql client on the server) | be `3c10bee` on `fix/new-124-sql-check-runner`: `src/scripts/run-sql-check.js` + test 54 / 54 (red: module missing); docs commit | blocked on owner run (not pushed) | yes |
| 105 | 2026-10-27 | Claude Code (Opus 5.5) | NEW-127 (P0): live tenant with no schema_migrations; NEW-128 SQL check silent stop; NEW-126 loud check | be `fix/new-127-tenant-schema-baseline`: `1550daf` provisioning / runner (7 tests, red 6/7), `c01873d` NEW-128 (4 tests, red 2/3), `c7344ed` repair tool (13 tests), `81d36ee` health check (7 tests), `3bae0b5` history SQL, `8f16682` route guard entry; full suite 2402/2403 then the guard fixed; docs commit | blocked on owner deploy + repair run (not pushed) | yes |
| 106 | 2026-10-27 | Claude Code (Opus 5.5) | NEW-127 production cause; NEW-129 p017 question | Owner evidence disproved the suspended-renewal guess: a fresh approval on 10/24 ran a build from before `d7d4179` (24-table sync, no migrations, provisioning_state NULL; matched on `f083c0f`). be `f571112` on `fix/new-127-stale-provisioning-proof`: invariant test red 6/8 on `f083c0f`, green 8/8 on main; production check SQL. NEW-129 (p017 vs model NOT NULL) and NEW-130 (no build id at runtime) recorded | blocked on owner (server check, push) | yes |
| 107 | 2026-10-27 | Claude Code (Opus 5.5) | NEW-130 build id; NEW-131 staging guard; leftover local test databases | Dropped the 3 local `*_f083` test databases (owner asked). be `a7892b9` NEW-130 (7 tests, red 2/7) and `44c6b58` NEW-131 (14 tests, red 2/14) on `fix/new-130-build-id-and-staging-guard`, stacked on `fix/new-127-stale-provisioning-proof`. Full suite 235/235 suites, 2424/2424 tests. NEW-132 recorded (web default and pre-REL-ENV mobile builds use the apistaging API) | blocked on owner (check-environment on both sites before deploy, push) | yes |
| 108 | 2026-10-27 | Claude Code (Opus 5.5) | NEW-132 web/CMS API URL required; NEW-133 rate limiter log | web `4de22c3` (13 tests, red 12/12) and cms `342881e` (11 tests, red 10/11) on `fix/new-132-api-url-required`: `next build` stops without `NEXT_PUBLIC_API_URL`; real builds checked both ways. be NEW-133 on `fix/new-130-build-id-and-staging-guard` (2 tests, red 2/2) | blocked on owner (push, build env on the server) | yes |
| 109 | 2026-10-27 | Claude Code (Opus 5.5) | CI fix for the NEW-130 test; NEW-134 resolved platform database name | be `4de4a9c` (test sets PLATFORM_DB_NAME), `05a9472` NEW-134 (12 tests, red 10/12): the guard, check-environment.js, the boot line and the orphan drop use the resolved name and print its source; production name defaults to `gymsera`. Full suite in band with CI env from a clean worktree (no .env) at `05a9472`: 238/238 suites, 2446/2446 tests | pushed be `fix/new-130-build-id-and-staging-guard` | yes |
| 110 | 2026-10-28 | Claude Code (Opus 5.5) | NEW-127 / NEW-134 root cause (owner evidence from the server) | Docs only, be `docs/new-127-root-cause`: spec §13 root-cause section (proven / not proven table; NEW-134 inference corrected: apistaging's value came from its own `.env`; NEW-135 proposed: the guard does not check the tenant host); new runbook `docs/runbooks/production-environments.md` (own databases before staging is turned on, no copied `.env`, checks after every deploy) | blocked on owner (fresh-approval result before closing NEW-127) | yes |
| 111 | 2026-10-28 | Claude Code (Opus 5.5) | NEW-135 staging guard on the tenant server (owner: production tenant host 209.209.42.64) | be `10d6243` on `fix/new-135-staging-tenant-host-guard` (13 tests, red 9/13): staging refuses when its resolved tenant host is `PRODUCTION_TENANT_DB_HOST` (default 209.209.42.64); one tenant-host resolver shared with provisioning; check-environment.js and the boot line print host and source. Full suite in band, CI env, no .env: 239/239 suites, 2459/2459 tests. Runbook updated | blocked on owner (push; fresh-approval result for NEW-127) | yes |
| 112 | 2026-10-28 | Claude Code (Opus 5.5) | Phase 7 production verification (owner evidence), close the NEW-127 incident | Docs only, be `docs/new-127-verified` on `83bdf91`: spec §13 "Phase 7 production verification 2026-10-28" (NEW-127, NEW-124, NEW-123, NEW-134, NEW-135 VERIFIED; BUG-11, BUG-12, BUG-21 list part, BUG-24 VERIFIED on a device; NEW-129 open P3, CI only); status cells updated in the earlier rows; bug ledger; launch-wipe lists test gym GYM-16516973; next prompt P3 | task complete (not pushed) | yes |
| 113 | 2026-10-28 | Claude Code (Opus 5.5) | Owner answers: BUG-21 fully verified, NEW-123 stays verified, R-79 (never infer a tenant database name) | be `docs/new-127-verified`: BUG-21 VERIFIED (list and counts, savayora) in spec §13, ledger, P5 prompt; R-79 in §14; NEW-136 `f6c91b6` (launch wipe read `dbName`, the real column is `db_name`; red 7/9, green 9/9); NEW-137 `ed63fbb` (orphan drop inferred a name from `tenant_code`; red 1/24, green 24/24); `docs/sql/tenant-db-name-before-drop.sql`; launch-wipe and provisioning-failure runbooks read the name before any drop; test gym's database name removed from docs | task complete (not pushed) | yes |
| 114 | 2026-10-28 | Claude Code (Opus 5.5) | Phase 7 P3 (Google Maps, Places, location; R-76) | be `fa8b134` (/places proxy with server key, city/area upsert by place id, p024, tenant 020, coordinate ranges; 23 + 3 tests; full suite 241/241, 2485/2485); app `dc63359` NEW-109 key to build config, `ecb82d2` Become a Host, `ef4c7a1` traveller, `e00da68` branch editors + guard (267 tests x3, analyze no new findings); NEW-138 to NEW-140 recorded; CMS part carried to P9 | task complete (not pushed) | yes |
| 115 | 2026-10-28 | Claude Code (Opus 5.5) | P3 device follow-ups (owner iOS test) and NEW-144 (axios dev-only, iOS sync 500 on production) | be `e0fd34f` (p025 country, autocomplete region/bias; 9 + 3 tests; full suite 243/243, 2500/2500), app `bca5ba4` (hint, city on address search, suggestions visible; flutter test 272/272), be `b0929fd` NEW-144 (axios to dependencies, runtime-dependency test red 2/3 → 3/3; `npm ci --omit=dev` check: axios missing on main, all billing modules resolve with the fix); BUG-26 checked on production, not correct, unchanged (P6); docs `docs/p3-device-followups`; nothing pushed | task complete |
| 116 | 2026-10-29 | Claude Code (Opus 5.5) | Phase 7 P4 (membership plans: visibility, naming, currency; R-80) | be `b163f3e` BUG-05 (19 tests, red 13/19), `d70a984` BUG-09 (6, red 6/6); related suites 37/37 green; full suite 246/246 suites, 2528/2528 tests (be `d70a984`); app `2c39c23` BUG-05 (10), `2e9286c` BUG-09 (7 + guard), `050a625` BUG-33 (6 + guard); flutter test 295/295 x3, analyze 169 before and after; NEW-145 to NEW-150; CMS half to P9 | task complete (not pushed) | yes |
| 117 | 2026-10-29 | Claude Code (Opus 5.5) | Phase 7 P5 (host area after approval: BUG-19, BUG-20, BUG-22, BUG-25; NEW-147) | be `bfdec1b` NEW-147 (4 tests, red 3), `cc9546d` BUG-22 L8 (5, red 5); full suite 248/248, 2537/2537; app `7e35532` BUG-19/20 (9, red 8), `1da6260` BUG-22 (15, red 13 + 2 hang), `6bc1fb5` BUG-25 (5, red 4); flutter test 3x 324/324; NEW-151 to NEW-157; NEW-145 to NEW-150 mapped with prompt lines | task complete |
| 118 | 2026-10-29 | Claude Code (Opus 5.5) | Phase 7 P6 (traveller discovery: BUG-26 to BUG-30, NEW-145, NEW-138, NEW-139 traveller part) | be `ccaf07b` (11 tests, red 9), `4f021af` (1, red 1); backend full suite 249 / 249 suites, 2549 / 2549 tests (be `4f021af`, local Docker MySQL 5.7, `DISABLE_REDIS=true`, in band); app `835d060` (9 tests, red 8; flutter test 333/333 x3; analyze 168 vs 169); web `e05a6e0` (Vitest 3 red 3, Playwright 1 red; vitest 135/135, tsc, lint, build); BUG-30 cause found in production photo data; docs `docs/p6-traveller-discovery`; nothing pushed | task complete |
| 119 | 2026-10-30 | Claude Code (Opus 5.5) | Phase 7 P7a (booking and payment: BUG-31, BUG-34, BUG-35, NEW-150, NEW-159; items 4, 5) | be `c9de1e4` (12 tests, red 9; related suites 10 / 10, 61 / 61; full suite: not yet clean on this machine: run 1 (be `c9de1e4`, local Docker MySQL 5.7, `DISABLE_REDIS=true`) 249 / 250 suites, 2547 / 2561 tests; the one failing suite, new-35 re-auth (14 tests, routes P7a does not touch), passes alone 14 / 14. Run 2 ran on battery and degraded into 30 s hook timeouts (16 suites) and was stopped; all 23 suites that failed in either run pass one by one (247 / 247). GitHub CI runs the full suite; a clean local run on mains power is still owed); app `ff8d8a0` (10 tests, red 9 / 9; `flutter test` 3x 343 / 343; analyze 168 = master); new NEW-163 to NEW-165 | task complete | yes |
| 120 | 2026-10-30 | Claude Code (Opus 5.5) | Read-only reviews (branch delete/move; subscription lifecycle), then Phase 7 P5b (branch lifecycle, R-81 revised) | be `f22e9b4` item 1 NOT REPRODUCED (11 tests), `9e3e231` item 8 (4, red 4), `116c78d` items 3/4/5 (16, red 10/15), `276719b` item 2 (16 + 3, red 12/15), `9706b1a` item 7 (5, red 4), `c09ad61` item 6, `4f02922`; full suite 255 / 255 suites, 2599 / 2599 tests (29 min, mains power); app `f3d5078` item 8 (3, red 3), `538e538` items 2/3/6/7 (10, red 9); flutter 341/341; NEW-166 to NEW-178 | task complete | yes |
| 121 | 2026-10-30 | Claude Code (Opus 5.5) | Phase 7 P7c (subscription lifecycle, R-82; items 1 to 9; pause-vs-lock rule with P5b) | be `15c2e97`..`cee0378` (8 commits, new tests 10 files / 45 tests, each red before green except the p7c-10 guard); related suites green; full suite after the rebase onto main with P5b 266 / 266 suites, 2656 / 2656 tests (32 min, mains power); app `d25b0fb` (5 tests, red 4/5; `flutter test` 356 / 356 x3 after the rebase; analyze 168 = master); new NEW-179 to NEW-183 | task complete | yes |
| 122 | 2026-10-31 | Claude Code (Opus 5.5) | CI red on P8 (why-not-live parse error after merge `ef72b38`) | be fix/p8-copy-brand-sweep: script and test restored to `13f6e32` (R-83); full suite 274 / 274 suites, 2690 / 2690 tests; pre-push checklist added to §1 | task complete | yes |
| 122 | 2026-10-30 | Claude Code (Opus 5.5) | Pre-P8 small items (NEW-181; NEW-180 read-only check and guard; why-not-live script) | be `0e84e34` NEW-181 (red 2/3), `21c13e7` NEW-125 found live (200) and fixed (red 2/3), `eb72c4e` why-not-live (12 tests, red: no module); CMS `8bcad4e` (red 5/6; vitest 499 / 499), web `0085767` (red 2/3; 138 / 138); related be suites 8 / 8 (78); new NEW-184 (P2, decision) | task complete |
| 123 | 2026-10-30 | Claude Code (Opus 5.5) | Phase 7 P8 (copy, brand, fake data; R-83; My Subscription entry) | be R-83 `e7baa90`, NEW-146 `619d16d`, NEW-168 `3912524`, R-78 `96643e1`, brand `1a40338`, why-not-live `13f6e32`; app 12 commits (`91d731a`..`89b28c4`); CMS `73a46be`, web `a233ebb`; every fix red before green; full be 2690 / 2690; app 386 x3; new NEW-185..188 | task complete |
| 124 | 2026-10-31 | Claude Code (Opus 5.5) | Phase 7 P9 (CMS and website parity; owner scope NEW-140, 158, 167, 180, 185, visible_plan_required copy; R-84 to R-86) | be 5 commits (new suites 5, each red first); CMS 5; web 5; app 3; backend full 278 / 278 suites, 2715 / 2715 tests (41 min, mains power, local Docker MySQL, DISABLE_REDIS=true, at be `d8abe69`); app 392 x3, CMS 528, web 152; NEW-189 to NEW-193 | task complete (not pushed) | yes |
| 125 | 2026-11-02 | Claude Code (Opus 5.5) | Phase 7 P9b (rest of BUG-37: item 0 old builds, NEW-112, R-80 / BUG-24, Team, branch states, BUG-29, BUG-31, NEW-193, NEW-192) | be 4 commits, CMS 8, web 2; every fix red first; be full 281 / 281, 2727 / 2727; CMS 565, web 159, Playwright 27 + 4, security 9 + 15; new NEW-194 to NEW-199 (194, 195, 199 fixed) | task complete (not pushed) | yes |
| 126 | 2026-11-03 | Claude Code (Opus 5.5) | Hotfix NEW-125 on CMS and website (iisnode log folder served, owner saw 200) | CMS `88d64e1`, web `e51353c` (6 tests each, red 3/6); CMS 571 / 571, web 165 / 165, tsc, lint, build pass; tracked iisnode logs untracked; not deployed | task complete (not pushed) | yes |
| 127 | 2026-11-03 | Claude Code (Opus 5.5) | Phase 7 P10 (release gate, owner items 1 to 9; R-87, R-88) | be 11 commits, app 6, CMS 2, web 2, each fix red first; be 289 / 289, 2786 / 2786; app 414 x3; CMS 573; web 167; NEW-200 to NEW-211 | task complete (not pushed) | yes |
| 128 | 2026-11-03 | Claude Code (Opus 5.5) | Phase 7 P10b (NEW-207, NEW-203, NEW-196 / R-89, NEW-200, NEW-204 + NEW-206 / R-92, NEW-208 / R-90 / R-91; R-71 extended; NEW-210 / R-93) | be 11 commits, CMS 3, web 2, app 2, each fix red first; NEW-212 and seeder bug found by lint and fixed; be 298 / 298, 2833 / 2833; 2027-01-02 run 296 / 297 (openssl artifact); CMS 593 + PW 29 + sec 9; web 180 + PW 4 + sec 15; app 426 x3, analyze 159; release builds compile | task complete | yes |
| 129 | 2026-11-04 | Claude Code (Opus 5.5) | Phase 7 P7b (NEW-217 / R-94 payout accounts per tenant with organization override, p027 plan + dry run; NEW-213) | be `18d26f9` (23 + 6 new tests, red 22 / 23 first), CMS `2f2ebf6` (red 19 / 19 first), app `08bb278` (red 3 / 3 first); be 300 suites / 2864 tests, CMS 596, app 429 x3; NEW-218 to NEW-221 | task complete |
| 130 | 2026-11-05 | Claude Code (Opus 5.5) | Phase 7 P9c (A proofs, B web subscribe, C web maps, D host plan payment by bank transfer / R-95, E channel matrix) | be 8 commits, CMS 3, web 2, app 1, each fix red first (E: gap coverage); p028; be 306 / 306 suites, 2912 / 2912 tests (one guard fix re-run); CMS 618 + PW 29 + sec 9; web 193 + PW 4 + sec 15; app 433 x3, analyze 159; NEW-222 fixed, NEW-223 to NEW-226 | task complete (not pushed) | yes |
| 131 | 2026-11-07 | Claude Code (Opus 5.5) | Phase 7 P9d (NEW-225 server check before store purchase, NEW-224 unused bank days warning / R-96, NEW-223 poster stored) | be `08fcc53` (red 17 / 20), `e41eb92` (red 5 / 7); app `08a678f` (did not load before); be 308 / 308, 2939 / 2939; app 442 x3, analyze 159; NEW-227 | task complete (not pushed) | yes |
| 132 | 2026-11-07 | Claude Code (Opus 5.5) | Phase 7 P11 (app release candidate: A NEW-218, B NEW-227, C NEW-221, D build-22 checklist, E NEW-220 removal plan) | app `1bb7a8d` (red 5 / 5), CMS `d13f53b` (red 1), be `8d1b588` (red 5 / 11); be 309 / 2950, app 447 x3, analyze 159, CMS 619 + PW 29 + sec 9; new NEW-228 (P1 security, owner), NEW-229, NEW-230 | task complete | yes |
| 133 | 2026-11-10 | Claude Code (Opus 5.5) | ZKTeco Push devices Phase 0 spike (capture server, device checklist; spec on `docs/zkteco-push-spec`) | be `spike/zkteco-phase0`: capture server + 54 tests, checklist; nothing deployed, no database | blocked (owner runs the device checklist) | yes |
| 134 | 2026-11-10 | Claude Code (Opus 5.5) | ZKTeco Push devices Phase 1 (protocol, device registry, host routes, CMS screens) | be 5 commits, CMS 1; every test red first; be full 315 / 318 then fixes re-run green (staging-script: no mysqldump locally); CMS 654 + PW 33 + sec 9 | task complete (not pushed) | yes |
| 135 | 2026-11-10 | Claude Code (Opus 5.5) | ZKTeco Push devices Phase 2 (sync engine) | be 5 code commits + docs on `feat/zkteco-phase2`; migration 023; 9 new test files; NEW-237 | task complete | yes |
| 136 | 2026-11-10 | Claude Code (Opus 5.5) | ZKTeco Push devices Phase 3 (manual push, member screens; be + CMS) | be 4 code commits + docs on `feat/zkteco-phase3` (migration 024, 4 new test files, red 36 / 40 and a suite that did not load before); CMS `f3ac486`; be full 331 / 332 (staging-script: no mysqldump); CMS 660 + PW 43 + sec 9 | task complete (not pushed) | yes |
| 137 | 2026-11-10 | Claude Code (Opus 5.5) | ZKTeco Phase 3 follow-up: rebase on `f8b5ae0`, push be and CMS, CI timing fix and NEW-237 outcome in §13 | be device suites + guards 414 / 414, lint 0 errors; CMS Vitest 660, Playwright 43; runbook conflict resolved (both sections kept) | task complete (pushed, not merged) | yes |
| 138 | 2026-11-10 | Claude Code (Opus 5.5) | ZKTeco Push devices Phase 4 (import from GymBioSync, cut-over, token enforce, move, hardening; be + CMS) | be 5 code / test commits + docs; CMS 1; red first for each fix; be device + guards 41 / 41 (640), push load 3.8 s; CMS 680 + PW 48; NEW-238, NEW-239 | task complete (not pushed) | yes |
| 139 | 2026-11-11 | Claude Code (Opus 5.5) | ZKTeco Phase 4 follow-up: required GymBioSync question, full be suite, lint | be `b64c624`, `ad751c2`, `38783ff`; CMS `f583264`, `d0fe607`; full be 3419 / 3423, then fixes; device + guards 43 / 43 (651) | task complete (not pushed) | yes |
| 140 | 2026-11-11 | Claude Code (Opus 5.5) | ZKTeco Phase 0: first real-device capture analysed (T&A PUSH, no registry); capture server + checklist tests (h) to (l) | be `chore/zkteco-phase0-att-capture` 1 commit; capture-server test 77 / 77 (red 20 / 77 first); lint clean | task complete (not pushed) | yes |
| 141 | 2026-11-11 | Claude Code (Opus 5.5) | NEW-240: push load test "socket hang up" in CI (cause, fix, gym impact) | reproduced on efficiency cores and docker --cpus 1 / 0.25; red 2 / 2 on main; full be 339 / 340, 3423 / 3425 (staging-script only) | task complete (not pushed) | yes |
| 142 | 2026-11-12 | Claude Code (Opus 5.5) | ZKTeco Phase 5: T&A PUSH (`DeviceType=att`) devices, be + CMS | be `d0c0cba`, `6ad3447`, `493df11` + docs commit; CMS `68335d8`; red first (19 / 22, 25 / 26, CMS 6 / 6); zkteco + migration 706 green; full be suite 341 / 343 suites, 3497 / 3500 tests (2077 s): `staging-script` 2 (no `mysqldump` on this Mac, as before) and `sec-16-sql-guard` 1 (two new statements built SQL from text; rewritten as fixed statements, guard and all 31 zkteco suites, 509 tests, green after); CMS 688 + PW 9 | task complete (not pushed) | yes |
| 143 | 2026-11-12 | Claude Code (Opus 5.5) | NEW-241: live feed shows device local time labelled as UTC (read-only investigation, then fix) | be `fix/zkteco-live-feed-local-time` (fix + test + §13), CMS same branch (test + type docs); red 3 / 3 first; zkteco suites UTC 492 / 493 (load-test timing flake, green alone ×2) and Chicago 493 / 493; CMS 690 | task complete (pushed, no PR) | yes |
| 144 | 2026-11-12 | Claude Code (Opus 5.5) | NEW-242: T&A import read 32 of 358 users (read-only analysis, then "Read all users again" + 503 on staging failure) | be + CMS `fix/zkteco-att-import-reread`; red first (be 12 / 15, CMS 8 / 9); zkteco + guards UTC and Chicago 40 / 40 suites, 584 / 584 each; CMS 699 UTC, 696 / 699 Chicago (NEW-243, also on main) | task complete (pushed, no PR) | yes |
| 145 | 2026-11-13 | Claude Code (Opus 5.5) | NEW-244: CMS Members Status showed the account, not the plan (read first, then fix be + CMS) | be + CMS `fix/cms-member-plan-status`; red first (be 10 / 13, CMS 4 / 4); be related suites + guards 29 / 29, 255 / 255; CMS 703, tsc, lint, build, PW devices 10 / 10 | task complete (pushed, no PR) | yes |
| 146 | 2026-11-14 | Claude Code (Opus 5.5) | NEW-248: checklist (i) on the SpeedFace with the owner (capture server, PIN 9001), then the fixes | be `fix/zkteco-att-userinfo-form`: USERINFO default (a), att audit by USERINFO query (b), results by ID guard (c), device admins never written + tenant migration 027 (d, R-101); red first (2 / 5, 3 / 5, 6 / 7); full suite 3563 / 3566 (staging-script 2, no mysqldump; new-127 1, fixed); lint:src 0 errors; pushed, no PR | task complete | yes |
| 147 | 2026-11-14 | Claude Code (Opus 5.5) | NEW-250: staff Cancel / Freeze 404 in CMS and app (read-only diagnosis, then fix be + CMS + app); NEW-251 CMS Renew recorded | be `af50fcd`, CMS `55196bf`, app `80aa5b5` + be docs commit; red first (be 14 / 19, CMS 4 / 4, app does not compile); R-102 | task complete | yes |
| 148 | 2026-11-14 | Claude Code (Opus 5.5) | NEW-253: refunds on subscription cancellation (investigate, R-103 decisions, then be + CMS + app); NEW-252 refund money math | be `6b448fd` NEW-252, `2ef75d0` NEW-253 (migration 028), CMS `8258e95`, app `7dfb8a1`; red first (be 5 / 6 and 27 / 28); be full suite 3618 / 3619 then the one fixed (76 / 76), lint:src 0 errors; CMS 721 / 721 + build; app 486 | task complete | yes |
| 149 | 2026-11-15 | Claude Code (Opus 5.5) | Launch wipe preparation (read-only, docs only; no production connection, nothing run) | be `docs/launch-wipe-runbook` from `main` `54fc742`: `docs/runbooks/launch-wipe.md` rewritten (Windows / IIS / MySQL 5.7 ordered runbook with expected output, data inventory and keep list, R2 public + private prefixes, mysqldump backup + staging restore drill, first-day sequence, device clearing A vs B); new read-only `docs/sql/launch-wipe-inventory.sql` (run-sql-check guard accepts it; not run on a database); R-104 (device menu "Delete all data"); found: the dry run never opens the tenant admin connection (precondition 3.4 added), `removeUnmatched: true` has no test; pushed; PR not opened by the agent (no `gh` CLI on this machine), owner opens it | task complete | yes |
| 150 | 2026-11-15 | Claude Code (Opus 5.5) | Build 22 store-readiness audit (Apple / Google), NEW-255 blocker fixes, NEW-256 write-up, Part B build | app `5ab0f14` on `chore/build-22`; be `fix/r96-neutral-plan-copy` `6267eda` + this docs commit; IPA (build 23 after export) and AAB (22) built and checked; app 488 / 488; be affected suites 59 / 59 (red 1 / 22 first) | task complete | yes |
| 151 | 2026-11-16 | Claude Code (Opus 5.5) | NEW-256 report / block / word filter (be, app, CMS, web); NEW-257 security fix; NEW-258 recorded | be `25188b3`, `3bf2710` + docs; app `58bc306`, `a9f9c3e`; CMS `01f97b9`; web `876608c`; app 502 / 502, CMS 731, web 198, be targeted 48 + chat 247 | (open) | (open) |
| 152 | 2026-11-16 | Claude Code (Opus 5.5) | NEW-259 / NEW-260 / NEW-261 (area restriction, password message, CMS area count), R-107 | be `08385f1`; CMS `1648473`, `3904c53`; app `88a8144`, `3893c54`; be 3663 / 3668 (see §13), CMS 733, app 510 | task complete | yes |
| 154 | 2026-11-16 | Claude Code (Opus 5.5) | NEW-265 plan (read-only), then Part A day 1: API contract in spec §13, R-108 in §14 | — (contract only; waiting for approval) | blocked on owner (contract approval) | yes |
| 155 | 2026-11-16 | Claude Code (Opus 5.5) | NEW-265: read-only host-flow review (origin/main, origin/master), then contract revision 2 (spec §13 A1 to A9, R-109) | — (contract only; waiting for approval) | blocked on owner (contract approval) | yes |
| 156 | 2026-11-16/17 | Claude Code (Opus 5.5) | NEW-265 Part A server part (contract approved), then R-110: NEW-266 (be + app) and NEW-265 CMS part | NEW-265 Part A server part (p032, area requests, A4 writes / reads, admin queue, carry-over, discovery); 88 new tests | blocked on owner (server part approval) | yes |
| 157 | 2026-11-18 | Claude Code (Opus 5.5) | Build 26: NEW-267 (step 6 grey overlay) and R-112 (brand name) | app `a4eb24f`, `cc037b6`, `a69f104`, `bfc8bd4` (557 / 557); be `b56e474`, `051f301`, `fcad4c6` (full 3783 / 3787, known failures only); CMS `9103362` (763) | task complete | yes |
| 158 | 2026-11-19 | Claude Code (Opus 5.5) | Apple purchase after the launch wipe (owner): read-only diagnosis, then NEW-276 to NEW-278 (be) and NEW-279 / NEW-280 + build 27 (app) | be `71669b1`, `8fbcef3`, `6058b22`; app `6b5d29d`, `b7aae6d`, `f335609`; sandbox-on-production analysis in §3 | task complete | yes |
| 159 | 2026-11-19 | Claude Code (Opus 5.5) | R-114 / NEW-281 (sandbox plans, be + CMS, pushed); build 27 (R-115): NEW-282 (be + app), NEW-283 (be), NEW-284, NEW-285 (app) | be `542beb8`, `95698f5`, `7163283`; CMS `531ef9d`; app `4037af8`, `89e0033`, `d32eadf` | context checkpoint, R-113 next | yes |
| 160 | 2026-11-19 | Antigravity | Build 27: R-113 opening hours (H1-H7 complete) server schema/contract/endpoints/audience-filter + tenant migration 029 + app full week editor, closed toggle fix, Sunday default fix (NEW-270..272), real week schedule + Open now badge on gym detail, slot tags UI chips, discovery audience filter | be `feat/r-113-server` (`a2fb704`, `3d7bf8f`, spec `e43f2a6`): 46 / 46 tests green, pushed; app `feat/build-27` (`332043d`, `2e579af`): 594 / 594 tests green (12 regression tests in `test/regression/r_113_hours_test.dart`), analyze clean, pushed; additive deploy note (migration 029 first, touch web.config, never iisreset) | task complete | yes |
| 161 | 2026-11-20 | Claude Code (Opus 5.5) | Read-only review of build 27 R-113 (sessions 159 and 160) in detached scratch worktrees | — (review only: be full suite 3841 / 3850, 7 new SEC-06 failures from R-113; app 594 / 594; ranked problems and fix list to the owner) | blocked on owner (review approval; given 2026-11-20 as R-116) | yes |
| 162 | 2026-11-20 | Claude Code (Opus 5.5) | R-113 review fixes (R-116): (a)-(f) | be: NEW-288 (SEC-06 fixtures; full suite 3848 / 3850, 2 ZKTeco latency tests green alone), NEW-292 (+ read-only precheck script), NEW-293 (H7 tests), docs (H9 restored + correction, R-113 status, NEW-270..273 rows, "Open now" ~2 min, R-116 dates); app: NEW-290 (multi-slot editor, NEW-272, userFacingMessage), NEW-291 (detail tags, opened branch); app 603 / 603. Cleanup: `backup/stray-2bc6d96-r113-handoff`. All local, not pushed | task complete (waiting on device check and owner server checks) | yes |
| 163 | 2026-11-20 | Claude Code (Opus 5.5) | Owner 2026-11-20: rebase be `feat/build-27` + `feat/r-113-server` onto `origin/main` and push; NEW-294, NEW-295; build 27 candidate (IPA + AAB); disk cleanup (owner-approved list) | be rebased (docs-only conflicts), full suite 3878 / 3880 (2 ZKTeco latency tests green alone), both pushed (`--force-with-lease`); app `69ddf9f`, `8575b4a` pushed, 605 / 605; IPA 1.0.0 (27) + AAB versionCode 27 checked; disk full once mid-session (two void suite runs, Docker restarted) | task complete (owner: deploy server, then phone test) | yes |
| 164 | 2026-11-20 | Claude Code (Opus 5.5) | R-117: read-only investigation of the step 3 hours 422, then the approved fixes (NEW-296 to NEW-301) | be `b74b53f` NEW-296 message, `bad51d9` NEW-297 createListing pair (full suite 3887 / 3889, 2 ZKTeco latency green alone); app `53b615f` NEW-298..301, `83ef02f` NEW-297 app (625 / 625, analyze 156); be branch pushed for a PR, app pushed; version bumped to 1.0.0+28 (`ad5f703`, owner) and the candidate rebuilt as build 28 (IPA 28 without Xcode renumbering, AAB versionCode 28), not uploaded | task complete | yes |
| 165 | 2026-11-22 | Claude Code (Opus 5.5) | R-119: spec revision with owner answers, decision log (R-118 cancelled, R-119), brandByline check, NEW-302, P1 backend (NEW-303) | docs `d961e25`; NEW-302 `7f9dc17`; P1 `feat/enterprise-p1` to `7f7b21b` (NEW-303a-d) | on hold by owner (R-120: P1 redone in the new names) | yes |
| 166 | 2026-11-22 | Claude Code (Opus 5.5) | R-120: read-only naming report and data dictionary; then docs branch with the decisions, API contract v2, server renames (NEW-304 onward) | (in progress) | (open) | |
| 167 | 2026-11-24 | Claude Code (Sonnet 5.5) | R-120: contract A3 addendum, NEW-307 fixes and green full suite, NEW-308 option S | docs `70ad421`; be `4ccff00` NEW-307, `d013038` NEW-308. Ended because: stop point after NEW-308 |
| 168 | 2026-11-24 | Codex (GPT-6) | R-120 NEW-303 M1 attempt | Local MySQL container responsive; baseline full suite at `69891f8` stopped after ~29 minutes (bug-09 assertion; cap-08 timeout and MySQL metadata lock). M1 WIP uncommitted and untested; no push. | blocked by full-suite prerequisite | yes |
| 169 | 2026-11-25 | Codex (GPT-6) | BUG-09/F2 baseline repair and NEW-303 M1 resumption | BUG-09 fix `0f01ebe`, focused 20/20; ZK-P2 month-boundary test `43e5b76`, focused 15/15; full suite 385/385 files and 3931/3931 tests. M1 WIP restored. Initial affected files 9/11 and 73/76; two corrected files 9/9; broader flow run 11/29 files and 247/304 tests. Paused under bigger-than-expected rule with all WIP and stash preserved. | task expanded; owner report | yes |
| 170 | 2026-11-25 | Codex (GPT-6) | NEW-303 M1 triage, M1a response shapes, M1b FirstBranch | M1a `03ba638`, M1b `41db4a0` pushed; original 57 classified A with contract citations; M1b affected 24/24 files, 299/299 tests; final full suite 387/387 files, 3940/3940 tests. | milestone complete | yes |
| 171 | 2026-11-25 | Codex (GPT-6) | NEW-303 M2 business KYC, approval gates, verification, review queue | M1b defect provenance recorded in nine lines; M2a schema `4ad61f1`. | usage limit | |
| 172 | 2026-11-25 | Claude Code (Sonnet 5.5) | NEW-303 M2 (took over from Codex) | M2, M2d (R-121) and M3 pushed; backend for NEW-303 done | task complete | yes |
| 173 | 2026-11-30 | Claude Code (Opus 5.5) | Sign-up Verify banner, intro artwork, intro once | NEW-313 `62020ae` (reproduced on local API, root cause `otp_provider.dart:18`), NEW-314 `4c58b6d`, NEW-316 `6c0b35d`, NEW-315 recorded; app suite 669/669 | task complete | yes |
| 174 | 2026-11-30 | Claude Code (Opus 5.5) | Host journey fixes (photos, notifications, admin realtime, resume) | NEW-317 `d6eb94d`, NEW-322 `c352b93`, NEW-318 `4b1528a`, NEW-319 `20ab545`, NEW-320 `b7e79a1`, NEW-323 `c68f640`, NEW-321 `0666619` (R-122), contract A4 `3a6e8f9`; full suite 393/409 (16 env/known, re-run green) | task complete | yes |
| 176 | 2026-12-02 | Claude Code (Sonnet 5.5) | Member cancel: host notification, public refund policy, cancel preview | NEW-336 `0ee19ea`, NEW-337 `e36120e`, NEW-338 `57bf8b6`, NEW-339 recorded; related suites green; full suite void (disk full) | blocked (disk space) | yes |
| 192 (Agent A) | 2026-12-03 | Claude Code (Sonnet 5.5) | Agent A, joining fee correction | NEW-414 | task complete | yes |
| 193 (Agent A) | 2026-12-03 | Claude Code (Sonnet 5.5) | Joining fee correction: organization by code | NEW-415 | task complete | yes |
| 176 (cont.) | 2026-12-02 | Claude Code (Sonnet 5.5) | NEW-339 staff read host notifications; test database repair | NEW-339 fixed with 7 tests; related files 39/39, 255/255; NEW-345 recorded | task complete | yes |
| 176 (cont.) | 2026-12-02 | Claude Code (Sonnet 5.5) | NEW-345 staff-role rows, NEW-344 refund decision ids | both fixed with tests that fail on the old code; related files green | task complete | yes |
| 177 (Agent A) | 2026-12-02 | Claude Code (Sonnet 5.5) | Verified badge notifications, team invite / payout alert metadata, 422 field list | NEW-350 to NEW-353 fixed and tested; NEW-354 recorded; branch pushed | task complete |
| C1 | 2026-12-02 | Claude Code (Sonnet 5.5), Agent C | CMS round 1 | NEW-400, NEW-401, NEW-402, NEW-403, NEW-404 | task complete | yes |
| 178 (Agent B) | 2026-12-02 | Claude Code (Sonnet 5.5) | Host ops round 1: plan fields, verified badge banner, field names on 422 | NEW-370 to NEW-374; app and server branches pushed | task complete | yes |
| 179 (Agent A) | 2026-12-02 | Codex (GPT-5) | Host ops round 2: joining fee, traveller start date, member photo, recurring expenses, NEW-354, read-only plan audit | NEW-354 to NEW-359 complete; branch pushed, no PR | task complete | yes |
| 180 (Agent B) | 2026-12-02 | Claude Code (Sonnet 5.5) | Host ops round 2, app: joining fee, start date, member photo, expense edit, draft review | NEW-375 to NEW-379; app branch and docs pushed | task complete | yes |
| C2 | 2026-12-02 | Claude Code (Sonnet 5.5), Agent C | CMS round 2 | NEW-405 to NEW-409 | task complete | yes |
| 181 (Agent A) | 2026-12-02 | Claude Code (Sonnet 5.5) | Host ops round 2b: staff-request waiver, payment amount, contract, attendance fields | NEW-360, NEW-361, NEW-363 fixed; NEW-362 not reproduced; NEW-364, NEW-365 open; branch pushed, no PR | task complete | yes |
| 182 (Agent B) | 2026-12-02 | Claude Code (Sonnet 5.5) | Host ops round 2b, app: waiver on payments and requests, attendance endpoints, photo route | NEW-380 to NEW-383; app branch and docs pushed | task complete | yes |
| 183 (Agent B) | 2026-12-02 | Claude Code (Sonnet 5.5) | App: Activate (No Payment) gated by payments.verify | NEW-384; app branch and docs pushed | task complete | yes |
| 184 (Agent A) | 2026-12-02 | Claude Code (Sonnet 5.5) | Host ops round 2c: pending-payment amount, cross-branch access, attendance contact details, activate permission | NEW-364 to NEW-368 fixed; branch pushed, no PR | task complete | yes |
| 185 (Agent B) | 2026-12-02 | Claude Code (Sonnet 5.5) | App: 422 amount_below_expected on payment screens | NEW-385; app branch and docs pushed | task complete | yes |
| 186 (Agent C) | 2026-12-02 | Claude Code (Sonnet 5.5) | CMS: My Committee page, form, schedule, payments, payout, archive | NEW-450 to NEW-452; CMS branch and docs pushed; server contract not yet available | task complete | yes |
| 187 (Agent A) | 2026-12-03 | Gemini | Server: My Committee personal tracker (migration 033, `/host/committees`, `committee.manage`, reminder cron, separation tests, A11) | NEW-410, NEW-411, R-142, contract A11; branch `feat/my-committee` pushed (`ae0a809`), no PR | task complete | yes |
| 188 (Agent C) | 2026-12-03 | Claude Code (Sonnet 5.5) | CMS: align My Committee with A11; edit and remove payments; show refusals | NEW-453; CMS branch and docs pushed | task complete | yes |
| 189 (Agent A) | 2026-12-03 | Gemini | Server: My Committee Round 3b (min 2 participants, non-future dates, payout re-record, weekly/monthly dueDay precision, Windows PowerShell migration 033 runbook) | NEW-412, R-143, A11 updated, `docs/runbooks/committee-migration-033.md`; branch `feat/my-committee` pushed (`5cd4e9f`), no PR | task complete | yes |
| 190 (Agent A) | 2026-12-03 | Gemini | Server: CI shard 1 & 3 fixes (`new-207` future dates in `new-364/365/368/369/410`, `new-206` `.env.example`, `new-303-m1a` deepLink, `new-303-m3` m32 check, `new-127-fresh-approval` 55 tables) | NEW-413; branch `feat/my-committee` pushed, no PR | task complete | yes |
| 191 (Agent B) | 2026-12-03 | Claude Code (Sonnet 5.5) | App: My Committee (menu, list, form, detail, payments, payout, reminders, separation test) | NEW-430 to NEW-436; app `feat/my-committee` and docs `docs/my-committee-app` pushed, no PR | task complete | yes |
| 192 | 2026-12-03 | Codex (Codex API + GPT-5) | NEW-420 membership ledger | Read-only audit completed; implementation in progress | work in progress | no |
| 193 | 2026-12-04 | Codex (Codex API + GPT-5) | NEW-420 CI failures: legacy reject compatibility, own request visibility, reactivation migration safety | Code fixes and regression tests complete; focused 35/35; shard 1 green, shard 2 green with CI env, shard 3 one local ZKTeco timing failure; lint 0 errors | task complete | yes |
| 194 | 2026-12-04 | Codex (Codex API + GPT-5) | NEW-423.1 payment notification crash | Rejection now uses tenant subscription models; focused regression 2/2; `8cd4147` | task complete | yes |
| 195 | 2026-12-04 | Codex (Codex API + GPT-5) | NEW-423.2 collection method/day/closed-day | Single and batch collection fixed; focused regressions green; `a0269d5`, `9bd63a7` | task complete | yes |
| 196 | 2026-12-04 | Codex (Codex API + GPT-5) | NEW-423.3 lifecycle guards and void status | Implemented and focused regression 5/5; `7e2ef64` | task complete | yes |
| 197 | 2026-12-04 | Codex (Codex API + GPT-5) | NEW-423.8/9/11 close approval, entries, totals, wording | Implemented; focused ledger + notification tests 27/27; `32826f1` | task complete | yes |
| 198 | 2026-12-04 | Codex (Codex API + GPT-5) | NEW-423.4/6/7 member identity, verifier attribution, lookup | Implemented; focused 39/39 and migration runner 1/1; `e40507a` | task complete | yes |
| 199 | 2026-12-04 | Codex (Codex API + GPT-5) | NEW-423 batch collection, contract A12.1, migration 035 runbook, CI verification | Batch transition fixed and documented; lint:src 0 errors; shard run stopped after shard 1/2 exceeded local runtime budget | task complete; shard 3 not run | yes |
| 200 | 2026-12-04 | Codex (Codex API + GPT-5) | NEW-423 pushed branch, CI shards, legacy migration/refund compatibility | Pushed through `bd3dd7d`; shard 1 failures fixed (legacy VARCHAR migration, stale contract fixtures, refund/void semantics); shard 2 148/148 and 1230/1230 green; shard 3 147/148 and 1591/1592 with only allowed ZKTeco timing failure; read-only backfill report now handles pre-035 schemas | task complete | yes |
| 201 | 2026-12-04 | Codex (Codex API + GPT-5) | NEW-423 pre-035 report proof | Added `new-423-backfill-report.test.js`: simulated 034 schema with no verifier/creator columns, one SELECT-only query, zero changes; 1/1 passed | task complete | yes |
| 202 | 2026-12-04 | Codex (Codex API + GPT-5) | NEW-423 migration-035 baseline probe | Added baseline probe for migration 035 (ENUM requires CANCELLED; VARCHAR legacy shape accepted); NEW-127 repair regression 13/13 passed | task complete | yes |
| 194 | 2026-12-04 | Claude Code (Sonnet 5.5) | NEW-420 app (members, requests tab, ledger, close day) | NEW-420 app; gyms_era `feat/new-420-app` and docs `docs/new-420-app` pushed, no PR | task complete | yes |
| 197 | 2026-12-04 | Claude Code (Sonnet 5.5) | NEW-423 app (flags, collection method, ledger entries, member status) | App and docs pushed, no PR; server merge blockers reported | task complete | yes |
| 203 | 2026-12-04 | Codex (Codex API + GPT-5) | NEW-423 hotfix from main `3c7f146` | Fixed status collision, caller-scoped capability semantics, ledger permissions/PII, duplicate pending payments, member status, and report CLI; updated A12.1/runbook/spec; focused 47/47; isolated MySQL run removed; branch not yet pushed | task complete; owner review/push remains | yes |
| 204 | 2026-12-04 | Codex (Codex API + GPT-5) | NEW-423 items 7/8 completion | Added 044f6fc compatibility fixtures and real-route HTTP matrix (`a6f7603`); matrix 6/6, NEW-244 clean-main comparison 14/14, deliberate old-bug proof runs failed as expected; docs updated | task complete; push remains | yes |
| 205 | 2026-12-04 | Codex (Codex API + GPT-5) | NEW-423 hotfix round 2 | Staff cash collection/ledger visibility, duplicate-payment lock, action permissions, recursive PII removal, legacy status mapping, report extensions, and real-route regression coverage committed as `ca9a6d5`; round 2 5/5, compatibility matrix 6/6, report 2/2, PAY-04 5/5, lint 0 errors; clean `044f6fc` front-desk case fails with `PENDING` | task complete; branch push pending | yes |
| 206 | 2026-12-07 | Codex (Codex API + GPT-5) | NEW-423 round 13 immutable payment-period guard | Added nullable period columns in tenant migration 035 and populated membership payment paths; removed updatedAt/timestamp inference. Exact HTTP cases fail 3/3 on `b11e5e0` and pass 3/3 on the fix; round9/10/11/12 and NEW-40 individual suites pass; migration tests 9/9; lint 0 errors | task complete; push pending | yes |
| 207 | 2026-12-08 | Codex (GPT-5) | NEW-425 action parity, waiver permission, back-dated start | Read-only Step 0 audit; added additive action contract, collection preview, combined collection/verification, back-date rules, waiver/start-date reason guards, report waived total, API/runbook/change docs; focused regression 2/2; lint 0 errors (existing warnings only) | implementation in progress; full matrix and 3 shards pending | no |
| 208 | 2026-12-08 | Codex (GPT-5) | NEW-425 WIP checkpoint | Commit `971d98b`; isolated MySQL 3311 removed after NEW-423 round-3 30/30 and NEW-364 8/8; no production/shared DB used | WIP committed; continue matrix and shard verification | no |
| 209 | 2026-12-08 | Codex (GPT-5) | NEW-425 Owner mutating HTTP matrix | Added real record, collect-and-verify, and activate-without-payment cells across six dates × waiver dimension, no-body compatibility, pool-3 fixture isolation, and exact denied-cell no-mutation assertions. Fixed requested payment-period propagation, start-date audit reason, and deferred activation in collect-and-verify; `953472c`. Local 37/37; c393ff4 baseline 3/37 passed. | Owner slice complete; continue remaining role/action slices and CI | yes |
| 210 | 2026-12-08 | Codex (GPT-5) | NEW-425 Owner remaining actions | Added real cancel, batch collect, host renewal, new-member approval, renewal approval, six-date/waiver cells, denied-cell no-mutation checks, pool-3 fixture isolation, and collect-and-verify response-shape regression. Fixed approval-path previous-period overlap validation; `6b920e6`. Local 61/61; c393ff4 baseline 41/61 passed. | Owner complete; continue Branch Manager role slice | yes |
| 211 | 2026-12-08 | Codex (GPT-5) | NEW-425 action-parity failure triage and role slices | CI 48062053787's 43 failures were stale expectations: STAFF_COLLECTED action reason and existing-payment preview total. New role slices are real HTTP fixtures; `f04c448` fixes the discovered collected-state/permission ordering bug. Mandatory parity + HTTP suites 345/345 per slice; feature tip `3ae8bd6`; baseline branch `feature/new-425-baseline` at `14b973a`; CI pending. | role slices and baseline pushed; next poll CI and record final statuses | no |
| 212 | 2026-12-08 | Codex (Codex API + GPT-5) | NEW-426 gym-managed member gender | Isolated backend branch from `d30eec7`; added tenant migration 036, nullable `gymGender`, RBAC defaults, approval/manual/direct/list/detail/summary/edit paths, audit, contract, permissions doc, change log and runbook; focused regression assertions added. | implementation in progress; runtime/CI verification pending | no |
| 213 | 2026-12-08 | Codex (Codex API + GPT-5) | NEW-426 first-approval correction | Added `gymGender` to payment action (`collect`, `recordCollection`, `collectAndVerify`, first-approval `verify`), staff activation, and approval; added manage gating, pre-write invalid/missing-target validation, later-action explicit update behavior, docs and route-contract tests. Commit `d7b5a55` pushed to `feat/new-426-member-gender`. | task complete; focused tests/lint passed; CI not started for branch | no |
| 214 | 2026-12-14 | Codex (Codex API + GPT-6) | NEW-427 last routes | Isolated backend worktree from merged main `9221df5`; pushed attendance/reports, user detail/search, approval, device feed, branch-wide device action, and capture-photo tests to both aliases through `5a44fc7`; implementation includes `3d6f379` plus pending branch-wide push/wipe and photo guards. CI runs 632–635 pending; `c923c14` CI identified filtered dashboard duplicate count and legacy BOTH-scope attendance-only history failures, fixed in `3d6f379`. Local DB tests unavailable because dependencies and Docker are absent. | commit photo/branch action guards, await CI and fix any remaining failures, then finish registry/route table | no |
| 215 | 2026-12-15 | Codex (GPT-6) | NEW-429 Phase 1 traveller membership lifecycle | Step 1 read-only report completed; owner decisions received; isolated worktree from `origin/main` `292ac5d`; contract included in first push; commit `2c47c4b` pushed to both aliases. Focused tests pass on an agent-owned MySQL 5.7 container. GitHub Actions currently lists no runs for the branch. | pushed; waiting for CI to appear/check, then update §13 and close this session | no |

| 216 | 2026-12-15 | Codex (Codex API + GPT-6) | NEW-429 PR #275 CI follow-up and additive contract | Added withdrawal, queue details, canWithdraw, block-reason/payload docs, route guards, and due-reminder eligibility checks. Fixed NEW-207’s detection of hard-coded future dates. Local focused reruns: NEW-250 + NEW-207 26/26; six registry/contract suites 61/61; refund metadata 2/2; CI-equivalent ZKTeco push-load passed. Full hosted run 49571387917 passed lint and shards 1–3; duplicate run 49571370311 shard 1 pending. Commits 67cc454, 72c07a8. | task complete | yes |
| 217 | 2026-12-15 | Codex (GPT-6) | NEW-429 four contract-point follow-up | Added member freeze date bounds, member ID/detail-route contract and route coverage, staff freeze history/allowance figures and list review capability, and structured `remainingDays`. `new-250-staff-subscription-cancel-freeze.test.js` 28/28 on private MySQL 5.7; changed-file lint has 0 errors (7 existing warnings). Owner instructed stopping full local shards; hosted CI is authoritative. Behavior/tests/contract commit `18391bc` pushed to both aliases. | task complete; owner review and hosted CI | yes |
| 218 | 2026-12-15 | Codex (GPT-6) | NEW-429 freeze queue date names | Verified response collision: request `startDate` was overwritten by membership `startDate`; membership `endDate` was returned under a generic name. Queue now retains freeze `startDate`, adds `freezeEndDate`, `membershipStartDate`, and `membershipEndDate`. Updated contract and queue payload regression, NEW-427 restricted-staff crawl, and SEC-16 source guard. Affected suites passed 52/52; commit `7aea701` pushed to both aliases. | task complete; hosted CI pending | yes |

| 219 | 2026-12-16 | Codex (GPT-6.3) | Owner membership decisions and sequence; NEW-430 | Logged R-144 (membership pricing/family decisions and sequence); NEW-430 read-path UTC boundaries reproduced and branch-local range change plus regression test in progress. | in progress; full suite, push and CI pending | no |

| 220 | 2026-12-16 | Codex (GPT-6.3) | NEW-430 attendance branch-local dates | Isolated `feat/new-430-attendance-date` from `origin/main` `0124575`; replaced UTC-day filtering in attendance list/today/range and UTC default predicate with per-branch local day windows; no device code changed. New regression plus existing attendance/scope suites 49/49. Owner stopped full suite at ~34 min; 5 failures observed. Clean baseline selection: 4 unrelated suites reproduced the same 17 failures (`new-250-staff-subscription-cancel-freeze`, `new-47-owner-member-role-access`, `new-423-hotfix-round9-rejected-request-http`, `new-52-host-branch-routes-scope`); ZKTeco p4 passed baseline after failing under full-run load; new regression fails on baseline as expected. Pushed both aliases; hosted CI is authoritative. | task complete; NEW-431 next | yes |

| 221 | 2026-12-16 | Codex (GPT-6.3) | NEW-431 server-priced renew/change-plan quotes | Implemented owner-scoped quote services/routes and tests for current server plan pricing; legacy amount/price inputs are accepted but ignored; no device edits. Focused renew/quote and route-registry tests 16/16; SQL guard + restricted-staff crawl 2/2; changed-file ESLint 0 errors (6 existing service warnings). Commit `1e9e284` pushed to both aliases; hosted CI pending. | task complete; hosted CI | yes |

| 222 | 2026-12-16 | Codex (GPT-6.3) | NEW-432/433/434 contract-only docs | Wrote the Phase 2 pricing options, Phase 3 additional services, and Phase 4 family contracts as docs only. Includes quote-bound server amounts for membership/service/family, server tax/no-tax and fee/duration fields, Phase 2 upgrade price difference, 039/040/041 additive tenant migration plans (platform migration 039 is separate), dry-run/rollback, route and error shapes, permissions/actions, notifications/deep links, guards, commits, family privacy/consent/QR/proration/refund/freeze/NEW-427 and device gap rules. No runtime or device code changed; later amended and approved by the owner as R-145. | task complete; contract review then amendment | yes |
| 223 | 2026-12-16 | Codex (GPT-6.3) | Owner-approved NEW-432/433/434 amendments; NEW-432 build | Added requested Phase 2 proration/discount/quote-consumption decisions, Phase 3 SERVICE payment/session/trainer/reception/expiry requirements, and Phase 4 family pricing/QR/privacy/replacement/report requirements. R-145 recorded and contracts pushed. NEW-432 2a `b03addb` pushed to both aliases; migration integration is blocked by local MySQL at 127.0.0.1:3388. NEW-432 2b `bd1f05e` pushed. 2c route registration tests pass 8/8, changed-file ESLint has zero errors; DB-dependent guard suites failed setup due unavailable local MySQL. | in progress | no |

| 224 | 2026-12-16 | Codex (GPT-6.3) | Owner-approved NEW-432 Phase 2 build (2a–2e) | Pushed commits `b03addb`, `bd1f05e`, `9273805`, `08992a7`, `90c8119`, `4aa2c15` to both aliases. Focused quote/migration/pricing suites 20/20; targeted affected batch 9/10 suites, 119/121 assertions, with both NEW-127 provisioning failures reproduced on clean baseline. Host CI queued/in progress: `49673838554`; 2d run `49673582586` in progress; secret scan `49673838597` in progress. 2e remains incomplete: plan summary fields landed; concession authorization/audit, invoice reads, pricing aggregates, allowedActions and notification behavior remain. | in progress; finish Phase 2 gaps and verify hosted CI | no |

| 225 | 2026-12-16 | Codex (GPT-6.3) | NEW-432 Phase 2 staff and client contract closure | Added branch-scoped lifecycle quote routes, staff enrollment quotes and concessions, discovery/plan response fields, quote-bound member payments, report filters, invoice lines/tax, explicit action metadata and pricing notifications; selected 10-suite run passed 147/147 and the quote/serializer rerun passed; ESLint 0 errors. Commit `d06ed09` pushed to both aliases; Secret scan `49744320455` passed, Backend CI `49744320486` in progress. Membership revenue aggregate by option/duration remains open. | in progress | no |

| 226 | 2026-12-16 | Codex (GPT-6) | NEW-432 audience enforcement and 2e revenue aggregate | Added tenant 040 audience column/backfill, traveller/staff visibility and purchase rules, gym compatibility, active subscription count, audience report filters, and revenue aggregation by option/duration/audience. During verification found and corrected a source mismatch: NEW-426 stores staff gymGender on member_subscriptions, not MemberProfile. Targeted selection passed 5 suites / 62 tests before that correction; rerun is pending. Changed-file lint was 0 errors / 47 existing warnings before correction. No device code changed. Not yet committed or pushed. | in progress; rerun regression/guard suites, commit, push aliases, check hosted CI | no |

| 227 | 2026-12-16 | Codex (GPT-6) | NEW-432 audience scope regression coverage | Strengthened `new-432-plan-audience.test.js` to exercise actual restricted WOMEN/MEN read/write scope and unrestricted owner behavior, added matching male-plan validation and explicit optional-auth route wiring for logged-out listings. Unit suite passes 17/17; changed-file ESLint 0 errors. This is a small follow-up to `5bb7093`; full CI for that commit was still running when recorded. | in progress; commit/push test addendum and monitor hosted CI | no |

| 228 | 2026-12-16 | Codex (GPT-6) | NEW-432 audience/revenue final delivery report | Added the exact request/response fields, staff quote paths, report filters, error codes, CI history, and PASS/FAIL verification matrix to `docs/changes/NEW-432.md` §10. Implementation `5bb7093`, test addendum `c5f655d`; 9 MySQL 5.7 suites / 84 tests plus audience unit 17/17; ESLint 0 errors. Backend CI `49777078848` and secret scan `49777078751` were in progress; awaiting completion before marking prompt DONE. No device changes; Phase 3/4 unstarted. | in progress; verify current hosted CI and update final outcome | no |
| 229 | 2026-12-16 | Codex (functions.exec + GPT-6) | NEW-432 Phase 2 staff quote/payment corrections | Folded snapshot audience into existing payment query without raising the 11-query cap; added quote-consuming staff apply routes and pending quote payments, strict validators, enrollment coverage, frozen total/line reads, joining-fee waiver audit, discount clearing, displayName, staff gender scope metadata, contract/SEC-06/NEW-427 guard updates. Focused batch 11 suites / 169 tests; expanded quote integration and final pricing/slim rerun passed. ESLint 0 errors. One `new-127-tenant-schema-complete` run failed its two pre-existing provisioning assertions, already reproduced on clean origin/main. No device code or migration touched. Changes not committed or pushed; hosted CI not run yet. | in progress; commit, push both aliases, check hosted CI | no |
| 230 | 2026-12-16 | Codex (functions.exec + GPT-6) | NEW-432 host apply approval-tier check | Found and fixed a real bypass: `canSubscriptionBranch` accepted the permission base key for direct apply routes, so REQUEST-tier Front Desk staff could execute renew/change-plan/upgrade without approval. Apply routes now require `.direct`; quote and action-request paths remain available. MySQL 5.7 integration verified REQUEST tiers, 403 for each apply, and successful quote-bound action requests for all three actions. Committed and pushed as `b1249e1`; hosted CI is running. | awaiting hosted CI | no |
| 231 | 2026-12-16 | Codex (functions.exec + GPT-6) | PR #279 CI failure follow-up | Corrected host route inventory and DIRECT-tier metadata, restricted crawl grants, SEC-06/SEC-16 guards, and legacy unquoted waiver validation. Branch affected suites: 9/9, 145 tests. Clean-main comparison: `new-424-member-route-registry`, `new-360-staff-request-waiver`, and `new-365-cross-branch-actions` pass; the first two remain five previously compared suites / 91 tests, plus 15 cross-branch tests. CI's public job pages expose shard failures but not private logs; the three shard-1 failures identified locally are covered by these passing regressions. | commit/push, then inspect hosted CI head | no |
| 233 | 2026-12-17 | Codex (GPT-6) | NEW-433 Phase 3 start and contract reconciliation | Verified NEW-425 ancestry on origin/main; docs-only commits `514396a` and `cab943f` pushed to both aliases; Phase 3 code audit underway in isolated worktree | in progress | no |
| 232 | 2026-12-16 | Codex (functions.exec + GPT-6) | NEW-432 lifecycle permission-key alignment | Aligned staff renewal quote/apply to `subscriptions.create`, the key exposed for renewal by `/actions/available`; change-plan and upgrade use `subscriptions.plan.change`. Added route/registry/source guard assertions and integration coverage for advertised tiers, direct application, REQUEST-tier 403, and action-request submission. Pricing integration, route registry, and route middleware tests pass. Restricted-staff crawl and SEC-16 database calls fail locally because the temporary container rejects the app's root connection; static guards pass. | commit/push both aliases, then wait for hosted CI | no |

| 233 | 2026-12-17 | Codex (functions.exec + GPT-6.3) | NEW-435 Agent A2 implementation checkpoint | Contract `8f94df0`, migration/models `ad2bd2e`, partner/programme routes `5a0910c` pushed to both aliases. Quote candidate, desk attach, reservation/payment/refund lifecycle, expiry job, safe email/in-app notifications and email-only decision in progress; latest focused run 5 suites / 31 tests passed on private MySQL 5.7; changed-file lint 0 errors. `gh` unavailable; hosted CI pending. | continue implementation and commit the current invite/quote/desk/lifecycle work, push both aliases, then report hosted CI | no |

| 234 | 2026-12-17 | Codex (functions.exec + GPT-6.3) | NEW-435 final invitation target scope and cursors | Added invitation cancel lookup/branch permission/NEW-427 scope checks, registry classification and restricted-staff crawl; partner and invitation list cursors are now applied and returned. Focused latest run: 4 suites / 15 tests PASS; ESLint 0 errors (existing warnings). Implementation `0b14b92` already pushed to both aliases; follow-up is not yet committed. Hosted CI remains pending. | commit and push access follow-up, then inspect branch Actions | no |
| 235 | 2026-12-17 | Codex (functions.exec + GPT-6.3) | NEW-435 final handoff | Implementation commits through `088ecae` pushed to both aliases; final targeted run 4 suites / 15 tests; refreshed contract, architecture and handoff status. GitHub Actions API lists no runs for this branch. Isolated MySQL 5.7 and clean-main baseline worktree removed. | task complete; agents B/C/D can begin from contract `8f94df0` | yes |
| 236 | 2026-12-17 | Codex (functions.exec + GPT-6.3) | NEW-435 email-only/SMS scope clarification | Updated client instructions and R-146: claims require verified email; app/CMS invites accept email only; no phone OTP/SMS; mobile-number referrals go through audited reception attach with `referrals.attach` and a 10+ character reason. | task complete; pushed to both feature aliases | yes |
| 237 | 2026-12-17 | Codex (functions.exec + GPT-6.3) | NEW-435 non-partner self-service response | Changed `getPartnerForUser` to return the contract's empty 200-ready payload when no active partner exists; added an authenticated route regression in the restricted-staff crawl. Local MySQL 5.7 focus passed 4 suites / 38 tests, including route registry and SEC-16; lint passed. Commit is local only; owner instructed hold push until CI is healthy. | task complete; awaiting owner CI-healthy instruction | yes |
| 238 | 2026-12-17 | Codex (functions.exec + GPT-6.3) | NEW-435 run #752 guard and full-suite follow-up | Squashed `d3ef261`, `bd5593d`, and run #752 guard/payment fixes into `661a525`; pushed to both aliases. Focused MySQL 5.7 run passed 7 suites / 100 tests. Clean-main full suite passed shards 1/2; shard 3 had only baseline ZKTeco push-load timing. Final serial feature shards had only migration count gaps (expected 43 vs 41); the 043 migration passed. Backend CI #759: lint passed, all test shards failed; logs are sign-in gated. Secret scan #582 succeeded. | done; rerun CI after migrations 041/042 are present | yes |
| 233 | 2026-12-17 | Codex (functions.exec + GPT-6) | NEW-434 Phase 4 family membership contract and 4a | Contract c4f7ee1 and implementation abf6e66 pushed to both aliases. 4a focused MySQL 5.7 test passed 1/1; changed-file ESLint 0 errors and 2 existing warnings. | complete | yes |
| 234 | 2026-12-17 | Codex (functions.exec + GPT-6) | NEW-434 local Phase 3 migration merge verification | Temporary local-only merge of origin/feature/new-433-services into the NEW-434 tip resolved migration order 041 then 042. tenant-migration-runner, tenant-provisioning-migrations and new-127-fresh-approval-invariant passed 3 suites / 10 tests; new-127-repair-tenant-schema passed 13/13. Encryption fixture key was ephemeral and not logged. Temporary branch deleted; feature branch remains clean. Next: 4b staff family-plan/reception work. | complete | yes |
| 235 | 2026-12-17 | Codex (functions.exec + GPT-6) | NEW-434 contract and SEC-16 follow-up | Contract update `bdbf846` pushed to both aliases. SEC-16 clean `origin/main` 23/23; NEW-434 23/23 with Redis disabled. Migration 042/member state extension + lifecycle validation pass 2 suites / 5 tests. Original bad-decrypt errors came from local shared Redis retaining ciphertext encrypted under a prior process's temporary test key. | complete | yes |
| 236 | 2026-12-17 | Codex (functions.exec + GPT-6) | NEW-434 invitations and desk-consent implementation | Contract route updates `85b6b69`, `7f85543` pushed to both aliases. Draft, invitation, acceptance/decline/remove, lazy expiry, notification/email and contactless desk-consent implementation plus quote-readiness checks are ready; focused tests 4 suites / 15 and route/deep-link guards 3 suites / 16 pass; ESLint 0 errors, 5 existing warnings. Next: push this slice, continue payment-safe quote/checkout and family device integration. | in progress | no |
| 237 | 2026-12-17 | Codex (functions.exec + GPT-6) | NEW-434 quote/checkout and device verification | Pushed checkout/readiness slice `eb3079a` and device integration `2af2b68` to both aliases. Family pricing/route batch 5 suites / 25; SEC-06 stage 2c 78/78; family ZKTeco MySQL 5.7 integration 1/1; ESLint passes. SEC-16 clean main 23/23 and branch 23/23 with Redis disabled; initial branch-only-looking failures were stale shared Redis ciphertext and did not reproduce on source. Remaining: staff initial family quote/direct/request, group refusal/expiry/full-refund paths, per-member QR/check-in flows and final 041+042 guard pass. | in progress; continue NEW-434 implementation | no |
| 238 | 2026-12-18 | Codex (functions.exec + GPT-6) | NEW-434 family payment rejection, expiry and full refund | Primary payment rejection/expiry now releases all pending linked subscriptions and invitations with the family in one tenant transaction; a full primary refund cancels the entire group within the existing refund transaction. Three focused suites / 15 tests passed; changed-file ESLint 0 errors, 3 existing warnings. | in progress; continue per-member QR and lifecycle | no |
| 239 | 2026-12-18 | Codex (functions.exec + GPT-6) | NEW-434 draft, quote and waiver response fields | Pushed `a3a1134` to both aliases. Draft reads now include isDraft, branch/business, membership-plan and pricing-option IDs; primary quote includes familyId; staff family quote supports joining-fee waiver permission/reason/audit and zero-value waived lines. Regression tests 4 suites / 20; MySQL 5.7 atomic checkout 1/1; ESLint clean. Test container at 3381 removed. | in progress; implement family member QR and print card | no |
| 240 | 2026-12-18 | Codex (functions.exec + GPT-6) | NEW-434 rotating per-member QR and staff print card | Added per-member rotating token access to the member's own active subscription; primary delegated QR is limited to phone-less DESK_CONSENTED members with recorded consent and audited on each fetch. Added QR-free staff card with NEW-424 `memberCode` rendered as `deskCode`; no attendance/device code changed. Restricted-staff crawl plus QR and route registries: 4 suites / 17 tests on isolated MySQL 5.7; changed-file ESLint 0 errors. | in progress; implement family roster list/detail | no |
| 241 | 2026-12-18 | Codex (functions.exec + GPT-6) | NEW-434 staff family roster reads | Added documented `GET /host/families` and `GET /host/families/:familyId` with stored-branch permission checks, authoritative NEW-427 filtering, primary privacy behavior matching existing member lists, and visible-only member counts. Unit, route inventory and DB-backed restricted crawl: 4 suites / 14 tests; ESLint 0 errors. | in progress; implement member add/remove/replace | no |
| 242 | 2026-12-18 | Codex (functions.exec + GPT-6) | NEW-434 CI #825 future-date fixture correction | Replaced hard-coded 2027 subscription end/validUntil dates in lifecycle and QR tests with runtime current-time offsets. Grepped all NEW-434 test files and fixtures; remaining date literals are historical createdAt or mocked current-business-date fields. NEW-207 guard plus the two affected family suites pass 3 suites / 12 tests; NEW-207 guard unchanged; lint 0 errors. | in progress; push fix, then prove the five Phase 3 dependent suites in a throwaway merged copy | no |
| 243 | 2026-12-18 | Codex (functions.exec + GPT-6) | NEW-434 expected Phase 3 migration/audience CI gaps | In a disposable local-only merge of Phase 3 `feat/new-433-services` into the NEW-434 tip, retained migrations 041 and 042 and Agent A's forward-compatible audience test; tenant-provisioning-migrations, tenant-migration-dry-run-safety, tenant-migration-runner, new-127-fresh-approval-invariant and new-432-plan-audience pass 5 suites / 30 tests with local MySQL 5.7. The first attempt lacked test-only tenant admin env values and failed 9 assertions before setup; rerun with the local container credentials passed. Temporary worktree/branch and container removed. | in progress; active family add/remove/replace | no |
| 244 | 2026-12-18 | Codex (functions.exec + GPT-6) | NEW-434 active family member removal | Added member removal preview/apply routes with stored-branch `family.manage`, NEW-427 scope, 10-character reason, idempotent retry, one-transaction subscription cancellation and roster audit; the shared family payment/invoice remain untouched and no refund is inferred. Removal unit, roster/route inventory, restricted-staff crawl: 7 suites / 27 tests; changed-file ESLint 0 errors. | in progress; family add/replace quote and apply | no |
| 245 | 2026-12-18 | Codex (functions.exec + GPT-6) | NEW-434 add/replace contract field correction | Clarified planned add/replace quote bodies use verified email and accepted family invitations, never raw user/account IDs; allowed active-family invitation only into an unoccupied slot below capacity. This follows the already-approved email identity and consent-before-add rules. | in progress; implement member add/replace | no |
| 246 | 2026-12-18 | Codex (functions.exec + GPT-6) | NEW-434 all-state payer/member family list | `GET /me/families` now lists all payer families and only accepted/enrolled member families in every state, newest first, paginated; safe `primaryName`, `planName`, `branchName`, and `role` fields added, with `isDraft` limited to unpaid pending payer rows. Four focused suites / 25 tests and changed-file ESLint pass. | commit/push, then contract gap 2 contactless retry behavior | no |
| 247 | 2026-12-18 | Codex (functions.exec + GPT-6) | NEW-434 contactless retry behavior contract | Confirmed repeated contactless desk-consent requests for an occupied slot already return 409 `family_slot_occupied` before creating another identity; documented the no-idempotency-key response and added a regression test. Four suites / 26 tests and lint pass. | commit/push, then action-request response shape | no |
| 248 | 2026-12-18 | Codex (functions.exec + GPT-6) | NEW-434 family action response normalization | Contactless `familyDraftId` action requests now use the minimal 202 `{status:"PENDING",requestId}` shape used by family checkout and member-add requests. Five focused suites / 32 tests and changed-file ESLint pass. | commit/push, then resume replace member | no |
| 249 | 2026-12-18 | Codex (functions.exec + GPT-6) | NEW-434 caller family QR affordance | Added caller-only roster-row ID and own-subscription QR eligibility to the family list contract and implementation, with payer/member/outsider and frozen/inactive coverage. | push step 1; keep step 2 isolated | no |
| 250 | 2026-12-18 | Codex (functions.exec + GPT-6) | NEW-434 active-family contactless action ID | Documented `familyDraftId` as the `FamilySubscription.id` for PENDING and ACTIVE families; action validation enforces branch and state, and execution maps flat CMS contactless fields into the desk identity service shape. Four suites / 28 tests and changed-file ESLint pass, including active-family request validation and approval execution. | push step 2 | no |
| 251 | 2026-12-18 | Codex (functions.exec + GPT-6) | NEW-434 family renewal quote | Added the staff renewal quote endpoint with branch permission and NEW-427 member scope checks, FAMILY pricing/discount calculation, per-member audience revalidation, member-specific renewal periods, and a saved roster/version snapshot. Focused regressions: 2 suites / 5 tests; changed-file ESLint clean. | pushed as `603756a`; continue payment slice | no |
| 252 | 2026-12-18 | Codex (functions.exec + GPT-6) | NEW-434 atomic family renewal payment | Direct and approved request-tier family renewal create one bank-transfer payment/invoice anchored to the primary subscription. Verification checks quote/roster/version/audience and advances every linked subscription inside one transaction. Isolated MySQL 5.7 failure injection proves all rows roll back together; retry commits. Final focused batch including SEC-06: 7 suites / 102 tests; ESLint 0 errors and 2 pre-existing payment-service warnings. Own MySQL container on 3381 removed. | commit and push; then freeze | no |
| 253 | 2026-12-18 | Codex (functions.exec + GPT-6) | NEW-434 per-member family freeze | Added direct family-member freeze and exact member/subscription/branch checks to the existing request-tier pause action. Both reuse ordinary freeze logic; family state refreshes on direct/approved freeze and cron freeze start/end/expiry. Family freeze/action/lifecycle plus NEW-424/NEW-427 route and SEC-06 guards: 5 suites / 107 tests; ESLint 0 errors, 2 existing warnings in subscription-expiry cron. Private MySQL 5.7 on 3381 removed after testing. | push freeze; continue cancel | no |
| 254 | 2026-12-18 | Codex (functions.exec + GPT-6) | NEW-434 payer and staff family cancellation | Added payer self-cancel only under existing pending/uncollected member rules and staff cancel through the existing direct/request `subscriptions.cancel` action. Primary and linked subscriptions, pending payments, invoices, freezes, reminders, invitations, roster rows and family state are updated together; collected funds are preserved, no refund is inferred. Focused route/service tests: 6 suites / 28 tests; SEC-06 stage 2c: 1 suite / 87 tests on isolated MySQL 5.7; ESLint 0 errors. Own container on 3381 removed. | commit/push cancellation; continue family refund integration | no |
| 255 | 2026-12-18 | Codex (functions.exec + GPT-6) | NEW-434 family refund quote route | Added the family refund quote read, limited to the primary subscription and existing refund-policy service; branch and current family members pass payment permission and NEW-427 scope. Existing full-refund transaction cancels all linked subscriptions; ordinary partial refund is unchanged. Five focused suites / 20 tests and changed-file ESLint pass. | commit/push refund quote; continue family report/notifications | no |
| 256 | 2026-12-18 | Codex (functions.exec + GPT-6) | NEW-434 family report | Added authorized family report grouped by status/plan, inclusive created-date filters, primary-subscription membership payment totals, and all-current-member NEW-427 filtering. Report and route-registry tests: 2 suites / 8 tests; changed-file ESLint 0 errors. | commit/push report; implement lifecycle notifications | no |
| 257 | 2026-12-18 | Codex (functions.exec + GPT-6) | NEW-434 lifecycle notifications | Added after-commit privacy-safe lifecycle notices and verified-account email, restricted staff delivery to family.view plus NEW-427 visibility, and ensured removed members receive their removal notice but not later family events. Focused regressions: 9 suites / 31 tests; NEW-303 allow-list: 1 suite / 6 tests on private MySQL 5.7 port 3381; changed-file ESLint 0 errors, 3 pre-existing warnings. | commit/push notifications, then complete-desk-identity | no |
| 258 | 2026-12-18 | Codex (functions.exec + GPT-6) | NEW-434 complete desk identity | Added scoped staff completion for an existing NEW-424 contactless identity by memberCode, with hashed family consent, audience/overlap checks, transactional slot link and explicit separation from biometric consent/enrollment. Route inventory updated and invalid duplicate identity in the crawl fixture corrected. Focused tests pass 5 suites / 34 tests; DB-backed NEW-427 restricted crawl 2/2; SEC-06 stage 2c 87/87; ESLint 0 errors. Private MySQL on port 3381 removed. | commit/push complete-desk-identity | no |
| 259 | 2026-12-18 | Codex (functions.exec + GPT-6) | NEW-434 final contract and docs closure | Marked every NEW-434 route, response field and family-plan action metadata Implemented; updated the route matrix and permanent feature records with the latest commit IDs. No contract route remains Planned. Focused implementation tests, route/security guards and lint are recorded in the current position above. | task complete; owner checks hosted CI | yes |

| 260 | 2026-12-19 | Codex (functions.exec + GPT-6) | NEW-435 merge NEW-433/434 | Merged `origin/main` at `c5d4ab8f`; `40ce0e4d` pushed to `feat/new-435-referral` and `feature/new-435-referral`. Local MySQL 5.7 migration/feature batch 52/205 and conflicted-module batch 132/981 pass; lint 0 errors / 227 warnings; CI gitleaks no leaks. Owned container removed. | task complete | yes |
| 261 | 2026-12-19 | Codex (functions.exec + GPT-6) | NEW-436 guest service catalogue | Optional authentication for public service list, active/live branch gating, safe public projection, and public/private route coverage; focused 3 suites / 13 tests pass; all three full suite shards pass (529 suites / 5,255 tests); CI lint 0 errors / 227 warnings; Gitleaks 8.30.1 branch-range scan 0 findings. Implementation `cee616c9` pushed; final handoff checkpoint and container cleanup remain, hosted CI pending. | in progress | no |
| 262 | 2026-12-20 | Codex (functions.exec + GPT-6) | NEW-437 wizard plan audience | Optional `firstBranch.packages[].audience` with legacy EVERYONE default, draft/resume persistence, gym-gender validation, and audience persistence in branch/provisioning writes. Focused 3 suites / 9 tests pass; shard 1 passes 177/1,543, shard 2 177/1,503, shard 3 175 suites/2,212 tests pass with one unrelated `zkteco-p4-push-load` failure; lint 0 errors / 227 warnings; Gitleaks 8.30.1 over `origin/main..HEAD` reports 0 findings. Implementation `c08135c5` pushed to `feat/new-437-wizard-plan-audience`; owned MySQL 5.7 container removed. Hosted CI pending. | task complete; owner checks hosted CI | yes |
| 263 | 2026-12-22 | Codex (functions.exec + GPT-6) | Account-level gender Release 1 | Core `373d17cf` pushed to `feat/account-gender-core`: platform v40, canonical account gender/audit/outbox, branch fallback, audience checks, data rights, maintenance scripts and runbook. Core focused batch 6 suites / 76 tests passed; full serial Jest run crashed in Node/V8 without a summary. Separate discovery test passed 1 suite / 2 tests. | in progress | no |
| 264 | 2026-12-22 | Codex (functions.exec + GPT-6) | Account gender ownership response flag, review round 2 | Moved the additive boolean to top-level user objects on GET/PUT user detail, host branch list/lookup, and organization member search/list. Predicate excludes deleted/anonymized and unclaimed contactless identities and is consistent with effective-gender resolution, including live staff accounts. Tests cover empty account gender, deleted/staff accounts, multiple gyms, profile-less linked/contactless records, claiming, all read routes and PUT response. Focused tests 3 suites / 69 tests passed on owned MySQL 5.7 with Redis disabled. Query count: 5 and 50 list rows each issued 3 platform + 7 tenant queries (10 total). Changed-file ESLint 0 errors; hosted CI pending. | commit and push branch; hosted CI pending | no |
| 265 | 2026-12-22 | Codex (functions.exec + GPT-6) | Account gender internal-field response leak | Fixed ORM-projection `claimedAt`/`deletedAt` leaks from host branch member list and organization member list/search by replacing response spreads with explicit field mappings. NEW-244 now permits only `genderManagedByAccount` as the added key and explicitly checks both fields remain absent; NEW-426 HTTP assertions check detail GET/PUT, host list/lookup, organization search/list. Focused tests 2/43 pass. Full Node 20 MySQL 5.7 CI shards: 1/3 178 suites / 1,578 tests (20:08), 2/3 177 / 1,503 (16:24), 3/3 177 / 2,226 (21:40). Changed-file ESLint 0 errors / 10 existing warnings. Owned MySQL container removed after final verification. | commit and push to `feat/gender-managed-flag`; hosted CI pending | no |
| 266 | 2026-12-23 | Codex (functions.exec + GPT-6) | NEW-434 first-time traveller tenant selection | Added family-scoped tenant selectors for body-selected draft branch and active organization headers on other traveller family routes. Ownership predicates audited; real-tenant focused 3/18 and full shards 178/1,555, 178/1,530, 177/2,226 pass; changed-file ESLint 0 errors / 1 existing warning. No migration or membership row. | commit and push `fix/family-tenant-selection`; hosted CI pending | no |
| 267 | 2026-12-23 | Codex (functions.exec + GPT-6) | NEW-434 caller-scoped family routing index | Replaced unlinked header/default-gym routing with p041 `user_family_tenant_links`, safe 100-gym merged lists, idempotent dry-run backfill, caller-scoped family/invitation resolution, lifecycle/email/notification context, and account/tenant deletion cleanup. Final focused checks: 8 suites / 58 tests pass; full shards 1/3 178/1,544 pass, 2/3 176/1,535 with two long-shard timeouts (each suite passes alone on main and branch), 3/3 178/2,232 pass; lint 0 errors / 234 warnings. Commit `21e41f5b` pushed to fix branch; no PR because prohibited. | task complete; owner review/hosted checks require an approved path outside this prompt | yes |
| 268 | 2026-12-23 | Codex (functions.exec + GPT-6) | NEW-434 A3 family access and bounded-work fixes | Added current roster-state authorization, safe non-payer detail projection, strict shared 200-row family/invitation candidate budgets, partial/skipped-tenant metadata, and 500-row keyset backfill. Focused MySQL 5.7/p041: 5 suites / 25 tests; changed-file ESLint 0 errors / 0 warnings. Final full shards pass: 1/3 179/1,547 (21:21), 2/3 178/1,537 (19:20), 3/3 178/2,237 (21:42). An earlier shard 1 retry had two 30-second DB setup-hook timeouts; both suites pass alone (23/23 tests), and the later full shard 1 passed. Commits `fbd6977c`, `a7f0ea15`; temporary MySQL 5.7 container removed. | push branch; no PR, merge or deploy | yes |

| 269 | 2026-12-23 | Codex (functions.exec + GPT-6) | NEW-434 pagination correctness and lifecycle regressions | Replaced per-gym quota with exact per-gym top-window fetches and deterministic global order. Separated `hasMore` from skipped-gym `partial`, bounded result rows and fail-closed oversized roster windows, filtered/expired invitations in a bounded pre-pass, and added `branchName` to safe member detail rows. Real MySQL family/invitation pages cover two gyms with 110 newest rows in one gym, exact totals and no skips/duplicates; decline/remove/replaced/expired detail+QR and accepted/payer cases are asserted. Root of prior 404: reused payer draft got 409 duplicate-pending-family, test then used undefined family ID; fresh payers and setup asserts added. Mutation guard killed and restored. Focused p041/backfill/family: 4 suites / 18 tests. Final shards 179/1,549 (1,206s), 178/1,537 (987s), 178/2,237 (1,344s); first shard 3 had two outdated unit expectations, corrected and rerun green. Changed-file ESLint 0 errors / 0 warnings. | push branch after review; no PR, merge or deploy | yes |
| 270 | 2026-12-23 | Codex (functions.exec + GPT-6) | NEW-434 A3 keyset paging, bounded work and expired-family invitation cleanup | Focused MySQL 5.7 batch 7 suites / 51 tests; SEC-16 23/23; detail/QR/cursor mutants killed; lint:src 0 errors / 234 warnings. CI shard 1 179/1,550 and shard 2 178/1,537 passed. Shard 3 177/2,237 passed with only known `zkteco-p4-push-load` timing failure (slowest push 6,399 ms vs 5,000 ms limit); no test changes. Commit `78ab8f32` pushed to `fix/family-tenant-selection`; compare link `https://github.com/inovetta/gymsera_be/compare/main...fix/family-tenant-selection`; owned MySQL container, isolated clone, symlink and temp logs removed. | task complete with known timing flake | yes |
| 271 | 2026-12-24 | Codex (functions.exec + GPT-6) | NEW-434 A3 rebuild item 1: HMAC-signed caller/list-bound cursor | From origin `05dd75c3`. Cursor derives a signing key from existing `JWT_SECRET`, binds user/list, TTL 15 minutes, rejects invalid values with 422 `family_cursor_invalid`. Focused invitation regression suite 13/13 passed, covering valid, tampered, truncated, cross-user, cross-list, expired. Docs and handoff updated. Commit/push and remote confirmation pending. | complete item 1 commit and verify remote, then start item 2 | no |
| 272 | 2026-12-24 | Codex (functions.exec + GPT-6) | NEW-434 A3 rebuild item 2: lock order and recoverable family expiry | `familyForSubscription`, acceptance, and invitation expiry now lock family → member → invitation; cron scans expired member subscriptions still linked to ACTIVE/FROZEN families so a failed refresh is retried next run. Added lock-order, fail-once retry, and concurrent accept/expiry tests. Focused MySQL 5.7 run 3 suites / 23 tests passed. Commit/push and remote SHA confirmation pending. | commit and push item 2; verify with `git ls-remote`, then item 3 | no |
| 273 | 2026-12-24 | Codex (functions.exec + GPT-6) | NEW-434 A3 rebuild item 3: filter before page limit | Added real MySQL 5.7 regression with a newer live invitation under a cancelled family in one tenant and a valid invitation in another. Page returns only the eligible row and exact `pagination.total=1` with `hasMore=false`. Focused integration suite 11/11 passed. Commit/push and remote SHA confirmation pending. | commit and push item 3; verify with `git ls-remote`, then item 4 | no |
| 274 | 2026-12-24 | Codex (functions.exec + GPT-6) | NEW-434 A3 rebuild item 4: migration 044 and bounded tenant fan-out | Added idempotent v44 index with dry-run and rollback, target/baseline probe, and cap 20 list tenants. MySQL 5.7 migration suite verifies dry-run, apply, rerun, rollback, and both EXPLAIN plans choose `ix_family_invitations_recipient_expiry`; invitation cursor/cap suite passed. Six migration-related suites: four passed on first grouped run; provisioning and fresh-approval suites initially lacked test-only admin env, then each passed alone against the owned container (1/1 and 8/8); no code fix was needed. Local synthetic EXPLAIN seeded 1,000 invitation rows; no production size was queried. Commands are documented in NEW-434. Commit/push pending. | commit and push item 4; verify remote, then item 5 | no |
| 275 | 2026-12-24 | Codex (functions.exec + GPT-6) | NEW-434 A3 rebuild item 5: self-healing draft links and backfill | After tenant draft commit, an injected platform link failure leaves the draft; repeat create finds the unpaid draft, repairs its link, then returns 409. Family list also repairs missing caller FAMILY links while returning the row. Backfill scans unpaid PENDING drafts and counts them explicitly. Focused MySQL backfill + family integration: 2 suites / 14 tests passed. Commit/push pending. | commit/push item 5, verify remote, then item 6 | no |
| 276 | 2026-12-24 | Codex (functions.exec + GPT-6) | NEW-434 A3 rebuild item 6: conditional expiry and duplicate-notification guard | Invitation expiration UPDATE matches only current `INVITED` rows with `expires_at <= now`; member state and event/notification follow only for one changed row. Parallel invitation-list test observed one expiry roster event and one notification. Focused MySQL family/lifecycle/retry: 3 suites / 26 tests passed. Commit/push pending. | commit/push item 6, verify remote, then item 7 | no |
| 277 | 2026-12-24 | Codex (functions.exec + GPT-6) | NEW-434 A3 rebuild item 7: valid invitation pagination fixture | Replaced 200 live invitations sharing one recipient in each branch with two valid invitation identities, one per branch across the two tenants. Cursor test still proves multiple pages and stable results after an expiry/removal and a newer insertion. Focused real MySQL family integration: 13/13 passed. Commit/push pending. | commit/push item 7, verify remote, then item 8 | no |

| 278 | 2026-12-24 | Codex (functions.exec + GPT-6) | NEW-434 review follow-up: pre-connect cap, lock order, empty cursor | Commits `ee058bc7`, `3c202e3d`, and `82ed5b3b` confirmed on origin. Lint 0 errors / 238 warnings; focused MySQL 5.7 6 suites / 51 tests. Serial shards: 179/1,549; 179/1,546; 178/2,245 with `zkteco-p4-push-load` exceeding its 5-second threshold at 5,599 ms. That suite passed alone on branch and clean main, 1/1 each. | complete; remote verification succeeded | yes |
**NEW-434 review follow-up (complete):**
- [x] Proved the 20-tenant refusal occurred after 25 `getConnection` calls for a 25-link user.
- [x] Moved the refusal into the routing-link lookup: query at most 21 rows, preserve deterministic ordering, and return the documented 503 before tenant database lookup/connection.
- [x] Integration coverage for 25 and 100 links passes; cap-after-connection mutation is killed. Pushed as `ee058bc710f51fdfa51438f457c30c2dd2a57a5b`; lookup returns at most 21 links and rejects before Tenant lookup/connection.
- [x] Reordered removal locks family → member → invitation; lock-trace and concurrent remove-vs-accept tests pass. Pushed as `3c202e3da222bf6e7d59e65d7dc41db6955e74bb` and confirmed with `git ls-remote`.
- [x] Empty and whitespace-only supplied cursors return 422 `family_cursor_invalid` in the standard body; an absent cursor returns the first page. Focused invitation regression passed 18/18.
- [x] `npm run lint:src`: 0 errors / 238 warnings. Focused real MySQL 5.7 checks: 6 suites / 51 tests passed.
- [x] Serial shards: 1/3 = 179 suites / 1,549 tests; 2/3 = 179 / 1,546; 3/3 = 178 / 2,245 plus one known ZKTeco push timing failure. Reruns alone on this branch and clean main both passed 1/1; verdict timing under load.
- [x] All three fix commits are confirmed on origin at `82ed5b3bb4bd215642ac6d17c54f2c36b1d1bca6`.
| 279 | 2026-12-23 | Codex (functions.exec + GPT-6) | Post-invoice joining-fee waiver | Fresh branch from `origin/main` `491d16cc`; added atomic invoice/payment adjustment, immutable original quote plus audit adjustment, preview overlay, and state-aware action availability. Focused final tests passed 7 suites / 43 tests; mutation check passed; changed-file ESLint 0 errors / 8 warnings. Full shard 1: 178 suites / 1,578 tests passed (1,726s); shard 2: 178 / 1,512 passed (1,236s); shard 3 first run failed the unrelated ZKTeco load threshold plus two existing-contract assertions that were fixed; rerun was interrupted by local MySQL exit 137. Implementation commit `a2d966dd` pushed; temporary container removed. | wait for hosted CI; no merge/deploy | no |
| 280 | 2026-12-24 | Codex (functions.exec + GPT-6) | Strict waiver flag and online payment refusal | `waiveJoiningFee` is now a strict JSON boolean on collection preview, payment action, and batch collection; the same parsed value drives permission checks and service calls. Strings/numbers return 422 `validation_failed`. Gateway-backed payment refusal is 422 `joining_fee_waiver_not_allowed_online`; allowedActions returns the same reason. Added route tests for true/string/number variants with a verifier lacking waiver permission and gateway-method/reference/status cases. Focused tests: 2 suites / 9 tests passed; changed-file ESLint 0 errors / 8 warnings. | stale amount and batch/audit transaction safety | no |
| 281 | 2026-12-24 | Codex (functions.exec + GPT-6) | Waiver concurrency and batch rollback | Verify/collect use row-locked current amounts; batch waiver and collection are one transaction; audit write errors map to 500 `joining_fee_waiver_audit_failed` with rollback. Real-DB tests cover waiver-before-verify and verify-before-waiver, successful and failing batches, and thrown audit writes. Mutations 1–4 each failed their targeted tests as intended. Focused set 7 suites / 49 tests passed; changed-file ESLint 0 errors / 8 warnings. | all full serial shards pass; final documentation and push | no |
| 282 | 2026-12-24 | Codex (functions.exec + GPT-6) | Waiver strict flag, online refusal, concurrency and atomicity | Corrected the contract audit error to 500. Full Node 20 MySQL 5.7 shards pass serially: shard 1 178/1,578 (1,266.751s), shard 2 178/1,512 (911s), shard 3 177/2,228 (1,243.176s). Mutation checks 1–4 each fail targeted tests as expected; focused tests 7/49; changed-file ESLint 0 errors / 8 warnings. Pushed safety slice; owned container removed. | hosted CI confirmation; no merge/deploy | no |
| 283 | 2026-12-24 | Codex (functions.exec + GPT-6) | Waiver gateway field audit | Shared predicate allows only CASH/BANK_TRANSFER and rejects non-empty `provider`, `gatewayName`, `providerReference`, `gatewayTransactionId`, active `providerStatus`, or non-staff `source`; action availability calls the exact same helper. Regression covers each marker, unknown method/source, and clean cash/bank; batch row lock uses `ORDER BY id`. Focused 2/13 pass; changed-file lint 0 errors / 2 warnings; all six marker mutations killed. Full Node 20 serial shards passed: 1/3 178/1,578 (1,658.428s), 2/3 178/1,512 (1,123.606s), 3/3 177/2,228 (1,453.418s). Pushed `9973fc07`; owned container removed. | hosted CI confirmation; no merge/deploy | no |
| 284 | 2026-12-24 | Codex (functions.exec + GPT-6) | Backfill family tenant links environment bootstrap | Started from `origin/main` `53054f40` on `fix/backfill-family-links-env`. Audited 43 database-touching scripts and found/fixed four that lacked dotenv before database imports. Backfill error JSON now includes a sanitized message only, with configured DB values, connection strings/endpoints and stack text excluded; dry-run remains default. Regression 4/4; focused MySQL 5.7 family/tenant migration suites 12/12 (64 tests); lint 0 errors / 238 warnings. Commit `5a68f128` pushed and remotely confirmed. | hosted CI verification pending | no |

### Enrollment contract follow-up — item 1 (2026-12-24)
- Branch `fix/enrollment-contract`, based on `origin/main` `e2b885da`.
- Issue: `gym.service.enrollMember` previously created a contactless platform `User` before checking quote binding and other enrollment preconditions. Pattern reused: resolve a candidate identity first and use its id for audience, pricing, overlap, and existing-subscription checks.
- Fix: defer `User.findOrCreate` until branch/plan/audience, quote, date, price, referral-binding, and membership checks pass. The stale-contactless-quote regression now confirms no user or subscription row is created.
- Test: `tests/integration/new-432-pricing-quote-purchase.test.js`, focused suite 1/1 suite and 4/4 tests passed on Node 20/MySQL 5.7 (`--maxWorkers=2`). Changed-file ESLint: 0 errors; 3 existing warnings in `gym.service.js`.
- At this checkpoint the slice is ready for commit and push; do not start item 2 until its own failing test is added.

### Enrollment contract follow-up — item 2 (2026-12-24)
- Staff quote identity mismatch now returns 409 `quote_member_mismatch` with a plain generic message; expired/missing quote and changed option price/duration remain 409 `stale_quote`. The response shape is unchanged.
- Regression first failed because the identity mismatch was classified as `stale_quote`; added a separate changed-option-price check to preserve the price-staleness contract. The expired-quote no-create test now uses an expired matching-identity quote.
- Focused `tests/integration/new-432-pricing-quote-purchase.test.js`: 1 suite / 6 tests passed on Node 20/MySQL 5.7 with `--maxWorkers=2`. Changed-file ESLint: 0 errors; 3 existing warnings in `gym.service.js`.
- Next: commit and push item 2, then add item 3's failing staff-quote start-date test.

### Enrollment contract follow-up — item 3 (2026-12-24)
- Staff `POST /host/subscriptions/quote` now accepts optional `startDate` plus `reason`; quote response `period.startDate/endDate` uses the requested branch-local period. Past dates use the existing 10-character reason rule and existing too-old/ended-period errors. Omitted startDate keeps branch-local today.
- Regression first demonstrated the endpoint returned 200 and ignored the supplied past date. Added coverage for required reason (422 `reason_required`) and returned period with a valid reason.
- Focused quote/purchase suite: 1 suite / 8 tests passed on Node 20/MySQL 5.7 with `--maxWorkers=2`. Changed-file ESLint: 0 errors; 6 existing warnings in `subscription.service.js`.
- Next: commit/push item 3, then add item 4's failing permission test.

### Enrollment contract follow-up — item 4 (2026-12-24)
- Past-start-date enrollment now requires `subscriptions.set_start_date` at the branch. The direct host/app enrollment controller checks the requester; the `members.create` command checks direct execution and rechecks the approver at approval execution. Front Desk request-tier submissions are not blocked before review. Missing permission returns 403 `permission_denied`.
- Red tests reproduced both gaps: a Branch Manager's direct enrollment returned 201, and approval-command validation resolved for a Branch Manager without the permission. Both now reject. Added checks that Owner and Organization Admin get the permission by default.
- Focused pricing/enrollment integration suite: 1 suite / 11 tests passed on Node 20/MySQL 5.7 with `--maxWorkers=2`. Changed-file ESLint: 0 errors; 7 existing warnings in `host.controller.js`.
- Next: commit/push item 4, then add item 5's failing waiver-reason tests.

### Enrollment contract follow-up — item 5 (2026-12-24)
- Enrollment service, approval command, and staff quote use the shared joining-fee waiver reason validator: 10–500 trimmed characters, 422 `joining_fee_waiver_reason_required`. Enrollment audit records now store the validated supplied reason (no legacy fallback text).
- Red test showed direct contactless enrollment waived the fee without a reason and created the member; approval command likewise accepted a missing reason. Added service/command/quote assertions for the coded error. Existing successful quote/enrollment test still checks the audit reason is retained.
- Focused pricing/enrollment suite: 1 suite / 12 tests passed on Node 20/MySQL 5.7 with `--maxWorkers=2`. Changed-file ESLint: 0 errors; 3 existing warnings in `gym.service.js`.
- Next: commit/push item 5, then add item 6's failing renewal approval test.

### Enrollment contract follow-up — item 6 (2026-12-24)
- `subscriptions.create` approval command now accepts and validates the renewal quote binding (`pricingOptionId`, `membershipType`, `quoteId`) and forwards all three to `subscriptionService.renew`. Approved renewals consume the quote atomically and apply the quoted option duration to the subscription.
- Red regression proved an expired quote submitted before approval was ignored: approval returned 200 instead of 409. The test now submits while valid, expires before approval, and verifies 409 `stale_quote` plus request status restored to `PENDING`; a fresh 3-month quote then approves and applies its period/option.
- Focused pricing/enrollment suite: 1 suite / 13 tests passed on Node 20/MySQL 5.7 with `--maxWorkers=2`. Changed-file ESLint: 0 errors; 6 existing warnings in `subscription.service.js`.
- Next: commit/push item 6, then inspect discovery plan audiences for item 7.

### Enrollment contract follow-up — item 7 (2026-12-24)
- Verified both discovery detail responses were missing plan audience: the shared business plan query omitted the `audience` projection, and branch detail derives its plans from that response. Added the field additively, with no other plan fields changed.
- Red regression confirmed `/discovery/businesses/:id` returned audience `undefined`; new test verifies EVERYONE, WOMEN and MEN on both business and branch detail.
- Focused pricing/discovery/enrollment suite: 1 suite / 14 tests passed on Node 20/MySQL 5.7 with `--maxWorkers=2`. Changed-file ESLint: 0 errors; 12 existing warnings in `discovery.service.js`.
- Next: commit/push item 7, then run the existing enrollment, approval and waiver suites requested for final verification.

### Enrollment contract verification follow-up (2026-12-24)
- Updated the NEW-360 waiver regression fixture with the now-required 10–500 character reason; its purpose remains permission/approval behavior, and missing-reason rejection is covered separately by NEW-432 tests. The first isolated run exposed this expected fixture gap (two permitted waiver cases returned 422); after fixture update all 8 tests passed.
- Isolated Node 20/MySQL 5.7 suites passed: NEW-432 enrollment/quote 14/14; post-invoice waiver 10/10; NEW-45 enrollment 9/9; NEW-356 approval start date 7/7; NEW-360 waiver approvals 8/8; approval-collect 9/9; NEW-324 approval notifications 2/2; RBAC-04 approval rechecks 4/4. Jest used `--maxWorkers=2`; DB suites were run separately to avoid shared-harness reset collisions.
- NEW-127 fresh-approval provisioning suite was attempted but is not verified: this environment lacks `TENANT_DB_ADMIN_PASS`, and provisioning refuses to use an implicit fallback. No credential or config file was opened or changed.
- A combined multi-suite run failed because suites reset the same shared local platform DB concurrently; separate suite runs above passed. Changed-source/test ESLint: 0 errors, 28 existing warnings; `git diff --check` clean.
- Next: commit/push this test-fixture-only follow-up, verify branch tip on origin, then remove owned MySQL 5.7 container.

### Renewal option coverage completion (2026-12-24)
- Extended the Front Desk approval renewal integration regression to exercise 1-, 3-, and 12-month pricing options. It also keeps the stale-quote case: the request is made while valid, expires before approval, returns `stale_quote`, and stays `PENDING`.
- Focused NEW-432 suite: 1 suite / 14 tests passed after the extension, Node 20/MySQL 5.7 with `--maxWorkers=2`. Test-file ESLint: 0 errors/warnings. The owned replacement MySQL container must be removed after this follow-up push is confirmed.

### Enrollment quote consume-race hardening (2026-12-24)
- Added a deterministic test where the quote passes lookup but its conditional consume affects zero rows. Before the fix, it failed with one new contactless platform user left behind.
- The quote is now conditionally claimed before platform-user creation; stale/consumed/expired claims return 409 `stale_quote` before either user or subscription rows are created. Removed the later post-subscription claim to avoid a stale quote failure after writes.
- Focused NEW-432 suite: 1 suite / 15 tests passed, including 1-, 3-, and 12-month approval renewals; Node 20/MySQL 5.7 with `--maxWorkers=2`. Changed-file ESLint: 0 errors; 3 existing warnings in `gym.service.js`.
- Next: commit and push this item-1 race follow-up, confirm the remote SHA, then remove the owned MySQL container.

### Enrollment contract fix round — item 1 (2026-12-25)
- Root cause: quote consumption and later enrollment writes were not atomic; a failure during subscription creation left a platform user and consumed quote.
- Reused the existing tenant Sequelize transaction and conditional quote claim. Quote, profile, subscription, payment, invoice, invoice lines, pricing snapshot and tenant audit now roll back together; a newly created platform user is cleaned up after rollback.
- The injected post-claim failure test proves no platform user or tenant profile/subscription/payment/invoice remains, the quote is still unconsumed, and retry succeeds. NEW-432 integration file: 16/16 passed; changed-file ESLint: 0 errors (existing warnings remain in gym.service.js).
- Current next action: commit and push item 1, verify origin, then implement item 2. A2 branch merge/full shards remain explicitly deferred.

### Enrollment contract fix round — item 1 follow-up (2026-12-25)
- Extended `device-identity.service#ensurePin` with an optional transaction and pass the enrollment transaction through it. The contactless PIN sequence and identity now roll back with profile, subscription, payment, invoice, and quote claim if a later tenant write fails.
- NEW-432 pricing/enrollment integration suite passed 18/18 after this addition. The existing changed-file lint has 0 errors and 3 pre-existing warnings in `gym.service.js`.
- The original item 1 commit `27953c7c` is already pushed; this is a small same-issue follow-up before final requested verification.

### Enrollment contract fix round — item 2 (2026-12-25)
- Root cause: direct `POST /subscriptions/staff` did not check `subscriptions.set_start_date`, and its controller omitted the supplied `reason`; direct host renewal apply and subscription-renewal approval also needed branch-scoped checks.
- Added checks using the selected subscription/branch timezone. Request-tier enrollment can be submitted for approval; approval execution checks the approver. Member self-renew still ignores `startDate` by its documented compatibility behavior.
- Regression: owner and organization admin past-date direct enrollments succeed; branch manager and front desk are refused; renewal approval denies a manager and allows owner grants. Full NEW-432 pricing/enrollment suite: 18/18; changed-file ESLint: clean.
- Current next action: commit and push item 2, verify origin, then update the two specified test expectations. Do not start the A2 merge/full-shard step before the owner's SHA.

### Enrollment contract fix round — item 3 (2026-12-25)
- The NEW-432 source assertion now requires the preflight resolver to receive `targetUserId`, matching the identity that exists before a new contactless user is created.
- NEW-434 renewal expectations now include `pricingOptionId`, `membershipType`, and `quoteId`; an added test proves quoted option and custom period fields reach `subscriptionService.renew`.
- Both suites passed: 23/23. Next: push this test-only item, then run `new-358-recurring-expenses.test.js` in a clean detached `origin/main` worktree and classify the failure.

### Enrollment contract fix round — item 4 (2026-12-25)
- `new-358-recurring-expenses.test.js` passed 2/2 on clean detached `origin/main` `e2b885da` (9.781 s) and 2/2 on the feature branch (25.201 s), under identical Node 20 / isolated local MySQL 5.7 / Redis-disabled settings. No failing output exists from this reproduction; the previously reported failure is not reproduced, and no code was changed for it.
- Selected focused suites passed with `--maxWorkers=2`: NEW-432 pricing/enrollment 18/18; post-invoice waiver 10/10; NEW-360 waiver 8/8; NEW-356 approval start date 7/7; approval collection 9/9; NEW-425 HTTP matrix 338/338; NEW-425 owner mutation matrix 37/37; NEW-369 renewal 4/4; renewal resurrection 2/2; NEW-434 family renewal/quote/plan/staff-quote 16/16 (four quick regression suites in one invocation); family renewal atomicity 1/1; family checkout atomicity 4/4; family lifecycle 12/12; family staff actions 8/8; traveller discovery 12/12; NEW-424 contactless member 17/17; NEW-45 member enrollment 9/9; NEW-432 audience 20/20; NEW-434 renewal action 3/3. DB-backed suites otherwise ran one at a time. `npm run lint:src`: 0 errors, 238 warnings.
- Temporary baseline worktree and isolated MySQL container are owned by this session and must be removed after the docs push is confirmed. Next: push the item-4 documentation record, verify origin, report SHAs and exact route inventory. Do not start the A2 merge/full-shard step until the owner's final SHA.
