const { setupTestDatabases, teardownTestDatabases, setupPersonas } = require('../harness');
const { createUser } = require('../harness/factories');
const { personaManager } = require('../harness/personas');
const { v4: uuid } = require('uuid');

describe('NEW-434 staff family quote PII serialization', () => {
  let harness;
  let personas;
  let ctx;
  let option;
  let familyPlan;
  let fullFamilyPlan;

  beforeAll(async () => {
    harness = await setupTestDatabases();
    personas = await setupPersonas(harness);
    ctx = require('../harness/personas').personaManager.context;
    const models = ctx.tenant1Db.models;
    const plan = await models.MembershipPlan.create({
      businessId: ctx.branch1.businessId, branchId: ctx.branch1.id, name: 'Family PII Test',
      price: '3000.00', joiningFee: 0, securityFee: 0, durationType: 'MONTHLY', durationValue: 1,
      status: 'ACTIVE', isPublic: true, isDeactivated: false, audience: 'EVERYONE', freezeLimitDays: 10,
    });
    option = await models.MembershipPricingOption.create({
      membershipPlanId: plan.id, durationUnit: 'MONTH', durationValue: 1, membershipType: 'FAMILY',
      label: 'Family PII monthly', price: '5000.00', status: 'ACTIVE',
    });
    familyPlan = await models.FamilyMembershipPlan.create({
      branchId: ctx.branch1.id, pricingOptionId: option.id, name: 'Family PII Plan', capacity: 4,
      minMembers: 2, maxMembers: 4, allowUnderfilledActivation: true,
      pricingMethod: 'PRIMARY_PLUS_PER_ADDITIONAL',
      pricingRules: [{ durationUnit: 'MONTH', durationValue: 1, primaryAmount: 3000, perAdditionalAmount: 1000 }],
      status: 'ACTIVE',
    });
    fullFamilyPlan = await models.FamilyMembershipPlan.create({
      branchId: ctx.branch1.id, pricingOptionId: option.id, name: 'Family PII Full Plan', capacity: 4,
      minMembers: 2, maxMembers: 4, allowUnderfilledActivation: false,
      pricingMethod: 'PRIMARY_PLUS_PER_ADDITIONAL',
      pricingRules: [{ durationUnit: 'MONTH', durationValue: 1, primaryAmount: 3000, perAdditionalAmount: 1000 }],
      status: 'ACTIVE',
    });

    const managerAssignment = await models.RoleAssignment.findOne({ where: { userId: personas.manager.user.id, status: 'ACTIVE' } });
    await models.AssignmentOverride.bulkCreate([
      { id: uuid(), assignmentId: managerAssignment.id, branchId: ctx.branch1.id, permissionKey: 'members.create.direct', effect: 'ALLOW', createdBy: personas.owner.user.id },
      { id: uuid(), assignmentId: managerAssignment.id, branchId: ctx.branch1.id, permissionKey: 'members.pii.view', effect: 'DENY', createdBy: personas.owner.user.id },
      { id: uuid(), assignmentId: managerAssignment.id, branchId: ctx.branch1.id, permissionKey: 'subscriptions.discount.apply', effect: 'DENY', createdBy: personas.owner.user.id },
    ]);
    const { Tenant } = require('../../src/models/platform');
    await Tenant.increment('permissionVersion', { by: 1, where: { id: personas.owner.organizationId } });
  });

  afterAll(async () => { await teardownTestDatabases(); });

  const createQuotedFamily = async (actorName, index) => {
    const now = `${Date.now()}-${index}`;
    const payer = await createUser({ role: 'MEMBER', email: `family-pii-payer-${actorName}-${now}@gymsera.test`, fullName: `PII Payer ${actorName} ${index}` });
    const member = await createUser({ role: 'MEMBER', email: `family-pii-member-${actorName}-${now}@gymsera.test`, fullName: `PII Member ${actorName} ${index}` });
    const models = ctx.tenant1Db.models;
    const family = await models.FamilySubscription.create({
      branchId: ctx.branch1.id, familyPlanId: familyPlan.id, primaryUserId: payer.id, payerUserId: payer.id,
      status: 'PENDING', priceSnapshot: {},
    });
    await models.FamilyMember.bulkCreate([
      { familySubscriptionId: family.id, branchId: ctx.branch1.id, slotNumber: 1, userId: payer.id, relationship: 'PRIMARY', state: 'ACCEPTED' },
      { familySubscriptionId: family.id, branchId: ctx.branch1.id, slotNumber: 2, userId: member.id, relationship: 'CHILD', state: 'ACCEPTED' },
    ]);
    const quote = await personaManager.as(actorName).post('/host/families/staff/quote', {
      familyId: family.id, branchId: ctx.branch1.id, pricingOptionId: option.id,
    });
    expect(quote.status).toBe(200);
    return { family, payer, member, quote, payerName: payer.fullName, memberName: member.fullName };
  };

  const expectNames = (body, names) => {
    const text = JSON.stringify(body);
    for (const name of names) expect(text).toContain(name);
  };
  const expectRedacted = (body, names) => {
    const text = JSON.stringify(body);
    for (const name of names) expect(text).not.toContain(name);
  };

  test('redacts denied callers from quote, staff checkout, action result, and returned invoice lines without mutating records', async () => {
    const staffCheckoutCase = await createQuotedFamily('manager', 'staff-denied');
    expect(staffCheckoutCase.quote.body.data.lines.every((line) => line.memberName === null)).toBe(true);
    expectRedacted(staffCheckoutCase.quote.body, [staffCheckoutCase.payerName, staffCheckoutCase.memberName]);
    const savedQuote = await ctx.tenant1Db.models.MembershipPriceQuote.findOne({ where: { quoteId: staffCheckoutCase.quote.body.data.quoteId } });
    expect(savedQuote.lines.some((line) => line.memberName === staffCheckoutCase.memberName)).toBe(true);
    expect(savedQuote.pricingSnapshot.memberPrices.some((row) => row.memberName === staffCheckoutCase.memberName)).toBe(true);

    const staffCheckout = await personaManager.as('manager').post('/host/families/staff', {
      quoteId: staffCheckoutCase.quote.body.data.quoteId, idempotencyKey: `family-pii-staff-${Date.now()}`,
    });
    expect(staffCheckout.status).toBe(200);
    expectRedacted(staffCheckout.body, [staffCheckoutCase.payerName, staffCheckoutCase.memberName]);
    expect(staffCheckout.body.data.invoice.lines.every((line) => line.snapshot.memberName === null)).toBe(true);
    const savedInvoiceLines = await ctx.tenant1Db.models.InvoiceLine.findAll({ where: { invoiceId: staffCheckout.body.data.invoice.id } });
    expect(savedInvoiceLines.some((line) => line.snapshot.memberName === staffCheckoutCase.memberName)).toBe(true);

    const actionCase = await createQuotedFamily('manager', 'action-denied');
    expect(actionCase.quote.body.data.lines.every((line) => line.memberName === null)).toBe(true);
    const actionResult = await personaManager.as('manager').post('/actions/members.create', {
      branchId: ctx.branch1.id, idempotencyKey: `family-pii-action-${Date.now()}`,
      payload: { familyQuoteId: actionCase.quote.body.data.quoteId },
    });
    expect(actionResult.status).toBe(200);
    expectRedacted(actionResult.body, [actionCase.payerName, actionCase.memberName]);
    expect(actionResult.body.data.result.family.priceSnapshot.memberPrices.every((row) => row.memberName === null)).toBe(true);
    expect(actionResult.body.data.result.invoice.lines.every((line) => line.snapshot.memberName === null)).toBe(true);
  });

  test('keeps names in quote and follow-up responses for callers with branch PII permission', async () => {
    const staffCheckoutCase = await createQuotedFamily('owner', 'staff-granted');
    expectNames(staffCheckoutCase.quote.body, [staffCheckoutCase.payerName, staffCheckoutCase.memberName]);
    const staffCheckout = await personaManager.as('owner').post('/host/families/staff', {
      quoteId: staffCheckoutCase.quote.body.data.quoteId, idempotencyKey: `family-pii-owner-staff-${Date.now()}`,
    });
    expect(staffCheckout.status).toBe(200);
    expectNames(staffCheckout.body, [staffCheckoutCase.payerName, staffCheckoutCase.memberName]);
    expect(staffCheckout.body.data.invoice.lines.some((line) => line.snapshot.memberName === staffCheckoutCase.memberName)).toBe(true);

    const actionCase = await createQuotedFamily('owner', 'action-granted');
    expectNames(actionCase.quote.body, [actionCase.payerName, actionCase.memberName]);
    const actionResult = await personaManager.as('owner').post('/actions/members.create', {
      branchId: ctx.branch1.id, idempotencyKey: `family-pii-owner-action-${Date.now()}`,
      payload: { familyQuoteId: actionCase.quote.body.data.quoteId },
    });
    expect(actionResult.status).toBe(200);
    expectNames(actionResult.body, [actionCase.payerName, actionCase.memberName]);
    expect(actionResult.body.data.result.invoice.lines.some((line) => line.snapshot.memberName === actionCase.memberName)).toBe(true);
  });


  test('prevalidates undersized drafts and returns resumable idempotent state after invitation creation', async () => {
    const models = ctx.tenant1Db.models;
    const beforeFamilies = await models.FamilySubscription.count();
    const beforeInvitations = await models.FamilyInvitation.count();
    const undersizedPayer = await createUser({ role: 'MEMBER', email: `family-atomic-small-${Date.now()}@gymsera.test`, fullName: 'Undersized Family Payer' });
    const undersized = await personaManager.as('owner').post('/host/families/staff/quote', {
      branchId: ctx.branch1.id, familyPlanId: familyPlan.id, pricingOptionId: option.id, primaryMemberId: undersizedPayer.id,
    });
    expect(undersized.status).toBe(409);
    expect(undersized.body.error.code).toBe('family_minimum_not_met');
    expect(await models.FamilySubscription.count()).toBe(beforeFamilies);
    expect(await models.FamilyInvitation.count()).toBe(beforeInvitations);

    const fullPayer = await createUser({ role: 'MEMBER', email: `family-atomic-full-${Date.now()}@gymsera.test`, fullName: 'Full Family Payer' });
    const fullInvitee = await createUser({ role: 'MEMBER', email: `family-atomic-full-invitee-${Date.now()}@gymsera.test`, fullName: 'Full Family Invitee' });
    const underfilledOff = await personaManager.as('owner').post('/host/families/staff/quote', {
      branchId: ctx.branch1.id, familyPlanId: fullFamilyPlan.id, pricingOptionId: option.id, primaryMemberId: fullPayer.id,
      members: [{ identityType: 'EXISTING_USER', slotNumber: 2, email: fullInvitee.email, relationship: 'CHILD' }],
    });
    expect(underfilledOff.status).toBe(409);
    expect(underfilledOff.body.error.code).toBe('family_minimum_not_met');
    expect(await models.FamilySubscription.count()).toBe(beforeFamilies);
    expect(await models.FamilyInvitation.count()).toBe(beforeInvitations);

    const undersizedDraftPayer = await createUser({ role: 'MEMBER', email: `family-atomic-resume-${Date.now()}@gymsera.test`, fullName: 'Resumable Family Payer' });
    const undersizedDraft = await models.FamilySubscription.create({
      branchId: ctx.branch1.id, familyPlanId: familyPlan.id, primaryUserId: undersizedDraftPayer.id, payerUserId: undersizedDraftPayer.id,
      status: 'PENDING', priceSnapshot: {},
    });
    await models.FamilyMember.create({ familySubscriptionId: undersizedDraft.id, branchId: ctx.branch1.id, slotNumber: 1, userId: undersizedDraftPayer.id, relationship: 'PRIMARY', state: 'ACCEPTED' });
    const reQuote = await personaManager.as('owner').post('/host/families/staff/quote', {
      familyId: undersizedDraft.id, branchId: ctx.branch1.id, pricingOptionId: option.id,
    });
    expect(reQuote.status).toBe(409);
    expect(reQuote.body.error.code).toBe('family_minimum_not_met');
    expect(reQuote.body.error.details).toEqual({ familyId: undersizedDraft.id, slots: [] });

    const payer = await createUser({ role: 'MEMBER', email: `family-atomic-payer-${Date.now()}@gymsera.test`, fullName: 'Atomic Family Payer' });
    const invitee = await createUser({ role: 'MEMBER', email: `family-atomic-invitee-${Date.now()}@gymsera.test`, fullName: 'Atomic Family Invitee' });
    const first = await personaManager.as('owner').post('/host/families/staff/quote', {
      branchId: ctx.branch1.id, familyPlanId: familyPlan.id, pricingOptionId: option.id, primaryMemberId: payer.id,
      members: [{ identityType: 'EXISTING_USER', slotNumber: 2, email: invitee.email, relationship: 'CHILD' }],
    });
    expect(first.status).toBe(409);
    expect(first.body.error.code).toBe('family_members_not_ready');
    const familyId = first.body.error.details.familyId;
    expect(first.body.error.details.slots).toEqual([{ slotNumber: 2, state: 'INVITED' }]);
    const invitationsAfterFirst = await models.FamilyInvitation.count({ where: { familySubscriptionId: familyId } });
    const membersAfterFirst = await models.FamilyMember.count({ where: { familySubscriptionId: familyId } });
    expect(invitationsAfterFirst).toBe(1);
    expect(membersAfterFirst).toBe(2);

    const retry = await personaManager.as('owner').post('/host/families/staff/quote', {
      familyId, branchId: ctx.branch1.id, pricingOptionId: option.id,
      members: [{ identityType: 'EXISTING_USER', slotNumber: 2, email: invitee.email, relationship: 'CHILD' }],
    });
    expect(retry.status).toBe(409);
    expect(retry.body.error.details).toEqual({ familyId, slots: [{ slotNumber: 2, state: 'INVITED' }] });
    expect(await models.FamilyInvitation.count({ where: { familySubscriptionId: familyId } })).toBe(invitationsAfterFirst);
    expect(await models.FamilyMember.count({ where: { familySubscriptionId: familyId } })).toBe(membersAfterFirst);
  });


  test('post-persistence errors lock every occupied person slot, exclude released slots, and replay without duplicates', async () => {
    const models = ctx.tenant1Db.models;
    const payer = await createUser({ role: 'MEMBER', email: `family-slot-lock-payer-${Date.now()}@gymsera.test`, fullName: 'Slot Lock Payer' });
    const accepted = await createUser({ role: 'MEMBER', email: `family-slot-lock-accepted-${Date.now()}@gymsera.test`, fullName: 'Slot Lock Accepted' });
    const desk = await createUser({ role: 'MEMBER', email: `family-slot-lock-desk-${Date.now()}@gymsera.test`, fullName: 'Slot Lock Desk' });
    await desk.update({ contactless: true, loginDisabled: true, phone: null });
    const declined = await createUser({ role: 'MEMBER', email: `family-slot-lock-declined-${Date.now()}@gymsera.test`, fullName: 'Slot Lock Declined' });
    const family = await models.FamilySubscription.create({
      branchId: ctx.branch1.id, familyPlanId: familyPlan.id, primaryUserId: payer.id, payerUserId: payer.id,
      status: 'PENDING', priceSnapshot: {},
    });
    const roster = await models.FamilyMember.bulkCreate([
      { familySubscriptionId: family.id, branchId: ctx.branch1.id, slotNumber: 1, userId: payer.id, relationship: 'PRIMARY', state: 'ACCEPTED' },
      { familySubscriptionId: family.id, branchId: ctx.branch1.id, slotNumber: 2, userId: accepted.id, relationship: 'CHILD', state: 'ACCEPTED' },
      { familySubscriptionId: family.id, branchId: ctx.branch1.id, slotNumber: 3, contactlessMemberId: desk.id, relationship: 'OTHER', state: 'DESK_CONSENTED' },
      { familySubscriptionId: family.id, branchId: ctx.branch1.id, slotNumber: 4, userId: declined.id, relationship: 'SPOUSE', state: 'DECLINED' },
    ]);
    const now = new Date();
    await models.FamilyMemberConsent.create({
      familySubscriptionId: family.id, familyMemberId: roster[2].id, contactlessMemberId: desk.id,
      confirmedByUserId: personas.owner.user.id, method: 'IN_PERSON', scope: 'FAMILY_MEMBERSHIP',
      consentTextVersionHash: 'a'.repeat(64), confirmationNote: 'Desk consent recorded for this family member.',
      confirmedAt: now, createdByUserId: personas.owner.user.id,
    });
    await models.FamilyInvitation.create({
      familySubscriptionId: family.id, familyMemberId: roster[1].id, recipientUserId: accepted.id,
      contactType: 'EMAIL', status: 'ACCEPTED', expiresAt: new Date(Date.now() + 86400000), acceptedAt: now,
      acceptedByUserId: accepted.id, invitedByUserId: payer.id,
    });
    await models.FamilyInvitation.create({
      familySubscriptionId: family.id, familyMemberId: roster[3].id, recipientUserId: declined.id,
      contactType: 'EMAIL', status: 'DECLINED', expiresAt: new Date(Date.now() + 86400000), invitedByUserId: payer.id,
    });

    const members = [
      { identityType: 'EXISTING_USER', slotNumber: 2, email: accepted.email, relationship: 'CHILD' },
      { identityType: 'CONTACTLESS', slotNumber: 3, relationship: 'OTHER', contactlessMember: { fullName: desk.fullName, noContact: true }, deskConsent: { confirmed: true, note: 'Desk consent recorded for this family member.' } },
    ];
    const quoteWithInvalidConcession = () => personaManager.as('manager').post('/host/families/staff/quote', {
      familyId: family.id, branchId: ctx.branch1.id, pricingOptionId: option.id, members,
      concession: { type: 'PERCENT', value: 5, reason: 'Test a post-persistence authorization failure.' },
    });
    const first = await quoteWithInvalidConcession();
    expect(first.status).toBe(403);
    expect(first.body.error.details).toEqual({
      familyId: family.id,
      slots: [{ slotNumber: 2, state: 'ACCEPTED' }, { slotNumber: 3, state: 'DESK_CONSENTED' }],
    });
    const familyMembersAfterFirst = await models.FamilyMember.count({ where: { familySubscriptionId: family.id } });
    const invitationsAfterFirst = await models.FamilyInvitation.count({ where: { familySubscriptionId: family.id } });
    expect(familyMembersAfterFirst).toBe(4);
    expect(invitationsAfterFirst).toBe(2);

    const retry = await quoteWithInvalidConcession();
    expect(retry.status).toBe(403);
    expect(retry.body.error.details).toEqual(first.body.error.details);
    expect(await models.FamilyMember.count({ where: { familySubscriptionId: family.id } })).toBe(familyMembersAfterFirst);
    expect(await models.FamilyInvitation.count({ where: { familySubscriptionId: family.id } })).toBe(invitationsAfterFirst);
  });

  test('discards an unpaid draft idempotently, revokes invitations, releases slots, and permits a fresh quote', async () => {
    const models = ctx.tenant1Db.models;
    const payer = await createUser({ role: 'MEMBER', email: `family-discard-payer-${Date.now()}@gymsera.test`, fullName: 'Discard Payer' });
    const invitee = await createUser({ role: 'MEMBER', email: `family-discard-invitee-${Date.now()}@gymsera.test`, fullName: 'Discard Invitee' });
    const desk = await createUser({ role: 'MEMBER', email: `family-discard-desk-${Date.now()}@gymsera.test`, fullName: 'Discard Desk' });
    await desk.update({ contactless: true, loginDisabled: true, phone: null });
    const family = await models.FamilySubscription.create({
      branchId: ctx.branch1.id, familyPlanId: familyPlan.id, primaryUserId: payer.id, payerUserId: payer.id,
      status: 'PENDING', priceSnapshot: {},
    });
    const rows = await models.FamilyMember.bulkCreate([
      { familySubscriptionId: family.id, branchId: ctx.branch1.id, slotNumber: 1, userId: payer.id, relationship: 'PRIMARY', state: 'ACCEPTED' },
      { familySubscriptionId: family.id, branchId: ctx.branch1.id, slotNumber: 2, userId: invitee.id, relationship: 'CHILD', state: 'INVITED' },
      { familySubscriptionId: family.id, branchId: ctx.branch1.id, slotNumber: 3, contactlessMemberId: desk.id, relationship: 'OTHER', state: 'DESK_CONSENTED' },
    ]);
    const invitation = await models.FamilyInvitation.create({
      familySubscriptionId: family.id, familyMemberId: rows[1].id, recipientUserId: invitee.id,
      contactType: 'EMAIL', status: 'INVITED', expiresAt: new Date(Date.now() + 86400000), invitedByUserId: payer.id,
    });
    await require('../../src/services/family-tenant-link.service').rememberFamilyRoster({ tenantDb: ctx.tenant1Db, familyId: family.id });
    const managerAssignment = await models.RoleAssignment.findOne({ where: { userId: personas.manager.user.id, status: 'ACTIVE' } });
    const directGrant = await models.AssignmentOverride.findOne({ where: { assignmentId: managerAssignment.id, branchId: ctx.branch1.id, permissionKey: 'members.create.direct', effect: 'ALLOW' } });
    await directGrant.update({ effect: 'DENY' }); // Request-tier members.create remains sufficient.
    const mail = require('../harness/mail-fake').installMailFake();
    const beforeMail = mail.sent.length;
    const beforeInvoices = await models.Invoice.count();
    const beforeLedgerDays = await models.LedgerDay.count();
    const beforeLedgerAdjustments = await models.LedgerAdjustment.count();
    const discarded = await personaManager.as('manager').post(`/host/families/staff/${family.id}/discard-draft`, {});
    expect(discarded.status).toBe(200);
    expect(discarded.body.data).toEqual({ familyId: family.id, state: 'CANCELLED', releasedSlots: 3 });
    expect((await family.reload()).status).toBe('CANCELLED');
    expect((await invitation.reload()).status).toBe('REMOVED');
    expect((await rows[1].reload()).state).toBe('REMOVED');
    expect((await rows[2].reload()).state).toBe('REMOVED');
    expect((await rows[0].reload()).state).toBe('REMOVED');
    const repeated = await personaManager.as('manager').post(`/host/families/staff/${family.id}/discard-draft`, {});
    expect(repeated.status).toBe(200);
    expect(repeated.body.data).toEqual(discarded.body.data);
    const inviteeToken = require('../../src/utils/jwt.utils').signToken({ sub: invitee.id, id: invitee.id, email: invitee.email, role: 'MEMBER', isVerified: true });
    const acceptance = await personaManager.as('anonymous', { Authorization: `Bearer ${inviteeToken}` }).post(`/me/family-invitations/${invitation.id}/accept`, {});
    expect(acceptance.status).not.toBe(200);
    expect(await models.Payment.count({ where: { userId: payer.id } })).toBe(0);
    expect(await models.Invoice.count()).toBe(beforeInvoices);
    expect(await models.LedgerDay.count()).toBe(beforeLedgerDays);
    expect(await models.LedgerAdjustment.count()).toBe(beforeLedgerAdjustments);
    expect(await models.FamilyRosterEvent.count({ where: { familySubscriptionId: family.id, action: 'FAMILY_DRAFT_DISCARDED' } })).toBe(1);
    expect(await models.FamilyRosterEvent.count({ where: { familySubscriptionId: family.id, action: 'FAMILY_DRAFT_SLOT_RELEASED' } })).toBe(3);
    const discardEvent = await models.FamilyRosterEvent.findOne({ where: { familySubscriptionId: family.id, action: 'FAMILY_DRAFT_DISCARDED' } });
    expect(discardEvent.actorUserId).toBe(personas.manager.user.id);
    expect(discardEvent.occurredAt).toBeInstanceOf(Date);
    expect(mail.sent.length).toBe(beforeMail);

    const freshQuote = await personaManager.as('owner').post('/host/families/staff/quote', {
      branchId: ctx.branch1.id, familyPlanId: familyPlan.id, pricingOptionId: option.id, primaryMemberId: payer.id,
      members: [{ identityType: 'EXISTING_USER', slotNumber: 2, email: invitee.email, relationship: 'CHILD' }],
    });
    expect(freshQuote.status).toBe(409);
    expect(freshQuote.body.error.code).toBe('family_members_not_ready');
    expect(freshQuote.body.error.details.familyId).not.toBe(family.id);
    expect(await models.FamilyInvitation.count({ where: { familySubscriptionId: freshQuote.body.error.details.familyId, status: 'INVITED' } })).toBe(1);
    mail.send.mockRestore();
    await directGrant.update({ effect: 'ALLOW' });
  });

  test('paid and active families cannot be discarded and remain unchanged', async () => {
    const models = ctx.tenant1Db.models;
    const payer = await createUser({ role: 'MEMBER', email: `family-discard-paid-${Date.now()}@gymsera.test` });
    const family = await models.FamilySubscription.create({
      branchId: ctx.branch1.id, familyPlanId: familyPlan.id, primaryUserId: payer.id, payerUserId: payer.id,
      status: 'PENDING', priceSnapshot: {},
    });
    const payment = await models.Payment.create({ userId: payer.id, paymentFor: 'MEMBERSHIP', referenceEntityId: uuid(), branchId: ctx.branch1.id, method: 'BANK_TRANSFER', amount: '1.00', currency: 'PKR', status: 'COMPLETED', businessDate: '2026-12-26', paidAt: new Date() });
    await family.update({ paymentId: payment.id });
    const refused = await personaManager.as('owner').post(`/host/families/staff/${family.id}/discard-draft`, {});
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('family_not_discardable');
    expect((await family.reload()).status).toBe('PENDING');
    expect((await family.reload()).paymentId).toBe(payment.id);
    await family.update({ status: 'ACTIVE', paymentId: null });
    const activeRefused = await personaManager.as('owner').post(`/host/families/staff/${family.id}/discard-draft`, {});
    expect(activeRefused.status).toBe(409);
    expect((await family.reload()).status).toBe('ACTIVE');
    await family.update({ status: 'FROZEN' });
    const frozenRefused = await personaManager.as('owner').post(`/host/families/staff/${family.id}/discard-draft`, {});
    expect(frozenRefused.status).toBe(409);
    expect((await family.reload()).status).toBe('FROZEN');
    await family.update({ status: 'CANCELLED' });
    const cancelledRefused = await personaManager.as('owner').post(`/host/families/staff/${family.id}/discard-draft`, {});
    expect(cancelledRefused.status).toBe(409);
    expect((await family.reload()).status).toBe('CANCELLED');
  });

  test('Front Desk can discard an unpaid family draft it created with members.create only', async () => {
    const models = ctx.tenant1Db.models;
    const frontDeskAssignment = await models.RoleAssignment.findOne({ where: { userId: personas.frontDesk.user.id, status: 'ACTIVE' } });
    for (const [permissionKey, effect] of [['members.create', 'ALLOW'], ['members.create.direct', 'DENY']]) {
      const existing = await models.AssignmentOverride.findOne({ where: { assignmentId: frontDeskAssignment.id, branchId: ctx.branch1.id, permissionKey, effect } });
      if (existing) await existing.update({ effect });
      else await models.AssignmentOverride.create({ id: uuid(), assignmentId: frontDeskAssignment.id, branchId: ctx.branch1.id, permissionKey, effect, createdBy: personas.owner.user.id });
    }
    await require('../../src/models/platform').Tenant.increment('permissionVersion', { by: 1, where: { id: personas.owner.organizationId } });
    const payer = await createUser({ role: 'MEMBER', email: `family-discard-frontdesk-payer-${Date.now()}@gymsera.test` });
    const invitee = await createUser({ role: 'MEMBER', email: `family-discard-frontdesk-invitee-${Date.now()}@gymsera.test` });
    const draftQuote = await personaManager.as('frontDesk').post('/host/families/staff/quote', {
      branchId: ctx.branch1.id, familyPlanId: familyPlan.id, pricingOptionId: option.id, primaryMemberId: payer.id,
      members: [{ identityType: 'EXISTING_USER', slotNumber: 2, email: invitee.email, relationship: 'CHILD' }],
    });
    expect(draftQuote.status).toBe(409);
    expect(draftQuote.body.error.code).toBe('family_members_not_ready');
    const familyId = draftQuote.body.error.details.familyId;
    const discarded = await personaManager.as('frontDesk').post(`/host/families/staff/${familyId}/discard-draft`, {});
    expect(discarded.status).toBe(200);
    expect(discarded.body.data).toEqual({ familyId, state: 'CANCELLED', releasedSlots: 2 });
  });

  test('refuses disabled and invalid contactless sale identities while accepting recorded desk consent', async () => {
    const models = ctx.tenant1Db.models;
    const createDraft = async (index, rosterAccount, state = 'ACCEPTED') => {
      const now = `${Date.now()}-${index}`;
      const payer = await createUser({ role: 'MEMBER', email: `family-sale-guard-payer-${now}@gymsera.test`, fullName: `Sale Guard Payer ${index}` });
      const family = await models.FamilySubscription.create({
        branchId: ctx.branch1.id, familyPlanId: familyPlan.id, primaryUserId: payer.id, payerUserId: payer.id,
        status: 'PENDING', priceSnapshot: {},
      });
      await models.FamilyMember.bulkCreate([
        { familySubscriptionId: family.id, branchId: ctx.branch1.id, slotNumber: 1, userId: payer.id, relationship: 'PRIMARY', state: 'ACCEPTED' },
        { familySubscriptionId: family.id, branchId: ctx.branch1.id, slotNumber: 2, userId: rosterAccount.id, relationship: 'CHILD', state },
      ]);
      return family;
    };
    const quoteReq = { user: { id: personas.owner.user.id }, tenantDb: ctx.tenant1Db, branchId: ctx.branch1.id, grants: { has: () => true }, staffContext: true };

    const ordinaryDisabled = await createUser({ role: 'MEMBER', email: `family-sale-disabled-${Date.now()}@gymsera.test`, fullName: 'Disabled Ordinary Account' });
    await ordinaryDisabled.update({ loginDisabled: true, contactless: false, phone: null });
    const disabledFamily = await createDraft('ordinary-disabled', ordinaryDisabled);
    await expect(require('../../src/services/family-purchase.service').quote({ ...quoteReq, user: { id: disabledFamily.primaryUserId } }, {
      familyId: disabledFamily.id, pricingOptionId: option.id, staffContext: true,
    })).rejects.toMatchObject({ statusCode: 404, code: 'family_member_not_found' });

    const contactlessWithPhone = await createUser({ role: 'MEMBER', email: `family-sale-phone-${Date.now()}@gymsera.test`, fullName: 'Contactless With Phone' });
    await contactlessWithPhone.update({ loginDisabled: true, contactless: true, phone: '+15555550100' });
    const phoneFamily = await createDraft('contactless-phone', contactlessWithPhone, 'DESK_CONSENTED');
    await expect(require('../../src/services/family-purchase.service').quote({ ...quoteReq, user: { id: phoneFamily.primaryUserId } }, {
      familyId: phoneFamily.id, pricingOptionId: option.id, staffContext: true,
    })).rejects.toMatchObject({ statusCode: 404, code: 'family_member_not_found' });

    const contactlessWithoutConsent = await createUser({ role: 'MEMBER', email: `family-sale-consent-${Date.now()}@gymsera.test`, fullName: 'Contactless Without Consent' });
    await contactlessWithoutConsent.update({ loginDisabled: true, contactless: true, phone: null });
    const noConsentFamily = await createDraft('contactless-no-consent', contactlessWithoutConsent, 'DESK_CONSENTED');
    await expect(require('../../src/services/family-purchase.service').quote({ ...quoteReq, user: { id: noConsentFamily.primaryUserId } }, {
      familyId: noConsentFamily.id, pricingOptionId: option.id, staffContext: true,
    })).rejects.toMatchObject({ statusCode: 409, code: 'family_member_identity_incomplete' });

    const allowedPayer = await createUser({ role: 'MEMBER', email: `family-sale-allowed-payer-${Date.now()}@gymsera.test`, fullName: 'Allowed Sale Payer' });
    const allowedFamily = await models.FamilySubscription.create({
      branchId: ctx.branch1.id, familyPlanId: familyPlan.id, primaryUserId: allowedPayer.id, payerUserId: allowedPayer.id,
      status: 'PENDING', priceSnapshot: {},
    });
    await models.FamilyMember.create({
      familySubscriptionId: allowedFamily.id, branchId: ctx.branch1.id, slotNumber: 1,
      userId: allowedPayer.id, relationship: 'PRIMARY', state: 'ACCEPTED',
    });
    const allowedQuote = await personaManager.as('owner').post('/host/families/staff/quote', {
      familyId: allowedFamily.id, branchId: ctx.branch1.id, pricingOptionId: option.id,
      members: [{
        identityType: 'CONTACTLESS', slotNumber: 2, relationship: 'CHILD',
        contactlessMember: { fullName: 'Allowed Desk Member', noContact: true },
        deskConsent: { confirmed: true, note: 'Member agreed at the staffed reception desk.' },
      }],
    });
    expect(allowedQuote.status).toBe(200);
    expect(allowedQuote.body.data.lines.some((line) => line.slotNumber === 2 && line.memberName === 'Allowed Desk Member')).toBe(true);
  });
});
