import assert from 'node:assert/strict';
import { test } from 'node:test';

import * as R from '../lib/reveal.js';
import { held, pane as record, settle, windowHarness } from './support.mjs';

const pane = (id, run, reveal, extra = {}) => ({ id, run, kind: 'shell', ...(reveal ? { reveal } : {}), ...extra });
const request = (id, run, seq, by = 'bob') => ({ id, run, seq, by });
const empty = { list: [], badges: new Map() };
const keys = state => ({ list: state.list.map(R.noticeKey), badges: [...state.badges.keys()] });

test('the first listing records requests as a baseline and tells none of them', () => {
  const panes = [pane(1, 'a', { seq: 4, by: 'bob' }), pane(2, 'a', { seq: 9, by: 'alice' }), pane(3, 'a')];
  const first = R.planReveals(panes, { seen: new Map(), baseline: true });
  assert.deepEqual(first.requests, []);
  assert.deepEqual([...first.seen.keys()], [1, 2]);
  assert.deepEqual(R.planReveals(panes, { seen: first.seen, baseline: false }).requests, [], 'the same list again: nothing new');
});

test('every request new to this window is told once, oldest first', () => {
  const panes = [pane(1, 'a', { seq: 5, by: 'bob' }), pane(2, 'a', { seq: 7, by: 'alice' }), pane(3, 'a', { seq: 6, by: 'carol' })];
  const { requests, seen } = R.planReveals(panes, { seen: new Map(), baseline: false });
  assert.deepEqual(requests, [request(1, 'a', 5), request(3, 'a', 6, 'carol'), request(2, 'a', 7, 'alice')]);
  assert.deepEqual(R.planReveals(panes, { seen, baseline: false }).requests, [], 'the same seq again is not a new request');
});

test('a newer seq on the same pane, or the same seq under a new run, is a new request', () => {
  let { seen } = R.planReveals([pane(1, 'a', { seq: 3, by: 'bob' })], { seen: new Map(), baseline: true });
  const newer = R.planReveals([pane(1, 'a', { seq: 8, by: 'bob' })], { seen, baseline: false });
  assert.deepEqual(newer.requests, [request(1, 'a', 8)]);
  seen = newer.seen;
  // The server restarted: run b numbers its requests from 1 again.
  assert.deepEqual(R.planReveals([pane(1, 'b', { seq: 8, by: 'bob' })], { seen, baseline: false }).requests, [request(1, 'b', 8)]);
});

test('requests of panes that went away are forgotten; a pane that ended still counts; broken records are skipped', () => {
  const { seen } = R.planReveals([pane(1, 'a', { seq: 3, by: 'bob' }), pane(2, 'a', { seq: 4, by: 'bob' })], { seen: new Map(), baseline: true });
  assert.deepEqual([...R.planReveals([pane(2, 'a', { seq: 4, by: 'bob' })], { seen, baseline: false }).seen.keys()], [2]);
  const ended = R.planReveals([pane(4, 'a', { seq: 11 }, { status: 'exited' })], { seen: new Map(), baseline: false });
  assert.deepEqual(ended.requests, [request(4, 'a', 11, 'agent')], 'an exited pane may hold the failure to look at');
  const bad = [pane(5, 'a', { seq: 'x' }), pane(6, 'a', null), { id: 'x', reveal: { seq: 1 } }];
  assert.deepEqual(R.planReveals(bad, { seen: new Map(), baseline: false }).requests, []);
});

test('one poll: the old run notice goes "pane closed" and the new run request keeps its badge', () => {
  let state = R.pollShows(empty, [request(1, 'a', 3)], new Map([[1, pane(1, 'a')]]), 4);
  assert.deepEqual(keys(state), { list: ['1:a:3'], badges: ['1:a'] });
  // The pane restarted under the same ID and asked again, in the same poll.
  const restarted = new Map([[1, pane(1, 'b')]]);
  state = R.pollShows(state, [request(1, 'b', 5)], restarted, 4);
  assert.deepEqual(keys(state), { list: ['1:a:3', '1:b:5'], badges: ['1:b'] }, 'the new run badge stays; the old one goes');
  assert.deepEqual(state.closed.map(R.noticeKey), ['1:a:3']);
  // The run changed again with no new request: the stale badge goes too.
  state = R.pollShows(state, [], new Map([[1, pane(1, 'c')]]), 4);
  assert.deepEqual(state.badges.size, 0);
  assert.deepEqual(state.closed.map(R.noticeKey), ['1:a:3', '1:b:5']);
  // A closed pane: its badge goes.
  state = R.pollShows(R.pollShows(empty, [request(2, 'a', 6)], new Map([[2, pane(2, 'a')]]), 4), [], new Map(), 4);
  assert.deepEqual(keys(state), { list: ['2:a:6'], badges: [] });
  assert.deepEqual(state.closed.map(R.noticeKey), ['2:a:6']);
});

