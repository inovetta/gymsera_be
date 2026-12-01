/**
 * NEW-320 (owner 2026-11-30): when a host submits an application or uploads a document, the CMS review queue and
 * organization page must hear it live. Before: no admin room existed; the only realtime signal was the per-admin
 * `new_notification` written on finalize (tenant.service.js), and a document upload or Add Business sent nothing.
 *
 * Now: platform administrators (role checked in the database at connect) join `platform_admins`, and the server
 * emits `review_queue_updated` { kind, change, organizationId, businessId?, documentIds?, documentType?, status?, at }
 * on submit, document upload and every admin decision. Nobody else receives it.
 */
const http = require('http');
const { io: ioClient } = require('socket.io-client');
const { setupTestDatabases, teardownTestDatabases, setupPersonas, asPersona, factories } = require('../harness');
const { stopTestServer } = require('../harness/test-server');
const { personaManager } = require('../harness/personas');
const { firstBranchInput } = require('../harness/first-branch-input');
const { signToken } = require('../../src/utils/jwt.utils');
const { GymListing, TenantSubscription } = require('../../src/models/platform');

const QUIET_MS = 400;
let server;
let url;
let socketGateway;
const clients = [];
let admin;
let host;
let impostor;

const connect = (token) => new Promise((resolve, reject) => {
  const socket = ioClient(url, { transports: ['websocket'], forceNew: true, reconnection: false, auth: { token } });
  clients.push(socket);
  socket.once('connect', async () => {
    await new Promise((r) => setTimeout(r, 300)); // rooms are joined asynchronously after connect
    resolve(socket);
  });
  socket.once('connect_error', reject);
});

/** Collects `review_queue_updated` on every socket while `trigger` runs. */
const collect = async (trigger) => {
  const got = new Map(clients.map((c) => [c, []]));
  const handlers = clients.map((c) => [c, (d) => got.get(c).push(d)]);
  for (const [c, h] of handlers) c.on('review_queue_updated', h);
  const result = await trigger();
  await new Promise((r) => setTimeout(r, QUIET_MS));
  for (const [c, h] of handlers) c.off('review_queue_updated', h);
  return { result, admin: got.get(admin), host: got.get(host), impostor: got.get(impostor) };
};

const pdf = () => Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');

