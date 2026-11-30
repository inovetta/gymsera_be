/**
 * NEW-324 (found 2026-11-30 while listing host notifications, contract A4 K6): approval notifications passed their
 * ids as `data`, which notifications.service#createNotification does not take, so `approval_request` (to approvers)
 * and `approval_approved` / `approval_rejected` (to the requester) arrived with no metadata and no deep link.
 */
const { setupTestDatabases, teardownTestDatabases, setupPersonas, factories } = require('../harness');
const { stopTestServer } = require('../harness/test-server');
const { personaManager } = require('../harness/personas');
const { Notification } = require('../../src/models/platform');
const approval = require('../../src/services/approval.service');

let h;
beforeAll(async () => {
  h = await setupTestDatabases();
  await setupPersonas(h);
});
afterAll(async () => {
  await stopTestServer();
  await teardownTestDatabases();
});

test('approval_request carries requestId, actionKey, branchId, event and the approvals deep link', async () => {
  const ctx = { tenantDb: h.tenant1, organizationId: personaManager.context.tenant1.id };
  const requester = await factories.createUser({ email: 'n324-req@new324.test', role: 'MEMBER' });
  const request = { id: 'req-324-a', actionKey: 'expense.create', branchId: null, requestedBy: requester.id, summary: 'Paint' };
  await approval.notifyApprovers(ctx, request, { minApproverLevel: 1000 });
  const row = await Notification.findOne({ where: { userId: personaManager.context.tenant1.ownerUserId, type: 'approval_request' }, order: [['createdAt', 'DESC']] });
  expect(row).not.toBeNull();
  expect(row.deepLink).toBe('/host/approvals');
  expect(row.metadataJson).toEqual({ event: 'approval_request', requestId: 'req-324-a', actionKey: 'expense.create', branchId: null });
});

test('the requester hears the outcome with the request id and the reason', async () => {
  const requester = await factories.createUser({ email: 'n324-out@new324.test', role: 'MEMBER' });
  await approval.notifyRequester({}, { id: 'req-324-b', actionKey: 'expense.create', requestedBy: requester.id }, 'rejected', 'Too high');
  const row = await Notification.findOne({ where: { userId: requester.id, type: 'approval_rejected' } });
  expect(row.metadataJson).toEqual({ event: 'approval_rejected', requestId: 'req-324-b', actionKey: 'expense.create', reason: 'Too high' });
});
