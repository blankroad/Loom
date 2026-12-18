// Document panes: a Markdown or HTML file an agent wrote, shown read-only and kept up to date.
//
// Opening is synchronous and creates nothing on failure (checkDocFile): the path is an absolute
// path without control characters (and, on Windows, a drive path that is not UNC, a device path,
// drive-relative, an alternate data stream or a reserved name), its real path (links followed)
// has a .md, .markdown, .html or .htm extension, lies in LOOM_DOC_ROOT when one is set, and is a
// regular file of at most DOC_MAX_BYTES bytes. The pane then watches that real path (openDoc):
// about every CHECK_MS it compares the file's metadata, waits STABLE_MS after a change and reads
// it once the metadata holds still, and re-reads every RECHECK_EVERY quiet checks in case a
// change kept the metadata. One read at a time, from one handle whose identity is compared before
// and after; a read that saw the file change is dropped and retried.
//
// The server never parses or runs a document. The snapshot is the decoded text (UTF-8, BOM
// removed). Notices carry only the version, state and byte count: never the file name, the path,
// the content or an error message.

import * as fsSync from 'node:fs';
import { constants, realpathSync, statSync } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { posix, win32 } from 'node:path';

export const DOC_MAX_BYTES = 1_048_576;
export const DOC_PATH_MAX = 4096;
export const CHECK_MS = 1000;
export const STABLE_MS = 150;
export const RECHECK_EVERY = 30;
export const DOC_STATES = ['loading', 'ok', 'missing', 'unreadable', 'too_large', 'not_file', 'type', 'denied'];
// Errors that keep the last content shown (stale); the others clear it.
const KEEP_STATES = ['missing', 'unreadable', 'too_large'];
const FORMATS = { '.md': 'markdown', '.markdown': 'markdown', '.html': 'html', '.htm': 'html' };
const READ_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);
const CHUNK = 64 * 1024;

const pathOf = platform => (platform === 'win32' ? win32 : posix);

function refused(message, reason) {
  return Object.assign(new Error(message), { status: 400, reason });
}

/** 'markdown' | 'html' for a file name with a document extension (any case), else null. */
export function docFormat(name, platform = process.platform) {
  return FORMATS[pathOf(platform).extname(String(name)).toLowerCase()] ?? null;
}

const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$|clock\$)$/i;

/**
 * Why `path` cannot name a document on `platform`, as { message, reason: 'doc_path' }, or null.
 * Only the text is checked; nothing is read.
 */
export function docPathProblem(path, platform = process.platform) {
  const bad = message => ({ message, reason: 'doc_path' });
  if (typeof path !== 'string' || !path) return bad('Give the document as an absolute path');
  if (path.length > DOC_PATH_MAX) return bad('A document path is at most ' + DOC_PATH_MAX + ' characters');
  if (/\p{Cc}/u.test(path)) return bad('A document path must not contain control characters');
  if (platform !== 'win32') return path.startsWith('/') ? null : bad('Give the document as an absolute path');
  if (/^[\\/]{2}[?.][\\/]/.test(path)) return bad('Device paths (\\\\?\\ and \\\\.\\) are not documents');
  if (/^[\\/]{2}/.test(path)) return bad('Network (UNC) paths are not documents; copy the file to a local folder');
  if (/^[A-Za-z]:(?![\\/])/.test(path)) return bad('Give the document as a full path with a drive and a backslash (C:\\…)');
  if (!/^[A-Za-z]:[\\/]/.test(path)) return bad('Give the document as an absolute path with a drive letter (C:\\…)');
  if (path.indexOf(':', 2) !== -1) return bad('Alternate data streams (a ":" after the drive) are not documents');
  return componentsProblem(path.slice(3));
}

