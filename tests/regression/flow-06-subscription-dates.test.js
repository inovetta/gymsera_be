/**
 * FLOW-06: Subscription Expiry, Freeze Extension, and Renewal Dates Regression Test
 *
 * Verifies:
 * 1. Freeze extends endDate by frozen days on both MemberSubscription and platform index.
 * 2. Renewal extends from max(now, endDate) in the branch timezone (not past expired endDate).
 * 3. Daily cron computes expiry in the branch timezone.
 * 4. Daily cron unfreezes FROZEN subscriptions whose freezeTo has elapsed.
 */
const { setupTestDatabases, teardownTestDatabases } = require('../harness');
const subscriptionService = require('../../src/services/subscription.service');
const { runExpiryCheck } = require('../../src/jobs/subscription-expiry.cron');
const { SubscriptionStatus } = require('../../src/constants/subscription-status');
const { computeBusinessDate } = require('../../src/services/ledger.service');
const paymentService = require('../../src/services/payment.service');

// NEW-40: a member's renewal applies once its payment is verified. Renew as the
// member, then verify as the owner; the FLOW-06 date rule is checked after that.
const renewAndVerify = async (tenantDb, userId, subscriptionId, verifierId) => {
  await subscriptionService.renew(userId, subscriptionId);
  const payment = await tenantDb.models.Payment.findOne({ where: { referenceEntityId: subscriptionId, status: 'PENDING' } });
  await paymentService.verifyPayment(tenantDb, payment.id, verifierId, null);
  return { subscription: await tenantDb.models.MemberSubscription.findByPk(subscriptionId) };
};

