// The raw bytes of a UART pane: ByteBuffer, GET /api/panes/ID/bytes and `loom read --bytes`.
// The serial port is a fake in this process; no device is opened.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';

import { main } from '../src/cli.mjs';
import { ByteBuffer, MAX_WAITERS, MAX_WAITERS_PER_PANE, OutputBuffer, utf8Decoder } from '../src/output.mjs';
import { startServer } from '../src/server.mjs';
import { Workspace } from '../src/workspace.mjs';
import { fakeAgentSocket, rawRequest, ROOT, scratchDir, socketRequest, until } from './backend-support.mjs';

const TARGET = '/dev/ttyFAKE0';
const TOKEN = 'bytes-test-browser-token';
const EVERY = Buffer.from(Array.from({ length: 256 }, (_, value) => value));

// A repeatable stream of bytes (xorshift), so a failure can be replayed.
function noise(length, seed = 0x9e3779b9) {
  const bytes = Buffer.alloc(length);
  let x = seed >>> 0;
  for (let i = 0; i < length; i++) {
    x ^= x << 13; x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5; x >>>= 0;
    bytes[i] = x & 0xff;
  }
  return bytes;
}

// `bytes` in pieces whose sizes go round `sizes`.
function* pieces(bytes, sizes) {
  for (let at = 0, n = 0; at < bytes.length; n++) {
    const size = sizes[n % sizes.length];
    yield bytes.subarray(at, at + size);
    at += size;
  }
}

// A serial port under test control. `greeting` is what the next opened port receives at once: its
// first data event comes in the same turn as the open callback, before any promise continuation.
function serialBench() {
  const state = { plugged: true, ports: [], greeting: null };
  class Port extends EventEmitter {
    open(done) {
      setImmediate(() => {
        if (!state.plugged) return done(new Error('absent'));
        state.ports.push(this);
        const { greeting } = state;
        state.greeting = null;
        done(null);
        if (greeting) this.emit('data', greeting);
      });
    }
    write(bytes, done) { setImmediate(done); }
    close(done) { setImmediate(done); }
  }
  const driver = Buffer.alloc(1 << 16); // one buffer for every read, as a driver may do
  return {
    state,
    serial: { SerialPort: Port, list: async () => (state.plugged ? [{ path: TARGET, serialNumber: 'A1' }] : []) },
    receive(bytes, port = state.ports.at(-1)) {
      for (const part of pieces(Buffer.from(bytes), [driver.length])) {
        part.copy(driver);
        port.emit('data', driver.subarray(0, part.length));
        driver.fill(0xee);
      }
    },
    unplug() { state.plugged = false; state.ports.at(-1).emit('close'); },
    plug(greeting = null) { state.greeting = greeting && Buffer.from(greeting); state.plugged = true; },
  };
}

const uartOptions = (bench, extra = {}) => ({ serial: bench.serial, checkDevice: false, reconnectWindowMs: 2000, reconnectPollMs: 10, ...extra });
const quiet = () => ({ write() {}, resize() {}, close() {} });

function workspace(context, bench, { retain, ...extra } = {}) {
  const ws = new Workspace({ retain, transports: { uartOptions: uartOptions(bench, extra) } });
  context.after(() => ws.closeAll());
  return ws;
}

async function openUart(ws) {
  const pane = ws.open({ kind: 'uart', target: TARGET }, 'human');
  await until(() => pane.status === 'running', 'the port to open');
  return pane;
}

async function reopen(bench, pane, greeting) {
  await until(() => pane.status === 'starting', 'the disconnect');
  const opened = bench.state.ports.length;
  bench.plug(greeting);
  await until(() => pane.status === 'running' && bench.state.ports.length > opened, 'the reopen');
}

