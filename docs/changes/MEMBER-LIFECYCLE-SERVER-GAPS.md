# Member lifecycle server gaps

Base: `origin/main` `3364298b3fba8d04a8a49904bdf1bad18dacda0f`

Branch: `fix/member-lifecycle-server-gaps`

No database migration was added.

## a. Current subscription on host member rows and detail

`GET /organizations/me/members`, `GET /host/branches/:branchId/members`, and `GET /users/:id`'s `data.user` now include `currentSubscription`. It is `null` when no subscription is visible to the caller; otherwise it is:

```json
{
  "id": "<MemberSubscription UUID>",
  "status": "ACTIVE",
  "planId": "<MembershipPlan UUID>",
  "planName": "Monthly",
  "endDate": "2027-02-01",
  "branchId": "<Branch UUID>"
}
```

The ID is the tenant `MemberSubscription.id`. A requested `branchId` constrains the list and detail selection to that branch. With no branch filter, the response selects the newest ACTIVE subscription among the caller's permitted, gender-visible branches; if there is none, it selects the most recent visible subscription. Existing member permissions and branch gender scope still govern the row and its subscription data. No contact or other personal fields were added.

## b. Member-specific host plan picker

`GET /membership-plans/host?forUserId=<member User UUID>` returns its usual success envelope and `data.plans` array, filtered against that member's effective gender using the existing membership audience assertion. MALE sees EVERYONE and MEN; FEMALE sees EVERYONE and WOMEN; OTHER or unknown gender sees EVERYONE only. Account gender remains authoritative under the existing resolver; desk snapshot/profile fallback is used where applicable. A failed account gender lookup returns HTTP 503 with code `gender_lookup_unavailable`. Without `forUserId`, host plan list behavior is unchanged.

## c. Member code search

Both `GET /organizations/me/members?q=<text>` and `GET /host/branches/:branchId/members?q=<text>` now match `memberCode` in addition to the existing name, email, and phone fields. Contactless members remain eligible for the search; their email remains redacted. This works for rows that already have a device identity PIN.

## d. Coded lifecycle not-found response

Missing subscription targets on host lifecycle quote/apply/detail handlers now return the standard error envelope with HTTP 404 and code `subscription_not_found`, for example:

```json
{
  "success": false,
  "message": "Subscription not found",
  "code": "subscription_not_found",
  "error": {
    "code": "subscription_not_found",
    "message": "Subscription not found",
    "requestId": "<request UUID>"
  },
  "requestId": "<request UUID>"
}
```

The quote routes are `POST /host/subscriptions/:id/renew-quote`, `/change-plan-quote`, and `/upgrade-quote`; the branch permission middleware now uses the same code when it cannot resolve the subscription.

## e. Lifecycle quote response contract

Before this change, the three host quote routes returned operation-specific data with `amount` and `currency`, but no common `subtotal`, `discountTotal`, or `total`. Renewal and change-plan could also return quote IDs, period/plan details, and line items; upgrade returned `amount`, `priceDifference`, `creditAmount`, plan/option details, period, lines, and quote ID. The renewal response's `amount` was not a substitute for a common `total` field in the host app contract.

All three responses now retain every previous field and add these fields as JSON numbers (the same numeric major-unit representation as the existing quote `amount` fields):

```json
{
  "subtotal": 5100,
  "discountTotal": 0,
  "total": 5100,
  "currency": "PKR"
}
```

For upgrade, `subtotal` is the selected target option price, `discountTotal` is zero, and `total` is the server-calculated amount due after the existing proration credit. For renewal/change-plan, the values come from the existing quote calculation; when a legacy plan-price fallback is used, `subtotal` and `total` equal the plan amount and `discountTotal` is zero.

The complete common success envelope remains `{ success, message, data, meta }`. Each `data` retains the operation's old fields:

