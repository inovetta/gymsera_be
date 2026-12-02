/**
 * NEW-410: MY COMMITTEE (personal savings committee tracker)
 *
 * Covers:
 * - schedule generation (weekly & monthly, including month-end / leap-year clamping)
 * - owner timezone resolution & overdue computation
 * - strict validation with error.details field names
 * - schedule regeneration before payments vs 409 lock after payments
 * - partial payments, edit/remove payment, overpayment refusal
 * - payout recording (different from expected) & server-computed summary numbers
 * - soft delete (archive), audit log entries
 * - permission committee.manage (owner default, org-admin off by default, grantable org-wide,
 *   staff/members 403, platformAdmin 403, cross-tenant 404, anonymous 401)
 * - reminder cron (committee_due_soon, committee_due_today, event committee_updated, owner-only,
 *   idempotent across restarts / repeated runs, all 3 notification channels)
 */
const request = require('supertest');
const { setupTestDatabases, teardownTestDatabases, setupPersonas, asPersona, factories } = require('../harness');
const { startTestServer, stopTestServer } = require('../harness/test-server');
const { Notification, DeviceToken } = require('../../src/models/platform');
const pushService = require('../../src/services/push.service');
const { runCommitteeReminders } = require('../../src/jobs/committee-reminders.cron');
const { runScheduledJob } = require('../../src/jobs/scheduled-jobs');
const { PERMISSIONS, getCatalogueForClient } = require('../../src/constants/permissions');
const { ROLE_PRESETS } = require('../../src/constants/roles');
const { daysFromToday } = require('../harness/dates');

let app;
let dbHarness;
let personas;

const auth = (call, personaName, headers = {}) => {
  const p = personas[personaName];
  let req = call.set('Accept', 'application/json');
  if (p?.token) req = req.set('Authorization', `Bearer ${p.token}`);
  if (p?.organizationId) req = req.set('X-Organization-Id', p.organizationId);
  for (const [k, v] of Object.entries(headers)) req = req.set(k, v);
  return req;
};

beforeAll(async () => {
  dbHarness = await setupTestDatabases();
  personas = await setupPersonas(dbHarness);
  app = await startTestServer();
});

afterAll(async () => {
  await stopTestServer();
  await teardownTestDatabases();
});

describe('permission catalogue: committee.manage', () => {
  test('is orgOnly, enabled by default for OWNER only, and exposed in client catalogue', () => {
    const perm = PERMISSIONS.get('committee.manage');
    expect(perm).toBeDefined();
    expect(perm.orgOnly).toBe(true);
    expect(ROLE_PRESETS.OWNER['committee.manage']).toBeDefined();
    for (const role of ['ORG_ADMIN', 'MANAGER', 'BR_ADMIN', 'DESK', 'TRAINER', 'SUPPORT']) {
      expect(ROLE_PRESETS[role]['committee.manage']).toBeUndefined();
    }
    const clientKeys = getCatalogueForClient().flatMap((m) => m.permissions.map((p) => p.key));
    expect(clientKeys).toContain('committee.manage');
  });
});