// The Windows rules for the components of a path: no trailing dot or space, no reserved device
// name, none of < > " | ? *. "." and ".." are resolved before the file is opened.
function componentsProblem(text) {
  const bad = message => ({ message, reason: 'doc_path' });
  for (const part of text.split(/[\\/]/)) {
    if (!part || part === '.' || part === '..') continue;
    if (/[. ]$/.test(part)) return bad('A Windows path component must not end with a dot or a space');
    if (RESERVED.test(part.split('.')[0].trimEnd())) return bad('A reserved device name (CON, NUL, COM1 …) is not a document');
    if (/[<>"|?*]/.test(part)) return bad('A Windows path must not contain < > " | ? *');
  }
  return null;
}

/**
 * Why the CLI must not resolve `arg` (FILE as typed) into a document path, or null. A relative
 * FILE is resolved from the CLI's directory; on Windows the forms that resolve to something else
 * than they say (drive-relative C:file, a rooted path without a drive, UNC, device paths, streams,
 * reserved names) are refused as typed, before resolving hides them.
 */
export function docArgumentProblem(arg, platform = process.platform) {
  const bad = message => ({ message, reason: 'doc_path' });
  if (typeof arg !== 'string' || !arg) return bad('Give a document file');
  if (arg.length > DOC_PATH_MAX) return bad('A document path is at most ' + DOC_PATH_MAX + ' characters');
  if (/\p{Cc}/u.test(arg)) return bad('A document path must not contain control characters');
  if (platform !== 'win32') return null;
  if (/^[\\/]/.test(arg) || /^[A-Za-z]:/.test(arg)) return docPathProblem(arg, platform);
  if (arg.includes(':')) return bad('Alternate data streams (a ":" in the path) are not documents');
  return componentsProblem(arg);
}

/** Whether the real path `real` lies in the folder `root` or a folder below it (path components, not a prefix). */
export function insideRoot(real, root, platform = process.platform) {
  const path = pathOf(platform);
  const relative = path.relative(root, real);
  if (!relative || path.isAbsolute(relative)) return false;
  return relative.split(path.sep)[0] !== '..';
}

/**
 * LOOM_DOC_ROOT as the server uses it: null when unset or empty, else the real path of an
 * existing folder. Anything else stops the server at start.
 */
export function resolveDocRoot(value, { platform = process.platform, realpath = realpathSync.native, stat = statSync } = {}) {
  if (value === undefined || value === null || value === '') return null;
  if (!pathOf(platform).isAbsolute(value) || /\p{Cc}/u.test(value)) throw new Error('LOOM_DOC_ROOT must be an absolute folder path');
  let real;
  try { real = realpath(value); } catch { throw new Error('LOOM_DOC_ROOT must name an existing folder'); }
  if (!stat(real).isDirectory()) throw new Error('LOOM_DOC_ROOT must name a folder');
  return real;
}

// The state of a watched document whose file call failed.
function failure(error) {
  return ['ENOENT', 'ENOTDIR'].includes(error?.code) ? 'missing' : 'unreadable';
}

// The refusal of an open whose file call failed: gone, not permitted, or another path error.
function openFailure(error) {
  if (['ENOENT', 'ENOTDIR'].includes(error?.code)) return 'missing';
  return ['EACCES', 'EPERM'].includes(error?.code) ? 'permission' : 'path_error';
}

const REFUSALS = {
  missing: ['No document file at that path', 'doc_missing'],
  permission: ['Permission to read the document was refused', 'doc_denied'],
  path_error: ['The document path cannot be opened (file system error)', 'doc_path'],
  not_file: ['A document must be a regular file, not a folder, pipe or device', 'doc_not_file'],
  changed: ['The document changed while it was opened (another file, size or kind); open it again', 'doc_not_file'],
  type: ['A document must be a .md, .markdown, .html or .htm file (checked on the real file after links)', 'doc_type'],
  denied: ['The document is outside LOOM_DOC_ROOT, the folder this Loom shows documents from', 'doc_denied'],
  too_large: ['A document is at most ' + DOC_MAX_BYTES + ' bytes (1 MiB)', 'doc_too_large'],
};

const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;
const kindOf = stats => (stats.isFile() ? 'file' : stats.isDirectory() ? 'folder' : 'other');
// The same file, size and kind, with the times the watcher compares.
const sameState = (a, b) => sameFile(a, b) && a.size === b.size && kindOf(a) === kindOf(b) && a.mtimeMs === b.mtimeMs
  && a.ctimeMs === b.ctimeMs;

/**
 * Check a document to open, synchronously: { real, fileName, format, size }. Throws 400 with a
 * doc_* reason. The file is opened once (non-blocking) to compare the handle with the path: the
 * same file, size and kind. `fs` (tests): the node:fs calls realpathSync(.native), lstatSync,
 * openSync, fstatSync and closeSync.
 */
export function checkDocFile(path, { root = null, platform = process.platform, fs = fsSync } = {}) {
  const refuse = state => refused(...REFUSALS[state]);
  const real = docRealPath(path, { platform, fs });
  const format = docFormat(real, platform);
  if (!format) throw refuse('type');
  if (root !== null && !insideRoot(real, root, platform)) throw refuse('denied');
  let info;
  try { info = fs.lstatSync(real); } catch (error) { throw refuse(openFailure(error)); }
  if (!info.isFile()) throw refuse('not_file');
  if (info.size > DOC_MAX_BYTES) throw refuse('too_large');
  let fd;
  try { fd = fs.openSync(real, READ_FLAGS); } catch (error) { throw refuse(openFailure(error)); }
  try {
    let opened;
    try { opened = fs.fstatSync(fd); } catch (error) { throw refuse(openFailure(error)); }
    if (!opened.isFile() || !sameFile(opened, info) || opened.size !== info.size) throw refuse('changed');
  } finally {
    fs.closeSync(fd);
  }
  return { real, fileName: pathOf(platform).basename(real), format, size: info.size };
}

/**
 * The real path `path` leads to now (links resolved), synchronously, without the other open
 * checks: reuse compares it with a pane's real path. Throws 400 like checkDocFile.
 */
export function docRealPath(path, { platform = process.platform, fs = fsSync } = {}) {
  const problem = docPathProblem(path, platform);
  if (problem) throw refused(problem.message, problem.reason);
  try { return (fs.realpathSync.native ?? fs.realpathSync)(path); } catch (error) { throw refused(...REFUSALS[openFailure(error)]); }
}

// UTF-8 text with the encoding BOM (one, at the start) removed and nothing else changed.
function decode(buffer) {
  const start = buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf ? 3 : 0;
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(buffer.subarray(start));
}

function realTimers() {
  return {
    setTimeout: (fn, ms) => { const timer = setTimeout(fn, ms); timer.unref?.(); return timer; },
    clearTimeout: timer => clearTimeout(timer),
  };
}

/**
 * Watch the checked document `path` (its real path). `events.onNotice` gets one line per published
 * change, `events.onStatus('running')` is called at once. Options (tests): `fs` (the
 * node:fs/promises calls realpath, lstat, stat, open), `timers` ({ setTimeout, clearTimeout }),
 * `now`, `platform`. The session: view(), snapshot(), close(), idle() (the step in progress) and
 * stats() ({ timers, handles, busy, discarded }).
 */
export function openDoc({ path, format, root = null }, events, options = {}) {
  const fs = options.fs ?? fsPromises;
  const timers = options.timers ?? realTimers();
  const now = options.now ?? Date.now;
  const platform = options.platform ?? process.platform;
  const fileName = pathOf(platform).basename(path);
  let record = { version: 0, state: 'loading', stale: false, text: '', size: null, mtimeMs: null, readAt: null };
  let kept = null; // the last content read successfully: { text, readAt }
  let signature = null; // the metadata the last read started from
  let quiet = 0;
  let timer = null;
  let busy = null;
  let closed = false;
  let handles = 0;
  let discarded = 0;

  async function probe() {
    try {
      const link = await fs.lstat(path);
      let info = link;
      let target = '';
      if (link.isSymbolicLink()) {
        target = await fs.realpath(path);
        info = await fs.stat(path);
      }
      const kind = info.isFile() ? 'f' : info.isDirectory() ? 'd' : 'o';
      return [kind, info.size, info.mtimeMs, info.ctimeMs, info.dev, info.ino, link.ino, link.ctimeMs, target].join('|');
    } catch (error) {
      return 'error:' + (error?.code ?? 'unknown');
    }
  }

  // One read of the file: { state, text?, size, mtimeMs, signature } or { retry: true }.
  async function load() {
    const seen = await probe();
    const result = (state, extra = {}) => ({ state, size: null, mtimeMs: null, signature: seen, ...extra });
    let real;
    try { real = await fs.realpath(path); } catch (error) { return result(failure(error)); }
    // A file that is no document at all is `type`; a document out of LOOM_DOC_ROOT is `denied`,
    // whatever its format. Inside, the pane keeps the format it was opened with: a link that now
    // leads to the other format is `type` too.
    const now = docFormat(real, platform);
    if (!now) return result('type');
    if (root !== null && !insideRoot(real, root, platform)) return result('denied');
    if (now !== format) return result('type');
    let info;
    try { info = await fs.lstat(real); } catch (error) { return result(failure(error)); }
    if (!info.isFile()) return result('not_file');
    if (info.size > DOC_MAX_BYTES) return result('too_large', { size: info.size, mtimeMs: info.mtimeMs });
    let handle;
    try { handle = await fs.open(real, READ_FLAGS); } catch (error) { return result(failure(error)); }
    handles += 1;
    try {
      // The handle, then the path again after the read, must show the file the path showed: the
      // same device and inode, size, kind and times. Anything else is a change mid-read.
      const before = await handle.stat();
      if (!before.isFile() || !sameState(before, info)) return { retry: true };
      const chunks = [];
      let total = 0;
      while (total <= DOC_MAX_BYTES) {
        const buffer = Buffer.alloc(Math.min(CHUNK, DOC_MAX_BYTES + 1 - total));
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, total);
        if (bytesRead === 0) break;
        chunks.push(buffer.subarray(0, bytesRead));
        total += bytesRead;
      }
      const after = await handle.stat();
      let again = null;
      try { again = await fs.lstat(real); } catch { /* replaced or removed meanwhile */ }
      const steady = sameState(after, before) && again !== null && sameState(again, before)
        && (total > DOC_MAX_BYTES || total === after.size);
      if (!steady) return { retry: true };
      if (total > DOC_MAX_BYTES) return result('too_large', { size: after.size, mtimeMs: after.mtimeMs });
      return result('ok', { text: decode(Buffer.concat(chunks, total)), size: total, mtimeMs: after.mtimeMs });
    } catch (error) {
      return result(failure(error));
    } finally {
      handles -= 1;
      await handle.close().catch(() => {});
    }
  }

  function publish(result) {
    let next;
    if (result.state === 'ok') {
      next = { state: 'ok', stale: false, text: result.text, size: result.size, mtimeMs: result.mtimeMs, readAt: now() };
      kept = { text: next.text, readAt: next.readAt };
    } else if (KEEP_STATES.includes(result.state)) {
      next = { state: result.state, stale: kept !== null, text: kept?.text ?? '', size: result.size, mtimeMs: result.mtimeMs,
        readAt: kept?.readAt ?? null };
    } else {
      kept = null;
      next = { state: result.state, stale: false, text: '', size: null, mtimeMs: null, readAt: null };
    }
    const changed = next.state !== record.state || next.stale !== record.stale || next.text !== record.text;
    if (!changed) {
      // Same content saved again: the metadata moves, the version does not.
      if (next.state === 'ok') record = { ...record, size: next.size, mtimeMs: next.mtimeMs, readAt: next.readAt };
      return;
    }
    record = { version: record.version + 1, ...next };
    events.onNotice?.('doc v' + record.version + ' ' + record.state + ' ' + (result.size ?? 0) + ' bytes');
  }

  function schedule(ms, step) {
    if (closed) return;
    if (timer !== null) timers.clearTimeout(timer);
    timer = timers.setTimeout(() => { timer = null; run(step); }, ms);
  }

  function run(step) {
    if (closed) return;
    if (busy) { busy.then(() => run(step)); return; } // one step at a time
    const current = step().catch(() => { schedule(CHECK_MS, check); }).finally(() => { if (busy === current) busy = null; });
    busy = current;
  }

  async function read() {
    quiet = 0;
    const result = await load();
    if (closed) return;
    if (result.retry) {
      discarded += 1;
      schedule(STABLE_MS, read);
      return;
    }
    signature = result.signature;
    publish(result);
    schedule(CHECK_MS, check);
  }

  async function confirm(seen) {
    const current = await probe();
    if (closed) return;
    if (current !== seen) schedule(STABLE_MS, () => confirm(current));
    else await read();
  }

  async function check() {
    const current = await probe();
    if (closed) return;
    if (current !== signature) schedule(STABLE_MS, () => confirm(current));
    else if (++quiet >= RECHECK_EVERY) await read();
    else schedule(CHECK_MS, check);
  }

  events.onStatus?.('running');
  run(read);

  return {
    view: () => ({ path, fileName, format, version: record.version, state: record.state, size: record.size, mtimeMs: record.mtimeMs,
      readAt: record.readAt, stale: record.stale }),
    snapshot: () => ({ version: record.version, format, state: record.state, stale: record.stale, readAt: record.readAt,
      text: record.text }),
    idle: () => busy ?? Promise.resolve(),
    stats: () => ({ timers: timer === null ? 0 : 1, handles, busy: busy !== null, discarded }),
    write() { throw Object.assign(new Error('A document pane is read-only'), { status: 403 }); },
    resize() {},
    // Stops at once (no timer, nothing published after this) and resolves once the step in
    // progress, if any, has finished and closed its file handle.
    close() {
      closed = true;
      if (timer !== null) timers.clearTimeout(timer);
      timer = null;
      return (busy ?? Promise.resolve()).then(() => {}, () => {});
    },
  };
}
