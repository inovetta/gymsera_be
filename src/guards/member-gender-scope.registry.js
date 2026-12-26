/** Every staff-facing member-returning surface is an explicit NEW-427 review point. */
const registry = [
  'gyms.members.list', 'gyms.members.summary', 'gyms.members.search',
  'host.members.lookup', 'host.members.duplicate-check', 'host.members.list', 'host.members.summary', 'host.members.gender.update',
  'users.member.detail', 'users.member.history', 'users.member.statement', 'users.member.contact', 'auth.contact-claim',
  'attendance.member.history', 'reports.member.exports', 'devices.member.push',
  'approvals.list',
  // Last-slice routes are explicit crawl entries. Keys are stable review IDs;
  // a new member-returning handler must be added here and to the crawl table.
  'users.member.search',
  'attendance.list', 'attendance.today', 'attendance.range', 'attendance.report',
  'attendance.manual', 'attendance.check-in-alias', 'attendance.qr-scan', 'attendance.check-out',
  'reports.dashboard', 'reports.monthly', 'reports.monthly.print', 'reports.monthly.pdf', 'reports.monthly.export-alias',
  'reports.yearly', 'reports.weekly-attendance', 'reports.branch',
  'devices.member.status', 'devices.member.remove', 'devices.member.enroll',
  'devices.branch.access-events',
  'devices.branch.push',
  'devices.member.capture-photo', 'devices.members.list', 'devices.access-events', 'devices.commands',
  'devices.member.consent.give', 'devices.member.consent.withdraw', 'devices.member.template.delete',
  'approvals.mine', 'approvals.approve', 'approvals.reject', 'approvals.collect', 'approvals.cancel',
  'notifications.inbox', 'notifications.unread-count',
  'subscriptions.freeze-requests.list', 'subscriptions.freeze-requests.decide',
  'subscriptions.freeze-request.withdraw',
  'host.subscriptions.renew', 'host.subscriptions.change-plan', 'host.subscriptions.upgrade',
  'referrals.partner.list', 'referrals.partner.detail', 'referrals.invitation.cancel', 'referrals.report', 'referrals.me',
  'host.family-plans.list', 'host.family-plans.detail', 'host.family-plans.create', 'host.family-plans.update',
  'host.family.member.print-card', 'host.family.member.complete-desk-identity', 'host.family.member.freeze', 'host.family.cancel', 'host.family.refund-quote', 'host.family.report',
  'host.family.member.add-quote', 'host.family.member.add', 'host.family.member.remove-preview', 'host.family.member.remove', 'host.family.member.replace-preview', 'host.family.member.replace',
  'host.family.roster.list', 'host.family.roster.detail', 'host.family.payer-search', 'host.family.discard-draft', 'me.family.draft.create', 'me.family.invitation.create', 'me.family.invitation.remove', 'me.family.quote', 'me.family.checkout',
  'me.family-invitations.list', 'me.family-invitation.accept', 'me.family-invitation.decline', 'me.family.member.qr',
  'host.services.sessions.use', 'host.services.sessions.restore', 'host.services.purchases.list', 'host.services.purchases.detail', 'host.services.purchases.cancel',
];