// A real server (HTTP, agent socket, session file) in this process over fake transports.
async function serve(context, { retain, uart = {} } = {}) {
  const bench = serialBench();
  const dir = scratchDir(context, 'loom-bytes-');
  const running = await startServer({
    LOOM_PORT: '0', LOOM_SESSION_FILE: join(dir, 'session.json'), LOOM_CAPTURE_DIR: join(dir, 'captures'),
    LOOM_DEFAULT_SHELL: '0', LOOM_BROWSER_TOKEN: TOKEN, ...(retain ? { LOOM_RETAIN: String(retain) } : {}),
  }, { log() {}, transports: { uartOptions: uartOptions(bench, uart), pty: quiet, can: quiet, eth: quiet } });
  context.after(() => running.stop());
  async function get(path, { role = 'tester', status = 200, method = 'GET' } = {}) {
    const reply = role === 'human'
      ? await rawRequest(running.port, { path: '/api' + path, method, headers: { Authorization: 'Bearer ' + TOKEN } })
      : await socketRequest(running.socket, '/api' + path, { method, headers: { 'X-Loom-Agent': role } });
    const value = JSON.parse(reply.text);
    assert.equal(reply.status, status, method + ' ' + path + ' -> ' + JSON.stringify(value).slice(0, 200));
    return value;
  }
  // Every page from `cursor` to the end.
  async function drain(id, cursor = 0) {
    const pages = [];
    for (;;) {
      const page = await get('/panes/' + id + '/bytes?cursor=' + cursor);
      if (!page.data) return { pages, cursor, bytes: Buffer.concat(pages.map(each => Buffer.from(each.data, 'base64'))) };
      pages.push(page);
      ({ cursor } = page);
    }
  }
  return { ...running, dir, bench, get, drain, env: { LOOM_SESSION_FILE: running.sessionFile, LOOM_AGENT: 'tester' } };
}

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

const decoded = text => Buffer.concat(text.split('\n').map(line => Buffer.from(line, 'base64')));

// ---- 1, 2, 7: ByteBuffer -----------------------------------------------------------------------

test('B1 bytes come back exactly, whatever the pieces they arrive in', () => {
  const sent = Buffer.concat([EVERY, Buffer.from([0xe2, 0x9c]), Buffer.alloc(300, 0xff), Buffer.from([0xf0, 0x9f, 0x98]), noise(200_000)]);
  for (const sizes of [[1, 2, 3], [7, 64, 1], [4096], [65_536], [65_535, 2], [sent.length]]) {
    const buffer = new ByteBuffer(1 << 20);
    for (const part of pieces(sent, sizes)) buffer.append(part);
    assert.deepEqual([buffer.start, buffer.end], [0, sent.length]);
    for (const limit of [1000, 65_536, 65_537, Infinity]) {
      const parts = [];
      for (let cursor = 0; cursor < sent.length;) {
        const page = buffer.read(cursor, limit);
        assert.equal(page.reset, false);
        assert.equal(page.cursor, cursor + page.data.length);
        parts.push(page.data);
        ({ cursor } = page);
      }
      assert.ok(Buffer.concat(parts).equals(sent), sizes + ' by ' + limit);
    }
  }
});

test('B2 past the retention exactly the last `retain` bytes stay, with no regard for lines', () => {
  const sent = Buffer.from(noise(400_000));
  for (let at = 0; at < sent.length; at += 50) sent[at] = 0x0a; // newlines everywhere
  for (const retain of [1024, 65_535, 65_536, 65_537, 150_001]) {
    for (const sizes of [[64], [1000, 3, 70_000], [sent.length]]) {
      const buffer = new ByteBuffer(retain);
      let total = 0;
      for (const part of pieces(sent, sizes)) {
        buffer.append(part);
        total += part.length;
        assert.equal(buffer.end, total);
        assert.equal(buffer.start, Math.max(0, total - retain));
      }
      const all = buffer.read(0);
      assert.equal(all.reset, true);
      assert.ok(all.data.equals(sent.subarray(-retain)), retain + ' in ' + sizes);
    }
  }
});

test('B2 cursors and reset follow the rules of the text buffer', () => {
  const text = new OutputBuffer(1024);
  const bytes = new ByteBuffer(1024);
  const compare = () => {
    for (const cursor of [0, 1, 500, text.start - 1, text.start, text.start + 1, text.end - 1, text.end, text.end + 1, -1, 1.5, NaN, Infinity]) {
      for (const limit of [10, undefined]) {
        const expected = text.read(cursor, limit);
        const { data, gaps, ...rest } = bytes.read(cursor, limit);
        assert.deepEqual({ ...rest, data: data.toString('latin1') }, expected, 'cursor ' + cursor);
        assert.deepEqual(gaps, []);
      }
    }
  };
  compare(); // empty
  for (let i = 0; i < 40; i++) {
    const line = 'abcdefghij'.repeat(5); // ASCII with no newline: the text trims to the unit too
    text.append(line);
    bytes.append(Buffer.from(line));
    compare();
  }
  assert.ok(bytes.start > 0);
});

test('B2 the buffer keeps its own copy, and a reply is a copy too', () => {
  const buffer = new ByteBuffer();
  const driver = Buffer.from([1, 2, 3]);
  buffer.append(driver);
  driver.fill(9);
  const reply = buffer.read(0).data;
  assert.deepEqual([...reply], [1, 2, 3]);
  reply.fill(9);
  assert.deepEqual([...buffer.read(0).data], [1, 2, 3]);
  buffer.append(Buffer.alloc(0));
  assert.equal(buffer.end, 3);
});

