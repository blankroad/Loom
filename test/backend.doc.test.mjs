// Document panes (DOC-M1): opening a Markdown or HTML report read-only, the path rules and
// LOOM_DOC_ROOT, watching the file with an injected clock and timers, the error states, the
// snapshot API, input refusal, tidy, lifetime, the CLI and its feature check.
//
// Most tests run the workspace (and the real HTTP app over a scratch agent socket) in this process
// with fake PTYs and fake timers, so every watcher step is fired by the test. Files are real, in
// scratch folders (on macOS under /var, a link to /private/var).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import * as fsSync from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { createApp } from '../src/app.mjs';
import { main } from '../src/cli.mjs';
import { serverConfig } from '../src/config.mjs';
import { startServer } from '../src/server.mjs';
import {
  CHECK_MS, DOC_MAX_BYTES, RECHECK_EVERY, STABLE_MS, checkDocFile, docFormat, docPathProblem, insideRoot, resolveDocRoot,
} from '../src/transports/doc.mjs';
import { Workspace } from '../src/workspace.mjs';
import { ROOT, fakeAgentSocket, rawRequest, scratchDir, socketRequest, windows } from './backend-support.mjs';

const FIXTURES = join(ROOT, 'test', 'fixtures', 'doc');
const links = !windows; // symbolic links need a privilege on Windows

function sink() {
  let text = '';
  return { write: chunk => { text += chunk; return true; }, get text() { return text; } };
}

async function cli(args, env, cwd, options = {}) {
  const stdout = sink();
  const stderr = sink();
  let code;
  try { code = await main(args, { env, stdout, stderr, ...(cwd ? { cwd } : {}), ...options }); } catch (error) {
    stderr.write('loom: ' + error.message + '\n');
    code = error.code ?? 1;
  }
  return { code, out: stdout.text, err: stderr.text };
}

// Timers the test fires by hand: { setTimeout, clearTimeout, count, delays(), fire() }.
function fakeTimers() {
  const pending = new Map();
  let seq = 0;
  return {
    setTimeout: (fn, ms) => { const id = ++seq; pending.set(id, { fn, ms }); return id; },
    clearTimeout: id => { pending.delete(id); },
    get count() { return pending.size; },
    delays: () => [...pending.values()].map(entry => entry.ms),
    fire() {
      const due = [...pending.values()];
      pending.clear();
      for (const { fn } of due) fn();
      return due.length;
    },
  };
}

