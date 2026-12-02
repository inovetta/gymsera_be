/**
 * NEW-404 (the open finding NEW-247 of 2026-11-13): the CMS Members list said Verified "No" for members whose detail page shows the green
 * Verified badge. The detail reads `isVerified` from GET /users/:id; the list
 * (GET /organizations/me/members) never selected it. Both now report the same column, and the join
 * date the same instant (`createdAt` in the list, `memberSince` on the detail).
 */
const request = require('supertest');
const { setupTestDatabases, teardownTestDatabases, setupPersonas, factories } = require('../harness');
const { startTestServer, stopTestServer } = require('../harness/test-server');
const { GymListing } = require('../../src/models/platform');
const { daysFromToday } = require('../harness/dates');

let app;
let owner;
let branch;
const m = {};

beforeAll(async () => {
  const harness = await setupTestDatabases();
  owner = (await setupPersonas(harness)).owner;
  app = await startTestServer();

  const tenantDb = harness.tenant1;
  const listing = await GymListing.findOne({ where: { organizationId: owner.organizationId } });
  branch = await factories.createBranch(tenantDb, listing.id, { name: 'Verified 404' });
  const plan = await tenantDb.models.MembershipPlan.create({
    businessId: branch.businessId, branchId: branch.id, name: 'Monthly 404', price: 1000,
    durationType: 'MONTHLY', durationValue: 1, status: 'ACTIVE',
  });

  for (const [key, isVerified] of [['verified', true], ['unverified', false]]) {
    m[key] = await factories.createUser({ email: `${key}@new404.test`, fullName: `N404 ${key}`, role: 'MEMBER', isVerified });
    await tenantDb.models.MemberSubscription.create({
      userId: m[key].id, membershipPlanId: plan.id, branchId: branch.id, status: 'ACTIVE',
      startDate: daysFromToday(-1), endDate: daysFromToday(29),
    });
  }
});

afterAll(async () => {
  await stopTestServer();
  await teardownTestDatabases();
});

const get = (path) => request(app)
  .get(`/api/v1${path}`)
  .set('Authorization', `Bearer ${owner.token}`)
  .set('X-Organization-Id', owner.organizationId);

test('the list and the detail report the same Verified value and join date', async () => {
  const list = await get(`/organizations/me/members?branchId=${branch.id}&limit=100`);
  expect(list.status).toBe(200);
  const rows = new Map(list.body.data.members.map((row) => [row.id, row]));

  for (const [key, isVerified] of [['verified', true], ['unverified', false]]) {
    const detail = await get(`/users/${m[key].id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.data.user.isVerified).toBe(isVerified);
    expect(rows.get(m[key].id).isVerified).toBe(isVerified);
    expect(detail.body.data.user.memberSince).toBe(rows.get(m[key].id).createdAt);
  }
});
