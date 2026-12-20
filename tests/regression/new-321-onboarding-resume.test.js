/**
 * NEW-321 (owner 2026-11-30, decision R-122 replaces contract J12): the Become a Host draft is fully server-side, so
 * any device can resume it. The owner saw, after submit, the plan step opened on a second device fall back to an
 * empty "Organization" step.
 *
 * Before: the draft lived on the phone only (J12; app setup_draft_store.dart); the server first saw the business at
 * the submit; no read said where the host was (GET /organizations/me has the data after submit but no step, and
 * nothing before submit); there was no route to save a step.
 *
 * Now: PATCH /organizations/:organizationId/first-business saves any subset of the first-business keys at every step
 * (FirstBranch in draft mode: 0 to 5 photos, plans may be empty), and GET /organizations/me/onboarding answers the
 * whole state { organization, business, branch, photos, plans, plan, documents, currentStep, completedSteps }.
 */
const { setupTestDatabases, teardownTestDatabases, setupPersonas, asPersona, factories } = require('../harness');
const { stopTestServer } = require('../harness/test-server');
const { firstBranchInput } = require('../harness/first-branch-input');
const { signToken } = require('../../src/utils/jwt.utils');
const { PlatformPackage, Tenant } = require('../../src/models/platform');

const PHOTOS = [1, 2, 3, 4].map((n) => `https://cdn.gymsera.test/users/u/staging/p${n}.jpg`);
let pkg;

beforeAll(async () => {
  const h = await setupTestDatabases();
  await setupPersonas(h);
  pkg = await PlatformPackage.create({ name: 'Starter', price: 1000, billingCycle: 'MONTHLY', status: 'ACTIVE' });
});
afterAll(async () => {
  await stopTestServer();
  await teardownTestDatabases();
});

/** A signed-in person and two "devices" (two tokens of the same account). */
const newHost = async () => {
  const user = await factories.createUser({ email: `n321-${Date.now()}-${Math.random().toString(36).slice(2, 7)}@new321.test`, role: 'MEMBER' });
  const tokenFor = (role, organizationId) => signToken({ sub: user.id, id: user.id, email: user.email, role, isVerified: true, ...(organizationId && { organizationId }) });
  const reg = await asPersona('anonymous', { Authorization: `Bearer ${tokenFor('MEMBER')}` }).post('/organizations/register').send({ email: user.email, cityId: 1 });
  expect(reg.status).toBe(201);
  const organizationId = reg.body.data.organization.id;
  const device = () => {
    const token = tokenFor('GYM_HOST', organizationId);
    return () => asPersona('anonymous', { Authorization: `Bearer ${token}` });
  };
  return { user, organizationId, phone: device(), tablet: device() };
};

const state = async (as) => {
  const res = await as().get('/organizations/me/onboarding');
  expect(res.status).toBe(200);
  return res.body.data.onboarding;
};

