/**
 * NEW-363 — the staff attendance lists carry member name, branch name, photo and
 * both times. Fields that were already sent keep their names and values.
 */
const request = require('supertest');
const { setupTestDatabases, teardownTestDatabases, setupPersonas } = require('../harness');
const { startTestServer, stopTestServer } = require('../harness/test-server');
const { buildTwoBranchTeam } = require('../harness/two-branch-team');
const { createUser } = require('../harness/factories');
const { gymDateFromToday } = require('../helpers/gym-today');

let app;
let dbHarness;
let team;
let member;
let closed;
let open;

const get = (url) => request(app).get(`/api/v1${url}`)
  .set('Authorization', `Bearer ${team.managerA.token}`)
  .set('X-Organization-Id', team.organizationId);

const photo = 'https://images.example.test/m.jpg';

beforeAll(async () => {
  dbHarness = await setupTestDatabases();
  const personas = await setupPersonas(dbHarness);
  team = await buildTwoBranchTeam(dbHarness, personas);
  app = await startTestServer();
  member = await createUser({ email: 'member@new363.test', fullName: 'Attendance Member' });
  await member.update({ profileImageUrl: photo });
  const { AttendanceLog } = dbHarness.tenant1.models;
  const base = { branchId: team.branchA.id, userId: member.id, entryMethod: 'MANUAL' };
  const now = new Date();
  now.setMilliseconds(0);
  closed = await AttendanceLog.create({ ...base, attendanceType: 'CHECK_OUT', checkInAt: now, checkOutAt: now });
  open = await AttendanceLog.create({ ...base, attendanceType: 'CHECK_IN', checkInAt: now });
});

afterAll(async () => {
  await stopTestServer();
  await teardownTestDatabases();
});

test.each([
  ['/attendance', () => `/attendance?branchId=${team.branchA.id}`],
  ['/attendance/today', () => `/attendance/today?branchId=${team.branchA.id}`],
  ['/attendance/range', () => {
    const day = gymDateFromToday(0, team.branchA.timezone);
    return `/attendance/range?branchId=${team.branchA.id}&from=${day}&to=${day}`;
  }],
  ['/attendance/customer/:userId', () => `/attendance/customer/${member.id}?branchId=${team.branchA.id}`],
])('GET %s rows name the member and the branch and give both times', async (_name, url) => {
  const res = await get(url());
  expect(res.status).toBe(200);
  const row = res.body.data.logs.find((l) => l.id === closed.id);
  expect(row.user).toMatchObject({ id: member.id, fullName: 'Attendance Member', profileImageUrl: photo });
  expect(row.branch).toEqual({ id: team.branchA.id, branchName: team.branchA.branchName });
  expect(row.checkInAt).toBeTruthy();
  expect(row.checkOutAt).toBeTruthy();
  expect(row).toMatchObject({ branchId: team.branchA.id, userId: member.id, entryMethod: 'MANUAL' });
});

test('GET /host/branches/:branchId/checkins rows add branch and times, keeping the old fields', async () => {
  const res = await get(`/host/branches/${team.branchA.id}/checkins`);
  expect(res.status).toBe(200);
  const row = res.body.data.logs.find((l) => l.id === open.id);
  expect(row.userName).toBe('Attendance Member');
  expect(row.user).toMatchObject({ id: member.id, fullName: 'Attendance Member', profileImageUrl: photo });
  expect(row).toHaveProperty('planName');
  expect(row.branch).toEqual({ id: team.branchA.id, branchName: team.branchA.branchName });
  expect(row.checkInAt).toBe(row.createdAt);
  expect(row.checkOutAt).toBeNull();
});
