// Organized agent panes (ORG-M1): the server policy (strict by default), purpose + group reuse,
// per-agent limits, rename, show requests, tidy, CLI filters and strict option parsing, and the
// feature probe that keeps a new CLI from writing to an old server.
//
// Real server processes (startLoom) check the shipped defaults with real shells. Fixtures that
// need UART, SSH, CAN or ETH panes, a controlled clock or exact transport counts run the real HTTP
// app in process over a scratch agent socket with fake transports.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { createApp } from '../src/app.mjs';
import { customWorkspace, main } from '../src/cli.mjs';
import { serverConfig } from '../src/config.mjs';
import { childEnvironment } from '../src/transports/pty.mjs';
import { Workspace, uartTargetKey } from '../src/workspace.mjs';
import { child, fakeAgentSocket, freePort, rawRequest, scratchDir, socketRequest, startLoom, until, windows } from './backend-support.mjs';

function sink() {
  let text = '';
  return { write: chunk => { text += chunk; return true; }, get text() { return text; } };
}

async function cli(args, env) {
  const stdout = sink();
  const stderr = sink();
  let code;
  try { code = await main(args, { env, stdout, stderr }); } catch (error) {
    stderr.write('loom: ' + error.message + '\n');
    code = error.code ?? 1;
  }
  return { code, out: stdout.text, err: stderr.text };
}

// Fake transports that count starts and resizes. A session's `events` drive status and exit.
function fakes({ uartStatus = 'running' } = {}) {
  const log = { pty: 0, uart: 0, can: 0, eth: 0, resize: 0, closed: 0, sessions: [] };
  const session = (kind, events) => {
    const s = {
      kind, events, writes: [], closed: false,
      write(data) { s.writes.push(data); },
      resize() { log.resize += 1; },
      close() { log.closed += 1; s.closed = true; },
      backlog: () => 0,
    };
    log.sessions.push(s);
    return s;
  };
  let device = true; // whether the UART device is present
  const transports = {
    shellSpec: ({ cols, rows }) => ({ kind: 'shell', cols, rows }),
    sshSpec: ({ target, cols, rows }) => ({ kind: 'ssh', target, cols, rows }),
    pty: (spec, events) => { log.pty += 1; return session(spec.kind, events); },
    uart: (spec, events) => { log.uart += 1; const s = session('uart', events); events.onStatus(uartStatus); return s; },
    can: (spec, events) => { log.can += 1; const s = session('can', events); events.onStatus('running'); return s; },
    eth: (spec, events) => { log.eth += 1; const s = session('eth', events); events.onStatus('running'); return s; },
    checkUartDevice: target => {
      if (!device) throw Object.assign(new Error('No serial device at ' + target), { status: 400 });
    },
  };
  return { log, transports, unplug: () => { device = false; }, plug: () => { device = true; } };
}

const sessionOf = (log, pane) => log.sessions.find(s => s === pane.session);

// The real HTTP app in this process, with fake transports and a controllable clock.
async function serve(context, options = {}) {
  const fake = fakes(options.fakes);
  const clock = { now: 1_000_000 };
  const workspace = new Workspace({ transports: fake.transports, now: () => clock.now, ...options.workspace });
  const human = randomBytes(32).toString('hex');
  const { server, agentServer } = createApp({ workspace, tokens: { human }, port: 0 });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const dir = scratchDir(context, 'loom-org-');
  const socket = windows ? '\\\\.\\pipe\\loom-org-' + randomBytes(16).toString('hex') : join(dir, 's.sock');
  await new Promise(resolve => agentServer.listen(socket, resolve));
  const url = 'http://127.0.0.1:' + server.address().port;
  const sessionFile = join(dir, 'session.json');
  writeFileSync(sessionFile, JSON.stringify({ url, socket, pid: process.pid }));
  context.after(async () => {
    workspace.closeAll();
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
      reply = { status: response.status, text: await response.text() };
    } else {
      if (role !== 'agent') headers['X-Loom-Agent'] = role;
      reply = await socketRequest(socket, '/api' + path, { method, headers, body: text });
    }
    const value = JSON.parse(reply.text);
    assert.equal(reply.status, status, method + ' ' + path + ' as ' + role + ' -> ' + JSON.stringify(value));
    return value;
  }
  const open = async (body, role, status = 201) => (await api('/panes', { method: 'POST', role, body, status })).pane;
  const view = id => workspace.list().find(pane => pane.id === id);
  const cliEnv = (name, extra = {}) => ({ LOOM_SESSION_FILE: sessionFile, ...(name ? { LOOM_AGENT: name } : {}), ...extra });
  return { workspace, ...fake, clock, api, open, view, url, human, port: server.address().port, socket, sessionFile, cliEnv };
}

const organized = (name, group, extra = {}) => ({ kind: 'shell', name, group, ...extra });

// ---- C1 / C2: strict by default ----------------------------------------------------------------

test('C1 strict by default: agent opens need a named agent, a purpose and a group; the user and the default shell are exempt', async context => {
  const loom = await startLoom(context, { LOOM_DEFAULT_SHELL: '1' });
  const before = (await loom.api('/panes')).panes;
  assert.equal(before.length, 1);
  assert.deepEqual([before[0].createdBy, before[0].createdByAgent], ['human', null], 'the default shell is the user\'s');
  assert.deepEqual(await loom.api('/organization', { role: 'alice' }), { version: 1, policy: 'strict', maxAgentPanes: 8, maxPanes: 64,
    kinds: ['shell', 'ssh', 'uart', 'can', 'eth', 'doc'], docRoot: null, input: ['force', 'share', 'guard'] });

  const refused = [
    ['alice', { kind: 'shell', group: 'fw' }, 'purpose_required'],
    ['alice', { kind: 'shell' }, 'purpose_required'],
    ['alice', { kind: 'shell', name: 'build' }, 'group_required'],
    ['alice', { kind: 'shell', name: 'build', group: '  \t ' }, 'group_required'],
    ['agent', { kind: 'shell', name: 'build', group: 'fw' }, 'agent_name_required'],
    ['agent', { kind: 'shell' }, 'agent_name_required'],
    ['agent', { kind: 'uart', target: '/dev/null' }, 'agent_name_required'],
  ];
  for (const [role, body, reason] of refused) {
    const reply = await loom.api('/panes', { method: 'POST', role, body, status: 400 });
    assert.equal(reply.reason, reason, JSON.stringify(body));
    assert.match(reply.error, /loom open shell --name build --group /, 'a corrected command');
    assert.match(reply.error, /environment variable LOOM_AGENT/, 'how to name the agent');
  }
  const bad = await loom.api('/panes', { method: 'POST', role: 'alice', body: { kind: 'shell', name: 'Bad Name', group: 'fw' }, status: 400 });
  assert.equal(bad.reason, 'invalid_name');
  assert.deepEqual((await loom.api('/panes')).panes.map(pane => pane.id), before.map(pane => pane.id), 'nothing was opened');

  const human = await loom.open({ kind: 'shell' });
  assert.deepEqual([human.createdBy, human.purpose, human.name, human.group], ['human', null, null, null]);
  const named = await loom.open(organized('build', 'fw'), 'alice');
  assert.deepEqual([named.createdByAgent, named.purpose, named.name, named.nameBy, named.group], ['alice', 'build', 'build', 'alice', 'fw']);

  const compat = await startLoom(context, { LOOM_AGENT_POLICY: 'compat' });
  assert.equal((await compat.api('/organization')).policy, 'compat');
  const one = await compat.open({ kind: 'shell' }, 'agent');
  const two = await compat.open({ kind: 'shell' }, 'agent');
  assert.notEqual(one.id, two.id, 'compat: each unnamed open creates a pane, as before');
  assert.equal((await compat.open({ kind: 'shell', group: 'x' }, 'alice')).purpose, null);
  // A named (organized) open needs all three in compat too.
  assert.equal((await compat.api('/panes', { method: 'POST', role: 'alice', body: { kind: 'shell', name: 'build' }, status: 400 })).reason, 'group_required');
  assert.equal((await compat.api('/panes', { method: 'POST', role: 'agent', body: organized('build', 'fw'), status: 400 })).reason, 'agent_name_required');
});

