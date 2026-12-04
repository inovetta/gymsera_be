# NEW-423 app: follow the server's flags, collection method, ledger entries, member status

App branch `feat/new-423-app` (gyms_era, from `master` `678e328`). Contract: `docs/API_CONTRACT_V2.md` A12.1.
Built against gymsera_be `feat/new-423-ledger-followups` `129aec7`, which is **not merged**.
No version or build number change, no release build.

## Before the server branch is merged

Found while testing against `129aec7`. Server code was not changed.

1. **A paid membership cannot be cancelled.** `subscription.service.js:489-501` requires `voidReason` when the
   latest payment is `STAFF_COLLECTED` **or `COMPLETED`**. A member cancelling a paid membership gets
   `409 payment_void_required` and has no way to send a reason (seen). A host gets the same, and no app build
   sends `voidReason` (seen).
2. **Cancelling with a reason erases verified money.** The `COMPLETED` payment becomes `CANCELLED` and leaves the
   ledger totals (seen: verified 9 / 27000 to 8 / 24000). The code checks no ledger day, so a closed day would
   change too (from the code, not run).
3. **`GET /ledger/entries` ignores `members.pii.view`.** `ledger.controller.js` `getEntries` never reads the
   grants; each entry carries `user.email`, `user.phone` and the creator's email. The app shows neither.
4. **Installed app builds from `master` break on the new shapes.** `totals.total` is now `{count, amount}`
   (`ledger.service.js:267`): those builds show **Total Rs 0**. A `CANCELLED` payment makes their subscription
   detail fail to load (seen: the new tests on `master` throw "`cancelled` is not one of the supported values").

## Other server gaps (the app works around or shows them)

- `/ledger/entries` entries have no `memberName` or `collectedByName` (the app reads `user.fullName` and
  `collector.fullName`; where there is no collector it shows "—").
- Payments created by staff subscription and Add Member are completed with no `verifiedBy`: "Verified by —".
- `canRecordCollection` is true for money already collected; the app also checks the payment is `PENDING`.
- `GET /payments` and ledger entries carry no flags. Payments screens still go by status; the ledger reads the
  flags from the subscription detail.
- `GET /host/branches/:branchId/members` sends no `membershipStatus`; that screen keeps its own rule.
- `POST /payments/collection-action` without `method` now records `CASH` (`payment.service.js:1012`). The app does
  not call it; older clients that do would overwrite a requested bank transfer.

## Screens changed

| Screen | Change |
|---|---|
| Host subscription detail | Verify, Reject, Record collection follow the server flags; a line says why when Verify is not offered; Record collection has a method picker, the business day and the server's refusal; `CANCELLED` payment renders |
| Team verification sheet | Same flags; "Mark as collected" uses the same dialog; the receipt prints the method collected |
| Team Subscriptions | A request with nothing left to decide is not tappable |
| Member subscription history (host) | Verify / Reject follow the flags |
| Ledger Today and day view | Member name; email and phone only when on the entry; Verify (or only Reject) from the flags; receipt after Verify |
| Ledger Weekly, Monthly | Entries table from `/ledger/entries`, 20 per page with "Load more"; the day rows stay |
| Ledger all branches | Totals and counts from `awaitingVerification` / `verifiedBucket` / `total`; Weekly and Monthly entries paged per branch |
| Close Day dialog | Same dialog for a direct and a requested close; names the member |
| Host Members tab | Badge and filter use `membershipStatus`: All, Active, Expiring, Expired, On hold (was All, Active, Inactive by account status) |
| Team Payments | No receipt reprint for a `CANCELLED` payment |

There was no "Pending" filter on any Members screen (NOT REPRODUCED); none was offered.

## Scenarios

Widget tests replaying responses captured from the local server (`test/regression/new_423_scenarios_test.dart`,
fixture `test/fixtures/new_423/server_129aec7.json`). Not run on a phone. `*` state set in the local database.

| Scenario | Screens | Result |
|---|---|---|
| First-time direct request pending | Requests, Members, Detail, Ledger, My Plans | Pass |
| Payment submitted, not collected | Requests, Detail, Ledger | Pass |
| Collected, not verified | Requests, Detail, Ledger, team list | Pass |
| Approved and activated | Subscriptions, Members, Detail, Ledger | Pass |
| Rejected | Requests, Detail, Ledger, team list, My Plans | Pass |
| Cancelled | Requests, Detail, Ledger, member history | Pass |
| Failed * | Requests, Detail, Ledger | Pass |
| Rejected, then approved | Subscriptions, Members, Detail | Pass |
| Existing member renewal | Subscriptions, Members, Detail | Pass |
| Expired member * | Subscriptions, Members (badge "Expired"), Detail | Pass |
| Staff-created pending request * | Subscriptions, Members, Detail | Pass |
| Staff Add Member with payment | Members, Ledger | Pass |
| Member at another branch | Subscriptions, Members, all-branch Ledger | Pass |
| Mixed-day close, direct and requested | Ledger, Close Day dialog | Pass |
| Added: cancelled request offers no Verify | Detail, Ledger (cancelled with collected money *: Reject only) | Pass |
| Added: collection on a new business day * | Detail, dialog | Pass |
| Added: collection into a closed day | Dialog shows the server sentence | Pass |

Full `flutter test`: 939 passed. `flutter analyze`: 144 findings, the same count as `master`.
On `master`, 20 of the 40 new tests that ran there failed. The NEW-420 scenarios stay on their `044f6fc` capture
(two expectations updated: `method` is sent with `collect`; that server sends no all-branch counts).

## Order of release

Server first, once points 1 to 4 are settled. Against today's production server the new app still collects (the
extra `method` is logged and ignored), but Weekly and Monthly entries show an error and all-branch totals show no
counts.

## Phone test list

1. Host, New Member Requests: open a pending request. Record collection shows the requested method selected and today's date.
2. Change the method to Cash and record. The ledger entry shows Cash, today, your name as collector.
3. Close today's ledger, then try to record another collection: the server's sentence stays in the dialog.
4. Front desk: "Mark as collected" opens the same dialog; the receipt prints the chosen method.
5. Open a cancelled and a rejected request: no Verify, no "Record collection".
6. Ledger Today: each entry shows the member's name; a role without contact permission sees no email or phone.
7. Verify from the ledger with a paired printer: the receipt prints with member and plan.
8. Weekly and Monthly: entries listed; "Load more" with more than 20.
9. Owner, all branches: counts on all three totals; Weekly lists entries under each branch.
10. Members tab: an expired member reads "Expired"; try each filter chip.
11. Close Day with an unverified payment, as owner and as a manager who requests it: same dialog, once.
12. Pull to refresh and small-screen layout of the ledger entry rows and the dialog.

## Not tested

Any phone or simulator; receipt printing; push notifications; a real payment provider (set in the database);
the approver's side of a close request; more than one page on a real server beyond the captured two pages.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