describe('MY COMMITTEE permissions & isolation', () => {
  let committeeId;

  beforeAll(async () => {
    const res = await auth(request(app).post('/api/v1/host/committees'), 'owner').send({
      name: 'Access Check BC',
      roundAmount: 5000,
      participants: 3,
      frequency: 'monthly',
      startDate: '2026-01-10',
      payoutTurn: 2,
    });
    expect(res.status).toBe(201);
    committeeId = res.body.data.committee.id;
  });

  test('anonymous gets 401; platformAdmin gets 403 (with or without X-Organization-Id); cross-tenant gets 404', async () => {
    expect((await request(app).get('/api/v1/host/committees')).status).toBe(401);

    const adminWithout = await request(app)
      .get('/api/v1/host/committees')
      .set('Authorization', `Bearer ${personas.platformAdmin.token}`);
    expect(adminWithout.status).toBe(403);
    expect(adminWithout.body.code).toBe('committee_not_for_platform_admins');

    const adminWith = await request(app)
      .get('/api/v1/host/committees')
      .set('Authorization', `Bearer ${personas.platformAdmin.token}`)
      .set('X-Organization-Id', personas.owner.organizationId);
    expect(adminWith.status).toBe(403);
    expect(adminWith.body.code).toBe('committee_not_for_platform_admins');

    const cross = await request(app)
      .get('/api/v1/host/committees')
      .set('Authorization', `Bearer ${personas.otherTenantOwner.token}`)
      .set('X-Organization-Id', personas.owner.organizationId);
    expect(cross.status).toBe(404);
  });

  test.each(['orgAdmin', 'manager', 'frontDesk', 'trainer', 'cleaner'])(
    '%s is refused with 403 by default on list, get, create, update, archive',
    async (persona) => {
      expect((await auth(request(app).get('/api/v1/host/committees'), persona)).status).toBe(403);
      expect((await auth(request(app).get(`/api/v1/host/committees/${committeeId}`), persona)).status).toBe(403);
      expect(
        (
          await auth(request(app).post('/api/v1/host/committees'), persona).send({
            name: 'Blocked',
            roundAmount: 1000,
            participants: 2,
            frequency: 'weekly',
            startDate: '2026-01-01',
            payoutTurn: 1,
          })
        ).status
      ).toBe(403);
      expect(
        (await auth(request(app).patch(`/api/v1/host/committees/${committeeId}`), persona).send({ name: 'X' }))
          .status
      ).toBe(403);
      expect((await auth(request(app).delete(`/api/v1/host/committees/${committeeId}`), persona)).status).toBe(403);
    }
  );

  test('member (with or without gym membership at tenant) never accesses committees (403/404)', async () => {
    // Member with no tenant at all -> 403 forbidden
    expect((await auth(request(app).get('/api/v1/host/committees'), 'member')).status).toBe(403);
    // Member who does not belong to tenant1 passing X-Organization-Id -> 404 (no tenant leakage)
    expect(
      (
        await auth(request(app).get('/api/v1/host/committees'), 'member', {
          'X-Organization-Id': personas.owner.organizationId,
        })
      ).status
    ).toBe(404);
    // Member who IS a paying member of tenant1 passing X-Organization-Id -> 403 forbidden
    const { UserGymMembership } = require('../../src/models/platform');
    const branch = await dbHarness.tenant1.models.Branch.findOne();
    await UserGymMembership.create({
      userId: personas.member.user.id,
      organizationId: personas.owner.organizationId,
      businessId: branch.businessId,
      branchId: branch.id,
      subscriptionId: '00000000-0000-4000-8000-000000000999',
      businessName: 'Alpha Fitness Downtown',
      planName: 'Test Plan',
      startDate: daysFromToday(-30),
      endDate: daysFromToday(400),
      status: 'ACTIVE',
    });
    expect(
      (
        await auth(request(app).get('/api/v1/host/committees'), 'member', {
          'X-Organization-Id': personas.owner.organizationId,
        })
      ).status
    ).toBe(403);
    expect(
      (
        await auth(request(app).post('/api/v1/host/committees'), 'member', {
          'X-Organization-Id': personas.owner.organizationId,
        }).send({
          name: 'Blocked',
          roundAmount: 1000,
          participants: 2,
          frequency: 'weekly',
          startDate: '2026-01-01',
          payoutTurn: 1,
        })
      ).status
    ).toBe(403);
    await UserGymMembership.destroy({ where: { userId: personas.member.user.id } });
  });

  test('grantable to an ORG-scoped role (orgAdmin) via Team & Access, and revocable', async () => {
    const { RoleAssignment } = dbHarness.tenant1.models;
    const assignment = await RoleAssignment.findOne({
      where: { userId: personas.orgAdmin.user.id, status: 'ACTIVE' },
    });
    expect(assignment).toBeTruthy();

    const grantRes = await asPersona('owner').put(`/team/${assignment.id}/permissions`, {
      overrides: [{ permissionKey: 'committee.manage', effect: 'ALLOW' }],
    });
    expect(grantRes.status).toBe(200);

    const allowedList = await auth(request(app).get('/api/v1/host/committees'), 'orgAdmin');
    expect(allowedList.status).toBe(200);
    expect(allowedList.body.data.committees.some((c) => c.id === committeeId)).toBe(true);

    const revokeRes = await asPersona('owner').put(`/team/${assignment.id}/permissions`, {
      overrides: [],
    });
    expect(revokeRes.status).toBe(200);

    const deniedAgain = await auth(request(app).get('/api/v1/host/committees'), 'orgAdmin');
    expect(deniedAgain.status).toBe(403);
  });
});

