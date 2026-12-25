const { setupTestDatabases, teardownTestDatabases, setupPersonas, asPersona } = require('../harness');
const { stopTestServer } = require('../harness/test-server');

describe('RBAC plan and expense approval cycles', () => {
  let db;
  let people;
  let branchId;
  let businessId;

  beforeAll(async () => {
    db = await setupTestDatabases();
    people = await setupPersonas(db);
    const branch = await db.tenant1.models.Branch.findOne();
    branchId = branch.id;
    businessId = branch.businessId;
    await require('../../src/services/expense-category.service').ensureDefaultCategories(db.tenant1);
  });

  afterAll(async () => {
    await stopTestServer();
    await teardownTestDatabases();
  });

  const submit = (route, body) => asPersona('manager').post(route, body);
  const decide = (id, action, body = {}) => asPersona('owner').post(`/approvals/${id}/${action}`, body);
  const rejectWithoutMutation = async (response, check) => {
    expect(response.status).toBe(202);
    expect(response.body.data).toEqual(expect.objectContaining({
      status: 'PENDING', requestId: expect.any(String), summary: expect.any(String),
    }));
    await check();
    const deniedApprover = await asPersona('frontDesk').post(`/approvals/${response.body.data.requestId}/approve`, {});
    expect(deniedApprover.status).toBe(403);
    const rejected = await decide(response.body.data.requestId, 'reject', { reason: 'Not approved for this test' });
    expect(rejected.status).toBe(200);
    await check();
  };

  const newPlan = (name) => db.tenant1.models.MembershipPlan.create({
    businessId, branchId, name, price: 2600, durationType: 'MONTHLY', durationValue: 1, status: 'ACTIVE',
  });

  const newExpense = async (title) => {
    const category = await db.tenant1.models.ExpenseCategory.findOne({ where: { isSystem: true } });
    return db.tenant1.models.Expense.create({
      branchId, categoryId: category.id, title, amount: 450, expenseDate: '2026-12-24',
      paymentMethod: 'cash', status: 'approved', createdBy: people.owner.user.id,
    });
  };

  test('plan create is pending until approval; rejected create creates no plan', async () => {
    const name = 'Approval cycle create plan';
    const before = await db.tenant1.models.MembershipPlan.count();
    const requested = await submit('/membership-plans', {
      branchId, name, durationType: 'MONTHLY', durationValue: 1, price: 3100,
    });
    await rejectWithoutMutation(requested, async () => {
      expect(await db.tenant1.models.MembershipPlan.count()).toBe(before);
    });

    const approvedRequest = await submit('/membership-plans', {
      branchId, name: `${name} approved`, durationType: 'MONTHLY', durationValue: 1, price: 3100,
    });
    expect(approvedRequest.status).toBe(202);
    const approval = await decide(approvedRequest.body.data.requestId, 'approve');
    expect(approval.status).toBe(200);
    expect(await db.tenant1.models.MembershipPlan.findOne({ where: { name: `${name} approved` } })).not.toBeNull();
  });

  test('plan edit changes nothing while pending and is applied by approver', async () => {
    const plan = await newPlan('Approval cycle edit plan');
    const requested = await asPersona('manager').patch(`/membership-plans/${plan.id}`, { description: 'Approved description' });
    expect(requested.status).toBe(202);
    expect((await plan.reload()).description).not.toBe('Approved description');
    const deniedApprover = await asPersona('frontDesk').post(`/approvals/${requested.body.data.requestId}/approve`, {});
    expect(deniedApprover.status).toBe(403);
    expect((await plan.reload()).description).not.toBe('Approved description');
    expect((await decide(requested.body.data.requestId, 'approve')).status).toBe(200);
    expect((await plan.reload()).description).toBe('Approved description');
  });

  test('rejected plan archive leaves the active plan unchanged', async () => {
    const plan = await newPlan('Approval cycle reject archive');
    const requested = await asPersona('manager').delete(`/membership-plans/${plan.id}`);
    await rejectWithoutMutation(requested, async () => {
      expect((await plan.reload()).status).toBe('ACTIVE');
    });
  });

  test('approved plan archive changes the plan to inactive', async () => {
    const plan = await newPlan('Approval cycle archive');
    const requested = await asPersona('manager').delete(`/membership-plans/${plan.id}`);
    expect(requested.status).toBe(202);
    expect((await plan.reload()).status).toBe('ACTIVE');
    expect((await decide(requested.body.data.requestId, 'approve')).status).toBe(200);
    expect((await plan.reload()).status).toBe('INACTIVE');
  });

  test('expense update changes nothing when rejected and is applied on approval', async () => {
    const expense = await newExpense('Approval cycle expense update');
    const rejected = await asPersona('manager').patch(`/host/branches/${branchId}/expenses/${expense.id}`, { title: 'Rejected expense title' });
    await rejectWithoutMutation(rejected, async () => expect((await expense.reload()).title).toBe('Approval cycle expense update'));

    const requested = await asPersona('manager').patch(`/host/branches/${branchId}/expenses/${expense.id}`, { title: 'Approved expense title' });
    expect(requested.status).toBe(202);
    expect((await expense.reload()).title).toBe('Approval cycle expense update');
    expect((await decide(requested.body.data.requestId, 'approve')).status).toBe(200);
    expect((await expense.reload()).title).toBe('Approved expense title');
  });

  test('expense delete is pending until approved, then removes the row', async () => {
    const expense = await newExpense('Approval cycle expense delete');
    const requested = await asPersona('manager').delete(`/host/branches/${branchId}/expenses/${expense.id}`);
    expect(requested.status).toBe(202);
    expect(await db.tenant1.models.Expense.findByPk(expense.id)).not.toBeNull();
    const deniedApprover = await asPersona('frontDesk').post(`/approvals/${requested.body.data.requestId}/approve`, {});
    expect(deniedApprover.status).toBe(403);
    expect(await db.tenant1.models.Expense.findByPk(expense.id)).not.toBeNull();
    expect((await decide(requested.body.data.requestId, 'approve')).status).toBe(200);
    expect(await db.tenant1.models.Expense.findByPk(expense.id)).toBeNull();
  });
});
