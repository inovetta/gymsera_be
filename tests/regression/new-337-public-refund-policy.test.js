/**
 * NEW-337 (owner 2026-12-02): travellers see a branch's refund policy before they buy or cancel:
 * `refundPolicy { refundsAllowed, refundWindowDays }` on GET /discovery/branches/:branchId (`branch`) and on each
 * branch of GET /discovery/businesses/:businessId. Read-only; the list cards do not carry it.
 *
 * Before: no public response carried the policy.
 */
const request = require('supertest');
const { setupTestDatabases, teardownTestDatabases, setupPersonas, factories } = require('../harness');
const { personaManager } = require('../harness/personas');
const { startTestServer, stopTestServer } = require('../harness/test-server');
const spec = require('../../src/config/swagger.config');

let app; let ctx; let branch;

beforeAll(async () => {
  const h = await setupTestDatabases();
  await setupPersonas(h);
  ctx = personaManager.context;
  app = await startTestServer();
  branch = await ctx.tenant1Db.models.Branch.findByPk(ctx.branch1.id);
  await factories.makeBranchLive(ctx.tenant1Db, branch);
});
afterAll(async () => {
  await stopTestServer();
  await teardownTestDatabases();
});

const get = (path) => request(app).get(`/api/v1/discovery/${path}`);

test.each([
  [false, null],
  [true, 14],
  [true, null],
])('branch and business detail answer the branch policy (allowed %s, window %s), read live', async (refundsAllowed, refundWindowDays) => {
  await branch.update({ refundsAllowed, refundWindowDays });
  const expected = { refundsAllowed, refundWindowDays };

  const detail = await get(`branches/${branch.id}`);
  expect(detail.status).toBe(200);
  expect(detail.body.data.branch.refundPolicy).toEqual(expected);

  const business = await get(`businesses/${branch.businessId}`);
  expect(business.status).toBe(200);
  const own = business.body.data.business.branches.find((b) => b.id === branch.id);
  expect(own.refundPolicy).toEqual(expected);
  // The policy is sent in one place only.
  for (const b of [detail.body.data.branch, own]) {
    expect(b).not.toHaveProperty('refundsAllowed');
    expect(b).not.toHaveProperty('refundWindowDays');
  }
});

test('list cards do not carry it', async () => {
  await get(`branches/${branch.id}`);
  const list = await get('branches');
  expect(list.status).toBe(200);
  expect(list.body.data.branches.length).toBeGreaterThan(0);
  for (const card of list.body.data.branches) expect(card).not.toHaveProperty('refundPolicy');
});

test('swagger documents refundPolicy on both detail routes', () => {
  for (const path of ['/discovery/branches/{branchId}', '/discovery/businesses/{businessId}']) {
    expect(JSON.stringify(spec.paths[path].get.responses['200'])).toContain('refundPolicy');
  }
});
