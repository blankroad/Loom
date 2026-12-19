// Shared input, forced takes and the lock in the window (lib/share.js and what uses it): which
// marker typed keys carry, what the pane header says, which input events become a notice and
// whether its button still applies, and that late replies never take the screen back. A small
// fake document and fake timers stand in for the browser.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { createApi } from '../lib/api.js';
import * as F from '../lib/find.js';
import { SHORTCUT_HELP } from '../lib/keys.js';
import * as SH from '../lib/share.js';
import * as S from '../lib/sidebar.js';
import { InputQueue } from '../lib/streams.js';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const settle = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };

/** A pane view as the M1 server sends it. */
const pane = (extra = {}) => ({
  id: 3, run: 'run-3', kind: 'shell', title: 'zsh', status: 'running', createdBy: 'human', group: null,
  owner: null, ownerAgent: null, generation: 0, dirty: false, inputRevision: 0,
  shared: false, sharedBy: null, sharedAt: null, shareEpoch: null, controlRevision: 0, guarded: false, reclaimed: false, inputEvents: [],
  ...extra,
});
const AT = new Date(2026, 11, 19, 14, 2).getTime(); // 14:02 local
const event = (seq, type, by, extra = {}) => ({ seq, type, by, at: AT, from: null, dirty: false, cleared: false, dropped: 0, controlRevision: seq, ...extra });
const held = { owner: 'human', generation: 4 };
const byAgent = { owner: 'agent', ownerAgent: 'checker', generation: 5 };
const sharing = { shared: true, sharedBy: 'human', sharedAt: AT, shareEpoch: 4 };

// ---- markers ----

test('typed keys carry the lease when the user holds input, the share epoch while shared, and nothing otherwise', () => {
  assert.deepEqual(SH.inputMark(pane(held)), { run: 'run-3', generation: 4 }, 'S1: G');
  assert.deepEqual(SH.inputMark(pane({ ...sharing, generation: 9 })), { run: 'run-3', generation: 4 }, 'S3: E, not the free lease G');
  assert.deepEqual(SH.inputMark(pane({ ...sharing, ...byAgent })), { run: 'run-3', generation: 4 }, 'S4: E, not the agent\'s G');
  assert.equal(SH.inputMark(pane()), null, 'S0');
  assert.equal(SH.inputMark(pane(byAgent)), null, 'S2');
  for (const status of ['starting', 'exited', 'error']) assert.equal(SH.inputMark(pane({ ...sharing, status })), null, status);
  const old = pane(held);
  for (const field of ['shared', 'sharedBy', 'sharedAt', 'shareEpoch', 'controlRevision', 'guarded', 'reclaimed', 'inputEvents']) delete old[field];
  assert.deepEqual(SH.inputMark(old), { run: 'run-3', generation: 4 }, 'a server before sharing');
  assert.equal(SH.supportsShare(old), false);
  assert.equal(SH.supportsShare(pane()), true);
});

test('a marker stays good when the lease becomes the epoch, and ends with the epoch or the run', () => {
  const mark = SH.inputMark(pane(held));
  assert.equal(SH.markStillValid(mark, pane({ ...sharing, generation: 5 })), true, 'sharing turned on: E is the user\'s G');
  assert.equal(SH.markStillValid(mark, pane({ ...sharing, ...byAgent })), true, 'and the agent joining changes nothing');
  assert.equal(SH.markStillValid(mark, pane({ ...sharing, shareEpoch: 8 })), false, 'off and on again: another epoch');
  assert.equal(SH.markStillValid(mark, pane(byAgent)), false);
  assert.equal(SH.markStillValid(mark, pane({ ...held, run: 'run-9' })), false, 'the same number in another run');
  assert.equal(SH.markStillValid(null, pane()), false);
});

// ---- input queue ----

function fakeTimers() {
  let seq = 0;
  const jobs = new Map();
  return {
    setTimeout(cb) { const id = ++seq; jobs.set(id, cb); return id; },
    clearTimeout(id) { jobs.delete(id); },
    async run() { for (const [id, cb] of [...jobs]) { jobs.delete(id); cb(); } await settle(); },
  };
}

test('queue: a failure in flight drops only what was typed under the same marker; newer input goes out once', async () => {
  const timers = fakeTimers();
  const calls = [];
  const drops = [];
  const rejects = [];
  const queue = new InputQueue({
    send: (data, generation, run) => { calls.push([data, generation, run]); return new Promise((resolve, reject) => rejects.push({ resolve, reject })); },
    onDrop: info => drops.push(info.chars), timers,
  });
  queue.push('old', 1, { run: 'r' });
  await timers.run();
  queue.push('new', 2, { run: 'r' });
  await timers.run();
  assert.equal(calls.length, 1, 'one request in flight');
  rejects[0].reject(Object.assign(new Error('stale'), { status: 409 }));
  await settle();
  assert.deepEqual(calls, [['old', 1, 'r'], ['new', 2, 'r']], 'the newer input is sent, the failed batch is not');
  rejects[1].resolve();
  await settle();
  await timers.run();
  assert.equal(calls.length, 2, 'exactly once');
  assert.deepEqual(drops, [3], 'only the failed batch is reported');
  // The same number in another run is another marker.
  queue.push('a', 2, { run: 'r' });
  await timers.run();
  queue.push('b', 2, { run: 'r2' });
  rejects[2].reject(new Error('offline'));
  await settle();
  assert.deepEqual(calls.at(-1), ['b', 2, 'r2']);
  // Under one marker the input behind a failure is still dropped.
  rejects[3].resolve();
  await settle();
  queue.push('c', 2, { run: 'r2' });
  await timers.run();
  queue.push('d', 2, { run: 'r2' });
  rejects[4].reject(new Error('offline'));
  await settle();
  await timers.run();
  assert.equal(calls.length, 5);
  assert.equal(drops.at(-1), 2);
});