// Wait until the watcher step in progress (and any step queued behind it) is done.
async function settle(session) {
  for (let round = 0; round < 1000 && session.stats().busy; round++) {
    await session.idle();
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(session.stats().busy, false, 'the watcher step finished');
}

const FAKE_PTY = {
  shellSpec: () => ({ kind: 'shell' }),
  pty: () => ({ write() {}, resize() {}, close() {}, backlog: () => 0 }),
};

function docWorkspace({ workspace = {}, fs, syncFs } = {}) {
  const timers = fakeTimers();
  const clock = { now: 1_700_000_000_000 };
  const docOptions = { timers, now: () => clock.now, ...(fs ? { fs } : {}), ...(syncFs ? { syncFs } : {}) };
  const ws = new Workspace({ transports: { ...FAKE_PTY, docOptions }, ...workspace });
  // Fire the pending watcher timer of `pane` and wait for the step it starts.
  const tick = async pane => {
    assert.equal(timers.fire(), 1, 'one watcher timer was pending');
    await settle(pane.session);
  };
  return { ws, timers, clock, tick };
}

// The real HTTP app in this process over a scratch agent socket (as in backend.organize.test.mjs).
async function serve(context, options = {}) {
  const base = docWorkspace(options);
  const { ws } = base;
  const human = randomBytes(32).toString('hex');
  const { server, agentServer } = createApp({ workspace: ws, tokens: { human }, port: 0 });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const dir = scratchDir(context, 'loom-docs-');
  const socket = windows ? '\\\\.\\pipe\\loom-doc-' + randomBytes(16).toString('hex') : join(dir, 's.sock');
  await new Promise(resolve => agentServer.listen(socket, resolve));
  const port = server.address().port;
  const url = 'http://127.0.0.1:' + port;
  const sessionFile = join(dir, 'session.json');
  writeFileSync(sessionFile, JSON.stringify({ url, socket, pid: process.pid }));
  context.after(async () => {
    ws.closeAll();
    server.closeAllConnections();
    agentServer.closeAllConnections();
    await Promise.all([new Promise(resolve => server.close(resolve)), new Promise(resolve => agentServer.close(resolve))]);
  });

  async function api(path, { role = 'human', method = 'GET', body, status = 200, headers: extra = {} } = {}) {
    const headers = { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...extra };
    const text = body === undefined ? undefined : JSON.stringify(body);
    let reply;
    if (role === 'human') {
      const response = await fetch(url + '/api' + path, { method, headers: { Authorization: 'Bearer ' + human, ...headers }, body: text });
      reply = { status: response.status, text: await response.text(), headers: Object.fromEntries(response.headers) };
    } else {
      if (role !== 'agent') headers['X-Loom-Agent'] = role;
      reply = await socketRequest(socket, '/api' + path, { method, headers, body: text });
    }
    const value = JSON.parse(reply.text);
    assert.equal(reply.status, status, method + ' ' + path + ' as ' + role + ' -> ' + JSON.stringify(value));
    return Object.defineProperty(value, 'headers', { value: reply.headers, enumerable: false });
  }
  const view = id => ws.list().find(pane => pane.id === id);
  const cliEnv = (name, extra = {}) => ({ LOOM_SESSION_FILE: sessionFile, ...(name ? { LOOM_AGENT: name } : {}), ...extra });
  return { ...base, api, view, cliEnv, human, port, socket, sessionFile };
}

const docOpen = (target, name = 'test-report', group = 'fw', extra = {}) => ({ kind: 'doc', target, name, group, ...extra });

function reportIn(dir, name = 'report.md', fixture = 'report.md') {
  const file = join(dir, name);
  copyFileSync(join(FIXTURES, fixture), file);
  return file;
}

// ---- path rules (pure) ------------------------------------------------------------------------

test('path text: absolute, no control characters; on Windows a drive path that is no UNC, device, stream or reserved name', () => {
  for (const good of ['/r/report.md', '/r/빌드 결과.HTML', '/r/[loom] x.md']) assert.equal(docPathProblem(good, 'linux'), null, good);
  for (const bad of ['report.md', './r.md', '', '/r/a\nb.md', '/r/a\u0000.md', '/r/a\u001b[31m.md', '/r/a\u0085.md', '/' + 'x'.repeat(4096), 42, null,
    'C:\\r\\report.md']) {
    assert.equal(docPathProblem(bad, 'linux')?.reason, 'doc_path', JSON.stringify(bad));
  }
  for (const good of ['C:\\reports\\build.md', 'd:/reports/sub/build.MD', 'C:\\reports\\con-log.md', 'C:\\r\\..\\r\\x.md']) {
    assert.equal(docPathProblem(good, 'win32'), null, good);
  }
  for (const bad of ['\\\\server\\share\\r.md', '//server/share/r.md', '\\/server\\share\\r.md', '\\\\?\\C:\\r.md', '\\\\.\\C:\\r.md',
    '//?/C:/r.md', 'C:r.md', 'C:reports\\r.md', '\\reports\\r.md', 'reports\\r.md', '/r/report.md', 'C:\\r.md:secret', 'C:\\r\\x.md:$DATA',
    'C:\\CON.md', 'C:\\reports\\nul', 'C:\\com1\\r.md', 'C:\\LPT9.html', 'C:\\aux .md', 'C:\\reports.\\r.md', 'C:\\r\\r.md ',
    'C:\\r\\a|b.md', 'C:\\r\\a\tb.md']) {
    assert.equal(docPathProblem(bad, 'win32')?.reason, 'doc_path', JSON.stringify(bad));
  }
  assert.deepEqual(['a.md', 'a.MD', 'a.Markdown', 'a.html', 'a.HTM', 'a.txt', 'a.md.txt', 'md', 'a.mdx'].map(name => docFormat(name)),
    ['markdown', 'markdown', 'markdown', 'html', 'html', null, null, null, null]);
});

test('LOOM_DOC_ROOT containment compares path components, never a string prefix', () => {
  assert.equal(insideRoot('/a/reports/x.md', '/a/reports', 'linux'), true);
  assert.equal(insideRoot('/a/reports/sub/deep/x.md', '/a/reports', 'linux'), true);
  assert.equal(insideRoot('/a/reports/..x.md', '/a/reports', 'linux'), true, 'a name that starts with two dots');
  assert.equal(insideRoot('/a/reports2/x.md', '/a/reports', 'linux'), false);
  assert.equal(insideRoot('/a/rep/x.md', '/a/reports', 'linux'), false);
  assert.equal(insideRoot('/a/x.md', '/a/reports', 'linux'), false);
  assert.equal(insideRoot('/a/reports', '/a/reports', 'linux'), false);
  assert.equal(insideRoot('C:\\Reports\\x.md', 'c:\\reports', 'win32'), true);
  assert.equal(insideRoot('C:\\reports2\\x.md', 'C:\\reports', 'win32'), false);
  assert.equal(insideRoot('D:\\reports\\x.md', 'C:\\reports', 'win32'), false);
});

// ---- 1. open and reuse ------------------------------------------------------------------------

test('1 a named agent opens a report: 201, the ID on stdout, running, ok at version 1; reuse by path, link or relative path', async context => {
  const org = await serve(context);
  const dir = scratchDir(context, 'loom-doc-');
  const file = reportIn(dir);
  const alice = org.cliEnv('alice');
  const opened = await cli(['open', 'doc', file, '--name', 'test-report', '--group', 'fw'], alice);
  assert.equal(opened.code, 0, opened.err);
  assert.match(opened.out, /^[1-9][0-9]*\n$/);
  const id = Number(opened.out);
  const pane = org.ws.get(id);
  await settle(pane.session);
  const size = readFileSync(file).length;
  const view = org.view(id);
  assert.deepEqual([view.kind, view.status, view.title, view.purpose, view.group, view.createdByAgent], ['doc', 'running', 'report.md', 'test-report', 'fw', 'alice']);
  assert.deepEqual(view.doc, { path: realpathSync.native(file), fileName: 'report.md', format: 'markdown', version: 1, state: 'ok', size,
    mtimeMs: view.doc.mtimeMs, readAt: org.clock.now, stale: false });
  assert.equal(typeof view.doc.mtimeMs, 'number');
  assert.deepEqual(org.timers.delays(), [CHECK_MS], 'one watcher, checking again in about a second');

  // The same purpose by the relative path from the report folder, the real path, and a link to it.
  const relative = await cli(['open', 'doc', 'report.md', '--name', 'test-report', '--group', 'fw'], alice, dir);
  assert.equal(relative.code, 0, relative.err);
  assert.equal(Number(relative.out), id);
  assert.match(relative.err, /reused pane \d+/);
  assert.equal((await org.api('/panes', { method: 'POST', role: 'alice', body: docOpen(realpathSync.native(file)) })).pane.id, id);
  if (links) {
    symlinkSync(file, join(dir, 'latest.md'));
    const linked = await org.api('/panes', { method: 'POST', role: 'alice', body: docOpen(join(dir, 'latest.md')) });
    assert.deepEqual([linked.reused, linked.pane.id], [true, id], 'a link to the same file is the same document');
  }
  assert.equal(org.timers.count, 1, 'reuse starts no second watcher');

  // Another file under the same purpose: 409 spec_mismatch, CLI exit 3; the pane stays.
  const other = reportIn(dir, 'other.md');
  const mismatch = await org.api('/panes', { method: 'POST', role: 'alice', body: docOpen(other), status: 409 });
  assert.equal(mismatch.reason, 'spec_mismatch');
  assert.equal((await cli(['open', 'doc', other, '--name', 'test-report', '--group', 'fw'], alice)).code, 3);
  assert.equal((await org.api('/panes', { method: 'POST', role: 'alice', body: { kind: 'shell', name: 'test-report', group: 'fw' }, status: 409 })).reason,
    'spec_mismatch', 'a shell under a document purpose');
  assert.deepEqual(org.ws.list().map(entry => entry.id), [id]);

  // Two opens of one new key at once: one 201, one 200, one pane run, one more watcher.
  const post = () => socketRequest(org.socket, '/api/panes', { method: 'POST', headers: { 'X-Loom-Agent': 'alice', 'Content-Type': 'application/json' },
    body: JSON.stringify(docOpen(other, 'other-report')) });
  const replies = await Promise.all([post(), post()]);
  assert.deepEqual(replies.map(reply => reply.status).sort(), [200, 201]);
  const [a, b] = replies.map(reply => JSON.parse(reply.text).pane);
  assert.deepEqual([a.id, a.run], [b.id, b.run]);
  await settle(org.ws.get(a.id).session);
  assert.equal(org.timers.count, 2, 'one watcher per document pane');
});

test('1 strict needs a purpose and a group; compat opens unnamed documents; reuse at the agent limit', async context => {
  const dir = scratchDir(context, 'loom-doc-');
  const file = reportIn(dir);
  const strict = await serve(context, { workspace: { maxAgentPanes: 1 } });
  const alice = strict.cliEnv('alice');
  const unnamed = await cli(['open', 'doc', file, '--group', 'fw'], alice);
  assert.equal(unnamed.code, 2, unnamed.err);
  assert.match(unnamed.err, /purpose/);
  assert.equal((await strict.api('/panes', { method: 'POST', role: 'alice', body: { kind: 'doc', target: file, name: 'test-report' }, status: 400 })).reason,
    'group_required');
  assert.equal((await strict.api('/panes', { method: 'POST', role: 'agent', body: docOpen(file), status: 400 })).reason, 'agent_name_required');
  assert.deepEqual(strict.ws.list(), []);
  const first = await strict.api('/panes', { method: 'POST', role: 'alice', body: docOpen(file), status: 201 });
  const limit = await strict.api('/panes', { method: 'POST', role: 'alice', body: docOpen(file, 'second-report'), status: 429 });
  assert.equal(limit.reason, 'agent_limit');
  assert.equal((await strict.api('/panes', { method: 'POST', role: 'alice', body: docOpen(file) })).pane.id, first.pane.id, 'reuse at the limit');

  const compat = await serve(context, { workspace: { policy: 'compat' } });
  const ids = [];
  for (let round = 0; round < 2; round++) {
    const result = await cli(['open', 'doc', file], compat.cliEnv(null));
    assert.equal(result.code, 0, result.err);
    ids.push(Number(result.out));
  }
  assert.notEqual(ids[0], ids[1], 'an unnamed open is a new pane each time');
  for (const id of ids) await settle(compat.ws.get(id).session);
  assert.deepEqual(ids.map(id => compat.view(id).doc.state), ['ok', 'ok']);
  // The user opens a document too (the API; the window's open control is for later).
  const users = await compat.api('/panes', { method: 'POST', body: { kind: 'doc', target: file }, status: 201 });
  assert.equal(users.pane.createdBy, 'human');
});

// ---- 2. path refusals and LOOM_DOC_ROOT -------------------------------------------------------

test('2 files that cannot be documents open nothing: a reason each, no pane, no watcher, the purpose stays free', async context => {
  const { ws, timers } = docWorkspace();
  const dir = scratchDir(context, 'loom-doc-');
  const exact = join(dir, 'exact.md');
  writeFileSync(exact, Buffer.alloc(DOC_MAX_BYTES, 0x61));
  const over = join(dir, 'over.md');
  writeFileSync(over, Buffer.alloc(DOC_MAX_BYTES + 1, 0x61));
  mkdirSync(join(dir, 'r.md'));
  writeFileSync(join(dir, 'notes.txt'), 'notes');
  const refusals = [
    [over, 'doc_too_large'], [join(dir, 'r.md'), 'doc_not_file'], [join(dir, 'notes.txt'), 'doc_type'], [join(dir, 'missing.md'), 'doc_missing'],
    ['report.md', 'doc_path'], [join(dir, 'a\nb.md'), 'doc_path'], ['', 'doc_path'], [undefined, 'doc_path'],
  ];
  if (links) {
    symlinkSync(join(dir, 'notes.txt'), join(dir, 'link.md'));
    refusals.push([join(dir, 'link.md'), 'doc_type']);
  }
  if (!windows) {
    assert.equal(spawnSync('mkfifo', [join(dir, 'pipe.md')]).status, 0, 'mkfifo');
    refusals.push([join(dir, 'pipe.md'), 'doc_not_file']);
  }
  for (const [target, reason] of refusals) {
    assert.throws(() => ws.acquire(docOpen(target), 'alice'), error => error.status === 400 && error.reason === reason
      && !String(error.message).includes(dir), JSON.stringify(target) + ' ' + reason);
  }
  assert.deepEqual([ws.list().length, timers.count], [0, 0], 'no pane and no watcher');
  const opened = ws.acquire(docOpen(exact), 'alice');
  assert.equal(opened.reused, false, 'the purpose was not held by a refused open');
  await settle(opened.pane.session);
  assert.deepEqual([opened.pane.session.view().state, opened.pane.session.view().size], ['ok', DOC_MAX_BYTES], 'exactly 1 MiB opens');

  // Upper-case extensions, spaces and Korean names.
  for (const [name, format] of [['REPORT.MD', 'markdown'], ['build report.Markdown', 'markdown'], ['빌드 결과.HTML', 'html'], ['x.Htm', 'html']]) {
    writeFileSync(join(dir, name), '# ok\n');
    const pane = ws.acquire(docOpen(join(dir, name), 'r-' + format + '-' + ws.list().length), 'alice').pane;
    await settle(pane.session);
    assert.deepEqual([pane.title, pane.session.view().format, pane.session.view().state], [name, format, 'ok'], name);
  }
});

test('2 LOOM_DOC_ROOT allows its folder and subfolders by real path; not a similar prefix or a link out', async context => {
  const base = scratchDir(context, 'loom-docroot-');
  mkdirSync(join(base, 'reports', 'sub'), { recursive: true });
  mkdirSync(join(base, 'reports2'));
  for (const name of ['reports/top.md', 'reports/sub/deep.md', 'reports2/near.md', 'outside.md']) writeFileSync(join(base, name), '# ' + name + '\n');
  const root = resolveDocRoot(join(base, 'reports'));
  assert.equal(root, realpathSync.native(join(base, 'reports')), 'resolved once, through any link (macOS: /var -> /private/var)');
  const { ws } = docWorkspace({ workspace: { docRoot: root } });
  assert.equal(ws.organization().docRoot, root);
  for (const name of ['reports/top.md', 'reports/sub/deep.md']) {
    const pane = ws.acquire(docOpen(join(base, name), 'r' + ws.list().length), 'alice').pane;
    await settle(pane.session);
    assert.equal(pane.session.view().state, 'ok', name);
  }
  const denied = [join(base, 'reports2', 'near.md'), join(base, 'outside.md'), join(base, 'reports', '..', 'outside.md')];
  if (links) {
    symlinkSync(join(base, 'outside.md'), join(base, 'reports', 'escape.md'));
    denied.push(join(base, 'reports', 'escape.md'));
  }
  for (const target of denied) {
    assert.throws(() => ws.acquire(docOpen(target, 'denied'), 'alice'), error => error.status === 400 && error.reason === 'doc_denied', target);
  }
  assert.equal(ws.list().length, 2);

  // The setting: absolute, existing, a folder; empty is unset. serverConfig reads it once.
  assert.equal(resolveDocRoot(''), null);
  assert.equal(resolveDocRoot(undefined), null);
  for (const bad of ['reports', join(base, 'none'), join(base, 'outside.md'), join(base, 'a\nb')]) assert.throws(() => resolveDocRoot(bad), /LOOM_DOC_ROOT/, bad);
  const config = env => serverConfig({ LOOM_PORT: '0', LOOM_SESSION_FILE: join(base, 's.json'), ...env });
  assert.equal(config({ LOOM_DOC_ROOT: join(base, 'reports') }).docRoot, root);
  assert.equal(config({ LOOM_DOC_ROOT: '' }).docRoot, null);
  assert.throws(() => config({ LOOM_DOC_ROOT: join(base, 'none') }), /LOOM_DOC_ROOT/);
});

// ---- 3. updates (injected clock and timers) ---------------------------------------------------

test('3 an edit or an atomic replace is read on the stable tick (+1); the same content again is +0', async context => {
  const { ws, timers, clock, tick } = docWorkspace();
  const dir = scratchDir(context, 'loom-doc-');
  const file = join(dir, 'report.md');
  writeFileSync(file, 'v1\n');
  const pane = ws.acquire(docOpen(file), 'alice').pane;
  assert.equal(pane.session.view().state, 'loading', 'reading starts after the pane is registered');
  await settle(pane.session);
  const state = () => { const { version, state: now, stale } = pane.session.view(); return [version, now, stale, pane.session.snapshot().text]; };
  assert.deepEqual(state(), [1, 'ok', false, 'v1\n']);

  writeFileSync(file, 'version two\n');
  clock.now += 1000;
  await tick(pane); // the check sees new metadata and waits for it to hold still
  assert.deepEqual([state()[0], timers.delays()], [1, [STABLE_MS]]);
  await tick(pane); // unchanged for 150 ms: read
  assert.deepEqual(state(), [2, 'ok', false, 'version two\n']);
  assert.equal(pane.session.view().readAt, clock.now);
  assert.deepEqual(timers.delays(), [CHECK_MS]);

  writeFileSync(file, 'version two\n'); // saved again, same content
  await tick(pane);
  await tick(pane);
  assert.deepEqual(state(), [2, 'ok', false, 'version two\n'], 'no new version');

  const temporary = join(dir, '.report.md.tmp');
  writeFileSync(temporary, 'version three\n');
  renameSync(temporary, file);
  await tick(pane);
  await tick(pane);
  assert.deepEqual(state(), [3, 'ok', false, 'version three\n']);

  const notices = pane.output.read(0).data;
  assert.match(notices, /\[loom\] doc v1 ok 3 bytes/);
  assert.match(notices, /\[loom\] doc v2 ok 12 bytes/);
  assert.match(notices, /\[loom\] doc v3 ok 14 bytes/);
  assert.equal((notices.match(/\[loom\] doc v/g) ?? []).length, 3, 'one notice per version');
  assert.ok(!notices.includes('report.md') && !notices.includes('version'), 'no file name and no content in notices');
});

test('3 a change that keeps size and times is read on the 30th quiet check', async context => {
  // lstat, stat and the handle's stat report fixed times, as on a file system with coarse timestamps.
  const freeze = stats => Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { mtimeMs: 1, ctimeMs: 1 });
  const fs = {
    ...fsPromises,
    lstat: async path => freeze(await fsPromises.lstat(path)),
    stat: async path => freeze(await fsPromises.stat(path)),
    open: async (path, flags) => {
      const handle = await fsPromises.open(path, flags);
      return { stat: async () => freeze(await handle.stat()), read: (...args) => handle.read(...args), close: () => handle.close() };
    },
  };
  const { ws, tick } = docWorkspace({ fs });
  const dir = scratchDir(context, 'loom-doc-');
  const file = join(dir, 'report.md');
  writeFileSync(file, 'AAAA\n');
  const pane = ws.acquire(docOpen(file), 'alice').pane;
  await settle(pane.session);
  writeFileSync(file, 'BBBB\n');
  for (let check = 1; check < RECHECK_EVERY; check++) {
    await tick(pane);
    assert.equal(pane.session.view().version, 1, 'check ' + check);
  }
  await tick(pane);
  assert.deepEqual([pane.session.view().version, pane.session.snapshot().text], [2, 'BBBB\n']);
});

