/**
 * NEW-411: Separation guard — committee data MUST NEVER appear in revenue,
 * dashboard, reports, exports, ledger, or payouts.
 */
const request = require('supertest');
const { setupTestDatabases, teardownTestDatabases, setupPersonas } = require('../harness');
const { startTestServer, stopTestServer } = require('../harness/test-server');
const gymService = require('../../src/services/gym.service');
const revenueService = require('../../src/services/revenue.service');
const { gymDateFromToday } = require('../helpers/gym-today');

let app;
let dbHarness;
let personas;
let branch;
let plan;

const auth = (call) =>
  call
    .set('Authorization', `Bearer ${personas.owner.token}`)
    .set('X-Organization-Id', personas.owner.organizationId)
    .set('Accept', 'application/json');

const snapshotFinancials = async () => {
  const { Payment, Invoice, Expense, LedgerDay, LedgerAdjustment, Payout } = dbHarness.tenant1.models;
  const now = new Date();
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth() + 1;

  const [
    todaySummary,
    dashboard,
    monthlyReport,
    yearlyReport,
    branchReport,
    monthlyPdf,
    ledgerToday,
    ledgerWeekly,
    ledgerMonthly,
    payoutBalance,
    payoutsList,
    netRev,
  ] = await Promise.all([
    auth(request(app).get('/api/v1/host/today-summary')),
    auth(request(app).get('/api/v1/reports/dashboard')),
    auth(request(app).get(`/api/v1/reports/monthly?year=${year}&month=${month}`)),
    auth(request(app).get(`/api/v1/reports/yearly?year=${year}`)),
    auth(request(app).get(`/api/v1/reports/branch/${branch.id}`)),
    auth(request(app).get(`/api/v1/reports/monthly/export?year=${year}&month=${month}`)),
    auth(request(app).get('/api/v1/ledger/today')),
    auth(request(app).get('/api/v1/ledger/weekly')),
    auth(request(app).get('/api/v1/ledger/monthly')),
    auth(request(app).get('/api/v1/host/payouts/balance')),
    auth(request(app).get('/api/v1/host/payouts')),
    revenueService.netRevenue(dbHarness.tenant1, { branchIds: [branch.id] }),
  ]);

  const [paymentCount, invoiceCount, expenseCount, ledgerDayCount, ledgerAdjCount, payoutCount] = await Promise.all([
    Payment.count(),
    Invoice.count(),
    Expense.count(),
    LedgerDay.count(),
    LedgerAdjustment.count(),
    Payout.count(),
  ]);

  for (const res of [
    todaySummary,
    dashboard,
    monthlyReport,
    yearlyReport,
    branchReport,
    monthlyPdf,
    ledgerToday,
    ledgerWeekly,
    ledgerMonthly,
    payoutBalance,
    payoutsList,
  ]) {
    expect(res.status).toBe(200);
  }

  return {
    todaySummary: {
      monthlyRevenue: todaySummary.body.data.monthlyRevenue,
      grossRevenue: todaySummary.body.data.grossRevenue,
      totalExpenses: todaySummary.body.data.totalExpenses,
      netProfit: todaySummary.body.data.netProfit,
    },
    dashboard: dashboard.body.data,
    monthlyReport: monthlyReport.body.data,
    yearlyReport: yearlyReport.body.data,
    branchReport: branchReport.body.data,
    pdfLength: monthlyPdf.body ? monthlyPdf.body.length : (monthlyPdf.text || '').length,
    ledgerToday: ledgerToday.body.data,
    ledgerWeekly: ledgerWeekly.body.data,
    ledgerMonthly: ledgerMonthly.body.data,
    payoutBalance: payoutBalance.body.data,
    payoutsList: payoutsList.body.data,
    netRev,
    counts: {
      paymentCount,
      invoiceCount,
      expenseCount,
      ledgerDayCount,
      ledgerAdjCount,
      payoutCount,
    },
  };
};

beforeAll(async () => {
  dbHarness = await setupTestDatabases();
  personas = await setupPersonas(dbHarness);
  app = await startTestServer();
  branch = await dbHarness.tenant1.models.Branch.findOne();
  plan = await dbHarness.tenant1.models.MembershipPlan.create({
    businessId: branch.businessId,
    branchId: branch.id,
    name: 'Baseline Plan',
    price: '3000.00',
    durationType: 'MONTHLY',
    durationValue: 1,
    status: 'ACTIVE',
  });
  await gymService.enrollMember(
    dbHarness.tenant1,
    personas.owner.organizationId,
    {
      email: 'sep-member@example.test',
      fullName: 'Sep Member',
      branchId: branch.id,
      planId: plan.id,
      paymentMethod: 'CASH',
    },
    { role: 'GYM_HOST', id: personas.owner.user.id }
  );
});

afterAll(async () => {
  await stopTestServer();
  await teardownTestDatabases();
});

describe('NEW-411: committee data never leaks into revenue, dashboard, reports, exports, ledger, or payouts', () => {
  test('all financial figures, exports, ledger and table counts remain identical after committee payments and payout', async () => {
    const before = await snapshotFinancials();

    // Create a committee with huge distinctive numbers, pay rounds, and record payout
    const createRes = await auth(request(app).post('/api/v1/host/committees')).send({
      name: 'Secret Owner BC',
      roundAmount: 77777,
      participants: 3,
      frequency: 'monthly',
      startDate: gymDateFromToday(0, branch.timezone),
      payoutTurn: 2,
      expectedPayoutAmount: 233331,
    });
    expect(createRes.status).toBe(201);
    const committee = createRes.body.data.committee;

    const p1 = await auth(
      request(app).post(`/api/v1/host/committees/${committee.id}/rounds/${committee.rounds[0].id}/payments`)
    ).send({ amount: 50000 });
    expect(p1.status).toBe(201);

    const p2 = await auth(
      request(app).post(`/api/v1/host/committees/${committee.id}/rounds/${committee.rounds[0].id}/payments`)
    ).send({ amount: 27777 });
    expect(p2.status).toBe(201);

    const payout = await auth(
      request(app).post(`/api/v1/host/committees/${committee.id}/payout`)
    ).send({ amount: 240000 });
    expect(payout.status).toBe(200);

    const after = await snapshotFinancials();

    expect(after.todaySummary).toEqual(before.todaySummary);
    expect(after.dashboard).toEqual(before.dashboard);
    expect(after.monthlyReport).toEqual(before.monthlyReport);
    expect(after.yearlyReport).toEqual(before.yearlyReport);
    expect(after.branchReport).toEqual(before.branchReport);
    expect(after.pdfLength).toBe(before.pdfLength);
    expect(after.ledgerToday).toEqual(before.ledgerToday);
    expect(after.ledgerWeekly).toEqual(before.ledgerWeekly);
    expect(after.ledgerMonthly).toEqual(before.ledgerMonthly);
    expect(after.payoutBalance).toEqual(before.payoutBalance);
    expect(after.payoutsList).toEqual(before.payoutsList);
    expect(after.netRev).toBe(before.netRev);
    expect(after.counts).toEqual(before.counts);
  });
});
