const { setupTestDatabases, teardownTestDatabases } = require('../harness');
const { setupPersonas, asPersona } = require('../harness/personas');
const { createUser, createBranch } = require('../harness/factories');
const { stopTestServer } = require('../harness/test-server');
const { daysFromToday } = require('../harness/dates');

describe('account statement branch permissions', () => {
  let db;
  let branchA;
  let branchB;
  let target;

  beforeAll(async () => {
    db = await setupTestDatabases();
    await setupPersonas(db);
    branchA = await db.tenant1.models.Branch.findOne();
    branchB = await createBranch(db.tenant1, branchA.businessId, { name: 'Statement branch B' });
    const planA = await db.tenant1.models.MembershipPlan.create({
      businessId: branchA.businessId, branchId: branchA.id, name: 'Statement A', price: 2000,
      durationType: 'MONTHLY', durationValue: 1, status: 'ACTIVE',
    });
    const planB = await db.tenant1.models.MembershipPlan.create({
      businessId: branchB.businessId, branchId: branchB.id, name: 'Statement B', price: 3000,
      durationType: 'MONTHLY', durationValue: 1, status: 'ACTIVE',
    });
    target = await createUser({ email: 'rbac-statement-target@test.invalid', fullName: 'Statement target' });
    const subA = await db.tenant1.models.MemberSubscription.create({
      userId: target.id, membershipPlanId: planA.id, branchId: branchA.id, status: 'ACTIVE',
      startDate: daysFromToday(-1), endDate: daysFromToday(29),
    });
    const subB = await db.tenant1.models.MemberSubscription.create({
      userId: target.id, membershipPlanId: planB.id, branchId: branchB.id, status: 'ACTIVE',
      startDate: daysFromToday(-1), endDate: daysFromToday(29),
    });
    for (const [branch, sub, amount] of [[branchA, subA, 2000], [branchB, subB, 3000]]) {
      await db.tenant1.models.Payment.create({
        userId: target.id, branchId: branch.id, paymentFor: 'MEMBERSHIP', referenceEntityId: sub.id,
        amount, currency: 'PKR', method: 'CASH', status: 'COMPLETED', businessDate: daysFromToday(0), paidAt: new Date(),
      });
    }
  });

  afterAll(async () => {
    await stopTestServer();
    await teardownTestDatabases();
  });

  test('Branch Manager statement includes only records from branches with view grants', async () => {
    const response = await asPersona('manager').get(`/users/${target.id}/account-statement`);
    expect(response.status).toBe(200);
    expect(response.body.data.subscriptions.map((row) => row.branchId)).toEqual([branchA.id]);
    expect(response.body.data.payments.map((row) => row.branchId)).toEqual([branchA.id]);
  });

  test('Front Desk OWN payment view cannot open another member statement', async () => {
    const response = await asPersona('frontDesk').get(`/users/${target.id}/account-statement`);
    expect(response.status).toBe(403);
  });
});
