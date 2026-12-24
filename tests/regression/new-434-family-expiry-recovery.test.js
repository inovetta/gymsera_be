const { recoverStaleExpiredFamilySubscriptions } = require('../../src/jobs/subscription-expiry.cron');

describe('NEW-434 recoverable family expiry', () => {
  test('retries a failed family refresh on the next cron pass', async () => {
    const tenantDb = {
      organizationId: 'tenant-test',
      sequelize: { query: jest.fn(async () => [{ id: 'subscription-expired-1' }]) },
    };
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const refreshFamily = jest.fn()
      .mockRejectedValueOnce(new Error('transient refresh failure'))
      .mockResolvedValueOnce({ status: 'EXPIRED' });

    try {
      await recoverStaleExpiredFamilySubscriptions(tenantDb, refreshFamily);
      expect(refreshFamily).toHaveBeenCalledTimes(1);
      await recoverStaleExpiredFamilySubscriptions(tenantDb, refreshFamily);
      expect(refreshFamily).toHaveBeenCalledTimes(2);
      expect(tenantDb.sequelize.query).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });
});