// fs whose handle reads first call `hook` (once), to change the file while it is being read.
function hookedFs() {
  const control = { hook: null };
  control.fs = {
    ...fsPromises,
    open: async (path, flags) => {
      const handle = await fsPromises.open(path, flags);
      return {
        stat: () => handle.stat(),
        close: () => handle.close(),
        read: async (...args) => {
          const hook = control.hook;
          control.hook = null;
          if (hook) await hook();
          return handle.read(...args);
        },
      };
    },
  };
  return control;
}

test('3 a read that saw the file change is dropped; the pane converges on the final content', async context => {
  const control = hookedFs();
  const { ws, tick } = docWorkspace({ fs: control.fs });
  const dir = scratchDir(context, 'loom-doc-');
  const file = join(dir, 'report.md');
  writeFileSync(file, 'first\n');
  const pane = ws.acquire(docOpen(file), 'alice').pane;
  await settle(pane.session);
  writeFileSync(file, 'half written\n');
  control.hook = () => writeFileSync(file, 'final, longer content\n'); // a write lands mid-read
  await tick(pane);
  await tick(pane);
  assert.deepEqual([pane.session.view().version, pane.session.stats().discarded], [1, 1], 'the torn read was dropped');
  await tick(pane);
  assert.deepEqual([pane.session.view().version, pane.session.snapshot().text], [2, 'final, longer content\n']);
  assert.ok(!pane.output.read(0).data.includes('v3'));
});

// fs whose handle reads wait at a gate the test opens.
function gatedFs() {
  const control = { gate: null };
  control.close = () => { const gate = control.gate; control.gate = null; gate?.open(); };
  control.arm = () => {
    let open;
    let reached;
    const opened = new Promise(resolve => { open = resolve; });
    control.reached = new Promise(resolve => { reached = resolve; });
    control.gate = { open, wait: () => { reached(); return opened; } };
  };
  control.fs = {
    ...fsPromises,
    open: async (path, flags) => {
      const handle = await fsPromises.open(path, flags);
      return {
        stat: () => handle.stat(),
        close: () => handle.close(),
        read: async (...args) => { if (control.gate) await control.gate.wait(); return handle.read(...args); },
      };
    },
  };
  return control;
}

