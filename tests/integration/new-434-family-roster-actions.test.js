const { setupTestDatabases, teardownTestDatabases, setupPersonas } = require('../harness');
const { createUser, createBranch, makeBranchLive } = require('../harness/factories');
const { personaManager } = require('../harness/personas');
const paymentService = require('../../src/services/payment.service');
const { v4: uuid } = require('uuid');

const dateFromNow = (days, timezone = 'Asia/Karachi') => require('../../src/services/ledger.service')
  .computeBusinessDate(new Date(Date.now() + days * 86400000), timezone);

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
    expect(pendingRead.body.data.family.allowedActions.cancel).toEqual({ allowed: false, reasonCode: 'cancel_not_available' });
    const reportQuery = `?branchId=${ctx.branch1.id}&groupBy=status`;
    const legacyReport = await personaManager.as('manager').get(`/reports/families${reportQuery}`);
    const cmsReport = await personaManager.as('manager').get(`/host/reports/families${reportQuery}`);
    expect(legacyReport.status).toBe(200);
    expect(cmsReport.status).toBe(200);
    expect(cmsReport.body.data).toEqual(legacyReport.body.data);

    const invitationService = require('../../src/services/family-invitation.service');
    const inviteContext = { tenantDb: ctx.tenant1Db, organizationId: ctx.tenant1.id, user: { id: payer.id } };
    const invitee = await invitationService.invite(inviteContext, family.id, {
      slotNumber: 2, email: member.email, relationship: 'CHILD',
    });
    const notReady = await personaManager.as('manager').post('/host/families/staff/quote', {
      familyId: family.id, branchId: ctx.branch1.id, pricingOptionId: option.id,
    });
    expect(notReady.status).toBe(409);
    expect(notReady.body).toMatchObject({
      success: false,
      code: 'family_members_not_ready',
      message: 'Every family member must accept or provide desk consent before checkout.',
      error: {
        code: 'family_members_not_ready',
        message: 'Every family member must accept or provide desk consent before checkout.',
        details: { familyId: family.id, slots: [{ slotNumber: 2, state: 'INVITED' }] },
      },
    });
    await invitationService.decide({ tenantDb: ctx.tenant1Db, organizationId: ctx.tenant1.id, user: { id: member.id } }, invitee.invitationId, 'accept');
    const preparedDeskMember = await invitationService.addDeskMember({ tenantDb: ctx.tenant1Db, user: { id: personas.owner.user.id } }, family.id, {
      branchId: ctx.branch1.id, slotNumber: 3, relationship: 'CHILD',
      contactlessMember: { fullName: 'Initial Desk Family Member', noContact: true },
      deskConsent: { confirmed: true, note: 'Consent confirmed at the family desk.' },
    });
    expect(preparedDeskMember.state).toBe('DESK_CONSENTED');
    const pendingWithDesk = await personaManager.as('manager').get(`/host/families/${family.id}`);
    const pendingDeskRow = pendingWithDesk.body.data.members.find((row) => row.slotNumber === 3);
    expect(pendingWithDesk.body.data.family.allowedActions.invite).toEqual({ allowed: true, reasonCode: null });
    expect(pendingWithDesk.body.data.family.allowedActions.completeDeskIdentity).toEqual({ allowed: false, reasonCode: 'not_applicable' });
    expect(pendingDeskRow.allowedActions.completeDeskIdentity).toEqual({ allowed: true, reasonCode: null });
    expect(pendingDeskRow.allowedActions.freeze).toEqual({ allowed: false, reasonCode: 'family_not_active' });
    expect(pendingDeskRow.allowedActions.cancel).toEqual({ allowed: false, reasonCode: 'not_applicable' });
    expect(pendingDeskRow.allowedActions.refund).toEqual({ allowed: false, reasonCode: 'not_applicable' });

    const saleQuote = await personaManager.as('manager').post('/host/families/staff/quote', {
      familyId: family.id, branchId: ctx.branch1.id, pricingOptionId: option.id,
    });
    expect(saleQuote.status).toBe(200);
    const saleRequest = await personaManager.as('frontDesk').post('/actions/members.create', {
      branchId: ctx.branch1.id, idempotencyKey: `family-actions-sale-request-${now}`,
      payload: { familyQuoteId: saleQuote.body.data.quoteId },
    });
    expect(saleRequest.status).toBe(202);
    expect(saleRequest.body.data).toEqual({ status: 'PENDING', requestId: expect.any(String) });
    const saleApply = await personaManager.as('owner').post('/actions/members.create', {
      branchId: ctx.branch1.id, idempotencyKey: `family-actions-sale-direct-${now}`,
      payload: { familyQuoteId: saleQuote.body.data.quoteId },
    });
    expect(saleApply.status).toBe(200);
    expect(saleApply.body.data).toMatchObject({ status: 'EXECUTED', requestId: null, result: { payment: { id: expect.any(String) } } });
    expect(Object.keys(saleApply.body.data.result.bankInstructions).sort()).toEqual([
      'accountNumber', 'accountTitle', 'bankName', 'currency', 'iban', 'instructions', 'swiftCode',
    ]);
    await paymentService.verifyPayment(ctx.tenant1Db, saleApply.body.data.result.payment.id, personas.owner.user.id, null);
    const frontDeskPlans = await personaManager.as('frontDesk').get(`/host/family-plans?forSale=true&branchId=${ctx.branch1.id}`);
    expect(frontDeskPlans.status).toBe(200);
    expect(frontDeskPlans.body.data.plans.some((row) => row.id === familyPlan.id)).toBe(true);

    const ownerRead = await personaManager.as('owner').get(`/host/families/${family.id}`);
    const managerRead = await personaManager.as('manager').get(`/host/families/${family.id}`);
    expect(ownerRead.status).toBe(200);
    expect(managerRead.status).toBe(200);
    expect(managerRead.body.data.family.primaryName).toBe('Family Actions Payer');
    expect(managerRead.body.data.members.find((row) => row.slotNumber === 1).displayName).toBe('Family Actions Payer');
    expect(managerRead.body.data.members.find((row) => row.slotNumber === 2).displayName).toBe('Family Actions Member');
    expect(JSON.stringify(managerRead.body)).not.toMatch(/"(email|phone|phoneNumber|mobile)"/);
    for (const result of [ownerRead, managerRead]) {
      expect(result.body.data.family.state).toBe('ACTIVE');
      expect(result.body.data.family.allowedActions.add).toEqual({ allowed: true, reasonCode: null });
      expect(result.body.data.family.allowedActions.invite).toEqual({ allowed: true, reasonCode: null });
      expect(result.body.data.family.allowedActions.refund).toEqual({ allowed: true, reasonCode: null });
      expect(result.body.data.family.allowedActions.cancel).toEqual({ allowed: true, reasonCode: null });
      expect(result.body.data.family.allowedActions.completeDeskIdentity).toEqual({ allowed: false, reasonCode: 'not_applicable' });
      expect(result.body.data.family.allowedActions.freeze).toEqual({ allowed: false, reasonCode: 'not_applicable' });
      expect(result.body.data.members.every((row) => Object.values(row.allowedActions).every((item) =>
        typeof item.allowed === 'boolean' && Object.hasOwn(item, 'reasonCode')))).toBe(true);
      const rosterMember = result.body.data.members.find((row) => row.slotNumber === 2);
      expect(rosterMember.allowedActions.replace).toEqual({ allowed: true, reasonCode: null });
      expect(rosterMember.allowedActions.freeze).toEqual({ allowed: true, reasonCode: null });
      expect(rosterMember.allowedActions.printCard).toEqual({ allowed: true, reasonCode: null });
      expect(rosterMember.allowedActions.invite).toEqual({ allowed: false, reasonCode: 'not_applicable' });
      expect(rosterMember.allowedActions.completeDeskIdentity).toEqual({ allowed: false, reasonCode: 'member_not_ready' });
      expect(rosterMember.allowedActions.cancel).toEqual({ allowed: false, reasonCode: 'not_applicable' });
      expect(rosterMember.allowedActions.refund).toEqual({ allowed: false, reasonCode: 'not_applicable' });
    }

    const managerAssignment = await models.RoleAssignment.findOne({ where: { userId: personas.manager.user.id, status: 'ACTIVE' } });
    await models.AssignmentOverride.create({
      id: uuid(), assignmentId: managerAssignment.id, branchId: ctx.branch1.id,
      permissionKey: 'members.pii.view', effect: 'DENY', createdBy: personas.owner.user.id,
    });
    const { Tenant } = require('../../src/models/platform');
    await Tenant.increment('permissionVersion', { by: 1, where: { id: personas.owner.organizationId } });
    const noPiiDetail = await personaManager.as('manager').get(`/host/families/${family.id}`);
    const noPiiList = await personaManager.as('manager').get(`/host/families?branchId=${ctx.branch1.id}`);
    expect(noPiiDetail.status).toBe(200);
    expect(noPiiDetail.body.data.family.primaryName).toBeNull();
    expect(noPiiDetail.body.data.members.every((row) => row.displayName === null)).toBe(true);
    expect(noPiiList.status).toBe(200);
    expect(noPiiList.body.data.families.find((row) => row.id === family.id).primaryName).toBeNull();
    expect(JSON.stringify({ detail: noPiiDetail.body, list: noPiiList.body }))
      .not.toMatch(/Family Actions Payer|Family Actions Member|family-actions-payer|family-actions-member/);
    expect(JSON.stringify({ detail: noPiiDetail.body, list: noPiiList.body }))
      .not.toMatch(/"(email|phone|phoneNumber|mobile)"/);
    await models.AssignmentOverride.create({
      id: uuid(), assignmentId: managerAssignment.id, branchId: ctx.branch1.id,
      permissionKey: 'members.create.direct', effect: 'DENY', createdBy: personas.owner.user.id,
    });
    await Tenant.increment('permissionVersion', { by: 1, where: { id: personas.owner.organizationId } });

    const addInvite = await invitationService.invite(inviteContext, family.id, {
      slotNumber: 4, email: replacement.email, relationship: 'SIBLING',
    });
    await invitationService.decide({ tenantDb: ctx.tenant1Db, organizationId: ctx.tenant1.id, user: { id: replacement.id } }, addInvite.invitationId, 'accept');

    const addQuote = await personaManager.as('manager').post(`/host/families/${family.id}/members/add-quote`, {
      identityType: 'EXISTING_USER', slotNumber: 4, email: replacement.email, relationship: 'SIBLING',
    });
    expect(addQuote.status).toBe(200);
    const addRequest = await personaManager.as('manager').post('/actions/members.create', {
      branchId: ctx.branch1.id, idempotencyKey: `family-actions-add-request-${now}`,
      payload: { familyMemberAddQuoteId: addQuote.body.data.quoteId },
    });
    expect(addRequest.status).toBe(202);
    expect(addRequest.body.data).toEqual({ status: 'PENDING', requestId: expect.any(String) });
    const add = await personaManager.as('owner').post('/actions/members.create', {
      branchId: ctx.branch1.id, idempotencyKey: `family-actions-add-${now}`,
      payload: { familyMemberAddQuoteId: addQuote.body.data.quoteId },
    });
    expect(add.status).toBe(200);
    expect(add.body.data).toMatchObject({ status: 'EXECUTED', requestId: null, result: { payment: { id: expect.any(String) } } });
    expect(Object.keys(add.body.data.result.bankInstructions).sort()).toEqual([
      'accountNumber', 'accountTitle', 'bankName', 'currency', 'iban', 'instructions', 'swiftCode',
    ]);
    await paymentService.verifyPayment(ctx.tenant1Db, add.body.data.result.payment.id, personas.owner.user.id, null);

    const renewQuote = await personaManager.as('manager').post(`/host/families/${family.id}/renew-quote`, { pricingOptionId: option.id });
    expect(renewQuote.status).toBe(200);
    const renew = await personaManager.as('owner').post(`/host/families/${family.id}/renew`, {
      quoteId: renewQuote.body.data.quoteId, idempotencyKey: `family-actions-renew-${now}`,
    });
    expect(renew.status).toBe(200);
    expect(Object.keys(renew.body.data.bankInstructions).sort()).toEqual([
      'accountNumber', 'accountTitle', 'bankName', 'currency', 'iban', 'instructions', 'swiftCode',
    ]);

    const desk = await personaManager.as('owner').post(`/host/families/${family.id}/members/contactless`, {
      slotNumber: 5, relationship: 'CHILD', contactlessMember: { fullName: 'Desk Family Member', noContact: true },
      deskConsent: { confirmed: true, note: 'Confirmed in person at family reception.' },
    });
    if (desk.status !== 201) throw new Error(`Desk preparation failed: ${JSON.stringify(desk.body)}`);
    const addedMemberId = add.body.data.result.familyMemberId;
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
    const replaceRequest = await personaManager.as('manager').post('/actions/members.create', {
      branchId: ctx.branch1.id, idempotencyKey: `family-actions-replace-request-${now}`,
      payload: { familyMemberReplaceQuoteId: replacementPreview.body.data.quoteId, reason: 'Replace the member by request.' },
    });
    expect(replaceRequest.status).toBe(202);
    expect(replaceRequest.body.data).toEqual({ status: 'PENDING', requestId: expect.any(String) });
    const replace = await personaManager.as('owner').post('/actions/members.create', {
      branchId: ctx.branch1.id, idempotencyKey: `family-actions-replace-${now}`,
      payload: { familyMemberReplaceQuoteId: replacementPreview.body.data.quoteId, reason: 'Replace the member by request.' },
    });
    expect(replace.status).toBe(200);
    expect(replace.body.data).toMatchObject({ status: 'EXECUTED', requestId: null, result: { payment: null } });
    expect(replace.body.data.result).not.toHaveProperty('bankInstructions');
    const replacedMemberId = replace.body.data.result.familyMemberId;

    const removePreview = await personaManager.as('owner').post(`/host/families/${family.id}/members/${addedMemberId}/remove-preview`, {});
    expect(removePreview.status).toBe(200);
    const refundQuote = await personaManager.as('manager').get(`/host/families/${family.id}/refund-quote`);
    expect(refundQuote.status).toBe(200);

    const remove = await personaManager.as('manager').post(`/host/families/${family.id}/members/${addedMemberId}/remove`, {
      reason: 'Family member asked to leave.', idempotencyKey: `family-actions-remove-${now}`,
    });
    expect(remove.status).toBe(200);
    const freezeFrom = dateFromNow(0);
    const freezeTo = dateFromNow(5);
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
    expect(frozenRead.body.data.family.allowedActions.freeze).toEqual({ allowed: false, reasonCode: 'not_applicable' });
    expect(frozenRead.body.data.family.allowedActions.refund).toEqual({ allowed: true, reasonCode: null });
    expect(frozenRead.body.data.members.every((row) => row.allowedActions.cancel.reasonCode === 'not_applicable'
      && row.allowedActions.refund.reasonCode === 'not_applicable')).toBe(true);

    const cancel = await personaManager.as('manager').post(`/host/families/${family.id}/cancel`, { reason: 'Manager cancelled frozen family plan.' });
    expect([200, 202]).toContain(cancel.status);
    const cancelledRead = await personaManager.as('owner').get(`/host/families/${family.id}`);
    expect(cancelledRead.status).toBe(200);
    expect(cancelledRead.body.data.family.state).toBe('CANCELLED');
    expect(cancelledRead.body.data.family.allowedActions.add.allowed).toBe(false);
    expect(cancelledRead.body.data.family.allowedActions.invite.allowed).toBe(false);
    expect(cancelledRead.body.data.family.allowedActions.cancel.allowed).toBe(false);
    expect(cancelledRead.body.data.family.allowedActions.cancel.reasonCode).toBe('cancel_not_available');
    expect(cancelledRead.body.data.family.allowedActions.refund).toEqual({ allowed: true, reasonCode: null });
    expect(cancelledRead.body.data.family.allowedActions.renew.allowed).toBe(false);
    expect(cancelledRead.body.data.family.allowedActions.replace.allowed).toBe(false);
    expect(cancelledRead.body.data.members.every((row) => row.allowedActions.printCard.allowed === false)).toBe(true);
  });

  test('a paid PENDING family advertises staff cancellation when the cancel route accepts it', async () => {
    const models = ctx.tenant1Db.models;
    const now = Date.now();
    const payer = await createUser({ role: 'MEMBER', email: `family-pending-cancel-${now}@gymsera.test`, fullName: 'Pending Family Payer' });
    const familyPlan = await models.FamilyMembershipPlan.findOne({ where: { branchId: ctx.branch1.id, status: 'ACTIVE' }, order: [['id', 'ASC']] });
    const plan = await models.MembershipPlan.findOne({ where: { branchId: ctx.branch1.id, status: 'ACTIVE' }, order: [['id', 'ASC']] });
    expect(familyPlan).toBeTruthy();
    expect(plan).toBeTruthy();
    const subscription = await models.MemberSubscription.create({
      userId: payer.id, membershipPlanId: plan.id, branchId: ctx.branch1.id, status: 'PENDING',
      startDate: dateFromNow(0), endDate: dateFromNow(30),
    });
    const payment = await models.Payment.create({
      userId: payer.id, branchId: ctx.branch1.id, paymentFor: 'MEMBERSHIP', referenceEntityId: subscription.id,
      amount: '1000.00', currency: 'PKR', method: 'BANK_TRANSFER', status: 'PENDING', businessDate: dateFromNow(0),
    });
    const family = await models.FamilySubscription.create({
      branchId: ctx.branch1.id, familyPlanId: familyPlan.id, primaryUserId: payer.id, payerUserId: payer.id,
      status: 'PENDING', paymentId: payment.id, priceSnapshot: {},
    });
    await models.FamilyMember.create({
      familySubscriptionId: family.id, branchId: ctx.branch1.id, slotNumber: 1, userId: payer.id,
      memberSubscriptionId: subscription.id, relationship: 'PRIMARY', state: 'ACCEPTED',
    });

    const before = await personaManager.as('manager').get(`/host/families/${family.id}`);
    expect(before.status).toBe(200);
    expect(before.body.data.family.state).toBe('PENDING');
    expect(before.body.data.family.allowedActions.cancel).toEqual({ allowed: true, reasonCode: null });
    const cancel = await personaManager.as('manager').post(`/host/families/${family.id}/cancel`, {
      reason: 'Cancel this unpaid pending family sale.',
    });
    expect([200, 202]).toContain(cancel.status);
    expect(cancel.body.data.status).toMatch(/^(EXECUTED|PENDING)$/);
  });

  test('family roster routes hide out-of-branch families and keep 403 for missing permissions on a visible branch', async () => {
    const now = Date.now();
    const models = ctx.tenant1Db.models;
    const otherBranch = await createBranch(ctx.tenant1Db, ctx.branch1.businessId, { branchName: `Family hidden ${now}` });
    const plan = await models.MembershipPlan.create({
      businessId: otherBranch.businessId, branchId: otherBranch.id, name: `Family scope ${now}`,
      price: '3000.00', joiningFee: 0, securityFee: 0, durationType: 'MONTHLY', durationValue: 1,
      status: 'ACTIVE', isPublic: true, isDeactivated: false, audience: 'EVERYONE', freezeLimitDays: 10,
    });
    const option = await models.MembershipPricingOption.create({
      membershipPlanId: plan.id, durationUnit: 'MONTH', durationValue: 1, membershipType: 'FAMILY',
      label: `Family scope option ${now}`, price: '5000.00', status: 'ACTIVE',
    });
    const familyPlan = await models.FamilyMembershipPlan.create({
      branchId: otherBranch.id, pricingOptionId: option.id, name: `Family scope plan ${now}`,
      capacity: 4, minMembers: 2, maxMembers: 4, pricingMethod: 'PRIMARY_PLUS_PER_ADDITIONAL',
      pricingRules: [{ durationUnit: 'MONTH', durationValue: 1, primaryAmount: 3000, perAdditionalAmount: 1000 }],
      status: 'ACTIVE',
    });
    const inaccessiblePayer = await createUser({ role: 'MEMBER', email: `family-scope-hidden-${now}@gymsera.test` });
    const hiddenFamily = await models.FamilySubscription.create({
      branchId: otherBranch.id, familyPlanId: familyPlan.id, primaryUserId: inaccessiblePayer.id,
      payerUserId: inaccessiblePayer.id, status: 'PENDING', priceSnapshot: {},
    });
    await models.FamilyMember.create({
      familySubscriptionId: hiddenFamily.id, branchId: otherBranch.id, slotNumber: 1,
      userId: inaccessiblePayer.id, relationship: 'PRIMARY', state: 'ACCEPTED',
    });

    expect((await personaManager.as('manager').get(`/host/families?branchId=${otherBranch.id}`)).status).toBe(404);
    expect((await personaManager.as('manager').get(`/host/families/${hiddenFamily.id}`)).status).toBe(404);
    expect((await personaManager.as('manager').post(`/host/families/${hiddenFamily.id}/cancel`, { reason: 'No longer needed.' })).status).toBe(404);

    const managerAssignment = await models.RoleAssignment.findOne({ where: { userId: personas.manager.user.id, status: 'ACTIVE' } });
    await models.AssignmentOverride.bulkCreate([
      { id: uuid(), assignmentId: managerAssignment.id, branchId: ctx.branch1.id, permissionKey: 'family.view', effect: 'DENY', createdBy: personas.owner.user.id },
      { id: uuid(), assignmentId: managerAssignment.id, branchId: ctx.branch1.id, permissionKey: 'subscriptions.cancel', effect: 'DENY', createdBy: personas.owner.user.id },
    ]);
    const { Tenant } = require('../../src/models/platform');
    await Tenant.increment('permissionVersion', { by: 1, where: { id: personas.owner.organizationId } });
    const visibleFamily = await models.FamilySubscription.create({
      branchId: ctx.branch1.id, familyPlanId: familyPlan.id, primaryUserId: inaccessiblePayer.id,
      payerUserId: inaccessiblePayer.id, status: 'PENDING', priceSnapshot: {},
    });
    await models.FamilyMember.create({
      familySubscriptionId: visibleFamily.id, branchId: ctx.branch1.id, slotNumber: 1,
      userId: inaccessiblePayer.id, relationship: 'PRIMARY', state: 'ACCEPTED',
    });
    expect((await personaManager.as('manager').get(`/host/families?branchId=${ctx.branch1.id}`)).status).toBe(403);
    expect((await personaManager.as('manager').get(`/host/families/${visibleFamily.id}`)).status).toBe(403);
    expect((await personaManager.as('manager').post(`/host/families/${visibleFamily.id}/cancel`, { reason: 'No longer needed.' })).status).toBe(403);
  });
});
