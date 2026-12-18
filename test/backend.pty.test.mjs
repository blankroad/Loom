// Native PTY input backlog: bounded, never discarded, and a lease handoff barrier while
// accepted input still waits in process memory (review.md blocker 2). Also credential
// stripping from child environments (blocker 5).

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
