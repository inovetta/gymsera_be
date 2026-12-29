# Front Desk collection and joining-fee waiver requests

Branch: `fix/front-desk-waiver-requests`

This change addresses the Front Desk collection preview, adds an approval-first joining-fee waiver request, applies the same rule to family collections, and aligns branch member lists with gender-scoped counts.

## API contract

| Route | Request | Success response | Permission and behavior |
|---|---|---|---|
| `POST /subscriptions/staff/:subscriptionId/collection-preview` | `{ startDate?, waiveJoiningFee?, reason? }` | Existing collection preview fields (`total`, `quotedTotal`, `quotedLines`, dates); approved waiver adds `waiverRequest` with requester/approver/reason details. | `subscriptions.view` or `payments.record` at the target branch. Direct waiver needs `payments.waive_joining_fee`. A current approved request is reflected without changing payment or invoice during preview. |
| `POST /subscriptions/staff/joining-fee-waiver-requests` | `{ targetType: "PAYMENT" | "FAMILY", targetId, reason }` | `201 { success, data: { request } }` with id, target, branch, status, reason, requester/time, decision fields, and joining-fee amount. | `payments.record` at the collection branch. Reason is trimmed and must be 10–500 characters. Only CASH/BANK_TRANSFER, no gateway markers, an issued invoice with joining fee > 0, and an uncollected membership payment qualify. Create records no collection. One PENDING or APPROVED request can be open per target. |
| `GET /subscriptions/staff/joining-fee-waiver-requests?branchId=:id` | Optional branch UUID query | `200 { success, data: { requests: [...] } }`, pending only. | `payments.waive_joining_fee` at the branch. Without `branchId`, only branches where the caller has the permission are included; no eligible branch is `403 permission_denied`. |
| `POST /subscriptions/staff/joining-fee-waiver-requests/:requestId/decision` | `{ decision: "APPROVE" | "DECLINE", decisionNote? }` | `200 { success, data: { request } }`; decision note is trimmed and max 500 characters. | `payments.waive_joining_fee` at the request branch. A stale target is cancelled and responds `409 waiver_request_stale`. |
| `POST /payments/:paymentId/action` | Existing `{ action: "collect" | "verify" | "reject", method? }` contract | Existing payment response; approved waiver metadata is returned as `joiningFeeWaiver`. | `payments.record` for collection and `payments.verify` for verification. Collection applies an approved request atomically to the payment/invoice and records request, requester, approver, times, reason, and fee amount in the audit trail. Verification returns the same waiver provenance. |
| `POST /me/families/:familyId/contactless-members` | `{ slotNumber, relationship: "SIBLING", fullName, allowedToAdd: true, gender? }` | `201 { success, data: { familyMemberId, slotNumber, relationship: "SIBLING", state: "NEEDS_DESK_COMPLETION" } }` | Authenticated payer who owns an unpaid family request. `allowedToAdd` must be true. No email/phone is accepted; no login, notification, email or SMS is created. Gender is required only for a gender-limited membership plan. Current plans have no age rule, so date of birth is not requested or accepted. |
| `POST /me/families/:familyId/invitations` | `{ slotNumber, relationship, email }` or `{ slotNumber, relationship, phone }` | Existing `202` invitation response. | An email or E.164 phone must match one verified active account. The existing account is linked to the slot; no duplicate account is created. Phone invitations use existing in-app notification only; no SMS is sent. |

Coded errors include `permission_denied` (403), `validation_failed` or `joining_fee_waiver_reason_required` (422), `joining_fee_waiver_not_allowed_online` (422), `joining_fee_not_owed` (409), `waiver_request_already_open` / `waiver_already_approved` (409), and `waiver_request_stale` (409). Messages are plain and do not expose the private target snapshot.

The existing permission catalogue already contains `payments.waive_joining_fee`; no new permission was introduced. Owner and Org Admin have it by default. Branch Manager and Front Desk do not. Requesters need collection permission, not waiver permission. Approvers get in-app/push notifications through the existing `approvalService.notifyApprovers` mechanism; no SMS is sent.

## Family fee rule

Family quotes contain one joining-fee line per person. The family joining fee is the sum of those lines; the waiver covers that whole family joining fee. In the regression fixture, two Rs 1,500 fees total Rs 3,000. The quote/preview shows the reduced Rs 5,000 family total while preserving the Rs 8,000 invoice until collection. Collection then reduces the payment and invoice, zeros both joining-fee lines, and the family report uses the Rs 5,000 collected amount. Verification includes requester, approver, and reason.

