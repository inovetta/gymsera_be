const request = require('supertest');
const {
  setupTestDatabases,
  teardownTestDatabases,
  setupPersonas,
} = require('../harness');
const { startTestServer, stopTestServer } = require('../harness/test-server');
const { GymListing, User } = require('../../src/models/platform');

describe('NEW-427 Team & Access scope defaults', () => {
  let h;
  let personas;
  let app;
  let assignment;
  let organizationId;

  beforeAll(async () => {
    h = await setupTestDatabases();
    personas = await setupPersonas(h);
    organizationId = personas.owner.organizationId;
    const listing = await GymListing.findOne({ where: { organizationId } });
    const branch = await h.tenant1.models.Branch.findOne({ where: { businessId: listing.id } });
    const staff = await User.create({
      fullName: 'Legacy Front Desk',
      email: 'legacy-front-desk-new427@example.test',
      passwordHash: 'hashed_pw',
      role: 'MEMBER',
      status: 'ACTIVE',
      permissionVersion: 1,
    });
    assignment = await h.tenant1.models.RoleAssignment.create({
      userId: staff.id,
      email: staff.email,
      roleKey: 'DESK',
      roleLevel: 20,
      scopeType: 'BRANCH',
      status: 'ACTIVE',
      version: 1,
    });
    // Simulates a row created before migration 037: omit the new field and let
    // the database default supply BOTH.
    await h.tenant1.models.RoleAssignmentBranch.create({
      assignmentId: assignment.id,
      branchId: branch.id,
    });
    app = await startTestServer();
  });

  afterAll(async () => {
    await stopTestServer();
    await teardownTestDatabases();
  });

  test('GET /team returns BOTH and the owner capability for legacy assignments', async () => {
    const res = await request(app)
      .get('/api/v1/team')
      .set('Authorization', `Bearer ${personas.owner.token}`)
      .set('X-Organization-Id', organizationId);

    expect(res.status).toBe(200);
    const row = res.body.data.team.find((item) => item.id === assignment.id);
    expect(row).toMatchObject({ genderScope: 'BOTH' });
    expect(res.body.data.callerCapabilities).toMatchObject({ canManageGenderScope: true });
  });

  test('GET /team/:id returns BOTH and the owner capability for legacy assignments', async () => {
    const res = await request(app)
      .get(`/api/v1/team/${assignment.id}`)
      .set('Authorization', `Bearer ${personas.owner.token}`)
      .set('X-Organization-Id', organizationId);

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ genderScope: 'BOTH' });
    expect(res.body.data.callerCapabilities).toMatchObject({ canManageGenderScope: true });
  });
});