// ---- late replies ----

test('a record older than the one shown is recognised by its control and input revisions', () => {
  const now = pane({ controlRevision: 5, inputRevision: 7 });
  assert.equal(SH.isOlder(now, pane({ controlRevision: 4, inputRevision: 9 })), true);
  assert.equal(SH.isOlder(now, pane({ controlRevision: 5, inputRevision: 6 })), true);
  assert.equal(SH.isOlder(now, pane({ controlRevision: 5, inputRevision: 7 })), false);
  assert.equal(SH.isOlder(now, pane({ controlRevision: 6, inputRevision: 7 })), false);
  assert.equal(SH.isOlder(now, pane({ run: 'run-9', controlRevision: 0 })), false, 'another run counts from 0');
  assert.equal(SH.isOlder(now, { status: 'exited' }), false, 'a partial record');
  assert.equal(SH.isOlder({ run: 'run-3' }, pane()), false, 'a server before sharing');
});

// ---- header ----

test('header: the holder label for S0-S4, the lock, and input taken back', () => {
  const label = extra => SH.headState(pane(extra)).label;
  assert.equal(label(), 'free');
  assert.equal(label(held), 'you');
  assert.equal(label(byAgent), 'checker');
  assert.equal(label({ ...sharing, generation: 5 }), 'you · shared');
  assert.equal(label({ ...sharing, ...byAgent }), 'you + checker');
  assert.equal(label({ ...byAgent, ownerAgent: 'you' }), 'agent you', 'an agent called "you" is not the user');
  assert.equal(label({ ...byAgent, ownerAgent: null }), 'agent', 'the legacy agent');
  const states = { S0: {}, S1: held, S2: byAgent, S3: { ...sharing, generation: 5 }, S4: { ...sharing, ...byAgent } };
  for (const [name, state] of Object.entries(states)) {
    for (const guarded of [false, true]) {
      for (const reclaimed of name === 'S1' ? [false, true] : [false]) {
        const head = SH.headState(pane({ ...state, guarded, reclaimed }));
        const where = `${name} guarded=${guarded} reclaimed=${reclaimed}`;
        assert.equal(head.label, SH.headState(pane(state)).label, where + ': the lock has its own button');
        assert.equal(head.canType, ['S1', 'S3', 'S4'].includes(name), where);
        assert.equal(head.share.pressed, name === 'S3' || name === 'S4', where);
        assert.equal(head.share.disabled, false, where);
        assert.equal(head.lock.pressed, guarded, where);
        assert.equal(head.lock.text, guarded ? 'Locked' : 'Lock', where);
        assert.equal(head.lock.mark, guarded ? '🔒' : '🔓', where);
        assert.equal(/Agents cannot force a take or turn sharing on/.test(head.lock.title) && guarded, guarded, where);
        assert.equal(/took .*back/.test(head.title), reclaimed, where);
        assert.equal(/may mix on the same line/.test(head.title), head.share.pressed, where);
        assert.match(head.title, /Ctrl\+Shift\+X/, where);
      }
    }
  }
});

test('header: both switches wait for a running pane and are absent on read-only panes and older servers', () => {
  for (const status of ['starting', 'exited', 'error']) {
    const head = SH.headState(pane({ status }));
    assert.deepEqual([head.share.disabled, head.lock.disabled], [true, true], status);
  }
  for (const kind of ['can', 'eth', 'doc']) assert.equal(SH.headState(pane({ kind })).switches, false, kind);
  for (const kind of ['shell', 'ssh', 'uart']) assert.equal(SH.headState(pane({ kind })).switches, true, kind);
  assert.equal(SH.headState({ id: 1, kind: 'shell', status: 'running', owner: null }).switches, false);
});

test('history: the latest two changes, who and when, on the input and Share buttons', () => {
  const events = [event(1, 'guard_on', 'human'), event(2, 'share_on', 'checker'), event(3, 'force', 'checker', { at: AT + 180_000 })];
  assert.deepEqual(SH.historyLines(pane({ inputEvents: events })), ['checker turned sharing on at 14:02', 'checker took input at 14:05']);
  assert.deepEqual(SH.historyLines(pane({ inputEvents: [event(1, 'guard_on', 'human'), event(2, 'guard_off', 'human')] })), ['you locked the pane at 14:02', 'you unlocked the pane at 14:02']);
  assert.deepEqual(SH.historyLines(pane({ inputEvents: [event(1, 'share_off', 'human'), event(2, 'invalidated', null)] })),
    ['you turned sharing off at 14:02', 'the connection changed and sharing ended at 14:02']);
  assert.deepEqual(SH.historyLines(pane()), []);
  assert.deepEqual(SH.historyLines({}), []);
  const head = SH.headState(pane({ inputEvents: events }));
  for (const text of [head.title, head.name, head.share.title, head.share.name]) {
    assert.match(text, /checker turned sharing on at 14:02/);
    assert.match(text, /checker took input at 14:05/);
  }
});

// ---- events and notices ----

const plan = (infos, seen = new Map(), baseline = false) => SH.planEvents(infos, { seen, baseline });