test('3 a read that finishes after the file was replaced does not publish the old content', {
  // Windows refuses to rename over a file that is open (EPERM), so this race cannot happen there.
  skip: process.platform === 'win32' && 'Windows does not rename over an open file',
}, async context => {
  const control = gatedFs();
  const { ws, timers, tick } = docWorkspace({ fs: control.fs });
  const dir = scratchDir(context, 'loom-doc-');
  const file = join(dir, 'report.md');
  writeFileSync(file, 'old\n');
  const pane = ws.acquire(docOpen(file), 'alice').pane;
  await settle(pane.session);
  writeFileSync(file, 'edited\n');
  await tick(pane); // change seen
  control.arm();
  timers.fire(); // stable: the read starts and waits at the gate
  await control.reached;
  const temporary = join(dir, 'report.md.tmp');
  writeFileSync(temporary, 'new content\n');
  renameSync(temporary, file); // replaced while the old file is being read
  control.close();
  await settle(pane.session);
  assert.equal(pane.session.view().version, 1, 'the late read of the replaced file published nothing');
  await tick(pane);
  assert.deepEqual([pane.session.view().version, pane.session.snapshot().text], [2, 'new content\n']);
});

// ---- 4. error states (I3) ---------------------------------------------------------------------

test('4 missing and too large keep the last content (stale); a folder clears it; recovery is ok in the same run', async context => {
  const { ws, clock, tick } = docWorkspace();
  const dir = scratchDir(context, 'loom-doc-');
  const file = join(dir, 'report.md');
  writeFileSync(file, 'good\n');
  const pane = ws.acquire(docOpen(file), 'alice').pane;
  const { id, run } = pane;
  await settle(pane.session);
  const readAt = pane.session.view().readAt;
  const state = () => {
    const view = pane.session.view();
    const snapshot = pane.session.snapshot();
    return { version: view.version, state: view.state, stale: view.stale, readAt: view.readAt, text: snapshot.text, same: snapshot.stale === view.stale };
  };
  const twice = async () => { clock.now += 1000; await tick(pane); await tick(pane); };

  rmSync(file);
  await twice();
  assert.deepEqual(state(), { version: 2, state: 'missing', stale: true, readAt, text: 'good\n', same: true });
  assert.equal(pane.session.view().size, null);
  await tick(pane); // the same error again
  assert.equal(state().version, 2);

  writeFileSync(file, Buffer.alloc(DOC_MAX_BYTES + 1, 0x62));
  await twice();
  assert.deepEqual(state(), { version: 3, state: 'too_large', stale: true, readAt, text: 'good\n', same: true });
  assert.equal(pane.session.view().size, DOC_MAX_BYTES + 1);

  rmSync(file);
  mkdirSync(file);
  await twice();
  assert.deepEqual(state(), { version: 4, state: 'not_file', stale: false, readAt: null, text: '', same: true });

  rmSync(file, { recursive: true });
  writeFileSync(file, 'better\n');
  await twice();
  assert.deepEqual(state(), { version: 5, state: 'ok', stale: false, readAt: clock.now, text: 'better\n', same: true });
  assert.deepEqual([ws.get(id).run, ws.get(id).status], [run, 'running'], 'same pane run');

  if (links) {
    writeFileSync(join(dir, 'notes.txt'), 'notes\n');
    rmSync(file);
    symlinkSync(join(dir, 'notes.txt'), file);
    await twice();
    assert.deepEqual([state().state, state().text, state().stale], ['type', '', false], 'now a link to a .txt file');
  }
  const notices = pane.output.read(0).data;
  for (const line of ['doc v2 missing 0 bytes', 'doc v3 too_large ' + (DOC_MAX_BYTES + 1) + ' bytes', 'doc v4 not_file 0 bytes', 'doc v5 ok 7 bytes']) {
    assert.ok(notices.includes(line), line);
  }
});

test('4 a document replaced by a link out of LOOM_DOC_ROOT is denied and cleared', { skip: !links && 'symbolic links' }, async context => {
  const base = scratchDir(context, 'loom-docroot-');
  mkdirSync(join(base, 'reports'));
  writeFileSync(join(base, 'outside.md'), 'SECRET_OUTSIDE\n');
  const file = join(base, 'reports', 'report.md');
  writeFileSync(file, 'inside\n');
  const { ws, tick } = docWorkspace({ workspace: { docRoot: resolveDocRoot(join(base, 'reports')) } });
  const pane = ws.acquire(docOpen(file), 'alice').pane;
  await settle(pane.session);
  rmSync(file);
  symlinkSync(join(base, 'outside.md'), file);
  await tick(pane);
  await tick(pane);
  assert.deepEqual([pane.session.view().state, pane.session.snapshot().text], ['denied', '']);
  assert.ok(!pane.output.read(0).data.includes('SECRET_OUTSIDE'));
});

// ---- 5. snapshot API --------------------------------------------------------------------------

test('5 GET /api/panes/ID/doc serves the text to the user and agents; guards, 404, 409, 405; no text in lists or notices', async context => {
  const org = await serve(context);
  const dir = scratchDir(context, 'loom-doc-');
  const source = readFileSync(join(FIXTURES, 'report.html'));
  const name = '[loom] doc v9 ok 0 bytes FAKE-LOG.html'; // a file name that looks like a notice
  const file = join(dir, name);
  writeFileSync(file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), source]));
  const { pane } = await org.api('/panes', { method: 'POST', role: 'alice', body: docOpen(file), status: 201 });
  await settle(org.ws.get(pane.id).session);
  const path = '/panes/' + pane.id + '/doc?run=' + pane.run;
  const expected = { run: pane.run, version: 1, format: 'html', state: 'ok', stale: false, readAt: org.clock.now, text: source.toString('utf8') };
  for (const role of ['human', 'alice', 'bob', 'agent']) assert.deepEqual(await org.api(path, { role }), expected, role);
  const reply = await rawRequest(org.port, { path: '/api' + path, headers: { Authorization: 'Bearer ' + org.human } });
  assert.equal(reply.status, 200);
  assert.deepEqual([reply.headers['cache-control'], reply.headers['x-content-type-options'], reply.headers['content-type']],
    ['no-store', 'nosniff', 'application/json; charset=utf-8']);

  assert.equal((await rawRequest(org.port, { path: '/api' + path })).status, 401);
  assert.equal((await rawRequest(org.port, { path: '/api' + path, headers: { Authorization: 'Bearer ' + org.human, Origin: 'http://evil.invalid' } })).status, 403);
  const shell = await org.api('/panes', { method: 'POST', body: { kind: 'shell' }, status: 201 });
  await org.api('/panes/' + shell.pane.id + '/doc?run=' + shell.pane.run, { status: 404 });
  await org.api('/panes/999/doc?run=x', { status: 404 });
  assert.equal((await org.api('/panes/' + pane.id + '/doc?run=' + pane.run + 'x', { status: 409 })).reason, 'run_changed');
  await org.api('/panes/' + pane.id + '/doc', { status: 400 });
  await org.api(path, { method: 'POST', body: {}, status: 405 });
  await org.api(path, { method: 'DELETE', status: 405 });
  const redirected = await org.api(path + '&path=' + encodeURIComponent(join(FIXTURES, 'report.md')), { role: 'alice' });
  assert.deepEqual(redirected, expected, 'the query cannot name another file');
  assert.equal((await rawRequest(org.port, { path: '/' + encodeURIComponent(name), headers: { Authorization: 'Bearer ' + org.human } })).status, 404,
    'no static path serves documents');

  const listed = JSON.stringify((await org.api('/panes')).panes);
  assert.ok(!listed.includes('FAIL test_uart_rx') && !listed.includes('"text"'), 'no text in the list');
  const notices = org.ws.get(pane.id).output.read(0).data;
  assert.equal(notices, '\r\n\x1b[2m[loom] doc v1 ok ' + (source.length + 3) + ' bytes\x1b[0m\r\n', 'only version, state and bytes');
  assert.ok(!notices.includes('FAKE-LOG') && !notices.includes(dir));

  if (!windows) {
    writeFileSync(join(dir, 'evil\n[loom] fake.md'), 'x');
    const refused = await org.api('/panes', { method: 'POST', role: 'alice', body: docOpen(join(dir, 'evil\n[loom] fake.md'), 'evil'), status: 400 });
    assert.equal(refused.reason, 'doc_path', 'a control character in the path');
  }
});

// ---- 6. input, rename and tidy ----------------------------------------------------------------