test('B7 a full buffer copies only what arrives', () => {
  const buffer = new ByteBuffer(1 << 20);
  buffer.append(noise(1 << 20));
  const piece = noise(64);
  // Count every byte moved by the calls that copy, during the appends only.
  let moved = 0;
  const typed = Object.getPrototypeOf(Uint8Array.prototype);
  const originals = [[typed, 'set'], [typed, 'slice'], [typed, 'copyWithin'],
    [Buffer.prototype, 'copy'], [Buffer, 'concat'], [Buffer, 'from']].map(([owner, name]) => [owner, name, Object.getOwnPropertyDescriptor(owner, name)]);
  try {
    for (const [owner, name, { value: original }] of originals) {
      Object.defineProperty(owner, name, { configurable: true, writable: true, value(...args) {
        const result = original.apply(this, args);
        moved += name === 'set' ? args[0].length : result?.length ?? (typeof result === 'number' ? result : this.length);
        return result;
      } });
    }
    for (let i = 0; i < 10_000; i++) buffer.append(piece);
  } finally {
    for (const [owner, name, descriptor] of originals) Object.defineProperty(owner, name, descriptor);
  }
  assert.equal(moved, 10_000 * 64);
  assert.equal(buffer.end - buffer.start, 1 << 20);
});

test('B7 a full buffer moves none of its blocks and gaps to drop the oldest', () => {
  const piece = noise(64);
  const names = ['shift', 'unshift', 'splice', 'slice', 'filter', 'map', 'concat', 'copyWithin'];
  const moved = {};
  for (const retain of [1 << 20, 1 << 22, 1 << 24]) {
    for (const gaps of [false, true]) {
      const buffer = new ByteBuffer(retain);
      const add = () => { if (gaps) buffer.gap(); buffer.append(piece); };
      for (let i = 0; i < retain / 64 + 1; i++) add();
      assert.equal(buffer.end - buffer.start, retain);
      // Every array call that moves or copies its elements counts all of them.
      let count = 0;
      const originals = names.map(name => [name, Object.getOwnPropertyDescriptor(Array.prototype, name)]);
      try {
        for (const [name, descriptor] of originals) {
          Object.defineProperty(Array.prototype, name, { ...descriptor, value(...args) {
            count += this.length;
            return descriptor.value.apply(this, args);
          } });
        }
        for (let i = 0; i < 2048; i++) add(); // 128 KiB: two blocks and, with gaps, 2048 gaps go
      } finally {
        for (const [name, descriptor] of originals) Object.defineProperty(Array.prototype, name, descriptor);
      }
      moved[retain + (gaps ? ' with gaps' : '')] = count;
      assert.equal(buffer.read(buffer.start).gaps.length, gaps ? Math.min(retain, buffer.end) / 64 : 0);
    }
  }
  assert.deepEqual(moved, Object.fromEntries(Object.keys(moved).map(key => [key, 0])));
});

test('B2 B4 any mix of appends, gaps and reads matches a plain model', () => {
  const random = noise(60_000, 7);
  let at = 0;
  const next = limit => (random[at++ % random.length] * 256 + random[at++ % random.length]) % limit;
  for (const retain of [1024, 65_536, 100_000, 200_000]) {
    const buffer = new ByteBuffer(retain);
    let all = Buffer.alloc(0);
    let gaps = [];
    for (let step = 0; step < 150; step++) {
      if (next(3) === 0) { buffer.gap(); gaps = [...new Set([...gaps, all.length])]; }
      const part = noise([next(5), next(3000), next(65_536), 65_536 * 2 + next(3)][next(4)], step + 1);
      buffer.append(part);
      all = Buffer.concat([all, part]);
      const start = Math.max(0, all.length - retain);
      const from = start + next(all.length - start + 1);
      const to = Math.min(all.length, from + next(65_536) + 1);
      assert.deepEqual([buffer.start, buffer.end], [start, all.length]);
      const page = buffer.read(from, to - from);
      assert.deepEqual([page.cursor, page.reset, page.gaps], [to, false, gaps.filter(gap => gap >= from && gap < to)]);
      assert.ok(page.data.equals(all.subarray(from, to)));
    }
  }
});

// ---- 4: reconnect positions in the buffer --------------------------------------------------------

