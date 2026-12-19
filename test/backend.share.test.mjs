// Shared input, forced take and the user's lock (SHARE-M1): the state table of src/ownership.mjs,
// the discard-and-clear of a forced take, the HTTP contract on both listeners and the CLI.
//
// Transports are fakes whose waiting input the test controls, so the draining and discard paths
// run the same on every OS. The UART cases use the real transport on a port whose writes wait for
// the test. One flow runs the real server, CLI and shell.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { createApp } from '../src/app.mjs';
import { main } from '../src/cli.mjs';
import { INPUT_EVENTS_MAX, Ownership } from '../src/ownership.mjs';
import { TX_CHUNK } from '../src/transports/uart.mjs';
import { clearLineKey, Workspace } from '../src/workspace.mjs';
import { fakeAgentSocket, scratchDir, socketRequest, startLoom, until, windows } from './backend-support.mjs';

const [H, A, B, L] = ['human', 'alice', 'bob', 'agent']; // L: the legacy agent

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

function thrown(fn) {
  try { fn(); } catch (error) { return error; }
  return null;
}

// ---- C1-C4: the state table --------------------------------------------------------------------

const rel = (o, who, options = {}) => o.release(who, { generation: o.generation, inputRevision: o.inputRevision, ...options });
const snapshot = o => structuredClone({ holder: o.holder, generation: o.generation, dirty: o.dirty, inputRevision: o.inputRevision, ...o.view() });
const label = o => (o.shared ? (o.holder === null ? 'S3' : 'S4') : o.holder === null ? 'S0' : o.holder === H ? 'S1' : 'S2')
  + ({ [A]: 'A', [B]: 'B', [L]: 'L' }[o.holder] ?? '');

// Brings `o` into `state` and returns a G and an E it used before.
function build(o, state, { dirty, guarded, reclaimed, sharer }) {
  o.share(H, true);
  o.take(B);
  const old = { G: o.generation, E: o.shareEpoch };
  rel(o, B);
  o.share(H, false);
  if (dirty) { o.take(H); o.wrote(H); rel(o, H); }
  const agent = { A, B, L }[state[2]];
  if (state === 'S1') {
    if (reclaimed) o.share(H, true);
    o.take(H);
  } else if (state.startsWith('S2')) {
    o.share(H, true); // the way to an agent lease on a pane the user typed in
    o.take(agent);
    o.share(H, false);
  } else if (state !== 'S0') {
    o.share(sharer, true);
    if (agent) o.take(agent);
  }
  if (guarded) o.guard(H, true);
  assert.equal(label(o), state);
  assert.deepEqual([o.dirty, o.guarded, o.reclaimed], [dirty, guarded, reclaimed], state);
  return old;
}

// The actions as the HTTP layer calls them. `old` holds a G and an E from before. A write and a
// release name the actor's current marker, its stale G or E, or (…Other) the marker of the other
// side of a shared pane, which is null while the pane is not shared.
const control = (action, more = () => ({})) => (ws, pane, who, old) => ws.control(pane.id, who, { action, ...more(pane, old) });
const release = marker => control('release', (pane, old) => ({ generation: marker(pane.ownership, old) }));
const write = marker => (ws, pane, who, old) => ws.input(pane.id, who, 'w', marker(pane.ownership, old, who), { run: pane.run });
const ACT = {
  take: control('take'),
  force: control('force', pane => ({ run: pane.run })),
  on: control('share', pane => ({ on: true, run: pane.run })),
  off: control('share', pane => ({ on: false, run: pane.run })),
  guardOn: control('guard', pane => ({ on: true, run: pane.run })),
  guardOff: control('guard', pane => ({ on: false, run: pane.run })),
  release: release(o => o.generation),
  releaseOldG: release((o, old) => old.G),
  releaseOldE: release((o, old) => old.E),
  releaseOther: release(o => o.shareEpoch),
  write: write((o, old, who) => who === H && o.shared ? o.shareEpoch : o.generation),
  writeOldG: write((o, old) => old.G),
  writeOldE: write((o, old) => old.E),
  writeOther: write((o, old, who) => who === H && o.shared ? o.generation : o.shareEpoch),
};

// A cell is the next state, '=' (accepted, nothing changed), 'ok' (a write accepted), an HTTP
// status or the reason of a 409.
const STATES = ['S0', 'S1', 'S2A', 'S2B', 'S2L', 'S3', 'S4A', 'S4B', 'S4L'];
function row(text) {
  const cells = text.trim().split(/\s+/);
  assert.equal(cells.length, STATES.length, text);
  return Object.fromEntries(cells.map((cell, i) => [STATES[i], cell]));
}
const all = cell => row(STATES.map(() => cell).join(' '));
const each = fn => Object.fromEntries(STATES.map(state => [state, fn(state)]));
const STALE_RELEASES = { // refused before anyone asks who holds the lease
  releaseOldG: all('stale_generation'), releaseOldE: all('stale_generation'),
  releaseOther: each(state => /^S[34]/.test(state) ? 'stale_generation' : '400'),
};
const old = text => ({ writeOldG: row(text), writeOldE: row(text) });
const TABLE = {
  //               S0         S1         S2A        S2B        S2L        S3        S4A        S4B        S4L
  [H]: {
    take: row('     S1         =          S1         S1         S1         S1        S1         S1         S1'),
    release: row('  =          S0         not_owner  not_owner  not_owner  =         not_owner  not_owner  not_owner'),
    write: row('    not_owner  ok         not_owner  not_owner  not_owner  ok        ok         ok         ok'),
    ...old('        not_owner  stale_generation not_owner not_owner not_owner stale_generation stale_generation stale_generation stale_generation'),
    writeOther: each(state => /^S[34]/.test(state) ? 'stale_generation' : '400'),
    on: row('       S3         S3         S4A        S4B        S4L        =         =          =          ='),
    off: row('      =          =          =          =          =          S0        S2A        S2B        S2L'),
    force: all('403'),
    guardOn: each(state => state),
    guardOff: all('='),
    ...STALE_RELEASES,
  },
  [A]: {
    take: row('     S2A        human_owns =          agent_owns agent_owns S4A       =          agent_owns agent_owns'),
    force: row('    S2A        S2A        =          agent_owns agent_owns S4A       =          agent_owns agent_owns'),
    release: row('  =          not_owner  S0         agent_owns agent_owns =         S3         agent_owns agent_owns'),
    write: row('    not_owner  human_owns ok         agent_owns agent_owns not_owner ok         agent_owns agent_owns'),
    ...old('        not_owner  human_owns stale_generation agent_owns agent_owns not_owner stale_generation agent_owns agent_owns'),
    writeOther: row('400        400        400        400        400        not_owner stale_generation agent_owns agent_owns'),
    on: row('       S3         S3         S4A        agent_owns agent_owns =         =          =          ='),
    off: row('      =          =          =          =          =          not_sharer not_sharer not_sharer not_sharer'),
    guardOn: all('403'), guardOff: all('403'),
    ...STALE_RELEASES,
  },
  [B]: {
    take: row('     S2B        human_owns agent_owns =          agent_owns S4B       agent_owns =          agent_owns'),
    force: row('    S2B        S2B        agent_owns =          agent_owns S4B       agent_owns =          agent_owns'),
    release: row('  =          not_owner  agent_owns S0         agent_owns =         agent_owns S3         agent_owns'),
    write: row('    not_owner  human_owns agent_owns ok         agent_owns not_owner agent_owns ok         agent_owns'),
    ...old('        not_owner  human_owns agent_owns stale_generation agent_owns not_owner agent_owns stale_generation agent_owns'),
    writeOther: row('400        400        400        400        400        not_owner agent_owns stale_generation agent_owns'),
    on: row('       S3         S3         agent_owns S4B        agent_owns =         =          =          ='),
    off: row('      =          =          =          =          =          not_sharer not_sharer not_sharer not_sharer'),
    guardOn: all('403'), guardOff: all('403'),
    ...STALE_RELEASES,
  },
  [L]: {
    take: row('     S2L        human_owns agent_owns agent_owns =          S4L       agent_owns agent_owns ='),
    release: row('  =          not_owner  agent_owns agent_owns S0         =         agent_owns agent_owns S3'),
    write: row('    not_owner  human_owns agent_owns agent_owns ok         not_owner agent_owns agent_owns ok'),
    ...old('        not_owner  human_owns agent_owns agent_owns stale_generation not_owner agent_owns agent_owns stale_generation'),
    writeOther: row('400        400        400        400        400        not_owner agent_owns agent_owns stale_generation'),
    on: all('403'), off: all('403'), force: all('403'), guardOn: all('403'), guardOff: all('403'),
    ...STALE_RELEASES,
  },
};
// What a condition changes in the table, by actor and action.
const DIRTY = Object.fromEntries([A, B, L].map(who => [who, { take: { S0: 'dirty' } }]));
const LOCKED_ON = { S0: 'locked', S1: 'locked', S2A: 'locked', S2B: 'locked', S2L: 'locked' }; // on a shared pane it is a no-op
const GUARDED = {
  [H]: { guardOn: all('='), guardOff: each(state => state) },
  [A]: { force: all('locked'), on: LOCKED_ON }, // force also for the agent that holds the lease
  [B]: { force: all('locked'), on: LOCKED_ON },
};
const RECLAIMED = { [A]: { force: { S1: 'locked' } }, [B]: { force: { S1: 'locked' } } };
const BY_SHARER = { off: { S3: 'S0', S4A: 'S2A', S4B: 'S2B', S4L: 'S2L' } };

