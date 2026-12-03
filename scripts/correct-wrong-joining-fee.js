#!/usr/bin/env node
/**
 * NEW-414: ONE-TIME correction of a joining fee (1,500) charged by mistake on two manual
 * enrolments before NEW-355. The host collected the plan price (2,500) only.
 *
 * Default is a DRY RUN: it reads and prints, and writes nothing. `--apply` writes, in one
 * transaction on the tenant database, for each of the two members:
 *   payments.amount, payments.notes, invoices.total_amount, and the stored totals of the
 *   payment's ledger day if that day was CLOSED with the payment in it; one audit_logs row per
 *   changed record. Revenue is summed from payments (revenue.service.js), so it follows.
 * Nothing in the platform database changes. Running it again changes nothing.
 *
 * The amount of a COMPLETED payment is guarded by the Payment model's instance hook. That guard
 * stays as it is; this owner-ordered correction writes with a conditional bulk update that only
 * matches the exact wrong values, and audits the old and new ones.
 *
 * NEW-415: the organization is found by its code, never by name; the business and branch names are
 * checked inside its database. The code and the members are given on the command line (no personal
 * data in the repo):
 *   node scripts/correct-wrong-joining-fee.js --organization-code <code> --member <email> --member <email>
 *   ... and the same with --apply to write
 *
 * Exit code: 0 done (or nothing to do), 2 refused (nothing written), 1 error (nothing written).
 */
require('dotenv').config();
const { Sequelize, Op } = require('sequelize');
const registerTenantModels = require('../src/models/tenant');
const { decrypt } = require('../src/utils/crypto.utils');
const { maskEmail } = require('../src/utils/pii-mask');
const { toMinorUnits, fromMinorUnits } = require('../src/utils/money.utils');
const { COLLECTED_REVENUE_STATUSES } = require('../src/services/revenue.service');

const CASE = Object.freeze({
  business: 'Inovetta fitness',
  branch: 'Inovetta fitness 1.0',
  planName: 'essential',
  price: '2500.00',
  wrongFee: '1500.00',
});
const NOTE = 'Joining fee corrected';
const WHO = 'system correction';
const ACTIONS = Object.freeze({
  payment: 'payments.correct_joining_fee',
  invoice: 'invoices.correct_joining_fee',
  ledgerDay: 'ledger.correct_joining_fee',
});

class Refusal extends Error {}
const refuse = (message) => { throw new Refusal(message); };

const norm = (v) => String(v || '').trim().replace(/\s+/g, ' ').toLowerCase();
const money = (v) => fromMinorUnits(toMinorUnits(v || 0));
const same = (a, b) => toMinorUnits(a || 0) === toMinorUnits(b || 0);
const less = (v, minor) => fromMinorUnits(toMinorUnits(v || 0) - minor);
const iso = (d) => (d ? new Date(d).toISOString() : null);

/** The organization and the two platform users. Platform database, read only. */
const findOrganizationAndUsers = async (organizationCode, emails) => {
  const { Tenant, User } = require('../src/models/platform');
  const matches = await Tenant.findAll({
    where: { organizationCode, status: 'ACTIVE' },
    attributes: ['id', 'organizationCode', 'organizationName', 'connectionStringEncrypted'],
  });
  if (matches.length !== 1) refuse(`Expected exactly one ACTIVE organization with code "${organizationCode}", found ${matches.length}.`);

  const members = [];
  for (const [i, email] of emails.entries()) {
    const users = await User.findAll({ where: { email }, attributes: ['id'] });
    if (users.length !== 1) refuse(`Member ${i + 1} (${maskEmail(email)}): expected exactly one user, found ${users.length}.`);
    members.push({ label: `Member ${i + 1} (${maskEmail(email)})`, userId: users[0].id });
  }
  if (new Set(members.map((m) => m.userId)).size !== members.length) refuse('The two members resolve to the same user.');
  return { organization: matches[0], members };
};

