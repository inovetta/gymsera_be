/**
 * NEW-356 — a permitted host may choose the near-future start date while
 * approving a traveller's pending membership payment.
 */
const request = require('supertest');
const { setupTestDatabases, teardownTestDatabases, setupPersonas } = require('../harness');
const { startTestServer, stopTestServer } = require('../harness/test-server');
const { createUser, makeBranchLive } = require('../harness/factories');
const { buildTwoBranchTeam } = require('../harness/two-branch-team');
const subscriptionService = require('../../src/services/subscription.service');
const { computeBusinessDate } = require('../../src/services/ledger.service');
const { addDays, addPlanDuration } = require('../../src/utils/business-date.utils');
const { UserGymMembership } = require('../../src/models/platform');

let app;
let dbHarness;
let personas;
let team;
let listing;
let plan;
let seq = 0;

const approve = (token, paymentId, body) => request(app)
  .post(`/api/v1/payments/${paymentId}/action`)
  .set('Authorization', `Bearer ${token}`)
  .set('X-Organization-Id', team.organizationId)
  .set('Accept', 'application/json')
  .send({ action: 'verify', ...body });

const pendingTraveller = async () => {
  const member = await createUser({
    role: 'MEMBER',
    email: `new356-${++seq}@example.test`,
    fullName: `NEW-356 Traveller ${seq}`,
  });
  return subscriptionService.subscribe(member.id, {
    planId: plan.id,
    businessId: listing.id,
    branchId: team.branchA.id,
  });
};

beforeAll(async () => {
  dbHarness = await setupTestDatabases();
  personas = await setupPersonas(dbHarness);
  team = await buildTwoBranchTeam(dbHarness, personas);
  app = await startTestServer();
  await makeBranchLive(dbHarness.tenant1, team.branchA.id);
  const { GymListing } = require('../../src/models/platform');
  listing = await GymListing.findOne({ where: { organizationId: team.organizationId } });
  plan = await dbHarness.tenant1.models.MembershipPlan.create({
    businessId: listing.id,
    branchId: team.branchA.id,
    name: 'NEW-356 Monthly',
    price: '2500.00',
    durationType: 'MONTHLY',
    durationValue: 1,
    status: 'ACTIVE',
    isPublic: true,
  });
});

afterAll(async () => {
  await stopTestServer();
  await teardownTestDatabases();
});

describe('NEW-356: permissioned traveller approval start date', () => {
  test('owner sets a future date; end date, QR, platform index and audit use it', async () => {
    const { subscription, payment } = await pendingTraveller();
    const branch = await dbHarness.tenant1.models.Branch.findByPk(team.branchA.id);
    const today = computeBusinessDate(new Date(), branch.timezone);
    const startDate = addDays(today, 12);
    const endDate = addPlanDuration(startDate, plan.durationType, plan.durationValue);

    const res = await approve(team.ownerToken, payment.id, { startDate });
    expect(res.status).toBe(200);

    const stored = await dbHarness.tenant1.models.MemberSubscription.findByPk(subscription.id);
    expect(stored.status).toBe('ACTIVE');
    expect(String(stored.startDate)).toBe(startDate);
    expect(String(stored.endDate)).toBe(endDate);
    expect(stored.qrCode).toMatch(/^GE-/);

    const index = await UserGymMembership.findOne({ where: { subscriptionId: subscription.id } });
    expect(index.status).toBe('ACTIVE');
    expect(String(index.startDate)).toBe(startDate);
    expect(String(index.endDate)).toBe(endDate);

    const audit = await dbHarness.tenant1.models.AuditLog.findOne({
      where: { action: 'subscriptions.set_start_date', targetId: subscription.id },
    });
    expect(audit).toBeTruthy();
    expect(audit.actorUserId).toBe(personas.owner.user.id);
    expect(audit.afterState).toMatchObject({ startDate });
  });

  test('today in the branch timezone is accepted', async () => {
    const { subscription, payment } = await pendingTraveller();
    const branch = await dbHarness.tenant1.models.Branch.findByPk(team.branchA.id);
    const today = computeBusinessDate(new Date(), branch.timezone);
    const res = await approve(team.ownerToken, payment.id, { startDate: today });
    expect(res.status).toBe(200);
    expect(String((await subscription.reload()).startDate)).toBe(today);
  });

  test('a past date within 30 days is accepted with permission and a reason', async () => {
    const { subscription, payment } = await pendingTraveller();
    const branch = await dbHarness.tenant1.models.Branch.findByPk(team.branchA.id);
    const today = computeBusinessDate(new Date(), branch.timezone);
    const startDate = addDays(today, -1);
    const res = await approve(team.ownerToken, payment.id, { startDate, reason: 'Member arrived one day late' });
    expect(res.status).toBe(200);
    expect(String((await subscription.reload()).startDate)).toBe(startDate);
  });

  test('a past date without a reason changes nothing', async () => {
    const { subscription, payment } = await pendingTraveller();
    const branch = await dbHarness.tenant1.models.Branch.findByPk(team.branchA.id);
    const today = computeBusinessDate(new Date(), branch.timezone);
    const res = await approve(team.ownerToken, payment.id, { startDate: addDays(today, -1) });
    expect(res.status).toBe(422);
    expect(res.body.code || res.body.error?.code).toBe('reason_required');
    expect((await payment.reload()).status).toBe('PENDING');
    expect((await subscription.reload()).status).toBe('PENDING');
  });

  test('a date 31 days back changes nothing', async () => {
    const { subscription, payment } = await pendingTraveller();
    const branch = await dbHarness.tenant1.models.Branch.findByPk(team.branchA.id);
    const today = computeBusinessDate(new Date(), branch.timezone);
    const res = await approve(team.ownerToken, payment.id, {
      startDate: addDays(today, -31), reason: 'Member requested an old start date',
    });
    expect(res.status).toBe(422);
    expect(res.body.code || res.body.error?.code).toBe('start_date_too_old');
    expect((await payment.reload()).status).toBe('PENDING');
    expect((await subscription.reload()).status).toBe('PENDING');
  });

  test('a date more than 30 branch-local days ahead is rejected', async () => {
    const { subscription, payment } = await pendingTraveller();
    const branch = await dbHarness.tenant1.models.Branch.findByPk(team.branchA.id);
    const today = computeBusinessDate(new Date(), branch.timezone);
    const res = await approve(team.ownerToken, payment.id, { startDate: addDays(today, 31) });
    expect(res.status).toBe(422);
    expect(res.body.code || res.body.error?.code).toBe('start_date_out_of_range');
    expect((await payment.reload()).status).toBe('PENDING');
    expect((await subscription.reload()).status).toBe('PENDING');
  });

  test('manager may verify payments but cannot set startDate without the new grant', async () => {
    const { subscription, payment } = await pendingTraveller();
    const branch = await dbHarness.tenant1.models.Branch.findByPk(team.branchA.id);
    const startDate = addDays(computeBusinessDate(new Date(), branch.timezone), 5);
    const res = await approve(team.managerA.token, payment.id, { startDate });
    expect(res.status).toBe(403);
    expect(res.body.code || res.body.error?.code).toBe('permission_denied');
    expect((await payment.reload()).status).toBe('PENDING');
    expect((await subscription.reload()).status).toBe('PENDING');
  });
});