test('6 a document takes no input: take exit 1, send and run exit 3, API 403; the lease is unchanged; rename shows a name only', async context => {
  const org = await serve(context);
  const dir = scratchDir(context, 'loom-doc-');
  const file = reportIn(dir);
  const alice = org.cliEnv('alice');
  const id = Number((await cli(['open', 'doc', file, '--name', 'test-report', '--group', 'fw'], alice)).out);
  await settle(org.ws.get(id).session);
  const before = org.view(id);
  const take = await cli(['take', String(id)], alice);
  assert.equal(take.code, 1, take.err);
  assert.match(take.err, /read-only/);
  for (const args of [['send', String(id), 'x'], ['send', String(id), '--key', 'enter'], ['run', String(id), 'ls']]) {
    const result = await cli(args, alice);
    assert.equal(result.code, 3, args.join(' ') + ': ' + result.err);
    assert.match(result.err, /read-only/);
  }
  for (const role of ['human', 'alice', 'bob']) {
    await org.api('/panes/' + id + '/control', { method: 'POST', role, body: { action: 'take' }, status: 403 });
    await org.api('/panes/' + id + '/input', { method: 'POST', role, body: { data: 'x', generation: before.generation }, status: 403 });
  }
  assert.deepEqual(org.view(id), before, 'owner, generation, dirty and input revision unchanged');

  const renamed = await cli(['rename', String(id), 'build-summary'], alice);
  assert.equal(renamed.code, 0, renamed.err);
  const after = org.view(id);
  assert.deepEqual([after.name, after.purpose, after.title, after.doc.path], ['build-summary', 'test-report', 'report.md', before.doc.path]);

  const details = await cli(['list', '--kind', 'doc', '--details'], alice);
  assert.equal(details.out, [id, 'doc', 'running', 'input:free', 'by:alice', '-', 'group:fw', 'report.md', 'name:build-summary', 'purpose:test-report',
    'doc:ok v1'].join('\t') + '\n');
  assert.equal((await cli(['list', '--kind', 'shell'], alice)).out, '');
  assert.equal((await cli(['list', '--kind', 'doc', '--json'], alice)).out, JSON.stringify([after], null, 2) + '\n');
});

test('6 tidy offers a running document as idle_doc; another agent\'s watch and the user\'s name keep it; apply closes only the pairs given', async context => {
  const org = await serve(context);
  const dir = scratchDir(context, 'loom-doc-');
  const env = org.cliEnv('alice');
  const open = async name => {
    const pane = org.ws.acquire(docOpen(reportIn(dir, name + '.md'), name), 'alice').pane;
    await settle(pane.session);
    return pane;
  };
  const idle = await open('build-summary');
  const watched = await open('test-results');
  const named = await open('log-analysis');
  const spare = await open('plan-notes');
  org.ws.watch([watched.id], 'bob');
  org.ws.rename(named.id, 'human', { run: named.run, name: '분석 결과' });
  const preview = await cli(['tidy', '--group', 'fw', '--json'], env);
  const reply = JSON.parse(preview.out);
  assert.deepEqual(reply.candidates.map(entry => [entry.id, entry.reason]), [[idle.id, 'idle_doc'], [spare.id, 'idle_doc']]);
  assert.deepEqual(reply.kept.map(entry => [entry.id, entry.reason]), [[watched.id, 'watched'], [named.id, 'name_locked']]);
  assert.equal(org.timers.count, 4);
  const applied = await cli(['tidy', '--group', 'fw', '--apply', idle.id + ':' + idle.run, watched.id + ':' + watched.run], env);
  assert.equal(applied.code, 0, applied.err);
  assert.equal(applied.out, 'closed\t' + idle.id + ':' + idle.run + '\tbuild-summary\nkept\t' + watched.id + ':' + watched.run + '\ttest-results\n');
  assert.deepEqual(org.ws.list().map(pane => pane.id), [watched.id, named.id, spare.id], 'only the pair that still qualified closed');
  assert.deepEqual(idle.session.stats(), { timers: 0, handles: 0, busy: false, discarded: 0 });
  assert.equal(org.timers.count, 3, 'its watcher timer is gone');
});

// ---- 7. lifetime ------------------------------------------------------------------------------

test('7 close, closeAll and a server stop leave no timer, handle or step; a late read publishes nothing', async context => {
  const control = gatedFs();
  const { ws, timers, tick } = docWorkspace({ fs: control.fs });
  const dir = scratchDir(context, 'loom-doc-');
  const file = reportIn(dir);
  const pane = ws.acquire(docOpen(file), 'alice').pane;
  await settle(pane.session);
  writeFileSync(file, 'changed\n');
  await tick(pane);
  control.arm();
  timers.fire();
  await control.reached; // a read holds an open handle
  assert.deepEqual([pane.session.stats().handles, pane.session.stats().busy], [1, true]);
  const notices = pane.output.read(0).data;
  ws.close(pane.id, 'alice');
  control.close();
  await settle(pane.session);
  assert.deepEqual(pane.session.stats(), { timers: 0, handles: 0, busy: false, discarded: 0 });
  assert.deepEqual([pane.session.view().version, timers.count, pane.output.read(0).data], [1, 0, notices], 'nothing published after close');

  const others = [reportIn(dir, 'a.md'), reportIn(dir, 'b.md')].map((path, index) => ws.acquire(docOpen(path, 'r' + index), 'alice').pane);
  for (const other of others) await settle(other.session);
  assert.equal(timers.count, 2);
  ws.closeAll();
  assert.equal(timers.count, 0);
  for (const other of others) assert.deepEqual(other.session.stats(), { timers: 0, handles: 0, busy: false, discarded: 0 });

  // A real server with real timers and LOOM_DOC_ROOT: organization reports both; stop clears the watcher.
  const runtime = scratchDir(context, 'loom-docsrv-');
  const running = await startServer({ LOOM_PORT: '0', LOOM_SESSION_FILE: join(runtime, 's.json'), LOOM_DEFAULT_SHELL: '0',
    LOOM_CAPTURE_DIR: join(runtime, 'captures'), LOOM_BROWSER_TOKEN: randomBytes(24).toString('hex'), LOOM_DOC_ROOT: dir }, { log: () => {} });
  let stopped = false;
  context.after(() => (stopped ? undefined : running.stop()));
  assert.deepEqual([running.workspace.organization().kinds.includes('doc'), running.workspace.organization().docRoot], [true, realpathSync.native(dir)]);
  const served = running.workspace.acquire(docOpen(file), 'alice').pane;
  await settle(served.session);
  assert.equal(served.session.stats().timers, 1);
  await running.stop();
  stopped = true;
  assert.deepEqual(served.session.stats(), { timers: 0, handles: 0, busy: false, discarded: 0 });
});

// ---- 8. feature check -------------------------------------------------------------------------

test('8 open doc asks the server first: no kinds, no doc or no organization is exit 1 with nothing sent', async context => {
  const dir = scratchDir(context, 'loom-doc-');
  const file = reportIn(dir);
  const requests = [];
  let organization = null;
  const old = await fakeAgentSocket(context, (req, res) => {
    requests.push(req.method + ' ' + req.url);
    if (req.url === '/api/organization' && organization) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(organization));
    }
    if (req.url === '/api/panes' && req.method === 'POST') {
      res.writeHead(201, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ pane: { id: 7, kind: 'doc' } }));
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });
  const env = { LOOM_SESSION_FILE: old.sessionFile, LOOM_AGENT: 'alice' };
  for (const reply of [null, { version: 1, policy: 'strict', maxAgentPanes: 8, maxPanes: 64 }, { version: 1, policy: 'compat', kinds: ['shell', 'eth'] },
    { version: 1, kinds: 'doc' }, { version: 2, kinds: ['doc'] }]) {
    organization = reply;
    for (const args of [['open', 'doc', file, '--name', 'test-report', '--group', 'fw'], ['open', 'doc', file]]) {
      requests.length = 0;
      const result = await cli(args, env);
      assert.equal(result.code, 1, JSON.stringify(reply) + ' ' + args.join(' '));
      assert.match(result.err, /update Loom and restart it/);
      assert.deepEqual(requests, ['GET /api/organization'], 'no POST');
    }
  }
  organization = null;
  requests.length = 0;
  assert.equal((await cli(['open', 'shell'], env)).code, 0, 'other unnamed opens still work on an old server');
  assert.deepEqual(requests, ['POST /api/panes'], 'without a feature request');

  // Usage errors before any request: no file, two files, another extension, options of other kinds.
  requests.length = 0;
  for (const args of [['open', 'doc'], ['open', 'doc', 'a.md', 'b.md'], ['open', 'doc', 'notes.txt'], ['open', 'doc', 'report.md.bak'],
    ['open', 'doc', 'r.md', '--baud', '9600'], ['open', 'doc', 'r.md', '--filter', 'udp'], ['list', '--kind', 'docs']]) {
    const result = await cli(args, env);
    assert.equal(result.code, 2, args.join(' ') + ': ' + result.err);
  }
  assert.deepEqual(requests, []);

  // A new server: kinds and docRoot; a refused file is exit 1.
  const org = await serve(context);
  const info = await org.api('/organization', { role: 'alice' });
  assert.deepEqual([info.kinds, info.docRoot], [['shell', 'ssh', 'uart', 'can', 'eth', 'doc'], null]);
  const missing = await cli(['open', 'doc', join(dir, 'missing.md'), '--name', 'test-report', '--group', 'fw'], org.cliEnv('alice'));
  assert.equal(missing.code, 1, missing.err);
  assert.match(missing.err, /No document file/);
  assert.deepEqual(org.ws.list(), []);
});

