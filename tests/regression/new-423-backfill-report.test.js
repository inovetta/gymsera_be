describe('NEW-423 verifier backfill report', () => {
  beforeEach(() => {
    jest.resetModules();
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    console.log.mockRestore();
  });

  test('is read-only and works before migration 035 when verifier/creator columns are absent', async () => {
    const tenant = { id: 'tenant-034', connectionStringEncrypted: 'encrypted-test-value' };
    const close = jest.fn().mockResolvedValue();
    const query = jest.fn().mockResolvedValue([]);
    jest.doMock('../../src/models/platform', () => ({ Tenant: { findOne: jest.fn().mockResolvedValue(tenant) } }));
    jest.doMock('../../src/database/TenantDbManager', () => ({ getConnection: jest.fn().mockResolvedValue({ sequelize: { query, close } }) }));

    process.argv = ['node', 'report-verified-by-backfill.js', 'ORG-034'];
    const { main } = require('../../scripts/report-verified-by-backfill');
    await main();

    expect(query).toHaveBeenCalledTimes(4);
    expect(query.mock.calls[0][0]).toMatch(/information_schema\.COLUMNS/);
    expect(query.mock.calls[0][0]).not.toMatch(/UPDATE|INSERT|DELETE|ALTER|DROP/i);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('"changes": 0'));
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('pendingCollected'));
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('closedDaysExcludingPendingCollected'));
    expect(close).toHaveBeenCalledTimes(1);
  });

  test('accepts the explicit organization-code form', async () => {
    const tenant = { id: 'tenant-034', connectionStringEncrypted: 'encrypted-test-value' };
    const close = jest.fn().mockResolvedValue();
    const query = jest.fn().mockResolvedValue([]);
    jest.doMock('../../src/models/platform', () => ({ Tenant: { findOne: jest.fn().mockResolvedValue(tenant) } }));
    jest.doMock('../../src/database/TenantDbManager', () => ({ getConnection: jest.fn().mockResolvedValue({ sequelize: { query, close } }) }));
    process.argv = ['node', 'report-verified-by-backfill.js', '--organization-code', 'ORG-034'];
    const { main } = require('../../scripts/report-verified-by-backfill');
    await main();
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('ORG-034'));
    expect(close).toHaveBeenCalledTimes(1);
  });
});