test('saved step by step on one device, the other device resumes on the right step with every field', async () => {
  const { organizationId, phone, tablet } = await newHost();
  const save = async (body, expectedStep) => {
    const res = await phone().patch(`/organizations/${organizationId}/first-business`).send(body);
    expect(res.status).toBe(200);
    expect(res.body.data.onboarding.currentStep).toBe(expectedStep);
    expect((await state(tablet)).currentStep).toBe(expectedStep);
  };

  expect((await state(tablet)).currentStep).toBe('organization');
  await save({ organizationName: 'Iron Brand' }, 'business');
  // R-112: the draft branch is named after the business, so branch details are already complete.
  await save({ firstBusinessName: 'Iron Gym', firstBusinessDescription: 'Weights', genderType: 'MIXED' }, 'branchLocation');
  expect((await state(tablet)).branch.branchName).toBe('Iron Gym');
  await save({ firstBranch: { branchName: 'Iron Gym Clifton', tagline: 'Lift', establishedYear: 2019 } }, 'branchLocation');
  const location = await firstBranchInput();
  await save({ firstBranch: { cityId: location.cityId, areaId: location.areaId, address: 'Main Street', latitude: 24.86, longitude: 67.01 } }, 'contactHours');
  await save({ firstBranch: { phone: '+923001234567', openingTime: '06:00', closingTime: '22:00', facilitiesJson: ['Parking', 'Showers'] } }, 'photos');
  await save({ firstBranch: { imagesJson: PHOTOS.slice(0, 2) } }, 'photos');
  await save({ firstBranch: { imagesJson: PHOTOS }, coverImageUrl: PHOTOS[0] }, 'packages');
  await save({ firstBranch: { packages: [{ name: 'Monthly', price: 3000, durationType: 'MONTHLY', durationValue: 1, isPublic: true }] } }, 'review');

  const s = await state(tablet);
  expect(s.organization).toMatchObject({ id: organizationId, name: 'Iron Brand', status: 'DRAFT', kycStatus: 'NOT_SUBMITTED', onboardingStep: 1 });
  expect(s.business).toEqual({ name: 'Iron Gym', description: 'Weights', genderType: 'MIXED', logoUrl: null, coverImageUrl: PHOTOS[0] });
  expect(s.branch).toMatchObject({
    branchName: 'Iron Gym Clifton', tagline: 'Lift', establishedYear: 2019, cityId: 1, areaId: location.areaId,
    address: 'Main Street', phone: '+923001234567', facilitiesJson: ['Parking', 'Showers'], openingTime: '06:00', closingTime: '22:00',
  });
  expect(s.branch.imagesJson).toBeUndefined(); // photos and plans are their own keys
  expect(s.photos).toEqual(PHOTOS);
  expect(s.plans).toEqual([expect.objectContaining({ name: 'Monthly', price: 3000 })]);
  expect(s.completedSteps).toEqual(['organization', 'business', 'branchDetails', 'branchLocation', 'contactHours', 'amenities', 'photos', 'packages']);
  expect(s.plan).toEqual({ selectedPackageId: null, selectedPackage: null, paymentMethod: null, subscription: null });
});

test('after submit the other device lands on the plan step with the whole application, then submitted after finalize', async () => {
  const { organizationId, phone, tablet } = await newHost();
  const submit = await phone().post(`/organizations/${organizationId}/first-business`).send({
    organizationName: 'Plan Brand', firstBusinessName: 'Plan Gym', genderType: 'FEMALE_ONLY', coverImageUrl: PHOTOS[0],
    firstBranch: await firstBranchInput({ imagesJson: PHOTOS.slice(0, 3), facilitiesJson: ['Sauna'] }),
  });
  expect(submit.status).toBe(200);

  let s = await state(tablet);
  expect(s.currentStep).toBe('plan');
  expect(s.organization).toMatchObject({ name: 'Plan Brand', kycStatus: 'PENDING', onboardingStep: 3 });
  expect(s.business).toMatchObject({ name: 'Plan Gym', genderType: 'FEMALE_ONLY', coverImageUrl: PHOTOS[0] });
  expect(s.branch).toMatchObject({ branchName: 'Main Branch', address: 'Main Street', phone: '+923001234567', facilitiesJson: ['Sauna'] });
  expect(s.photos).toEqual(PHOTOS.slice(0, 3));
  expect(s.plans).toHaveLength(1);

  expect((await phone().post(`/organizations/${organizationId}/select-package`).send({ packageId: pkg.id })).status).toBe(200);
  s = await state(tablet);
  expect(s.currentStep).toBe('plan');
  expect(s.plan.selectedPackage).toEqual({ id: pkg.id, name: 'Starter', price: '1000.00', billingCycle: 'MONTHLY' });

  expect((await tablet().post(`/organizations/${organizationId}/finalize`).send({ paymentMethod: 'PAY_LATER' })).status).toBe(200);
  s = await state(phone);
  expect(s.currentStep).toBe('submitted');
  expect(s.organization.status).toBe('PENDING_REVIEW');
  expect(s.plan.paymentMethod).toBe('PAY_LATER');
});

