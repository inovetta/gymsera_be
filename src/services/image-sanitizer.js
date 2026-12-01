/**
 * Re-encodes uploaded images (SEC-08).
 *
 * Decoding and re-encoding with sharp drops everything that is not pixels: EXIF (including GPS position
 * and camera serial), XMP, embedded thumbnails, trailing bytes and scripts hidden in comment blocks.
 * The orientation tag is applied first (`rotate()`), so a phone photo still shows the right way up.
 * Quality is high (visually lossless for photos); PNG stays lossless.
 *
 * NEW-317: the longest side is capped at MAX_EDGE (never enlarged) and JPEG is written without mozjpeg. Before,
 * a 12 MP phone photo took about 5 s (24 MP about 10 s) at full size with mozjpeg, and the file came out larger
 * than it went in; five photos in one request ran past the app's 10 s answer timeout. Now about 0.2-0.3 s each.
 *
 * sharp is a native module. If it cannot be loaded on a host, uploads still pass the signature check and
 * are stored as they came (see `available()`), and one warning is logged at first use. The deploy notes
 * tell the owner to check that line.
 */
const { createError } = require('../utils/response.utils');

const MAX_PIXELS = 50 * 1000 * 1000; // 50 megapixels; blocks decompression bombs
const MAX_EDGE = 2560; // px, longest side after re-encoding (NEW-317)
const JPEG_QUALITY = 85;
const WEBP_QUALITY = 85;

let _sharp;
let _warned = false;

const loadSharp = () => {
  if (_sharp !== undefined) return _sharp;
  try {
    _sharp = require('sharp');
  } catch (err) {
    _sharp = null;
    if (!_warned) {
      _warned = true;
      console.warn(`[image-sanitizer] sharp is not available (${err.message}); images are checked by signature only, not re-encoded`);
    }
  }
  return _sharp;
};

const available = () => loadSharp() !== null;

/**
 * @param {Buffer} buffer  bytes whose signature already matched `mime`
 * @param {'image/jpeg'|'image/png'|'image/webp'} mime
 * @returns {Promise<{ buffer: Buffer, reencoded: boolean }>}
 * @throws 422 when the bytes have the right signature but are not a decodable image
 */
const sanitizeImage = async (buffer, mime) => {
  const sharp = loadSharp();
  if (!sharp) return { buffer, reencoded: false };
  try {
    const pipeline = sharp(buffer, { limitInputPixels: MAX_PIXELS, failOn: 'error' })
      .rotate()
      .resize({ width: MAX_EDGE, height: MAX_EDGE, fit: 'inside', withoutEnlargement: true });
    let out;
    if (mime === 'image/jpeg') out = await pipeline.jpeg({ quality: JPEG_QUALITY }).toBuffer();
    else if (mime === 'image/png') out = await pipeline.png({ compressionLevel: 6 }).toBuffer();
    else if (mime === 'image/webp') out = await pipeline.webp({ quality: WEBP_QUALITY }).toBuffer();
    else throw new Error(`not an image type: ${mime}`);
    return { buffer: out, reencoded: true };
  } catch (_) {
    throw createError('The file is not a valid image, or it is too large to process', 422, 'invalid_image');
  }
};

module.exports = { sanitizeImage, available, MAX_PIXELS, MAX_EDGE };