/** The one ESSENTIAL MONTHLY subscription of this user at the business and branch, with its plan and branch. */
const findSubscription = async (models, member, query) => {
  const { MemberSubscription, MembershipPlan, Branch, Gym } = models;
  const subscriptions = await MemberSubscription.findAll({ where: { userId: member.userId }, ...query });
  const found = [];
  const seen = []; // business / branch / plan names only, for the refusal
  for (const subscription of subscriptions) {
    const plan = await MembershipPlan.findByPk(subscription.membershipPlanId, query);
    const branch = await Branch.findByPk(subscription.branchId, query);
    if (!plan || !branch) continue;
    const business = await Gym.findByPk(branch.businessId, query);
    seen.push(`business "${business?.name || ''}", branch "${branch.branchName}", plan "${plan.name}"`);
    const atLocation = norm(business?.name) === norm(CASE.business) && norm(branch.branchName) === norm(CASE.branch);
    const essentialMonthly = norm(plan.name).includes(CASE.planName)
      && plan.durationType === 'MONTHLY' && Number(plan.durationValue) === 1;
    if (atLocation && essentialMonthly) found.push({ subscription, plan, branch });
  }
  if (found.length !== 1) {
    refuse(`${member.label}: expected exactly one ESSENTIAL MONTHLY subscription at business "${CASE.business}", `
      + `branch "${CASE.branch}", found ${found.length}. This member's subscriptions: ${[...new Set(seen)].join('; ') || 'none'}.`);
  }
  const business = await Gym.findByPk(found[0].branch.businessId, query);
  return { ...found[0], business };
};

/** Reads one member's rows and decides: already corrected, to be corrected, or refuse. */
const inspectMember = async (models, member, transaction) => {
  const { Payment, Invoice, LedgerDay, LedgerAdjustment, RefundRequest, AuditLog } = models;
  const query = transaction ? { transaction, lock: transaction.LOCK.UPDATE } : {};
  const { subscription, plan, branch, business } = await findSubscription(models, member, query);

  const payments = await Payment.findAll({ where: { referenceEntityId: subscription.id, paymentFor: 'MEMBERSHIP' }, ...query });
  if (payments.length !== 1) refuse(`${member.label}: expected exactly one membership payment, found ${payments.length}.`);
  const invoices = await Invoice.findAll({ where: { referenceEntityId: subscription.id }, ...query });
  if (invoices.length !== 1) refuse(`${member.label}: expected exactly one invoice, found ${invoices.length}.`);
  const [payment] = payments;
  const [invoice] = invoices;

  const adjustments = await LedgerAdjustment.findAll({ where: { relatedPaymentId: payment.id }, ...query });
  const refundRequests = await RefundRequest.findAll({ where: { paymentId: payment.id }, ...query });
  const ledgerDay = payment.businessDate
    ? await LedgerDay.findOne({ where: { branchId: payment.branchId, businessDate: payment.businessDate }, ...query })
    : null;
  const audited = await AuditLog.findOne({ where: { action: ACTIONS.payment, targetId: payment.id }, ...query });

  const feeMinor = toMinorUnits(CASE.wrongFee);
  const securityMinor = toMinorUnits(plan.securityFee || 0);
  const correctMinor = toMinorUnits(plan.price) + securityMinor;
  const joiningFeeMinor = toMinorUnits(payment.amount) - correctMinor;
  const found = { member, subscription, plan, branch, business, payment, invoice, ledgerDay, adjustments, refundRequests, feeMinor, joiningFeeMinor };

  // The collected money was the plan price alone; anything else means this is not the case we know.
  if (!same(plan.price, CASE.price) || correctMinor !== toMinorUnits(CASE.price)) {
    refuse(`${member.label}: plan price ${money(plan.price)} + security fee ${money(plan.securityFee)} is not the collected ${CASE.price}.`);
  }
  if (payment.userId !== member.userId || invoice.userId !== member.userId
    || payment.branchId !== branch.id || invoice.branchId !== branch.id) {
    refuse(`${member.label}: payment or invoice belongs to another user or branch.`);
  }
  if (payment.status !== 'COMPLETED' || invoice.status !== 'PAID') {
    refuse(`${member.label}: expected a COMPLETED payment and a PAID invoice, found ${payment.status} / ${invoice.status}.`);
  }
  if (adjustments.length || refundRequests.length) {
    refuse(`${member.label}: the payment has ${adjustments.length} ledger adjustment(s) and ${refundRequests.length} refund request(s).`);
  }
  if (!same(invoice.subtotal, CASE.price) || !same(invoice.discountAmount, 0) || !same(invoice.taxAmount, 0)) {
    refuse(`${member.label}: invoice subtotal ${money(invoice.subtotal)}, discount ${money(invoice.discountAmount)}, tax ${money(invoice.taxAmount)} do not match.`);
  }

  if (audited) {
    if (joiningFeeMinor !== 0 || toMinorUnits(invoice.totalAmount) !== correctMinor) {
      refuse(`${member.label}: an earlier correction is recorded but the amounts are not the corrected ones.`);
    }
    return { ...found, alreadyCorrected: true };
  }
  if (joiningFeeMinor !== feeMinor || toMinorUnits(invoice.totalAmount) !== correctMinor + feeMinor) {
    refuse(`${member.label}: payment ${money(payment.amount)} and invoice total ${money(invoice.totalAmount)} are not ${fromMinorUnits(correctMinor + feeMinor)} (price + security + ${CASE.wrongFee}).`);
  }
  return {
    ...found,
    alreadyCorrected: false,
    newAmount: fromMinorUnits(correctMinor),
    newNotes: payment.notes ? `${payment.notes}\n${NOTE}` : NOTE,
  };
};

