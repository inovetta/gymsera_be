# Front Desk collection and joining-fee waiver requests

Branch: `fix/front-desk-waiver-requests`

This change fixes staff collection preview, adds approve-first joining-fee waiver requests, applies the same rules to family collections, and supports a contactless sibling request from a traveller payer.

## API contract

All routes below are under `/api/v1`. Coded errors use `{ success: false, error: { code, message } }`; messages are plain text and expose no target snapshot.

| Route | Request | Response fields and behavior | Permission |
|---|---|---|---|
| `POST /subscriptions/staff/:subscriptionId/collection-preview` | `{ startDate?, waiveJoiningFee?, reason? }` | Existing quote fields plus `allowedActions.waiveJoiningFee` and `allowedActions.requestJoiningFeeWaiver`, each `{ allowed, reasonCode }`. `waiverRequest` is `null` or the latest request, with `status`, `decidedAt`, optional `decisionNote`, and optional `cancelReason`; it carries `requester` and, after a decision, `approver`. For `APPROVED` only, it also carries `approvedBy` as an alias of `approver`. `PENDING`, `APPROVED`, `DECLINED`, and `CANCELLED` are distinct. Approved requests automatically change the quote; no payment is recorded by preview. | `subscriptions.view` or `payments.record` to preview. Direct waiver requires `payments.waive_joining_fee`; request requires `payments.record` without waiver permission. |
| `POST /subscriptions/staff/joining-fee-waiver-requests` | `{ targetType: "PAYMENT" | "FAMILY", targetId, reason }` | `201 { success, data: { request } }`. Request includes `id`, target, branch, status, trimmed reason, requester/time, decision fields, cancellation reason and joining-fee amount. Creating it records no money. | `payments.record`. The actor must not hold `payments.waive_joining_fee`; a holder gets `409 waiver_direct_action_required` and must use direct waiver. Reason is 10–500 trimmed characters. |
| `GET /subscriptions/staff/joining-fee-waiver-requests?branchId=:id` | Optional branch UUID | `200 { success, data: { requests } }`; each row contains request fields, requester, masked-or-null `memberName`, `planName`, `branchName`, and `currency`. Returns pending requests only. | `payments.waive_joining_fee` at the requested branch. Without a branch ID, only branches where the caller holds the permission are included. |
| `POST /subscriptions/staff/joining-fee-waiver-requests/:requestId/decision` | `{ decision: "APPROVE" | "DECLINE", decisionNote? }` | `200 { success, data: { request } }`. Decision note is trimmed and at most 500 characters. | `payments.waive_joining_fee` at the request branch. The requester cannot decide their own request. |
| `POST /payments/:paymentId/action` | `{ action: "collect" | "verify" | "reject", method?, waiveJoiningFee?, reason? }` | Payment response includes `allowedActions.waiveJoiningFee` and `allowedActions.requestJoiningFeeWaiver`, plus `familyId` and `targetType: "FAMILY"` for family payments. Approved requests auto-apply with stored reason and approver. | Collection needs `payments.record`; verification needs `payments.verify`; direct waiver needs `payments.waive_joining_fee`. |
| `GET /payments?branchId=:id` and `GET /payments/:paymentId` | Existing filters/IDs | Each membership payment carries `allowedActions.waiveJoiningFee` and `allowedActions.requestJoiningFeeWaiver` as `{ allowed, reasonCode }`; family payment rows include `familyId` and `targetType: "FAMILY"`. | Existing `payments.view` plus the branch-resolved permissions in each action. |
| `GET /subscriptions/staff/:subscriptionId` | No body | `data.subscription` and each family-linked payment row include `familyId` and `targetType: "FAMILY"`. Subscription and payment `allowedActions` include `waiveJoiningFee` and `requestJoiningFeeWaiver`, each `{ allowed, reasonCode }`. | Existing `subscriptions.view`; actions are computed separately from branch grants. |
| `POST /me/families/:familyId/contactless-members` | `{ slotNumber, relationship: "SIBLING", fullName, allowedToAdd: true, gender?: "MALE" | "FEMALE" }` with `Idempotency-Key` header. `dateOfBirth` is rejected with `422 validation_failed`. | `201` with `{ familyMemberId, slotNumber, relationship: "SIBLING", state: "NEEDS_DESK_COMPLETION" }`. A repeated key is idempotent. No login, email, phone, notification, email message, or SMS is created. Gender is required when the plan audience is anything other than `EVERYONE`. Current plans have no age rule, so date of birth is not accepted. | Authenticated payer who owns an unpaid family request; explicit `allowedToAdd: true` consent is required. |
| `POST /me/families/:familyId/invitations` | `{ slotNumber, relationship, email }` or `{ slotNumber, relationship, phone }` | Existing `202` invitation response. A matching verified active account is linked; no duplicate account is created. Phone invitations use existing in-app notification only; no SMS is sent. | Authenticated payer who owns the family request. |

