/** NEW-432 2d: a quote is consumed by membership creation and fixes payment/invoice snapshot amounts. */
const { setupTestDatabases, teardownTestDatabases, asPersona } = require('../harness');
const { setupPersonas } = require('../harness');
const { createUser, createRoleAssignment, makeBranchLive } = require('../harness/factories');
const { stopTestServer } = require('../harness/test-server');
const pricing = require('../../src/services/subscription.service');
const { signToken } = require('../../src/utils/jwt.utils');

let context; let plan; let option; let quarterlyOption; let member; let personas;
beforeAll(async () => {
  const h = await setupTestDatabases();
  personas = await setupPersonas(h);
  context = require('../harness/personas').personaManager.context;
  await makeBranchLive(context.tenant2Db, context.branch2.id);
  member = await createUser({ role: 'MEMBER', email: `new432-${Date.now()}@gymsera.test`, phone: `+92300${Date.now().toString().slice(-7)}`, fullName: 'Pricing Quote Member' });
  plan = await context.tenant2Db.models.MembershipPlan.create({ businessId: context.branch2.businessId, branchId: context.branch2.id, name: 'NEW-432 Quote Plan', price: '2500.00', joiningFee: '200.00', securityFee: '100.00', durationType: 'MONTHLY', durationValue: 1, status: 'ACTIVE', isPublic: true });
  option = await context.tenant2Db.models.MembershipPricingOption.create({ membershipPlanId: plan.id, durationUnit: 'MONTH', durationValue: 1, membershipType: 'INDIVIDUAL', label: 'Monthly', price: '1999.99', status: 'ACTIVE' });
  quarterlyOption = await context.tenant2Db.models.MembershipPricingOption.create({ membershipPlanId: plan.id, durationUnit: 'MONTH', durationValue: 3, membershipType: 'INDIVIDUAL', label: 'Quarterly', price: '5100.00', status: 'ACTIVE' });
});
afterAll(async () => { await stopTestServer(); await teardownTestDatabases(); });
test('host member picker filters plans by the member effective gender, with OTHER limited to EVERYONE', async () => {
  const memberSubscription = await context.tenant2Db.models.MemberSubscription.create({
    userId: member.id, branchId: context.branch2.id, membershipPlanId: plan.id,
    startDate: '2027-01-01', endDate: '2027-02-01', status: 'ACTIVE',
  });
  await member.update({ gender: 'OTHER' });
  const women = await context.tenant2Db.models.MembershipPlan.create({ businessId: context.branch2.businessId, branchId: context.branch2.id, name: 'Women only', price: 100, durationType: 'MONTHLY', durationValue: 1, audience: 'WOMEN', status: 'ACTIVE', isPublic: true });
  const men = await context.tenant2Db.models.MembershipPlan.create({ businessId: context.branch2.businessId, branchId: context.branch2.id, name: 'Men only', price: 100, durationType: 'MONTHLY', durationValue: 1, audience: 'MEN', status: 'ACTIVE', isPublic: true });
  const result = await asPersona('otherTenantOwner').get(`/membership-plans/host?branchId=${context.branch2.id}&forUserId=${member.id}`);
  expect(result.status).toBe(200);
  expect(result.body.data.plans.map((row) => row.id)).toContain(plan.id);
  expect(result.body.data.plans.map((row) => row.id)).not.toContain(women.id);
  expect(result.body.data.plans.map((row) => row.id)).not.toContain(men.id);
  const original = require('../../src/models/platform').User.findByPk;
  const spy = jest.spyOn(require('../../src/models/platform').User, 'findByPk').mockRejectedValueOnce(new Error('lookup unavailable'));
  const unavailable = await asPersona('otherTenantOwner').get(`/membership-plans/host?branchId=${context.branch2.id}&forUserId=${member.id}`);
  expect(unavailable.status).toBe(503);
  expect(unavailable.body.code).toBe('gender_lookup_unavailable');
  spy.mockRestore();
  await memberSubscription.destroy();
  expect(original).toBeDefined();
});
test('missing staff lifecycle apply and detail targets return a coded 404', async () => {
  const missingId = '00000000-0000-4000-8000-000000000001';
  for (const action of ['renew', 'change-plan', 'upgrade']) {
    const response = await asPersona('otherTenantOwner').post(`/host/subscriptions/${missingId}/${action}`).send({ planId: plan.id, pricingOptionId: option.id, membershipType: 'INDIVIDUAL', quoteId: require('uuid').v4() });
    expect(response.status).toBe(404);
    expect(response.body.code).toBe('subscription_not_found');
  }
  const detail = await asPersona('otherTenantOwner').get(`/subscriptions/staff/${missingId}`);
  expect(detail.status).toBe(404);
  expect(detail.body.code).toBe('subscription_not_found');
});
test('purchase requires an owned unexpired quote and snapshots exact server lines', async () => {
  const params = { planId: plan.id, businessId: context.listing2.id, branchId: context.branch2.id, pricingOptionId: option.id, membershipType: 'INDIVIDUAL' };
  const quote = await pricing.quoteFirstPayment(member.id, params);
  expect(quote).toMatchObject({ pricingOptionId: option.id, membershipType: 'INDIVIDUAL', durationLabel: '1 month', joiningFeeIncluded: true, taxLine: null });
  expect(quote.lines.map((line) => line.type)).toEqual(['MEMBERSHIP', 'JOINING_FEE', 'SECURITY_DEPOSIT']);
  const hostPlans = await asPersona('otherTenantOwner').get(`/membership-plans/host?branchId=${context.branch2.id}`);
  expect(hostPlans.status).toBe(200);
  const hostPlan = hostPlans.body.data.plans.find((item) => item.id === plan.id);
  expect(hostPlan).toMatchObject({ startingPrice: expect.anything(), pricingOptions: expect.arrayContaining([expect.objectContaining({ id: option.id, durationLabel: '1 month', effectiveMonthly: expect.any(Number), savings: null })]), allowedActions: { pricingOptions: { add: { allowed: true, reasonCode: null } } } });
  const publicBusiness = await asPersona('anonymous').get(`/discovery/businesses/${context.listing2.id}`);
  expect(publicBusiness.status).toBe(200);
  expect(publicBusiness.body.data.membershipPlans.find((item) => item.id === plan.id).pricingOptions).toEqual(expect.arrayContaining([expect.objectContaining({ id: option.id })]));
  const created = await pricing.subscribe(member.id, { ...params, quoteId: quote.quoteId });
  expect(Number(created.payment.amount)).toBe(quote.total);
  expect(Number(created.invoice.totalAmount)).toBe(quote.total);
  expect(Number(created.invoice.discountAmount)).toBe(0);
  const subscriptionRows = await pricing.listForStaff(context.tenant2Db, { branchId: context.branch2.id, branchIds: [context.branch2.id], page: 1, limit: 20, offset: 0, pricingOptionId: option.id });
  expect(subscriptionRows.subscriptions[0]).toMatchObject({ optionId: option.id, durationLabel: '1 month', membershipType: 'INDIVIDUAL' });
  const paymentRows = await require('../../src/services/payment.service').listPayments(context.tenant2Db, { branchId: context.branch2.id, page: 1, limit: 20, offset: 0, pricingOptionId: option.id });
  expect(paymentRows.payments[0]).toMatchObject({ optionId: option.id, durationLabel: '1 month', membershipType: 'INDIVIDUAL' });
  const paymentRequest = await require('../../src/services/me.service').submitPaymentRequest(member.id, { subscriptionId: created.subscription.id, method: 'BANK_TRANSFER', quoteId: quote.quoteId });
  expect(Number(paymentRequest.amount)).toBe(quote.total);
  const persistedLines = await context.tenant2Db.models.InvoiceLine.findAll({ where: { invoiceId: created.invoice.id }, order: [['createdAt', 'ASC']] });
  expect(persistedLines.map((line) => line.type).sort()).toEqual(['JOINING_FEE', 'MEMBERSHIP', 'SECURITY_DEPOSIT'].sort());
  const invoiceRead = await require('../../src/services/payment.service').getInvoice(context.tenant2Db, created.invoice.id, member.id, false);
  expect(invoiceRead.lines).toHaveLength(3);
  expect(invoiceRead.taxLine).toBeNull();
  const snapshot = await context.tenant2Db.models.MembershipPricingSnapshot.findOne({ where: { subscriptionId: created.subscription.id } });
  expect(snapshot).toMatchObject({ pricingOptionId: option.id, membershipType: 'INDIVIDUAL', joiningFeeIncluded: true });
  await expect(pricing.subscribe(member.id, { ...params, quoteId: quote.quoteId })).rejects.toMatchObject({ statusCode: 409, code: 'stale_quote' });

  await created.subscription.update({ status: 'ACTIVE' });
  await created.payment.update({ status: 'COMPLETED' });
  const quarterly = quarterlyOption;
  const staffRenewQuote = await asPersona('otherTenantOwner').post(`/host/subscriptions/${created.subscription.id}/renew-quote`).send({ pricingOptionId: quarterly.id, membershipType: 'INDIVIDUAL' });
  expect(staffRenewQuote.status).toBe(200);
  expect(staffRenewQuote.body.data).toMatchObject({ operation: 'RENEW', pricingOptionId: quarterly.id, lines: expect.any(Array), quoteId: expect.any(String), subtotal: expect.any(Number), discountTotal: expect.any(Number), total: expect.any(Number), currency: expect.any(String) });
  const staffChangeQuote = await asPersona('otherTenantOwner').post(`/host/subscriptions/${created.subscription.id}/change-plan-quote`).send({ planId: plan.id, pricingOptionId: quarterly.id, membershipType: 'INDIVIDUAL' });
  expect(staffChangeQuote.status).toBe(200);
  expect(staffChangeQuote.body.data).toMatchObject({ operation: 'CHANGE_PLAN', lines: expect.any(Array), quoteId: expect.any(String), subtotal: expect.any(Number), discountTotal: expect.any(Number), total: expect.any(Number), currency: expect.any(String) });
  const staffUpgradeQuote = await asPersona('otherTenantOwner').post(`/host/subscriptions/${created.subscription.id}/upgrade-quote`).send({ pricingOptionId: quarterly.id, membershipType: 'INDIVIDUAL' });
  expect(staffUpgradeQuote.status).toBe(200);
  expect(staffUpgradeQuote.body.data).toMatchObject({ operation: 'UPGRADE', lines: expect.any(Array), quoteId: expect.any(String), subtotal: expect.any(Number), discountTotal: expect.any(Number), total: expect.any(Number), currency: expect.any(String) });
  const planIdOnlyUpgradeQuote = await asPersona('otherTenantOwner').post(`/host/subscriptions/${created.subscription.id}/upgrade-quote`).send({ planId: plan.id });
  expect(planIdOnlyUpgradeQuote.status).toBe(200);
  expect(planIdOnlyUpgradeQuote.body.data).toMatchObject({ operation: 'UPGRADE', plan: { id: plan.id }, pricingOptionId: expect.any(String), total: expect.any(Number), currency: expect.any(String) });
  const staffDetail = await asPersona('otherTenantOwner').get(`/subscriptions/staff/${created.subscription.id}`);
  expect(staffDetail.status).toBe(200);
  expect(staffDetail.body.data.allowedActions).toMatchObject({
    renew: { allowed: true, reasonCode: null },
    changePlan: { allowed: true, reasonCode: null },
    upgrade: { allowed: true, reasonCode: null },
  });
  for (const route of ['renew-quote', 'change-plan-quote', 'upgrade-quote']) {
    const absent = await asPersona('otherTenantOwner').post(`/host/subscriptions/00000000-0000-4000-8000-000000000001/${route}`).send({ planId: plan.id });
    expect(absent.status).toBe(404);
    expect(absent.body.code).toBe('subscription_not_found');
  }
  const requestTierUser = await createUser({ role: 'BRANCH_MANAGER', email: `new432-request-tier-${Date.now()}@gymsera.test`, fullName: 'Request Tier Staff' });
  await createRoleAssignment(context.tenant2Db, { userId: requestTierUser.id, roleKey: 'FRONT_DESK', scopeType: 'BRANCH', scopeId: context.branch2.id, branchIds: [context.branch2.id], overrides: { organizationId: context.tenant2.id } });
  const requestTierToken = signToken({ sub: requestTierUser.id, id: requestTierUser.id, email: requestTierUser.email, role: 'BRANCH_MANAGER', isVerified: true, organizationId: context.tenant2.id, branchId: context.branch2.id });
  const requestTier = asPersona('anonymous', { Authorization: `Bearer ${requestTierToken}`, 'X-Organization-Id': context.tenant2.id });
  const requestTierGrants = await require('../../src/services/access.service').resolve(context.tenant2Db, context.tenant2.id, requestTierUser.id, context.branch2.id);
  expect(requestTierGrants.tierFor('subscriptions.create')).toBe('REQUEST');
  expect(requestTierGrants.tierFor('subscriptions.plan.change')).toBe('REQUEST');
  const requestAvailable = await requestTier.get(`/actions/available?branchId=${context.branch2.id}`);
  expect(requestAvailable.status).toBe(200);
  expect(requestAvailable.body.data.actions.find((action) => action.actionKey === 'subscriptions.create').tier).toBe('REQUEST');
  expect(requestAvailable.body.data.actions.find((action) => action.actionKey === 'subscriptions.plan.change').tier).toBe('REQUEST');
  const requestTierRenewQuote = await requestTier.post(`/host/subscriptions/${created.subscription.id}/renew-quote`).send({ pricingOptionId: quarterly.id, membershipType: 'INDIVIDUAL' });
  const requestTierChangeQuote = await requestTier.post(`/host/subscriptions/${created.subscription.id}/change-plan-quote`).send({ planId: plan.id, pricingOptionId: quarterly.id, membershipType: 'INDIVIDUAL' });
  const requestTierUpgradeQuote = await requestTier.post(`/host/subscriptions/${created.subscription.id}/upgrade-quote`).send({ pricingOptionId: quarterly.id, membershipType: 'INDIVIDUAL' });
  expect([requestTierRenewQuote.status, requestTierChangeQuote.status, requestTierUpgradeQuote.status]).toEqual([200, 200, 200]);
  const requestTierApplyBody = { planId: plan.id, pricingOptionId: quarterly.id, membershipType: 'INDIVIDUAL', quoteId: requestTierRenewQuote.body.data.quoteId };
  for (const path of ['renew', 'change-plan', 'upgrade']) {
    const denied = await requestTier.post(`/host/subscriptions/${created.subscription.id}/${path}`).send(requestTierApplyBody);
    expect(denied.status).toBe(403);
  }
  const requestPayloads = [
    { actionType: 'renew', payload: { branchId: context.branch2.id, memberUserId: member.id, subscriptionId: created.subscription.id, ...requestTierApplyBody } },
    { actionType: 'change_plan', payload: { branchId: context.branch2.id, memberUserId: member.id, subscriptionId: created.subscription.id, newPlanId: plan.id, pricingOptionId: quarterly.id, membershipType: 'INDIVIDUAL', quoteId: requestTierChangeQuote.body.data.quoteId } },
    { actionType: 'upgrade', payload: { branchId: context.branch2.id, memberUserId: member.id, subscriptionId: created.subscription.id, newPlanId: plan.id, pricingOptionId: quarterly.id, membershipType: 'INDIVIDUAL', quoteId: requestTierUpgradeQuote.body.data.quoteId } },
  ];
  for (const body of requestPayloads) {
    const requested = await requestTier.post(`/staff/branches/${context.branch2.id}/action-requests`).send(body);
    expect(requested.status).toBe(201);
    const storedPayload = requested.body.data.payloadJson;
    expect(typeof storedPayload === 'string' ? JSON.parse(storedPayload) : storedPayload).toMatchObject({ pricingOptionId: quarterly.id, membershipType: 'INDIVIDUAL', quoteId: expect.any(String) });
  }
  const directAvailable = await asPersona('otherTenantOwner').get(`/actions/available?branchId=${context.branch2.id}`);
  expect(directAvailable.status).toBe(200);
  expect(directAvailable.body.data.actions.find((action) => action.actionKey === 'subscriptions.create').tier).toBe('DIRECT');
  expect(directAvailable.body.data.actions.find((action) => action.actionKey === 'subscriptions.plan.change').tier).toBe('DIRECT');
  const wrongTenant = await asPersona('owner').post(`/host/subscriptions/${created.subscription.id}/renew-quote`).send({ pricingOptionId: quarterly.id, membershipType: 'INDIVIDUAL' });
  expect(wrongTenant.status).toBe(404);
  const staffRenew = await asPersona('otherTenantOwner').post(`/host/subscriptions/${created.subscription.id}/renew-quote`).send({ pricingOptionId: quarterly.id, membershipType: 'INDIVIDUAL' });
  const staffRenewApply = await asPersona('otherTenantOwner').post(`/host/subscriptions/${created.subscription.id}/renew`).send({ planId: plan.id, pricingOptionId: quarterly.id, membershipType: 'INDIVIDUAL', quoteId: staffRenew.body.data.quoteId });
  expect(staffRenewApply.status).toBe(200);
  expect(Number(staffRenewApply.body.data.payment.amount)).toBe(staffRenew.body.data.amount);
  const pendingDetail = await asPersona('otherTenantOwner').get(`/subscriptions/staff/${created.subscription.id}`);
  expect(pendingDetail.body.data.subscription).toMatchObject({ quotedTotal: staffRenew.body.data.amount, quotedLines: staffRenew.body.data.lines });
  const collectionPreview = await asPersona('otherTenantOwner').post(`/subscriptions/staff/${created.subscription.id}/collection-preview`).send({});
  expect(collectionPreview.body.data).toMatchObject({ quotedTotal: staffRenew.body.data.amount, quotedLines: staffRenew.body.data.lines });
  const reusedRenew = await asPersona('otherTenantOwner').post(`/host/subscriptions/${created.subscription.id}/renew`).send({ planId: plan.id, pricingOptionId: quarterly.id, membershipType: 'INDIVIDUAL', quoteId: staffRenew.body.data.quoteId });
  expect(reusedRenew.status).toBe(409);
  expect(reusedRenew.body.code).toBe('stale_quote');
  await context.tenant2Db.models.Payment.update({ status: 'FAILED' }, { where: { id: staffRenewApply.body.data.payment.id } });
  const staffChange = await asPersona('otherTenantOwner').post(`/host/subscriptions/${created.subscription.id}/change-plan-quote`).send({ planId: plan.id, pricingOptionId: quarterly.id, membershipType: 'INDIVIDUAL' });
  const staffChangeApply = await asPersona('otherTenantOwner').post(`/host/subscriptions/${created.subscription.id}/change-plan`).send({ planId: plan.id, pricingOptionId: quarterly.id, membershipType: 'INDIVIDUAL', quoteId: staffChange.body.data.quoteId });
  expect(staffChangeApply.status).toBe(200);
  expect(Number(staffChangeApply.body.data.payment.amount)).toBe(staffChange.body.data.amount);
  const reusedChange = await asPersona('otherTenantOwner').post(`/host/subscriptions/${created.subscription.id}/change-plan`).send({ planId: plan.id, pricingOptionId: quarterly.id, membershipType: 'INDIVIDUAL', quoteId: staffChange.body.data.quoteId });
  expect(reusedChange.status).toBe(409);
  expect(reusedChange.body.code).toBe('stale_quote');
  await context.tenant2Db.models.Payment.update({ status: 'FAILED' }, { where: { id: staffChangeApply.body.data.payment.id } });
  const staffUpgrade = await asPersona('otherTenantOwner').post(`/host/subscriptions/${created.subscription.id}/upgrade-quote`).send({ pricingOptionId: quarterly.id, membershipType: 'INDIVIDUAL' });
  const staffUpgradeApply = await asPersona('otherTenantOwner').post(`/host/subscriptions/${created.subscription.id}/upgrade`).send({ planId: plan.id, pricingOptionId: quarterly.id, membershipType: 'INDIVIDUAL', quoteId: staffUpgrade.body.data.quoteId });
  expect(staffUpgradeApply.status).toBe(200);
  expect(Number(staffUpgradeApply.body.data.amountToPay)).toBe(staffUpgrade.body.data.amount);
  const reusedUpgrade = await asPersona('otherTenantOwner').post(`/host/subscriptions/${created.subscription.id}/upgrade`).send({ planId: plan.id, pricingOptionId: quarterly.id, membershipType: 'INDIVIDUAL', quoteId: staffUpgrade.body.data.quoteId });
  expect(reusedUpgrade.status).toBe(409);
  expect(reusedUpgrade.body.code).toBe('stale_quote');
  await context.tenant2Db.models.Payment.update({ status: 'FAILED' }, { where: { id: staffUpgradeApply.body.data.paymentId } });
  const newMemberEmail = `new432-staff-${Date.now()}@gymsera.test`;
  const staffMemberPhone = `+92300${String(Date.now()).slice(-7)}`;
  const staffFirstQuote = await asPersona('otherTenantOwner').post('/host/subscriptions/quote').send({ newMember: { fullName: 'Staff Quote Member', email: newMemberEmail, phone: staffMemberPhone }, branchId: context.branch2.id, planId: plan.id, pricingOptionId: option.id, membershipType: 'INDIVIDUAL' });
  expect(staffFirstQuote.status).toBe(200);
  expect(staffFirstQuote.body.data).toMatchObject({ quoteId: expect.any(String), lines: expect.any(Array), joiningFeeIncluded: true });
  const staffEnrollment = await asPersona('otherTenantOwner').post(`/host/branches/${context.branch2.id}/members`).send({ fullName: 'Staff Quote Member', email: newMemberEmail, phone: staffMemberPhone, planId: plan.id, pricingOptionId: option.id, membershipType: 'INDIVIDUAL', quoteId: staffFirstQuote.body.data.quoteId });
  expect(staffEnrollment.status).toBe(201);
  expect(Number(staffEnrollment.body.data.payment.amount)).toBe(staffFirstQuote.body.data.total);
  const invalidHostEnrollment = await asPersona('otherTenantOwner').post(`/host/branches/${context.branch2.id}/members`).send({ fullName: 'Invalid Pricing Member', email: `invalid-${Date.now()}@gymsera.test`, planId: plan.id, pricingOptionId: 'bad', membershipType: 'GENERAL', quoteId: 'bad' });
  expect(invalidHostEnrollment.status).toBe(422);
  const invalidGymEnrollment = await asPersona('otherTenantOwner').post('/organizations/me/members/enroll').send({ fullName: 'Invalid Gym Route Member', email: `invalid-gym-${Date.now()}@gymsera.test`, branchId: context.branch2.id, planId: plan.id, pricingOptionId: 'bad', membershipType: 'GENERAL', quoteId: 'bad' });
  expect(invalidGymEnrollment.status).toBe(422);
  const gymQuoteEmail = `new432-gym-enroll-${Date.now()}@gymsera.test`;
  const gymQuotePhone = `+92300${String(Date.now() + 1).slice(-7)}`;
  const gymEnrollQuote = await asPersona('otherTenantOwner').post('/host/subscriptions/quote').send({ newMember: { fullName: 'Gym Route Quote Member', email: gymQuoteEmail, phone: gymQuotePhone }, branchId: context.branch2.id, planId: plan.id, pricingOptionId: option.id, membershipType: 'INDIVIDUAL' });
  expect(gymEnrollQuote.status).toBe(200);
  const gymEnrollment = await asPersona('otherTenantOwner').post('/organizations/me/members/enroll').send({ fullName: 'Gym Route Quote Member', email: gymQuoteEmail, phone: gymQuotePhone, branchId: context.branch2.id, planId: plan.id, pricingOptionId: option.id, membershipType: 'INDIVIDUAL', quoteId: gymEnrollQuote.body.data.quoteId });
  expect(gymEnrollment.status).toBe(201);
  expect(Number(gymEnrollment.body.data.payment.amount)).toBe(gymEnrollQuote.body.data.total);
  const reusedEnrollment = await asPersona('otherTenantOwner').post(`/host/branches/${context.branch2.id}/members`).send({ fullName: 'Staff Quote Member', email: newMemberEmail, phone: staffMemberPhone, planId: plan.id, pricingOptionId: option.id, membershipType: 'INDIVIDUAL', quoteId: staffFirstQuote.body.data.quoteId });
  expect(reusedEnrollment.status).toBe(409);
  expect(reusedEnrollment.body.code).toBe('stale_quote');
  const waivedEmail = `new432-waived-${Date.now()}@gymsera.test`;
  const waiverReason = 'Approved first membership fee waiver';
  const waivedQuote = await asPersona('otherTenantOwner').post('/host/subscriptions/quote').send({ newMember: { fullName: 'Waived Quote Member', email: waivedEmail }, branchId: context.branch2.id, planId: plan.id, pricingOptionId: option.id, membershipType: 'INDIVIDUAL', waiveJoiningFee: true, reason: waiverReason });
  expect(waivedQuote.status).toBe(200);
  expect(waivedQuote.body.data.joiningFeeWaived).toBe(true);
  expect(waivedQuote.body.data.lines).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'JOINING_FEE', amount: 0, waived: true })]));
  const waiverQuoteAudit = await context.tenant2Db.models.AuditLog.findOne({ where: { targetId: waivedQuote.body.data.quoteId, action: 'payments.waive_joining_fee.quote' } });
  expect(waiverQuoteAudit.actorUserId).toBe(personas.otherTenantOwner.user.id);
  expect(waiverQuoteAudit.afterState.reason).toBe(waiverReason);
  const waivedEnrollment = await asPersona('otherTenantOwner').post(`/host/branches/${context.branch2.id}/members`).send({ fullName: 'Waived Quote Member', email: waivedEmail, planId: plan.id, pricingOptionId: option.id, membershipType: 'INDIVIDUAL', quoteId: waivedQuote.body.data.quoteId, waiveJoiningFee: true, reason: waiverReason });
  expect(waivedEnrollment.status).toBe(201);
  expect(Number(waivedEnrollment.body.data.payment.amount)).toBe(waivedQuote.body.data.total);
  expect(waivedEnrollment.body.data.joiningFeeWaived).toBe(true);
  const waiverPaymentAudit = await context.tenant2Db.models.AuditLog.findOne({ where: { targetId: waivedEnrollment.body.data.payment.id, action: 'payments.waive_joining_fee' } });
  expect(waiverPaymentAudit.actorUserId).toBe(personas.otherTenantOwner.user.id);
  expect(waiverPaymentAudit.afterState.reason).toBe(waiverReason);
  const concessionQuote = await asPersona('otherTenantOwner').post('/host/subscriptions/quote').send({ newMember: { fullName: 'Concession Quote Member', email: `new432-concession-${Date.now()}@gymsera.test` }, branchId: context.branch2.id, planId: plan.id, pricingOptionId: option.id, membershipType: 'INDIVIDUAL', concession: { type: 'PERCENT', value: 10, reason: 'Approved retention concession' } });
  expect(concessionQuote.status).toBe(200);
  expect(concessionQuote.body.data.discountTotal).toBeGreaterThan(0);
  expect(concessionQuote.body.data.lines.map((line) => line.type)).toContain('DISCOUNT');
  expect(await context.tenant2Db.models.AuditLog.findOne({ where: { targetId: concessionQuote.body.data.quoteId, action: 'subscriptions.discount.concession.quote' } })).toBeTruthy();
  const changeQuote = await pricing.quotePlanChange(member.id, created.subscription.id, null, quarterly.id, 'INDIVIDUAL');
  expect(changeQuote).toMatchObject({ operation: 'CHANGE_PLAN', pricingOptionId: quarterly.id, amount: 5100, quoteId: expect.any(String) });
  const changed = await pricing.changePlan(member.id, created.subscription.id, null, { pricingOptionId: quarterly.id, membershipType: 'INDIVIDUAL', quoteId: changeQuote.quoteId });
  expect(changed.subscription.pendingPricingOptionId).toBe(quarterly.id);
  const renewalQuote = await pricing.quoteRenewal(member.id, created.subscription.id, plan.id, quarterly.id, 'INDIVIDUAL');
  expect(renewalQuote).toMatchObject({ operation: 'RENEW', durationLabel: '3 months', amount: 5100, quoteId: expect.any(String) });
  const renewal = await pricing.renew(member.id, created.subscription.id, plan.id, null, { pricingOptionId: quarterly.id, membershipType: 'INDIVIDUAL', quoteId: renewalQuote.quoteId });
  expect(Number(renewal.payment.amount)).toBe(5100);
  expect(JSON.parse(renewal.payment.pendingChangeJson)).toMatchObject({ durationUnit: 'MONTH', durationValue: 3 });
  const renewalSnapshot = await context.tenant2Db.models.MembershipPricingSnapshot.findOne({ where: { paymentId: renewal.payment.id } });
  expect(renewalSnapshot).toMatchObject({ pricingOptionId: quarterly.id, durationUnit: 'MONTH', durationValue: 3 });
  await renewal.payment.update({ status: 'COMPLETED' });
  const upgradeQuote = await pricing.quoteUpgrade(member.id, created.subscription.id, { pricingOptionId: quarterly.id, membershipType: 'INDIVIDUAL' });
  expect(upgradeQuote).toMatchObject({ operation: 'UPGRADE', pricingOptionId: quarterly.id, quoteId: expect.any(String), creditAmount: expect.any(Number), priceDifference: expect.any(Number) });
  expect(upgradeQuote.amount).toBe(upgradeQuote.priceDifference);
  const upgrade = await pricing.upgradeSubscription(member.id, created.subscription.id, null, { pricingOptionId: quarterly.id, membershipType: 'INDIVIDUAL', quoteId: upgradeQuote.quoteId });
  expect(Number(upgrade.amountToPay)).toBe(upgradeQuote.amount);
  const upgradeSnapshot = await context.tenant2Db.models.MembershipPricingSnapshot.findOne({ where: { paymentId: upgrade.paymentId } });
  expect(upgradeSnapshot).toMatchObject({ pricingOptionId: quarterly.id, durationValue: 3 });
  const planSummary = await require('../../src/services/membership-plan.service').withPricingSummary(context.tenant2Db, await context.tenant2Db.models.MembershipPlan.findAll({ where: { id: plan.id } }));
  expect(planSummary[0].get('pricingOptions').find((row) => row.id === option.id).displayName).toBe('Monthly');
  await require('../../src/services/membership-plan.service').updatePricingOption(context.tenant2Db, plan.id, option.id, { discountType: 'PERCENT', discountValue: 0 }, member.id);
  const cleared = (await require('../../src/services/membership-plan.service').listPricingOptions(context.tenant2Db, plan.id)).find((row) => row.id === option.id);
  expect(cleared.get('discountType')).toBeNull();
  expect(cleared.get('discountValue')).toBeNull();
  expect(cleared.get('displayName')).toBe('Monthly');
  expect(await context.tenant2Db.models.MembershipPricingDiscountRule.count({ where: { pricingOptionId: option.id, status: 'ACTIVE' } })).toBe(0);
  await context.tenant2Db.models.Payment.update({ status: 'FAILED' }, { where: { id: upgrade.paymentId } });
  const higherPlan = await context.tenant2Db.models.MembershipPlan.create({ businessId: context.branch2.businessId, branchId: context.branch2.id, name: 'Plan ID only upgrade target', price: '3200.00', durationType: 'MONTHLY', durationValue: 1, status: 'ACTIVE', isPublic: true });
  const planIdOnlyUpgrade = await asPersona('otherTenantOwner').post(`/host/subscriptions/${created.subscription.id}/upgrade`).send({ planId: higherPlan.id });
  expect(planIdOnlyUpgrade.status).toBe(200);
  expect(planIdOnlyUpgrade.body.data).toMatchObject({ newPlanId: higherPlan.id, amountToPay: expect.any(String) });
  await context.tenant2Db.models.Payment.update({ status: 'FAILED' }, { where: { id: planIdOnlyUpgrade.body.data.paymentId } });
  await context.tenant2Db.models.MembershipPricingOption.create({ membershipPlanId: higherPlan.id, durationUnit: 'MONTH', durationValue: 1, membershipType: 'INDIVIDUAL', label: 'Monthly target', price: '3200.00', status: 'ACTIVE' });
  const planAndQuote = await asPersona('otherTenantOwner').post(`/host/subscriptions/${created.subscription.id}/upgrade-quote`).send({ planId: higherPlan.id });
  expect(planAndQuote.status).toBe(200);
  const applyPlanAndQuote = await asPersona('otherTenantOwner').post(`/host/subscriptions/${created.subscription.id}/upgrade`).send({ planId: higherPlan.id, quoteId: planAndQuote.body.data.quoteId });
  expect(applyPlanAndQuote.status).toBe(200);
});