test('events: the first listing notifies nothing; each later event notifies once', () => {
  const first = plan([pane({ inputEvents: [event(1, 'share_on', 'checker')] })], new Map(), true);
  assert.deepEqual(first.notices, []);
  const infos = [pane({ inputEvents: [event(1, 'share_on', 'checker'), event(2, 'share_off', 'human'), event(3, 'share_on', 'checker')] })];
  const second = plan(infos, first.seen);
  assert.deepEqual(second.notices.map(n => [n.id, n.run, n.seq, n.type, n.action]), [[3, 'run-3', 3, 'share_on', 'share_off']]);
  assert.deepEqual(plan(infos, second.seen).notices, [], 'the same listing again');
  // A pane or a run this window has not seen since it loaded starts at its first event.
  assert.equal(plan([pane({ id: 8, inputEvents: [event(1, 'share_on', 'checker')] })], second.seen).notices.length, 1, 'a new pane');
  assert.equal(plan([pane({ run: 'run-9', inputEvents: [event(1, 'share_on', 'checker')] })], second.seen).notices.length, 1, 'a new run counts from 1 again');
});

test('events: only agents turning sharing on or forcing, and a lost share, notify', () => {
  const types = SH.planEvents([pane({ inputEvents: [
    event(1, 'share_on', 'human'), event(2, 'share_off', 'human'), event(3, 'guard_on', 'human'), event(4, 'guard_off', 'human'),
    event(5, 'share_on', 'checker'), event(6, 'share_off', 'checker'), event(7, 'force', 'checker'), event(8, 'share_on', 'checker'), event(9, 'invalidated', null),
  ] })], { seen: new Map(), baseline: false }).notices;
  assert.deepEqual(types.map(n => [n.seq, n.type, n.action]), [[5, 'share_on', 'share_off'], [7, 'force', 'take'], [8, 'share_on', 'share_off'], [9, 'invalidated', null]]);
});

test('events: a gap in the numbers is said once, also when nothing that is left would notify', () => {
  const seen = plan([pane({ inputEvents: [event(1, 'share_on', 'checker')] })], new Map(), true).seen;
  const gap = plan([pane({ inputEvents: [event(5, 'force', 'checker'), event(6, 'share_on', 'checker')] })], seen);
  assert.deepEqual(gap.notices.map(n => n.skipped), [true, false]);
  assert.match(SH.noticeText(gap.notices[0]), /earlier changes skipped/);
  assert.doesNotMatch(SH.noticeText(gap.notices[1]), /skipped/);
  const quiet = plan([pane({ inputEvents: [event(5, 'guard_on', 'human')] })], seen);
  assert.equal(quiet.notices.length, 1);
  assert.equal(SH.noticeText(quiet.notices[0]), 'Input changes on #3: earlier changes skipped');
  assert.deepEqual(plan([pane({ inputEvents: [event(5, 'guard_on', 'human')] })], quiet.seen).notices, []);
  assert.deepEqual(plan([pane({ inputEvents: [event(2, 'guard_on', 'human')] })], seen).notices, [], 'no gap, nothing to say');
});

test('notice text: who, which pane, the line-clearing key (never "cleared"), and the dropped bytes', () => {
  const text = (type, extra, status) => SH.noticeText(plan([pane({ status: status ?? 'running', inputEvents: [event(1, type, type === 'invalidated' ? null : 'checker', extra)] })]).notices[0]);
  assert.equal(text('share_on'), 'checker turned on shared input on #3');
  assert.equal(text('force'), 'checker took input on #3');
  assert.equal(text('force', { dirty: true, cleared: true }), 'checker took input on #3: a key to clear your unfinished line was sent — check the line');
  assert.equal(text('force', { dirty: true, cleared: true, dropped: 12 }),
    'checker took input on #3: a key to clear your unfinished line was sent — check the line. 12 bytes of your input not yet sent were dropped');
  assert.equal(text('force', { dropped: 1 }), 'checker took input on #3. 1 byte of your input not yet sent was dropped');
  assert.equal(text('force', { dirty: true }), 'checker took input on #3: your unfinished line may still be there — check the line');
  assert.equal(text('invalidated'), 'Connection reopened: shared input turned off on #3');
  assert.equal(text('invalidated', {}, 'exited'), 'Session ended: shared input turned off on #3', 'an exit is not a reopened connection');
});

test('notice buttons act only while the run and controlRevision of the event are the current ones', () => {
  const state = (notice, info) => SH.noticeState(notice, new Map(info ? [[info.id, info]] : []));
  const [on] = plan([pane({ inputEvents: [event(4, 'share_on', 'checker')] })]).notices;
  const shared = { ...sharing, sharedBy: 'checker', shareEpoch: 6 };
  assert.deepEqual(state(on, pane({ ...shared, controlRevision: 4 })), { active: true, now: null });
  assert.deepEqual(state(on, pane({ ...shared, ...byAgent, controlRevision: 5 })), { active: false, now: 'now shared with checker' });
  assert.deepEqual(state(on, pane({ ...shared, controlRevision: 6 })), { active: false, now: 'now shared' });
  assert.deepEqual(state(on, pane({ controlRevision: 5 })), { active: false, now: 'input is free now' });
  assert.deepEqual(state(on, pane({ run: 'run-9', controlRevision: 4 })), { active: false, now: 'the pane was restarted' });
  assert.deepEqual(state(on, null), { active: false, now: 'the pane was closed' });
  const [force] = plan([pane({ inputEvents: [event(2, 'force', 'checker')] })]).notices;
  assert.equal(state(force, pane({ ...byAgent, controlRevision: 2 })).active, true);
  assert.deepEqual(state(force, pane({ ...held, controlRevision: 3 })), { active: false, now: 'you have input now' });
  assert.deepEqual(state(force, pane({ ...byAgent, ownerAgent: 'other', controlRevision: 4 })), { active: false, now: 'other has input now' });
  assert.deepEqual(state(force, pane({ status: 'exited', controlRevision: 2 })), { active: false, now: 'the pane is exited' });
});

