// Signals (`loom signal`) in the window: the notice, the marks on the tab and the row, and the
// system notification while Loom is not in front (lib/alerts.js).

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Alerts } from '../lib/alerts.js';
import * as R from '../lib/reveal.js';
import { emptyStore, pane, settle, windowHarness } from './support.mjs';

const signal = (seq, state, extra = {}) => ({ seq, by: 'alice', at: 1, state, text: '', pane: null, ...extra });
const at = info => ({ id: info.id, run: info.run });
const mine = pane({ id: 3, run: 'r3' });
const other = pane({ id: 5, run: 'r5', name: 'fw-build', group: 'fw', createdBy: 'agent', createdByAgent: 'alice' });
const say = async (h, ...signals) => { h.signals.push(...signals); await h.relist(); };
const tabMark = (h, key) => { const { show } = h.ws.tabByKey(key).parts; return show.hidden ? null : [show.textContent, show.dataset.signal]; };
const word = (h, id) => h.doc.querySelector('#side-tree').querySelectorAll('.side-row').find(node => node.dataset.pane === String(id)).querySelector('.side-show')?.textContent;
const notices = h => h.doc.querySelector('#notices').children;

test('each signal is told once, in order, without those from before the page', () => {
  const list = [signal(1, 'done'), signal(4, 'failed', { text: 'rc 2', pane: { id: 3, run: 'a' } }), signal(5, 'odd'), null];
  assert.deepEqual(R.planSignals(list, { after: 0, baseline: true }), { after: 4, requests: [] });
  const { after, requests } = R.planSignals(list, { after: 1, baseline: false });
  assert.deepEqual([after, requests], [4, [{ id: 3, run: 'a', seq: 4, by: 'alice', state: 'failed', text: 'rc 2' }]]);
  assert.deepEqual(R.planSignals(undefined, { after: 4, baseline: false }), { after: 4, requests: [] });
});

test('the marks of a tab: the most pressing first, and a show request leaves the signal\'s mark', () => {
  assert.deepEqual(R.badgeMarks([]), { text: '', state: null, details: [] });
  assert.deepEqual(R.badgeMarks([{ id: 1 }, { id: 2 }]), { text: '● 2', state: 'show', details: ['2 show requests from agents'] });
  assert.deepEqual(R.badgeMarks([{ id: 1, state: 'done' }, { id: 2 }, { id: 4, state: 'input' }]).text, '! 1 ✓ 1 ● 1');
  const current = new Map([[1, { id: 1, run: 'a' }]]);
  const { badges } = R.pollShows({ list: [], badges: new Map() }, [{ id: 1, run: 'a', seq: 1, by: 'x', state: 'done', text: '' }, { id: 1, run: 'a', seq: 2, by: 'x' }], current, 4);
  assert.deepEqual([...badges.values()], [{ id: 1, run: 'a', state: 'done' }]);
});

