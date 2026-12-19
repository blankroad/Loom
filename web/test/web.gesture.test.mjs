// Gesture epochs: delayed clipboard, IME and large-paste completions must not send under a
// later input lease, and a release is bound to the lease captured when it began.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createApi } from '../lib/api.js';
import { epochStillValid, leaseEpoch, releaseBody } from '../lib/gesture.js';

// Minimal stand-in for the xterm UMD global: onData listeners and a synchronous paste().
class FakeTerminal {
  constructor(options) {
    this.options = options;
    this.listeners = [];
    const handle = () => ({ dispose() {} });
    this.parser = { registerOscHandler: handle, registerCsiHandler: handle, registerDcsHandler: handle };
  }
  loadAddon() {}
  onData(cb) { this.listeners.push(cb); return { dispose() {} }; }
  onBinary() { return { dispose() {} }; }
  attachCustomKeyEventHandler(fn) { this.keyHandler = fn; }
  open() {}
  paste(text) { for (const cb of this.listeners) cb(text); }
  emit(data) { for (const cb of this.listeners) cb(data); }
  getSelection() { return ''; }
  dispose() {}
}
globalThis.Terminal = FakeTerminal;
const { TermView } = await import('../lib/termview.js');

function fakeHost() {
  const textarea = { nodeName: 'TEXTAREA' };
  const handlers = {};
  return {
    textarea,
    handlers,
    addEventListener(type, handler) { handlers[type] = handler; },
    removeEventListener() {},
    contains: target => target === textarea,
  };
}

function setup({ lease = { owner: 'human', status: 'running', generation: 1 }, largePaste } = {}) {
  const sent = [];
  const dropped = [];
  const state = { lease };
  const view = new TermView({
    kind: 'shell',
    epoch: () => leaseEpoch(state.lease),
    onUserInput: (data, epoch) => sent.push([data, epoch]),
    onDroppedInput: info => dropped.push(info),
    onLargePaste: largePaste,
  });
  const host = fakeHost();
  view.open(host);
  return { view, host, sent, dropped, state, term: view.term };
}

function clipboard(readText) {
  Object.defineProperty(globalThis.navigator, 'clipboard', { value: { readText }, configurable: true });
}

const ctrlShiftV = { type: 'keydown', key: 'V', ctrlKey: true, shiftKey: true, altKey: false, preventDefault() {} };

/** Run fn as if the browser were dispatching a trusted event to the terminal textarea. */
function during(host, type, fn) {
  globalThis.event = { type, isTrusted: true, target: host.textarea };
  try { fn(); } finally { delete globalThis.event; }
}

test('a clipboard read pending across human → agent → human never pastes', async () => {
  const { term, sent, dropped, state } = setup();
  let resolve;
  clipboard(() => new Promise(r => { resolve = r; }));
  assert.equal(term.keyHandler(ctrlShiftV), false);
  state.lease = { owner: 'agent', status: 'running', generation: 2 };
  state.lease = { owner: 'human', status: 'running', generation: 3 };
  resolve('rm -rf build\r');
  await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(sent, [], 'stale clipboard text is discarded even though the human holds input again');
  assert.equal(dropped.at(-1).reason, 'lease');
});

test('a clipboard read that completes under the same lease pastes with that epoch', async () => {
  const { term, sent } = setup();
  clipboard(async () => 'make\r');
  term.keyHandler(ctrlShiftV);
  await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(sent, [['make\r', 1]]);
});

test('Ctrl+Shift+V without the human lease does not read the clipboard', async () => {
  const { term, sent, dropped } = setup({ lease: { owner: 'agent', status: 'running', generation: 4 } });
  let reads = 0;
  clipboard(async () => { reads++; return 'x'; });
  term.keyHandler(ctrlShiftV);
  await new Promise(r => setTimeout(r, 0));
  assert.equal(reads, 0);
  assert.deepEqual(sent, []);
  assert.equal(dropped.at(-1).reason, 'lease');
});

test('IME text carries the epoch of its compositionstart, not of its commit', () => {
  const { host, term, sent, state } = setup();
  host.handlers.compositionstart({ isTrusted: true });
  state.lease = { owner: 'human', status: 'running', generation: 3 };
  host.handlers.compositionend({ isTrusted: true, data: '한' });
  term.emit('한'); // xterm commits from a timer, outside any event dispatch
  assert.deepEqual(sent, [['한', 1]]);
  assert.equal(epochStillValid(1, state.lease), false, 'the pane final check refuses it');
});

test('IME commit without a trusted compositionstart is not user input', () => {
  const { host, term, sent } = setup();
  host.handlers.compositionend({ isTrusted: true, data: 'x' });
  term.emit('x');
  assert.deepEqual(sent, []);
});