test('an agent sharing a pane the user took back is notified like any other share', () => {
  const before = pane({ ...held, reclaimed: true, controlRevision: 4, inputEvents: [event(1, 'force', 'checker')] });
  const { seen } = plan([before], new Map(), true);
  const after = pane({ ...sharing, sharedBy: 'checker', generation: 5, controlRevision: 5,
    inputEvents: [...before.inputEvents, event(2, 'share_on', 'checker', { from: 'human', controlRevision: 5 })] });
  const { notices } = plan([after], seen);
  assert.deepEqual(notices.map(SH.noticeText), ['checker turned on shared input on #3']);
  assert.equal(SH.noticeState(notices[0], new Map([[3, after]])).active, true);
});

// ---- actions ----

test('the input button and Ctrl+Shift+X: release only what the user holds alone, otherwise take', () => {
  assert.equal(SH.inputAction(pane(held)), 'release');
  for (const state of [{}, byAgent, sharing, { ...sharing, ...byAgent }]) assert.equal(SH.inputAction(pane(state)), 'take');
  const help = SHORTCUT_HELP.find(([keys]) => keys === 'Ctrl+Shift+X')[1];
  assert.match(help, /alone/);
  assert.match(help, /release/);
});

test('a release question ends when the lease it asked about is gone, not when the user locks the pane', () => {
  const asked = pane(held);
  assert.equal(SH.questionHolds(asked, pane({ ...held, guarded: true, controlRevision: 1 })), true);
  assert.equal(SH.questionHolds(asked, pane(byAgent)), false, 'forced');
  assert.equal(SH.questionHolds(asked, pane({ ...sharing, generation: 5 })), false, 'shared');
  assert.equal(SH.questionHolds(asked, pane({ ...held, generation: 6 })), false, 'lost and taken again');
});

test('refusals: draining keeps the server\'s words; the rest are short', () => {
  const draining = 'Input is still draining (12 bytes waiting for the program to read); retry shortly';
  assert.equal(SH.controlError({ status: 409, reason: 'draining', message: draining }), draining);
  for (const reason of ['locked', 'stale_control', 'run_changed', 'not_running']) {
    const text = SH.controlError({ status: 409, reason, message: 'long server text' });
    assert.ok(text && !text.includes('long server text') && text.length < 80, reason);
  }
  assert.equal(SH.controlError({ status: 500, reason: null, message: 'boom' }), 'boom');
});

test('api: share, guard and take name the run; a notice also names the control revision; input names the run', async () => {
  const bodies = [];
  const api = createApi({ token: 't', fetchImpl: async (url, init) => {
    bodies.push([url, JSON.parse(init.body)]);
    return { ok: true, status: 200, json: async () => ({ pane: { id: 3 }, event: {} }) };
  } });
  assert.deepEqual(await api.share(3, true, { run: 'r' }), { id: 3 });
  await api.share(3, false, { run: 'r', controlRevision: 7 });
  await api.guard(3, true, { run: 'r' });
  await api.take(3, { run: 'r', controlRevision: 7 });
  await api.take(3);
  await api.input(3, 'x', 4, 'r');
  await api.release(3, { generation: 4, inputRevision: 2, run: 'r' });
  assert.deepEqual(bodies.map(([, body]) => body), [
    { action: 'share', on: true, run: 'r' }, { action: 'share', on: false, run: 'r', controlRevision: 7 },
    { action: 'guard', on: true, run: 'r' }, { action: 'take', run: 'r', controlRevision: 7 }, { action: 'take' },
    { data: 'x', generation: 4, run: 'r' }, { action: 'release', generation: 4, run: 'r' },
  ]);
  assert.equal(bodies[0][0], '/api/panes/3/control');
});

// ---- lists ----

test('pane list, finder and tab tooltip: shared, shared with whom, locked; filters stay on the lease', () => {
  const infos = [
    pane({ id: 1 }), pane({ id: 2, ...sharing }), pane({ id: 3, ...sharing, ...byAgent }), pane({ id: 4, guarded: true }),
    pane({ id: 5, ...held, guarded: true }), pane({ id: 6, ...byAgent, ownerAgent: 'shared' }), pane({ id: 7, ...sharing, ...byAgent, guarded: true }),
  ];
  const rows = F.rowsFor(infos, []);
  const detail = id => S.rowText(rows.find(row => row.id === id)).detail;
  assert.equal(detail(1), 'running · no tab');
  assert.equal(detail(2), 'running · shared · no tab');
  assert.equal(detail(3), 'running · shared: checker · no tab');
  assert.equal(detail(4), 'running · locked · no tab');
  assert.equal(detail(5), 'running · You · locked · no tab');
  assert.equal(detail(6), 'running · agent shared · no tab', 'an agent called "shared"');
  assert.equal(detail(7), 'running · shared: checker · locked · no tab');
  const text = S.rowText(rows[6]);
  assert.match(text.label, /input shared with checker, locked against agents/);
  assert.match(text.title, /input: shared: checker · locked/);
  assert.match(S.rowText(rows[1]).label, /input shared/);
  assert.deepEqual(rows.map(row => row.inputText), ['free', 'shared', 'shared: checker', 'free · locked', 'you · locked', 'agent shared', 'shared: checker · locked']);
  // The filter values and their labels are the lease's, as before.
  assert.deepEqual(rows.map(row => row.inputKey), ['free', 'free', 'agent:checker', 'free', 'human', 'agent:shared', 'agent:checker']);
  assert.deepEqual(F.filterValues(rows).input.map(option => option.label), ['free', 'you', 'checker', 'shared']);
  assert.deepEqual(F.matchRows(rows, { input: 'agent:checker' }).map(row => row.id), [3, 7]);
  // What a redraw compares changes with both.
  assert.notEqual(JSON.stringify(F.rowsFor([infos[0]], [])), JSON.stringify(F.rowsFor([{ ...infos[0], shared: true }], [])));
  assert.notEqual(JSON.stringify(F.rowsFor([infos[0]], [])), JSON.stringify(F.rowsFor([{ ...infos[0], guarded: true }], [])));
  assert.deepEqual(SH.tabNotes(infos), ['shared input: #2, #3 (checker), #7 (checker)', 'locked: #4, #5, #7']);
  assert.deepEqual(SH.tabNotes([infos[0]]), []);
});