test('B4 a gap comes once, with the first byte after it; equal gaps merge; trimmed gaps go', () => {
  const buffer = new ByteBuffer(1024);
  buffer.append(Buffer.from('abc'));
  buffer.gap();
  buffer.gap(); // reconnected twice with no byte between
  assert.deepEqual(buffer.read(0).gaps, [], 'no byte after the gap yet');
  assert.deepEqual(buffer.read(3).gaps, []);
  buffer.append(Buffer.from('def'));
  assert.deepEqual(buffer.read(0).gaps, [3]);
  assert.deepEqual(buffer.read(0, 3).gaps, [], 'a page that ends at the gap leaves it to the next one');
  assert.deepEqual(buffer.read(3).gaps, [3]);
  assert.deepEqual(buffer.read(4).gaps, []);
  buffer.gap();
  buffer.append(Buffer.alloc(1018)); // retained: 0..1024
  const seen = [];
  for (let cursor = 0; cursor < buffer.end;) {
    const page = buffer.read(cursor, 1);
    seen.push(...page.gaps);
    ({ cursor } = page);
  }
  assert.deepEqual(seen, [3, 6]);
  buffer.append(Buffer.alloc(3)); // byte 3 is now the oldest one
  assert.deepEqual([buffer.start, buffer.read(0).gaps], [3, [3, 6]]);
  buffer.append(Buffer.alloc(1));
  assert.deepEqual([buffer.start, buffer.read(0).gaps], [4, [6]]);
  buffer.append(Buffer.alloc(5000));
  assert.deepEqual(buffer.read(0).gaps, []);
});

// ---- 3: waiting ------------------------------------------------------------------------------

const settledSoon = promise => Promise.race([promise.then(() => true), pause(30, false)]);

test('B3 a wait ends on a byte, a timeout, an abort or wakeAll, never on a gap', async () => {
  const buffer = new ByteBuffer();
  let wait = buffer.wait(0, 5000);
  buffer.gap();
  assert.equal(await settledSoon(wait), false, 'a gap alone wakes nobody');
  buffer.append(Buffer.from('x'));
  await wait;
  assert.deepEqual(buffer.read(0).gaps, [0]);
  await buffer.wait(0, 60_000); // already behind the end
  const started = Date.now();
  await buffer.wait(1, 40);
  assert.ok(Date.now() - started >= 30);
  const abort = new AbortController();
  wait = buffer.wait(1, 60_000, abort.signal);
  abort.abort();
  await wait;
  wait = buffer.wait(1, 60_000);
  buffer.wakeAll();
  await wait;
});

test('B3 the waiter limits: 16 in one buffer, 256 over text and byte buffers together', async () => {
  assert.deepEqual([MAX_WAITERS_PER_PANE, MAX_WAITERS], [16, 256]);
  const kinds = [ByteBuffer, OutputBuffer];
  const buffers = Array.from({ length: 16 }, (_, i) => new kinds[i % 2]());
  const waits = [];
  try {
    for (let i = 0; i < 16; i++) waits.push(buffers[0].wait(0, 60_000));
    assert.equal(await settledSoon(buffers[0].wait(0, 60_000)), true, 'the 17th wait on one buffer');
    for (const buffer of buffers.slice(1)) for (let i = 0; i < 16; i++) waits.push(buffer.wait(0, 60_000));
    assert.equal(await settledSoon(Promise.race(waits)), false, '256 wait');
    for (const Kind of kinds) assert.equal(await settledSoon(new Kind().wait(0, 60_000)), true, 'the 257th wait: ' + Kind.name);
    buffers[1].wakeAll(); // 16 places free again, for either kind
    const next = kinds.map(Kind => new Kind());
    const again = next.map(buffer => buffer.wait(0, 60_000));
    for (const wait of again) assert.equal(await settledSoon(wait), false);
    next.forEach(buffer => buffer.wakeAll());
    await Promise.all(again);
  } finally { buffers.forEach(buffer => buffer.wakeAll()); }
  await Promise.all(waits);
});

// ---- 1, 4: the UART pane ------------------------------------------------------------------------

test('B1 a UART pane keeps the raw bytes beside the same text as before', async context => {
  const bench = serialBench();
  const pane = await openUart(workspace(context, bench));
  const sent = Buffer.concat([EVERY, Buffer.from('온도 25°C\r\n'), Buffer.alloc(20, 0xff), Buffer.from([0xe2, 0x9c]), noise(5000)]);
  const decoder = utf8Decoder();
  let text = '';
  for (const part of pieces(sent, [1, 5, 64, 1000])) {
    bench.receive(part);
    text += decoder.write(part);
  }
  assert.ok(pane.bytes.read(0).data.equals(sent));
  assert.equal(pane.output.read(0).data, text);
  assert.ok(text.includes('\ufffd'), 'the text alone cannot be turned back into the bytes');
});

