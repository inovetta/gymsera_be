/**
 * NEW-414 — one-time correction of a joining fee charged by mistake on two manual enrolments.
 * NEW-415 — the organization is found by its code; business and branch names are checked inside it.
 * Production shape: organization "Inovetta", business "Inovetta fitness", branch "Inovetta fitness 1.0".
 */
const path = require('path');
const { execFileSync } = require('child_process');
const { setupTestDatabases, teardownTestDatabases, setupPersonas } = require('../harness');
const { buildTwoBranchTeam } = require('../harness/two-branch-team');
const gymService = require('../../src/services/gym.service');
const ledgerService = require('../../src/services/ledger.service');
const revenueService = require('../../src/services/revenue.service');
const { run, ACTIONS, Refusal } = require('../../scripts/correct-wrong-joining-fee');

let dbHarness;
let personas;
let team;
let models;
let plan;
let seq = 0;

const CODE = 'ORG-TEST0415';
const BUSINESS = 'Inovetta fitness';
const BRANCH = 'Inovetta fitness 1.0';

const enroll = async () => {
  seq += 1;
  const email = `new414-${seq}@example.test`;
  const result = await gymService.enrollMember(
    dbHarness.tenant1,
    team.organizationId,
    { email, fullName: `NEW-414 Member ${seq}`, branchId: team.branchA.id, planId: plan.id, paymentMethod: 'CASH' },
    { role: 'GYM_HOST', id: personas.owner.user.id }
  );
  return { ...result, email };
};

const correct = async (pair, apply, organizationCode = CODE) => {
  const lines = [];
  const result = await run({ organizationCode, emails: pair.map((m) => m.email), apply, out: (l) => lines.push(l) });
  return { result, text: lines.join('\n') };
};

const state = async (pair) => {
  const rows = async (Model, ids) => (await Model.findAll({ where: { id: ids }, order: [['id', 'ASC']], raw: true }));
  return {
    payments: await rows(models.Payment, pair.map((m) => m.payment.id)),
    invoices: await rows(models.Invoice, pair.map((m) => m.invoice.id)),
    subscriptions: await rows(models.MemberSubscription, pair.map((m) => m.subscription.id)),
    days: await models.LedgerDay.findAll({ order: [['id', 'ASC']], raw: true }),
    audits: await models.AuditLog.count(),
  };
};

const setOrganization = (values) => require('../../src/models/platform').Tenant.update(values, { where: { id: team.organizationId } });
const setBusinessName = (name) => models.Gym.update({ name }, { where: { id: team.branchA.businessId } });
const setBranchName = (branchName) => models.Branch.update({ branchName }, { where: { id: team.branchA.id } });

const revenue = () => revenueService.netRevenue(dbHarness.tenant1, { branchIds: [team.branchA.id] });

beforeAll(async () => {
  dbHarness = await setupTestDatabases();
  personas = await setupPersonas(dbHarness);
  team = await buildTwoBranchTeam(dbHarness, personas);
  models = dbHarness.tenant1.models;
  await setOrganization({ organizationName: 'Inovetta', organizationCode: CODE });
  await setBusinessName(BUSINESS);
  await setBranchName(BRANCH);
  plan = await models.MembershipPlan.create({
    businessId: team.branchA.businessId,
    branchId: team.branchA.id,
    name: 'ESSENTIAL',
    price: '2500.00',
    joiningFee: '1500.00',
    securityFee: '0.00',
    durationType: 'MONTHLY',
    durationValue: 1,
    status: 'ACTIVE',
  });
});

afterAll(async () => {
  await teardownTestDatabases();
});

test('dry run prints the ids and the new values and writes nothing', async () => {
  const pair = [await enroll(), await enroll()];
  const before = await state(pair);

  const { result, text } = await correct(pair, false);

  expect(result).toEqual({ applied: false, corrected: 2, alreadyCorrected: 0 });
  expect(await state(pair)).toEqual(before);
  for (const m of pair) {
    for (const id of [m.user.id, m.subscription.id, m.payment.id, m.invoice.id]) expect(text).toContain(id);
    expect(text).not.toContain(m.email);
    expect(text).not.toContain(m.user.fullName);
  }
  expect(text).toContain('joining fee charged (payment - price - security): 1500.00');
  expect(text).toContain('WOULD SET payment: {"amount":"2500.00"');
});

