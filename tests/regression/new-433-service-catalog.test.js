const serviceCatalog = require('../../src/services/service-catalog.service');

describe('NEW-433 service catalog', () => {
  test('creates a branch-owned service and its options with normalized price/currency', async () => {
    const branch = { id: 'branch-1', currency: 'PKR' };
    const optionRows = [];
    const tenantDb = {
      models: {
        Branch: { findByPk: jest.fn().mockResolvedValue(branch) },
        AdditionalService: {
          create: jest.fn().mockImplementation(async (values) => ({
            id: 'service-1', ...values, createdAt: new Date('2026-12-17T10:00:00Z'), updatedAt: new Date('2026-12-17T10:00:00Z'),
          })),
        },
        AdditionalServiceOption: {
          bulkCreate: jest.fn().mockImplementation(async (rows) => {
            rows.forEach((row) => optionRows.push({ id: 'option-1', ...row }));
            return optionRows;
          }),
        },
        Trainer: { findByPk: jest.fn() },
      },
      sequelize: { transaction: jest.fn((callback) => callback({})) },
    };

    const result = await serviceCatalog.create(tenantDb, {
      branchId: branch.id,
      name: 'Personal training',
      serviceType: 'PACKAGE',
      status: 'ACTIVE',
      options: [{ label: 'Five sessions', price: 1250.5, sessionCount: 5, durationType: 'MONTH', durationValue: 1 }],
    }, 'staff-1');

    expect(result.service).toMatchObject({
      id: 'service-1', branchId: 'branch-1', status: 'ACTIVE',
      pricingOptions: [{
        id: 'option-1', label: 'Five sessions', price: '1250.50', currency: 'PKR',
        status: 'ACTIVE', sessionCount: 5, durationLabel: '1 month', effectiveMonthly: 1250.5,
        inUse: false, purchaseCount: 0,
      }],
    });
    expect(optionRows[0].identityKey).toMatch(/^[a-f0-9]{64}$/);
  });

  test('staff catalog options include grouped purchase counts and inUse', async () => {
    const models = {
      AdditionalService: { findAndCountAll: jest.fn().mockResolvedValue({
        count: 1, rows: [{ id: 'service-1', branchId: 'branch-1', name: 'Coaching', serviceType: 'PACKAGE', status: 'ACTIVE' }],
      }) },
      AdditionalServiceOption: { findAll: jest.fn().mockResolvedValue([
        { id: 'option-used', serviceId: 'service-1', label: 'Used', durationType: 'MONTH', durationValue: 1, price: '80.00', currency: 'PKR', status: 'ACTIVE' },
        { id: 'option-new', serviceId: 'service-1', label: 'New', durationType: 'MONTH', durationValue: 1, price: '90.00', currency: 'PKR', status: 'ACTIVE' },
      ]) },
      ServicePurchase: { findAll: jest.fn().mockResolvedValue([{ optionId: 'option-used', purchaseCount: '3' }]) },
    };
    const result = await serviceCatalog.list(models, { branchId: 'branch-1' });
    expect(result.services[0].pricingOptions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'option-used', purchaseCount: 3, inUse: true }),
      expect.objectContaining({ id: 'option-new', purchaseCount: 0, inUse: false }),
    ]));
    expect(models.ServicePurchase.findAll).toHaveBeenCalledWith(expect.objectContaining({
      group: ['optionId'], raw: true,
    }));
  });

  test('rejects recurring options without a valid duration', async () => {
    await expect(serviceCatalog.create({
      models: { Branch: { findByPk: jest.fn().mockResolvedValue({ id: 'branch-1', currency: 'PKR' }) } },
    }, {
      branchId: 'branch-1',
      name: 'Monthly coaching',
      serviceType: 'RECURRING',
      options: [{ label: 'No duration', price: 10 }],
    }, 'staff-1')).rejects.toMatchObject({ code: 'validation_failed' });
  });

  test('uses a branch selection error when listing without a branch', async () => {
    await expect(serviceCatalog.list({}, {})).rejects.toMatchObject({ code: 'branch_required' });
  });

  test('does not activate a service until an option is active', async () => {
    const models = {
      AdditionalService: { findOne: jest.fn().mockResolvedValue({ id: 'service-1', update: jest.fn() }) },
      AdditionalServiceOption: { count: jest.fn().mockResolvedValue(0) },
    };
    await expect(serviceCatalog.update(models, 'service-1', { status: 'ACTIVE' }, 'staff-1', 'branch-1'))
      .rejects.toMatchObject({ code: 'service_option_required', statusCode: 409 });
  });

  test('creates a member-bound quote from the active server option price', async () => {
    const service = { id: 'service-1', name: 'Training', serviceType: 'PACKAGE' };
    const option = {
      id: 'option-1', label: 'Five sessions', price: '1250.50', currency: 'PKR',
      sessionCount: 5, trainerId: 'trainer-1', durationType: 'MONTH', durationValue: 1,
      get: () => ({ id: 'option-1', label: 'Five sessions', price: '1250.50', currency: 'PKR', trainerId: 'trainer-1', durationType: 'MONTH', durationValue: 1 }),
    };
    const models = {
      AdditionalService: { findOne: jest.fn().mockResolvedValue(service) },
      AdditionalServiceOption: { findOne: jest.fn().mockResolvedValue(option) },
      ServicePriceQuote: { create: jest.fn().mockImplementation(async (values) => values) },
    };

    const result = await serviceCatalog.quote(models, {
      userId: 'member-1', serviceId: service.id, optionId: option.id, branchId: 'branch-1', quantity: 2,
    });
    expect(result).toMatchObject({
      service: { id: 'service-1', name: 'Training' }, quantity: 2,
      durationLabel: '1 month', effectiveMonthly: 1250.5,
      option: { durationLabel: '1 month', effectiveMonthly: 1250.5 },
      currency: 'PKR', subtotal: '2501.00', total: '2501.00', joiningFeeIncluded: false,
      lines: [{ type: 'SERVICE', quantity: 2, unitAmount: '1250.50', amount: '2501.00' }],
    });
    expect(models.ServicePriceQuote.create.mock.calls[0][0].userId).toBe('member-1');
  });

  test('rejects quote retries whose idempotency key belongs to another quote payload', async () => {
    const models = { ServicePriceQuote: { findOne: jest.fn().mockResolvedValue({ userId: 'other-member', serviceId: 'service-1', optionId: 'option-1', branchId: 'branch-1', quantity: 1 }) } };
    await expect(serviceCatalog.quote(models, {
      userId: 'member-1', serviceId: 'service-1', optionId: 'option-1', branchId: 'branch-1', idempotencyKey: 'quote-key',
    })).rejects.toMatchObject({ code: 'idempotency_key_reuse' });
  });

  test('consumes a live quote once and creates a pending service purchase', async () => {
    const quote = {
      quoteId: 'quote-1', userId: 'member-1', branchId: 'branch-1', serviceId: 'service-1', optionId: 'option-1',
      quantity: 2, amount: '2501.00', currency: 'PKR', lines: [{ type: 'SERVICE', amount: '2501.00' }], expiresAt: new Date(Date.now() + 60_000), consumedAt: null,
      pricingSnapshot: { service: { id: 'service-1', name: 'Training' }, option: { label: 'Service option', price: '1250.50', durationType: 'MONTH', durationValue: 1 } },
    };
    const purchase = { id: 'purchase-1', paymentId: null, invoiceId: null };
    const models = {
      ServicePriceQuote: { findOne: jest.fn().mockResolvedValue(quote), update: jest.fn().mockResolvedValue([1]) },
      ServicePurchase: { findOne: jest.fn().mockResolvedValue(null), create: jest.fn().mockImplementation(async (values) => ({ ...values, ...purchase, status: 'PENDING' })) },
      ServicePurchaseEvent: { findOne: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({}) },
      AdditionalService: { findOne: jest.fn().mockResolvedValue({ id: 'service-1', name: 'Training', serviceType: 'PACKAGE' }) },
      AdditionalServiceOption: { findOne: jest.fn().mockResolvedValue({ id: 'option-1', trainerId: 'trainer-1', price: '1250.50', sessionCount: 5 }) },
      Branch: { findByPk: jest.fn().mockResolvedValue({ status: 'ACTIVE', timezone: 'Asia/Karachi', branchName: 'Main branch' }) },
    };
    const tenantDb = { models, sequelize: { transaction: jest.fn((callback) => callback({ LOCK: { UPDATE: 'UPDATE' } })) } };
    const result = await serviceCatalog.createPurchase(tenantDb, {
      serviceId: 'service-1', quoteId: 'quote-1', userId: 'member-1', actorUserId: 'staff-1', idempotencyKey: 'purchase-key',
    });
    expect(result).toMatchObject({
      quoteId: 'quote-1',
      purchase: {
        id: 'purchase-1', status: 'PENDING', quoteId: 'quote-1', serviceName: 'Training',
        optionName: 'Service option', branchName: 'Main branch',
      },
      payment: null, invoice: null, paymentRequired: true,
    });
    expect(models.ServicePriceQuote.update).toHaveBeenCalledWith(expect.objectContaining({ consumedAt: expect.any(Date) }), expect.any(Object));
    expect(models.ServicePurchaseEvent.create).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'PURCHASE_CREATED', actorUserId: 'staff-1', idempotencyKey: 'purchase-key' }), expect.any(Object));
  });

  test('allows snapshot-safe edits to an option with purchases and preserves its active identity key', async () => {
    const option = {
      id: 'option-1', status: 'ACTIVE', label: 'Five sessions', durationType: 'MONTH', durationValue: 1,
      price: '100.00', sessionCount: 5, trainerId: null, identityKey: 'old',
      toJSON() { return { ...this }; },
      update: jest.fn(async function update(values) { Object.assign(this, values); }),
    };
    const models = {
      AdditionalService: { findOne: jest.fn().mockResolvedValue({ id: 'service-1', serviceType: 'PACKAGE' }) },
      AdditionalServiceOption: { findOne: jest.fn().mockResolvedValue(option) },
      ServicePurchase: { count: jest.fn().mockResolvedValue(1) },
    };
    await serviceCatalog.updateOption(models, 'service-1', 'option-1', {
      label: 'New label', price: '120.00', effectiveTo: '2030-01-01',
    }, 'staff-1', 'branch-1');
    expect(option.update).toHaveBeenCalledWith(expect.objectContaining({
      label: 'New label', price: '120.00', effectiveTo: '2030-01-01', identityKey: expect.any(String),
    }));
  });

  test.each(['durationType', 'durationValue', 'sessionCount'])('rejects changing %s on an option with purchases', async (field) => {
    const option = {
      id: 'option-1', status: 'ACTIVE', label: 'Five sessions', durationType: 'MONTH', durationValue: 1,
      price: '100.00', sessionCount: 5, toJSON() { return { ...this }; }, update: jest.fn(),
    };
    const models = {
      AdditionalService: { findOne: jest.fn().mockResolvedValue({ id: 'service-1', serviceType: 'PACKAGE' }) },
      AdditionalServiceOption: { findOne: jest.fn().mockResolvedValue(option) },
      ServicePurchase: { count: jest.fn().mockResolvedValue(1) },
    };
    await expect(serviceCatalog.updateOption(models, 'service-1', 'option-1', { [field]: field === 'durationType' ? 'YEAR' : 2 }, 'staff-1', 'branch-1'))
      .rejects.toMatchObject({ code: 'service_option_in_use', statusCode: 409 });
    expect(option.update).not.toHaveBeenCalled();
  });
});
