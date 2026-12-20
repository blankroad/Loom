// Images of a Markdown document pane (MD-M1): the path rules, the format and size checks, the read
// that must see one unchanged file inside the document's folder, and GET /api/panes/ID/image with
// its guards, headers and reasons.
//
// Files are real, in scratch folders (on macOS under /var, a link to /private/var). Changes between
// the steps of a read are made by a wrapped fs, so each one happens at a known point.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { createApp } from '../src/app.mjs';
import { IMAGE_MAX_BYTES, IMAGE_MAX_PIXELS, imageInfo, imagePathProblem, readDocImage } from '../src/transports/doc-image.mjs';
import { Workspace } from '../src/workspace.mjs';
import { ROOT, rawRequest, scratchDir, socketRequest, windows } from './backend-support.mjs';

const FIXTURES = join(ROOT, 'test', 'fixtures', 'doc', 'md-plus');
const links = !windows; // symbolic links need a privilege on Windows
const PNG = readFileSync(join(FIXTURES, 'wave.png'));

/** A PNG header for a picture of `width` × `height`, padded to `bytes`. The pixels are not there. */
function pngOf(width, height, bytes = 64) {
  const data = Buffer.alloc(bytes);
  PNG.copy(data, 0, 0, 33);
  data.writeUInt32BE(width, 16);
  data.writeUInt32BE(height, 20);
  return data;
}

/** node:fs/promises that counts handles and content reads, with a hook before or after a call. */
function watchedFs(hooks = {}) {
  const seen = { open: 0, closed: 0, reads: 0, opened: 0 };
  const call = async (name, args, run) => {
    await hooks['before:' + name]?.(...args);
    const result = await run();
    await hooks['after:' + name]?.(...args);
    return result;
  };
  return {
    seen,
    fs: {
      lstat: (...args) => call('lstat', args, () => fsPromises.lstat(...args)),
      realpath: (...args) => call('realpath', args, () => fsPromises.realpath(...args)),
      open: (...args) => call('open', args, async () => {
        const handle = await fsPromises.open(...args);
        seen.open++;
        seen.opened++;
        return {
          stat: (...more) => call('stat', more, () => handle.stat(...more)),
          read: (...more) => call('read', more, () => { seen.reads++; return handle.read(...more); }),
          close: async () => { seen.open--; seen.closed++; await handle.close(); },
        };
      }),
    },
  };
}

const reasonOf = promise => promise.then(() => null, error => [error.status, error.reason]);

/** A document folder with one picture, as the pane knows it (its real path). */
function folder(context) {
  // .native, as the server resolves LOOM_DOC_ROOT: on Windows it also expands 8.3 names like RUNNER~1.
  const top = realpathSync.native(scratchDir(context, 'loom-img-'));
  const dir = join(top, 'doc');
  mkdirSync(join(dir, 'img'), { recursive: true });
  writeFileSync(join(dir, 'report.md'), '# r\n');
  copyFileSync(join(FIXTURES, 'wave.png'), join(dir, 'img', 'a.png'));
  return { top, dir, doc: join(dir, 'report.md') };
}

// ---- the path ----

