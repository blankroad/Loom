// Pictures beside a Markdown document: one read of one file in the document's folder or below it.
//
// The path is relative and written one way only (imagePathProblem): no "." or ".." component, no
// percent escape, backslash, colon or control character, and none of the names Windows treats
// specially. These rules are the same on every system, so a report reads the same everywhere.
//
// readDocImage refuses a symbolic link in any component, then checks by real path that the file is
// in the document's folder (and in LOOM_DOC_ROOT when one is set). Real paths are only compared
// with each other, never with the path as written: macOS gives the same file under several
// spellings. The file is opened once; the handle, and after the read the path again, must show the
// same file, size, kind and times, or the read ends as img_changed. Only bytes whose extension,
// signature and size header name one supported format are returned.
//
// Errors carry a status and an img_* reason, and never a path, a name or content.

import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { posix, win32 } from 'node:path';

import { insideRoot } from './doc.mjs';

export const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const IMAGE_MAX_PIXELS = 16_000_000;
export const IMAGE_PATH_MAX = 4096;
const CHUNK = 1024 * 1024;
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);
const TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml' };
const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$|clock\$)$/i;

const REFUSALS = {
  img_path: [400, 'An image path must be relative, inside the document\'s folder'],
  img_denied: [403, 'The image is outside the allowed folder, behind a link, or not readable'],
  img_missing: [404, 'No image file at that path'],
  img_not_file: [400, 'An image must be a regular file'],
  img_type: [415, 'An image must be a PNG, JPEG, GIF, WebP or SVG file, with the content its extension says'],
  img_too_large: [413, 'An image is at most ' + IMAGE_MAX_BYTES + ' bytes (5 MiB) and ' + IMAGE_MAX_PIXELS + ' pixels'],
  img_changed: [409, 'The image or its document changed; ask again'],
};

export function imageError(reason) {
  const [status, message] = REFUSALS[reason];
  return Object.assign(new Error(message), { status, reason });
}

/** Why `path` cannot name an image of a document, as a sentence, or null. Only the text is checked. */
export function imagePathProblem(path) {
  if (typeof path !== 'string' || !path) return 'Give the image as a relative path';
  if (path.length > IMAGE_PATH_MAX) return 'An image path is at most ' + IMAGE_PATH_MAX + ' characters';
  if (/\p{Cc}/u.test(path)) return 'An image path must not contain control characters';
  if (/[\\:<>"|?*]/.test(path)) return 'An image path must not contain \\ : < > " | ? *';
  if (/%[0-9a-f]{2}/i.test(path)) return 'An image path must not contain percent escapes';
  for (const part of path.split('/')) {
    if (!part) return 'An image path must be relative, without empty components';
    if (part === '.' || part === '..') return 'An image path must not contain . or .. components';
    if (/[. ]$/.test(part)) return 'An image path component must not end with a dot or a space';
    if (RESERVED.test(part.split('.')[0].trimEnd())) return 'A reserved device name is not an image';
  }
  return null;
}

// ---- formats ----

function pngSize(data) {
  if (data.length < 33 || data.toString('latin1', 0, 8) !== '\x89PNG\r\n\x1a\n' || data.toString('latin1', 12, 16) !== 'IHDR') return null;
  return [data.readUInt32BE(16), data.readUInt32BE(20)];
}

// The size is in the first frame header (SOF), after segments that each give their length.
function jpegSize(data) {
  if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) return null;
  let at = 2;
  while (at + 9 <= data.length) {
    if (data[at] !== 0xff) return null;
    const marker = data[at + 1];
    if (marker === 0xff) { at++; continue; } // fill byte
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return [data.readUInt16BE(at + 7), data.readUInt16BE(at + 5)];
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xda)) return null; // no segment, or the scan before any frame
    const length = data.readUInt16BE(at + 2);
    if (length < 2) return null;
    at += 2 + length;
  }
  return null;
}

function gifSize(data) {
  if (data.length < 13 || !/^GIF8[79]a$/.test(data.toString('latin1', 0, 6))) return null;
  return [data.readUInt16LE(6), data.readUInt16LE(8)];
}

function webpSize(data) {
  if (data.length < 30 || data.toString('latin1', 0, 4) !== 'RIFF' || data.toString('latin1', 8, 12) !== 'WEBP') return null;
  const kind = data.toString('latin1', 12, 16);
  if (kind === 'VP8 ') return data.readUIntBE(23, 3) === 0x9d012a ? [data.readUInt16LE(26) & 0x3fff, data.readUInt16LE(28) & 0x3fff] : null;
  if (kind === 'VP8L') {
    if (data[20] !== 0x2f) return null;
    const bits = data.readUInt32LE(21);
    return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
  }
  return kind === 'VP8X' ? [data.readUIntLE(24, 3) + 1, data.readUIntLE(27, 3) + 1] : null;
}

const SIZES = { 'image/png': pngSize, 'image/jpeg': jpegSize, 'image/gif': gifSize, 'image/webp': webpSize };

