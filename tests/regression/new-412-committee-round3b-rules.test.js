/**
 * NEW-412: Round 3b rules for My Committee (A11, R-143)
 *
 * Enforces and regression-tests:
 * 1. Minimum 2 participants on create and update (participants < 2 -> 422).
 * 2. Payment paidDate and payout receivedDate cannot be in the future in the owner/committee timezone (422).
 * 3. Payout can be edited by recording it again via POST /host/committees/:id/payout (even after completion).
 * 4. Weekly dueDay (1 = Monday .. 7 = Sunday) and monthly dueDay (1..31 with month-end clamping).
 */
const request = require('supertest');
const { setupTestDatabases, teardownTestDatabases, setupPersonas } = require('../harness');
const { startTestServer, stopTestServer } = require('../harness/test-server');
const { computeBusinessDate } = require('../../src/services/ledger.service');
const { addDays } = require('../../src/utils/business-date.utils');

let app;
let dbHarness;
let personas;

const auth = (call, personaName = 'owner') => {
  const p = personas[personaName];
  return call
    .set('Accept', 'application/json')
    .set('Authorization', `Bearer ${p.token}`)
    .set('X-Organization-Id', p.organizationId);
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

describe('NEW-412: participant minimum, non-future dates, payout re-record, weekly/monthly dueDay', () => {
  test('refuses participants < 2 on create and update, allows participants >= 2', async () => {
    for (const bad of [0, 1]) {
      const badCreate = await auth(request(app).post('/api/v1/host/committees')).send({
        name: 'Too Small BC',
        roundAmount: 1000,
        participants: bad,
        frequency: 'monthly',
        startDate: '2026-01-10',
        payoutTurn: 1,
      });
      expect(badCreate.status).toBe(422);
      expect(badCreate.body.code).toBe('validation_error');
      expect(badCreate.body.error.details.map((d) => d.field)).toContain('participants');
    }

    const okCreate = await auth(request(app).post('/api/v1/host/committees')).send({
      name: 'Two Person BC',
      roundAmount: 1000,
      participants: 2,
      frequency: 'monthly',
      startDate: '2026-01-10',
      payoutTurn: 2,
    });
    expect(okCreate.status).toBe(201);
    const id = okCreate.body.data.committee.id;

    const badPatch = await auth(request(app).patch(`/api/v1/host/committees/${id}`)).send({
      participants: 1,
      payoutTurn: 1,
    });
    expect(badPatch.status).toBe(422);
    expect(badPatch.body.code).toBe('validation_error');
    expect(badPatch.body.error.details.map((d) => d.field)).toContain('participants');
  });

  test('refuses future paidDate and receivedDate in owner/committee timezone', async () => {
    const now = new Date();
    const todayNiue = computeBusinessDate(now, 'Pacific/Niue'); // UTC-11
    const todayKiritimati = computeBusinessDate(now, 'Pacific/Kiritimati'); // UTC+14 (always >= +1 calendar day vs Niue)
    const tomorrowNiue = addDays(todayNiue, 1);

    // Committee in Pacific/Niue
    const niueRes = await auth(request(app).post('/api/v1/host/committees')).send({
      name: 'Niue TZ BC',
      roundAmount: 2000,
      participants: 2,
      frequency: 'monthly',
      startDate: '2020-01-01',
      payoutTurn: 1,
      timezone: 'Pacific/Niue',
    });
    expect(niueRes.status).toBe(201);
    const niueComm = niueRes.body.data.committee;
    const round1Id = niueComm.rounds[0].id;

    // todayKiritimati is always in the future in Pacific/Niue -> refused for payment & payout
    const futurePay = await auth(
      request(app).post(`/api/v1/host/committees/${niueComm.id}/rounds/${round1Id}/payments`)
    ).send({ amount: 1000, paidDate: todayKiritimati });
    expect(futurePay.status).toBe(422);
    expect(futurePay.body.code).toBe('validation_error');
    expect(futurePay.body.error.details).toEqual([
      expect.objectContaining({ field: 'paidDate' }),
    ]);

    const futureTomorrowPay = await auth(
      request(app).post(`/api/v1/host/committees/${niueComm.id}/rounds/${round1Id}/payments`)
    ).send({ amount: 1000, paidDate: tomorrowNiue });
    expect(futureTomorrowPay.status).toBe(422);
    expect(futureTomorrowPay.body.error.details.map((d) => d.field)).toContain('paidDate');

    // Recording today in Pacific/Niue succeeds
    const validPay = await auth(
      request(app).post(`/api/v1/host/committees/${niueComm.id}/rounds/${round1Id}/payments`)
    ).send({ amount: 1000, paidDate: todayNiue });
    expect(validPay.status).toBe(201);
    const paymentId = validPay.body.data.payment.id;

    // Editing payment paidDate to future is also refused
    const futurePatchPay = await auth(
      request(app).patch(`/api/v1/host/committees/${niueComm.id}/payments/${paymentId}`)
    ).send({ paidDate: tomorrowNiue });
    expect(futurePatchPay.status).toBe(422);
    expect(futurePatchPay.body.code).toBe('validation_error');
    expect(futurePatchPay.body.error.details.map((d) => d.field)).toContain('paidDate');

    // Future receivedDate on payout is refused in Pacific/Niue
    const futurePayout = await auth(
      request(app).post(`/api/v1/host/committees/${niueComm.id}/payout`)
    ).send({ amount: 4000, receivedDate: todayKiritimati });
    expect(futurePayout.status).toBe(422);
    expect(futurePayout.body.code).toBe('validation_error');
    expect(futurePayout.body.error.details).toEqual([
      expect.objectContaining({ field: 'receivedDate' }),
    ]);

    // Same todayKiritimati date IS accepted when committee timezone is Pacific/Kiritimati
    const kiriRes = await auth(request(app).post('/api/v1/host/committees')).send({
      name: 'Kiritimati TZ BC',
      roundAmount: 2000,
      participants: 2,
      frequency: 'monthly',
      startDate: '2020-01-01',
      payoutTurn: 1,
      timezone: 'Pacific/Kiritimati',
    });
    expect(kiriRes.status).toBe(201);
    const kiriComm = kiriRes.body.data.committee;
    const kiriPay = await auth(
      request(app).post(`/api/v1/host/committees/${kiriComm.id}/rounds/${kiriComm.rounds[0].id}/payments`)
    ).send({ amount: 500, paidDate: todayKiritimati });
    expect(kiriPay.status).toBe(201);
    const kiriPayout = await auth(
      request(app).post(`/api/v1/host/committees/${kiriComm.id}/payout`)
    ).send({ amount: 4000, receivedDate: todayKiritimati });
    expect(kiriPayout.status).toBe(200);
  });

  test('payout can be edited by recording it again, updating amount, date, note, netPosition and audit', async () => {
    const createRes = await auth(request(app).post('/api/v1/host/committees')).send({
      name: 'Re-record Payout BC',
      roundAmount: 5000,
      participants: 2,
      frequency: 'monthly',
      startDate: '2025-01-01',
      payoutTurn: 2,
    });
    expect(createRes.status).toBe(201);
    const comm = createRes.body.data.committee;

    for (const r of comm.rounds) {
      const pay = await auth(
        request(app).post(`/api/v1/host/committees/${comm.id}/rounds/${r.id}/payments`)
      ).send({ amount: 5000, paidDate: '2025-02-01' });
      expect(pay.status).toBe(201);
    }

    // First payout record
    const firstPayout = await auth(request(app).post(`/api/v1/host/committees/${comm.id}/payout`)).send({
      amount: 9500,
      receivedDate: '2025-02-05',
      note: 'Initial transfer before adjustment',
    });
    expect(firstPayout.status).toBe(200);
    expect(firstPayout.body.data.committee.status).toBe('completed');
    expect(firstPayout.body.data.committee.summary).toMatchObject({
      payoutReceived: '9500.00',
      payoutReceivedDate: '2025-02-05',
      netPosition: '-500.00',
    });

    // Edit payout by recording it again on completed committee
    const secondPayout = await auth(request(app).post(`/api/v1/host/committees/${comm.id}/payout`)).send({
      amount: 10000,
      receivedDate: '2025-02-06',
      note: 'Final balance settled',
    });
    expect(secondPayout.status).toBe(200);
    expect(secondPayout.body.data.committee.status).toBe('completed');
    expect(secondPayout.body.data.committee).toMatchObject({
      payoutReceivedAmount: '10000.00',
      payoutReceivedDate: '2025-02-06',
      payoutNote: 'Final balance settled',
    });
    expect(secondPayout.body.data.committee.summary).toMatchObject({
      payoutReceived: '10000.00',
      payoutReceivedDate: '2025-02-06',
      netPosition: '0.00',
    });

    const { AuditLog } = dbHarness.tenant1.models;
    const payoutAudits = await AuditLog.findAll({
      where: { targetId: comm.id, action: 'committee.payout.record' },
      order: [['createdAt', 'ASC']],
    });
    expect(payoutAudits).toHaveLength(2);
    expect(payoutAudits[1].beforeState).toMatchObject({
      payoutReceivedAmount: '9500.00',
      payoutReceivedDate: '2025-02-05',
    });
    expect(payoutAudits[1].afterState).toMatchObject({
      payoutReceivedAmount: '10000.00',
      payoutReceivedDate: '2025-02-06',
    });
  });

  test('weekly dueDay maps 1=Monday..7=Sunday and monthly 1..31 clamps month-end', async () => {
    // 2026-01-07 is Wednesday (3)
    const monRes = await auth(request(app).post('/api/v1/host/committees')).send({
      name: 'Weekly Monday',
      roundAmount: 500,
      participants: 3,
      frequency: 'weekly',
      startDate: '2026-01-07',
      dueDay: 1, // Monday
      payoutTurn: 1,
    });
    expect(monRes.status).toBe(201);
    expect(monRes.body.data.committee.rounds.map((r) => r.dueDate)).toEqual([
      '2026-01-12',
      '2026-01-19',
      '2026-01-26',
    ]);

    const sunRes = await auth(request(app).post('/api/v1/host/committees')).send({
      name: 'Weekly Sunday',
      roundAmount: 500,
      participants: 2,
      frequency: 'weekly',
      startDate: '2026-01-07',
      dueDay: 7, // Sunday
      payoutTurn: 2,
    });
    expect(sunRes.status).toBe(201);
    expect(sunRes.body.data.committee.rounds.map((r) => r.dueDate)).toEqual([
      '2026-01-11',
      '2026-01-18',
    ]);

    const badWeeklyDay = await auth(request(app).post('/api/v1/host/committees')).send({
      name: 'Bad Weekly Day',
      roundAmount: 500,
      participants: 2,
      frequency: 'weekly',
      startDate: '2026-01-07',
      dueDay: 8,
      payoutTurn: 1,
    });
    expect(badWeeklyDay.status).toBe(422);
    expect(badWeeklyDay.body.error.details.map((d) => d.field)).toContain('dueDay');

    const badMonthlyDay = await auth(request(app).post('/api/v1/host/committees')).send({
      name: 'Bad Monthly Day',
      roundAmount: 500,
      participants: 2,
      frequency: 'monthly',
      startDate: '2026-01-07',
      dueDay: 32,
      payoutTurn: 1,
    });
    expect(badMonthlyDay.status).toBe(422);
    expect(badMonthlyDay.body.error.details.map((d) => d.field)).toContain('dueDay');

    const clampRes = await auth(request(app).post('/api/v1/host/committees')).send({
      name: 'Leap Clamp Monthly',
      roundAmount: 1000,
      participants: 4,
      frequency: 'monthly',
      startDate: '2024-01-31',
      dueDay: 31,
      payoutTurn: 4,
    });
    expect(clampRes.status).toBe(201);
    expect(clampRes.body.data.committee.rounds.map((r) => r.dueDate)).toEqual([
      '2024-01-31',
      '2024-02-29',
      '2024-03-31',
      '2024-04-30',
    ]);
  });
});