/** True when the closed day's stored totals were taken with this payment in them. */
const countedInSnapshot = (day, payment, label) => {
  if (!day || day.status !== 'CLOSED') return false;
  const closedAt = new Date(day.closedAt).getTime();
  const created = new Date(payment.createdAt).getTime();
  const paid = new Date(payment.paidAt).getTime();
  if (created > closedAt) return false; // recorded after the close: not in the snapshot
  if (!(paid <= closedAt)) refuse(`${label}: the ledger day was closed between the payment being recorded and paid; adjust by hand.`);
  return true;
};

const parseCollectors = (day) => (day.closedCollectorsJson ? JSON.parse(day.closedCollectorsJson) : null);

/** The new stored totals of a closed day, from its current ones (`state`), less this payment's fee. */
const correctedSnapshot = (state, payment, feeMinor, label) => {
  const next = JSON.parse(JSON.stringify(state));
  const take = (target, key) => {
    if (toMinorUnits(target[key] || 0) < feeMinor) refuse(`${label}: closed ledger totals are smaller than the fee.`);
    target[key] = Number(less(target[key], feeMinor));
  };
  for (const key of ['closedExpectedTotal', 'closedVerifiedTotal']) {
    if (toMinorUnits(next[key] || 0) < feeMinor) refuse(`${label}: closed ledger totals are smaller than the fee.`);
    next[key] = less(next[key], feeMinor);
  }
  if (next.collectors) {
    const collectorId = payment.staffCollectedBy || payment.createdBy || 'unknown';
    const collector = next.collectors.find((c) => c.collectorId === collectorId);
    const shift = collector?.shifts?.[payment.shift || 'DEFAULT'];
    if (!collector || !shift) refuse(`${label}: the closed ledger day has no collector entry for this payment.`);
    const cash = payment.method === 'CASH';
    for (const target of [collector, shift]) {
      take(target, 'total');
      if (cash) {
        take(target, 'cashCollected');
        take(target, 'cashExpected');
      }
    }
  }
  return next;
};

/** Stored totals without names (collector names stay out of the output and the audit). */
const printable = (snapshot) => ({
  closedExpectedTotal: money(snapshot.closedExpectedTotal),
  closedVerifiedTotal: money(snapshot.closedVerifiedTotal),
  collectors: snapshot.collectors
    ? snapshot.collectors.map(({ collectorId, total, cashCollected, cashExpected, shifts }) => ({ collectorId, total, cashCollected, cashExpected, shifts }))
    : null,
});

/** Adds the ledger-day before / after to each member; two payments on one day are applied in turn. */
const planLedgerDays = (items) => {
  const running = new Map();
  for (const item of items) {
    const { ledgerDay, payment, member } = item;
    if (item.alreadyCorrected || !countedInSnapshot(ledgerDay, payment, member.label)) continue;
    const before = running.get(ledgerDay.id) || {
      closedExpectedTotal: money(ledgerDay.closedExpectedTotal),
      closedVerifiedTotal: money(ledgerDay.closedVerifiedTotal),
      collectors: parseCollectors(ledgerDay),
    };
    const after = correctedSnapshot(before, payment, item.feeMinor, member.label);
    running.set(ledgerDay.id, after);
    item.snapshot = { before, after };
  }
};

const branchRevenueMinor = async (Payment, branchId, transaction) => toMinorUnits(await Payment.sum('amount', {
  where: { branchId, status: { [Op.in]: COLLECTED_REVENUE_STATUSES } },
  transaction,
}) || 0);