describe('schedule generation, validation, regeneration & orphan protection', () => {
  test('monthly schedule clamps month-end dates properly (31 -> Feb 28/29 -> Mar 31 -> Apr 30)', async () => {
    const res = await auth(request(app).post('/api/v1/host/committees'), 'owner').send({
      name: 'Month-end BC',
      roundAmount: 10000,
      participants: 4,
      frequency: 'monthly',
      startDate: '2026-01-31',
      dueDay: 31,
      payoutTurn: 3,
      notes: 'Family committee',
    });
    expect(res.status).toBe(201);
    const c = res.body.data.committee;
    expect(c.expectedPayoutAmount).toBe('40000.00');
    expect(c.rounds.map((r) => r.dueDate)).toEqual([
      '2026-01-31',
      '2026-02-28',
      '2026-03-31',
      '2026-04-30',
    ]);

    // Leap year check (2024-02-29)
    const leapRes = await auth(request(app).post('/api/v1/host/committees'), 'owner').send({
      name: 'Leap Month-end BC',
      roundAmount: 5000,
      participants: 3,
      frequency: 'monthly',
      startDate: '2024-01-31',
      payoutTurn: 1,
    });
    expect(leapRes.status).toBe(201);
    expect(leapRes.body.data.committee.rounds.map((r) => r.dueDate)).toEqual([
      '2024-01-31',
      '2024-02-29',
      '2024-03-31',
    ]);
  });

  test('weekly schedule generates 7-day intervals and honours dueDay', async () => {
    // 2026-01-10 is Saturday (ISO 6); dueDay 1 (Monday) -> first due 2026-01-12
    const res = await auth(request(app).post('/api/v1/host/committees'), 'owner').send({
      name: 'Weekly Kisht',
      roundAmount: 2500.5,
      participants: 3,
      frequency: 'weekly',
      startDate: '2026-01-10',
      dueDay: 1,
      payoutTurn: 2,
      expectedPayoutAmount: 7200,
    });
    expect(res.status).toBe(201);
    const c = res.body.data.committee;
    expect(c.expectedPayoutAmount).toBe('7200.00');
    expect(c.rounds.map((r) => r.dueDate)).toEqual(['2026-01-12', '2026-01-19', '2026-01-26']);
    expect(c.rounds.every((r) => r.amountDue === '2500.50')).toBe(true);
  });

  test('strict validation returns 422 with error.details field names and rejects unknown fields', async () => {
    const res = await auth(request(app).post('/api/v1/host/committees'), 'owner').send({
      name: '',
      roundAmount: -10,
      participants: 3,
      frequency: 'yearly',
      startDate: '2026-02-30',
      payoutTurn: 5,
      extraField: 'hack',
    });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('validation_error');
    const fields = res.body.error.details.map((d) => d.field);
    expect(fields).toEqual(
      expect.arrayContaining(['name', 'roundAmount', 'frequency', 'startDate', 'payoutTurn', 'extraField'])
    );
  });

  test('schedule regenerates safely before any payment, and refuses schedule changes once a payment exists', async () => {
    const createRes = await auth(request(app).post('/api/v1/host/committees'), 'owner').send({
      name: 'Editable BC',
      roundAmount: 1000,
      participants: 3,
      frequency: 'monthly',
      startDate: '2026-05-05',
      payoutTurn: 2,
    });
    const id = createRes.body.data.committee.id;

    // Regenerate before any payment: switch to weekly, 4 rounds, amount 2000
    const regenRes = await auth(request(app).patch(`/api/v1/host/committees/${id}`), 'owner').send({
      frequency: 'weekly',
      participants: 4,
      roundAmount: 2000,
      startDate: '2026-06-01',
    });
    expect(regenRes.status).toBe(200);
    const updated = regenRes.body.data.committee;
    expect(updated.rounds).toHaveLength(4);
    expect(updated.rounds.map((r) => r.dueDate)).toEqual([
      '2026-06-01',
      '2026-06-08',
      '2026-06-15',
      '2026-06-22',
    ]);
    expect(updated.expectedPayoutAmount).toBe('8000.00');

    // Record a partial payment on round 1
    const round1Id = updated.rounds[0].id;
    const payRes = await auth(
      request(app).post(`/api/v1/host/committees/${id}/rounds/${round1Id}/payments`),
      'owner'
    ).send({ amount: 500, paidDate: '2026-06-01', note: 'First part' });
    expect(payRes.status).toBe(201);

    // Attempt to shrink participants or change startDate/frequency/roundAmount -> 409 committee_schedule_locked
    const lockedRes = await auth(request(app).patch(`/api/v1/host/committees/${id}`), 'owner').send({
      participants: 2,
      startDate: '2026-07-01',
    });
    expect(lockedRes.status).toBe(409);
    expect(lockedRes.body.code).toBe('committee_schedule_locked');
    expect(lockedRes.body.error.details.map((d) => d.field)).toEqual(
      expect.arrayContaining(['participants', 'startDate'])
    );

    // Non-schedule fields (name, notes, expectedPayoutAmount) still update cleanly
    const metaRes = await auth(request(app).patch(`/api/v1/host/committees/${id}`), 'owner').send({
      name: 'Editable BC Renamed',
      notes: 'Safe update',
    });
    expect(metaRes.status).toBe(200);
    expect(metaRes.body.data.committee.name).toBe('Editable BC Renamed');
    expect(metaRes.body.data.committee.notes).toBe('Safe update');
  });
});

