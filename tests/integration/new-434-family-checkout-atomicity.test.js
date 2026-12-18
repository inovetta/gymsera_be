const { setupTestDatabases, teardownTestDatabases, setupPersonas } = require('../harness');
const familyPurchase = require('../../src/services/family-purchase.service');
const familyMembers = require('../../src/services/family-members.service');
const paymentService = require('../../src/services/payment.service');
const { computeBusinessDate } = require('../../src/services/ledger.service');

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

  test('active-family add payment and member activation roll back together, then commit together', async () => {
    const { createUser } = require('../harness/factories');
    const payer = personas.member.user;
    const added = await createUser({ role: 'MEMBER', email: `new434.add.${Date.now()}@gymsera.test`, fullName: 'Added Family Member' });
    const { MembershipPlan, MembershipPricingOption, FamilyMembershipPlan, FamilySubscription, FamilyMember, MemberSubscription } = ctx.tenant1Db.models;
    const plan = await MembershipPlan.create({
      businessId: ctx.branch1.businessId, branchId: ctx.branch1.id, name: 'NEW-434 Midterm Family',
      price: '3000.00', joiningFee: '0.00', securityFee: 0, durationType: 'MONTHLY', durationValue: 1,
      status: 'ACTIVE', isPublic: true, isDeactivated: false, audience: 'EVERYONE',
    });
    const option = await MembershipPricingOption.create({
      membershipPlanId: plan.id, durationUnit: 'MONTH', durationValue: 1, membershipType: 'FAMILY',
      label: 'Two member family', price: '5000.00', status: 'ACTIVE',
    });
    const familyPlan = await FamilyMembershipPlan.create({
      branchId: ctx.branch1.id, pricingOptionId: option.id, name: 'Midterm family', capacity: 3,
      minMembers: 1, maxMembers: 3, allowUnderfilledActivation: true,
      pricingMethod: 'PRIMARY_PLUS_PER_ADDITIONAL',
      pricingRules: [{ durationUnit: 'MONTH', durationValue: 1, primaryAmount: 3500, perAdditionalAmount: 1500 }], status: 'ACTIVE',
    });
    const today = computeBusinessDate(new Date(), ctx.branch1.timezone || 'Asia/Karachi');
    const endDate = require('../../src/utils/business-date.utils').addPlanDuration(today, 'MONTHLY', 1);
    const primarySub = await MemberSubscription.create({
      userId: payer.id, branchId: ctx.branch1.id, membershipPlanId: plan.id, pricingOptionId: option.id,
      membershipType: 'FAMILY', startDate: today, endDate, status: 'ACTIVE', autoRenew: false, qrCode: null,
      subscribedAt: new Date(), sourceChannel: 'STAFF', createdBy: personas.owner.user.id, createdByRole: 'HOST',
      newMemberRequest: false, gymGender: null,
    });
    const family = await FamilySubscription.create({
      branchId: ctx.branch1.id, familyPlanId: familyPlan.id, primaryUserId: payer.id, payerUserId: payer.id,
      status: 'ACTIVE', paymentId: require('crypto').randomUUID(), priceSnapshot: {},
    });
    await FamilyMember.bulkCreate([
      { familySubscriptionId: family.id, branchId: ctx.branch1.id, slotNumber: 1, userId: payer.id, memberSubscriptionId: primarySub.id, relationship: 'PRIMARY', state: 'ACTIVE' },
      { familySubscriptionId: family.id, branchId: ctx.branch1.id, slotNumber: 2, userId: added.id, relationship: 'SPOUSE', state: 'ACCEPTED' },
    ]);
    const grants = { has: (permission) => ['family.manage', 'members.create', 'members.create.direct', 'members.pii.view'].includes(permission) };
    const req = { user: { id: personas.owner.user.id }, tenantDb: ctx.tenant1Db, grants, branchId: ctx.branch1.id };
    const quote = await familyMembers.quoteAddMember(req, family.id, {
      identityType: 'EXISTING_USER', slotNumber: 2, email: added.email, relationship: 'SPOUSE',
    });
    expect(quote.familyId).toBe(family.id);
    expect(quote.total).toBeGreaterThan(0);
    const checkout = await familyMembers.applyAddMember(req, family.id, { quoteId: quote.quoteId, idempotencyKey: 'family-member-add-atomic-1' });
    expect(checkout.payment.method).toBe('BANK_TRANSFER');
    expect(checkout.payment.referenceEntityId).toBe(primarySub.id);
    expect(checkout.payment.status).toBe('PENDING');
    expect(checkout.invoice.status).toBe('ISSUED');
    expect(checkout.memberSubscription.status).toBe('PENDING');

    const activationSpy = jest.spyOn(familyMembers, 'activateAddPayment').mockRejectedValueOnce(new Error('simulated family member activation failure'));
    await expect(paymentService.verifyPayment(ctx.tenant1Db, checkout.payment.id, personas.owner.user.id, null))
      .rejects.toThrow('simulated family member activation failure');
    await activationSpy.mockRestore();
    const unchanged = await Promise.all([
      ctx.tenant1Db.models.Payment.findByPk(checkout.payment.id),
      ctx.tenant1Db.models.Invoice.findByPk(checkout.invoice.id),
      MemberSubscription.findByPk(checkout.memberSubscription.id),
      FamilyMember.findByPk(checkout.familyMemberId),
    ]);
    expect(unchanged[0].status).toBe('PENDING');
    expect(unchanged[1].status).toBe('ISSUED');
    expect(unchanged[2].status).toBe('PENDING');
    expect(unchanged[3].state).toBe('ACCEPTED');

    await paymentService.verifyPayment(ctx.tenant1Db, checkout.payment.id, personas.owner.user.id, null);
    const [verifiedPayment, paidInvoice, activeSubscription, activeMember] = await Promise.all([
      ctx.tenant1Db.models.Payment.findByPk(checkout.payment.id),
      ctx.tenant1Db.models.Invoice.findByPk(checkout.invoice.id),
      MemberSubscription.findByPk(checkout.memberSubscription.id),
      FamilyMember.findByPk(checkout.familyMemberId),
    ]);
    expect(verifiedPayment.status).toBe('COMPLETED');
    expect(paidInvoice.status).toBe('PAID');
    expect(activeSubscription.status).toBe('ACTIVE');
    expect(activeSubscription.endDate).toBe(endDate);
    expect(activeMember.state).toBe('ACTIVE');

    const rejectedUser = await createUser({ role: 'MEMBER', email: `new434.rejected.${Date.now()}@gymsera.test`, fullName: 'Rejected Family Member' });
    const rejectedMember = await FamilyMember.create({
      familySubscriptionId: family.id, branchId: ctx.branch1.id, slotNumber: 3,
      userId: rejectedUser.id, relationship: 'CHILD', state: 'ACCEPTED',
    });
    const rejectedQuote = await familyMembers.quoteAddMember(req, family.id, {
      identityType: 'EXISTING_USER', slotNumber: 3, email: rejectedUser.email, relationship: 'CHILD',
    });
    const rejectedCheckout = await familyMembers.applyAddMember(req, family.id, {
      quoteId: rejectedQuote.quoteId, idempotencyKey: 'family-member-add-reject-1',
    });
    await paymentService.verifyOrRejectPayment(ctx.tenant1Db, rejectedCheckout.payment.id, personas.owner.user.id, 'GYM_HOST', {
      action: 'reject', rejectedReason: 'The family member payment proof was declined.',
    });
    const [failedPayment, cancelledInvoice, cancelledSubscription, restoredMember, stillActivePrimary] = await Promise.all([
      ctx.tenant1Db.models.Payment.findByPk(rejectedCheckout.payment.id),
      ctx.tenant1Db.models.Invoice.findByPk(rejectedCheckout.invoice.id),
      MemberSubscription.findByPk(rejectedCheckout.memberSubscription.id),
      FamilyMember.findByPk(rejectedMember.id),
      MemberSubscription.findByPk(primarySub.id),
    ]);
    expect(failedPayment.status).toBe('FAILED');
    expect(cancelledInvoice.status).toBe('CANCELLED');
    expect(cancelledSubscription.status).toBe('CANCELLED');
    expect(restoredMember).toMatchObject({ state: 'ACCEPTED', memberSubscriptionId: null });
    expect(stillActivePrimary.status).toBe('ACTIVE');
  });
});
