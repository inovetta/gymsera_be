const { setupTestDatabases, teardownTestDatabases } = require('../harness');
const { setupPersonas, asPersona } = require('../harness/personas');
const { createUser, createBranch, createRoleAssignment } = require('../harness/factories');
const { stopTestServer } = require('../harness/test-server');
const { signToken } = require('../../src/utils/jwt.utils');
const { personaManager } = require('../harness/personas');

describe('user creation and profile permissions', () => {
  let db;
  let branchId;
  let planId;
  let target;
  let branchB;
  let organizationId;

  beforeAll(async () => {
    db = await setupTestDatabases();
    const personas = await setupPersonas(db);
    organizationId = personas.owner.organizationId;
    const branch = await db.tenant1.models.Branch.findOne();
    branchId = branch.id;
    branchB = await createBranch(db.tenant1, branch.businessId, { name: 'Profile branch B' });
    const plan = await db.tenant1.models.MembershipPlan.create({
      businessId: branch.businessId,
      branchId,
      name: 'Profile permission plan',
      price: 2500,
      durationType: 'MONTHLY',
      durationValue: 1,
      status: 'ACTIVE',
    });
    planId = plan.id;
    target = await createUser({ email: 'rbac-user-profile@test.invalid', fullName: 'Profile target' });
    await db.tenant1.models.MemberSubscription.create({
      userId: target.id,
      membershipPlanId: planId,
      branchId,
      status: 'ACTIVE',
      startDate: '2026-12-01',
      endDate: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
    });
  });

  afterAll(async () => {
    await stopTestServer();
    await teardownTestDatabases();
  });

  test('Front Desk account creation is a members.create approval request', async () => {
    const response = await asPersona('frontDesk').post('/users', {
      branchId,
      fullName: 'Requested member',
      email: 'rbac-create-request@test.invalid',
    });
    expect(response.status).toBe(202);
    expect(response.body.data.status).toBe('PENDING');
  });

  test('A branch-scoped Front Desk without a request branch uses its assigned branch', async () => {
    const user = await createUser({ role: 'BRANCH_MANAGER', email: 'profile-desk-b@test.invalid', fullName: 'Desk B' });
    await createRoleAssignment(db.tenant1, {
      userId: user.id,
      roleKey: 'FRONT_DESK',
      scopeType: 'BRANCH',
      scopeId: branchB.id,
      branchIds: [branchB.id],
      organizationId,
    });
    personaManager.personas.frontDeskB = {
      user,
      organizationId,
      token: signToken({ sub: user.id, id: user.id, email: user.email, role: 'BRANCH_MANAGER', isVerified: true, organizationId }),
    };
    const response = await asPersona('frontDeskB').post('/users', {
      fullName: 'Requested member B',
      email: 'rbac-create-request-b@test.invalid',
    });
    expect(response.status).toBe(202);
    const request = await db.tenant1.models.ApprovalRequest.findOne({ where: { requestedBy: user.id }, order: [['createdAt', 'DESC']] });
    expect(request.branchId).toBe(branchB.id);
  });

  test('Trainer cannot create a member account', async () => {
    const response = await asPersona('trainer').post('/users', {
      branchId,
      fullName: 'Forbidden member',
      email: 'rbac-create-denied@test.invalid',
    });
    expect(response.status).toBe(403);
  });

  test('Branch Manager profile update is direct at the target subscription branch', async () => {
    const response = await asPersona('manager').put(`/users/${target.id}`, {
      branchId,
      fullName: 'Updated profile target',
    });
    expect(response.status).toBe(200);
    expect(response.body.data.user.fullName).toBe('Updated profile target');
  });

  test('Trainer cannot update a profile at the target branch', async () => {
    const response = await asPersona('trainer').put(`/users/${target.id}`, {
      branchId,
      fullName: 'Should not update',
    });
    expect(response.status).toBe(403);
  });

  test('Front Desk contact claim is queued through the members.update request tier', async () => {
    const response = await asPersona('frontDesk').post(`/users/${target.id}/contact`, {
      branchId,
      email: 'profile-contact@test.invalid',
    });
    expect(response.status).toBe(202);
    expect(response.body.data.status).toBe('PENDING');
  });

  test('Front Desk profile image upload is refused before storing an unapprovable file', async () => {
    const response = await asPersona('frontDesk').post(`/users/${target.id}/profile-image?branchId=${branchId}`);
    expect(response.status).toBe(403);
  });
});