test('unknown account gender sees restricted plans in discovery but purchase eligibility still rejects it', async () => {
  const { createUser } = require('../harness/factories');
  const { signToken } = require('../../src/utils/jwt.utils');
  const unknown = await createUser({ role: 'MEMBER', email: `new432-unknown-${Date.now()}@gymsera.test`, fullName: 'Unknown Gender Member' });
  const men = await context.tenant2Db.models.MembershipPlan.create({
    businessId: context.listing2.id, branchId: context.branch2.id, name: 'Men only', price: '2400.00',
    durationType: 'MONTHLY', durationValue: 1, status: 'ACTIVE', isPublic: true, audience: 'MEN',
  });
  const women = await context.tenant2Db.models.MembershipPlan.create({
    businessId: context.listing2.id, branchId: context.branch2.id, name: 'Women only', price: '2400.00',
    durationType: 'MONTHLY', durationValue: 1, status: 'ACTIVE', isPublic: true, audience: 'WOMEN',
  });
  const token = signToken({ sub: unknown.id, id: unknown.id, email: unknown.email, role: 'MEMBER', isVerified: true });
  const response = await asPersona('anonymous', { Authorization: `Bearer ${token}` }).get(`/discovery/businesses/${context.listing2.id}`);
  expect(response.status).toBe(200);
  expect(response.body.data.profileGenderMissing).toBe(true);
  expect(response.body.data.membershipPlans.map((item) => item.id)).toEqual(expect.arrayContaining([men.id, women.id]));
  await expect(require('../../src/services/membership-audience.service').assertAudience(
    context.tenant2Db.models, men, unknown.id,
  )).rejects.toMatchObject({ statusCode: 409, code: 'profile_gender_required' });
});