const describe = (item, out) => {
  const { member, subscription, plan, branch, business, payment, invoice, ledgerDay } = item;
  const line = (label, value) => out(`  ${label}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
  out(`\n${member.label}`);
  line('ids', { userId: member.userId, subscriptionId: subscription.id, paymentId: payment.id, invoiceId: invoice.id, branchId: branch.id });
  line('found at', `business "${business.name}", branch "${branch.branchName}"`);
  line('plan', { price: money(plan.price), joiningFee: money(plan.joiningFee), securityFee: money(plan.securityFee), changes: 'none' });
  line('joining fee charged (payment - price - security)', fromMinorUnits(item.joiningFeeMinor));
  line('payment', { amount: money(payment.amount), status: payment.status, method: payment.method, paidAt: iso(payment.paidAt), businessDate: payment.businessDate, hasNotes: !!payment.notes });
  line('invoice', { invoiceNo: invoice.invoiceNo, subtotal: money(invoice.subtotal), discount: money(invoice.discountAmount), tax: money(invoice.taxAmount), total: money(invoice.totalAmount), status: invoice.status, lines: invoice.lineItems });
  line('subscription totals', `no money is stored on the subscription (status ${subscription.status}, ${subscription.startDate} to ${subscription.endDate})`);
  line('ledger day', ledgerDay
    ? { id: ledgerDay.id, businessDate: ledgerDay.businessDate, status: ledgerDay.status, totals: ledgerDay.status === 'CLOSED' ? 'stored' : 'summed from payments' }
    : 'none (day totals are summed from payments)');
  line('ledger adjustments / refund requests on this payment', `${item.adjustments.length} / ${item.refundRequests.length}`);
  line('revenue rows', `payment ${payment.id} (revenue is the sum of collected payments)`);

  if (item.alreadyCorrected) {
    line('result', 'ALREADY CORRECTED, nothing to do');
    return;
  }
  line('WOULD SET payment', { amount: item.newAmount, notes: `existing notes + "${NOTE}"` });
  line('WOULD SET invoice', { total: item.newAmount, subtotal: money(invoice.subtotal), discount: money(invoice.discountAmount) });
  if (item.snapshot) {
    line('stored ledger totals now', printable(item.snapshot.before));
    line('WOULD SET ledger totals', printable(item.snapshot.after));
  } else {
    line('WOULD SET ledger totals', 'no stored total to change');
  }
};

/** Writes one member's correction inside the caller's transaction. Returns the audit entries. */
const correctMember = async (models, item, transaction) => {
  const { Payment, Invoice, LedgerDay, AuditLog } = models;
  const { payment, invoice, ledgerDay, branch, member } = item;
  const entries = [];
  const audit = async (action, targetType, targetId, before, after) => {
    const entry = { action, targetType, targetId, branchId: branch.id, beforeState: before, afterState: { ...after, who: WHO } };
    await AuditLog.create({ ...entry, actorUserId: null, actorRoleKey: WHO }, { transaction });
    entries.push(entry);
  };
  const once = ([affected], what) => { if (affected !== 1) refuse(`${member.label}: the ${what} changed while correcting it.`); };

  once(await Payment.update(
    { amount: item.newAmount, notes: item.newNotes },
    { where: { id: payment.id, status: 'COMPLETED', amount: money(payment.amount) }, transaction }
  ), 'payment');
  await audit(ACTIONS.payment, 'Payment', payment.id,
    { amount: money(payment.amount), joiningFee: fromMinorUnits(item.joiningFeeMinor), notes: payment.notes || null },
    { amount: item.newAmount, joiningFee: '0.00', notes: item.newNotes });

  once(await Invoice.update(
    { totalAmount: item.newAmount },
    { where: { id: invoice.id, totalAmount: money(invoice.totalAmount) }, transaction }
  ), 'invoice');
  await audit(ACTIONS.invoice, 'Invoice', invoice.id,
    { totalAmount: money(invoice.totalAmount) },
    { totalAmount: item.newAmount, lineNote: NOTE });

  if (item.snapshot) {
    const { before, after } = item.snapshot;
    once(await LedgerDay.update(
      {
        closedExpectedTotal: after.closedExpectedTotal,
        closedVerifiedTotal: after.closedVerifiedTotal,
        ...(after.collectors ? { closedCollectorsJson: JSON.stringify(after.collectors) } : {}),
      },
      { where: { id: ledgerDay.id, status: 'CLOSED', closedExpectedTotal: before.closedExpectedTotal }, transaction }
    ), 'ledger day');
    await audit(ACTIONS.ledgerDay, 'ledger_day', ledgerDay.id, printable(before), printable(after));
  }
  return entries;
};

const inspectAll = async (models, members, transaction) => {
  const items = [];
  for (const member of members) items.push(await inspectMember(models, member, transaction));
  planLedgerDays(items);
  return items;
};

const revenueByBranch = async (Payment, items, transaction) => {
  const totals = new Map();
  for (const { branch } of items) {
    if (!totals.has(branch.id)) totals.set(branch.id, await branchRevenueMinor(Payment, branch.id, transaction));
  }
  return totals;
};

/** @returns {{ applied: boolean, corrected: number, alreadyCorrected: number }} */
const run = async ({ organizationCode, emails, apply = false, out = console.log }) => {
  const code = String(organizationCode || '').trim();
  if (!code) refuse('Give the organization: --organization-code <code>.');
  const wanted = (emails || []).map((e) => String(e).trim().toLowerCase()).filter(Boolean);
  if (wanted.length !== 2 || wanted[0] === wanted[1]) refuse('Give exactly two different members: --member <email> --member <email>.');

  const { organization, members } = await findOrganizationAndUsers(code, wanted);
  const tenant = new Sequelize(decrypt(organization.connectionStringEncrypted), {
    dialect: 'mysql',
    logging: false,
    pool: { max: 2, min: 0, acquire: 20000, idle: 1000 },
    define: { underscored: true, timestamps: true, charset: 'utf8mb4', collate: 'utf8mb4_unicode_ci' },
  });
  try {
    const models = registerTenantModels(tenant);
    out(`NEW-414 joining fee correction: ${apply ? 'APPLY' : 'DRY RUN (nothing is written)'}`);
    out(`organization: "${organization.organizationName}" (${organization.organizationCode}), id ${organization.id}`);

    const transaction = apply ? await tenant.transaction() : null;
    let items;
    let entries = [];
    let revenue;
    try {
      items = await inspectAll(models, members, transaction);
      for (const item of items) describe(item, out);

      const pending = items.filter((i) => !i.alreadyCorrected);
      const before = await revenueByBranch(models.Payment, items, transaction);
      revenue = [...before].map(([branchId, minor]) => ({
        branchId,
        now: minor,
        after: minor - pending.filter((i) => i.branch.id === branchId).reduce((sum, i) => sum + i.feeMinor, 0),
      }));

      if (apply) {
        for (const item of pending) entries = entries.concat(await correctMember(models, item, transaction));
        for (const row of revenue) {
          if (await branchRevenueMinor(models.Payment, row.branchId, transaction) !== row.after) {
            refuse('Branch revenue did not drop by exactly the corrected fees.');
          }
        }
        await transaction.commit();
      }
    } catch (err) {
      if (transaction) await transaction.rollback();
      throw err;
    }

    out('');
    for (const row of revenue) {
      out(`branch ${row.branchId} all-time collected revenue: ${fromMinorUnits(row.now)} ${apply ? '->' : 'would become'} ${fromMinorUnits(row.after)}`);
    }
    for (const entry of entries) out(`AUDIT ${JSON.stringify(entry)}`);

    const alreadyCorrected = items.filter((i) => i.alreadyCorrected).length;
    const corrected = items.length - alreadyCorrected;
    if (!corrected) out('Nothing to change.');
    else if (apply) out(`Applied: ${corrected} corrected, ${alreadyCorrected} already corrected.`);
    else out(`Dry run: ${corrected} would be corrected. Nothing was written. Add --apply to write.`);
    return { applied: apply && corrected > 0, corrected, alreadyCorrected };
  } finally {
    await tenant.close().catch(() => {});
  }
};

const parseArgs = (argv) => {
  const emails = [];
  let apply = false;
  let organizationCode = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--apply') apply = true;
    else if (argv[i] === '--organization-code' && argv[i + 1]) { organizationCode = argv[i + 1]; i += 1; }
    else if (argv[i] === '--member' && argv[i + 1]) { emails.push(argv[i + 1]); i += 1; }
    else refuse(`Unknown argument: ${argv[i]}`);
  }
  return { organizationCode, emails, apply };
};

const main = async () => {
  const platform = require('../src/database/platform').sequelize;
  platform.options.logging = false; // never print SQL (it would carry the e-mail addresses)
  try {
    await run(parseArgs(process.argv.slice(2)));
  } catch (err) {
    if (err instanceof Refusal) {
      console.error(`REFUSED, nothing was written. ${err.message}`);
      process.exitCode = 2;
    } else {
      // The message of a database error can carry hosts or users: print its kind only.
      console.error(`ERROR, nothing was written. ${err.name}${err.parent?.code ? ` (${err.parent.code})` : ''}`);
      process.exitCode = 1;
    }
  } finally {
    await platform.close().catch(() => {});
  }
};

if (require.main === module) main();

module.exports = { CASE, ACTIONS, Refusal, run, parseArgs };
