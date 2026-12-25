const { setupTestDatabases, teardownTestDatabases, setupPersonas } = require('../harness');
const { createUser, makeBranchLive } = require('../harness/factories');
const { personaManager } = require('../harness/personas');
const familyPurchase = require('../../src/services/family-purchase.service');
const paymentService = require('../../src/services/payment.service');

const dateFromNow = (days) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);

describe('NEW-434 family roster actions over an activated family', () => {
  let harness;
  let personas;
  let ctx;

  beforeAll(async () => {
    harness = await setupTestDatabases();
    personas = await setupPersonas(harness);
    ctx = require('../harness/personas').personaManager.context;
    await makeBranchLive(ctx.tenant1Db, ctx.branch1.id);
  });

  afterAll(async () => { await teardownTestDatabases(); });

  test('Owner verifies payment; Owner and Branch Manager read the same route-backed actions', async () => {
    const now = Date.now();
    const payer = await createUser({ role: 'MEMBER', email: `family-actions-payer-${now}@gymsera.test`, fullName: 'Family Actions Payer' });
    const member = await createUser({ role: 'MEMBER', email: `family-actions-member-${now}@gymsera.test`, fullName: 'Family Actions Member' });
    const replacement = await createUser({ role: 'MEMBER', email: `family-actions-replacement-${now}@gymsera.test`, fullName: 'Family Actions Replacement' });
    const nextReplacement = await createUser({ role: 'MEMBER', email: `family-actions-next-${now}@gymsera.test`, fullName: 'Family Actions Next Replacement' });
    const models = ctx.tenant1Db.models;
    const plan = await models.MembershipPlan.create({
      businessId: ctx.branch1.businessId, branchId: ctx.branch1.id, name: `Family Actions ${now}`,
      price: '3000.00', joiningFee: 0, securityFee: 0, durationType: 'MONTHLY', durationValue: 1,
      status: 'ACTIVE', isPublic: true, isDeactivated: false, audience: 'EVERYONE', freezeLimitDays: 10,
    });
    const option = await models.MembershipPricingOption.create({
      membershipPlanId: plan.id, durationUnit: 'MONTH', durationValue: 1, membershipType: 'FAMILY',
      label: 'Family actions monthly', price: '5000.00', status: 'ACTIVE',
    });
    const familyPlanResponse = await personaManager.as('manager').post('/host/family-plans', {
      branchId: ctx.branch1.id, pricingOptionId: option.id, name: 'Family Actions', capacity: 6,
      minMembers: 2, maxMembers: 6, allowUnderfilledActivation: true,
      pricingMethod: 'PRIMARY_PLUS_PER_ADDITIONAL',
      pricingRules: [{ durationUnit: 'MONTH', durationValue: 1, primaryAmount: 3000, perAdditionalAmount: 1000 }], status: 'ACTIVE',
    });
    expect(familyPlanResponse.status).toBe(201);
    const familyPlan = familyPlanResponse.body.data.plan;
    const family = await models.FamilySubscription.create({
      branchId: ctx.branch1.id, familyPlanId: familyPlan.id, primaryUserId: payer.id, payerUserId: payer.id,
      status: 'PENDING', priceSnapshot: {},
    });
    await models.FamilyMember.create({ familySubscriptionId: family.id, branchId: ctx.branch1.id, slotNumber: 1, userId: payer.id, relationship: 'PRIMARY', state: 'ACCEPTED' });
    const pendingRead = await personaManager.as('manager').get(`/host/families/${family.id}`);
    expect(pendingRead.status).toBe(200);
    expect(pendingRead.body.data.family.state).toBe('PENDING');
    expect(pendingRead.body.data.family.allowedActions.invite).toEqual({ allowed: true, reasonCode: null });
    expect(pendingRead.body.data.family.allowedActions.add.allowed).toBe(false);

    const invitationService = require('../../src/services/family-invitation.service');
    const inviteContext = { tenantDb: ctx.tenant1Db, organizationId: ctx.tenant1.id, user: { id: payer.id } };
    const invitee = await invitationService.invite(inviteContext, family.id, {
      slotNumber: 2, email: member.email, relationship: 'CHILD',
    });
    await invitationService.decide({ tenantDb: ctx.tenant1Db, organizationId: ctx.tenant1.id, user: { id: member.id } }, invitee.invitationId, 'accept');
    const preparedDeskMember = await invitationService.addDeskMember({ tenantDb: ctx.tenant1Db, user: { id: personas.owner.user.id } }, family.id, {
      branchId: ctx.branch1.id, slotNumber: 3, relationship: 'CHILD',
      contactlessMember: { fullName: 'Initial Desk Family Member', noContact: true },
      deskConsent: { confirmed: true, note: 'Consent confirmed at the family desk.' },
    });
    expect(preparedDeskMember.state).toBe('DESK_CONSENTED');

    const quote = await familyPurchase.quote({ user: { id: payer.id }, tenantDb: ctx.tenant1Db }, { familyId: family.id, pricingOptionId: option.id });
    const checkout = await familyPurchase.checkout({ user: { id: payer.id }, tenantDb: ctx.tenant1Db }, {
      familyId: family.id, quoteId: quote.quoteId, idempotencyKey: `family-actions-checkout-${now}`,
    });
    await paymentService.verifyPayment(ctx.tenant1Db, checkout.payment.id, personas.owner.user.id, null);

    const ownerRead = await personaManager.as('owner').get(`/host/families/${family.id}`);
    const managerRead = await personaManager.as('manager').get(`/host/families/${family.id}`);
    expect(ownerRead.status).toBe(200);
    expect(managerRead.status).toBe(200);
    for (const result of [ownerRead, managerRead]) {
      expect(result.body.data.family.state).toBe('ACTIVE');
      expect(result.body.data.family.allowedActions.add).toEqual({ allowed: true, reasonCode: null });
      expect(result.body.data.family.allowedActions.invite).toEqual({ allowed: true, reasonCode: null });
      expect(result.body.data.family.allowedActions.refund).toEqual({ allowed: true, reasonCode: null });
      expect(result.body.data.family.allowedActions.cancel).toEqual({ allowed: true, reasonCode: null });
      expect(result.body.data.members.every((row) => Object.values(row.allowedActions).every((item) =>
        typeof item.allowed === 'boolean' && Object.hasOwn(item, 'reasonCode')))).toBe(true);
      const rosterMember = result.body.data.members.find((row) => row.slotNumber === 2);
      expect(rosterMember.allowedActions.replace).toEqual({ allowed: true, reasonCode: null });
      expect(rosterMember.allowedActions.freeze).toEqual({ allowed: true, reasonCode: null });
      expect(rosterMember.allowedActions.printCard).toEqual({ allowed: true, reasonCode: null });
    }

    const addInvite = await invitationService.invite(inviteContext, family.id, {
      slotNumber: 4, email: replacement.email, relationship: 'SIBLING',
    });
    await invitationService.decide({ tenantDb: ctx.tenant1Db, organizationId: ctx.tenant1.id, user: { id: replacement.id } }, addInvite.invitationId, 'accept');

    const addQuote = await personaManager.as('manager').post(`/host/families/${family.id}/members/add-quote`, {
      identityType: 'EXISTING_USER', slotNumber: 4, email: replacement.email, relationship: 'SIBLING',
    });
    expect(addQuote.status).toBe(200);
    const add = await personaManager.as('owner').post(`/host/families/${family.id}/members/add`, {
      quoteId: addQuote.body.data.quoteId, idempotencyKey: `family-actions-add-${now}`,
    });
    expect(add.status).toBe(200);
    await paymentService.verifyPayment(ctx.tenant1Db, add.body.data.payment.id, personas.owner.user.id, null);

    const renewQuote = await personaManager.as('manager').post(`/host/families/${family.id}/renew-quote`, { pricingOptionId: option.id });
    expect(renewQuote.status).toBe(200);
    const renew = await personaManager.as('owner').post(`/host/families/${family.id}/renew`, {
      quoteId: renewQuote.body.data.quoteId, idempotencyKey: `family-actions-renew-${now}`,
    });
    expect(renew.status).toBe(200);

    const desk = await personaManager.as('manager').post(`/host/families/${family.id}/members/contactless`, {
      slotNumber: 5, relationship: 'CHILD', contactlessMember: { fullName: 'Desk Family Member', noContact: true },
      deskConsent: { confirmed: true, note: 'Confirmed in person at family reception.' },
    });
    if (desk.status !== 201) throw new Error(`Desk preparation failed: ${JSON.stringify(desk.body)}`);
    const addedMemberId = add.body.data.familyMemberId;
    const printCard = await personaManager.as('owner').get(`/host/families/${family.id}/members/${addedMemberId}/print-card`);
    expect(printCard.status).toBe(200);

    const candidateInvite = await invitationService.invite(inviteContext, family.id, {
      slotNumber: 6, email: nextReplacement.email, relationship: 'SIBLING',
    });
    await invitationService.decide({ tenantDb: ctx.tenant1Db, organizationId: ctx.tenant1.id, user: { id: nextReplacement.id } }, candidateInvite.invitationId, 'accept');
    const originalMember = managerRead.body.data.members.find((row) => row.slotNumber === 2);
    const replacementPreview = await personaManager.as('manager').post(`/host/families/${family.id}/members/${originalMember.familyMemberId}/replace-preview`, {
      replacement: { identityType: 'EXISTING_USER', email: nextReplacement.email }, relationship: 'SIBLING',
    });
    expect(replacementPreview.status).toBe(200);
    const replace = await personaManager.as('owner').post(`/host/families/${family.id}/members/${originalMember.familyMemberId}/replace`, {
      quoteId: replacementPreview.body.data.quoteId, reason: 'Replace the family member by request.', idempotencyKey: `family-actions-replace-${now}`,
    });
    expect(replace.status).toBe(200);
    if (replace.body.data.payment?.id) await paymentService.verifyPayment(ctx.tenant1Db, replace.body.data.payment.id, personas.owner.user.id, null);
    const replacedMemberId = replace.body.data.familyMemberId;

    const removePreview = await personaManager.as('owner').post(`/host/families/${family.id}/members/${addedMemberId}/remove-preview`, {});
    expect(removePreview.status).toBe(200);
    const refundQuote = await personaManager.as('manager').get(`/host/families/${family.id}/refund-quote`);
    expect(refundQuote.status).toBe(200);

    const remove = await personaManager.as('manager').post(`/host/families/${family.id}/members/${addedMemberId}/remove`, {
      reason: 'Family member asked to leave.', idempotencyKey: `family-actions-remove-${now}`,
    });
    expect(remove.status).toBe(200);
    const freezeFrom = dateFromNow(0);
    const freezeTo = dateFromNow(4);
    const freeze = await personaManager.as('manager').post(`/host/families/${family.id}/members/${replacedMemberId}/freeze`, {
      freezeFrom, freezeTo, reason: 'Requested freeze for family member.',
    });
    expect(freeze.status).toBe(200);

    const primaryMemberId = ownerRead.body.data.members.find((row) => row.slotNumber === 1).familyMemberId;
    const freezePrimary = await personaManager.as('owner').post(`/host/families/${family.id}/members/${primaryMemberId}/freeze`, {
      freezeFrom, freezeTo, reason: 'Requested freeze for primary member.',
    });
    expect(freezePrimary.status).toBe(200);
    const initialDeskMemberId = ownerRead.body.data.members.find((row) => row.slotNumber === 3).familyMemberId;
    const freezeDesk = await personaManager.as('manager').post(`/host/families/${family.id}/members/${initialDeskMemberId}/freeze`, {
      freezeFrom, freezeTo, reason: 'Requested freeze for desk member.',
    });
    expect(freezeDesk.status).toBe(200);
    const frozenRead = await personaManager.as('manager').get(`/host/families/${family.id}`);
    expect(frozenRead.status).toBe(200);
    expect(frozenRead.body.data.family.state).toBe('FROZEN');
    expect(frozenRead.body.data.family.allowedActions.add).toEqual({ allowed: false, reasonCode: 'family_not_manageable' });
    expect(frozenRead.body.data.family.allowedActions.cancel).toEqual({ allowed: true, reasonCode: null });

    const cancel = await personaManager.as('manager').post(`/host/families/${family.id}/cancel`, { reason: 'Manager cancelled frozen family plan.' });
    expect([200, 202]).toContain(cancel.status);
    const cancelledRead = await personaManager.as('owner').get(`/host/families/${family.id}`);
    expect(cancelledRead.status).toBe(200);
    expect(cancelledRead.body.data.family.state).toBe('CANCELLED');
    expect(cancelledRead.body.data.family.allowedActions.add.allowed).toBe(false);
    expect(cancelledRead.body.data.family.allowedActions.invite.allowed).toBe(false);
    expect(cancelledRead.body.data.family.allowedActions.cancel.allowed).toBe(false);
    expect(cancelledRead.body.data.family.allowedActions.renew.allowed).toBe(false);
    expect(cancelledRead.body.data.family.allowedActions.replace.allowed).toBe(false);
    expect(cancelledRead.body.data.members.every((row) => row.allowedActions.printCard.allowed === false)).toBe(true);
  });
});
