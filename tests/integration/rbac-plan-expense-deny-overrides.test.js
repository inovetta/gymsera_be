const { setupTestDatabases, teardownTestDatabases, setupPersonas, factories } = require('../harness');
const { startTestServer, stopTestServer } = require('../harness/test-server');
const request = require('supertest');
const { signToken } = require('../../src/utils/jwt.utils');
const accessService = require('../../src/services/access.service');

describe('RBAC custom DENY overrides on plan and expense writes', () => {
  let db;
  let people;
  let branchA;
  let branchB;
  let businessId;
  let orgAdmin;
  let multiBranchManager;
  let app;

  beforeAll(async () => {
    db = await setupTestDatabases();
    people = await setupPersonas(db);
    app = await startTestServer();
    branchA = await db.tenant1.models.Branch.findOne();
    businessId = branchA.businessId;
    branchB = await factories.createBranch(db.tenant1, businessId, { name: 'DENY matrix branch B' });

    const orgUser = await factories.createUser({ role: 'BRANCH_MANAGER', email: 'rbac-deny-org-admin@test.invalid', fullName: 'DENY Org Admin' });
    const orgAssignment = await factories.createRoleAssignment(db.tenant1, {
      userId: orgUser.id, roleKey: 'ORGANIZATION_ADMIN', scopeType: 'ORGANIZATION', scopeId: businessId,
      organizationId: people.owner.organizationId,
    });
    await db.tenant1.models.AssignmentOverride.bulkCreate([
      { assignmentId: orgAssignment.id, permissionKey: 'plans.create', effect: 'DENY', createdBy: people.owner.user.id },
      { assignmentId: orgAssignment.id, permissionKey: 'plans.update', effect: 'DENY', createdBy: people.owner.user.id },
      { assignmentId: orgAssignment.id, permissionKey: 'plans.archive', effect: 'DENY', createdBy: people.owner.user.id },
      { assignmentId: orgAssignment.id, permissionKey: 'expenses.delete', effect: 'DENY', createdBy: people.owner.user.id },
    ]);
    orgAdmin = {
      user: orgUser,
      token: signToken({ sub: orgUser.id, id: orgUser.id, email: orgUser.email, role: 'BRANCH_MANAGER', isVerified: true, organizationId: people.owner.organizationId }),
    };

    const managerUser = await factories.createUser({ role: 'BRANCH_MANAGER', email: 'rbac-deny-manager@test.invalid', fullName: 'DENY Manager' });
    const managerAssignment = await factories.createRoleAssignment(db.tenant1, {
      userId: managerUser.id, roleKey: 'BRANCH_MANAGER', scopeType: 'BRANCH', scopeId: branchA.id,
      branchIds: [branchA.id, branchB.id], organizationId: people.owner.organizationId,
    });
    await db.tenant1.models.AssignmentOverride.bulkCreate([
      { assignmentId: managerAssignment.id, branchId: branchA.id, permissionKey: 'plans.create', effect: 'DENY', createdBy: people.owner.user.id },
      { assignmentId: managerAssignment.id, branchId: branchA.id, permissionKey: 'expenses.delete', effect: 'DENY', createdBy: people.owner.user.id },
    ]);
    multiBranchManager = {
      user: managerUser,
      token: signToken({ sub: managerUser.id, id: managerUser.id, email: managerUser.email, role: 'BRANCH_MANAGER', isVerified: true, organizationId: people.owner.organizationId, branchId: branchA.id }),
    };
  });

  afterAll(async () => {
    await stopTestServer();
    await teardownTestDatabases();
  });

  const call = (persona, method, route, body) => request(app)
    [method](route)
    .set('Authorization', `Bearer ${persona.token}`)
    .set('X-Organization-Id', people.owner.organizationId)
    .send(body);

  test('base-key DENY removes both request and direct tiers for plan create and expense delete', async () => {
    const grants = await accessService.resolve(db.tenant1, people.owner.organizationId, orgAdmin.user.id, branchA.id);
    for (const key of ['plans.create', 'plans.update', 'plans.archive', 'expenses.delete']) {
      expect(grants.tierFor(key)).toBe('OFF');
      expect(grants.has(`${key}.direct`)).toBe(false);
    }

    const create = await call(orgAdmin, 'post', '/api/v1/membership-plans', {
      branchId: branchA.id, name: 'DENY base plan create', durationType: 'MONTHLY', durationValue: 1, price: 2000,
    });
    expect(create.status).toBe(403);

    const plan = await db.tenant1.models.MembershipPlan.create({
      businessId, branchId: branchA.id, name: 'DENY base plan write', price: 2000,
      durationType: 'MONTHLY', durationValue: 1, status: 'ACTIVE',
    });
    const update = await call(orgAdmin, 'patch', `/api/v1/membership-plans/${plan.id}`, { description: 'Denied edit' });
    expect(update.status).toBe(403);
    const archive = await call(orgAdmin, 'delete', `/api/v1/membership-plans/${plan.id}`);
    expect(archive.status).toBe(403);
    expect((await plan.reload()).status).toBe('ACTIVE');

    await require('../../src/services/expense-category.service').ensureDefaultCategories(db.tenant1);
    const category = await db.tenant1.models.ExpenseCategory.findOne({ where: { isSystem: true } });
    const expense = await db.tenant1.models.Expense.create({
      branchId: branchA.id, categoryId: category.id, title: 'DENY base expense delete', amount: 300,
      expenseDate: '2026-12-24', paymentMethod: 'cash', status: 'approved', createdBy: people.owner.user.id,
    });
    const remove = await call(orgAdmin, 'delete', `/api/v1/host/branches/${branchA.id}/expenses/${expense.id}`);
    expect(remove.status).toBe(403);
    expect(await db.tenant1.models.Expense.findByPk(expense.id)).not.toBeNull();
  });

  test('branch-specific DENY blocks plan and expense requests only at that branch', async () => {
    const deniedPlan = await call(multiBranchManager, 'post', '/api/v1/membership-plans', {
      branchId: branchA.id, name: 'DENY branch A plan', durationType: 'MONTHLY', durationValue: 1, price: 2000,
    });
    expect(deniedPlan.status).toBe(403);
    const allowedPlan = await call(multiBranchManager, 'post', '/api/v1/membership-plans', {
      branchId: branchB.id, name: 'DENY branch B plan', durationType: 'MONTHLY', durationValue: 1, price: 2000,
    });
    expect(allowedPlan.status).toBe(202);

    await require('../../src/services/expense-category.service').ensureDefaultCategories(db.tenant1);
    const category = await db.tenant1.models.ExpenseCategory.findOne({ where: { isSystem: true } });
    const expenseA = await db.tenant1.models.Expense.create({
      branchId: branchA.id, categoryId: category.id, title: 'DENY branch A expense', amount: 300,
      expenseDate: '2026-12-24', paymentMethod: 'cash', status: 'approved', createdBy: people.owner.user.id,
    });
    const expenseB = await db.tenant1.models.Expense.create({
      branchId: branchB.id, categoryId: category.id, title: 'DENY branch B expense', amount: 300,
      expenseDate: '2026-12-24', paymentMethod: 'cash', status: 'approved', createdBy: people.owner.user.id,
    });
    const deniedUpdate = await call(multiBranchManager, 'patch', `/api/v1/host/branches/${branchA.id}/expenses/${expenseA.id}`, { title: 'Denied at A' });
    expect(deniedUpdate.status).toBe(403);
    const allowedUpdate = await call(multiBranchManager, 'patch', `/api/v1/host/branches/${branchB.id}/expenses/${expenseB.id}`, { title: 'Requested at B' });
    expect(allowedUpdate.status).toBe(202);
    expect((await expenseB.reload()).title).toBe('DENY branch B expense');
  });
});
