const mockUser = { sequelize: { transaction: async (callback) => callback({ LOCK: { UPDATE: 'UPDATE' } }) }, findByPk: jest.fn(), findAll: jest.fn() };
const mockUserGymMembership = { findAll: jest.fn(), findOne: jest.fn() };
const mockTenant = { findByPk: jest.fn(), findOne: jest.fn(), findAll: jest.fn() };
const mockUserGenderChange = { create: jest.fn() };
const mockUserGenderSync = { upsert: jest.fn(), findOne: jest.fn(), create: jest.fn(), findByPk: jest.fn(), update: jest.fn(), findAll: jest.fn() };
const mockTenantDbManager = { getConnection: jest.fn() };

jest.mock('../../src/models/platform', () => ({
  User: mockUser,
  UserGymMembership: mockUserGymMembership,
  Tenant: mockTenant,
  UserGenderChange: mockUserGenderChange,
  UserGenderSync: mockUserGenderSync,
}));
jest.mock('../../src/database/TenantDbManager', () => mockTenantDbManager);

const { setAccountGender, snapshotTenantGender, processUserGenderSync, drainUserGenderSync } = require('../../src/services/user-gender.service');
const { resolveEffectiveGender, isAccountGenderAuthoritative } = require('../../src/services/effective-gender.service');
const audience = require('../../src/services/membership-audience.service');
const meService = require('../../src/services/me.service');
const maintenance = require('../../src/services/user-gender-maintenance.service');