test('plan list and detail use account gender when tenant profile disagrees', async () => {
  await member.update({ gender: 'FEMALE' });
  const profile = await context.tenant2Db.models.MemberProfile.findOne({ where: { userId: member.id } });
  if (profile) await profile.update({ gender: 'MALE' });
  else await context.tenant2Db.models.MemberProfile.create({ userId: member.id, gender: 'MALE' });
  const women = await context.tenant2Db.models.MembershipPlan.create({
    businessId: context.listing2.id, branchId: context.branch2.id, name: 'Account women plan', price: '1000.00',
    durationType: 'MONTHLY', durationValue: 1, status: 'ACTIVE', isPublic: true, audience: 'WOMEN',
  });
  const men = await context.tenant2Db.models.MembershipPlan.create({
    businessId: context.listing2.id, branchId: context.branch2.id, name: 'Tenant men plan', price: '1000.00',
    durationType: 'MONTHLY', durationValue: 1, status: 'ACTIVE', isPublic: true, audience: 'MEN',
  });
  const service = require('../../src/services/membership-plan.service');
  const listed = await service.listPublic(context.listing2.id, context.branch2.id, member.id);
  expect(listed.plans.map((row) => row.id)).toContain(women.id);
  expect(listed.plans.map((row) => row.id)).not.toContain(men.id);
  await expect(service.getPublic(women.id, context.listing2.id, member.id)).resolves.toMatchObject({ plan: { id: women.id } });
  await expect(service.getPublic(men.id, context.listing2.id, member.id)).rejects.toMatchObject({ statusCode: 404, code: 'not_found' });
});


