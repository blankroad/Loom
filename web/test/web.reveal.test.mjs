import assert from 'node:assert/strict';
import { test } from 'node:test';

import * as R from '../lib/reveal.js';

const NOW = 100_000;
// Every condition for an automatic switch holds.
const calm = {
  baseline: false, isNew: true, paneLive: true, latest: true, humanHolds: false, typing: false,
  overlay: false, composing: false, draftTab: false, now: NOW, lastInputAt: NOW - 3000, lastSwitchAt: NOW - 5000,
};

test('all seven conditions true: switch', () => {
  assert.equal(R.decideReveal(calm), 'switch');
  assert.equal(R.decideReveal({ ...calm, lastInputAt: 0, lastSwitchAt: 0 }), 'switch');
});

test('each condition false on its own: notify, or ignore on the first listing', () => {
  // 1. Seen first now: the first listing is a baseline only, and an old request is not replayed.
  assert.equal(R.decideReveal({ ...calm, baseline: true }), 'ignore');
  assert.equal(R.decideReveal({ ...calm, isNew: false }), 'ignore');
  assert.equal(R.decideReveal({ ...calm, latest: false }), 'notify', 'not the newest in this poll');
  // 2. The user holds input somewhere.
  assert.equal(R.decideReveal({ ...calm, humanHolds: true }), 'notify');
  // 3. A form field has focus.
  assert.equal(R.decideReveal({ ...calm, typing: true }), 'notify');
  // 4. A palette, dialog, menu or name editor is open, or an IME composition runs.
  assert.equal(R.decideReveal({ ...calm, overlay: true }), 'notify');
  assert.equal(R.decideReveal({ ...calm, composing: true }), 'notify');
  // 5. The active tab is an unused draft tab, which leaving would remove.
  assert.equal(R.decideReveal({ ...calm, draftTab: true }), 'notify');
  // 6. The user pressed a key or the pointer less than 3 s ago.
  assert.equal(R.decideReveal({ ...calm, lastInputAt: NOW - 2999 }), 'notify');
  // 7. This window switched on its own less than 5 s ago.
  assert.equal(R.decideReveal({ ...calm, lastSwitchAt: NOW - 4999 }), 'notify');
});

test('a request for a pane this window no longer lists is ignored', () => {
  assert.equal(R.decideReveal({ ...calm, paneLive: false }), 'ignore');
  assert.equal(R.decideReveal({ ...calm, paneLive: false, humanHolds: true }), 'ignore');
});

test('form fields count as typing; the xterm helper textarea does not', () => {
  const node = (tagName, { classes = [], editable = false } = {}) => ({
    tagName, isContentEditable: editable, classList: { contains: name => classes.includes(name) },
  });
  assert.equal(R.isTypingTarget(node('INPUT')), true);
  assert.equal(R.isTypingTarget(node('TEXTAREA')), true);
  assert.equal(R.isTypingTarget(node('SELECT')), true);
  assert.equal(R.isTypingTarget(node('DIV', { editable: true })), true);
  assert.equal(R.isTypingTarget(node('TEXTAREA', { classes: ['xterm-helper-textarea'] })), false);
  assert.equal(R.isTypingTarget(node('BUTTON')), false);
  assert.equal(R.isTypingTarget(node('BODY')), false);
  assert.equal(R.isTypingTarget(null), false);
});

const pane = (id, run, reveal, extra = {}) => ({ id, run, kind: 'shell', ...(reveal ? { reveal } : {}), ...extra });
const context = { humanHolds: false, typing: false, overlay: false, composing: false, draftTab: false, now: NOW, lastInputAt: 0, lastSwitchAt: 0 };

test('the first listing records requests as a baseline and reacts to none of them', () => {
  const panes = [pane(1, 'a', { seq: 4, by: 'bob' }), pane(2, 'a', { seq: 9, by: 'alice' }), pane(3, 'a')];
  const first = R.planReveals(panes, { ...context, seen: new Map(), baseline: true });
  assert.deepEqual(first.actions, []);
  assert.deepEqual([...first.seen.keys()], [1, 2]);
  const again = R.planReveals(panes, { ...context, seen: first.seen, baseline: false });
  assert.deepEqual(again.actions, [], 'the same list again: nothing new');
});

