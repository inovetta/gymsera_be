const request = require('supertest');
const { v4: uuid } = require('uuid');
const { setupTestDatabases, teardownTestDatabases, setupPersonas } = require('../harness');
const { startTestServer, stopTestServer } = require('../harness/test-server');
const { UserGymMembership, Tenant } = require('../../src/models/platform');
const { daysFromToday } = require('../harness/dates');

describe('NEW-433 member service reads', () => {
  let h;
  let app;
  let purchaseId;
  let serviceId;
  let optionId;
  let branchId;
  let member;
  let owner;
  let activePeriodEnd;

  beforeAll(async () => {
    h = await setupTestDatabases();
    const personas = await setupPersonas(h);
    member = personas.member;
    owner = personas.owner;
    const tenant = await Tenant.findOne({ where: { organizationCode: 'GYM-TENANT1' } });
    const branch = await h.tenant1.models.Branch.findOne({ where: { status: 'ACTIVE' } });
    branchId = branch.id;
    const service = await h.tenant1.models.AdditionalService.create({
      branchId: branch.id, name: 'Private coaching', serviceType: 'PACKAGE', visibility: 'PRIVATE', status: 'ACTIVE',
    });
    serviceId = service.id;
    const option = await h.tenant1.models.AdditionalServiceOption.create({
      serviceId, label: 'Monthly four sessions', durationType: 'MONTH', durationValue: 1,
      price: '80.00', currency: 'PKR', sessionCount: 4, status: 'ACTIVE',
    });
    optionId = option.id;
    purchaseId = uuid();
    await UserGymMembership.create({
      userId: member.user.id,
      organizationId: tenant.id,
      businessId: branch.businessId,
      branchId: branch.id,
      subscriptionId: uuid(),
      status: 'ACTIVE',
    });
    activePeriodEnd = daysFromToday(30);
    await h.tenant1.models.ServicePurchase.create({
      id: purchaseId,
      userId: member.user.id,
      branchId: branch.id,
      serviceId,
      optionId,
      quoteId: uuid(),
      amount: '120.00',
      currency: 'PKR',
      status: 'ACTIVE',
      periodStart: daysFromToday(0),
      periodEnd: activePeriodEnd,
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
    const listedPurchase = response.body.data.purchases[0];
    expect(response.body.data).toMatchObject({
      purchases: [{ id: purchaseId, status: 'ACTIVE', serviceName: 'Coaching', optionName: 'Four sessions' }],
      pagination: { page: 1, limit: 5, total: 1 },
    });
    expect(listedPurchase.allowedActions).toEqual({
      view: { allowed: true, reasonCode: null },
      renew: { allowed: true, reasonCode: null },
    });
    expect(listedPurchase.allowedActions).not.toHaveProperty('requestCancel');
    expect(listedPurchase).not.toHaveProperty('snapshot');
  });

  test('detail returns caller-owned purchase only; another account gets the same 404 as missing', async () => {
    const own = await request(app).get(`/api/v1/me/services/${purchaseId}`)
      .set('Authorization', `Bearer ${member.token}`);
    expect(own.status).toBe(200);
    expect(own.body.data.purchase).toMatchObject({ id: purchaseId, serviceName: 'Coaching', payment: null, invoice: null });
    expect(own.body.data.purchase.allowedActions).toEqual({
      view: { allowed: true, reasonCode: null },
      renew: { allowed: true, reasonCode: null },
    });
    expect(own.body.data.purchase.allowedActions).not.toHaveProperty('requestCancel');

    const other = await request(app).get(`/api/v1/me/services/${purchaseId}`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(other.status).toBe(404);
    expect(other.body.code).toBe('service_purchase_not_found');
  });

  test('renew is disallowed with a reason on purchases that are not active', async () => {
    await h.tenant1.models.ServicePurchase.update({ status: 'PENDING' }, { where: { id: purchaseId } });
    const response = await request(app).get(`/api/v1/me/services/${purchaseId}`)
      .set('Authorization', `Bearer ${member.token}`);
    expect(response.status).toBe(200);
    expect(response.body.data.purchase.allowedActions).toEqual({
      view: { allowed: true, reasonCode: null },
      renew: { allowed: false, reasonCode: 'service_purchase_not_renewable' },
    });
    await h.tenant1.models.ServicePurchase.update({ status: 'ACTIVE' }, { where: { id: purchaseId } });
  });

  test('renews a private active purchase as a separate quote-bound purchase and preserves the prior term', async () => {
    const quoteResponse = await request(app).post(`/api/v1/me/services/${purchaseId}/renew-quote`)
      .set('Authorization', `Bearer ${member.token}`)
      .send({ optionId });
    expect(quoteResponse.status).toBe(200);
    expect(quoteResponse.body.data).toMatchObject({ purchaseId, option: { id: optionId }, total: '80.00' });

    const body = { quoteId: quoteResponse.body.data.quoteId, idempotencyKey: `renew-${purchaseId}` };
    const renewed = await request(app).post(`/api/v1/me/services/${purchaseId}/renew`)
      .set('Authorization', `Bearer ${member.token}`).send(body);
    expect(renewed.status).toBe(201);
    expect(renewed.body.data).toMatchObject({
      quoteId: body.quoteId,
      purchase: { userId: member.user.id, serviceId, optionId, status: 'PENDING', periodStart: daysFromToday(31), remainingSessions: 4 },
      payment: null, invoice: null, paymentRequired: true,
    });
    expect(renewed.body.data.purchase.id).not.toBe(purchaseId);
    expect(await h.tenant1.models.ServicePurchase.findByPk(purchaseId).then((row) => row.status)).toBe('ACTIVE');

    const retry = await request(app).post(`/api/v1/me/services/${purchaseId}/renew`)
      .set('Authorization', `Bearer ${member.token}`).send(body);
    expect(retry.status).toBe(201);
    expect(retry.body.data).toMatchObject({ quoteId: body.quoteId, purchase: { id: renewed.body.data.purchase.id } });

    const renewedPurchase = await h.tenant1.models.ServicePurchase.findByPk(renewed.body.data.purchase.id);
    const payment = await h.tenant1.models.Payment.create({
      userId: member.user.id, paymentFor: 'SERVICE', referenceEntityId: renewedPurchase.id,
      method: 'CASH', amount: '80.00', status: 'PENDING', branchId,
    });
    const invoice = await h.tenant1.models.Invoice.create({
      userId: member.user.id, invoiceNo: `SVC-${uuid()}`, invoiceType: 'SERVICE',
      referenceEntityId: renewedPurchase.id, subtotal: '80.00', totalAmount: '80.00',
      status: 'ISSUED', branchId,
    });
    await renewedPurchase.update({ paymentId: payment.id, invoiceId: invoice.id });
    const retryAfterPayment = await request(app).post(`/api/v1/me/services/${purchaseId}/renew`)
      .set('Authorization', `Bearer ${member.token}`).send(body);
    expect(retryAfterPayment.status).toBe(201);
    expect(retryAfterPayment.body.data).toMatchObject({
      quoteId: body.quoteId,
      payment: { id: payment.id, status: 'PENDING', amount: '80.00', currency: 'PKR' },
      invoice: { id: invoice.id, invoiceType: 'SERVICE', status: 'ISSUED', totalAmount: '80.00' },
    });
    expect(retryAfterPayment.body.data.payment).not.toHaveProperty('proofUrl');
    expect(retryAfterPayment.body.data.payment).not.toHaveProperty('createdBy');

    const other = await request(app).post(`/api/v1/me/services/${purchaseId}/renew-quote`)
      .set('Authorization', `Bearer ${owner.token}`).send({ optionId });
    expect(other.status).toBe(404);
    expect(other.body.code).toBe('service_purchase_not_found');
  });
});