// ---- the pane, on a fake document ----

class FakeElement {
  constructor(doc, tag) {
    Object.assign(this, { ownerDocument: doc, tagName: tag.toUpperCase(), childNodes: [], parentNode: null, dataset: {}, style: {}, attrs: new Map(), listeners: [], text: '' });
    const names = new Set();
    this.classList = { add: name => names.add(name), remove: name => names.delete(name), contains: name => names.has(name), toggle: (name, on) => (on ? names.add(name) : names.delete(name)) };
  }
  get textContent() { return this.text + this.childNodes.map(node => (typeof node === 'string' ? node : node.textContent)).join(''); }
  set textContent(value) { this.childNodes = []; this.text = String(value); }
  append(...nodes) { for (const node of nodes) { node.remove?.(); if (typeof node === 'object') node.parentNode = this; this.childNodes.push(node); } }
  replaceChildren(...nodes) { this.childNodes = []; this.append(...nodes); }
  remove() { if (this.parentNode) this.parentNode.childNodes = this.parentNode.childNodes.filter(node => node !== this); this.parentNode = null; }
  contains(node) { for (let at = node; at; at = at.parentNode) if (at === this) return true; return false; }
  setAttribute(name, value) { this.attrs.set(name, String(value)); }
  getAttribute(name) { return this.attrs.get(name) ?? null; }
  removeAttribute(name) { this.attrs.delete(name); }
  toggleAttribute(name, on) { if (on) this.attrs.set(name, ''); else this.attrs.delete(name); }
  addEventListener(type, listener) { this.listeners.push({ type, listener }); }
  removeEventListener(type, listener) { this.listeners = this.listeners.filter(each => each.listener !== listener); }
  dispatch(type, extra = {}) { for (const each of this.listeners) if (each.type === type) each.listener({ type, target: this, preventDefault() {}, stopPropagation() {}, ...extra }); }
  focus() { this.ownerDocument.activeElement = this; }
  closest() { return null; }
}

class FakeTerminal {
  constructor(options) {
    this.options = { ...options };
    this.cols = 80; this.rows = 24;
    const handle = () => ({ dispose() {} });
    this.parser = { registerOscHandler: handle, registerCsiHandler: handle, registerDcsHandler: handle };
    this.buffer = { active: { viewportY: 0, baseY: 0 } };
  }
  loadAddon() {}
  onData(cb) { this.emit = cb; return { dispose() {} }; }
  onBinary() { return { dispose() {} }; }
  attachCustomKeyEventHandler(fn) { this.keyHandler = fn; }
  open(host) { this.host = host; }
  write(data, done) { done?.(); }
  paste(text) { this.emit(text); }
  getSelection() { return ''; }
  focus() {}
  dispose() {}
}

/**
 * A PaneView on fakes. `type` sends one trusted key; `inputs` are the input requests. `makeWs`
 * replaces the recording workspace, given its api and notify (appHarness).
 */
async function harness(t, info, makeWs = null) {
  const saved = {};
  const found = new Map();
  const doc = { hidden: false, activeElement: null, createElement: tag => new FakeElement(doc, tag), createTextNode: text => text,
    querySelector: selector => { if (!found.has(selector)) found.set(selector, new FakeElement(doc, 'div')); return found.get(selector); },
    createDocumentFragment: () => new FakeElement(doc, '#fragment'), addEventListener() {}, removeEventListener() {} };
  const globals = { document: doc, window: { confirm: () => true }, Terminal: FakeTerminal, ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: () => 1, cancelAnimationFrame: () => {} };
  for (const [name, value] of Object.entries(globals)) { saved[name] = globalThis[name]; globalThis[name] = value; }
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const inputs = [];
  const notices = [];
  const calls = [];
  let ws = {
    api: {
      output: () => new Promise(() => {}),
      input: (id, data, generation, run) => new Promise((resolve, reject) => inputs.push({ data, generation, run, resolve, reject })),
      resize: async () => {},
    },
    notify: (text, level, action) => notices.push({ text, level, action }),
    takeInput: id => calls.push(['take', id]), toggleInput: id => calls.push(['toggle', id]),
    toggleShare: id => calls.push(['share', id]), toggleLock: id => calls.push(['lock', id]),
    focus() {}, refresh() { calls.push(['refresh']); }, authFailed() {}, canReopen: () => true,
  };
  if (makeWs) ws = await makeWs(ws);
  const { PaneView } = await import('../lib/pane.js');
  const view = new PaneView(info, ws);
  t.after(() => { view.dispose(); Object.assign(globalThis, saved); });
  const trusted = (type, data) => {
    globalThis.event = { type, isTrusted: true, target: view.screen };
    try { view.term.term.emit(data); } finally { delete globalThis.event; }
  };
  const host = (type, extra) => view.screen.dispatch(type, { isTrusted: true, ...extra });
  return { view, ws, doc, inputs, notices, calls, host, trusted, type: data => trusted('keydown', data), tick: async (ms = 10) => { t.mock.timers.tick(ms); await settle(); } };
}