test('stale contactless quote does not create a platform user or subscription', async () => {
  const name = `Quote mismatch ${Date.now()}`;
  const actorId = personas.otherTenantOwner.user.id;
  const quote = await pricing.quoteFirstPayment(null, {
    planId: plan.id, businessId: context.listing2.id, branchId: context.branch2.id,
    pricingOptionId: option.id, membershipType: 'INDIVIDUAL', tenantDb: context.tenant2Db,
    newMember: { fullName: name, noContact: true }, actorId,
  });
  await context.tenant2Db.models.MembershipPriceQuote.update({ expiresAt: new Date(Date.now() - 1000) }, { where: { quoteId: quote.quoteId } });
  const { User } = require('../../src/models/platform');
  await expect(require('../../src/services/gym.service').enrollMember(
    context.tenant2Db, context.tenant2.id,
    { noContact: true, fullName: name, planId: plan.id, branchId: context.branch2.id,
      pricingOptionId: option.id, membershipType: 'INDIVIDUAL', quoteId: quote.quoteId },
    { id: actorId, role: 'GYM_HOST', canVerify: true },
  )).rejects.toMatchObject({ statusCode: 409, code: 'stale_quote' });
  expect(await User.count({ where: { fullName: name, contactless: true } })).toBe(0);
  expect(await context.tenant2Db.models.MemberSubscription.count({ where: { userId: { [require('sequelize').Op.in]: await User.findAll({ where: { fullName: name }, attributes: ['id'], raw: true }).then((rows) => rows.map((row) => row.id)) } } })).toBe(0);
});

