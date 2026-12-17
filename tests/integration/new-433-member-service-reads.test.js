const request = require('supertest');
const { v4: uuid } = require('uuid');
const { setupTestDatabases, teardownTestDatabases, setupPersonas } = require('../harness');
const { startTestServer, stopTestServer } = require('../harness/test-server');
const { UserGymMembership, Tenant } = require('../../src/models/platform');

describe('NEW-433 member service reads', () => {
  let h;
  let app;
  let purchaseId;
  let member;
  let owner;

  beforeAll(async () => {
    h = await setupTestDatabases();
    const personas = await setupPersonas(h);
    member = personas.member;
    owner = personas.owner;
    const tenant = await Tenant.findOne({ where: { organizationCode: 'GYM-TENANT1' } });
    const branch = await h.tenant1.models.Branch.findOne({ where: { status: 'ACTIVE' } });
    purchaseId = uuid();
    await UserGymMembership.create({
      userId: member.user.id,
      organizationId: tenant.id,
      businessId: branch.businessId,
      branchId: branch.id,
      subscriptionId: uuid(),
      status: 'ACTIVE',
    });
    await h.tenant1.models.ServicePurchase.create({
      id: purchaseId,
      userId: member.user.id,
      branchId: branch.id,
      serviceId: uuid(),
      optionId: uuid(),
      quoteId: uuid(),
      amount: '120.00',
      currency: 'PKR',
      status: 'ACTIVE',
      periodStart: '2026-12-01',
      periodEnd: '2026-12-31',
      remainingSessions: 4,
      snapshot: { service: { name: 'Coaching' }, option: { label: 'Four sessions' } },
    });
    app = await startTestServer();
  });

  afterAll(async () => {
    await stopTestServer();
    await teardownTestDatabases();
  });

  test('lists only the authenticated member purchases and returns server actions', async () => {
    const response = await request(app).get('/api/v1/me/services?status=ACTIVE&page=1&limit=5')
      .set('Authorization', `Bearer ${member.token}`);
    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({
      purchases: [{ id: purchaseId, status: 'ACTIVE', serviceName: 'Coaching', optionName: 'Four sessions', allowedActions: { view: true, requestCancel: true, renew: true } }],
      pagination: { page: 1, limit: 5, total: 1 },
    });
    expect(response.body.data.purchases[0]).not.toHaveProperty('snapshot');
  });

  test('detail returns caller-owned purchase only; another account gets the same 404 as missing', async () => {
    const own = await request(app).get(`/api/v1/me/services/${purchaseId}`)
      .set('Authorization', `Bearer ${member.token}`);
    expect(own.status).toBe(200);
    expect(own.body.data.purchase).toMatchObject({ id: purchaseId, serviceName: 'Coaching', payment: null, invoice: null });

    const other = await request(app).get(`/api/v1/me/services/${purchaseId}`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(other.status).toBe(404);
    expect(other.body.code).toBe('service_purchase_not_found');
  });
});
