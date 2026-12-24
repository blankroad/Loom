// Tabs the server keeps, in the window: late and early replies, what each window keeps of its own,
// where the keyboard goes when someone else moves panes, and the user's own three ways to move a
// pane or delete a tab. A real Workspace on a fake page and a plain fake server (support.mjs).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import * as L from '../lib/layout.js';
import * as M from '../lib/menus.js';
import { emptyStore, held, pane, refusal, settle, windowHarness } from './support.mjs';

const VIEW = 'loom.view.v3';
const mine = (id, extra = {}) => pane({ id, run: 'run-' + id, ...held, ...extra });
const agentPane = (id, extra = {}) => pane({ id, run: 'run-' + id, createdBy: 'agent', createdByAgent: 'builder', group: 'lab', ...extra });
const tabsOf = h => h.ws.tabs.map(tab => [tab.key, L.ids(tab.tree).sort((a, b) => a - b)]);
const serverTabs = h => h.tabs.layout.tabs.map(tab => [tab.id, [...tab.panes].sort((a, b) => a - b)]);
const same = h => assert.deepEqual(tabsOf(h), serverTabs(h), 'the window shows the server\'s tabs');
const button = (h, key) => h.ws.tabByKey(key).button;
const field = (h, id) => h.term(id).textarea;
const choose = (h, id, parent) => { if (parent) h.item(parent).press(); const node = h.item(id); assert.ok(node, `no item ${id}`); node.press(); };
/** A change by someone else, then the window's next listing. */
const remote = async (h, change) => { change(h.tabs); await h.relist(); };
const wrote = h => [h.moves.length, h.removed.length, h.opens.length, h.closes.length, h.controls.length];

/** Keys typed now reach no pane and go nowhere. */
async function noPaneHears(h, what) {
  const before = h.inputs.length;
  const { activeKey } = h.ws;
  assert.equal(h.doc.activeElement, h.ws.tab.page, what + ': the page of the active tab has the keyboard');
  assert.deepEqual([h.doc.activeElement.tabIndex, h.doc.activeElement.getAttribute('role')], [-1, 'tabpanel']);
  for (const key of ['Enter', ' ', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'x']) h.key(key);
  await h.tick();
  assert.equal(h.inputs.length, before, what + ': no key reaches a pane');
  assert.deepEqual([h.ws.activeKey, h.doc.activeElement], [activeKey, h.ws.tab.page], what + ': nor moves the window');
}

async function hears(h, id, what) {
  const before = h.inputs.length;
  h.key('k');
  await h.tick();
  assert.deepEqual(h.inputs.slice(before).map(each => [each.id, each.data, each.run]), [[id, 'k', 'run-' + id]], what);
  h.inputs.at(-1).resolve();
  await settle();
}

// ---- listings and replies out of order (AC8) ----

test('a listing read before a move and answered after it changes nothing, and is asked for again', async t => {
  const h = await windowHarness(t, [mine(3), mine(4), agentPane(5)]);
  const { snapshot } = h.ws.api;
  const waiting = [];
  h.ws.api.snapshot = () => { const now = structuredClone(h.snapshot()); return new Promise(resolve => waiting.push(() => resolve(now))); };
  h.ws.refresh();
  const view = h.pane(4);
  let disposed = 0;
  view.dispose = ((dispose) => () => { disposed += 1; dispose.call(view); })(view.dispose);
  await h.ws.moveToTab(4, 't1');
  const opening = h.ws.openPane({ kind: 'shell' });
  await settle();
  same(h);
  const ids = [...h.ws.views.keys()];
  waiting.shift()();
  await settle();
  same(h);
  assert.deepEqual([...h.ws.views.keys()], ids, 'a pane opened since is not dropped');
  assert.equal(h.pane(4), view);
  assert.equal(disposed, 0);
  assert.equal(waiting.length, 1, 'asked again at once');
  h.ws.api.snapshot = snapshot;
  waiting.shift()();
  await opening;
});

test('the same revision still brings the panes\' state and who has input, and tells nothing', async t => {
  const h = await windowHarness(t, [pane(), agentPane(5)]);
  const { revision } = h.ws.layout;
  const notes = h.notes().length;
  await h.relist({ id: 5, owner: 'agent', ownerAgent: 'builder', generation: 2 });
  assert.equal(h.ws.layout.revision, revision);
  assert.equal(h.pane(5).info.ownerAgent, 'builder');
  assert.match(button(h, 't1').textContent, /⌨ builder/);
  assert.equal(h.notes().length, notes);
});

test('Split ↓: a listing with this pane and another window\'s comes first; only this one goes below its base', async t => {
  for (const away of [false, true]) {
    await t.test(away ? 'its base has left' : 'its base is there', async t => {
      const h = await windowHarness(t, [mine(3), mine(4), agentPane(5)]);
      const { open } = h.ws.api;
      let answer;
      h.ws.api.open = async spec => { const reply = await open(spec); await new Promise(resolve => { answer = resolve; }); return reply; };
      h.ws.focus(3, { content: true });
      const opening = h.ws.openPane({ kind: 'shell' }, { dir: 'down' });
      await settle();
      h.records.push(mine(60));
      if (away) h.tabs.move(3, { tab: 't1' });
      await h.relist();
      assert.ok(h.pane(60) && h.pane(91), 'another window\'s pane is not left out');
      const views = [h.pane(60), h.pane(91)];
      answer();
      await opening;
      await settle();
      assert.deepEqual([h.pane(60), h.pane(91)], views, 'one view each');
      same(h);
      assert.deepEqual(h.opens[0].placement, { instance: 'loom-1', tab: 'main' });
      const below = JSON.stringify({ dir: 'down', ratio: 0.5, a: { pane: 3 }, b: { pane: 91 } });
      assert.equal(JSON.stringify(h.ws.tabByKey('main').tree).includes(below), !away);
      assert.equal(h.ws.focusedId, 91);
    });
  }
});

test('a pane moved again before its own reply stays where it is now', async t => {
  const h = await windowHarness(t, [mine(3), agentPane(5)]);
  const { open } = h.ws.api;
  h.ws.api.open = async spec => { const reply = await open(spec); h.tabs.move(91, { tab: 't1' }, 'builder'); await h.relist(); return reply; };
  await h.ws.openPane({ kind: 'shell' });
  same(h);
  assert.equal(h.ws.tabOf(91).key, 't1');
  assert.equal(h.ws.activeKey, 'main');
});

test('a pane opens nowhere when its tab is gone, and in a group tab joins the group', async t => {
  const h = await windowHarness(t, [mine(3), agentPane(5)]);
  h.ws.activate('t1');
  await h.ws.openPane({ kind: 'shell' });
  assert.deepEqual([h.opens[0].group, h.opens[0].placement.tab, h.ws.tabOf(91).key], ['lab', 't1', 't1']);
  h.tabs.remove('t1');
  const views = h.ws.views.size;
  assert.equal(await h.ws.openPane({ kind: 'shell' }), null);
  await settle();
  assert.ok(h.notes().some(note => /Could not open shell: tab lab is gone/.test(note)));
  assert.equal(h.ws.views.size, views);
  same(h);
});

