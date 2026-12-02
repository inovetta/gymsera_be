/**
 * NEW-362 — who may set a member photo: any team role holding members.update at
 * that branch, not only the owner or a manager (contract A10 P3).
 */
const request = require('supertest');
const sharp = require('sharp');
const { setupTestDatabases, teardownTestDatabases, setupPersonas } = require('../harness');
const { startTestServer, stopTestServer } = require('../harness/test-server');
const { buildTwoBranchTeam, teamMember } = require('../harness/two-branch-team');
const storageService = require('../../src/services/storage.service');
const gymService = require('../../src/services/gym.service');

let app;
let dbHarness;
let team;
let memberId;
let jpeg;
let uploadSpy;
let seq = 0;

const staff = (roleKey, { allow = [], branch = 'branchA' } = {}) => {
  seq += 1;
  return teamMember({
    tenantDb: dbHarness.tenant1,
    organizationId: team.organizationId,
    email: `s${seq}@new362.test`,
    roleKey,
    scopeType: 'BRANCH',
    branchIds: [team[branch].id],
    allow,
  });
};

const upload = (token) => request(app)
  .post(`/api/v1/host/branches/${team.branchA.id}/members/${memberId}/photo`)
  .set('Authorization', `Bearer ${token}`)
  .set('X-Organization-Id', team.organizationId)
  .attach('image', jpeg, { filename: 'member.jpg', contentType: 'image/jpeg' });

beforeAll(async () => {
  dbHarness = await setupTestDatabases();
  const personas = await setupPersonas(dbHarness);
  team = await buildTwoBranchTeam(dbHarness, personas);
  app = await startTestServer();
  const plan = await dbHarness.tenant1.models.MembershipPlan.create({
    businessId: team.branchA.businessId,
    branchId: team.branchA.id,
    name: 'NEW-362 Plan',
    price: '1000.00',
    durationType: 'MONTHLY',
    durationValue: 1,
    status: 'ACTIVE',
  });
  const enrolled = await gymService.enrollMember(dbHarness.tenant1, team.organizationId, {
    email: 'member@new362.test', fullName: 'Photo Member', branchId: team.branchA.id, planId: plan.id, paymentMethod: 'CASH',
  }, { role: 'GYM_HOST', id: personas.owner.user.id });
  memberId = enrolled.user.id;
  jpeg = await sharp({ create: { width: 8, height: 8, channels: 3, background: { r: 1, g: 2, b: 3 } } }).jpeg().toBuffer();
  uploadSpy = jest.spyOn(storageService, 'uploadImage').mockResolvedValue('https://images.example.test/p.jpg');
  jest.spyOn(storageService, 'deleteImage').mockResolvedValue(undefined);
});

afterAll(async () => {
  jest.restoreAllMocks();
  await stopTestServer();
  await teardownTestDatabases();
});

test.each([
  ['BR_ADMIN', []],
  ['DESK', []],
  ['TRAINER', ['members.update']],
  ['SUPPORT', ['members.update']],
])('%s holding members.update at the branch may set a photo', async (roleKey, allow) => {
  const member = await staff(roleKey, { allow });
  const res = await upload(member.token);
  expect(res.status).toBe(200);
  expect(res.body.data.profileImageUrl).toBe('https://images.example.test/p.jpg');
});

test.each([
  ['TRAINER without the permission', 'TRAINER', {}],
  ['a Branch Admin of another branch', 'BR_ADMIN', { branch: 'branchB' }],
])('%s is refused and nothing is stored', async (_label, roleKey, opts) => {
  const member = await staff(roleKey, opts);
  uploadSpy.mockClear();
  const res = await upload(member.token);
  expect(res.status).toBe(403);
  expect(uploadSpy).not.toHaveBeenCalled();
});