function* conditions() {
  for (const state of STATES) for (const dirty of [false, true]) for (const guarded of [false, true]) {
    for (const reclaimed of state === 'S1' ? [false, true] : [false]) {
      for (const sharer of /^S[34]/.test(state) ? [H, A, B] : [H]) yield [state, { dirty, guarded, reclaimed, sharer }];
    }
  }
}

function wanted(who, action, state, { dirty, guarded, reclaimed, sharer }) {
  let want = TABLE[who][action][state];
  if (dirty) want = DIRTY[who]?.[action]?.[state] ?? want;
  if (reclaimed) want = RECLAIMED[who]?.[action]?.[state] ?? want;
  if (sharer === who && who !== H) want = BY_SHARER[action]?.[state] ?? want;
  if (guarded) want = GUARDED[who]?.[action]?.[state] ?? want;
  return want;
}

test('C1-C4 state table: every actor, action, marker and state, clean or dirty, guarded, reclaimed, and by who shared', async () => {
  let cells = 0;
  const wrong = [];
  for (const [state, given] of conditions()) {
    for (const who of [H, A, B, L]) {
      assert.deepEqual(Object.keys(TABLE[who]).sort(), Object.keys(ACT).sort(), who + ' has every action');
      for (const action of Object.keys(ACT)) {
        const want = wanted(who, action, state, given);
        const moves = /^S\d/.test(want);
        const ws = new Workspace({ now: () => 1000, platform: 'linux',
          transports: { shellSpec: () => ({}), pty: (spec, events) => fakePty(events) } });
        const { pane } = ws.acquire({ kind: 'shell' }, H);
        const o = pane.ownership;
        const used = build(o, state, given);
        // Bytes wait in the terminal in every cell, except where a real change would drain first.
        const waits = !(moves && ['take', 'release', 'on'].includes(action));
        if (waits) { pane.session.stalled = true; pane.session.write('waiting'); }
        const look = () => ({ view: ws.list()[0], waiting: pane.session.waiting, wire: pane.session.wire });
        const before = look();
        const seq = before.view.inputEvents.at(-1).seq;
        let reply = null;
        let error = null;
        try { reply = await ACT[action](ws, pane, who, used); } catch (thrownError) { error = thrownError; }
        const after = look();
        cells += 1;
        try {
          if (want === '=') {
            assert.equal(error, null, error?.message);
            assert.equal(reply.event, null);
            assert.deepEqual(after, before, 'changes nothing');
          } else if (want === 'ok') {
            assert.equal(error, null, error?.message);
            const typed = who === H ? { dirty: true, inputRevision: before.view.inputRevision + 1 } : {};
            assert.deepEqual(after, { view: { ...before.view, ...typed }, waiting: 'waitingw', wire: '' });
          } else if (moves) {
            assert.equal(error, null, error?.message);
            assert.equal(label(o), want);
            assert.equal(o.controlRevision, before.view.controlRevision + 1, 'one change');
            const reports = !['take', 'release', 'force'].includes(action) || (action === 'take' && who === H && before.view.shared)
              || (action === 'force' && !before.view.shared);
            assert.equal(after.view.inputEvents.at(-1).seq, seq + (reports ? 1 : 0), 'events');
            assert.deepEqual(reply.event, reports ? after.view.inputEvents.at(-1) : null);
            const overrides = action === 'force' && !before.view.shared;
            assert.equal(after.waiting, !waits ? '' : !overrides ? 'waiting' : given.dirty ? '\x15' : '', 'waiting bytes');
          } else {
            assert.ok(error, 'is refused');
            if (/^\d+$/.test(want)) assert.equal(error.status, Number(want));
            else assert.deepEqual([error.status, error.reason], [409, want]);
            assert.deepEqual(after, before, 'a refusal changes nothing');
          }
        } catch (failure) {
          wrong.push(who + ' ' + action + ' in ' + state + ' ' + JSON.stringify(given) + ', want ' + want + ': ' + failure.message.split('\n')[0]);
        }
      }
    }
  }
  assert.deepEqual(wrong, []);
  // S0 and S2x: 4 conditions each, S1: 8, S3 and S4x: 12; for 4 actors and 14 actions.
  assert.equal(cells, (4 * 4 + 8 + 4 * 12) * 4 * 14);
});