/**
 * The real Workspace methods of app.js (list, controls, notices) over one real PaneView. Every
 * request waits: `controls` and `lists` are the pending ones, `relist` answers one listing.
 */
async function appHarness(t, info) {
  const controls = [];
  const lists = [];
  const control = name => (id, ...args) => new Promise((resolve, reject) => controls.push({ name, id, args, resolve, reject }));
  const h = await harness(t, info, async ({ api, notify }) => {
    // Importing app.js boots it: without xterm it only fills the (fake) sign-in panel.
    const Terminal = globalThis.Terminal;
    delete globalThis.Terminal;
    const { Workspace } = await import('../app.js');
    globalThis.Terminal = Terminal;
    const quiet = Object.fromEntries(['renderTabs', 'refreshPeers', 'reactToReveals', 'setOnline', 'refresh', 'goTo', 'focus', 'authFailed'].map(name => [name, () => {}]));
    return Object.assign(Object.create(Workspace.prototype), quiet, {
      api: { ...api, take: control('take'), share: control('share'), guard: control('guard'), release: control('release'),
        list: () => new Promise((resolve, reject) => lists.push({ resolve, reject })) },
      notify, canReopen: () => true, views: new Map(), closed: new Set(), tabs: [], inputSeen: new Map(), inputNotices: new Map(), listed: true, creating: 0, finder: null,
    });
  });
  h.ws.views.set(info.id, h.view);
  h.ws.inputChanged({ baseline: true });
  const relist = async next => { const done = h.ws.list(); lists.at(-1).resolve([next]); await done; };
  return { ...h, controls, lists, relist };
}

test('an agent turning sharing on loses no key: what was typed before, held back and typed after all goes out in order', async t => {
  const { view, inputs, type, tick, notices } = await harness(t, pane(held));
  type('a');
  type('b');
  await tick(); // "ab" in flight under G
  type('c'); // waiting behind it
  view.update(pane({ ...sharing, sharedBy: 'checker', generation: 5, controlRevision: 1 })); // E = G
  type('d');
  inputs[0].resolve();
  await settle();
  await tick();
  inputs[1].resolve();
  view.update(pane({ ...sharing, ...byAgent, controlRevision: 2 }));
  type('e');
  await tick();
  assert.equal(inputs.map(each => each.data).join(''), 'abcde');
  assert.deepEqual(new Set(inputs.map(each => `${each.generation} ${each.run}`)), new Set(['4 run-3']));
  assert.deepEqual(notices, []);
});

test('input held back when the epoch ends is dropped with a notice and never sent', async t => {
  const { view, inputs, type, tick, notices } = await harness(t, pane({ ...sharing, generation: 5 }));
  type('x');
  view.update(pane({ generation: 5, controlRevision: 1 })); // sharing off
  view.update(pane({ ...sharing, shareEpoch: 8, generation: 5, controlRevision: 2 })); // and on again
  await tick();
  assert.deepEqual(inputs, []);
  assert.match(notices[0].text, /1 typed characters not sent/);
  type('y');
  await tick();
  assert.deepEqual(inputs.map(each => [each.data, each.generation]), [['y', 8]]);
});

test('a Korean composition and a paste begun while shared go out under their epoch, and not under a later one', async t => {
  const { view, inputs, host, tick, notices } = await harness(t, pane({ ...sharing, generation: 5 }));
  const compose = (text, between = () => {}) => {
    host('compositionstart');
    between();
    host('compositionend', { data: text });
    view.term.term.emit(text); // xterm commits from a timer, outside the event
  };
  compose('한글', () => view.update(pane({ ...sharing, ...byAgent, controlRevision: 1 })));
  await tick();
  assert.deepEqual(inputs.map(each => [each.data, each.generation, each.run]), [['한글', 4, 'run-3']]);
  compose('늦음', () => view.update(pane({ ...sharing, shareEpoch: 8, controlRevision: 3 })));
  await tick();
  assert.equal(inputs.length, 1, 'the epoch moved during the composition');
  assert.match(notices.at(-1).text, /discarded/);
  let resolve;
  Object.defineProperty(globalThis.navigator, 'clipboard', { value: { readText: () => new Promise(r => { resolve = r; }) }, configurable: true });
  const pasting = view.term.pasteFromClipboard();
  resolve('make');
  await pasting;
  inputs[0].resolve();
  await tick();
  assert.deepEqual([inputs.at(-1).data, inputs.at(-1).generation], ['make', 8], 'a paste within the epoch');
  // The same marker number in another run is not the same marker.
  const late = view.term.pasteFromClipboard();
  view.update(pane({ ...sharing, shareEpoch: 8, run: 'run-9', controlRevision: 1 }));
  resolve('rm');
  await late;
  inputs.at(-1).resolve();
  await tick();
  assert.equal(inputs.length, 2);
});

test('a late list never takes the header back after a control reply', async t => {
  const { view } = await harness(t, pane(held));
  view.update(pane({ ...sharing, generation: 5, controlRevision: 1, inputEvents: [event(1, 'share_on', 'human')] }));
  view.update(pane({ ...held, controlRevision: 0 })); // a list asked before the control
  assert.equal(view.ownerBtn.textContent, '⌨ you · shared');
  assert.equal(view.shareBtn.getAttribute('aria-pressed'), 'true');
  view.update(pane({ ...byAgent, controlRevision: 2 }));
  assert.equal(view.ownerBtn.textContent, '⌨ checker');
});

