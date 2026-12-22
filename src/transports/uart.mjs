// UART sessions through serialport.
//
// Writes go through one bounded transmit queue per pane (64 KiB). Each request carries
// the marker it was admitted under (the lease generation, or the share epoch for the user of a
// shared pane); the queue sends it in 256-byte chunks and drops the rest at the next chunk
// boundary once that marker or the connection no longer holds (`current`). A forced take drops
// the whole queue (discard).
// A write resolves when every byte has been handed to the serial driver and rejects on
// saturation, a lease change, a lost connection or a driver error. Nothing is retried.
//
// Reconnect follows the old UART worker (crates/loom-uart-worker/src/worker/reconnect.rs)
// with a stricter identity rule: only a device whose USB serial number was known at open
// is reopened silently, within 10 s, polling every 300 ms, and only when the device now
// at the same path reports the same serial number (and VID/PID when known). Any other
// disconnect ends the session with status error so the user reopens it on purpose. A
// disconnect and a reopen both invalidate the input lease; nothing is replayed.
//
// Each opened port is a connection with its own queue and pump. Every enqueue, dequeue
// and completion is scoped to its connection, so a late callback from a port that was
// lost can neither reject nor stall traffic queued on the port that replaced it.
//
// Received bytes go out twice: decoded as text (onData) and as they came (onBytes). onReopen
// marks a replaced connection before any data of the new port is handled.

import { realpathSync, statSync } from 'node:fs';

import { utf8Decoder } from '../output.mjs';

export const RECONNECT_WINDOW_MS = 10_000;
export const RECONNECT_POLL_MS = 300;
export const TX_QUEUE_MAX = 64 * 1024;
export const TX_CHUNK = 256;

let serialModule;
async function defaultSerial() {
  serialModule ??= await import('serialport');
  return { SerialPort: serialModule.SerialPort, list: () => serialModule.SerialPort.list() };
}

function fail(status, message) {
  return Object.assign(new Error(message), { status });
}

// Accept device nodes only: a character device under /dev on POSIX, COMn on Windows.
export function checkSerialDevice(target) {
  if (process.platform === 'win32') {
    if (!/^(?:\\\\\.\\)?COM[0-9]{1,3}$/i.test(target)) throw fail(400, 'UART target must be a COM port such as COM3');
    return;
  }
  let real;
  try { real = realpathSync(target); } catch { throw fail(400, 'No serial device at ' + target); }
  let info;
  try { info = statSync(real); } catch { throw fail(400, 'No serial device at ' + target); }
  if (!real.startsWith('/dev/') || !info.isCharacterDevice()) throw fail(400, target + ' is not a serial device');
}

export function validateUart({ target, baudRate }, { checkDevice = true } = {}) {
  if (typeof target !== 'string' || target.length === 0 || target.length > 512 || /[\0-\x1f]/.test(target)) {
    throw fail(400, 'UART target must be a serial device path or COM port');
  }
  const baud = baudRate ?? 115200;
  if (!Number.isInteger(baud) || baud < 50 || baud > 4_000_000) throw fail(400, 'baudRate must be an integer between 50 and 4000000');
  if (checkDevice) checkSerialDevice(target);
  return { target, baudRate: baud };
}

function identityOf(info) {
  if (!info?.serialNumber) return null;
  const norm = value => (value == null || value === '' ? null : String(value).toLowerCase());
  return { serialNumber: norm(info.serialNumber), vendorId: norm(info.vendorId), productId: norm(info.productId) };
}

function sameDevice(expected, found) {
  return Boolean(found) && found.serialNumber === expected.serialNumber
    && (expected.vendorId === null || expected.vendorId === found.vendorId)
    && (expected.productId === null || expected.productId === found.productId);
}