test('markers: one increasing sequence, the user keeps E across agent leases, old G and E never work again', () => {
  const o = new Ownership();
  o.share(H, true);
  const epoch = o.shareEpoch;
  const seen = new Set([o.generation, epoch]);
  assert.equal(seen.size, 2, 'E is not the current G');
  for (const agent of [A, B]) {
    o.take(agent);
    assert.ok(!seen.has(o.generation) && o.generation > Math.max(...seen), 'a new G');
    seen.add(o.generation);
    o.check(H, epoch);
    o.check(agent, o.generation);
    assert.equal(thrown(() => o.check(agent, epoch)).reason, 'stale_generation', 'an agent never writes under E');
    assert.equal(thrown(() => o.check(H, o.generation)).reason, 'stale_generation', 'nor the user under G');
    if (agent === A) rel(o, agent);
  }
  const lease = o.generation;
  o.share(H, false);
  assert.equal(o.generation, lease, 'turning sharing off leaves the agent lease alone');
  o.check(B, lease);
  assert.equal(o.accepts(epoch), false);
  o.share(H, true);
  assert.notEqual(o.shareEpoch, epoch);
  for (const old of seen) if (old !== lease) assert.equal(thrown(() => o.check(H, old)).reason, 'stale_generation');
  assert.equal(thrown(() => o.check(H, undefined)).status, 400);
});

test('F1 the user lease becomes the shared epoch: the same marker keeps working across an agent turning sharing on', () => {
  const o = new Ownership();
  o.take(H);
  const lease = o.generation;
  o.wrote(H);
  o.share(A, true, { beforeChange: () => { throw new Error('no barrier on the user\'s own bytes'); } });
  assert.equal(o.shareEpoch, lease);
  assert.notEqual(o.generation, lease, 'the agent slot has its own marker');
  o.check(H, lease);
  o.take(A);
  o.check(H, lease);
  o.check(A, o.generation);
  assert.equal(o.dirty, true, 'the draft mark stays');
  rel(o, A);
  o.share(H, false);
  assert.equal(thrown(() => o.check(H, lease)).reason, 'not_owner');
});

test('F2/F3 an agent may share again after the user turned it off; a reclaimed lease refuses force until release or sharing', () => {
  const o = new Ownership();
  o.share(A, true);
  o.share(H, false);
  o.share(A, true);
  assert.equal(o.sharedBy, A, 'no block on sharing again');
  o.take(A);
  o.take(H);
  assert.deepEqual([label(o), o.reclaimed, o.shareEpoch], ['S1', true, null]);
  assert.equal(thrown(() => o.force(B)).reason, 'locked');
  rel(o, H);
  assert.equal(o.reclaimed, false);
  o.force(A, { clear: () => true });
  assert.equal(label(o), 'S2A', 'released: force works again');
  o.take(H);
  assert.equal(o.reclaimed, true, 'taken back from the agent');
  o.share(H, true);
  assert.equal(o.reclaimed, false, 'the user shared it');

  // Forced away, the agent is done, and the user takes it back from a free pane: still reclaimed.
  const p = new Ownership();
  p.take(H);
  assert.equal(p.reclaimed, false, 'a first take is not');
  p.force(A, { clear: () => true });
  rel(p, A);
  p.take(H);
  assert.equal(p.reclaimed, true);
  assert.equal(thrown(() => p.force(A)).reason, 'locked');
  p.invalidate();
  assert.equal(p.reclaimed, false, 'the lease is over');
});

test('events: consecutive numbers per run, the last 16 kept, one per real change, and one for a share ended by a reconnect', () => {
  let now = 5000;
  const o = new Ownership({ now: () => now });
  o.take(H);
  o.wrote(H);
  const seen = [];
  const forced = o.force(A, { discard: () => 7, clear: generation => { seen.push(generation, o.holder); return true; } });
  assert.deepEqual(seen, [o.generation, A], 'the line is cleared under the new lease');
  assert.deepEqual(forced, { seq: 1, type: 'force', by: A, at: 5000, from: H, dirty: true, cleared: true, dropped: 7, controlRevision: 2 });
  assert.equal(o.dirty, false);
  assert.equal(o.inputRevision, 1, 'clearing the line is not user input');
  assert.equal(o.force(A), null, 'a repeated force is no event');
  now += 1;
  o.share(H, true);
  o.guard(H, true);
  o.guard(H, true);
  o.take(H);
  o.guard(H, false);
  o.share(H, true);
  o.invalidate();
  o.invalidate();
  assert.deepEqual(o.inputEvents.map(event => [event.seq, event.type, event.by]), [
    [1, 'force', A], [2, 'share_on', H], [3, 'guard_on', H], [4, 'share_off', H], [5, 'guard_off', H], [6, 'share_on', H], [7, 'invalidated', null]]);
  assert.deepEqual([o.shared, o.sharedBy, o.sharedAt, o.shareEpoch], [false, null, null, null]);
  for (let i = 0; i < 10; i++) { o.share(A, true); o.share(A, false); }
  assert.equal(o.inputEvents.length, INPUT_EVENTS_MAX);
  assert.deepEqual(o.inputEvents.map(event => event.seq), Array.from({ length: 16 }, (_, i) => 12 + i));
  o.view().inputEvents[0].by = 'x';
  assert.notEqual(o.inputEvents[0].by, 'x', 'the view is a copy');
});

test('a force whose line could not be cleared says so and keeps the draft mark; a discard that fails changes nothing', () => {
  const o = new Ownership();
  o.take(H);
  o.wrote(H);
  const before = snapshot(o);
  assert.throws(() => o.force(A, { discard: () => { throw new Error('cannot discard'); } }), /cannot discard/);
  assert.deepEqual(snapshot(o), before);
  const event = o.force(A, { clear: () => false });
  assert.deepEqual([event.dirty, event.cleared, o.dirty, o.holder], [true, false, true, A]);
});

// ---- fakes -------------------------------------------------------------------------------------

// A PTY whose program can stop reading: bytes then wait (backlog) until drain() or discard().
function fakePty(events) {
  let queue = [];
  const s = {
    events, wire: '', stalled: false,
    write(data) { if (s.stalled) queue.push(data); else s.wire += data; },
    get waiting() { return queue.join(''); },
    backlog: () => Buffer.byteLength(queue.join('')),
    discard() { const bytes = s.backlog(); queue = []; return bytes; },
    drain() { s.stalled = false; s.wire += queue.join(''); queue = []; },
    resize() {},
    close() {},
  };
  return s;
}

// A serial port (the serialport API src/transports/uart.mjs uses) whose writes finish only when
// the test says so while it is held.
function fakeSerial() {
  const bench = { ports: [], plugged: true };
  class Port {
    constructor() { this.handlers = {}; this.wire = ''; this.held = false; this.waiting = []; }
    open(done) { bench.ports.push(this); done(null); }
    on(name, fn) { this.handlers[name] = fn; }
    write(bytes, done) {
      this.wire += bytes.toString('utf8');
      if (this.held) this.waiting.push(done); else setImmediate(done, null);
    }
    close() {}
    next() { this.waiting.shift()?.(null); }
    resume() { this.held = false; while (this.waiting.length) this.next(); }
    unplug() { bench.plugged = false; this.handlers.close?.(); }
  }
  bench.serial = { SerialPort: Port, list: async () => bench.plugged ? [{ path: '/dev/ttyFAKE0', serialNumber: 'S1' }] : [] };
  Object.defineProperty(bench, 'port', { get: () => bench.ports.at(-1) });
  return bench;
}

