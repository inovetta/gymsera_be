const audience = require('../../src/services/membership-audience.service');
const { MIGRATIONS, TARGET_SCHEMA_VERSION } = require('../../src/database/tenant-migration-runner');
const fs = require('fs');
const path = require('path');
const source = (file) => fs.readFileSync(path.resolve(__dirname, '../../src', file), 'utf8');
const reportsService = require('../../src/services/reports.service');
const planController = require('../../src/controllers/membership-plans.controller');
const accessService = require('../../src/services/access.service');
const membershipService = require('../../src/services/membership.service');
const { User } = require('../../src/models/platform');
const { resolveEffectiveGender } = require('../../src/services/effective-gender.service');

describe('NEW-432 plan audience', () => {
  afterEach(() => jest.restoreAllMocks());
  const plan = (audienceValue) => ({ id: 'p1', audience: audienceValue });
  const modelsFor = (gender, gymGender = null) => ({
    MemberProfile: { findOne: jest.fn(async () => gender ? { gender } : null) },
    MemberSubscription: { findOne: jest.fn(async () => gymGender ? { gymGender } : null) },
  });

  test.each([
    ['FEMALE', 'WOMEN'], ['WOMAN', 'WOMEN'], ['MALE', 'MEN'], ['MAN', 'MEN'], ['other', 'OTHER'], [null, null],
  ])('normalizes gender %s to %s', (input, expected) => {
    expect(audience.normalizeGender(input)).toBe(expected);
  });

  test('travellers can quote only matching or EVERYONE plans and missing gender gets the explicit profile error', async () => {
    jest.spyOn(User, 'findByPk')
      .mockResolvedValueOnce({ gender: 'FEMALE', contactless: false })
      .mockResolvedValueOnce({ gender: 'MALE', contactless: false })
      .mockResolvedValueOnce({ gender: null, contactless: false })
      .mockResolvedValueOnce({ gender: null, contactless: false });
    await expect(audience.assertAudience(modelsFor('FEMALE'), plan('WOMEN'), 'u1')).resolves.toBe(true);
    await expect(audience.assertAudience(modelsFor('MALE'), plan('WOMEN'), 'u1')).rejects.toMatchObject({ code: 'plan_audience_mismatch', statusCode: 409 });
    await expect(audience.assertAudience(modelsFor(null), plan('MEN'), 'u1')).rejects.toMatchObject({ code: 'profile_gender_required', statusCode: 409 });
    await expect(audience.assertAudience(modelsFor(null), plan('EVERYONE'), 'u1')).resolves.toBe(true);
  });

  test('linked account gender wins over gymGender and accountless staff members use gymGender', async () => {
    jest.spyOn(User, 'findByPk').mockImplementation(async (userId) => userId === 'linked' ? { gender: 'MALE', contactless: false } : null);
    await expect(audience.assertAudience(modelsFor('MALE'), plan('WOMEN'), 'linked', { staffManaged: true, gymGender: 'FEMALE' })).rejects.toMatchObject({ code: 'plan_audience_mismatch' });
    await expect(audience.assertAudience(modelsFor('MALE'), plan('WOMEN'), 'unlinked', { staffManaged: true, gymGender: 'FEMALE' })).resolves.toBe(true);
    await expect(resolveEffectiveGender(modelsFor('MALE', 'FEMALE'), 'unlinked', { staffManaged: true })).resolves.toBe('FEMALE');
  });

  test('same-plan renewal checks matching, mismatched, unknown and unavailable account gender', async () => {
    const renewal = { allowSamePlanRenewal: true, currentPlanId: 'p1' };
    jest.spyOn(User, 'findByPk')
      .mockResolvedValueOnce({ id: 'matching', gender: 'FEMALE', contactless: false })
      .mockResolvedValueOnce({ id: 'mismatch', gender: 'MALE', contactless: false })
      .mockResolvedValueOnce({ id: 'unknown', gender: null, contactless: false });
    await expect(audience.assertAudience(modelsFor('MALE'), plan('WOMEN'), 'matching', renewal)).resolves.toBe(true);
    await expect(audience.assertAudience(modelsFor('FEMALE'), plan('WOMEN'), 'mismatch', renewal)).rejects.toMatchObject({ statusCode: 409, code: 'plan_audience_mismatch' });
    await expect(audience.assertAudience(modelsFor('FEMALE'), plan('WOMEN'), 'unknown', renewal)).resolves.toBe(true);
    jest.spyOn(User, 'findByPk').mockRejectedValue(new Error('platform unavailable'));
    await expect(audience.assertAudience(modelsFor('FEMALE'), plan('WOMEN'), 'unavailable', renewal)).rejects.toMatchObject({ statusCode: 503, code: 'gender_lookup_unavailable' });
  });

  test('same-plan renewal never blocks EVERYONE and OTHER only qualifies for EVERYONE', async () => {
    const renewal = { allowSamePlanRenewal: true, currentPlanId: 'p1' };
    jest.spyOn(User, 'findByPk').mockResolvedValue({ id: 'other', gender: 'OTHER', contactless: false });
    await expect(audience.assertAudience(modelsFor('FEMALE'), plan('EVERYONE'), 'other', renewal)).resolves.toBe(true);
    await expect(audience.assertAudience(modelsFor('FEMALE'), plan('MEN'), 'other', renewal)).rejects.toMatchObject({ code: 'plan_audience_mismatch' });
  });

  test('discovery suppresses restricted plan visibility and emits only a safe warning on resolver failure', () => {
    const body = source('services/discovery.service.js');
    expect(body).toMatch(/console\.warn\('Could not resolve account gender for discovery; restricted plan visibility is suppressed\.'\)/);
    expect(body).toMatch(/catch \(_\) \{[\s\S]*membershipPlans = \[\]/);
  });

  test('restricted women and men can read matching plus EVERYONE plans and write only their own audience; owner sees all', async () => {
    const owned = jest.spyOn(membershipService, 'listOwnedTenants').mockResolvedValue([]);
    const resolve = jest.spyOn(accessService, 'resolve').mockImplementation(async (_db, _org, _user, _branch) => ({ genderScope: _user === 'women' ? 'FEMALE_ONLY' : 'MALE_ONLY' }));
    const makeReq = (id) => ({ user: { id, organizationId: 'org' }, tenantDb: { organizationId: 'org', models: { Branch: { findAll: jest.fn(async () => [{ id: 'b1' }]) } } } });
    const women = makeReq('women');
    await expect(planController.assertPlanAudienceScope(women, plan('WOMEN'))).resolves.toBe(true);
    await expect(planController.assertPlanAudienceScope(women, plan('EVERYONE'))).resolves.toBe(true);
    await expect(planController.assertPlanAudienceScope(women, plan('MEN'))).rejects.toMatchObject({ statusCode: 404, code: 'not_found' });
    await expect(planController.assertPlanAudienceScope(women, plan('EVERYONE'), 'EVERYONE')).rejects.toMatchObject({ statusCode: 404, code: 'not_found' });
    const men = makeReq('men');
    await expect(planController.assertPlanAudienceScope(men, plan('MEN'))).resolves.toBe(true);
    await expect(planController.assertPlanAudienceScope(men, plan('EVERYONE'))).resolves.toBe(true);
    await expect(planController.assertPlanAudienceScope(men, plan('WOMEN'))).rejects.toMatchObject({ statusCode: 404, code: 'not_found' });
    const owner = { user: { id: 'owner', organizationId: 'org', isOwner: true }, tenantDb: { organizationId: 'org' } };
    await expect(planController.assertPlanAudienceScope(owner, plan('WOMEN'), 'WOMEN')).resolves.toBe(true);
    await expect(planController.assertPlanAudienceScope(owner, plan('MEN'), 'MEN')).resolves.toBe(true);
    owned.mockRestore();
    resolve.mockRestore();
  });

  test.each([
    ['FEMALE_ONLY', 'MEN'], ['MALE_ONLY', 'WOMEN'],
  ])('rejects %s gym plans for %s audience', (gymGenderType, planAudience) => {
    let error;
    try { audience.assertGymAudienceCompatible(gymGenderType, planAudience); } catch (caught) { error = caught; }
    expect(error).toMatchObject({ code: 'plan_audience_incompatible_with_gym_gender', statusCode: 422 });
  });
  test('mixed gyms allow all plan audiences', () => {
    expect(() => audience.assertGymAudienceCompatible('MIXED', 'MEN')).not.toThrow();
    expect(() => audience.assertGymAudienceCompatible('MIXED', 'WOMEN')).not.toThrow();
  });

  test('visibility sets match logged-in and logged-out audience rules', () => {
    expect(audience.allowedAudiences('WOMEN')).toEqual(['EVERYONE', 'WOMEN']);
    expect(audience.allowedAudiences('MEN')).toEqual(['EVERYONE', 'MEN']);
    expect(audience.allowedAudiences(null)).toEqual(['EVERYONE']);
    expect(source('services/membership-plan.service.js')).toMatch(/if \(userId\)[\s\S]*where\.audience = \{ \[Op\.in\]/);
    expect(source('routes/membership-plans.routes.js')).toMatch(/optionalAuthenticate/);
    expect(source('routes/discovery.routes.js')).toMatch(/optionalAuthenticate/);
    expect(source('services/membership-plan.service.js')).toMatch(/if \(userId\)[\s\S]*where\.audience = \{ \[Op\.in\]/);
    expect(source('services/discovery.service.js')).toMatch(/if \(userId\)[\s\S]*membershipPlans = membershipPlans\.filter/);
  });

  test('mixed-family validation fails when any member does not match', async () => {
    jest.spyOn(User, 'findByPk').mockImplementation(async (id) => ({ gender: id === 'adult-1' ? 'FEMALE' : 'MALE', contactless: false }));
    const results = await Promise.allSettled([
      audience.assertAudience(modelsFor('FEMALE'), plan('WOMEN'), 'adult-1'),
      audience.assertAudience(modelsFor('MALE'), plan('WOMEN'), 'adult-2'),
    ]);
    expect(results[0].status).toBe('fulfilled');
    expect(results[1].reason).toMatchObject({ code: 'plan_audience_mismatch', statusCode: 409 });
  });

  test('staff scoping, gym restrictions, direct mutation checks, and immutable existing access are wired', () => {
    expect(source('controllers/membership-plans.controller.js')).toMatch(/assertPlanAudienceScope/);
    expect(source('controllers/subscriptions.controller.js')).toMatch(/assertStaffCanUsePlanAudience/);
    expect(source('services/membership-audience.service.js')).toMatch(/plan_audience_incompatible_with_gym_gender/);
    expect(source('services/subscription.service.js')).toMatch(/assertAudience\(models, plan, userId/);
    expect(source('services/attendance.service.js')).not.toMatch(/plan\.audience|membershipPlan\.audience/);
    expect(source('services/gym.service.js')).toMatch(/assertAudience\(tenantDb\.models, plan, targetUserId, \{ staffManaged: true, gymGender: normalizedGymGender \}\)/);
    expect(source('services/effective-gender.service.js')).toMatch(/MemberSubscription\.findOne/);
    expect(source('services/membership-plan.service.js')).toMatch(/activeSubscriptionCount/);
    expect(source('database/tenant-schema-baseline.js')).toMatch(/40: async \(s\) => allAdded\(s, ADDS\[40\]\)/);
  });

  test('tenant 040 adds audience columns without changing legacy subscription/payment rows', async () => {
    const migration = MIGRATIONS.find((row) => row.version === 40);
    expect(migration.name).toBe('040_membership_plan_audience');
    expect(TARGET_SCHEMA_VERSION).toBeGreaterThanOrEqual(40);
    const queries = [];
    const sequelize = {
      getQueryInterface: () => ({ describeTable: async (table) => table === 'membership_plans' ? { id: {} } : { id: {} } }),
      query: async (sql) => queries.push(sql),
    };
    await migration.up(sequelize, {});
    expect(queries.some((sql) => /membership_plans ADD COLUMN audience/.test(sql))).toBe(true);
    expect(queries.some((sql) => /membership_pricing_snapshots ADD COLUMN audience/.test(sql))).toBe(true);
    expect(queries.every((sql) => !/UPDATE (member_subscriptions|payments|invoices)/i.test(sql))).toBe(true);
  });

  test('revenue aggregate groups by option, duration, and transaction audience', async () => {
    const payments = [
      { id: 'pay1', branchId: 'b1', amount: '100.00', currency: 'PKR' },
      { id: 'pay2', branchId: 'b1', amount: '50.00', currency: 'PKR' },
    ];
    const snapshots = [
      { paymentId: 'pay1', pricingOptionId: 'opt1', durationUnit: 'MONTH', durationValue: 1, membershipType: 'INDIVIDUAL', audience: 'WOMEN' },
    ];
    const tenantDb = { models: {
      Payment: { findAll: async () => payments },
      MembershipPricingSnapshot: { findAll: async () => snapshots },
    } };
    const result = await reportsService.membershipRevenueByPricing(tenantDb, { groupBy: 'audience' });
    expect(result.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ groupKey: 'WOMEN', amount: 100, audience: 'WOMEN', paymentCount: 1 }),
      expect.objectContaining({ groupKey: 'EVERYONE', amount: 50, durationUnit: 'LEGACY', paymentCount: 1 }),
    ]));
  });
});
