const request = require('supertest');
const { setupTestDatabases, teardownTestDatabases, setupPersonas } = require('../harness');
const { createUser, createTenant } = require('../harness/factories');
const { signToken } = require('../../src/utils/jwt.utils');
const tenantContext = require('../../src/middleware/tenantContext');
const membershipService = require('../../src/services/membership.service');
const { startTestServer } = require('../harness/test-server');

describe('family tenant selection', () => {
  let harness;
  let ctx;
  let server;
  let payer;
  let outsider;
  let familyPlan;
  let pricingOption;

  const auth = (user) => `Bearer ${signToken({
    sub: user.id, id: user.id, email: user.email, role: 'MEMBER', isVerified: true,
  })}`;

  beforeAll(async () => {
    harness = await setupTestDatabases();
    await setupPersonas(harness);
    ctx = require('../harness/personas').personaManager.context;
    server = await startTestServer();
    payer = await createUser({ email: `family-context-payer-${Date.now()}@test.invalid`, fullName: 'Family Payer' });
    outsider = await createUser({ email: `family-context-outsider-${Date.now()}@test.invalid`, fullName: 'Family Outsider' });

    const plan = await ctx.tenant1Db.models.MembershipPlan.create({
      businessId: ctx.branch1.businessId, branchId: ctx.branch1.id, name: 'Context family plan',
      price: '3000.00', joiningFee: 0, securityFee: 0, durationType: 'MONTHLY', durationValue: 1,
      status: 'ACTIVE', isPublic: true, isDeactivated: false, audience: 'EVERYONE',
    });
    pricingOption = await ctx.tenant1Db.models.MembershipPricingOption.create({
      membershipPlanId: plan.id, durationUnit: 'MONTH', durationValue: 1, membershipType: 'FAMILY',
      label: 'Two member family', price: '5000.00', status: 'ACTIVE',
    });
    familyPlan = await ctx.tenant1Db.models.FamilyMembershipPlan.create({
      branchId: ctx.branch1.id, pricingOptionId: pricingOption.id, name: 'Two member family', capacity: 2,
      minMembers: 2, maxMembers: 2, allowUnderfilledActivation: false,
      pricingMethod: 'PRIMARY_PLUS_PER_ADDITIONAL',
      pricingRules: [{ durationUnit: 'MONTH', durationValue: 1, primaryAmount: 3000, perAdditionalAmount: 2000 }],
      status: 'ACTIVE',
    });
  });

  afterAll(async () => {
    await teardownTestDatabases();
  });

  test('first-time traveller creates a draft from body branchId using the real tenant database', async () => {
    const before = await ctx.tenant1Db.models.FamilySubscription.count({ where: { primaryUserId: payer.id } });
    const response = await request(server).post('/api/v1/me/families')
      .set('Authorization', auth(payer))
      .send({ familyPlanId: familyPlan.id, branchId: ctx.branch1.id });
    expect(response.status).toBe(201);
    expect(response.body.data).toMatchObject({ state: 'PENDING' });
    expect(await ctx.tenant1Db.models.FamilySubscription.count({ where: { primaryUserId: payer.id } })).toBe(before + 1);
    const gymMembership = await require('../../src/models/platform').UserGymMembership.findOne({ where: { userId: payer.id, organizationId: ctx.tenant1.id } });
    expect(gymMembership).toBeNull();
  });

  test('family header accepts an authenticated non-member only for an active known tenant', async () => {
    const active = await request(server).get('/api/v1/me/families')
      .set('Authorization', auth(outsider)).set('X-Organization-Id', ctx.tenant1.id);
    expect(active.status).toBe(200);
    expect(active.body.data.families).toEqual([]);
    const inbox = await request(server).get('/api/v1/me/family-invitations')
      .set('Authorization', auth(outsider)).set('X-Organization-Id', ctx.tenant1.id);
    expect(inbox.status).toBe(200);
    expect(inbox.body.data.invitations).toEqual([]);

    const inactive = await createTenant({
      id: '99999999-9999-4999-8999-999999999991', organizationCode: 'INACTIVE-FAMILY-TEST',
      status: 'SUSPENDED', connectionStringEncrypted: 'PENDING_PROVISIONING',
    });
    const inactiveResponse = await request(server).get('/api/v1/me/families')
      .set('Authorization', auth(outsider)).set('X-Organization-Id', inactive.id);
    expect(inactiveResponse.status).toBe(404);
    const unknownResponse = await request(server).get('/api/v1/me/families')
      .set('Authorization', auth(outsider)).set('X-Organization-Id', '99999999-9999-4999-8999-999999999992');
    expect(unknownResponse.status).toBe(404);
  });

  test('header selection never exposes or permits another payer family', async () => {
    const family = await ctx.tenant1Db.models.FamilySubscription.findOne({ where: { primaryUserId: payer.id }, order: [['createdAt', 'DESC']] });
    const detail = await request(server).get(`/api/v1/me/families/${family.id}`)
      .set('Authorization', auth(outsider)).set('X-Organization-Id', ctx.tenant1.id);
    expect(detail.status).toBe(404);
    expect(detail.body.error?.code || detail.body.code).toBe('family_not_found');

    const invite = await request(server).post(`/api/v1/me/families/${family.id}/invitations`)
      .set('Authorization', auth(outsider)).set('X-Organization-Id', ctx.tenant1.id)
      .send({ slotNumber: 2, email: 'not-the-payer@example.test', relationship: 'CHILD' });
    expect(invite.status).toBe(404);
    expect(invite.body.error?.code || invite.body.code).toBe('family_not_found');

    const quote = await request(server).post('/api/v1/families/quote')
      .set('Authorization', auth(outsider)).set('X-Organization-Id', ctx.tenant1.id)
      .send({ familyId: family.id, pricingOptionId: pricingOption.id });
    expect(quote.status).toBe(404);
    expect(quote.body.error?.code || quote.body.code).toBe('family_not_found');

    const checkout = await request(server).post('/api/v1/families')
      .set('Authorization', auth(outsider)).set('X-Organization-Id', ctx.tenant1.id)
      .send({ familyId: family.id, quoteId: 'not-owned-quote', idempotencyKey: 'outsider-key-001' });
    expect(checkout.status).toBe(404);
    expect(checkout.body.error?.code || checkout.body.code).toBe('family_not_found');
  });

  test('the family exception does not relax other tenant routes or body branch selection', async () => {
    const staffRoute = await request(server).get('/api/v1/host/family-plans')
      .set('Authorization', auth(outsider)).set('X-Organization-Id', ctx.tenant1.id);
    expect(staffRoute.status).toBe(404);

    const lookup = jest.spyOn(membershipService, 'resolveTenantForBranch');
    await expect(tenantContext.resolveTenantId({
      user: { id: outsider.id }, headers: {}, params: {}, query: {}, body: { branchId: ctx.branch1.id },
    })).resolves.toBeNull();
    expect(lookup).not.toHaveBeenCalled();
    lookup.mockRestore();
  });
});