test('an image path is relative, inside, and written one way only, with the same rules on every system', () => {
  for (const good of ['a.png', 'img/a.png', 'img/파형 캡처.png', 'a b/c d.png', 'plot#1.png', 'x..y.png', '.hidden/a.png', 'a+b&c=d.png']) {
    assert.equal(imagePathProblem(good), null, good);
  }
  for (const bad of ['', undefined, null, 5, '/etc/a.png', '//server/a.png', '\\\\server\\share\\a.png', '\\\\?\\C:\\a.png', 'C:\\a.png', 'C:a.png', 'C:/a.png',
    '../a.png', 'img/../a.png', 'img/../../a.png', '..', './a.png', 'img/./a.png', 'img//a.png', 'img/', 'img\\a.png', 'a.png:stream', 'http://x/a.png',
    'data:image/png;base64,AA', 'img/%2e%2e/a.png', 'a%20b.png', 'a%2fb.png', 'a\0.png', 'a\n.png', 'a\u0085.png', 'a?b.png', 'a*.png', 'a<b.png', 'a|b.png', 'a"b.png',
    'con.png', 'img/NUL.png', 'com1.png', 'lpt¹.png', 'aux/a.png', 'dir./a.png', 'dir /a.png', 'a.png.', 'a.png ', 'x/'.repeat(2048) + 'a.png']) {
    assert.notEqual(imagePathProblem(bad), null, JSON.stringify(bad)?.slice(0, 60));
  }
  assert.equal(imagePathProblem('a'.repeat(4092) + '.png'), null, '4096 characters');
  assert.notEqual(imagePathProblem('a'.repeat(4093) + '.png'), null, '4097');
});

// ---- the format ----