test('a draft save keeps what it does not send, and the submit rules still apply at submit', async () => {
  const { organizationId, phone } = await newHost();
  await phone().patch(`/organizations/${organizationId}/first-business`).send({ firstBranch: { facilitiesJson: ['Pool'], imagesJson: PHOTOS.slice(0, 1) } });
  const res = await phone().patch(`/organizations/${organizationId}/first-business`).send({ firstBranch: { branchName: 'Keep Things' } });
  expect(res.status).toBe(200);
  expect(res.body.data.onboarding.branch.facilitiesJson).toEqual(['Pool']);
  expect(res.body.data.onboarding.photos).toEqual(PHOTOS.slice(0, 1));

  const tooMany = await phone().patch(`/organizations/${organizationId}/first-business`).send({ firstBranch: { imagesJson: [...PHOTOS, 'https://x.test/5.jpg', 'https://x.test/6.jpg'] } });
  expect(tooMany.status).toBe(422);
  expect(tooMany.body.error.details[0]).toMatchObject({ field: 'firstBranch', code: 'photos_too_many' });
  const unknown = await phone().patch(`/organizations/${organizationId}/first-business`).send({ firstBranch: { gymName: 'x' } });
  expect(unknown.status).toBe(422);
  const unknownTop = await phone().patch(`/organizations/${organizationId}/first-business`).send({ kycDocumentsJson: [] });
  expect(unknownTop.status).toBe(422);

  // the submit (POST) still needs 3 photos
  const early = await phone().post(`/organizations/${organizationId}/first-business`).send({
    organizationName: 'Early Brand', firstBusinessName: 'Early Gym', firstBranch: await firstBranchInput({ imagesJson: PHOTOS.slice(0, 1) }),
  });
  expect(early.status).toBe(422);
  expect((await Tenant.findByPk(organizationId)).kycStatus).toBe('NOT_SUBMITTED');
});

test('wizard draft save and resume preserve valid audiences and default legacy plans to EVERYONE', async () => {
  for (const audience of ['EVERYONE', 'WOMEN', 'MEN']) {
    const { organizationId, phone, tablet } = await newHost();
    const saved = await phone().patch(`/organizations/${organizationId}/first-business`).send({
      firstBranch: { packages: [{ name: `Plan ${audience}`, price: 3000, audience }] },
    });
    expect(saved.status).toBe(200);
    expect(saved.body.data.onboarding.plans[0].audience).toBe(audience);
    expect((await state(tablet)).plans[0].audience).toBe(audience);
  }

  const legacy = await newHost();
  const oldStyleSave = await legacy.phone().patch(`/organizations/${legacy.organizationId}/first-business`).send({
    firstBranch: { packages: [{ name: 'Legacy Plan', price: 3000 }] },
  });
  expect(oldStyleSave.status).toBe(200);
  expect(oldStyleSave.body.data.onboarding.plans[0].audience).toBe('EVERYONE');
  expect((await state(legacy.tablet)).plans[0].audience).toBe('EVERYONE');
});

test('wizard draft rejects an invalid plan audience with the standard validation response', async () => {
  const { organizationId, phone } = await newHost();
  const invalid = await phone().patch(`/organizations/${organizationId}/first-business`).send({
    firstBranch: { packages: [{ name: 'Invalid Plan', price: 3000, audience: 'ANYONE' }] },
  });
  expect(invalid.status).toBe(422);
});

test('only the owner saves or reads it; no organization is 404 organization_not_found', async () => {
  const a = await newHost();
  const b = await newHost();
  const other = await b.phone().patch(`/organizations/${a.organizationId}/first-business`).send({ organizationName: 'Hijack' });
  expect(other.status).toBe(404);
  expect((await Tenant.findByPk(a.organizationId)).organizationName).not.toBe('Hijack');

  const lone = await factories.createUser({ email: 'n321-lone@new321.test', role: 'GYM_HOST', isHost: true });
  const res = await asPersona('anonymous', { Authorization: `Bearer ${signToken({ sub: lone.id, id: lone.id, role: 'GYM_HOST', isVerified: true })}` }).get('/organizations/me/onboarding');
  expect(res.status).toBe(404);
  expect(res.body.code).toBe('organization_not_found');
});