describe('account-level gender core', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockUser.sequelize.transaction = async (callback) => callback({ LOCK: { UPDATE: 'UPDATE' } });
    mockUserGymMembership.findAll.mockResolvedValue([]);
    mockUserGymMembership.findOne.mockResolvedValue(null);
    mockUserGenderSync.findAll.mockResolvedValue([]);
    mockUser.findAll.mockResolvedValue([]);
    mockTenant.findAll.mockResolvedValue([]);
    mockUserGenderSync.findOne.mockResolvedValue(null);
    mockUserGenderSync.create.mockResolvedValue({});
    mockUserGenderSync.update.mockResolvedValue([1]);
    mockUserGenderSync.findByPk.mockResolvedValue(null);
  });
  afterEach(async () => { await drainUserGenderSync(); });

  test('linked accounts govern eligibility even when account gender is empty', async () => {
    mockUser.findByPk.mockResolvedValue({ id: 'member-1', gender: null, contactless: false, claimedAt: null, status: 'ACTIVE' });
    const MemberProfile = { findOne: jest.fn().mockResolvedValue({ gender: 'FEMALE' }) };
    await expect(resolveEffectiveGender({ MemberProfile }, 'member-1')).resolves.toBeNull();
    expect(isAccountGenderAuthoritative({ gender: null, contactless: false, status: 'ACTIVE' })).toBe(true);
    expect(MemberProfile.findOne).not.toHaveBeenCalled();
  });

  test('contactless account is tenant-managed before claim and account-managed after claim', async () => {
    mockUser.findByPk
      .mockResolvedValueOnce({ id: 'member-2', gender: null, contactless: true, claimedAt: null, status: 'ACTIVE' })
      .mockResolvedValueOnce({ id: 'member-2', gender: null, contactless: false, claimedAt: new Date(), status: 'ACTIVE' });
    const MemberProfile = { findOne: jest.fn().mockResolvedValue({ gender: 'MALE' }) };
    await expect(resolveEffectiveGender({ MemberProfile }, 'member-2')).resolves.toBe('MALE');
    await expect(resolveEffectiveGender({ MemberProfile }, 'member-2')).resolves.toBeNull();
    expect(isAccountGenderAuthoritative({ contactless: true, claimedAt: null, status: 'ACTIVE' })).toBe(false);
    expect(isAccountGenderAuthoritative({ contactless: false, claimedAt: new Date(), status: 'ACTIVE' })).toBe(true);
  });

  test('deleted or anonymized accounts do not own gender; staff follows resolver authority', async () => {
    mockUser.findByPk
      .mockResolvedValueOnce({ id: 'deleted-1', gender: null, contactless: false, status: 'DELETED', deletedAt: new Date() })
      .mockResolvedValueOnce({ id: 'staff-1', gender: 'MALE', role: 'GYM_HOST', contactless: false, status: 'ACTIVE' });
    const MemberProfile = { findOne: jest.fn().mockResolvedValue({ gender: 'FEMALE' }) };
    await expect(resolveEffectiveGender({ MemberProfile }, 'deleted-1')).resolves.toBe('FEMALE');
    expect(isAccountGenderAuthoritative({ status: 'DELETED', deletedAt: new Date(), contactless: false })).toBe(false);
    await expect(resolveEffectiveGender({ MemberProfile }, 'staff-1')).resolves.toBe('MALE');
    expect(isAccountGenderAuthoritative({ role: 'GYM_HOST', status: 'ACTIVE', contactless: false, gender: 'MALE' })).toBe(true);
  });

  test('the same account gender governs a linked member in two gyms', async () => {
    mockUser.findByPk.mockResolvedValue({ id: 'member-3', gender: 'FEMALE', contactless: false, status: 'ACTIVE' });
    const tenantA = { MemberProfile: { findOne: jest.fn().mockResolvedValue({ gender: 'MALE' }) } };
    const tenantB = { MemberProfile: { findOne: jest.fn().mockResolvedValue({ gender: 'OTHER' }) } };
    await expect(resolveEffectiveGender(tenantA, 'member-3')).resolves.toBe('FEMALE');
    await expect(resolveEffectiveGender(tenantB, 'member-3')).resolves.toBe('FEMALE');
    expect(isAccountGenderAuthoritative({ gender: 'FEMALE', contactless: false, status: 'ACTIVE' })).toBe(true);
  });

  test('profile gender change writes account, log and one outbox row per linked tenant in the platform transaction', async () => {
    const update = jest.fn().mockResolvedValue(undefined);
    mockUser.findByPk.mockResolvedValue({ gender: 'FEMALE', update });
    mockUserGymMembership.findAll.mockResolvedValue([{ organizationId: 'tenant-a' }, { organizationId: 'tenant-b' }]);
    await expect(setAccountGender('traveller-1', 'MALE', { source: 'PROFILE' })).resolves.toBe(true);
    expect(update).toHaveBeenCalledWith({ gender: 'MALE' }, expect.objectContaining({ transaction: expect.any(Object) }));
    expect(mockUserGenderChange.create).toHaveBeenCalledWith(expect.objectContaining({ userId: 'traveller-1', oldGender: 'FEMALE', newGender: 'MALE', source: 'PROFILE' }), expect.any(Object));
    expect(mockUserGenderSync.create).toHaveBeenCalledTimes(2);
    expect(mockUserGenderSync.create).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'tenant-a', targetGender: 'MALE', status: 'PENDING', version: 1 }), expect.any(Object));
  });

  test('a no-op profile write creates no change log or outbox rows', async () => {
    mockUser.findByPk.mockResolvedValue({ gender: 'MALE', update: jest.fn() });
    await expect(setAccountGender('traveller-1', 'MALE')).resolves.toBe(false);
    expect(mockUserGenderChange.create).not.toHaveBeenCalled();
    expect(mockUserGenderSync.create).not.toHaveBeenCalled();
  });

  test('each later account change increments the existing tenant outbox version', async () => {
    const syncUpdate = jest.fn().mockResolvedValue(undefined);
    mockUser.findByPk.mockResolvedValue({ gender: 'FEMALE', update: jest.fn() });
    mockUserGymMembership.findAll.mockResolvedValue([{ organizationId: 'tenant-a' }]);
    mockUserGenderSync.findOne.mockResolvedValue({ version: 8, update: syncUpdate });
    await expect(setAccountGender('traveller-1', 'MALE')).resolves.toBe(true);
    expect(syncUpdate).toHaveBeenCalledWith(expect.objectContaining({
      targetGender: 'MALE', version: 9, status: 'PENDING', leaseUntil: null, leaseToken: null,
    }), expect.any(Object));
    expect(mockUserGenderSync.create).not.toHaveBeenCalled();
  });

  test('GET and PATCH /me/profile preserve profile.gender while returning account gender with no tenant profile', async () => {
    const update = jest.fn().mockResolvedValue(undefined);
    mockUser.findByPk.mockResolvedValue({ id: 'traveller-1', gender: 'MALE', fullName: 'A Traveller', email: 'person@example.test', phone: null, role: 'MEMBER', isVerified: true, status: 'ACTIVE', contactless: false, loginDisabled: false, googleId: null, appleId: null, profileImageUrl: null, createdAt: new Date('2026-01-01T00:00:00Z'), lastLoginAt: null, update });
    mockUserGymMembership.findOne.mockResolvedValue(null);
    const before = await meService.getMyProfile('traveller-1');
    expect(before.profile).toEqual({ dateOfBirth: null, gender: 'MALE', heightCm: null, weightKg: null, fitnessGoal: null, medicalNotes: null, emergencyContactName: null, emergencyContactPhone: null });
    await meService.updateMyProfile('traveller-1', { gender: 'FEMALE' });
    expect(mockUserGenderChange.create).toHaveBeenCalledWith(expect.objectContaining({ oldGender: 'MALE', newGender: 'FEMALE', source: 'PROFILE' }), expect.any(Object));
  });

  test('generic User JSON serialization omits account gender', () => {
    const { Sequelize } = require('sequelize');
    const createUserModel = require('../../src/models/platform/User.model');
    const sequelize = new Sequelize('mysql://user:pass@localhost/test', { logging: false });
    const UserModel = createUserModel(sequelize);
    const row = UserModel.build({ id: 'u1', fullName: 'Test User', gender: 'FEMALE' });
    expect(row.gender).toBe('FEMALE');
    expect(row.toJSON()).not.toHaveProperty('gender');
  });

  test('outbox sync replaces only linked tenant profile gender and records its previous value', async () => {
    const profileUpdate = jest.fn().mockResolvedValue(undefined);
    const subscriptionUpdate = jest.fn();
    const staffSubscription = { gymGender: 'FEMALE', update: subscriptionUpdate };
    const profile = { gender: 'FEMALE', update: profileUpdate };
    const outbox = { id: 'sync-1', userId: 'traveller-1', organizationId: 'tenant-a', version: 1, previousTenantGender: null, attempts: 0, status: 'PENDING' };
    mockUserGenderSync.findAll.mockResolvedValue([outbox]);
    mockUserGenderSync.findByPk.mockResolvedValue(outbox);
    mockUserGenderSync.update.mockImplementation(async (values, options) => {
      Object.assign(outbox, values);
      return [1];
    });
    mockUser.findByPk.mockResolvedValue({ gender: 'MALE', contactless: false, claimedAt: null });
    mockUserGymMembership.findOne.mockResolvedValue({ id: 'link-1' });
    mockTenant.findByPk.mockResolvedValue({ id: 'tenant-a', status: 'ACTIVE', connectionStringEncrypted: 'encrypted-placeholder' });
    mockTenantDbManager.getConnection.mockResolvedValue({
      sequelize: { transaction: async (callback) => callback({ LOCK: { UPDATE: 'UPDATE' } }) },
      models: { MemberProfile: { findOne: jest.fn().mockResolvedValue(profile) }, MemberSubscription: { findOne: jest.fn().mockResolvedValue(staffSubscription) } },
    });
    const result = await processUserGenderSync();
    expect(result).toEqual({ attempted: 1, done: 1, pending: 0 });
    expect(profileUpdate).toHaveBeenCalledWith({ gender: 'MALE' }, expect.any(Object));
    expect(mockUserGenderSync.update).toHaveBeenLastCalledWith(expect.objectContaining({ previousTenantGender: 'FEMALE', status: 'DONE' }), expect.any(Object));
    expect(staffSubscription.gymGender).toBe('FEMALE');
    expect(subscriptionUpdate).not.toHaveBeenCalled();
  });

  test('an unlinked or unclaimed staff-created member is not touched', async () => {
    const row = { id: 'sync-2', userId: 'walk-in-1', organizationId: 'tenant-a', version: 1, attempts: 0, status: 'PENDING' };
    mockUserGenderSync.findAll.mockResolvedValue([row]);
    mockUserGenderSync.findByPk.mockResolvedValue(row);
    mockUserGenderSync.update.mockImplementation(async (values) => { Object.assign(row, values); return [1]; });
    mockUser.findByPk.mockResolvedValue({ gender: 'MALE', contactless: true, claimedAt: null });
    mockUserGymMembership.findOne.mockResolvedValue({ id: 'link-1' });
    await processUserGenderSync();
    expect(mockTenantDbManager.getConnection).not.toHaveBeenCalled();
    expect(mockUserGenderSync.update).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'DONE' }), expect.any(Object));
  });

  test('a tenant without a UserGymMembership is never opened or updated by sync', async () => {
    const row = { id: 'sync-3', userId: 'u1', organizationId: 'tenant-a', version: 1, attempts: 0, status: 'PENDING' };
    mockUserGenderSync.findAll.mockResolvedValue([row]);
    mockUserGenderSync.findByPk.mockResolvedValue(row);
    mockUserGenderSync.update.mockImplementation(async (values) => { Object.assign(row, values); return [1]; });
    mockUser.findByPk.mockResolvedValue({ id: 'u1', gender: 'FEMALE', contactless: false, claimedAt: null });
    mockUserGymMembership.findOne.mockResolvedValue(null);
    await processUserGenderSync();
    expect(mockTenantDbManager.getConnection).not.toHaveBeenCalled();
    expect(mockUserGenderSync.update).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'DONE' }), expect.any(Object));
  });

  test('failed tenant is marked retryable and a later worker succeeds without blocking another tenant', async () => {
    const broken = { id: 'sync-broken', userId: 'u1', organizationId: 'tenant-down', version: 1, attempts: 0, status: 'PENDING' };
    const good = { id: 'sync-good', userId: 'u2', organizationId: 'tenant-ok', version: 1, attempts: 0, status: 'PENDING' };
    const rows = new Map([[broken.id, broken], [good.id, good]]);
    mockUserGenderSync.findAll.mockResolvedValue([broken, good]);
    mockUserGenderSync.findByPk.mockImplementation(async (id) => rows.get(id));
    mockUserGenderSync.update.mockImplementation(async (values, options) => { const row = rows.get(options.where.id); Object.assign(row, values); return [1]; });
    mockUser.findByPk.mockImplementation(async (id) => ({ id, gender: 'MALE', contactless: false, claimedAt: null }));
    mockUserGymMembership.findOne.mockResolvedValue({ id: 'membership' });
    mockTenant.findByPk.mockImplementation(async (id) => id === 'tenant-down' ? null : ({ id, status: 'ACTIVE', connectionStringEncrypted: 'encrypted-placeholder' }));
    mockTenantDbManager.getConnection.mockResolvedValue({
      sequelize: { transaction: async (callback) => callback({ LOCK: { UPDATE: 'UPDATE' } }) },
      models: { MemberProfile: { findOne: jest.fn().mockResolvedValue({ gender: 'MALE' }) } },
    });
    const result = await processUserGenderSync();
    expect(result).toEqual({ attempted: 2, done: 1, pending: 1 });
    expect(broken.status).toBe('FAILED');
    expect(broken.lastError).toBe('TENANT_UNAVAILABLE');
    expect(good.status).toBe('DONE');
    mockTenant.findByPk.mockResolvedValue({ id: 'tenant-down', status: 'ACTIVE', connectionStringEncrypted: 'encrypted-placeholder' });
    await expect(processUserGenderSync()).resolves.toEqual({ attempted: 2, done: 1, pending: 0 });
    expect(broken.status).toBe('DONE');
  });

  test('a profile PATCH between account read and completion loops to the newer outbox version', async () => {
    const row = { id: 'sync-race', userId: 'u-race', organizationId: 'tenant-a', version: 1, targetGender: 'MALE', status: 'PENDING', attempts: 0, leaseUntil: null, leaseToken: null };
    const profile = { gender: 'FEMALE', update: jest.fn(async ({ gender }) => { profile.gender = gender; }) };
    mockUserGenderSync.findAll.mockResolvedValue([row]);
    mockUserGenderSync.findByPk.mockResolvedValue(row);
    mockUserGenderSync.update.mockImplementation(async (values, options) => {
      if (options.where.version != null && Number(options.where.version) !== Number(row.version)) return [0];
      if (values.status === 'PROCESSING' && row.status === 'PROCESSING' && new Date(row.leaseUntil) > new Date()) return [0];
      if (options.where.status === 'PROCESSING' && (row.status !== 'PROCESSING' || row.leaseToken !== options.where.leaseToken)) return [0];
      Object.assign(row, values);
      return [1];
    });
    let accountReads = 0;
    mockUser.findByPk.mockImplementation(async () => {
      accountReads += 1;
      if (accountReads === 1) {
        // Emulate a committed PATCH while the worker is doing tenant I/O.
        row.version = 2; row.targetGender = 'FEMALE'; row.status = 'PENDING'; row.leaseUntil = null; row.leaseToken = null;
        return { id: 'u-race', gender: 'MALE', contactless: false, claimedAt: null };
      }
      return { id: 'u-race', gender: 'FEMALE', contactless: false, claimedAt: null };
    });
    mockUserGymMembership.findOne.mockResolvedValue({ id: 'link-race' });
    mockTenant.findByPk.mockResolvedValue({ id: 'tenant-a', status: 'ACTIVE', connectionStringEncrypted: 'encrypted-placeholder' });
    mockTenantDbManager.getConnection.mockResolvedValue({
      sequelize: { transaction: async (callback) => callback({ LOCK: { UPDATE: 'UPDATE' } }) },
      models: { MemberProfile: { findOne: jest.fn().mockResolvedValue(profile) } },
    });

    await expect(processUserGenderSync()).resolves.toEqual({ attempted: 1, done: 1, pending: 0 });
    expect(accountReads).toBe(3);
    expect(profile.gender).toBe('FEMALE');
    expect(row).toMatchObject({ version: 3, targetGender: 'FEMALE', status: 'DONE', leaseToken: null });
  });

  test('an expired worker resuming after a newer worker completed requeues and repairs the current gender', async () => {
    const row = { id: 'sync-expired-takeover', userId: 'u-takeover', organizationId: 'tenant-a', version: 1, targetGender: 'MALE', status: 'PENDING', attempts: 0, leaseUntil: null, leaseToken: null };
    const profile = { gender: 'MALE', update: jest.fn(async ({ gender }) => { profile.gender = gender; }) };
    const tx = { LOCK: { UPDATE: 'UPDATE' } };
    let allowFirstWorkerToResume;
    let firstWorkerClaimed;
    const pauseFirstWorker = new Promise((resolve) => { allowFirstWorkerToResume = resolve; });
    const firstWorkerPaused = new Promise((resolve) => { firstWorkerClaimed = resolve; });
    let platformTransactions = 0;
    mockUser.sequelize.transaction = jest.fn(async (callback) => {
      platformTransactions += 1;
      if (platformTransactions === 1) { firstWorkerClaimed(); await pauseFirstWorker; }
      return callback(tx);
    });
    mockUserGenderSync.findAll.mockResolvedValue([row]);
    mockUserGenderSync.findByPk.mockResolvedValue(row);
    mockUserGenderSync.update.mockImplementation(async (values, options) => {
      if (options.where.version != null && Number(options.where.version) !== Number(row.version)) return [0];
      if (values.status === 'PROCESSING') {
        if (row.status === 'PROCESSING' && row.leaseUntil && new Date(row.leaseUntil) > new Date()) return [0];
        Object.assign(row, values); return [1];
      }
      if (options.where.status === 'PROCESSING' && (row.status !== 'PROCESSING' || row.leaseToken !== options.where.leaseToken)) return [0];
      Object.assign(row, values); return [1];
    });
    mockUser.findByPk.mockResolvedValue({ id: 'u-takeover', gender: 'FEMALE', contactless: false, claimedAt: null });
    mockUserGymMembership.findOne.mockResolvedValue({ id: 'link-takeover' });
    mockTenant.findByPk.mockResolvedValue({ id: 'tenant-a', status: 'ACTIVE', connectionStringEncrypted: 'encrypted-placeholder' });
    mockTenantDbManager.getConnection.mockResolvedValue({
      sequelize: { transaction: async (callback) => callback({ LOCK: { UPDATE: 'UPDATE' } }) },
      models: { MemberProfile: { findOne: jest.fn().mockResolvedValue(profile) } },
    });

    const staleWorker = processUserGenderSync();
    await firstWorkerPaused;
    // The lease expires and a profile update enqueues v2. Worker B claims and
    // completes v2 before worker A has reached its guarded tenant write.
    row.version = 2; row.targetGender = 'FEMALE'; row.status = 'PENDING'; row.leaseUntil = null; row.leaseToken = null;
    await expect(processUserGenderSync()).resolves.toEqual({ attempted: 1, done: 1, pending: 0 });
    expect(profile.gender).toBe('FEMALE');
    allowFirstWorkerToResume();
    await expect(staleWorker).resolves.toEqual({ attempted: 1, done: 1, pending: 0 });
    expect(profile.gender).toBe('FEMALE');
    expect(row).toMatchObject({ status: 'DONE', targetGender: 'FEMALE', version: 3, leaseToken: null });
  });

  test('two workers cannot claim the same unexpired row at once', async () => {
    const row = { id: 'sync-workers', userId: 'u-workers', organizationId: 'tenant-a', version: 1, status: 'PENDING', attempts: 0, leaseUntil: null, leaseToken: null };
    const profile = { gender: 'MALE', update: jest.fn() };
    mockUserGenderSync.findAll.mockResolvedValue([row]);
    mockUserGenderSync.findByPk.mockResolvedValue(row);
    mockUserGenderSync.update.mockImplementation(async (values, options) => {
      if (Number(options.where.version) !== Number(row.version)) return [0];
      if (values.status === 'PROCESSING') {
        if (row.status === 'PROCESSING' && new Date(row.leaseUntil) > new Date()) return [0];
        Object.assign(row, values); return [1];
      }
      if (options.where.status === 'PROCESSING' && (row.status !== 'PROCESSING' || row.leaseToken !== options.where.leaseToken)) return [0];
      Object.assign(row, values); return [1];
    });
    mockUser.findByPk.mockResolvedValue({ id: 'u-workers', gender: 'MALE', contactless: false, claimedAt: null });
    mockUserGymMembership.findOne.mockResolvedValue({ id: 'link-workers' });
    mockTenant.findByPk.mockResolvedValue({ id: 'tenant-a', status: 'ACTIVE', connectionStringEncrypted: 'encrypted-placeholder' });
    mockTenantDbManager.getConnection.mockResolvedValue({
      sequelize: { transaction: async (callback) => callback({ LOCK: { UPDATE: 'UPDATE' } }) },
      models: { MemberProfile: { findOne: jest.fn().mockResolvedValue(profile) } },
    });

    const results = await Promise.all([processUserGenderSync(), processUserGenderSync()]);
    expect(results.reduce((sum, result) => sum + result.done, 0)).toBe(1);
    expect(mockTenantDbManager.getConnection).toHaveBeenCalledTimes(1);
    expect(row.status).toBe('DONE');
  });

  test('an expired PROCESSING lease can be claimed and completed', async () => {
    const row = { id: 'sync-expired', userId: 'u-expired', organizationId: 'tenant-a', version: 1, status: 'PROCESSING', attempts: 1, leaseUntil: new Date(Date.now() - 5000), leaseToken: 'old-lease' };
    mockUserGenderSync.findAll.mockResolvedValue([row]);
    mockUserGenderSync.findByPk.mockResolvedValue(row);
    mockUserGenderSync.update.mockImplementation(async (values) => { Object.assign(row, values); return [1]; });
    mockUser.findByPk.mockResolvedValue({ id: 'u-expired', gender: 'OTHER', contactless: false, claimedAt: null });
    mockUserGymMembership.findOne.mockResolvedValue(null);
    await expect(processUserGenderSync()).resolves.toEqual({ attempted: 1, done: 1, pending: 0 });
    expect(row).toMatchObject({ status: 'DONE', targetGender: 'OTHER', leaseToken: null });
    expect(row.attempts).toBe(2);
  });

  test('drift check can requeue a DONE mirror mismatch for repair', async () => {
    const sync = { version: 4, update: jest.fn().mockResolvedValue(undefined) };
    mockUserGymMembership.findAll.mockResolvedValue([{ userId: 'u-drift', organizationId: 'tenant-drift' }]);
    mockUser.findAll.mockResolvedValue([{ id: 'u-drift', gender: 'FEMALE', contactless: false, claimedAt: null }]);
    mockUser.findByPk.mockResolvedValue({ id: 'u-drift', gender: 'FEMALE' });
    mockTenant.findAll.mockResolvedValue([{ id: 'tenant-drift', status: 'ACTIVE', connectionStringEncrypted: 'encrypted-placeholder' }]);
    mockUserGenderSync.findOne.mockResolvedValue(sync);
    mockTenantDbManager.getConnection.mockResolvedValue({ models: { MemberProfile: { findAll: jest.fn().mockResolvedValue([{ userId: 'u-drift', gender: 'MALE' }]) } } });
    await expect(maintenance.checkGenderDrift({ repair: true })).resolves.toMatchObject({ accountsChecked: 1, outOfSync: 1, requeued: 1 });
    expect(sync.update).toHaveBeenCalledWith(expect.objectContaining({
      targetGender: 'FEMALE', version: 5, status: 'PENDING', leaseToken: null,
    }), expect.objectContaining({ transaction: expect.any(Object) }));
  });

  test('membership snapshot fills only an empty profile and never changes the staff gymGender field', async () => {
    const profileUpdate = jest.fn().mockResolvedValue(undefined);
    const subscriptionUpdate = jest.fn();
    const staffSubscription = { gymGender: 'MALE', update: subscriptionUpdate };
    mockUser.findByPk.mockResolvedValue({ gender: 'FEMALE', contactless: false, claimedAt: null });
    const tenantDb = { models: { MemberProfile: { findOne: jest.fn().mockResolvedValue({ gender: null, update: profileUpdate }) }, MemberSubscription: { findOne: jest.fn().mockResolvedValue(staffSubscription) } } };
    await expect(snapshotTenantGender(tenantDb, 'u1', { LOCK: { UPDATE: 'UPDATE' } })).resolves.toBe(true);
    expect(profileUpdate).toHaveBeenCalledWith({ gender: 'FEMALE' }, expect.any(Object));
    expect(profileUpdate.mock.calls[0][0]).not.toHaveProperty('gymGender');
    expect(staffSubscription.gymGender).toBe('MALE');
    expect(subscriptionUpdate).not.toHaveBeenCalled();
    tenantDb.models.MemberProfile.findOne.mockResolvedValue({ gender: 'MALE', update: profileUpdate });
    await expect(snapshotTenantGender(tenantDb, 'u1')).resolves.toBe(false);
    expect(profileUpdate).toHaveBeenCalledTimes(1);
  });

  test('audience enforcement uses each linked account gender; OTHER is present but mismatches restricted plans', async () => {
    const profileFind = jest.fn().mockResolvedValue({ gender: 'MALE' });
    const tenantModels = { MemberProfile: { findOne: profileFind } };
    mockUser.findByPk.mockImplementation(async (id) => ({ id, gender: id === 'u1' ? 'MALE' : 'FEMALE', contactless: false, claimedAt: null }));
    await expect(audience.assertAudience(tenantModels, { id: 'p1', audience: 'MEN' }, 'u1')).resolves.toBe(true);
    await expect(audience.assertAudience(tenantModels, { id: 'p2', audience: 'MEN' }, 'u2')).rejects.toMatchObject({ code: 'plan_audience_mismatch', statusCode: 409 });
    mockUser.findByPk.mockResolvedValue({ id: 'u3', gender: 'OTHER', contactless: false, claimedAt: null });
    await expect(audience.assertAudience(tenantModels, { id: 'p3', audience: 'WOMEN' }, 'u3')).rejects.toMatchObject({ code: 'plan_audience_mismatch', statusCode: 409 });
    expect(profileFind).not.toHaveBeenCalled();
  });

  test('missing account gender keeps the existing 409 code and message; unclaimed members use their tenant gender', async () => {
    mockUser.findByPk.mockResolvedValue({ id: 'u1', gender: null, contactless: false, claimedAt: null });
    await expect(audience.assertAudience({ MemberProfile: { findOne: jest.fn() } }, { audience: 'MEN' }, 'u1')).rejects.toMatchObject({ code: 'profile_gender_required', statusCode: 409, message: 'Complete the member profile gender before purchasing this plan.' });
    mockUser.findByPk.mockResolvedValue({ id: 'u2', gender: null, contactless: true, claimedAt: null });
    const tenantModels = { MemberProfile: { findOne: jest.fn().mockResolvedValue({ gender: 'MALE' }) } };
    await expect(audience.assertAudience(tenantModels, { audience: 'MEN' }, 'u2')).resolves.toBe(true);
  });

  test('backfill sets unanimous values, leaves conflicts and no-data empty, and never replaces existing gender', async () => {
    mockUser.findAll.mockResolvedValue([
      { id: 'agree', gender: null, contactless: false, status: 'ACTIVE' },
      { id: 'conflict', gender: null, contactless: false, status: 'ACTIVE' },
      { id: 'empty', gender: null, contactless: false, status: 'ACTIVE' },
      { id: 'existing', gender: 'OTHER', contactless: false, status: 'ACTIVE' },
      { id: 'walk-in', gender: null, contactless: true, claimedAt: null, status: 'ACTIVE' },
    ]);
    mockTenant.findAll.mockResolvedValue([{ id: 'a', connectionStringEncrypted: 'encrypted-a' }, { id: 'b', connectionStringEncrypted: 'encrypted-b' }]);
    mockTenantDbManager.getConnection.mockImplementation(async (id) => ({ models: { MemberProfile: { findAll: jest.fn().mockResolvedValue(id === 'a'
      ? [{ userId: 'agree', gender: 'MALE' }, { userId: 'conflict', gender: 'MALE' }]
      : [{ userId: 'agree', gender: 'MALE' }, { userId: 'conflict', gender: 'FEMALE' }]) } } }));
    await expect(maintenance.runGenderBackfill()).resolves.toEqual({ usersScanned: 4, set: 1, conflict: 1, noData: 1, alreadySet: 1 });
    const update = jest.fn().mockResolvedValue(undefined);
    mockUser.findByPk.mockResolvedValue({ gender: null, update });
    await expect(maintenance.runGenderBackfill({ apply: true })).resolves.toEqual({ usersScanned: 4, set: 1, conflict: 1, noData: 1, alreadySet: 1 });
    expect(update).toHaveBeenCalledWith({ gender: 'MALE' }, expect.any(Object));
    expect(mockUserGenderChange.create).toHaveBeenCalledWith(expect.objectContaining({ userId: 'agree', oldGender: null, newGender: 'MALE', source: 'BACKFILL' }), expect.any(Object));
  });

  test('backfill fails closed on an unreadable provisioned tenant before writing', async () => {
    mockUser.findAll.mockResolvedValue([{ id: 'u1', gender: null, contactless: false, status: 'ACTIVE' }]);
    mockTenant.findAll.mockResolvedValue([{ id: 'down', connectionStringEncrypted: 'encrypted-placeholder' }]);
    mockTenantDbManager.getConnection.mockRejectedValue(new Error('unavailable'));
    await expect(maintenance.runGenderBackfill({ apply: true })).rejects.toThrow('No changes were applied');
    expect(mockUserGenderChange.create).not.toHaveBeenCalled();
  });
});
