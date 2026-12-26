const request = require('supertest');
const { gymDateFromToday } = require('../helpers/gym-today');
const { v4: uuid } = require('uuid');
const {
  setupTestDatabases, teardownTestDatabases, setupPersonas, factories,
} = require('../harness');
const { startTestServer, stopTestServer } = require('../harness/test-server');
const { teamMember } = require('../harness/two-branch-team');
const { addPlanDuration } = require('../../src/utils/business-date.utils');
const { computeBusinessDate } = require('../../src/services/ledger.service');
const { GymListing } = require('../../src/models/platform');
const memberRouteRegistry = require('../../src/guards/member-gender-scope.registry');
const teamService = require('../../src/services/team.service');

const routeDefinitions = {
  'gyms.members.list': (b) => ({ method: 'get', path: `/organizations/me/members?branchId=${b.id}` }),
  'gyms.members.summary': (b) => ({ method: 'get', path: `/organizations/me/members/summary?branchId=${b.id}` }),
  'gyms.members.search': (b, m) => ({ method: 'get', path: `/organizations/me/members/search?email=${encodeURIComponent(m.unset.user.email)}` }),
  'host.members.lookup': (b, m) => ({ method: 'get', path: `/host/branches/${b.id}/members/lookup?email=${encodeURIComponent(m.unset.user.email)}` }),
  'host.members.duplicate-check': (b, m) => ({ method: 'get', path: `/host/branches/${b.id}/members/duplicate-check?name=${encodeURIComponent(m.unset.user.fullName)}` }),
  'host.members.list': (b) => ({ method: 'get', path: `/host/branches/${b.id}/members` }),
  'host.members.summary': (b) => ({ method: 'get', path: `/host/branches/${b.id}/members/summary` }),
  'host.members.gender.update': (b, m) => ({ method: 'patch', path: `/host/branches/${b.id}/members/${m.out.id}/gender`, body: { gymGender: m.out.gender } }),
  'users.member.detail': (b, m) => ({ method: 'get', path: `/users/${m.out.id}`, detail: true }),
  'users.member.contact': (_b, m) => ({ method: 'post', path: `/users/${m.out.id}/contact`, body: { email: `crawl-claim-${m.out.id}@gymseratest.com`, delivery: 'PRINTED' }, detail: true }),
  'auth.contact-claim': () => ({ method: 'post', path: '/auth/contact-claim', body: { email: 'registry-no-claim@gymseratest.com', code: '000000' } }),
  'users.member.history': (b, m) => ({ method: 'get', path: `/users/${m.out.id}/account-statement`, detail: true }),
  'users.member.statement': (b, m) => ({ method: 'get', path: `/users/${m.out.id}/account-statement/export`, detail: true }),
  'attendance.member.history': (b, m) => ({ method: 'get', path: `/attendance/customer/${m.out.id}`, detail: true }),
  'reports.member.exports': () => ({ method: 'get', path: '/reports/monthly/export-pdf?year=2026&month=12' }),
  'devices.member.push': (_b, m) => ({ method: 'post', path: `/host/members/${m.out.id}/device-push`, body: {}, detail: true }),
  'approvals.list': () => ({ method: 'get', path: '/approvals' }),
  'approvals.mine': () => ({ method: 'get', path: '/approvals/mine' }),
  'approvals.approve': (_b, m) => ({ method: 'post', path: `/approvals/${m.out.approvalRequest.id}/approve`, body: {}, detail: true }),
  'approvals.reject': (_b, m) => ({ method: 'post', path: `/approvals/${m.out.approvalRequest.id}/reject`, body: { reason: 'scope crawl' }, detail: true }),
  'approvals.collect': (_b, m) => ({ method: 'post', path: `/approvals/${m.out.approvalRequest.id}/collect`, body: { method: 'CASH' }, detail: true }),
  'approvals.cancel': (_b, m) => ({ method: 'post', path: `/approvals/${m.out.approvalRequest.id}/cancel`, body: {}, detail: true }),
  'users.member.search': (_b, m) => ({ method: 'get', path: `/users?q=${encodeURIComponent(m.out.user.fullName)}` }),
  'attendance.list': (b) => ({ method: 'get', path: `/attendance?branchId=${b.id}&limit=100` }),
  'attendance.today': (b) => ({ method: 'get', path: `/attendance/today?branchId=${b.id}&limit=100` }),
  'attendance.range': (b) => ({ method: 'get', path: `/attendance/range?branchId=${b.id}&from=2026-12-01&to=2026-12-31&limit=100` }),
  'attendance.report': (b) => ({ method: 'get', path: `/attendance/report?branchId=${b.id}&period=monthly&year=2026&month=12` }),
  'attendance.manual': (b, m) => ({ method: 'post', path: '/attendance/manual', body: { userId: m.out.user.id, branchId: b.id, subscriptionId: m.out.sub.id }, detail: true }),
  'attendance.check-in-alias': (b, m) => ({ method: 'post', path: '/attendance/check-in', body: { userId: m.out.user.id, branchId: b.id, subscriptionId: m.out.sub.id }, detail: true }),
  'attendance.qr-scan': (b, m) => ({ method: 'post', path: '/attendance/qr-scan', body: {
    qrCode: require('../../src/utils/qr.utils').generateAttendanceQrToken({
      subscriptionId: m.out.sub.id, userId: m.out.user.id, organizationId: m.organizationId, branchId: b.id,
    }), branchId: b.id,
  }, detail: true }),
  'attendance.check-out': (_b, m) => ({ method: 'patch', path: `/attendance/${m.out.attendance.id}/check-out`, body: {}, detail: true }),
  'reports.dashboard': () => ({ method: 'get', path: '/reports/dashboard' }),
  'reports.monthly': (b) => ({ method: 'get', path: `/reports/monthly?branchId=${b.id}&year=2026&month=12` }),
  'reports.monthly.print': (b) => ({ method: 'get', path: `/reports/monthly/print-layout?branchId=${b.id}&year=2026&month=12` }),
  'reports.monthly.pdf': (b) => ({ method: 'get', path: `/reports/monthly/export-pdf?branchId=${b.id}&year=2026&month=12` }),
  'reports.monthly.export-alias': (b) => ({ method: 'get', path: `/reports/monthly/export?branchId=${b.id}&year=2026&month=12` }),
  'reports.yearly': () => ({ method: 'get', path: '/reports/yearly?year=2026' }),
  'reports.weekly-attendance': (b) => ({ method: 'get', path: `/reports/weekly-attendance?branchId=${b.id}` }),
  'reports.branch': (b) => ({ method: 'get', path: `/reports/branch/${b.id}` }),
  'devices.member.status': (b, m) => ({ method: 'get', path: `/host/members/${m.out.id}/device-status`, detail: true }),
  'devices.member.remove': (_b, m) => ({ method: 'post', path: `/host/members/${m.out.id}/device-remove`, body: {}, detail: true }),
  'devices.member.enroll': (_b, m) => ({ method: 'get', path: `/host/devices/members/${m.out.id}/biometric-consent`, detail: true }),
  'devices.member.consent.give': (_b, m) => ({ method: 'post', path: `/host/devices/members/${m.out.id}/biometric-consent`, body: { method: 'in_person' }, detail: true }),
  'devices.member.consent.withdraw': (_b, m) => ({ method: 'delete', path: `/host/devices/members/${m.out.id}/biometric-consent`, detail: true }),
  'devices.member.template.delete': (_b, m) => ({ method: 'delete', path: `/host/members/${m.out.id}/biometrics/${uuid()}`, detail: true }),
  'devices.branch.access-events': (b) => ({ method: 'get', path: `/host/branches/${b.id}/access-events?limit=100` }),
  'devices.branch.push': (b) => ({ method: 'post', path: `/host/branches/${b.id}/device-push`, body: {} }),
  'devices.member.capture-photo': (_b, m) => ({ method: 'get', path: `/host/devices/capture-photos/${m.out.capturePhotoId}`, detail: true }),
  'devices.members.list': (_b, m) => ({ method: 'get', path: `/host/devices/${m.device.id}/members?limit=100` }),
  'devices.access-events': (_b, m) => ({ method: 'get', path: `/host/devices/${m.device.id}/access-events?limit=100` }),
  'devices.commands': (_b, m) => ({ method: 'get', path: `/host/devices/${m.device.id}/commands` }),
  'notifications.inbox': () => ({ method: 'get', path: '/notifications' }),
  'notifications.unread-count': () => ({ method: 'get', path: '/notifications/unread-count' }),
  'subscriptions.freeze-requests.list': (b) => ({ method: 'get', path: `/subscriptions/staff/freeze-requests?branchId=${b.id}` }),
  'subscriptions.freeze-requests.decide': (_b, m) => ({ method: 'post', path: `/subscriptions/staff/freeze-requests/${m.out.freezeRequestId}/decide`, body: { decision: 'APPROVE' }, detail: true }),
  'subscriptions.freeze-request.withdraw': (_b, m) => ({ method: 'post', path: `/subscriptions/${m.out.sub.id}/freeze/withdraw`, body: {}, detail: true }),
  'host.subscriptions.renew': (b, m) => ({ method: 'post', path: `/host/subscriptions/${m.out.sub.id}/renew`, body: { planId: m.plan.id, pricingOptionId: uuid(), membershipType: 'INDIVIDUAL', quoteId: uuid() }, detail: true }),
  'host.subscriptions.change-plan': (b, m) => ({ method: 'post', path: `/host/subscriptions/${m.out.sub.id}/change-plan`, body: { planId: m.plan.id, pricingOptionId: uuid(), membershipType: 'INDIVIDUAL', quoteId: uuid() }, detail: true }),
  'host.subscriptions.upgrade': (b, m) => ({ method: 'post', path: `/host/subscriptions/${m.out.sub.id}/upgrade`, body: { planId: m.plan.id, pricingOptionId: uuid(), membershipType: 'INDIVIDUAL', quoteId: uuid() }, detail: true }),
  'referrals.partner.list': (b) => ({ method: 'get', path: `/host/referrals/partners?branchId=${b.id}` }),
  'referrals.partner.detail': (_b, m) => ({ method: 'get', path: `/host/referrals/partners/${m.out.referralPartner.id}`, detail: true }),
  'referrals.invitation.cancel': (_b, m) => ({ method: 'post', path: `/host/referrals/invitations/${m.out.referralInvitationId}/cancel`, body: { reason: 'Scope crawl cancellation' }, detail: true }),
  'referrals.report': (b) => ({ method: 'get', path: `/host/referrals/report?branchId=${b.id}` }),
  'referrals.me': () => ({ method: 'get', path: '/me/referrals' }),
  'host.family-plans.list': (b) => ({ method: 'get', path: `/host/family-plans?branchId=${b.id}` }),
  'host.family-plans.detail': () => ({ method: 'get', path: `/host/family-plans/${uuid()}`, detail: true }),
  'host.family-plans.create': (b) => ({ method: 'post', path: '/host/family-plans', body: { branchId: b.id, name: 'Scope crawl family', pricingOptionId: uuid(), pricingMethod: 'FIXED_PACKAGE_BY_SIZE_AND_DURATION', pricingRules: [], capacity: 2, status: 'DRAFT' } }),
  'host.family-plans.update': () => ({ method: 'patch', path: `/host/family-plans/${uuid()}`, body: { name: 'Scope crawl family' }, detail: true }),
  'me.family.draft.create': (b) => ({ method: 'post', path: '/me/families', body: { familyPlanId: uuid(), branchId: b.id }, detail: true }),
  'me.family.invitation.create': (_b, m) => ({ method: 'post', path: `/me/families/${uuid()}/invitations`, body: { slotNumber: 2, email: m.unset.user.email, relationship: 'SPOUSE' }, detail: true }),
  'me.family.invitation.remove': () => ({ method: 'delete', path: `/me/families/${uuid()}/invitations/${uuid()}`, detail: true }),
  'me.family.quote': () => ({ method: 'post', path: '/families/quote', body: { familyId: uuid(), pricingOptionId: uuid() }, detail: true }),
  'me.family.checkout': () => ({ method: 'post', path: '/families', body: { familyId: uuid(), quoteId: uuid(), idempotencyKey: `crawl-${uuid()}` }, detail: true }),
  'me.family-invitations.list': () => ({ method: 'get', path: '/me/family-invitations' }),
  'me.family-invitation.accept': () => ({ method: 'post', path: `/me/family-invitations/${uuid()}/accept`, body: {}, detail: true }),
  'me.family-invitation.decline': () => ({ method: 'post', path: `/me/family-invitations/${uuid()}/decline`, body: {}, detail: true }),
  'host.family.member.freeze': (b, m) => ({ method: 'post', path: `/host/families/${m.familyId}/members/${m.out.id === m.female.id ? m.familyMemberId : m.familyPrimaryMemberId}/freeze`, body: { freezeFrom: gymDateFromToday(3, b.timezone), freezeTo: gymDateFromToday(4, b.timezone), reason: 'Restricted scope crawl test.' }, detail: true }),
  'host.family.cancel': (_b, m) => ({ method: 'post', path: `/host/families/${m.familyId}/cancel`, body: { reason: 'Restricted scope crawl test.' }, detail: true }),
  'host.family.refund-quote': (_b, m) => ({ method: 'get', path: `/host/families/${m.familyId}/refund-quote`, detail: true }),
  'host.family.report': (b) => ({ method: 'get', path: `/host/reports/families?branchId=${b.id}&groupBy=status` }),
  'host.family.member.print-card': (_b, m) => ({ method: 'get', path: `/host/families/${m.familyId}/members/${m.familyMemberId}/print-card` }),
  'host.family.member.complete-desk-identity': (_b, m) => ({ method: 'post', path: `/host/families/${m.familyId}/members/${m.out.id === m.female.id ? m.familyMemberId : m.familyPrimaryMemberId}/complete-desk-identity`, body: { identity: { memberCode: 'M-009999' }, deskConsent: { method: 'IN_PERSON', scope: 'FAMILY_MEMBERSHIP', textVersion: 'crawl-v1' }, fingerprintEnrollmentRequested: false }, detail: true }),
  'host.family.member.add-quote': (_b, m) => ({ method: 'post', path: `/host/families/${m.familyId}/members/add-quote`, body: { identityType: 'EXISTING_USER', slotNumber: m.out.id === m.female.id ? 2 : 3, email: m.out.user.email, relationship: m.out.id === m.female.id ? 'SIBLING' : 'OTHER' }, detail: true }),
  'host.family.member.add': (_b, m) => ({ method: 'post', path: `/host/families/${m.familyId}/members/add`, body: { quoteId: uuid(), idempotencyKey: `scope-${uuid()}` }, detail: true }),
  'host.family.member.remove-preview': (_b, m) => ({ method: 'post', path: `/host/families/${m.familyId}/members/${m.out.id === m.female.id ? m.familyMemberId : m.familyPrimaryMemberId}/remove-preview`, body: {}, detail: true }),
  'host.family.member.remove': (_b, m) => ({ method: 'post', path: `/host/families/${m.familyId}/members/${m.out.id === m.female.id ? m.familyMemberId : m.familyPrimaryMemberId}/remove`, body: { reason: 'Scope crawl removal attempt.', idempotencyKey: `scope-${uuid()}` }, detail: true }),
  'host.family.member.replace-preview': (_b, m) => ({ method: 'post', path: `/host/families/${m.familyId}/members/${m.out.id === m.female.id ? m.familyMemberId : m.familyPrimaryMemberId}/replace-preview`, body: { replacement: { identityType: 'EXISTING_USER', email: m.unset.user.email }, relationship: 'SIBLING' }, detail: true }),
  'host.family.member.replace': (_b, m) => ({ method: 'post', path: `/host/families/${m.familyId}/members/${m.out.id === m.female.id ? m.familyMemberId : m.familyPrimaryMemberId}/replace`, body: { quoteId: uuid(), reason: 'Scope crawl replacement attempt.', idempotencyKey: `scope-${uuid()}` }, detail: true }),
  'host.family.payer-search': (b) => ({ method: 'get', path: `/host/families/staff/payer-search?branchId=${b.id}&q=Crawl` }),
  'host.family.discard-draft': (_b, m) => ({ method: 'post', path: `/host/families/staff/${m.familyId}/discard-draft`, body: {}, detail: true }),
  'host.family.roster.list': (b) => ({ method: 'get', path: `/host/families?branchId=${b.id}` }),
  'host.family.roster.detail': (_b, m) => ({ method: 'get', path: `/host/families/${m.familyId}` }),
  'me.family.member.qr': (_b, m) => ({ method: 'get', path: `/me/families/${m.familyId}/members/${m.familyMemberId}/qr`, detail: true }),
  'host.services.sessions.use': (_b, m) => ({ method: 'post', path: `/host/services/purchases/${m.out.servicePurchase.id}/sessions/use`, body: { quantity: 1 }, detail: true }),
  'host.services.sessions.restore': (_b, m) => ({ method: 'post', path: `/host/services/purchases/${m.out.servicePurchase.id}/sessions/restore`, body: { quantity: 1 }, detail: true }),
  'host.services.purchases.list': (b) => ({ method: 'get', path: `/host/services/purchases?branchId=${b.id}&limit=100` }),
  'host.services.purchases.detail': (_b, m) => ({ method: 'get', path: `/host/services/purchases/${m.out.servicePurchase.id}`, detail: true }),
  'host.services.purchases.cancel': (_b, m) => ({ method: 'post', path: `/host/services/purchases/${m.out.servicePurchase.id}/cancel`, body: { reason: 'Scope guard test' }, detail: true }),
};
const routeRowsThatMustIncludeNotSetMember = new Set([
  'gyms.members.list', 'host.members.list', 'host.members.duplicate-check', 'attendance.list', 'attendance.today', 'attendance.range',
  'devices.members.list', 'devices.access-events', 'devices.branch.access-events',
  'host.services.purchases.list',
]);