### Error codes

| HTTP | Code | Meaning |
|---:|---|---|
| 400 | `idempotency_key_required` | Contactless sibling request has no valid idempotency key. |
| 403 | `permission_denied` | Caller lacks the branch permission for the action. |
| 404 | `waiver_request_not_found` | Waiver request ID does not exist. |
| 404 | `family_collection_not_found` | Family is not awaiting collection. |
| 404 | `family_not_found` | Family request is not available to the payer. |
| 409 | `waiver_request_already_open` | A pending request already exists for this target. |
| 409 | `waiver_already_approved` | The target already has an approved waiver request. |
| 409 | `waiver_request_decided` | Request is no longer pending. |
| 409 | `waiver_direct_action_required` | Caller has direct waiver permission and must use the direct waiver action. |
| 409 | `waiver_self_decision_forbidden` | Requester cannot approve or decline their own request. |
| 409 | `waiver_request_stale` | Plan, start date, quote, method, or fee changed; request was cancelled and must be resubmitted. |
| 409 | `waiver_request_quote_changed_at_collection` | Locked collection state differs from the approved snapshot; request is cancelled and no money is recorded. |
| 409 | `payment_not_awaiting_collection` | Payment is not awaiting collection. |
| 409 | `joining_fee_invoice_unavailable` | Issued joining-fee invoice is unavailable. |
| 409 | `joining_fee_not_owed` | Target has no joining fee to waive. |
| 409 | `family_capacity_reached` / `family_slot_occupied` | Family slot cannot accept a sibling. |
| 422 | `joining_fee_waiver_reason_required` | Trimmed reason is shorter than 10 or longer than 500 characters. |
| 422 | `joining_fee_waiver_not_allowed_online` | Payment has gateway data or is an online method. |
| 422 | `joining_fee_waiver_unavailable` | Target is not an eligible membership collection. |
| 422 | `waiver_target_type_invalid` | `PAYMENT`/`FAMILY` does not match the collection target. |
| 422 | `family_member_consent_required` | Traveller payer did not affirm permission to add the sibling. |

Other input errors retain their route-specific validation codes. The waiver reason validator always returns `joining_fee_waiver_reason_required` for a missing or invalid reason, including family sale-panel quotes.

Clients must handle these `waiverRequest.cancelReason` codes: `QUOTE_CHANGED`, `PAYMENT_METHOD_CHANGED`, `START_DATE_CHANGED`, `COLLECTION_NO_LONGER_AWAITING`, `TARGET_CHANGED_BEFORE_DECISION`, `DIRECT_WAIVER_APPLIED`, `COLLECTION_WITHOUT_APPROVED_WAIVER`, and `QUOTE_CHANGED_AT_COLLECTION`. The last code is written when the approved snapshot fails revalidation inside the collection transaction; that response is HTTP 409 `waiver_request_quote_changed_at_collection`. These are machine-readable codes; the earlier free-text cancellation reasons are no longer written.

An applied waiver remains in request state `APPROVED`; the transaction's `payments.waive_joining_fee` audit record with `afterState.waiverRequestId` is the applied marker. A later collection attempt returns HTTP 409 `payment_not_awaiting_collection` and does not change the request or add another waiver adjustment. The existing response fields remain sufficient: clients display the request as approved and use the payment status plus `joiningFeeWaiver` details to show the completed collection.

## Permissions and notifications

The existing permission catalogue contains `payments.waive_joining_fee`; no permission name was added. Owner and Org Admin have it by default. Branch Manager and Front Desk do not by default. Requesters need collection permission but cannot hold waiver permission. Approvers must hold `payments.waive_joining_fee` in the target branch; a requester is also rejected by the decision handler if their user ID equals `requestedBy`.

Approver notices use `approvalService.notifyApprovers`. `metadataJson.deepLinkTarget: { type, id }` identifies the API target (payment or family); it is an identifier object, not a URL. The pending-list API is `GET /api/v1/subscriptions/staff/joining-fee-waiver-requests?branchId=:id`.

The current notification metadata writes `deepLink.route: "/host/subscriptions/staff/joining-fee-waiver-requests"`. That string is not the pending-list API path: the registered API endpoint is under `/api/v1/subscriptions/...`, and no `/api/v1/host/subscriptions/staff/joining-fee-waiver-requests` endpoint is registered. Treat `deepLink.route` as a client navigation hint, not an API path. No SMS is sent.

The server implements the family identifiers in the staff payment list through `payment.service.listPayments` → `withJoiningFeeWaiverContract`, and in subscription detail through `subscription.service.getForStaff` → `withFlags`. `tests/integration/front-desk-waiver-requests.test.js` asserts family IDs and target types on checkout and on staff subscription detail (`data.subscription` and `data.payments[0]`). It does not currently assert a family-linked row from `GET /payments`; that list behavior is confirmed by the service implementation, not by a dedicated response assertion in the suite.