test('C2 the CLI maps strict refusals to usage (2) with a fix, prints one ID, and keeps group precedence', async context => {
  const loom = await startLoom(context);
  const alice = loom.cliEnv('alice');
  const unnamed = await cli(['open', 'shell'], alice);
  assert.equal(unnamed.code, 2, unnamed.err);
  assert.match(unnamed.err, /loom open shell --name build --group /);
  const noGroup = await cli(['open', 'shell', '--name', 'build'], alice);
  assert.equal(noGroup.code, 2, noGroup.err);
  assert.match(noGroup.err, /group/);
  const legacy = await cli(['open', 'shell', '--name', 'build', '--group', 'fw'], loom.cliEnv());
  assert.equal(legacy.code, 2, legacy.err);
  assert.match(legacy.err, /LOOM_AGENT/);
  assert.deepEqual((await loom.api('/panes')).panes, [], 'refused opens created nothing');

  const opened = await cli(['open', 'shell', '--name', 'build', '--group', 'fw'], alice);
  assert.equal(opened.code, 0, opened.err);
  assert.match(opened.out, /^[1-9][0-9]*\n$/, 'one line with the ID');
  const again = await cli(['open', 'shell', '--name', 'build', '--group', 'fw'], alice);
  assert.equal(again.code, 0, again.err);
  assert.equal(again.out, opened.out, 'the same purpose and group reuse the pane');
  assert.match(again.err, /reused pane \d+/);
  const json = await cli(['open', 'shell', '--name', 'build', '--group', 'fw', '--json'], alice);
  assert.equal(JSON.parse(json.out).id, Number(opened.out), '--json prints the pane record');

  // LOOM_PANE_GROUP is the default; an explicit --group wins, and an explicit empty group is refused in strict.
  const inGroup = { ...alice, LOOM_PANE_GROUP: ' Broker  task ' };
  const byEnv = Number((await cli(['open', 'shell', '--name', 'env'], inGroup)).out);
  const byFlag = Number((await cli(['open', 'shell', '--name', 'flag', '--group', 'Mine'], inGroup)).out);
  assert.deepEqual([(await loom.pane(byEnv)).group, (await loom.pane(byFlag)).group], ['Broker task', 'Mine']);
  const empty = await cli(['open', 'shell', '--name', 'none', '--group='], inGroup);
  assert.equal(empty.code, 2, empty.err);
  assert.match(empty.err, /group/);
  assert.equal((await loom.api('/panes')).panes.length, 3);

  // compat keeps the unnamed open and its explicit empty group.
  const compat = await startLoom(context, { LOOM_AGENT_POLICY: 'compat' });
  const ungrouped = await cli(['open', 'shell', '--group='], { ...compat.cliEnv('alice'), LOOM_PANE_GROUP: 'X' });
  assert.equal(ungrouped.code, 0, ungrouped.err);
  assert.equal((await compat.pane(Number(ungrouped.out))).group, null);
  const organizedEmpty = await cli(['open', 'shell', '--name', 'b', '--group='], { ...compat.cliEnv('alice'), LOOM_PANE_GROUP: 'X' });
  assert.equal(organizedEmpty.code, 2, organizedEmpty.err);
});

// ---- C3 / C4 / C5: reuse ----------------------------------------------------------------------

test('C3 two concurrent opens of one key: one 201, one 200, one start, no resize, lease and watches untouched', async context => {
  const org = await serve(context);
  const post = () => socketRequest(org.socket, '/api/panes', { method: 'POST',
    headers: { 'X-Loom-Agent': 'alice', 'Content-Type': 'application/json' }, body: JSON.stringify(organized('build', 'fw', { cols: 100, rows: 30 })) });
  const replies = await Promise.all([post(), post()]);
  assert.deepEqual(replies.map(reply => reply.status).sort(), [200, 201]);
  const [a, b] = replies.map(reply => JSON.parse(reply.text));
  assert.equal(a.pane.id, b.pane.id);
  assert.equal(a.pane.run, b.pane.run);
  assert.deepEqual([a, b].map(reply => reply.reused === true).sort(), [false, true]);
  assert.deepEqual([org.log.pty, org.log.resize], [1, 0]);

  const { id } = a.pane;
  org.workspace.take(id, 'alice');
  org.workspace.watch([id], 'bob');
  const before = org.view(id);
  const reused = await org.api('/panes', { method: 'POST', role: 'alice', body: organized('build', 'fw', { cols: 120, rows: 40 }) });
  assert.equal(reused.reused, true);
  assert.deepEqual(reused.pane, before, 'holder, generation, dirty and watches unchanged');
  assert.deepEqual(org.view(id), before);
  assert.deepEqual([org.log.pty, org.log.resize], [1, 0], 'no second start, no resize');
});

test('C4 a different spec under the same key is 409 and keeps the pane; CAN defaults and other creators', () => {
  const fake = fakes();
  const ws = new Workspace({ transports: fake.transports });
  const conflict = (spec, who = 'alice') => assert.throws(() => ws.acquire(spec, who),
    error => error.status === 409 && error.reason === 'spec_mismatch', JSON.stringify(spec));

  const ssh = ws.acquire({ kind: 'ssh', target: 'pi@board-a', name: 'board', group: 'g' }, 'alice').pane;
  conflict({ kind: 'ssh', target: 'pi@board-b', name: 'board', group: 'g' });
  assert.equal(ws.acquire({ kind: 'ssh', target: 'pi@board-a', name: 'board', group: 'g' }, 'alice').pane, ssh);

  const uart = ws.acquire({ kind: 'uart', target: '/dev/ttyFAKE0', name: 'boot-console', group: 'g' }, 'alice').pane;
  assert.equal(ws.acquire({ kind: 'uart', target: '/dev/ttyFAKE0', baudRate: 115200, name: 'boot-console', group: 'g' }, 'alice').reused, true,
    'the default baud is applied before comparing');
  conflict({ kind: 'uart', target: '/dev/ttyFAKE0', baudRate: 9600, name: 'boot-console', group: 'g' });
  conflict({ kind: 'uart', target: '/dev/ttyFAKE1', name: 'boot-console', group: 'g' });
  conflict({ kind: 'shell', name: 'boot-console', group: 'g' }, 'alice');

  const eth = { kind: 'eth', target: 'en0', filter: 'udp port 13400', display: 'doip', decodeAs: ['udp:64681=doip', 'tcp:30501=someip'], name: 'cap', group: 'g' };
  const capture = ws.acquire(eth, 'alice').pane;
  assert.equal(ws.acquire({ ...eth, filter: ' udp port 13400 ' }, 'alice').pane, capture, 'filters compare after validation');
  conflict({ ...eth, filter: 'tcp port 13400' });
  conflict({ ...eth, display: 'uds' });
  conflict({ ...eth, decodeAs: ['tcp:30501=someip', 'udp:64681=doip'] }, 'alice');

  const can = ws.acquire({ kind: 'can', name: 'bus', group: 'g' }, 'alice').pane;
  assert.equal(ws.acquire({ kind: 'can', target: 'sim', name: 'bus', group: 'g' }, 'alice').pane, can, 'no target means sim');

  for (const pane of [ssh, uart, capture, can]) assert.equal(pane.status, 'running');
  assert.equal(fake.log.closed, 0, 'refused reopens closed nothing');
  assert.deepEqual([fake.log.pty, fake.log.uart, fake.log.eth, fake.log.can], [1, 1, 1, 1]);

  const bobs = ws.acquire({ kind: 'ssh', target: 'pi@board-a', name: 'board', group: 'g' }, 'bob');
  assert.equal(bobs.reused, false);
  assert.notEqual(bobs.pane.id, ssh.id, 'another creator has its own key');
  assert.notEqual(ws.acquire({ kind: 'ssh', target: 'pi@board-a', name: 'board', group: 'h' }, 'alice').pane.id, ssh.id, 'another group too');
});

