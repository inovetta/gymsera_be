const request = require('supertest');
const { setupTestDatabases, teardownTestDatabases, setupPersonas } = require('../harness');
const { createUser, createTenant } = require('../harness/factories');
const { signToken } = require('../../src/utils/jwt.utils');
const { startTestServer } = require('../harness/test-server');

describe('family tenant routing index', () => {
  let harness;
  let ctx;
  let server;
  let payer;
  let recipient;
  let stranger;
  let familyPlan1;
  let option1;
  let familyPlan2;
  let option2;
  let family1;
  let family2;
  let inviteId;

  const auth = (user) => `Bearer ${signToken({
    sub: user.id, id: user.id, email: user.email, role: 'MEMBER', isVerified: true,
  })}`;

  const createPlan = async (tenantDb, branch) => {
    const plan = await tenantDb.models.MembershipPlan.create({
      businessId: branch.businessId, branchId: branch.id, name: `Family route plan ${branch.id.slice(0, 8)}`,
      price: '3000.00', joiningFee: 0, securityFee: 0, durationType: 'MONTHLY', durationValue: 1,
      status: 'ACTIVE', isPublic: true, isDeactivated: false, audience: 'EVERYONE',
    });
    const option = await tenantDb.models.MembershipPricingOption.create({
      membershipPlanId: plan.id, durationUnit: 'MONTH', durationValue: 1, membershipType: 'FAMILY',
      label: 'Two person family', price: '5000.00', status: 'ACTIVE',
    });
    const familyPlan = await tenantDb.models.FamilyMembershipPlan.create({
      branchId: branch.id, pricingOptionId: option.id, name: 'Two person family', capacity: 2,
      minMembers: 2, maxMembers: 2, allowUnderfilledActivation: false,
      pricingMethod: 'PRIMARY_PLUS_PER_ADDITIONAL',
      pricingRules: [{ durationUnit: 'MONTH', durationValue: 1, primaryAmount: 3000, perAdditionalAmount: 2000 }],
      status: 'ACTIVE',
    });
    return { familyPlan, option };
  };

  const createDraft = async (user, familyPlan, branch, header = null) => {
    let req = request(server).post('/api/v1/me/families').set('Authorization', auth(user));
    if (header) req = req.set('X-Organization-Id', header);
    return req.send({ familyPlanId: familyPlan.id, branchId: branch.id, organizationId: 'stripped-body-value' });
  };

  beforeAll(async () => {
    harness = await setupTestDatabases();
    await setupPersonas(harness);
    ctx = require('../harness/personas').personaManager.context;
    server = await startTestServer();
    payer = await createUser({ email: `family-index-payer-${Date.now()}@test.invalid`, fullName: 'Family Index Payer' });
    recipient = await createUser({ email: `family-index-recipient-${Date.now()}@test.invalid`, fullName: 'Family Index Recipient' });
    stranger = await createUser({ email: `family-index-stranger-${Date.now()}@test.invalid`, fullName: 'Family Index Stranger' });
    ({ familyPlan: familyPlan1, option: option1 } = await createPlan(ctx.tenant1Db, ctx.branch1));
    ({ familyPlan: familyPlan2, option: option2 } = await createPlan(ctx.tenant2Db, ctx.branch2));
  });

  afterAll(async () => { await teardownTestDatabases(); });

  test('payers create, list, open, invite, quote and checkout across linked gyms with and without headers', async () => {
    const first = await createDraft(payer, familyPlan1, ctx.branch1);
    const second = await createDraft(payer, familyPlan2, ctx.branch2);
    expect(first.status).toBe(201);
    expect(first.body.data).toMatchObject({ state: 'PENDING', branchId: ctx.branch1.id, businessId: ctx.branch1.businessId });
    expect(first.body.data).not.toHaveProperty('organizationId', 'stripped-body-value');
    expect(second.status).toBe(201);
    family1 = first.body.data.familyId;
    family2 = second.body.data.familyId;

    const { UserGymMembership } = require('../../src/models/platform');
    expect(await UserGymMembership.findOne({ where: { userId: payer.id, organizationId: ctx.tenant1.id } })).toBeNull();
    const families = await request(server).get('/api/v1/me/families').set('Authorization', auth(payer));
    expect(families.status).toBe(200);
    expect(families.body.data.families).toEqual(expect.arrayContaining([
      expect.objectContaining({ familyId: family1, organizationId: ctx.tenant1.id, businessId: ctx.branch1.businessId, branchId: ctx.branch1.id }),
      expect.objectContaining({ familyId: family2, organizationId: ctx.tenant2.id, businessId: ctx.branch2.businessId, branchId: ctx.branch2.id }),
    ]));
    const detail = await request(server).get(`/api/v1/me/families/${family1}`).set('Authorization', auth(payer));
    expect(detail.status).toBe(200);
    expect(detail.body.data.family).toMatchObject({ id: family1, organizationId: ctx.tenant1.id, businessId: ctx.branch1.businessId, branchId: ctx.branch1.id });

    const invited = await request(server).post(`/api/v1/me/families/${family1}/invitations`)
      .set('Authorization', auth(payer)).set('X-Organization-Id', ctx.tenant1.id)
      .send({ slotNumber: 2, email: recipient.email, relationship: 'CHILD' });
    expect(invited.status).toBe(202);
    inviteId = invited.body.data.invitationId;
    expect(invited.body.data).toMatchObject({ familyId: family1, businessId: ctx.branch1.businessId, branchId: ctx.branch1.id });

    const inviteRows = await request(server).get('/api/v1/me/family-invitations').set('Authorization', auth(recipient));
    expect(inviteRows.status).toBe(200);
    expect(await UserGymMembership.findOne({ where: { userId: recipient.id, organizationId: ctx.tenant1.id } })).toBeNull();
    expect(inviteRows.body.data.invitations).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: inviteId, familyId: family1, organizationId: ctx.tenant1.id, businessId: ctx.branch1.businessId, branchId: ctx.branch1.id }),
    ]));
    const platform = require('../../src/models/platform');
    const receivedNotice = await platform.Notification.findOne({ where: { userId: recipient.id, type: 'family_invitation_received' }, order: [['createdAt', 'DESC']] });
    expect(receivedNotice.metadata).toMatchObject({ organizationId: ctx.tenant1.id, businessId: ctx.branch1.businessId, branchId: ctx.branch1.id, familyId: family1, invitationId: inviteId });
    expect(receivedNotice.deepLink).toContain(`businessId=${ctx.branch1.businessId}`);
    expect(receivedNotice.deepLink).toContain(`branchId=${ctx.branch1.id}`);

    const accepted = await request(server).post(`/api/v1/me/family-invitations/${inviteId}/accept`).set('Authorization', auth(recipient));
    expect(accepted.status).toBe(200);
    const memberDetail = await request(server).get(`/api/v1/me/families/${family1}`).set('Authorization', auth(recipient));
    expect(memberDetail.status).toBe(200);
    expect(memberDetail.body.data.family).toMatchObject({ id: family1, role: 'MEMBER', businessId: ctx.branch1.businessId, branchId: ctx.branch1.id });
    expect(memberDetail.body.data.family.allowedActions.quote.allowed).toBe(false);

    const withHeaderQuote = await request(server).post('/api/v1/families/quote')
      .set('Authorization', auth(payer)).set('X-Organization-Id', ctx.tenant1.id)
      .send({ familyId: family1, pricingOptionId: option1.id });
    expect(withHeaderQuote.status).toBe(200);
    expect(withHeaderQuote.body.data.familyId).toBe(family1);
    const headerlessQuote = await request(server).post('/api/v1/families/quote')
      .set('Authorization', auth(payer)).send({ familyId: family1, pricingOptionId: option1.id });
    expect(headerlessQuote.status).toBe(200);
    const checkout = await request(server).post('/api/v1/families')
      .set('Authorization', auth(payer)).send({ familyId: family1, quoteId: headerlessQuote.body.data.quoteId, idempotencyKey: 'family-index-checkout-1' });
    expect(checkout.status).toBe(201);
    expect(checkout.body.data.family).toMatchObject({ id: family1, organizationId: ctx.tenant1.id, businessId: ctx.branch1.businessId, branchId: ctx.branch1.id });

    const secondInvite = await request(server).post(`/api/v1/me/families/${family2}/invitations`)
      .set('Authorization', auth(payer)).set('X-Organization-Id', ctx.tenant2.id)
      .send({ slotNumber: 2, email: recipient.email, relationship: 'CHILD' });
    expect(secondInvite.status).toBe(202);
    const secondAccept = await request(server).post(`/api/v1/me/family-invitations/${secondInvite.body.data.invitationId}/accept`)
      .set('Authorization', auth(recipient));
    expect(secondAccept.status).toBe(200);
    const acceptedMemberView = await request(server).get(`/api/v1/me/families/${family2}`)
      .set('Authorization', auth(recipient));
    expect(acceptedMemberView.status).toBe(200);
    expect(acceptedMemberView.body.data.members).toHaveLength(1);
    expect(acceptedMemberView.body.data.members[0]).toMatchObject({ state: 'ACCEPTED' });
    expect(acceptedMemberView.body.data.family.primaryName).toEqual(expect.any(String));
    expect(acceptedMemberView.body.data.members[0]).not.toHaveProperty('emailMasked');
    expect(acceptedMemberView.body.data.members[0]).not.toHaveProperty('invitationId');
    expect(acceptedMemberView.body.data.members[0]).not.toHaveProperty('memberSubscriptionId');
    expect(acceptedMemberView.body.data.family).not.toHaveProperty('paymentId');
    expect(acceptedMemberView.body.data.family).not.toHaveProperty('invoiceId');
    const payerMemberView = await request(server).get(`/api/v1/me/families/${family2}`)
      .set('Authorization', auth(payer)).set('X-Organization-Id', ctx.tenant2.id);
    expect(payerMemberView.status).toBe(200);
    expect(payerMemberView.body.data.members.length).toBeGreaterThan(1);
    expect(payerMemberView.body.data.members.some((member) => member.invitationId)).toBe(true);
    const secondQuote = await request(server).post('/api/v1/families/quote')
      .set('Authorization', auth(payer)).send({ familyId: family2, pricingOptionId: option2.id });
    expect(secondQuote.status).toBe(200);
    const secondCheckout = await request(server).post('/api/v1/families')
      .set('Authorization', auth(payer)).set('X-Organization-Id', ctx.tenant2.id)
      .send({ familyId: family2, quoteId: secondQuote.body.data.quoteId, idempotencyKey: 'family-index-checkout-2' });
    expect(secondCheckout.status).toBe(201);
    expect(secondCheckout.body.data.family).toMatchObject({ id: family2, organizationId: ctx.tenant2.id, businessId: ctx.branch2.businessId, branchId: ctx.branch2.id });
  });

  test('invitee without membership can decline without a header and a stranger cannot resolve ids or gyms', async () => {
    const declinee = await createUser({ email: `family-index-declinee-${Date.now()}@test.invalid`, fullName: 'Family Index Declinee' });
    const removee = await createUser({ email: `family-index-removee-${Date.now()}@test.invalid`, fullName: 'Family Index Removee' });
    const strangerDraft = await createDraft(stranger, familyPlan1, ctx.branch1);
    expect(strangerDraft.status).toBe(201);
    const draft = await createDraft(payer, familyPlan1, ctx.branch1);
    const declineFamilyId = draft.body.data.familyId;
    const invited = await request(server).post(`/api/v1/me/families/${declineFamilyId}/invitations`)
      .set('Authorization', auth(payer)).send({ slotNumber: 2, email: declinee.email, relationship: 'CHILD' });
    expect({ status: invited.status, code: invited.body?.error?.code, data: invited.body?.data }).toMatchObject({ status: 202 });
    const { UserGymMembership } = require('../../src/models/platform');
    expect(await UserGymMembership.findOne({ where: { userId: declinee.id, organizationId: ctx.tenant1.id } })).toBeNull();
    const declined = await request(server).post(`/api/v1/me/family-invitations/${invited.body.data.invitationId}/decline`)
      .set('Authorization', auth(declinee));
    expect(declined.status).toBe(200);
    const { FamilyMember } = ctx.tenant1Db.models;
    const declinedMember = await FamilyMember.findOne({ where: { familySubscriptionId: declineFamilyId, userId: declinee.id } });
    expect(declinedMember.state).toBe('DECLINED');
    const declinedDetail = await request(server).get(`/api/v1/me/families/${declineFamilyId}`)
      .set('Authorization', auth(declinee));
    expect(declinedDetail.status).toBe(404);
    const declinedQr = await request(server).get(`/api/v1/me/families/${declineFamilyId}/members/${declinedMember.id}/qr`)
      .set('Authorization', auth(declinee));
    expect(declinedQr.status).toBe(404);

    const removalDraft = await createDraft(payer, familyPlan1, ctx.branch1);
    const removalInvite = await request(server).post(`/api/v1/me/families/${removalDraft.body.data.familyId}/invitations`)
      .set('Authorization', auth(payer)).send({ slotNumber: 2, email: removee.email, relationship: 'CHILD' });
    expect(removalInvite.status).toBe(202);
    const removed = await request(server).delete(`/api/v1/me/families/${removalDraft.body.data.familyId}/invitations/${removalInvite.body.data.invitationId}`)
      .set('Authorization', auth(payer));
    expect(removed.status).toBe(200);
    const removedMember = await FamilyMember.findOne({ where: { familySubscriptionId: removalDraft.body.data.familyId, userId: removee.id } });
    expect(removedMember.state).toBe('REMOVED');
    const removedDetail = await request(server).get(`/api/v1/me/families/${removalDraft.body.data.familyId}`)
      .set('Authorization', auth(removee));
    expect(removedDetail.status).toBe(404);
    const removedQr = await request(server).get(`/api/v1/me/families/${removalDraft.body.data.familyId}/members/${removedMember.id}/qr`)
      .set('Authorization', auth(removee));
    expect(removedQr.status).toBe(404);

    const foreignDetail = await request(server).get(`/api/v1/me/families/${family1}`)
      .set('Authorization', auth(stranger)).set('X-Organization-Id', ctx.tenant1.id);
    expect(foreignDetail.status).toBe(404);
    const foreignInvite = await request(server).post(`/api/v1/me/family-invitations/${inviteId}/accept`)
      .set('Authorization', auth(stranger)).set('X-Organization-Id', ctx.tenant1.id);
    expect(foreignInvite.status).toBe(404);
    const linkedHeader = await request(server).get('/api/v1/me/families')
      .set('Authorization', auth(stranger)).set('X-Organization-Id', ctx.tenant1.id);
    expect(linkedHeader.status).toBe(200);
    expect(linkedHeader.body.data.families.map((family) => family.familyId)).toContain(strangerDraft.body.data.familyId);
    expect(linkedHeader.body.data.families.map((family) => family.familyId)).not.toContain(family1);
    const noHeader = await request(server).get(`/api/v1/me/families/${family1}`).set('Authorization', auth(stranger));
    expect(noHeader.status).toBe(404);
    const mismatchedHeader = await request(server).get(`/api/v1/me/families/${family1}`)
      .set('Authorization', auth(payer)).set('X-Organization-Id', ctx.tenant2.id);
    expect(mismatchedHeader.status).toBe(404);
  });

  test('inactive and unknown tenant headers are refused and platform lookup failures fail closed', async () => {
    const { UserFamilyTenantLink } = require('../../src/models/platform');
    const inactive = await createTenant({
      id: '99999999-9999-4999-8999-999999999991', organizationCode: 'INACTIVE-FAMILY-TEST',
      status: 'SUSPENDED', connectionStringEncrypted: 'PENDING_PROVISIONING',
    });
    await require('../../src/services/family-tenant-link.service').remember({ userId: payer.id, organizationId: inactive.id });
    const inactiveResponse = await request(server).get('/api/v1/me/families')
      .set('Authorization', auth(payer)).set('X-Organization-Id', inactive.id);
    expect(inactiveResponse.status).toBe(404);
    const unknownResponse = await request(server).get('/api/v1/me/families')
      .set('Authorization', auth(payer)).set('X-Organization-Id', '99999999-9999-4999-8999-999999999992');
    expect(unknownResponse.status).toBe(404);

    const findSpy = jest.spyOn(UserFamilyTenantLink, 'findOne').mockRejectedValueOnce(new Error('platform lookup unavailable'));
    const failedLookup = await request(server).get(`/api/v1/me/families/${family1}`).set('Authorization', auth(payer));
    expect(failedLookup.status).toBe(503);
    expect(failedLookup.body.error?.code || failedLookup.body.code).toBe('family_tenant_lookup_unavailable');
    findSpy.mockRestore();
  });

  test('headerless lists enforce the global page window and disclose skipped gyms', async () => {
    const { UserFamilyTenantLink } = require('../../src/models/platform');
    const missingOrg = '99999999-9999-4999-8999-999999999992';
    const links = require('../../src/services/family-tenant-link.service');
    await links.remember({ userId: payer.id, organizationId: missingOrg });
    await links.remember({ userId: recipient.id, organizationId: missingOrg });
    try {
      const familyList = await request(server).get('/api/v1/me/families?page=3&limit=100').set('Authorization', auth(payer));
      expect(familyList.status).toBe(422);
      const partialFamilies = await request(server).get('/api/v1/me/families').set('Authorization', auth(payer));
      expect(partialFamilies.status).toBe(200);
      expect(partialFamilies.body.data.partial).toBe(true);
      expect(partialFamilies.body.data.skippedInactiveTenantCount).toBeGreaterThanOrEqual(1);
      const invitationList = await request(server).get('/api/v1/me/family-invitations?page=3&limit=100').set('Authorization', auth(recipient));
      expect(invitationList.status).toBe(422);
      const partialInvitations = await request(server).get('/api/v1/me/family-invitations').set('Authorization', auth(recipient));
      expect(partialInvitations.status).toBe(200);
      expect(partialInvitations.body.data.partial).toBe(true);
      expect(partialInvitations.body.data.skippedInactiveTenantCount).toBeGreaterThanOrEqual(1);
    } finally {
      await UserFamilyTenantLink.destroy({ where: { userId: [payer.id, recipient.id], organizationId: missingOrg } });
    }
  });

  test('backfill is dry-run by default and idempotent against real platform and tenant databases', async () => {
    const orphan = await createUser({ email: `family-backfill-${Date.now()}@test.invalid`, fullName: 'Family Backfill User' });
    const family = await ctx.tenant2Db.models.FamilySubscription.create({
      branchId: ctx.branch2.id, familyPlanId: familyPlan2.id, primaryUserId: orphan.id, payerUserId: orphan.id,
      status: 'PENDING', priceSnapshot: {},
    });
    const member = await ctx.tenant2Db.models.FamilyMember.create({
      familySubscriptionId: family.id, branchId: ctx.branch2.id, slotNumber: 1, userId: orphan.id,
      relationship: 'PRIMARY', state: 'ACCEPTED',
    });
    const invitation = await ctx.tenant2Db.models.FamilyInvitation.create({
      familySubscriptionId: family.id, familyMemberId: member.id, contactType: 'EMAIL', recipientUserId: orphan.id,
      status: 'INVITED', expiresAt: new Date(Date.now() + 86400000), invitedByUserId: payer.id,
    });
    const { UserFamilyTenantLink } = require('../../src/models/platform');
    await UserFamilyTenantLink.destroy({ where: { userId: orphan.id } });
    const backfill = require('../../src/scripts/backfill-family-tenant-links').backfillFamilyTenantLinks;
    const preview = await backfill({ apply: false });
    expect(preview.familyRowsScanned).toBeGreaterThanOrEqual(1);
    expect(preview.invitationRowsScanned).toBeGreaterThanOrEqual(1);
    expect(await UserFamilyTenantLink.count({ where: { userId: orphan.id } })).toBe(0);
    await backfill({ apply: true });
    const firstCount = await UserFamilyTenantLink.count({ where: { userId: orphan.id } });
    expect(firstCount).toBe(3);
    await backfill({ apply: true });
    expect(await UserFamilyTenantLink.count({ where: { userId: orphan.id } })).toBe(firstCount);
    expect(await UserFamilyTenantLink.findOne({ where: { userId: orphan.id, targetType: 'INVITATION', targetId: invitation.id } })).not.toBeNull();
  });

  test('only the family routes use this resolver; ordinary tenant context does not read body branchId', async () => {
    const membershipService = require('../../src/services/membership.service');
    const tenantContext = require('../../src/middleware/tenantContext');
    const lookup = jest.spyOn(membershipService, 'resolveTenantForBranch');
    await expect(tenantContext.resolveTenantId({
      user: { id: stranger.id }, headers: {}, params: {}, query: {}, body: { branchId: ctx.branch1.id },
    })).resolves.toBeNull();
    expect(lookup).not.toHaveBeenCalled();
    lookup.mockRestore();
    const staffRoute = await request(server).get('/api/v1/host/family-plans')
      .set('Authorization', auth(stranger)).set('X-Organization-Id', ctx.tenant1.id);
    expect(staffRoute.status).toBe(404);
  });
});
