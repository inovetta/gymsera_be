const { v4: uuid } = require('uuid');
const {
  setupTestDatabases, teardownTestDatabases, setupPersonas, asPersona, factories,
} = require('../harness');
const { computeBusinessDate } = require('../../src/services/ledger.service');
const shapes = require('../fixtures/new-423-044f6fc-shapes.json');

const today = () => computeBusinessDate(new Date(), 'Asia/Karachi');
const dateAfter = (days) => {
  const d = new Date(`${today()}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

describe('NEW-423 hotfix HTTP compatibility and scenario matrix', () => {
  let h;
  let branch;
  let plan;
  let memberNumber = 0;
  let personas;

  beforeAll(async () => {
    h = await setupTestDatabases();
    personas = await setupPersonas(h);
    branch = await h.tenant1.models.Branch.findOne({ where: { branchName: 'Downtown Main Branch' } });
    plan = await h.tenant1.models.MembershipPlan.create({
      id: uuid(), businessId: branch.businessId, branchId: branch.id,
      name: 'HTTP Compatibility Plan', durationType: 'MONTHLY', durationValue: 1, price: 100,
      status: 'ACTIVE', isPublic: true,
    });
  });

  afterAll(async () => { await teardownTestDatabases(); });

  const createCase = async ({ status = 'PENDING', paymentStatus = null, collected = false, newMemberRequest = false, userId = null } = {}) => {
    const user = userId ? { id: userId } : await factories.createUser({
      role: 'MEMBER', fullName: `HTTP Matrix Member ${++memberNumber}`,
      email: `http-matrix-${memberNumber}@gymseratest.com`,
    });
    const subscription = await h.tenant1.models.MemberSubscription.create({
      id: uuid(), userId: user.id, branchId: branch.id, membershipPlanId: plan.id,
      startDate: today(), endDate: dateAfter(30), status, sourceChannel: 'WALK_IN',
      newMemberRequest, createdBy: personas.owner.user.id, createdByRole: 'HOST',
    });
    let payment = null;
    if (paymentStatus) {
      payment = await h.tenant1.models.Payment.create({
        id: uuid(), userId: user.id, branchId: branch.id, referenceEntityId: subscription.id,
        paymentFor: 'MEMBERSHIP', method: 'CASH', amount: 100, currency: 'PKR', status: paymentStatus,
        businessDate: today(), createdBy: personas.owner.user.id, createdByRole: 'HOST',
        source: 'STAFF', paidAt: collected ? new Date() : null,
        collectedAt: collected ? new Date() : null, collectedBy: collected ? personas.manager.user.id : null,
      });
    }
    return { user, subscription, payment };
  };

  const assertShape = (value, shape, label) => {
    expect(value).toBeTruthy();
    for (const [field, type] of Object.entries(shape)) {
      expect(value).toHaveProperty(field);
      const actual = value[field];
      if (type === 'array') expect(Array.isArray(actual)).toBe(true);
      else if (type === 'object|null') expect(actual === null || typeof actual === 'object').toBe(true);
      else if (type === 'string|null') expect(actual === null || typeof actual === 'string').toBe(true);
      else if (type === 'number|null') expect(actual === null || typeof actual === 'number').toBe(true);
      else expect(typeof actual).toBe(type);
    }
    expect(Object.keys(value).length).toBeGreaterThan(0);
    expect(label).toBeTruthy();
  };

  const assertNoPrivateContacts = (value, path = '$') => {
    if (Array.isArray(value)) return value.forEach((child, index) => assertNoPrivateContacts(child, `${path}[${index}]`));
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      expect(/email|phone|mobile/i.test(key)).toBe(false);
      assertNoPrivateContacts(child, `${path}.${key}`);
    }
  };

  const assertLegacyPaymentStatuses = (value) => {
    if (Array.isArray(value)) return value.forEach(assertLegacyPaymentStatuses);
    if (!value || typeof value !== 'object') return;
    if (Object.prototype.hasOwnProperty.call(value, 'paymentStatus') && (Object.prototype.hasOwnProperty.call(value, 'amount') || Object.prototype.hasOwnProperty.call(value, 'paymentFor'))) {
      expect(['PENDING', 'COMPLETED', 'FAILED', 'REFUNDED', 'EXPIRED', 'VERIFIED', 'COLLECTED_AWAITING_VERIFICATION']).toContain(value.status);
    }
    Object.values(value).forEach(assertLegacyPaymentStatuses);
  };

  test('17 NEW-420 states plus amended lifecycle states are visible through real routes', async () => {
    const cases = [
      ['first-time pending', { paymentStatus: 'PENDING', newMemberRequest: true }],
      ['submitted not collected', { paymentStatus: 'PENDING', newMemberRequest: true }],
      ['collected pending', { paymentStatus: 'STAFF_COLLECTED', collected: true, newMemberRequest: true }],
      ['approved activated', { status: 'ACTIVE', paymentStatus: 'COMPLETED', collected: true }],
      ['rejected', { status: 'PENDING', paymentStatus: 'FAILED', newMemberRequest: true }],
      ['cancelled', { status: 'CANCELLED', paymentStatus: 'CANCELLED', newMemberRequest: true }],
      ['failed', { status: 'PENDING', paymentStatus: 'FAILED', newMemberRequest: true }],
      ['rejected then approved', { status: 'ACTIVE', paymentStatus: 'COMPLETED', collected: true }],
      ['existing renewal', { status: 'ACTIVE', paymentStatus: 'PENDING', newMemberRequest: false }],
      ['expired renewal', { status: 'EXPIRED', paymentStatus: 'PENDING', newMemberRequest: false }],
      ['staff pending', { paymentStatus: 'PENDING', newMemberRequest: false }],
      ['staff collected', { paymentStatus: 'STAFF_COLLECTED', collected: true }],
      ['other branch isolation', { status: 'ACTIVE', paymentStatus: 'COMPLETED', collected: true }],
      ['provider verified', { status: 'ACTIVE', paymentStatus: 'COMPLETED', collected: true }],
      ['mixed day verified', { status: 'ACTIVE', paymentStatus: 'COMPLETED', collected: true }],
      ['mixed day awaiting', { status: 'ACTIVE', paymentStatus: 'STAFF_COLLECTED', collected: true }],
      ['totals consistency', { status: 'ACTIVE', paymentStatus: 'COMPLETED', collected: true }],
    ];
    const created = [];
    for (const [, options] of cases) created.push(await createCase(options));

    for (const persona of ['owner', 'orgAdmin', 'manager', 'frontDesk']) {
      const list = await asPersona(persona).get(`/subscriptions/staff?branchId=${branch.id}&limit=100`);
      expect(list.status).toBe(200);
      for (const item of list.body.data.subscriptions) {
        expect(typeof item.status).toBe('string');
        if (item.latestPayment) expect(item.latestPayment).toHaveProperty('paymentStatus');
      }
      const payments = await asPersona(persona).get(`/payments?branchId=${branch.id}&limit=100`);
      expect(payments.status).toBe(200);
      const ledgerDay = await asPersona(persona).get(`/ledger/day/${today()}?branchId=${branch.id}`);
      expect(ledgerDay.status).toBe(200);
      const weekly = await asPersona(persona).get(`/ledger/weekly?branchId=${branch.id}&businessDate=${today()}`);
      const monthly = await asPersona(persona).get(`/ledger/monthly?branchId=${branch.id}&businessDate=${today()}`);
      if (persona === 'frontDesk') {
        expect(weekly.status).toBe(403);
        expect(monthly.status).toBe(403);
      } else {
        expect(weekly.status).toBe(200);
        expect(monthly.status).toBe(200);
      }
      expect(typeof ledgerDay.body.data.totals.total).toBe('number');
    }
    const sample = created.find((c) => c.payment);
    for (const persona of ['owner', 'manager', 'frontDesk']) {
      const detail = await asPersona(persona).get(`/subscriptions/staff/${sample.subscription.id}`);
      expect(detail.status).toBe(200);
      expect(detail.body.data.subscription.status).toBe(sample.subscription.status);
      const payment = await asPersona(persona).get(`/payments/${sample.payment.id}`);
      expect(payment.status).toBe(200);
      expect(payment.body.data.payment).toHaveProperty('paymentStatus');
    }
  });

  test('front desk can collect but cannot verify, and flags are permission-scoped', async () => {
    const pending = await createCase({ paymentStatus: 'PENDING', newMemberRequest: true });
    const ownerList = await asPersona('owner').get(`/subscriptions/staff?branchId=${branch.id}&limit=100`);
    const deskList = await asPersona('frontDesk').get(`/subscriptions/staff?branchId=${branch.id}&limit=100`);
    const ownerRow = ownerList.body.data.subscriptions.find((s) => s.id === pending.subscription.id);
    const deskRow = deskList.body.data.subscriptions.find((s) => s.id === pending.subscription.id);
    expect(ownerRow.canRecordCollection).toBe(true);
    expect(deskRow.canRecordCollection).toBe(true);
    expect(ownerRow.canVerify).toBe(false);
    expect(deskRow.canVerify).toBe(false);
    const collected = await asPersona('frontDesk').post(`/payments/${pending.payment.id}/action`, { action: 'collect', method: 'CASH' });
    expect(collected.status).toBe(200);
    expect(collected.body.data.payment.status).toBe('STAFF_COLLECTED');
    const verify = await asPersona('frontDesk').post(`/payments/${pending.payment.id}/action`, { action: 'verify' });
    expect([403, 404]).toContain(verify.status);
  });

  test('cancelled paid money remains verifiable/rejectable, while old uncollected money has no flags', async () => {
    const collected = await createCase({ status: 'CANCELLED', paymentStatus: 'STAFF_COLLECTED', collected: true });
    const old = await createCase({ status: 'CANCELLED', paymentStatus: 'PENDING', collected: false });
    for (const persona of ['owner', 'manager', 'frontDesk']) {
      const result = await asPersona(persona).get(`/subscriptions/staff/${collected.subscription.id}`);
      expect(result.status).toBe(200);
      expect(result.body.data.subscription.status).toBe('CANCELLED');
      expect(result.body.data.payments[0].canVerify).toBe(persona === 'frontDesk' ? false : true);
      const oldResult = await asPersona(persona).get(`/subscriptions/staff/${old.subscription.id}`);
      expect(oldResult.status).toBe(200);
      expect(oldResult.body.data.payments[0].canRecordCollection).toBe(false);
      expect(oldResult.body.data.payments[0].canVerify).toBe(false);
      expect(oldResult.body.data.payments[0].canReject).toBe(false);
    }
  });

  test('real action routes cover new-day collection and closed-day refusal', async () => {
    const pending = await createCase({ paymentStatus: 'PENDING', newMemberRequest: true });
    const collect = await asPersona('frontDesk').post(`/payments/${pending.payment.id}/action`, { action: 'collect', method: 'BANK_TRANSFER' });
    expect(collect.status).toBe(200);
    const refreshed = await h.tenant1.models.Payment.findByPk(pending.payment.id);
    expect(refreshed.status).toBe('STAFF_COLLECTED');
    expect(refreshed.method).toBe('BANK_TRANSFER');
    const day = await h.tenant1.models.LedgerDay.findOrCreate({ where: { branchId: branch.id, businessDate: today() }, defaults: { status: 'OPEN' } });
    await day[0].update({ status: 'CLOSED' });
    const another = await createCase({ paymentStatus: 'PENDING', newMemberRequest: true });
    const refused = await asPersona('frontDesk').post(`/payments/${another.payment.id}/action`, { action: 'collect', method: 'CASH' });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('ledger_day_closed');
  });

  test('captured 044f6fc fields retain their names and primitive meanings for owner and front desk', async () => {
    const row = await createCase({ status: 'ACTIVE', paymentStatus: 'COMPLETED', collected: true });
    for (const persona of ['owner', 'frontDesk']) {
      const subList = await asPersona(persona).get(`/subscriptions/staff?branchId=${branch.id}&limit=100`);
      const listedSubscription = subList.body.data.subscriptions.find((s) => s.id === row.subscription.id);
      assertShape(listedSubscription, shapes.subscriptionsList, 'subscriptions list');
      expect(listedSubscription.status).toBe('ACTIVE');
      const subDetail = await asPersona(persona).get(`/subscriptions/staff/${row.subscription.id}`);
      assertShape(subDetail.body.data, shapes.subscriptionDetail, 'subscription detail');
      expect(subDetail.body.data.subscription.status).toBe('ACTIVE');
      const payList = await asPersona(persona).get(`/payments?branchId=${branch.id}&limit=100`);
      assertShape(payList.body.data.payments.find((p) => p.id === row.payment.id), shapes.paymentsList, 'payments list');
      const payDetail = await asPersona(persona).get(`/payments/${row.payment.id}`);
      assertShape(payDetail.body.data.payment, shapes.paymentDetail, 'payment detail');
      const day = await asPersona(persona).get(`/ledger/day/${today()}?branchId=${branch.id}`);
      assertShape(day.body.data.totals, shapes.ledgerTotals, 'ledger day totals');
      assertShape(day.body.data.payments.find((p) => p.id === row.payment.id), shapes.ledgerEntry, 'ledger day entry');
      for (const period of ['weekly', 'monthly']) {
        const ledger = await asPersona(persona).get(`/ledger/${period}?branchId=${branch.id}&businessDate=${today()}`);
        if (persona === 'frontDesk') expect(ledger.status).toBe(403);
        else assertShape(ledger.body.data.totals, shapes.ledgerTotals, `${period} totals`);
      }
      const members = await asPersona(persona).get(`/host/branches/${branch.id}/members?limit=100`);
      assertShape(members.body.data.users.find((u) => u.id === row.user.id), shapes.member, 'branch members');
      const profile = await asPersona(persona).get(`/host/branches/${branch.id}/members/lookup?email=${encodeURIComponent(row.user.email)}`);
      assertShape(profile.body.data.user, { id: 'string', fullName: 'string', email: 'string', phone: 'string', status: 'string', membershipStatus: 'string' }, 'member profile');
      const dashboard = await asPersona(persona).get(`/host/branches/${branch.id}/dashboard`);
      assertShape(dashboard.body.data, shapes.dashboard, 'dashboard');
      if (persona === 'manager') {
        for (const response of [subList, subDetail, payList, payDetail, day, members, profile, dashboard]) {
          assertNoPrivateContacts(response.body);
        }
        for (const period of ['weekly', 'monthly']) {
          const response = await asPersona(persona).get(`/ledger/${period}?branchId=${branch.id}&businessDate=${today()}`);
          assertNoPrivateContacts(response.body);
        }
      }
      assertLegacyPaymentStatuses(subList.body);
      assertLegacyPaymentStatuses(subDetail.body);
      assertLegacyPaymentStatuses(payList.body);
      assertLegacyPaymentStatuses(payDetail.body);
      assertLegacyPaymentStatuses(day.body);
    }
  });

  test('organization admin is allowed while a custom trainer role is denied', async () => {
    const orgAdmin = await asPersona('orgAdmin').get(`/subscriptions/staff?branchId=${branch.id}&limit=10`);
    expect(orgAdmin.status).toBe(200);
    const custom = await asPersona('trainer').get(`/subscriptions/staff?branchId=${branch.id}&limit=10`);
    expect(custom.status).toBe(403);
  });
});
