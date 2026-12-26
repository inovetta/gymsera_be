const { setupTestDatabases, teardownTestDatabases, setupPersonas } = require('../harness');
const { createUser, createBranch } = require('../harness/factories');
const { personaManager } = require('../harness/personas');
const { v4: uuid } = require('uuid');

const routeNames = [
  'detail', 'roster', 'staff quote', 'add-quote', 'add', 'contactless', 'complete-desk-identity',
  'replace-preview', 'replace', 'remove-preview', 'remove', 'freeze', 'renew-quote', 'renew',
  'cancel', 'refund-quote', 'print-card', 'discard-draft',
];
const reportPaths = ['/reports/families', '/host/reports/families'];

describe('NEW-434 family route branch visibility', () => {
  let harness;
  let personas;
  let ctx;
  let familyPlan;
  let pricingOption;
  let visibleFamilyId;
  let visibleMemberId;
  let hiddenFamilyId;
  let hiddenMemberId;
  let otherBranchId;
  let managerAssignment;

  beforeAll(async () => {
    harness = await setupTestDatabases();
    personas = await setupPersonas(harness);
    ctx = require('../harness/personas').personaManager.context;
    const models = ctx.tenant1Db.models;
    const payer = await createUser({ role: 'MEMBER', email: 'family-scope-matrix-payer@gymsera.test' });
    const member = await createUser({ role: 'MEMBER', email: 'family-scope-matrix-member@gymsera.test' });
    const makePlan = async (branch) => {
      const plan = await models.MembershipPlan.create({
        businessId: branch.businessId, branchId: branch.id, name: `Scope Matrix ${branch.id}`,
        price: '3000.00', joiningFee: 0, securityFee: 0, durationType: 'MONTHLY', durationValue: 1,
        status: 'ACTIVE', isPublic: true, isDeactivated: false, audience: 'EVERYONE', freezeLimitDays: 10,
      });
      const option = await models.MembershipPricingOption.create({
        membershipPlanId: plan.id, durationUnit: 'MONTH', durationValue: 1, membershipType: 'FAMILY',
        label: `Scope Matrix ${branch.id}`, price: '5000.00', status: 'ACTIVE',
      });
      const fp = await models.FamilyMembershipPlan.create({
        branchId: branch.id, pricingOptionId: option.id, name: `Scope Matrix ${branch.id}`, capacity: 4,
        minMembers: 2, maxMembers: 4, pricingMethod: 'PRIMARY_PLUS_PER_ADDITIONAL',
        pricingRules: [{ durationUnit: 'MONTH', durationValue: 1, primaryAmount: 3000, perAdditionalAmount: 1000 }],
        status: 'ACTIVE',
      });
      return { plan, option, familyPlan: fp };
    };
    const primaryPlan = await makePlan(ctx.branch1);
    familyPlan = primaryPlan.familyPlan;
    pricingOption = primaryPlan.option;
    const createFamily = async (branch, fp, id, membershipPlan) => {
      const family = await models.FamilySubscription.create({
        id, branchId: branch.id, familyPlanId: fp.id, primaryUserId: payer.id, payerUserId: payer.id,
        status: 'ACTIVE', paymentId: null, priceSnapshot: {},
      });
      const primarySubscription = await models.MemberSubscription.create({
        userId: payer.id, branchId: branch.id, membershipPlanId: membershipPlan.id,
        status: 'ACTIVE', startDate: '2026-01-01', endDate: '2026-12-01', qrCode: `GE-${id.slice(0, 12)}P`,
      });
      await models.FamilyMember.create({
        familySubscriptionId: family.id, branchId: branch.id, slotNumber: 1, userId: payer.id,
        memberSubscriptionId: primarySubscription.id, relationship: 'PRIMARY', state: 'ACTIVE',
      });
      const subscription = await models.MemberSubscription.create({
        userId: member.id, branchId: branch.id, membershipPlanId: membershipPlan.id,
        status: 'ACTIVE', startDate: '2026-01-01', endDate: '2026-12-01', qrCode: `GE-${id.slice(0, 12)}`,
      });
      const rosterMember = await models.FamilyMember.create({
        familySubscriptionId: family.id, branchId: branch.id, slotNumber: 2, userId: member.id,
        memberSubscriptionId: subscription.id, relationship: 'CHILD', state: 'ACTIVE',
      });
      return { family, rosterMember, primarySubscription, payer };
    };
    visibleFamilyId = uuid();
    const visible = await createFamily(ctx.branch1, familyPlan, visibleFamilyId, primaryPlan.plan);
    visibleMemberId = visible.rosterMember.id;
    const payment = await models.Payment.create({
      userId: visible.payer.id, paymentFor: 'MEMBERSHIP', referenceEntityId: visible.primarySubscription.id,
      branchId: ctx.branch1.id, method: 'BANK_TRANSFER', amount: '5000.00', currency: 'PKR',
      status: 'COMPLETED', businessDate: '2026-12-26', paidAt: new Date(),
    });
    await visible.family.update({ paymentId: payment.id });

    const otherBranch = await createBranch(ctx.tenant1Db, ctx.branch1.businessId, { branchName: `Scope Matrix Hidden ${Date.now()}` });
    otherBranchId = otherBranch.id;
    const hiddenPlan = await makePlan(otherBranch);
    const hidden = await createFamily(otherBranch, hiddenPlan.familyPlan, uuid(), hiddenPlan.plan);
    hiddenFamilyId = hidden.family.id;
    hiddenMemberId = hidden.rosterMember.id;

    managerAssignment = await models.RoleAssignment.findOne({ where: { userId: personas.manager.user.id, status: 'ACTIVE' } });
    await models.AssignmentOverride.bulkCreate([
      'family.view', 'family.manage', 'members.create', 'members.create.direct', 'subscriptions.pause.direct',
      'subscriptions.create', 'subscriptions.create.direct', 'subscriptions.cancel', 'payments.refund', 'family.reports.view',
    ].map((permissionKey) => ({
      id: uuid(), assignmentId: managerAssignment.id, branchId: ctx.branch1.id,
      permissionKey, effect: 'DENY', createdBy: personas.owner.user.id,
    })));
    const { Tenant } = require('../../src/models/platform');
    await Tenant.increment('permissionVersion', { by: 1, where: { id: personas.owner.organizationId } });
  });

  afterAll(async () => { await teardownTestDatabases(); });

  const callFamilyRoute = async (routeName, familyId, branchId) => {
    const base = `/host/families/${familyId}`;
    const routeMemberId = familyId === hiddenFamilyId ? hiddenMemberId : visibleMemberId;
    const memberPath = `${base}/members/${routeMemberId}`;
    const actor = personaManager.as('manager');
    switch (routeName) {
      case 'detail': return actor.get(base);
      case 'roster': return actor.get(`/host/families?branchId=${branchId}`);
      case 'staff quote': return actor.post('/host/families/staff/quote', { familyId, branchId, pricingOptionId: pricingOption.id });
      case 'add-quote': return actor.post(`${base}/members/add-quote`, {});
      case 'add': return actor.post(`${base}/members/add`, {});
      case 'contactless': return actor.post(`${base}/members/contactless`, {});
      case 'complete-desk-identity': return actor.post(`${memberPath}/complete-desk-identity`, {});
      case 'replace-preview': return actor.post(`${memberPath}/replace-preview`, {});
      case 'replace': return actor.post(`${memberPath}/replace`, {});
      case 'remove-preview': return actor.post(`${memberPath}/remove-preview`, {});
      case 'remove': return actor.post(`${memberPath}/remove`, {});
      case 'freeze': return actor.post(`${memberPath}/freeze`, {});
      case 'renew-quote': return actor.post(`${base}/renew-quote`, {});
      case 'renew': return actor.post(`${base}/renew`, {});
      case 'cancel': return actor.post(`${base}/cancel`, {});
      case 'refund-quote': return actor.get(`${base}/refund-quote`);
      case 'print-card': return actor.get(`${memberPath}/print-card`);
      case 'discard-draft': return actor.post(`/host/families/staff/${familyId}/discard-draft`, {});
      default: throw new Error(`Unknown route case: ${routeName}`);
    }
  };

  test.each(routeNames)('%s returns 404 when the caller has no branch grants', async (routeName) => {
    const result = await callFamilyRoute(routeName, hiddenFamilyId, otherBranchId);
    expect(result.status).toBe(404);
    if (routeName === 'discard-draft') expect(result.body.error.code).toBe('family_not_found');
  });

  test('discard-draft returns 404 for a missing family', async () => {
    const result = await personaManager.as('manager').post(`/host/families/staff/${uuid()}/discard-draft`, {});
    expect(result.status).toBe(404);
    expect(result.body.error.code).toBe('family_not_found');
  });

  test.each(routeNames)('%s returns 403 when the caller sees the branch but lacks its operation permission', async (routeName) => {
    const result = await callFamilyRoute(routeName, visibleFamilyId, ctx.branch1.id);
    expect(result.status).toBe(403);
  });

  test.each(reportPaths)('%s uses 404 for no branch access and 403 for missing report permission', async (path) => {
    expect((await personaManager.as('manager').get(`${path}?branchId=${otherBranchId}`)).status).toBe(404);
    expect((await personaManager.as('manager').get(`${path}?branchId=${ctx.branch1.id}`)).status).toBe(403);
    const owner = await personaManager.as('owner').get(`${path}?branchId=${ctx.branch1.id}&groupBy=status`);
    expect(owner.status).toBe(200);
    expect(owner.body.data).toBeTruthy();
  });

  test('report aliases return the same data to a caller with family.reports.view', async () => {
    const query = `?branchId=${ctx.branch1.id}&groupBy=status`;
    const legacy = await personaManager.as('owner').get(`/reports/families${query}`);
    const alias = await personaManager.as('owner').get(`/host/reports/families${query}`);
    expect(legacy.status).toBe(200);
    expect(alias.status).toBe(200);
    expect(alias.body.data).toEqual(legacy.body.data);
  });

  test('family refund action follows payments.refund alone', async () => {
    const models = ctx.tenant1Db.models;
    const familyViewDeny = await models.AssignmentOverride.findOne({
      where: { assignmentId: managerAssignment.id, branchId: ctx.branch1.id, permissionKey: 'family.view', effect: 'DENY' },
    });
    await familyViewDeny.destroy();
    await models.AssignmentOverride.findOrCreate({
      where: { assignmentId: managerAssignment.id, branchId: ctx.branch1.id, permissionKey: 'payments.view', effect: 'DENY' },
      defaults: { createdBy: personas.owner.user.id },
    });
    const { Tenant } = require('../../src/models/platform');
    await Tenant.increment('permissionVersion', { by: 1, where: { id: personas.owner.organizationId } });

    const ownerRead = await personaManager.as('owner').get(`/host/families/${visibleFamilyId}`);
    expect(ownerRead.status).toBe(200);
    expect(ownerRead.body.data.family.allowedActions.refund).toEqual({ allowed: true, reasonCode: null });
    expect((await personaManager.as('owner').get(`/host/families/${visibleFamilyId}/refund-quote`)).status).toBe(200);

    const managerRead = await personaManager.as('manager').get(`/host/families/${visibleFamilyId}`);
    expect(managerRead.status).toBe(200);
    expect(managerRead.body.data.family.allowedActions.refund).toEqual({ allowed: false, reasonCode: 'permission_denied' });
    expect((await personaManager.as('manager').get(`/host/families/${visibleFamilyId}/refund-quote`)).status).toBe(403);

    const refundDeny = await models.AssignmentOverride.findOne({ where: { assignmentId: managerAssignment.id, branchId: ctx.branch1.id, permissionKey: 'payments.refund', effect: 'DENY' } });
    await refundDeny.destroy();
    await models.AssignmentOverride.create({ id: uuid(), assignmentId: managerAssignment.id, branchId: ctx.branch1.id, permissionKey: 'payments.refund', effect: 'ALLOW', createdBy: personas.owner.user.id });
    await Tenant.increment('permissionVersion', { by: 1, where: { id: personas.owner.organizationId } });
    const refundOnlyRead = await personaManager.as('manager').get(`/host/families/${visibleFamilyId}`);
    expect(refundOnlyRead.status).toBe(200);
    expect(refundOnlyRead.body.data.family.allowedActions.refund).toEqual({ allowed: true, reasonCode: null });
    expect((await personaManager.as('manager').get(`/host/families/${visibleFamilyId}/refund-quote`)).status).toBe(200);
  });
});