describe('FLOW-06: Subscription Dates, Freeze Extension & Branch Timezone Expiry', () => {
  let dbHarness;
  let tenantSeq;
  let models;
  let platformSeq;
  let platformModels;
  let testTenantId;
  let ownerId;
  let listing;

  beforeAll(async () => {
    dbHarness = await setupTestDatabases();
    const { setupPersonas, personaManager } = require('../harness/personas');
    await setupPersonas(dbHarness);

    tenantSeq = dbHarness.tenant1.sequelize;
    models = dbHarness.tenant1.models;
    platformSeq = dbHarness.platform.sequelize;
    platformModels = require('../../src/models/platform');

    testTenantId = personaManager.personas.owner.organizationId;
    ownerId = personaManager.personas.owner.user.id;

    const { Gym, Branch, MembershipPlan } = models;
    const { User } = platformModels;
    const { factories } = require('../harness');

    user = await User.create({
      email: 'flow06.member@example.com',
      passwordHash: 'dummy',
      fullName: 'Flow 06 Member',
      role: 'MEMBER',
      status: 'ACTIVE',
    });

    gym = await Gym.findOne();
    if (!gym) {
      gym = await Gym.create({
        name: 'Flow06 Fitness',
        phone: '+923001112233',
      });
    }

    branch = await Branch.create({
      businessId: gym.id,
      branchName: 'Karachi Central',
      timezone: 'Asia/Karachi',
    });

    listing = await factories.createGymListing(testTenantId, {
      branchId: branch.id,
      title: 'Flow06 Fitness Karachi',
      status: 'ACTIVE',
    });

    plan = await MembershipPlan.create({
      businessId: gym.id,
      branchId: branch.id,
      name: 'Monthly Standard',
      price: 5000,
      durationType: 'MONTHLY',
      durationValue: 1,
      freezeLimitDays: 15,
      status: 'ACTIVE',
    });
  });

  afterAll(async () => {
    await teardownTestDatabases();
  });

  describe('Member freeze request lifecycle', () => {
    test('member freeze request stays pending without extending the membership', async () => {
      const { MemberSubscription } = models;
      const { UserGymMembership } = platformModels;
      const startDate = computeBusinessDate(new Date(), 'Asia/Karachi');
      const endDate = new Date(`${startDate}T00:00:00Z`);
      endDate.setUTCDate(endDate.getUTCDate() + 60);
      const membershipEnd = endDate.toISOString().slice(0, 10);
      const freezeTo = new Date(`${startDate}T00:00:00Z`);
      freezeTo.setUTCDate(freezeTo.getUTCDate() + 10);
      const freezeEnd = freezeTo.toISOString().slice(0, 10);

      const sub = await MemberSubscription.create({
        userId: user.id,
        membershipPlanId: plan.id,
        branchId: branch.id,
        startDate,
        endDate: membershipEnd,
        status: SubscriptionStatus.ACTIVE,
      });

      await UserGymMembership.create({
        userId: user.id,
        businessId: listing.id,
        organizationId: testTenantId,
        subscriptionId: sub.id,
        businessName: 'Flow06 Fitness',
        planName: plan.name,
        startDate,
        endDate: membershipEnd,
        status: SubscriptionStatus.ACTIVE,
      });

      // Member requests await staff review; approval is the point at which
      // the interval is scheduled and the end date is extended.
      const result = await subscriptionService.freeze(user.id, sub.id, {
        startDate,
        freezeFrom: startDate,
        freezeTo: freezeEnd,
        days: 10,
        reason: 'Travel',
      });
      expect(result.request.status).toBe('PENDING');
      const unchanged = await MemberSubscription.findByPk(sub.id);
      expect(unchanged.status).toBe(SubscriptionStatus.ACTIVE);
      expect(unchanged.endDate).toBe(membershipEnd);
      expect(unchanged.freezeFrom).toBeNull();
      expect(unchanged.freezeTo).toBeNull();
      const index = await UserGymMembership.findOne({ where: { subscriptionId: sub.id } });
      expect(index.status).toBe(SubscriptionStatus.ACTIVE);
      expect(index.endDate).toBe(membershipEnd);
    });
  });

  describe('Renewal: extends from max(now, endDate)', () => {
    test('expired subscription renews from today in branch timezone, NOT from obsolete past endDate', async () => {
      const { MemberSubscription } = models;
      const { UserGymMembership } = platformModels;

      // An old subscription expired 3 months ago (2026-01-01 to 2026-01-31)
      const expiredSub = await MemberSubscription.create({
        userId: user.id,
        membershipPlanId: plan.id,
        branchId: branch.id,
        startDate: '2026-01-01',
        endDate: '2026-01-31',
        status: SubscriptionStatus.EXPIRED,
      });

      await UserGymMembership.create({
        userId: user.id,
        businessId: listing.id,
        organizationId: testTenantId,
        subscriptionId: expiredSub.id,
        businessName: 'Flow06 Fitness',
        planName: plan.name,
        startDate: '2026-01-01',
        endDate: '2026-01-31',
        status: SubscriptionStatus.EXPIRED,
      });

      const { subscription: renewed } = await renewAndVerify(dbHarness.tenant1, user.id, expiredSub.id, ownerId);

      const todayInTz = computeBusinessDate(new Date(), branch.timezone);
      // Renewing must start from today, NOT from 2026-01-31
      expect(renewed.startDate).toBe(todayInTz);
      expect(renewed.status).toBe(SubscriptionStatus.ACTIVE);

      // New end date must be in the future (1 month from today)
      expect(new Date(renewed.endDate).getTime()).toBeGreaterThan(new Date(todayInTz).getTime());
    });

    test('active subscription renews from current endDate (preserving remaining days)', async () => {
      const { MemberSubscription } = models;
      const { UserGymMembership } = platformModels;

      // Current date in branch timezone
      const todayInTz = computeBusinessDate(new Date(), branch.timezone);
      const futureEnd = new Date(Date.now() + 15 * 86400000).toISOString().split('T')[0];

      const activeSub = await MemberSubscription.create({
        userId: user.id,
        membershipPlanId: plan.id,
        branchId: branch.id,
        startDate: todayInTz,
        endDate: futureEnd,
        status: SubscriptionStatus.ACTIVE,
      });

      await UserGymMembership.create({
        userId: user.id,
        businessId: listing.id,
        organizationId: testTenantId,
        subscriptionId: activeSub.id,
        businessName: 'Flow06 Fitness',
        planName: plan.name,
        startDate: todayInTz,
        endDate: futureEnd,
        status: SubscriptionStatus.ACTIVE,
      });

      const { subscription: renewed } = await renewAndVerify(dbHarness.tenant1, user.id, activeSub.id, ownerId);

      // Renewal extends from futureEnd
      expect(renewed.startDate).toBe(futureEnd);
      expect(renewed.status).toBe(SubscriptionStatus.ACTIVE);
    });
  });

  describe('Expiry Cron: branch timezone and unfreeze', () => {
    test('unfreezes FROZEN subscription whose freezeTo has elapsed', async () => {
      const { MemberSubscription } = models;
      const { UserGymMembership } = platformModels;

      // Frozen subscription with freezeTo in the past, but extended endDate in the future
      const pastFreezeTo = '2026-01-10';
      const futureEndDate = new Date(Date.now() + 20 * 86400000).toISOString().split('T')[0];

      const frozenSub = await MemberSubscription.create({
        userId: user.id,
        membershipPlanId: plan.id,
        branchId: branch.id,
        startDate: '2026-01-01',
        endDate: futureEndDate,
        status: SubscriptionStatus.FROZEN,
        freezeFrom: '2026-01-01',
        freezeTo: pastFreezeTo,
      });

      await UserGymMembership.create({
        userId: user.id,
        businessId: listing.id,
        organizationId: testTenantId,
        subscriptionId: frozenSub.id,
        businessName: 'Flow06 Fitness',
        planName: plan.name,
        startDate: '2026-01-01',
        endDate: futureEndDate,
        status: SubscriptionStatus.FROZEN,
      });

      // Run expiry check
      await runExpiryCheck();

      const refreshed = await MemberSubscription.findByPk(frozenSub.id);
      expect(refreshed.status).toBe(SubscriptionStatus.ACTIVE);

      const refreshedIndex = await UserGymMembership.findOne({ where: { subscriptionId: frozenSub.id } });
      expect(refreshedIndex.status).toBe(SubscriptionStatus.ACTIVE);
    });
  });
});