test('C4 Windows COM names compare by number whatever the case or device prefix; other paths exactly', () => {
  assert.equal(uartTargetKey('com3', 'win32'), uartTargetKey('\\\\.\\COM3', 'win32'));
  assert.equal(uartTargetKey('COM3', 'win32'), 'COM3');
  assert.notEqual(uartTargetKey('COM3', 'win32'), uartTargetKey('COM4', 'win32'));
  assert.notEqual(uartTargetKey('/dev/ttyUSB0', 'linux'), uartTargetKey('/dev/ttyusb0', 'linux'));
  assert.notEqual(uartTargetKey('com3', 'linux'), uartTargetKey('COM3', 'linux'), 'only Windows folds COM names');

  const fake = fakes();
  const ws = new Workspace({ transports: fake.transports, platform: 'win32' });
  const first = ws.acquire({ kind: 'uart', target: 'com3', name: 'boot-console', group: 'g' }, 'alice').pane;
  assert.equal(ws.acquire({ kind: 'uart', target: '\\\\.\\COM3', name: 'boot-console', group: 'g' }, 'alice').pane, first);
  assert.equal(fake.log.uart, 1);
});

test('C5 an exited or failed pane keeps its key (409) until tidy or its creator closes it; a reconnecting UART is reused', () => {
  const fake = fakes();
  const ws = new Workspace({ transports: fake.transports });
  const first = ws.acquire(organized('build', 'fw'), 'alice').pane;
  const session = sessionOf(fake.log, first);
  session.events.onData('BUILD_LOG_MARKER\r\n');
  session.events.onExit(2);
  assert.equal(first.status, 'exited');
  assert.throws(() => ws.acquire(organized('build', 'fw'), 'alice'), error => error.status === 409 && error.reason === 'name_in_use'
    && /loom tidy with the same --group/.test(error.message) && new RegExp('loom close ' + first.id).test(error.message), 'tidy and close are offered');
  assert.match(first.output.read(0).data, /BUILD_LOG_MARKER/, 'the earlier run stays readable');
  assert.notEqual(ws.acquire(organized('build', 'fw'), 'bob').pane.id, first.id, 'another agent\'s key is its own');
  ws.close(first.id, 'alice');
  const second = ws.acquire(organized('build', 'fw'), 'alice');
  assert.equal(second.reused, false);
  assert.ok(second.pane.id > first.id);
  assert.notEqual(second.pane.run, first.run);

  // A transport that fails to start leaves an error pane holding the key; tidy frees it.
  const failing = new Workspace({ transports: { ...fake.transports, pty: () => { throw new Error('spawn failed'); } } });
  const broken = failing.acquire(organized('flash', 'fw'), 'alice').pane;
  assert.equal(broken.status, 'error');
  assert.throws(() => failing.acquire(organized('flash', 'fw'), 'alice'), error => error.status === 409 && error.reason === 'name_in_use');
  const applied = failing.tidy('alice', { group: 'fw', apply: [{ id: broken.id, run: broken.run }] });
  assert.deepEqual(applied.results.map(entry => [entry.id, entry.result]), [[broken.id, 'closed']]);
  failing.transports.pty = fake.transports.pty;
  assert.notEqual(failing.acquire(organized('flash', 'fw'), 'alice').pane.id, broken.id);

  // UART: the device is checked only when a pane is created, so a pane reconnecting while the
  // device is unplugged is reused (same ID, no second open).
  const serial = ws.acquire({ kind: 'uart', target: '/dev/ttyFAKE0', name: 'boot-console', group: 'fw' }, 'alice').pane;
  fake.unplug();
  sessionOf(fake.log, serial).events.onStatus('starting');
  const again = ws.acquire({ kind: 'uart', target: '/dev/ttyFAKE0', name: 'boot-console', group: 'fw' }, 'alice');
  assert.deepEqual([again.reused, again.pane.id, again.pane.status, fake.log.uart], [true, serial.id, 'starting', 1]);
  assert.throws(() => ws.acquire({ kind: 'uart', target: '/dev/ttyFAKE0', name: 'other', group: 'fw' }, 'alice'),
    error => error.status === 400 && /No serial device/.test(error.message), 'a new pane still needs the device');
  fake.plug();
});

// ---- C6: limits and configuration -------------------------------------------------------------

test('C6 per-agent and total limits in order; reuse at the limit', async context => {
  const loom = await startLoom(context, { LOOM_MAX_PANES: '4', LOOM_MAX_AGENT_PANES: '2' });
  assert.deepEqual(await loom.api('/organization', { role: 'alice' }), { version: 1, policy: 'strict', maxAgentPanes: 2, maxPanes: 4,
    kinds: ['shell', 'ssh', 'uart', 'can', 'eth', 'doc'], docRoot: null, input: ['force', 'share', 'guard'] });
  const post = (role, name, status) => loom.api('/panes', { method: 'POST', role, body: organized(name, 'fw'), status });
  const a1 = (await post('alice', 'one', 201)).pane;
  await post('alice', 'two', 201);
  assert.equal((await post('alice', 'one', 200)).pane.id, a1.id, 'reuse is allowed at the limit');
  const agentLimit = await post('alice', 'three', 429);
  assert.equal(agentLimit.reason, 'agent_limit');
  assert.match(agentLimit.error, /loom tidy and the same --group/);
  await post('bob', 'one', 201);
  await loom.open({ kind: 'shell' });
  const total = await post('bob', 'two', 429);
  assert.equal(total.reason, 'pane_limit');
  assert.equal((await loom.api('/panes')).panes.length, 4);
});

test('C6 configuration: a total of 1 starts; bad policy or limits fail; empty values mean unset', async context => {
  const one = await startLoom(context, { LOOM_MAX_PANES: '1' });
  assert.deepEqual(await one.api('/organization'), { version: 1, policy: 'strict', maxAgentPanes: 1, maxPanes: 1,
    kinds: ['shell', 'ssh', 'uart', 'can', 'eth', 'doc'], docRoot: null, input: ['force', 'share', 'guard'] });

  const config = env => serverConfig({ LOOM_PORT: '0', LOOM_SESSION_FILE: '/x/s.json', ...env });
  assert.deepEqual([config({}).agentPolicy, config({}).maxAgentPanes], ['strict', 8]);
  assert.deepEqual([config({ LOOM_AGENT_POLICY: '', LOOM_MAX_AGENT_PANES: '' }).agentPolicy,
    config({ LOOM_AGENT_POLICY: '', LOOM_MAX_AGENT_PANES: '' }).maxAgentPanes], ['strict', 8]);
  assert.equal(config({ LOOM_AGENT_POLICY: 'compat' }).agentPolicy, 'compat');
  assert.equal(config({ LOOM_MAX_PANES: '3' }).maxAgentPanes, 3, 'the default is clamped to the total');
  assert.equal(config({ LOOM_MAX_PANES: '20', LOOM_MAX_AGENT_PANES: '20' }).maxAgentPanes, 20);
  for (const value of ['lenient', 'STRICT', ' strict', 'compat,strict']) {
    assert.throws(() => config({ LOOM_AGENT_POLICY: value }), /LOOM_AGENT_POLICY must be strict or compat/, value);
  }
  for (const [value, total] of [['0', undefined], ['65', undefined], ['9', '8'], ['x', undefined], ['1.5', undefined], ['-1', undefined]]) {
    assert.throws(() => config({ LOOM_MAX_AGENT_PANES: value, ...(total ? { LOOM_MAX_PANES: total } : {}) }),
      /LOOM_MAX_AGENT_PANES must be an integer from 1 to/, value);
  }

  // up passes both settings to a Loom it starts, so on macOS it starts desktop/main.mjs with them.
  assert.equal(customWorkspace({ LOOM_AGENT_POLICY: 'strict' }), true);
  assert.equal(customWorkspace({ LOOM_MAX_AGENT_PANES: '4' }), true);
  assert.equal(customWorkspace({ LOOM_AGENT_POLICY: '', LOOM_MAX_AGENT_PANES: '' }), false, 'empty is unset');

  const dir = scratchDir(context, 'loom-badcfg-');
  const env = { ...process.env, LOOM_PORT: String(await freePort()), LOOM_DEFAULT_SHELL: '0', LOOM_SESSION_FILE: join(dir, 's.json'),
    LOOM_CAPTURE_DIR: join(dir, 'c'), LOOM_AGENT_POLICY: 'lenient' };
  delete env.LOOM_MAX_AGENT_PANES;
  const server = child(context, ['src/server.mjs'], env);
  const ended = await server.ended;
  assert.equal(ended.code, 1);
  assert.match(server.output(), /LOOM_AGENT_POLICY must be strict or compat/);
});

