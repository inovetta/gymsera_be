const { setupTestDatabases, teardownTestDatabases } = require('../harness');
const { setupPersonas, asPersona } = require('../harness/personas');
const { createBranch, createUser } = require('../harness/factories');
const { stopTestServer } = require('../harness/test-server');
const deviceService = require('../../src/services/device.service');

describe('legacy device route permissions', () => {
  let db;
  let branchA;
  let branchB;
  let orgId;
  let deviceB;
  let deviceMemberId;

  beforeAll(async () => {
    db = await setupTestDatabases();
    const personas = await setupPersonas(db);
    branchA = await db.tenant1.models.Branch.findOne();
    orgId = personas.owner.organizationId;
    branchB = await createBranch(db.tenant1, branchA.businessId, { name: 'Device branch B' });
    ({ device: deviceB } = await deviceService.createDevice({
      organizationId: orgId,
      branchId: branchB.id,
      serialNumber: `RBAC${Date.now()}`,
      name: 'Branch B device',
    }));
    const deviceUser = await createUser({ email: 'rbac-device-user@test.invalid', fullName: 'Device mapping user' });
    ({ member: { id: deviceMemberId } } = await deviceService.addDeviceMember(deviceB.id, orgId, { userId: deviceUser.id, zkPin: 88320 }));
  });

  afterAll(async () => {
    await stopTestServer();
    await teardownTestDatabases();
  });

  test('Front Desk cannot create a device without devices.manage', async () => {
    const response = await asPersona('frontDesk').post('/devices', {
      branchId: branchA.id,
      serialNumber: `DENY${Date.now()}`,
      name: 'Forbidden device',
    });
    expect(response.status).toBe(403);
  });

  test('Branch Manager can create a device at the assigned branch', async () => {
    const response = await asPersona('manager').post('/devices', {
      branchId: branchA.id,
      serialNumber: `ALLOW${Date.now()}`,
      name: 'Allowed device',
    });
    expect(response.status).toBe(201);
    expect(response.body.data.device.branchId).toBe(branchA.id);
  });

  test('Branch Manager list excludes devices at another branch', async () => {
    const response = await asPersona('manager').get('/devices');
    expect(response.status).toBe(200);
    expect(response.body.data.devices.map((row) => row.id)).not.toContain(deviceB.id);
  });

  test('Front Desk can view only devices at its assigned branch', async () => {
    const response = await asPersona('frontDesk').get('/devices');
    expect(response.status).toBe(200);
    expect(response.body.data.devices.map((row) => row.id)).not.toContain(deviceB.id);
  });

  test('Branch Manager cannot change a device stored at another branch', async () => {
    const response = await asPersona('manager').put(`/devices/${deviceB.id}`, { name: 'Cross-branch edit' });
    expect(response.status).toBe(404);
    expect((await deviceB.reload()).name).toBe('Branch B device');
  });

  test('Branch Manager cannot read device PIN mappings from another branch', async () => {
    const response = await asPersona('manager').get(`/devices/${deviceB.id}/members`);
    expect(response.status).toBe(404);
  });

  test('Branch Manager cannot push or remove a member on another branch device', async () => {
    const user = await createUser({ email: 'rbac-device-new@test.invalid', fullName: 'New device user' });
    const add = await asPersona('manager').post(`/devices/${deviceB.id}/members`, { userId: user.id, zkPin: 88321 });
    expect(add.status).toBe(404);
    const remove = await asPersona('manager').delete(`/devices/${deviceB.id}/members/${deviceMemberId}`);
    expect(remove.status).toBe(404);
  });
});