test('B4 D2 the gap is recorded before the first data of the new port, and the text is as it was', async context => {
  const bench = serialBench();
  const pane = await openUart(workspace(context, bench));
  const dim = line => '\r\n\x1b[2m[loom] ' + line + '\x1b[0m\r\n';
  bench.receive([0x61, 0xe2, 0x9c]); // cut inside a character
  const first = bench.state.ports[0];
  bench.unplug();
  bench.receive('late', first); // a late read of the lost port
  // The new port has bytes the moment it opens: they arrive before attach() has resolved.
  await reopen(bench, pane, [0x93, 0x62]);
  bench.receive('late', first);
  bench.receive('c');
  assert.equal(bench.state.ports.length, 2);
  assert.deepEqual(pane.bytes.read(0), { cursor: 6, reset: false, gaps: [3], data: Buffer.from([0x61, 0xe2, 0x9c, 0x93, 0x62, 0x63]) });
  assert.deepEqual(pane.bytes.read(3).gaps, [3]);
  assert.deepEqual(pane.bytes.read(4).gaps, []);
  // The text: the half character of the lost port is dropped, the greeting comes before the notice
  // that the port reopened, and neither a gap nor a byte leaves a trace in it.
  assert.equal(pane.output.read(0).data, 'a'
    + dim('serial port ' + TARGET + ' disconnected; waiting 2 s for the same device') + '\ufffdb'
    + dim('serial port ' + TARGET + ' reopened; take input again. Earlier input was not replayed') + 'c');
});

test('B4 the first open is no gap, and two reconnects without a byte are one', async context => {
  const bench = serialBench();
  bench.plug('boot');
  const pane = await openUart(workspace(context, bench));
  assert.deepEqual(pane.bytes.read(0).gaps, []);
  bench.unplug();
  await reopen(bench, pane);
  bench.unplug();
  await reopen(bench, pane);
  assert.equal(bench.state.ports.length, 3);
  assert.deepEqual(pane.bytes.read(0).gaps, []);
  bench.receive('again');
  assert.deepEqual(pane.bytes.read(0), { cursor: 9, reset: false, gaps: [4], data: Buffer.from('bootagain') });
});

test('B3 a UART pane that closes or loses its device for good wakes the byte waits', async context => {
  const bench = serialBench();
  const ws = workspace(context, bench, { reconnectWindowMs: 60 });
  const lost = await openUart(ws);
  const waiting = lost.bytes.wait(0, 60_000);
  bench.unplug();
  await waiting;
  assert.equal(lost.status, 'error');
  bench.plug();
  const closed = await openUart(ws);
  const other = closed.bytes.wait(0, 60_000);
  ws.close(closed.id);
  await other;
});

// ---- 2, 3, 4, 5: HTTP ----------------------------------------------------------------------------

test('B2 HTTP: every page of more than 1 MiB, the same cursor rules as /output', async context => {
  const loom = await serve(context, { retain: 2_500_000 });
  const { id, run } = await openUart(loom.workspace);
  const sent = noise(2_600_000);
  loom.bench.receive(sent);
  const { pages, cursor, bytes } = await loom.drain(id);
  assert.deepEqual(pages.map(page => Buffer.from(page.data, 'base64').length), [1 << 20, 1 << 20, 2_500_000 - (2 << 20)]);
  assert.deepEqual(pages.map(page => page.reset), [true, false, false]);
  assert.equal(cursor, sent.length);
  assert.ok(bytes.equals(sent.subarray(-2_500_000)));
  assert.deepEqual(await loom.get('/panes/' + id + '/bytes?cursor=end'), { cursor: sent.length, reset: false, gaps: [], data: '', run });
  assert.deepEqual(await loom.get('/panes/' + id + '/bytes?cursor=' + (sent.length - 3)),
    { cursor: sent.length, reset: false, gaps: [], data: sent.subarray(-3).toString('base64'), run });
  for (const query of ['', '?cursor=5', '?cursor=' + (sent.length + 1), '?cursor=x', '?cursor=-1']) {
    const page = await loom.get('/panes/' + id + '/bytes' + query);
    assert.deepEqual([page.reset, page.cursor], [true, 100_000 + (1 << 20)], query);
  }
});

