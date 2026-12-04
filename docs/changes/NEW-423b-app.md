# NEW-423b app: follow the amended A12.1 contract

App branch `feat/new-423b-app` (`02553b0`, from `master` `7e0f73c`). Tested against `gymsera_be` `5ff1dbc`
(`485b65b` adds documents only) on a local server with fake users.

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