// The real HTTP app and both listeners in this process, with the fakes above.
async function serve(context, options = {}) {
  const bench = fakeSerial();
  const clock = { now: 1_000_000 };
  const workspace = new Workspace({ now: () => clock.now, maxAgentPanes: 32, ...options, transports: {
    shellSpec: () => ({}), sshSpec: () => ({}), pty: (spec, events) => fakePty(events),
    can: (spec, events) => { events.onStatus('running'); return { close() {}, resize() {} }; },
    uartOptions: { serial: bench.serial, checkDevice: false, reconnectPollMs: 5, reconnectWindowMs: 2000 },
  } });
  const human = randomBytes(32).toString('hex');
  const { server, agentServer } = createApp({ workspace, tokens: { human }, port: 0 });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const dir = scratchDir(context, 'loom-share-');
  const socket = windows ? '\\\\.\\pipe\\loom-share-' + randomBytes(16).toString('hex') : join(dir, 's.sock');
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
  async function post(id, action, role, body, status = 200) {
    const headers = { 'Content-Type': 'application/json' };
    const text = JSON.stringify(body);
    const path = '/api/panes/' + id + '/' + action;
    let reply;
    if (role === H) {
      const response = await fetch(url + path, { method: 'POST', headers: { ...headers, Authorization: 'Bearer ' + human }, body: text });
      reply = { status: response.status, text: await response.text() };
    } else {
      if (role !== L) headers['X-Loom-Agent'] = role;
      reply = await socketRequest(socket, path, { method: 'POST', headers, body: text });
    }
    const value = JSON.parse(reply.text);
    assert.equal(reply.status, status, role + ' ' + text + ' -> ' + reply.text);
    return value;
  }
  const control = (id, role, body, status) => post(id, 'control', role, body, status);
  const input = (id, role, body, status) => post(id, 'input', role, body, status);
  const view = id => workspace.list().find(pane => pane.id === id);
  const cliEnv = name => ({ LOOM_SESSION_FILE: sessionFile, ...(name ? { LOOM_AGENT: name } : {}) });
  const shell = (who = H, extra = {}) => workspace.acquire({ kind: 'shell', ...(who === H ? {} : { name: 'fw-build', group: 'fw' }), ...extra }, who).pane;
  return { workspace, bench, clock, control, input, view, cliEnv, shell };
}

// The actions as the window and the CLI send them.
const forceBody = pane => ({ action: 'force', run: pane.run });
const shareBody = (pane, on) => ({ action: 'share', on, run: pane.run });
const guardBody = (pane, on) => ({ action: 'guard', on, run: pane.run });
// A refusal leaves the view, the events and the waiting bytes as they were.
async function refusal(app, pane, role, body, status, reason) {
  const before = [app.view(pane.id), pane.session.backlog?.() ?? pane.session.pending];
  const reply = await app.control(pane.id, role, body, status);
  if (reason !== undefined) assert.equal(reply.reason, reason, JSON.stringify(body) + ' -> ' + reply.error);
  assert.deepEqual([app.view(pane.id), pane.session.backlog?.() ?? pane.session.pending], before, 'a refused ' + body.action + ' changed nothing');
  return reply;
}

// ---- force -------------------------------------------------------------------------------------

test('F9 the key that clears a line: Escape in a Windows local shell, Ctrl-U everywhere else', () => {
  assert.equal(clearLineKey('shell', 'win32'), '\x1b');
  for (const platform of ['darwin', 'linux']) assert.equal(clearLineKey('shell', platform), '\x15');
  for (const kind of ['ssh', 'uart']) for (const platform of ['win32', 'darwin', 'linux']) assert.equal(clearLineKey(kind, platform), '\x15');
});

test('C-force a forced take drops the waiting bytes, clears the line once and ends the user lease', async context => {
  for (const [platform, kind, key] of [['linux', 'shell', '\x15'], ['win32', 'shell', '\x1b'], ['win32', 'ssh', '\x15'], ['darwin', 'ssh', '\x15']]) {
    const app = await serve(context, { platform });
    const pane = app.workspace.acquire({ kind, target: kind === 'ssh' ? 'pi@board' : undefined }, H).pane;
    app.workspace.take(pane.id, H);
    const lease = pane.ownership.generation;
    await app.input(pane.id, H, { data: 'sent ', generation: lease });
    pane.session.stalled = true;
    await app.input(pane.id, H, { data: 'wäiting', generation: lease });
    const plain = await refusal(app, pane, A, { action: 'take' }, 409, 'human_owns');
    assert.equal(plain.error, 'The user owns input on this pane');
    const reply = await app.control(pane.id, A, forceBody(pane));
    assert.deepEqual(reply.event, { seq: 1, type: 'force', by: A, at: app.clock.now, from: H, dirty: true, cleared: true, dropped: 8, controlRevision: 2 });
    assert.deepEqual([reply.pane.ownerAgent, reply.pane.dirty, reply.pane.inputRevision], [A, false, 2]);
    assert.deepEqual(reply.pane.inputEvents, [reply.event]);
    assert.equal((await app.input(pane.id, H, { data: 'late', generation: lease }, 409)).reason, 'not_owner');
    await app.input(pane.id, A, { data: 'next\r', generation: reply.pane.generation });
    pane.session.drain();
    assert.equal(pane.session.wire, 'sent ' + key + 'next\r', platform + ' ' + kind);
    const again = await app.control(pane.id, A, forceBody(pane));
    assert.equal('event' in again, false, 'a repeated force reports no new event');
    assert.equal(pane.session.wire, 'sent ' + key + 'next\r', 'and clears nothing');
  }
});

test('C-force a clean pane gets no key; a dirty one the user released is cleared; force is never draining', async context => {
  const app = await serve(context, { platform: 'linux' });
  const held = app.shell();
  app.workspace.take(held.id, H);
  const taken = await app.control(held.id, A, forceBody(held));
  assert.deepEqual([taken.event.from, taken.event.dirty, taken.event.cleared, taken.event.dropped], [H, false, false, 0]);
  assert.equal(held.session.wire, '');

  const free = app.shell();
  const quiet = await app.control(free.id, A, forceBody(free));
  assert.deepEqual([quiet.pane.ownerAgent, quiet.event, quiet.pane.inputEvents], [A, undefined, []], 'nothing was overridden');

  const dirty = app.shell();
  app.workspace.take(dirty.id, H);
  await app.input(dirty.id, H, { data: 'half', generation: dirty.ownership.generation });
  app.workspace.release(dirty.id, H, { generation: dirty.ownership.generation });
  await refusal(app, dirty, A, { action: 'take' }, 409, 'dirty');
  assert.deepEqual([(await app.control(dirty.id, A, forceBody(dirty))).event].map(e => [e.from, e.dirty, e.cleared]), [[null, true, true]]);
  assert.equal(dirty.session.wire, 'half\x15');

  // Sharing: force is a plain take that does not wait. The user's bytes are still valid and stay.
  const shared = app.shell();
  await app.control(shared.id, H, shareBody(shared, true));
  shared.session.stalled = true;
  await app.input(shared.id, H, { data: 'mine', generation: shared.ownership.shareEpoch, run: shared.run });
  await refusal(app, shared, A, { action: 'take' }, 409, 'draining');
  const joined = await app.control(shared.id, A, forceBody(shared));
  assert.deepEqual([joined.pane.ownerAgent, joined.pane.shared, joined.event], [A, true, undefined]);
  shared.session.drain();
  assert.equal(shared.session.wire, 'mine');
});

