/**
 * NEW-318 (owner 2026-11-30): for an application with 4 photos the CMS showed the same image as "Cover" and as the
 * first "Photo".
 *
 * Cause: Become a Host sends its first photo twice, as `coverImageUrl` and as `firstBranch.imagesJson[0]` (app
 * `branch_setup_service.dart`: `coverImageUrl: d.photos.first`); the server stores both (one file, two fields) and
 * `approval-photos.service.js` listed the cover and then every photo. Removing that photo in the CMS cleared only the
 * cover and deleted the file, so the published first photo was broken; replacing a cover deleted the old file even
 * when it was a branch photo.
 *
 * Now: each photo is listed once (the cover photo labelled `cover` in its place); removal clears every field and the
 * cover moves to the new first photo; a cover replace deletes only a file the cover upload made.
 */
const { setupTestDatabases, teardownTestDatabases, setupPersonas, asPersona, factories } = require('../harness');
const { stopTestServer } = require('../harness/test-server');
const { firstBranchInput } = require('../harness/first-branch-input');
const { signToken } = require('../../src/utils/jwt.utils');
const storage = require('../../src/services/storage.service');

const PHOTOS = ['1', '2', '3', '4'].map((n) => `https://cdn.gymsera.test/users/u/staging/photo-${n}.jpg`);

beforeAll(async () => {
  const h = await setupTestDatabases();
  await setupPersonas(h);
});
afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  await stopTestServer();
  await teardownTestDatabases();
});

const draftHost = async () => {
  const user = await factories.createUser({ email: `n318-${Date.now()}-${Math.random().toString(36).slice(2, 7)}@new318.test`, role: 'GYM_HOST', isHost: true });
  const token = signToken({ sub: user.id, id: user.id, email: user.email, role: 'GYM_HOST', isVerified: true });
  const tenant = await factories.createTenant({ ownerUserId: user.id, status: 'PENDING_REVIEW', connectionStringEncrypted: null });
  return { tenant, as: () => asPersona('anonymous', { Authorization: `Bearer ${token}` }) };
};

const submitFourPhotos = async () => {
  const { tenant, as } = await draftHost();
  const res = await as().post(`/organizations/${tenant.id}/first-business`).send({
    organizationName: 'Cover Brand', firstBusinessName: 'Cover Gym', coverImageUrl: PHOTOS[0],
    firstBranch: await firstBranchInput({ imagesJson: PHOTOS }),
  });
  expect(res.status).toBe(200);
  return tenant;
};

test('4 photos with the first as cover: the CMS detail lists 4 photos, the first labelled cover, no URL twice', async () => {
  const tenant = await submitFourPhotos();
  const res = await asPersona('platformAdmin').get(`/admin/organizations/${tenant.id}`);
  expect(res.status).toBe(200);
  expect(res.body.data.organization.approvalPhotos).toEqual([
    { url: PHOTOS[0], kind: 'cover' },
    { url: PHOTOS[1], kind: 'gallery' },
    { url: PHOTOS[2], kind: 'gallery' },
    { url: PHOTOS[3], kind: 'gallery' },
  ]);
});

test('removing the cover photo takes it off the cover and the photos; the next photo becomes the cover', async () => {
  const tenant = await submitFourPhotos();
  const del = jest.spyOn(storage, 'deleteImage').mockResolvedValue();
  const res = await asPersona('platformAdmin').delete(`/admin/organizations/${tenant.id}/approval-photos`).send({ imageUrl: PHOTOS[0] });
  expect(res.status).toBe(200);
  expect(res.body.data.removedFrom).toBe('cover');
  await tenant.reload();
  expect(tenant.firstBranchDraft.imagesJson).toEqual(PHOTOS.slice(1));
  expect(tenant.coverImageUrl).toBe(PHOTOS[1]);
  expect(del).toHaveBeenCalledTimes(1);
  const list = await asPersona('platformAdmin').get(`/admin/organizations/${tenant.id}`);
  expect(list.body.data.organization.approvalPhotos.map((p) => p.url)).toEqual(PHOTOS.slice(1));
  expect(list.body.data.organization.approvalPhotos[0].kind).toBe('cover');
});

test('a cover uploaded on its own is still listed before the photos and removed alone', async () => {
  const { tenant } = await draftHost();
  await tenant.update({ coverImageUrl: 'https://cdn.gymsera.test/tenants/covers/own.jpg', firstBranchDraft: { imagesJson: PHOTOS.slice(0, 3) } });
  const svc = require('../../src/services/approval-photos.service');
  expect((await svc.listApprovalPhotos(tenant.id)).map((p) => p.kind)).toEqual(['cover', 'gallery', 'gallery', 'gallery']);
  jest.spyOn(storage, 'deleteImage').mockResolvedValue();
  await svc.removeApprovalPhoto(tenant.id, 'https://cdn.gymsera.test/tenants/covers/own.jpg', null);
  await tenant.reload();
  expect(tenant.coverImageUrl).toBeNull();
  expect(tenant.firstBranchDraft.imagesJson).toEqual(PHOTOS.slice(0, 3));
});

test('replacing a cover that is a branch photo keeps that photo file; an uploaded cover file is replaced', async () => {
  const tenant = await submitFourPhotos();
  const adminService = require('../../src/services/admin.service');
  const del = jest.spyOn(storage, 'deleteImage').mockResolvedValue();
  jest.spyOn(storage, 'uploadImage').mockResolvedValue('https://cdn.gymsera.test/tenants/covers/tenant-x.jpg');
  await adminService.uploadTenantCover(tenant.id, Buffer.from('x'), 'image/jpeg');
  expect(del).not.toHaveBeenCalled();
  await adminService.uploadTenantCover(tenant.id, Buffer.from('y'), 'image/jpeg');
  expect(del).toHaveBeenCalledWith('https://cdn.gymsera.test/tenants/covers/tenant-x.jpg');
});
