# NEW-423b app: follow the amended A12.1 contract

App branch `feat/new-423b-app` (`02553b0`, from `master` `7e0f73c`). Tested against `gymsera_be` `5ff1dbc`
(`485b65b` adds documents only) on a local server with fake users.

## Round nine: retest against `4295624` (2026-12-07)

App `a69274b`, unchanged. Server `4295624`, **unpatched**, fresh MySQL on port 3327 (removed); the server created
`payments.period_start_date` / `period_end_date` itself. **No failures.** 981 app tests pass against the current fixture
and against a fresh `4295624` capture (the server only adds `periodStartDate` / `periodEndDate`).

| Case | Result | Evidence |
|---|---|---|
| Old period verified 1.2 s after a host renewal, then pay the renewed period | Pass | Old payment `STAFF_COLLECTED`, period `2026-11-10..2026-12-10`. Renew `200` (`2026-12-07..2027-01-07`), old verify `200`, desk `POST /payments` `201`, second `409` with `paymentId`. Rows: old `2026-11-10..2026-12-10`, new `2026-12-07..2027-01-07` |
| Same, old verified in the same second as the renewal, x10 | Pass 10/10 | `updated_at` equals `verified_at` in 10/10; `201` 10/10, second `409` 10/10 |
| Old verified then renew in the same second (expired member), x10 | Pass 10/10 | Same second in 7/10; `201` 10/10, second `409` 10/10 |
| Both of the above with pre-035 rows (period columns NULL) | Pass 10/10 + 10/10 | Old row keeps NULL; new row stamped `2026-12-07..2027-01-07` |
| Bug 1 (371 and 309 days, desk and CMS) | Pass | `201`; `ACTIVE 2026-12-07..2027-01-07`; verify unchanged; second `409`; tenant DB and platform copy agree |
| Bug 2 (action collect, 371 and 309 days) and controls | Pass | Collect `2026-12-07..2027-01-07`, verify unchanged, verify again `409`; `POST /payments` and batch collect same; early renewal `2027-01-02..2027-02-02` |
| Bug 3: R1 to R5 | Pass | One `201` per member (+ `409`s), slowest 0.2 to 0.5 s, all members correct with one collected payment and matching platform copy at 0 s, +2 s, +20 s |
| Expired bursts 6x1, 18x1, 6x3 | Pass | All `201` (6x3: `1x201 + 2x409`), slowest 0.3 / 0.8 / 0.6 s; 18/18 `ACTIVE 2026-12-07..2027-01-07`, one new payment, platform copy matches |
| Regression subset (25 scripts: originals, extras, rounds 6 to 8) | Pass | No `408` / `5xx` / pool or header errors in any server log. Versus round eight: host-renewal money now `201` on every route (21/21 in `r9`, `c3` 3/3); other differences are ordering only |

