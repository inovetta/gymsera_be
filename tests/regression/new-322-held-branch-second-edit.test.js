/**
 * NEW-322 (found while testing NEW-317, 2026-11-30): a held first branch (Add Business, A2 H2) could be edited once.
 * The PATCH stored the server's `areaStatus` inside `firstBranchDraft`, and the next PATCH validated the merged draft
 * with that key: "Unknown firstBranch field: areaStatus" (answered 500 before NEW-317, 422 after). Every later edit
 * of the held branch failed until the business was approved.
 */
const { setupTestDatabases, teardownTestDatabases, setupPersonas, asPersona } = require('../harness');
const { stopTestServer } = require('../harness/test-server');
const { personaManager } = require('../harness/personas');
const { firstBranchInput } = require('../harness/first-branch-input');
const { GymListing, TenantSubscription } = require('../../src/models/platform');

beforeAll(async () => {
  const h = await setupTestDatabases();
  await setupPersonas(h);
  await TenantSubscription.update({ branchCount: 20 }, { where: { organizationId: personaManager.context.tenant1.id } });
});
afterAll(async () => {
  await stopTestServer();
  await teardownTestDatabases();
});

test('the held first branch can be edited again and again', async () => {
  await GymListing.update({ status: 'REJECTED' }, { where: { organizationId: personaManager.context.tenant1.id, status: 'PENDING' } });
  const created = await asPersona('owner').post('/host/businesses').send({ businessName: 'Edit Twice', firstBranch: await firstBranchInput() });
  expect(created.status).toBe(201);
  const id = created.body.data.business.id;

  for (const branchName of ['First Edit', 'Second Edit', 'Third Edit']) {
    const res = await asPersona('owner').patch(`/host/businesses/${id}/first-branch`).send({ branchName });
    expect(res.status).toBe(200);
    expect((await GymListing.findByPk(id)).firstBranchDraft.branchName).toBe(branchName);
  }
  const draft = (await GymListing.findByPk(id)).firstBranchDraft;
  expect(draft.areaStatus).toBeDefined(); // still stored for the approval, just never validated as a FirstBranch key
});