test('B3 HTTP: a byte ends the wait, a timeout is an empty reply, and an ended pane is done', async context => {
  const loom = await serve(context, { uart: { reconnectWindowMs: 60 } });
  const { id, run } = await openUart(loom.workspace);
  const path = '/panes/' + id + '/bytes?cursor=0&wait=';
  assert.deepEqual(await loom.get(path + 50), { cursor: 0, reset: false, gaps: [], data: '', run });
  let started = Date.now();
  let poll = loom.get(path + 20_000);
  await pause(50);
  loom.bench.receive([0, 255]);
  assert.deepEqual(await poll, { cursor: 2, reset: false, gaps: [], data: 'AP8=', run });
  assert.ok(Date.now() - started < 10_000);
  started = Date.now();
  poll = loom.get('/panes/' + id + '/bytes?cursor=2&wait=20000');
  await pause(50);
  loom.bench.unplug();
  assert.deepEqual(await poll, { cursor: 2, reset: false, gaps: [], data: '', run, done: true });
  assert.ok(Date.now() - started < 10_000);
  assert.deepEqual(await loom.get(path + 20_000), { cursor: 2, reset: false, gaps: [], data: 'AP8=', run, done: true });
  // A pane closed during the wait is gone.
  loom.bench.plug();
  const next = await openUart(loom.workspace);
  poll = loom.get('/panes/' + next.id + '/bytes?wait=20000', { status: 404 });
  await pause(50);
  loom.workspace.close(next.id);
  await poll;
});

test('B3 HTTP: abandoned waits give their places back', async context => {
  const loom = await serve(context);
  const pane = await openUart(loom.workspace);
  let waits = 0;
  const { wait } = pane.bytes;
  pane.bytes.wait = async function counted(...args) {
    waits += 1;
    try { await wait.apply(this, args); } finally { waits -= 1; }
  };
  const aborts = Array.from({ length: 16 }, () => new AbortController());
  const polls = aborts.map(({ signal }) => fetch(loom.url + '/api/panes/' + pane.id + '/bytes?wait=30000',
    { headers: { Authorization: 'Bearer ' + TOKEN }, signal }).catch(() => {}));
  await until(() => waits === 16, 'the polls to wait');
  for (const abort of aborts) abort.abort();
  await Promise.all(polls);
  await until(() => waits === 0, 'the abandoned waits to end');
  assert.equal(await settledSoon(wait.call(pane.bytes, 0, 60_000)), false, 'there is room to wait again');
  pane.bytes.wakeAll();
});

test('B4 HTTP: a reader that follows the cursor gets each gap once', async context => {
  const loom = await serve(context);
  const pane = await openUart(loom.workspace);
  const read = cursor => loom.get('/panes/' + pane.id + '/bytes?cursor=' + cursor);
  loom.bench.receive('one');
  let page = await read(0);
  assert.deepEqual([page.cursor, page.gaps], [3, []]);
  loom.bench.unplug();
  await reopen(loom.bench, pane);
  page = await read(page.cursor);
  assert.deepEqual([page.cursor, page.gaps, page.data], [3, [], ''], 'nothing to report before a byte arrives');
  loom.bench.receive('two');
  page = await read(page.cursor);
  assert.deepEqual([page.cursor, page.gaps, page.reset], [6, [3], false]);
  loom.bench.receive('three');
  page = await read(page.cursor);
  assert.deepEqual([page.cursor, page.gaps], [11, []]);
  assert.deepEqual((await read(0)).gaps, [3]);
});

test('B5 only UART panes keep raw bytes; the others are 404 no_bytes', async context => {
  const loom = await serve(context);
  const doc = join(loom.dir, 'report.md');
  writeFileSync(doc, '# report\n');
  for (const request of [{ kind: 'shell' }, { kind: 'ssh', target: 'bench' }, { kind: 'can', target: 'sim' }, { kind: 'eth', target: 'sim' },
    { kind: 'doc', target: doc }]) {
    const pane = loom.workspace.open(request, 'human');
    assert.equal(pane.bytes, null, request.kind);
    const refused = await loom.get('/panes/' + pane.id + '/bytes?wait=20000', { status: 404 });
    assert.equal(refused.reason, 'no_bytes');
    assert.ok(refused.error.includes('Pane ' + pane.id + ' ') && refused.error.includes(request.kind), refused.error);
    assert.ok(refused.error.includes('only UART panes keep raw bytes'), refused.error);
    const read = await cli(['read', String(pane.id), '--bytes'], loom.env);
    assert.deepEqual([read.code, read.out, read.err], [1, '', 'loom: ' + refused.error + '\n']);
  }
  const { id } = await openUart(loom.workspace);
  for (const method of ['POST', 'PUT', 'DELETE']) await loom.get('/panes/' + id + '/bytes', { method, status: 405 });
  const missing = await loom.get('/panes/99/bytes', { status: 404 });
  assert.equal(missing.reason, undefined);
});