**Fixture note.** `4295624` stamps a payment's period when it is created. My fixtures make a payment "old" by moving
`business_date` back, which left it claiming today's period (correctly refused with `409`). The fixtures now move the
stored period as well (or set it from the membership's old dates); a NULL-period run covers rows written before 035.

## Round eight: retest against `b11e5e0` (2026-12-07)

App `feat/new-423b-app` `a69274b`, unchanged. Server `fix/new-423-hotfix` `b11e5e0`, **unpatched**, local server, own
temporary MySQL on port 3327 (removed), fake users. 981 app tests pass; analyzer 143. Captured app responses match
`server_3265ef0.json` (no status, shape or state change), so the app needs no change.
**Bugs 1 to 5 of round seven are fixed.** One new failure (A below) blocks recording a host renewal's money.

| Case | Result | Evidence |
|---|---|---|
| Bug 1: expired (371 and 309 days), no request, desk `POST /payments` | Pass | Before `EXPIRED 2025-11-01..2025-12-01` (or `2026-01-01..2026-02-01`), `[COMPLETED]`. `201`; `ACTIVE 2026-12-07..2027-01-07`, `[STAFF_COLLECTED, COMPLETED]`, tenant DB and platform copy agree; verify `200`, dates unchanged; check-in `201`; second `409` |
| Bug 1, CMS (no `referenceEntityId`) | Pass | `201`, `COMPLETED` at once, `2026-12-07..2027-01-07` (371 and 309 days) |
| Bug 2: expired member's own renewal, action `collect` | Pass | After renew request `EXPIRED`, `[PENDING, COMPLETED]`; collect `200` gives `ACTIVE 2026-12-07..2027-01-07`; verify `200` unchanged; verify again `409` (371 and 309 days) |
| Bug 2 controls | Pass | `POST /payments` and batch collect: `2026-12-07..2027-01-07`; paid member early renewal + collect: `2027-01-02..2027-02-02` |
| Bug 3: R1 6x1, R2 6x3, R3 6x1, R4 6x3, R5 3x3 (open PENDING payment each) | Pass | Each member one `201` (+ `409`s), no `408`/`5xx`; slowest request 0.2 to 0.6 s; all members `ACTIVE 2026-12-07..2027-01-07`, one collected payment, platform copy matches, right after, +2 s and +20 s; DB monitor saw no partial state |
| Bug 3 variant: expired no-renewal, 6x1, 18x1, 6x3 | Pass | Before `EXPIRED 2025-11-01..2025-12-01`, `[COMPLETED]`. All `201` (6x3: `1x201 + 2x409` each); slowest 0.4 / 0.8 / 0.5 s; all `ACTIVE 2026-12-07..2027-01-07`, one new payment, platform copy matches at all three moments; check-in `201` |
| Bug 4: renewal request record names the member | Pass (fixed) | `requestedFor: {"fullName":"Test n8"}` |
| Bug 5: requester and managers notified | Pass (fixed) | Reject and cancel notices now in `GET /notifications` for desk, manager and branch admin |
| Last round's full matrix (24 scripts) | Pass, except A | Other differences are ordering, random seed names and the bug 1/2 dates now correct |
| **A. Old period's payment verified after a host renewal** | **Fail (new)** | See below |
| A'. Verified moments before the renewal (same second) | Fail, timing | 1 of 5 runs: `409`; with 1.5 s between, 3 of 3 `201`. This caused the matrix's `c3`/`r9` `409`s (fixtures verify then renew at once); `c3` with a 1.5 s gap passes |

**A. Steps:** member pays the first period; desk collects (`STAFF_COLLECTED`, collected 3 days ago), not verified;
membership `ACTIVE 2026-11-10..2026-12-10`. Owner `POST /actions/subscriptions.create {"branchId":B,"payload":{"subscriptionId":S,"memberUserId":U,"planId":P,"startDate":"2026-12-07"}}`
`200`, `ACTIVE 2026-12-07..2027-01-07`. Owner `POST /payments/<old>/action {"action":"verify"}` `200`. Desk
`POST /payments {"userId":U,"branchId":B,"paymentFor":"MEMBERSHIP","referenceEntityId":S,"method":"CASH","amount":3000}`
returns `409 pending_payment_exists "A verified payment already exists for this membership"`: the renewed period cannot be
paid. **Cause:** `payment.service.js:421-423` counts any payment with `verifiedAt` or `collectedAt` at or after the
subscription's `updatedAt` as this period's payment, so verifying the previous period's money after the renewal makes it
count (`>=` on second precision also catches a verification in the same second). The period should be decided by the
payment's own period (business date or a link to the renewal), not by verification time.
Checked and fine: a later freeze (which moves `updatedAt`) does not let a second payment in (`409`).

## Round seven: retest against `3265ef0` (2026-12-07)

App `feat/new-423b-app` `a69274b` (`3184a72`, `a69274b`). Server `fix/new-423-hotfix` `3265ef0`, **unpatched**, local
server, own temporary MySQL 5.7 on port 3327 (removed), fake users. Rules as corrected by the owner: a host-approved
staff renewal applies at once; a member's own renewal waits for its payment. 981 app tests pass; analyzer 143.
**Do not deploy `3265ef0`:** failures 1 and 2 give a walk-in or renewing expired member a period that starts a month
from now, and failure 3 drops payments taken at the same moment.

### Results

| # | Check | Result | Evidence |
|---|---|---|---|
| A | Host renewal, then the money | Pass | Paid, nearly ended and expired members; owner, manager, branch admin renew: `ACTIVE 2026-12-07..2027-01-07` at once. Then desk `POST /payments` `201` (verify leaves the dates), CMS `POST /payments` without `referenceEntityId` `201`, manager `POST /payments` `201`: one new payment, 3000, dates unchanged at collection and verify; second `POST /payments` `409` with `paymentId`; check-in `201` |
| A | Action collect / batch collect after a host renewal | Not applicable | The renewal leaves no open payment, so there is nothing to collect; staff record the money with `POST /payments` |
| B | Expired, no renewal request, desk cash | **Fail** | Failure 1 |
| C | Member's own renewal | Pass, except action `collect` on an expired member | `POST /payments` and batch collect: `2026-12-07..2027-01-07`; early renewal: next period `2027-01-02..2027-02-02`; verify twice `409`, dates unchanged. Action `collect`: failure 2. Dates apply at collection (access on collection), not at verify |
| 1-9 | Original cases | Pass | Case 3 now passes (A) |
| X1-X10 | Extras | Pass, except 3 | Different memberships at once: failure 3 |
| R1-R8 | Round-six checks | Pass, except R3 (failures 1, 2) and R4 (failure 3) | |
| 7.1-7.6 | Round-seven checks | Pass, except 7.1/7.5 for a walk-in (failure 1) and 7.2 action `collect` (failure 2) | Batch collect once; owner retry on yesterday's closed day: one `COMPLETED` row today; rejection reaches owner, manager, branch admin; lookup returns `subscriptions`; desk verify `403` |
| 8.7 | "Yes", then rejected | Pass | `FAILED` record, 3000, `2026-12-07`, reason, `collectedBy` the desk user, `requestedFor` the member; no member or subscription; Close Day `200`; not in verified revenue |
| 8.8 | "Not yet", then cancelled | Pass (changed) | No record at all now; "Yes" then cancel: `CANCELLED` record with the collector |
| 8.x | No record for `subscriptions.cancel`; assign-plan | Pass | Rejected cancel request: no payment. Assign-plan is direct `POST /subscriptions/staff` (no request) |
| 8.x | Member name on records | **Partial** | `members.create`: `requestedFor` set. Renewal request (`subscriptions.create` with `paymentCollected`): `requestedFor: null` (failure 4) |
| 8.x | Requester notified | **Partial** | Written for reject and cancel, but with role `traveler`; a staff account whose own role is `BRANCH_MANAGER` never sees it in `GET /notifications` (failure 5) |
| 9 | Member Payments tab, non-owner, real payments | Pass | Member with 2 payments: manager, branch admin, desk, no-pii user all `200`, 2 rows; no-pii rows carry no email |
| 6/18 at once | Different memberships | **Fail** | Failure 3 |

### Server failures (not patched)

1. **Expired walk-in gets a period a month ahead (regression from `4930566`).** Expired member (`2026-01-01..2026-02-01`),
   no renewal request. Desk `POST /payments {"userId":U,"branchId":B,"paymentFor":"MEMBERSHIP","referenceEntityId":S,"method":"CASH","amount":3000}`
   `201 "Payment recorded"`; membership `ACTIVE 2027-01-07..2027-02-07` (expected `2026-12-07..2027-01-07`). Same from
   the CMS (`POST /payments` without `referenceEntityId`). Cause: `payment.service.js:404` stores a RENEW marker,
   `:468` activates from today, then `:507`/`:519` `applyRenewal` adds a second period.
2. **Action `collect` on an expired member's own renewal: period a month ahead.** Member `POST /subscriptions/S/renew`
   `200`; desk `POST /payments/{id}/action {"action":"collect","method":"CASH"}` `200`; `ACTIVE 2027-01-07..2027-02-07`.
   Manager collect then verify: same. `payment.service.js:1106` activates, `:1112` renews again.
3. **Simultaneous payments on different memberships time out.** Six new members, one desk `POST /payments` each at
   once: all six `408 {"code":"request_timeout","message":"Request timed out after 15 seconds"}`, five repetitions
   (6x1, 6x3, 3x3); 37 `SequelizeConnectionAcquireTimeoutError` in the server log. Some payments are written after
   the `408` (members later `STAFF_COLLECTED`). Unchanged cause: `_assertOpenMembershipPaymentAmount`
   (`payment.service.js:202`) queries outside the transaction at `:341`, tenant pool of 3. Members without an open
   payment (`r6_b`) did not time out.
4. **Renewal request records have no member name.** Desk `POST /actions/subscriptions.create {"branchId":B,"payload":{"subscriptionId":S,"memberUserId":U,"planId":P,"startDate":"2026-12-07","paymentMethod":"CASH","paymentCollected":true}}`
   `202`; owner `POST /approvals/R/reject {"reason":"not now"}` `200`; record `requestedFor: null` (the request summary
   reads "Renew — Test n8"). `approval.service.js` takes the name from `payload.fullName` only.
5. **The requester cannot read the rejection notice.** `notifyRequester` writes `role: 'traveler'`;
   `readableRoles` (`notifications.service.js:23`) gives a `BRANCH_MANAGER` account `staff` and `host` only. Desk
   `GET /notifications` lists the "Payment request cancelled" row but not `approval_rejected` / `approval_cancelled`.
   An invited team member whose account role is MEMBER would see them.

### Observations

- Host renewal with `startDate` today on a paid member replaces the period from today (`2026-12-02..2027-01-02` becomes
  `2026-12-07..2027-01-07`); the app's Renew screen chooses that date.
- A host renewal of a member whose current payment is dated inside the new period still answers `409` for a second
  payment (`r6_a` R3e, `r4_exp` L): the period guard counts it.

### App changes

- `3184a72`: request records are titled with `requestedFor` (the member), under "Request not carried out ·
  Requested by <staff>"; without a name the title is "Request not carried out". Fixture recaptured from `3265ef0`;
  the test Dio decodes on its own isolate (the captured payment list passed Dio's 50 KB background threshold).
- `a69274b`: the approvals card no longer says "Payment collected and verified" for a rejected or cancelled
  request collected first (it says to return the money) or for an approved one still awaiting verification.

## Round six: retest against `4930566` (2026-12-07)

App `feat/new-423b-app` `900105d`. Server `fix/new-423-hotfix` `4930566`, **unpatched**, local server, own temporary
MySQL 5.7 on port 3327 (removed), fake users. 978 app tests pass; analyzer 143 (unchanged).
**Do not deploy `4930566`:** failure 1 stops staff renewing from the Renew screen, and failure 3 drops payments when
several are taken at once.

### Results

| # | Check | Result | Evidence |
|---|---|---|---|
| 1-9 | Original cases | Pass, except 3 | Case 3: the host Renew screen still cannot record the money (failure 1) |
| X1-X10 | Extras | Pass, except 2 and 3 | 2: failure 1. 3: different memberships at once answer `408` (failure 3) |
| R1-R8 | Round-six checks | Pass, except R3 (action `collect`, failure 2) and R4 (different memberships, failure 3) | |
| 7.1 | Expired member, desk collects | Pass for `POST /payments` and batch collect; **fail** for the Renew screen | `201`, period `2026-12-07..2027-01-07`, check-in `201`. Renew screen: failure 1 |
| 7.2 | End date moves once | Pass for `POST /payments`, batch collect, early renewal; **fail** for action `collect` on an expired member | Failure 2 |
| 7.3 | Yesterday's closed day, owner retry | Pass | `201`, then `409 pending_payment_exists`; one `COMPLETED` row dated `2026-12-07` |
| 7.4 | Rejected cash notifies owner, manager, branch admin | Pass | All three got the rejection |
| 7.5 | CMS renews an expired member | Pass | Lookup `200` with `subscriptions` (`EXPIRED`, Monthly, end date); `POST /payments` without `referenceEntityId` `201`, `ACTIVE` to `2027-01-07` |
| 7.6 | Front desk verify | Pass | `POST /payments/:id/verify` and `action verify`: `403 permission_denied`; unknown id `404` |
| 8.7 | Request rejected after "Yes" | **Partial** | `FAILED` record, 3000, `2026-12-07`, reason kept; no member or subscription; owner notified; Close Day `200`; not in verified revenue. **Collector missing** (failure 4) |
| 8.8 | Request cancelled at "Not yet" | Pass | `CANCELLED` record, no collector, reason `Request cancelled` |
| 8.7/8.8 | Assign-plan as a request | Not applicable | No such request exists: `/actions/subscriptions.create` is a renewal and answers `400 "A subscription is required"` without `subscriptionId`. The app's assign-plan is direct `POST /subscriptions/staff` |
| 8.9 | How the UIs show the records | Fixed in app `900105d` | See below |

### Server failures (not patched)

1. **The host Renew screen still cannot take the money.** Owner, expired member:
   `POST /actions/subscriptions.create {"branchId":B,"payload":{"subscriptionId":S,"memberUserId":U,"planId":P,"startDate":"2026-12-07"}}`
   `200 EXECUTED`; the membership is now `ACTIVE 2026-12-07..2027-01-07` with no new payment. Then
   `POST /payments {"userId":U,"branchId":B,"paymentFor":"MEMBERSHIP","referenceEntityId":S,"method":"CASH","amount":3000}`
   `409 {"code":"pending_payment_exists","message":"A verified payment already exists for this membership","details":{"paymentId":<400-day-old payment>}}`.
   The renewal makes the period current, so the guard (`payment.service.js` `currentPeriod`) counts last year's
   payment. Result: a free month. Same for paid and nearly-ended members, as owner, manager and branch admin.
2. **Action `collect` on an expired member's renewal sets a period a month ahead.** Member
   `POST /subscriptions/S/renew` `200`; desk `POST /payments/{id}/action {"action":"collect","method":"CASH"}` `200`;
   membership `ACTIVE 2027-01-07..2027-02-07` (expected `2026-12-07..2027-01-07`). Verify leaves it. Cause:
   `payment.service.js:849` activates from today, then `:857` `applyRenewal` adds a second period. Batch
   `/payments/collection-action` and `POST /payments` are correct.
3. **Simultaneous payments on different memberships time out.** 6 members, one desk `POST /payments` each, at
   once: all six `408 {"code":"request_timeout","message":"Request timed out after 15 seconds"}`; 3x3 and 6x3 the
   same. Server log: `SequelizeConnectionAcquireTimeoutError`. Some writes commit after the `408` (all three
   memberships `STAFF_COLLECTED` after nine `408`s), so staff are told it failed when it did not. Likely cause:
   `_assertOpenMembershipPaymentAmount` (`payment.service.js:203`) queries without the transaction, inside the
   transaction at `:339`, on a tenant pool of 3 (`TenantDbManager.js:43`). Round five took 14.7 s, just under the
   limit.
4. **A rejected or cancelled request loses who collected the money.** Desk `POST /actions/members.create` `202`;
   "Yes": `POST /approvals/R/collect {"method":"CASH"}` `200` (request `collectedBy` desk, `collectedAt` set); owner
   `POST /approvals/R/reject {"reason":"Plan not available"}` `200`. Record: `FAILED`, `collectedBy` null,
   `collectedAt` null. Same after "Yes" then cancel: `CANCELLED`, no collector. `approval.service.js:46` reads only
   payload markers (`paymentCollected`), not the request's own `collectedBy`/`collectedAt`. With
   `paymentCollected:true` in the payload the collector is kept.
5. **Rejecting a request with no money creates a payment.** Desk `POST /actions/subscriptions.cancel` `202`; owner
   `POST /approvals/R/reject {"reason":"stay"}` `200`: a `FAILED` MEMBERSHIP payment of `0.00` for the desk user, and
   a "Payment request rejected" notification. `approval.service.js:321` runs for every action key.

### Observations

- A request record's `user` is the staff member who sent it (no member exists); the member's name is not on it.
- Rejection notifies the owner and the person who decided (`approval.service.js:90`), not the desk user who sent the
  request; cancel notifies the owner and the canceller.
- Member payment history (`GET /payments?userId=<member>`) never shows a record: its `userId` is the staff member.
  The ledger leaves them out.

### App changes

- `900105d`: the owner Payments tab and the team Payments screen showed the desk user as the member who paid, and
  the detail showed `approval_request:<id>`. They now read "Member request, not added" and "Requested by <staff>",
  the badge says Rejected or Cancelled, no verify or reprint, and the detail shows the reason. Fixture recaptured
  from `4930566` with a rejected (collected first) and a cancelled request.

## Round five: retest against `2b80a8a` (2026-12-06)

App `feat/new-423b-app` `31673d7` (`f8fffcb`, `31673d7`). Server `fix/new-423-hotfix` `2b80a8a`, **unpatched**, local
server, own temporary MySQL 5.7 on port 3319 (removed), fake users. 975 app tests pass; analyzer 143 (unchanged).
**Do not deploy `2b80a8a`:** failures 1 and 2 stop staff taking money from lapsed or renewing members.

### Results

| # | Check | Result | Evidence |
|---|---|---|---|
| 1-9 | Original cases | Same as round four, except 2 and 3 | Case 3 renewal: the host Renew screen can no longer record the money (failure 1) |
| 1 | Extra: new member payment request | Pass | `201`, client `amount` ignored |
| 2 | Extra: renewal money, paid and lapsed | **Fail** | `409 pending_payment_exists` for both (failure 1) |
| 3-10 | Other extras | Pass, except 5 and 6 | 5: `collect` then verify (failure 2). 6: `POST /payments` on a closed day (failure 3) |
| R1 | "Not yet" / "Yes" | Pass | "Not yet": `PENDING`, `collectedBy` null. "Yes": `STAFF_COLLECTED`, `collectedBy` the desk user |
| R2 | Second `POST /payments` after verify; freeze | Pass | `409` with `paymentId`; frozen, unfrozen: `409` (for any earlier payment: failure 1) |
| R3 | Expired: renew, desk cash | Partial | Through `POST /payments`: `ACTIVE`, check-in `201`, lookup finds the member, verify twice leaves the end date. Through action `collect`: end date moves again at verify (failure 2) |
| R4 | 3, 5, 10 simultaneous | Pass | One `201`, rest `409`, no `500` or `408`, same and different memberships; 18 requests over 6 memberships took 14.7 s |
| R4 | Yesterday's closed day | **Fail** | `collect` lands today; `POST /payments` keeps yesterday (failure 3) |
| R5 | Rejected request reads REJECTED | Pass | List `requestStatus: REJECTED`, `paymentRejected: true`, reason in `latestPayment`; detail top-level `REJECTED` |
| R6 | Branch admin never creates verified money | Pass | Host route, `members.create`, enroll, staff plan assignment, CASH and BANK_TRANSFER: 0 verified rows |
| R7 | Contacts without `branchId` | Pass | Manager, desk, branch admin: 12 contact fields; no-pii user: 0 |
| R8 | Reject collected cash | Partial | Access kept, `paymentRejected: true`, owner notified; manager and branch admin not (failure 4) |

### Server failures (not patched)

1. **An earlier payment blocks every new one.** Expired member, last paid 400 days ago. Front desk
   `POST /payments {"userId":U,"branchId":B,"paymentFor":"MEMBERSHIP","referenceEntityId":S,"method":"CASH","amount":3000}`
   returns `409 {"code":"pending_payment_exists","message":"A verified payment already exists for this membership",
   "data":{"paymentId":...}}`; the membership stays `EXPIRED`. Same for the host Renew screen after
   `subscriptions.create`. The period filter was removed from the guard (`payment.service.js`).
2. **Collect then verify moves the end date twice.** Expired member renews; desk
   `POST /payments/{id}/action {"action":"collect","method":"CASH"}` `200`, end `2027-01-06`; owner
   `{"action":"verify"}` `200`, end `2027-02-06`. Only the `POST /payments` route clears the renewal marker.
3. **`POST /payments` on an open payment keeps its old day.** Payment dated yesterday, yesterday closed:
   `201`, `business_date` `2026-12-05`, collected `2026-12-06`.
4. **Rejection notifications miss managers.** The recipient filter uses role keys `ORG_ADMIN` and `BRANCH_MANAGER`;
   the branch roles are `MANAGER` and `BR_ADMIN`. Only the owner is notified.

### Observation

A branch admin or manager adding a member at once now gets an `ACTIVE` member with an uncollected `PENDING`
payment (contract: no marker, no collection). Collect and verify stay possible afterwards.

### App changes

- `31673d7`: both Add Member screens ask "Payment already collected?" after an at-once add that left money
  uncollected, and collect that payment on yes. No receipt for money nobody has taken.
- `f8fffcb`: detail and card say "Payment rejected, membership still active. Cancel it if the money will not
  come." for rejected cash on an active membership; a rejected request no longer reads "Pending Owner Approval".
  Replay fixture recaptured from `2b80a8a`.

## Round four: retest against `ffb2df8` (2026-12-06)

App `feat/new-423b-app` `b9648b5` (`ffc73fc` then `b9648b5`). Server `fix/new-423-hotfix` `ffb2df8`,
**unpatched**, local server, own temporary MySQL 5.7 on port 3319 (removed), fake users. Sections below
describe older server commits and are history. 967 app tests pass; analyzer 143 (unchanged).

**Do not deploy `ffb2df8`:** server failures 1 to 5 affect money or access. **Do not release `b9648b5`
before failure 1 is fixed.**

### Cases

| # | Case | Result | Evidence |
|---|---|---|---|
| 1 | Front desk Add Member with cash | Pass (through approval) | `members.create` `202`, collect `200`, owner approves: `ACTIVE`, `STAFF_COLLECTED`, ledger "awaiting verification", check-in `201`. The member exists only after approval. |
| 2 | Front desk assign plan with cash | Partial | `ACTIVE`, `STAFF_COLLECTED` only with `paymentCollected: true`; `paymentMethod: CASH` alone stays `PENDING`. The app has no front desk screen that sends it. |
| 3 | Renewal with money, no duplicate | Partial | One payment, second request `409 pending_payment_exists`. After verification a second charge is accepted (failure 2). |
| 4 | Collect and verify / record only | Pass | App tests; branch admin verify `403`. |
| 5 | No contacts without `members.pii.view` | Pass | 55 reads answered of 76, plus writes: only the caller's own phone. |
| 6 | Members and requests tabs; old build | Pass | Collected requests are now served with the members. Released `1.1.0+31` screens: 24 / 24. |
| 7 | Collected money on cancelled or rejected | Pass | Verify and reject `200`. |
| 8 | Ledger buckets, Close Day 409 | Pass | `details {count: 4, totalAmount: 12000}`. |
| 9 | Manager Payments tab | Pass | `200` with `userId` and `branchId`. |

### Extra checks

| # | Check | Result | Evidence |
|---|---|---|---|
| 1 | `/me/payment-request` for a new subscription | Pass | `201` twice; `amount: 1` ignored; one payment of 3000. |
| 2 | `POST /payments` for paid and lapsed members | Pass | `201`, one new payment. Access for lapsed members: check 5. |
| 3 | 3, 5, 10 simultaneous `POST /payments` | **Fail** | Always one `201`, never `408`, but `500 database_error` in 16 of 18 runs. |
| 4 | Branch admin `members.create` CASH | Pass | `STAFF_COLLECTED`; verify `403`. |
| 5 | `POST /payments` and `collect` activate, expired too | **Fail** | Failure 3. All other combinations pass. |
| 6 | Cash today lands on today's business day | **Fail** | `collect` passes; failure 5 for `POST /payments`. |
| 7 | Front desk direct add refused | Pass | `403 permission_denied`; both request routes work. |
| 8 | Contacts for manager and front desk | Pass | Owner, manager, desk, branch admin see them; no-PII user sees none. |
| 9 | `GET /invoices?branchId=` | Pass | `200`, the branch's 2 invoices; other branch 0. |
| 10 | Rejected request reads Rejected | Partial | App list (now with the reason) and detail read Rejected. Server sends `requestStatus: PENDING` (failure 6). |

### Server failures (not patched)

1. **"Not yet" is ignored for cash.** Front desk `POST /actions/members.create` with `paymentMethod: "CASH"`
   `202`; no `/collect` call; owner `POST /approvals/{requestId}/approve` `200`. Payment is `STAFF_COLLECTED`,
   `collectedBy` the desk user, membership `ACTIVE`. `member.commands.js` treats `CASH` as collected on
   approvals too. Applies to the app (both Add Member screens) and the CMS.
2. **Second charge after verification.** New member; owner `POST /payments/{id}/action {"action":"verify"}`
   `200`; then desk `POST /payments {userId, branchId, paymentFor: "MEMBERSHIP", referenceEntityId,
   method: "CASH", amount: 3000}` returns `201 "Payment recorded"`. The guard in `payment.service.js` counts
   only completed payments created after the subscription row's `updatedAt`, which verification moves.
3. **Expired member stays expired.** `POST /subscriptions/{id}/renew` (member) `200`; the same desk
   `POST /payments` returns `201`, `status: "STAFF_COLLECTED"`; subscription stays `EXPIRED` and check-in is
   `403 "Subscription is expired"`. The reuse branch activates only `PENDING`.
4. **Two periods for one renewal payment.** Expired member (end `2026-02-01`) renews; one verify; end date
   `2027-02-06` for a monthly plan on 2026-12-06. Same through `collect` then verify.
5. **Reused payment keeps a closed day.** Open payment with yesterday's `business_date`, yesterday closed;
   desk `POST /payments` `201`, `businessDate: "2026-12-05"` on 2026-12-06.
   With 3 to 10 parallel requests: `500 {"success":false,"code":"database_error","message":"A database error
   occurred"}` (server log: lock wait timeout; mapped to 409 only when an open payment is already visible).
6. **Rejected request status.** After reject, list row: `status: "PENDING"`, `requestStatus: "PENDING"`,
   reason only in `latestPayment.rejectedReason`.

### Observations, for the owner

- Rejecting a collected payment leaves the membership `ACTIVE` and check-in works. The contract does not say.
- Released apps still send front desk requests to `/staff/branches/{id}/action-requests`; approving one stores
  the cash as `COMPLETED`, verified by the owner.
- Manager and branch admin `POST /host/branches/{id}/members` with `CASH` stores an uncollected `PENDING`
  payment; `members.create` with the same data stores collected money.
- `SET SESSION innodb_lock_wait_timeout = 1` stays on the pooled connection after the payment.

### App changes

- `b9648b5`: Add Member for team members sends `members.create` through the approval engine (the old route
  could not record a collection), then asks "Payment already collected?". Requests now appear in Approvals,
  not Staff Requests. A manager or branch admin with direct permission now adds the member at once.
  A receipt for an unverified payment no longer reads complete.
- `ffc73fc`: rejection reason on the request card; texts no longer say collection activates nothing; replay
  fixture recaptured from `ffb2df8`.

## Round three: retest against `f3383ed` (2026-12-05)

App `feat/new-423b-app` `22dc0bf`. Server `fix/new-423-hotfix` `f3383ed`, **unpatched**, local server, own
temporary MySQL 5.7 (removed), fake users. Sections below describe older server commits and are history.

**Do not deploy `f3383ed`:** server failures 1 to 3 block normal use.

### Cases

| # | Case | Result | Evidence |
|---|---|---|---|
| 1 | Front desk Add Member with cash | **Partial** | With `paymentCollected: true`: `201`, `ACTIVE`, `STAFF_COLLECTED`, ledger "awaiting verification", check-in `201`. Body without it (what the app and released builds send on `/host/branches/:id/members`): `PENDING`, not collected. Team app flow (request, "mark as collected", owner approves): `ACTIVE`, `STAFF_COLLECTED`, check-in `201`, but the member exists only after approval; check-in before approval is impossible. |
| 2 | Front desk assign plan with cash | **Partial** | Same: `ACTIVE` only with `paymentCollected: true`. The app has no front desk screen that sends it. |
| 2 | Ledger wording "awaiting verification", not "Variance" | Pass | Entry `COLLECTED_AWAITING_VERIFICATION`; app shows "Awaiting verification" and never reads `totals.variance` (still sent). |
| 3 | Member renews, desk records, once | Pass | `201 reused: true`, one new payment; second attempt `409 pending_payment_exists`. |
| 3 | Host renews a paid membership and records the money | **Fail** | Server failure 2. App shows the `pending_payment_exists` text cleanly. |
| 4 | Record and verify: one step; record only: no verify | Pass after app fix | `22dc0bf`; live `collect` then verify (both routes) `200`, `ACTIVE`. Desk verify `403`. |
| 5 | No contacts without `members.pii.view`, dates readable | Pass | 54 reads answered of 76 tried (others 400/403/404/422) and 12 writes; only the caller's own phone (`/me/context`, `/me/bootstrap`). No `{}`, no "Invalid date". Invoices checked after payments existed. |
| 6 | Members tab and New Member Requests; old values parse | Pass | Requests tab holds pending, cancelled and rejected; members lists hold neither. Released `1.1.0+31` (`cd7bc7a`) host screens rendered the captured answers: 24 / 24 (layout overflow ignored; team workspace not run). |
| 7 | Collected money on cancelled or rejected request | Pass | Verify and reject `200`; membership stays cancelled. Cash recorded on a rejected request can be verified. |
| 8 | Ledger buckets, Close Day 409 | Pass | `awaitingVerification`, `verifiedBucket`, `totalBucket`; `409 unverified_payments_block_close` `details {count: 4, totalAmount: 12000}`; closes after all decided. |
| 9 | Member Payments tab, non-owner manager | Pass | `GET /payments?userId&branchId` `200` for manager, branch admin, desk. Without `branchId` still `400` (the app sends it). |

### Server failures (not patched)

1. **Member checkout is blocked.** `POST /api/v1/me/payment-request` `{"subscriptionId":"<new request>","method":"BANK_TRANSFER"}`
   answers `409 {"code":"pending_payment_exists","error":{"details":{"paymentId":"<id>","collected":false}}}` for every
   member who has just subscribed (`CASH` too). The app calls this right after subscribing and needs the payment id to
   upload proof. New in this series of commits (`me.service.js:313`).
2. **Renewal money on a paid membership cannot be recorded.** `POST /api/v1/actions/subscriptions.create` `200
   {"status":"EXECUTED"}`, then `POST /api/v1/payments` `{userId, paymentFor:"MEMBERSHIP", referenceEntityId, method:"CASH",
   amount:3000}` answers `409 pending_payment_exists "A verified payment already exists for this membership"` (owner,
   manager, branch admin). Same for a lapsed, previously paid member paying at the desk (`payment.service.js:354-366`).
3. **Three or more simultaneous `POST /payments` all answer `408 request_timeout`** after 15 s; one payment is saved.
   Two give `201` + `409`. Default tenant pool (3).
4. **A role without `payments.verify` creates verified money.** Branch admin `POST /api/v1/actions/members.create`
   `{branchId, payload:{fullName,email,planId,startDate,paymentMethod:"CASH"}}` `200`; the payment is `COMPLETED`,
   `verifiedBy` = the branch admin, whose own flag is `canVerify: false` (`member.commands.js:110` passes
   `role: 'GYM_HOST'`; `gym.service.js:1918`). The app's team Add Member uses this call.
5. **The two ways of collecting differ.** `POST /payments/:id/action {"action":"collect"}`: membership stays `PENDING`,
   check-in `403 Subscription is pending`. `POST /payments` on the same open request: `ACTIVE`, check-in `201`.
6. **Expired member who renews and pays the desk stays `EXPIRED`** (check-in `403`) until verification.
7. **Front desk holds `members.create` at request tier only**, yet `POST /host/branches/:id/members` answers `201` and,
   with `paymentCollected: true`, activates the member without approval. Older than this commit.
8. `POST /api/v1/staff/branches/:id/action-requests` `{actionType:"add_member", payload:{...}}` by the desk user answers
   `400 referenced_record_not_found` (`staff-actions.routes.js:50` uses the role assignment id as `staffId`). The test
   user had a role assignment and no `gym_staff` row; whether real accounts have one was not checked.

Also seen: a manager (who has `payments.verify`) adding through `/host/branches/:id/members` without
`paymentCollected` gets `PENDING`, while the owner gets `COMPLETED`.

### App changes (`22dc0bf`)

- "Collect and verify" on the host subscription detail and the team payment sheet, with the approver's waiver and
  start date choices. A refused verify is retried without collecting twice.
- Fixture `server_f3383ed.json` replaces `server_c0f5b82.json`. The capture now records the "POST /payments on a
  waiting request" call against its own member, because the server now collects that request (`201 reused`).
- 961 tests pass; analyzer 143.

### Not covered

No phone or simulator, printer or push. CMS not touched. Host Payments rows for an uncollected payment still offer no
action (open the request instead). **Open owner decision:** whether front desk Add Member should create the member at
once (failures 7 and case 1); the app keeps the approval flow until then, and sends no `paymentCollected`.

## Round two: retest against `c0f5b82` (2026-12-05)

App `feat/new-423b-app` `4489e33`. Server `fix/new-423-hotfix` `c0f5b82`, **unpatched**, local server, own
temporary MySQL, fake users. Sections below this one describe older server commits and are history.

**Do not deploy `c0f5b82`:** failures 1 to 4 are new in this commit or block the rules asked for.

### Failures, with the exact response

1. **Timestamps become `{}` for a caller without `members.pii.view`.** `GET /payments/:id` sends
   `"createdAt":{}, "paidAt":{}, "verifiedAt":{}, "collectedAt":{}`. Same on subscription list and detail
   (`subscribedAt`, `createdAt`), `/payments`, `/ledger/today`, `/ledger/day`, `/ledger/entries` and both member
   lists. `/ledger/today` also dumps the model itself:
   `"ledgerDay":{"dataValues":{...},"_previousDataValues":{...},"_options":{...}}`.
   The app's own parsing throws on the host Subscriptions row (`subscribedAt`), subscription detail payment,
   team Payments, ledger today and ledger entries. Cause: `src/utils/pii.utils.js` walks `Date` and Sequelize
   objects with `Object.entries`. Released apps are affected too, so the app was not changed to absorb it.
2. **A renewal of a paid membership cannot be recorded.** After `POST /actions/subscriptions.create` (200),
   `POST /payments` naming it, or naming nothing, answers
   `409 pending_payment_exists "An open payment already exists for this membership"` for owner, manager and desk.
   The ledger does not move. Cause: `payment.service.js` `findExistingMembershipPayment` counts a `COMPLETED`
   payment on an `ACTIVE` membership as open. A released app shows "Renewal Completed!".
3. **Contact details still sent without `members.pii.view`:** `GET /organizations/me/members` without `branchId`
   (`members[].email`, `.phone`), `GET /organizations/me/members/search?email=` (`user.email`, `.phone`),
   `GET /users` and `/users/:id`, and the responses of `POST /subscriptions/staff` and
   `POST /host/branches/:id/members` (`user.email`, `.phone`).
4. **A second payment is still accepted** while money is collected and not verified:
   - no `referenceEntityId` and no `paymentFor`: `201 COMPLETED`, `referenceEntityId: null`;
   - no `referenceEntityId` and no `branchId`: `201 COMPLETED`, `referenceEntityId: null, branchId: null`;
   - member `POST /me/payment-request`: `201 PENDING` beside the `STAFF_COLLECTED` payment.
5. **Three simultaneous `POST /payments` in one organisation all answer `408 request_timeout`** (same member or
   different members); one payment is still saved, and other requests of that organisation can time out for about
   25 s. Also on `ca51270`, so not new. Default tenant pool is 3 (`TENANT_POOL_MAX_CONNECTIONS`); invoice work
   inside the transaction appears to need a further connection (not proven). With a pool of 20, 8 parallel
   requests gave exactly one `201` and seven `409`.

### Scenario table

| Scenario | Server | App |
|---|---|---|
| Pending, submitted, waiting request | Pass | Pass |
| Collected; collected on a new day | Pass | Pass |
| Approved; Add Member "Verified by"; another branch | Pass | Pass |
| Rejected; failed; expired; rejected then approved | Pass | Pass |
| Cancelled request, no Verify | Pass (detail and lists send `FAILED` / `CANCELLED`) | Pass |
| Member renewal, desk collects, owner verifies | Pass | Pass |
| Host renews a paid membership and records the money | **Fail** (2) | Says nothing was recorded |
| Cancel a paid membership, ledger unchanged | Pass | Pass |
| Cancel collected money, then Verify | Pass | Pass |
| Close Day: unverified blocks, verify, close; closed day refused | Pass | Pass |
| Front desk cash by `POST /payments`: `STAFF_COLLECTED`, in ledger, blocks close | Pass | Pass after app fix |
| Front desk Add Member / assign "cash" | Payment `PENDING`, not collected, not in ledger, Close Day `200` | Offers Record collection |
| Second payment naming the membership, or no id with `paymentFor` and `branchId` | Pass (409) | Pass |
| Second payment, other shapes | **Fail** (4) | App sends none of them |
| Parallel payments | **Fail** (5) | n/a |
| No contact details without `members.pii.view` | **Fail** (3); ledger, payment and subscription reads pass | n/a |
| Same payloads still readable | **Fail** (1) | **Fail** |
| Detail and lists agree on payment status | Pass | Pass |
| Front desk 403 on verify and reject | Pass (action route; legacy `/payments/:id/verify` answers 404) | Not offered |
| Old pending payment verified by owner (and legacy `/verify`) | Pass | Two steps: Record collection, then Verify |

Flags are unchanged from the `ca51270` table below; an uncollected payment now also refuses front desk reject.

### App changes (`4489e33`)

- Payments > Pending also asks for `status=STAFF_COLLECTED` (accepted by `main` too); front desk cash was missing.
- `STAFF_COLLECTED` reads "Collected" on the payments list and member payment history.
- Renew and Record Payment say nothing was recorded on `pending_payment_exists`.
- Fixture `server_c0f5b82.json` replaces `server_ca51270.json`. In the capture script the first payment of the
  renewal scenario is backdated 40 days, because rows made in the same second have no stable order.
- 956 tests pass; analyzer 143.

### Not covered

CMS not tested or changed (another session has uncommitted edits on `feat/new-423b-cms`). From its committed code,
its "Awaiting verification" tab compares `status === 'STAFF_COLLECTED'`, and reads now send `status: PENDING`, so
front desk cash would not appear there (not run). No phone or simulator run. A `STAFF_COLLECTED` row without
`collected_at` (made with SQL) is left out of the ledger; whether real data has such rows was not checked.

## Retest against hotfix `ca51270` (2026-12-04)

App `feat/new-423b-app` `a0caf09`. Server `fix/new-423-hotfix` `ca51270`, **unpatched**, local server, fake users.
Tested first at `7a282f5`; `ca51270` arrived during the run and every check was repeated on it.
The sections below this one describe `5ff1dbc` and are history; the test patch is no longer used.

**Do not deploy `ca51270` yet:** items 1 to 3 below.

### Fixed in the server

Subscription `status` keeps its own value. Owner, branch manager and front desk get the right flags on a
collected payment. The branch member list has `membershipStatus`. A second `POST /payments` naming a membership
with an uncollected pending payment answers 409 `pending_payment_exists`. Weekly and monthly summaries carry no
contact details.

| Flags (record / verify / reject) | Owner | Manager | Front desk | Manager without `members.pii.view` |
|---|---|---|---|---|
| Uncollected payment | yes / no / no | yes / no / no | yes / no / no | yes / no / no |
| Collected (cancelled too) | no / yes / yes | no / yes / yes | no / no / no | no / yes / yes |
| Verified | no / no / no | no / no / no | no / no / no | no / no / no |

Same values on subscriptions list and detail, payments list and detail, and ledger entries. Front desk gets 403
on weekly, monthly and `/ledger/entries`.

### Still wrong

1. **A second payment is still accepted.** (a) The membership's money is collected, not verified, and
   `POST /payments` names it: `201`, `COMPLETED`, membership `ACTIVE`, payments `['COMPLETED','STAFF_COLLECTED']`,
   both in the ledger. (b) No `referenceEntityId`: `201`, `referenceEntityId: null`, the request stays pending.
2. **Contact details still reach a caller without `members.pii.view`.** `/ledger/entries`:
   `entries[].user.email`, `.user.phone`, `.creator.email`, `.creator.phone`, `.createdByEmail` (the member's own).
   `/subscriptions/staff` rows: `creator.email`, `creator.phone`, `createdByEmail`. Subscription and payment
   detail: `user.email`, `user.phone`, `creator.*` on the payment and invoice. `/host/branches/:id/members`:
   `users[].email`, `users[].phone`.
3. **Cash recorded by front desk with `POST /payments` is missing from the ledger.** The payment is `PENDING`
   with `collectedAt` set and `canVerify: true`, but `/ledger/today` has no entry (total 0) and Close Day
   succeeds (`200`). The ledger counts `STAFF_COLLECTED` and `COMPLETED` only.
4. A voided payment on `GET /subscriptions/staff/:id` reads `status: "CANCELLED"`; the lists send the legacy
   `FAILED`.

Fixed since `7a282f5`: flags are booleans (were `null`), and a payment staff created offers Record collection
(was nothing at all).

5. The action route still accepts `verify` and `reject` on an uncollected payment (`200`) although the flags do
   not offer them. **Owner decision:** a first request can no longer be rejected from the app without recording a
   collection first.

### App changes in this round

- A flag sent as `null` is a no. Only a missing flag keeps the older rule.
- Record collection follows `canRecordCollection`, so a member's renewal can be collected.
- An uncollected payment says it can be verified after collection.
- Change Plan (member with no running membership) no longer posts a second payment. For the owner this recorded
  one membership twice (ledger +6000 for a 3000 plan); this predates the hotfix.
- Renew says when a payment is already waiting, instead of "Renewal Completed!".
- NEW-385's Change Plan test now asserts that no second payment is sent; that screen no longer records one.

### Scenarios

| Scenario | Server | App | Wrong response |
|---|---|---|---|
| First-time request pending; submitted; waiting request | Pass | Pass (Record collection only) | |
| Collected, not verified; collection on a new day | Pass | Pass | |
| Approved; Add Member by owner with "Verified by"; another branch | Pass | Pass | |
| Rejected; failed; expired | Pass | Pass | |
| Cancelled request, no Verify | Fail | Pass | detail `status: "CANCELLED"` |
| Rejected, then approved | Pass | Pass | |
| Member renewal, not collected | Pass | Pass after fix | |
| Staff-created pending | Pass | Pass | |
| Mixed-day close, direct and requested | Pass | Pass | |
| Collection into a closed day | Pass | Pass | `409 ledger_day_closed` |
| Cancel a paid membership, ledger unchanged | Pass | Pass | |
| Cancel collected, then Verify | Pass | Pass | |
| Close Day after a cancelled collected request | Pass | Pass | |
| Second payment, pending, with membership id | Pass | Pass | `409` |
| Second payment, without id, or money collected | Fail | Not guarded | `201` |
| Members badge, filter, branch `membershipStatus` | Pass | Pass | |
| Contact details without permission | Fail | n/a | item 2 |
| Cash recorded by front desk reaches the ledger | Fail | n/a | item 3 |

953 tests pass; analyzer 143. Collected-money states for rejected and failed requests were not produced.

### CMS

Not tested or changed: `gymsera_cms` `feat/new-423b-cms` had another session's uncommitted work.

## Do not deploy server `feat/new-423-ledger-followups` yet

Two defects, both seen on the local server. This app does not work around them.

1. **A subscription's `status` is replaced by its payment's status** on `GET /subscriptions/staff` and
   `GET /subscriptions/staff/:id`. `paymentFlags()` returns `status`, and `subscription.service.js` spreads it
   onto the row and onto `subscription`. Seen: an active member reads `PENDING` or `FAILED`, a cancelled one
   `COMPLETED`. In the app both Subscriptions tabs fail to load, and the detail screen shows "An unexpected
   error occurred" unless the latest payment is `PENDING`. The released app decodes the same way.
2. **Every capability flag is `false`, for the owner too,** on `/subscriptions/staff`,
   `/subscriptions/staff/:id`, `/payments` and `/payments/:id`. The controllers read `req.grants`, which these
   routes never set (`can.atAnyBranch` sets `permittedBranchIds` only; the other three have no `can`). An app
   that obeys the flags, `master` included, offers no Verify, Reject or Record collection there. Only the
   ledger entries carry correct flags.

`NEW-423b-server-test-patch.diff` removes both **for testing only**: it drops the two fields from the
subscription spread, and treats a missing `req.grants` as allowed. The second half is not a fix: the real one
must resolve the caller's permissions per branch.

## Other server points

- `GET /host/branches/:branchId/members` still sends no `membershipStatus` (seen). The app keeps using
  `subscriptionStatus` there.
- `GET /ledger/entries` still sends email and phone inside `user` to a caller without `members.pii.view`
  (from the code; the top-level fields are gated). The app shows only the top-level ones.
- Ledger entry flags ignore the caller's permissions (from the code). The app also checks `payments.verify`.
- `POST /payments` for someone with a waiting request records a second payment (seen). Without a subscription
  id it is `COMPLETED`, linked to nothing, and the request stays pending. With one, the membership activates
  and the request's own payment stays `PENDING`, still verifiable.

## App changes

| Screen | Change |
|---|---|
| Ledger (day, week, month, all branches) | Reads `totals.total` as a number and `totalBucket` as the bucket. Buttons from the entry's own flags; no more one detail read per row. Names from `memberName`, `collectedByName`, `verifiedByName`. |
| Everywhere a payment's state shows | Uses `paymentStatus`, so a voided payment reads Cancelled. |
| Host and team Payments, member payment and subscription history | Verify / Reject follow the flags, so collected money of a cancelled membership can be decided. |
| Subscription detail, team verification sheet | Record collection follows `canRecordCollection` alone. "Cannot be verified" is no longer shown to someone who lacks the permission. |
| Team Subscriptions | A row opens whenever the server still offers an action, cancelled memberships included. |
| Record Payment (host) | Lists the branch's waiting first-time requests; tapping one opens the request. Nothing is recorded from the list. |

With a server that sends no flags (today's production), each screen keeps its earlier status rule.

Cancelling a membership needed no app change: the app never asked for a reason.

## Scenarios

Widget tests on captured responses, not a phone. "Server" is the local server's own behaviour.

| Scenario | Server | App, server as pushed | App, with test patch |
|---|---|---|---|
| First-time request pending | ok | Fail: lists do not load, no buttons | Pass |
| Submitted, not collected | ok | Fail: same | Pass |
| Collected, not verified | ok | Fail: list and detail error | Pass |
| Approved and activated | ok | Fail | Pass |
| Rejected | ok | Fail | Pass |
| Cancelled request, no Verify | ok | Fail | Pass |
| Failed (set in the database) | ok | Fail | Pass |
| Rejected, then approved | ok | Fail | Pass |
| Renewal | ok | Fail: reads Pending, no buttons | Pass |
| Expired (set in the database) | ok | Fail | Pass |
| Staff-created pending (set in the database) | ok | Fail: no buttons | Pass |
| Add Member with payment, "Verified by" filled | ok | Fail (lists) | Pass |
| Another branch | ok | Fail (lists) | Pass |
| Mixed-day close, direct and requested | ok | Pass | Pass |
| Collection on a new business day | ok | Fail: no button | Pass |
| Collection into a closed day, server's sentence | ok | Fail: no button | Pass |
| **Cancel a paid membership, ledger unchanged** | ok (member and host, no reason) | Ledger pass; detail fails | Pass |
| **Cancel collected-unverified, then Verify** | ok (stays cancelled) | Ledger only | Pass |
| **Close Day after a cancelled collected request** | ok: blocks, then closes once verified | Pass | Pass |
| Waiting request found from Record Payment | lookup finds it | Fail | Pass |
| Members badge and filter | ok | Pass | Pass |

Totals: 949 tests pass. `fvm flutter analyze` 143 (`master` 144: one unused import fewer). Against the server as
pushed, 21 of the 50 scenario tests fail. On `master`'s code, 11 of the 50 fail with the patched responses.

## Release order

Server first, after the two defects are fixed and the scenarios re-run. Then the app.

## Phone test list (after the server is fixed)

1. New Member Requests: a pending request shows Verify, Reject and Record collection to the owner.
2. Front desk: sees Record collection / Mark as collected, and no Verify.
3. Record collection by bank transfer: today's date shown, the ledger entry shows that method and the name.
4. Verify from the ledger: receipt prints with member and plan.
5. Weekly and Monthly: names, "Verified by", Load more.
6. Cancel a paid membership (as member, then as host): ledger totals do not move.
7. Cancel a collected request, then Verify it from the ledger and from the subscription.
8. Close Day with that payment unverified: the dialog names it; after Verify the day closes.
9. Payments tab: a voided payment reads Cancelled.
10. Record Payment: choose the branch, tap a waiting request, finish it there.
11. Members tab: an expired member reads Expired.
12. All-branches ledger: counts and amounts match the two branches added up.

## Not tested

- Any phone or simulator, receipt printing, push notifications, a real payment provider.
- Which buttons a front desk or manager gets from a correctly fixed server (the test patch allows everyone).
- Collected money on a rejected or failed request (only cancelled was produced).
- Cancel with refund, and the approver's side of a close request.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
