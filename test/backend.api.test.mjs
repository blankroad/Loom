// HTTP contract against a real server process with real PTYs.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync, mkdirSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import vm from 'node:vm';

import { printLine, rawRequest, startLoom, until, windows } from './backend-support.mjs';

test('boot prints an encoded browser URL and writes no browser token to the session file', async context => {
  const directory = mkdtempSync(join(tmpdir(), 'loom-boot-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const tokens = { human: 'browser+token&with%2Fodd=chars' };
  const loom = await startLoom(context, { HOME: directory, USERPROFILE: directory }, { tokens });
  const line = /Loom workspace: (\S+)/.exec(loom.server.output())[1];
  const fragment = new URL(line).hash.slice(1);
  assert.equal(new URLSearchParams(fragment).get('token'), tokens.human, 'the fragment round-trips the exact token');
  assert.ok(!readFileSync(loom.sessionFile, 'utf8').includes('browser+token'), 'the session file holds no token');
  assert.ok(!existsSync(join(directory, '.loom')), 'a named session file keeps the home folder untouched');
  assert.deepEqual((await loom.api('/panes')).panes, [], 'LOOM_DEFAULT_SHELL=0 opens nothing');
});

test('the session file is 0600, names the agent socket, and is removed on shutdown', async context => {
  const directory = mkdtempSync(join(tmpdir(), 'loom-session-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'nested', 'session.json');
  const loom = await startLoom(context, { LOOM_SESSION_FILE: file, LOOM_DEFAULT_SHELL: '1' }, { tokens: null });
  const session = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(session.url, loom.url);
  assert.equal(session.pid, loom.server.proc.pid);
  assert.equal(typeof session.socket, 'string');
  assert.equal(session.agentToken, undefined);
  if (!windows) assert.equal(statSync(file).mode & 0o777, 0o600);
  const { panes } = await loom.api('/panes', { role: 'tester' });
  assert.equal(panes.length, 1, 'the default shell opened once');
  const { run, ...view } = panes[0];
  assert.match(run, /^[0-9a-f]{16}-1$/, 'server instance plus pane ID names the pane run');
  assert.deepEqual({ ...view, generation: 0 }, {
    id: 1, kind: 'shell', title: 'shell', group: null, tab: 'main', owner: null, ownerAgent: null,
    generation: 0, dirty: false, inputRevision: 0, shared: false, sharedBy: null, sharedAt: null, shareEpoch: null,
    controlRevision: 0, guarded: false, reclaimed: false, inputEvents: [], createdBy: 'human', createdByAgent: null,
    watched: false, watchingAgents: [], status: 'running', exitCode: null, purpose: null, name: null, nameBy: null,
  });
  if (windows) return; // no SIGTERM delivery to a Node child on Windows
  loom.server.proc.kill('SIGTERM');
  await loom.server.ended;
  assert.ok(!existsSync(file), 'session file removed');
});

test('loopback Host, same origin and bearer tokens guard every API call', async context => {
  const loom = await startLoom(context);
  const auth = { Authorization: 'Bearer ' + loom.human };
  const cases = [
    [{}, 401],
    [{ Authorization: 'Bearer wrong-token-000000' }, 401],
    [{ ...auth, Host: 'example.invalid:' + loom.port }, 403],
    [{ ...auth, Host: '127.0.0.1.nip.io:' + loom.port }, 403],
    [{ ...auth, Origin: 'http://example.invalid' }, 403],
    [{ ...auth, Origin: 'http://127.0.0.1:1' }, 403],
    [{ ...auth, 'Sec-Fetch-Site': 'cross-site' }, 403],
    [{ ...auth, Origin: 'http://localhost:' + loom.port }, 200],
    [{ ...auth, Host: 'localhost:' + loom.port }, 200],
  ];
  for (const [headers, status] of cases) {
    const reply = await rawRequest(loom.port, { path: '/api/panes', headers });
    assert.equal(reply.status, status, JSON.stringify(headers));
    assert.equal(reply.headers['access-control-allow-origin'], undefined);
    if (status !== 200) assert.equal(typeof JSON.parse(reply.text).error, 'string');
  }
  const preflight = await rawRequest(loom.port, { method: 'OPTIONS', path: '/api/panes',
    headers: { Origin: 'http://evil.invalid', 'Access-Control-Request-Method': 'POST' } });
  assert.equal(preflight.status, 403);
  assert.equal(preflight.headers['access-control-allow-origin'], undefined);
  const statics = await rawRequest(loom.port, { path: '/vendor/xterm.js', headers: { Host: 'evil.invalid' } });
  assert.equal(statics.status, 403, 'static files need a loopback Host too');
});

test('only the diagram page may be framed, sandboxed, and only its two scripts may be loaded from elsewhere', async context => {
  const loom = await startLoom(context);
  const FRAME = "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; object-src 'none'; "
    + "frame-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts";
  const NAMES = ['x-frame-options', 'cross-origin-resource-policy', 'content-security-policy', 'access-control-allow-origin', 'x-content-type-options'];
  for (const method of ['GET', 'HEAD']) {
    const headers = async (path, init = {}) => {
      const reply = await fetch(loom.url + path, { method, ...init });
      const size = (await reply.arrayBuffer()).byteLength;
      assert.equal(size > 0, method === 'GET', path);
      return [reply.status, ...NAMES.map(name => reply.headers.get(name))];
    };
    // The same file by another spelling of its address has the same headers.
    for (const path of ['/diagram-frame.html', '/%64iagram-frame.html', '/lib/%2e%2e%2fdiagram-frame.html']) {
      assert.deepEqual(await headers(path), [200, 'SAMEORIGIN', 'same-origin', FRAME, null, 'nosniff'], path);
    }
    for (const path of ['/vendor/mermaid.js', '/diagram-frame.js', '/diagram%2Dframe.js']) {
      assert.deepEqual(await headers(path), [200, 'DENY', 'cross-origin', null, null, 'nosniff'], path);
    }
    for (const path of ['/app.js', '/vendor/xterm.js', '/lib/diagram.js', '/style.css']) {
      assert.deepEqual(await headers(path), [200, 'DENY', 'same-origin', null, null, 'nosniff'], path);
    }
    const page = await headers('/');
    assert.deepEqual([page[1], page[2], page[4]], ['DENY', 'same-origin', null]);
    assert.match(page[3], /^default-src 'self'; script-src 'self'; .*connect-src 'self'; .*frame-ancestors 'none'/);
    assert.doesNotMatch(page[3], /unsafe-eval|sandbox/);
  }
  // What a page with an opaque origin sends with a request to the API is refused.
  const api = await fetch(loom.url + '/api/panes', { headers: { Authorization: 'Bearer ' + loom.human, Origin: 'null' } });
  assert.equal(api.status, 403);
  const script = await (await fetch(loom.url + '/vendor/mermaid.js')).text();
  assert.match(script, /globalThis\["mermaid"\] = /);
  assert.doesNotMatch(script, /\beval\(|new Function\b|\bimport\(/, 'nothing the policy would refuse');
});

test('vendored xterm assets expose Terminal and FitAddon.FitAddon', async context => {
  const loom = await startLoom(context);
  for (const [path, type] of [['/vendor/xterm.js', 'text/javascript'], ['/vendor/addon-fit.js', 'text/javascript'], ['/vendor/xterm.css', 'text/css']]) {
    const reply = await fetch(loom.url + path);
    assert.equal(reply.status, 200, path);
    assert.match(reply.headers.get('content-type'), new RegExp('^' + type));
    assert.equal(reply.headers.get('x-content-type-options'), 'nosniff');
    if (path.endsWith('addon-fit.js')) {
      const sandbox = {};
      vm.runInNewContext(await reply.text(), sandbox, { filename: path });
      assert.equal(typeof sandbox.FitAddon.FitAddon, 'function');
    } else if (path.endsWith('xterm.js')) {
      // xterm touches the DOM while loading, so check its UMD shape: with no module
      // system every export, Terminal included, lands on globalThis.
      const text = await reply.text();
      assert.ok(text.startsWith('!function(e,t){if("object"==typeof exports'), 'UMD wrapper');
      assert.match(text, /for\(var s in i\)\("object"==typeof exports\?exports:e\)\[s\]=i\[s\]/);
      assert.match(text, /\.Terminal=/);
    } else await reply.body.cancel();
  }
  for (const path of ['/../package.json', '/%2e%2e/package.json', '/..%2fpackage.json', '/vendor/../../package.json', '/.env']) {
    const reply = await rawRequest(loom.port, { path });
    assert.ok(reply.status === 404 || reply.status === 400, path + ' -> ' + reply.status);
  }
});

test('bundled terminal font styles are served as WOFF2', async context => {
  const loom = await startLoom(context);
  for (const style of ['Regular', 'Bold', 'Italic', 'BoldItalic']) {
    const reply = await fetch(loom.url + '/fonts/JetBrainsMonoNerdFontMono-' + style + '.woff2');
    assert.equal(reply.status, 200, style);
    assert.equal(reply.headers.get('content-type'), 'font/woff2');
    const bytes = Buffer.from(await reply.arrayBuffer());
    assert.equal(bytes.subarray(0, 4).toString('ascii'), 'wOF2', style);
  }
});

const shell = (name = 'probe') => ({ kind: 'shell', name, group: 'api' });

test('pane IDs are monotonic, never reused, and closed panes stay closed', async context => {
  const loom = await startLoom(context);
  const a = await loom.open(shell('first'), 'tester');
  const b = await loom.open({ kind: 'shell' }, 'human');
  assert.equal(b.id, a.id + 1);
  assert.deepEqual([a.createdBy, a.createdByAgent], ['agent', 'tester']);
  assert.equal(b.createdBy, 'human');
  await loom.api('/panes/' + b.id, { method: 'DELETE', role: 'tester', status: 403 });
  await loom.api('/panes/' + a.id, { method: 'DELETE', role: 'tester' });
  await loom.api('/panes/' + a.id + '/output?cursor=0', { status: 404 });
  await loom.take(a.id, 'tester', 404);
  await loom.api('/panes/' + a.id + '/input', { method: 'POST', role: 'tester', body: { data: 'x', generation: 1 }, status: 404 });
  const c = await loom.open(shell('first'), 'tester');
  assert.equal(c.id, b.id + 1, 'the closed ID is not reused');
  await loom.api('/panes/' + c.id, { method: 'DELETE', role: 'human' });
  await loom.api('/panes/' + b.id, { method: 'DELETE', role: 'human' });
  assert.deepEqual((await loom.api('/panes')).panes, []);
});

test('watch is the agent observation list and never touches input', async context => {
  const loom = await startLoom(context);
  const a = await loom.open({ kind: 'shell' });
  const b = await loom.open({ kind: 'shell' });
  await loom.api('/watch', { method: 'PUT', role: 'human', body: { ids: [a.id] }, status: 403 });
  await loom.api('/watch', { method: 'PUT', role: 'tester', body: { ids: [a.id, 999] }, status: 404 });
  await loom.api('/watch', { method: 'PUT', role: 'tester', body: { ids: ['1'] }, status: 400 });
  const { panes } = await loom.api('/watch', { method: 'PUT', role: 'tester', body: { ids: [a.id, b.id] } });
  assert.deepEqual(panes.map(pane => [pane.id, pane.watched, pane.owner]), [[a.id, true, null], [b.id, true, null]]);
  await loom.api('/panes/' + a.id, { method: 'DELETE' });
  assert.deepEqual((await loom.api('/panes')).panes.filter(pane => pane.watched).map(pane => pane.id), [b.id]);
  await loom.api('/watch', { method: 'PUT', role: 'tester', body: { ids: [] } });
  assert.ok((await loom.api('/panes')).panes.every(pane => !pane.watched));
});

test('input leases: explicit takes, stale generations, dirty drafts and ready release', async context => {
  const loom = await startLoom(context);
  const { id } = await loom.open({ kind: 'shell' });
  const human = await loom.pane(id);
  // No implicit take: the browser must choose Take before typing.
  await loom.write(id, 'echo nope', 'human', { status: 409 });
  const agentLease = (await loom.take(id, 'tester')).pane.generation;
  assert.ok(agentLease > human.generation);
  await loom.write(id, printLine('LOOM_', 'AGENT_OK'), 'tester');
  await loom.waitFor(id, 'LOOM_AGENT_OK');
  assert.equal((await loom.pane(id)).dirty, false, 'agent input does not count as a user draft');
  await loom.release(id, 'tester', { ready: true, status: 403 });
  await loom.release(id, 'human', { status: 409 });
  // The user takes over mid-session; the agent's lease is dead.
  const humanLease = (await loom.take(id, 'human')).pane.generation;
  await loom.write(id, 'late', 'tester', { generation: agentLease, status: 409 });
  await loom.take(id, 'tester', 409);
  await loom.release(id, 'tester', { status: 409 });
  await loom.write(id, 'echo half typed', 'human', { generation: humanLease });
  assert.equal((await loom.pane(id)).dirty, true);
  await loom.release(id, 'human');
  const blocked = await loom.take(id, 'tester', 409);
  assert.match(blocked.error, /not marked it ready/);
  await loom.release(id, 'human', { ready: true, status: 409 }); // must own to confirm
  const confirmLease = (await loom.take(id, 'human')).pane;
  await loom.write(id, '\x03', 'human');
  // A ready confirmation begun before that Ctrl-C, or under an older lease, is stale.
  const stale = { generation: confirmLease.generation, inputRevision: confirmLease.inputRevision };
  await loom.release(id, 'human', { ready: true, ...stale, status: 409 });
  await loom.release(id, 'human', { ready: true, generation: humanLease, status: 409 });
  await loom.release(id, 'human', { generation: humanLease, status: 409 });
  await loom.api('/panes/' + id + '/control', { method: 'POST', body: { action: 'release' }, status: 400 });
  const kept = await loom.pane(id);
  assert.deepEqual([kept.owner, kept.dirty], ['human', true], 'refused releases changed nothing');
  await loom.release(id, 'human', { ready: true });
  assert.equal((await loom.pane(id)).dirty, false);
  const fresh = (await loom.take(id, 'tester')).pane.generation;
  await loom.write(id, 'stale', 'tester', { generation: agentLease, status: 409 });
  await loom.write(id, 'x', 'tester', { generation: 'x', status: 400 });
  await loom.release(id, 'tester');
  await loom.take(id, 'tester');
  await loom.write(id, 'stale after retake', 'tester', { generation: fresh, status: 409 });
  assert.ok(!(await loom.output(id)).includes('stale'), 'no refused byte reached the shell');
});

test('output cursor: retained reads, head cursor, long poll and resets', async context => {
  const loom = await startLoom(context, { LOOM_RETAIN: '4096' });
  const { id } = await loom.open(shell(), 'tester');
  await loom.take(id);
  await loom.write(id, printLine('READY_', 'ONE'));
  await loom.waitFor(id, 'READY_ONE');
  await loom.settle(id); // the prompt after it, or the reads below see different ends
  const all = await loom.api('/panes/' + id + '/output?cursor=0');
  assert.equal(all.reset, false);
  const head = await loom.api('/panes/' + id + '/output?cursor=end');
  assert.deepEqual(head, { cursor: all.cursor, reset: false, data: '', run: (await loom.pane(id)).run });
  const future = await loom.api('/panes/' + id + '/output?cursor=' + (all.cursor + 1000));
  assert.equal(future.reset, true);
  const started = Date.now();
  const poll = loom.api('/panes/' + id + '/output?cursor=' + head.cursor + '&wait=10000');
  await pause(200);
  await loom.write(id, printLine('POLL_', 'WOKE'));
  const woke = await poll;
  assert.ok(Date.now() - started < 8000, 'the long poll returned on output');
  assert.ok(woke.cursor > head.cursor);
  await loom.waitFor(id, 'POLL_WOKE');
  // Overflow the 4 KiB retention: a stale cursor resets to the retained start.
  const loop = windows ? "1..200 | ForEach-Object { Write-Output ('FILL_' + $_ + '_' + ('x' * 40)) }\r"
    : "i=0; while [ $i -lt 200 ]; do printf 'FILL_%s_%s\\n' $i xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx; i=$((i+1)); done\r";
  await loom.write(id, loop);
  await loom.waitFor(id, 'FILL_199_');
  const stale = await loom.api('/panes/' + id + '/output?cursor=' + all.cursor);
  assert.equal(stale.reset, true);
  assert.ok(stale.data.length <= 4096);
  // Abandoned long polls do not leak or block.
  const aborts = Array.from({ length: 40 }, () => {
    const controller = new AbortController();
    const request = fetch(loom.url + '/api/panes/' + id + '/output?cursor=end&wait=30000',
      { headers: { Authorization: 'Bearer ' + loom.human }, signal: controller.signal }).catch(() => {});
    return { controller, request };
  });
  await pause(100);
  for (const { controller } of aborts) controller.abort();
  await Promise.all(aborts.map(entry => entry.request));
  assert.equal((await loom.pane(id)).status, 'running');
});

test('a shell exit is reported, ends the lease, and the child never sees Loom tokens', async context => {
  // On POSIX a mixed-case name is a distinct variable the child must not see either. On
  // Windows names are case-insensitive, so the uppercase launch already covers it.
  const loom = await startLoom(context, windows ? {} : { Loom_Browser_Token: 'mixed-case-disposable-value' });
  const { id } = await loom.open(shell(), 'tester');
  await loom.take(id);
  const probe = windows
    ? "Write-Output ('ENV_' + [bool]$env:LOOM_BROWSER_TOKEN + '_' + [bool]$env:LOOM_AGENT_TOKEN)\r"
    : "printf 'ENV_%s_%s_%s\\n' \"${LOOM_BROWSER_TOKEN:-none}\" \"${LOOM_AGENT_TOKEN:-none}\" \"${Loom_Browser_Token:-none}\"\r";
  await loom.write(id, probe);
  await loom.waitFor(id, windows ? 'ENV_False_False' : 'ENV_none_none_none');
  await loom.write(id, 'exit 3\r');
  await until(async () => (await loom.pane(id)).status === 'exited', 'shell exit');
  const pane = await loom.pane(id);
  assert.equal(pane.exitCode, 3);
  assert.equal(pane.owner, null);
  await loom.write(id, 'x', 'tester', { status: 409 });
  await loom.take(id, 'tester', 409);
  assert.ok((await loom.output(id)).length > 0, 'output stays readable after exit');
});

test('human resize reaches the PTY; the agent cannot resize', { skip: windows }, async context => {
  const loom = await startLoom(context);
  const { id } = await loom.open({ ...shell(), cols: 90, rows: 30 }, 'tester');
  await loom.api('/panes/' + id + '/resize', { method: 'POST', role: 'tester', body: { cols: 100, rows: 40 }, status: 403 });
  await loom.api('/panes/' + id + '/resize', { method: 'POST', body: { cols: 1, rows: 40 }, status: 400 });
  await loom.api('/panes/' + id + '/resize', { method: 'POST', body: { cols: 101, rows: 41 } });
  await loom.take(id);
  await loom.write(id, "printf 'SIZE_%s\\n' \"$(stty size)\"\r");
  await loom.waitFor(id, 'SIZE_41 101');
});

test('SSH passes one destination after "--" and refuses option-shaped targets', { skip: windows }, async context => {
  const directory = mkdtempSync(join(tmpdir(), 'loom-fake-ssh-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const bin = join(directory, 'bin');
  mkdirSync(bin);
  // A stand-in ssh that reports its argv and then behaves like a remote shell.
  writeFileSync(join(bin, 'ssh'), '#!/bin/sh\nfor a in "$@"; do printf "ARGV[%s]\\n" "$a"; done\nexec /bin/sh -i\n');
  chmodSync(join(bin, 'ssh'), 0o755);
  const loom = await startLoom(context, { PATH: bin + ':' + process.env.PATH });
  for (const target of ['-oProxyCommand=touch /tmp/x', '-J evil', 'host name', 'host;id', '', 'a\nb', 'x'.repeat(300)]) {
    await loom.api('/panes', { method: 'POST', body: { kind: 'ssh', target }, status: 400 });
  }
  await loom.api('/panes', { method: 'POST', body: { kind: 'ssh' }, status: 400 });
  const pane = await loom.open({ kind: 'ssh', target: 'pi@lab-board', name: 'board', group: 'api' }, 'tester');
  assert.equal(pane.title, 'pi@lab-board');
  await loom.waitFor(pane.id, 'ARGV[pi@lab-board]');
  const argv = (await loom.output(pane.id)).match(/ARGV\[[^\]]*\]/g);
  assert.deepEqual(argv, ['ARGV[--]', 'ARGV[pi@lab-board]']);
  await loom.take(pane.id);
  await loom.write(pane.id, "printf 'REMOTE_%s\\n' OK\r");
  await loom.waitFor(pane.id, 'REMOTE_OK');
});

test('request validation and resource limits', async context => {
  const loom = await startLoom(context, { LOOM_MAX_PANES: '2' });
  const bad = [
    [{ kind: 'telnet' }, 400], [{ kind: 'shell', target: 'x' }, 400], [{ kind: 'shell', cols: 0 }, 400],
    [{ kind: 'shell', rows: 5000 }, 400], [{ kind: 'uart', target: 'COM3; rm' }, 400], [{ kind: 'uart' }, 400],
    // Syntactically invalid on each OS. A well-formed but absent COM port is accepted
    // here and fails asynchronously (covered with a fake transport in backend.uart).
    [{ kind: 'uart', target: windows ? 'COM' : '/etc/hosts' }, 400], [{ kind: 'uart', target: 'COM1234' }, 400],
  ];
  for (const [body, status] of bad) await loom.api('/panes', { method: 'POST', body, status });
  await loom.api('/panes', { method: 'POST', raw: '{', body: {}, status: 400 });
  await loom.api('/panes', { method: 'POST', raw: '[]', body: {}, status: 400 });
  const plain = await fetch(loom.url + '/api/panes', { method: 'POST', body: '{"kind":"shell"}',
    headers: { Authorization: 'Bearer ' + loom.human, 'Content-Type': 'text/plain' } });
  assert.equal(plain.status, 415, 'a form-encodable content type is refused');
  await plain.body.cancel();
  const huge = await fetch(loom.url + '/api/panes', { method: 'POST', body: JSON.stringify({ kind: 'x'.repeat(2 << 20) }),
    headers: { Authorization: 'Bearer ' + loom.human, 'Content-Type': 'application/json' } }).catch(error => ({ status: 413, error }));
  assert.equal(huge.status, 413);
  await loom.open({ kind: 'shell' });
  const second = await loom.open({ kind: 'shell' });
  await loom.api('/panes', { method: 'POST', body: { kind: 'shell' }, status: 429 });
  await loom.api('/panes/' + second.id, { method: 'DELETE' });
  await loom.open({ kind: 'shell' });
  await loom.api('/nothing', { status: 404 });
  await loom.api('/panes/abc/output', { status: 404 });
  await loom.api('/panes/' + second.id + '/control', { method: 'POST', body: { action: 'steal' }, status: 404 });
  const [first] = (await loom.api('/panes')).panes;
  await loom.api('/panes/' + first.id + '/control', { method: 'POST', body: { action: 'steal' }, status: 400 });
  await loom.api('/panes/' + first.id + '/control', { method: 'POST', body: { action: 'release', ready: 'yes' }, status: 400 });
  await loom.api('/panes/' + first.id + '/input', { method: 'POST', body: { data: 7, generation: 0 }, status: 400 });
  await loom.api('/panes', { method: 'DELETE', status: 405 });
});