test('B5 reading bytes needs what reading text needs, and changes nothing on the pane', async context => {
  const loom = await serve(context);
  const pane = await openUart(loom.workspace);
  loom.workspace.take(pane.id, 'human');
  await loom.workspace.input(pane.id, 'human', 'draft', pane.ownership.generation);
  loom.bench.receive('x');
  const state = () => JSON.stringify([loom.workspace.view(pane), loom.workspace.layout()]);
  const before = state();
  assert.equal(JSON.parse(before)[0].owner, 'human');
  assert.equal(JSON.parse(before)[0].dirty, true);
  for (const role of ['tester', 'other', 'human']) assert.equal((await loom.get('/panes/' + pane.id + '/bytes', { role })).data, 'eA==');
  assert.equal((await cli(['read', String(pane.id), '--bytes'], loom.env)).code, 0);
  assert.equal(state(), before);
  // Refusals are the same as for the text, to the byte.
  const auth = { Authorization: 'Bearer ' + TOKEN };
  for (const headers of [{}, { Authorization: 'Bearer wrong-token-000000' }, { ...auth, Host: 'example.invalid' }, { ...auth, Origin: 'http://example.invalid' }]) {
    const [text, bytes] = await Promise.all(['output', 'bytes'].map(what => rawRequest(loom.port, { path: '/api/panes/' + pane.id + '/' + what, headers })));
    assert.ok([401, 403].includes(bytes.status));
    assert.deepEqual([bytes.status, bytes.text], [text.status, text.text]);
  }
  const nameless = await socketRequest(loom.socket, '/api/panes/' + pane.id + '/bytes');
  assert.deepEqual([nameless.status, JSON.parse(nameless.text).reason], [400, 'agent_name_required']);
});

// ---- 6: the CLI ----------------------------------------------------------------------------------

test('B6 read --bytes prints one line of base64, the cursor and what was lost', async context => {
  const loom = await serve(context, { retain: 1024 });
  const pane = await openUart(loom.workspace);
  const read = (...args) => cli(['read', String(pane.id), '--bytes', ...args], loom.env);
  assert.deepEqual(await read(), { code: 0, out: '\n', err: 'cursor: 0\n' });
  loom.bench.receive([0x00, 0xff, 0x0a]);
  assert.deepEqual(await read(), { code: 0, out: 'AP8K\n', err: 'cursor: 3\n' });
  assert.deepEqual(await read('--cursor', 'end'), { code: 0, out: '\n', err: 'cursor: 3\n' });
  assert.deepEqual(await read('--cursor', '3', '--wait', '30'), { code: 0, out: '\n', err: 'cursor: 3\n' });
  loom.bench.unplug();
  await reopen(loom.bench, pane, [1]);
  const gap = 'loom: the serial port reconnected at byte 3; bytes sent in between were lost\n';
  assert.deepEqual(await read('--cursor', '1'), { code: 0, out: '/woB\n', err: gap + 'cursor: 4\n' });
  assert.deepEqual(await read('--json'),
    { code: 0, out: JSON.stringify({ cursor: 4, reset: false, gaps: [3], data: 'AP8KAQ==', run: pane.run }) + '\n', err: '' });
  loom.bench.receive(Buffer.alloc(2000, 0xff));
  const late = await read('--cursor', '1');
  assert.deepEqual([late.code, late.err], [0, 'loom: output before cursor 1 is no longer retained\ncursor: 2004\n']);
  assert.ok(decoded(late.out).equals(Buffer.alloc(1024, 0xff)));
  const text = await cli(['read', String(pane.id), '--cursor', '1'], loom.env);
  assert.match(text.err, /^loom: output before cursor 1 is no longer retained\n/, 'the words of the text read');
});

test('B6 read --bytes --follow prints a line for each reply with bytes until the pane ends', async context => {
  const loom = await serve(context, { uart: { reconnectWindowMs: 300 } });
  const pane = await openUart(loom.workspace);
  const follow = (...args) => cli(['read', String(pane.id), '--bytes', '--follow', ...args], loom.env);
  const plain = follow();
  const json = follow('--json');
  await pause(100);
  const parts = [Buffer.from([0]), Buffer.from([0xff, 0xfe]), noise(100)];
  for (const part of parts.slice(0, 2)) {
    loom.bench.receive(part);
    await pause(100);
  }
  loom.bench.unplug();
  await reopen(loom.bench, pane, parts[2]);
  await pause(100);
  loom.bench.unplug(); // and never comes back
  const { code, out, err } = await plain;
  assert.equal(code, 0);
  assert.equal(out, parts.map(part => part.toString('base64') + '\n').join(''));
  assert.equal(err, 'loom: the serial port reconnected at byte 3; bytes sent in between were lost\ncursor: 103\n');
  const reply = await json;
  assert.deepEqual([reply.code, reply.err], [0, '']);
  const objects = reply.out.trimEnd().split('\n').map(line => JSON.parse(line));
  assert.ok(Buffer.concat(objects.map(each => Buffer.from(each.data, 'base64'))).equals(Buffer.concat(parts)));
  assert.deepEqual(objects.flatMap(each => each.gaps), [3]);
  assert.equal(objects.at(-1).done, true);
});

