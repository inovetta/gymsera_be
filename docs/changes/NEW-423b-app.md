# NEW-423b app: follow the amended A12.1 contract

App branch `feat/new-423b-app` (`02553b0`, from `master` `7e0f73c`). Tested against `gymsera_be` `5ff1dbc`
(`485b65b` adds documents only) on a local server with fake users.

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
