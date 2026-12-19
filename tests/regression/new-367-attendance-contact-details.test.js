/**
 * NEW-367 (R-129) — attendance rows carry member email and phone only for callers
 * holding members.pii.view at that row's branch.
 */
const request = require('supertest');
const { setupTestDatabases, teardownTestDatabases, setupPersonas } = require('../harness');
const { startTestServer, stopTestServer } = require('../harness/test-server');
const { buildTwoBranchTeam, teamMember } = require('../harness/two-branch-team');
const { createUser } = require('../harness/factories');
const { gymDateFromToday } = require('../helpers/gym-today');

let app;
let h;
let team;
let member;
let trainer;
let mixed;

const rows = async (token, url) => {
  const res = await request(app).get(`/api/v1${url}`)
    .set('Authorization', `Bearer ${token}`)
    .set('X-Organization-Id', team.organizationId);
  expect(res.status).toBe(200);
  return res.body.data.logs.filter((l) => l.userId === member.id);
};

const urls = () => {
  const day = gymDateFromToday(0, team.branchA.timezone);
  return ['/attendance', '/attendance/today', `/attendance/range?from=${day}&to=${day}`, `/attendance/customer/${member.id}`];
};

beforeAll(async () => {
  h = await setupTestDatabases();
  const personas = await setupPersonas(h);
  team = await buildTwoBranchTeam(h, personas);
  const common = { tenantDb: h.tenant1, organizationId: team.organizationId };
  trainer = await teamMember({ ...common, email: 't@new367.test', roleKey: 'TRAINER', scopeType: 'BRANCH', branchIds: [team.branchA.id] });
  // Branch Admin (holds members.pii.view) at A, Trainer (does not) at B.
  mixed = await teamMember({ ...common, email: 'x@new367.test', roleKey: 'BR_ADMIN', scopeType: 'BRANCH', branchIds: [team.branchA.id] });
  const { factories } = require('../harness');
  await factories.createRoleAssignment(
    { ...h.tenant1, organizationId: team.organizationId },
    { userId: mixed.user.id, roleKey: 'TRAINER', scopeType: 'BRANCH', branchIds: [team.branchB.id], overrides: { organizationId: team.organizationId } }
  );
  member = await createUser({ email: 'member@new367.test', fullName: 'Seen Member', phone: '+10000000000' });
  for (const branch of [team.branchA, team.branchB]) {
    await h.tenant1.models.AttendanceLog.create({
      branchId: branch.id, userId: member.id, attendanceType: 'CHECK_IN', checkInAt: new Date(), entryMethod: 'MANUAL',
    });
  }
  app = await startTestServer();
});

afterAll(async () => {
  await stopTestServer();
  await teardownTestDatabases();
});

test('a trainer sees name and photo but no email or phone on any attendance list', async () => {
  for (const url of urls()) {
    const found = await rows(trainer.token, url);
    expect(found.length).toBeGreaterThan(0);
    for (const row of found) {
      expect(row.user.fullName).toBe('Seen Member');
      expect(row.user).toHaveProperty('profileImageUrl');
      expect(row.user).not.toHaveProperty('email');
      expect(row.user).not.toHaveProperty('phone');
    }
  }
});

test('the decision is per row branch', async () => {
  const found = await rows(mixed.token, '/attendance');
  const at = (branch) => found.find((l) => l.branchId === branch.id).user;
  expect(at(team.branchA).email).toBe('member@new367.test');
  expect(at(team.branchB)).not.toHaveProperty('email');
  expect(at(team.branchB)).not.toHaveProperty('phone');
});

test('the owner keeps email and phone', async () => {
  const [row] = await rows(team.ownerToken, '/attendance');
  expect(row.user.email).toBe('member@new367.test');
  expect(row.user.phone).toBeTruthy();
});
