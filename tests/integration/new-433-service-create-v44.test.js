const { v4: uuid } = require('uuid');
const { setupTestDatabases, teardownTestDatabases, setupPersonas } = require('../harness');
const catalog = require('../../src/services/service-catalog.service');

describe('NEW-433 service create contract on tenant schema v44 with additive v45', () => {
  let h;
  let branch;
  let actorId;
  let memberId;

  beforeAll(async () => {
    h = await setupTestDatabases();
    const { runTenantMigrations } = require('../../src/database/tenant-migration-runner');
    await h.tenant1.sequelize.query('SET FOREIGN_KEY_CHECKS = 0');
    try {
      for (const table of ['service_purchase_events', 'service_purchases', 'service_price_quotes', 'additional_service_options', 'additional_services']) {
        await h.tenant1.sequelize.query(`DROP TABLE IF EXISTS \`${table}\``);
      }
      await h.tenant1.sequelize.query('DELETE FROM schema_migrations WHERE version = 41');
    } finally {
      await h.tenant1.sequelize.query('SET FOREIGN_KEY_CHECKS = 1');
    }
    await runTenantMigrations(h.tenant1.sequelize, { targetVersion: 41 });
    const personas = await setupPersonas(h);
    actorId = personas.owner.user.id;
    memberId = personas.member.user.id;
    const { GymListing } = require('../../src/models/platform');
    const business = await GymListing.findOne({ where: { organizationId: personas.owner.organizationId, status: 'ACTIVE' } });
    branch = await h.tenant1.models.Branch.findOne({ where: { businessId: business.id, status: 'ACTIVE' } });
    const migrations = await h.tenant1.sequelize.query(
      'SELECT version FROM schema_migrations WHERE version IN (44, 45) ORDER BY version',
      { type: require('sequelize').QueryTypes.SELECT },
    );
    expect(migrations.map((row) => Number(row.version))).toEqual([44, 45]);
  });

  afterAll(async () => {
    await teardownTestDatabases();
  });

  const common = (overrides = {}) => ({
    branchId: branch.id,
    name: `Personal training ${uuid()}`,
    serviceType: 'PACKAGE',
    visibility: 'PUBLIC',
    status: 'DRAFT',
    options: [{ label: '26 Sessions', price: 15000, sessionCount: 26, durationType: 'MONTH', durationValue: 1 }],
    ...overrides,
  });

  test.each([
    ['sessions only', [{ label: '26 Sessions', price: 15000, sessionCount: 26 }]],
    ['validity only', [{ label: 'One month', price: 15000, durationType: 'MONTH', durationValue: 1 }]],
    ['sessions and validity', [{ label: '26 Sessions', price: 15000, sessionCount: 26, durationType: 'MONTH', durationValue: 1 }]],
    ['no sale dates', [{ label: '26 Sessions', price: 15000, sessionCount: 26, durationType: 'MONTH', durationValue: 1 }]],
    ['with sale dates', [{ label: '26 Sessions', price: 15000, sessionCount: 26, durationType: 'MONTH', durationValue: 1, effectiveFrom: '2026-01-01', effectiveTo: '2030-01-01' }]],
    ['several options', [
      { label: '26 Sessions', price: 15000, sessionCount: 26, durationType: 'MONTH', durationValue: 1 },
      { label: '10 Sessions', price: 7500, sessionCount: 10 },
    ]],
  ])('creates and lists CMS payload variant: %s', async (_name, options) => {
    const input = common({ options });
    const created = await catalog.create(h.tenant1, input, actorId);
    expect(created.service).toMatchObject({
      name: input.name,
      branchId: branch.id,
      status: 'DRAFT',
      visibility: 'PUBLIC',
    });
    expect(created.service.pricingOptions).toHaveLength(options.length);
    const listed = await catalog.list(h.tenant1.models, { branchId: branch.id });
    expect(listed.services.find((service) => service.id === created.service.id)).toMatchObject({ name: input.name });

    const editedName = `${input.name} edited`;
    const edited = await catalog.update(h.tenant1.models, created.service.id, { name: editedName }, actorId, branch.id);
    expect(edited.service.name).toBe(editedName);
    for (const option of created.service.pricingOptions) {
      await catalog.updateOption(h.tenant1.models, created.service.id, option.id, { status: 'ACTIVE' }, actorId, branch.id);
    }
    await catalog.update(h.tenant1.models, created.service.id, { status: 'ACTIVE' }, actorId, branch.id);
    const quote = await catalog.quote(h.tenant1.models, {
      userId: memberId, serviceId: created.service.id, optionId: created.service.pricingOptions[0].id, branchId: branch.id,
      allowPrivate: true,
    });
    const sale = await catalog.createPurchase(h.tenant1, {
      serviceId: created.service.id, quoteId: quote.quoteId, userId: memberId, actorUserId: actorId,
      idempotencyKey: `service-create-v44-${uuid()}`,
    });
    expect(sale.purchase).toMatchObject({ serviceId: created.service.id, status: 'PENDING' });
  });

  test('v44 service schema has the expected types, nullable sale dates, indexes and no hidden relations', async () => {
    const columns = await h.tenant1.sequelize.query(
      `SELECT TABLE_NAME AS tableName, COLUMN_NAME AS columnName, COLUMN_TYPE AS columnType,
        IS_NULLABLE AS isNullable, COLUMN_DEFAULT AS columnDefault
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME IN ('additional_services','additional_service_options','service_price_quotes','service_purchases')`,
      { type: require('sequelize').QueryTypes.SELECT },
    );
    const column = (tableName, columnName) => columns.find((row) => row.tableName === tableName && row.columnName === columnName);
    expect(column('additional_services', 'branch_id')).toMatchObject({ columnType: 'char(36)', isNullable: 'NO' });
    expect(column('additional_service_options', 'service_id')).toMatchObject({ columnType: 'char(36)', isNullable: 'NO' });
    expect(column('additional_service_options', 'trainer_id')).toMatchObject({ columnType: 'char(36)', isNullable: 'YES' });
    expect(column('additional_service_options', 'duration_type')).toMatchObject({ columnType: 'varchar(24)', isNullable: 'YES' });
    expect(column('additional_service_options', 'duration_value')).toMatchObject({ columnType: 'int(11)', isNullable: 'YES' });
    expect(column('additional_service_options', 'price')).toMatchObject({ columnType: 'decimal(12,2)', isNullable: 'NO' });
    expect(column('additional_service_options', 'currency')).toMatchObject({ columnType: 'char(3)', isNullable: 'NO' });
    expect(column('additional_service_options', 'session_count')).toMatchObject({ columnType: 'int(11)', isNullable: 'YES' });
    expect(column('additional_service_options', 'effective_from')).toMatchObject({ columnType: 'date', isNullable: 'YES' });
    expect(column('additional_service_options', 'effective_to')).toMatchObject({ columnType: 'date', isNullable: 'YES' });
    expect(column('additional_service_options', 'status')).toMatchObject({ columnType: 'varchar(24)', isNullable: 'NO', columnDefault: 'ACTIVE' });
    expect(column('additional_service_options', 'identity_key')).toMatchObject({ columnType: 'char(64)', isNullable: 'YES' });
    expect(column('service_price_quotes', 'lines').columnType).toBe('json');
    expect(column('service_price_quotes', 'pricing_snapshot').columnType).toBe('json');
    expect(column('service_purchases', 'snapshot').columnType).toBe('json');

    const indexes = await h.tenant1.sequelize.query(
      `SELECT INDEX_NAME AS indexName FROM information_schema.STATISTICS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'additional_service_options'`,
      { type: require('sequelize').QueryTypes.SELECT },
    );
    expect(indexes.map((row) => row.indexName)).toContain('uq_service_option_identity');
    const foreignKeys = await h.tenant1.sequelize.query(
      `SELECT CONSTRAINT_NAME FROM information_schema.KEY_COLUMN_USAGE
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('additional_services','additional_service_options')
         AND REFERENCED_TABLE_NAME IS NOT NULL`,
      { type: require('sequelize').QueryTypes.SELECT },
    );
    expect(foreignKeys).toEqual([]);
  });

  test('adding and duplicating options on an existing service keeps the required service id', async () => {
    const input = common({
      status: 'ACTIVE',
      options: [{ label: `Base option ${uuid()}`, price: 15000, sessionCount: 26 }],
    });
    const created = await catalog.create(h.tenant1, input, actorId);
    await catalog.createOption(h.tenant1.models, created.service.id, {
      label: `Added option A ${uuid()}`, price: 5000, sessionCount: 5,
    }, actorId, branch.id);
    const addedSecondOption = await catalog.createOption(h.tenant1.models, created.service.id, {
      label: `Added option B ${uuid()}`, price: 9000, durationType: 'MONTH', durationValue: 1,
    }, actorId, branch.id);
    const copied = await catalog.duplicateOption(
      h.tenant1.models,
      created.service.id,
      addedSecondOption.option.id,
      { label: `Copied option ${uuid()}` },
      actorId,
      branch.id,
    );
    const rows = await h.tenant1.models.AdditionalServiceOption.findAll({
      where: { serviceId: created.service.id },
      attributes: ['id', 'serviceId', 'status'],
      raw: true,
    });
    expect(rows).toHaveLength(4);
    expect(rows.every((row) => row.serviceId === created.service.id)).toBe(true);
    expect(rows.find((row) => row.id === copied.option.id).status).toBe('DRAFT');
    const listed = await catalog.list(h.tenant1.models, { branchId: branch.id });
    expect(listed.services.find((service) => service.id === created.service.id).pricingOptions).toHaveLength(4);
  });

  test.each([
    ['price', { option: { price: 0 }, field: 'options[0].price' }],
    ['sale date', { option: { effectiveFrom: 'not-a-date' }, field: 'options[0].effectiveFrom' }],
    ['visibility', { service: { visibility: 'MEMBERS_ONLY' }, field: 'visibility' }],
  ])('returns coded field validation for invalid %s', async (_name, { option = {}, service = {}, field }) => {
    const input = common({ ...service, options: [{ label: '26 Sessions', price: 15000, sessionCount: 26, ...option }] });
    await expect(catalog.create(h.tenant1, input, actorId)).rejects.toMatchObject({
      statusCode: 422,
      code: 'validation_failed',
      details: [{ field }],
    });
  });

  test.each([
    ['available now unchecked', 'DRAFT', 'PUBLIC'],
    ['available now checked', 'ACTIVE', 'PUBLIC'],
    ['private visibility', 'DRAFT', 'PRIVATE'],
  ])('creates, edits, lists and sells the %s payload where active', async (_name, status, visibility) => {
    const input = common({ status, visibility, options: [{
      label: `26 Sessions ${uuid()}`, price: 15000.25, sessionCount: 26, durationType: 'MONTH', durationValue: 1,
      effectiveFrom: '2026-01-01', effectiveTo: '2030-01-01',
    }] });
    const created = await catalog.create(h.tenant1, input, actorId);
    const savedOption = created.service.pricingOptions[0];
    expect(savedOption).toMatchObject({ price: '15000.25', sessionCount: 26, durationType: 'MONTH', durationValue: 1 });

    const editedName = `${input.name} edited`;
    const edited = await catalog.update(h.tenant1.models, created.service.id, { name: editedName }, actorId, branch.id);
    expect(edited.service.name).toBe(editedName);

    if (status === 'DRAFT') {
      await catalog.updateOption(h.tenant1.models, created.service.id, savedOption.id, { status: 'ACTIVE' }, actorId, branch.id);
      await catalog.update(h.tenant1.models, created.service.id, { status: 'ACTIVE' }, actorId, branch.id);
    }
    const quote = await catalog.quote(h.tenant1.models, {
      userId: memberId, serviceId: created.service.id, optionId: savedOption.id, branchId: branch.id, allowPrivate: true,
    });
    const sale = await catalog.createPurchase(h.tenant1, {
      serviceId: created.service.id,
      quoteId: quote.quoteId,
      userId: memberId,
      actorUserId: actorId,
      idempotencyKey: `service-create-v44-${uuid()}`,
    });
    expect(sale.purchase).toMatchObject({ serviceId: created.service.id, optionId: savedOption.id, status: 'PENDING' });
  });
});