// ---- C7 / C8: rename --------------------------------------------------------------------------

test('C7 rename: own panes for agents, any pane for the user, locks, holders, stale runs and bad names', async context => {
  const org = await serve(context);
  const pane = await org.open(organized('build', 'fw'), 'alice');
  const rename = (role, body, status, id = pane.id) => org.api('/panes/' + id, { method: 'PATCH', role, body, status });

  assert.deepEqual([(await rename('alice', { run: pane.run, name: 'compile' }, 200)).pane.name, org.view(pane.id).nameBy], ['compile', 'alice']);
  assert.equal((await rename('bob', { run: pane.run, name: 'mine' }, 403)).error.length > 0, true);
  await rename('agent', { run: pane.run, name: 'mine' }, 403);
  await rename('alice', { run: pane.run, name: 'x' }, 404, 999);
  assert.equal((await rename('alice', { run: 'ffffffffffffffff-1', name: 'x' }, 409)).reason, 'run_changed');
  for (const [role, body] of [
    ['alice', { run: pane.run, name: 'Bad Name' }], ['alice', { run: pane.run, name: '' }], ['alice', { run: pane.run, name: null }],
    ['alice', { run: pane.run, name: 'x'.repeat(33) }], ['human', { run: pane.run, name: 'two\nlines' }],
    ['human', { run: pane.run, name: 'bidi\u202Eflip' }], ['human', { run: pane.run, name: 'x'.repeat(65) }],
    ['human', { run: pane.run, name: 7 }], ['alice', { name: 'nope' }], ['alice', { run: pane.run, name: 'ok', note: 'x' }],
  ]) await rename(role, body, 400);
  assert.equal(org.view(pane.id).name, 'compile', 'refused renames changed nothing');

  const human = await rename('human', { run: pane.run, name: '  Flash   console ' }, 200);
  assert.deepEqual([human.pane.name, human.pane.nameBy, human.pane.purpose], ['Flash console', 'human', 'build']);
  assert.equal((await rename('alice', { run: pane.run, name: 'mine' }, 409)).reason, 'name_locked', 'the user name is a lock');
  assert.deepEqual([(await rename('human', { run: pane.run, name: null }, 200)).pane.name, org.view(pane.id).nameBy], [null, null]);
  assert.equal((await rename('alice', { run: pane.run, name: 'again' }, 200)).pane.name, 'again', 'a cleared lock frees the name');

  org.workspace.take(pane.id, 'bob');
  assert.equal((await rename('alice', { run: pane.run, name: 'held' }, 409)).reason, 'agent_owns');
  org.workspace.release(pane.id, 'bob', { generation: org.view(pane.id).generation });
  org.workspace.take(pane.id, 'human');
  assert.equal((await rename('alice', { run: pane.run, name: 'held' }, 409)).reason, 'human_owns');
  await rename('human', { run: pane.run, name: 'User owns it' }, 200);
  org.workspace.release(pane.id, 'human', { generation: org.view(pane.id).generation });
  await rename('human', { run: pane.run, name: null }, 200);
  org.workspace.take(pane.id, 'alice');
  assert.equal((await rename('alice', { run: pane.run, name: 'own-lease' }, 200)).pane.name, 'own-lease', 'its own lease is no obstacle');

  // A user rename racing an agent rename: the user's name always survives.
  for (let round = 0; round < 10; round++) {
    await rename('human', { run: pane.run, name: null }, 200);
    const [user, agent] = await Promise.all([
      fetch(org.url + '/api/panes/' + pane.id, { method: 'PATCH', headers: { Authorization: 'Bearer ' + org.human, 'Content-Type': 'application/json' },
        body: JSON.stringify({ run: pane.run, name: 'User ' + round }) }),
      socketRequest(org.socket, '/api/panes/' + pane.id, { method: 'PATCH', headers: { 'X-Loom-Agent': 'alice', 'Content-Type': 'application/json' },
        body: JSON.stringify({ run: pane.run, name: 'flash-' + round }) }),
    ]);
    assert.equal(user.status, 200);
    assert.ok([200, 409].includes(agent.status));
    assert.deepEqual([org.view(pane.id).name, org.view(pane.id).nameBy], ['User ' + round, 'human']);
  }
});

test('C8 CLI rename changes only name and nameBy; the original purpose still finds the pane', async context => {
  const org = await serve(context);
  const alice = org.cliEnv('alice');
  const id = Number((await cli(['open', 'shell', '--name', 'build', '--group', 'fw'], alice)).out);
  const before = org.view(id);
  const renamed = await cli(['rename', String(id), 'flash'], alice);
  assert.equal(renamed.code, 0, renamed.err);
  assert.equal(renamed.out, 'pane ' + id + ' name: flash\n');
  const after = org.view(id);
  assert.deepEqual({ ...after, name: before.name, nameBy: before.nameBy }, before, 'ID, run, title, purpose and creator unchanged');
  assert.deepEqual([after.name, after.nameBy, after.purpose], ['flash', 'alice', 'build']);
  const reopened = await cli(['open', 'shell', '--name', 'build', '--group', 'fw'], alice);
  assert.equal(Number(reopened.out), id, 'the purpose, not the display name, is the key');
  assert.notEqual(Number((await cli(['open', 'shell', '--name', 'flash', '--group', 'fw'], alice)).out), id);
  assert.equal((await cli(['rename', String(id), 'x'], org.cliEnv('bob'))).code, 1, 'bob did not open it');
  assert.equal((await cli(['rename', String(id), 'Bad Name'], alice)).code, 2);
});

// ---- C9: tidy ---------------------------------------------------------------------------------