test('C-force the lock and a reclaimed lease refuse force; a release lets it through', async context => {
  const app = await serve(context, { platform: 'linux' });
  const pane = app.shell();
  app.workspace.take(pane.id, H);
  pane.session.stalled = true;
  await app.input(pane.id, H, { data: 'keep me', generation: pane.ownership.generation });
  assert.equal((await app.control(pane.id, H, guardBody(pane, true))).event.type, 'guard_on');
  await refusal(app, pane, A, forceBody(pane), 409, 'locked');
  await refusal(app, pane, A, shareBody(pane, true), 409, 'locked');
  await app.control(pane.id, H, guardBody(pane, false));
  await app.control(pane.id, A, forceBody(pane));
  pane.session.drain();
  await app.control(pane.id, H, { action: 'take' });
  assert.equal(app.view(pane.id).reclaimed, true);
  await refusal(app, pane, A, forceBody(pane), 409, 'locked');
  await app.control(pane.id, H, { action: 'release', generation: pane.ownership.generation });
  assert.equal((await app.control(pane.id, A, forceBody(pane))).pane.ownerAgent, A);
  assert.equal(pane.session.wire, '\x15');

  // The lock leaves ordinary takes, running shares and leases as they are.
  const open = app.shell();
  await app.control(open.id, H, guardBody(open, true));
  const lease = (await app.control(open.id, A, { action: 'take' })).pane.generation;
  await app.input(open.id, A, { data: 'x', generation: lease });
  await app.control(open.id, H, shareBody(open, true));
  assert.deepEqual([app.view(open.id).guarded, app.view(open.id).shared, app.view(open.id).generation], [true, true, lease]);
});

test('fix1 #1 the lock refuses force from the agent that holds input too; its lease, queue and plain take go on', async context => {
  const app = await serve(context, { platform: 'linux' });
  for (const shared of [false, true]) {
    const pane = app.shell();
    if (shared) await app.control(pane.id, H, shareBody(pane, true));
    const lease = (await app.control(pane.id, A, { action: 'take' })).pane.generation;
    pane.session.stalled = true;
    await app.input(pane.id, A, { data: 'mine ', generation: lease });
    await app.control(pane.id, H, guardBody(pane, true));
    await refusal(app, pane, A, forceBody(pane), 409, 'locked');
    const before = app.view(pane.id);
    const forced = await cli(['take', String(pane.id), '--force'], app.cliEnv(A));
    assert.deepEqual([forced.code, forced.out], [3, ''], forced.err);
    assert.match(forced.err, /locked/);
    const plain = await cli(['take', String(pane.id)], app.cliEnv(A));
    assert.deepEqual([plain.code, plain.out], [0, 'pane ' + pane.id + ' input: agent alice\n'], plain.err);
    assert.deepEqual(app.view(pane.id), before);
    await app.input(pane.id, A, { data: 'still', generation: lease });
    pane.session.drain();
    assert.equal(pane.session.wire, 'mine still');
  }
});

// ---- share -------------------------------------------------------------------------------------

test('C-share an agent turns sharing on while the user types: every key arrives once and in order', async context => {
  for (const bodyRun of [true, false]) { // with the run (a new window) and without (the window before M2)
    const app = await serve(context, { platform: 'linux' });
    const pane = app.shell();
    app.workspace.take(pane.id, H);
    const marker = pane.ownership.generation;
    let typed = '';
    for (let i = 0; i < 60; i++) {
      const key = String.fromCharCode(97 + i % 26);
      if (i === 20) pane.session.stalled = true; // the user's own waiting bytes are no barrier
      if (i === 25) assert.equal((await app.control(pane.id, A, shareBody(pane, true))).pane.shareEpoch, marker);
      if (i === 30) pane.session.drain();
      if (i === 40) await app.control(pane.id, A, { action: 'take' });
      await app.input(pane.id, H, { data: key, generation: marker, ...(bodyRun ? { run: pane.run } : {}) });
      typed += key;
    }
    assert.equal(pane.session.wire, typed);
    assert.equal(pane.ownership.inputRevision, 60);
  }
});

test('C-share both write; a second agent is refused; off and on again; only the sharer agent turns it off', async context => {
  const app = await serve(context);
  const pane = app.shell();
  const on = await app.control(pane.id, H, shareBody(pane, true));
  assert.deepEqual(on.event, { seq: 1, type: 'share_on', by: H, at: app.clock.now, from: null, dirty: false, cleared: false, dropped: 0, controlRevision: 1 });
  const epoch = on.pane.shareEpoch;
  const write = (role, data, generation, status) => app.input(pane.id, role, { data, generation, run: pane.run }, status);
  await write(H, 'h1 ', epoch);
  const lease = (await app.control(pane.id, A, { action: 'take' })).pane.generation;
  await write(A, 'a1 ', lease);
  await write(H, 'h2 ', epoch);
  assert.equal(app.view(pane.id).dirty, true);
  await refusal(app, pane, B, { action: 'take' }, 409, 'agent_owns');
  await refusal(app, pane, A, shareBody(pane, false), 409, 'not_sharer');
  // A shared user write names the pane run.
  assert.equal((await app.input(pane.id, H, { data: 'x', generation: epoch }, 400)).reason, 'run_required');
  assert.equal((await app.input(pane.id, H, { data: 'x', generation: epoch, run: 'ffffffffffffffff-1' }, 409)).reason, 'run_changed');
  await app.control(pane.id, A, { action: 'release', generation: lease });
  await write(H, 'h3 ', epoch);
  const second = (await app.control(pane.id, A, { action: 'take' })).pane.generation;

  assert.equal((await app.control(pane.id, H, shareBody(pane, false))).pane.generation, second, 'the agent lease goes on');
  await write(A, 'a2 ', second);
  assert.equal((await write(H, 'x', epoch, 409)).reason, 'not_owner');
  const again = await app.control(pane.id, A, shareBody(pane, true));
  assert.equal(again.pane.sharedBy, A, 'no block on sharing again');
  assert.equal((await write(H, 'x', epoch, 409)).reason, 'stale_generation');
  await write(H, 'h4', again.pane.shareEpoch);
  assert.equal('event' in await app.control(pane.id, B, shareBody(pane, true)), false, 'already on: nothing to report');
  assert.equal(app.view(pane.id).sharedBy, A);
  await app.control(pane.id, A, shareBody(pane, false));
  await app.control(pane.id, H, guardBody(pane, true));
  await refusal(app, pane, A, shareBody(pane, true), 409, 'locked');
  assert.equal(pane.session.wire, 'h1 a1 h2 h3 a2 h4');
});