test('contactless quote bound to a different member returns quote_member_mismatch', async () => {
  const actorId = personas.otherTenantOwner.user.id;
  const quoteName = `Quoted identity ${Date.now()}`;
  const quote = await pricing.quoteFirstPayment(null, {
    planId: plan.id, businessId: context.listing2.id, branchId: context.branch2.id,
    pricingOptionId: option.id, membershipType: 'INDIVIDUAL', tenantDb: context.tenant2Db,
    newMember: { fullName: quoteName }, actorId,
  });
  await expect(require('../../src/services/gym.service').enrollMember(
    context.tenant2Db, context.tenant2.id,
    { noContact: true, fullName: `${quoteName} Changed`, planId: plan.id, branchId: context.branch2.id,
      pricingOptionId: option.id, membershipType: 'INDIVIDUAL', quoteId: quote.quoteId },
    { id: actorId, role: 'GYM_HOST', canVerify: true },
  )).rejects.toMatchObject({ statusCode: 409, code: 'quote_member_mismatch' });
});

test('changed option price keeps the enrollment quote error as stale_quote', async () => {
  const actorId = personas.otherTenantOwner.user.id;
  const name = `Quoted price ${Date.now()}`;
  const changingOption = option;
  const originalPrice = changingOption.price;
  try {
    const quote = await pricing.quoteFirstPayment(null, {
      planId: plan.id, businessId: context.listing2.id, branchId: context.branch2.id,
      pricingOptionId: changingOption.id, membershipType: 'INDIVIDUAL', tenantDb: context.tenant2Db,
      newMember: { fullName: name }, actorId,
    });
    await changingOption.update({ price: '1900.00' });
    await expect(require('../../src/services/gym.service').enrollMember(
      context.tenant2Db, context.tenant2.id,
      { noContact: true, fullName: name, planId: plan.id, branchId: context.branch2.id,
        pricingOptionId: changingOption.id, membershipType: 'INDIVIDUAL', quoteId: quote.quoteId },
      { id: actorId, role: 'GYM_HOST', canVerify: true },
    )).rejects.toMatchObject({ statusCode: 409, code: 'stale_quote' });
  } finally {
    await changingOption.update({ price: originalPrice });
  }
});

test('staff first-payment quote accepts a past startDate and requires its reason', async () => {
  const today = require('../../src/services/ledger.service').computeBusinessDate(new Date(), context.branch2.timezone);
  const startDate = require('../../src/utils/business-date.utils').addDays(today, -1);
  const response = await asPersona('otherTenantOwner').post('/host/subscriptions/quote').send({
    newMember: { fullName: `Dated quote ${Date.now()}` }, planId: plan.id, branchId: context.branch2.id,
    pricingOptionId: option.id, membershipType: 'INDIVIDUAL', startDate,
  });
  expect(response.status).toBe(422);
  expect(response.body.code).toBe('reason_required');
});

test('staff first-payment quote returns the requested period for a past startDate with reason', async () => {
  const today = require('../../src/services/ledger.service').computeBusinessDate(new Date(), context.branch2.timezone);
  const startDate = require('../../src/utils/business-date.utils').addDays(today, -1);
  const response = await asPersona('otherTenantOwner').post('/host/subscriptions/quote').send({
    newMember: { fullName: `Dated quote valid ${Date.now()}` }, planId: plan.id, branchId: context.branch2.id,
    pricingOptionId: option.id, membershipType: 'INDIVIDUAL', startDate, reason: 'Correcting a delayed enrollment',
  });
  expect(response.status).toBe(200);
  expect(response.body.data.period).toMatchObject({
    startDate,
    endDate: require('../../src/utils/business-date.utils').addPlanDuration(startDate, 'MONTHLY', 1),
  });
});