test('a picture is known by its extension, signature and size header together', () => {
  const read = name => readFileSync(join(FIXTURES, name));
  assert.deepEqual(imageInfo(read('wave.png'), '.png'), { type: 'image/png', width: 320, height: 120 });
  assert.deepEqual(imageInfo(read('photo.jpg'), '.jpg'), { type: 'image/jpeg', width: 240, height: 135 });
  assert.deepEqual(imageInfo(read('photo.jpg'), '.JPEG'), { type: 'image/jpeg', width: 240, height: 135 });
  assert.deepEqual(imageInfo(read('anim.gif'), '.gif'), { type: 'image/gif', width: 160, height: 90 });
  assert.deepEqual(imageInfo(read('bars.webp'), '.webp'), { type: 'image/webp', width: 200, height: 112 });
  assert.deepEqual(imageInfo(read('block.svg'), '.svg'), { type: 'image/svg+xml', width: null, height: null });
  // The lossless and extended WebP headers.
  const riff = (kind, body) => Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBP' + kind + '\0\0\0\0', 'latin1'), body]);
  assert.deepEqual(imageInfo(riff('VP8L', Buffer.from([0x2f, 99 | 0, 0x40, 0x0c, 0, 0, 0, 0, 0, 0])), '.webp'), { type: 'image/webp', width: 100, height: 50 });
  assert.deepEqual(imageInfo(riff('VP8X', Buffer.from([0, 0, 0, 0, 0x7f, 0x07, 0, 0x37, 0x04, 0])), '.webp'), { type: 'image/webp', width: 1920, height: 1080 });

  const svg = text => imageInfo(Buffer.from(text), '.svg')?.type ?? null;
  assert.equal(svg('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'image/svg+xml');
  assert.equal(svg('\ufeff \r\n\t<svg>'), 'image/svg+xml', 'after a BOM and blanks');
  assert.equal(svg('<?xml version="1.0"?><svg/>'), 'image/svg+xml');
  for (const text of ['', 'hello', '<html><svg/></html>', '<!doctype html>', '<svgx/>', 'x<svg/>', '<?xmlx ?>']) assert.equal(svg(text), null, text);

  // Any mismatch is no picture: the wrong extension, a cut header, a size of zero.
  for (const [data, ext] of [[read('wave.png'), '.jpg'], [read('photo.jpg'), '.png'], [read('block.svg'), '.png'], [read('wave.png'), '.svg'], [read('anim.gif'), '.webp'],
    [PNG.subarray(0, 20), '.png'], [read('photo.jpg').subarray(0, 4), '.jpg'], [pngOf(0, 10), '.png'], [read('anim.gif').subarray(0, 8), '.gif'],
    [read('bars.webp').subarray(0, 22), '.webp'], [Buffer.from('root:x:0:0'), '.png'], [PNG, '.txt'], [PNG, ''], [PNG, '.bmp']]) {
    assert.equal(imageInfo(data, ext), null, ext + ' ' + data.length);
  }
});

// ---- the read ----

test('files that are not a picture in the document folder give a reason and no bytes', async context => {
  const { top, dir, doc } = folder(context);
  const { fs, seen } = watchedFs();
  const get = (path, extra = {}) => readDocImage({ doc, path, fs, ...extra });
  const ok = await get('img/a.png');
  assert.deepEqual([ok.type, ok.width, ok.height, ok.data.equals(PNG)], ['image/png', 320, 120, true]);
  assert.match(ok.etag, /^"[\w-]+"$/);

  mkdirSync(join(dir, 'folder.png'));
  mkdirSync(join(top, 'doc-other'));
  copyFileSync(join(FIXTURES, 'wave.png'), join(top, 'doc-other', 'b.png'));
  writeFileSync(join(dir, 'notes.txt'), 'text');
  writeFileSync(join(dir, 'fake.png'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  writeFileSync(join(dir, 'fake.svg'), 'root:x:0:0');
  writeFileSync(join(dir, 'empty.png'), '');
  const cases = [
    ['../doc-other/b.png', 400, 'img_path'], ['img/none.png', 404, 'img_missing'], ['none/a.png', 404, 'img_missing'], ['notes.txt/a.png', 404, 'img_missing'],
    ['folder.png', 400, 'img_not_file'], ['notes.txt', 415, 'img_type'], ['report.md', 415, 'img_type'], ['fake.png', 415, 'img_type'], ['fake.svg', 415, 'img_type'],
    ['empty.png', 415, 'img_type'],
  ];
  if (!windows) {
    execFileSync('mkfifo', [join(dir, 'pipe.png')]);
    cases.push(['pipe.png', 400, 'img_not_file']);
  }
  for (const [path, status, reason] of cases) assert.deepEqual(await reasonOf(get(path)), [status, reason], path);
  assert.equal(seen.open, 0, 'every handle is closed');
});

test('the size limits: exactly 5 MiB reads, one byte more does not; 16 megapixels read, more do not', async context => {
  const { dir, doc } = folder(context);
  const { fs, seen } = watchedFs();
  writeFileSync(join(dir, 'full.png'), pngOf(100, 100, IMAGE_MAX_BYTES));
  writeFileSync(join(dir, 'over.png'), pngOf(100, 100, IMAGE_MAX_BYTES + 1));
  assert.equal(IMAGE_MAX_BYTES, 5 * 1024 * 1024);
  assert.equal((await readDocImage({ doc, path: 'full.png', fs })).data.length, IMAGE_MAX_BYTES);
  const opened = seen.opened;
  assert.deepEqual(await reasonOf(readDocImage({ doc, path: 'over.png', fs })), [413, 'img_too_large']);
  assert.equal(seen.opened, opened, 'a file over the limit is not opened');
  assert.equal(IMAGE_MAX_PIXELS, 16_000_000);
  writeFileSync(join(dir, 'wide.png'), pngOf(4000, 4000));
  writeFileSync(join(dir, 'wider.png'), pngOf(4001, 4000));
  assert.equal((await readDocImage({ doc, path: 'wide.png', fs })).width, 4000);
  assert.deepEqual(await reasonOf(readDocImage({ doc, path: 'wider.png', fs })), [413, 'img_too_large']);
  assert.equal(seen.open, 0);
});

test('a name in Hangul reads as written; another Unicode form or case reads where the volume treats it as the same file', async context => {
  const { dir, doc } = folder(context);
  const name = '파형 캡처.png';
  const [written, otherForm] = ['img/' + name.normalize('NFC'), 'img/' + name.normalize('NFD')];
  copyFileSync(join(FIXTURES, 'wave.png'), join(dir, written));
  assert.ok((await readDocImage({ doc, path: written })).data.equals(PNG), 'as written, on every platform');
  // Asked of the volume of this folder, not told by the platform: macOS has volumes of both kinds.
  const identity = path => { const { dev, ino } = statSync(join(dir, path), { bigint: true, throwIfNoEntry: false }) ?? {}; return dev === undefined ? null : `${dev}:${ino}`; };
  for (const [path, alias, what] of [[written, otherForm, 'Unicode form'], ['img/a.png', 'IMG/A.PNG', 'case']]) {
    const same = identity(alias) === identity(path);
    context.diagnostic(`another ${what}: ${same ? 'the same file' : 'no file'} on this volume`);
    if (same) assert.ok((await readDocImage({ doc, path: alias })).data.equals(PNG), what);
    else assert.deepEqual(await reasonOf(readDocImage({ doc, path: alias })), [404, 'img_missing'], what);
  }
});

test('a symbolic link anywhere in the path is refused, also one that stays inside', { skip: !links && 'symbolic links' }, async context => {
  const { top, dir, doc } = folder(context);
  symlinkSync(join(dir, 'img', 'a.png'), join(dir, 'in.png'));
  symlinkSync(join(dir, 'img'), join(dir, 'imgs'));
  mkdirSync(join(top, 'out'));
  copyFileSync(join(FIXTURES, 'wave.png'), join(top, 'out', 'b.png'));
  symlinkSync(join(top, 'out'), join(dir, 'away'));
  symlinkSync(join(top, 'none.png'), join(dir, 'dangling.png'));
  for (const path of ['in.png', 'imgs/a.png', 'away/b.png', 'dangling.png']) {
    assert.deepEqual(await reasonOf(readDocImage({ doc, path })), [403, 'img_denied'], path);
  }
  // The document's folder itself became a link.
  renameSync(dir, join(top, 'moved'));
  symlinkSync(join(top, 'moved'), dir);
  assert.deepEqual(await reasonOf(readDocImage({ doc, path: 'img/a.png' })), [403, 'img_denied']);
});

test('LOOM_DOC_ROOT holds for pictures too, by real path and whole components', async context => {
  const { top, dir, doc } = folder(context);
  assert.ok((await readDocImage({ doc, path: 'img/a.png', root: dir })).data.equals(PNG));
  assert.ok((await readDocImage({ doc, path: 'img/a.png', root: top })).data.equals(PNG));
  mkdirSync(join(top, 'do'));
  assert.deepEqual(await reasonOf(readDocImage({ doc, path: 'img/a.png', root: join(top, 'do') })), [403, 'img_denied'], 'a prefix of the name is not the folder');
});

test('the ETag follows the file, and an unchanged file is answered without reading it', async context => {
  const { dir, doc } = folder(context);
  const file = join(dir, 'img', 'a.png');
  const { fs, seen } = watchedFs();
  const first = await readDocImage({ doc, path: 'img/a.png', fs });
  const reads = seen.reads;
  assert.ok(reads > 0);
  assert.deepEqual(await readDocImage({ doc, path: 'img/a.png', fs, ifNoneMatch: first.etag }), { unchanged: true, etag: first.etag });
  assert.equal(seen.reads, reads, 'not one content read');
  // The same length and the same modification time, other bytes.
  const other = Buffer.from(PNG);
  other[other.length - 20] ^= 0xff;
  const old = await fsPromises.stat(file);
  writeFileSync(file, other);
  utimesSync(file, old.atime, old.mtime);
  const second = await readDocImage({ doc, path: 'img/a.png', fs, ifNoneMatch: first.etag });
  assert.ok(second.data.equals(other));
  assert.notEqual(second.etag, first.etag);
  // What is no longer allowed is refused, whatever ETag comes with it.
  rmSync(file);
  assert.deepEqual(await reasonOf(readDocImage({ doc, path: 'img/a.png', fs, ifNoneMatch: second.etag })), [404, 'img_missing']);
  assert.equal(seen.open, 0);
});

test('a file or folder replaced during the read gives img_changed and no bytes, whichever step it falls in', async context => {
  const swapFile = ({ dir }) => {
    writeFileSync(join(dir, 'next.png'), pngOf(10, 10, PNG.length));
    renameSync(join(dir, 'next.png'), join(dir, 'img', 'a.png'));
  };
  const swapFolder = ({ dir }) => {
    renameSync(join(dir, 'img'), join(dir, 'img-old'));
    mkdirSync(join(dir, 'img'));
    copyFileSync(join(FIXTURES, 'wave.png'), join(dir, 'img', 'a.png'));
  };
  const steps = [['before:open', swapFile], ['after:open', swapFile], ['before:read', swapFile], ['after:read', swapFile], ['after:read', swapFolder],
    ['after:read', ({ dir }) => writeFileSync(join(dir, 'img', 'a.png'), pngOf(10, 10, PNG.length))],
    ['after:read', ({ dir }) => truncateSync(join(dir, 'img', 'a.png'), 40)],
    ['after:read', ({ dir }) => rmSync(join(dir, 'img', 'a.png'))]];
  if (links) {
    steps.push(['after:read', ({ top, dir }) => {
      renameSync(join(dir, 'img'), join(top, 'img-out'));
      symlinkSync(join(top, 'img-out'), join(dir, 'img'));
    }]);
  }
  if (windows) steps.splice(1); // an open file cannot be replaced there
  for (const [index, [at, change]] of steps.entries()) {
    const place = folder(context);
    let done = false;
    const { fs, seen } = watchedFs({ [at]: () => { if (!done) { done = true; change(place); } } });
    assert.deepEqual(await reasonOf(readDocImage({ doc: place.doc, path: 'img/a.png', fs })), [409, 'img_changed'], index + ' ' + at);
    assert.ok(done);
    assert.equal(seen.open, 0, at + ': the handle is closed');
  }
});

test('an ended request stops before the next read', async context => {
  const { dir, doc } = folder(context);
  writeFileSync(join(dir, 'full.png'), pngOf(100, 100, IMAGE_MAX_BYTES));
  const abort = new AbortController();
  const { fs, seen } = watchedFs({ 'after:read': () => abort.abort() });
  await assert.rejects(readDocImage({ doc, path: 'full.png', fs, signal: abort.signal }), { name: 'AbortError' });
  assert.equal(seen.reads, 1);
  assert.equal(seen.open, 0);
});

// ---- GET /api/panes/ID/image ----

async function serve(context, { imageFs } = {}) {
  const docOptions = imageFs ? { imageFs } : {};
  const ws = new Workspace({ transports: { shellSpec: () => ({ kind: 'shell' }), pty: () => ({ write() {}, resize() {}, close() {}, backlog: () => 0 }), docOptions } });
  const human = randomBytes(32).toString('hex');
  const { server, agentServer } = createApp({ workspace: ws, tokens: { human }, port: 0 });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const socket = windows ? '\\\\.\\pipe\\loom-img-' + randomBytes(16).toString('hex') : join(scratchDir(context, 'loom-i-'), 's.sock');
  await new Promise(resolve => agentServer.listen(socket, resolve));
  context.after(async () => {
    ws.closeAll();
    server.closeAllConnections();
    agentServer.closeAllConnections();
    await Promise.all([new Promise(resolve => server.close(resolve)), new Promise(resolve => agentServer.close(resolve))]);
  });
  const { port } = server.address();
  const url = 'http://127.0.0.1:' + port;
  const open = async target => {
    const pane = ws.open({ kind: 'doc', target }, 'human');
    for (let i = 0; i < 1000 && pane.session.view().version === 0; i++) { await pane.session.idle(); await new Promise(resolve => setImmediate(resolve)); }
    return { pane, run: pane.run, version: pane.session.view().version };
  };
  const path = (pane, query) => '/api/panes/' + pane.id + '/image?' + new URLSearchParams(query);
  const get = (to, { method = 'GET', headers = {} } = {}) => fetch(url + to, { method, headers: { Authorization: 'Bearer ' + human, ...headers } });
  const refusal = async reply => {
    const text = await reply.text();
    return [reply.status, text ? JSON.parse(text).reason ?? null : null];
  };
  return { ws, human, port, socket, url, open, path, get, refusal };
}

test('the image route: the bytes with their type and guard headers; 304 for the same ETag', async context => {
  const org = await serve(context);
  const { dir, doc } = folder(context);
  for (const name of ['photo.jpg', 'anim.gif', 'bars.webp', 'block.svg', '파형 캡처.png']) copyFileSync(join(FIXTURES, name), join(dir, 'img', name));
  const { pane, run, version } = await org.open(doc);
  for (const [name, type, size] of [['a.png', 'image/png', '320x120'], ['photo.jpg', 'image/jpeg', '240x135'], ['anim.gif', 'image/gif', '160x90'],
    ['bars.webp', 'image/webp', '200x112'], ['block.svg', 'image/svg+xml', null], ['파형 캡처.png', 'image/png', '320x120']]) {
    const to = org.path(pane, { run, version, path: 'img/' + name });
    const reply = await org.get(to);
    const data = Buffer.from(await reply.arrayBuffer());
    assert.equal(reply.status, 200, name);
    assert.ok(data.equals(readFileSync(join(dir, 'img', name))), name);
    const header = key => reply.headers.get(key);
    assert.deepEqual([header('content-type'), header('content-length'), header('cache-control'), header('x-content-type-options'), header('cross-origin-resource-policy'),
      header('content-security-policy'), header('x-loom-image-size')], [type, String(data.length), 'no-store', 'nosniff', 'same-origin', "default-src 'none'; sandbox", size], name);
    const again = await org.get(to, { headers: { 'If-None-Match': header('etag') } });
    assert.equal(again.status, 304, name);
    assert.equal((await again.arrayBuffer()).byteLength, 0);
    assert.equal(again.headers.get('etag'), header('etag'));
  }
});

test('the image route: guards, states and reasons', async context => {
  const org = await serve(context);
  const { dir, doc } = folder(context);
  writeFileSync(join(dir, 'page.html'), '<p>x</p>');
  writeFileSync(join(dir, 'secret.png'), 'SECRET-CONTENT');
  const { pane, run, version } = await org.open(doc);
  const good = { run, version, path: 'img/a.png' };
  const to = org.path(pane, good);
  const ask = async (query, options) => org.refusal(await org.get(typeof query === 'string' ? query : org.path(pane, { ...good, ...query }), options));

  // Who may ask: the user over TCP, from the page itself.
  assert.equal((await rawRequest(org.port, { path: to })).status, 401);
  const auth = { Authorization: 'Bearer ' + org.human };
  for (const headers of [{ Host: 'evil.invalid' }, { Origin: 'http://evil.invalid' }, { 'Sec-Fetch-Site': 'cross-site' }]) {
    assert.equal((await rawRequest(org.port, { path: to, headers: { ...auth, ...headers } })).status, 403, JSON.stringify(headers));
  }
  const agent = await socketRequest(org.socket, to, { headers: { 'X-Loom-Agent': 'alice' } });
  assert.equal(agent.status, 403, 'an agent reads its files itself');
  const text = await socketRequest(org.socket, '/api/panes/' + pane.id + '/doc?run=' + run, { headers: { 'X-Loom-Agent': 'alice' } });
  assert.equal(text.status, 200, 'and still gets the text');
  for (const method of ['POST', 'HEAD', 'PUT', 'DELETE']) assert.equal((await org.get(to, { method })).status, 405, method);

  // The query: each field once.
  const base = '/api/panes/' + pane.id + '/image?';
  for (const query of ['', 'run=' + run, 'run=' + run + '&version=' + version, 'version=' + version + '&path=img/a.png', 'run=' + run + '&path=img/a.png',
    'run=' + run + '&version=' + version + '&path=img/a.png&path=img/a.png', 'run=' + run + '&run=' + run + '&version=' + version + '&path=img/a.png',
    'run=' + run + '&version=x&path=img/a.png', 'run=' + run + '&version=-1&path=img/a.png', 'run=' + run + '&version=' + version + '&path=']) {
    assert.deepEqual(await ask(base + query), [400, 'img_path'], query);
  }
  for (const path of ['../doc/img/a.png', '/etc/hosts.png', 'img%2fa.png', 'img/%2e%2e/a.png', 'C:\\a.png', '\\\\s\\a.png', 'a.png:x', 'img/con.png']) {
    assert.deepEqual(await ask({ path }), [400, 'img_path'], path);
  }
  assert.deepEqual(await ask({ run: run + 'x' }), [409, 'run_changed']);
  assert.deepEqual(await ask({ version: version + 1 }), [409, 'img_changed']);
  assert.deepEqual(await ask({ path: 'img/none.png' }), [404, 'img_missing']);
  const secret = await org.get(org.path(pane, { ...good, path: 'secret.png' }));
  assert.equal(secret.status, 415);
  const said = await secret.text();
  assert.ok(!said.includes('SECRET') && !said.includes('secret.png') && !said.includes(dir), 'no name, path or content in the refusal');

  // Other panes.
  const html = await org.open(join(dir, 'page.html'));
  assert.deepEqual(await ask(org.path(html.pane, { run: html.run, version: html.version, path: 'img/a.png' })), [404, null], 'an HTML document');
  const shell = org.ws.open({ kind: 'shell' }, 'human');
  assert.deepEqual(await ask(org.path(shell, { run: shell.run, version: 1, path: 'img/a.png' })), [404, null]);
  assert.deepEqual(await ask(org.path({ id: 999 }, good)), [404, null]);
  await org.ws.close(pane.id, 'human');
  assert.deepEqual(await ask({}), [404, null], 'closed');
});

test('a pane that closes or moves on during the read sends no picture', async context => {
  let during = null;
  const watched = watchedFs({ 'after:read': () => during?.() });
  const org = await serve(context, { imageFs: watched.fs });
  const { doc } = folder(context);
  for (const [change, expected] of [
    [opened => { org.ws.close(opened.pane.id, 'human'); }, [404, null]],
    [opened => { opened.pane.session = { ...opened.pane.session, snapshot: () => ({ version: opened.version + 1, format: 'markdown', state: 'ok' }) }; }, [409, 'img_changed']],
    [opened => { opened.pane.session = { ...opened.pane.session, snapshot: () => ({ version: opened.version, format: 'markdown', state: 'missing' }) }; }, [409, 'img_changed']],
    [opened => { opened.pane.run = 'other'; }, [409, 'run_changed']],
  ]) {
    const opened = await org.open(doc);
    during = () => { during = null; change(opened); };
    assert.deepEqual(await org.refusal(await org.get(org.path(opened.pane, { run: opened.run, version: opened.version, path: 'img/a.png' }))), expected);
    assert.equal(watched.seen.open, 0);
    if (opened.pane.run === 'other') opened.pane.run = opened.run;
  }
});

test('a document that is missing, stale or cleared serves no picture', async context => {
  const org = await serve(context);
  const { doc } = folder(context);
  const { pane, run, version } = await org.open(doc);
  const real = pane.session;
  for (const state of ['loading', 'missing', 'unreadable', 'too_large', 'not_file', 'type', 'denied']) {
    pane.session = { ...real, snapshot: () => ({ version, format: 'markdown', state, stale: true }) };
    assert.deepEqual(await org.refusal(await org.get(org.path(pane, { run, version, path: 'img/a.png' }))), [409, 'img_changed'], state);
  }
  pane.session = real;
  assert.equal((await org.get(org.path(pane, { run, version, path: 'img/a.png' }))).status, 200);
});
