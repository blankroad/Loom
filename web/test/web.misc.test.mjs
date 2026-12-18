import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createApi, loadToken, tokenFromFragment, validateSpec } from '../lib/api.js';
import { shortcut } from '../lib/keys.js';
import { LogStore } from '../lib/logstore.js';
import { onlyReportingModes } from '../lib/termview.js';

test('fragment token decodes exactly, including +, & and % in the token', () => {
  for (const token of ['abc123def456', 'a+b/c=d', 'x&y=z', '100%sure', 'spa ce']) {
    assert.equal(tokenFromFragment('#token=' + encodeURIComponent(token)), token);
  }
  assert.equal(tokenFromFragment('#other=1&token=abc%2Bdef'), 'abc+def');
  assert.equal(tokenFromFragment('#token=%E0%A4%A'), null, 'malformed encoding rejected');
  assert.equal(tokenFromFragment(''), null);
  assert.equal(tokenFromFragment('#nothing'), null);
});

test('loadToken moves the fragment into sessionStorage and strips it', () => {
  const store = new Map();
  const replaced = [];
  const win = {
    location: { hash: '#token=s3cr%2Bt', pathname: '/', search: '' },
    sessionStorage: { setItem: (k, v) => store.set(k, v), getItem: k => store.get(k) ?? null },
    history: { replaceState: (...args) => replaced.push(args[2]) },
  };
  assert.equal(loadToken(win), 's3cr+t');
  assert.deepEqual(replaced, ['/']);
  win.location.hash = '';
  assert.equal(loadToken(win), 's3cr+t', 'reload reads sessionStorage');
});

test('api sends bearer auth, generation-bound input and explicit ready release', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 200, json: async () => ({ ok: true, pane: { id: 3 } }) };
  };
  const api = createApi({ token: 'tok', fetchImpl });
  await api.input(3, 'ls\r', 7);
  await api.release(3, { generation: 8, inputRevision: 21 }, { ready: true });
  await api.release(3, { generation: 8, inputRevision: 21 });
  await api.take(3);
  assert.equal(calls[0].url, '/api/panes/3/input');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer tok');
  assert.deepEqual(JSON.parse(calls[0].init.body), { data: 'ls\r', generation: 7 });
  assert.deepEqual(JSON.parse(calls[1].init.body), { action: 'release', generation: 8, ready: true, inputRevision: 21 });
  assert.deepEqual(JSON.parse(calls[2].init.body), { action: 'release', generation: 8 });
  assert.deepEqual(JSON.parse(calls[3].init.body), { action: 'take' });
  const failing = createApi({ token: 't', fetchImpl: async () => ({ ok: false, status: 409, json: async () => ({ error: 'stale' }) }) });
  await assert.rejects(failing.input(1, 'x', 0), e => e.status === 409 && e.message === 'stale');
});

test('spec validation refuses option-shaped SSH targets', () => {
  assert.equal(validateSpec({ kind: 'shell' }), null);
  assert.match(validateSpec({ kind: 'ssh', target: '-oProxyCommand=x' }), /cannot start/);
  assert.match(validateSpec({ kind: 'ssh', target: 'a b' }), /spaces/);
  assert.equal(validateSpec({ kind: 'ssh', target: 'rig-a' }), null);
  assert.match(validateSpec({ kind: 'uart', target: '/dev/ttyUSB0', baudRate: 0 }), /baud/);
  assert.equal(validateSpec({ kind: 'uart', target: 'COM3', baudRate: 115200 }), null);
});

test('spec validation checks capture interfaces and Ethernet capture filters', () => {
  assert.equal(validateSpec({ kind: 'eth' }), null);
  assert.equal(validateSpec({ kind: 'eth', target: 'en5', filter: 'udp port 13400' }), null);
  assert.match(validateSpec({ kind: 'eth', target: 'any' }), /network interface/);
  assert.match(validateSpec({ kind: 'can', target: 'can0;x' }), /SocketCAN/);
  assert.match(validateSpec({ kind: 'eth', target: 'sim', filter: 'udp' }), /live interface/);
  assert.equal(validateSpec({ kind: 'eth', target: 'file:/tmp/a.pcapng', display: 'doip' }), null);
  assert.match(validateSpec({ kind: 'eth', target: 'file:a.pcap' }), /absolute/);
  assert.match(validateSpec({ kind: 'eth', target: 'en5', filter: '-w out.pcap' }), /capture filter/);
});