test('C-share turning it on waits for draining input, turning it off never does', async context => {
  const app = await serve(context);
  const pane = app.shell();
  app.workspace.take(pane.id, A);
  pane.session.stalled = true;
  await app.input(pane.id, A, { data: 'agent bytes', generation: pane.ownership.generation });
  for (const role of [H, A]) await refusal(app, pane, role, shareBody(pane, true), 409, 'draining');
  pane.session.drain();
  const epoch = (await app.control(pane.id, H, shareBody(pane, true))).pane.shareEpoch;
  pane.session.stalled = true;
  await app.input(pane.id, H, { data: 'user bytes', generation: epoch, run: pane.run });
  const off = await app.control(pane.id, H, shareBody(pane, false));
  assert.deepEqual([off.event.type, off.pane.shared, off.pane.ownerAgent], ['share_off', false, A]);
  assert.equal((await app.input(pane.id, H, { data: 'x', generation: epoch, run: pane.run }, 409)).reason, 'not_owner');
  await refusal(app, pane, H, { action: 'take' }, 409, 'draining');
});

test('C-share a shared pane is closed by nobody but the user, and tidy keeps it', async context => {
  const app = await serve(context);
  const pane = app.shell(A);
  const entry = { id: pane.id, run: pane.run };
  assert.equal(app.workspace.tidy(A, { group: 'fw' }).candidates.length, 1);
  await app.control(pane.id, A, shareBody(pane, true));
  assert.deepEqual(app.workspace.tidy(A, { group: 'fw' }).kept.map(kept => kept.reason), ['shared']);
  assert.deepEqual(app.workspace.tidy(A, { group: 'fw', apply: [entry] }).results, [{ ...entry, result: 'kept', reason: 'shared' }]);
  assert.equal(thrown(() => app.workspace.close(pane.id, B)).status, 403, 'not the creator comes first');
  assert.deepEqual([thrown(() => app.workspace.close(pane.id, A))].map(e => [e.status, e.reason]), [[409, 'shared']]);
  app.workspace.take(pane.id, A);
  await app.input(pane.id, H, { data: 'x', generation: pane.ownership.shareEpoch, run: pane.run });
  assert.deepEqual(app.workspace.tidy(A, { group: 'fw' }).kept.map(kept => kept.reason), ['input_held,shared,dirty']);
  assert.equal(thrown(() => app.workspace.close(pane.id, A)).reason, 'shared', 'its own lease does not help');
  assert.equal((await cli(['close', String(pane.id)], app.cliEnv(A))).code, 3);
  // Reuse by purpose keeps the sharing state.
  const before = app.view(pane.id);
  assert.deepEqual(app.workspace.view(app.workspace.acquire({ kind: 'shell', name: 'fw-build', group: 'fw' }, A).pane), before);
  await app.control(pane.id, A, shareBody(pane, false));
  app.workspace.close(pane.id, A);
  const users = app.shell(A);
  await app.control(users.id, A, shareBody(users, true));
  app.workspace.close(users.id, H);
  assert.deepEqual(app.workspace.list(), []);
});

// ---- UART --------------------------------------------------------------------------------------

async function uart(app) {
  const pane = app.workspace.acquire({ kind: 'uart', target: '/dev/ttyFAKE0' }, H).pane;
  await until(() => pane.status === 'running', 'uart open');
  return pane;
}

test('C6 UART: a forced take sends nothing of the old queue after the chunk in the driver, then the clear key', async context => {
  const app = await serve(context, { platform: 'win32' }); // Ctrl-U on a UART whatever the OS
  const pane = await uart(app);
  const { port } = app.bench;
  app.workspace.take(pane.id, H);
  port.held = true;
  const typed = ['a'.repeat(3 * TX_CHUNK), 'b'.repeat(10)].map(data => {
    const sent = app.workspace.input(pane.id, H, data, pane.ownership.generation);
    sent.catch(() => {});
    return sent;
  });
  const { event } = await app.control(pane.id, A, forceBody(pane));
  assert.deepEqual([event.cleared, event.dropped], [true, 2 * TX_CHUNK + 10], 'the chunk in the driver is not counted');
  for (const sent of typed) await assert.rejects(sent, { status: 409 });
  const agent = app.workspace.input(pane.id, A, 'go\r', pane.ownership.generation);
  port.resume();
  await agent;
  assert.equal(port.wire, 'a'.repeat(TX_CHUNK) + '\x15go\r');
  assert.equal(pane.session.pending, 0);
});

test('C6 UART: sharing on keeps the user queue, off drops only the user, and valid data keeps its order', async context => {
  const app = await serve(context);
  const pane = await uart(app);
  const { port } = app.bench;
  app.workspace.take(pane.id, H);
  port.held = true;
  const mine = app.workspace.input(pane.id, H, 'u'.repeat(2 * TX_CHUNK), pane.ownership.generation);
  await app.control(pane.id, A, shareBody(pane, true));
  await app.control(pane.id, A, { action: 'take' });
  const agent = app.workspace.input(pane.id, A, 'A'.repeat(TX_CHUNK + 1), pane.ownership.generation);
  port.resume();
  await Promise.all([mine, agent]);
  assert.equal(port.wire, 'u'.repeat(2 * TX_CHUNK) + 'A'.repeat(TX_CHUNK + 1));

  port.wire = '';
  port.held = true;
  const user = app.workspace.input(pane.id, H, 'x'.repeat(2 * TX_CHUNK), pane.ownership.shareEpoch, { run: pane.run });
  user.catch(() => {});
  const kept = app.workspace.input(pane.id, A, 'kept', pane.ownership.generation);
  await app.control(pane.id, H, shareBody(pane, false));
  await assert.rejects(user, { status: 409 });
  port.resume();
  await kept;
  assert.equal(port.wire, 'x'.repeat(TX_CHUNK) + 'kept', 'the user\'s unsent rest is gone, the agent\'s input is whole');

  // A release while shared drops the agent's rest and keeps the user's.
  await app.control(pane.id, H, shareBody(pane, true));
  port.wire = '';
  port.held = true;
  const rest = app.workspace.input(pane.id, A, 'r'.repeat(2 * TX_CHUNK), pane.ownership.generation);
  rest.catch(() => {});
  const users = app.workspace.input(pane.id, H, 'user', pane.ownership.shareEpoch, { run: pane.run });
  await app.control(pane.id, A, { action: 'release', generation: pane.ownership.generation });
  await assert.rejects(rest, { status: 409 });
  port.resume();
  await users;
  assert.equal(port.wire, 'r'.repeat(TX_CHUNK) + 'user');
});

