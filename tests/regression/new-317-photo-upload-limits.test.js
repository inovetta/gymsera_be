/**
 * NEW-317 (owner 2026-11-30): Become a Host step 7. An iPhone host picks several photos at once and gets "The photos
 * could not be uploaded"; one at a time works only after retries.
 *
 * Cause (measured): every photo was re-encoded at full size with mozjpeg (image-sanitizer.js), about 5 s for a 12 MP
 * photo and 10 s for a 24 MP one, one after another; the app sends all picked photos in ONE request and waits 10 s
 * for the answer (dio receiveTimeout), so a multi-photo request always timed out and a single one sometimes did.
 *
 * Server now: photos are scaled to at most 2560 px (about 0.2-0.3 s each); every upload refusal has its own code
 * (413 file_too_large { maxBytes }, 413 too_many_files { maxFiles }, 422 unsupported_file_type); a staging request
 * takes at most 5 files; several one-photo requests at once all succeed; a submitted first branch has 3 to 5 photos
 * (422 validation_error with errors[].code photos_too_few / photos_too_many) on first-business, Add Business and
 * the held-branch PATCH (which answered 500 for any refusal before).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');
const { setupTestDatabases, teardownTestDatabases, setupPersonas, asPersona, factories } = require('../harness');
const { stopTestServer } = require('../harness/test-server');
const { personaManager } = require('../harness/personas');
const { firstBranchInput } = require('../harness/first-branch-input');
const { signToken } = require('../../src/utils/jwt.utils');
const { sanitizeImage, MAX_EDGE } = require('../../src/services/image-sanitizer');
const { MAX_IMAGE_SIZE } = require('../../src/middleware/upload');
const { GymListing, TenantSubscription } = require('../../src/models/platform');

const photo = (w = 40, h = 30) => sharp({ create: { width: w, height: h, channels: 3, background: { r: 30, g: 120, b: 200 } } }).jpeg().toBuffer();
const urls = (n) => Array.from({ length: n }, (_, i) => `https://example.test/photo-${i + 1}.jpg`);

let uploadDir;
beforeAll(async () => {
  uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gymsera-new317-'));
  process.env.TEST_LOCAL_UPLOAD_DIR = uploadDir;
  const h = await setupTestDatabases();
  await setupPersonas(h);
  await TenantSubscription.update({ branchCount: 20 }, { where: { organizationId: personaManager.context.tenant1.id } });
});
afterAll(async () => {
  delete process.env.TEST_LOCAL_UPLOAD_DIR;
  if (uploadDir) fs.rmSync(uploadDir, { recursive: true, force: true });
  await stopTestServer();
  await teardownTestDatabases();
});

describe('NEW-317 image processing', () => {
  test('a phone-sized photo is scaled to at most MAX_EDGE px, upright, and a small one is never enlarged', async () => {
    const big = await sharp({ create: { width: 4032, height: 3024, channels: 3, background: { r: 10, g: 200, b: 90 } } })
      .withMetadata({ orientation: 6 }).jpeg({ quality: 90 }).toBuffer();
    const started = Date.now();
    const out = await sanitizeImage(big, 'image/jpeg');
    const elapsed = Date.now() - started;
    const meta = await sharp(out.buffer).metadata();
    expect(MAX_EDGE).toBe(2560);
    expect(Math.max(meta.width, meta.height)).toBe(MAX_EDGE);
    expect(meta.height).toBeGreaterThan(meta.width); // orientation 6 applied: portrait
    expect(meta.orientation).toBeUndefined();
    expect(elapsed).toBeLessThan(3000); // was ~5 s at full size with mozjpeg (12 MP)

    const small = await sanitizeImage(await photo(40, 30), 'image/jpeg');
    expect((await sharp(small.buffer).metadata()).width).toBe(40);
  });
});

describe('NEW-317 POST /host/staging-images', () => {
  test('several one-photo requests sent at the same time all succeed, each with its own URL', async () => {
    const buf = await photo();
    const results = await Promise.all(Array.from({ length: 5 }, (_, i) =>
      asPersona('member').post('/host/staging-images').attach('images', buf, { filename: `p${i}.jpg`, contentType: 'image/jpeg' })));
    for (const r of results) {
      expect(r.status).toBe(200);
      expect(r.body.data.urls).toHaveLength(1);
    }
    expect(new Set(results.map((r) => r.body.data.urls[0])).size).toBe(5);
  });

  test('5 photos in one request are accepted; 6 are 413 too_many_files with maxFiles 5', async () => {
    const buf = await photo();
    const send = (n) => {
      let req = asPersona('member').post('/host/staging-images');
      for (let i = 0; i < n; i++) req = req.attach('images', buf, { filename: `p${i}.jpg`, contentType: 'image/jpeg' });
      return req;
    };
    const five = await send(5);
    expect(five.status).toBe(200);
    expect(five.body.data.urls).toHaveLength(5);
    const six = await send(6);
    expect(six.status).toBe(413);
    expect(six.body.code).toBe('too_many_files');
    expect(six.body.error.details).toEqual({ maxFiles: 5 });
  });

  test('a photo over 10 MB is 413 file_too_large with maxBytes', async () => {
    const tooBig = Buffer.concat([await photo(), Buffer.alloc(MAX_IMAGE_SIZE + 1)]);
    const res = await asPersona('member').post('/host/staging-images').attach('images', tooBig, { filename: 'big.jpg', contentType: 'image/jpeg' });
    expect(res.status).toBe(413);
    expect(res.body.code).toBe('file_too_large');
    expect(res.body.error.details).toMatchObject({ maxBytes: 10 * 1024 * 1024 });
  });

  test('a HEIC or a file that is not the image it claims is 422 unsupported_file_type', async () => {
    const heic = await asPersona('member').post('/host/staging-images').attach('images', Buffer.from('....ftypheic'), { filename: 'a.heic', contentType: 'image/heic' });
    expect(heic.status).toBe(422);
    expect(heic.body.code).toBe('unsupported_file_type');
    const fake = await asPersona('member').post('/host/staging-images').attach('images', Buffer.from('<html></html>'), { filename: 'a.jpg', contentType: 'image/jpeg' });
    expect(fake.status).toBe(422);
    expect(fake.body.code).toBe('unsupported_file_type');
  });
});

describe('NEW-317 a submitted first branch has 3 to 5 photos', () => {
  const draftHost = async () => {
    const user = await factories.createUser({ email: `n317-${Date.now()}-${Math.random().toString(36).slice(2, 7)}@new317.test`, role: 'GYM_HOST', isHost: true });
    const token = signToken({ sub: user.id, id: user.id, email: user.email, role: 'GYM_HOST', isVerified: true });
    const tenant = await factories.createTenant({ ownerUserId: user.id, status: 'DRAFT', connectionStringEncrypted: 'PENDING_PROVISIONING' });
    return { tenant, as: () => asPersona('anonymous', { Authorization: `Bearer ${token}` }) };
  };
  const photoError = (res) => res.body.error.details.errors.find((e) => e.field === 'firstBranch');

  test('first-business: 2 photos → photos_too_few, 6 → photos_too_many, 3 and 5 accepted', async () => {
    const { tenant, as } = await draftHost();
    const submit = async (n) => as().post(`/organizations/${tenant.id}/first-business`)
      .send({ organizationName: 'Photo Brand', firstBusinessName: 'Photo Gym', firstBranch: await firstBranchInput({ imagesJson: urls(n) }) });
    const few = await submit(2);
    expect(few.status).toBe(422);
    expect(few.body.code).toBe('validation_error');
    expect(photoError(few)).toMatchObject({ code: 'photos_too_few', message: 'At least 3 branch images are required' });
    const many = await submit(6);
    expect(many.status).toBe(422);
    expect(photoError(many)).toMatchObject({ code: 'photos_too_many', message: 'At most 5 branch images are allowed' });
    expect((await submit(3)).status).toBe(200);
    expect((await submit(5)).status).toBe(200);
  });

  test('Add Business: 6 photos → 422 photos_too_many', async () => {
    const res = await asPersona('owner').post('/host/businesses')
      .send({ businessName: 'Six Photos', firstBranch: await firstBranchInput({ imagesJson: urls(6) }) });
    expect(res.status).toBe(422);
    expect(photoError(res)).toMatchObject({ code: 'photos_too_many' });
  });

  test('held first branch PATCH: a stored draft with 2 photos → 422 photos_too_few (was 500), 6 photos → 422 photos_too_many, 4 accepted', async () => {
    await GymListing.update({ status: 'REJECTED' }, { where: { organizationId: personaManager.context.tenant1.id, status: 'PENDING' } });
    const created = await asPersona('owner').post('/host/businesses')
      .send({ businessName: 'Held Photos', firstBranch: await firstBranchInput({ imagesJson: urls(3) }) });
    expect(created.status).toBe(201);
    const id = created.body.data.business.id;
    const listing = await GymListing.findByPk(id);

    // An admin photo removal can leave 2 (approval-photos.service); an edit of another field is checked merged.
    await listing.update({ firstBranchDraft: { ...listing.firstBranchDraft, imagesJson: urls(2) } });
    const merged = await asPersona('owner').patch(`/host/businesses/${id}/first-branch`).send({ branchName: 'Renamed' });
    expect(merged.status).toBe(422);
    expect(merged.body.code).toBe('validation_error');
    expect(merged.body.error.details.errors[0]).toMatchObject({ field: 'firstBranch', code: 'photos_too_few' });

    const six = await asPersona('owner').patch(`/host/businesses/${id}/first-branch`).send({ imagesJson: urls(6) });
    expect(six.status).toBe(422);
    expect(six.body.code).toBe('validation_error');
    expect(six.body.error.details.errors[0]).toMatchObject({ code: 'photos_too_many' });
    const four = await asPersona('owner').patch(`/host/businesses/${id}/first-branch`).send({ imagesJson: urls(4) });
    expect(four.status).toBe(200);
    expect((await GymListing.findByPk(id)).firstBranchDraft.imagesJson).toEqual(urls(4));
  });
});
