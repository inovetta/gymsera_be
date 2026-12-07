const { v4: uuid } = require('uuid');
const {
  setupTestDatabases, teardownTestDatabases, setupPersonas, asPersona, factories,
} = require('../harness');
const { UserGymMembership } = require('../../src/models/platform');
const { computeBusinessDate } = require('../../src/services/ledger.service');
const { signToken } = require('../../src/utils/jwt.utils');

describe('NEW-423 round 13 immutable payment-period identity', () => {
  let h; let branch; let plan; let personas;
  const today = () => computeBusinessDate(new Date(), 'Asia/Karachi');
  const addDays = (value, days) => {
    const d = new Date(`${value}T00:00:00.000Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
  };
  const member = async (suffix) => factories.createUser({
    role: 'MEMBER', fullName: `R13 ${suffix} ${uuid()}`, email: `r13-${suffix}-${uuid()}@gymseratest.com`,
  });

  beforeAll(async () => {
    h = await setupTestDatabases();
    personas = await setupPersonas(h);
    branch = await h.tenant1.models.Branch.findOne({ where: { branchName: 'Downtown Main Branch' } });
    plan = await h.tenant1.models.MembershipPlan.create({
      id: uuid(), businessId: branch.businessId, branchId: branch.id, name: 'R13 Monthly',
      durationType: 'MONTHLY', durationValue: 1, price: 1000, freezeLimitDays: 10,
      status: 'ACTIVE', isPublic: true,
    });
    h.tenant1.sequelize.connectionManager.pool.max = 3;
  });

  afterAll(async () => { await teardownTestDatabases(); });

  const createEarlyPaid = async (suffix, endOffset = 3, initialStatus = 'PENDING') => {
    const user = await member(suffix);
    const startDate = addDays(today(), -10);
    const endDate = addDays(today(), endOffset);
    const sub = await h.tenant1.models.MemberSubscription.create({
      id: uuid(), userId: user.id, branchId: branch.id, membershipPlanId: plan.id,
      startDate, endDate, status: 'ACTIVE', activatedAt: new Date(), sourceChannel: 'WALK_IN',
      createdBy: personas.owner.user.id, createdByRole: 'HOST',
    });
    await UserGymMembership.create({
      userId: user.id, organizationId: personas.owner.organizationId, businessId: branch.businessId,
      branchId: branch.id, subscriptionId: sub.id, businessName: 'R13 Gym', planName: plan.name,
      startDate, endDate, status: 'ACTIVE',
    });
    const payment = await h.tenant1.models.Payment.create({
      id: uuid(), userId: user.id, branchId: branch.id, referenceEntityId: sub.id,
      paymentFor: 'MEMBERSHIP', method: 'CASH', amount: 1000, status: initialStatus, businessDate: today(),
      collectedAt: initialStatus === 'COMPLETED' ? new Date() : null,
      collectedBy: initialStatus === 'COMPLETED' ? personas.owner.user.id : null,
      verifiedAt: initialStatus === 'COMPLETED' ? new Date() : null,
      verifiedBy: initialStatus === 'COMPLETED' ? personas.owner.user.id : null,
    });
    return { user, sub, payment };
  };

  const hostRenew = async (f) => asPersona('owner').post('/actions/subscriptions.create').send({
    branchId: branch.id,
    payload: { branchId: branch.id, subscriptionId: f.sub.id, memberUserId: f.user.id },
  });

  const memberToken = (user) => signToken({ sub: user.id, id: user.id, email: user.email, role: 'MEMBER', isVerified: true });

  test('B-1: old current-period cash can be verified after renewal, then renewed period accepts payment', async () => {
    const f = await createEarlyPaid('b1', 3);
    expect((await asPersona('frontDesk').post(`/payments/${f.payment.id}/action`).send({ action: 'collect', method: 'CASH' })).status).toBe(200);
    expect((await hostRenew(f)).status).toBe(200);
    expect((await asPersona('owner').post(`/payments/${f.payment.id}/action`).send({ action: 'verify' })).status).toBe(200);
    const recorded = await asPersona('frontDesk').post('/payments').set('Idempotency-Key', uuid()).send({
      userId: f.user.id, branchId: branch.id, paymentFor: 'MEMBERSHIP', referenceEntityId: f.sub.id,
      method: 'CASH', amount: 1000,
    });
    expect(recorded.status).toBe(201);
  });

  test('B-2: ten renewals with 0ms and 1.5s gaps never use second-level timing', async () => {
    for (let i = 0; i < 10; i += 1) {
      const gapMs = i % 2 === 0 ? 0 : 1500;
      const f = await createEarlyPaid(`b2-${i}`, 20);
      expect((await asPersona('frontDesk').post(`/payments/${f.payment.id}/action`).send({ action: 'collect', method: 'CASH' })).status).toBe(200);
      expect((await hostRenew(f)).status).toBe(200);
      if (gapMs) await new Promise((resolve) => setTimeout(resolve, gapMs));
      expect((await asPersona('owner').post(`/payments/${f.payment.id}/action`).send({ action: 'verify' })).status).toBe(200);
      const recorded = await asPersona('owner').post('/payments').set('Idempotency-Key', uuid()).send({
        userId: f.user.id, branchId: branch.id, paymentFor: 'MEMBERSHIP', referenceEntityId: f.sub.id,
        method: 'CASH', amount: 1000,
      });
      expect(recorded.status).toBe(201);
    }
  }, 120000);

  test('C-G: freeze after a paid early renewal cannot open a second payment', async () => {
    const f = await createEarlyPaid('freeze', 20, 'COMPLETED');
    expect((await hostRenew(f)).status).toBe(200);
    const first = await asPersona('owner').post('/payments').set('Idempotency-Key', uuid()).send({
      userId: f.user.id, branchId: branch.id, paymentFor: 'MEMBERSHIP', referenceEntityId: f.sub.id,
      method: 'CASH', amount: 1000,
    });
    expect(first.status).toBe(201);
    expect((await asPersona('frontDesk').post('/attendance/manual').send({
      userId: f.user.id, branchId: branch.id, subscriptionId: f.sub.id,
    })).status).toBe(201);
    expect((await requestAsMember(f.user).post(`/subscriptions/${f.sub.id}/change-plan`).send({ planId: plan.id })).status).toBe(200);
    expect((await requestAsMember(f.user).put('/me/profile').send({ fullName: `Edited ${f.user.fullName}` })).status).toBe(200);
    const frozen = await asPersona('owner').post(`/subscriptions/staff/${f.sub.id}/freeze`).send({
      freezeFrom: addDays(today(), 1), freezeTo: addDays(today(), 4),
    });
    expect(frozen.status).toBe(200);
    const second = await asPersona('owner').post('/payments').set('Idempotency-Key', uuid()).send({
      userId: f.user.id, branchId: branch.id, paymentFor: 'MEMBERSHIP', referenceEntityId: f.sub.id,
      method: 'CASH', amount: 1000,
    });
    expect(second.status).toBe(409);
    expect(second.body.error?.details?.paymentId || second.body.details?.paymentId).toBe(first.body.data.payment.id);
  });

  const requestAsMember = (user) => {
    const request = require('supertest');
    const server = require('../harness/personas').personaManager.server;
    return {
      post: (path) => request(server).post(`/api/v1${path}`).set('Authorization', `Bearer ${memberToken(user)}`),
      put: (path) => request(server).put(`/api/v1${path}`).set('Authorization', `Bearer ${memberToken(user)}`),
    };
  };
});