test('a signal leaves a notice that stays, a mark on the tab and a word on the row, until the user goes there', async t => {
  const h = await windowHarness(t, [mine, other], { setup: each => each.signals.push(signal(1, 'failed', { pane: at(other) })) });
  assert.equal(tabMark(h, 't1'), null, 'from before this page');
  await say(h, signal(2, 'done', { text: 'BUILD OK', pane: at(other) }));
  assert.match(h.notes().at(-1), /^Agent alice is done: BUILD OK \(#5 fw-build in tab fw\)Show×$/);
  assert.equal(notices(h).at(-1).dataset.signal, 'done');
  assert.deepEqual([tabMark(h, 't1'), word(h, 5), h.ws.activeKey], [['✓ 1', 'done'], 'Done', 'main']);
  await h.tick(60_000);
  assert.equal(notices(h).length, 1, 'it stays');
  // The same agent's next one about that pane takes its place; another agent's does not.
  await say(h, signal(3, 'failed', { text: 'TEST rc1', pane: at(other) }), signal(4, 'input', { by: 'bob' }));
  assert.deepEqual(h.notes(), ['Agent alice failed: TEST rc1 (#5 fw-build in tab fw)Show×', 'Agent bob needs you×'], 'one about no pane has nothing to show');
  assert.deepEqual([tabMark(h, 't1'), word(h, 5)], [['✕ 1', 'failed'], 'Failed']);
  notices(h)[0].querySelectorAll('button')[0].press();
  assert.deepEqual([h.ws.activeKey, tabMark(h, 't1'), word(h, 5), h.notes().length], ['t1', null, undefined, 1]);
});

test('a signal about the pane the user is in says nothing while Loom is in front', async t => {
  const h = await windowHarness(t, [mine, other]);
  h.doc.hasFocus = () => true;
  await say(h, signal(1, 'done', { pane: at(mine) }));
  assert.deepEqual([h.notes(), tabMark(h, 'main')], [[], null]);
  h.doc.hasFocus = () => false;
  await say(h, signal(2, 'done', { pane: at(mine) }));
  assert.deepEqual([h.notes().length, tabMark(h, 'main')], [1, ['✓ 1', 'done']]);
});

test('a pane that closed since: the signal is still told, and leads nowhere', async t => {
  const h = await windowHarness(t, [mine]);
  await say(h, signal(1, 'failed', { text: 'rc 2', pane: { id: 9, run: 'gone' } }));
  assert.deepEqual(h.notes(), ['Agent alice failed: rc 2 (#9)pane closed×']);
});

test('another server starts its signals over', async t => {
  const h = await windowHarness(t, [mine]);
  await say(h, signal(8, 'done'));
  h.signals = [signal(1, 'done', { text: 'before the page saw it' })];
  h.restart('second', [mine]);
  await h.relist();
  await say(h, signal(2, 'done', { text: 'new' }));
  assert.deepEqual(h.notes().filter(text => /signal|done/.test(text)), ['Agent alice is done: new×']);
});

test('going to the pane answers its signal, in the tab on screen too, and its agent\'s next word there ends the old notice', async t => {
  const beside = pane({ id: 4, run: 'r4' });
  const h = await windowHarness(t, [mine, beside]);
  let front = true;
  h.doc.hasFocus = () => front;
  h.ws.focus(3);
  await say(h, signal(1, 'input', { pane: at(beside) }));
  assert.deepEqual([h.notes(), tabMark(h, 'main')], [['Agent alice needs you (#4 zsh)Show×'], ['! 1', 'input']]);
  h.ws.focus(4);
  assert.equal(h.ws.showBadges.size, 0);
  assert.deepEqual([h.notes().length, tabMark(h, 'main')], [1, null], 'the notice stays until dismissed or replaced');
  await say(h, signal(2, 'done', { pane: at(beside) }));
  assert.deepEqual([h.notes(), h.ws.showBadges.size], [[], 0]);
  // Told while Loom is behind another program: marked until the user is back in that pane.
  front = false;
  await say(h, signal(3, 'done', { pane: at(beside) }));
  h.ws.focus(4);
  assert.equal(h.ws.showBadges.size, 1);
  front = true;
  h.ws.visited(h.ws.focusedId);
  assert.equal(h.ws.showBadges.size, 0);
});

test('two sessions without a pane keep a notice each; past four, what needs the user folds last', async t => {
  const h = await windowHarness(t, [mine]);
  await say(h, signal(1, 'input', { by: 'claude-aaaa', text: 'a' }), signal(2, 'done', { by: 'claude-bbbb', text: 'b' }));
  assert.equal(h.notes().length, 2);
  await say(h, ...[3, 4, 5, 6].map(seq => signal(seq, 'done', { by: 'w' + seq })));
  assert.deepEqual(h.ws.showList.map(each => each.seq), [1, 4, 5, 6]);
  // Nothing else to drop: the newcomer when it only is done, otherwise the oldest.
  await say(h, ...[7, 8, 9].map(seq => signal(seq, 'failed', { by: 'w' + seq })), signal(10, 'done', { by: 'w10' }));
  assert.deepEqual(h.ws.showList.map(each => each.seq), [1, 7, 8, 9]);
  await say(h, signal(11, 'input', { by: 'w11' }));
  assert.deepEqual(h.ws.showList.map(each => each.seq), [7, 8, 9, 11]);
  assert.equal(h.notes().length, 4);
});

// ---- system notifications ----

function browser(permission, answer = permission) {
  const shown = [];
  class Notification {
    static permission = permission;
    static requestPermission = async () => (Notification.permission = answer);
    constructor(title, options) { Object.assign(this, { title, ...options }); shown.push(this); }
    close() { this.closed = true; }
  }
  return { Notification, shown, focused: 0, focus() { this.focused++; } };
}

test('in a browser alerts are off until the user turns them on and allows them; the choice is kept', async () => {
  const store = emptyStore();
  const win = browser('default', 'granted');
  const alerts = new Alerts(win, store);
  assert.equal(alerts.on, false);
  alerts.send({ title: 'Loom', body: 'x' });
  assert.equal(await alerts.toggle(), 'on');
  let went = 0;
  alerts.send({ title: 'Loom', body: 'Agent alice is done', tag: 'a', onClick: () => went++ });
  assert.deepEqual(win.shown.map(each => [each.body, each.tag]), [['Agent alice is done', 'a']]);
  win.shown[0].onclick();
  assert.deepEqual([win.focused, went, win.shown[0].closed], [1, 1, true]);
  assert.equal(new Alerts(win, store).on, true);
  assert.equal(await alerts.toggle(), 'off');
  assert.equal(new Alerts(win, store).on, false);
  const refused = new Alerts(browser('default', 'denied'), emptyStore());
  assert.deepEqual([await refused.toggle(), refused.on], ['denied', false]);
  assert.equal(new Alerts({}, null).mode, null, 'no notifications here');
});

test('turned off in one window, they are off in every open one', async () => {
  const store = emptyStore();
  const heard = [];
  const other = { ...browser('granted'), addEventListener: (type, listener) => heard.push([type, listener]) };
  const first = new Alerts(browser('granted'), store);
  let changed = 0;
  const second = new Alerts(other, store, () => changed++);
  const tell = key => { for (const [type, listener] of heard) if (type === 'storage') listener({ key }); };
  await first.toggle(); tell('loom.alerts');
  assert.deepEqual([second.on, changed], [true, 1]);
  await first.toggle(); tell('loom.alerts');
  second.send({ title: 'Loom', body: 'x' });
  assert.deepEqual([second.on, changed, other.shown.length], [false, 2, 0]);
  tell('something.else');
  assert.equal(changed, 2);
});

test('in the desktop app they are on, and the page only tells the app the choice', async () => {
  const told = [];
  const win = { ...browser('granted'), loomDesktop: true, ipc: { postMessage: text => told.push(JSON.parse(text)) } };
  const store = emptyStore();
  const alerts = new Alerts(win, store);
  alerts.send({ title: 'Loom', body: 'x' });
  assert.deepEqual([alerts.on, win.shown.length], [true, 0]);
  assert.equal(await alerts.toggle(), 'off');
  assert.equal(new Alerts(win, store).on, false);
  assert.deepEqual(told, [true, false, false].map(on => ({ type: 'alerts', on })));
});

test('the window alerts for a signal only while it is not in front, and the button says whether it does', async t => {
  const fake = browser('default', 'granted');
  const h = await windowHarness(t, [mine, other], { setup: each => { each.win.Notification = fake.Notification; } });
  const button = h.doc.querySelector('#alerts');
  assert.deepEqual([button.hidden, button.getAttribute('aria-pressed')], [false, 'false']);
  button.press();
  await settle();
  assert.equal(button.getAttribute('aria-pressed'), 'true');
  h.doc.hasFocus = () => true;
  await say(h, signal(1, 'done', { pane: at(other) }));
  assert.equal(fake.shown.length, 0);
  h.doc.hasFocus = () => false;
  await say(h, signal(2, 'failed', { text: 'rc 2', pane: at(other) }));
  assert.deepEqual(fake.shown.map(each => each.body), ['Agent alice failed: rc 2 (#5 fw-build in tab fw)']);
  h.win.focus = () => {};
  fake.shown[0].onclick();
  assert.equal(h.ws.activeKey, 't1');
});
