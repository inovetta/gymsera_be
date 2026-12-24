# Post-invoice joining-fee waiver

## Behaviour

Staff can waive a joining fee after the membership invoice has been issued, but only while the payment is still `PENDING`. The waiver is limited to the positive `JOINING_FEE` amount actually present in the quote/invoice. Membership price and `SECURITY_DEPOSIT` lines are unchanged. Family payments are refused with `family_quote_required`; their fee must be handled in the family quote.

The original `MembershipPricingSnapshot.lines` JSON is immutable. The invoice's joining-fee `InvoiceLine.amount` becomes `0.00`; its snapshot records `originalAmount`, `waived: true`, and `waivedAmount`. Invoice `discountAmount` increases by the waived amount and `totalAmount` falls to the reduced payment amount. The payment amount is reduced in the same transaction. An append-only `AuditLog` entry uses action `payments.waive_joining_fee` and stores original/final/waived amounts, adjusted lines, actor, timestamp, reason, and whether the request came from `COLLECT` or `VERIFY`. Preview records the same action with trigger `QUOTE` and the original/final/waived amounts, actor, timestamp, and reason. No migration is required.

## CMS requests and responses

On collection-preview, payment-action, and batch collection requests, `waiveJoiningFee` must be a JSON boolean when present. The server rejects strings/numbers (including `"true"`, `1`, and `"1"`) with HTTP 422 `validation_failed`; it does not coerce them. A true waiver request also needs a trimmed `reason` string with 10–500 characters. `reason` is the existing shared request key; old CMS builds which omit it receive HTTP 422 with `joining_fee_waiver_reason_required`.

| Route | Request fields | Permission | Response |
|---|---|---|---|
| `POST /api/v1/subscriptions/staff/:id/collection-preview` | `waiveJoiningFee`, `reason`, optional `startDate` | `subscriptions.view` and, for a waiver, `payments.waive_joining_fee` at the subscription branch | `data.quotedTotal`, `data.total`, `data.currency`, `data.quotedLines[]`, dates, and on a waiver `data.waivedAmount` / `data.joiningFeeWaived`. The joining line has `type: JOINING_FEE`, `amount: 0`, `waived: true`, and `originalAmount`. |
| `POST /api/v1/payments/:id/action` with `action: collect` or `collectAndVerify` | `action`, `method`, `waiveJoiningFee`, `reason` (plus existing `startDate`, `shift`, `notes`) | `payments.record` plus `payments.waive_joining_fee`; `collectAndVerify` also requires `payments.verify` | `data.payment` has the reduced amount and the payment's normal status fields. |
| `POST /api/v1/payments/:id/action` with `action: verify` | `action`, `waiveJoiningFee`, `reason` (plus existing `notes`, `startDate`) | `payments.verify` plus `payments.waive_joining_fee` | `data.payment` has the reduced amount and `COMPLETED` status. |
| `POST /api/v1/payments/collection-action` | `paymentIds[]`, `method`, `waiveJoiningFee`, `reason` | `payments.record` plus `payments.waive_joining_fee` at every target branch | Existing batch result: `data.collected`. |

## Refusal codes

- `joining_fee_waiver_reason_required` (422): reason missing, under 10, or over 500 characters.
- `permission_denied` (403): caller lacks the waiver grant at the target branch.
- `joining_fee_not_owed` (409): no positive joining-fee line is owed; membership and security amounts cannot be discounted by this action.
- `family_quote_required` (409): family lifecycle payment; use the family quote waiver.
- `payment_already_collected` (409): payment is no longer pending collection, including a waiver attempted during verification after a separate collection.
- `subscription_not_collectable` (409): membership has been cancelled, rejected, or failed.
- `joining_fee_invoice_unavailable` (409): there is no matching issued invoice to adjust.
- `joining_fee_waiver_audit_failed` (500): the required audit could not be written; the entire waiver transaction rolls back.
- `validation_failed` (422): `waiveJoiningFee` was present but was not a JSON boolean.
- `joining_fee_waiver_not_allowed_online` (422): fail-closed refusal unless `method` is exactly an offline allowlist value (`CASH` or `BANK_TRANSFER`), all gateway fields are empty (`provider`, `gatewayName`, `providerReference`, `gatewayTransactionId`), `providerStatus` is empty/`NONE`/`CANCELLED`, and `source` is empty or `STAFF`. Unknown methods and source values are refused. `allowedActions.waiveJoiningFee` calls the same predicate. The Payment model has no session, checkout, or intent columns; if such identifiers are added, they must be added to this shared predicate before use.
- `joining_fee_waiver_unavailable` (409): payment is not a membership payment.

Repeated application while the payment remains pending is idempotent: the row lock and existing immutable adjustment record prevent a second deduction. Verify and collect re-read the payment amount under the payment row lock immediately before transition, so a stale instance cannot restore the original amount. Batch waiver and collection run in the same transaction; any invalid item rolls back the entire batch. Audit write failures return HTTP 500 `joining_fee_waiver_audit_failed` and roll back all invoice and payment edits. Completed payments are never edited; downstream ledger totals and refund balances use the reduced paid amount. Revenue reports therefore include only the money actually collected, while the invoice line and waiver audit retain the waived amount.

## Verification record

Issue → root cause: collection preview ignored frozen quote lines; collect/verify reduced only the payment amount and did not update invoice lines or preserve a post-invoice reasoned adjustment; action availability considered neither actual fee owed nor family/state constraints. Pattern reused: existing quote snapshots, invoice lines, branch permission checks, payment row locks, and append-only tenant audit logs. Fix: one locked waiver service updates payment, invoice totals, invoice joining line, and audit atomically without changing the pricing snapshot; preview returns the same effective line overlay. Regression coverage: `tests/integration/post-invoice-joining-fee-waiver.test.js` and `tests/regression/new-425-action-parity.test.js`. Results are recorded in the branch handoff after the full CI-style run.
