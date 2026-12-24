const { setupTestDatabases, teardownTestDatabases } = require('../harness');
const { setupPersonas, asPersona } = require('../harness/personas');
const { personaManager } = require('../harness/personas');
const { createUser, createRoleAssignment, createBranch } = require('../harness/factories');
const { signToken } = require('../../src/utils/jwt.utils');
const { stopTestServer } = require('../harness/test-server');

describe('RBAC plan write routes', () => {
  let dbHarness;
  let context;
  let branchId;
  let businessId;
  let planId;

  beforeAll(async () => {
    dbHarness = await setupTestDatabases();
    context = await setupPersonas(dbHarness);
    const branch = await dbHarness.tenant1.models.Branch.findOne();
    branchId = branch.id;
    businessId = branch.businessId;
    const plan = await dbHarness.tenant1.models.MembershipPlan.create({
      businessId,
      branchId,
      name: 'RBAC existing plan',
      price: 2500,
      durationType: 'MONTHLY',
      durationValue: 1,
      status: 'ACTIVE',
    });
    planId = plan.id;

    for (const [personaName, roleKey] of [['branchAdmin', 'BR_ADMIN'], ['support', 'SUPPORT']]) {
      const user = await createUser({ role: 'BRANCH_MANAGER', email: `${personaName}@rbac.test`, fullName: personaName });
      await createRoleAssignment(dbHarness.tenant1, {
        userId: user.id, roleKey, scopeType: 'BRANCH', scopeId: branchId, branchIds: [branchId],
        organizationId: context.manager.organizationId,
      });
      personaManager.personas[personaName] = {
        user, organizationId: context.manager.organizationId,
        token: signToken({ sub: user.id, id: user.id, email: user.email, role: 'BRANCH_MANAGER', isVerified: true, organizationId: context.manager.organizationId, branchId }),
      };
    }
  });

  afterAll(async () => {
    await stopTestServer();
    await teardownTestDatabases();
  });

  test('Branch Manager plan creation creates an approval request, not a plan', async () => {
    const before = await dbHarness.tenant1.models.MembershipPlan.count();
    const response = await asPersona('manager').post('/membership-plans', {
      branchId,
      name: 'Requested plan',
      durationType: 'MONTHLY',
      durationValue: 1,
      price: 1800,
    });

    expect(response.status).toBe(202);
    expect(response.body.data.status).toBe('PENDING');
    expect(await dbHarness.tenant1.models.MembershipPlan.count()).toBe(before);
  });

  test.each(['branchAdmin', 'frontDesk', 'trainer', 'support', 'cleaner'])(
    '%s cannot create a plan without a plans.create grant',
    async (persona) => {
      const response = await asPersona(persona).post('/membership-plans', {
        branchId,
        name: `Forbidden plan ${persona}`,
        durationType: 'MONTHLY',
        durationValue: 1,
        price: 1800,
      });
      expect(response.status).toBe(403);
    }
  );

  test('Org Admin plan creation stays direct', async () => {
    const response = await asPersona('orgAdmin').post('/membership-plans', {
      branchId, name: 'Admin direct plan', durationType: 'MONTHLY', durationValue: 1, price: 1800,
    });
    expect(response.status).toBe(201);
    expect(response.body.data.plan.name).toBe('Admin direct plan');
  });

  test('Branch Manager cannot directly change the plan price', async () => {
    const response = await asPersona('manager').patch(`/membership-plans/${planId}`, { price: 1 });
    expect(response.status).toBe(403);
    const plan = await dbHarness.tenant1.models.MembershipPlan.findByPk(planId);
    expect(Number(plan.price)).toBe(2500);
  });

  test.each([
    ['update', () => asPersona('manager').patch(`/membership-plans/${planId}`, { description: 'requested edit' })],
    ['status', () => asPersona('manager').post(`/membership-plans/${planId}/status`, {})],
    ['public', () => asPersona('manager').post(`/membership-plans/${planId}/public`, {})],
    ['featured', () => asPersona('manager').post(`/membership-plans/${planId}/featured`, {})],
    ['archive', () => asPersona('manager').delete(`/membership-plans/${planId}`)],
  ])('Branch Manager %s write creates a request', async (_label, request) => {
    const response = await request();
    expect(response.status).toBe(202);
    expect(response.body.data.status).toBe('PENDING');
  });

  test('Owner plan edit remains direct', async () => {
    const response = await asPersona('owner').patch(`/membership-plans/${planId}`, { description: 'owner edit' });
    expect(response.status).toBe(200);
    expect(response.body.data.plan.id).toBe(planId);
    expect((await dbHarness.tenant1.models.MembershipPlan.findByPk(planId)).description).toBe('owner edit');
  });

  test('Branch Manager cannot manage pricing options on a plan in another branch', async () => {
    const otherBranch = await createBranch(dbHarness.tenant1, businessId, { name: 'Other pricing branch' });
    const otherPlan = await dbHarness.tenant1.models.MembershipPlan.create({
      businessId, branchId: otherBranch.id, name: 'Other branch plan', price: 2500,
      durationType: 'MONTHLY', durationValue: 1, status: 'ACTIVE',
    });
    const response = await asPersona('manager').post(`/membership-plans/host/${otherPlan.id}/pricing-options`, {
      label: 'Other branch option', durationUnit: 'MONTH', durationValue: 1, membershipType: 'INDIVIDUAL', price: 2500, currency: 'PKR',
    });
    expect(response.status).toBe(403);
  });

  test('Front Desk cannot create an expense category without expenses.category.manage', async () => {
    const response = await asPersona('frontDesk').post('/host/expense-categories', { name: `Unauthorized category ${Date.now()}` });
    expect(response.status).toBe(403);
  });

  test('Branch Manager can create an expense category with expenses.category.manage', async () => {
    const response = await asPersona('manager').post('/host/expense-categories', { name: `Authorized category ${Date.now()}` });
    expect(response.status).toBe(201);
  });
});