test('Reopen keeps the old pane when someone moved it meanwhile, and says which two there are', async t => {
  const h = await windowHarness(t, [mine(3), pane({ id: 4, run: 'run-4', status: 'exited' }), agentPane(5)]);
  const { open } = h.ws.api;
  h.ws.api.open = async spec => { const reply = await open(spec); h.tabs.move(4, { tab: 't1' }, 'builder'); return reply; };
  await h.ws.reopen(4);
  await settle();
  assert.deepEqual(h.expected, [{ instance: 'loom-1', run: 'run-4', tab: 'main' }]);
  assert.ok(h.pane(4) && h.pane(91));
  assert.ok(h.notes().some(note => /Opened pane #91; pane #4 was kept/.test(note)));
  same(h);
});

// ---- a server that started again, and one without tabs (K6, K7) ----

test('another run of the server: nothing of the earlier one is left and nothing typed reaches its panes', async t => {
  const h = await windowHarness(t, [mine(3), mine(4), agentPane(5)]);
  h.ws.activate('t1');
  await h.ws.close(4, { confirmRunning: false });
  h.ws.focus(3, { content: true });
  const old = h.pane(3);
  h.restart('loom-2', [mine(3, { run: 'other' }), mine(4, { run: 'other-4' })]);
  await h.relist({ id: 3 });
  same(h);
  assert.notEqual(h.pane(3), old);
  assert.ok(old.disposed);
  assert.ok(h.pane(4), 'closed in the earlier run only');
  assert.deepEqual([h.ws.layout.instance, h.ws.activeKey], ['loom-2', 'main']);
  await noPaneHears(h, 'after a restart');
  assert.equal(h.doc.querySelector('#layout').querySelectorAll('.page').length, h.ws.tabs.length, 'no page is left over');
  assert.equal(h.opens.length, 0);
  await h.ws.moveToTab(3, 'new');
  same(h);
});

test('a write that meets another run of the server is refused, said once and not sent again', async t => {
  const h = await windowHarness(t, [mine(3), mine(4)]);
  h.restart('loom-2', [mine(3)]);
  assert.equal(await h.ws.moveToTab(3, 'new'), false);
  await settle();
  assert.equal(h.moves.length, 1);
  assert.ok(h.notes().some(note => /Pane #3 was not moved: Loom was restarted/.test(note)));
  same(h);
});

test('a server without tabs: one message, no pane, nothing sent', async t => {
  const h = await windowHarness(t, [], { setup: h => { h.old = true; } });
  assert.equal(h.doc.querySelector('#auth').hidden, false);
  assert.equal(h.doc.querySelector('#auth-message').textContent, 'This Loom server is older than this page; restart Loom.');
  await h.ws.openPane({ kind: 'shell' });
  h.key('Enter');
  await h.tick(5000);
  assert.deepEqual([h.ws.views.size, ...wrote(h)], [0, 0, 0, 0, 0, 0]);
  assert.equal(h.doc.querySelector('#layout').querySelectorAll('.pane').length, 0);
});

// ---- each window's own view (AC9, K4) ----

test('splits, active tab and focus are each window\'s own; a new window starts from the last one\'s', async t => {
  const local = emptyStore(new Map([['loom.layout.v1', '{"tree":{"pane":4}}'], ['loom.layout.v2', '{"tabs":[{"group":"lab","tree":{"pane":3}}],"active":"g:1:lab"}']]));
  const first = emptyStore();
  const second = emptyStore();
  const infos = [mine(3), mine(4), agentPane(5)];
  const open = (t, session, extra = {}) => windowHarness(t, infos, { session, local, ...extra });
  const ratio = h => h.ws.tabByKey('main').tree.ratio;
  await t.test('the first window', async t => {
    const h = await open(t, first);
    assert.deepEqual([h.ws.activeKey, ratio(h)], ['main', 0.5], 'earlier versions\' layouts are not read');
    same(h);
    h.ws.tab.tree = L.setRatio(h.ws.tab.tree, '', 0.3);
    h.ws.focus(4);
    h.ws.activate('t1');
  });
  await t.test('a new window', async t => {
    const h = await open(t, second);
    assert.deepEqual([h.ws.activeKey, ratio(h), h.ws.tabByKey('main').focused], ['t1', 0.3, 4]);
    h.ws.activate('main');
    h.ws.tab.tree = L.setRatio(h.ws.tab.tree, '', 0.7);
    h.ws.persist();
  });
  await t.test('the first window, loaded again', async t => {
    const h = await open(t, first);
    assert.deepEqual([h.ws.activeKey, ratio(h)], ['t1', 0.3]);
    same(h);
  });
  await t.test('loaded again on another server', async t => {
    local.setItem(VIEW, JSON.stringify({ instance: 'loom-2', active: 't1', tabs: {} }));
    const h = await open(t, first, { instance: 'loom-2' });
    assert.deepEqual([h.ws.activeKey, ratio(h), h.ws.tab.focused], ['main', 0.5, 3], 'its own view is another server\'s, so it starts anew');
    assert.equal(JSON.parse(first.getItem(VIEW)).instance, 'loom-2');
  });
  await t.test('a view with junk, a pane twice and panes elsewhere now', async t => {
    const session = emptyStore(new Map([[VIEW, JSON.stringify({ instance: 'loom-1', active: 'gone', tabs: {
      main: { tree: { dir: 'down', ratio: 0.2, a: { pane: 3 }, b: { dir: 'right', ratio: 0.5, a: { pane: 5 }, b: { pane: 77 } } }, focused: 5 }, t1: { tree: { pane: 3 } },
    } })]]));
    const h = await open(t, session);
    same(h);
    assert.deepEqual([h.ws.activeKey, h.ws.tab.focused], ['main', 3]);
    assert.deepEqual(wrote(h), [0, 0, 0, 0, 0], 'the server is told nothing');
  });
  assert.match(local.getItem('loom.layout.v1'), /"pane":4/);
  assert.match(local.getItem('loom.layout.v2'), /g:1:lab/);
});

test('a browser that blocks storage still works', async t => {
  const blocked = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } };
  const h = await windowHarness(t, [mine(3), mine(4)], { session: blocked, local: blocked });
  await h.ws.moveToTab(4, 'new');
  same(h);
});

// ---- the keyboard when someone else moves panes (AC10, K2, K5) ----

test('the first listing and the same one again tell of no move', async t => {
  const h = await windowHarness(t, [mine(3), mine(4)], { setup: h => h.tabs.move(4, { newTab: {} }, 'builder') });
  await h.relist();
  await h.relist();
  assert.deepEqual(h.notes(), []);
});

test('another pane leaves: the one typed in keeps the keyboard, and one notice says who moved what', async t => {
  const h = await windowHarness(t, [mine(3), mine(4), agentPane(5)]);
  field(h, 3).focus();
  const view = h.pane(4);
  await remote(h, tabs => tabs.move(4, { tab: 't1' }, 'builder'));
  same(h);
  assert.equal(h.pane(4), view);
  assert.deepEqual([h.ws.activeKey, h.doc.activeElement], ['main', field(h, 3)]);
  await hears(h, 3, 'its keys go on');
  assert.deepEqual(h.notes().map(note => note.replace(/×$/, '')), ['Agent builder moved #4 zsh to tab lab.Show']);
  await h.relist();
  assert.equal(h.notes().length, 1);
});

test('the pane typed in leaves: the window stays, its keys reach no pane, and Show goes to it', async t => {
  const h = await windowHarness(t, [mine(3), mine(4), agentPane(5)]);
  field(h, 3).focus();
  await remote(h, tabs => tabs.move(3, { tab: 't1' }, 'builder'));
  same(h);
  assert.deepEqual([h.ws.activeKey, h.ws.focusedId], ['main', null]);
  assert.equal(h.ws.tab.page.querySelectorAll('[data-focused]').length, 0);
  await noPaneHears(h, 'moved away');
  assert.deepEqual(wrote(h), [0, 0, 0, 0, 0]);
  h.doc.querySelector('#notices').querySelectorAll('button').find(node => node.textContent === 'Show').press();
  assert.deepEqual([h.ws.activeKey, h.ws.focusedId, h.doc.activeElement], ['t1', 3, field(h, 3)]);
  await hears(h, 3, 'the same pane, where it is now');
});

test('a pane that left and one that closed in one listing: the keyboard does not follow either', async t => {
  const h = await windowHarness(t, [mine(3), mine(4), agentPane(5)]);
  field(h, 3).focus();
  h.tabs.move(4, { tab: 't1' }, 'builder');
  await h.relist(records => records.filter(record => record.id !== 3));
  same(h);
  assert.equal(h.ws.activeKey, 'main');
  assert.notEqual(h.doc.activeElement, field(h, 4));
  h.key('x');
  await h.tick();
  assert.equal(h.inputs.length, 0);
});

test('the tab on screen is deleted: its panes are shown where they went, and what was typed in goes on', async t => {
  const h = await windowHarness(t, [mine(3), agentPane(5), mine(6, { group: 'lab' })]);
  h.ws.activate('t1');
  h.ws.tab.tree = { dir: 'down', ratio: 0.3, a: { pane: 6 }, b: { pane: 5 } };
  field(h, 6).focus();
  await remote(h, tabs => tabs.remove('t1', 'builder'));
  same(h);
  assert.equal(h.ws.activeKey, 'main');
  assert.deepEqual(h.ws.tab.tree, { dir: 'right', ratio: 0.5, a: { pane: 3 }, b: { dir: 'down', ratio: 0.3, a: { pane: 6 }, b: { pane: 5 } } }, 'the splits go along');
  assert.deepEqual([h.doc.activeElement, h.ws.focusedId], [field(h, 6), 6]);
  await hears(h, 6, 'the same pane and element');
  assert.match(h.notes().at(-1), /^Agent builder deleted tab lab; .*#6 zsh.* moved to Main\.Show/);
  assert.deepEqual(wrote(h), [0, 0, 0, 0, 0]);
});

test('the tab on screen goes with its last pane: the tab on its left, the keyboard nowhere', async t => {
  const h = await windowHarness(t, [mine(3), agentPane(5), mine(6, { group: 'rig' }), mine(7, { group: 'end' })]);
  h.ws.activate('t2');
  field(h, 6).focus();
  await remote(h, tabs => tabs.move(6, { tab: 't3' }, 'builder'));
  same(h);
  assert.equal(h.ws.activeKey, 't1');
  await noPaneHears(h, 'the tab went');
});

test('changes missed in between: the tab on screen is gone, so main, and the notice names nobody', async t => {
  const h = await windowHarness(t, [mine(3), agentPane(5), mine(6, { group: 'rig' })]);
  h.ws.activate('t2');
  field(h, 6).focus();
  await remote(h, tabs => { tabs.move(6, { tab: 't1' }, 'builder'); tabs.move(3, { newTab: {} }, 'tester'); });
  same(h);
  assert.equal(h.ws.activeKey, 'main');
  await noPaneHears(h, 'missed changes');
  assert.deepEqual(h.notes().map(note => note.replace(/Show×$/, '')), ['#6 zsh moved to tab lab.']);
});

test('the finder, a name being typed and the toolbar keep the keyboard through any of it', async t => {
  const places = {
    finder: h => { h.ws.openFinder(); return h.doc.querySelector('#find-query'); },
    name: h => { h.pane(3).startRename(); return h.pane(3).renameInput; },
    toolbar: h => { const node = h.doc.querySelector('#pane-name'); node.focus(); return node; },
  };
  for (const [name, go] of Object.entries(places)) {
    await t.test(name, async t => {
      const h = await windowHarness(t, [mine(3), mine(4), agentPane(5)]);
      const node = go(h);
      assert.equal(h.doc.activeElement, node);
      await remote(h, tabs => tabs.move(4, { tab: 't1' }, 'builder'));
      await remote(h, tabs => tabs.remove('t1', 'builder'));
      same(h);
      assert.equal(h.doc.activeElement, node);
      assert.equal(h.ws.activeKey, 'main');
    });
  }
});

test('a move asked for here: the window goes along, but not once the user went elsewhere', async t => {
  const h = await windowHarness(t, [mine(3), mine(4), agentPane(5), mine(6, { group: 'rig' })]);
  field(h, 3).focus();
  await h.ws.moveToTab(3, 't1');
  assert.deepEqual([h.ws.activeKey, h.doc.activeElement], ['t1', field(h, 3)]);
  assert.deepEqual(h.notes(), [], 'no notice of one\'s own move');
  const { move } = h.ws.api;
  h.ws.api.move = async (...args) => { const reply = await move(...args); await new Promise(resolve => { h.answer = resolve; }); return reply; };
  const moving = h.ws.moveToTab(3, 'main');
  await settle();
  h.ws.activate('t2');
  h.answer();
  await moving;
  same(h);
  assert.deepEqual([h.ws.activeKey, h.doc.activeElement], ['t2', field(h, 6)]);
  h.ws.activate('main');
  const later = h.ws.moveToTab(4, 't1');
  await settle();
  h.tabs.move(4, { tab: 't2' }, 'builder');
  await h.relist();
  h.answer();
  await later;
  same(h);
  assert.equal(h.ws.activeKey, 'main', 'moved again since');
});

test('a move that fails sends the keyboard to no other pane', async t => {
  const h = await windowHarness(t, [mine(3), mine(4), agentPane(5)]);
  h.ws.api.move = async () => { throw refusal(404, 'tab_gone'); };
  h.pane(3).titleEl.rightClick();
  choose(h, 'tab:t1', 'move');
  await settle();
  assert.match(h.notes().at(-1), /Pane #3 was not moved: that tab is gone/);
  await noPaneHears(h, 'refused');
});

// ---- the user's own ways (AC11, AC12, K3) ----

const payload = () => ({ dataTransfer: { data: {}, setData(type, value) { this.data[type] = value; }, dropEffect: 'none', effectAllowed: 'all' } });
const marks = h => h.doc.querySelectorAll('[data-drop]').length + h.doc.querySelectorAll('[data-dragging]').length;
function drag(h, id, target) {
  h.pane(id).grip.fire('dragstart', payload());
  const over = target.fire('dragover', payload());
  return { over, marked: target.dataset.drop !== undefined, drop: () => { target.fire('drop', payload()); h.pane(id).grip.fire('dragend', payload()); } };
}

test('a pane dragged onto a tab goes there; onto + or the space beside it, to a new tab; one request each', async t => {
  const h = await windowHarness(t, [mine(3), mine(4), mine(6), agentPane(5)]);
  const onTab = drag(h, 3, button(h, 't1'));
  assert.ok(onTab.over.defaultPrevented && onTab.marked);
  onTab.drop();
  await settle();
  assert.deepEqual([h.moves, h.ws.tabOf(3).key, h.ws.activeKey, marks(h)], [[[3, { tab: 't1' }]], 't1', 't1', 0]);
  h.ws.activate('main');
  for (const [id, where] of [[4, '#new-tab'], [6, '#grow']]) {
    const place = drag(h, id, h.doc.querySelector(where));
    assert.ok(place.over.defaultPrevented && place.marked, where);
    place.drop();
    await settle();
    assert.deepEqual(h.moves.at(-1), [id, { newTab: {} }], where);
    assert.equal(marks(h), 0, where);
    same(h);
  }
  assert.equal(h.moves.length, 3);
  assert.deepEqual(h.ws.tabs.map(tab => tab.label), ['Main', 'lab', 'Tab 2', 'Tab 3']);
});

test('what is dropped elsewhere, comes from elsewhere or is cancelled moves nothing and leaves no mark', async t => {
  const h = await windowHarness(t, [mine(3), mine(4), agentPane(5)]);
  const places = [button(h, 't1'), h.doc.querySelector('#new-tab'), h.doc.querySelector('#grow'), h.pane(4).node];
  for (const place of places) {
    assert.equal(place.fire('dragover', payload()).defaultPrevented, false, 'a file or text');
    place.fire('drop', payload());
  }
  const own = drag(h, 3, button(h, 'main'));
  assert.deepEqual([own.over.defaultPrevented, own.marked], [false, false], 'its own tab');
  own.drop();
  const gap = drag(h, 3, h.doc.querySelector('#tabs'));
  assert.equal(gap.over.defaultPrevented, false, 'between two tabs');
  gap.drop();
  for (const place of places.slice(0, 3)) {
    assert.ok(drag(h, 3, place).marked);
    h.pane(3).grip.fire('dragend', payload()); // Escape
    assert.equal(marks(h), 0);
    place.fire('drop', payload());
  }
  assert.ok(drag(h, 3, places[1]).marked);
  await h.relist({ id: 3, run: 'again' });
  h.doc.querySelector('#new-tab').fire('drop', payload());
  assert.equal(marks(h), 0, 'the pane dragged was restarted');
  await settle();
  assert.deepEqual(wrote(h), [0, 0, 0, 0, 0]);
});

test('swap and dock inside a tab are the window\'s own and write nothing', async t => {
  const h = await windowHarness(t, [mine(3), mine(4)]);
  h.pane(4).node.rect = { left: 0, top: 0, width: 100, height: 100 };
  for (const [x, y, tree] of [[50, 50, { dir: 'right', ratio: 0.5, a: { pane: 4 }, b: { pane: 3 } }], [50, 98, { dir: 'down', ratio: 0.5, a: { pane: 4 }, b: { pane: 3 } }]]) {
    h.pane(3).grip.fire('dragstart', payload());
    h.pane(4).node.fire('dragover', { ...payload(), clientX: x, clientY: y });
    h.pane(4).node.fire('drop', { ...payload(), clientX: x, clientY: y });
    h.pane(3).grip.fire('dragend', payload());
    assert.deepEqual(h.ws.tab.tree, tree);
    assert.equal(marks(h), 0);
  }
  await settle();
  assert.deepEqual(wrote(h), [0, 0, 0, 0, 0]);
});

test('a pane is dragged by any part of its header, but not by its controls or while its name is typed', async t => {
  const h = await windowHarness(t, [mine(3), mine(4)]);
  const view = h.pane(3);
  h.pane(4).node.rect = { left: 0, top: 0, width: 100, height: 100 };
  // The browser fires dragstart at the draggable element, whatever part of it was pressed.
  const start = part => {
    part.fire('pointerdown');
    return view.head.fire('dragstart', payload());
  };
  assert.equal(view.head.draggable, true);
  for (const part of [view.number, view.titleEl, view.statusEl, view.head]) {
    const before = JSON.stringify(h.ws.tab.tree);
    assert.equal(start(part).defaultPrevented, false, part.className);
    h.pane(4).node.fire('dragover', { ...payload(), clientX: 50, clientY: 50 });
    h.pane(4).node.fire('drop', { ...payload(), clientX: 50, clientY: 50 });
    view.head.fire('dragend', payload());
    assert.notEqual(JSON.stringify(h.ws.tab.tree), before, part.className + ': swapped');
  }
  for (const part of [view.renameBtn, view.ownerBtn, view.shareBtn, view.lockBtn, view.logBtn, view.moveSel, view.closeBtn]) {
    assert.equal(start(part).defaultPrevented, true, part.className);
    assert.deepEqual([h.ws.dragging, marks(h)], [null, 0], part.className);
  }
  view.startRename();
  assert.equal(view.head.draggable, false, 'a press in the field selects its text');
  view.finishRename(false);
  assert.equal(view.head.draggable, true);
  await settle();
  assert.deepEqual(wrote(h), [0, 0, 0, 0, 0]);
});

test('an HTML document\'s frame takes no pointer while a pane is dragged, so a pane can be dropped on it', () => {
  const css = readFileSync(new URL('../style.css', import.meta.url), 'utf8');
  assert.match(css, /\.layout:has\(\.pane\[data-dragging\]\) iframe \{ pointer-events: none; \}/);
});

test('Move to a new tab: from the header, the pane list, the finder and the ⇄ select, for an only pane too', async t => {
  const ways = {
    header: h => { h.pane(3).titleEl.focus(); h.key('ContextMenu'); choose(h, 'tab:new', 'move'); },
    list: h => { h.doc.querySelector('#side-tree').querySelectorAll('.side-row')[0].rightClick(); choose(h, 'tab:new', 'move'); },
    finder: h => { h.ws.openFinder(); h.doc.querySelector('#find-results').querySelectorAll('[data-pane]')[0].rightClick(); choose(h, 'tab:new', 'move'); },
    select: h => {
      const { moveSel } = h.pane(3);
      assert.equal(!!moveSel.disabled, false);
      moveSel.value = 'tab:new';
      moveSel.fire('change');
    },
  };
  for (const [name, go] of Object.entries(ways)) {
    await t.test(name, async t => {
      const h = await windowHarness(t, [mine(3)]);
      const view = h.pane(3);
      go(h);
      await settle();
      assert.deepEqual(h.moves, [[3, { newTab: {} }]]);
      assert.deepEqual(tabsOf(h), [['main', []], ['t1', [3]]]);
      assert.equal(h.ws.tabByKey('t1').label, 'Tab 1');
      assert.deepEqual([h.pane(3), h.ws.activeKey, h.doc.activeElement], [view, 't1', field(h, 3)]);
      await hears(h, 3, 'the same pane goes on');
    });
  }
});

test('Delete tab says what becomes of the panes, and why the main tab stays', () => {
  const [, line, item] = M.tabMenu(0, false, { panes: 2, to: 'lab' });
  assert.deepEqual([line, item.id, item.label, item.note, !!item.disabled], [{ separator: true }, 'deleteTab', 'Delete tab', '2 panes move to lab; nothing is closed', false]);
  assert.equal(M.tabMenu(0, false, { panes: 1, to: 'lab' })[2].note, '1 pane moves to lab; nothing is closed');
  assert.equal(M.tabMenu(0, false, { panes: 0, to: 'lab' })[2].note, 'It has no panes');
  const { disabled, reason } = M.tabMenu(0, false, { main: true })[2];
  assert.deepEqual([disabled, reason], [true, 'The main tab stays']);
});

test('Delete tab: by keys from the tab\'s menu; panes move to the left and nothing is closed', async t => {
  for (const opener of [['ContextMenu'], ['F10', { shiftKey: true }]]) {
    await t.test(opener[0], async t => {
      const h = await windowHarness(t, [mine(3), agentPane(5, { status: 'exited' }), mine(6, { group: 'lab' })]);
      const views = [5, 6].map(id => h.pane(id));
      h.ws.activate('t1', { content: false });
      button(h, 't1').focus();
      h.key(...opener);
      assert.equal(h.menu().getAttribute('aria-label'), 'Tab lab actions');
      assert.match(h.item('deleteTab').textContent, /2 panes move to Main; nothing is closed/);
      h.key('Escape');
      assert.equal(h.doc.activeElement, button(h, 't1'));
      h.key(...opener);
      choose(h, 'deleteTab');
      await settle();
      assert.deepEqual(h.removed, [['t1', { instance: 'loom-1', panes: [5, 6], to: 'main', label: 'Main' }]]);
      same(h);
      assert.deepEqual([h.closes, h.controls, h.asked], [[], [], []], 'nothing closed, nothing asked');
      assert.deepEqual([5, 6].map(id => h.pane(id)), views);
      assert.equal(h.doc.activeElement, button(h, 'main'), 'the keyboard is on a tab that is there');
      assert.deepEqual(h.notes().map(note => note.replace(/×$/, '')), ['Deleted tab lab; 2 panes moved to Main.']);
    });
  }
});

test('Delete tab: an empty tab goes; one that changed since its menu opened stays and is shown anew', async t => {
  const h = await windowHarness(t, [mine(3), agentPane(5)], { setup: h => h.tabs.add('Bench') });
  button(h, 't2').rightClick();
  assert.match(h.item('deleteTab').textContent, /It has no panes/);
  choose(h, 'deleteTab');
  await settle();
  same(h);
  button(h, 't1').rightClick();
  h.tabs.move(3, { tab: 't1' }, 'builder');
  choose(h, 'deleteTab');
  await settle();
  assert.match(h.notes().at(-1) + h.notes().at(-2), /Tab lab was not deleted: its panes or its neighbour changed meanwhile/);
  same(h);
  assert.ok(h.ws.tabByKey('t1'));
});

test('a clean-up keeps a finished pane another window moved after the question', async t => {
  const h = await windowHarness(t, [mine(3), agentPane(5, { status: 'exited' }), agentPane(6)]);
  h.confirm = () => { h.tabs.move(5, { tab: 'main' }); return true; };
  button(h, 't1').rightClick();
  choose(h, 'closeFinished');
  await settle();
  assert.deepEqual(h.expected, [{ instance: 'loom-1', run: 'run-5', tab: 't1' }]);
  assert.ok(h.pane(5));
  assert.ok(h.notes().some(note => /Closed 0 finished agent panes; not closed: #5 changed, kept/.test(note)));
  same(h);
});

test('+: a new group is this window\'s until something is opened or moved there', async t => {
  const draft = async (h, name) => {
    h.doc.querySelector('#new-tab').click();
    Object.assign(h.doc.querySelector('#new-tab-name'), { value: name });
    h.key('Enter');
  };
  await t.test('left, or deleted by its menu: nothing is sent', async t => {
    const h = await windowHarness(t, [mine(3), agentPane(5)]);
    await draft(h, 'rig');
    assert.deepEqual([h.ws.tab.draft, h.ws.tab.label], [true, 'rig']);
    await remote(h, tabs => tabs.add('Bench'));
    assert.equal(h.ws.tab.draft, true, 'it stays while others change tabs');
    button(h, h.ws.activeKey).rightClick();
    choose(h, 'deleteTab');
    assert.equal(h.doc.activeElement, h.ws.tab.button);
    await draft(h, 'rig');
    h.ws.activate('main');
    assert.equal(h.ws.tabs.some(tab => tab.draft), false);
    assert.deepEqual(wrote(h), [0, 0, 0, 0, 0]);
    assert.doesNotMatch(h.session.getItem(VIEW), /rig/);
  });
  await t.test('a pane opened there', async t => {
    const h = await windowHarness(t, [mine(3)]);
    await draft(h, 'rig');
    await h.ws.openPane({ kind: 'shell' });
    assert.deepEqual([h.opens[0].group, h.opens[0].placement], ['rig', undefined]);
    same(h);
    assert.deepEqual([h.ws.activeKey, h.ws.tabs.length], ['t1', 2]);
  });
  await t.test('a pane moved there', async t => {
    const h = await windowHarness(t, [mine(3), mine(4)]);
    await draft(h, 'rig');
    await h.ws.moveToTab(4, 'draft:rig');
    assert.deepEqual(h.moves, [[4, { draftGroup: 'rig' }]]);
    same(h);
    assert.deepEqual([h.ws.activeKey, h.ws.tabs.length], ['t1', 2]);
  });
  for (const how of ['open', 'move']) {
    await t.test('only the group\'s second tab is left: the first pane makes the first one, by ' + how, async t => {
      const h = await windowHarness(t, [mine(3), mine(4), mine(6)], { setup: h => {
        Object.assign(h.tabs.add('rig · 2', 'rig'), { index: 2 });
        h.tabs.move(6, { tab: 't1' }, 'builder');
      } });
      await draft(h, 'rig');
      assert.equal(h.ws.tab.draft, true, how);
      if (how === 'open') await h.ws.openPane({ kind: 'shell' });
      else await h.ws.moveToTab(4, 'draft:rig');
      if (how === 'open') assert.deepEqual([h.opens[0].group, h.opens[0].placement, 'draftGroup' in h.opens[0]], ['rig', undefined, false]);
      same(h);
      assert.deepEqual(h.ws.tabs.map(tab => [tab.key, tab.index, tab.draft]), [['main', 1, false], ['t2', 1, false], ['t1', 2, false]], how);
      assert.equal(h.ws.activeKey, 't2', how);
    });
  }
  await t.test('a group that has a tab is visited', async t => {
    const h = await windowHarness(t, [mine(3), agentPane(5)]);
    await draft(h, 'lab');
    assert.deepEqual([h.ws.activeKey, h.ws.tabs.length], ['t1', 2]);
  });
});

// ---- names (K8) ----

test('a tab someone made has the server\'s label in the strip, the finder and the pane list', async t => {
  const h = await windowHarness(t, [mine(3), mine(4)], { setup: h => { h.tabs.add('Power bench'); h.tabs.move(4, { tab: 't1' }, 'builder'); } });
  assert.equal(h.ws.tabByKey('t1').parts.label.textContent, 'Power bench');
  assert.match(button(h, 't1').title, /^Power bench: 1 pane/);
  assert.match(h.doc.querySelector('#side-tree').querySelectorAll('.side-row').find(node => node.dataset.pane === '4').textContent, /Power bench/);
  h.ws.openFinder();
  assert.deepEqual(h.ws.finder.shown.map(row => [row.id, row.tabLabel]), [[3, 'Main'], [4, 'Power bench']]);
});

test('tabs with one label are told apart where a pane is moved', async t => {
  const h = await windowHarness(t, [mine(3)], { setup: h => { h.tabs.add('Bench'); h.tabs.add('Bench'); } });
  h.pane(3).titleEl.rightClick();
  h.item('move').press();
  assert.deepEqual(h.labels(h.menus()[0].querySelectorAll('.menu')[1]), ['Move to Bench (t1)', 'Move to Bench (t2)', 'Move to a new tab']);
});

// ---- renaming and reordering tabs (TAB2: U-H, U-I, R4–R7, R9) ----

/** main [3], t1 lab [5], t2 Bench [6], t3 Rig [7]. */
const four = t => windowHarness(t, [mine(3), agentPane(5), mine(6), mine(7)], { setup: h => {
  h.tabs.add('Bench'); h.tabs.move(6, { tab: 't2' }); h.tabs.add('Rig'); h.tabs.move(7, { tab: 't3' });
} });
const editor = h => h.doc.querySelector('#tabs').querySelector('.tab-edit');
/** The strip as drawn: tab keys, 'edit' for the name field. */
const strip = h => h.doc.querySelector('#tabs').children.map(node => (node.classList.contains('tab-edit') ? 'edit' : h.ws.tabs.find(tab => tab.button === node)?.key));
const order = h => h.ws.tabs.map(tab => tab.key);

test('Rename tab says why main keeps its name; Move tab left and right say where a tab cannot go', () => {
  const items = edit => M.tabMenu(0, false, null, edit).filter(item => /Tab$|TabLeft$|TabRight$/.test(item.id ?? ''));
  const state = edit => items(edit).map(item => [item.id, item.label, item.reason ?? null]);
  assert.deepEqual(state({}), [['renameTab', 'Rename tab', null], ['moveTabLeft', 'Move tab left', null], ['moveTabRight', 'Move tab right', null]]);
  assert.equal(items({})[0].hint, 'F2');
  assert.deepEqual(state({ main: true }).map(([, , why]) => why), ['The main tab keeps its name', 'The main tab stays first', 'The main tab stays first']);
  assert.deepEqual(state({ first: true, last: true }).map(([, , why]) => why), [null, 'Main stays first', 'It is the last tab']);
  assert.deepEqual(state({ draft: true }).map(([, , why]) => why), Array(3).fill('Open or move a pane here first'));
  assert.ok(items({ main: true }).every(item => item.disabled));
  assert.deepEqual(M.tabMenu(0, false, { panes: 1, to: 'lab' }).map(item => item.id), ['closeFinished', undefined, 'deleteTab'], 'without the place, as before');
});

test('Rename tab: double-click, F2 or the menu edits the name in place; Enter renames it and the tab has the keyboard', async t => {
  const ways = {
    'double-click': h => button(h, 't2').fire('dblclick'),
    F2: h => { button(h, 't2').focus(); h.key('F2'); },
    menu: h => { button(h, 't2').rightClick(); choose(h, 'renameTab'); },
    'Shift+F10': h => { button(h, 't2').focus(); h.key('F10', { shiftKey: true }); choose(h, 'renameTab'); },
  };
  for (const [name, go] of Object.entries(ways)) {
    await t.test(name, async t => {
      const h = await four(t);
      const notes = h.notes().length;
      go(h);
      const input = editor(h);
      assert.ok(input, 'a name field');
      assert.equal(h.doc.activeElement, input);
      assert.deepEqual([input.value, input.maxLength, input.getAttribute('aria-label')], ['Bench', 64, 'Rename tab Bench']);
      assert.deepEqual(strip(h), ['main', 't1', 'edit', 't3'], 'in place of the tab');
      input.value = '  Power   bench ';
      h.key('Enter');
      await settle();
      assert.deepEqual(h.tabEdits, [['rename', 't2', 'Power bench']]);
      assert.deepEqual([editor(h), strip(h)], [null, ['main', 't1', 't2', 't3']]);
      assert.equal(h.ws.tabByKey('t2').parts.label.textContent, 'Power bench');
      assert.equal(h.doc.activeElement, button(h, 't2'), 'the keyboard is back on the tab');
      assert.equal(h.notes().length, notes, 'nothing to tell');
      assert.deepEqual(wrote(h), [0, 0, 0, 0, 0]);
    });
  }
});

test('Rename tab: Esc, an empty name and the same name send nothing; leaving the field renames it and the keyboard goes back to the tab', async t => {
  const h = await four(t);
  for (const [value, key] of [['Other', 'Escape'], ['   ', 'Enter'], [' Bench ', 'Enter']]) {
    button(h, 't2').fire('dblclick');
    editor(h).value = value;
    h.key(key);
    assert.deepEqual([editor(h), h.doc.activeElement], [null, button(h, 't2')], value);
  }
  button(h, 't2').fire('dblclick');
  editor(h).value = '';
  h.doc.querySelector('#find').focus();
  assert.equal(editor(h), null);
  assert.equal(h.doc.activeElement, h.doc.querySelector('#find'), 'an empty name renames nothing: the keyboard stays where it went');
  button(h, 't2').fire('dblclick');
  editor(h).value = 'Rig 2';
  h.doc.querySelector('#find').focus();
  await settle();
  assert.deepEqual(h.tabEdits, [['rename', 't2', 'Rig 2']]);
  assert.deepEqual([editor(h), h.doc.activeElement], [null, button(h, 't2')], 'R6: after the name is kept, the tab has the keyboard');
  assert.equal(h.ws.tabByKey('t2').label, 'Rig 2');
  // A press elsewhere still does what it does, and the name is sent once.
  button(h, 't2').fire('dblclick');
  editor(h).value = 'Rig 3';
  button(h, 't3').press();
  await settle();
  assert.deepEqual(h.tabEdits, [['rename', 't2', 'Rig 2'], ['rename', 't2', 'Rig 3']]);
  assert.deepEqual([editor(h), h.ws.activeKey, h.ws.tabByKey('t2').label], [null, 't3', 'Rig 3']);
  // The field left for nothing (the page): the tab has the keyboard too.
  button(h, 't2').fire('dblclick');
  editor(h).value = 'Rig 4';
  const field = editor(h);
  h.doc.activeElement = h.doc.body;
  field.fire('blur', { bubbles: false, relatedTarget: null });
  await settle();
  assert.deepEqual([h.tabEdits.length, h.doc.activeElement, h.ws.tabByKey('t2').label], [3, button(h, 't2'), 'Rig 4']);
});

test('Rename tab: a tab pressed beside the field is chosen, or has its menu, though the strip moved it from under the pointer', async t => {
  const h = await four(t);
  const tabs = h.doc.querySelector('#tabs');
  // The field is wider than its tab: when it goes, the tabs after it move left. Chromium then sends
  // the release, and the click, to what is under the pointer now: the strip (or another tab).
  const leave = (key, init) => {
    button(h, key).fire('pointerdown', init);
    button(h, key).fire('mousedown', init);
    button(h, key).focus(); // the field's blur keeps the name and redraws the strip
  };
  button(h, 't1').fire('dblclick');
  editor(h).value = 'Lab A';
  leave('t2', { clientX: 300, clientY: 12 });
  assert.equal(editor(h), null);
  tabs.fire('click', { clientX: 300, clientY: 12, detail: 1 });
  await settle();
  assert.deepEqual([h.ws.activeKey, h.tabEdits], ['t2', [['rename', 't1', 'Lab A']]], 'the pressed tab, one rename');
  // The pointer moved off before the release: as for any press, nothing is chosen.
  h.ws.activate('main');
  button(h, 't1').fire('dblclick');
  editor(h).value = 'Lab B';
  leave('t2', { clientX: 300, clientY: 12 });
  tabs.fire('click', { clientX: 340, clientY: 12, detail: 1 });
  h.doc.body.fire('click', { clientX: 300, clientY: 400, detail: 1 });
  await settle();
  assert.deepEqual([h.ws.activeKey, h.tabEdits.length], ['main', 2]);
  // A secondary press: the menu is the pressed tab's, not the one under the pointer now.
  button(h, 't1').fire('dblclick');
  editor(h).value = 'Lab C';
  leave('t2', { clientX: 300, clientY: 12, button: 2 });
  const menu = button(h, 't3').fire('contextmenu', { clientX: 300, clientY: 12, button: 2 });
  assert.equal(menu.defaultPrevented, true);
  assert.equal(h.ws.menuOwner?.tab?.key, 't2');
  h.key('Escape');
  // Without a field nothing changes: a press and a click on a tab, and a click on the strip itself.
  button(h, 't3').press({ clientX: 500, clientY: 12 });
  tabs.fire('click', { clientX: 500, clientY: 12, detail: 1 });
  assert.equal(h.ws.activeKey, 't3');
  button(h, 't1').fire('pointerdown', { clientX: 200, clientY: 12 });
  tabs.fire('click', { clientX: 200, clientY: 12, detail: 1 });
  assert.equal(h.ws.activeKey, 't3');
  await settle();
  assert.equal(h.tabEdits.length, 3);
});

test('Rename tab: keys typed in the field reach no pane, tab or shortcut; main and a draft have none', async t => {
  const h = await four(t);
  h.ws.focus(3, { content: true });
  button(h, 't2').fire('dblclick');
  const input = editor(h);
  for (const [key, init] of [['k'], [' '], ['ArrowLeft'], ['ArrowRight'], ['Home'], ['End'], ['F2'], ['X', { ctrlKey: true, shiftKey: true }], ['}', { ctrlKey: true, shiftKey: true }]]) {
    h.key(key, init);
  }
  await h.tick();
  assert.deepEqual([h.inputs.length, h.controls.length, h.ws.activeKey, h.doc.activeElement, h.menus().length], [0, 0, 'main', input, 0]);
  h.key('Escape');
  for (const go of [() => button(h, 'main').fire('dblclick'), () => { button(h, 'main').focus(); h.key('F2'); }]) {
    go();
    assert.equal(editor(h), null, 'main keeps its name');
  }
  button(h, 'main').rightClick();
  assert.ok(h.off('renameTab') && h.off('moveTabLeft') && h.off('moveTabRight'));
  h.key('Escape');
  h.doc.querySelector('#new-tab').click();
  Object.assign(h.doc.querySelector('#new-tab-name'), { value: 'draft' });
  h.key('Enter');
  h.ws.tab.button.fire('dblclick');
  assert.equal(editor(h), null, 'a draft has no name on the server yet');
  assert.deepEqual(h.tabEdits, []);
});

test('R5 a change from elsewhere while a name is typed keeps the field, its text and caret; a tab that goes takes it, and nothing is sent', async t => {
  const h = await four(t);
  button(h, 't2').fire('dblclick');
  const input = editor(h);
  Object.assign(input, { value: 'Power', selectionStart: 3, selectionEnd: 3 });
  await remote(h, tabs => { tabs.rename('t2', 'Bench B', 'builder'); tabs.rename('t1', 'lab 2', 'builder'); tabs.order('t2', 't1', 'builder'); tabs.add('Extra'); });
  assert.deepEqual(strip(h), ['main', 'edit', 't1', 't3', 't4']);
  assert.deepEqual([editor(h), h.doc.activeElement, input.value, input.selectionStart], [input, input, 'Power', 3]);
  assert.equal(h.ws.tabByKey('t1').parts.label.textContent, 'lab 2');
  h.key('Enter');
  await settle();
  assert.deepEqual(h.tabEdits, [['rename', 't2', 'Power']]);
  assert.equal(h.ws.tabByKey('t2').label, 'Power');

  button(h, 't3').fire('dblclick');
  editor(h).value = 'gone';
  await remote(h, tabs => tabs.remove('t3', 'builder'));
  assert.deepEqual([editor(h), h.ws.tabByKey('t3')], [null, null]);
  assert.equal(h.doc.activeElement, h.ws.tab.page, 'the keyboard goes to no pane');
  await settle();
  assert.equal(h.tabEdits.length, 1, 'nothing more was sent');
});

test('R4 a name or an order from elsewhere is shown in the strip, the tooltip, the pane list, the finder and the menus; nothing is told', async t => {
  const h = await four(t);
  const notes = h.notes().length;
  await remote(h, tabs => { tabs.rename('t2', 'Power bench', 'builder'); tabs.order('t3', 't1', 'builder'); });
  assert.deepEqual(order(h), ['main', 't3', 't1', 't2']);
  assert.deepEqual(strip(h), order(h));
  assert.equal(h.ws.tabByKey('t2').parts.label.textContent, 'Power bench');
  assert.match(button(h, 't2').title, /^Power bench: 1 pane/);
  assert.match(h.doc.querySelector('#side-tree').querySelectorAll('.side-row').find(node => node.dataset.pane === '6').textContent, /Power bench/);
  h.pane(3).titleEl.rightClick();
  h.item('move').press();
  assert.deepEqual(h.labels(h.menus()[0].querySelectorAll('.menu')[1]), ['Move to Rig', 'Move to lab', 'Move to Power bench', 'Move to a new tab']);
  h.key('Escape');
  h.key('Escape');
  h.ws.openFinder();
  assert.equal(h.ws.finder.shown.find(row => row.id === 6).tabLabel, 'Power bench');
  assert.equal(h.notes().length, notes);
});

test('Move tab left and right from the tab\'s menu, by keys; the tab keeps the keyboard', async t => {
  const h = await four(t);
  const menu = key => { button(h, key).focus(); h.key('ContextMenu'); };
  menu('t2');
  assert.deepEqual(h.labels().slice(0, 3), ['Rename tab', 'Move tab left', 'Move tab right']);
  choose(h, 'moveTabLeft');
  await settle();
  assert.deepEqual([h.tabEdits.at(-1), order(h), strip(h), h.doc.activeElement], [['order', 't2', 't1'], ['main', 't2', 't1', 't3'], ['main', 't2', 't1', 't3'], button(h, 't2')]);
  menu('t2');
  assert.ok(h.off('moveTabLeft'), 'main stays first');
  choose(h, 'moveTabRight');
  await settle();
  assert.deepEqual([h.tabEdits.at(-1), order(h)], [['order', 't2', 't3'], ['main', 't1', 't2', 't3']]);
  menu('t3');
  assert.ok(h.off('moveTabRight'), 'the last tab');
  h.key('Escape');
  menu('t2');
  choose(h, 'moveTabRight');
  await settle();
  assert.deepEqual([h.tabEdits.at(-1), order(h), h.doc.activeElement], [['order', 't2', null], ['main', 't1', 't3', 't2'], button(h, 't2')]);
  assert.equal(h.tabEdits.length, 3);
  assert.deepEqual(wrote(h), [0, 0, 0, 0, 0]);
});

const tabMarks = h => h.doc.querySelectorAll('[data-tab-drop]').length + h.doc.querySelectorAll('[data-dragging]').length;
/** Lay the tab buttons out 100 px apart, 80 px wide. */
const lay = h => h.ws.tabs.forEach((tab, at) => { tab.button.rect = { left: 100 * at, top: 0, width: 80, height: 22 }; });
const half = (h, key, after) => ({ node: button(h, key), x: h.ws.tabs.findIndex(tab => tab.key === key) * 100 + (after ? 60 : 20) });
function tabDrag(h, key, { node, x = 0 }) {
  const start = payload();
  button(h, key).fire('dragstart', start);
  const over = node.fire('dragover', { ...payload(), clientX: x });
  return { start, over, mark: node.dataset.tabDrop, drop: () => { node.fire('drop', { ...payload(), clientX: x }); h.ws.tabByKey(key)?.button.fire('dragend', payload()); } };
}

test('R7 a tab dragged onto the left or right half of another goes before or after it, onto + or the space beside it to the end; one request by ID', async t => {
  const h = await four(t);
  lay(h);
  const first = tabDrag(h, 't3', half(h, 't1', false));
  assert.deepEqual([first.start.dataTransfer.data, first.start.dataTransfer.effectAllowed], [{ 'text/x-loom-tab': 't3' }, 'move']);
  assert.deepEqual([first.over.defaultPrevented, first.mark], [true, 'before']);
  first.drop();
  await settle();
  assert.deepEqual([h.tabEdits, order(h), strip(h), tabMarks(h)], [[['order', 't3', 't1']], ['main', 't3', 't1', 't2'], ['main', 't3', 't1', 't2'], 0]);
  lay(h);
  const right = tabDrag(h, 't2', half(h, 't3', true));
  assert.equal(right.mark, 'after');
  right.drop();
  await settle();
  assert.deepEqual([h.tabEdits.at(-1), order(h)], [['order', 't2', 't1'], ['main', 't3', 't2', 't1']]);
  for (const [where, key, now] of [['#new-tab', 't3', ['main', 't2', 't1', 't3']], ['#grow', 't2', ['main', 't1', 't3', 't2']]]) {
    const end = tabDrag(h, key, { node: h.doc.querySelector(where) });
    assert.ok(end.over.defaultPrevented, where);
    assert.equal(h.doc.querySelector(where).dataset.tabDrop, 'end');
    end.drop();
    await settle();
    assert.equal(tabMarks(h), 0);
    assert.deepEqual([h.tabEdits.at(-1), order(h)], [['order', key, null], now], where);
  }
  lay(h);
  const afterMain = tabDrag(h, 't3', half(h, 'main', true));
  assert.equal(afterMain.mark, 'after');
  afterMain.drop();
  await settle();
  assert.deepEqual([h.tabEdits.at(-1), order(h)], [['order', 't3', 't1'], ['main', 't3', 't1', 't2']]);
  assert.equal(h.tabEdits.length, 5);
  assert.deepEqual(wrote(h), [0, 0, 0, 0, 0], 'no pane moved');
});

test('R7 main, its left half, a tab\'s own place, a pane, Esc and another kind of drag move no tab and leave no mark', async t => {
  const h = await four(t);
  lay(h);
  assert.equal(button(h, 'main').draggable, false);
  assert.ok(['t1', 't2', 't3'].every(key => button(h, key).draggable === true));
  const fromMain = payload();
  button(h, 'main').fire('dragstart', fromMain);
  assert.deepEqual(fromMain.dataTransfer.data, {});
  assert.equal(button(h, 't1').fire('dragover', { ...payload(), clientX: 120 }).defaultPrevented, false, 'main is not dragged');
  button(h, 'main').fire('dragend', payload());
  for (const [key, place] of [['t2', half(h, 'main', false)], ['t2', half(h, 't2', false)], ['t2', half(h, 't2', true)], ['t2', half(h, 't1', true)],
    ['t2', half(h, 't3', false)], ['t1', half(h, 'main', true)], ['t3', { node: h.doc.querySelector('#new-tab') }], ['t3', { node: h.doc.querySelector('#grow') }],
    ['t2', { node: h.pane(3).node, x: 300 }], ['t2', { node: h.doc.querySelector('#tabs'), x: 390 }]]) {
    const attempt = tabDrag(h, key, place);
    assert.deepEqual([attempt.over.defaultPrevented, attempt.mark, tabMarks(h)], [false, undefined, 1], key + ' over ' + (place.node.id || place.node.className) + ' at ' + place.x);
    attempt.drop();
    assert.equal(tabMarks(h), 0);
  }
  const cancelled = tabDrag(h, 't3', half(h, 't1', false));
  assert.equal(cancelled.mark, 'before');
  button(h, 't3').fire('dragend', payload()); // Escape, or dropped outside the window
  assert.equal(tabMarks(h), 0);
  button(h, 't1').fire('drop', { ...payload(), clientX: 120 });
  // A pane dragged onto a tab is still a move of the pane, not of the tab.
  const pane = drag(h, 3, button(h, 't2'));
  assert.deepEqual([pane.marked, button(h, 't2').dataset.tabDrop], [true, undefined]);
  pane.drop();
  await settle();
  assert.deepEqual([h.moves, h.tabEdits], [[[3, { tab: 't2' }]], []]);
});

test('R5 R7 a tab dropped after a change from elsewhere goes by the ID it was dropped on', async t => {
  const h = await four(t);
  lay(h);
  const late = tabDrag(h, 't3', half(h, 't2', false));
  await remote(h, tabs => tabs.order('t1', null, 'builder'));
  assert.deepEqual(order(h), ['main', 't2', 't3', 't1']);
  late.drop();
  await settle();
  assert.deepEqual(h.tabEdits, [['order', 't3', 't2']]);
  assert.deepEqual(order(h), ['main', 't3', 't2', 't1']);
  const gone = tabDrag(h, 't1', half(h, 't2', false));
  await remote(h, tabs => tabs.remove('t1', 'builder'));
  assert.equal(tabMarks(h), 0, 'the drag of a tab that went is over');
  gone.drop();
  await settle();
  assert.deepEqual([h.tabEdits.length, tabMarks(h)], [1, 0], 'a tab that is gone is not sent');
});

test('R9 the strip scrolls sideways: by the wheel, near its ends while something is dragged, and to the tab chosen, made or renamed', async t => {
  const h = await four(t);
  const bar = h.doc.querySelector('#tabs');
  Object.assign(bar, { rect: { left: 200, top: 0, width: 300, height: 26 }, scrollLeft: 100, scrollWidth: 1200, clientWidth: 300 });
  const wheel = bar.fire('wheel', { deltaY: 60, deltaX: 0 });
  assert.deepEqual([bar.scrollLeft, wheel.defaultPrevented], [160, true]);
  assert.equal(bar.fire('wheel', { deltaY: 0, deltaX: 30 }).defaultPrevented, false, 'a sideways wheel scrolls by itself');
  bar.scrollLeft = 100;
  const over = (x, node = button(h, 't1')) => node.fire('dragover', { ...payload(), clientX: x });
  over(495);
  assert.equal(bar.scrollLeft, 100, 'nothing of ours is dragged');
  h.pane(3).grip.fire('dragstart', payload());
  over(495);
  assert.ok(bar.scrollLeft > 100, 'near the right end');
  const right = bar.scrollLeft;
  over(350);
  assert.equal(bar.scrollLeft, right, 'not in the middle');
  over(205, bar);
  assert.ok(bar.scrollLeft < right, 'near the left end');
  h.pane(3).grip.fire('dragend', payload());
  button(h, 't1').fire('dragstart', payload());
  const left = bar.scrollLeft;
  over(495);
  assert.ok(bar.scrollLeft > left, 'a tab dragged too');
  button(h, 't1').fire('dragend', payload());
  Object.assign(bar, { scrollWidth: 300 });
  assert.equal(bar.fire('wheel', { deltaY: 60, deltaX: 0 }).defaultPrevented, false, 'nothing to scroll');

  const seen = [];
  for (const tab of h.ws.tabs) tab.button.scrollIntoView = options => seen.push([tab.key, options]);
  h.ws.activate('t2');
  assert.deepEqual(seen, [['t2', { inline: 'nearest', block: 'nearest' }]]);
  await h.relist();
  assert.equal(seen.length, 1, 'a listing that changes nothing scrolls nothing');
  button(h, 't2').fire('dblclick');
  editor(h).value = 'A much longer name';
  h.key('Enter');
  await settle();
  assert.deepEqual(seen.at(-1), ['t2', { inline: 'nearest', block: 'nearest' }]);
  const count = seen.length;
  await remote(h, tabs => tabs.order('t2', 't1', 'builder'));
  assert.equal(seen.length, count + 1, 'the tab on screen moved');
});