test('apply lowers payment, invoice and revenue by exactly 1,500 each, audits, and a second apply is a no-op', async () => {
  const pair = [await enroll(), await enroll()];
  const revenueBefore = await revenue();
  const before = await state(pair);

  const { result, text } = await correct(pair, true);

  expect(result).toEqual({ applied: true, corrected: 2, alreadyCorrected: 0 });
  expect(await revenue()).toBe(revenueBefore - 3000);
  const after = await state(pair);
  for (const p of after.payments) {
    expect(p.amount).toBe('2500.00');
    expect(p.notes).toContain('Joining fee corrected');
    const old = before.payments.find((o) => o.id === p.id);
    expect([p.status, p.paidAt, p.businessDate]).toEqual([old.status, old.paidAt, old.businessDate]);
  }
  for (const i of after.invoices) {
    expect([i.subtotal, i.discountAmount, i.totalAmount, i.status]).toEqual(['2500.00', '0.00', '2500.00', 'PAID']);
  }
  expect(after.subscriptions).toEqual(before.subscriptions);
  expect(after.audits).toBe(before.audits + 4);
  const audit = await models.AuditLog.findOne({ where: { action: ACTIONS.payment, targetId: pair[0].payment.id } });
  expect(audit.actorRoleKey).toBe('system correction');
  expect(audit.beforeState).toMatchObject({ amount: '4000.00', joiningFee: '1500.00' });
  expect(audit.afterState).toMatchObject({ amount: '2500.00', joiningFee: '0.00', who: 'system correction' });
  expect(text.match(/^AUDIT /gm)).toHaveLength(4);

  const second = await correct(pair, true);
  expect(second.result).toEqual({ applied: false, corrected: 0, alreadyCorrected: 2 });
  expect(await state(pair)).toEqual(after);
});

test.each([
  ['a payment amount that does not match', /payment 3900\.00 and invoice total/, async (m) => models.Payment.update({ amount: '3900.00' }, { where: { id: m.payment.id } })],
  ['an invoice total that does not match', /invoice total 2500\.00 are not/, async (m) => models.Invoice.update({ totalAmount: '2500.00' }, { where: { id: m.invoice.id } })],
  ['a second subscription on the same plan', /subscription .*found 2/, async (m) => models.MemberSubscription.create({
    userId: m.user.id, branchId: team.branchA.id, membershipPlanId: plan.id, startDate: m.subscription.startDate, endDate: m.subscription.endDate, status: 'CANCELLED',
  })],
])('refuses %s on the second member and leaves the first untouched', async (_label, reason, breakIt) => {
  const pair = [await enroll(), await enroll()];
  await breakIt(pair[1]);
  const before = await state(pair);

  await expect(correct(pair, true)).rejects.toThrow(Refusal);
  await expect(correct(pair, true)).rejects.toThrow(reason);
  expect(await state(pair)).toEqual(before);
});

test('refuses when the plan no longer says 2,500, and when an e-mail has no user', async () => {
  const pair = [await enroll(), await enroll()];
  await expect(correct([pair[0], { email: 'nobody@example.test' }], true)).rejects.toThrow(/found 0/);

  await plan.update({ price: '2600.00' });
  const before = await state(pair);
  await expect(correct(pair, true)).rejects.toThrow(/not the collected 2500\.00/);
  expect(await state(pair)).toEqual(before);
  await plan.update({ price: '2500.00' });
});