## Contactless and account-linking audit

| Path | Server path and finding |
|---|---|
| Traveller payer creates a family and adds siblings | `POST /families` creates a payer-owned draft. `POST /families/:familyId/contactless-members` accepts a no-contact sibling request with explicit payer consent and leaves the slot in `NEEDS_DESK_COMPLETION`; staff finish the identity at the desk. `POST /families/:familyId/invitations` resolves a matching verified email or E.164 phone to the existing account and links it without creating a duplicate. The checked Flutter `gyms_era/lib` tree contains no family feature or caller for these routes. |
| CMS New family | The earlier read-only CMS checkout was stale (`feat/new-425-cms`, HEAD `17616a5`). Fetched `origin/main` is `fb62a0a` and contains `/gym/family` with Families, New family, Plans and Report tabs; New family renders `FamilySalePanel` at `/gym/family/sell`. Backend contactless support is used by that panel. |
| Staff family sale panel | `POST /host/families/staff/quote` supports `identityType: "CONTACTLESS"` with a name, `noContact: true`, and confirmed desk consent. `identityType: "EXISTING_USER"` currently links through verified email invitation. No Flutter family/sale panel source was present in the checked app tree. |
| Desk member added to a family | `POST /host/families/:familyId/members/contactless` requires `family.manage`, `members.create.direct`, name, no phone/email, and recorded in-person desk consent; it creates a contactless member and family roster event. |
| Finish desk details | `POST /host/families/:familyId/members/:memberId/complete-desk-identity` completes a previously consented identity using the existing member code and records consent; it does not create a second account. |
| Single-member desk enrollment | `gym.service.enrollMember` and `user.service.createMember` now resolve matching email/phone to the existing active member account, reject cross-account matches with `member_identity_conflict`, and allow a no-phone/no-email contactless member. Contactless responses redact the synthetic email. |

## Member-list comparison

The checked Flutter listing screen passes its `branchId` into `GET /host/branches/:branchId/members`; it sends `q`, optional `status`, optional `gymGender`, `page`, and `limit` (100 in the all-pages provider). It reads `data.users` and `data.pagination`. Default “All” omits `status`, and the current source passes the branch UUID, not the business/listing ID.

The matching count request is `GET /host/branches/:branchId/members/summary`, which returns `data.byGender = { male, female, notSet, total }`. It has no status, gender, or paging query. Before this change the summary used the default `BOTH` gender scope while the list resolved branch scope. Both handlers now resolve the requested branch's effective scope, so restricted staff get counts for the same branch-gender population as the list. The list and summary use the activated membership set and latest authoritative subscription; a supplied `status` filters only list rows.

The host-level organization list is `GET /organizations/me/members?q&status&membershipStatus&gymGender&page&limit`, returning `data.members` and `pagination`. Its summary is `GET /organizations/me/members/summary`, returning `data.byGender`. The gym-level endpoints return `data.users` for a single branch. These response keys differ by contract.

With a valid branch UUID and no filters, the listing endpoint returns visible branch members in `data.users`; a wrong branch/listing ID returns 404. A supplied status or gender filter can yield an empty list while the unfiltered summary remains populated. Agent B traced the reported `0 Members` screen to Flutter response parsing. Existing server callers keep the same `data.users` and `data.pagination` contract; the only server behavior change is that branch-restricted callers now receive gender summary counts scoped to the same branch population as the list. Unrestricted `BOTH` callers are unchanged.

## Migration and regression coverage

Tenant migration `045_joining_fee_waiver_requests` creates the request/audit-state table and raises the target tenant schema version to **45**. Rollout is explicit: preview with `node src/scripts/run-tenant-migrations.js --dry-run`, apply with `node src/scripts/run-tenant-migrations.js` across active tenant databases, then gate with `node src/scripts/run-tenant-migrations.js --check`. Migration 045 is not automatic. The traveler sibling flow reuses existing contactless-member, family-consent and roster-event schema, so it does not add migration 046.

`tests/integration/front-desk-waiver-requests.test.js` covers permission-coded errors, no-money request creation, duplicate pending/approved requests, approvals and declines, offline-only eligibility, stale method/start date cancellation, Owner/Org Admin/Branch Manager/Front Desk roles, single and family collection/verification/reporting, contactless enrollment/family quote, existing-account linking, and branch gender-scope agreement. `tests/integration/family-tenant-selection.test.js` covers the traveler sibling consent, plan-gender requirement, no-message behavior and existing phone-account linking (18/18 passed).
