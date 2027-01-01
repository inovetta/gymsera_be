const { v4: uuid } = require('uuid');
const {
  setupTestDatabases, teardownTestDatabases, setupPersonas, asPersona, factories,
} = require('../harness');
const { computeBusinessDate } = require('../../src/services/ledger.service');
const { Tenant, User } = require('../../src/models/platform');

const today = () => computeBusinessDate(new Date(), 'Asia/Karachi');
const contactKey = /email|phone|mobile|createdByEmail/i;

const stripContacts = (body) => {
  const value = JSON.parse(JSON.stringify(body));
  const walk = (node) => {
    if (Array.isArray(node)) return node.map(walk);
    if (!node || typeof node !== 'object') return node;
    return Object.fromEntries(Object.entries(node).filter(([key]) => !contactKey.test(key)).map(([key, child]) => [key, walk(child)]));
  };
  return walk(value);
};

// Gender capability flags are branch-scoped and intentionally differ between
// Owner and Front Desk; this legacy comparison is only about PII redaction.
const stripGenderCapabilities = (body) => {
  const value = JSON.parse(JSON.stringify(body));
  const walk = (node) => {
    if (Array.isArray(node)) return node.map(walk);
    if (!node || typeof node !== 'object') return node;
    return Object.fromEntries(Object.entries(node)
      .filter(([key]) => !['canViewGender', 'canEditGender'].includes(key))
      .map(([key, child]) => [key, walk(child)]));
  };
  return walk(value);
};

