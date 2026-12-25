# Inactive and archived plans are not sellable

## Contract

- A plan is saleable only when `status === "ACTIVE"` and `isDeactivated === false`.
- A pricing option is saleable only when `status === "ACTIVE"`.
- Attempts to quote, enroll, renew, change or upgrade using an unavailable plan or option return HTTP 422, code `plan_not_available`, with a generic message that does not reveal the plan's state.
- This applies to current and older clients. Existing subscriptions are not rewritten when a plan is later disabled or archived. Historical detail, invoices, reports and access continue reading the stored subscription and plan name.
- No migration or environment setting is required.

## Staff plan list

`GET /api/v1/membership-plans/host` defaults to saleable plans only (`status=ACTIVE` and `isDeactivated=false`). `includeInactive=true` includes both active and deactivated plans, but still excludes archived plans (`status=INACTIVE`). `includeInactive=false` is equivalent to the default; any other supplied value returns 422 `validation_failed`. The persisted `MembershipPlan.status` enum has only `ACTIVE` and `INACTIVE`; plans have no persisted `DRAFT` status. Pricing options have a separate `DRAFT` status and are not saleable.

The Plans management list in the app and CMS must send `includeInactive=true`. Any new-sale picker must omit `includeInactive` (or send `false`). The Archive action (CMS Delete Plan and app delete/archive controls) sets plan `status=INACTIVE`; that archived plan is hidden in both list modes. Deactivate sets `isDeactivated=true` while leaving status ACTIVE; it appears only in management mode. Pricing-option summaries continue to expose active options only.

## Scope

The shared check is applied at quote/enrollment/renewal and plan-change boundaries: ordinary first-payment quote and subscribe, staff quote, direct staff enrollment and preview, renewal, change-plan and upgrade; family draft/purchase/renewal and member-add/replacement quotes; approval validation/execution; and referral quote/use. Public plan lists, business discovery and branch discovery filter to active, public, non-archived plans. Family plans offered for sale also require an active, non-archived base plan and active option.

Reads for existing subscriptions remain status-independent: subscription history/detail, invoices, payment history, reports, family roster/QR, attendance and device/access synchronization retain the existing plan name and entitlement. Plan management can still display inactive plans. Archived plans do not appear in host pickers or admin plan management lists.

## Regression coverage

`tests/integration/inactive-plans-not-sellable.test.js` covers active, deactivated and archived plans in both staff-list modes, public visibility, active and unavailable first-payment quotes, staff enrollment refusal, tenant isolation, renewal refusal after plan or option deactivation, and unchanged subscription history. Renewal refusal uses 422 `plan_not_available` and tells staff to choose another plan or pricing option. Related approval, family, referral, pricing and discovery suites cover those connected paths.
