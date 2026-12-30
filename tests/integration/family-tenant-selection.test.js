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

    const secondInvite = await request(server).post(`/api/v1/me/families/${family2}/invitations`)
      .set('Authorization', auth(payer)).set('X-Organization-Id', ctx.tenant2.id)
      .send({ slotNumber: 2, email: recipient.email, relationship: 'CHILD' });
    expect(secondInvite.status).toBe(202);
    expect(secondInvite.body.data.invitationId).toEqual(expect.any(String));
    const pagedInvitations = await request(server).get('/api/v1/me/family-invitations?page=1&limit=1')
      .set('Authorization', auth(recipient));
    expect(pagedInvitations.status).toBe(200);
    expect(pagedInvitations.body.data.partial).toBe(false);
    expect(pagedInvitations.body.data.hasMore).toBe(true);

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

    const secondAccept = await request(server).post(`/api/v1/me/family-invitations/${secondInvite.body.data.invitationId}/accept`)
      .set('Authorization', auth(recipient));
    expect(secondAccept.status).toBe(200);
    expect(secondAccept.body.data).toMatchObject({ familyId: family2, state: 'ACCEPTED' });
    const acceptedMemberView = await request(server).get(`/api/v1/me/families/${family2}`)
      .set('Authorization', auth(recipient));
    expect(acceptedMemberView.status).toBe(200);
    expect(acceptedMemberView.body.data.members).toHaveLength(1);
    expect(acceptedMemberView.body.data.members[0]).toMatchObject({ state: 'ACCEPTED' });
    expect(acceptedMemberView.body.data.members[0]).toMatchObject({ branchName: ctx.branch2.branchName });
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
    const familyModels = ctx.tenant2Db.models;
    await familyModels.FamilySubscription.update({ status: 'ACTIVE' }, { where: { id: family2 } });
    await familyModels.FamilyMember.update({ state: 'ACTIVE' }, { where: { familySubscriptionId: family2, userId: recipient.id } });
    const activeMemberView = await request(server).get(`/api/v1/me/families/${family2}`).set('Authorization', auth(recipient));
    expect(activeMemberView.status).toBe(200);
    expect(activeMemberView.body.data.family.state).toBe('ACTIVE');
    expect(activeMemberView.body.data.members[0].state).toBe('ACTIVE');
    const activePayerView = await request(server).get(`/api/v1/me/families/${family2}`)
      .set('Authorization', auth(payer)).set('X-Organization-Id', ctx.tenant2.id);
    expect(activePayerView.status).toBe(200);
    expect(activePayerView.body.data.members.length).toBeGreaterThan(1);
  });

  test('serializes concurrent invitation acceptance and expiration with family-first locks', async () => {
    const concurrentPayer = await createUser({ email: `family-lock-payer-${Date.now()}@test.invalid`, fullName: 'Family Lock Payer' });
    const concurrentRecipient = await createUser({ email: `family-lock-recipient-${Date.now()}@test.invalid`, fullName: 'Family Lock Recipient' });
    const created = await createDraft(concurrentPayer, familyPlan1, ctx.branch1);
    expect(created.status).toBe(201);
    const familyIdForRace = created.body.data.familyId;
    const invited = await request(server).post(`/api/v1/me/families/${familyIdForRace}/invitations`)
      .set('Authorization', auth(concurrentPayer)).set('X-Organization-Id', ctx.tenant1.id)
      .send({ slotNumber: 2, email: concurrentRecipient.email, relationship: 'CHILD' });
    expect(invited.status).toBe(202);
    const invitationIdForRace = invited.body.data.invitationId;
    const tenantModels = ctx.tenant1Db.models;
    await tenantModels.FamilyInvitation.update({ expiresAt: new Date(Date.now() - 1000) }, { where: { id: invitationIdForRace } });

    const [accepted, listed] = await Promise.all([
      request(server).post(`/api/v1/me/family-invitations/${invitationIdForRace}/accept`).set('Authorization', auth(concurrentRecipient)),
      request(server).get('/api/v1/me/family-invitations').set('Authorization', auth(concurrentRecipient)),
    ]);
    expect([200, 404]).toContain(accepted.status);
    expect(listed.status).toBe(200);
    const finalInvitation = await tenantModels.FamilyInvitation.findByPk(invitationIdForRace);
    const finalMember = await tenantModels.FamilyMember.findByPk(finalInvitation.familyMemberId);
    expect([['ACCEPTED', 'ACCEPTED'], ['EXPIRED', 'EXPIRED']]).toContainEqual([finalInvitation.status, finalMember.state]);
  });

  test('serializes concurrent invitation removal and acceptance with family-first locks', async () => {
    const concurrentPayer = await createUser({ email: `family-remove-race-payer-${Date.now()}@test.invalid`, fullName: 'Family Remove Race Payer' });
    const concurrentRecipient = await createUser({ email: `family-remove-race-recipient-${Date.now()}@test.invalid`, fullName: 'Family Remove Race Recipient' });
    const created = await createDraft(concurrentPayer, familyPlan1, ctx.branch1);
    const invited = await request(server).post(`/api/v1/me/families/${created.body.data.familyId}/invitations`)
      .set('Authorization', auth(concurrentPayer)).set('X-Organization-Id', ctx.tenant1.id)
      .send({ slotNumber: 2, email: concurrentRecipient.email, relationship: 'CHILD' });
    expect(invited.status).toBe(202);

    const [removed, accepted] = await Promise.all([
      request(server).delete(`/api/v1/me/families/${created.body.data.familyId}/invitations/${invited.body.data.invitationId}`)
        .set('Authorization', auth(concurrentPayer)),
      request(server).post(`/api/v1/me/family-invitations/${invited.body.data.invitationId}/accept`)
        .set('Authorization', auth(concurrentRecipient)),
    ]);
    expect([removed.status, accepted.status].sort()).toEqual([200, 404]);

    const finalInvitation = await ctx.tenant1Db.models.FamilyInvitation.findByPk(invited.body.data.invitationId);
    const finalMember = await ctx.tenant1Db.models.FamilyMember.findByPk(finalInvitation.familyMemberId);
    expect([['ACCEPTED', 'ACCEPTED'], ['REMOVED', 'REMOVED']]).toContainEqual([finalInvitation.status, finalMember.state]);
  });

  test('parallel invitation list calls expire once and send one notification', async () => {
    const recipientForExpiry = await createUser({ email: `family-expiry-race-${Date.now()}@test.invalid`, fullName: 'Expiry Race Recipient' });
    const payerForExpiry = await createUser({ email: `family-expiry-payer-${Date.now()}@test.invalid`, fullName: 'Expiry Race Payer' });
    const created = await createDraft(payerForExpiry, familyPlan1, ctx.branch1);
    const invited = await request(server).post(`/api/v1/me/families/${created.body.data.familyId}/invitations`)
      .set('Authorization', auth(payerForExpiry)).set('X-Organization-Id', ctx.tenant1.id)
      .send({ slotNumber: 2, email: recipientForExpiry.email, relationship: 'CHILD' });
    const invitationId = invited.body.data.invitationId;
    await ctx.tenant1Db.models.FamilyInvitation.update({ expiresAt: new Date(Date.now() - 1000) }, { where: { id: invitationId } });
    const startedAt = new Date(Date.now() - 1000);

    const responses = await Promise.all([
      request(server).get('/api/v1/me/family-invitations').set('Authorization', auth(recipientForExpiry)),
      request(server).get('/api/v1/me/family-invitations').set('Authorization', auth(recipientForExpiry)),
    ]);
    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    const invitation = await ctx.tenant1Db.models.FamilyInvitation.findByPk(invitationId);
    const member = await ctx.tenant1Db.models.FamilyMember.findByPk(invitation.familyMemberId);
    expect([invitation.status, member.state]).toEqual(['EXPIRED', 'EXPIRED']);
    expect(await ctx.tenant1Db.models.FamilyRosterEvent.count({ where: { familySubscriptionId: created.body.data.familyId, familyMemberId: member.id, action: 'INVITATION_EXPIRED' } })).toBe(1);
    const { Notification } = require('../../src/models/platform');
    expect(await Notification.count({ where: { userId: recipientForExpiry.id, type: 'family_invitation_expired', createdAt: { [require('sequelize').Op.gte]: startedAt } } })).toBe(1);
  });

  test('filters non-manageable family invitations before the global page limit', async () => {
    const filterPayer = await createUser({ email: `family-filter-payer-${Date.now()}@test.invalid`, fullName: 'Family Filter Payer' });
    const filterRecipient = await createUser({ email: `family-filter-recipient-${Date.now()}@test.invalid`, fullName: 'Family Filter Recipient' });
    const eligibleFamily = await createDraft(filterPayer, familyPlan2, ctx.branch2);
    const eligibleInvitation = await request(server).post(`/api/v1/me/families/${eligibleFamily.body.data.familyId}/invitations`)
      .set('Authorization', auth(filterPayer)).set('X-Organization-Id', ctx.tenant2.id)
      .send({ slotNumber: 2, email: filterRecipient.email, relationship: 'CHILD' });
    expect(eligibleInvitation.status).toBe(202);

    const canceledFamily = await createDraft(filterPayer, familyPlan1, ctx.branch1);
    const canceledInvitation = await request(server).post(`/api/v1/me/families/${canceledFamily.body.data.familyId}/invitations`)
      .set('Authorization', auth(filterPayer)).set('X-Organization-Id', ctx.tenant1.id)
      .send({ slotNumber: 2, email: filterRecipient.email, relationship: 'CHILD' });
    expect(canceledInvitation.status).toBe(202);
    await ctx.tenant1Db.models.FamilySubscription.update({ status: 'CANCELLED' }, { where: { id: canceledFamily.body.data.familyId } });

    const page = await request(server).get('/api/v1/me/family-invitations?limit=1').set('Authorization', auth(filterRecipient));
    expect(page.status).toBe(200);
    expect(page.body.pagination).toMatchObject({ total: 1 });
    expect(page.body.data.hasMore).toBe(false);
    expect(page.body.data.invitations.map((invitation) => invitation.id)).toEqual([eligibleInvitation.body.data.invitationId]);
  });

  test('repairs a missing draft link after a failed write and on family list reads', async () => {
    const { UserFamilyTenantLink } = require('../../src/models/platform');
    const tenantLinks = require('../../src/services/family-tenant-link.service');
    const payerAfterFailure = await createUser({ email: `family-link-failure-${Date.now()}@test.invalid`, fullName: 'Link Failure Payer' });
    const remember = jest.spyOn(tenantLinks, 'remember').mockRejectedValueOnce(new Error('injected platform-link failure'));
    try {
      const failed = await createDraft(payerAfterFailure, familyPlan1, ctx.branch1);
      expect(failed.status).toBe(500);
      const draft = await ctx.tenant1Db.models.FamilySubscription.findOne({ where: { primaryUserId: payerAfterFailure.id, branchId: ctx.branch1.id, status: 'PENDING', paymentId: null } });
      expect(draft).not.toBeNull();
      const duplicate = await createDraft(payerAfterFailure, familyPlan1, ctx.branch1);
      expect(duplicate.status).toBe(409);
      expect(duplicate.body.error.code).toBe('family_draft_already_exists');
      await expect(UserFamilyTenantLink.findOne({ where: { userId: payerAfterFailure.id, organizationId: ctx.tenant1.id, targetType: 'FAMILY', targetId: draft.id } })).resolves.not.toBeNull();
    } finally {
      remember.mockRestore();
    }

    const payerForListRepair = await createUser({ email: `family-link-list-${Date.now()}@test.invalid`, fullName: 'List Repair Payer' });
    const created = await createDraft(payerForListRepair, familyPlan1, ctx.branch1);
    expect(created.status).toBe(201);
    await UserFamilyTenantLink.destroy({ where: { userId: payerForListRepair.id, organizationId: ctx.tenant1.id, targetType: 'FAMILY', targetId: created.body.data.familyId } });
    const families = await request(server).get('/api/v1/me/families').set('Authorization', auth(payerForListRepair));
    expect(families.status).toBe(200);
    expect(families.body.data.families.map((family) => family.familyId)).toContain(created.body.data.familyId);
    await expect(UserFamilyTenantLink.findOne({ where: { userId: payerForListRepair.id, organizationId: ctx.tenant1.id, targetType: 'FAMILY', targetId: created.body.data.familyId } })).resolves.not.toBeNull();
  });

  test('headerless family pages merge each gym top window exactly in global order', async () => {
    const listUser = await createUser({ email: `family-index-page-${Date.now()}@test.invalid`, fullName: 'Family Pagination User' });
    const linkService = require('../../src/services/family-tenant-link.service');
    const base = Math.floor((Date.now() - 1000000) / 1000) * 1000;
    const expected = [];
    const links = [];
    for (let index = 0; index < 110; index += 1) {
      const createdAt = new Date(base + 900000 + index * 1000);
      const family = await ctx.tenant1Db.models.FamilySubscription.create({
        branchId: ctx.branch1.id, familyPlanId: familyPlan1.id, primaryUserId: listUser.id, payerUserId: listUser.id,
        status: 'PENDING', priceSnapshot: {}, createdAt,
      });
      expected.push({ id: family.id, createdAt, organizationId: ctx.tenant1.id });
      links.push({ userId: listUser.id, organizationId: ctx.tenant1.id, familyId: family.id });
    }
    for (let index = 0; index < 90; index += 1) {
      const createdAt = new Date(base + index * 1000);
      const family = await ctx.tenant2Db.models.FamilySubscription.create({
        branchId: ctx.branch2.id, familyPlanId: familyPlan2.id, primaryUserId: listUser.id, payerUserId: listUser.id,
        status: 'PENDING', priceSnapshot: {}, createdAt,
      });
      expected.push({ id: family.id, createdAt, organizationId: ctx.tenant2.id });
      links.push({ userId: listUser.id, organizationId: ctx.tenant2.id, familyId: family.id });
    }
    await linkService.rememberMany(links);
    expected.sort((a, b) => b.createdAt - a.createdAt || String(a.organizationId).localeCompare(String(b.organizationId)) || String(a.id).localeCompare(String(b.id)));

    const actual = [];
    let cursor = null;
    for (let page = 1; page <= 8; page += 1) {
      const query = cursor ? `cursor=${encodeURIComponent(cursor)}&limit=25` : 'limit=25';
      const response = await request(server).get(`/api/v1/me/families?${query}`).set('Authorization', auth(listUser));
      expect(response.status).toBe(200);
      expect(response.body.pagination.total).toBe(200);
      expect(response.body.data.partial).toBe(false);
      expect(response.body.data.hasMore).toBe(page < 8);
      if (page < 8) expect(response.body.data.nextCursor).toEqual(expect.any(String));
      else expect(response.body.data.nextCursor).toBeNull();
      actual.push(...response.body.data.families.map((family) => family.familyId));
      cursor = response.body.data.nextCursor;
    }
    expect(actual).toEqual(expected.map((family) => family.id));
    expect(new Set(actual).size).toBe(200);
  });

  test('family keyset cursor survives newer inserts, earlier removals, and cross-gym timestamp ties', async () => {
    const listUser = await createUser({ email: `family-cursor-mutation-${Date.now()}@test.invalid`, fullName: 'Family Cursor User' });
    const linkService = require('../../src/services/family-tenant-link.service');
    const at = new Date(Date.now() - 60000);
    const expected = [];
    const links = [];
    for (const [tenantDb, branch, familyPlan, organizationId] of [
      [ctx.tenant1Db, ctx.branch1, familyPlan1, ctx.tenant1.id],
      [ctx.tenant2Db, ctx.branch2, familyPlan2, ctx.tenant2.id],
    ]) {
      for (let index = 0; index < 3; index += 1) {
        const createdAt = new Date(at.getTime() + (index === 2 ? 1000 : 0));
        const family = await tenantDb.models.FamilySubscription.create({
          branchId: branch.id, familyPlanId: familyPlan.id, primaryUserId: listUser.id, payerUserId: listUser.id,
          status: 'PENDING', priceSnapshot: {}, createdAt,
        });
        expected.push({ id: family.id, createdAt, organizationId, tenantDb });
        links.push({ userId: listUser.id, organizationId, familyId: family.id });
      }
    }
    await linkService.rememberMany(links);
    expected.sort((a, b) => b.createdAt - a.createdAt || a.organizationId.localeCompare(b.organizationId) || a.id.localeCompare(b.id));

    const first = await request(server).get('/api/v1/me/families?limit=2').set('Authorization', auth(listUser));
    expect(first.status).toBe(200);
    expect(first.body.data.families.map((row) => row.familyId)).toEqual(expected.slice(0, 2).map((row) => row.id));
    const cursor = first.body.data.nextCursor;
    await expected[0].tenantDb.models.FamilySubscription.destroy({ where: { id: expected[0].id } });
    const inserted = await ctx.tenant2Db.models.FamilySubscription.create({
      branchId: ctx.branch2.id, familyPlanId: familyPlan2.id, primaryUserId: listUser.id, payerUserId: listUser.id,
      status: 'PENDING', priceSnapshot: {}, createdAt: new Date(at.getTime() + 5000),
    });
    await linkService.remember({ userId: listUser.id, organizationId: ctx.tenant2.id, familyId: inserted.id });

    const second = await request(server).get(`/api/v1/me/families?cursor=${encodeURIComponent(cursor)}&limit=2`).set('Authorization', auth(listUser));
    expect(second.status).toBe(200);
    expect(second.body.data.families.map((row) => row.familyId)).toEqual(expected.slice(2, 4).map((row) => row.id));
    expect(second.body.data.families.map((row) => row.familyId)).not.toContain(inserted.id);
    expect(second.body.data.families.map((row) => row.familyId)).not.toContain(expected[0].id);
  });

  test('headerless invitation pages use valid live identities across gyms and remain stable after changes', async () => {
    const invitee = await createUser({ email: `family-invite-page-${Date.now()}@test.invalid`, fullName: 'Invitation Pagination User' });
    const payer = await createUser({ email: `family-invite-page-payer-${Date.now()}@test.invalid`, fullName: 'Invitation Pagination Payer' });
    const linkService = require('../../src/services/family-tenant-link.service');
    const base = Math.floor((Date.now() - 1000000) / 1000) * 1000;
    const expected = [];
    for (const [tenantDb, branch, familyPlan, organizationId, createdAt] of [
      [ctx.tenant1Db, ctx.branch1, familyPlan1, ctx.tenant1.id, new Date(base)],
      [ctx.tenant2Db, ctx.branch2, familyPlan2, ctx.tenant2.id, new Date(base)],
    ]) {
      const family = await tenantDb.models.FamilySubscription.create({
        branchId: branch.id, familyPlanId: familyPlan.id, primaryUserId: payer.id, payerUserId: payer.id,
        status: 'PENDING', priceSnapshot: {}, createdAt,
      });
      const member = await tenantDb.models.FamilyMember.create({
        familySubscriptionId: family.id, branchId: branch.id, slotNumber: 2, userId: invitee.id,
        relationship: 'CHILD', state: 'INVITED',
      });
      const invitation = await tenantDb.models.FamilyInvitation.create({
        familySubscriptionId: family.id, familyMemberId: member.id, contactType: 'EMAIL', recipientUserId: invitee.id,
        status: 'INVITED', expiresAt: new Date(Date.now() + 86400000), invitedByUserId: payer.id, createdAt,
      });
      expected.push({ id: invitation.id, familyId: family.id, memberId: member.id, createdAt, organizationId, tenantDb, branch, familyPlan });
      await linkService.remember({ userId: invitee.id, organizationId, invitationId: invitation.id });
    }
    expected.sort((a, b) => b.createdAt - a.createdAt || String(a.organizationId).localeCompare(String(b.organizationId)) || String(a.id).localeCompare(String(b.id)));

    const first = await request(server).get('/api/v1/me/family-invitations?limit=1').set('Authorization', auth(invitee));
    expect(first.status).toBe(200);
    expect(first.body.pagination.total).toBe(2);
    expect(first.body.data.invitations.map((row) => row.id)).toEqual([expected[0].id]);
    expect(first.body.data.hasMore).toBe(true);

    await expected[0].tenantDb.models.FamilyInvitation.update({ status: 'EXPIRED', expiresAt: new Date(Date.now() - 1000) }, { where: { id: expected[0].id } });
    await expected[0].tenantDb.models.FamilyMember.update({ state: 'EXPIRED' }, { where: { id: expected[0].memberId } });
    const insertedFamily = await expected[0].tenantDb.models.FamilySubscription.create({
      branchId: expected[0].branch.id, familyPlanId: expected[0].familyPlan.id,
      primaryUserId: payer.id, payerUserId: payer.id, status: 'PENDING', priceSnapshot: {}, createdAt: new Date(base + 5000),
    });
    const insertedMember = await expected[0].tenantDb.models.FamilyMember.create({
      familySubscriptionId: insertedFamily.id, branchId: expected[0].branch.id, slotNumber: 2, userId: invitee.id,
      relationship: 'CHILD', state: 'INVITED',
    });
    const inserted = await expected[0].tenantDb.models.FamilyInvitation.create({
      familySubscriptionId: insertedFamily.id, familyMemberId: insertedMember.id, contactType: 'EMAIL', recipientUserId: invitee.id,
      status: 'INVITED', expiresAt: new Date(Date.now() + 86400000), invitedByUserId: payer.id, createdAt: new Date(base + 5000),
    });
    await linkService.remember({ userId: invitee.id, organizationId: expected[0].organizationId, invitationId: inserted.id });

    const second = await request(server).get(`/api/v1/me/family-invitations?cursor=${encodeURIComponent(first.body.data.nextCursor)}&limit=1`).set('Authorization', auth(invitee));
    expect(second.status).toBe(200);
    expect(second.body.pagination.total).toBe(2);
    expect(second.body.data.invitations.map((row) => row.id)).toEqual([expected[1].id]);
    expect(second.body.data.invitations.map((row) => row.id)).not.toContain(expected[0].id);
    expect(second.body.data.invitations.map((row) => row.id)).not.toContain(inserted.id);
    expect(second.body.data.hasMore).toBe(false);
    expect(second.body.data.nextCursor).toBeNull();
  });

  test('invitee without membership can decline without a header and a stranger cannot resolve ids or gyms', async () => {
    const declinePayer = await createUser({ email: `family-index-decline-payer-${Date.now()}@test.invalid`, fullName: 'Decline Scenario Payer' });
    const removalPayer = await createUser({ email: `family-index-removal-payer-${Date.now()}@test.invalid`, fullName: 'Removal Scenario Payer' });
    const expiredPayer = await createUser({ email: `family-index-expired-payer-${Date.now()}@test.invalid`, fullName: 'Expired Scenario Payer' });
    const declinee = await createUser({ email: `family-index-declinee-${Date.now()}@test.invalid`, fullName: 'Family Index Declinee' });
    const removee = await createUser({ email: `family-index-removee-${Date.now()}@test.invalid`, fullName: 'Family Index Removee' });
    const expiree = await createUser({ email: `family-index-expiree-${Date.now()}@test.invalid`, fullName: 'Family Index Expiree' });
    const strangerDraft = await createDraft(stranger, familyPlan1, ctx.branch1);
    expect(strangerDraft.status).toBe(201);
    const draft = await createDraft(declinePayer, familyPlan1, ctx.branch1);
    expect({ status: draft.status, code: draft.body?.error?.code }).toMatchObject({ status: 201 });
    expect(draft.body.data.familyId).toEqual(expect.any(String));
    const declineFamilyId = draft.body.data.familyId;
    const invited = await request(server).post(`/api/v1/me/families/${declineFamilyId}/invitations`)
      .set('Authorization', auth(declinePayer)).send({ slotNumber: 2, email: declinee.email, relationship: 'CHILD' });
    expect({ status: invited.status, code: invited.body?.error?.code, data: invited.body?.data }).toMatchObject({ status: 202 });
    expect(invited.body.data.invitationId).toEqual(expect.any(String));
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

    const removalDraft = await createDraft(removalPayer, familyPlan1, ctx.branch1);
    expect({ status: removalDraft.status, code: removalDraft.body?.error?.code }).toMatchObject({ status: 201 });
    expect(removalDraft.body.data.familyId).toEqual(expect.any(String));
    const removalInvite = await request(server).post(`/api/v1/me/families/${removalDraft.body.data.familyId}/invitations`)
      .set('Authorization', auth(removalPayer)).send({ slotNumber: 2, email: removee.email, relationship: 'CHILD' });
    expect(removalInvite.status).toBe(202);
    const removed = await request(server).delete(`/api/v1/me/families/${removalDraft.body.data.familyId}/invitations/${removalInvite.body.data.invitationId}`)
      .set('Authorization', auth(removalPayer));
    expect(removed.status).toBe(200);
    const removedMember = await FamilyMember.findOne({ where: { familySubscriptionId: removalDraft.body.data.familyId, userId: removee.id } });
    expect(removedMember.state).toBe('REMOVED');
    const removedDetail = await request(server).get(`/api/v1/me/families/${removalDraft.body.data.familyId}`)
      .set('Authorization', auth(removee));
    expect(removedDetail.status).toBe(404);
    const removedQr = await request(server).get(`/api/v1/me/families/${removalDraft.body.data.familyId}/members/${removedMember.id}/qr`)
      .set('Authorization', auth(removee));
    expect(removedQr.status).toBe(404);

    await removedMember.update({ state: 'REPLACED' });
    const replacedDetail = await request(server).get(`/api/v1/me/families/${removalDraft.body.data.familyId}`)
      .set('Authorization', auth(removee));
    expect(replacedDetail.status).toBe(404);
    const replacedQr = await request(server).get(`/api/v1/me/families/${removalDraft.body.data.familyId}/members/${removedMember.id}/qr`)
      .set('Authorization', auth(removee));
    expect(replacedQr.status).toBe(404);

    const expiredDraft = await createDraft(expiredPayer, familyPlan1, ctx.branch1);
    expect({ status: expiredDraft.status, code: expiredDraft.body?.error?.code }).toMatchObject({ status: 201 });
    expect(expiredDraft.body.data.familyId).toEqual(expect.any(String));
    const expiredInvite = await request(server).post(`/api/v1/me/families/${expiredDraft.body.data.familyId}/invitations`)
      .set('Authorization', auth(expiredPayer)).send({ slotNumber: 2, email: expiree.email, relationship: 'CHILD' });
    expect({ status: expiredInvite.status, code: expiredInvite.body?.error?.code }).toMatchObject({ status: 202 });
    expect(expiredInvite.body.data.invitationId).toEqual(expect.any(String));
    const expiredModels = ctx.tenant1Db.models;
    await expiredModels.FamilyInvitation.update({ expiresAt: new Date(Date.now() - 1000) }, { where: { id: expiredInvite.body.data.invitationId } });
    const inboxAfterExpiry = await request(server).get('/api/v1/me/family-invitations').set('Authorization', auth(expiree));
    expect(inboxAfterExpiry.status).toBe(200);
    const expiredMember = await expiredModels.FamilyMember.findOne({ where: { familySubscriptionId: expiredDraft.body.data.familyId, userId: expiree.id } });
    expect(expiredMember.state).toBe('EXPIRED');
    const expiredDetail = await request(server).get(`/api/v1/me/families/${expiredDraft.body.data.familyId}`)
      .set('Authorization', auth(expiree));
    expect(expiredDetail.status).toBe(404);
    const expiredQr = await request(server).get(`/api/v1/me/families/${expiredDraft.body.data.familyId}/members/${expiredMember.id}/qr`)
      .set('Authorization', auth(expiree));
    expect(expiredQr.status).toBe(404);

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

  test('refuses 25 and 100 linked gyms before resolving or connecting any tenant databases', async () => {
    const { UserFamilyTenantLink } = require('../../src/models/platform');
    const tenantLinks = require('../../src/services/family-tenant-link.service');
    const TenantDbManager = require('../../src/database/TenantDbManager');
    const linkLookup = jest.spyOn(UserFamilyTenantLink, 'findAll');
    const getConnection = jest.spyOn(TenantDbManager, 'getConnection').mockResolvedValue({ models: {} });
    try {
      for (const linkedGymCount of [25, 100]) {
        const user = await createUser({ email: `family-many-gyms-${linkedGymCount}-${Date.now()}@test.invalid`, fullName: 'Many Gyms User' });
        const tenants = [];
        for (let index = 0; index < linkedGymCount; index += 1) {
          tenants.push(await createTenant({
            ownerUserId: user.id,
            organizationCode: `FAM-${linkedGymCount}-${index}-${Date.now()}`,
          }));
        }
        await tenantLinks.rememberMany(tenants.map((tenant) => ({ userId: user.id, organizationId: tenant.id })));
        getConnection.mockClear();

        const response = await request(server).get('/api/v1/me/families').set('Authorization', auth(user));
        expect(response.status).toBe(503);
        expect(response.body.code).toBe('family_tenant_limit_exceeded');
        expect(response.body.error.code).toBe('family_tenant_limit_exceeded');
        expect(getConnection).not.toHaveBeenCalled();

        const lookup = linkLookup.mock.calls.find(([options]) => options.where.userId === user.id)?.[0];
        expect(lookup).toMatchObject({
          limit: 21,
          order: [['createdAt', 'DESC'], ['organizationId', 'ASC']],
        });
      }
    } finally {
      linkLookup.mockRestore();
      getConnection.mockRestore();
    }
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
      expect(typeof partialFamilies.body.data.hasMore).toBe('boolean');
      expect(partialFamilies.body.data.skippedInactiveTenantCount).toBeGreaterThanOrEqual(1);
      const invitationList = await request(server).get('/api/v1/me/family-invitations?page=3&limit=100').set('Authorization', auth(recipient));
      expect(invitationList.status).toBe(422);
      const partialInvitations = await request(server).get('/api/v1/me/family-invitations').set('Authorization', auth(recipient));
      expect(partialInvitations.status).toBe(200);
      expect(partialInvitations.body.data.partial).toBe(true);
      expect(typeof partialInvitations.body.data.hasMore).toBe('boolean');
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

  test('traveller payer can request a no-contact sibling for desk completion with explicit consent', async () => {
    const contactlessPayer = await createUser({ email: `family-contactless-payer-${Date.now()}@test.invalid`, fullName: 'Contactless Payer' });
    const draft = await createDraft(contactlessPayer, familyPlan1, ctx.branch1);
    expect(draft.status).toBe(201);
    const missingKey = await request(server).post(`/api/v1/me/families/${draft.body.data.familyId}/contactless-members`)
      .set('Authorization', auth(contactlessPayer))
      .send({ slotNumber: 2, relationship: 'SIBLING', fullName: 'Alex Example', allowedToAdd: true });
    expect(missingKey.status).toBe(400);
    expect(missingKey.body.code).toBe('idempotency_key_required');
    const notificationSpy = jest.spyOn(require('../../src/services/notifications.service'), 'createNotification');
    const emailSpy = jest.spyOn(require('../../src/services/email.service'), 'sendFamilyInvitationEmail');
    const key = `traveller-contactless-${Date.now()}`;
    const response = await request(server).post(`/api/v1/me/families/${draft.body.data.familyId}/contactless-members`)
      .set('Authorization', auth(contactlessPayer)).set('Idempotency-Key', key).send({
        slotNumber: 2, relationship: 'SIBLING', fullName: 'Alex Example', allowedToAdd: true,
      });
    expect(response.status).toBe(201);
    expect(response.headers['idempotency-key']).toBe(key);
    expect(response.body.data).toMatchObject({ slotNumber: 2, relationship: 'SIBLING', state: 'NEEDS_DESK_COMPLETION' });
    const replay = await request(server).post(`/api/v1/me/families/${draft.body.data.familyId}/contactless-members`)
      .set('Authorization', auth(contactlessPayer)).set('Idempotency-Key', key).send({
        slotNumber: 2, relationship: 'SIBLING', fullName: 'Alex Example', allowedToAdd: true,
      });
    expect(replay.status).toBe(201);
    expect(replay.headers['x-idempotent-replay']).toBe('true');
    expect(replay.body.data.familyMemberId).toBe(response.body.data.familyMemberId);
    const familyMember = await ctx.tenant1Db.models.FamilyMember.findOne({
      where: { familySubscriptionId: draft.body.data.familyId, slotNumber: 2 },
    });
    expect(familyMember.state).toBe('NEEDS_DESK_COMPLETION');
    const { User } = require('../../src/models/platform');
    const member = await User.findByPk(familyMember.contactlessMemberId);
    expect(member).toMatchObject({ fullName: 'Alex Example', contactless: true, loginDisabled: true, phone: null });
    const consent = await ctx.tenant1Db.models.FamilyMemberConsent.findOne({ where: { familyMemberId: familyMember.id } });
    expect(consent).toMatchObject({ confirmedByUserId: contactlessPayer.id, method: 'TRAVELLER_PAYER', scope: 'FAMILY_MEMBERSHIP' });
    expect(notificationSpy).not.toHaveBeenCalled();
    expect(emailSpy).not.toHaveBeenCalled();
    notificationSpy.mockRestore();
    emailSpy.mockRestore();
  });

  test('phone matching an existing account invites that account without creating another user', async () => {
    const phonePayer = await createUser({ email: `family-phone-payer-${Date.now()}@test.invalid`, fullName: 'Phone Payer' });
    const existing = await createUser({ email: `family-phone-member-${Date.now()}@test.invalid`, phone: '+923001112233', fullName: 'Existing Sibling' });
    const draft = await createDraft(phonePayer, familyPlan1, ctx.branch1);
    const response = await request(server).post(`/api/v1/me/families/${draft.body.data.familyId}/invitations`)
      .set('Authorization', auth(phonePayer)).send({ slotNumber: 2, phone: existing.phone, relationship: 'SIBLING' });
    expect(response.status).toBe(202);
    const slot = await ctx.tenant1Db.models.FamilyMember.findOne({ where: { familySubscriptionId: draft.body.data.familyId, slotNumber: 2 } });
    expect(slot.userId).toBe(existing.id);
    const { User } = require('../../src/models/platform');
    expect(await User.count({ where: { phone: existing.phone } })).toBe(1);
  });

  test('contactless sibling requests require consent, audience gender, and reject date of birth', async () => {
    const genderPayer = await createUser({ email: `family-gender-payer-${Date.now()}@test.invalid`, fullName: 'Gender Payer' });
    const { familyPlan } = await createPlan(ctx.tenant2Db, ctx.branch2);
    const option = await ctx.tenant2Db.models.MembershipPricingOption.findByPk(familyPlan.pricingOptionId);
    const draft = await createDraft(genderPayer, familyPlan, ctx.branch2);
    expect(draft.status).toBe(201);
    await ctx.tenant2Db.models.MembershipPlan.update({ audience: 'WOMEN' }, { where: { id: option.membershipPlanId } });
    const url = `/api/v1/me/families/${draft.body.data.familyId}/contactless-members`;
    const noConsent = await request(server).post(url).set('Authorization', auth(genderPayer)).set('Idempotency-Key', `traveller-gender-no-consent-${Date.now()}`)
      .send({ slotNumber: 2, relationship: 'SIBLING', fullName: 'Taylor Example' });
    expect(noConsent.status).toBe(422);
    expect(noConsent.body.code).toBe('family_member_consent_required');
    const noGender = await request(server).post(url).set('Authorization', auth(genderPayer)).set('Idempotency-Key', `traveller-gender-no-gender-${Date.now()}`)
      .send({ slotNumber: 2, relationship: 'SIBLING', fullName: 'Taylor Example', allowedToAdd: true });
    expect(noGender.status).toBe(422);
    expect(noGender.body.code).toBe('profile_gender_required');
    const withDateOfBirth = await request(server).post(url).set('Authorization', auth(genderPayer)).set('Idempotency-Key', `traveller-gender-date-of-birth-${Date.now()}`)
      .send({ slotNumber: 2, relationship: 'SIBLING', fullName: 'Taylor Example', allowedToAdd: true, gender: 'FEMALE', dateOfBirth: '2012-04-05' });
    expect(withDateOfBirth.status).toBe(422);
    expect(withDateOfBirth.body.code).toBe('validation_failed');
    const created = await request(server).post(url).set('Authorization', auth(genderPayer)).set('Idempotency-Key', `traveller-gender-valid-${Date.now()}`)
      .send({ slotNumber: 2, relationship: 'SIBLING', fullName: 'Taylor Example', allowedToAdd: true, gender: 'FEMALE' });
    expect(created.status).toBe(201);
    expect(created.headers['idempotency-key']).toBeTruthy();
  });

  test('concurrent contactless sibling requests for the final slot create one account and one member', async () => {
    const racePayer = await createUser({ email: `family-sibling-race-${Date.now()}@test.invalid`, fullName: 'Race Payer' });
    const draft = await createDraft(racePayer, familyPlan1, ctx.branch1);
    expect(draft.status).toBe(201);
    const path = `/api/v1/me/families/${draft.body.data.familyId}/contactless-members`;
    const body = { slotNumber: 2, relationship: 'SIBLING', fullName: 'Concurrent Sibling', allowedToAdd: true };
    const [first, second] = await Promise.all([
      request(server).post(path).set('Authorization', auth(racePayer)).set('Idempotency-Key', `sibling-race-a-${Date.now()}`).send(body),
      request(server).post(path).set('Authorization', auth(racePayer)).set('Idempotency-Key', `sibling-race-b-${Date.now()}`).send(body),
    ]);
    expect([first.status, second.status].sort()).toEqual([201, 409]);
    const { User } = require('../../src/models/platform');
    expect(await User.count({ where: { fullName: 'Concurrent Sibling', contactless: true } })).toBe(1);
    expect(await ctx.tenant1Db.models.FamilyMember.count({ where: { familySubscriptionId: draft.body.data.familyId, slotNumber: 2 } })).toBe(1);
  });

  test('compensates the reserved slot and account when a post-creation family write fails', async () => {
    const failurePayer = await createUser({ email: `family-sibling-failure-${Date.now()}@test.invalid`, fullName: 'Failure Payer' });
    const draft = await createDraft(failurePayer, familyPlan1, ctx.branch1);
    expect(draft.status).toBe(201);
    const key = `sibling-failure-${Date.now()}`;
    const body = { slotNumber: 2, relationship: 'SIBLING', fullName: 'Compensated Sibling', allowedToAdd: true };
    const userService = require('../../src/services/user.service');
    const createMember = userService.createMember;
    const accountThenFail = jest.spyOn(userService, 'createMember').mockImplementationOnce(async (...args) => {
      await createMember(...args);
      throw new Error('injected family write failure after account creation');
    });
    const response = await request(server).post(`/api/v1/me/families/${draft.body.data.familyId}/contactless-members`)
      .set('Authorization', auth(failurePayer)).set('Idempotency-Key', key).send(body);
    accountThenFail.mockRestore();
    expect(response.status).toBe(500);
    const { User } = require('../../src/models/platform');
    expect(await User.count({ where: { fullName: 'Compensated Sibling', contactless: true } })).toBe(0);
    expect(await ctx.tenant1Db.models.FamilyMember.count({ where: { familySubscriptionId: draft.body.data.familyId, slotNumber: 2 } })).toBe(0);
    const retry = await request(server).post(`/api/v1/me/families/${draft.body.data.familyId}/contactless-members`)
      .set('Authorization', auth(failurePayer)).set('Idempotency-Key', key).send(body);
    expect(retry.status).toBe(201);
    expect(await User.count({ where: { fullName: 'Compensated Sibling', contactless: true } })).toBe(1);
    expect(await ctx.tenant1Db.models.FamilyMember.count({ where: { familySubscriptionId: draft.body.data.familyId, slotNumber: 2 } })).toBe(1);
  });
});