describe('partial payments, overpayment refusal, edit/remove, payout, summary, archive & audit', () => {
  test('full lifecycle computes exact minor-unit summary, enforces overpayment, soft-archives and audits every step', async () => {
    const createRes = await auth(request(app).post('/api/v1/host/committees'), 'owner').send({
      name: 'Lifecycle BC',
      roundAmount: 3000.25,
      participants: 3,
      frequency: 'monthly',
      startDate: '2020-01-15', // in the past so unpaid rounds are overdue
      payoutTurn: 2,
      expectedPayoutAmount: 9000.75,
    });
    expect(createRes.status).toBe(201);
    const committee = createRes.body.data.committee;
    const id = committee.id;
    const [r1, r2, r3] = committee.rounds;

    // Initial summary
    expect(committee.summary).toMatchObject({
      totalScheduled: '9000.75',
      totalPaid: '0.00',
      totalRemaining: '9000.75',
      expectedPayout: '9000.75',
      payoutReceived: null,
      netPosition: '0.00',
      nextDueDate: '2020-01-15',
      nextDueAmount: '3000.25',
      nextDueRoundNumber: 1,
      overdueRoundsCount: 3,
      overdueAmount: '9000.75',
      paidRounds: 0,
      totalRounds: 3,
    });

    // Partial payment on round 1
    const p1Res = await auth(
      request(app).post(`/api/v1/host/committees/${id}/rounds/${r1.id}/payments`),
      'owner'
    ).send({ amount: 1000.25, paidDate: '2020-01-14', note: 'Installment A' });
    expect(p1Res.status).toBe(201);
    const p1Id = p1Res.body.data.payment.id;
    expect(p1Res.body.data.round).toMatchObject({
      amountPaid: '1000.25',
      amountRemaining: '2000.00',
      status: 'partial',
    });
    expect(p1Res.body.data.committee.summary).toMatchObject({
      totalPaid: '1000.25',
      totalRemaining: '8000.50',
      netPosition: '-1000.25',
      paidRounds: 0,
      nextDueRoundNumber: 1,
      nextDueAmount: '2000.00',
    });

    // Overpayment refused (remaining is 2000.00, trying 2000.01)
    const overRes = await auth(
      request(app).post(`/api/v1/host/committees/${id}/rounds/${r1.id}/payments`),
      'owner'
    ).send({ amount: 2000.01 });
    expect(overRes.status).toBe(422);
    expect(overRes.body.code).toBe('overpayment_not_allowed');
    expect(overRes.body.error.details[0].field).toBe('amount');

    // Second partial payment completes round 1
    const p2Res = await auth(
      request(app).post(`/api/v1/host/committees/${id}/rounds/${r1.id}/payments`),
      'owner'
    ).send({ amount: 2000, paidDate: '2020-01-15', note: 'Installment B' });
    expect(p2Res.status).toBe(201);
    expect(p2Res.body.data.round.status).toBe('paid');
    expect(p2Res.body.data.committee.summary).toMatchObject({
      totalPaid: '3000.25',
      totalRemaining: '6000.50',
      paidRounds: 1,
      overdueRoundsCount: 2,
      nextDueRoundNumber: 2,
      nextDueDate: '2020-02-15',
    });

    // Edit payment 1 amount down from 1000.25 to 500.25 -> round 1 becomes partial again
    const editPayRes = await auth(
      request(app).patch(`/api/v1/host/committees/${id}/payments/${p1Id}`),
      'owner'
    ).send({ amount: 500.25, note: 'Edited' });
    expect(editPayRes.status).toBe(200);
    expect(editPayRes.body.data.round).toMatchObject({
      amountPaid: '2500.25',
      amountRemaining: '500.00',
      status: 'partial',
    });

    // Edit payment overpayment refused (trying 1500 when other payment is 2000)
    const editOverRes = await auth(
      request(app).patch(`/api/v1/host/committees/${id}/payments/${p1Id}`),
      'owner'
    ).send({ amount: 1500 });
    expect(editOverRes.status).toBe(422);
    expect(editOverRes.body.code).toBe('overpayment_not_allowed');

    // Remove payment 1 -> round 1 has 2000.00 paid
    const delPayRes = await auth(
      request(app).delete(`/api/v1/host/committees/${id}/payments/${p1Id}`),
      'owner'
    );
    expect(delPayRes.status).toBe(200);
    expect(delPayRes.body.data.round.amountPaid).toBe('2000.00');

    // Pay remaining 1000.25 on round 1, plus full round 2 and round 3
    await auth(request(app).post(`/api/v1/host/committees/${id}/rounds/${r1.id}/payments`), 'owner').send({
      amount: 1000.25,
    });
    await auth(request(app).post(`/api/v1/host/committees/${id}/rounds/${r2.id}/payments`), 'owner').send({
      amount: 3000.25,
    });
    const r3Pay = await auth(
      request(app).post(`/api/v1/host/committees/${id}/rounds/${r3.id}/payments`),
      'owner'
    ).send({ amount: 3000.25 });
    expect(r3Pay.status).toBe(201);
    expect(r3Pay.body.data.committee.status).toBe('active'); // payout not received yet
    expect(r3Pay.body.data.committee.summary).toMatchObject({
      totalPaid: '9000.75',
      totalRemaining: '0.00',
      paidRounds: 3,
      totalRounds: 3,
      overdueRoundsCount: 0,
      nextDueDate: null,
      nextDueAmount: null,
    });

    // Record payout with amount differing from expected (8800.00 vs 9000.75 expected)
    const payoutRes = await auth(request(app).post(`/api/v1/host/committees/${id}/payout`), 'owner').send({
      amount: 8800,
      receivedDate: '2020-02-16',
      note: 'Organiser deducted 200.75 fee',
    });
    expect(payoutRes.status).toBe(200);
    expect(payoutRes.body.data.committee.status).toBe('completed');
    expect(payoutRes.body.data.committee.summary).toMatchObject({
      payoutReceived: '8800.00',
      payoutReceivedDate: '2020-02-16',
      netPosition: '-200.75',
      paidRounds: 3,
      totalRounds: 3,
    });

    // Archive (soft delete)
    const archRes = await auth(request(app).delete(`/api/v1/host/committees/${id}`), 'owner');
    expect(archRes.status).toBe(200);
    expect(archRes.body.data.committee.status).toBe('archived');

    // Excluded from default list, present with status=archived
    const defaultList = await auth(request(app).get('/api/v1/host/committees'), 'owner');
    expect(defaultList.body.data.committees.some((c) => c.id === id)).toBe(false);
    const archivedList = await auth(request(app).get('/api/v1/host/committees?status=archived'), 'owner');
    expect(archivedList.body.data.committees.some((c) => c.id === id)).toBe(true);

    // Archived committee refuses mutations
    expect(
      (await auth(request(app).patch(`/api/v1/host/committees/${id}`), 'owner').send({ name: 'Nope' })).status
    ).toBe(409);

    // Audit entries recorded for every action
    const { AuditLog } = dbHarness.tenant1.models;
    const logs = await AuditLog.findAll({
      where: { actorUserId: personas.owner.user.id },
      order: [['createdAt', 'ASC']],
    });
    const actions = logs.map((l) => l.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        'committee.create',
        'committee.payment.create',
        'committee.payment.update',
        'committee.payment.delete',
        'committee.payout.record',
        'committee.archive',
      ])
    );
  });
});

