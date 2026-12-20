const { body } = require('express-validator');

const KEYS = new Set([
  'branchName', 'cityId', 'areaId', 'areaRequestId', 'address', 'addressLine1', 'addressLine2',
  'postalCode', 'country', 'googlePlaceId', 'latitude', 'longitude', 'phone', 'hours',
  'openingTime', 'closingTime', 'timezone', 'currency', 'tagline', 'description', 'category',
  'establishedYear', 'floorArea', 'facilitiesJson', 'facilities', 'imagesJson', 'packages',
]);

/** NEW-317: a branch submitted through Become a Host / Add Business has 3 to 5 photos (the first is the cover). */
const MIN_BRANCH_PHOTOS = 3;
const MAX_BRANCH_PHOTOS = 5;

const fail = (message) => { throw new Error(message); };
/**
 * A refusal with its own code. Not an Error on purpose: express-validator keeps only `message` of an Error, but
 * passes any other thrown value through as the message, and validate.js turns `{ message, code }` into the
 * `errors[]` item `{ field, message, code }`.
 */
const failWith = (message, code) => {
  const refusal = { message, code };
  throw refusal;
};
const text = (value) => typeof value === 'string' && value.trim().length > 0;
const integer = (value) => Number.isInteger(Number(value)) && Number(value) > 0;
const coordinate = (value, min, max) => Number.isFinite(Number(value)) && Number(value) >= min && Number(value) <= max;

/**
 * One submitted FirstBranch shape for Become a Host, Add Business, and the held-branch editor.
 * `draft` (NEW-321, the Become a Host server draft, implies `partial`): only the keys sent are checked, and the
 * minimums that belong to the submit are not applied yet (0 to 5 photos, an empty plan list).
 */
const validateFirstBranch = (value, { partial = false, draft = false } = {}) => {
  if (draft) partial = true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('firstBranch must be an object');
  for (const key of Object.keys(value)) if (!KEYS.has(key)) fail(`Unknown firstBranch field: ${key}`);
  const present = (key) => Object.prototype.hasOwnProperty.call(value, key);
  if (!partial || present('branchName')) if (!text(value.branchName)) fail('branchName is required');
  if (!partial || present('cityId')) if (!integer(value.cityId)) fail('cityId is required');
  if (!partial || present('address')) if (!text(value.address)) fail('address is required');
  if (!partial || present('phone')) if (!text(value.phone)) fail('phone is required');
  if (!partial || present('latitude')) if (!coordinate(value.latitude, -90, 90)) fail('latitude must be between -90 and 90');
  if (!partial || present('longitude')) if (!coordinate(value.longitude, -180, 180)) fail('longitude must be between -180 and 180');
  if (present('googlePlaceId') && value.googlePlaceId != null && value.googlePlaceId !== '' &&
    (typeof value.googlePlaceId !== 'string' || !/^[A-Za-z0-9_-]{1,255}$/.test(value.googlePlaceId))) {
    fail('googlePlaceId is not a Google place id');
  }
  if (present('areaId') && value.areaId != null && !integer(value.areaId)) fail('areaId must be a positive integer');
  if (present('areaRequestId') && value.areaRequestId != null && !integer(value.areaRequestId)) fail('areaRequestId must be a positive integer');
  if (!partial || present('areaId') || present('areaRequestId')) {
    if (Number(present('areaId') && value.areaId != null) + Number(present('areaRequestId') && value.areaRequestId != null) !== 1) {
      fail('Choose exactly one of areaId or areaRequestId');
    }
  }
  if (!partial || present('imagesJson')) {
    if (!Array.isArray(value.imagesJson) || !value.imagesJson.every(text)) fail('imagesJson must be a list of photo URLs');
    if (!draft && value.imagesJson.length < MIN_BRANCH_PHOTOS) failWith(`At least ${MIN_BRANCH_PHOTOS} branch images are required`, 'photos_too_few');
    if (value.imagesJson.length > MAX_BRANCH_PHOTOS) failWith(`At most ${MAX_BRANCH_PHOTOS} branch images are allowed`, 'photos_too_many');
  }
  if (!partial || present('packages')) {
    if (!Array.isArray(value.packages) || (!draft && value.packages.length < 1) || !value.packages.every((p) => p && text(p.name) && Number.isFinite(Number(p.price)) && Number(p.price) >= 0)) {
      fail('At least one valid membership plan is required');
    }
  }
  if (Array.isArray(value.packages)) {
    value.packages.forEach((pkg, index) => {
      if (pkg && pkg.audience !== undefined && !['EVERYONE', 'WOMEN', 'MEN'].includes(pkg.audience)) {
        fail(`packages[${index}].audience must be EVERYONE, WOMEN, or MEN`);
      }
    });
  }
  for (const key of ['facilitiesJson', 'facilities']) {
    if (present(key) && (!Array.isArray(value[key]) || value[key].length > 50 || !value[key].every((name) => text(name) && name.trim().length <= 100))) fail(`${key} must be a list of amenity names`);
  }
  return true;
};

/**
 * For code that validates outside a route chain (the held-branch PATCH merges the stored draft first): a refusal
 * becomes 422 `validation_error` with the same `error.details` item a route chain sends. Before NEW-317 a refusal there
 * reached the error handler without a status and was answered 500.
 */
const assertFirstBranch = (value, options = {}) => {
  try {
    return validateFirstBranch(value, options);
  } catch (refusal) {
    const message = refusal && typeof refusal.message === 'string' ? refusal.message : 'Invalid first branch';
    const err = new Error('Validation failed');
    err.statusCode = 422;
    err.code = 'validation_error';
    err.details = [{ field: 'firstBranch', message, ...(refusal && refusal.code && { code: refusal.code }) }];
    throw err;
  }
};

const nested = (options = {}) => {
  const chain = body('firstBranch');
  return (options.optional ? chain.optional() : chain).custom((value) => validateFirstBranch(value, options));
};
const wholeBody = (options = {}) => body().custom((value) => validateFirstBranch(value, options));

module.exports = { KEYS, MIN_BRANCH_PHOTOS, MAX_BRANCH_PHOTOS, validateFirstBranch, assertFirstBranch, nested, wholeBody };