test('C9 tidy previews, applies only named runs that still qualify, and never touches other panes', async context => {
  const org = await serve(context, { workspace: { maxAgentPanes: 32 } });
  const ws = org.workspace;
  const make = (spec, who = 'alice') => ws.acquire(spec, who).pane;
  const exit = pane => sessionOf(org.log, pane).events.onExit(0);
  const exited = make(organized('exited', 'fw'));
  exit(exited);
  const idle = make(organized('idle', 'fw'));
  const uart = make({ kind: 'uart', target: '/dev/ttyFAKE0', name: 'boot-console', group: 'fw' });
  const ssh = make({ kind: 'ssh', target: 'pi@board', name: 'board', group: 'fw' });
  const held = make(organized('held', 'fw'));
  ws.take(held.id, 'alice');
  const watched = make(organized('watched', 'fw'));
  exit(watched);
  ws.watch([watched.id], 'bob');
  const dirty = make(organized('dirty', 'fw'));
  ws.take(dirty.id, 'human');
  await ws.input(dirty.id, 'human', 'half typed', dirty.ownership.generation);
  ws.release(dirty.id, 'human', { generation: dirty.ownership.generation });
  exit(dirty);
  const locked = make(organized('locked', 'fw'));
  ws.rename(locked.id, 'human', { run: locked.run, name: 'Keep me' });
  const starting = make({ kind: 'uart', target: '/dev/ttyFAKE1', name: 'starting', group: 'fw' });
  sessionOf(org.log, starting).events.onStatus('starting');
  const selfWatched = make(organized('self-watched', 'fw'));
  ws.watch([selfWatched.id], 'alice');
  // Not alice's or not this group: never listed, never closed.
  const otherGroup = make(organized('exited', 'other'));
  exit(otherGroup);
  const bobs = make(organized('exited', 'fw'), 'bob');
  exit(bobs);
  const users = make({ kind: 'shell', group: 'fw' }, 'human');
  const count = () => ws.list().length;
  const total = count();

  const preview = await org.api('/tidy', { method: 'POST', role: 'alice', body: { group: ' fw ' } });
  assert.equal(count(), total, 'a preview closes nothing');
  const byId = list => Object.fromEntries(list.map(entry => [entry.id, entry.reason]));
  assert.deepEqual(byId(preview.candidates), { [exited.id]: 'exited', [idle.id]: 'idle_shell', [selfWatched.id]: 'idle_shell' });
  assert.deepEqual(byId(preview.kept), {
    [uart.id]: 'live_connection', [ssh.id]: 'live_connection', [held.id]: 'input_held', [watched.id]: 'watched',
    [dirty.id]: 'dirty', [locked.id]: 'name_locked', [starting.id]: 'starting',
  });
  for (const entry of [...preview.candidates, ...preview.kept]) assert.equal(entry.run, ws.list().find(pane => pane.id === entry.id).run);

  const cliPreview = await cli(['tidy', '--group', 'fw'], org.cliEnv('alice'));
  assert.equal(cliPreview.code, 0, cliPreview.err);
  assert.ok(cliPreview.out.includes('candidate\t' + exited.id + ':' + exited.run + '\t'), cliPreview.out);
  assert.ok(cliPreview.out.includes('keep\t' + dirty.id + ':' + dirty.run + '\t'), cliPreview.out);
  assert.match(cliPreview.err, /nothing was closed/);
  assert.equal(count(), total);

  // Apply closes only what is named.
  const applied = await cli(['tidy', '--group', 'fw', '--apply', exited.id + ':' + exited.run], org.cliEnv('alice'));
  assert.equal(applied.code, 0, applied.err);
  assert.equal(applied.out, 'closed\t' + exited.id + ':' + exited.run + '\texited\n');
  assert.equal(count(), total - 1);
  assert.ok(ws.list().some(pane => pane.id === idle.id), 'an unnamed candidate stays');

  // Between preview and apply: a new watcher, a user rename, a replaced run, foreign IDs.
  ws.watch([idle.id], 'bob');
  ws.rename(selfWatched.id, 'human', { run: selfWatched.run, name: 'Mine now' });
  const reply = await org.api('/tidy', { method: 'POST', role: 'alice', body: { group: 'fw', apply: [
    { id: idle.id, run: idle.run }, { id: selfWatched.id, run: selfWatched.run }, { id: exited.id, run: exited.run },
    { id: bobs.id, run: bobs.run }, { id: users.id, run: users.run }, { id: otherGroup.id, run: otherGroup.run },
    { id: uart.id, run: 'ffffffffffffffff-' + uart.id },
  ] } });
  assert.deepEqual(reply.results.map(entry => [entry.id, entry.result, entry.reason]), [
    [idle.id, 'kept', 'watched'], [selfWatched.id, 'kept', 'name_locked'], [exited.id, 'gone', null],
    [bobs.id, 'kept', 'not_yours'], [users.id, 'kept', 'not_yours'], [otherGroup.id, 'kept', 'other_group'], [uart.id, 'gone', null],
  ]);
  assert.equal(count(), total - 1, 'nothing else was closed');

  // A replaced run: the old ID:RUN is gone, the new pane for the same purpose stays.
  ws.watch([], 'bob');
  const replacement = make(organized('exited', 'fw'));
  const again = await org.api('/tidy', { method: 'POST', role: 'alice', body: { group: 'fw', apply: [{ id: exited.id, run: exited.run }] } });
  assert.deepEqual(again.results.map(entry => entry.result), ['gone']);
  assert.ok(ws.list().some(pane => pane.id === replacement.id));
  // Repeating an apply deletes nothing more.
  const twice = await cli(['tidy', '--group', 'fw', '--apply', idle.id + ':' + idle.run, idle.id + ':' + idle.run], org.cliEnv('alice'));
  assert.equal(twice.out, 'closed\t' + idle.id + ':' + idle.run + '\tidle\ngone\t' + idle.id + ':' + idle.run + '\t-\n');
  for (const pane of [uart, ssh, held, watched, dirty, locked, starting, selfWatched, otherGroup, bobs, users, replacement]) {
    assert.ok(ws.list().some(entry => entry.id === pane.id), 'pane ' + pane.id + ' kept');
  }

  await org.api('/tidy', { method: 'POST', role: 'agent', body: { group: 'fw' }, status: 403 });
  await org.api('/tidy', { method: 'POST', role: 'human', body: { group: 'fw' }, status: 403 });
  await org.api('/tidy', { method: 'POST', role: 'alice', body: {}, status: 400 });
  await org.api('/tidy', { method: 'POST', role: 'alice', body: { group: 'fw', apply: [] }, status: 400 });
  await org.api('/tidy', { method: 'POST', role: 'alice', body: { group: 'fw', apply: [{ id: '1', run: 'x' }] }, status: 400 });
  assert.equal((await cli(['tidy', '--group', 'fw'], org.cliEnv())).code, 1, 'the legacy agent is refused');
});

// ---- C10: show --------------------------------------------------------------------------------

test('C10 show: any pane for a named agent, one per agent every 2 s, nothing else changes', async context => {
  const org = await serve(context);
  const mine = await org.open(organized('build', 'fw'), 'alice');
  const bobs = await org.open(organized('test', 'fw'), 'bob');
  const users = await org.open({ kind: 'shell' }, 'human');
  sessionOf(org.log, org.workspace.get(users.id)).events.onData('quiet\r\n');
  org.workspace.take(mine.id, 'alice');
  org.workspace.watch([users.id], 'bob');
  const snapshot = () => [mine, bobs, users].map(pane => {
    const { reveal, ...view } = org.view(pane.id);
    return { view, output: org.workspace.get(pane.id).output.read(0) };
  });
  const before = snapshot();
  const show = (role, pane, status = 200, body = { run: pane.run }) => org.api('/panes/' + pane.id + '/reveal', { method: 'POST', role, body, status });

  const first = (await show('alice', mine)).pane.reveal;
  assert.deepEqual(first, { seq: 1, by: 'alice', at: org.clock.now });
  org.clock.now += 500;
  assert.equal((await show('alice', bobs, 429)).reason, 'rate_limited');
  assert.deepEqual((await show('bob', bobs)).pane.reveal, { seq: 2, by: 'bob', at: org.clock.now }, 'each agent has its own limit');
  org.clock.now += 2000;
  assert.deepEqual((await show('alice', bobs)).pane.reveal, { seq: 3, by: 'alice', at: org.clock.now }, 'another agent\'s pane');
  org.clock.now += 2000;
  assert.equal((await show('alice', users)).pane.reveal.seq, 4, 'the user\'s pane');
  org.clock.now += 2000;
  await show('agent', mine, 403);
  await show('human', mine, 403);
  await show('alice', mine, 409, { run: 'ffffffffffffffff-1' });
  await show('alice', mine, 400, { run: mine.run, note: 'look here' });
  await show('alice', mine, 400, {});
  await org.api('/panes/999/reveal', { method: 'POST', role: 'alice', body: { run: 'x' }, status: 404 });
  assert.deepEqual(snapshot(), before, 'output, cursors, lease, generation and watches unchanged');
  assert.deepEqual(org.view(users.id).reveal, { seq: 4, by: 'alice', at: org.clock.now - 2000 });

  const shown = await cli(['show', String(mine.id)], org.cliEnv('alice'));
  assert.equal(shown.code, 0, shown.err);
  assert.equal(shown.out, 'pane ' + mine.id + ': show request 5 recorded\n');
  const limited = await cli(['show', String(mine.id)], org.cliEnv('alice'));
  assert.equal(limited.code, 1);
  assert.match(limited.err, /2 s/);
});

// ---- C11: list filters and strict parsing -----------------------------------------------------