test('B6 --bytes with --until, --timeout or --raw is exit 2 before any request', async context => {
  const requests = [];
  const fake = await fakeAgentSocket(context, (req, res) => { requests.push(req.url); res.end('{}'); }, { greet: false });
  const env = { LOOM_SESSION_FILE: fake.sessionFile, LOOM_AGENT: 'tester' };
  for (const args of [['--until', 'x'], ['--until', ''], ['--timeout', '5'], ['--raw'], ['--raw', '--json'], ['--follow', '--timeout', '5'],
    ['--cursor', 'x'], ['--wait', 'x']]) {
    for (const words of [['read', '1', '--bytes', ...args], ['read', '1', ...args, '--bytes']]) {
      const result = await cli(words, env);
      assert.deepEqual([result.code, result.out], [2, ''], words.join(' ') + ': ' + result.err);
    }
  }
  assert.equal((await cli(['read', '--bytes'], env)).code, 2);
  assert.deepEqual(requests, []);
  const help = await cli(['--help'], {});
  assert.ok(help.out.includes('read <id> --bytes [--cursor N|end] [--wait MS] [--follow] [--json]'));
});

test('B6 the refused options are exit 2 from a real process even when no Loom runs', { timeout: 40_000 }, async context => {
  const env = { ...process.env, LOOM_SESSION_FILE: join(scratchDir(context, 'loom-none-'), 'session.json'), LOOM_AGENT: 'tester' };
  const run = async (...args) => {
    const child = spawn(process.execPath, ['src/cli.mjs', 'read', '1', ...args], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 });
    let out = '';
    let err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    const code = await new Promise(resolve => child.on('close', resolve));
    return { code, out, err };
  };
  for (const args of [['--raw'], ['--until', 'x'], ['--timeout', '5']]) {
    assert.deepEqual(await run('--bytes', ...args),
      { code: 2, out: '', err: 'loom: --bytes prints raw bytes as base64; it does not go with ' + args[0] + '\n' });
  }
  // Without the conflict, and without --bytes, the missing session is what is reported.
  for (const args of [['--bytes'], ['--raw'], ['--until', 'x'], ['--timeout', '5']]) {
    const { code, err } = await run(...args);
    assert.equal(code, 1, err);
    assert.match(err, /no session file/);
  }
});

test('B6 a real loom process sends the whole 1 MiB through a pipe', { timeout: 40_000 }, async context => {
  const loom = await serve(context);
  const pane = await openUart(loom.workspace);
  const sent = noise((1 << 20) + 12_345);
  loom.bench.receive(sent);
  for (const extra of [[], ['--json']]) {
    const child = spawn(process.execPath, ['src/cli.mjs', 'read', String(pane.id), '--bytes', ...extra],
      { cwd: ROOT, env: { ...process.env, ...loom.env }, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [];
    let err = '';
    child.stderr.on('data', chunk => { err += chunk; });
    context.after(() => { child.kill('SIGKILL'); });
    child.stdout.on('data', chunk => out.push(chunk));
    child.stdout.pause(); // a reader slower than the pipe; only resume() starts it again
    const slow = setTimeout(() => child.stdout.resume(), 700);
    // Fail instead of hanging: a process that has not ended by then is stopped and has no exit code.
    const stuck = setTimeout(() => { child.stdout.resume(); child.kill('SIGKILL'); }, 15_000);
    const code = await new Promise(resolve => child.on('close', resolve));
    clearTimeout(slow);
    clearTimeout(stuck);
    const text = Buffer.concat(out).toString();
    assert.equal(code, 0, err);
    assert.equal(text.indexOf('\n'), text.length - 1, 'one line');
    const data = extra.length ? JSON.parse(text).data : text.trimEnd();
    assert.ok(Buffer.from(data, 'base64').equals(sent.subarray(-(1 << 20))));
    assert.equal(err, extra.length ? '' : 'cursor: ' + sent.length + '\n');
  }
});