test('C6 UART: a disconnect ends sharing with one event, refuses both markers and replays nothing', async context => {
  const app = await serve(context);
  const pane = await uart(app);
  await app.control(pane.id, H, shareBody(pane, true));
  await app.control(pane.id, H, guardBody(pane, true));
  await app.control(pane.id, A, { action: 'take' });
  const old = { epoch: pane.ownership.shareEpoch, lease: pane.ownership.generation };
  const first = app.bench.port;
  first.held = true;
  const lost = [app.workspace.input(pane.id, H, 'u'.repeat(2 * TX_CHUNK), old.epoch, { run: pane.run }),
    app.workspace.input(pane.id, A, 'agent', old.lease)];
  for (const sent of lost) sent.catch(() => {});
  first.unplug();
  for (const sent of lost) await assert.rejects(sent, { status: 409 });
  assert.equal(pane.status, 'starting');
  assert.deepEqual([app.view(pane.id).shared, app.view(pane.id).owner, app.view(pane.id).guarded], [false, null, true], 'the lock stays in this run');
  await refusal(app, pane, A, shareBody(pane, true), 409, 'not_running');
  app.bench.plugged = true;
  await until(() => pane.status === 'running', 'reopen');
  first.resume(); // late callbacks of the lost port
  assert.deepEqual(app.view(pane.id).inputEvents.map(event => [event.type, event.by]), [['share_on', H], ['guard_on', H], ['invalidated', null]]);
  assert.equal((await app.input(pane.id, H, { data: 'x', generation: old.epoch, run: pane.run }, 409)).reason, 'not_owner');
  assert.equal((await app.input(pane.id, A, { data: 'x', generation: old.lease }, 409)).reason, 'not_owner');
  const epoch = (await app.control(pane.id, H, shareBody(pane, true))).pane.shareEpoch;
  assert.equal((await app.input(pane.id, H, { data: 'x', generation: old.epoch, run: pane.run }, 409)).reason, 'stale_generation');
  await app.input(pane.id, H, { data: 'new', generation: epoch, run: pane.run });
  assert.equal(app.bench.port.wire, 'new');
  assert.notEqual(app.bench.port, first);
});

// ---- C5/C8/C10: HTTP and CLI -------------------------------------------------------------------

test('C5 control bodies, principals and order of checks on both listeners', async context => {
  const app = await serve(context);
  const pane = app.shell();
  const { run } = pane;
  const bad = [
    [{ action: 'force' }, 400], [{ action: 'force', run: 7 }, 400], [{ action: 'force', run, extra: 1 }, 400],
    [{ action: 'force', run, controlRevision: '0' }, 400], [{ action: 'share', run }, 400], [{ action: 'share', on: 'yes', run }, 400],
    [{ action: 'share', on: 1, run }, 400], [{ action: 'share', on: true }, 400], [{ action: 'share', on: true, run, by: 'x' }, 400],
    [{ action: 'steal', run }, 400], [{ action: 'take', run: 7 }, 400], [{ action: 'take', controlRevision: 0 }, 400],
    [{ action: 'release', generation: 0, run: 7 }, 400],
  ];
  for (const role of [A, H]) for (const [body, status] of bad) await refusal(app, pane, role, body, status);
  await refusal(app, pane, H, { action: 'guard', on: 'x', run }, 400);
  for (const body of [forceBody(pane), shareBody(pane, true), shareBody(pane, false), guardBody(pane, true)]) await refusal(app, pane, L, body, 403);
  await refusal(app, pane, H, forceBody(pane), 403);
  for (const on of [true, false]) await refusal(app, pane, A, guardBody(pane, on), 403);
  for (const body of [{ action: 'force', run: 'r' }, { action: 'share', on: true, run: 'r' }]) await refusal(app, pane, A, body, 409, 'run_changed');
  await refusal(app, pane, H, { action: 'take', run: 'r' }, 409, 'run_changed');
  await refusal(app, pane, H, { action: 'release', generation: 0, run: 'r' }, 409, 'run_changed');

  // controlRevision is optional; a given one must be current, also when nothing would change.
  const seen = app.view(pane.id).controlRevision;
  await app.control(pane.id, A, { ...shareBody(pane, true), controlRevision: seen });
  await refusal(app, pane, H, { ...shareBody(pane, true), controlRevision: seen }, 409, 'stale_control');
  await refusal(app, pane, H, { action: 'take', run, controlRevision: seen }, 409, 'stale_control');
  const taken = await app.control(pane.id, H, { action: 'take', run, controlRevision: seen + 1 });
  assert.deepEqual([taken.event.type, taken.event.by, taken.pane.reclaimed], ['share_off', H, true], 'a take that ends sharing reports it');

  const can = app.workspace.acquire({ kind: 'can' }, H).pane;
  for (const [role, body] of [[A, forceBody(can)], [A, shareBody(can, true)], [H, shareBody(can, true)], [H, guardBody(can, true)]]) {
    await app.control(can.id, role, body, 403);
  }
  const gone = app.shell();
  await app.control(gone.id, A, shareBody(gone, true));
  gone.session.events.onExit(0);
  assert.deepEqual([app.view(gone.id).shared, app.view(gone.id).inputEvents.at(-1).type], [false, 'invalidated'], 'an exit ends sharing');
  for (const [role, body] of [[A, forceBody(gone)], [A, shareBody(gone, true)], [H, guardBody(gone, true)]]) {
    await refusal(app, gone, role, body, 409, 'not_running');
  }
  assert.deepEqual(app.workspace.organization().input, ['force', 'share', 'guard']);
});