test('C11 list filters AND together; plain output keeps its 8 columns; --details adds name and purpose', async context => {
  const org = await serve(context, { workspace: { policy: 'compat' } });
  const ws = org.workspace;
  const group = '펌웨어 검증';
  const h1 = ws.acquire({ kind: 'shell', group: '  펌웨어   검증 ' }, 'human').pane;
  const a1 = ws.acquire({ kind: 'shell', name: 'build', group }, 'alice').pane;
  ws.take(a1.id, 'alice');
  const a2 = ws.acquire({ kind: 'uart', target: '/dev/ttyFAKE0', name: 'boot-console', group: 'fw' }, 'alice').pane;
  const b1 = ws.acquire({ kind: 'ssh', target: 'pi@board', name: 'board', group: 'fw' }, 'bob').pane;
  ws.take(b1.id, 'bob');
  const l1 = ws.acquire({ kind: 'shell' }, 'agent').pane;
  ws.take(l1.id, 'agent');
  const f1 = ws.acquire({ kind: 'shell', name: 'x', group: 'fw' }, 'free').pane;
  ws.take(f1.id, 'free');
  const e1 = ws.acquire({ kind: 'shell', name: 'old', group: 'fw' }, 'alice').pane;
  sessionOf(org.log, e1).events.onExit(1);
  const u1 = ws.acquire({ kind: 'shell', group: 'fw' }, 'human').pane;
  ws.take(u1.id, 'human');
  ws.watch([a2.id], 'bob');

  const alice = org.cliEnv('alice');
  const ids = async (...args) => {
    const result = await cli(['list', ...args], alice);
    assert.equal(result.code, 0, args.join(' ') + ': ' + result.err);
    return result.out.split('\n').filter(Boolean).map(line => Number(line.split('\t')[0]));
  };
  const all = [h1, a1, a2, b1, l1, f1, e1, u1].map(pane => pane.id);
  assert.deepEqual(await ids(), all);
  assert.deepEqual(await ids('--kind', 'uart'), [a2.id]);
  assert.deepEqual(await ids('--group', ' 펌웨어  검증'), [h1.id, a1.id]);
  assert.deepEqual(await ids('--by', 'alice'), [a1.id, a2.id, e1.id]);
  assert.deepEqual(await ids('--by', 'human'), [h1.id, u1.id]);
  assert.deepEqual(await ids('--by', 'agent'), [l1.id]);
  assert.deepEqual(await ids('--mine'), [a1.id, a2.id, e1.id]);
  assert.deepEqual(await ids('--status', 'exited'), [e1.id]);
  assert.deepEqual(await ids('--input', 'free'), [h1.id, a2.id, e1.id]);
  assert.deepEqual(await ids('--input', 'human'), [u1.id]);
  assert.deepEqual(await ids('--input', 'alice'), [a1.id]);
  assert.deepEqual(await ids('--input', 'agent:free'), [f1.id]);
  assert.deepEqual(await ids('--input', 'agent'), [l1.id]);
  assert.deepEqual(await ids('--name', 'BUI'), [a1.id]);
  assert.deepEqual(await ids('--name', 'ttyfake'), [a2.id], 'the title is searched too');
  assert.deepEqual(await ids('--by', 'alice', '--group', 'fw', '--kind', 'uart'), [a2.id]);
  assert.deepEqual(await ids('--by', 'bob', '--kind', 'uart'), []);
  assert.equal((await cli(['list', '--by', 'bob', '--kind', 'uart'], alice)).out, '', 'no match: success, no rows');

  const plain = (await cli(['list', '--kind', 'uart'], alice)).out;
  assert.equal(plain, [a2.id, 'uart', 'running', 'input:free', 'by:alice', 'watched:bob', 'group:fw', '/dev/ttyFAKE0 @ 115200'].join('\t') + '\n');
  const exitedRow = (await cli(['list', '--status', 'exited'], alice)).out;
  assert.equal(exitedRow, [e1.id, 'shell', 'exited(1)', 'input:free', 'by:alice', '-', 'group:fw', 'shell'].join('\t') + '\n');
  const details = (await cli(['list', '--details', '--group', group], alice)).out.split('\n').filter(Boolean);
  assert.deepEqual(details, [
    [h1.id, 'shell', 'running', 'input:free', 'by:human', '-', 'group:' + group, 'shell', 'name:-', 'purpose:-'].join('\t'),
    [a1.id, 'shell', 'running', 'input:agent:alice', 'by:alice', '-', 'group:' + group, 'shell', 'name:build', 'purpose:build'].join('\t'),
  ]);
  const json = JSON.parse((await cli(['list', '--json', '--input', 'agent:free'], alice)).out);
  assert.ok(Array.isArray(json));
  assert.deepEqual(json, [org.view(f1.id)]);
});

test('C11 unknown, extra and conflicting options are usage errors before any request', async context => {
  const requests = [];
  const fake = await fakeAgentSocket(context, (req, res) => { requests.push(req.method + ' ' + req.url); res.end('{}'); });
  const env = { LOOM_SESSION_FILE: fake.sessionFile, LOOM_AGENT: 'alice' };
  for (const args of [
    ['open', 'shell', '--nmae', 'x'], ['list', '--knd', 'uart'], ['list', '--json', '--details'], ['list', '--mine', '--by', 'bob'],
    ['list', 'extra'], ['list', '--kind', 'telnet'], ['list', '--status', 'done'], ['list', '--input', 'Bad!'], ['list', '--by', 'Bob'],
    ['list', '--json=yes'], ['list', '--kind', 'shell', '--kind', 'uart'], ['open', 'shell', 'extra'], ['open', 'ssh'], ['open', 'ssh', 'a', 'b'],
    ['open', 'shell', '--name', 'Bad Name', '--group', 'g'], ['open', 'shell', '--name=', '--group', 'g'], ['open', 'shell', '--baud', '9600'],
    ['open', 'shell', '--filter', 'udp'], ['rename', '1'], ['rename', '1', 'a', 'b'], ['rename', 'x', 'a'], ['rename', '1', 'Bad Name'],
    ['rename', '1', 'a', '--json'], ['show'], ['show', '1', '2'], ['show', '1', '--note', 'x'], ['tidy'], ['tidy', '--group', 'g', 'extra'],
    ['tidy', '--group', 'g', '--apply'], ['tidy', '--group', 'g', '--apply', '5'], ['tidy', '--group', 'g', '--apply', 'x:abc'],
    ['tidy', '--group', '  '], ['tidy', '--group', 'g', '--json=1'],
  ]) {
    const result = await cli(args, env);
    assert.equal(result.code, 2, args.join(' ') + ': ' + result.err);
    assert.equal(result.out, '', args.join(' '));
  }
  assert.deepEqual(requests, [], 'nothing reached the server');
});

// ---- C12: feature probe and access ------------------------------------------------------------

test('C12 a new CLI writes nothing to an old server for organized open, rename, show and tidy', async context => {
  const requests = [];
  const old = await fakeAgentSocket(context, (req, res) => {
    requests.push(req.method + ' ' + req.url);
    if (req.url === '/api/panes' && req.method === 'POST') {
      res.writeHead(201, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ pane: { id: 7, kind: 'shell' } }));
    }
    if (req.url === '/api/panes') return res.end(JSON.stringify({ panes: [{ id: 7, kind: 'shell', run: 'r-7', status: 'running', title: 'shell' }] }));
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });
  const env = { LOOM_SESSION_FILE: old.sessionFile, LOOM_AGENT: 'alice' };
  for (const args of [['open', 'shell', '--name', 'build', '--group', 'fw'], ['rename', '7', 'x'], ['show', '7'], ['tidy', '--group', 'fw'],
    ['tidy', '--group', 'fw', '--apply', '7:r-7']]) {
    requests.length = 0;
    const result = await cli(args, env);
    assert.equal(result.code, 1, args.join(' '));
    assert.match(result.err, /does not know this feature.*update Loom and restart it/i, args.join(' '));
    assert.deepEqual(requests, ['GET /api/organization'], args.join(' ') + ': no write');
  }
  const unsupported = await fakeAgentSocket(context, (req, res) => { requests.push(req.method + ' ' + req.url); res.end(JSON.stringify({ version: 2 })); });
  requests.length = 0;
  assert.equal((await cli(['show', '7'], { LOOM_SESSION_FILE: unsupported.sessionFile, LOOM_AGENT: 'alice' })).code, 1);
  assert.deepEqual(requests, ['GET /api/organization']);
  requests.length = 0;
  assert.equal((await cli(['open', 'shell'], env)).code, 0, 'a plain open still works on an old server');
  assert.equal((await cli(['list', '--kind', 'shell'], env)).out.split('\t')[0], '7', 'filters run in the CLI');

  // A new server: a missing pane is not an upgrade problem.
  const org = await serve(context);
  for (const args of [['rename', '999', 'x'], ['show', '999'], ['tidy', '--group', 'fw', '--apply', '999:r']]) {
    const result = await cli(args, org.cliEnv('alice'));
    if (args[0] === 'tidy') {
      assert.equal(result.code, 0, result.err);
      assert.equal(result.out, 'gone\t999:r\t-\n');
    } else {
      assert.equal(result.code, 1, args.join(' '));
      assert.match(result.err, /No pane 999/);
      assert.doesNotMatch(result.err, /update Loom/);
    }
  }
  // The new routes keep the TCP guards: token, loopback Host and same origin.
  for (const [method, path] of [['GET', '/api/organization'], ['POST', '/api/tidy'], ['PATCH', '/api/panes/1'], ['POST', '/api/panes/1/reveal']]) {
    assert.equal((await rawRequest(org.port, { method, path })).status, 401, path);
    const foreign = await rawRequest(org.port, { method, path, headers: { Authorization: 'Bearer ' + org.human, Origin: 'http://evil.invalid' } });
    assert.equal(foreign.status, 403, path);
  }
});