test('several new requests in one poll: only the newest may switch, the rest notify', () => {
  const panes = [pane(1, 'a', { seq: 5, by: 'bob' }), pane(2, 'a', { seq: 7, by: 'alice' }), pane(3, 'a', { seq: 6, by: 'carol' })];
  const { actions, seen } = R.planReveals(panes, { ...context, seen: new Map(), baseline: false });
  assert.deepEqual(actions.map(a => [a.id, a.seq, a.by, a.action]), [[2, 7, 'alice', 'switch'], [3, 6, 'carol', 'notify'], [1, 5, 'bob', 'notify']]);
  assert.equal(actions[0].run, 'a');
  // While the user is busy even the newest only notifies.
  const busy = R.planReveals(panes, { ...context, seen: new Map(), baseline: false, humanHolds: true });
  assert.deepEqual(busy.actions.map(a => a.action), ['notify', 'notify', 'notify']);
  // The same seq again is not a new request.
  assert.deepEqual(R.planReveals(panes, { ...context, seen, baseline: false }).actions, []);
});

test('a newer seq on the same pane, or the same seq under a new run, is a new request', () => {
  let seen = R.planReveals([pane(1, 'a', { seq: 3, by: 'bob' })], { ...context, seen: new Map(), baseline: true }).seen;
  const newer = R.planReveals([pane(1, 'a', { seq: 8, by: 'bob' })], { ...context, seen, baseline: false });
  assert.deepEqual(newer.actions.map(a => [a.id, a.seq, a.action]), [[1, 8, 'switch']]);
  seen = newer.seen;
  // The server restarted: run b numbers its requests from 1 again.
  const restarted = R.planReveals([pane(1, 'b', { seq: 8, by: 'bob' })], { ...context, seen, baseline: false });
  assert.deepEqual(restarted.actions.map(a => [a.id, a.run, a.action]), [[1, 'b', 'switch']]);
});

test('requests of panes that went away are forgotten; a pane that ended still counts', () => {
  const seen = R.planReveals([pane(1, 'a', { seq: 3, by: 'bob' }), pane(2, 'a', { seq: 4, by: 'bob' })], { ...context, seen: new Map(), baseline: true }).seen;
  const later = R.planReveals([pane(2, 'a', { seq: 4, by: 'bob' })], { ...context, seen, baseline: false });
  assert.deepEqual([...later.seen.keys()], [2]);
  const ended = R.planReveals([pane(4, 'a', { seq: 11, by: 'bob' }, { status: 'exited' })], { ...context, seen: new Map(), baseline: false });
  assert.deepEqual(ended.actions.map(a => [a.id, a.action]), [[4, 'switch']], 'an exited pane may hold the failure to look at');
  const bad = R.planReveals([pane(5, 'a', { seq: 'x' }), pane(6, 'a', null), { id: 'x', reveal: { seq: 1 } }], { ...context, seen: new Map(), baseline: false });
  assert.deepEqual(bad.actions, [], 'malformed records are skipped');
});

const request = (id, run, seq, by = 'bob') => ({ id, run, seq, by });
const shown = (id, run, seq) => ({ ...request(id, run, seq), action: 'notify' });
const empty = { list: [], badges: new Map() };
const keys = state => ({ list: state.list.map(R.noticeKey), badges: [...state.badges.keys()] });

test('a request that only notifies badges its pane run, wherever its tab is; a switch badges none', () => {
  const current = new Map([[1, pane(1, 'a')], [2, pane(2, 'a')]]);
  const state = R.pollShows(empty, [{ ...request(1, 'a', 4), action: 'switch' }, shown(2, 'a', 3)], current, 4);
  assert.deepEqual(keys(state), { list: ['2:a:3'], badges: ['2:a'] }, 'the active tab is no exception: a badge is per pane run');
  assert.deepEqual(state.added.map(R.noticeKey), ['2:a:3']);
});

test('one poll: the old run notice goes "pane closed" and the new run request keeps its badge', () => {
  let state = R.pollShows(empty, [shown(1, 'a', 3)], new Map([[1, pane(1, 'a')]]), 4);
  assert.deepEqual(keys(state), { list: ['1:a:3'], badges: ['1:a'] });
  // The pane restarted under the same ID and asked again, in the same poll.
  const restarted = new Map([[1, pane(1, 'b')]]);
  state = R.pollShows(state, [shown(1, 'b', 5)], restarted, 4);
  assert.deepEqual(keys(state), { list: ['1:a:3', '1:b:5'], badges: ['1:b'] }, 'the new run badge stays; the old one goes');
  assert.deepEqual(state.closed.map(R.noticeKey), ['1:a:3']);
  // The run changed again with no new request: the stale badge goes too.
  state = R.pollShows(state, [], new Map([[1, pane(1, 'c')]]), 4);
  assert.deepEqual(state.badges.size, 0);
  assert.deepEqual(state.closed.map(R.noticeKey), ['1:a:3', '1:b:5']);
  // A closed pane: its badge goes.
  state = R.pollShows(R.pollShows(empty, [shown(2, 'a', 6)], new Map([[2, pane(2, 'a')]]), 4), [], new Map(), 4);
  assert.deepEqual(keys(state), { list: ['2:a:6'], badges: [] });
  assert.deepEqual(state.closed.map(R.noticeKey), ['2:a:6']);
});

