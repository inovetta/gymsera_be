/**
 * NEW-250 / NEW-429: staff Cancel and Freeze on a member's subscription answered 404 "Subscription not found"
 * in the CMS (Subscriptions › Subscription Detail) and in the app (Gyms & Operations › Subscriptions).
 *
 * Cause: both clients sent staff to the MEMBER routes POST /subscriptions/:id/cancel|freeze. Since
 * NEW-08 those resolve the subscription through the platform index filtered by the CALLER's user id
 * (subscription.service.js _resolveBySubscriptionId), so for a host or desk user the lookup is always
 * empty. Fix: POST /subscriptions/staff/:id/cancel|freeze from the caller's own tenant database.
 * Cancel uses subscriptions.cancel; direct freeze uses the NEW-429 lifecycle and
 * `subscriptions.freeze.request.review` permission.
 *
 * Verifies: success (rules of the member route: freeze moves the end date by the frozen days, cancel
 * at once; platform index follows), wrong id, other tenant, a branch the caller cannot see, already
 * cancelled, not ACTIVE for freeze, plan freeze limit, duplicate request (sequential and at the same
 * time), REQUEST tier (desk) queues an approval request and changes nothing, device sync queued on
 * cancel, member freeze requests await staff review, and active/frozen member cancellation is refused.
 */
const request = require('supertest');
const { QueryTypes } = require('sequelize');
const { setupTestDatabases, teardownTestDatabases, setupPersonas, factories } = require('../harness');
const { personaManager } = require('../harness/personas');
const { startTestServer, stopTestServer } = require('../harness/test-server');
const { gymDateFromToday } = require('../helpers/gym-today');
const { UserGymMembership, GymListing } = require('../../src/models/platform');
const registry = require('../../src/services/devices/device-registry.service');
const triggers = require('../../src/services/devices/device-triggers');
const attendanceService = require('../../src/services/attendance.service');
const membershipLifecycle = require('../../src/services/membership-lifecycle.service');
const { computeBusinessDate } = require('../../src/services/ledger.service');

let app;
let personas;
let ctx;
let db1;
let plan;
let noFreezePlan;
let tenant2Plan;
let otherBranch;
let seq = 0;

const T1 = () => personas.owner.organizationId;

const makeSub = async ({ status = 'ACTIVE', planRow = plan, branch = ctx.branch1, db = db1, organizationId = T1(), user = null } = {}) => {
  const member = user || await factories.createUser({ email: `n250-${++seq}@new250.test`, fullName: `N250 Member ${seq}`, role: 'MEMBER' });
  const sub = await db.models.MemberSubscription.create({
    userId: member.id,
    membershipPlanId: planRow.id,
    branchId: branch.id,
    status,
    startDate: gymDateFromToday(-1, branch.timezone),
    endDate: gymDateFromToday(29, branch.timezone),
  });
  const listing = await GymListing.findOne({ where: { organizationId } });
  await UserGymMembership.create({
    userId: member.id, organizationId, businessId: listing.id, subscriptionId: sub.id,
    businessName: listing.name, planName: planRow.name, startDate: sub.startDate, endDate: sub.endDate, status,
  });
  return { sub, member };
};

const staff = (persona, path, body = {}, organizationId = T1()) =>
  request(app).post(`/api/v1/subscriptions/staff/${path}`)
    .set('Authorization', `Bearer ${persona.token}`)
    .set('X-Organization-Id', organizationId)
    .send(body);

const freezeBody = () => ({ freezeFrom: gymDateFromToday(1), freezeTo: gymDateFromToday(8) });
const reload = (sub) => sub.reload();
const indexOf = (sub) => UserGymMembership.findOne({ where: { subscriptionId: sub.id } });

beforeAll(async () => {
  const dbHarness = await setupTestDatabases();
  personas = await setupPersonas(dbHarness);
  ctx = personaManager.context;
  db1 = ctx.tenant1Db;
  app = await startTestServer();

  plan = await db1.models.MembershipPlan.create({
    businessId: ctx.branch1.businessId, branchId: ctx.branch1.id, name: 'Standard 250', price: 3000,
    durationType: 'MONTHLY', durationValue: 1, status: 'ACTIVE', freezeLimitDays: 14,
  });
  noFreezePlan = await db1.models.MembershipPlan.create({
    businessId: ctx.branch1.businessId, branchId: ctx.branch1.id, name: 'No Freeze 250', price: 3000,
    durationType: 'MONTHLY', durationValue: 1, status: 'ACTIVE', freezeLimitDays: 0,
  });
  tenant2Plan = await ctx.tenant2Db.models.MembershipPlan.create({
    businessId: ctx.branch2.businessId, branchId: ctx.branch2.id, name: 'Tenant2 250', price: 3000,
    durationType: 'MONTHLY', durationValue: 1, status: 'ACTIVE', freezeLimitDays: 14,
  });
  otherBranch = await factories.createBranch(db1, ctx.listing1.id, { name: 'N250 Other Branch' });
});