test.each([
  ['an unknown organization code', 'ORG-NOBODY00', async () => {}],
  ['a code whose organization is not ACTIVE', CODE, () => setOrganization({ status: 'SUSPENDED' })],
])('refuses %s', async (_label, code, arrange) => {
  const pair = [await enroll(), await enroll()];
  await arrange();
  const before = await state(pair);

  try {
    await expect(correct(pair, true, code)).rejects.toThrow(/exactly one ACTIVE organization with code .*found 0/);
    expect(await state(pair)).toEqual(before);
  } finally {
    await setOrganization({ status: 'ACTIVE' });
  }
});

test('business and branch names match without regard to case', async () => {
  const pair = [await enroll(), await enroll()];
  await setBusinessName('INOVETTA FITNESS');
  await setBranchName('inovetta Fitness 1.0');
  try {
    const { result } = await correct(pair, false);
    expect(result.corrected).toBe(2);
  } finally {
    await setBusinessName(BUSINESS);
    await setBranchName(BRANCH);
  }
});

test.each([
  ['business', 'Another business', BRANCH],
  ['branch', BUSINESS, 'Another branch'],
  ['branch (the business name is not enough)', BUSINESS, BUSINESS],
])('refuses a different %s name and prints the names it found', async (_label, business, branch) => {
  const pair = [await enroll(), await enroll()];
  await setBusinessName(business);
  await setBranchName(branch);
  const before = await state(pair);

  try {
    const error = await correct(pair, true).catch((e) => e);
    expect(error).toBeInstanceOf(Refusal);
    expect(error.message).toContain(`business "${business}", branch "${branch}", plan "ESSENTIAL"`);
    expect(error.message).not.toContain(pair[0].email);
    expect(error.message).not.toContain(pair[0].user.fullName);
    expect(await state(pair)).toEqual(before);
  } finally {
    await setBusinessName(BUSINESS);
    await setBranchName(BRANCH);
  }
});

test('on a closed ledger day the stored totals drop by 1,500 per payment', async () => {
  const pair = [await enroll(), await enroll()];
  const { businessDate } = pair[0].payment;
  const open = await ledgerService.getDayLedger(dbHarness.tenant1, team.branchA.id, businessDate);
  await ledgerService.closeDay(
    { tenantDb: dbHarness.tenant1, userId: personas.owner.user.id, organizationId: team.organizationId },
    { ledgerDayId: open.ledgerDay.id }
  );
  const closed = await models.LedgerDay.findByPk(open.ledgerDay.id);
  const total = (day) => JSON.parse(day.closedCollectorsJson).find((c) => c.collectorId === personas.owner.user.id);

  const { text } = await correct(pair, true);

  const day = await models.LedgerDay.findByPk(open.ledgerDay.id);
  expect(day.status).toBe('CLOSED');
  expect(Number(day.closedExpectedTotal)).toBe(Number(closed.closedExpectedTotal) - 3000);
  expect(Number(day.closedVerifiedTotal)).toBe(Number(closed.closedVerifiedTotal) - 3000);
  for (const key of ['total', 'cashCollected', 'cashExpected']) expect(total(day)[key]).toBe(total(closed)[key] - 3000);
  const live = await ledgerService.getDayLedger(dbHarness.tenant1, team.branchA.id, businessDate);
  expect(live.totals.verified).toBe(Number(day.closedVerifiedTotal));
  expect(await models.AuditLog.count({ where: { action: ACTIONS.ledgerDay, targetId: day.id } })).toBe(2);
  expect(text).not.toContain('collectorName');
});

test('the command line needs --organization-code and is a dry run unless --apply is given', async () => {
  const pair = [await enroll(), await enroll()];
  const before = await state(pair);
  const script = path.join(__dirname, '../../scripts/correct-wrong-joining-fee.js');
  const members = ['--member', pair[0].email, '--member', pair[1].email];
  const cli = (args) => execFileSync(process.execPath, [script, ...args], { env: process.env, encoding: 'utf8', stdio: 'pipe' });

  expect(() => cli(members)).toThrow(/--organization-code/);
  const text = cli(['--organization-code', CODE, ...members]);

  expect(text).toContain('DRY RUN');
  expect(text).not.toMatch(/mysql:\/\/|password/i);
  expect(await state(pair)).toEqual(before);
});