## Family joining-fee rule

The family quote has one joining-fee line per person. The family joining fee is the sum of all those lines, and a waiver covers the whole family joining fee. Directly authorized staff can waive it in the family quote or collection action. A non-holder can request one waiver for the family collection. Quote, preview, payment, invoice, collected payment, verification details, receipt and family report use the same family-wide amount and reason/provenance.

## Contactless and account-linking audit

| Path | Server finding |
|---|---|
| Traveller payer creates a family and adds siblings | `POST /me/families/:familyId/contactless-members` accepts a no-contact sibling name with explicit payer consent, reserves the slot before account creation, and leaves it `NEEDS_DESK_COMPLETION`. A deterministic account ID derived from the request idempotency key makes retries safe. Tenant profile, consent and roster writes are in the tenant transaction. Since the global account DB and tenant DB can differ, a failed tenant transaction is compensated by deleting the newly created contactless account after the transaction rolls back; a retry with the same key uses the same account ID. |
| CMS Family page and Finish desk details | The read-only CMS checkout at `feat/new-425-cms`, HEAD `17616a5`, was stale. Fetched `origin/main` was `fb62a0afa34fc0f798d76288f2ec3c2584890f31`; it contains `/gym/family` with Families, New family, Plans and Report tabs, and the family detail page shows Finish desk details only when `family.manage` and direct member creation are both present. Front Desk has only the `members.create` request tier and no `family.manage`, so the UI and API both keep this action hidden/denied. New family renders `FamilySalePanel` at `/gym/family/sell`. |
| Staff family sale panel | `POST /host/families/staff/quote` supports `identityType: "CONTACTLESS"` with name, `noContact: true`, confirmed desk consent, and `identityType: "EXISTING_USER"` linking verified email. Invalid waiver reasons now use `joining_fee_waiver_reason_required`. |
| Desk member added to a family | `POST /host/families/:familyId/members/contactless` already requires `members.create.direct`; it does not require `family.manage`. |
| Finish desk details | `POST /host/families/:familyId/members/:memberId/complete-desk-identity` requires both `family.manage` and `members.create.direct`; the family roster action reports the same gate. Front Desk sees the “Needs desk details” badge, but a manager finishes it. Front Desk has only the `members.create` request tier, not `.direct`, and no `family.manage`, so it cannot directly add a family desk member or finish one. The current owner decision did not authorize granting those permissions. |
| Single-member desk enrollment | `gym.service.enrollMember` and `user.service.createMember` resolve matching email/phone to an existing active member account, reject cross-account matches with `member_identity_conflict`, and allow a no-phone/no-email contactless member. Contactless responses redact the synthetic email. |
| Flutter family features | The Flutter app has traveller family flows under `lib/features/family` and staff family flows under `lib/features/host_family`; the earlier claim that it had no family feature was incorrect. |

## Member-list comparison

The gym listing screen calls `GET /host/branches/:branchId/members` with `q`, optional `status`, optional `gymGender`, `page` and `limit`; it reads `data.users` and `data.pagination`. The matching count request is `GET /host/branches/:branchId/members/summary`, returning `data.byGender = { male, female, notSet, total }`, without status, gender or paging query. The host organization list is `GET /organizations/me/members?q&status&membershipStatus&gymGender&page&limit`, returning `data.members` and `pagination`. Agent B traced the reported empty gym listing to Flutter response parsing. No server list contract was changed for this issue.

## Migration and regression coverage

Tenant migration `045_joining_fee_waiver_requests` creates the request table, including status, decision note and cancellation reason, and raises tenant schema version to **45**. Up validates all required column types/nullability and all indexes before version 45 can be recorded. It is idempotent for a complete matching table and fails with named missing/incompatible schema elements for a partial table. Dry run remains non-mutating. Rollback drops the table and deletes all waiver request records (data loss). For existing tenants, the operator runs the migration explicitly: `node src/scripts/run-tenant-migrations.js --dry-run`, apply with `node src/scripts/run-tenant-migrations.js` across tenant databases, then gate with `node src/scripts/run-tenant-migrations.js --check`. By design, new-tenant provisioning (`tenant-provisioning.service.js`) and the admin `reactivateTenant` path (`admin.service.js`) also call `runTenantMigrations`; these call paths remain unchanged. If a tenant is reactivated before 045 was applied by the operator elsewhere, `reactivateTenant` runs pending migrations as part of reactivation, so 045 is applied there first; a migration error aborts that reactivation.

Tests in `tests/integration/front-desk-waiver-requests.test.js`, `tests/integration/tenant-migrations-045-waiver-table.test.js`, and `tests/integration/family-tenant-selection.test.js` cover the permission, migration, idempotency, concurrency, rollback compensation and response contracts. Red-first results and full-shard results are recorded in the task report after final validation.