afterAll(async () => {
  await triggers.settled();
  await stopTestServer();
  await teardownTestDatabases();
});

describe('NEW-250: staff Cancel', () => {
  test('the owner cancels a member subscription at once; the platform index follows', async () => {
    const { sub } = await makeSub();
    const res = await staff(personas.owner, `${sub.id}/cancel`);
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('EXECUTED');
    expect(res.body.data.subscription.id).toBe(sub.id);
    expect(res.body.data.subscription.status).toBe('CANCELLED');
    const row = await reload(sub);
    expect(row.status).toBe('CANCELLED');
    expect(row.cancelledAt).not.toBeNull();
    expect((await indexOf(sub)).status).toBe('CANCELLED');
  });

  test('a branch manager of that branch cancels too (DIRECT tier)', async () => {
    const { sub } = await makeSub({ status: 'FROZEN' });
    const res = await staff(personas.manager, `${sub.id}/cancel`);
    expect(res.status).toBe(200);
    expect((await reload(sub)).status).toBe('CANCELLED');
  });

  test('wrong id: 404, nothing written', async () => {
    const res = await staff(personas.owner, '7f1a2b3c-4d5e-4f60-8a7b-9c0d1e2f3a4b/cancel');
    expect(res.status).toBe(404);
  });

  test('another tenant\'s subscription: 404 with the caller\'s own tenant, and the row is untouched', async () => {
    const { sub } = await makeSub({ db: ctx.tenant2Db, branch: ctx.branch2, planRow: tenant2Plan, organizationId: ctx.tenant2.id });
    const res = await staff(personas.owner, `${sub.id}/cancel`);
    expect(res.status).toBe(404);
    const viaOtherTenantHeader = await staff(personas.owner, `${sub.id}/cancel`, {}, ctx.tenant2.id);
    expect([403, 404]).toContain(viaOtherTenantHeader.status);
    expect((await reload(sub)).status).toBe('ACTIVE');
  });

  test('a branch the caller cannot see answers like a wrong id', async () => {
    const { sub } = await makeSub({ branch: otherBranch });
    const res = await staff(personas.manager, `${sub.id}/cancel`);
    expect(res.status).toBe(404);
    expect((await reload(sub)).status).toBe('ACTIVE');
  });

  test('already cancelled and expired: 409', async () => {
    const { sub } = await makeSub({ status: 'CANCELLED' });
    const res = await staff(personas.owner, `${sub.id}/cancel`);
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/already cancelled/);
    const { sub: expired } = await makeSub({ status: 'EXPIRED' });
    expect((await staff(personas.owner, `${expired.id}/cancel`)).status).toBe(409);
  });

  test('duplicate request: the second answers 409; two at the same time cancel once', async () => {
    const { sub } = await makeSub();
    expect((await staff(personas.owner, `${sub.id}/cancel`)).status).toBe(200);
    expect((await staff(personas.owner, `${sub.id}/cancel`)).status).toBe(409);

    const { sub: raced } = await makeSub();
    const [a, b] = await Promise.all([
      staff(personas.owner, `${raced.id}/cancel`),
      staff(personas.owner, `${raced.id}/cancel`),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
  });

  test('front desk (REQUEST tier) queues an approval request and changes nothing; same key = same request', async () => {
    const { sub } = await makeSub();
    const send = () => request(app).post(`/api/v1/subscriptions/staff/${sub.id}/cancel`)
      .set('Authorization', `Bearer ${personas.frontDesk.token}`)
      .set('X-Organization-Id', T1())
      .set('Idempotency-Key', `n250-cancel-${sub.id}`)
      .send({});
    const first = await send();
    expect(first.status).toBe(202);
    expect(first.body.data.status).toBe('PENDING');
    const second = await send();
    expect(second.status).toBe(202);
    expect(second.body.data.requestId).toBe(first.body.data.requestId);
    expect(second.body.data.duplicate).toBe(true);
    expect((await reload(sub)).status).toBe('ACTIVE');
    const reqRow = await db1.models.ApprovalRequest.findByPk(first.body.data.requestId);
    expect(reqRow.actionKey).toBe('subscriptions.cancel');
    expect(reqRow.branchId).toBe(ctx.branch1.id);
  });

  test('a trainer (no subscriptions.cancel) is refused', async () => {
    const { sub } = await makeSub();
    const res = await staff(personas.trainer, `${sub.id}/cancel`);
    expect([403, 404]).toContain(res.status);
    expect((await reload(sub)).status).toBe('ACTIVE');
  });

  test('cancel queues the device sync for the member (member removed from the access devices)', async () => {
    await registry.createDevice({
      organizationId: T1(), tenantDb: db1, branchId: ctx.branch1.id, businessId: ctx.branch1.businessId || null,
      name: 'N250 Door', direction: 'in', importFirst: false, createdBy: personas.owner.user.id,
    });
    expect(await triggers.hasDevices(db1.sequelize)).toBe(true);
    const { sub, member } = await makeSub();
    await triggers.settled();
    const res = await staff(personas.owner, `${sub.id}/cancel`);
    expect(res.status).toBe(200);
    await triggers.settled();
    const rows = await db1.sequelize.query(
      'SELECT payload_json FROM capacity_outbox WHERE event_type = \'DEVICE_RECONCILE\' AND JSON_CONTAINS(payload_json, JSON_QUOTE(?), \'$.memberIds\')',
      { replacements: [member.id], type: QueryTypes.SELECT }
    );
    const reasons = rows.map((r) => (typeof r.payload_json === 'string' ? JSON.parse(r.payload_json) : r.payload_json).reason);
    expect(reasons).toContain('subscription_cancelled');
  });
});

describe('NEW-250: staff Freeze', () => {
  test('the owner approves a future freeze: subscription remains ACTIVE until its start date, with dates/end date kept', async () => {
    const { sub } = await makeSub();
    const res = await staff(personas.owner, `${sub.id}/freeze`, freezeBody());
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('EXECUTED');
    const row = await reload(sub);
    expect(row.status).toBe('ACTIVE');
    expect(String(row.freezeFrom).slice(0, 10)).toBe(gymDateFromToday(1));
    expect(String(row.endDate).slice(0, 10)).toBe(gymDateFromToday(29 + 7));
    const idx = await indexOf(sub);
    expect(idx.status).toBe('ACTIVE');
    expect(String(idx.endDate).slice(0, 10)).toBe(gymDateFromToday(29 + 7));
  });

  test('wrong id 404; other tenant 404', async () => {
    expect((await staff(personas.owner, '7f1a2b3c-4d5e-4f60-8a7b-9c0d1e2f3a4b/freeze', freezeBody())).status).toBe(404);
    const { sub } = await makeSub({ db: ctx.tenant2Db, branch: ctx.branch2, planRow: tenant2Plan, organizationId: ctx.tenant2.id });
    expect((await staff(personas.owner, `${sub.id}/freeze`, freezeBody())).status).toBe(404);
    expect((await reload(sub)).status).toBe('ACTIVE');
  });

  test('not ACTIVE (cancelled, already frozen): 409', async () => {
    const { sub } = await makeSub({ status: 'CANCELLED' });
    expect((await staff(personas.owner, `${sub.id}/freeze`, freezeBody())).status).toBe(409);
    const { sub: frozen } = await makeSub({ status: 'FROZEN' });
    expect((await staff(personas.owner, `${frozen.id}/freeze`, freezeBody())).status).toBe(409);
  });

  test('duplicate request: the end date moves once; two at the same time freeze once', async () => {
    const { sub } = await makeSub();
    expect((await staff(personas.owner, `${sub.id}/freeze`, freezeBody())).status).toBe(200);
    expect((await staff(personas.owner, `${sub.id}/freeze`, freezeBody())).status).toBe(409);
    expect(String((await reload(sub)).endDate).slice(0, 10)).toBe(gymDateFromToday(36));

    const { sub: raced } = await makeSub();
    const [a, b] = await Promise.all([
      staff(personas.owner, `${raced.id}/freeze`, freezeBody()),
      staff(personas.owner, `${raced.id}/freeze`, freezeBody()),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(String((await reload(raced)).endDate).slice(0, 10)).toBe(gymDateFromToday(36));
  });

  test('the plan rules hold: no freeze on a plan that does not allow it, none over the limit', async () => {
    const { sub } = await makeSub({ planRow: noFreezePlan });
    expect((await staff(personas.owner, `${sub.id}/freeze`, freezeBody())).status).toBe(422);
    const { sub: long } = await makeSub();
    const res = await staff(personas.owner, `${long.id}/freeze`, { freezeFrom: gymDateFromToday(1), freezeTo: gymDateFromToday(30) });
    expect(res.status).toBe(422);
    expect((await reload(long)).status).toBe('ACTIVE');
  });

  test('missing or reversed dates: 422 before anything runs', async () => {
    const { sub } = await makeSub();
    expect((await staff(personas.owner, `${sub.id}/freeze`, {})).status).toBe(422);
    expect((await staff(personas.owner, `${sub.id}/freeze`, { freezeFrom: gymDateFromToday(5), freezeTo: gymDateFromToday(2) })).status).toBe(422);
  });

  test('front desk lacks the freeze permission and is refused', async () => {
    const { sub } = await makeSub();
    const res = await staff(personas.frontDesk, `${sub.id}/freeze`, freezeBody());
    expect(res.status).toBe(403);
    expect((await reload(sub)).status).toBe('ACTIVE');
  });
});

describe('NEW-429: traveller freeze request and cancellation rules', () => {
  test('staff on the member routes still get 404 (NEW-08 kept)', async () => {
    const { sub } = await makeSub();
    const res = await request(app).post(`/api/v1/subscriptions/${sub.id}/cancel`)
      .set('Authorization', `Bearer ${personas.owner.token}`).send({});
    expect(res.status).toBe(404);
    expect((await reload(sub)).status).toBe('ACTIVE');
  });

  test('legacy member freeze body now creates a pending request; active cancel is refused', async () => {
    const { sub } = await makeSub({ user: personas.member.user });
    const submitFreeze = () => request(app).post(`/api/v1/subscriptions/${sub.id}/freeze`)
      .set('Authorization', `Bearer ${personas.member.token}`).set('Idempotency-Key', `n250-freeze-${sub.id}`).send(freezeBody());
    const [frozen, retry] = await Promise.all([submitFreeze(), submitFreeze()]);
    expect(frozen.status).toBe(202);
    expect(frozen.body.data.code).toBe('freeze_request_pending');
    expect(frozen.body.message).toContain('remains active');
    expect(retry.status).toBe(202);
    expect(await db1.models.MembershipFreeze.count({ where: { subscriptionId: sub.id, status: 'PENDING' } })).toBe(1);
    expect((await reload(sub)).status).toBe('ACTIVE');
    const cancelled = await request(app).post(`/api/v1/subscriptions/${sub.id}/cancel`)
      .set('Authorization', `Bearer ${personas.member.token}`).send({});
    expect(cancelled.status).toBe(403);
    expect(cancelled.body.code).toBe('member_cancel_not_allowed');
    expect((await reload(sub)).status).toBe('ACTIVE');
    expect((await indexOf(sub)).status).toBe('ACTIVE');
  });

  test('member lifecycle detail aliases accept either subscription id and return branch-local freeze dates', async () => {
    const { sub } = await makeSub({ user: personas.member.user });
    const index = await indexOf(sub);
    const routes = [
      `/api/v1/me/subscriptions/${sub.id}`,
      `/api/v1/me/subscriptions/${index.id}`,
      `/api/v1/subscriptions/${sub.id}`,
      `/api/v1/subscriptions/${sub.id}/detail`,
    ];
    for (const route of routes) {
      const response = await request(app).get(route).set('Authorization', `Bearer ${personas.member.token}`);
      expect(response.status).toBe(200);
      const branch = await db1.models.Branch.findByPk(sub.branchId);
      const today = computeBusinessDate(new Date(), branch.timezone || 'Asia/Karachi');
      expect(response.body.data.subscription.freeze.minStartDate).toBe(today);
      expect(response.body.data.subscription.freeze.maxStartDate).toBe(
        [membershipLifecycle.addDays(today, 30), membershipLifecycle.addDays(String(sub.endDate).slice(0, 10), -1)].sort()[0],
      );
    }
  });

  test('freeze allowance error includes remainingDays details', async () => {
    const { sub } = await makeSub({ user: personas.member.user });
    const response = await request(app).post(`/api/v1/subscriptions/${sub.id}/freeze`)
      .set('Authorization', `Bearer ${personas.member.token}`)
      .send({ startDate: gymDateFromToday(1), days: 15, reason: 'Travel' });
    expect(response.status).toBe(422);
    expect(response.body.code).toBe('freeze_allowance_exceeded');
    expect(response.body.error.details.remainingDays).toBe(14);
  });

  test('staff detail includes freeze history and list rows expose freeze review action', async () => {
    const { sub } = await makeSub({ user: personas.member.user });
    const started = await staff(personas.owner, `${sub.id}/freeze`, {
      startDate: gymDateFromToday(0), days: 3, reason: 'Staff approved freeze',
    });
    expect(started.status).toBe(200);

    const detail = await request(app).get(`/api/v1/subscriptions/staff/${sub.id}`)
      .set('Authorization', `Bearer ${personas.owner.token}`).set('X-Organization-Id', T1());
    expect(detail.status).toBe(200);
    expect(detail.body.data).toMatchObject({
      freeze: { allowanceDays: 14, usedDays: 3, remainingDays: 11 },
      allowedActions: { freezeReview: { allowed: true } },
    });
    expect(detail.body.data.freezes[0]).toMatchObject({
      status: 'APPROVED', source: 'STAFF', startDate: gymDateFromToday(0), endDate: gymDateFromToday(2),
      requestedDays: 3, approvedDays: 3, actualDays: null, reason: 'Staff approved freeze', isActive: true,
    });
    expect(detail.body.data.freezes[0]).toHaveProperty('id');
    expect(detail.body.data.freezes[0]).toHaveProperty('reviewNote');

    const list = await request(app).get(`/api/v1/subscriptions/staff?branchId=${ctx.branch1.id}`)
      .set('Authorization', `Bearer ${personas.owner.token}`).set('X-Organization-Id', T1());
    expect(list.status).toBe(200);
    const row = list.body.data.subscriptions.find((item) => item.id === sub.id);
    expect(row.allowedActions.freezeReview).toEqual({ allowed: true });
  });

  test('staff reviews a pending freeze with audit and an exact end-date extension', async () => {
    const { sub } = await makeSub({ user: personas.member.user });
    const frozen = await request(app).post(`/api/v1/subscriptions/${sub.id}/freeze`)
      .set('Authorization', `Bearer ${personas.member.token}`).send({ startDate: gymDateFromToday(1), days: 4, reason: 'Travel' });
    expect(frozen.status).toBe(202);
    const freezeId = frozen.body.data.request.id;
    const queue = await request(app).get('/api/v1/subscriptions/staff/freeze-requests')
      .set('Authorization', `Bearer ${personas.owner.token}`).set('X-Organization-Id', T1());
    expect(queue.status).toBe(200);
    expect(queue.body.data.requests.map((r) => r.id)).toContain(freezeId);
    const queued = queue.body.data.requests.find((r) => r.id === freezeId);
    expect(queued).toMatchObject({
      memberName: personas.member.user.fullName,
      branchName: ctx.branch1.branchName,
      startDate: gymDateFromToday(1),
      freezeEndDate: gymDateFromToday(4),
      membershipStartDate: sub.startDate,
      membershipEndDate: sub.endDate,
    });
    expect(queued).toHaveProperty('memberCode');

    const decision = await request(app).post(`/api/v1/subscriptions/staff/freeze-requests/${freezeId}/decide`)
      .set('Authorization', `Bearer ${personas.owner.token}`).set('X-Organization-Id', T1())
      .send({ decision: 'APPROVE' });
    expect(decision.status).toBe(200);
    expect(decision.body.data.request.status).toBe('APPROVED');
    expect(String((await reload(sub)).endDate).slice(0, 10)).toBe(gymDateFromToday(33));
    const audit = await db1.models.AuditLog.findOne({ where: { action: 'membership.freeze.approve', targetId: freezeId } });
    expect(audit).toBeTruthy();
  });

  test('member can withdraw only their own pending freeze request', async () => {
    const { sub } = await makeSub({ user: personas.member.user });
    const created = await request(app).post(`/api/v1/subscriptions/${sub.id}/freeze`)
      .set('Authorization', `Bearer ${personas.member.token}`).send({ startDate: gymDateFromToday(1), days: 2, reason: 'Travel' });
    expect(created.status).toBe(202);
    const route = `/api/v1/subscriptions/${sub.id}/freeze/withdraw`;
    const withdrawn = await request(app).post(route).set('Authorization', `Bearer ${personas.member.token}`).send({});
    expect(withdrawn.status).toBe(200);
    expect(withdrawn.body.data.request.status).toBe('WITHDRAWN');
    expect(await db1.models.MembershipFreeze.count({ where: { subscriptionId: sub.id, pendingSubscriptionId: sub.id } })).toBe(0);
    const repeated = await request(app).post(route).set('Authorization', `Bearer ${personas.member.token}`).send({});
    expect(repeated.status).toBe(409);
    expect(repeated.body.code).toBe('freeze_request_decided');
    const notMine = await request(app).post(`/api/v1/subscriptions/${sub.id}/freeze/withdraw`)
      .set('Authorization', `Bearer ${personas.trainer.token}`).send({});
    expect(notMine.status).toBe(404);
  });

  test('member expiry reminder uses branch 10:00 and follows an end-date change', async () => {
    await plan.update({ isPublic: true });
    const { sub } = await makeSub({ user: personas.member.user });
    const set = await request(app).put(`/api/v1/subscriptions/${sub.id}/reminder`)
      .set('Authorization', `Bearer ${personas.member.token}`).send({ daysBefore: 3 });
    expect(set.status).toBe(200);
    const first = await db1.models.MembershipReminder.findOne({ where: { subscriptionId: sub.id } });
    const firstAt = first.remindAt.getTime();
    const timezone = (await db1.models.Branch.findByPk(sub.branchId)).timezone || 'Asia/Karachi';
    expect(new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(first.remindAt)).toBe('10:00');
    const detail = await request(app).get(`/api/v1/subscriptions/${sub.id}`)
      .set('Authorization', `Bearer ${personas.member.token}`);
    expect(detail.status).toBe(200);
    expect(detail.body.data.subscription).toMatchObject({
      canBuyAgain: true, freeze: { allowed: true, allowanceDays: 14 }, reminder: { daysBefore: 3 },
    });
    await sub.update({ endDate: gymDateFromToday(39) });
    await first.reload();
    expect(first.remindAt.getTime()).not.toBe(firstAt);
    expect(String(first.endDate).slice(0, 10)).toBe(gymDateFromToday(39));
  });

  test('reminder is rejected unless ACTIVE or FROZEN and not yet expired', async () => {
    const { sub: pending } = await makeSub({ status: 'PENDING', user: personas.member.user });
    const path = `/api/v1/subscriptions/${pending.id}/reminder`;
    const res = await request(app).put(path).set('Authorization', `Bearer ${personas.member.token}`).send({ daysBefore: 3 });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('reminder_not_available');
  });

  test('due reminders require an ACTIVE or FROZEN membership with the same future end date', () => {
    const endDate = gymDateFromToday(5);
    const dayBeforeEnd = gymDateFromToday(4);
    const reminder = { endDate };
    expect(membershipLifecycle.reminderEligible({ status: 'ACTIVE', endDate }, reminder, dayBeforeEnd)).toBe(true);
    expect(membershipLifecycle.reminderEligible({ status: 'FROZEN', endDate }, reminder, dayBeforeEnd)).toBe(true);
    expect(membershipLifecycle.reminderEligible({ status: 'EXPIRED', endDate }, reminder, dayBeforeEnd)).toBe(false);
    expect(membershipLifecycle.reminderEligible({ status: 'ACTIVE', endDate }, reminder, endDate)).toBe(false);
    expect(membershipLifecycle.reminderEligible({ status: 'ACTIVE', endDate: gymDateFromToday(6) }, reminder, dayBeforeEnd)).toBe(false);
  });

  test('check-in is blocked during the branch-local approved freeze date range and allowed after it', async () => {
    const { sub, member } = await makeSub({ user: personas.member.user });
    await sub.update({ freezeFrom: gymDateFromToday(-1), freezeTo: gymDateFromToday(0) });
    await expect(attendanceService.manual(db1, personas.manager.user.id, {
      userId: member.id, branchId: ctx.branch1.id, subscriptionId: sub.id,
    })).rejects.toMatchObject({ code: 'membership_frozen' });
    await sub.update({ freezeFrom: gymDateFromToday(-2), freezeTo: gymDateFromToday(-1) });
    const log = await attendanceService.manual(db1, personas.manager.user.id, {
      userId: member.id, branchId: ctx.branch1.id, subscriptionId: sub.id,
    });
    expect(log.entryMethod).toBe('MANUAL');
    await log.destroy();
  });
});
