// UART pane through the real serialport stream with a simulated device bench, after
// crates/loom-uart-worker/tests/worker_reconnect.rs: same target, same USB identity,
// bounded window, nothing replayed. Revised for generation-bound leases and a bounded
// transmit queue (.loom/rebuild/lease-update.md, review-core-early.md findings 4 and 5).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';

import { SerialPortMock } from 'serialport';

import { TX_CHUNK, validateUart } from '../src/transports/uart.mjs';
import { Workspace } from '../src/workspace.mjs';

const TARGET = '/dev/ttyUSB7';
const MockBinding = SerialPortMock.binding;
const ADAPTER = { vendorId: '0403', productId: '6001', serialNumber: 'A1' };

function bench(identity = ADAPTER) {
  MockBinding.reset();
  const state = { plugged: true, identity, opens: 0, current: null, wires: [], stalled: null };
  const binding = {
    async list() {
      return state.plugged ? [{ path: TARGET, ...state.identity }] : [];
    },
    async open(options) {
      if (!state.plugged) throw new Error('absent');
      MockBinding.createPort(TARGET, { record: true });
      const port = await MockBinding.open(options);
      const write = port.write.bind(port);
      port.write = async buffer => {
        while (port.gate) await port.gate.promise;
        return write(buffer);
      };
      state.opens += 1;
      state.current = port;
      state.wires.push(port);
      return port;
    },
  };
  class BenchPort extends SerialPortMock {
    constructor(options) { super({ ...options, binding }); }
  }
  return {
    state,
    serial: { SerialPort: BenchPort, list: () => binding.list() },
    receive(data) { state.current.emitData(Buffer.from(data)); },
    unplug() {
      state.plugged = false;
      const port = state.current;
      state.current = null;
      port.pendingRead?.(Object.assign(new Error('unplugged'), { disconnected: true }));
    },
    plug(next = state.identity) {
      state.identity = next;
      state.plugged = true;
    },
    // Hold writes on the current port until resume(), as a slow or wedged driver would.
    stall() {
      let release;
      const promise = new Promise(resolve => { release = resolve; });
      state.stalled = state.current;
      state.stalled.gate = { promise, release };
    },
    resume() {
      const port = state.stalled;
      const gate = port?.gate;
      if (port) port.gate = null;
      gate?.release();
    },
    wire(n) { return state.wires[n].recording.toString(); },
  };
}

async function until(check, what) {
  for (let i = 0; i < 250; i++) {
    if (await check()) return;
    await pause(20);
  }
  throw new Error('Timed out waiting for ' + what);
}

function workspace(device, extra = {}) {
  return new Workspace({ transports: { uartOptions: {
    serial: device.serial, checkDevice: false, reconnectWindowMs: 2000, reconnectPollMs: 20, ...extra,
  } } });
}

async function opened(ws, role = 'human') {
  const pane = ws.open({ kind: 'uart', target: TARGET, name: 'board-log', group: 'uart' }, role);
  await until(() => pane.status === 'running', 'open');
  return pane;
}

const rejects = (promise, status) => assert.rejects(promise, error => error.status === status, 'status ' + status);

test('UART target validation accepts only device nodes', { skip: process.platform === 'win32' }, () => {
  assert.throws(() => validateUart({ target: '' }), { status: 400 });
  assert.throws(() => validateUart({ target: TARGET, baudRate: 12.5 }), { status: 400 });
  assert.throws(() => validateUart({ target: '/etc/passwd' }), /not a serial device/);
  assert.throws(() => validateUart({ target: '/nonexistent/tty' }), /No serial device/);
  assert.doesNotThrow(() => validateUart({ target: '/dev/null' }), '/dev/null is a character device');
});

