const { setupTestDatabases, teardownTestDatabases, setupPersonas } = require('../harness');
const familyPurchase = require('../../src/services/family-purchase.service');
const paymentService = require('../../src/services/payment.service');

describe('NEW-434 family checkout and payment verification atomicity', () => {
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

  test('keeps all subscriptions pending if group activation fails, then activates every slot on retry', async () => {
    const { createUser } = require('../harness/factories');
    const payer = personas.member.user;
    const second = await createUser({ role: 'MEMBER', email: `new434.family.${Date.now()}@gymsera.test`, fullName: 'Family Member' });
    const { MembershipPlan, MembershipPricingOption, FamilyMembershipPlan, FamilySubscription, FamilyMember } = ctx.tenant1Db.models;
    const plan = await MembershipPlan.create({
      businessId: ctx.branch1.businessId, branchId: ctx.branch1.id, name: 'NEW-434 Atomic Family',
      price: '3000.00', joiningFee: '500.00', securityFee: 0, durationType: 'MONTHLY', durationValue: 1,
      status: 'ACTIVE', isPublic: true, isDeactivated: false, audience: 'EVERYONE',
    });
    const option = await MembershipPricingOption.create({
      membershipPlanId: plan.id, durationUnit: 'MONTH', durationValue: 1, membershipType: 'FAMILY',
      label: 'Two member family', price: '5000.00', status: 'ACTIVE',
    });
    const familyPlan = await FamilyMembershipPlan.create({
      branchId: ctx.branch1.id, pricingOptionId: option.id, name: 'Two member family', capacity: 2,
      minMembers: 2, maxMembers: 2, allowUnderfilledActivation: false,
      pricingMethod: 'PRIMARY_PLUS_PER_ADDITIONAL',
      pricingRules: [{ durationUnit: 'MONTH', durationValue: 1, primaryAmount: 3500, perAdditionalAmount: 1500 }], status: 'ACTIVE',
    });
    const family = await FamilySubscription.create({
      branchId: ctx.branch1.id, familyPlanId: familyPlan.id, primaryUserId: payer.id, payerUserId: payer.id,
      status: 'PENDING', priceSnapshot: {},
    });
    await FamilyMember.bulkCreate([
      { familySubscriptionId: family.id, branchId: ctx.branch1.id, slotNumber: 1, userId: payer.id, relationship: 'PRIMARY', state: 'ACCEPTED' },
      { familySubscriptionId: family.id, branchId: ctx.branch1.id, slotNumber: 2, userId: second.id, relationship: 'CHILD', state: 'ACCEPTED' },
    ]);

    const req = { user: { id: payer.id }, tenantDb: ctx.tenant1Db };
    const staffQuoteReq = {
      user: { id: personas.owner.user.id }, tenantDb: ctx.tenant1Db, headers: {},
      grants: { has: (permission) => permission === 'payments.waive_joining_fee' },
    };
    const quote = await familyPurchase.quote(staffQuoteReq, {
      familyId: family.id, pricingOptionId: option.id, staffContext: true,
      waiveJoiningFee: true, waiverReason: 'Approved family joining fee waiver',
    });
    expect(quote.familyId).toBe(family.id);
    expect(quote.joiningFeeWaived).toBe(true);
    expect(quote.lines.filter((line) => line.type === 'JOINING_FEE' && line.waived)).toHaveLength(2);
    const checkout = await familyPurchase.checkout(req, { familyId: family.id, quoteId: quote.quoteId, idempotencyKey: 'atomic-family-checkout-1' });
    expect(checkout.payment.method).toBe('BANK_TRANSFER');
    expect(checkout.payment.status).toBe('PENDING');
    expect(checkout.invoice.dueDate).toBeTruthy();
    expect(Number(checkout.payment.amount)).toBe(5000);
    expect(Number(checkout.invoice.totalAmount)).toBe(5000);
    expect(checkout.bankInstructions).toHaveProperty('bankName');
    expect(checkout.payment.referenceEntityId).toBe(checkout.primarySubscription.id);
    expect(checkout.subscriptions).toHaveLength(2);
    expect(checkout).not.toHaveProperty('paymentRequired');

    const familyLifecycle = require('../../src/services/family-lifecycle.service');
    const activateSpy = jest.spyOn(familyLifecycle, 'activateGroup').mockRejectedValueOnce(new Error('simulated second-slot activation failure'));
    await expect(paymentService.verifyPayment(ctx.tenant1Db, checkout.payment.id, personas.owner.user.id, null)).rejects.toThrow('simulated second-slot activation failure');
    await activateSpy.mockRestore();

    const pendingPayment = await ctx.tenant1Db.models.Payment.findByPk(checkout.payment.id);
    const pendingInvoice = await ctx.tenant1Db.models.Invoice.findByPk(checkout.invoice.id);
    const pendingSubscriptions = await ctx.tenant1Db.models.MemberSubscription.findAll({ where: { id: checkout.subscriptions.map((row) => row.memberSubscriptionId) }, order: [['id', 'ASC']] });
    expect(pendingPayment.status).toBe('PENDING');
    expect(pendingInvoice.status).toBe('ISSUED');
    expect(pendingSubscriptions.every((row) => row.status === 'PENDING')).toBe(true);

    await paymentService.verifyPayment(ctx.tenant1Db, checkout.payment.id, personas.owner.user.id, null);
    const activatedFamily = await FamilySubscription.findByPk(family.id);
    const activatedSubscriptions = await ctx.tenant1Db.models.MemberSubscription.findAll({ where: { id: checkout.subscriptions.map((row) => row.memberSubscriptionId) }, order: [['id', 'ASC']] });
    expect(activatedFamily.status).toBe('ACTIVE');
    expect(activatedSubscriptions).toHaveLength(2);
    expect(activatedSubscriptions.every((row) => row.status === 'ACTIVE')).toBe(true);
  });
});
