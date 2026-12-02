/** NEW-357 — staff member/photo surfaces and branch-scoped replacement route. */
const request = require('supertest');
const sharp = require('sharp');
const { setupTestDatabases, teardownTestDatabases, setupPersonas } = require('../harness');
const { startTestServer, stopTestServer } = require('../harness/test-server');
const { buildTwoBranchTeam } = require('../harness/two-branch-team');
const gymService = require('../../src/services/gym.service');
const subscriptionService = require('../../src/services/subscription.service');
const attendanceService = require('../../src/services/attendance.service');
const userService = require('../../src/services/user.service');
const storageService = require('../../src/services/storage.service');

let app;
let dbHarness;
let personas;
let team;
let enrolled;
let uploadSpy;
let deleteSpy;

beforeAll(async () => {
  dbHarness = await setupTestDatabases();
  personas = await setupPersonas(dbHarness);
  team = await buildTwoBranchTeam(dbHarness, personas);
  app = await startTestServer();
  const plan = await dbHarness.tenant1.models.MembershipPlan.create({
    businessId: team.branchA.businessId,
    branchId: team.branchA.id,
    name: 'NEW-357 Plan',
    price: '1000.00',
    durationType: 'MONTHLY',
    durationValue: 1,
    status: 'ACTIVE',
  });
  enrolled = await gymService.enrollMember(dbHarness.tenant1, team.organizationId, {
    email: 'new357-member@example.test',
    fullName: 'Photo Member',
    branchId: team.branchA.id,
    planId: plan.id,
    paymentMethod: 'CASH',
  }, { role: 'GYM_HOST', id: personas.owner.user.id });
  await enrolled.user.update({ profileImageUrl: 'https://images.example.test/old.jpg' });
  await dbHarness.tenant1.models.AttendanceLog.create({
    branchId: team.branchA.id,
    userId: enrolled.user.id,
    memberSubscriptionId: enrolled.subscription.id,
    attendanceType: 'CHECK_IN',
    checkInAt: new Date(),
    entryMethod: 'MANUAL',
  });
  uploadSpy = jest.spyOn(storageService, 'uploadImage').mockResolvedValue('https://images.example.test/new.jpg');
  deleteSpy = jest.spyOn(storageService, 'deleteImage').mockResolvedValue(undefined);
});

afterAll(async () => {
  uploadSpy.mockRestore();
  deleteSpy.mockRestore();
  await stopTestServer();
  await teardownTestDatabases();
});

test('staff member list, subscription list/detail, member detail and check-in rows include profileImageUrl', async () => {
  const members = await gymService.listMembers(dbHarness.tenant1, team.organizationId, {
    branchId: team.branchA.id, page: 1, limit: 20, offset: 0,
  });
  expect(members.members.find((m) => m.id === enrolled.user.id).profileImageUrl).toBe('https://images.example.test/old.jpg');

  const listed = await subscriptionService.listForStaff(dbHarness.tenant1, {
    branchId: team.branchA.id, page: 1, limit: 20, offset: 0,
  });
  expect(listed.subscriptions.find((s) => s.id === enrolled.subscription.id).user.profileImageUrl)
    .toBe('https://images.example.test/old.jpg');

  const detail = await subscriptionService.getForStaff(dbHarness.tenant1, enrolled.subscription.id);
  expect(detail.subscription.user.profileImageUrl).toBe('https://images.example.test/old.jpg');
  expect((await userService.getUserById(enrolled.user.id, dbHarness.tenant1)).profileImageUrl)
    .toBe('https://images.example.test/old.jpg');

  const attendance = await attendanceService.list(dbHarness.tenant1, {
    branchId: team.branchA.id, page: 1, limit: 20, offset: 0,
  });
  expect(attendance.logs.find((l) => l.userId === enrolled.user.id).user.profileImageUrl)
    .toBe('https://images.example.test/old.jpg');
});

test('members.update route sanitizes, replaces and audits a branch member photo', async () => {
  const jpeg = await sharp({
    create: { width: 16, height: 16, channels: 3, background: { r: 40, g: 80, b: 120 } },
  }).jpeg().toBuffer();
  const res = await request(app)
    .post(`/api/v1/host/branches/${team.branchA.id}/members/${enrolled.user.id}/photo`)
    .set('Authorization', `Bearer ${team.ownerToken}`)
    .set('X-Organization-Id', team.organizationId)
    .attach('image', jpeg, { filename: 'member.jpg', contentType: 'image/jpeg' });

  expect(res.status).toBe(200);
  expect(res.body.data.profileImageUrl).toBe('https://images.example.test/new.jpg');
  expect(uploadSpy).toHaveBeenCalledWith(expect.any(Buffer), 'image/jpeg', 'profiles', enrolled.user.id);
  expect(deleteSpy).toHaveBeenCalledWith('https://images.example.test/old.jpg');
  expect((await enrolled.user.reload()).profileImageUrl).toBe('https://images.example.test/new.jpg');

  const audit = await dbHarness.tenant1.models.AuditLog.findOne({
    where: { action: 'members.photo.update', targetId: enrolled.user.id },
  });
  expect(audit).toBeTruthy();
  expect(audit.actorUserId).toBe(personas.owner.user.id);
  expect(audit.beforeState).toEqual({ hadPhoto: true });
  expect(audit.afterState).toEqual({ hadPhoto: true });
});