describe('reminder cron and owner-only notifications', () => {
  test('sends committee_due_soon and committee_due_today with event committee_updated to owner only and is idempotent', async () => {
    const pushSpy = jest.spyOn(pushService, 'sendToUser').mockResolvedValue({ sent: 1 });
    await Notification.destroy({ where: {} });

    // Give owner a distinct device timezone (America/New_York = UTC-5 in Jan)
    await DeviceToken.create({
      userId: personas.owner.user.id,
      token: 'fcm-owner-committee-test-token',
      platform: 'android',
      timezone: 'America/New_York',
      lastActiveAt: new Date(),
    });

    // Also grant orgAdmin committee.manage to prove reminders STILL only go to the owner!
    const { RoleAssignment } = dbHarness.tenant1.models;
    const orgAdminAssign = await RoleAssignment.findOne({
      where: { userId: personas.orgAdmin.user.id, status: 'ACTIVE' },
    });
    await asPersona('owner').put(`/team/${orgAdminAssign.id}/permissions`, {
      overrides: [{ permissionKey: 'committee.manage', effect: 'ALLOW' }],
    });

    // Create a weekly committee starting 2026-08-10 (Mon):
    // Round 1 due 2026-08-10, Round 2 due 2026-08-17, Round 3 due 2026-08-24
    const createRes = await auth(request(app).post('/api/v1/host/committees'), 'owner').send({
      name: 'Reminder BC',
      roundAmount: 4000,
      participants: 3,
      frequency: 'weekly',
      startDate: '2026-08-10',
      payoutTurn: 2,
    });
    expect(createRes.status).toBe(201);
    const committee = createRes.body.data.committee;
    expect(committee.timezone).toBe('America/New_York');
    const [r1, r2] = committee.rounds;

    // Pay round 1 completely so round 1 should NEVER receive reminders
    await auth(request(app).post(`/api/v1/host/committees/${committee.id}/rounds/${r1.id}/payments`), 'owner').send({
      amount: 4000,
    });
    // Partially pay round 2 (1500 of 4000 paid -> 2500 remaining)
    await auth(request(app).post(`/api/v1/host/committees/${committee.id}/rounds/${r2.id}/payments`), 'owner').send({
      amount: 1500,
    });

    // At 2026-08-17T02:00:00Z, in America/New_York (EDT, UTC-4) it is still 2026-08-16 22:00!
    // So today = 2026-08-16, tomorrow = 2026-08-17 -> round 2 is due tomorrow -> committee_due_soon!
    const dayBeforeInstant = new Date('2026-08-17T02:00:00Z');
    const run1 = await runCommitteeReminders({ now: dayBeforeInstant });
    expect(run1.skipped).toBe(false);
    expect(run1.result).toMatchObject({ dueSoonSent: 1, dueTodaySent: 0 });

    // Re-running on the same day (simulating restart) sends NOTHING (idempotent)!
    const run1Repeat = await runCommitteeReminders({ now: dayBeforeInstant });
    expect(run1Repeat.result).toMatchObject({ dueSoonSent: 0, dueTodaySent: 0 });

    // Verify notification row + push payload + owner-only recipient
    const notifsAfterSoon = await Notification.findAll({
      where: { type: ['committee_due_soon', 'committee_due_today'] },
    });
    expect(notifsAfterSoon).toHaveLength(1);
    expect(notifsAfterSoon[0].userId).toBe(personas.owner.user.id);
    expect(notifsAfterSoon[0].role).toBe('host');
    expect(notifsAfterSoon[0].type).toBe('committee_due_soon');
    expect(notifsAfterSoon[0].metadataJson).toMatchObject({
      event: 'committee_updated',
      committeeId: committee.id,
      roundId: r2.id,
      roundNumber: 2,
      dueDate: '2026-08-17',
      amountRemaining: '2500.00',
    });

    // Push was called once, only for owner
    expect(pushSpy).toHaveBeenCalledTimes(1);
    expect(pushSpy.mock.calls[0][0]).toBe(personas.owner.user.id);
    expect(pushSpy.mock.calls[0][1].data).toMatchObject({
      type: 'committee_due_soon',
      event: 'committee_updated',
      committeeId: committee.id,
    });

    // At 2026-08-17T14:00:00Z, in America/New_York it is 2026-08-17 10:00 -> committee_due_today!
    const dueDayInstant = new Date('2026-08-17T14:00:00Z');
    const run2 = await runCommitteeReminders({ now: dueDayInstant });
    expect(run2.result).toMatchObject({ dueSoonSent: 0, dueTodaySent: 1 });

    // Re-running again is idempotent!
    const run2Repeat = await runCommitteeReminders({ now: dueDayInstant });
    expect(run2Repeat.result).toMatchObject({ dueSoonSent: 0, dueTodaySent: 0 });

    const allNotifs = await Notification.findAll({
      where: { type: ['committee_due_soon', 'committee_due_today'] },
      order: [['createdAt', 'ASC']],
    });
    expect(allNotifs).toHaveLength(2);
    expect(allNotifs.every((n) => n.userId === personas.owner.user.id)).toBe(true);
    expect(allNotifs.map((n) => n.type).sort()).toEqual(['committee_due_soon', 'committee_due_today']);
    const dueTodayNotif = allNotifs.find((n) => n.type === 'committee_due_today');
    expect(dueTodayNotif.priority).toBe('high');
    expect(dueTodayNotif.metadataJson.event).toBe('committee_updated');

    // Scheduled job runner also accepts 'committee-reminders'
    const viaRunner = await runScheduledJob('committee-reminders');
    expect(viaRunner.skipped).toBe(false);

    // Clean up orgAdmin override and spy
    await asPersona('owner').put(`/team/${orgAdminAssign.id}/permissions`, { overrides: [] });
    await DeviceToken.destroy({ where: { userId: personas.owner.user.id } });
    pushSpy.mockRestore();
  });
});