test('UART pane receives, decodes raw bytes, and transmits only under the current lease', async context => {
  const device = bench();
  const ws = workspace(device);
  context.after(() => ws.closeAll());
  const pane = ws.open({ kind: 'uart', target: TARGET, baudRate: 921600, name: 'board-log', group: 'uart' }, 'tester');
  assert.equal(pane.title, TARGET + ' @ 921600');
  await rejects(ws.input(pane.id, 'tester', 'x', 0), 409); // still starting
  await until(() => pane.status === 'running', 'open');
  assert.equal(device.state.current.openOptions.baudRate, 921600);
  device.receive([0x62, 0x6f, 0x6f, 0x74, 0xe2, 0x9c]);
  device.receive([0x93, 0x0d, 0x0a, 0x61, 0x9b, 0x33, 0x31, 0x6d, 0x62]);
  await until(() => pane.output.read(0).data.includes('b'), 'receive');
  assert.equal(pane.output.read(0).data, 'boot✓\r\na�31mb');
  await rejects(ws.input(pane.id, 'tester', 'x', pane.ownership.generation), 409);
  ws.take(pane.id, 'tester');
  await ws.input(pane.id, 'tester', 'printenv\r', pane.ownership.generation);
  assert.equal(device.wire(0), 'printenv\r', 'resolved after the driver accepted the bytes');
});

test('a disconnected UART refuses input before changing ownership or dirty state', async context => {
  const device = bench();
  const ws = workspace(device);
  context.after(() => ws.closeAll());
  const pane = await opened(ws);
  ws.take(pane.id, 'human');
  await ws.input(pane.id, 'human', 'draft', pane.ownership.generation);
  ws.release(pane.id, 'human', { generation: pane.ownership.generation });
  const before = { ...pane.ownership };
  device.unplug();
  await until(() => pane.status === 'starting', 'reconnecting');
  await rejects(ws.input(pane.id, 'human', '\r', pane.ownership.generation), 409);
  assert.equal(pane.ownership.owner, null);
  assert.equal(pane.ownership.dirty, before.dirty);
  assert.equal(device.wire(0), 'draft', 'the Enter never reached the device');
});

test('UART reconnects to the same serial number, invalidates the lease, and never replays', async context => {
  const device = bench();
  const ws = workspace(device);
  context.after(() => ws.closeAll());
  const pane = await opened(ws);
  ws.take(pane.id, 'human');
  const oldLease = pane.ownership.generation;
  await ws.input(pane.id, 'human', 'before\r', oldLease);
  device.unplug();
  await until(() => pane.status === 'starting', 'reconnecting');
  assert.equal(pane.ownership.owner, null, 'a disconnect drops the lease');
  assert.match(pane.output.read(0).data, /disconnected; waiting 2 s for the same device/);
  await pause(100);
  assert.equal(pane.status, 'starting', 'still waiting while unplugged');
  device.plug();
  await until(() => pane.status === 'running', 'reopened');
  assert.equal(device.state.opens, 2);
  assert.match(pane.output.read(0).data, /reopened; take input again/);
  assert.ok(pane.ownership.generation > oldLease + 1, 'reopen invalidates again');
  await rejects(ws.input(pane.id, 'human', 'late\r', oldLease), 409);
  ws.take(pane.id, 'human');
  await rejects(ws.input(pane.id, 'human', 'late\r', oldLease), 409);
  assert.equal(device.wire(1), '', 'nothing replayed or delayed onto the new port');
  await ws.input(pane.id, 'human', 'after\r', pane.ownership.generation);
  assert.equal(device.wire(1), 'after\r');
  device.receive('U-Boot> ');
  await until(() => pane.output.read(0).data.endsWith('U-Boot> '), 'receive after reconnect');
});

test('a late write callback from a lost port neither rejects nor stalls the new connection', async context => {
  const device = bench();
  const ws = workspace(device);
  context.after(() => ws.closeAll());
  const pane = await opened(ws);
  ws.take(pane.id, 'human');
  device.stall(); // the old port's write never completes until resumed
  const old = ws.input(pane.id, 'human', 'old\r', pane.ownership.generation);
  old.catch(() => {});
  await pause(30);
  device.unplug();
  await rejects(old, 409);
  device.plug();
  await until(() => pane.status === 'running', 'reopened');
  const epoch = pane.session.epoch;
  ws.take(pane.id, 'human');
  await ws.input(pane.id, 'human', 'new\r', pane.ownership.generation);
  assert.equal(device.wire(1), 'new\r', 'the new port pumps while the old callback is pending');
  device.resume(); // the old callback now fails on the closed port
  await pause(50);
  assert.equal(pane.status, 'running');
  assert.equal(pane.session.epoch, epoch);
  await ws.input(pane.id, 'human', 'again\r', pane.ownership.generation);
  assert.equal(device.wire(1), 'new\ragain\r', 'each write delivered exactly once');
  assert.equal(device.wire(0), '', 'nothing reached the old port');
  assert.equal(pane.session.pending, 0);
  await ws.input(pane.id, 'human', '', pane.ownership.generation); // empty: no queue entry
  assert.equal(pane.session.pending, 0);
});