test('shortcuts need Ctrl+Shift or Alt+Shift; plain terminal keys pass through', () => {
  const k = (key, mods = {}) => shortcut({ type: 'keydown', key, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...mods });
  assert.deepEqual(k('ArrowLeft', { ctrlKey: true, shiftKey: true }), { type: 'focus', dir: 'left' });
  assert.deepEqual(k('ArrowUp', { ctrlKey: true, shiftKey: true, altKey: true }), { type: 'swap', dir: 'up' });
  assert.deepEqual(k('ArrowRight', { altKey: true, shiftKey: true }), { type: 'resize', dir: 'right' });
  assert.deepEqual(k('L', { ctrlKey: true, shiftKey: true, code: 'KeyL' }), { type: 'log' });
  assert.deepEqual(k('X', { ctrlKey: true, shiftKey: true, code: 'KeyX' }), { type: 'input' });
  assert.equal(k('ArrowLeft'), null);
  assert.equal(k('ArrowLeft', { ctrlKey: true }), null);
  assert.equal(k('c', { ctrlKey: true }), null);
  assert.equal(k('ArrowLeft', { ctrlKey: true, shiftKey: true, metaKey: true }), null);
});

test('Ctrl+Shift+F opens the pane finder; the other shortcuts read as before', () => {
  const k = (key, mods = {}) => shortcut({ type: 'keydown', key, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...mods });
  assert.deepEqual(k('F', { ctrlKey: true, shiftKey: true, code: 'KeyF' }), { type: 'find' });
  assert.deepEqual(k('f', { ctrlKey: true, shiftKey: true }), { type: 'find' }, 'without a code');
  assert.deepEqual(k('ㄹ', { ctrlKey: true, shiftKey: true, code: 'KeyF' }), { type: 'find' }, 'a Korean layout gives the key code');
  assert.equal(k('f', { ctrlKey: true }), null, 'Ctrl+F stays with the terminal');
  assert.equal(k('F', { shiftKey: true, code: 'KeyF' }), null);
  assert.equal(k('F', { ctrlKey: true, shiftKey: true, altKey: true, code: 'KeyF' }), null);
  assert.equal(k('F', { ctrlKey: true, shiftKey: true, metaKey: true, code: 'KeyF' }), null);
  assert.equal(shortcut({ type: 'keyup', key: 'F', code: 'KeyF', ctrlKey: true, shiftKey: true }), null);
  // Unchanged: every earlier shortcut.
  assert.deepEqual(k('Enter', { ctrlKey: true, shiftKey: true }), { type: 'new' });
  assert.deepEqual(k('L', { ctrlKey: true, shiftKey: true, code: 'KeyL' }), { type: 'log' });
  assert.deepEqual(k('X', { ctrlKey: true, shiftKey: true, code: 'KeyX' }), { type: 'input' });
  assert.deepEqual(k('{', { ctrlKey: true, shiftKey: true, code: 'BracketLeft' }), { type: 'tab', step: -1 });
  assert.deepEqual(k('}', { ctrlKey: true, shiftKey: true, code: 'BracketRight' }), { type: 'tab', step: 1 });
  assert.deepEqual(k('ArrowDown', { ctrlKey: true, shiftKey: true }), { type: 'focus', dir: 'down' });
  assert.deepEqual(k('ArrowLeft', { ctrlKey: true, shiftKey: true, altKey: true }), { type: 'swap', dir: 'left' });
  assert.deepEqual(k('ArrowUp', { altKey: true, shiftKey: true }), { type: 'resize', dir: 'up' });
  assert.equal(k('C', { ctrlKey: true, shiftKey: true, code: 'KeyC' }), null, 'copy stays with the terminal');
  assert.equal(k('V', { ctrlKey: true, shiftKey: true, code: 'KeyV' }), null, 'paste stays with the terminal');
});

test('api renames by run and opens with an optional name', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, body: init.body === undefined ? undefined : JSON.parse(init.body) });
    return { ok: true, status: 200, json: async () => ({ pane: { id: 3, name: 'x' } }) };
  };
  const api = createApi({ token: 'tok', fetchImpl });
  assert.deepEqual(await api.rename(3, 'run-3', 'Boot console'), { id: 3, name: 'x' });
  await api.rename(3, 'run-3', null);
  await api.open({ kind: 'shell', name: 'fw build', cols: 80, rows: 24 });
  assert.deepEqual(calls, [
    { url: '/api/panes/3', method: 'PATCH', body: { run: 'run-3', name: 'Boot console' } },
    { url: '/api/panes/3', method: 'PATCH', body: { run: 'run-3', name: null } },
    { url: '/api/panes', method: 'POST', body: { kind: 'shell', name: 'fw build', cols: 80, rows: 24 } },
  ]);
  const refused = createApi({ token: 't', fetchImpl: async () => ({ ok: false, status: 409, json: async () => ({ error: 'run changed', reason: 'run_changed' }) }) });
  await assert.rejects(refused.rename(3, 'old', 'n'), e => e.status === 409 && e.message === 'run changed' && e.reason === 'run_changed');
});