registry.classification = Object.freeze({
  ...Object.fromEntries(registry.filter((key) => key !== 'notifications.inbox').map((key) => [key, {
    kind: 'scoped',
    reason: 'Returns member identity or member-derived records and must apply the shared authoritative membership selector.',
  }])),
  'notifications.inbox': {
    kind: 'not_applicable',
    reason: 'Lists only notifications addressed to the authenticated recipient; it does not enumerate tenant members or member records.',
  },
  'host.members.duplicate-check': {
    kind: 'scoped',
    reason: 'Duplicate candidates are limited by the caller branch gender scope; out-of-scope members are omitted and unset-gender members remain visible.',
  },
  'auth.contact-claim': {
    kind: 'not_applicable',
    reason: 'An authenticated account holder confirms a one-time claim code; the endpoint links only that claimed membership and does not list or expose other members.',
  },
  'users.member.contact': {
    kind: 'scoped',
    reason: 'Contact claim is a member action; the route applies the shared gender-scope guard and returns coded 404 not_found for out-of-scope members.',
  },
  'notifications.unread-count': {
    kind: 'not_applicable',
    reason: 'Returns only the authenticated recipient’s own unread count and contains no member identity or records.',
  },
  'subscriptions.freeze-requests.list': {
    kind: 'scoped',
    reason: 'The queue contains member identity and is filtered by branch plus the NEW-427 gender scope before serialization.',
  },
  'subscriptions.freeze-requests.decide': {
    kind: 'scoped',
    reason: 'A decision reloads the target member in the requested branch; an out-of-scope target returns coded 404 not_found.',
  },
  'subscriptions.freeze-request.withdraw': {
    kind: 'not_applicable',
    reason: 'The authenticated member can withdraw only their own pending request; staff callers and other members get 404, and no tenant member list is exposed.',
  },
  'host.subscriptions.renew': {
    kind: 'scoped', permissionKey: 'subscriptions.create', scope: 'subscription.branchId', tier: 'DIRECT',
    reason: 'Targets one subscription in its stored branch; direct application requires subscriptions.create.direct and the shared gender-scope selector returns 404 for an out-of-scope member.',
  },
  'host.subscriptions.change-plan': {
    kind: 'scoped', permissionKey: 'subscriptions.plan.change', scope: 'subscription.branchId', tier: 'DIRECT',
    reason: 'Targets one subscription in its stored branch; direct application requires subscriptions.plan.change.direct and the shared gender-scope selector returns 404 for an out-of-scope member.',
  },
  'host.subscriptions.upgrade': {
    kind: 'scoped', permissionKey: 'subscriptions.plan.change', scope: 'subscription.branchId', tier: 'DIRECT',
    reason: 'Targets one subscription in its stored branch; direct application requires subscriptions.plan.change.direct and the shared gender-scope selector returns 404 for an out-of-scope member.',
  },
  'referrals.partner.list': {
    kind: 'scoped',
    reason: 'Referral partner rows identify members; listing is filtered by branch permission and NEW-427 authoritative membership gender scope.',
  },
  'referrals.partner.detail': {
    kind: 'scoped',
    reason: 'Partner detail is returned only after branch and NEW-427 authoritative membership gender scope checks; out-of-scope targets return 404 not_found.',
  },
  'referrals.invitation.cancel': {
    kind: 'scoped',
    reason: 'Invitation cancellation resolves its stored branch and partner, checks branch permission and NEW-427 member scope, and returns 404 for an out-of-scope target.',
  },
  'referrals.report': {
    kind: 'scoped',
    reason: 'Referral report partner rows are filtered to the caller’s branch permission and NEW-427 authoritative membership gender scope.',
  },
  'referrals.me': {
    kind: 'not_applicable',
    reason: 'Returns only the authenticated partner’s own referral status and aggregate counts; it accepts no member or partner identifier from the caller.',
  },
  ...Object.fromEntries(['host.family-plans.list', 'host.family-plans.detail', 'host.family-plans.create', 'host.family-plans.update'].map((key) => [key, {
    kind: 'not_applicable',
    reason: 'Family plan configuration contains no family-member rows or member identity; member audience and visibility are checked again on every family quote and roster operation.',
  }])),
  'host.family.member.print-card': {
    kind: 'scoped',
    reason: 'Print-card data is loaded for one family member at the stored branch and checked through the shared authoritative membership selector and NEW-427 branch gender scope.',
  },
  'host.family.member.complete-desk-identity': { kind: 'scoped', permissionKey: 'members.create', scope: 'familyMember.branchId', tier: 'DIRECT', reason: 'Resolves a contactless account by its tenant display memberCode, then validates its stored family branch, audience and NEW-427 scope before linking it; no raw account ID or biometric template is accepted.' },
  'host.family.member.freeze': { kind: 'scoped', permissionKey: 'subscriptions.pause', scope: 'familyMember.branchId', tier: 'DIRECT', reason: 'Freezes only the selected linked subscription at its stored family branch, after NEW-427 scope checks; the request tier remains on subscriptions.pause.' },
  'host.family.cancel': { kind: 'scoped', permissionKey: 'subscriptions.cancel', scope: 'family.branchId', tier: 'DIRECT', reason: 'Family cancellation validates every linked member against NEW-427 scope and changes subscriptions only in the stored family branch; request tier uses the existing subscriptions.cancel approval action.' },
  'host.family.refund-quote': { kind: 'scoped', permissionKey: 'payments.refund', scope: 'family.branchId', tier: 'DIRECT', reason: 'The refund quote reads only the payer subscription at the stored family branch, checks every current member through NEW-427 scope, and delegates eligibility and limits to the ordinary subscription refund policy.' },
  'host.family.report': { kind: 'scoped', permissionKey: 'family.reports.view', scope: 'family.branchId', tier: 'DIRECT', reason: 'Aggregates only families and current members in branches granted family.reports.view; a family is excluded as a whole when any current member is outside the caller NEW-427 gender scope.' },
  'host.family.member.remove-preview': { kind: 'scoped', reason: 'Removal preview resolves the family member at the stored branch and checks authoritative NEW-427 member scope.' },
  'host.family.member.remove': { kind: 'scoped', reason: 'Member removal is limited to an authorized family manager at the stored branch and checks authoritative NEW-427 member scope before changing the member subscription.' },
  'host.family.member.replace-preview': { kind: 'scoped', reason: 'Replacement preview requires family management and member creation at the stored branch, validates the accepted replacement identity, checks audience and overlap, and applies NEW-427 scope to the departing member.' },
  'host.family.member.replace': { kind: 'scoped', reason: 'Replacement apply locks the family and both linked member rows; verified payment switches subscriptions atomically, while refusal/expiry keeps the old active subscription and releases the pending replacement.' },
  'host.family.member.add-quote': { kind: 'scoped', reason: 'A member add quote is limited to an authorized family manager and creation tier at the stored branch, verifies the accepted or desk-consented slot, and applies member audience and NEW-427 scope checks.' },
  'host.family.member.add': { kind: 'scoped', reason: 'A member add apply reloads the quoted family slot and confines subscription, invoice and payment mutations to that family branch and member under NEW-427 scope.' },
  'host.family.payer-search': { kind: 'scoped', permissionKey: 'members.create', scope: 'query.branchId + authoritative member subscriptions', tier: 'FLEX', reason: 'Searches only members subscribed at the requested branch and within caller gender scope; the response is a minimal payer selector DTO and display names are masked without members.pii.view.' },
  'host.family.discard-draft': { kind: 'scoped', permissionKey: 'members.create', scope: 'family.branchId + every occupied roster member', tier: 'FLEX', reason: 'Discards only an unpaid pending family draft, cancels its invitations and releases occupied non-primary slots after branch and gender scope checks.' },
  'host.family.roster.list': { kind: 'scoped', reason: 'Family rows are visible only through an authorized branch; primary and member names/counts are built from members visible to the caller under NEW-427 scope.' },
  'host.family.roster.detail': { kind: 'scoped', reason: 'Family detail and every included member row are resolved at the stored branch and filtered through the authoritative NEW-427 member scope.' },
  'me.family.member.qr': { kind: 'not_applicable', reason: 'The authenticated member may fetch only their own subscription QR; the primary may fetch only a phone-less DESK_CONSENTED member QR after checking recorded consent and an active subscription.' },
  ...Object.fromEntries(['me.family.draft.create','me.family.invitation.create','me.family.invitation.remove','me.family.quote','me.family.checkout','me.family-invitations.list','me.family-invitation.accept','me.family-invitation.decline'].map((key) => [key, { kind: 'not_applicable', reason: 'Family draft, quote, checkout and invitation actions are scoped to the authenticated primary or recipient; checkout revalidates every member audience and recipient invitation reads expose only payer and plan names.' }])),
  'host.services.sessions.use': { kind: 'scoped', permissionKey: 'services.sessions.manage', scope: 'purchase.branchId', tier: 'DIRECT', reason: 'Changes the balance on one member purchase; the actor needs a direct branch session grant and the purchase member must be visible under the branch gender scope.' },
  'host.services.sessions.restore': { kind: 'scoped', permissionKey: 'services.sessions.manage', scope: 'purchase.branchId', tier: 'DIRECT', reason: 'Restores sessions on one member purchase; the actor needs a direct branch session grant and the purchase member must be visible under the branch gender scope.' },
  'host.services.purchases.list': { kind: 'scoped', permissionKey: 'services.view', scope: 'purchase.branchId', tier: 'FLEX', reason: 'Lists branch purchases only after filtering member IDs through the authoritative restricted-staff gender scope before pagination.' },
  'host.services.purchases.detail': { kind: 'scoped', permissionKey: 'services.view', scope: 'purchase.branchId', tier: 'FLEX', reason: 'Returns one purchase only within its stored branch and after the purchase owner passes the authoritative restricted-staff gender scope.' },
  'host.services.purchases.cancel': { kind: 'scoped', permissionKey: 'services.cancel', scope: 'purchase.branchId', tier: 'DIRECT', reason: 'Cancels one purchase only after its owner passes the branch gender scope; the actor then needs services.cancel.direct.' },
});

module.exports = Object.freeze(registry);