/**
 * { type, width, height } of a picture whose extension and content agree, or null. An SVG has no
 * size header (null): it is known by its first characters after a BOM and blanks.
 */
export function imageInfo(data, extension) {
  const ext = String(extension).toLowerCase();
  const type = Object.hasOwn(TYPES, ext) ? TYPES[ext] : null;
  if (!type) return null;
  if (type === 'image/svg+xml') {
    const start = data.subarray(0, 4096).toString('utf8').replace(/^\ufeff/, '').trimStart();
    return /^<(?:svg[\s/>]|\?xml\s)/.test(start) ? { type, width: null, height: null } : null;
  }
  const size = SIZES[type](data);
  return size && size[0] > 0 && size[1] > 0 ? { type, width: size[0], height: size[1] } : null;
}

// ---- the read ----

function failure(error) {
  if (['ENOENT', 'ENOTDIR'].includes(error?.code)) return imageError('img_missing');
  if (['ENAMETOOLONG', 'EINVAL'].includes(error?.code)) return imageError('img_path');
  return imageError('img_denied');
}

const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;
const sameState = (a, b) => sameFile(a, b) && a.isFile() === b.isFile() && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

const etagOf = info => '"' + createHash('sha256').update([info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join('|')).digest('base64url').slice(0, 27) + '"';

/**
 * Read the image `path` of the document at the real path `doc`:
 * { data, type, width, height, etag }, or { unchanged: true, etag } without reading the content
 * when `ifNoneMatch` is the file's ETag (made from its metadata). Throws imageError. `signal` ends
 * it before the next read; `fs` (tests) has the node:fs/promises calls lstat, realpath and open.
 */
export async function readDocImage({ doc, path, root = null, platform = process.platform, fs = fsPromises, ifNoneMatch = null, signal = null }) {
  if (imagePathProblem(path)) throw imageError('img_path');
  const paths = platform === 'win32' ? win32 : posix;
  const extension = paths.extname(path).toLowerCase();
  const base = paths.dirname(doc);
  const parts = path.split('/');
  const file = paths.join(base, ...parts);

  // The document's folder, the folders below it and the file, without following a link, and then
  // where they really are. Returns what each one was.
  async function look() {
    const seen = [];
    let at = base;
    for (let index = 0; index <= parts.length; index++) {
      if (index) at = paths.join(at, parts[index - 1]);
      const info = await fs.lstat(at, { bigint: true });
      if (info.isSymbolicLink()) throw imageError('img_denied');
      if (index < parts.length && !info.isDirectory()) throw imageError('img_missing');
      seen.push(info);
    }
    const realBase = await fs.realpath(base);
    const realFile = await fs.realpath(file);
    if (!insideRoot(realFile, realBase, platform) || (root !== null && !insideRoot(realFile, root, platform))) throw imageError('img_denied');
    return seen;
  }
  const guarded = async step => {
    signal?.throwIfAborted();
    try { return await step(); } catch (error) { throw error.reason ? error : failure(error); }
  };

  const before = await guarded(look);
  const info = before.at(-1);
  if (!info.isFile()) throw imageError('img_not_file');
  if (!Object.hasOwn(TYPES, extension)) throw imageError('img_type');
  if (info.size > IMAGE_MAX_BYTES) throw imageError('img_too_large');

  // From here the path led to a good file: whatever no longer fits is a change.
  let handle;
  signal?.throwIfAborted();
  try { handle = await fs.open(file, OPEN_FLAGS); } catch (error) {
    throw ['EACCES', 'EPERM'].includes(error?.code) ? imageError('img_denied') : imageError('img_changed');
  }
  try {
    const unchanged = async () => {
      signal?.throwIfAborted();
      let now;
      let after;
      try { now = await handle.stat({ bigint: true }); after = await look(); } catch { return false; }
      return sameState(now, info) && sameState(after.at(-1), info) && after.every((each, index) => sameFile(each, before[index]));
    };
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || !sameState(opened, info)) throw imageError('img_changed');
    const etag = etagOf(opened);
    if (ifNoneMatch === etag) {
      if (!await unchanged()) throw imageError('img_changed');
      return { unchanged: true, etag };
    }
    // One byte more than the size, to see a file that grew.
    const size = Number(opened.size);
    const data = Buffer.alloc(size + 1);
    let total = 0;
    while (total <= size) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(data, total, Math.min(CHUNK, data.length - total), total);
      if (!bytesRead) break;
      total += bytesRead;
    }
    if (total !== size || !await unchanged()) throw imageError('img_changed');
    const picture = imageInfo(data.subarray(0, size), extension);
    if (!picture) throw imageError('img_type');
    if (picture.width !== null && picture.width * picture.height > IMAGE_MAX_PIXELS) throw imageError('img_too_large');
    return { data: data.subarray(0, size), ...picture, etag };
  } catch (error) {
    throw error.reason || error.name === 'AbortError' ? error : failure(error);
  } finally {
    await handle.close().catch(() => {});
  }
}