test('UART without a USB serial number reports a lost connection instead of reconnecting', async context => {
  const device = bench({ vendorId: '0403', productId: '6001' });
  const ws = workspace(device);
  context.after(() => ws.closeAll());
  const pane = await opened(ws);
  device.unplug();
  await until(() => pane.status === 'error', 'connection lost');
  assert.match(pane.output.read(0).data, /reopen it to continue/);
  device.plug();
  await pause(150);
  assert.equal(device.state.opens, 1);
});

test('UART refuses a different device at the same path', async context => {
  const device = bench();
  const ws = workspace(device);
  context.after(() => ws.closeAll());
  const pane = await opened(ws);
  device.unplug();
  await until(() => pane.status === 'starting', 'reconnecting');
  device.plug({ ...ADAPTER, serialNumber: 'B2' }); // an identical adapter model
  await until(() => pane.status === 'error', 'identity mismatch');
  assert.match(pane.output.read(0).data, /different device/);
  assert.equal(device.state.opens, 1);
});

test('UART gives up after the reconnect window and closing ends an episode', async context => {
  const device = bench();
  const ws = workspace(device, { reconnectWindowMs: 150 });
  context.after(() => ws.closeAll());
  const first = await opened(ws);
  device.unplug();
  await until(() => first.status === 'error', 'window ends');
  assert.match(first.output.read(0).data, /did not return/);
  ws.close(first.id);

  device.plug();
  const second = await opened(ws);
  device.unplug();
  await until(() => second.status === 'starting', 'reconnecting');
  ws.close(second.id);
  device.plug();
  await pause(250);
  assert.equal(device.state.opens, 2, 'a closed pane does not reopen');
  assert.ok(second.id > first.id);
});

test('the transmit queue is bounded and a takeover drops the rest at a chunk boundary', async context => {
  const device = bench();
  const ws = workspace(device, { txQueueMax: 4 * TX_CHUNK });
  context.after(() => ws.closeAll());
  const pane = await opened(ws, 'tester');
  ws.take(pane.id, 'tester');
  const lease = pane.ownership.generation;
  device.stall();
  const big = ws.input(pane.id, 'tester', 'a'.repeat(3 * TX_CHUNK), lease);
  big.catch(() => {});
  await rejects(ws.input(pane.id, 'tester', 'b'.repeat(2 * TX_CHUNK), lease), 429);
  assert.equal(pane.session.pending, 3 * TX_CHUNK, 'the refused write left nothing queued');
  ws.take(pane.id, 'human'); // the user wins mid-transfer
  device.resume();
  await rejects(big, 409);
  await pause(50);
  assert.equal(device.wire(0), 'a'.repeat(TX_CHUNK), 'only the chunk already handed to the driver went out');
  assert.equal(pane.session.pending, 0);
  await ws.input(pane.id, 'human', 'mine\r', pane.ownership.generation);
  assert.equal(device.wire(0), 'a'.repeat(TX_CHUNK) + 'mine\r');
});

test('UART open failure reports an error status', async context => {
  const device = bench();
  device.state.plugged = false;
  const ws = workspace(device);
  context.after(() => ws.closeAll());
  const pane = ws.open({ kind: 'uart', target: TARGET }, 'human');
  await until(() => pane.status === 'error', 'open failure');
  assert.match(pane.output.read(0).data, /cannot open \/dev\/ttyUSB7/);
});