test('the header buttons: text, pressed state, names with the history; none on a read-only pane', async t => {
  const { view, calls } = await harness(t, pane({ ...sharing, ...byAgent, guarded: true, inputEvents: [event(1, 'share_on', 'checker')] }));
  assert.equal(view.ownerBtn.textContent, '⌨ you + checker');
  assert.equal(view.shareBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(view.lockBtn.getAttribute('aria-pressed'), 'true');
  assert.match(view.lockBtn.textContent, /🔒\s*Locked/);
  assert.match(view.lockBtn.title, /Agents cannot force a take or turn sharing on/);
  assert.match(view.shareBtn.getAttribute('aria-label'), /^Share input.*checker turned sharing on at 14:02/);
  assert.match(view.ownerBtn.getAttribute('aria-label'), /^Pane 3 input: you \+ checker.*checker turned sharing on at 14:02/);
  assert.match(view.node.getAttribute('aria-label'), /input you \+ checker, locked/);
  view.shareBtn.dispatch('click');
  view.lockBtn.dispatch('click');
  assert.deepEqual(calls.filter(([name]) => name !== 'refresh'), [['share', 3], ['lock', 3]]);
  view.update({ status: 'exited', controlRevision: 1 });
  assert.deepEqual([view.shareBtn.disabled, view.lockBtn.disabled], [true, true]);
  view.update(pane({ kind: 'can', controlRevision: 2 }));
  assert.deepEqual([view.shareBtn.hidden, view.lockBtn.hidden], [true, true]);
});

test('a forced take while the release question is open cancels it; a lock does not', async t => {
  const { view } = await harness(t, pane({ ...held, dirty: true }));
  let answer = 'open';
  view.askRelease().then(value => { answer = value; });
  view.update(pane({ ...held, dirty: true, guarded: true, controlRevision: 1 }));
  await settle();
  assert.equal(answer, 'open');
  view.update(pane({ ...byAgent, controlRevision: 2 }));
  await settle();
  assert.equal(answer, null);
  assert.equal(view.releaseAsk, null);
});

test('the "Take input" of a key typed without input takes; it never toggles', async t => {
  const { type, notices, calls } = await harness(t, pane(byAgent));
  type('x');
  assert.match(notices[0].text, /checker has input/);
  notices[0].action.run();
  assert.deepEqual(calls, [['take', 3]]);
});

test('a failed send may have arrived in part; what waited behind it was not sent; newer input still goes out', async t => {
  const { view, inputs, type, tick, notices } = await harness(t, pane({ ...sharing, generation: 5 }));
  type('a');
  type('b');
  await tick(); // "ab" in flight
  type('c'); // waiting behind it
  inputs[0].reject(Object.assign(new Error('The serial connection was lost; the input was not delivered in full'), { status: 409 }));
  await settle();
  await tick();
  assert.equal(inputs.length, 1, 'nothing is sent again');
  assert.equal(notices.length, 1);
  assert.match(notices[0].text, /2 typed characters were sent but not confirmed/);
  assert.match(notices[0].text, /some may have arrived/);
  assert.match(notices[0].text, /1 more not sent/);
  assert.match(notices[0].text, /Nothing is resent automatically/);

  // Dropped before it was sent: nothing of it can have arrived.
  type('d');
  view.update(pane({ ...sharing, shareEpoch: 8, generation: 5, controlRevision: 1 }));
  assert.match(notices[1].text, /1 typed characters not sent/);
  assert.doesNotMatch(notices[1].text, /may have arrived/);

  // A failure reports only its own batch, and keeps what was typed under a newer marker.
  type('e');
  await tick();
  view.update(pane({ ...sharing, shareEpoch: 9, generation: 5, controlRevision: 2 }));
  type('f');
  inputs[1].reject(new Error('offline'));
  await settle();
  await tick();
  assert.match(notices[2].text, /1 typed characters were sent but not confirmed/);
  assert.doesNotMatch(notices[2].text, /more not sent/);
  assert.deepEqual(inputs.slice(1).map(each => [each.data, each.generation]), [['e', 8], ['f', 9]]);
});

// ---- the workspace (app.js), with replies held back ----

test('input notices all stay until dismissed, also past six and once their button no longer applies', async t => {
  const { ws, view, doc } = await appHarness(t, pane());
  const events = [];
  for (let seq = 1; seq <= 9; seq++) {
    events.push(seq === 5 ? event(seq, 'invalidated', 'human') : event(seq, seq % 2 ? 'share_on' : 'force', 'checker'));
    view.update(pane({ ...byAgent, controlRevision: seq, inputEvents: [...events] }));
    ws.inputChanged();
  }
  const box = doc.querySelector('#notices');
  assert.equal(box.childNodes.length, 9, 'its pane is in no visible tab here, and none went away');
  const [first] = ws.inputNotices.values();
  assert.equal(first.notice.seq, 1);
  assert.equal(first.button.disabled, true);
  assert.equal(first.now.hidden, false);
  assert.equal(first.now.textContent, 'checker has input now');
  first.item.childNodes.at(-1).dispatch('click'); // ×
  assert.equal(box.childNodes.length, 8);
  ws.inputChanged();
  assert.equal(box.childNodes.length, 8, 'a dismissed one does not come back');
  // So the box must scroll, and a notice must keep its height in it.
  const css = read('../style.css');
  assert.match(css, /\n\.notices \{[^}]*max-height: [^}]*overflow-y: auto/);
  assert.match(css, /\n\.notice \{[^}]*flex: none/);
});