// ---- 9. generic names -------------------------------------------------------------------------

test('9 doc and document are generic names; test-report is not', async context => {
  const org = await serve(context);
  const dir = scratchDir(context, 'loom-doc-');
  const file = reportIn(dir);
  const alice = org.cliEnv('alice');
  for (const name of ['doc', 'document2', 'doc-1', 'document']) {
    const result = await cli(['open', 'doc', file, '--name', name, '--group', 'fw'], alice);
    assert.equal(result.code, 2, name + ': ' + result.err);
    assert.equal((await org.api('/panes', { method: 'POST', role: 'alice', body: docOpen(file, name), status: 400 })).reason, 'generic_name');
  }
  assert.deepEqual(org.ws.list(), []);
  const ok = await cli(['open', 'doc', file, '--name', 'test-report', '--group', 'fw'], alice);
  assert.equal(ok.code, 0, ok.err);
  await settle(org.ws.get(Number(ok.out)).session);
  assert.equal((await org.api('/panes', { method: 'POST', role: 'alice', body: { kind: 'shell', name: 'doc-review', group: 'fw' }, status: 201 })).pane.kind,
    'shell', 'names that only start with doc pass');
});

// ---- Fix 1 (review round 1): reproductions --------------------------------------------------------

// A copy of `stats` (same prototype, so isFile() and friends read the copied mode) with `patch` applied.
const restat = (stats, patch) => Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, patch);
const later = ms => new Promise(resolve => setTimeout(resolve, ms));
const KIND_BITS = 0o170000;

test('fix1 #1 a link that now leads to another document is not the pane it opened; the real path reuses without file access', { skip: !links && 'symbolic links' },
  async context => {
    const org = await serve(context);
    const dir = scratchDir(context, 'loom-doc-');
    const first = join(dir, 'a.md');
    writeFileSync(first, 'first report\n');
    const second = join(dir, 'b.md');
    writeFileSync(second, 'second report\n');
    const alias = join(dir, 'latest.md');
    symlinkSync(first, alias);
    const alice = org.cliEnv('alice');
    const opened = await cli(['open', 'doc', alias, '--name', 'test-report', '--group', 'fw'], alice);
    assert.equal(opened.code, 0, opened.err);
    const id = Number(opened.out);
    await settle(org.ws.get(id).session);
    rmSync(alias);
    symlinkSync(second, alias); // the same alias, now another eligible document
    const again = await cli(['open', 'doc', alias, '--name', 'test-report', '--group', 'fw'], alice);
    assert.equal(again.code, 3, again.err);
    assert.equal((await org.api('/panes', { method: 'POST', role: 'alice', body: docOpen(alias), status: 409 })).reason, 'spec_mismatch');
    assert.deepEqual(org.ws.list().map(pane => pane.id), [id]);
    assert.deepEqual([org.view(id).doc.path, org.ws.get(id).session.snapshot().text], [realpathSync.native(first), 'first report\n']);
    // The real path the pane holds is reused as it is, with no file access (even with the file gone).
    rmSync(first);
    const reused = await org.api('/panes', { method: 'POST', role: 'alice', body: docOpen(realpathSync.native(dir) + '/a.md') });
    assert.deepEqual([reused.reused, reused.pane.id], [true, id]);
  });

// fs whose handle stat (the second call, after the read) and lstat calls after a read can be patched once.
function patchedFs() {
  const control = { handleStat: null, afterRead: null, readDone: false };
  control.fs = {
    ...fsPromises,
    lstat: async path => {
      const stats = await fsPromises.lstat(path);
      if (!control.readDone || !control.afterRead) return stats;
      const patch = control.afterRead;
      control.afterRead = null;
      return restat(stats, patch(stats));
    },
    open: async (path, flags) => {
      const handle = await fsPromises.open(path, flags);
      let calls = 0;
      return {
        stat: async () => {
          const stats = await handle.stat();
          calls += 1;
          if (calls !== 2 || !control.handleStat) return stats;
          const patch = control.handleStat;
          control.handleStat = null;
          return restat(stats, patch(stats));
        },
        read: async (...args) => { const result = await handle.read(...args); control.readDone = true; return result; },
        close: () => handle.close(),
      };
    },
  };
  return control;
}

test('fix1 #2 the open check compares size and kind; a read whose handle or final path changed size, kind or times is dropped', async context => {
  const dir = scratchDir(context, 'loom-doc-');
  const file = join(dir, 'report.md');
  writeFileSync(file, 'one\n');
  const fstatWith = patch => ({ ...fsSync, fstatSync: fd => { const stats = fsSync.fstatSync(fd); return restat(stats, patch(stats)); } });
  for (const patch of [stats => ({ size: stats.size + 1 }), stats => ({ mode: (stats.mode & ~KIND_BITS) | 0o040000 })]) {
    assert.throws(() => checkDocFile(file, { fs: fstatWith(patch) }), error => error.status === 400 && error.reason === 'doc_not_file');
    const { ws, timers } = docWorkspace({ syncFs: fstatWith(patch) });
    assert.throws(() => ws.acquire(docOpen(file), 'alice'), error => error.status === 400 && error.reason === 'doc_not_file');
    assert.deepEqual([ws.list().length, timers.count], [0, 0]);
  }

  const control = patchedFs();
  const { ws, tick } = docWorkspace({ fs: control.fs });
  const pane = ws.acquire(docOpen(file), 'alice').pane;
  await settle(pane.session);
  let version = 1;
  const cases = [
    ['handle ctime', () => { control.handleStat = stats => ({ ctimeMs: stats.ctimeMs + 1 }); }],
    ['handle mtime', () => { control.handleStat = stats => ({ mtimeMs: stats.mtimeMs + 1 }); }],
    ['path size', () => { control.readDone = false; control.afterRead = stats => ({ size: stats.size + 1 }); }],
    ['path kind', () => { control.readDone = false; control.afterRead = stats => ({ mode: (stats.mode & ~KIND_BITS) | 0o040000 }); }],
    ['path ctime', () => { control.readDone = false; control.afterRead = stats => ({ ctimeMs: stats.ctimeMs + 1 }); }],
  ];
  for (const [what, arm] of cases) {
    const text = 'content for ' + what + '\n';
    writeFileSync(file, text);
    await tick(pane); // the change is seen
    const discarded = pane.session.stats().discarded;
    arm();
    await tick(pane); // the read sees the patched metadata
    assert.deepEqual([pane.session.view().version, pane.session.stats().discarded], [version, discarded + 1], what + ': dropped, nothing published');
    await tick(pane); // retried
    version += 1;
    assert.deepEqual([pane.session.view().version, pane.session.snapshot().text], [version, text], what + ': read again');
  }
});

test('fix1 #3 close, closeAll, DELETE, tidy apply and a server stop complete only once the read in progress has let go of its file', async context => {
  const dir = scratchDir(context, 'loom-doc-');
  const file = reportIn(dir);
  const done = promise => { const state = { done: false }; state.promise = Promise.resolve(promise).then(() => { state.done = true; }); return state; };
  const clean = { timers: 0, handles: 0, busy: false, discarded: 0 };

  // Workspace close and closeAll: unregistered at once, complete after the read.
  for (const how of ['close', 'closeAll']) {
    const control = gatedFs();
    const { ws, timers } = docWorkspace({ fs: control.fs });
    control.arm();
    const pane = ws.acquire(docOpen(file), 'alice').pane;
    await control.reached; // the first read holds its handle
    const closing = done(how === 'close' ? ws.close(pane.id, 'alice') : ws.closeAll());
    assert.deepEqual([ws.list().length, timers.count], [0, 0], how + ': gone from the list, no timer');
    await later(30);
    assert.deepEqual([closing.done, pane.session.stats().handles], [false, 1], how + ': not complete while the handle is open');
    control.close();
    await closing.promise;
    assert.deepEqual(pane.session.stats(), clean, how);
    assert.equal(pane.session.view().version, 0, how + ': the late read published nothing');
  }

  // HTTP close and tidy apply answer once the read let go.
  for (const how of ['delete', 'tidy']) {
    const control = gatedFs();
    const org = await serve(context, { fs: control.fs });
    control.arm();
    const pane = org.ws.acquire(docOpen(file), 'alice').pane;
    await control.reached;
    const request = how === 'delete' ? org.api('/panes/' + pane.id, { method: 'DELETE', role: 'alice' })
      : org.api('/tidy', { method: 'POST', role: 'alice', body: { group: 'fw', apply: [{ id: pane.id, run: pane.run }] } });
    const replied = done(request);
    await later(50);
    assert.equal(replied.done, false, how + ': no reply while the handle is open');
    control.close();
    await replied.promise;
    assert.deepEqual(pane.session.stats(), clean, how);
  }

  // A server stop.
  const control = gatedFs();
  const runtime = scratchDir(context, 'loom-docsrv-');
  const running = await startServer({ LOOM_PORT: '0', LOOM_SESSION_FILE: join(runtime, 's.json'), LOOM_DEFAULT_SHELL: '0',
    LOOM_CAPTURE_DIR: join(runtime, 'captures'), LOOM_BROWSER_TOKEN: randomBytes(24).toString('hex') },
  { log: () => {}, transports: { docOptions: { fs: control.fs } } });
  context.after(() => { control.close(); return running.stop(); });
  control.arm();
  const served = running.workspace.acquire(docOpen(file), 'alice').pane;
  await control.reached;
  const stopping = done(running.stop());
  await later(50);
  assert.deepEqual([stopping.done, served.session.stats().handles], [false, 1], 'stop waits for the read');
  control.close();
  await stopping.promise;
  assert.deepEqual(served.session.stats(), clean, 'stop');
});

