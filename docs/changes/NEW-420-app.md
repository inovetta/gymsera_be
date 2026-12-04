# NEW-420 app (gyms_era `feat/new-420-app`): members, new member requests, ledger

Needs the server at `044f6fc` or newer (contract A12). No version or build number change.

## What changes

| Screen | Change |
|---|---|
| Host > Members | Shows every page of the server list; the client-side branch filter is gone. New "N members" header. Tapping a row opens the member at the row's branch. |
| Branch Members | Loads every page, one row per person; the header counts the rows. |
| Host > Subscriptions | New "New Member Requests" tab (`view=new_member_requests`), badge from `meta.pendingNewMemberRequests`. The old list sends `view=regular`. Cards show requester, plan, branch, period, status and payment state. |
| Subscription detail | "Record collection" (direct request, payment not collected, `payments.record`). Approve / reject also on a collected payment. A rejection needs a reason. |
| Ledger (host and team) | Awaiting verification (count, amount), Verified, Total. Entries with amount, method, date, status, Collected by, Verified by, source. Verify needs `payments.verify`. Weekly / Monthly: tap a day for its entries. "Variance" is gone (the old adjustment type reads "Amount correction"). |
| Close Day | 409 `unverified_payments_block_close` opens a dialog with count, total and those payments. No retry. |
| Source card (detail) | Long email or verifier name wraps instead of overflowing (older bug). |

## Empty fields on old records

| Field | Shown as |
|---|---|
| Ledger `collectedByName`, `verifiedByName` | "—" |
| Ledger `collectedAt` | `paidAt`, else the business date |
| Ledger `source` / `provider` | "Staff" / "Provider" |
| Collector not recorded | "Not recorded" |
| Bucket counts or buckets missing | amount without a count; falls back to `pending`, `verified`, `expected` |
| Card plan, user, branch | "—" |
| No payment on a subscription | "Payment: No payment" |
| `newMemberRequest` missing | treated as false |
| Payment status `EXPIRED` | "Expired" (it threw before) |

## Verification

- `test/regression/new_420_scenarios_test.dart`: 25 / 25. It replays bodies captured from a local server at
  `044f6fc` with fake users. On `master` (8fd1aa1) 21 of the first 24 fail.
- `flutter test`: all pass. `flutter analyze`: 144 findings, the same as `master`.
- Live, same endpoints and bodies as the app: collect, verify, reject, close 409, close 200 with uncollected
  and rejected requests still open.
- Not run on a phone or simulator.

| # | Scenario | Screens checked | Result |
|---|---|---|---|
| 1 | First-time direct request pending | Requests, Members, Detail, Ledger, My Plans | Pass |
| 2 | Payment submitted, not collected | Requests, Detail, Ledger | Pass |
| 3 | Collected, not verified | Requests, Detail, Ledger | Pass |
| 4 | Approved and activated | Subscriptions, Members, Detail, Ledger | Pass |
| 5 | Rejected | Requests, Detail, Ledger, My Plans | Pass |
| 6 | Cancelled | Requests, Detail, Ledger, member history | Pass |
| 7 | Failed (status set in SQL) | Requests, Detail, Ledger | Pass |
| 8 | Rejected, then approved | Subscriptions, Members, Detail | Pass |
| 9 | Existing member renewal | Subscriptions, Members, Detail | Pass |
| 10 | Expired member (dates set in SQL) | Subscriptions, Members, Detail | Pass |
| 11 | Staff-created pending (state set in SQL) | Subscriptions, Members, Detail | Pass |
| 12 | Staff Add Member with payment | Members | Pass |
| 13 | Member at another branch | Subscriptions, Members, Branch Members, all-branch Ledger | Pass |
| 14 | Mixed-day close | Ledger, Close Day dialog | Pass |

## Found on the server (not changed here)

1. `action=collect` works on a payment whose business day is CLOSED. The entry then awaits verification inside
   the closed day, and verify answers 409 `ledger_day_closed`, so it cannot be verified. Seen live.
2. `collect` does not restamp `businessDate`: money collected later lands on the day the request was made.
   It also keeps the method (`BANK_TRANSFER` for a direct request), even if cash was taken.
3. All-branches ledger totals have no `awaitingVerification` / `verifiedBucket` counts. The app adds up the
   per-branch counts.
4. Weekly and monthly reads return no entries. All-branches weekly / monthly has no day drill-down.
5. Ledger entries carry no member name, so a row names no member and verifying from the ledger prints no
   receipt.
6. The subscription list's `latestPayment` has no `rejectedReason`. The app says "Rejected" when a FAILED
   payment has `verifiedAt`, else "Failed".
7. Branch members pagination counts membership rows, not people.

## Phone test list

1. Member account: request a plan at a gym you have never joined. My Plans shows it as pending.
2. Host: Subscriptions > New Member Requests shows it; the badge goes up. The person is not in Members.
3. Host: open it, Record collection. Payment reads "Awaiting verification"; Ledger shows it under Awaiting verification.
4. Host: Ledger > Close day. The dialog names the count, total and that payment.
5. Host: verify it from the ledger. It moves to Verified; Total is unchanged; the member appears in Members.
6. Second member: request, then reject with a reason. Card reads REJECTED; nothing in the ledger.
7. Rejected request: Record Cash Payment, then check it activates.
8. Third member: request, then cancel from the member app. Both sides show it cancelled.
9. Close the day with only an uncollected request left. It closes.
10. Staff with `payments.record` but not `payments.verify`: no Verify in the ledger; Record collection works.
11. All-branches ledger, Weekly, Monthly: three groups, no "Variance"; tap a day.
12. Open an old subscription and an old ledger day: nothing crashes.
13. Small phone: the two subscription tab titles and the detail buttons fit.
14. With a receipt printer: verify from the Payments screen still prints.
