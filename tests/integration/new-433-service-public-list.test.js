const request = require('supertest');
const { v4: uuid } = require('uuid');
const { setupTestDatabases, teardownTestDatabases, setupPersonas, factories } = require('../harness');
const { startTestServer, stopTestServer } = require('../harness/test-server');

describe('NEW-436 guest service catalog', () => {
  let h;
  let app;
  let branch;
  let business;
  let publicServiceId;
  let member;

  beforeAll(async () => {
    h = await setupTestDatabases();
    const personas = await setupPersonas(h);
    ({ member } = personas);
    const { GymListing } = require('../../src/models/platform');
    business = await GymListing.findOne({ where: { organizationId: personas.owner.organizationId, status: 'ACTIVE' } });
    branch = await h.tenant1.models.Branch.findOne({ where: { businessId: business.id, status: 'ACTIVE' } });
    await factories.makeBranchLive(h.tenant1, branch);
    const { AdditionalService, AdditionalServiceOption } = h.tenant1.models;
    const publicService = await AdditionalService.create({
      id: uuid(), branchId: branch.id, name: 'Public coaching', description: 'Published offer',
      serviceType: 'PACKAGE', visibility: 'PUBLIC', status: 'ACTIVE',
    });
    publicServiceId = publicService.id;
    await AdditionalServiceOption.create({
      id: uuid(), serviceId: publicService.id, label: 'Three sessions', price: 75, currency: 'PKR',
      sessionCount: 3, status: 'ACTIVE',
    });
    await AdditionalService.create({
      id: uuid(), branchId: branch.id, name: 'Private coaching', serviceType: 'PACKAGE', visibility: 'PRIVATE', status: 'ACTIVE',
    });
    await AdditionalService.create({
      id: uuid(), branchId: branch.id, name: 'Draft coaching', serviceType: 'PACKAGE', visibility: 'PUBLIC', status: 'DRAFT',
    });
    await AdditionalService.create({
      id: uuid(), branchId: branch.id, name: 'Inactive coaching', serviceType: 'PACKAGE', visibility: 'PUBLIC', status: 'INACTIVE',
    });
    app = await startTestServer();
  });

  afterAll(async () => {
    await stopTestServer();
    await teardownTestDatabases();
  });

  test('guests receive only active public offers and a public pricing projection', async () => {
    const response = await request(app).get(`/api/v1/services?branchId=${branch.id}`);

    expect(response.status).toBe(200);
    expect(response.body.data.services.map((service) => service.id)).toEqual([publicServiceId]);
    const offer = response.body.data.services[0];
    expect(offer).toMatchObject({ name: 'Public coaching' });
    expect(offer).not.toHaveProperty('status');
    expect(offer).not.toHaveProperty('visibility');
    expect(Object.keys(offer).sort()).toEqual(['branchId', 'description', 'id', 'name', 'pricingOptions', 'serviceType'].sort());
    expect(offer.pricingOptions[0]).toMatchObject({ label: 'Three sessions', price: '75.00', sessionCount: 3 });
    expect(Object.keys(offer.pricingOptions[0]).sort()).toEqual([
      'currency', 'durationLabel', 'durationType', 'durationValue', 'effectiveMonthly', 'id', 'label', 'price', 'sessionCount',
    ].sort());
    expect(offer.pricingOptions[0]).not.toHaveProperty('effectiveFrom');
    expect(offer.pricingOptions[0]).not.toHaveProperty('status');
    expect(JSON.stringify(response.body)).not.toMatch(/email|phone|userId|memberId|trainerId|trainerName|purchaseCount|inUse/i);
  });

  test('logged-in members receive the same public catalogue as guests', async () => {
    const guest = await request(app).get(`/api/v1/services?branchId=${branch.id}`);
    const loggedIn = await request(app).get(`/api/v1/services?branchId=${branch.id}`)
      .set('Authorization', `Bearer ${member.token}`);

    expect(loggedIn.status).toBe(200);
    expect(loggedIn.body.data).toEqual(guest.body.data);
  });

  test('a guest request without branchId keeps the existing validation error', async () => {
    const response = await request(app).get('/api/v1/services');
    expect(response.status).toBe(422);
    expect(response.body).toMatchObject({ code: 'branch_required' });
  });

  test('a guest cannot read an inactive branch catalogue', async () => {
    await branch.update({ status: 'INACTIVE' });
    try {
      const response = await request(app).get(`/api/v1/services?branchId=${branch.id}`);
      expect(response.status).toBe(404);
      expect(response.body).toMatchObject({ code: 'branch_not_available' });
    } finally {
      await branch.update({ status: 'ACTIVE' });
    }
  });

  test('the gym browsing endpoints respond to guests without a bearer token', async () => {
    const paths = [
      '/api/v1/discovery/businesses',
      `/api/v1/discovery/businesses/${business.id}`,
      `/api/v1/discovery/businesses/${business.id}/branches`,
      '/api/v1/discovery/branches',
      `/api/v1/discovery/branches/${branch.id}`,
      `/api/v1/membership-plans?businessId=${business.id}&branchId=${branch.id}`,
      `/api/v1/discovery/businesses/${business.id}/reviews`,
      `/api/v1/discovery/branches/${branch.id}/reviews/summary`,
      `/api/v1/discovery/branches/${branch.id}/reviews`,
      `/api/v1/services?branchId=${branch.id}`,
    ];
    const responses = await Promise.all(paths.map((path) => request(app).get(path)));
    expect(responses.map((response) => response.status)).toEqual(paths.map(() => 200));
  });

  test('every quote, purchase, member, and staff service route remains login-only', async () => {
    const serviceId = uuid();
    const optionId = uuid();
    const purchaseId = uuid();
    const privateRoutes = [
      ['post', '/api/v1/services/quote'],
      ['post', `/api/v1/services/${serviceId}/purchases`],
      ['get', '/api/v1/me/services'],
      ['get', `/api/v1/me/services/${purchaseId}`],
      ['post', `/api/v1/me/services/${purchaseId}/renew-quote`],
      ['post', `/api/v1/me/services/${purchaseId}/renew`],
      ['get', `/api/v1/host/services?branchId=${branch.id}`],
      ['post', '/api/v1/host/services'],
      ['post', '/api/v1/host/services/purchases'],
      ['get', `/api/v1/host/services/purchases?branchId=${branch.id}`],
      ['get', `/api/v1/host/services/purchases/${purchaseId}`],
      ['post', `/api/v1/host/services/purchases/${purchaseId}/cancel`],
      ['get', `/api/v1/host/services/${serviceId}`],
      ['get', `/api/v1/host/services/${serviceId}/pricing-preview?optionId=${optionId}`],
      ['patch', `/api/v1/host/services/${serviceId}`],
      ['post', `/api/v1/host/services/${serviceId}/options`],
      ['patch', `/api/v1/host/services/${serviceId}/options/${optionId}`],
      ['post', `/api/v1/host/services/${serviceId}/options/${optionId}/deactivate`],
      ['post', `/api/v1/host/services/${serviceId}/options/${optionId}/duplicate`],
      ['post', `/api/v1/host/services/purchases/${purchaseId}/sessions/use`],
      ['post', `/api/v1/host/services/purchases/${purchaseId}/sessions/restore`],
      ['get', `/api/v1/host/reports/services?branchId=${branch.id}`],
    ];
    const responses = await Promise.all(privateRoutes.map(([method, path]) => request(app)[method](path).send({})));
    expect(responses.map((response) => response.status)).toEqual(privateRoutes.map(() => 401));
  });
});
