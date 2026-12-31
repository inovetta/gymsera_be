/**
 * NEW-366 — POST /subscriptions/staff enrols a member: it needs members.create at
 * that branch. Old code checked no permission at all.
 */
const request = require('supertest');
const { setupTestDatabases, teardownTestDatabases, setupPersonas } = require('../harness');
const { startTestServer, stopTestServer } = require('../harness/test-server');
const { buildTwoBranchTeam, teamMember } = require('../harness/two-branch-team');
const { createUser } = require('../harness/factories');

let app;
let h;
let team;
let planA;
let planB;
let seq = 0;

const staff = (roleKey) => teamMember({
  tenantDb: h.tenant1, organizationId: team.organizationId, email: `s${seq += 1}@new366.test`, roleKey,
  scopeType: 'BRANCH', branchIds: [team.branchA.id],
});

const enrol = async (token, branch, plan) => {
  const userIndex = seq += 1;
  const user = await createUser({
    email: `m${userIndex}@new366.test`,
    phone: `+92300${String(userIndex).padStart(6, '0')}`,
    fullName: 'Member',
  });
  const res = await request(app).post('/api/v1/subscriptions/staff')
    .set('Authorization', `Bearer ${token}`)
    .set('X-Organization-Id', team.organizationId)
    .send({ userId: user.id, planId: plan.id, branchId: branch.id });
  const count = await h.tenant1.models.MemberSubscription.count({ where: { userId: user.id } });
  return { res, count };
};

beforeAll(async () => {
  h = await setupTestDatabases();
  const personas = await setupPersonas(h);
  team = await buildTwoBranchTeam(h, personas);
  const mk = (b) => h.tenant1.models.MembershipPlan.create({
    businessId: b.businessId, branchId: b.id, name: 'NEW-366', price: '1000.00',
    durationType: 'MONTHLY', durationValue: 1, status: 'ACTIVE',
  });
  planA = await mk(team.branchA);
  planB = await mk(team.branchB);
  app = await startTestServer();
});

afterAll(async () => {
  await stopTestServer();
  await teardownTestDatabases();
});

test.each(['TRAINER', 'SUPPORT'])('%s (no members.create) cannot enrol', async (roleKey) => {
  const { res, count } = await enrol((await staff(roleKey)).token, team.branchA, planA);
  expect(res.status).toBe(403);
  expect(res.body.error.code).toBe('permission_denied');
  expect(count).toBe(0);
});

test('a Branch Admin of A cannot enrol at B', async () => {
  const { res, count } = await enrol((await staff('BR_ADMIN')).token, team.branchB, planB);
  expect(res.status).toBe(403);
  expect(count).toBe(0);
});

test.each(['BR_ADMIN', 'DESK'])('%s still enrols at their own branch', async (roleKey) => {
  const { res, count } = await enrol((await staff(roleKey)).token, team.branchA, planA);
  expect(res.status).toBe(201);
  expect(count).toBe(1);
});
