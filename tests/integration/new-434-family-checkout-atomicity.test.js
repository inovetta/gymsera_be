const { setupTestDatabases, teardownTestDatabases, setupPersonas } = require('../harness');
const familyPurchase = require('../../src/services/family-purchase.service');
const familyMembers = require('../../src/services/family-members.service');
const paymentService = require('../../src/services/payment.service');
const { computeBusinessDate } = require('../../src/services/ledger.service');
const setTenantGender = async (tenantDb, userId, gender) => {
  const [profile] = await tenantDb.models.MemberProfile.findOrCreate({ where: { userId }, defaults: { userId, gender } });
  await profile.update({ gender });
};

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
    const payer = await createUser({ role: 'MEMBER', email: `new434.atomic.payer.${Date.now()}@gymsera.test`, fullName: 'Atomic Family Payer' });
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

  test('family purchase checks each linked account instead of reusing the payer gender', async () => {
    const { createUser } = require('../harness/factories');
    const payer = await createUser({ role: 'MEMBER', email: `new434.gender.payer.${Date.now()}@gymsera.test`, fullName: 'Gender Family Payer' });
    const other = await createUser({ role: 'MEMBER', email: `new434.gender.member.${Date.now()}@gymsera.test`, fullName: 'Gender Family Member' });
    await payer.update({ gender: 'FEMALE' });
    await other.update({ gender: 'MALE' });
    for (const [userId, gender] of [[payer.id, 'MALE'], [other.id, 'FEMALE']]) {
      const profile = await ctx.tenant1Db.models.MemberProfile.findOne({ where: { userId } });
      if (profile) await profile.update({ gender });
      else await ctx.tenant1Db.models.MemberProfile.create({ userId, gender });
    }
    const plan = await ctx.tenant1Db.models.MembershipPlan.create({
      businessId: ctx.branch1.businessId, branchId: ctx.branch1.id, name: 'Women family audience', price: '3000.00',
      joiningFee: 0, securityFee: 0, durationType: 'MONTHLY', durationValue: 1,
      status: 'ACTIVE', isPublic: true, isDeactivated: false, audience: 'WOMEN',
    });
    const option = await ctx.tenant1Db.models.MembershipPricingOption.create({
      membershipPlanId: plan.id, durationUnit: 'MONTH', durationValue: 1, membershipType: 'FAMILY',
      label: 'Two person family', price: '4000.00', status: 'ACTIVE',
    });
    const familyPlan = await ctx.tenant1Db.models.FamilyMembershipPlan.create({
      branchId: ctx.branch1.id, pricingOptionId: option.id, name: 'Two person family', capacity: 2,
      minMembers: 2, maxMembers: 2, allowUnderfilledActivation: false,
      pricingMethod: 'PRIMARY_PLUS_PER_ADDITIONAL',
      pricingRules: [{ durationUnit: 'MONTH', durationValue: 1, primaryAmount: 2500, perAdditionalAmount: 1500 }], status: 'ACTIVE',
    });
    const family = await ctx.tenant1Db.models.FamilySubscription.create({
      branchId: ctx.branch1.id, familyPlanId: familyPlan.id, primaryUserId: payer.id, payerUserId: payer.id,
      status: 'PENDING', priceSnapshot: {},
    });
    await ctx.tenant1Db.models.FamilyMember.bulkCreate([
      { familySubscriptionId: family.id, branchId: ctx.branch1.id, slotNumber: 1, userId: payer.id, relationship: 'PRIMARY', state: 'ACCEPTED' },
      { familySubscriptionId: family.id, branchId: ctx.branch1.id, slotNumber: 2, userId: other.id, relationship: 'CHILD', state: 'ACCEPTED' },
    ]);
    await expect(familyPurchase.quote({ user: { id: payer.id }, tenantDb: ctx.tenant1Db }, {
      familyId: family.id, pricingOptionId: option.id,
    })).rejects.toMatchObject({ statusCode: 409, code: 'plan_audience_mismatch' });
  });

  test('active-family add payment and member activation roll back together, then commit together', async () => {
    const { createUser } = require('../harness/factories');
    const { User } = require('../../src/models/platform');
    const payer = await createUser({ role: 'MEMBER', email: `new434.add.payer.${Date.now()}@gymsera.test`, fullName: 'Family Add Payer' });
    const added = await createUser({ role: 'MEMBER', email: `new434.add.${Date.now()}@gymsera.test`, fullName: 'Added Family Member' });
    const { MembershipPlan, MembershipPricingOption, FamilyMembershipPlan, FamilySubscription, FamilyMember, MemberSubscription } = ctx.tenant1Db.models;
    await User.update({ gender: 'FEMALE' }, { where: { id: payer.id } });
    await User.update({ gender: 'MALE' }, { where: { id: added.id } });
    await setTenantGender(ctx.tenant1Db, payer.id, 'MALE');
    await setTenantGender(ctx.tenant1Db, added.id, 'FEMALE');
    const plan = await MembershipPlan.create({
      businessId: ctx.branch1.businessId, branchId: ctx.branch1.id, name: 'NEW-434 Midterm Family',
      price: '3000.00', joiningFee: '0.00', securityFee: 0, durationType: 'MONTHLY', durationValue: 1,
      status: 'ACTIVE', isPublic: true, isDeactivated: false, audience: 'WOMEN',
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
    await expect(familyMembers.quoteAddMember(req, family.id, {
      identityType: 'EXISTING_USER', slotNumber: 2, email: added.email, relationship: 'SPOUSE',
    })).rejects.toMatchObject({ statusCode: 409, code: 'plan_audience_mismatch' });
    // The payer account is FEMALE while its tenant mirror is MALE; the added
    // member account is MALE while their tenant mirror is FEMALE. Fixing only
    // the added account lets its own check pass; the payer remains independent.
    await User.update({ gender: 'FEMALE' }, { where: { id: added.id } });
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
    await User.update({ gender: 'FEMALE' }, { where: { id: rejectedUser.id } });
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

  test('family replacement keeps the old member active until payment commits, then swaps both subscriptions atomically', async () => {
    const { createUser } = require('../harness/factories');
    const { User } = require('../../src/models/platform');
    const crypto = require('crypto');
    const payer = await createUser({ role: 'MEMBER', email: `new434.replace.payer.${Date.now()}@gymsera.test`, fullName: 'Family Replacement Payer' });
    const oldUser = await createUser({ role: 'MEMBER', email: `new434.replace.old.${Date.now()}@gymsera.test`, fullName: 'Original Family Member' });
    const replacementUser = await createUser({ role: 'MEMBER', email: `new434.replace.new.${Date.now()}@gymsera.test`, fullName: 'Replacement Family Member' });
    await User.update({ gender: 'FEMALE' }, { where: { id: payer.id } });
    await User.update({ gender: 'FEMALE' }, { where: { id: oldUser.id } });
    await User.update({ gender: 'MALE' }, { where: { id: replacementUser.id } });
    await setTenantGender(ctx.tenant1Db, payer.id, 'MALE');
    await setTenantGender(ctx.tenant1Db, oldUser.id, 'MALE');
    await setTenantGender(ctx.tenant1Db, replacementUser.id, 'FEMALE');
    const { MembershipPlan, MembershipPricingOption, FamilyMembershipPlan, FamilySubscription, FamilyMember, MemberSubscription, FamilyInvitation } = ctx.tenant1Db.models;
    const plan = await MembershipPlan.create({
      businessId: ctx.branch1.businessId, branchId: ctx.branch1.id, name: 'NEW-434 Replacement Family',
      price: '3000.00', joiningFee: '500.00', securityFee: 0, durationType: 'MONTHLY', durationValue: 1,
      status: 'ACTIVE', isPublic: true, isDeactivated: false, audience: 'WOMEN',
    });
    const option = await MembershipPricingOption.create({
      membershipPlanId: plan.id, durationUnit: 'MONTH', durationValue: 1, membershipType: 'FAMILY',
      label: 'Replacement family', price: '5000.00', status: 'ACTIVE',
    });
    const familyPlan = await FamilyMembershipPlan.create({
      branchId: ctx.branch1.id, pricingOptionId: option.id, name: 'Replacement family', capacity: 3,
      minMembers: 2, maxMembers: 3, allowUnderfilledActivation: true,
      pricingMethod: 'PRIMARY_PLUS_PER_ADDITIONAL',
      pricingRules: [{ durationUnit: 'MONTH', durationValue: 1, primaryAmount: 3500, perAdditionalAmount: 1500 }], status: 'ACTIVE',
    });
    const today = computeBusinessDate(new Date(), ctx.branch1.timezone || 'Asia/Karachi');
    const endDate = require('../../src/utils/business-date.utils').addPlanDuration(today, 'MONTHLY', 1);
    const startDate = require('../../src/utils/business-date.utils').addPlanDuration(today, 'MONTHLY', -1);
    const createSubscription = (userId) => MemberSubscription.create({
      userId, branchId: ctx.branch1.id, membershipPlanId: plan.id, pricingOptionId: option.id,
      membershipType: 'FAMILY', startDate, endDate, status: 'ACTIVE', autoRenew: false, qrCode: null,
      subscribedAt: new Date(), activatedAt: new Date(), sourceChannel: 'STAFF', createdBy: personas.owner.user.id,
      createdByRole: 'HOST', newMemberRequest: false, gymGender: null,
    });
    const [primarySub, oldSub] = await Promise.all([createSubscription(payer.id), createSubscription(oldUser.id)]);
    const family = await FamilySubscription.create({
      branchId: ctx.branch1.id, familyPlanId: familyPlan.id, primaryUserId: payer.id, payerUserId: payer.id,
      status: 'ACTIVE', paymentId: crypto.randomUUID(), priceSnapshot: {},
    });
    const createdRows = await FamilyMember.bulkCreate([
      { familySubscriptionId: family.id, branchId: ctx.branch1.id, slotNumber: 1, userId: payer.id, memberSubscriptionId: primarySub.id, relationship: 'PRIMARY', state: 'ACTIVE' },
      { familySubscriptionId: family.id, branchId: ctx.branch1.id, slotNumber: 2, userId: oldUser.id, memberSubscriptionId: oldSub.id, relationship: 'SIBLING', state: 'ACTIVE' },
      { familySubscriptionId: family.id, branchId: ctx.branch1.id, slotNumber: 3, userId: replacementUser.id, relationship: 'CHILD', state: 'ACCEPTED' },
    ]);
    const oldRow = createdRows[1];
    const candidateRow = createdRows[2];
    await FamilyInvitation.create({
      familySubscriptionId: family.id, familyMemberId: candidateRow.id, contactHash: crypto.createHash('sha256').update(replacementUser.email.toLowerCase()).digest('hex'),
      contactType: 'EMAIL', recipientUserId: replacementUser.id, status: 'ACCEPTED', expiresAt: new Date(Date.now() + 7 * 86400000),
      acceptedAt: new Date(), acceptedByUserId: replacementUser.id, invitedByUserId: payer.id,
    });
    const grants = { has: (permission) => ['family.manage', 'members.create', 'members.create.direct', 'members.pii.view'].includes(permission) };
    const req = { user: { id: personas.owner.user.id }, tenantDb: ctx.tenant1Db, grants, branchId: ctx.branch1.id };
    await expect(familyMembers.quoteReplaceMember(req, family.id, oldRow.id, {
      replacement: { identityType: 'EXISTING_USER', email: replacementUser.email }, relationship: 'CHILD',
    })).rejects.toMatchObject({ statusCode: 409, code: 'plan_audience_mismatch' });
    // The account gender wins over the deliberately opposite tenant mirror.
    await User.update({ gender: 'FEMALE' }, { where: { id: replacementUser.id } });
    const quote = await familyMembers.quoteReplaceMember(req, family.id, oldRow.id, {
      replacement: { identityType: 'EXISTING_USER', email: replacementUser.email }, relationship: 'CHILD',
    });
    expect(quote.total).toBeGreaterThan(0);
    const checkout = await familyMembers.applyAddMember(req, family.id, {
      quoteId: quote.quoteId, reason: 'Replace member at their request.', idempotencyKey: 'family-replace-atomic-1',
    });
    expect(checkout.payment.method).toBe('BANK_TRANSFER');
    expect(checkout.payment.referenceEntityId).toBe(primarySub.id);
    expect(checkout.memberSubscription.status).toBe('PENDING');
    expect((await MemberSubscription.findByPk(oldSub.id)).status).toBe('ACTIVE');

    const activationSpy = jest.spyOn(familyMembers, 'activateAddPayment').mockRejectedValueOnce(new Error('simulated replacement activation failure'));
    await expect(paymentService.verifyPayment(ctx.tenant1Db, checkout.payment.id, personas.owner.user.id, null)).rejects.toThrow('simulated replacement activation failure');
    await activationSpy.mockRestore();
    const rollbackState = await Promise.all([
      ctx.tenant1Db.models.Payment.findByPk(checkout.payment.id),
      ctx.tenant1Db.models.Invoice.findByPk(checkout.invoice.id),
      MemberSubscription.findByPk(checkout.memberSubscription.id),
      MemberSubscription.findByPk(oldSub.id),
      FamilyMember.findByPk(oldRow.id),
      FamilyMember.findByPk(candidateRow.id),
    ]);
    expect(rollbackState[0].status).toBe('PENDING');
    expect(rollbackState[1].status).toBe('ISSUED');
    expect(rollbackState[2].status).toBe('PENDING');
    expect(rollbackState[3].status).toBe('ACTIVE');
    expect(rollbackState[4].state).toBe('ACTIVE');
    expect(rollbackState[5].state).toBe('ACCEPTED');

    const overlap = await MemberSubscription.create({
      userId: replacementUser.id, branchId: ctx.branch1.id, membershipPlanId: plan.id, pricingOptionId: option.id,
      membershipType: 'INDIVIDUAL', startDate: today, endDate, status: 'ACTIVE', autoRenew: false, qrCode: null,
      subscribedAt: new Date(), activatedAt: new Date(), sourceChannel: 'STAFF', createdBy: personas.owner.user.id,
      createdByRole: 'HOST', newMemberRequest: false, gymGender: null,
    });
    await expect(paymentService.verifyPayment(ctx.tenant1Db, checkout.payment.id, personas.owner.user.id, null))
      .rejects.toMatchObject({ statusCode: 409, code: 'stale_payment' });
    await overlap.destroy();
    const overlapRollback = await Promise.all([
      ctx.tenant1Db.models.Payment.findByPk(checkout.payment.id),
      ctx.tenant1Db.models.Invoice.findByPk(checkout.invoice.id),
      MemberSubscription.findByPk(oldSub.id),
    ]);
    expect(overlapRollback[0].status).toBe('PENDING');
    expect(overlapRollback[1].status).toBe('ISSUED');
    expect(overlapRollback[2].status).toBe('ACTIVE');

    await paymentService.verifyPayment(ctx.tenant1Db, checkout.payment.id, personas.owner.user.id, null);
    const committed = await Promise.all([
      ctx.tenant1Db.models.Payment.findByPk(checkout.payment.id),
      ctx.tenant1Db.models.Invoice.findByPk(checkout.invoice.id),
      MemberSubscription.findByPk(checkout.memberSubscription.id),
      MemberSubscription.findByPk(oldSub.id),
      FamilyMember.findByPk(oldRow.id),
      FamilyMember.findByPk(candidateRow.id),
    ]);
    expect(committed[0].status).toBe('COMPLETED');
    expect(committed[1].status).toBe('PAID');
    expect(committed[2].status).toBe('ACTIVE');
    expect(committed[3].status).toBe('CANCELLED');
    expect(committed[4].state).toBe('REPLACED');
    expect(committed[5].state).toBe('ACTIVE');
    expect(committed[2].endDate).toBe(endDate);

    const secondReplacement = await createUser({ role: 'MEMBER', email: `new434.replace.second.${Date.now()}@gymsera.test`, fullName: 'Second Replacement Member' });
    await User.update({ gender: 'FEMALE' }, { where: { id: secondReplacement.id } });
    const inviteReq = { user: { id: payer.id }, tenantDb: ctx.tenant1Db };
    const invitationResult = await require('../../src/services/family-invitation.service').invite(inviteReq, family.id, {
      slotNumber: 2, email: secondReplacement.email, relationship: 'CHILD',
    });
    await require('../../src/services/family-invitation.service').decide({ user: { id: secondReplacement.id, fullName: secondReplacement.fullName }, tenantDb: ctx.tenant1Db }, invitationResult.invitationId, 'accept');
    const secondQuote = await familyMembers.quoteReplaceMember(req, family.id, candidateRow.id, {
      replacement: { identityType: 'EXISTING_USER', email: secondReplacement.email }, relationship: 'CHILD',
    });
    const secondCheckout = await familyMembers.applyAddMember(req, family.id, {
      quoteId: secondQuote.quoteId, reason: 'Replace the current member by agreement.', idempotencyKey: 'replacement-key-test-2',
    });
    await paymentService.verifyOrRejectPayment(ctx.tenant1Db, secondCheckout.payment.id, personas.owner.user.id, 'GYM_HOST', {
      action: 'reject', rejectedReason: 'Replacement payment proof was declined by staff.',
    });
    const releaseState = await Promise.all([
      ctx.tenant1Db.models.Payment.findByPk(secondCheckout.payment.id),
      ctx.tenant1Db.models.Invoice.findByPk(secondCheckout.invoice.id),
      MemberSubscription.findByPk(secondCheckout.memberSubscription.id),
      MemberSubscription.findByPk(checkout.memberSubscription.id),
      FamilyMember.findByPk(candidateRow.id),
      FamilyMember.findOne({ where: { familySubscriptionId: family.id, slotNumber: 2 }, order: [['id', 'ASC']] }),
    ]);
    expect(releaseState[0].status).toBe('FAILED');
    expect(releaseState[1].status).toBe('CANCELLED');
    expect(releaseState[2].status).toBe('CANCELLED');
    expect(releaseState[3].status).toBe('ACTIVE');
    expect(releaseState[4].state).toBe('ACTIVE');
    expect(releaseState[5]).toMatchObject({ state: 'ACCEPTED', memberSubscriptionId: null, userId: secondReplacement.id });
  });
});