test('an IME commit is sent when Chrome marks its compositionend untrusted; the trusted start decides', () => {
  const { host, term, sent } = setup();
  host.handlers.compositionstart({ isTrusted: true });
  host.handlers.compositionend({ isTrusted: false, data: '한' }); // what Chrome 159 dispatches for every way of ending
  term.emit('\x1b[0n'); // a terminal reply before the commit is still not input
  term.emit('한');
  term.emit('한'); // one commit only
  assert.deepEqual(sent, [['한', 1]]);
  host.handlers.compositionstart({ isTrusted: false });
  host.handlers.compositionend({ isTrusted: false, data: 'x' });
  term.emit('x');
  assert.deepEqual(sent, [['한', 1]], 'an untrusted start opens nothing');
});

test('a cancelled (empty) composition leaves no epoch behind for the next key', () => {
  const { host, term, sent, state } = setup();
  host.handlers.compositionstart({ isTrusted: true });
  host.handlers.compositionend({ isTrusted: false, data: '' });
  state.lease = { owner: 'human', status: 'running', generation: 3 };
  during(host, 'keydown', () => term.emit('\r'));
  during(host, 'keydown', () => term.emit('\r'));
  assert.deepEqual(sent, [['\r', 3], ['\r', 3]]);
  // A composition with text, flushed by the next key, still goes under the epoch it began in.
  host.handlers.compositionstart({ isTrusted: true });
  host.handlers.compositionend({ isTrusted: false, data: '한' });
  state.lease = { owner: 'human', status: 'running', generation: 5 };
  during(host, 'keydown', () => { term.emit('한'); term.emit('\r'); });
  assert.deepEqual(sent.slice(2), [['한', 3], ['\r', 5]]);
});

test('synchronous keydown flush keeps the pending IME epoch, even if the text differs', () => {
  const { host, term, sent, state, view } = setup();
  host.handlers.compositionstart({ isTrusted: true });
  host.handlers.compositionend({ isTrusted: true, data: '한' });
  // xterm's pending flag has no expiry and may survive an arbitrarily delayed keydown.
  view.composed.at = performance.now() - 1000;
  state.lease = { owner: 'human', status: 'running', generation: 3 };
  during(host, 'keydown', () => {
    term.emit('하'); // xterm flushes the old textarea before handling the key itself
    term.emit('\r');
  });
  assert.deepEqual(sent, [['하', 1], ['\r', 3]]);
  assert.equal(epochStillValid(sent[0][1], state.lease), false);
});

test('large paste is rechecked after the confirmation completes', () => {
  const big = 'y'.repeat(20_000);
  let ctx;
  ctx = setup({ largePaste: () => { ctx.state.lease = { owner: 'human', status: 'running', generation: 9 }; return true; } });
  let prevented = false;
  ctx.host.handlers.paste({ clipboardData: { getData: () => big }, preventDefault() { prevented = true; }, stopPropagation() {} });
  assert.ok(prevented);
  assert.deepEqual(ctx.sent, [], 'the lease moved during confirmation');
  assert.equal(ctx.dropped.at(-1).reason, 'lease');
});

test('keys during a trusted keydown carry the current lease; generated data is dropped', () => {
  const { host, term, sent } = setup();
  during(host, 'keydown', () => term.emit('l'));
  term.emit('\x1b[0n'); // emitted outside any user event: a terminal reply
  during(host, 'keydown', () => term.emit('\x1b[I')); // focus report never passes
  assert.deepEqual(sent, [['l', 1]]);
});

test('lease epoch requires the human owner of a running pane', () => {
  assert.equal(leaseEpoch({ owner: 'human', status: 'running', generation: 5 }), 5);
  assert.equal(leaseEpoch({ owner: 'agent', status: 'running', generation: 5 }), null);
  assert.equal(leaseEpoch({ owner: 'human', status: 'starting', generation: 5 }), null);
  assert.equal(epochStillValid(null, { owner: 'human', status: 'running', generation: 5 }), false);
  assert.equal(epochStillValid(5, { owner: 'human', status: 'running', generation: 5 }), true);
});

test('release carries the captured generation, and ready adds the captured input revision', async () => {
  assert.deepEqual(releaseBody({ generation: 3, inputRevision: 17 }), { action: 'release', generation: 3 });
  assert.deepEqual(releaseBody({ generation: 3, inputRevision: 17 }, { ready: true }),
    { action: 'release', generation: 3, ready: true, inputRevision: 17 });
  assert.throws(() => releaseBody({ generation: 3 }, { ready: true }), /inputRevision/);
  assert.throws(() => releaseBody({}), /generation/);
  const bodies = [];
  const api = createApi({
    token: 't',
    fetchImpl: async (url, init) => { bodies.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({ pane: {} }) }; },
  });
  const captured = { generation: 6, inputRevision: 40 };
  await api.release(2, captured, { ready: true });
  captured.generation = 99; // later snapshots don't leak into an earlier capture's request
  assert.deepEqual(bodies[0], { action: 'release', generation: 6, ready: true, inputRevision: 40 });
});