- Renewal: `quoteId?`, `expiresAt?`, `pricingOptionId?`, `membershipType?`, `durationLabel?`, `effectiveMonthly?`, `lines?`, `taxLine?`, `subscriptionId`, `operation: "RENEW"`, `plan`, `amount`, `currency`, `period`, plus the three additive money fields.
- Change-plan: the same quote fields where present, `subscriptionId`, `operation: "CHANGE_PLAN"`, `plan`, `amount`, `currency`, `effectiveDate`, `period`, plus the three additive money fields.
- Upgrade: `subscriptionId`, `operation: "UPGRADE"`, `quoteId`, `expiresAt`, `plan`, `pricingOptionId`, `membershipType`, `priceDifference`, `creditAmount`, `amount`, `currency`, `period`, `lines`, `taxLine`, plus the three additive money fields.

## f. Plan-ID-only upgrade

Before this change, the service had a legacy plan-price calculation when no pricing option was selected, but the host upgrade apply validator required `pricingOptionId`, `membershipType`, and `quoteId`; the request therefore could not use the plan-ID-only path. `upgrade-quote` also required an option in practice.

Now `upgrade-quote` accepts `planId` alone and chooses the first active INDIVIDUAL pricing option for that target plan. It returns its selected `pricingOptionId` and quote ID. If no active option exists, it returns 409 `pricing_option_inactive`. Upgrade apply also accepts `{ "planId": "<UUID>" }` alone and uses the existing server-side legacy plan-price delta. Explicit option-based upgrades still require a quote ID and retain the target-branch direct permission and audience checks.

## g. Staff detail allowed actions

`GET /subscriptions/staff/:id` adds the following to its existing `data.allowedActions` object. Each action is `{ "allowed": boolean, "reasonCode": string|null }`:

```json
{
  "renew": { "allowed": true, "reasonCode": null },
  "changePlan": { "allowed": true, "reasonCode": null },
  "upgrade": { "allowed": true, "reasonCode": null }
}
```

`renew` uses the caller's branch `subscriptions.create` permission and is state-disabled for PENDING/CANCELLED/REJECTED/FAILED. `changePlan` uses `subscriptions.plan.change` and is available for ACTIVE/FROZEN/EXPIRED. `upgrade` uses the same permission and is available for ACTIVE/FROZEN. Permission denial gives `permission_denied`; an unsupported state gives `invalid_state`.

## h. Contactless filter and member-code allocation findings

`GET /organizations/me/members?noContact=true` now filters to members with no email and no phone. Existing response fields still mark those rows `noContact: true` and redact email.

Not every member currently has a `memberCode`. The code is rendered only when a tenant `member_device_identity` row exists. Contactless desk accounts allocate a PIN during enrolment; desk accounts with contact details and existing members without a device identity do not get a PIN just by appearing in the member list, so their `memberCode` is `null` until a device identity path assigns one. The PIN is unique within one tenant: `member_device_identity.pin` has a unique index and the tenant sequence skips any already-used PIN. The public display is `M-` plus a PIN padded to at least six digits; it can grow beyond six digits.

Smallest safe follow-up: assign each member a per-tenant sequential member number at enrolment and expose it additively as `memberCode`, with an additive migration and backfill/sequence setup. This task intentionally does not build that fix.

## Red-first and green results

Red-first runs used a detached clean worktree at the base SHA above, with Redis disabled. `new-423-hotfix-round3-http.test.js` failed on absent currentSubscription/member-code behavior; the clean-base branch memberCode search assertion failed because the member was absent from the result. `new-432-pricing-quote-purchase.test.js` failed on missing common quote money fields and missing `forUserId` filtering. The plan-ID-only apply regression exposed HTTP 422 from the old required-field validator; after the route contract change it returns 200. A clean-base lifecycle missing-target test returned 404 with no response code; the new middleware/controller paths return `subscription_not_found`. Green focused runs: member list/detail and both memberCode list routes 31/31; quote, audience, and lifecycle-not-found tests 22/22; combined focused total 53/53. `npm run lint:src`: 0 errors, 243 warnings. Final serial shards on fresh databases, Redis disabled: shard 1 186 suites / 1,644 tests; shard 2 186 / 1,570; shard 3 185 / 2,338. Earlier runs on accumulated MySQL containers were discarded after OOM; final shard 2 and 3 used fresh MySQL 5.7 containers.