// ---- Fix 1 (review round 1): reproductions --------------------------------------------------------

test('fix1 #1 an option without its value never takes the next option as the value', async context => {
  const requests = [];
  const fake = await fakeAgentSocket(context, (req, res) => {
    requests.push(req.method + ' ' + req.url);
    res.end(req.url === '/api/organization' ? JSON.stringify({ version: 1 }) : JSON.stringify({ panes: [] }));
  });
  const env = { LOOM_SESSION_FILE: fake.sessionFile, LOOM_AGENT: 'alice' };
  for (const args of [
    ['open', 'shell', '--name', 'build', '--group', '--nmae', 'x'], ['list', '--name', '--knd'], ['list', '--kind', '--json'],
    ['open', 'eth', '--filter', '--display', 'doip', '--name', 'cap', '--group', 'g'], ['tidy', '--group', '--json'],
    ['open', 'shell', '--name', '-b', '--group', 'g'],
  ]) {
    const result = await cli(args, env);
    assert.equal(result.code, 2, args.join(' ') + ': ' + result.err);
    assert.match(result.err, /--[a-z-]+=VALUE/, 'how to pass a value that starts with -');
  }
  assert.deepEqual(requests, [], 'nothing reached the server');
  // A value that looks like an option goes in the --option=VALUE form.
  assert.equal((await cli(['list', '--name=--knd'], env)).code, 0);
  assert.deepEqual(requests, ['GET /api/panes']);
});

test('fix1 #2 an empty, null or omitted shell target is the same connection', async () => {
  const fake = fakes();
  const ws = new Workspace({ transports: fake.transports });
  const first = ws.acquire({ kind: 'shell', target: '', name: 'build', group: 'fw' }, 'alice');
  const second = ws.acquire({ kind: 'shell', target: null, name: 'build', group: 'fw' }, 'alice');
  const third = ws.acquire({ kind: 'shell', name: 'build', group: 'fw' }, 'alice');
  assert.deepEqual([second.reused, third.reused], [true, true]);
  assert.deepEqual([second.pane.id, third.pane.id, second.pane.run, third.pane.run], [first.pane.id, first.pane.id, first.pane.run, first.pane.run]);
  assert.equal(fake.log.pty, 1, 'one transport start');
});

test('fix1 #3 limit and exited-key messages say how to review and free panes, whatever the spec', async () => {
  const fake = fakes();
  const ws = new Workspace({ transports: fake.transports, maxPanes: 2, maxAgentPanes: 2 });
  const build = ws.acquire(organized('build', 'fw'), 'alice').pane;
  sessionOf(fake.log, build).events.onData('BUILD_LOG\r\n');
  sessionOf(fake.log, build).events.onExit(1);
  // Another connection under the exited pane's purpose: still name_in_use, with read, preview and close.
  for (const spec of [organized('build', 'fw'), { kind: 'ssh', target: 'pi@board', name: 'build', group: 'fw' }]) {
    assert.throws(() => ws.acquire(spec, 'alice'), error => error.status === 409 && error.reason === 'name_in_use'
      && /loom read 1/.test(error.message) && /loom tidy/.test(error.message) && /--apply 1:/.test(error.message)
      && /loom close 1/.test(error.message), JSON.stringify(spec));
  }
  assert.equal(ws.get(build.id).status, 'exited', 'the record stays');
  assert.match(ws.get(build.id).output.read(0).data, /BUILD_LOG/, 'its output stays');
  ws.acquire(organized('other', 'fw'), 'bob');
  assert.throws(() => ws.acquire(organized('third', 'fw'), 'bob'), error => error.status === 429 && error.reason === 'pane_limit'
    && /loom list --mine/.test(error.message) && /loom tidy/.test(error.message) && /loom close ID/.test(error.message));
});

