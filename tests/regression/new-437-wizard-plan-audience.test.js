/** NEW-437: first-branch wizard plans retain and enforce the membership audience. */
const { setupTestDatabases, teardownTestDatabases, setupPersonas, asPersona, factories } = require('../harness');
const { stopTestServer } = require('../harness/test-server');
const { personaManager } = require('../harness/personas');
const { Tenant, GymListing, TenantSubscription } = require('../../src/models/platform');
const TenantDbManager = require('../../src/database/TenantDbManager');
const { approveFirstBusiness } = require('../harness/business-proof');
const { firstBranchInput } = require('../harness/first-branch-input');
const { signToken } = require('../../src/utils/jwt.utils');
const { validateFirstBranch } = require('../../src/validators/first-branch.validator');

let admin;
let organizationId;
const databaseNames = [];
const PHOTOS = [1, 2, 3].map((n) => `https://cdn.gymsera.test/new-437/${n}.jpg`);

beforeAll(async () => {
  const h = await setupTestDatabases();
  await setupPersonas(h);
  admin = personaManager.personas.platformAdmin.user;
  organizationId = personaManager.context.tenant1.id;
  await TenantSubscription.update({ branchCount: 20 }, { where: { organizationId } });
});

afterAll(async () => {
  const { getAdminConnection } = require('../harness');
  const conn = await getAdminConnection();
  for (const name of databaseNames) await conn.query(`DROP DATABASE IF EXISTS \`${name}\``).catch(() => {});
  await stopTestServer();
  await teardownTestDatabases();
});

const registerWizardHost = async () => {
  const user = await factories.createUser({ email: `new437-${Date.now()}-${Math.random().toString(36).slice(2, 7)}@test.invalid`, role: 'MEMBER' });
  const token = signToken({ sub: user.id, id: user.id, email: user.email, role: 'MEMBER', isVerified: true });
  const registration = await asPersona('anonymous', { Authorization: `Bearer ${token}` }).post('/organizations/register')
    .send({ email: user.email, cityId: 1 });
  expect(registration.status).toBe(201);
  const id = registration.body.data.organization.id;
  const hostToken = signToken({ sub: user.id, id: user.id, email: user.email, role: 'GYM_HOST', isVerified: true, organizationId: id });
  return { id, request: () => asPersona('anonymous', { Authorization: `Bearer ${hostToken}` }) };
};

test('first-branch package audience accepts the three values and defaults only when omitted', () => {
  for (const audience of ['EVERYONE', 'WOMEN', 'MEN']) {
    expect(validateFirstBranch({ packages: [{ name: 'Plan', price: 10, audience }] }, { draft: true })).toBe(true);
  }
  expect(validateFirstBranch({ packages: [{ name: 'Legacy', price: 10 }] }, { draft: true })).toBe(true);
  expect(() => validateFirstBranch({ packages: [{ name: 'Bad', price: 10, audience: 'ALL' }] }, { draft: true }))
    .toThrow('packages[0].audience must be EVERYONE, WOMEN, or MEN');
});

test('provisioning keeps each audience and gives old packages EVERYONE', async () => {
  const organizationCode = `test_n437_${Date.now().toString(36)}`;
  databaseNames.push(`gymsera_${organizationCode}`);
  const tenant = await factories.createTenant({
    organizationCode, status: 'PENDING_REVIEW', connectionStringEncrypted: null, paymentMethod: 'BANK_TRANSFER',
    genderType: 'MIXED', cityId: 1,
    firstBranchDraft: { branchName: 'Main', packages: [
      { name: 'Everyone', price: 100, audience: 'EVERYONE' },
      { name: 'Women', price: 200, audience: 'WOMEN' },
      { name: 'Men', price: 300, audience: 'MEN' },
      { name: 'Legacy', price: 400 },
    ] },
  });
  await require('../../src/services/admin.service').approveTenant(tenant.id, admin.id);
  await tenant.reload();
  await approveFirstBusiness(tenant.id, admin.id);
  const db = await TenantDbManager.getConnection(tenant.id, tenant.connectionStringEncrypted);
  const plans = await db.models.MembershipPlan.findAll({ order: [['name', 'ASC']] });
  expect(Object.fromEntries(plans.map((plan) => [plan.name, plan.audience]))).toEqual({
    Everyone: 'EVERYONE', Legacy: 'EVERYONE', Men: 'MEN', Women: 'WOMEN',
  });
});

test('draft save and resume preserve package audience; invalid values return 422 without replacing the saved audience', async () => {
  const host = await registerWizardHost();
  const saved = await host.request().patch(`/organizations/${host.id}/first-business`).send({
    firstBusinessName: 'Audience Gym', genderType: 'MIXED',
    firstBranch: { packages: [{ name: 'Women Plan', price: 25, audience: 'WOMEN' }] },
  });
  expect(saved.status).toBe(200);
  expect(saved.body.data.onboarding.plans).toEqual([expect.objectContaining({ name: 'Women Plan', audience: 'WOMEN' })]);

  const incompatible = await host.request().patch(`/organizations/${host.id}/first-business`).send({
    genderType: 'FEMALE_ONLY',
    firstBranch: { packages: [{ name: 'Men Plan', price: 25, audience: 'MEN' }] },
  });
  expect(incompatible.status).toBe(422);
  expect(incompatible.body.error.code).toBe('plan_audience_incompatible_with_gym_gender');
  expect((await Tenant.findByPk(host.id)).firstBranchDraft.packages[0].audience).toBe('WOMEN');

  const invalid = await host.request().patch(`/organizations/${host.id}/first-business`).send({
    firstBranch: { packages: [{ name: 'Bad Plan', price: 25, audience: 'ANYONE' }] },
  });
  expect(invalid.status).toBe(422);
  expect((await Tenant.findByPk(host.id)).firstBranchDraft.packages[0].audience).toBe('WOMEN');
});

test('resume returns a saved audience even when it no longer matches the updated business gender', async () => {
  const host = await registerWizardHost();
  const saved = await host.request().patch(`/organizations/${host.id}/first-business`).send({
    firstBusinessName: 'Changed Gender Gym', genderType: 'MIXED',
    firstBranch: { packages: [{ name: 'Men Plan', price: 25, audience: 'MEN' }] },
  });
  expect(saved.status).toBe(200);

  await Tenant.update({ genderType: 'FEMALE_ONLY' }, { where: { id: host.id } });
  const resumed = await host.request().get('/organizations/me/onboarding');
  expect(resumed.status).toBe(200);
  expect(resumed.body.data.onboarding.plans).toEqual([
    expect.objectContaining({ name: 'Men Plan', audience: 'MEN' }),
  ]);
});

test('incompatible audience is refused before the new business or its Gym row is created', async () => {
  const beforeListings = await GymListing.count({ where: { organizationId } });
  const db = personaManager.context.tenant1Db;
  const beforeGyms = await db.models.Gym.count();
  const firstBranch = await firstBranchInput({
    branchName: 'Rejected Audience Branch',
    packages: [{ name: 'Men Plan', price: 100, audience: 'MEN', isPublic: true }],
  });
  const response = await asPersona('owner').post('/host/businesses').send({
    businessName: 'Rejected Audience Business', genderType: 'FEMALE_ONLY', firstBranch,
  });
  expect(response.status).toBe(422);
  expect(response.body.error.code).toBe('plan_audience_incompatible_with_gym_gender');
  expect(await GymListing.count({ where: { organizationId } })).toBe(beforeListings);
  expect(await db.models.Gym.count()).toBe(beforeGyms);
});