test('fix1 #4 on Windows the CLI refuses drive-relative, UNC, device, stream and reserved forms before it resolves FILE', async context => {
  const requests = [];
  const targets = [];
  const fake = await fakeAgentSocket(context, (req, res) => {
    requests.push(req.method + ' ' + req.url);
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      res.writeHead(req.method === 'POST' ? 201 : 200, { 'Content-Type': 'application/json' });
      if (req.method === 'POST') { targets.push(JSON.parse(body).target); return res.end(JSON.stringify({ pane: { id: 3, kind: 'doc' } })); }
      res.end(JSON.stringify({ version: 1, kinds: ['shell', 'ssh', 'uart', 'can', 'eth', 'doc'], docRoot: null }));
    });
  });
  const env = { LOOM_SESSION_FILE: fake.sessionFile, LOOM_AGENT: 'alice' };
  const open = (file, cwd, platform) => cli(['open', 'doc', file, '--name', 'test-report', '--group', 'fw'], env, cwd, { platform });
  for (const bad of ['C:r.md', 'C:reports\\r.md', '\\\\srv\\share\\r.md', '//srv/share/r.md', '\\\\?\\C:\\r.md', '\\\\.\\C:\\r.md', '//./C:/r.md',
    '\\r.md', '/r.md', 'r.md:x.md', 'C:\\r\\r.md:x.md', 'CON.md', 'reports\\nul.md', 'reports\\com1.html', 'reports.\\r.md', 'reports \\r.md',
    'a|b.md', 'a\u0007b.md']) {
    requests.length = 0;
    const result = await open(bad, 'C:\\work', 'win32');
    assert.equal(result.code, 2, JSON.stringify(bad) + ': ' + result.err);
    assert.deepEqual(requests, [], JSON.stringify(bad) + ': nothing sent');
  }
  for (const [given, sent] of [['reports\\r.md', 'C:\\work\\reports\\r.md'], ['reports/r.md', 'C:\\work\\reports\\r.md'], ['r.md', 'C:\\work\\r.md'],
    ['D:\\abs\\r.md', 'D:\\abs\\r.md'], ['..\\up\\r.html', 'C:\\up\\r.html']]) {
    targets.length = 0;
    const result = await open(given, 'C:\\work', 'win32');
    assert.equal(result.code, 0, given + ': ' + result.err);
    assert.deepEqual(targets, [sent], given);
  }
  targets.length = 0;
  assert.equal((await open('reports/r.md', '/work', 'linux')).code, 0);
  assert.equal((await open('/abs/r.md', '/work', 'linux')).code, 0);
  assert.deepEqual(targets, ['/work/reports/r.md', '/abs/r.md'], 'POSIX paths resolve from the directory as before');
});