test('all first-payment and staff start-date paths accept today plus 30 and reject plus 31', async () => {
  const { addDays } = require('../../src/utils/business-date.utils');
  const today = require('../../src/services/ledger.service').computeBusinessDate(new Date(), context.branch2.timezone);
  const plus30 = addDays(today, 30);
  const plus31 = addDays(today, 31);
  const staffQuote = (startDate) => asPersona('otherTenantOwner').post('/host/subscriptions/quote').send({
    newMember: { fullName: `Window quote ${Date.now()}` }, planId: plan.id,
    branchId: context.branch2.id, pricingOptionId: option.id, membershipType: 'INDIVIDUAL', startDate,
  });
  expect((await staffQuote(plus30)).status).toBe(200);
  const rejectedQuote = await staffQuote(plus31);
  expect(rejectedQuote.status).toBe(422);
  expect(rejectedQuote.body.code).toBe('start_date_out_of_range');

  const preview = require('../../src/services/subscription.service').previewSubscription;
  await expect(preview(context.tenant2Db, { planId: plan.id, branchId: context.branch2.id, startDate: plus30 })).resolves.toMatchObject({ startDate: plus30 });
  await expect(preview(context.tenant2Db, { planId: plan.id, branchId: context.branch2.id, startDate: plus31 }))
    .rejects.toMatchObject({ statusCode: 422, code: 'start_date_out_of_range' });

  const renewCheck = require('../../src/services/subscription.service').validateRenewalStartDate;
  const renewalSub = { id: 'window-renewal', userId: member.id, branchId: context.branch2.id, membershipPlanId: plan.id, endDate: today };
  await expect(renewCheck(context.tenant2Db.models, renewalSub, plus30)).resolves.toMatchObject({ startDate: plus30 });
  await expect(renewCheck(context.tenant2Db.models, renewalSub, plus31)).rejects.toMatchObject({ statusCode: 422, code: 'start_date_out_of_range' });
  const approvalMember = await createUser({ role: 'MEMBER', email: `new432-window-approval-${Date.now()}@gymsera.test`, fullName: 'Window Approval Member' });
  const approvalSub = { id: 'window-approval', userId: approvalMember.id, branchId: context.branch2.id, membershipPlanId: plan.id, status: 'PENDING' };
  await expect(require('../../src/services/subscription.service').datesOnApproval(context.tenant2Db.models, approvalSub, null, plus30)).resolves.toMatchObject({ startDate: plus30 });
  await expect(require('../../src/services/subscription.service').datesOnApproval(context.tenant2Db.models, approvalSub, null, plus31))
    .rejects.toMatchObject({ statusCode: 422, code: 'start_date_out_of_range' });

  const owner = asPersona('otherTenantOwner');
  const cmsUser = await createUser({ role: 'MEMBER', email: `new432-window-cms-${Date.now()}@gymsera.test`, phone: `+92300${String(Date.now() + 2).slice(-7)}`, fullName: 'Window CMS Member' });
  const cmsBody = (startDate) => ({ userId: cmsUser.id, planId: plan.id, branchId: context.branch2.id, startDate });
  const cmsCreated = await owner.post('/subscriptions/staff').send(cmsBody(plus30));
  expect(cmsCreated.status).toBe(201);
  await context.tenant2Db.models.MemberSubscription.update({ status: 'PENDING' }, { where: { id: cmsCreated.body.data.subscription.id } });
  const preview30 = await owner.post(`/subscriptions/staff/${cmsCreated.body.data.subscription.id}/collection-preview`).send({ startDate: plus30 });
  expect(preview30.status).toBe(200);
  const preview31 = await owner.post(`/subscriptions/staff/${cmsCreated.body.data.subscription.id}/collection-preview`).send({ startDate: plus31 });
  expect(preview31.status).toBe(422);
  expect(preview31.body.code).toBe('start_date_out_of_range');
  const cmsTooFar = await owner.post('/subscriptions/staff').send(cmsBody(plus31));
  expect(cmsTooFar.status).toBe(422);
  expect(cmsTooFar.body.code).toBe('start_date_out_of_range');

  const appBody = (startDate) => ({ noContact: true, fullName: `Window app ${Date.now()}`, planId: plan.id, startDate });
  expect((await owner.post(`/host/branches/${context.branch2.id}/members`).send(appBody(plus30))).status).toBe(201);
  const appTooFar = await owner.post(`/host/branches/${context.branch2.id}/members`).send(appBody(plus31));
  expect(appTooFar.status).toBe(422);
  expect(appTooFar.body.code).toBe('start_date_out_of_range');
});

test('post-commit platform index failure is logged without PII while enrollment remains committed', async () => {
  const { UserGymMembership } = require('../../src/models/platform');
  const createSpy = jest.spyOn(UserGymMembership, 'create').mockRejectedValueOnce(new Error('simulated index outage'));
  const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const result = await require('../../src/services/gym.service').enrollMember(
      context.tenant2Db, context.tenant2.id,
      { noContact: true, fullName: 'Private Contactless Audit Test', planId: plan.id, branchId: context.branch2.id },
      { id: personas.otherTenantOwner.user.id, role: 'GYM_HOST', canVerify: true },
    );
    expect(result.subscription).toBeTruthy();
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const logged = JSON.parse(errorSpy.mock.calls[0][0]);
    expect(logged).toMatchObject({ event: 'enrollment_platform_membership_index_write_failed', errorType: 'Error', errorCode: null });
    expect(JSON.stringify(logged)).not.toContain('Private Contactless Audit Test');
    expect(JSON.stringify(logged)).not.toContain('+923001234567');
  } finally {
    createSpy.mockRestore();
    errorSpy.mockRestore();
  }
});

test('branch manager cannot directly enroll a member with a past startDate', async () => {
  const staff = await createUser({ role: 'BRANCH_MANAGER', email: `new432-date-permission-${Date.now()}@gymsera.test`, fullName: 'Date Permission Manager' });
  await createRoleAssignment(context.tenant2Db, {
    userId: staff.id, roleKey: 'BRANCH_MANAGER', scopeType: 'BRANCH', scopeId: context.branch2.id,
    branchIds: [context.branch2.id], overrides: { organizationId: context.tenant2.id },
  });
  const token = signToken({ sub: staff.id, id: staff.id, email: staff.email, role: 'BRANCH_MANAGER', isVerified: true, organizationId: context.tenant2.id, branchId: context.branch2.id });
  const today = require('../../src/services/ledger.service').computeBusinessDate(new Date(), context.branch2.timezone);
  const startDate = require('../../src/utils/business-date.utils').addDays(today, -1);
  const response = await asPersona('anonymous', { Authorization: `Bearer ${token}`, 'X-Organization-Id': context.tenant2.id })
    .post(`/host/branches/${context.branch2.id}/members`).send({
      email: `past-date-member-${Date.now()}@gymsera.test`, fullName: 'Past Date Member', planId: plan.id,
      startDate, reason: 'Approved correction after a delayed intake',
    });
  expect(response.status).toBe(403);
  expect(response.body.code).toBe('permission_denied');
});

test('approval execution requires the approver to hold subscriptions.set_start_date', async () => {
  const staff = await createUser({ role: 'BRANCH_MANAGER', email: `new432-approval-date-${Date.now()}@gymsera.test`, fullName: 'Date Approver Manager' });
  await createRoleAssignment(context.tenant2Db, {
    userId: staff.id, roleKey: 'BRANCH_MANAGER', scopeType: 'BRANCH', scopeId: context.branch2.id,
    branchIds: [context.branch2.id], overrides: { organizationId: context.tenant2.id },
  });
  const grants = await require('../../src/services/access.service').resolve(context.tenant2Db, context.tenant2.id, staff.id, context.branch2.id);
  const today = require('../../src/services/ledger.service').computeBusinessDate(new Date(), context.branch2.timezone);
  const payload = {
    noContact: true, fullName: 'Approval Date Member', branchId: context.branch2.id, planId: plan.id,
    startDate: require('../../src/utils/business-date.utils').addDays(today, -1),
    reason: 'Approved correction after a delayed intake',
  };
  const command = require('../../src/services/commands').getOrThrow('members.create');
  await expect(command.validate({
    tenantDb: context.tenant2Db, organizationId: context.tenant2.id, userId: staff.id,
    branchId: context.branch2.id, grants,
  }, payload)).rejects.toMatchObject({ statusCode: 403, code: 'permission_denied' });
  await expect(command.validate({
    tenantDb: context.tenant2Db, organizationId: context.tenant2.id, userId: staff.id,
    branchId: context.branch2.id, grants, approvalId: 'approval-test', requestedBy: staff.id,
  }, payload)).rejects.toMatchObject({ statusCode: 403, code: 'permission_denied' });
  await expect(command.validate({
    tenantDb: context.tenant2Db, organizationId: context.tenant2.id, userId: personas.otherTenantOwner.user.id,
    branchId: context.branch2.id, grants: require('../../src/services/access.service').ownerGrants(), approvalId: 'approval-test',
  }, payload)).resolves.toBeUndefined();
});

