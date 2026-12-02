/** NEW-358 verification — recurring expense fields already work on host CRUD and action command paths. */
const request = require('supertest');
const { setupTestDatabases, teardownTestDatabases, setupPersonas } = require('../harness');
const { startTestServer, stopTestServer } = require('../harness/test-server');
const { buildTwoBranchTeam } = require('../harness/two-branch-team');

let app;
let dbHarness;
let personas;
let team;
let category;

const asOwner = (call) => call
  .set('Authorization', `Bearer ${team.ownerToken}`)
  .set('X-Organization-Id', team.organizationId)
  .set('Accept', 'application/json');

beforeAll(async () => {
  dbHarness = await setupTestDatabases();
  personas = await setupPersonas(dbHarness);
  team = await buildTwoBranchTeam(dbHarness, personas);
  app = await startTestServer();
  category = await dbHarness.tenant1.models.ExpenseCategory.create({
    name: 'NEW-358 Utilities', isSystem: false,
  });
});

afterAll(async () => {
  await stopTestServer();
  await teardownTestDatabases();
});

test('host create and update accept and persist the three recurring fields', async () => {
  const created = await asOwner(request(app).post(`/api/v1/host/branches/${team.branchA.id}/expenses`)).send({
    categoryId: category.id,
    title: 'Monthly cleaning',
    amount: 9000,
    expenseDate: '2026-12-02',
    isRecurring: true,
    recurrenceFrequency: 'monthly',
    recurrenceEndDate: '2027-06-02',
  });
  expect(created.status).toBe(201);
  expect(created.body.data).toMatchObject({
    isRecurring: true,
    recurrenceFrequency: 'monthly',
    recurrenceEndDate: '2027-06-02',
  });

  const id = created.body.data.id;
  const updated = await asOwner(request(app).patch(`/api/v1/host/branches/${team.branchA.id}/expenses/${id}`)).send({
    isRecurring: true,
    recurrenceFrequency: 'yearly',
    recurrenceEndDate: '2028-12-02',
  });
  expect(updated.status).toBe(200);
  const stored = await dbHarness.tenant1.models.Expense.findByPk(id);
  expect(stored).toMatchObject({
    isRecurring: true,
    recurrenceFrequency: 'yearly',
    recurrenceEndDate: '2028-12-02',
  });
  expect(stored.toJSON()).not.toHaveProperty('installmentCounter');
  expect(stored.toJSON()).not.toHaveProperty('instalmentCounter');
});

test('CMS/action command accepts and persists recurring fields without an instalment counter', async () => {
  const res = await asOwner(request(app).post('/api/v1/actions/expenses.create')).send({
    branchId: team.branchA.id,
    payload: {
      categoryId: category.id,
      title: 'Annual maintenance',
      amount: 12000,
      expenseDate: '2026-12-02',
      isRecurring: true,
      recurrenceFrequency: 'yearly',
      recurrenceEndDate: '2028-12-02',
    },
  });
  expect(res.status).toBe(200);
  expect(res.body.data.status).toBe('EXECUTED');
  const stored = await dbHarness.tenant1.models.Expense.findByPk(res.body.data.result.id);
  expect(stored).toMatchObject({
    isRecurring: true,
    recurrenceFrequency: 'yearly',
    recurrenceEndDate: '2028-12-02',
  });
  expect(stored.toJSON()).not.toHaveProperty('installmentCounter');
  expect(stored.toJSON()).not.toHaveProperty('instalmentCounter');
});