test('a full notice box follows to the newest, also when older ones grow, unless the user scrolled up', async t => {
  const { ws, view, doc } = await appHarness(t, pane());
  const box = doc.querySelector('#notices');
  // 50 px a notice, 20 more once it says how the pane stands now.
  Object.defineProperty(box, 'scrollHeight', { get: () => box.childNodes.reduce((sum, item) => sum + (item.childNodes[1].hidden ? 50 : 70), 0) });
  box.clientHeight = 100;
  box.scrollTop = 0;
  const events = [];
  const share = () => {
    const seq = events.length + 1;
    events.push(event(seq, 'share_on', 'checker'));
    view.update(pane({ ...byAgent, controlRevision: seq, inputEvents: [...events] }));
    ws.inputChanged();
  };
  for (let i = 0; i < 5; i++) share();
  assert.equal(box.scrollTop, box.scrollHeight);
  view.update(pane({ ...byAgent, controlRevision: 9, inputEvents: [...events] }));
  ws.inputChanged(); // the last one grew too
  assert.equal(box.scrollTop, box.scrollHeight);
  box.scrollTop = 0;
  share();
  assert.equal(box.scrollTop, 0, 'the user is reading older ones');
});

// A restarted server hands out the same pane number with another run, and the same generations.
const restarted = extra => pane({ run: 'run-9', ...held, controlRevision: 1, inputEvents: [event(1, 'force', 'checker')], ...extra });

for (const [what, before, start] of [
  ['Share', held, ws => ws.toggleShare(3)],
  ['Lock', held, ws => ws.toggleLock(3)],
  ['take', byAgent, ws => ws.takeInput(3)],
  ['the automatic take', {}, ws => ws.takeWhenRunning(3)],
]) {
  test(`a late reply to ${what} from an earlier pane run changes nothing in the new one`, async t => {
    const { ws, view, controls, relist, type, tick, inputs, notices } = await appHarness(t, pane(before));
    start(ws);
    await settle();
    assert.equal(controls.length, 1);
    await relist(restarted());
    assert.equal(ws.inputNotices.size, 1);
    type('k'); // waiting under the new run's marker
    controls[0].resolve(pane({ ...sharing, generation: 5, controlRevision: 7 }));
    await settle();
    assert.equal(view.info.run, 'run-9');
    assert.equal(view.ownerBtn.textContent, '⌨ you');
    await tick();
    assert.deepEqual(inputs.map(each => [each.data, each.generation, each.run]), [['k', 4, 'run-9']]);
    assert.deepEqual(notices, []);
    await relist(restarted());
    assert.equal(ws.inputNotices.size, 1, 'and its event is not told again');
  });
}

for (const [what, start] of [['⌨', ws => ws.toggleInput(3)], ['Share off', ws => ws.toggleShare(3)]]) {
  test(`${what} pressed while typed keys are on their way acts on the run it was pressed in`, async t => {
    const { ws, view, controls, relist, type, tick, inputs } = await appHarness(t, pane({ ...sharing, generation: 5 }));
    type('a');
    await tick();
    start(ws);
    await settle();
    assert.equal(controls.length, 0, 'the keys go first');
    await relist(restarted({ ...sharing, generation: 5 }));
    inputs[0].resolve();
    await settle();
    for (const { name, args } of controls) assert.equal(args.at(-1).run, 'run-3', name);
    controls[0]?.reject(Object.assign(new Error('run changed'), { status: 409, reason: 'run_changed' }));
    await settle();
    assert.equal(view.ownerBtn.textContent, '⌨ you · shared');
  });
}

test('a release is not started in a new run, though its lease has the same number', async t => {
  const { ws, view, controls, lists, relist, type, tick, inputs, notices } = await appHarness(t, pane(held));
  type('a');
  await tick();
  ws.toggleInput(3);
  await settle();
  await relist(restarted({ dirty: true }));
  const before = lists.length;
  inputs[0].resolve();
  await settle();
  lists[before]?.resolve([restarted({ dirty: true })]);
  await settle();
  assert.equal(view.releaseAsk ?? null, null, 'no question about the new run');
  assert.deepEqual(controls, []);
  assert.match(notices.at(-1).text, /nothing was released/);
});

test('a snapshot of the earlier run, read for a release, is not put on the new one', async t => {
  const { ws, view, controls, lists, relist, notices } = await appHarness(t, pane({ ...held, dirty: true }));
  ws.toggleInput(3);
  await settle();
  const [capture] = lists;
  await relist(restarted());
  capture.resolve([pane({ ...held, dirty: true })]);
  await settle();
  assert.equal(view.info.run, 'run-9');
  assert.equal(view.releaseAsk ?? null, null);
  assert.deepEqual(controls, []);
  assert.match(notices.at(-1).text, /nothing was released/);
});

// ---- app.js wiring (backs up the browser checks; does not replace them) ----

test('structure: app.js plans events after every list, sends the notice\'s revision, and stops an automatic take on a shared pane', () => {
  const app = read('../app.js');
  assert.match(app, /this\.inputChanged\(\{ baseline: firstList \}\)/);
  assert.match(app, /view\.info\.owner === 'human' \|\| view\.info\.shared\) return;/, 'takeWhenRunning');
  const css = read('../style.css');
  assert.match(css, /\.share, \.lock \{[^}]*flex: none/, 'the switches are never cut');
  assert.match(app, /\(row\.locked \? '🔒 ' : ''\) \+ '⌨ ' \+ row\.inputText/, 'the finder shows the lock where its column cannot cut it');
  assert.match(app, /`input: \$\{row\.inputText\}`/);
  const narrowest = css.split('@container pane (max-width: 200px) {')[1].split('\n}')[0];
  assert.match(narrowest, /\.tag-dirty \{ order: 3; \}/, 'a full row two pushes marks out, never a button');
  assert.match(narrowest, /\.pstatus, \.tag-watch \{ order: 4; \}/);
  assert.match(app, /run: notice\.run, controlRevision: notice\.controlRevision/);
});
