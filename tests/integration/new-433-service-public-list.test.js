const request = require('supertest');
const { v4: uuid } = require('uuid');
const { setupTestDatabases, teardownTestDatabases, setupPersonas } = require('../harness');
const { startTestServer, stopTestServer } = require('../harness/test-server');

describe('NEW-433 public service catalog', () => {
  let h;
  let app;
  let branch;
  let publicServiceId;
  let member;

  beforeAll(async () => {
    h = await setupTestDatabases();
    ({ member } = await setupPersonas(h));
    branch = await h.tenant1.models.Branch.findOne({ where: { status: 'ACTIVE' } });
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
    app = await startTestServer();
  });

  afterAll(async () => {
    await stopTestServer();
    await teardownTestDatabases();
  });

  test('logged-in members receive only active public offers and public pricing fields', async () => {
    const response = await request(app).get(`/api/v1/services?branchId=${branch.id}`)
      .set('Authorization', `Bearer ${member.token}`);

    expect(response.status).toBe(200);
    expect(response.body.data.services.map((service) => service.id)).toEqual([publicServiceId]);
    const offer = response.body.data.services[0];
    expect(offer).toMatchObject({ name: 'Public coaching' });
    expect(offer).not.toHaveProperty('status');
    expect(offer).not.toHaveProperty('visibility');
    expect(offer.pricingOptions[0]).toMatchObject({ label: 'Three sessions', price: '75.00', sessionCount: 3 });
    expect(offer.pricingOptions[0]).not.toHaveProperty('effectiveFrom');
    expect(offer.pricingOptions[0]).not.toHaveProperty('status');
    expect(JSON.stringify(response.body)).not.toMatch(/email|phone|userId|memberId/i);
  });

  test('requests without a token receive 401', async () => {
    const response = await request(app).get(`/api/v1/services?branchId=${branch.id}`);
    expect(response.status).toBe(401);
  });

  test('an authenticated request with a missing branch selector fails before tenant resolution', async () => {
    const response = await request(app).get('/api/v1/services')
      .set('Authorization', `Bearer ${member.token}`);
    expect(response.status).toBe(422);
    expect(response.body).toMatchObject({ code: 'branch_required' });
  });
});
