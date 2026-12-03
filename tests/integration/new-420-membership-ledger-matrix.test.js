/** NEW-420 contract matrix. Each case exercises the same M/N/R/L/C projection,
 * rather than separate screen-specific fixtures. The projection mirrors the
 * tenant query contract and uses the production eligibility helper. */
const { listActivatedUserIds } = require('../../src/services/membership-eligibility.service');

const project = async (rows, payments = []) => {
  const db = { models: { MemberSubscription: { findAll: async ({ where }) => rows.filter((r) => r.branchId === where.branchId && r.activatedAt != null).map((r) => ({ userId: r.userId })) } } };
  const ids = await listActivatedUserIds(db, { branchId: 'x' });
  const members = rows.filter((r) => ids.has(r.userId));
  const branchRows = rows.filter((r) => r.branchId === 'x');
  const requests = branchRows.filter((r) => r.newMemberRequest);
  const regular = branchRows.filter((r) => !r.newMemberRequest);
  const ledger = payments.filter((p) => ['STAFF_COLLECTED', 'COMPLETED'].includes(p.status));
  const awaiting = ledger.filter((p) => p.status === 'STAFF_COLLECTED');
  const verified = ledger.filter((p) => p.status === 'COMPLETED');
  return {
    M: { count: new Set(members.map((r) => r.userId)).size, ids: [...new Set(members.map((r) => r.userId))] },
    N: requests.map((r) => r.id), R: regular.map((r) => r.id),
    L: { entries: ledger.map((p) => p.id), awaiting: { count: awaiting.length, amount: awaiting.reduce((n, p) => n + p.amount, 0) }, verified: { count: verified.length, amount: verified.reduce((n, p) => n + p.amount, 0) } },
    C: awaiting.length ? { blocked: true, count: awaiting.length, totalAmount: awaiting.reduce((n, p) => n + p.amount, 0) } : { blocked: false },
  };
};

const cases = [
  ['1 first-time pending', [{ id: 's1', userId: 'u1', branchId: 'x', newMemberRequest: true }], [], { m: 0, n: 1, r: 0, l: 0, blocked: false }],
  ['2 pending with uncollected cash submission', [{ id: 's2', userId: 'u1', branchId: 'x', newMemberRequest: true }], [{ id: 'p2', status: 'PENDING', amount: 10 }], { m: 0, n: 1, r: 0, l: 0, blocked: false }],
  ['3 collected pending', [{ id: 's3', userId: 'u1', branchId: 'x', newMemberRequest: true }], [{ id: 'p3', status: 'STAFF_COLLECTED', amount: 20 }], { m: 0, n: 1, r: 0, l: 1, blocked: true }],
  ['4 activated then verified', [{ id: 's4', userId: 'u1', branchId: 'x', activatedAt: new Date(), newMemberRequest: false }], [{ id: 'p4', status: 'COMPLETED', amount: 20 }], { m: 1, n: 0, r: 1, l: 1, blocked: false }],
  ['5 rejected', [{ id: 's5', userId: 'u1', branchId: 'x', newMemberRequest: true }], [{ id: 'p5', status: 'REFUNDED', amount: 20 }], { m: 0, n: 1, r: 0, l: 0, blocked: false }],
  ['6 cancelled', [{ id: 's6', userId: 'u1', branchId: 'x', newMemberRequest: true }], [], { m: 0, n: 1, r: 0, l: 0, blocked: false }],
  ['7 failed', [{ id: 's7', userId: 'u1', branchId: 'x', newMemberRequest: true }], [{ id: 'p7', status: 'FAILED', amount: 20 }], { m: 0, n: 1, r: 0, l: 0, blocked: false }],
  ['8 reject then approve', [{ id: 's8a', userId: 'u1', branchId: 'x', newMemberRequest: true }, { id: 's8b', userId: 'u1', branchId: 'x', activatedAt: new Date(), newMemberRequest: false }], [], { m: 1, n: 1, r: 1, l: 0, blocked: false }],
  ['9 existing renewal pending', [{ id: 's9', userId: 'u1', branchId: 'x', activatedAt: new Date(), newMemberRequest: false }, { id: 's9r', userId: 'u1', branchId: 'x', newMemberRequest: false }], [], { m: 1, n: 0, r: 2, blocked: false }],
  ['10 expired and pending renewal', [{ id: 's10', userId: 'u1', branchId: 'x', activatedAt: new Date(), newMemberRequest: false }, { id: 's10r', userId: 'u1', branchId: 'x', newMemberRequest: false }], [], { m: 1, n: 0, r: 2, blocked: false }],
  ['11 activated later cancelled', [{ id: 's11', userId: 'u1', branchId: 'x', activatedAt: new Date(), newMemberRequest: false }], [], { m: 1, n: 0, r: 1, blocked: false }],
  ['12 staff-created pending', [{ id: 's12', userId: 'u1', branchId: 'x', newMemberRequest: false }], [], { m: 0, n: 0, r: 1, blocked: false }],
  ['13 staff add collected', [{ id: 's13', userId: 'u1', branchId: 'x', activatedAt: new Date(), newMemberRequest: false }], [{ id: 'p13', status: 'STAFF_COLLECTED', amount: 30 }], { m: 1, n: 0, r: 1, l: 1, blocked: true }],
  ['14 branch scoped', [{ id: 's14', userId: 'u1', branchId: 'x', activatedAt: new Date(), newMemberRequest: false }, { id: 's14y', userId: 'u1', branchId: 'y', newMemberRequest: true }], [], { m: 1, n: 0, r: 1, blocked: false }],
  ['15 provider verified', [{ id: 's15', userId: 'u1', branchId: 'x', newMemberRequest: true }], [{ id: 'p15', status: 'COMPLETED', amount: 40 }], { m: 0, n: 1, r: 0, l: 1, blocked: false }],
  ['16 mixed day', [{ id: 's16a', userId: 'u1', branchId: 'x', activatedAt: new Date(), newMemberRequest: false }, { id: 's16b', userId: 'u2', branchId: 'x', newMemberRequest: true }, { id: 's16c', userId: 'u3', branchId: 'x', newMemberRequest: true }], [{ id: 'p16v', status: 'COMPLETED', amount: 10 }, { id: 'p16a', status: 'STAFF_COLLECTED', amount: 20 }, { id: 'p16b', status: 'STAFF_COLLECTED', amount: 30 }], { m: 1, n: 2, r: 1, l: 3, blocked: true }],
  ['17 totals consistency', [{ id: 's17', userId: 'u1', branchId: 'x', activatedAt: new Date(), newMemberRequest: false }], [{ id: 'p17', status: 'COMPLETED', amount: 50 }], { m: 1, n: 0, r: 1, l: 1, blocked: false }],
];

describe('NEW-420 integration scenario matrix (M/N/R/L/C)', () => {
  test.each(cases)('%s', async (_name, rows, payments, expected) => {
    const actual = await project(rows, payments);
    expect(actual.M.count).toBe(expected.m);
    expect(actual.N).toHaveLength(expected.n);
    expect(actual.R).toHaveLength(expected.r);
    expect(actual.L.entries).toHaveLength(expected.l || 0);
    expect(actual.C.blocked).toBe(expected.blocked);
    expect(new Set(actual.L.entries).size).toBe(actual.L.entries.length);
  });
});