test('log store strips escapes across chunk boundaries and keeps line times', () => {
  const log = new LogStore();
  log.append('\x1b[32mgre', 1000);
  log.append('en\x1b[0m\r\n\x1b]0;tit', 1001);
  log.append('le\x07next', 1002);
  assert.equal(log.line(0).s, 'green');
  assert.equal(log.line(0).t, 1000);
  assert.equal(log.line(1).s, 'next');
  log.append('\r\n50%\r100%\x1b[K\r\n', 1003);
  assert.equal(log.line(2).s, '100%', 'carriage-return progress keeps the final state');
  log.append('abc\b\bX\r\n');
  assert.equal(log.line(3).s, 'aXc');
  log.gap('skipped');
  assert.ok(log.line(4).gap);
  assert.deepEqual(log.search('NEXT'), [1]);
  assert.match(log.toText({ timestamps: false }), /^green\nnext\n100%\naXc\n--- skipped ---\n$/);
  assert.equal(log.rawText().includes('\x1b[32m'), true, 'raw stream retained');
});

test('log store evicts whole lines and counts them', () => {
  const log = new LogStore({ maxChars: 4000, maxLines: 3000, maxRaw: 1000 });
  for (let i = 0; i < 5000; i++) log.append(`line ${i}\n`);
  assert.ok(log.lines.length <= 3000);
  assert.ok(log.chars <= 4000);
  assert.equal(log.evictedLines + log.lines.length, 5000);
  assert.equal(log.line(log.length - 1).s, 'line 4999');
  assert.ok(log.rawChars <= 1000);
  assert.match(log.toText(), /earlier lines not retained/);
});

test('mouse and focus report modes are recognised for suppression', () => {
  assert.equal(onlyReportingModes([1004]), true);
  assert.equal(onlyReportingModes([1000, 1006]), true);
  assert.equal(onlyReportingModes([[1002], 1006]), true);
  assert.equal(onlyReportingModes([1049]), false);
  assert.equal(onlyReportingModes([1049, 1004]), false);
  assert.equal(onlyReportingModes([]), false);
});

// ---- terminal size reports (lib/pane.js pushSize), with fake timers ----

async function sizeHarness(t) {
  const { PaneView } = await import('../lib/pane.js');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent = [];
  let fail = null;
  const pane = {
    id: 7, info: { status: 'running' }, sentSize: '', resizeTimer: 0,
    term: { size: { cols: 80, rows: 24 } },
    ws: { api: { resize: (id, cols, rows) => { sent.push(`${id}:${cols}x${rows}`); return fail ? Promise.reject(fail) : Promise.resolve(); } }, authFailed() {} },
  };
  const size = (cols, rows) => { pane.term.size = { cols, rows }; PaneView.prototype.pushSize.call(pane); };
  return { pane, sent, size, tick: ms => t.mock.timers.tick(ms), failNext: error => { fail = error; } };
}

test('size reports: back to the size already sent before the delay ends sends nothing (A → B → A)', async t => {
  const { sent, size, tick } = await sizeHarness(t);
  size(161, 41);
  tick(120);
  assert.deepEqual(sent, ['7:161x41'], 'A is sent');
  size(133, 41); // B waits
  tick(50);
  size(161, 41); // back to A within the delay
  tick(500);
  assert.deepEqual(sent, ['7:161x41'], 'B is dropped and A is not sent again: the backend keeps A');
});

test('size reports: A → B → C within the delay sends only C, once', async t => {
  const { sent, size, tick } = await sizeHarness(t);
  size(161, 41);
  tick(120);
  size(133, 41);
  tick(50);
  size(100, 30);
  tick(500);
  assert.deepEqual(sent, ['7:161x41', '7:100x30']);
});

test('size reports: a failed report is sent again on the next change to that size; invalid sizes and ended panes send nothing', async t => {
  const { pane, sent, size, tick, failNext } = await sizeHarness(t);
  failNext(new Error('offline'));
  size(161, 41);
  tick(120);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(pane.sentSize, '', 'a failed report is forgotten');
  failNext(null);
  size(161, 41);
  tick(120);
  assert.deepEqual(sent, ['7:161x41', '7:161x41']);
  size(1, 41);
  size(161, 0);
  tick(500);
  assert.equal(sent.length, 2, 'no report for a size xterm cannot have');
  pane.info.status = 'exited';
  size(90, 20);
  tick(500);
  assert.equal(sent.length, 2, 'an ended pane gets no report');
});
