// Native PTY input backlog: bounded, never discarded, and a lease handoff barrier while
// accepted input still waits in process memory (review.md blocker 2). Also credential
// stripping from child environments (blocker 5).

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { ptyBacklog, UnsupportedPtyError } from '../src/transports/pty-backlog.mjs';
import { childEnvironment } from '../src/transports/pty.mjs';
import { Workspace } from '../src/workspace.mjs';
import { until, windows } from './backend-support.mjs';

test('the backlog adapter reads node-pty 1.1.0 shapes and refuses unknown ones', () => {
  const unix = { _writeStream: { _writeQueue: [{ buffer: Buffer.alloc(10), offset: 3 }, { buffer: Buffer.alloc(5), offset: 0 }] } };
  assert.equal(ptyBacklog(unix, 'linux').pending(), 12);
  unix._writeStream._writeQueue.length = 0;
  assert.equal(ptyBacklog(unix, 'darwin').pending(), 0);
  assert.throws(() => ptyBacklog({}, 'linux'), UnsupportedPtyError);
  assert.throws(() => ptyBacklog({ _writeStream: {} }, 'darwin'), UnsupportedPtyError);

  const conpty = { _isReady: false, _deferreds: [], _agent: {} };
  const backlog = ptyBacklog(conpty, 'win32');
  backlog.wrote(7);
  assert.equal(backlog.pending(), 7, 'deferred until ConPTY is ready');
  conpty._isReady = true;
  conpty._agent.inSocket = { writableLength: 3 };
  backlog.wrote(100); // after ready the socket accounts for it
  assert.equal(backlog.pending(), 3);
  delete conpty._agent.inSocket;
  assert.throws(() => backlog.pending(), UnsupportedPtyError);
  assert.throws(() => ptyBacklog({ _isReady: true }, 'win32'), UnsupportedPtyError);
});

test('discarding the Unix backlog keeps a write in flight consistent: its rest and every later task go', () => {
  // As node-pty leaves it while fs.write runs: the head task in the queue, its callback pending.
  const head = { buffer: Buffer.from('abcdefgh'), offset: 2 };
  const queue = [head, { buffer: Buffer.from('later'), offset: 0 }];
  const backlog = ptyBacklog({ _writeStream: { _writeQueue: queue } }, 'linux');
  assert.equal(backlog.discard(), 11);
  assert.equal(backlog.pending(), 0);
  assert.equal(queue.length, 1, 'the head stays until its callback, so a new write does not start a second writer');
  // The callback: whatever the kernel took (here 3 bytes), the task is now complete.
  for (const written of [0, 3]) assert.ok(head.offset + written >= head.buffer.byteLength);
  queue.shift();
  assert.equal(backlog.discard(), 0);
});

test('discarding the ConPTY backlog drops writes deferred before ready and keeps other deferred calls', () => {
  const ran = [];
  const term = { _isReady: false, _deferreds: [{ run: () => ran.push('resize') }], _agent: {} };
  const write = text => { backlog.wrote(Buffer.byteLength(text)); term._deferreds.push({ run: () => ran.push(text) }); };
  const backlog = ptyBacklog(term, 'win32');
  write('old');
  term._deferreds.push({ run: () => ran.push('kill') });
  write('ölder');
  assert.equal(backlog.discard(), 9);
  assert.equal(backlog.pending(), 0);
  write('new');
  assert.equal(backlog.pending(), 3);
  for (const deferred of term._deferreds) deferred.run();
  assert.deepEqual(ran, ['resize', 'kill', 'new']);
});

test('discarding the ConPTY socket buffer keeps only the write in flight, and later writes follow it', async context => {
  // The agent's inSocket is a net.Socket. A peer that does not read stalls it the same way.
  let peer;
  const server = createServer({ pauseOnConnect: true }, socket => { peer = socket; });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const inSocket = connect(server.address().port, '127.0.0.1');
  context.after(() => { inSocket.destroy(); peer?.destroy(); server.close(); });
  await new Promise(resolve => inSocket.once('connect', resolve));
  await until(() => peer, 'the peer');
  const backlog = ptyBacklog({ _isReady: true, _deferreds: [], _agent: { inSocket } }, 'win32');
  let sent = 0;
  let last = -1;
  while (inSocket.writableLength === 0 || inSocket.writableLength !== last) { // until nothing more drains
    last = inSocket.writableLength;
    inSocket.write('x'.repeat(65536));
    sent += 65536;
    await new Promise(resolve => setTimeout(resolve, 20));
    if (last > 0 && inSocket.writableLength === last + 65536) break;
  }
  inSocket.write('é'.repeat(10)); // counted in bytes, not characters
  sent += 20;
  const dropped = backlog.discard();
  assert.ok(dropped >= 20 && dropped < sent, dropped + ' of ' + sent);
  assert.equal(inSocket.writableLength, inSocket._writableState.writelen, 'only the write in flight is left');
  inSocket.end('NEW');
  let text = '';
  peer.setEncoding('utf8');
  peer.on('data', chunk => { text += chunk; });
  peer.resume();
  await new Promise(resolve => peer.once('end', resolve));
  assert.equal(text, 'x'.repeat(sent - dropped) + 'NEW');
  assert.equal(backlog.discard(), 0);

  const odd = { writableLength: 5, _writableState: { length: 5 } };
  assert.throws(() => ptyBacklog({ _isReady: true, _deferreds: [], _agent: { inSocket: odd } }, 'win32').discard(), UnsupportedPtyError);
});