export function openUart({ target, baudRate }, events, options = {}) {
  const { onData, onBytes, onReopen, onStatus, onNotice, onInvalidate, current } = events;
  const windowMs = options.reconnectWindowMs ?? RECONNECT_WINDOW_MS;
  const pollMs = options.reconnectPollMs ?? RECONNECT_POLL_MS;
  const queueMax = options.txQueueMax ?? TX_QUEUE_MAX;
  let serial = null;
  let conn = null; // { port, epoch, queue: [{ bytes, offset, generation, resolve, reject }], queued, pumping, inflight: { item, bytes } | null }
  let epochs = 0;
  let identity = null;
  let closed = false;
  let episode = null;

  function rejectQueued(connection, error) {
    for (const item of connection.queue.splice(0)) item.reject(error);
    connection.queued = 0;
  }

  async function lookup() {
    try {
      const ports = await serial.list();
      return identityOf(ports.find(entry => entry.path === target));
    } catch { return null; }
  }

  function attach() {
    return new Promise((resolve, reject) => {
      const candidate = new serial.SerialPort({ path: target, baudRate, autoOpen: false });
      const decoder = utf8Decoder();
      candidate.open(error => {
        if (error) return reject(error);
        if (closed) {
          candidate.close(() => {});
          return reject(new Error('closed'));
        }
        const connection = { port: candidate, epoch: ++epochs, queue: [], queued: 0, pumping: false, inflight: null };
        conn = connection;
        if (connection.epoch > 1) onReopen(); // here, not after attach(): data can come before that resolves
        candidate.on('data', bytes => {
          if (conn !== connection) return;
          onData(decoder.write(bytes));
          onBytes(bytes);
        });
        candidate.on('error', () => lost(connection));
        candidate.on('close', () => lost(connection));
        resolve();
      });
    });
  }

  function lost(connection) {
    if (connection !== conn || closed) return;
    conn = null;
    try { connection.port.close(() => {}); } catch { /* already closed */ }
    rejectQueued(connection, fail(409, 'The serial connection was lost; the input was not delivered in full'));
    onInvalidate();
    if (!identity) {
      onNotice('serial port ' + target + ' disconnected; reopen it to continue (no USB serial number to verify the same device)');
      onStatus('error');
      return;
    }
    reconnect();
  }

  function reconnect() {
    if (episode || closed) return;
    const started = Date.now();
    onStatus('starting');
    onNotice('serial port ' + target + ' disconnected; waiting ' + Math.round(windowMs / 1000) + ' s for the same device');
    episode = (async () => {
      let lastError = 'device absent';
      while (!closed && Date.now() - started < windowMs) {
        await new Promise(resolve => setTimeout(resolve, pollMs));
        if (closed) return;
        const found = await lookup();
        if (!found) { lastError = 'device absent'; continue; }
        if (!sameDevice(identity, found)) {
          onNotice('a different device is now at ' + target + '; not reconnecting');
          onStatus('error');
          return;
        }
        try {
          await attach();
          onInvalidate();
          onNotice('serial port ' + target + ' reopened; take input again. Earlier input was not replayed');
          onStatus('running');
          return;
        } catch (error) {
          lastError = error.message;
        }
      }
      if (!closed) {
        onNotice('serial port ' + target + ' did not return (' + lastError + '); reopen it to continue');
        onStatus('error');
      }
    })().finally(() => { episode = null; });
  }

  function writeChunk(handle, bytes) {
    return new Promise((resolve, reject) => {
      try {
        handle.write(bytes, error => (error ? reject(error) : resolve()));
      } catch (error) { reject(error); }
    });
  }

  async function pump(connection) {
    if (connection.pumping) return;
    connection.pumping = true;
    const { queue } = connection;
    try {
      while (queue.length && connection === conn && !closed) {
        const item = queue[0];
        if (!current(item.generation)) {
          queue.shift();
          connection.queued -= item.bytes.length - item.offset;
          item.reject(fail(409, 'Input lease changed; the rest of this input was dropped'));
          continue;
        }
        const chunk = item.bytes.subarray(item.offset, item.offset + TX_CHUNK);
        connection.inflight = { item, bytes: chunk.length };
        try {
          await writeChunk(connection.port, chunk);
        } catch (error) {
          if (connection !== conn) return; // a late failure of a port already replaced
          rejectQueued(connection, fail(502, 'Serial write failed: ' + error.message));
          lost(connection);
          return;
        }
        connection.inflight = null;
        if (connection !== conn) return; // lost meanwhile; its queue was already rejected
        if (queue[0] !== item) continue; // rejected meanwhile
        item.offset += chunk.length;
        connection.queued -= chunk.length;
        if (item.offset >= item.bytes.length) {
          queue.shift();
          item.resolve();
        }
      }
    } finally {
      connection.pumping = false;
    }
  }

  const ready = (async () => {
    serial = options.serial ?? await defaultSerial();
    identity = await lookup();
    await attach();
    onStatus('running');
  })().catch(error => {
    if (closed) return;
    onNotice('cannot open ' + target + ': ' + error.message);
    onStatus('error');
  });

  return {
    ready,
    get pending() { return conn?.queued ?? 0; },
    get epoch() { return conn?.epoch ?? null; },
    // Synchronous refusal (not connected, queue full) happens before the caller
    // records the write. The returned promise settles when the bytes reach the driver.
    write(data, generation) {
      const connection = conn;
      if (!connection || closed) throw fail(409, 'The serial port is not connected');
      if (data.length === 0) return Promise.resolve();
      const bytes = Buffer.from(data, 'utf8');
      if (connection.queued + bytes.length > queueMax) throw fail(429, 'Serial transmit queue is full; wait and send again');
      connection.queued += bytes.length;
      const done = new Promise((resolve, reject) => connection.queue.push({ bytes, offset: 0, generation, resolve, reject }));
      pump(connection);
      return done;
    },
    // A forced take: drop the whole queue. Returns the bytes never handed to the driver; the
    // chunk in the driver still goes out and is not counted.
    discard() {
      const connection = conn;
      if (!connection) return 0;
      const { inflight, queue } = connection;
      const dropped = connection.queued - (inflight && queue[0] === inflight.item ? inflight.bytes : 0);
      rejectQueued(connection, fail(409, 'An agent took input over; the rest of this input was dropped'));
      return dropped;
    },
    // The lease changed: drop everything queued under a marker that no longer holds.
    invalidate() {
      const connection = conn;
      if (!connection) return;
      for (const item of connection.queue.filter(entry => !current(entry.generation))) {
        connection.queue.splice(connection.queue.indexOf(item), 1);
        connection.queued -= item.bytes.length - item.offset;
        item.reject(fail(409, 'Input lease changed; the rest of this input was dropped'));
      }
    },
    resize() {},
    close() {
      closed = true;
      const connection = conn;
      conn = null;
      if (!connection) return;
      rejectQueued(connection, fail(409, 'The pane was closed'));
      try { connection.port.close(() => {}); } catch { /* already closed */ }
    },
  };
}