test('five or more notify in one poll: the oldest seq folds, the newest four stay; folded ones keep their badge', () => {
  const current = new Map([1, 2, 3, 4, 5, 6].map(id => [id, pane(id, 'a')]));
  // planReveals hands them newest first.
  const actions = [5, 4, 3, 2, 1].map(seq => shown(seq, 'a', seq));
  let state = R.pollShows(empty, actions, current, 4);
  assert.deepEqual(state.list.map(entry => entry.seq), [2, 3, 4, 5], 'newest four, oldest first');
  assert.deepEqual(state.added.map(entry => entry.seq), [2, 3, 4, 5], 'seq 1 never shows');
  assert.deepEqual(state.dropped, [], 'nothing on screen had to go');
  assert.deepEqual([...state.badges.keys()].sort(), ['1:a', '2:a', '3:a', '4:a', '5:a'], 'the folded request keeps its badge');
  // With notices already open, a later poll folds the oldest open ones first.
  state = R.pollShows(state, [shown(6, 'a', 7), shown(1, 'a', 6)], current, 4);
  assert.deepEqual(state.list.map(entry => entry.seq), [4, 5, 6, 7]);
  assert.deepEqual(state.dropped.map(entry => entry.seq), [2, 3]);
  assert.deepEqual(state.added.map(entry => entry.seq), [6, 7]);
  // The newest of a poll is still the only switch candidate.
  const planned = R.planReveals([1, 2, 3, 4, 5].map(id => pane(id, 'a', { seq: id, by: 'bob' })), { ...context, seen: new Map(), baseline: false });
  assert.deepEqual(planned.actions.map(a => [a.seq, a.action]), [[5, 'switch'], [4, 'notify'], [3, 'notify'], [2, 'notify'], [1, 'notify']]);
});

test('show notices: each request id/run/seq keeps its own notice; a repeat adds none; the oldest go past the limit', () => {
  let { list, dropped } = R.addShowNotice([], request(1, 'a', 3), 4);
  ({ list, dropped } = R.addShowNotice(list, request(1, 'a', 5), 4));
  assert.deepEqual(list.map(R.noticeKey), ['1:a:3', '1:a:5'], 'a newer request on the same pane keeps the first');
  assert.deepEqual(dropped, []);
  ({ list, dropped } = R.addShowNotice(list, request(1, 'a', 5), 4));
  assert.deepEqual(list.map(R.noticeKey), ['1:a:3', '1:a:5'], 'the same request again: nothing new');
  ({ list } = R.addShowNotice(list, request(1, 'b', 5), 4));
  assert.deepEqual(list.map(R.noticeKey), ['1:a:3', '1:a:5', '1:b:5'], 'a new run under the same ID does not cover the old one');
  ({ list, dropped } = R.addShowNotice(list, request(2, 'a', 6), 4));
  assert.deepEqual(dropped, []);
  ({ list, dropped } = R.addShowNotice(list, request(3, 'a', 7), 4));
  assert.deepEqual(dropped.map(R.noticeKey), ['1:a:3'], 'past the limit the oldest goes');
  assert.deepEqual(list.map(R.noticeKey), ['1:a:5', '1:b:5', '2:a:6', '3:a:7']);
  // After a poll: notices of a closed pane or of an earlier run cannot move anywhere.
  const current = new Map([[1, { id: 1, run: 'b' }], [3, { id: 3, run: 'a' }]]);
  assert.deepEqual(R.closedNotices(list, current).map(R.noticeKey), ['1:a:5', '2:a:6']);
  assert.deepEqual(R.removeNotice(list, '2:a:6').map(R.noticeKey), ['1:a:5', '1:b:5', '3:a:7'], 'dismiss or Show acts on that notice only');
});

test('a Show button acts only on the same pane run', () => {
  const current = new Map([[1, pane(1, 'a')], [2, pane(2, 'b')]]);
  assert.equal(R.showState(current, { id: 1, run: 'a' }), 'ok');
  assert.equal(R.showState(current, { id: 1, run: 'z' }), 'closed', 'restarted under the same ID');
  assert.equal(R.showState(current, { id: 3, run: 'a' }), 'closed');
});