test('five or more requests in one poll: the oldest seq folds, the newest four stay; folded ones keep their badge', () => {
  const current = new Map([1, 2, 3, 4, 5, 6].map(id => [id, pane(id, 'a')]));
  let state = R.pollShows(empty, [1, 2, 3, 4, 5].map(seq => request(seq, 'a', seq)), current, 4);
  assert.deepEqual(state.list.map(entry => entry.seq), [2, 3, 4, 5], 'newest four, oldest first');
  assert.deepEqual(state.added.map(entry => entry.seq), [2, 3, 4, 5], 'seq 1 never shows');
  assert.deepEqual(state.dropped, [], 'nothing on screen had to go');
  assert.deepEqual([...state.badges.keys()].sort(), ['1:a', '2:a', '3:a', '4:a', '5:a'], 'the folded request keeps its badge');
  // With notices already open, a later poll folds the oldest open ones first.
  state = R.pollShows(state, [request(1, 'a', 6), request(6, 'a', 7)], current, 4);
  assert.deepEqual(state.list.map(entry => entry.seq), [4, 5, 6, 7]);
  assert.deepEqual(state.dropped.map(entry => entry.seq), [2, 3]);
  assert.deepEqual(state.added.map(entry => entry.seq), [6, 7]);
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

// ---- in the window ----

const lab = (id, extra = {}) => record({ id, run: 'run-' + id, createdBy: 'agent', createdByAgent: 'builder', group: 'lab', ...extra });
const ask = (h, id, seq) => h.relist({ id, reveal: { seq, by: 'builder', at: 1 } });
const showNotices = h => h.doc.querySelector('#notices').children.filter(node => node.classList.contains('show'));
const buttonOf = notice => notice.querySelectorAll('button')[0];
const badges = h => [...h.ws.showBadges.keys()].sort();

for (const [name, prepare] of [
  ['idle', () => {}],
  ['typing in a terminal', h => h.pane(3).focusContent()],
  ['in a form field', h => h.doc.querySelector('#target').focus()],
  ['a menu open', h => h.pane(3).titleEl.rightClick()],
  ['the finder open', h => h.ws.openFinder()],
  ['an unused draft tab', h => { h.ws.activate(h.ws.addTab({ key: 'draft', group: 'x', draft: true }).key); }],
]) {
  test(`a show request never moves the window: ${name}`, async t => {
    const h = await windowHarness(t, [record(held), lab(5)]);
    prepare(h);
    const before = { tab: h.ws.activeKey, pane: h.ws.focusedId, focus: h.doc.activeElement, menus: h.menus().length, finder: !!h.ws.finder };
    await ask(h, 5, 1);
    await h.tick(60_000);
    assert.deepEqual({ tab: h.ws.activeKey, pane: h.ws.focusedId, menus: h.menus().length, finder: !!h.ws.finder },
      { tab: before.tab, pane: before.pane, menus: before.menus, finder: before.finder });
    assert.equal(h.doc.activeElement, before.focus, 'the focus stays');
    assert.equal(showNotices(h).length, 1, 'one notice, which stays');
    assert.match(showNotices(h)[0].textContent, /Agent builder asks you to look at #5 .* in tab lab/);
    assert.deepEqual(badges(h), ['5:run-5']);
  });
}

test('only Show moves the window, to that pane run, and answers the badge', async t => {
  const h = await windowHarness(t, [record(held), lab(5)]);
  await ask(h, 5, 1);
  buttonOf(showNotices(h)[0]).click();
  await settle();
  assert.equal(h.ws.focusedId, 5);
  assert.equal(h.ws.tab.group, 'lab');
  assert.deepEqual([showNotices(h).length, badges(h)], [0, []]);
});

test('a request for a pane of the active tab badges too; dismissing keeps the badge until the tab is visited', async t => {
  const h = await windowHarness(t, [record(held), record({ id: 4, run: 'run-4' }), lab(5)]);
  await ask(h, 4, 1);
  await ask(h, 5, 2);
  assert.deepEqual(badges(h), ['4:run-4', '5:run-5']);
  for (const notice of showNotices(h)) notice.querySelector('.dismiss').click();
  assert.equal(showNotices(h).length, 0);
  assert.deepEqual(badges(h), ['4:run-4', '5:run-5']);
  h.ws.activate(h.ws.tabOf(5).key);
  assert.deepEqual(badges(h), ['4:run-4']);
  h.ws.activate('main');
  assert.deepEqual(badges(h), []);
});

test('five requests in one poll: four notices and five badges; a restarted pane closes its notice', async t => {
  const h = await windowHarness(t, [record(held), ...[5, 6, 7, 8, 9].map(id => lab(id))]);
  await h.relist(records => records.map(each => each.id < 5 ? each : { ...each, reveal: { seq: each.id, by: 'builder', at: 1 } }));
  assert.equal(h.ws.activeKey, 'main');
  assert.deepEqual(h.ws.showList.map(entry => entry.id), [6, 7, 8, 9]);
  assert.equal(showNotices(h).length, 4);
  assert.equal(badges(h).length, 5);
  await h.relist({ id: 6, run: 'run-6b', reveal: undefined });
  assert.equal(buttonOf(showNotices(h)[0]).disabled, true);
  assert.deepEqual(badges(h), ['5:run-5', '7:run-7', '8:run-8', '9:run-9']);
});

test('a request already there at the first listing is not told; a new pane asking at once gets one notice', async t => {
  const h = await windowHarness(t, [record(held), lab(5, { reveal: { seq: 3, by: 'builder', at: 1 } })]);
  assert.deepEqual([showNotices(h).length, badges(h)], [0, []]);
  await h.relist(records => [...records, lab(6, { reveal: { seq: 4, by: 'builder', at: 1 } })]);
  assert.equal(h.notes().length, 1, 'no "opened pane" notice beside it');
  assert.match(h.notes()[0], /asks you to look at #6 .*\(just opened\)/);
  assert.equal(h.ws.activeKey, 'main');
});