test('C8 CLI take --force and share: output, warnings and exit codes; list shows the new state only in --details', async context => {
  const app = await serve(context, { platform: 'linux' });
  const pane = app.shell(H, { group: 'fw' });
  const n = String(pane.id);
  const alice = app.cliEnv(A);
  app.workspace.take(pane.id, H);
  pane.session.stalled = true;
  await app.input(pane.id, H, { data: 'half typed', generation: pane.ownership.generation });

  const plain = await cli(['take', n], alice);
  assert.deepEqual([plain.code, plain.out], [3, '']);
  assert.equal((await cli(['take', n, '--force'], app.cliEnv())).code, 1, 'the legacy agent');
  const forced = await cli(['take', n, '--force'], alice);
  assert.equal(forced.code, 0, forced.err);
  assert.equal(forced.out, 'pane ' + n + ' input: agent alice\n');
  assert.equal(forced.err.split('\n').length, 2, 'one line');
  // The server knows it handed the key on, not what the program made of it.
  assert.equal(forced.err, 'loom: took input on pane ' + n + ' from the user as alice; passed on one key meant to clear the line the user was typing, '
    + 'result unknown: check the line (loom read ' + n + ') before you type; dropped 10 bytes not yet sent\n');
  const refusing = app.shell();
  app.workspace.take(refusing.id, H);
  await app.input(refusing.id, H, { data: 'half', generation: refusing.ownership.generation });
  refusing.session.write = () => { throw new Error('the terminal is gone'); };
  const unsent = await cli(['take', String(refusing.id), '--force'], alice);
  assert.equal(unsent.code, 0);
  assert.match(unsent.err, /no key to clear the line the user was typing could be sent: check the line \(loom read \d+\) before you type\n$/);
  app.workspace.close(refusing.id, H);
  const repeat = await cli(['take', n, '--force'], alice);
  assert.deepEqual([repeat.code, repeat.out, repeat.err], [0, forced.out, '']);
  assert.equal((await cli(['take', n, '--force'], app.cliEnv(B))).code, 3);
  pane.session.drain();
  assert.equal((await cli(['send', n, 'ls'], alice)).code, 0);
  assert.equal(pane.session.wire, '\x15ls');

  const on = await cli(['share', n], alice);
  assert.deepEqual([on.code, on.out], [0, 'pane ' + n + ' share: on input: agent alice\n'], on.err);
  assert.equal((await cli(['share', n], alice)).code, 0, 'repeating is fine');
  assert.equal((await cli(['share', n, '--off'], app.cliEnv(B))).code, 3, 'bob did not turn it on');
  assert.equal((await cli(['share', n], app.cliEnv())).code, 1);
  await app.control(pane.id, H, guardBody(pane, true));
  const base = [n, 'shell', 'running', 'input:agent:alice', 'by:human', '-', 'group:fw', 'shell'];
  assert.equal((await cli(['list'], alice)).out, base.join('\t') + '\n', 'still 8 columns');
  assert.equal((await cli(['list', '--details'], alice)).out, [...base, 'name:-', 'purpose:-', 'shared:alice', 'guarded'].join('\t') + '\n');
  assert.deepEqual(JSON.parse((await cli(['list', '--json'], alice)).out), [JSON.parse(JSON.stringify(app.view(pane.id)))]);
  assert.equal((await cli(['release', n], alice)).out, 'pane ' + n + ' input: free\n');
  assert.equal((await cli(['take', n], alice)).code, 0, 'a shared pane needs no force');
  const off = await cli(['share', n, '--off'], alice);
  assert.deepEqual([off.code, off.out], [0, 'pane ' + n + ' share: off input: agent alice\n'], off.err);
  const locked = await cli(['share', n], alice);
  assert.equal(locked.code, 3);
  assert.match(locked.err, /locked/);
  app.workspace.take(pane.id, H);
  assert.match((await cli(['list', '--details'], alice)).out, /\tguarded\treclaimed\n$/);
  assert.equal((await cli(['take', n, '--force'], alice)).code, 3);

  const can = String(app.workspace.acquire({ kind: 'can' }, H).pane.id);
  for (const args of [['take', can], ['take', can, '--force'], ['share', can], ['share', can, '--off'], ['take', '999', '--force'], ['share', '999']]) {
    assert.equal((await cli(args, alice)).code, 1, args.join(' '));
  }
  const draining = app.shell(A);
  app.workspace.take(draining.id, A);
  draining.session.stalled = true;
  await app.input(draining.id, A, { data: 'x', generation: draining.ownership.generation });
  assert.equal((await cli(['share', String(draining.id)], alice)).code, 3);
});

test('C10 CLI usage errors send nothing, and an older or odd server gets no control request', async context => {
  const requests = [];
  let features;
  const fake = await fakeAgentSocket(context, (req, res) => {
    requests.push(req.method + ' ' + req.url);
    if (req.url === '/api/organization') {
      if (features === null) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end('{"error":"Not found"}'); }
      return res.end(JSON.stringify({ version: 1, kinds: ['shell'], ...(features === undefined ? {} : { input: features }) }));
    }
    res.end(JSON.stringify({ panes: [{ id: 7, kind: 'shell', run: 'r-7', status: 'running', title: 'shell' }], pane: { id: 7, owner: 'agent' } }));
  });
  const env = { LOOM_SESSION_FILE: fake.sessionFile, LOOM_AGENT: A };
  for (const args of [['take'], ['take', 'x'], ['take', '7', '8'], ['take', '7', '--froce'], ['take', '7', '--force', '--force'],
    ['take', '7', '--force=1'], ['take', '7', '-f'], ['share'], ['share', '7', '8'], ['share', '7', '--on'], ['share', '7', '--off', '--off'],
    ['share', '7', '--off=x'], ['share', 'x']]) {
    const result = await cli(args, env);
    assert.deepEqual([result.code, result.out], [2, ''], args.join(' ') + ': ' + result.err);
  }
  assert.deepEqual(requests, [], 'nothing reached the server');
  for (const value of [null, undefined, [], 'force share', ['guard'], ['force', 7, 'share'], { force: true }]) {
    features = value;
    for (const args of [['take', '7', '--force'], ['share', '7'], ['share', '7', '--off']]) {
      requests.length = 0;
      const result = await cli(args, env);
      assert.equal(result.code, 1, JSON.stringify(value) + ' ' + args.join(' '));
      assert.match(result.err, /update Loom and restart it.*Nothing was changed/);
      assert.deepEqual(requests, ['GET /api/organization']);
    }
  }
  requests.length = 0;
  assert.equal((await cli(['take', '7'], env)).code, 0);
  assert.deepEqual(requests, ['POST /api/panes/7/control'], 'a plain take asks nothing first');
});

// ---- the real server, CLI and shell ------------------------------------------------------------

test('real shell: share, take, run, release, unshare; then a forced take clears what the user was typing', async context => {
  const loom = await startLoom(context);
  const env = loom.cliEnv('share-check');
  const step = async (...args) => {
    const result = await cli(args, env);
    assert.equal(result.code, 0, args.join(' ') + ': ' + result.err);
    return result.out.trim();
  };
  const print = (a, b) => windows ? "Write-Output ('" + a + "' + '" + b + "')" : "printf '%s%s\\n' " + a + ' ' + b;
  const id = await step('open', 'shell', '--name', 'share-probe', '--group', 'share');
  await step('share', id);
  await step('take', id);
  await step('run', id, print('SHARE_', 'PASS'), '--expect', 'SHARE_PASS');
  await loom.write(Number(id), print('USER_', 'TOO') + '\r', 'human');
  await loom.waitFor(Number(id), 'USER_TOO');
  await step('release', id);
  await step('share', id, '--off');

  await loom.take(Number(id), 'human');
  await loom.write(Number(id), print('OLD_', 'RAN') + '; ', 'human');
  assert.equal((await cli(['take', id], env)).code, 3);
  const forced = await cli(['take', id, '--force'], env);
  assert.equal(forced.code, 0, forced.err);
  assert.match(forced.err, /one key meant to clear the line/);
  await step('run', id, print('FORCED_', 'PASS'), '--expect', 'FORCED_PASS');
  assert.ok(!(await loom.output(Number(id))).includes('OLD_RAN'), 'the unfinished line never ran');
});
