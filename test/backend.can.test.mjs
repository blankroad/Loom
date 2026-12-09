import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';

import { main } from '../src/cli.mjs';
import { openCan, validateCan } from '../src/transports/can.mjs';
import { startLoom } from './backend-support.mjs';

test('CAN accepts only one interface name or the built-in simulator', () => {
  for (const target of ['can0', 'vcan0', 'can-a.1', 'sim']) assert.equal(validateCan(target), target);
  assert.equal(validateCan(), 'sim');
  for (const invalid of ['any', '-L', 'can0,123:7FF', 'can0;cmd', 'can0 can1', '../can0', 'abcdefghijklmnop', 5]) {
    assert.throws(() => validateCan(invalid), { status: 400 });
  }
});

function capture(launchStatus) {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null,
  });
  let stops = 0;
  child.kill = () => { stops++; };
  const events = [];
  const handle = openCan({ target: 'vcan0' }, {
    onData: data => events.push(['data', data]),
    onNotice: text => events.push(['notice', text]),
    onStatus: status => events.push(['status', status]),
    onExit: status => events.push(['exit', status]),
  }, {
    platform: 'linux', linkType: () => '280',
    launch(program, args, options) {
      assert.equal(program, 'candump');
      assert.deepEqual(args, ['-L', '-d', 'vcan0']);
      assert.deepEqual(options.stdio, ['ignore', 'pipe', 'pipe']);
      assert.equal(options.shell, undefined);
      return child;
    },
  });
  if (launchStatus) child.emit(...launchStatus);
  return { child, handle, events, stops: () => stops };
}

test('live transport relays classic CAN and CAN FD output and closes the reader', () => {
  const { child, handle, events, stops } = capture(['spawn']);
  child.stdout.write('(1720000000.000001) vcan0 310#00\n(1720000000.000002) vcan0 310##10102\n');
  assert.deepEqual(events, [
    ['status', 'running'],
    ['data', '(1720000000.000001) vcan0 310#00\r\n(1720000000.000002) vcan0 310##10102\r\n'],
  ]);
  handle.close();
  handle.close();
  child.stdout.write('after close\n');
  child.emit('close', 0);
  assert.equal(stops(), 1);
  assert.equal(events.length, 2);
});

test('live capture reports missing software and refuses non-CAN links', () => {
  const { child, events } = capture(['error', Object.assign(new Error('spawn'), { code: 'ENOENT' })]);
  child.emit('close', -2);
  assert.match(events[0][1], /install can-utils/);
  assert.deepEqual(events.slice(1), [['status', 'error']]);
  assert.throws(() => openCan({ target: 'can0' }, {}, { platform: 'win32' }), /Linux SocketCAN/);
  assert.throws(() => openCan({ target: 'eth0' }, {}, { platform: 'linux', linkType: () => '1' }), /not a SocketCAN/);
});

test('agents can group, watch and read CAN simulator panes without acquiring input', async context => {
  const loom = await startLoom(context);
  let output = '';
  const stdout = { write: value => { output += value; } };
  const env = { LOOM_URL: loom.url, LOOM_AGENT_TOKEN: loom.tokens.agent, LOOM_PANE_GROUP: 'Bench' };
  assert.equal(await main(['open', 'can', '--json'], { env, stdout }), 0);
  const pane = JSON.parse(output);
  assert.equal(pane.kind, 'can');
  assert.equal(pane.target, 'sim');
  assert.equal(pane.group, 'Bench');
  await loom.waitFor(pane.id, 'sim 310#');
  assert.match(await loom.output(pane.id), /\(\d+\.\d{6}\) sim 310#[\dA-F]{16}/);
  await loom.api('/watch', { method: 'PUT', role: 'agent', body: { ids: [pane.id] } });
  assert.equal((await loom.pane(pane.id)).watched, true);
  for (const role of ['human', 'agent']) {
    assert.match((await loom.take(pane.id, role, 403)).error, /read-only/);
    assert.match((await loom.write(pane.id, 'ignored', role, { status: 403 })).error, /read-only/);
  }
  await assert.rejects(main(['send', String(pane.id), 'ignored'], { env, stdout }), /read-only/);
  await loom.api('/panes/' + pane.id, { method: 'DELETE', role: 'agent' });
  await loom.api('/panes/' + pane.id + '/output', { status: 404 });
});

test('following a failed CAN capture drains its output and returns', { timeout: 5000 }, async context => {
  const loom = await startLoom(context);
  const pane = await loom.open({ kind: 'can', target: 'zzloomcan0' });
  assert.equal(pane.status, 'error');
  let output = '';
  const stdout = { write: value => { output += value; } };
  const stderr = { write() {} };
  const env = { LOOM_URL: loom.url, LOOM_AGENT_TOKEN: loom.tokens.agent };
  assert.equal(await main(['read', String(pane.id), '--follow'], { env, stdout, stderr }), 0);
  assert.match(output, /cannot start can/);
});