test('renewal approval checks past-start-date permission on the approver', async () => {
  const user = await createUser({ role: 'MEMBER', email: `new432-renew-approval-date-${Date.now()}@gymsera.test`, fullName: 'Renewal Approval Date Member' });
  const enrolled = await require('../../src/services/gym.service').enrollMember(
    context.tenant2Db, context.tenant2.id,
    { email: user.email, fullName: user.fullName, planId: plan.id, branchId: context.branch2.id },
    { id: personas.otherTenantOwner.user.id, role: 'GYM_HOST', canVerify: true },
  );
  const startDate = require('../../src/utils/business-date.utils').addDays(
    require('../../src/services/ledger.service').computeBusinessDate(new Date(), context.branch2.timezone), -1,
  );
  const payload = { branchId: context.branch2.id, memberUserId: user.id, subscriptionId: enrolled.subscription.id, startDate, reason: 'Correcting a delayed enrollment' };
  const command = require('../../src/services/commands').getOrThrow('subscriptions.create');
  const manager = await createUser({ role: 'BRANCH_MANAGER', email: `new432-renew-approver-${Date.now()}@gymsera.test`, fullName: 'Renewal Approver Manager' });
  await createRoleAssignment(context.tenant2Db, {
    userId: manager.id, roleKey: 'BRANCH_MANAGER', scopeType: 'BRANCH', scopeId: context.branch2.id,
    branchIds: [context.branch2.id], overrides: { organizationId: context.tenant2.id },
  });
  const managerGrants = await require('../../src/services/access.service').resolve(context.tenant2Db, context.tenant2.id, manager.id, context.branch2.id);
  await expect(command.validate({ tenantDb: context.tenant2Db, organizationId: context.tenant2.id, userId: manager.id, branchId: context.branch2.id, grants: managerGrants, approvalId: 'renewal-approval-test' }, payload))
    .rejects.toMatchObject({ statusCode: 403, code: 'permission_denied' });
  await expect(command.validate({ tenantDb: context.tenant2Db, organizationId: context.tenant2.id, userId: personas.otherTenantOwner.user.id, branchId: context.branch2.id, grants: require('../../src/services/access.service').ownerGrants(), approvalId: 'renewal-approval-test' }, payload))
    .resolves.toBeUndefined();
});

test('owner and organization admin have the default past-start-date permission', async () => {
  const access = require('../../src/services/access.service');
  expect(access.ownerGrants().has('subscriptions.set_start_date')).toBe(true);
  const admin = await createUser({ role: 'BRANCH_MANAGER', email: `new432-org-date-${Date.now()}@gymsera.test`, fullName: 'Date Org Admin' });
  await createRoleAssignment(context.tenant2Db, {
    userId: admin.id, roleKey: 'ORGANIZATION_ADMIN', scopeType: 'ORGANIZATION', scopeId: context.listing2.id,
    branchIds: [context.branch2.id], overrides: { organizationId: context.tenant2.id },
  });
  const grants = await access.resolve(context.tenant2Db, context.tenant2.id, admin.id, context.branch2.id);
  expect(grants.has('subscriptions.set_start_date')).toBe(true);
});

test('POST /subscriptions/staff enforces past-start-date permission at the target branch', async () => {
  const today = require('../../src/services/ledger.service').computeBusinessDate(new Date(), context.branch2.timezone);
  const startDate = require('../../src/utils/business-date.utils').addDays(today, -1);
  let startMemberSequence = 0;
  const bodyFor = async (label) => {
    const user = await createUser({ role: 'MEMBER', email: `new432-staff-start-${label}-${Date.now()}@gymsera.test`, phone: `+92300${String(++startMemberSequence).padStart(7, '0')}`, fullName: `Staff start ${label}` });
    return { userId: user.id, planId: plan.id, branchId: context.branch2.id, startDate, reason: 'Delayed enrollment correction' };
  };
  const ownerCreated = await asPersona('otherTenantOwner').post('/subscriptions/staff').send(await bodyFor('owner'));
  expect(ownerCreated.status).toBe(201);

  const admin = await createUser({ role: 'BRANCH_MANAGER', email: `new432-staff-start-admin-${Date.now()}@gymsera.test`, fullName: 'Start Date Org Admin' });
  await createRoleAssignment(context.tenant2Db, {
    userId: admin.id, roleKey: 'ORGANIZATION_ADMIN', scopeType: 'ORGANIZATION', scopeId: context.listing2.id,
    branchIds: [context.branch2.id], overrides: { organizationId: context.tenant2.id },
  });
  const tokenFor = (user, role) => signToken({ sub: user.id, id: user.id, email: user.email, role, isVerified: true, organizationId: context.tenant2.id, branchId: context.branch2.id });
  const orgAdmin = asPersona('anonymous', { Authorization: `Bearer ${tokenFor(admin, 'BRANCH_MANAGER')}`, 'X-Organization-Id': context.tenant2.id });
  const adminCreated = await orgAdmin.post('/subscriptions/staff').send(await bodyFor('org-admin'));
  expect(adminCreated.status).toBe(201);

  for (const roleKey of ['BRANCH_MANAGER', 'FRONT_DESK']) {
    const staff = await createUser({ role: 'BRANCH_MANAGER', email: `new432-staff-start-${roleKey}-${Date.now()}@gymsera.test`, fullName: `Start Date ${roleKey}` });
    await createRoleAssignment(context.tenant2Db, {
      userId: staff.id, roleKey, scopeType: 'BRANCH', scopeId: context.branch2.id,
      branchIds: [context.branch2.id], overrides: { organizationId: context.tenant2.id },
    });
    const response = await asPersona('anonymous', { Authorization: `Bearer ${tokenFor(staff, 'BRANCH_MANAGER')}`, 'X-Organization-Id': context.tenant2.id })
      .post('/subscriptions/staff').send(await bodyFor(roleKey));
    expect(response.status).toBe(403);
    expect(response.body.code).toBe('permission_denied');
  }
});

test('enrollment and approval command require an auditable reason for every joining-fee waiver', async () => {
  const name = `Waiver reason ${Date.now()}`;
  const quoteResponse = await asPersona('otherTenantOwner').post('/host/subscriptions/quote').send({
    newMember: { fullName: `${name} quote`, email: `waiver-reason-quote-${Date.now()}@gymsera.test` },
    planId: plan.id, branchId: context.branch2.id, pricingOptionId: option.id,
    membershipType: 'INDIVIDUAL', waiveJoiningFee: true,
  });
  expect(quoteResponse.status).toBe(422);
  expect(quoteResponse.body.code).toBe('joining_fee_waiver_reason_required');

  await expect(require('../../src/services/gym.service').enrollMember(
    context.tenant2Db, context.tenant2.id,
    { noContact: true, fullName: name, planId: plan.id, branchId: context.branch2.id, waiveJoiningFee: true },
    { id: personas.otherTenantOwner.user.id, role: 'GYM_HOST', canVerify: true },
  )).rejects.toMatchObject({ statusCode: 422, code: 'joining_fee_waiver_reason_required' });

  const command = require('../../src/services/commands').getOrThrow('members.create');
  await expect(command.validate({
    tenantDb: context.tenant2Db, organizationId: context.tenant2.id, userId: personas.otherTenantOwner.user.id,
    branchId: context.branch2.id, grants: require('../../src/services/access.service').ownerGrants(),
  }, { noContact: true, fullName: `${name} approval`, branchId: context.branch2.id, planId: plan.id, waiveJoiningFee: true }))
    .rejects.toMatchObject({ statusCode: 422, code: 'joining_fee_waiver_reason_required' });
});