test('fix1 #5 only the encoding BOM is removed; a U+FEFF that starts the text stays', async context => {
  const { ws } = docWorkspace();
  const dir = scratchDir(context, 'loom-doc-');
  const file = join(dir, 'report.html');
  const text = '\uFEFF<p>starts with a zero-width no-break space</p>\n';
  writeFileSync(file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')]));
  const pane = ws.acquire(docOpen(file), 'alice').pane;
  await settle(pane.session);
  assert.equal(pane.session.snapshot().text, text);
  const plain = join(dir, 'plain.md');
  writeFileSync(plain, text);
  const other = ws.acquire(docOpen(plain, 'plain-report'), 'alice').pane;
  await settle(other.session);
  assert.equal(other.session.snapshot().text, text.slice(1), 'without a second BOM, the first one is the encoding mark');
});

test('fix1 #6 a document whose path now leads to the other format is type (cleared); the same format with another extension reads',
  { skip: !links && 'symbolic links' }, async context => {
    const { ws, tick } = docWorkspace();
    const dir = scratchDir(context, 'loom-doc-');
    const file = join(dir, 'report.md');
    writeFileSync(file, '# markdown one\n');
    writeFileSync(join(dir, 'b.html'), '<p>html</p>\n');
    writeFileSync(join(dir, 'c.markdown'), '# markdown two\n');
    const pane = ws.acquire(docOpen(file), 'alice').pane;
    const { run } = pane;
    await settle(pane.session);
    const state = () => [pane.session.view().state, pane.session.snapshot().format, pane.session.snapshot().text, pane.session.view().format];
    const relink = async target => { rmSync(file); symlinkSync(join(dir, target), file); await tick(pane); await tick(pane); };
    await relink('b.html');
    assert.deepEqual(state(), ['type', 'markdown', '', 'markdown'], 'HTML text is never served as Markdown');
    await relink('c.markdown');
    assert.deepEqual(state(), ['ok', 'markdown', '# markdown two\n', 'markdown']);
    assert.equal(ws.get(pane.id).run, run);
  });

test('fix1 #7 an open the file system refuses: permission is doc_denied, other path errors doc_path, a missing file doc_missing', async context => {
  const dir = scratchDir(context, 'loom-doc-');
  const file = reportIn(dir);
  const failing = (call, code) => {
    const fail = () => { throw Object.assign(new Error(code + ': ' + file), { code }); };
    if (call === 'realpathSync') return { ...fsSync, realpathSync: Object.assign(fail, { native: fail }) };
    return { ...fsSync, [call]: fail };
  };
  for (const [call, code, reason] of [['realpathSync', 'EACCES', 'doc_denied'], ['realpathSync', 'EPERM', 'doc_denied'],
    ['realpathSync', 'EIO', 'doc_path'], ['realpathSync', 'ELOOP', 'doc_path'], ['realpathSync', 'ENAMETOOLONG', 'doc_path'],
    ['realpathSync', 'ENOENT', 'doc_missing'], ['realpathSync', 'ENOTDIR', 'doc_missing'], ['lstatSync', 'EACCES', 'doc_denied'],
    ['lstatSync', 'EIO', 'doc_path'], ['openSync', 'EACCES', 'doc_denied'], ['openSync', 'EIO', 'doc_path']]) {
    const what = call + ' ' + code;
    assert.throws(() => checkDocFile(file, { fs: failing(call, code) }), error => error.status === 400 && error.reason === reason
      && !error.message.includes(dir), what);
    const { ws, timers } = docWorkspace({ syncFs: failing(call, code) });
    assert.throws(() => ws.acquire(docOpen(file), 'alice'), error => error.reason === reason, what);
    assert.deepEqual([ws.list().length, timers.count], [0, 0], what + ': no pane');
  }
  if (!windows && process.getuid?.() !== 0) {
    const locked = join(dir, 'locked.md');
    writeFileSync(locked, 'x');
    fsSync.chmodSync(locked, 0);
    assert.throws(() => checkDocFile(locked), error => error.reason === 'doc_denied', 'a real file without read permission');
  }
});

test('fix1 #8 a kinds list with anything but strings is a malformed reply: exit 1 and no POST', async context => {
  const dir = scratchDir(context, 'loom-doc-');
  const file = reportIn(dir);
  const requests = [];
  let kinds;
  const fake = await fakeAgentSocket(context, (req, res) => {
    requests.push(req.method + ' ' + req.url);
    res.writeHead(req.method === 'POST' ? 201 : 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(req.method === 'POST' ? { pane: { id: 4, kind: 'doc' } } : { version: 1, kinds }));
  });
  const env = { LOOM_SESSION_FILE: fake.sessionFile, LOOM_AGENT: 'alice' };
  for (const value of [['doc', 1], ['doc', null], ['shell', 'doc', {}], ['doc', ['x']], ['doc', true]]) {
    kinds = value;
    for (const args of [['open', 'doc', file, '--name', 'test-report', '--group', 'fw'], ['open', 'doc', file]]) {
      requests.length = 0;
      const result = await cli(args, env);
      assert.equal(result.code, 1, JSON.stringify(value) + ': ' + result.err);
      assert.match(result.err, /update Loom and restart it/);
      assert.deepEqual(requests, ['GET /api/organization'], JSON.stringify(value) + ': no POST');
    }
  }
  kinds = ['shell', 'doc'];
  requests.length = 0;
  assert.equal((await cli(['open', 'doc', file], env)).code, 0);
  assert.deepEqual(requests, ['GET /api/organization', 'POST /api/panes']);
  requests.length = 0;
  assert.equal((await cli(['open', 'shell'], env)).code, 0);
  assert.deepEqual(requests, ['POST /api/panes'], 'other kinds: no extra request');
});

// ---- Fix 2 (review round 2): reproductions --------------------------------------------------------

test('fix2 #1 an alias of the same real document is reused even when the file has grown past the open limit', { skip: !links && 'symbolic links' },
  async context => {
    const org = await serve(context);
    const dir = scratchDir(context, 'loom-doc-');
    const file = join(dir, 'a.md');
    writeFileSync(file, 'small report\n');
    const alias = join(dir, 'latest.md');
    symlinkSync(file, alias);
    const first = await org.api('/panes', { method: 'POST', role: 'alice', body: docOpen(alias), status: 201 });
    await settle(org.ws.get(first.pane.id).session);
    writeFileSync(file, Buffer.alloc(DOC_MAX_BYTES + 1, 0x61)); // too large for a new pane now
    const again = await org.api('/panes', { method: 'POST', role: 'alice', body: docOpen(alias) });
    assert.deepEqual([again.reused, again.pane.id, again.pane.run], [true, first.pane.id, first.pane.run], 'the same real file: reused');
    const cliAgain = await cli(['open', 'doc', alias, '--name', 'test-report', '--group', 'fw'], org.cliEnv('alice'));
    assert.equal(cliAgain.code, 0, cliAgain.err);
    assert.equal(Number(cliAgain.out), first.pane.id);
    // Kept as before: a new pane still refuses the size, another real file is 409, the real path needs no file access.
    assert.equal((await org.api('/panes', { method: 'POST', role: 'alice', body: docOpen(alias, 'other-report'), status: 400 })).reason, 'doc_too_large');
    writeFileSync(join(dir, 'b.md'), 'b\n');
    rmSync(alias);
    symlinkSync(join(dir, 'b.md'), alias);
    assert.equal((await org.api('/panes', { method: 'POST', role: 'alice', body: docOpen(alias), status: 409 })).reason, 'spec_mismatch');
    assert.equal((await org.api('/panes', { method: 'POST', role: 'alice', body: docOpen(realpathSync.native(file)) })).pane.id, first.pane.id);
    assert.deepEqual(org.ws.list().map(pane => pane.id), [first.pane.id]);
  });

test('fix2 #2 a tidy preview, and an apply that closes other panes, do not wait for an unrelated document close', async context => {
  const control = gatedFs();
  const org = await serve(context, { fs: control.fs });
  const dir = scratchDir(context, 'loom-doc-');
  const open = async (name, group) => {
    const pane = org.ws.acquire(docOpen(reportIn(dir, name + '.md'), name, group), 'alice').pane;
    await settle(pane.session);
    return pane;
  };
  const idle = await open('build-summary', 'fw');
  const elsewhere = await open('plan-notes', 'other');
  control.arm();
  const slow = org.ws.acquire(docOpen(reportIn(dir, 'slow.md'), 'slow-report', 'other'), 'bob').pane;
  await control.reached; // bob's document read holds its file
  let slowDone = false;
  const slowClosing = org.ws.close(slow.id).then(() => { slowDone = true; });
  context.after(() => control.close());

  const within = (promise, what) => Promise.race([promise, later(1000).then(() => { throw new Error(what + ' waited for the unrelated close'); })]);
  const preview = await within(org.api('/tidy', { method: 'POST', role: 'alice', body: { group: 'fw' } }), 'the preview');
  assert.deepEqual(preview.candidates.map(entry => entry.id), [idle.id]);
  const otherGroup = await within(org.api('/tidy', { method: 'POST', role: 'alice', body: { group: 'fw', apply: [{ id: elsewhere.id, run: elsewhere.run }] } }),
    'an apply of another group\'s pane');
  assert.deepEqual(otherGroup.results.map(entry => [entry.result, entry.reason]), [['kept', 'other_group']]);
  const applied = await within(org.api('/tidy', { method: 'POST', role: 'alice', body: { group: 'fw', apply: [{ id: idle.id, run: idle.run }] } }),
    'an apply of its own pane');
  assert.deepEqual(applied.results.map(entry => entry.result), ['closed']);
  assert.deepEqual(idle.session.stats(), { timers: 0, handles: 0, busy: false, discarded: 0 });
  assert.equal(slowDone, false, 'the unrelated close is still waiting for its read');
  // Workspace.tidy stays synchronous.
  assert.deepEqual(Object.keys(org.ws.tidy('alice', { group: 'fw' })), ['group', 'candidates', 'kept']);
  control.close();
  await slowClosing;
  assert.deepEqual(slow.session.stats(), { timers: 0, handles: 0, busy: false, discarded: 0 });
});

test('fix2 #3 a document that now leads out of LOOM_DOC_ROOT is denied whatever its format; the other format inside is type',
  { skip: !links && 'symbolic links' }, async context => {
    const base = scratchDir(context, 'loom-docroot-');
    mkdirSync(join(base, 'reports'));
    writeFileSync(join(base, 'outside.html'), '<p>OUTSIDE_HTML</p>\n');
    writeFileSync(join(base, 'outside.txt'), 'OUTSIDE_TXT\n');
    writeFileSync(join(base, 'reports', 'inside.html'), '<p>inside html</p>\n');
    writeFileSync(join(base, 'reports', 'inside.markdown'), '# inside markdown\n');
    const file = join(base, 'reports', 'report.md');
    writeFileSync(file, '# report\n');
    const { ws, tick } = docWorkspace({ workspace: { docRoot: resolveDocRoot(join(base, 'reports')) } });
    const pane = ws.acquire(docOpen(file), 'alice').pane;
    await settle(pane.session);
    const relink = async target => { rmSync(file); symlinkSync(target, file); await tick(pane); await tick(pane); };
    const state = () => [pane.session.view().state, pane.session.snapshot().text];
    await relink(join(base, 'outside.html'));
    assert.deepEqual(state(), ['denied', ''], 'a supported format outside the root');
    await relink(join(base, 'reports', 'inside.html'));
    assert.deepEqual(state(), ['type', ''], 'the other format inside the root');
    await relink(join(base, 'reports', 'inside.markdown'));
    assert.deepEqual(state(), ['ok', '# inside markdown\n'], 'the same format inside the root');
    await relink(join(base, 'outside.txt'));
    assert.deepEqual(state(), ['type', ''], 'not a document at all: type, as before');
    assert.ok(!pane.output.read(0).data.includes('OUTSIDE'));
  });

test('fix2 #4 a failing fstat while opening is a 400 refusal with its reason; the handle is closed and nothing is left', async context => {
  const dir = scratchDir(context, 'loom-doc-');
  const file = reportIn(dir);
  const failingFstat = code => {
    const counts = { open: 0, close: 0 };
    const fs = {
      ...fsSync,
      openSync: (...args) => { counts.open += 1; return fsSync.openSync(...args); },
      closeSync: fd => { counts.close += 1; return fsSync.closeSync(fd); },
      fstatSync: () => { throw Object.assign(new Error(code + ': ' + file), { code }); },
    };
    return { fs, counts };
  };
  for (const [code, reason] of [['EIO', 'doc_path'], ['EACCES', 'doc_denied'], ['EPERM', 'doc_denied'], ['ENOENT', 'doc_missing']]) {
    const direct = failingFstat(code);
    assert.throws(() => checkDocFile(file, { fs: direct.fs }), error => error.status === 400 && error.reason === reason
      && !error.message.includes(dir), code);
    assert.deepEqual(direct.counts, { open: 1, close: 1 }, code + ': the handle was closed');
    const served = failingFstat(code);
    const org = await serve(context, { syncFs: served.fs });
    const reply = await org.api('/panes', { method: 'POST', role: 'alice', body: docOpen(file), status: 400 });
    assert.equal(reply.reason, reason, code + ' over HTTP');
    assert.deepEqual([org.ws.list().length, org.timers.count, served.counts.open, served.counts.close], [0, 0, 1, 1], code + ': nothing left');
    const result = await cli(['open', 'doc', file, '--name', 'test-report', '--group', 'fw'], org.cliEnv('alice'));
    assert.equal(result.code, 1, code + ' CLI: ' + result.err);
  }
});
