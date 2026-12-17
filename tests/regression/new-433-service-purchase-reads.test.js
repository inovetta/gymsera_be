jest.mock('../../src/models/platform', () => ({ User: { findAll: jest.fn() } }));

const serviceCatalog = require('../../src/services/service-catalog.service');
const { User } = require('../../src/models/platform');

describe('NEW-433 trainer name and staff purchase reads', () => {
  beforeEach(() => jest.clearAllMocks());

  test('trainer names expose first name and last initial only', async () => {
    const models = {
      Trainer: { findAll: jest.fn().mockResolvedValue([{ id: 'trainer-1', userId: 'user-1' }]) },
    };
    User.findAll.mockResolvedValue([{ id: 'user-1', fullName: 'Alice Marie Khan' }]);

    await expect(serviceCatalog.trainerNamesFor(models, ['trainer-1'])).resolves.toEqual(new Map([['trainer-1', 'Alice K.']]));
    expect(User.findAll.mock.calls[0][0].attributes).toEqual(['id', 'fullName']);
  });

  test('purchase queue filters the selected branch and visible members before pagination and adds latest payment status', async () => {
    const purchase = {
      id: 'purchase-1', userId: 'member-in', branchId: 'branch-1', serviceId: 'service-1', optionId: 'option-1', trainerId: 'trainer-1',
      status: 'PENDING', amount: '20.00', currency: 'PKR', remainingSessions: 3, snapshot: { service: { name: 'Training' }, option: { label: 'Three sessions' } },
      toJSON: () => ({ id: 'purchase-1', userId: 'member-in', branchId: 'branch-1', serviceId: 'service-1', optionId: 'option-1', trainerId: 'trainer-1', status: 'PENDING', amount: '20.00', currency: 'PKR', remainingSessions: 3 }),
    };
    const models = {
      ServicePurchase: { findAndCountAll: jest.fn().mockResolvedValue({ count: 1, rows: [purchase] }) },
      Payment: { findAll: jest.fn().mockResolvedValue([{ referenceEntityId: 'purchase-1', status: 'PENDING' }]) },
      Trainer: { findAll: jest.fn().mockResolvedValue([{ id: 'trainer-1', userId: 'user-1' }]) },
    };
    User.findAll.mockResolvedValue([{ id: 'user-1', fullName: 'Alice Khan' }]);

    const result = await serviceCatalog.listStaffPurchases(models, {
      branchId: 'branch-1', visibleUserIds: new Set(['member-in', 'member-unset']), page: 1, limit: 20,
    });

    expect(models.ServicePurchase.findAndCountAll.mock.calls[0][0].where).toMatchObject({ branchId: 'branch-1', userId: { [require('sequelize').Op.in]: ['member-in', 'member-unset'] } });
    expect(result.purchases[0]).toMatchObject({
      id: 'purchase-1', serviceName: 'Training', optionName: 'Three sessions', trainerId: 'trainer-1', trainerName: 'Alice K.', paymentStatus: 'PENDING',
    });
  });

  test('an out-of-scope member filter returns an empty page without querying purchases', async () => {
    const models = { ServicePurchase: { findAndCountAll: jest.fn() } };
    await expect(serviceCatalog.listStaffPurchases(models, {
      branchId: 'branch-1', memberId: 'member-out', visibleUserIds: new Set(['member-in']),
    })).resolves.toEqual({ purchases: [], pagination: { page: 1, limit: 20, total: 0 } });
    expect(models.ServicePurchase.findAndCountAll).not.toHaveBeenCalled();
  });
});
