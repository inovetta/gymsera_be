const { Op } = require('sequelize');
const attendance = require('../../src/services/attendance.service');

const makeDb = (branches) => {
  let query;
  const tenantDb = {
    models: {
      Branch: { findAll: jest.fn(async () => branches) },
      AttendanceLog: {
        findAndCountAll: jest.fn(async (options) => {
          query = options.where;
          return { count: 0, rows: [] };
        }),
      },
    },
  };
  return { tenantDb, getQuery: () => query };
};

describe('NEW-430 attendance branch-local calendar dates', () => {
  const branchId = 'branch-karachi';
  const common = { page: 1, limit: 20, offset: 0, piiBranchIds: [] };

  test('today uses each branch local date and its local-midnight UTC bounds', async () => {
    const { tenantDb, getQuery } = makeDb([
      { id: branchId, timezone: 'Asia/Karachi' },
      { id: 'branch-la', timezone: 'America/Los_Angeles' },
    ]);
    await attendance.today(tenantDb, { ...common, now: new Date('2026-12-16T01:00:00.000Z') });

    const groups = getQuery()[Op.or];
    expect(groups).toHaveLength(2);
    const byBranch = Object.fromEntries(groups.map((group) => [group.branchId[Op.in][0], group.checkInAt]));
    expect(byBranch[branchId][Op.gte].toISOString()).toBe('2026-12-15T19:00:00.000Z');
    expect(byBranch[branchId][Op.lt].toISOString()).toBe('2026-12-16T19:00:00.000Z');
    expect(byBranch['branch-la'][Op.gte].toISOString()).toBe('2026-12-15T08:00:00.000Z');
    expect(byBranch['branch-la'][Op.lt].toISOString()).toBe('2026-12-16T08:00:00.000Z');
  });

  test('date and range filters use local calendar boundaries with an exclusive next midnight', async () => {
    const { tenantDb, getQuery } = makeDb([{ id: branchId, timezone: 'Asia/Karachi' }]);
    await attendance.range(tenantDb, { ...common, branchId, from: '2026-12-15', to: '2026-12-16' });
    const range = getQuery()[Op.or][0].checkInAt;
    expect(range[Op.gte].toISOString()).toBe('2026-12-14T19:00:00.000Z');
    expect(range[Op.lt].toISOString()).toBe('2026-12-16T19:00:00.000Z');

    await attendance.list(tenantDb, { ...common, branchId, date: '2026-12-15' });
    const day = getQuery()[Op.or][0].checkInAt;
    expect(day[Op.gte].toISOString()).toBe('2026-12-14T19:00:00.000Z');
    expect(day[Op.lt].toISOString()).toBe('2026-12-15T19:00:00.000Z');
  });

  test('check-in predicate default uses branch calendar date instead of UTC date', () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-15T20:30:00.000Z'));
    try {
      expect(attendance.isCheckinValid({ status: 'ACTIVE', endDate: '2026-12-15', remainingVisits: null }, null, 'Asia/Karachi')).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });
});