test('credentials are stripped from child environments whatever their case', () => {
  const env = childEnvironment({}, {
    LOOM_BROWSER_TOKEN: 'a', Loom_Browser_Token: 'b', loom_other_token: 'c', LOOM_AGENT: 'alice', loom_agent: 'bob',
    LOOM_PANE_GROUP: 'Bench', PATH: '/bin',
  });
  assert.deepEqual(Object.keys(env).filter(name => /^loom_(browser_token|other_token|agent)$/i.test(name)), []);
  assert.equal(env.LOOM_PANE_GROUP, 'Bench');
  assert.equal(env.PATH, '/bin');
});

test('a stalled program bounds accepted input and holds the handoff until it drains', { skip: windows }, async context => {
  const directory = mkdtempSync(join(tmpdir(), 'loom-stall-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const go = join(directory, 'go');
  const sink = join(directory, 'received');
  // Raw mode, then stop reading until told to; then copy every byte to a file.
  const script = 'stty raw -echo; printf "READY\\n"; while [ ! -e "$GO" ]; do sleep 0.05; done; exec cat > "$SINK"';
  const backlogMax = 32 * 1024;
  const ws = new Workspace({ policy: 'compat', transports: { // the legacy agent opens it
    shellSpec: ({ cols, rows }) => ({ file: '/bin/sh', args: ['-c', script], cols, rows, cwd: directory,
      env: childEnvironment({ GO: go, SINK: sink }) }),
    ptyOptions: { backlogMax },
  } });
  context.after(() => ws.closeAll());
  const pane = ws.open({ kind: 'shell' }, 'agent');
  await until(() => pane.output.read(0).data.includes('READY'), 'stalled program');
  ws.take(pane.id, 'agent');
  const lease = pane.ownership.generation;

  let accepted = 0;
  let refusal;
  for (let i = 0; i < 400 && !refusal; i++) {
    try {
      await ws.input(pane.id, 'agent', 'x'.repeat(4096), lease);
      accepted += 4096;
    } catch (error) { refusal = error; }
  }
  assert.equal(refusal?.status, 429, 'the backlog is bounded');
  const waiting = pane.session.backlog();
  assert.ok(waiting > 0 && waiting <= backlogMax, 'backlog ' + waiting);

  assert.throws(() => ws.take(pane.id, 'human'), error => error.status === 409 && error.reason === 'draining');
  assert.throws(() => ws.release(pane.id, 'agent', { generation: lease }), error => error.reason === 'draining');
  assert.equal(pane.ownership.owner, 'agent');
  assert.equal(pane.ownership.generation, lease, 'a refused handoff changed nothing');

  writeFileSync(go, '');
  await until(() => pane.session.backlog() === 0, 'drain');
  ws.take(pane.id, 'human');
  assert.equal(pane.ownership.owner, 'human');
  await until(() => existsSync(sink) && statSync(sink).size === accepted, 'every accepted byte delivered');
  assert.equal(readFileSync(sink, 'utf8'), 'x'.repeat(accepted), 'nothing discarded or duplicated');
  assert.equal(pane.status, 'running', 'the process survived the handoff');
});

test('a forced take from a stalled program drops what waits in memory, then sends Ctrl-U and the agent input once', { skip: windows }, async context => {
  const directory = mkdtempSync(join(tmpdir(), 'loom-force-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const go = join(directory, 'go');
  const sink = join(directory, 'received');
  const script = 'stty raw -echo; printf "READY\\n"; while [ ! -e "$GO" ]; do sleep 0.05; done; exec cat > "$SINK"';
  const ws = new Workspace({ transports: {
    shellSpec: ({ cols, rows }) => ({ file: '/bin/sh', args: ['-c', script], cols, rows, cwd: directory,
      env: childEnvironment({ GO: go, SINK: sink }) }),
  } });
  context.after(() => ws.closeAll());
  const pane = ws.open({ kind: 'shell' }, 'human');
  await until(() => pane.output.read(0).data.includes('READY'), 'stalled program');
  ws.take(pane.id, 'human');
  const lease = pane.ownership.generation;
  let accepted = 0;
  while (pane.session.backlog() < 20_000) {
    await ws.input(pane.id, 'human', 'x'.repeat(4096), lease);
    accepted += 4096;
    await new Promise(resolve => setImmediate(resolve));
  }
  const { event } = ws.control(pane.id, 'alice', { action: 'force', run: pane.run });
  assert.deepEqual([event.dirty, event.cleared], [true, true]);
  assert.ok(event.dropped >= 16_384, 'dropped ' + event.dropped);
  assert.ok(pane.session.backlog() <= 1, 'only the clear key waits');
  await assert.rejects(ws.input(pane.id, 'human', 'late', lease), { status: 409 });
  await ws.input(pane.id, 'alice', 'agent-line\r', pane.ownership.generation);

  writeFileSync(go, '');
  const received = () => existsSync(sink) ? readFileSync(sink, 'utf8') : '';
  await until(() => received().endsWith('agent-line\r'), 'the agent input');
  const match = /^(x*)\x15agent-line\r$/.exec(received());
  assert.ok(match, 'the old prefix the kernel had, one Ctrl-U, the agent input');
  // `dropped` may include bytes the kernel took from the write in flight, never fewer.
  assert.ok(match[1].length >= accepted - event.dropped && match[1].length < accepted, match[1].length + ' of ' + accepted + ', dropped ' + event.dropped);
  assert.equal(pane.session.backlog(), 0);
});
