const { setupTestDatabases, teardownTestDatabases } = require('../harness');
const { setupPersonas, asPersona } = require('../harness/personas');
const { stopTestServer } = require('../harness/test-server');

describe('subscription preview branch permission', () => {
  let db;
  let branchId;
  let planId;

  beforeAll(async () => {
    db = await setupTestDatabases();
    await setupPersonas(db);
    const branch = await db.tenant1.models.Branch.findOne();
    branchId = branch.id;
    const plan = await db.tenant1.models.MembershipPlan.create({
      businessId: branch.businessId,
      branchId,
      name: 'Preview permission plan',
      price: 2500,
      durationType: 'MONTHLY',
      durationValue: 1,
      status: 'ACTIVE',
    });
    planId = plan.id;
  });

  afterAll(async () => {
    await stopTestServer();
    await teardownTestDatabases();
  });

  test('Trainer cannot preview enrollment without members.create at the target branch', async () => {
    const response = await asPersona('trainer').post('/subscriptions/preview', { planId, branchId });
    expect(response.status).toBe(403);
    expect(response.body.message).toMatch(/permission/i);
  });

  test('Front Desk can preview enrollment with request-tier members.create', async () => {
    const response = await asPersona('frontDesk').post('/subscriptions/preview', { planId, branchId });
    expect(response.status).toBe(200);
  });
});