beforeAll(async () => {
  const h = await setupTestDatabases();
  await setupPersonas(h);
  await TenantSubscription.update({ branchCount: 20 }, { where: { organizationId: personaManager.context.tenant1.id } });

  socketGateway = require('../../src/socket');
  server = http.createServer((_req, res) => res.end());
  socketGateway.init(server);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}`;

  const adminUser = personaManager.personas.platformAdmin.user;
  admin = await connect(signToken({ sub: adminUser.id, id: adminUser.id, role: 'PLATFORM_ADMIN', isVerified: true }));
  const ownerId = personaManager.context.tenant1.ownerUserId;
  host = await connect(signToken({ sub: ownerId, id: ownerId, role: 'GYM_HOST', isVerified: true, organizationId: personaManager.context.tenant1.id }));
  const member = await factories.createUser({ email: 'impostor@new320.test', role: 'MEMBER' });
  impostor = await connect(signToken({ sub: member.id, id: member.id, role: 'PLATFORM_ADMIN', isVerified: true }));
});

afterAll(async () => {
  while (clients.length) clients.pop().disconnect();
  const io = socketGateway.getIO();
  if (io) await new Promise((r) => io.close(() => r()));
  if (server.listening) await new Promise((r) => server.close(() => r()));
  await stopTestServer();
  await teardownTestDatabases();
});

const addBusiness = async (name) => {
  await GymListing.update({ status: 'REJECTED' }, { where: { organizationId: personaManager.context.tenant1.id, status: 'PENDING' } });
  return asPersona('owner').post('/host/businesses').send({ businessName: name, firstBranch: await firstBranchInput({ branchName: `${name} Site` }) });
};

test('Add Business: admins get BUSINESS submitted; the host and a token that only claims admin get nothing', async () => {
  const { result, admin: a, host: h, impostor: i } = await collect(() => addBusiness('Live Queue'));
  expect(result.status).toBe(201);
  const businessId = result.body.data.business.id;
  expect(a).toEqual([{
    kind: 'BUSINESS', change: 'submitted', organizationId: personaManager.context.tenant1.id, businessId, status: 'PENDING', at: expect.any(String),
  }]);
  expect(h).toEqual([]);
  expect(i).toEqual([]);
});

test('business document upload: BUSINESS document_uploaded with the document id and type', async () => {
  const businessId = (await addBusiness('Doc Live')).body.data.business.id;
  const { result, admin: a, host: h } = await collect(() => asPersona('owner').post(`/host/businesses/${businessId}/kyc-documents`)
    .field('type', 'PROOF_OF_PREMISES').attach('documents', pdf(), { filename: 'lease.pdf', contentType: 'application/pdf' }));
  expect(result.status).toBe(201);
  expect(a).toEqual([{
    kind: 'BUSINESS', change: 'document_uploaded', organizationId: personaManager.context.tenant1.id, businessId,
    documentIds: [result.body.data.documents[0].id], documentType: 'PROOF_OF_PREMISES', at: expect.any(String),
  }]);
  expect(h).toEqual([]);

  // the admin's decisions are published too, so a second admin's queue stays current
  const docId = result.body.data.documents[0].id;
  const reviewed = await collect(() => asPersona('platformAdmin').post(`/admin/businesses/${businessId}/documents/${docId}/reject`).send({ reason: 'Blurry' }));
  expect(reviewed.admin).toEqual([expect.objectContaining({ kind: 'BUSINESS', change: 'document_reviewed', businessId, documentIds: [docId], status: 'REJECTED' })]);
  const rejected = await collect(() => asPersona('platformAdmin').post(`/admin/businesses/${businessId}/reject`).send({ reason: 'Not a gym' }));
  expect(rejected.admin).toEqual([expect.objectContaining({ kind: 'BUSINESS', change: 'rejected', businessId, status: 'REJECTED' })]);
});

test('organization: finalize → ORGANIZATION submitted; an identity document → ORGANIZATION document_uploaded', async () => {
  const user = await factories.createUser({ email: 'n320-host@new320.test', role: 'GYM_HOST', isHost: true });
  const token = signToken({ sub: user.id, id: user.id, email: user.email, role: 'GYM_HOST', isVerified: true });
  const tenant = await factories.createTenant({
    ownerUserId: user.id, status: 'DRAFT', connectionStringEncrypted: 'PENDING_PROVISIONING',
    firstBranchDraft: { branchName: 'Main', packages: [{ name: 'Monthly', price: 100, isPublic: true }] },
  });
  const as = () => asPersona('anonymous', { Authorization: `Bearer ${token}` });

  const doc = await collect(() => as().post(`/organizations/${tenant.id}/kyc-documents`).field('documentType', 'OWNER_ID')
    .attach('documents', pdf(), { filename: 'id.pdf', contentType: 'application/pdf' }));
  expect(doc.result.status).toBe(201);
  expect(doc.admin).toEqual([expect.objectContaining({ kind: 'ORGANIZATION', change: 'document_uploaded', organizationId: tenant.id, documentType: 'OWNER_ID' })]);
  expect(doc.admin[0].documentIds).toHaveLength(1);

  const fin = await collect(() => as().post(`/organizations/${tenant.id}/finalize`).send({ paymentMethod: 'PAY_LATER' }));
  expect(fin.result.status).toBe(200);
  expect(fin.admin).toEqual([{ kind: 'ORGANIZATION', change: 'submitted', organizationId: tenant.id, status: 'PENDING_REVIEW', at: expect.any(String) }]);
  expect(fin.host).toEqual([]);
  expect(fin.impostor).toEqual([]);
});
