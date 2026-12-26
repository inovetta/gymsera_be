const request = require('supertest');
const { setupTestDatabases, teardownTestDatabases, setupPersonas } = require('../harness');
const { factories } = require('../harness');
const { createUser, createBranch } = factories;
const { startTestServer, stopTestServer } = require('../harness/test-server');
const { teamMember } = require('../harness/two-branch-team');
const teamService = require('../../src/services/team.service');
const access = require('../../src/services/access.service');
const { v4: uuid } = require('uuid');
const { GymListing } = require('../../src/models/platform');

describe('NEW-434 staff family payer search', () => {
  let h; let personas; let app; let branch; let otherBranch; let manager; let noCreate; let femaleUser; let maleUser; let plan;
  const api = (token, query) => request(app).get(`/api/v1/host/families/staff/payer-search${query}`)
    .set('Authorization', `Bearer ${token}`).set('X-Organization-Id', personas.owner.organizationId);

  beforeAll(async () => {
    h = await setupTestDatabases();
    personas = await setupPersonas(h);
    const listing = await GymListing.findOne({ where: { organizationId: personas.owner.organizationId } });
    branch = await h.tenant1.models.Branch.findOne({ where: { businessId: listing.id } });
    otherBranch = await createBranch(h.tenant1, listing.id, { branchName: `Payer Search Other ${uuid()}` });
    plan = await h.tenant1.models.MembershipPlan.create({
      id: uuid(), businessId: listing.id, branchId: branch.id, name: 'Payer Search Plan',
      durationType: 'MONTHLY', durationValue: 1, price: 100, joiningFee: 0, securityFee: 0,
      status: 'ACTIVE', isPublic: true, isDeactivated: false, audience: 'EVERYONE',
    });
    const addMember = async (gender, name) => {
      const user = await createUser({ role: 'MEMBER', fullName: name, email: `${name.toLowerCase().replace(/\s+/g, '-')}-${uuid()}@gymsera.test` });
      await h.tenant1.models.MemberSubscription.create({
        id: uuid(), userId: user.id, branchId: branch.id, membershipPlanId: plan.id,
        status: 'ACTIVE', startDate: '2026-01-01', endDate: '2026-12-01', gymGender: gender,
      });
      return user;
    };
    femaleUser = await addMember('FEMALE', `Lookup Female ${uuid().slice(0, 6)}`);
    maleUser = await addMember('MALE', `Lookup Male ${uuid().slice(0, 6)}`);

    manager = await teamMember({
      tenantDb: h.tenant1, organizationId: personas.owner.organizationId,
      email: `payer-search-manager-${uuid()}@gymseratest.com`, roleKey: 'MANAGER', scopeType: 'BRANCH', branchIds: [branch.id],
      allow: ['members.create', 'family.view'],
    });
    await teamService.setGenderScope({ tenantDb: h.tenant1, organizationId: personas.owner.organizationId, userId: personas.owner.user.id, grants: access.ownerGrants() }, manager.assignment.id, branch.id, 'FEMALE_ONLY');
    await h.tenant1.models.AssignmentOverride.bulkCreate([
      { id: uuid(), assignmentId: manager.assignment.id, branchId: branch.id, permissionKey: 'members.view', effect: 'DENY', createdBy: personas.owner.user.id },
      { id: uuid(), assignmentId: manager.assignment.id, branchId: branch.id, permissionKey: 'members.pii.view', effect: 'DENY', createdBy: personas.owner.user.id },
    ]);
    noCreate = await teamMember({
      tenantDb: h.tenant1, organizationId: personas.owner.organizationId,
      email: `payer-search-no-create-${uuid()}@gymseratest.com`, roleKey: 'DESK', scopeType: 'BRANCH', branchIds: [branch.id],
      allow: ['family.view'],
    });
    await h.tenant1.models.AssignmentOverride.create({ assignmentId: noCreate.assignment.id, branchId: branch.id, permissionKey: 'members.create', effect: 'DENY', createdBy: personas.owner.user.id });
    app = await startTestServer();
  });

  afterAll(async () => { await stopTestServer(); await teardownTestDatabases(); });

  test('members.create without members.view can search; results are minimal and name-masked without PII', async () => {
    const result = await api(manager.token, `?branchId=${branch.id}&q=Lookup&limit=10`);
    expect(result.status).toBe(200);
    expect(result.body.data.members).toHaveLength(1);
    expect(result.body.data.members[0]).toMatchObject({ memberId: femaleUser.id, displayName: expect.stringMatching(/^L\*\*\* F\*\*\*/), status: 'ACTIVE' });
    expect(Object.keys(result.body.data.members[0]).sort()).toEqual(['displayName', 'memberCode', 'memberId', 'status']);
    expect(JSON.stringify(result.body)).not.toContain(femaleUser.email);
    expect(JSON.stringify(result.body)).not.toContain(maleUser.fullName);
    expect(JSON.stringify(result.body)).not.toContain('phone');
  });

  test('members.pii.view reveals names while retaining the same minimal shape', async () => {
    const result = await api(personas.owner.token, `?branchId=${branch.id}&q=${encodeURIComponent(femaleUser.fullName)}`);
    expect(result.status).toBe(200);
    expect(result.body.data.members[0]).toMatchObject({ memberId: femaleUser.id, displayName: femaleUser.fullName, status: 'ACTIVE' });
    expect(Object.keys(result.body.data.members[0]).sort()).toEqual(['displayName', 'memberCode', 'memberId', 'status']);
  });

  test('operation denial is 403 at a visible branch and 404 without branch access', async () => {
    expect((await api(noCreate.token, `?branchId=${branch.id}&q=Lookup`)).status).toBe(403);
    expect((await api(manager.token, `?branchId=${otherBranch.id}&q=Lookup`)).status).toBe(404);
  });

  test('rejects absent or short queries and caps limit at twenty', async () => {
    expect((await api(manager.token, `?branchId=${branch.id}`)).status).toBe(422);
    expect((await api(manager.token, `?branchId=${branch.id}&q=ab`)).status).toBe(422);
    for (let index = 0; index < 22; index += 1) {
      const user = await createUser({ role: 'MEMBER', fullName: `Lookup Extra ${index}`, email: `lookup-extra-${index}-${uuid()}@gymsera.test` });
      await h.tenant1.models.MemberSubscription.create({ id: uuid(), userId: user.id, branchId: branch.id, membershipPlanId: plan.id, status: 'ACTIVE', startDate: '2026-01-01', endDate: '2026-12-01', gymGender: 'FEMALE' });
    }
    const params = new URLSearchParams({ branchId: branch.id, q: 'Lookup', limit: '200' });
    const result = await api(manager.token, `?${params}`);
    expect(result.status).toBe(200);
    expect(result.body.data.members).toHaveLength(20);
  });
});