describe('NEW-423 round 3 HTTP regressions', () => {
  let h;
  let branch;
  let plan;
  let personas;
  let sequence = 0;

  beforeAll(async () => {
    h = await setupTestDatabases();
    personas = await setupPersonas(h);
    branch = await h.tenant1.models.Branch.findOne({ where: { branchName: 'Downtown Main Branch' } });
    plan = await h.tenant1.models.MembershipPlan.create({
      id: uuid(), businessId: branch.businessId, branchId: branch.id,
      name: 'Round 3 Plan', durationType: 'MONTHLY', durationValue: 1, price: 100,
      status: 'ACTIVE', isPublic: true,
    });
    const assignment = await h.tenant1.models.RoleAssignment.findOne({ where: { userId: personas.frontDesk.user.id, status: 'ACTIVE' } });
    await h.tenant1.models.AssignmentOverride.create({
      id: uuid(), assignmentId: assignment.id, branchId: branch.id,
      permissionKey: 'members.pii.view', effect: 'DENY', createdBy: personas.owner.user.id,
    });
    await Tenant.increment('permissionVersion', { by: 1, where: { id: personas.owner.organizationId } });
    // Exercise the production pool ceiling even though the harness defaults to 5.
    h.tenant1.sequelize.connectionManager.pool.max = 3;
  });

  afterAll(async () => { await teardownTestDatabases(); });

  const member = async (status = 'ACTIVE', user = null) => {
    const actualUser = user || await factories.createUser({
      role: 'MEMBER', fullName: `Round 3 Member ${++sequence}`, email: `round3-${sequence}@gymseratest.com`,
    });
    const subscription = await h.tenant1.models.MemberSubscription.create({
      id: uuid(), userId: actualUser.id, branchId: branch.id, membershipPlanId: plan.id,
      startDate: today(), endDate: today(), status, sourceChannel: 'WALK_IN',
      createdBy: personas.owner.user.id, createdByRole: 'HOST', activatedAt: status === 'ACTIVE' ? new Date() : null,
    });
    const { UserGymMembership } = require('../../src/models/platform');
    await UserGymMembership.create({
      userId: actualUser.id,
      organizationId: personas.owner.organizationId,
      businessId: personas.owner.businessId,
      branchId: branch.id,
      subscriptionId: subscription.id,
      businessName: 'Downtown Gym',
      planName: plan.name,
      startDate: subscription.startDate,
      endDate: subscription.endDate,
      status,
    });
    return { user: actualUser, subscription };
  };

  const pendingPayment = async (membership, extra = {}) => h.tenant1.models.Payment.create({
    id: uuid(), userId: membership.user.id, branchId: branch.id,
    referenceEntityId: membership.subscription.id, paymentFor: 'MEMBERSHIP', method: 'CASH', amount: 100,
    currency: 'PKR', status: 'PENDING', businessDate: today(), ...extra,
  });

  test('PII-free ledger JSON is a parity projection of the owner JSON', async () => {
    const m = await member();
    await pendingPayment(m, {
      status: 'COMPLETED', collectedAt: new Date(), collectedBy: personas.frontDesk.user.id,
      verifiedAt: new Date(), verifiedBy: personas.owner.user.id, paidAt: new Date(),
    });
    await h.tenant1.models.LedgerDay.findOrCreate({
      where: { branchId: branch.id, businessDate: today() },
      defaults: { openedAt: new Date(0), status: 'OPEN' },
    });
    const owner = await asPersona('owner').get(`/ledger/day/${today()}?branchId=${branch.id}`);
    const manager = await asPersona('frontDesk').get(`/ledger/day/${today()}?branchId=${branch.id}`);
    expect(owner.status).toBe(200);
    expect(manager.status).toBe(200);
    expect(manager.body.data).toEqual(stripContacts(owner.body.data));
    expect(JSON.stringify(manager.body)).not.toMatch(/dataValues|_previousDataValues/);
  });

  test('host payment reuses one open renewal payment and double-tap creates no second row', async () => {
    const m = await member();
    const existing = await pendingPayment(m, { pendingChangeJson: JSON.stringify({ type: 'RENEW', planId: plan.id }) });
    const key = uuid();
    const requests = [1, 2].map(() => asPersona('owner').post('/payments').set('Idempotency-Key', key).send({
      userId: m.user.id, branchId: branch.id, referenceEntityId: m.subscription.id,
      method: 'CASH', amount: 100, idempotencyKey: key,
    }));
    const responses = await Promise.all(requests);
    expect(responses.every((response) => [201, 409].includes(response.status))).toBe(true);
    expect(await h.tenant1.models.Payment.count({ where: { referenceEntityId: m.subscription.id } })).toBe(1);
    const row = await h.tenant1.models.Payment.findByPk(existing.id);
    expect(row.status).toBe('COMPLETED');
  });

  test('legacy host body resolves a unique membership and never creates an unlinked payment', async () => {
    const m = await member();
    const response = await asPersona('owner').post('/payments').set('Idempotency-Key', uuid()).send({
      userId: m.user.id, method: 'CASH', amount: 100,
    });
    expect(response.status).toBe(201);
    expect(response.body.data.payment.referenceEntityId).toBe(m.subscription.id);
    expect(response.body.data.payment.paymentFor).toBe('MEMBERSHIP');
    expect(response.body.data.payment.branchId).toBe(branch.id);
    const invoice = await h.tenant1.models.Invoice.findOne({ where: { referenceEntityId: m.subscription.id }, order: [['createdAt', 'DESC']] });
    expect(invoice.branchId).toBe(branch.id);
  });

  test('member payment-request reuses an already-open uncollected payment', async () => {
    const m = await member('PENDING', personas.member.user);
    const existing = await pendingPayment(m);
    const response = await asPersona('member').post('/me/payment-request').send({
      subscriptionId: m.subscription.id, method: 'CASH', amount: 100,
    });
    expect(response.status).toBe(201);
    expect(response.body.data.payment.id).toBe(existing.id);
  });

  test('eight concurrent records with pool max three complete without timeout or duplicate rows', async () => {
    const members = await Promise.all(Array.from({ length: 4 }, () => member()));
    const requests = members.flatMap((m) => {
      const key = uuid();
      return [1, 2].map(() => asPersona('owner').post('/payments').set('Idempotency-Key', key).send({
        userId: m.user.id, branchId: branch.id, referenceEntityId: m.subscription.id,
        method: 'CASH', amount: 100, idempotencyKey: key,
      }));
    });
    const responses = await Promise.all(requests);
    expect(responses.some((response) => response.status === 408)).toBe(false);
    for (const m of members) {
      expect(await h.tenant1.models.Payment.count({ where: { referenceEntityId: m.subscription.id } })).toBe(1);
    }
  });

  test.each([3, 5, 10])('same-membership concurrency (%i requests) returns one payment without 408', async (count) => {
    const m = await member();
    const responses = await Promise.all(Array.from({ length: count }, () => asPersona('owner').post('/payments').set('Idempotency-Key', uuid()).send({
      userId: m.user.id, branchId: branch.id, referenceEntityId: m.subscription.id,
      method: 'CASH', amount: 100,
    })));
    expect(responses.some((response) => response.status === 408)).toBe(false);
    expect(responses.filter((response) => response.status === 201)).toHaveLength(1);
    expect(responses.filter((response) => response.status === 409)).toHaveLength(count - 1);
    expect(await h.tenant1.models.Payment.count({ where: { referenceEntityId: m.subscription.id } })).toBe(1);
  });

  test('action request works for an assigned staff user whose HR row is missing', async () => {
    const staff = await h.tenant1.models.GymStaff.findOne({ where: { userId: personas.frontDesk.user.id, branchId: branch.id } });
    if (staff) await staff.destroy();
    const response = await asPersona('frontDesk').post(`/staff/branches/${branch.id}/action-requests`).send({
      actionType: 'add_member',
      payload: { branchId: branch.id, planId: plan.id, fullName: `No HR Row ${++sequence}`, email: `no-hr-${sequence}@gymseratest.com` },
    });
    expect(response.status).toBe(201);
  });

  test('manager route sweep contains no contact keys when PII permission is absent', async () => {
    const m = await member();
    const paths = [
      `/gyms/members?branchId=${branch.id}`,
      `/gyms/members/search?email=${encodeURIComponent(m.user.email)}`,
      '/users',
      `/users/${m.user.id}`,
      `/users/${m.user.id}/account-statement`,
      `/invoices?branchId=${branch.id}`,
      `/host/branches/${branch.id}/members`,
      `/host/branches/${branch.id}/dashboard`,
      `/subscriptions/staff?branchId=${branch.id}`,
    ];
    for (const path of paths) {
      const response = await asPersona('frontDesk').get(path);
      if (response.status >= 200 && response.status < 300) expect(stripContacts(response.body)).toEqual(response.body);
    }
    const enroll = await asPersona('frontDesk').post('/gyms/members/enroll').send({
      branchId: branch.id, planId: plan.id, fullName: `Sweep ${++sequence}`,
      email: `sweep-${sequence}@gymseratest.com`, paymentMethod: 'CASH',
    });
    if (enroll.status >= 200 && enroll.status < 300) expect(stripContacts(enroll.body)).toEqual(enroll.body);
    const assignPlan = await asPersona('frontDesk').post('/subscriptions/staff').send({
      branchId: branch.id, userId: m.user.id, planId: plan.id, paymentMethod: 'CASH',
    });
    if (assignPlan.status >= 200 && assignPlan.status < 300) expect(stripContacts(assignPlan.body)).toEqual(assignPlan.body);
  });

  test('members list uses branch-resolved PII permission with and without branchId', async () => {
    const m = await member();
    const ownerAll = await asPersona('owner').get('/organizations/me/members');
    const frontAll = await asPersona('frontDesk').get('/organizations/me/members');
    expect(ownerAll.status).toBe(200);
    expect(frontAll.status).toBe(200);
    expect(stripGenderCapabilities(frontAll.body.data)).toEqual(stripGenderCapabilities(stripContacts(ownerAll.body.data)));
    const ownerBranch = await asPersona('owner').get(`/organizations/me/members?branchId=${branch.id}`);
    const frontBranch = await asPersona('frontDesk').get(`/organizations/me/members?branchId=${branch.id}`);
    expect(ownerBranch.status).toBe(200);
    expect(frontBranch.status).toBe(200);
    expect(stripGenderCapabilities(frontBranch.body.data)).toEqual(stripGenderCapabilities(stripContacts(ownerBranch.body.data)));
    expect(ownerBranch.body.data.members.some((row) => row.id === m.user.id)).toBe(true);
  });

  test('member rows and detail expose the current subscription and memberCode search includes contactless members', async () => {
    const m = await member();
    const pin = await require('../../src/services/devices/device-identity.service').ensurePin(h.tenant1, m.user.id);
    const code = `M-${String(pin).padStart(6, '0')}`;
    const all = await asPersona('owner').get('/organizations/me/members');
    const row = all.body.data.members.find((item) => item.id === m.user.id);
    const branchByCode = await asPersona('owner').get(`/host/branches/${branch.id}/members?q=${code}`);
    expect(branchByCode.body.data.users.some((item) => item.id === m.user.id)).toBe(true);
    expect(row.currentSubscription).toEqual({
      id: m.subscription.id, status: m.subscription.status, planId: plan.id, planName: plan.name,
      endDate: m.subscription.endDate, branchId: branch.id,
    });
    const detail = await asPersona('owner').get(`/users/${m.user.id}`);
    expect(detail.body.data.user.currentSubscription).toEqual(row.currentSubscription);
    const byCode = await asPersona('owner').get(`/organizations/me/members?q=${code}`);
    expect(byCode.body.data.members.some((item) => item.id === m.user.id)).toBe(true);

    const desk = await require('../../src/services/user.service').createMember({ fullName: `No Contact ${++sequence}`, noContact: true }, h.tenant1);
    const deskSub = await h.tenant1.models.MemberSubscription.create({
      id: uuid(), userId: desk.id, branchId: branch.id, membershipPlanId: plan.id,
      startDate: today(), endDate: today(), status: 'ACTIVE', sourceChannel: 'WALK_IN',
      createdBy: personas.owner.user.id, createdByRole: 'HOST', activatedAt: new Date(),
    });
    const deskPin = await require('../../src/services/devices/device-identity.service').ensurePin(h.tenant1, desk.id);
    const deskByCode = await asPersona('owner').get(`/organizations/me/members?q=M-${String(deskPin).padStart(6, '0')}`);
    expect(deskByCode.body.data.members.some((item) => item.id === desk.id)).toBe(true);
    const branchDeskByCode = await asPersona('owner').get(`/host/branches/${branch.id}/members?q=M-${String(deskPin).padStart(6, '0')}`);
    expect(branchDeskByCode.body.data.users.some((item) => item.id === desk.id)).toBe(true);
    const contactless = await asPersona('owner').get('/organizations/me/members?noContact=true');
    const deskRow = contactless.body.data.members.find((item) => item.id === desk.id);
    expect(deskRow).toMatchObject({ noContact: true, currentSubscription: { id: deskSub.id, branchId: branch.id } });
  });

  test('Add Member and assign-plan cash are staff-collected ledger entries on today', async () => {
    const addEmail = `add-cash-${++sequence}@gymseratest.com`;
    const add = await asPersona('manager').post(`/host/branches/${branch.id}/members`).send({
      fullName: `Add Cash ${sequence}`, email: addEmail, planId: plan.id,
      paymentMethod: 'CASH', paymentCollected: true,
    });
    expect(add.status).toBe(201);
    const addedUser = await User.findOne({ where: { email: addEmail } });
    const addedSub = await h.tenant1.models.MemberSubscription.findOne({ where: { userId: addedUser.id }, order: [['createdAt', 'DESC']] });
    const addedPayment = await h.tenant1.models.Payment.findOne({ where: { referenceEntityId: addedSub.id }, order: [['createdAt', 'DESC']] });
    expect(addedPayment.status).toBe('STAFF_COLLECTED');
    expect(addedPayment.collectedAt).toBeTruthy();
    expect(addedPayment.businessDate).toBe(today());

    const assignedUser = await factories.createUser({ role: 'MEMBER', fullName: `Assign Cash ${++sequence}`, email: `assign-cash-${sequence}@gymseratest.com`, phone: `+92300${String(sequence).padStart(7, '0')}` });
    const assign = await asPersona('manager').post('/subscriptions/staff').send({
      branchId: branch.id, userId: assignedUser.id, planId: plan.id,
      paymentMethod: 'CASH', paymentCollected: true,
    });
    expect(assign.status).toBe(201);
    const assignedSub = await h.tenant1.models.MemberSubscription.findOne({ where: { userId: assignedUser.id }, order: [['createdAt', 'DESC']] });
    const assignedPayment = await h.tenant1.models.Payment.findOne({ where: { referenceEntityId: assignedSub.id }, order: [['createdAt', 'DESC']] });
    expect(assignedPayment.status).toBe('STAFF_COLLECTED');
    expect(assignedPayment.collectedAt).toBeTruthy();
    expect(assignedPayment.businessDate).toBe(today());

    const ledger = await asPersona('manager').get(`/ledger/day/${today()}?branchId=${branch.id}`);
    expect(ledger.status).toBe(200);
    expect(ledger.body.data.totals.awaitingVerification.count).toBeGreaterThanOrEqual(2);
    expect(ledger.body.data.payments.some((payment) => payment.paymentStatus === 'STAFF_COLLECTED')).toBe(true);
  });

  test('cash without paymentCollected stays pending through action approval', async () => {
    const email = `legacy-cash-${++sequence}@gymseratest.com`;
    const requested = await asPersona('frontDesk').post('/actions/members.create').send({
      branchId: branch.id,
      payload: { branchId: branch.id, fullName: `Legacy Cash ${sequence}`, email, planId: plan.id, paymentMethod: 'CASH' },
    });
    expect(requested.status).toBe(202);
    const approved = await asPersona('owner').post(`/approvals/${requested.body.data.requestId}/approve`).send({});
    expect(approved.status).toBe(200);
    const user = await User.findOne({ where: { email } });
    const sub = await h.tenant1.models.MemberSubscription.findOne({ where: { userId: user.id }, order: [['createdAt', 'DESC']] });
    const payment = await h.tenant1.models.Payment.findOne({ where: { referenceEntityId: sub.id } });
    expect(payment.status).toBe('PENDING');
    expect(payment.collectedAt).toBeNull();
    expect(payment.collectedBy).toBeNull();
  });

  test('a verified current-period payment blocks a second staff charge', async () => {
    const m = await member();
    const payment = await pendingPayment(m);
    const verified = await asPersona('owner').post(`/payments/${payment.id}/action`).send({ action: 'verify' });
    expect(verified.status).toBe(200);
    const second = await asPersona('frontDesk').post('/payments').set('Idempotency-Key', uuid()).send({
      userId: m.user.id, branchId: branch.id, referenceEntityId: m.subscription.id,
      paymentFor: 'MEMBERSHIP', method: 'CASH', amount: 100,
    });
    expect(second.status).toBe(409);
    expect(second.body.error.details.paymentId).toBe(payment.id);
  });

  test('expired renewal collection activates once and lookup finds the member', async () => {
    const m = await member('EXPIRED', personas.member.user);
    await m.subscription.update({ endDate: '2020-01-01', activatedAt: new Date('2019-01-01') });
    const lookup = await asPersona('manager').get(`/host/branches/${branch.id}/members/lookup?email=${encodeURIComponent(m.user.email)}`);
    expect(lookup.status).toBe(200);
    expect(lookup.body.data.exists).toBe(true);
    const renewed = await asPersona('member').post(`/subscriptions/${m.subscription.id}/renew`).send({});
    expect(renewed.status).toBe(200);
    const collected = await asPersona('frontDesk').post('/payments').set('Idempotency-Key', uuid()).send({
      userId: m.user.id, branchId: branch.id, referenceEntityId: m.subscription.id,
      paymentFor: 'MEMBERSHIP', method: 'CASH', amount: 100,
    });
    expect(collected.status).toBe(201);
    const afterCollection = await h.tenant1.models.MemberSubscription.findByPk(m.subscription.id);
    expect(afterCollection.status).toBe('ACTIVE');
    const endAfterCollection = String(afterCollection.endDate);
    const payment = await h.tenant1.models.Payment.findByPk(collected.body.data.payment.id);
    const verified = await asPersona('owner').post(`/payments/${payment.id}/action`).send({ action: 'verify' });
    expect(verified.status).toBe(200);
    const afterVerify = await h.tenant1.models.MemberSubscription.findByPk(m.subscription.id);
    expect(String(afterVerify.endDate)).toBe(endAfterCollection);
    const twice = await asPersona('owner').post(`/payments/${payment.id}/action`).send({ action: 'verify' });
    expect(twice.status).toBe(409);
  });

  test('front desk collection ignores an old requested business date and stamps today', async () => {
    const m = await member();
    const oldDate = '2020-01-02';
    await h.tenant1.models.LedgerDay.create({ branchId: branch.id, businessDate: oldDate, status: 'CLOSED', openedAt: new Date(0), closedAt: new Date(0) });
    const response = await asPersona('frontDesk').post('/payments').set('Idempotency-Key', uuid()).send({
      userId: m.user.id, branchId: branch.id, referenceEntityId: m.subscription.id,
      paymentFor: 'MEMBERSHIP', method: 'CASH', amount: 100, businessDate: oldDate,
    });
    expect(response.status).toBe(201);
    expect(response.body.data.payment.businessDate).toBe(today());
  });

  test('front desk cash activates membership before verification and check-in remains valid', async () => {
    const addEmail = `active-cash-${++sequence}@gymseratest.com`;
    const denied = await asPersona('frontDesk').post(`/host/branches/${branch.id}/members`).send({
      fullName: `Front Desk Denied ${sequence}`, email: `front-desk-denied-${sequence}@gymseratest.com`, planId: plan.id,
      paymentMethod: 'CASH', paymentCollected: true,
    });
    expect(denied.status).toBe(403);
    const add = await asPersona('manager').post(`/host/branches/${branch.id}/members`).send({
      fullName: `Active Cash ${sequence}`, email: addEmail, planId: plan.id,
      paymentMethod: 'CASH', paymentCollected: true,
    });
    expect(add.status).toBe(201);
    const addedUser = await User.findOne({ where: { email: addEmail } });
    const addedSub = await h.tenant1.models.MemberSubscription.findOne({ where: { userId: addedUser.id }, order: [['createdAt', 'DESC']] });
    const addedPayment = await h.tenant1.models.Payment.findOne({ where: { referenceEntityId: addedSub.id }, order: [['createdAt', 'DESC']] });
    expect(addedSub.status).toBe('ACTIVE');
    expect(addedSub.activatedAt).toBeTruthy();
    expect(addedPayment.status).toBe('STAFF_COLLECTED');
    expect(addedPayment.collectedAt).toBeTruthy();

    const checkIn = await asPersona('manager').post('/attendance/manual').send({
      userId: addedUser.id, branchId: branch.id, subscriptionId: addedSub.id,
    });
    expect(checkIn.status).toBe(201);

    const activatedAt = addedSub.activatedAt.getTime();
    const ledger = await asPersona('manager').get(`/ledger/day/${today()}?branchId=${branch.id}`);
    expect(ledger.status).toBe(200);
    expect(ledger.body.data.totals.awaitingVerification.count).toBeGreaterThanOrEqual(1);

    const verified = await asPersona('owner').post(`/payments/${addedPayment.id}/action`).send({ action: 'verify' });
    expect(verified.status).toBe(200);
    await addedSub.reload();
    expect(addedSub.status).toBe('ACTIVE');
    expect(addedSub.activatedAt.getTime()).toBe(activatedAt);

    const assignedUser = await factories.createUser({ role: 'MEMBER', fullName: `Assigned Active ${++sequence}`, email: `assigned-active-${sequence}@gymseratest.com`, phone: `+92301${String(sequence).padStart(7, '0')}` });
    const assign = await asPersona('frontDesk').post('/subscriptions/staff').send({
      branchId: branch.id, userId: assignedUser.id, planId: plan.id,
      paymentMethod: 'CASH', paymentCollected: true,
    });
    expect(assign.status).toBe(201);
    const assignedSub = await h.tenant1.models.MemberSubscription.findOne({ where: { userId: assignedUser.id }, order: [['createdAt', 'DESC']] });
    const assignedPayment = await h.tenant1.models.Payment.findOne({ where: { referenceEntityId: assignedSub.id }, order: [['createdAt', 'DESC']] });
    expect(assignedSub.status).toBe('ACTIVE');
    expect(assignedSub.activatedAt).toBeTruthy();
    expect(assignedPayment.status).toBe('STAFF_COLLECTED');
    expect(assignedPayment.collectedAt).toBeTruthy();
  });

  test('collected money on cancelled or rejected memberships remains actionable over HTTP', async () => {
    const cancelled = await member('CANCELLED');
    const cancelledPayment = await pendingPayment(cancelled, {
      status: 'STAFF_COLLECTED', collectedAt: new Date(), collectedBy: personas.frontDesk.user.id,
      staffCollectedBy: personas.frontDesk.user.id,
    });
    const verified = await asPersona('owner').post(`/payments/${cancelledPayment.id}/action`).send({ action: 'verify' });
    expect(verified.status).toBe(200);
    expect(verified.body.data.payment.status).toBe('COMPLETED');

    const rejected = await member('PENDING');
    const rejectedPayment = await pendingPayment(rejected, {
      status: 'STAFF_COLLECTED', collectedAt: new Date(), collectedBy: personas.frontDesk.user.id,
      staffCollectedBy: personas.frontDesk.user.id,
    });
    const refused = await asPersona('owner').post(`/payments/${rejectedPayment.id}/action`).send({ action: 'reject', reason: 'Cash dispute' });
    expect(refused.status).toBe(200);
    expect(refused.body.data.payment.status).toBe('FAILED');
  });

  test('new-member request list exposes rejected reason and exact request status', async () => {
    const m = await member('CANCELLED');
    await m.subscription.update({ newMemberRequest: true });
    await pendingPayment(m, { status: 'FAILED', rejectedReason: 'Not received' });
    const list = await asPersona('owner').get(`/subscriptions/staff?branchId=${branch.id}&view=new_member_requests`);
    expect(list.status).toBe(200);
    const row = list.body.data.subscriptions.find((item) => item.id === m.subscription.id);
    expect(row.requestStatus).toBe('REJECTED');
    expect(row.latestPayment.rejectedReason).toBe('Not received');
    const detail = await asPersona('owner').get(`/subscriptions/staff/${m.subscription.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.data.requestStatus).toBe('REJECTED');
  });

  test('expired membership with only an ended verified payment starts a new period', async () => {
    const m = await member('EXPIRED');
    await m.subscription.update({ endDate: '2025-11-01', activatedAt: new Date('2025-01-01') });
    await pendingPayment(m, {
      status: 'COMPLETED', amount: 100, paidAt: new Date('2025-01-01'),
      collectedAt: new Date('2025-01-01'), verifiedAt: new Date('2025-01-01'),
      businessDate: '2025-01-01',
    });
    const response = await asPersona('frontDesk').post('/payments').set('Idempotency-Key', uuid()).send({
      userId: m.user.id, branchId: branch.id, paymentFor: 'MEMBERSHIP',
      referenceEntityId: m.subscription.id, method: 'CASH', amount: 100,
    });
    expect(response.status).toBe(201);
    expect(response.body.data.payment.referenceEntityId).toBe(m.subscription.id);
    await m.subscription.reload();
    expect(m.subscription.status).toBe('ACTIVE');
  });

  test('action collect and batch collect apply a renewal once before verification', async () => {
    const actionMember = await member('EXPIRED');
    await actionMember.subscription.update({ endDate: '2025-11-01', activatedAt: new Date('2025-01-01') });
    const actionPayment = await pendingPayment(actionMember, {
      pendingChangeJson: JSON.stringify({ type: 'RENEW', planId: plan.id }),
    });
    const oldEnd = String(actionMember.subscription.endDate);
    const collected = await asPersona('frontDesk').post(`/payments/${actionPayment.id}/action`).send({ action: 'collect', method: 'CASH' });
    expect(collected.status).toBe(200);
    await actionMember.subscription.reload();
    expect(actionMember.subscription.status).toBe('ACTIVE');
    expect(String(actionMember.subscription.endDate)).not.toBe(oldEnd);
    const afterCollectEnd = String(actionMember.subscription.endDate);
    expect((await asPersona('owner').post(`/payments/${actionPayment.id}/action`).send({ action: 'verify' })).status).toBe(200);
    await actionMember.subscription.reload();
    expect(String(actionMember.subscription.endDate)).toBe(afterCollectEnd);

    const batchMember = await member('EXPIRED');
    await batchMember.subscription.update({ endDate: '2025-11-01', activatedAt: new Date('2025-01-01') });
    const batchPayment = await pendingPayment(batchMember, {
      pendingChangeJson: JSON.stringify({ type: 'RENEW', planId: plan.id }),
    });
    const batch = await asPersona('frontDesk').post('/payments/collection-action').send({ paymentIds: [batchPayment.id], method: 'CASH' });
    expect(batch.status).toBe(200);
    await batchMember.subscription.reload();
    expect(batchMember.subscription.status).toBe('ACTIVE');
    expect(String(batchMember.subscription.endDate)).not.toBe('2025-11-01');
    expect((await h.tenant1.models.Payment.findByPk(batchPayment.id)).pendingChangeJson).toBeNull();
  });

  test('reusing an old payment stamps today and an owner retry leaves no partial collection', async () => {
    const m = await member();
    const oldDate = '2025-01-01';
    await h.tenant1.models.LedgerDay.create({ branchId: branch.id, businessDate: oldDate, status: 'CLOSED', openedAt: new Date(0), closedAt: new Date(0) });
    const payment = await pendingPayment(m, { businessDate: oldDate, createdAt: new Date('2025-01-01'), updatedAt: new Date('2025-01-01') });
    const first = await asPersona('frontDesk').post('/payments').set('Idempotency-Key', uuid()).send({
      userId: m.user.id, branchId: branch.id, paymentFor: 'MEMBERSHIP', referenceEntityId: m.subscription.id,
      method: 'CASH', amount: 100,
    });
    expect(first.status).toBe(201);
    expect(first.body.data.payment.businessDate).toBe(today());
    const beforeRetry = await h.tenant1.models.Payment.findByPk(payment.id);
    const second = await asPersona('owner').post('/payments').set('Idempotency-Key', uuid()).send({
      userId: m.user.id, branchId: branch.id, paymentFor: 'MEMBERSHIP', referenceEntityId: m.subscription.id,
      method: 'CASH', amount: 100,
    });
    expect(second.status).toBe(409);
    const afterRetry = await h.tenant1.models.Payment.findByPk(payment.id);
    expect(afterRetry.status).toBe(beforeRetry.status);
    expect(afterRetry.businessDate).toBe(today());
    expect(afterRetry.collectedAt).toEqual(beforeRetry.collectedAt);
  });

  test('lookup returns expired subscriptions and legacy payment resolves the unique branch subscription', async () => {
    const m = await member('EXPIRED');
    await m.subscription.update({ endDate: '2025-11-01', activatedAt: new Date('2025-01-01') });
    const lookup = await asPersona('manager').get(`/host/branches/${branch.id}/members/lookup?email=${encodeURIComponent(m.user.email)}`);
    expect(lookup.status).toBe(200);
    expect(lookup.body.data.subscriptions.some((s) => s.id === m.subscription.id && s.status === 'EXPIRED' && s.plan.id === plan.id)).toBe(true);
    const payment = await asPersona('frontDesk').post('/payments').set('Idempotency-Key', uuid()).send({
      userId: m.user.id, branchId: branch.id, method: 'CASH', amount: 100,
    });
    expect(payment.status).toBe(201);
    expect(payment.body.data.payment.referenceEntityId).toBe(m.subscription.id);
  });

  test('legacy verify endpoint returns 403 to front desk', async () => {
    const m = await member();
    const payment = await pendingPayment(m);
    const response = await asPersona('frontDesk').post(`/payments/${payment.id}/verify`).send({});
    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('permission_denied');
  });
});
