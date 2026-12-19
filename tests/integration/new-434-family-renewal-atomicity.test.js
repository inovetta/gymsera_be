const { setupTestDatabases, teardownTestDatabases, setupPersonas } = require('../harness');
const familyRenewal = require('../../src/services/family-renewal.service');
const paymentService = require('../../src/services/payment.service');
const subscriptionService = require('../../src/services/subscription.service');
const { computeBusinessDate } = require('../../src/services/ledger.service');
const { addPlanDuration } = require('../../src/utils/business-date.utils');

describe('NEW-434 family renewal payment atomicity', () => {
  let harness;
  let personas;
  let ctx;

  beforeAll(async () => {
    harness = await setupTestDatabases();
    personas = await setupPersonas(harness);
    ctx = require('../harness/personas').personaManager.context;
    await require('../harness/factories').makeBranchLive(ctx.tenant1Db, ctx.branch1.id);
  });

  afterAll(async () => { await teardownTestDatabases(); });

  test('one primary payment renews every linked subscription together or none at all', async () => {
    const { createUser } = require('../harness/factories');
    const payer = await createUser({ role: 'MEMBER', email: `new434.renew.payer.${Date.now()}@gymsera.test`, fullName: 'Family Renewal Payer' });
    const relative = await createUser({ role: 'MEMBER', email: `new434.renew.member.${Date.now()}@gymsera.test`, fullName: 'Family Renewal Member' });
    const { MembershipPlan, MembershipPricingOption, FamilyMembershipPlan, FamilySubscription, FamilyMember, MemberSubscription } = ctx.tenant1Db.models;
    const plan = await MembershipPlan.create({
      businessId: ctx.branch1.businessId, branchId: ctx.branch1.id, name: 'NEW-434 Renewal Family',
      price: '3000.00', joiningFee: '0.00', securityFee: 0, durationType: 'MONTHLY', durationValue: 1,
      status: 'ACTIVE', isPublic: true, isDeactivated: false, audience: 'EVERYONE',
    });
    const option = await MembershipPricingOption.create({
      membershipPlanId: plan.id, durationUnit: 'MONTH', durationValue: 1, membershipType: 'FAMILY',
      label: 'Renewal family', price: '5000.00', status: 'ACTIVE',
    });
    const familyPlan = await FamilyMembershipPlan.create({
      branchId: ctx.branch1.id, pricingOptionId: option.id, name: 'Renewal family', capacity: 2,
      minMembers: 2, maxMembers: 2, allowUnderfilledActivation: false,
      pricingMethod: 'PRIMARY_PLUS_PER_ADDITIONAL',
      pricingRules: [{ durationUnit: 'MONTH', durationValue: 1, primaryAmount: 3500, perAdditionalAmount: 1500 }], status: 'ACTIVE',
    });
    const today = computeBusinessDate(new Date(), ctx.branch1.timezone || 'Asia/Karachi');
    const priorStart = addPlanDuration(today, 'MONTHLY', -1);
    const priorEnd = addPlanDuration(today, 'MONTHLY', 1);
    const makeSubscription = (userId) => MemberSubscription.create({
      userId, branchId: ctx.branch1.id, membershipPlanId: plan.id, pricingOptionId: option.id,
      membershipType: 'FAMILY', startDate: priorStart, endDate: priorEnd, status: 'ACTIVE', autoRenew: false,
      qrCode: `NEW434-RENEW-${require('crypto').randomUUID()}`, subscribedAt: new Date(), activatedAt: new Date(),
      sourceChannel: 'STAFF', createdBy: personas.owner.user.id, createdByRole: 'HOST', newMemberRequest: false, gymGender: null,
    });
    const [primarySub, relativeSub] = await Promise.all([makeSubscription(payer.id), makeSubscription(relative.id)]);
    const family = await FamilySubscription.create({
      branchId: ctx.branch1.id, familyPlanId: familyPlan.id, primaryUserId: payer.id, payerUserId: payer.id,
      startDate: priorStart, endDate: priorEnd, status: 'ACTIVE', paymentId: require('crypto').randomUUID(), priceSnapshot: {},
    });
    const roster = await FamilyMember.bulkCreate([
      { familySubscriptionId: family.id, branchId: ctx.branch1.id, slotNumber: 1, userId: payer.id, memberSubscriptionId: primarySub.id, relationship: 'PRIMARY', state: 'ACTIVE' },
      { familySubscriptionId: family.id, branchId: ctx.branch1.id, slotNumber: 2, userId: relative.id, memberSubscriptionId: relativeSub.id, relationship: 'CHILD', state: 'ACTIVE' },
    ]);
    const req = { user: { id: personas.owner.user.id }, tenantDb: ctx.tenant1Db, branchId: ctx.branch1.id, grants: { genderScope: 'BOTH' } };
    const quote = await familyRenewal.quote(req, family.id, { pricingOptionId: option.id });
    expect(quote).toMatchObject({ familyId: family.id, membershipType: 'FAMILY', memberCount: 2 });
    const idempotencyKey = `family-renew-${require('crypto').randomUUID()}`;
    const created = await familyRenewal.createPendingPayment(req, family.id, { quoteId: quote.quoteId, idempotencyKey });
    const replay = await familyRenewal.createPendingPayment(req, family.id, { quoteId: quote.quoteId, idempotencyKey });
    expect(replay.payment.id).toBe(created.payment.id);
    await expect(familyRenewal.createPendingPayment(req, family.id, { quoteId: quote.quoteId, idempotencyKey: `family-renew-reuse-${require('crypto').randomUUID()}` }))
      .rejects.toMatchObject({ statusCode: 409, code: 'stale_quote' });
    expect(created.payment.referenceEntityId).toBe(primarySub.id);
    expect(created.payment.method).toBe('BANK_TRANSFER');
    expect(created.invoice.referenceEntityId).toBe(primarySub.id);
    const quotedEnd = quote.period.endDate;
    expect(quotedEnd).toBe(addPlanDuration(priorEnd, 'MONTHLY', 1));

    const originalApply = subscriptionService.applyRenewal;
    const failOnSecond = jest.spyOn(subscriptionService, 'applyRenewal')
      .mockImplementationOnce((...args) => originalApply(...args))
      .mockRejectedValueOnce(new Error('simulated second family renewal failure'));
    await expect(paymentService.verifyPayment(ctx.tenant1Db, created.payment.id, personas.owner.user.id, null))
      .rejects.toThrow('simulated second family renewal failure');
    failOnSecond.mockRestore();
    const rolledBack = await Promise.all([
      ctx.tenant1Db.models.Payment.findByPk(created.payment.id),
      ctx.tenant1Db.models.Invoice.findByPk(created.invoice.id),
      MemberSubscription.findByPk(primarySub.id),
      MemberSubscription.findByPk(relativeSub.id),
      FamilySubscription.findByPk(family.id),
    ]);
    expect(rolledBack[0].status).toBe('PENDING');
    expect(rolledBack[1].status).toBe('ISSUED');
    expect(rolledBack[2].endDate).toBe(priorEnd);
    expect(rolledBack[3].endDate).toBe(priorEnd);
    expect(rolledBack[4].status).toBe('ACTIVE');

    await paymentService.verifyPayment(ctx.tenant1Db, created.payment.id, personas.owner.user.id, null);
    const [paid, paidInvoice, renewedPrimary, renewedRelative, renewedFamily, renewedRoster] = await Promise.all([
      ctx.tenant1Db.models.Payment.findByPk(created.payment.id),
      ctx.tenant1Db.models.Invoice.findByPk(created.invoice.id),
      MemberSubscription.findByPk(primarySub.id),
      MemberSubscription.findByPk(relativeSub.id),
      FamilySubscription.findByPk(family.id),
      FamilyMember.findAll({ where: { familySubscriptionId: family.id }, order: [['slotNumber', 'ASC'], ['id', 'ASC']] }),
    ]);
    expect(paid.status).toBe('COMPLETED');
    expect(paidInvoice.status).toBe('PAID');
    expect(renewedPrimary.endDate).toBe(quotedEnd);
    expect(renewedRelative.endDate).toBe(quotedEnd);
    expect(renewedPrimary.status).toBe('ACTIVE');
    expect(renewedRelative.status).toBe('ACTIVE');
    expect(renewedFamily.endDate).toBe(quotedEnd);
    expect(renewedRoster.map((row) => row.state)).toEqual(['ACTIVE', 'ACTIVE']);
    expect(roster).toHaveLength(2);
  });
});