test('Front Desk renewal approval applies the quoted option and keeps stale requests pending', async () => {
  const frontDeskUser = await createUser({ role: 'BRANCH_MANAGER', email: `new432-renew-desk-${Date.now()}@gymsera.test`, fullName: 'Renewal Front Desk' });
  await createRoleAssignment(context.tenant2Db, {
    userId: frontDeskUser.id, roleKey: 'FRONT_DESK', scopeType: 'BRANCH', scopeId: context.branch2.id,
    branchIds: [context.branch2.id], overrides: { organizationId: context.tenant2.id },
  });
  const frontDeskToken = signToken({ sub: frontDeskUser.id, id: frontDeskUser.id, email: frontDeskUser.email, role: 'BRANCH_MANAGER', isVerified: true, organizationId: context.tenant2.id, branchId: context.branch2.id });
  const frontDesk = asPersona('anonymous', { Authorization: `Bearer ${frontDeskToken}`, 'X-Organization-Id': context.tenant2.id });
  const user = await createUser({ role: 'MEMBER', email: `new432-option-renew-${Date.now()}@gymsera.test`, fullName: 'Option Renewal Member' });
  const enrolled = await require('../../src/services/gym.service').enrollMember(
    context.tenant2Db, context.tenant2.id,
    { email: user.email, fullName: user.fullName, planId: plan.id, branchId: context.branch2.id },
    { id: personas.otherTenantOwner.user.id, role: 'GYM_HOST', canVerify: true },
  );
  const sub = enrolled.subscription;
  const yesterday = require('../../src/utils/business-date.utils').addDays(
    require('../../src/services/ledger.service').computeBusinessDate(new Date(), context.branch2.timezone), -1,
  );
  await sub.update({ status: 'EXPIRED', endDate: yesterday });
  const quarterly = quarterlyOption;
  const getQuote = () => asPersona('otherTenantOwner').post(`/host/subscriptions/${sub.id}/renew-quote`).send({
    pricingOptionId: quarterly.id, membershipType: 'INDIVIDUAL',
  });
  const submit = (quoteId, selectedPricingOptionId = quarterly.id) => frontDesk.post('/actions/subscriptions.create').send({
    branchId: context.branch2.id,
    payload: { branchId: context.branch2.id, memberUserId: user.id, subscriptionId: sub.id, planId: plan.id,
      pricingOptionId: selectedPricingOptionId, membershipType: 'INDIVIDUAL', quoteId },
  });
  const expiredQuote = await getQuote();
  expect(expiredQuote.status).toBe(200);
  const staleRequest = await submit(expiredQuote.body.data.quoteId);
  expect(staleRequest.status).toBe(202);
  await context.tenant2Db.models.MembershipPriceQuote.update({ expiresAt: new Date(Date.now() - 1000) }, { where: { quoteId: expiredQuote.body.data.quoteId } });
  const staleApproval = await asPersona('otherTenantOwner').post(`/approvals/${staleRequest.body.data.requestId}/approve`).send({});
  expect(staleApproval.status).toBe(409);
  expect(staleApproval.body.code).toBe('stale_quote');
  const pending = await context.tenant2Db.models.ApprovalRequest.findByPk(staleRequest.body.data.requestId);
  expect(pending.status).toBe('PENDING');
  await pending.update({ status: 'REJECTED' });

  const freshQuote = await getQuote();
  expect(freshQuote.status).toBe(200);
  const request = await submit(freshQuote.body.data.quoteId);
  expect(request.status).toBe(202);
  const approved = await asPersona('otherTenantOwner').post(`/approvals/${request.body.data.requestId}/approve`).send({});
  expect(approved.status).toBe(200);
  await sub.reload();
  expect(sub.pricingOptionId).toBe(quarterly.id);
  expect(String(sub.endDate).slice(0, 10)).toBe(freshQuote.body.data.period.endDate);

  for (const durationValue of [1, 12]) {
    const optionForDuration = durationValue === 1 ? option : await context.tenant2Db.models.MembershipPricingOption.create({
      membershipPlanId: plan.id, durationUnit: 'MONTH', durationValue,
      membershipType: 'INDIVIDUAL', label: `Approval ${durationValue} month`, price: '18000.00', status: 'ACTIVE',
    });
    const durationQuote = await asPersona('otherTenantOwner').post(`/host/subscriptions/${sub.id}/renew-quote`).send({
      pricingOptionId: optionForDuration.id, membershipType: 'INDIVIDUAL',
    });
    expect(durationQuote.status).toBe(200);
    const durationRequest = await submit(durationQuote.body.data.quoteId, optionForDuration.id);
    expect(durationRequest.status).toBe(202);
    const durationApproval = await asPersona('otherTenantOwner').post(`/approvals/${durationRequest.body.data.requestId}/approve`).send({});
    expect(durationApproval.status).toBe(200);
    await sub.reload();
    expect(sub.pricingOptionId).toBe(optionForDuration.id);
    expect(String(sub.endDate).slice(0, 10)).toBe(durationQuote.body.data.period.endDate);
  }
});

test('business and branch discovery include each membership plan audience', async () => {
  const audiencePlans = await Promise.all(['EVERYONE', 'WOMEN', 'MEN'].map((audience) => context.tenant2Db.models.MembershipPlan.create({
    businessId: context.listing2.id, branchId: context.branch2.id, name: `Audience ${audience} ${Date.now()}`,
    price: '1000.00', durationType: 'MONTHLY', durationValue: 1, status: 'ACTIVE', isPublic: true, audience,
  })));
  const business = await asPersona('anonymous').get(`/discovery/businesses/${context.listing2.id}`);
  const branch = await asPersona('anonymous').get(`/discovery/branches/${context.branch2.id}`);
  for (const response of [business, branch]) {
    expect(response.status).toBe(200);
    for (const planRow of audiencePlans) {
      expect(response.body.data.membershipPlans.find((item) => item.id === planRow.id)?.audience).toBe(planRow.audience);
    }
  }
});

test('quote lost at consume time creates no contactless user or subscription', async () => {
  const name = `Quote consume race ${Date.now()}`;
  const actorId = personas.otherTenantOwner.user.id;
  const quote = await pricing.quoteFirstPayment(null, {
    planId: plan.id, businessId: context.listing2.id, branchId: context.branch2.id,
    pricingOptionId: option.id, membershipType: 'INDIVIDUAL', tenantDb: context.tenant2Db,
    newMember: { fullName: name, noContact: true }, actorId,
  });
  const quoteModel = context.tenant2Db.models.MembershipPriceQuote;
  const update = jest.spyOn(quoteModel, 'update').mockResolvedValue([0]);
  try {
    await expect(require('../../src/services/gym.service').enrollMember(
      context.tenant2Db, context.tenant2.id,
      { noContact: true, fullName: name, planId: plan.id, branchId: context.branch2.id,
        pricingOptionId: option.id, membershipType: 'INDIVIDUAL', quoteId: quote.quoteId },
      { id: actorId, role: 'GYM_HOST', canVerify: true },
    )).rejects.toMatchObject({ statusCode: 409, code: 'stale_quote' });
  } finally {
    update.mockRestore();
  }
  const { User } = require('../../src/models/platform');
  expect(await User.count({ where: { fullName: name, contactless: true } })).toBe(0);
  expect(await context.tenant2Db.models.MemberSubscription.count({ where: { userId: { [require('sequelize').Op.in]: await User.findAll({ where: { fullName: name }, attributes: ['id'], raw: true }).then((rows) => rows.map((row) => row.id)) } } })).toBe(0);
});

test('failed enrollment after claiming a quote rolls back every record and leaves the quote reusable', async () => {
  const name = `Quote rollback ${Date.now()}`;
  const actorId = personas.otherTenantOwner.user.id;
  const quote = await pricing.quoteFirstPayment(null, {
    planId: plan.id, businessId: context.listing2.id, branchId: context.branch2.id,
    pricingOptionId: option.id, membershipType: 'INDIVIDUAL', tenantDb: context.tenant2Db,
    newMember: { fullName: name, noContact: true }, actorId,
  });
  const subscriptionModel = context.tenant2Db.models.MemberSubscription;
  const create = jest.spyOn(subscriptionModel, 'create').mockRejectedValueOnce(new Error('injected after quote claim'));
  const { User } = require('../../src/models/platform');
  const findOrCreate = User.findOrCreate.bind(User);
  let attemptedUserId = null;
  const createUser = jest.spyOn(User, 'findOrCreate').mockImplementation(async (...args) => {
    const result = await findOrCreate(...args);
    attemptedUserId = result[0].id;
    return result;
  });
  const input = {
    noContact: true, fullName: name, planId: plan.id, branchId: context.branch2.id,
    pricingOptionId: option.id, membershipType: 'INDIVIDUAL', quoteId: quote.quoteId,
  };
  const actor = { id: actorId, role: 'GYM_HOST', canVerify: true };
  try {
    await expect(require('../../src/services/gym.service').enrollMember(
      context.tenant2Db, context.tenant2.id, input, actor,
    )).rejects.toThrow('injected after quote claim');
  } finally {
    create.mockRestore();
    createUser.mockRestore();
  }

  const users = await User.findAll({ where: { fullName: name, contactless: true }, attributes: ['id'], raw: true });
  expect(attemptedUserId).toBeTruthy();
  expect(users).toHaveLength(0);
  for (const modelName of ['MemberProfile', 'MemberSubscription', 'Payment', 'Invoice']) {
    expect(await context.tenant2Db.models[modelName].count({ where: { userId: attemptedUserId } })).toBe(0);
  }
  const unconsumed = await context.tenant2Db.models.MembershipPriceQuote.findOne({ where: { quoteId: quote.quoteId, consumedAt: null } });
  expect(unconsumed).toBeTruthy();

  const retried = await require('../../src/services/gym.service').enrollMember(
    context.tenant2Db, context.tenant2.id, input, actor,
  );
  expect(retried.userCreated).toBe(true);
  expect(retried.subscription).toBeTruthy();
  expect(await context.tenant2Db.models.MembershipPriceQuote.count({ where: { quoteId: quote.quoteId, consumedAt: { [require('sequelize').Op.ne]: null } } })).toBe(1);
});