const walk = (value, fn, _path = '$') => {
  fn(value, _path);
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) walk(child, fn, `${_path}.${key}`);
};

describe('NEW-427 recursive restricted-staff member crawl', () => {
  let h; let app; let personas; let branch; let plan; let members; let staff; let device;
  const today = () => computeBusinessDate(new Date(), 'Asia/Karachi');

  const call = (token, descriptor) => {
    let req = request(app)[descriptor.method](`/api/v1${descriptor.path}`)
      .set('Authorization', `Bearer ${token}`)
      .set('X-Organization-Id', personas.owner.organizationId);
    if (descriptor.body) req = req.send(descriptor.body);
    return req;
  };

  const expectHidden = (body, out, { staffName, routeKey }) => {
    // A response may legitimately contain another in-scope member's gender.
    // Tie the recursive gender assertion to the member identity instead of
    // rejecting every occurrence of the out-of-scope gender value.
    const serialized = JSON.stringify(body);
    expect({
      staffName,
      routeKey,
      callerGenderScope: body?.data?.callerCapabilities?.genderScope,
      leakedId: serialized.includes(out.id),
      leakedName: serialized.includes(out.user.fullName),
    }).toEqual({
      staffName,
      routeKey,
      callerGenderScope: body?.data?.callerCapabilities?.genderScope,
      leakedId: false,
      leakedName: false,
    });
    walk(body, (value) => {
      if (!value || typeof value !== 'object') return;
      const identifiesOut = [value.id, value.userId, value.memberId].includes(out.id)
        || [value.fullName, value.name].includes(out.user.fullName);
      if (identifiesOut) expect(value.gymGender).toBeUndefined();
    });
  };

  beforeAll(async () => {
    h = await setupTestDatabases();
    personas = await setupPersonas(h);
    const listing = await GymListing.findOne({ where: { organizationId: personas.owner.organizationId } });
    branch = await h.tenant1.models.Branch.findOne({ where: { businessId: listing.id } });
    plan = await h.tenant1.models.MembershipPlan.create({
      id: uuid(), businessId: listing.id, branchId: branch.id, name: 'Scope Crawl Plan',
      durationType: 'MONTHLY', durationValue: 1, price: 100, joiningFee: 0, securityFee: 0,
      status: 'ACTIVE', isPublic: true,
    });
    ({ device } = await require('../../src/services/devices/device-registry.service').createDevice({
      organizationId: personas.owner.organizationId, tenantDb: h.tenant1, branchId: branch.id,
      businessId: listing.id, name: 'NEW-427 crawl device', direction: 'in', createdBy: personas.owner.user.id,
    }));

    const genders = [['MALE', 'male'], ['FEMALE', 'female'], [null, 'unset']];
    members = {};
    for (const [gender, key] of genders) {
      const user = await factories.createUser({ role: 'MEMBER', fullName: `Crawl ${key}`, email: `crawl-${key}-${uuid()}@gymseratest.com` });
      const sub = await h.tenant1.models.MemberSubscription.create({
        id: uuid(), userId: user.id, branchId: branch.id, membershipPlanId: plan.id,
        startDate: today(), endDate: addPlanDuration(today(), 'MONTHLY', 1), status: 'ACTIVE',
        activatedAt: new Date(), sourceChannel: 'WALK_IN', newMemberRequest: false, gymGender: null,
      });
      await h.tenant1.models.MemberSubscription.create({
        id: uuid(), userId: user.id, branchId: branch.id, membershipPlanId: plan.id,
        startDate: today(), endDate: addPlanDuration(today(), 'MONTHLY', 1), status: 'PENDING',
        sourceChannel: 'WALK_IN', newMemberRequest: true, gymGender: null,
      });
      // Match production: the member is created first and the gym-managed
      // gender is changed later, rather than being supplied during enrollment.
      await sub.update({ gymGender: gender });
      const payment = await h.tenant1.models.Payment.create({
        id: uuid(), userId: user.id, branchId: branch.id, referenceEntityId: sub.id,
        paymentFor: 'MEMBERSHIP', method: 'CASH', amount: 100, status: 'COMPLETED', businessDate: today(),
      });
      const attendance = await h.tenant1.models.AttendanceLog.create({
        id: uuid(), branchId: branch.id, userId: user.id, memberSubscriptionId: sub.id,
        attendanceType: 'CHECK_IN', entryMethod: 'MANUAL', checkInAt: new Date(), notes: `crawl-${key}`,
      });
      const day = await h.tenant1.models.LedgerDay.create({ id: uuid(), branchId: branch.id, businessDate: today(), status: 'OPEN' }).catch(() => h.tenant1.models.LedgerDay.findOne({ where: { branchId: branch.id, businessDate: today() } }));
      await h.tenant1.models.LedgerAdjustment.create({
        id: uuid(), ledgerDayId: day.id, type: 'DISCREPANCY_NOTE', relatedPaymentId: payment.id,
        amount: 0, reason: `crawl-${key}`, createdBy: personas.owner.user.id,
      });
      const now = new Date();
      const pin = String(750000 + Object.keys(members).length);
      await h.tenant1.sequelize.query(
        `INSERT INTO device_member_sync (device_id, member_id, pin, desired, state, attempts, created_at, updated_at)
         VALUES (?, ?, ?, 1, 'in_sync', 0, ?, ?)
         ON DUPLICATE KEY UPDATE pin = VALUES(pin), desired = 1, state = 'in_sync', attempts = 0, updated_at = VALUES(updated_at)`,
        { replacements: [device.id, user.id, Number(pin), now, now] },
      );
      await h.tenant1.sequelize.query(
        `INSERT INTO device_access_events (device_id, branch_id, device_record_index, device_time, \`utc_time\`, pin, member_id, event_code, result, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'granted', ?)`,
        { replacements: [device.id, branch.id, Number(pin), now, now, pin, user.id, now] },
      );
      const [event] = await h.tenant1.sequelize.query(
        'SELECT id FROM device_access_events WHERE device_id = ? AND member_id = ? ORDER BY id DESC LIMIT 1',
        { replacements: [device.id, user.id], type: 'SELECT' },
      );
      await h.tenant1.sequelize.query(
        `INSERT INTO device_capture_photos (device_id, branch_id, event_id, pin, storage_key, key_version, sha256, size, created_at)
         VALUES (?, ?, ?, ?, 'unread-crawl-fixture', 1, ?, 1, ?)`,
        { replacements: [device.id, branch.id, event.id, pin, 'b'.repeat(64), now] },
      );
      const [photo] = await h.tenant1.sequelize.query('SELECT id FROM device_capture_photos WHERE event_id = ? LIMIT 1', {
        replacements: [event.id], type: 'SELECT',
      });
      const approvalRequest = await h.tenant1.models.ApprovalRequest.create({
        branchId: branch.id, actionKey: 'subscriptions.renew', requestedBy: personas.owner.user.id,
        payload: { memberUserId: user.id }, status: 'PENDING',
      });
      members[key] = { id: user.id, user, sub, gender, attendance, capturePhotoId: photo.id, approvalRequest };
      members[key].servicePurchase = await h.tenant1.models.ServicePurchase.create({
        id: uuid(), userId: user.id, branchId: branch.id, serviceId: uuid(), optionId: uuid(), quoteId: uuid(),
        amount: 20, currency: 'PKR', status: 'ACTIVE', remainingSessions: 3, snapshot: { service: { name: 'Scope Crawl' } },
      });
      const freezeRequest = await h.tenant1.models.MembershipFreeze.create({
        subscriptionId: sub.id, branchId: branch.id, source: 'MEMBER', requestedBy: user.id, requestedAt: new Date(),
        startDate: today(), requestedDays: 1, reason: 'Scope crawl fixture', status: 'PENDING',
      });
      members[key].freezeRequestId = freezeRequest.id;
    }
    for (const key of ['male', 'female']) {
      const referralPartner = await h.tenant1.models.ReferralPartner.create({
        id: uuid(), businessId: listing.id, branchId: branch.id, userId: members[key].user.id,
        status: 'ACTIVE', createdBy: personas.owner.user.id,
      });
      members[key].referralPartner = referralPartner;
      const referralInvitation = await h.tenant1.models.ReferralInvitation.create({
        id: uuid(), businessId: listing.id, branchId: branch.id, partnerId: referralPartner.id,
        invitedContactType: 'EMAIL', invitedContactHash: `${key === 'male' ? 'd' : 'c'}`.repeat(64), source: 'INVITATION', status: 'PENDING',
        createdAt: new Date(), expiresAt: new Date(Date.now() + 86400000), slotDate: today(), createdBy: personas.owner.user.id,
      });
      members[key].referralInvitationId = referralInvitation.id;
    }
    const family = await h.tenant1.models.FamilySubscription.create({
      branchId: branch.id, familyPlanId: uuid(), primaryUserId: members.male.id, payerUserId: members.male.id,
      status: 'ACTIVE', priceSnapshot: {},
    });
    const primaryFamilyMember = await h.tenant1.models.FamilyMember.create({
      familySubscriptionId: family.id, branchId: branch.id, slotNumber: 1, userId: members.male.id,
      memberSubscriptionId: members.male.sub.id, relationship: 'PRIMARY', state: 'ACTIVE',
    });
    const familyMember = await h.tenant1.models.FamilyMember.create({
      familySubscriptionId: family.id, branchId: branch.id, slotNumber: 2, userId: members.female.id,
      memberSubscriptionId: members.female.sub.id, relationship: 'SIBLING', state: 'ACTIVE',
    });
    await h.tenant1.models.FamilyMember.create({
      familySubscriptionId: family.id, branchId: branch.id, slotNumber: 3, userId: members.unset.id,
      memberSubscriptionId: members.unset.sub.id, relationship: 'OTHER', state: 'ACTIVE',
    });
    members.familyId = family.id;
    members.familyPrimaryMemberId = primaryFamilyMember.id;
    members.familyMemberId = familyMember.id;

    const permissions = [
      'members.view', 'members.create', 'members.create.direct', 'members.pii.view', 'family.view', 'family.manage',
      'members.gender.view', 'members.gender.manage', 'subscriptions.view', 'payments.view',
      'subscriptions.pause', 'subscriptions.pause.direct', 'subscriptions.cancel', 'payments.refund', 'family.reports.view',
      'checkins.view', 'dashboard.revenue.view', 'devices.view', 'devices.push',
      'approvals.view', 'approvals.decide', 'ledger.view', 'biometrics.enroll', 'biometrics.delete',
      'subscriptions.freeze.request.review',
      'subscriptions.plan.change', 'subscriptions.plan.change.direct',
      'referrals.view', 'referrals.manage',
      'services.sessions.manage.direct',
      'services.view',
    ];
    const makeStaff = async (scope) => {
      const result = await teamMember({
        tenantDb: h.tenant1, organizationId: personas.owner.organizationId,
        email: `crawl-${scope}-${uuid()}@gymseratest.com`, roleKey: 'MANAGER',
        scopeType: 'BRANCH', branchIds: [branch.id], allow: permissions,
      });
      await teamService.setGenderScope({
        tenantDb: h.tenant1, organizationId: personas.owner.organizationId,
        userId: personas.owner.user.id, grants: require('../../src/services/access.service').ownerGrants(),
      }, result.assignment.id, branch.id, scope);
      return result;
    };
    staff = { male: await makeStaff('MALE_ONLY'), female: await makeStaff('FEMALE_ONLY') };
    app = await startTestServer();
  });

  afterAll(async () => {
    await stopTestServer();
    await teardownTestDatabases();
  });

  test('crawls every registry surface for both restricted scopes', async () => {
    const requests = [];
    for (const [staffName, actor] of Object.entries(staff)) {
      const out = staffName === 'male' ? members.female : members.male;
      const view = { ...members, out, device, plan, organizationId: personas.owner.organizationId };
      for (const key of memberRouteRegistry) {
        const descriptor = routeDefinitions[key];
        expect(descriptor).toBeDefined();
        expect(memberRouteRegistry.classification[key]).toBeDefined();
        const response = await call(actor.token, descriptor(branch, view));
        requests.push(`${staffName} ${key} ${response.status}`);
        if (key === 'auth.contact-claim') {
          expect({ status: response.status, code: response.body?.error?.code || response.body?.code })
            .toEqual({ status: 400, code: 'claim_code_invalid' });
        }
        if (descriptor(branch, view).detail) {
          if (key === 'host.family.discard-draft') expect(response.body.error.code).toBe('family_not_found');
          if (response.status !== 404) throw new Error(`${staffName} ${key} should be 404 but got ${response.status}: ${JSON.stringify(response.body)}`);
        } else if (response.status >= 200 && response.status < 300) {
          expectHidden(response.body, out, { staffName, routeKey: key });
          if (key.endsWith('summary')) {
            expect(response.body.data.byGender.notSet).toBeGreaterThan(0);
          } else if (key === 'subscriptions.freeze-requests.list') {
            const unsetFreeze = response.body.data.requests.find((row) => row.memberId === members.unset.id);
            expect(unsetFreeze).toMatchObject({
              startDate: today(),
              freezeEndDate: today(),
              membershipStartDate: members.unset.sub.startDate,
              membershipEndDate: members.unset.sub.endDate,
            });
            expect(unsetFreeze).not.toHaveProperty('endDate');
            expect(response.body.data.requests.some((row) => row.memberId === out.id)).toBe(false);
          } else if (routeRowsThatMustIncludeNotSetMember.has(key)) {
            expect(JSON.stringify(response.body)).toContain(members.unset.user.id);
          }
        }
      }
    }
    expect(requests).toHaveLength(memberRouteRegistry.length * 2);
  });

  test('returns an empty referral view for an authenticated non-partner', async () => {
    const response = await call(staff.male.token, routeDefinitions['referrals.me'](branch, {}));
    expect(response.status).toBe(200);
    expect(response.body.data).toEqual({
      partner: null,
      counts: { totalLimit: null, yearlyLimit: null, totalUsed: 0, yearlyUsed: 0, totalRemaining: null, yearlyRemaining: null },
      invitations: [],
    });
  });

  test('direct out-of-scope detail and action routes return 404', async () => {
    for (const [staffName, actor] of Object.entries(staff)) {
      const out = staffName === 'male' ? members.female : members.male;
      for (const key of ['users.member.detail', 'users.member.history', 'attendance.member.history', 'devices.member.push', 'host.members.gender.update']) {
        const response = await call(actor.token, routeDefinitions[key](branch, { out }));
        if (response.status !== 404) throw new Error(`${staffName} ${key} leaked or was not scoped: ${response.status}`);
      }
      const contactClaim = await call(actor.token, routeDefinitions['users.member.contact'](branch, { out }));
      expect({ status: contactClaim.status, code: contactClaim.body?.error?.code || contactClaim.body?.code })
        .toEqual({ status: 404, code: 'not_found' });
    }
  });

  test('service purchase queue and detail return branch-scoped purchase, payment, invoice, and session fields', async () => {
    const queue = await call(personas.owner.token, routeDefinitions['host.services.purchases.list'](branch));
    expect(queue.status).toBe(200);
    expect(queue.body.data.purchases.map((row) => row.userId)).toEqual(
      expect.arrayContaining(['male', 'female', 'unset'].map((key) => members[key].id)),
    );
    expect(queue.body.data.purchases[0]).toMatchObject({
      memberId: expect.any(String), memberName: expect.any(String), quoteId: expect.any(String),
      payment: null, invoice: null,
    });

    const detail = await call(personas.owner.token, routeDefinitions['host.services.purchases.detail'](branch, { out: members.male }));
    expect(detail.status).toBe(200);
    expect(detail.body.data).toMatchObject({
      purchase: {
        id: members.male.servicePurchase.id, userId: members.male.id, memberId: members.male.id,
        memberName: 'Crawl male', quoteId: members.male.servicePurchase.quoteId,
        serviceName: 'Scope Crawl', trainerId: null,
        allowedActions: {
          view: { allowed: true, reasonCode: null },
          recordPayment: { allowed: true, reasonCode: null },
          useSession: { allowed: true, reasonCode: null },
          restoreSession: { allowed: false, reasonCode: 'restore_exceeds_used_sessions' },
          cancel: { allowed: true, reasonCode: null },
        },
      },
      payment: null,
      invoice: null,
      sessionEvents: [],
    });

    for (const actionDecision of Object.values(detail.body.data.purchase.allowedActions)) {
      expect(typeof actionDecision.allowed).toBe('boolean');
      expect(actionDecision.reasonCode === null || typeof actionDecision.reasonCode === 'string').toBe(true);
    }

    const staffDetail = await call(staff.male.token, routeDefinitions['host.services.purchases.detail'](branch, { out: members.male }));
    expect(staffDetail.status).toBe(200);
    expect(staffDetail.body.data.purchase.allowedActions).toMatchObject({
      recordPayment: { allowed: true, reasonCode: null },
      cancel: { allowed: false, reasonCode: 'permission_denied' },
    });
  });

  test('branch owner can cancel a visible purchase and receives an audited lifecycle event', async () => {
    const target = members.male.servicePurchase;
    const response = await call(personas.owner.token, {
      method: 'post', path: `/host/services/purchases/${target.id}/cancel`, body: { reason: 'Member requested cancellation' },
    });
    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({ purchase: { id: target.id, status: 'CANCELLED' }, reason: 'Member requested cancellation' });
    const event = await h.tenant1.models.ServicePurchaseEvent.findOne({ where: { purchaseId: target.id, eventType: 'PURCHASE_CANCELLED' } });
    expect(event).toMatchObject({ actorUserId: personas.owner.user.id, reason: 'Member requested cancellation', beforeBalance: 3, afterBalance: 0 });
  });
});