test('fix1 #4 a group with spaces and a literal $ is never put in a command to paste; apply with the same group works', async context => {
  const org = await serve(context);
  const group = 'fw $HOME `x` "q"';
  const exited = org.workspace.acquire(organized('build', group), 'alice').pane;
  sessionOf(org.log, exited).events.onExit(0);
  const env = org.cliEnv('alice');
  const preview = await cli(['tidy', '--group', group], env);
  assert.equal(preview.code, 0, preview.err);
  const pair = exited.id + ':' + exited.run;
  assert.match(preview.err, new RegExp('--apply ' + pair));
  assert.doesNotMatch(preview.err, /loom tidy --group ["']?fw/, 'the group is not quoted into a command');
  const reopen = await cli(['open', 'shell', '--name', 'build', '--group', group], env);
  assert.equal(reopen.code, 3, reopen.err);
  assert.doesNotMatch(reopen.err, /--group ["']?fw/);
  const applied = await cli(['tidy', '--group', group, '--apply', pair], env);
  assert.equal(applied.code, 0, applied.err);
  assert.equal(applied.out, 'closed\t' + pair + '\tbuild\n');
  const limited = new Workspace({ transports: fakes().transports, maxAgentPanes: 1 });
  limited.acquire(organized('one', group), 'alice');
  assert.throws(() => limited.acquire(organized('two', group), 'alice'),
    error => error.reason === 'agent_limit' && !/--group ["']?fw/.test(error.message) && /loom tidy/.test(error.message));
});

test('fix1 #5 show reports a recorded request and its number, not that the user saw it', async context => {
  const org = await serve(context);
  const pane = org.workspace.acquire(organized('build', 'fw'), 'alice').pane;
  const shown = await cli(['show', String(pane.id)], org.cliEnv('alice'));
  assert.equal(shown.code, 0, shown.err);
  assert.doesNotMatch(shown.out, /shown to the user/);
  assert.equal(shown.out, 'pane ' + pane.id + ': show request 1 recorded\n');
});

test('fix1 #6 an empty or blank purpose is a missing purpose, with the fix and the LOOM_AGENT hint', async context => {
  const org = await serve(context);
  for (const workspace of [org.workspace, new Workspace({ policy: 'compat', transports: fakes().transports })]) {
    for (const name of ['', '   ', '\t']) {
      assert.throws(() => workspace.acquire(organized(name, 'fw'), 'alice'), error => error.status === 400
        && error.reason === 'purpose_required' && /loom open shell --name build --group /.test(error.message)
        && /environment variable LOOM_AGENT/.test(error.message), workspace.policy + ' ' + JSON.stringify(name));
    }
  }
  const direct = await org.api('/panes', { method: 'POST', role: 'alice', body: organized('', 'fw'), status: 400 });
  assert.equal(direct.reason, 'purpose_required');
  for (const args of [['open', 'shell', '--name=', '--group', 'fw'], ['open', 'shell', '--name', '  ', '--group', 'fw']]) {
    const result = await cli(args, org.cliEnv('alice'));
    assert.equal(result.code, 2, result.err);
    assert.match(result.err, /loom open shell --name build --group /);
    assert.match(result.err, /LOOM_AGENT/);
  }
  assert.deepEqual(org.workspace.list(), [], 'nothing was opened');
});

// ---- C13: environment of pane shells ----------------------------------------------------------

test('C13 pane shells inherit neither policy variable', async context => {
  const env = childEnvironment({}, { PATH: '/bin', LOOM_AGENT_POLICY: 'strict', LOOM_MAX_AGENT_PANES: '3', Loom_Agent_Policy: 'compat',
    loom_max_agent_panes: '2', LOOM_PANE_GROUP: 'kept' });
  assert.deepEqual(Object.keys(env).filter(name => name.toUpperCase().startsWith('LOOM_')), ['LOOM_PANE_GROUP']);

  const loom = await startLoom(context, { LOOM_AGENT_POLICY: 'strict', LOOM_MAX_AGENT_PANES: '3' });
  const { id } = await loom.open(organized('probe', 'env'), 'alice');
  await loom.take(id, 'alice');
  const probe = windows
    ? "Write-Output ('ENV_' + [bool]$env:LOOM_AGENT_POLICY + '_' + [bool]$env:LOOM_MAX_AGENT_PANES)\r"
    : "printf 'ENV_%s_%s\\n' \"${LOOM_AGENT_POLICY:-none}\" \"${LOOM_MAX_AGENT_PANES:-none}\"\r";
  await until(async () => (await loom.output(id)).length > 0, 'prompt');
  await loom.write(id, probe, 'alice');
  await loom.waitFor(id, windows ? 'ENV_False_False' : 'ENV_none_none');
});

// ---- ORG-M2 G1: an agent names the task, not the kind of pane -------------------------------------

test('G1 an agent purpose or rename that only names a kind or a vague word is 400 generic_name; the user may use it', async context => {
  const org = await serve(context);
  const alice = org.cliEnv('alice');
  const examples = /fw-build.*uart-boot-log.*doip-capture/;
  for (const name of ['shell', 'uart2', 'pane-3']) {
    const result = await cli(['open', 'shell', '--name', name, '--group', 'fw'], alice);
    assert.equal(result.code, 2, name + ': ' + result.err);
    assert.match(result.err, examples, name);
    assert.equal(result.out, '');
  }
  for (const name of ['shell', 'ssh', 'uart', 'serial', 'can0', 'eth', 'ethernet', 'terminal', 'term', 'pane', 'tab', 'console',
    'session', 'tmp', 'temp', 'misc', 'default', 'new', 'main', 'agent', 'work', 'task', 'shell-2', 'shell_2', 'shell.2', 'tab10']) {
    const reply = await org.api('/panes', { method: 'POST', role: 'alice', body: organized(name, 'fw'), status: 400 });
    assert.equal(reply.reason, 'generic_name', name);
    assert.match(reply.error, examples, name);
  }
  assert.deepEqual(org.workspace.list(), [], 'nothing was opened');
  // Names that say what the work is pass, also when they start with a kind.
  const ok = await cli(['open', 'shell', '--name', 'fw-build', '--group', 'fw'], alice);
  assert.equal(ok.code, 0, ok.err);
  const id = Number(ok.out);
  for (const name of ['shell-build', 'uart-boot-log', 'can-trace', 'task-a', 'main-loop', 'eth-sim', 'shell-2b']) {
    await org.open(organized(name, 'fw'), 'alice');
  }
  // rename: the same rule for agents, none for the user.
  const run = org.view(id).run;
  const refused = await org.api('/panes/' + id, { method: 'PATCH', role: 'alice', body: { run, name: 'shell' }, status: 400 });
  assert.equal(refused.reason, 'generic_name');
  assert.match(refused.error, examples);
  const cliRename = await cli(['rename', String(id), 'term1'], alice);
  assert.equal(cliRename.code, 2, cliRename.err);
  assert.match(cliRename.err, examples);
  assert.deepEqual([org.view(id).name, org.view(id).nameBy], ['fw-build', 'alice'], 'the refused renames changed nothing');
  const human = await org.api('/panes/' + id, { method: 'PATCH', role: 'human', body: { run, name: 'shell' } });
  assert.deepEqual([human.pane.name, human.pane.nameBy, human.pane.purpose], ['shell', 'human', 'fw-build']);
  const userPane = await org.open({ kind: 'shell', name: 'shell' }, 'human');
  assert.equal(userPane.name, 'shell', 'the user names a pane as they like');
  assert.equal((await cli(['rename', String(id), 'flash-log'], alice)).code, 3, 'and that name stays locked');
});

test('G1 a pane that already holds a generic purpose is still found by it', async () => {
  const fake = fakes();
  const ws = new Workspace({ transports: fake.transports });
  // A pane opened before this rule: the rule in force is swapped out for that open only.
  const rule = ws.genericName;
  ws.genericName = /(?!)/;
  const old = ws.acquire(organized('shell', 'fw'), 'alice').pane;
  ws.genericName = rule;
  const again = ws.acquire(organized('shell', 'fw'), 'alice');
  assert.deepEqual([again.pane, again.reused], [old, true], 'reuse is not refused');
  assert.equal(fake.log.pty, 1);
  assert.throws(() => ws.acquire(organized('shell', 'other'), 'alice'), error => error.status === 400 && error.reason === 'generic_name',
    'a new pane with that purpose is');
  sessionOf(fake.log, old).events.onExit(0);
  assert.throws(() => ws.acquire(organized('shell', 'fw'), 'alice'), error => error.status === 409 && error.reason === 'name_in_use',
    'an exited one still holds its purpose');
});

// ---- ORG-M2 G2: tidy shows the display name ---------------------------------------------------------

test('G2 tidy preview and apply lines end with the display name: name, then purpose, then title', async context => {
  const org = await serve(context, { workspace: { policy: 'compat' } });
  const ws = org.workspace;
  const exit = pane => sessionOf(org.log, pane).events.onExit(0);
  const built = ws.acquire(organized('fw-build', 'fw'), 'alice').pane; // name = purpose
  exit(built);
  const renamed = ws.acquire(organized('idle-shell', 'fw'), 'alice').pane;
  ws.rename(renamed.id, 'alice', { run: renamed.run, name: 'flash-log' });
  const cleared = ws.acquire(organized('test-run', 'fw'), 'alice').pane;
  ws.rename(cleared.id, 'human', { run: cleared.run, name: 'Temp' });
  ws.rename(cleared.id, 'human', { run: cleared.run, name: null }); // the user cleared it: the purpose shows
  exit(cleared);
  const locked = ws.acquire(organized('board-log', 'fw'), 'alice').pane;
  ws.rename(locked.id, 'human', { run: locked.run, name: 'Boot 로그' });
  const unnamed = ws.acquire({ kind: 'shell', group: 'fw' }, 'alice').pane; // compat: no purpose, the title shows
  const env = org.cliEnv('alice');

  const preview = await cli(['tidy', '--group', 'fw'], env);
  assert.equal(preview.code, 0, preview.err);
  const lines = preview.out.trimEnd().split('\n').map(line => line.split('\t'));
  assert.ok(lines.every(columns => columns.length === 6), 'six columns as before: ' + preview.out);
  const last = Object.fromEntries(lines.map(columns => [Number(columns[1].split(':')[0]), [columns[0], columns.at(-1)]]));
  assert.deepEqual(last, {
    [built.id]: ['candidate', 'fw-build'], [renamed.id]: ['candidate', 'flash-log'], [cleared.id]: ['candidate', 'test-run'],
    [unnamed.id]: ['candidate', 'shell'], [locked.id]: ['keep', 'Boot 로그'],
  });
  assert.equal(lines.find(columns => columns[1].startsWith(locked.id + ':'))[4], 'name_locked', 'the reason column stays');

  const pairs = [built, renamed, locked].map(pane => pane.id + ':' + pane.run);
  const applied = await cli(['tidy', '--group', 'fw', '--apply', ...pairs, pairs[0], built.id + ':nope'], env);
  assert.equal(applied.code, 0, applied.err);
  assert.equal(applied.out, [
    'closed\t' + pairs[0] + '\tfw-build',
    'closed\t' + pairs[1] + '\tflash-log',
    'kept\t' + pairs[2] + '\tBoot 로그',
    'gone\t' + pairs[0] + '\t-',
    'gone\t' + built.id + ':nope\t-',
  ].join('\n') + '\n');
  assert.ok(applied.out.trimEnd().split('\n').every(line => line.split('\t').length === 3), 'three columns as before');
  assert.equal(applied.err, 'loom: kept ' + pairs[2] + ': name_locked\n', 'the reason of a kept pane, with its ID:RUN');
  const json = JSON.parse((await cli(['tidy', '--group', 'fw', '--json'], env)).out);
  assert.deepEqual(Object.keys(json), ['group', 'candidates', 'kept'], '--json is the server reply as before');
});
