// Context menus in the window: a real Workspace on a fake page (support.mjs windowHarness). Which
// gesture opens which menu, what the items do when the pane changed behind the open menu, the
// clipboard and IME rules, the tab menu, the pane list and its peek, and Clear screen.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';

import { byAgent, held, pane, settle, sharing, windowHarness, withGlobals } from './support.mjs';

const agentPane = (id, extra = {}) => pane({ id, run: 'run-' + id, createdBy: 'agent', createdByAgent: 'builder', ...extra });
const body = (h, id = 3) => h.term(id).textarea;
const title = (h, id = 3) => h.pane(id).titleEl;
const rowNode = (h, id) => h.doc.querySelector('#side-tree').querySelectorAll('[role="treeitem"]').find(node => node.dataset.pane === String(id));
const groupNode = (h, key) => h.doc.querySelector('#side-tree').querySelectorAll('[role="treeitem"]').find(node => node.dataset.key === key);
const tabButton = (h, label) => h.ws.tabs.find(tab => tab.parts.label.textContent === label).button;
/** What a press puts off until the browser has moved the focus (the harness has its own clock). */
const afterPress = t => t.mock.timers.tick(1);
const sent = h => h.inputs.map(each => [each.id, each.data, each.generation, each.run]);
const asks = h => h.controls.map(each => [each.name, each.id, ...each.args]);
const nothingSent = h => { assert.deepEqual([h.controls.length, h.inputs.length, h.closes.length, h.opens.length, h.renames.length], [0, 0, 0, 0, 0]); };
/** Choose an item by pointer, by id; a submenu item through its parent. */
const choose = (h, id, parent) => { if (parent) h.item(parent).press(); const node = h.item(id); assert.ok(node, `no item ${id}`); node.press(); };

// ---- entry points ----

test('a secondary click opens one menu per place, where the pointer is, and changes nothing on the server', async t => {
  const h = await windowHarness(t, [pane(held), pane({ id: 4, run: 'run-4', status: 'exited' }), agentPane(5, { group: 'lab' })]);
  const places = [
    [() => body(h), 'Pane 3 terminal actions', 'copy'],
    [() => title(h), 'Pane 3 actions', 'rename'],
    [() => h.pane(4).endedText, 'Pane 4 ended actions', 'save'],
    [() => tabButton(h, 'lab'), 'Tab lab actions', 'renameTab'],
    [() => rowNode(h, 5), 'Pane 5 actions', 'go'],
    [() => groupNode(h, 'k:shell').firstElementChild, 'Group Shell actions', 'collapse'],
  ];
  for (const [target, label, first] of places) {
    const event = target().rightClick(61, 72);
    assert.equal(event.defaultPrevented, true, label);
    assert.equal(h.menus().length, 1, label);
    assert.equal(h.menu().getAttribute('aria-label'), label);
    assert.equal(h.items()[0].dataset.item, first, label);
    assert.deepEqual([h.menu().style.left, h.menu().style.top], ['61px', '72px'], label);
    assert.ok(h.menu().contains(h.doc.activeElement), label + ': focus in the menu');
    h.key('Escape');
    assert.equal(h.menus().length, 0, label);
  }
  assert.equal(h.ws.activeKey, 'main', 'a right-click on a tab or a row goes nowhere');
  nothingSent(h);
});

test('the context key and Shift+F10 open the menu of the focused control and Escape returns to it', async t => {
  const h = await windowHarness(t, [pane(held), pane({ id: 4, run: 'run-4', status: 'exited' })]);
  await h.relist(); // the ended strip comes with the next listing
  const three = h.pane(3);
  const four = h.pane(4);
  const places = [
    ...[three.titleEl, three.renameBtn, three.ownerBtn, three.shareBtn, three.lockBtn, three.logBtn, three.moveSel, three.closeBtn].map(node => [() => node, 'Pane 3 actions']),
    ...[four.reopenBtn, four.endedSave, four.endedClose].map(node => [() => node, 'Pane 4 ended actions']),
    [() => tabButton(h, 'Main'), 'Tab Main actions'],
    [() => rowNode(h, 3), 'Pane 3 actions'],
    [() => groupNode(h, 'k:shell'), 'Group Shell actions'],
  ];
  for (const [place, label] of places) {
    for (const [key, init] of [['ContextMenu', {}], ['F10', { shiftKey: true }]]) {
      const node = place();
      node.focus();
      assert.ok(h.doc.activeElement === node, `${label} ${key}: it takes the focus`);
      const event = h.key(key, init);
      assert.equal(event.defaultPrevented, true, `${label} ${key}`);
      assert.equal(h.menus().length, 1, `${label} ${key}`);
      assert.equal(h.menu().getAttribute('aria-label'), label);
      h.key('Escape');
      assert.equal(h.menus().length, 0);
      const same = node.dataset.key ? h.doc.activeElement.dataset.key === node.dataset.key : h.doc.activeElement === node;
      assert.ok(same, `${label} ${key}: the focus is back`);
    }
  }
  nothingSent(h);
});

test('in a terminal only the context key opens the menu; Shift+F10 reaches the shell once', async t => {
  const h = await windowHarness(t, [pane(held)]);
  body(h).focus();
  assert.equal(h.key('ContextMenu').defaultPrevented, true);
  assert.equal(h.menu().getAttribute('aria-label'), 'Pane 3 terminal actions');
  h.key('Escape');
  assert.equal(h.doc.activeElement, body(h));
  h.key('F10', { shiftKey: true });
  // Where the platform also sends a contextmenu for the key, it opens nothing either.
  assert.equal(body(h).fire('contextmenu').defaultPrevented, false);
  assert.equal(h.menus().length, 0);
  await h.tick();
  assert.deepEqual(sent(h), [[3, '\x1b[21;2~', 4, 'run-3']]);
});

test('a key gesture opens one menu even if the platform sends a contextmenu after it', async t => {
  const h = await windowHarness(t, [pane(held)]);
  const tab = tabButton(h, 'Main');
  tab.focus();
  h.key('ContextMenu');
  const first = h.menus()[0];
  assert.equal(h.doc.activeElement.fire('contextmenu').defaultPrevented, true);
  assert.equal(h.menus().length, 1);
  assert.equal(h.menus()[0], first);
  h.key('Escape');
  tab.focus();
  h.key('F10', { shiftKey: true });
  h.ws.closeMenu();
  assert.equal(tab.fire('contextmenu').defaultPrevented, true, 'the late twin of the key is dropped');
  assert.equal(h.menus().length, 0);
  assert.equal(tab.rightClick().defaultPrevented, true, 'a later click is its own gesture');
  assert.equal(h.menus().length, 1);
});

test('Shift and a secondary click, and fields being edited, keep the browser\'s own menu', async t => {
  const h = await windowHarness(t, [pane({ ...held, dirty: true }), pane({ id: 6, run: 'run-6', kind: 'can' })]);
  for (const node of [body(h), title(h), tabButton(h, 'Main'), rowNode(h, 3)]) {
    assert.equal(node.rightClick(5, 5, { shiftKey: true }).defaultPrevented, false);
    assert.equal(h.menus().length, 0);
  }
  h.pane(3).startRename();
  const field = h.pane(3).renameInput;
  assert.equal(field.rightClick().defaultPrevented, false);
  field.focus();
  assert.equal(h.key('F10', { shiftKey: true }).defaultPrevented, false);
  assert.equal(h.key('ContextMenu').defaultPrevented, false);
  h.pane(3).finishRename(false);
  h.pane(3).askRelease();
  const question = h.pane(3).releaseAsk;
  assert.equal(question.rightClick().defaultPrevented, false);
  question.querySelector('button').focus();
  assert.equal(h.key('ContextMenu').defaultPrevented, false);
  h.pane(3).cancelRelease();
  for (const id of ['find-query', 'kind']) assert.equal(h.doc.querySelector('#' + id).rightClick().defaultPrevented, false, id);
  assert.equal(body(h, 6).rightClick(5, 5, { shiftKey: true }).defaultPrevented, false, 'a capture too');
  assert.equal(h.menus().length, 0);
});

test('while an IME composes, a secondary click and the context key are left to the browser', async t => {
  const h = await windowHarness(t, [pane(held)]);
  const field = body(h);
  field.focus();
  field.fire('compositionstart');
  assert.equal(h.key('ContextMenu', { keyCode: 229 }).defaultPrevented, false);
  assert.equal(h.key('ContextMenu', { isComposing: true }).defaultPrevented, false);
  assert.equal(field.rightClick().defaultPrevented, false);
  // The press ends the composition before the contextmenu arrives: still the same gesture.
  field.fire('pointerdown', { button: 2 });
  field.fire('compositionend', { data: '한' });
  assert.equal(field.fire('contextmenu').defaultPrevented, false);
  assert.equal(h.menus().length, 0);
  assert.equal(field.rightClick().defaultPrevented, true, 'the next click is not');
  assert.equal(h.menus().length, 1);
});

test('a secondary press on the header starts no delayed focus; a plain one still does', async t => {
  const h = await windowHarness(t, [pane(held)]);
  const log = h.doc.querySelector('#find');
  log.focus();
  for (const init of [{ button: 2 }, { button: 0, ctrlKey: true }]) {
    assert.equal(title(h).fire('mousedown', init).defaultPrevented, true, 'nor does the browser move it');
  }
  afterPress(t);
  assert.equal(h.doc.activeElement, log);
  title(h).fire('mousedown', { button: 0 });
  afterPress(t);
  assert.equal(h.doc.activeElement, body(h));
});

// ---- an open menu and the rest of the window ----

test('one menu at a time; a closed pane, another tab, a hidden or signed-out window close it; its listeners go', async t => {
  const h = await windowHarness(t, [pane(held), pane({ id: 4, run: 'run-4' }), agentPane(5, { group: 'lab' })]);
  const count = () => h.doc.listeners.length + h.win.listeners.length;
  const before = count();
  body(h).rightClick();
  title(h, 4).rightClick();
  assert.equal(h.menus().length, 1);
  assert.equal(h.menu().getAttribute('aria-label'), 'Pane 4 actions');
  await h.relist(records => records.filter(record => record.id !== 4));
  assert.equal(h.menus().length, 0, 'its pane is gone');
  for (const [name, end] of [
    ['tab', () => h.ws.activate('t1')], ['hidden', () => { h.doc.hidden = true; h.doc.listeners.filter(each => each.type === 'visibilitychange').forEach(each => each.listener({})); h.doc.hidden = false; }],
    ['finder', () => h.ws.openFinder()], ['auth', () => h.ws.authFailed()],
  ]) {
    h.ws.closeFinder(false);
    tabButton(h, 'Main').rightClick();
    assert.equal(h.menus().length, 1, name);
    end();
    assert.equal(h.menus().length, 0, name);
  }
  assert.equal(count(), before);
});

test('an open menu has the keyboard: no workspace shortcut runs behind it', async t => {
  const h = await windowHarness(t, [pane(), agentPane(5, { group: 'lab' })]);
  tabButton(h, 'Main').rightClick();
  assert.ok(h.menu().contains(h.doc.activeElement));
  for (const [key, code] of [['Enter', 'Enter'], ['X', 'KeyX'], ['L', 'KeyL'], ['F', 'KeyF'], ['B', 'KeyB'], ['}', 'BracketRight']]) {
    const event = h.key(key, { code, ctrlKey: true, shiftKey: true });
    assert.equal(event.defaultPrevented, true, key + ': nor the browser\'s');
    assert.equal(h.menus().length, 1, key);
  }
  await settle();
  nothingSent(h);
  assert.equal(h.ws.activeKey, 'main');
  assert.ok(!h.ws.finder);
  assert.equal(h.pane(3).logView.visible, false);
  h.key('Escape');
  h.key('F', { code: 'KeyF', ctrlKey: true, shiftKey: true });
  assert.ok(h.ws.finder, 'and they work again after it');
});

// ---- input commands ----

test('the command names the state, and the menu and the ⌨ button agree', async t => {
  for (const [state, id] of [[{}, 'take'], [held, 'release'], [byAgent, 'take'], [{ ...sharing, ...byAgent }, 'take'], [{ status: 'starting' }, 'take'], [{ status: 'exited' }, 'take']]) {
    await t.test(JSON.stringify(state), async t => {
      const h = await windowHarness(t, [pane(state)]);
      for (const open of [() => body(h).rightClick(), () => title(h).rightClick(), () => rowNode(h, 3).rightClick()]) {
        open();
        assert.equal(h.off(id), h.pane(3).ownerBtn.disabled);
      }
      nothingSent(h);
    });
  }
});

test('Take sends the run only, also when the control changed while the menu was open, and then has the focus', async t => {
  const h = await windowHarness(t, [pane()]);
  body(h).rightClick();
  await h.relist({ ...byAgent, controlRevision: 6 });
  choose(h, 'take');
  await settle();
  assert.deepEqual(asks(h), [['take', 3, { run: 'run-3' }]]);
  h.controls[0].resolve(pane({ ...held, controlRevision: 7 }));
  await settle();
  assert.equal(h.pane(3).ownerBtn.textContent, '⌨ you');
  assert.equal(h.doc.activeElement, body(h));
});

test('Release releases only the lease it was shown for: never a take, never a newer lease', async t => {
  for (const [name, change] of [
    ['an agent forced a take', { ...byAgent, controlRevision: 2 }],
    ['sharing was turned on', { ...sharing, owner: null, generation: 5, controlRevision: 2 }],
    ['lost and taken again', { ...held, generation: 6, controlRevision: 3 }],
    ['another run', { ...held, run: 'run-9' }],
  ]) {
    await t.test(name, async t => {
      const h = await windowHarness(t, [pane(held)]);
      title(h).rightClick();
      await h.relist(change);
      choose(h, 'release');
      await settle();
      nothingSent(h);
      assert.match(h.notes().join('\n'), /nothing was (released|done)/);
    });
  }
});

test('Release on a line you typed asks first: ready, keep the draft flag, or cancel', async t => {
  for (const [button, expected] of [[0, [{ ready: true }]], [1, [{ ready: false }]], [2, []]]) await t.test(`answer ${button}`, async t => {
    const h = await windowHarness(t, [pane({ ...held, dirty: true, inputRevision: 9 })]);
    body(h).rightClick();
    choose(h, 'release');
    await settle();
    const question = h.pane(3).releaseAsk;
    assert.ok(question);
    assert.ok(question.contains(h.doc.activeElement), 'the question has the focus');
    title(h).rightClick();
    assert.equal(h.off('release'), true, 'and nothing is asked twice');
    assert.equal(h.off('share'), true);
    h.key('Escape');
    question.querySelectorAll('button')[button].press();
    await settle();
    assert.deepEqual(h.controls.map(each => each.args[1]), expected);
    if (expected.length) assert.deepEqual([h.controls[0].args[0].generation, h.controls[0].args[0].run], [4, 'run-3']);
    for (const each of h.controls) each.resolve(pane({ generation: 5, controlRevision: 1 }));
    await settle();
  });
});

test('Share and Lock send the state shown, never the opposite of what it became', async t => {
  for (const [item, name, field, from] of [['share', 'share', 'shared', {}], ['share', 'share', 'shared', sharing], ['lock', 'guard', 'guarded', {}], ['lock', 'guard', 'guarded', { guarded: true }]]) {
    await t.test(`${item} from ${!!from[field]}`, async t => {
      const h = await windowHarness(t, [pane(from)]);
      const on = !from[field];
      title(h).rightClick();
      assert.equal(h.item(item).getAttribute('aria-checked'), String(!on));
      await h.relist({ ...(field === 'shared' ? (on ? sharing : { shared: false, shareEpoch: null }) : { guarded: on }), controlRevision: 4 });
      choose(h, item);
      await settle();
      assert.deepEqual(asks(h), [[name, 3, on, { run: 'run-3' }]]);
    });
  }
});

test('while one change waits, the menu offers no second one; a refusal is said once', async t => {
  const h = await windowHarness(t, [pane()]);
  title(h).rightClick();
  choose(h, 'share');
  await settle();
  for (const open of [() => title(h).rightClick(), () => body(h).rightClick()]) {
    open();
    for (const id of ['take', 'share', 'lock', 'paste']) if (h.item(id)) assert.equal(h.off(id), true, id);
    h.item('take').press();
  }
  // A menu opened before the change started: its items are checked again when pressed.
  h.key('Escape');
  h.controls[0].reject(Object.assign(new Error('changed'), { status: 409, reason: 'stale_control' }));
  await settle();
  assert.equal(h.notes().filter(text => /could not share input/.test(text)).length, 1);
  title(h).rightClick();
  assert.equal(h.off('share'), false);
  h.ws.takeInput(3);
  await settle();
  choose(h, 'lock');
  await settle();
  assert.deepEqual(asks(h).map(([name]) => name), ['share', 'take'], 'pressed while a take waits: not sent');
});

test('the same number in another run, or a pane that closed, gets no command at all', async t => {
  for (const id of ['take', 'share', 'lock', 'rename', 'save', 'close', 'log']) {
    await t.test(id, async t => {
      const h = await windowHarness(t, [pane(), pane({ id: 4, run: 'run-4' })]);
      title(h).rightClick();
      await h.relist({ run: 'run-9' });
      choose(h, id);
      await settle();
      nothingSent(h);
      assert.deepEqual(h.asked, []);
      assert.equal(h.pane(3).renaming ?? false, false);
      assert.match(h.notes().join('\n'), /Pane #3 was closed or restarted; nothing was done/);
    });
  }
});

// ---- head, ended strip ----

test('head: Rename edits in place, Full log opens and closes the log, Close asks as × does', async t => {
  const h = await windowHarness(t, [pane(held)]);
  title(h).rightClick();
  choose(h, 'rename');
  assert.equal(h.doc.activeElement, h.pane(3).renameInput);
  h.pane(3).finishRename(false);
  title(h).rightClick();
  assert.equal(h.item('log').getAttribute('aria-checked'), 'false');
  choose(h, 'log');
  assert.equal(h.pane(3).logView.visible, true);
  assert.equal(h.doc.activeElement, h.pane(3).logView.scroller);
  title(h).rightClick();
  assert.equal(h.item('log').getAttribute('aria-checked'), 'true');
  choose(h, 'log');
  assert.equal(h.pane(3).logView.visible, false);
  let saved = 0;
  h.pane(3).logView.saveText.click = () => { saved++; };
  title(h).rightClick();
  choose(h, 'save');
  assert.equal(saved, 1);
  h.confirm = false;
  h.pane(3).closeBtn.focus();
  h.key('ContextMenu');
  choose(h, 'close');
  await settle();
  assert.deepEqual(h.asked, ['Close pane #3 and end its process?']);
  assert.deepEqual(h.closes, []);
  assert.equal(h.doc.activeElement, h.pane(3).closeBtn);
  h.confirm = true;
  title(h).rightClick();
  choose(h, 'close');
  await settle();
  assert.deepEqual(h.closes, [3]);
  assert.equal(h.pane(3), undefined);
});

test('ended strip: Reopen starts one new session in its place; a document has none', async t => {
  const h = await windowHarness(t, [pane({ status: 'exited' }), pane({ id: 6, run: 'run-6', kind: 'doc', status: 'error' })]);
  h.pane(6).ended.rightClick();
  assert.equal(h.item('reopen'), null);
  h.pane(3).ended.rightClick();
  choose(h, 'reopen');
  h.pane(3)?.ended.rightClick();
  if (h.item('reopen')) choose(h, 'reopen');
  await settle();
  assert.equal(h.opens.length, 1, 'pressed again while it opens: still one');
  assert.deepEqual(h.closes, [3]);
});

test('swap and move: from the submenu, as the ⇄ select does it; the panes and connections stay', async t => {
  const h = await windowHarness(t, [pane(held), pane({ id: 4, run: 'run-4', name: 'boot' }), agentPane(5, { group: 'lab' })]);
  const views = [3, 4].map(id => h.pane(id));
  const order = () => h.ws.tab.page.querySelectorAll('.pane').map(node => Number(node.dataset.pane));
  const before = order();
  title(h).rightClick();
  h.item('move').press();
  const choices = h.menus()[0].querySelectorAll('.menu')[1];
  assert.deepEqual(h.labels(choices), ['Swap with #4 boot', 'Move to lab', 'Move to a new tab']);
  assert.deepEqual(h.pane(3).moveSel.children.slice(1).flatMap(node => (node.children.length ? node.children : [node])).map(node => node.textContent), ['swap with #4 boot', 'move to lab', 'move to a new tab'], 'the same choices');
  choose(h, 'swap:4');
  assert.deepEqual(order(), [...before].reverse());
  assert.deepEqual(h.moves, [], 'a swap is this window\'s own');
  title(h).rightClick();
  choose(h, 'tab:t1', 'move');
  await settle();
  assert.deepEqual(h.moves, [[3, { tab: 't1' }]]);
  assert.equal(h.ws.tabOf(3).key, 't1');
  assert.equal(h.ws.activeKey, 't1', 'it goes along, as from the select');
  assert.ok(h.pane(3) === views[0] && h.pane(4) === views[1], 'the same panes');
  nothingSent(h);
});

test('swap and move from inside the pane: a terminal, an ended pane\'s strip, its log and a document', async t => {
  const h = await windowHarness(t, [pane(held), pane({ id: 4, run: 'run-4', status: 'exited' }), docPane(6), agentPane(5, { group: 'lab' })]);
  await h.relist();
  h.showDoc(6, '# Report');
  const order = () => h.ws.tabs[0].page.querySelectorAll('.pane').map(node => Number(node.dataset.pane));
  const places = { terminal: [3, () => body(h)], ended: [4, () => h.pane(4).endedText], document: [6, () => h.pane(6).docView.mdRoot] };
  for (const [name, [id, target]] of Object.entries(places)) {
    const other = id === 3 ? 4 : 3;
    const before = order();
    target().rightClick();
    choose(h, 'swap:' + other, 'move');
    assert.deepEqual(order(), before.map(each => (each === id ? other : each === other ? id : each)), name);
  }
  assert.deepEqual(h.moves, []);
  h.pane(3).toggleLog(true);
  h.pane(3).logView.scroller.rightClick();
  choose(h, 'tab:t1', 'move');
  await settle();
  body(h, 5).rightClick();
  choose(h, 'tab:new', 'move');
  await settle();
  assert.deepEqual(h.moves, [[3, { tab: 't1' }], [5, { newTab: {} }]]);
  nothingSent(h);
});

test('swap and move: a target that left, or a pane that moved meanwhile, moves nothing', async t => {
  const h = await windowHarness(t, [pane(held), pane({ id: 4, run: 'run-4' }), agentPane(5, { group: 'lab' })]);
  const open = id => { title(h).rightClick(); h.item('move').press(); return h.item(id); };
  let item = open('swap:4');
  h.ws.tabOf(4); // still here
  await h.relist({ id: 4, run: 'run-9' });
  const tree = JSON.stringify(h.ws.tab.tree);
  item.press();
  assert.equal(JSON.stringify(h.ws.tab.tree), tree, 'another run under that number');
  item = open('tab:t1');
  await h.relist(records => records.filter(record => record.id !== 5));
  if (item.isConnected) item.press();
  assert.equal(h.ws.tabOf(3).key, 'main', 'its tab went away');
  assert.equal(h.ws.tabs.length, 1);
  nothingSent(h);
});

// ---- clipboard ----

test('Copy writes the selection of the moment the menu opened, and nothing is typed', async t => {
  const h = await windowHarness(t, [pane(held)]);
  const term = h.term(3);
  body(h).rightClick();
  assert.equal(h.off('copy'), true);
  h.key('Escape');
  term.word = 'make'; // xterm picks the word under the pointer before the menu is built
  body(h).rightClick();
  assert.equal(h.off('copy'), false);
  term.selection = 'changed since';
  choose(h, 'copy');
  await settle();
  assert.deepEqual(h.clipboard.written, ['make']);
  assert.equal(h.doc.activeElement, body(h), 'and the terminal has the keyboard');
  assert.deepEqual(h.inputs, []);
});

test('Paste starts with the press, under the lease or the share epoch, and is sent exactly once', async t => {
  for (const [state, generation] of [[held, 4], [{ ...sharing, ...byAgent }, 4], [{ ...sharing, shareEpoch: 8 }, 8]]) {
    await t.test(JSON.stringify(state), async t => {
      const h = await windowHarness(t, [pane(state)]);
      body(h).rightClick();
      assert.equal(h.clipboard.reads, 0, 'opening reads nothing');
      h.item('paste').press();
      assert.equal(h.clipboard.reads, 1, 'read inside the press');
      await settle();
      await h.tick();
      assert.deepEqual(sent(h), [[3, 'echo hi', generation, 'run-3']]);
      assert.equal(h.doc.activeElement, body(h));
      nothingSent({ ...h, inputs: [] });
    });
  }
});

test('Paste by Enter is one paste too', async t => {
  const h = await windowHarness(t, [pane(held)]);
  body(h).focus();
  h.key('ContextMenu');
  h.key('End');
  for (let i = 0; h.doc.activeElement.dataset.item !== 'paste' && i < 20; i++) h.key('ArrowUp');
  h.key('Enter');
  h.doc.activeElement.fire('keyup', { key: 'Enter' });
  await settle();
  await h.tick();
  assert.deepEqual(sent(h), [[3, 'echo hi', 4, 'run-3']]);
});

test('Paste is not sent when the pane changed hands, restarted or closed before the text arrived', async t => {
  const big = 'y'.repeat(20_000);
  for (const [name, change, expected] of [
    ['an agent took input', { ...byAgent, controlRevision: 2 }, 0],
    ['lost and taken again', { ...held, generation: 6, controlRevision: 3 }, 0],
    ['another run', { ...held, run: 'run-9' }, 0],
    ['sharing turned on over the same lease', { ...sharing, owner: null, generation: 5, controlRevision: 2 }, 1],
  ]) {
    await t.test(name, async t => {
      const h = await windowHarness(t, [pane(held)]);
      let arrive;
      h.clipboard.read = () => new Promise(resolve => { arrive = resolve; });
      body(h).rightClick();
      choose(h, 'paste');
      await h.relist(change);
      arrive('rm -rf build');
      await settle();
      await h.tick();
      assert.equal(h.inputs.length, expected);
      if (!expected) assert.match(h.notes().join('\n'), /discarded/);
    });
  }
  await t.test('the pane closed', async t => {
    const h = await windowHarness(t, [pane(held), pane({ id: 4, run: 'run-4', ...held })]);
    let arrive;
    h.clipboard.read = () => new Promise(resolve => { arrive = resolve; });
    body(h).rightClick();
    choose(h, 'paste');
    await h.relist(records => records.filter(record => record.id !== 3));
    arrive('rm -rf build');
    await settle();
    await h.tick();
    assert.deepEqual(h.inputs, [], 'nor does another pane get it');
  });
  for (const answer of ['change', false, true]) {
    await t.test(`the large-paste question: ${answer}`, async t => {
      const h = await windowHarness(t, [pane(held)]);
      h.clipboard.text = big;
      h.confirm = () => { if (answer === 'change') h.pane(3).update(pane({ ...held, generation: 9, controlRevision: 9 })); return answer !== false; };
      body(h).rightClick();
      choose(h, 'paste');
      await settle();
      await h.tick();
      assert.equal(h.asked.length, 1);
      assert.equal(h.inputs.length, answer === true ? 1 : 0, String(answer));
    });
  }
});

test('Paste without input is disabled and reads nothing; losing input while the menu is open sends nothing', async t => {
  const h = await windowHarness(t, [pane(byAgent)]);
  body(h).rightClick();
  assert.equal(h.off('paste'), true);
  h.item('paste').press();
  assert.equal(h.menus().length, 1);
  assert.ok(h.item('take'), 'the command that gives it is in the same menu');
  h.key('Escape');
  await h.relist({ ...held, generation: 6, controlRevision: 2 });
  body(h).rightClick();
  assert.equal(h.off('paste'), false);
  await h.relist({ ...byAgent, generation: 7, controlRevision: 3 });
  choose(h, 'paste');
  await settle();
  await h.tick();
  assert.equal(h.clipboard.reads, 0);
  assert.deepEqual(h.inputs, []);
});

test('a clipboard that is missing, refuses, throws or is empty types nothing and says so; nothing is left rejected', async t => {
  const rejected = [];
  const watch = reason => rejected.push(reason);
  process.on('unhandledRejection', watch);
  t.after(() => process.off('unhandledRejection', watch));
  const refuse = async () => { throw new DOMException('no', 'NotAllowedError'); };
  for (const [name, clipboard, pasteText, copyText] of [
    ['missing', undefined, /clipboard.*Cmd\+V/s, /could not copy/i],
    ['refused', { readText: refuse, writeText: refuse }, /clipboard.*Cmd\+V/s, /could not copy/i],
    ['throws', { readText() { throw new Error('no'); }, writeText() { throw new Error('no'); } }, /clipboard.*Cmd\+V/s, /could not copy/i],
    ['empty', { readText: async () => '', writeText: async () => {} }, /no text/, null],
  ]) {
    await t.test(name, async t => {
      const h = await windowHarness(t, [pane(held)]);
      h.setClipboard(clipboard);
      h.term(3).word = 'make';
      body(h).rightClick();
      choose(h, 'paste');
      await settle();
      assert.equal(h.notes().length, 1);
      assert.match(h.notes()[0], pasteText);
      body(h).rightClick();
      choose(h, 'copy');
      await settle();
      assert.equal(h.notes().length, copyText ? 2 : 1);
      if (copyText) assert.match(h.notes()[1], copyText);
      // The keyboard shortcuts go the same way and stay quiet, as before.
      body(h).focus();
      h.key('V', { ctrlKey: true, shiftKey: true });
      h.key('C', { ctrlKey: true, shiftKey: true });
      await h.tick();
      assert.deepEqual(h.inputs, []);
    });
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(rejected, []);
});

test('after the menu closes the xterm helper is back at the cursor, empty, and typing goes on', async t => {
  const h = await windowHarness(t, [pane(held)]);
  h.term(3).word = 'make';
  const { style } = body(h);
  const before = { ...style };
  body(h).rightClick(300, 200);
  assert.deepEqual({ ...style }, before, 'xterm had moved it under the pointer');
  h.key('Escape');
  assert.equal(body(h).value, '');
  h.key('l');
  h.key('s');
  await h.tick();
  assert.deepEqual(sent(h).map(([, data]) => data), ['ls']);
  assert.equal(body(h).rightClick(10, 10).defaultPrevented, true);
  h.key('Escape');
  body(h).rightClick(300, 200, { shiftKey: true });
  assert.equal(style.zIndex, '1000', 'for the browser\'s own menu xterm\'s work is left alone');
});

test('Select all, Scroll to latest and Clear screen act on this window\'s terminal only', async t => {
  const h = await windowHarness(t, [pane(byAgent)]);
  const view = h.pane(3);
  view.output('one\r\ntwo\r\n$ ', { first: true });
  const lines = view.store.length;
  const raw = view.store.rawText();
  h.term(3).calls.length = 0; // the first layout scrolled
  body(h).rightClick();
  const note = h.doc.getElementById(h.item('clear').getAttribute('aria-describedby'));
  assert.equal(note.textContent, 'Full log keeps the output (up to its limit)');
  choose(h, 'selectAll');
  body(h).rightClick();
  choose(h, 'latest');
  body(h).rightClick();
  choose(h, 'clear');
  await settle();
  await h.tick();
  assert.deepEqual(h.term(3).calls, ['selectAll', 'scrollToBottom', 'clear']);
  assert.equal(h.term(3).selection, '', 'no highlight of what is gone');
  nothingSent(h);
  assert.deepEqual(h.asked, []);
  assert.deepEqual([view.store.length, view.store.rawText()], [lines, raw], 'the log is whole');
  view.output('three\r\n', {});
  assert.deepEqual(h.term(3).lines, ['three\r\n'], 'later output is drawn');
  assert.equal(h.doc.activeElement, body(h));
  h.term(3).buffer.active.type = 'alternate';
  body(h).rightClick();
  assert.equal(h.off('clear'), true);
});

// ---- tabs ----

test('tab menu: the count, its words, the confirmed list, and only finished agent panes of that tab', async t => {
  const h = await windowHarness(t, [pane(), agentPane(5, { group: 'lab', status: 'exited', name: 'old' }), agentPane(6, { group: 'lab' }), pane({ id: 7, run: 'run-7', group: 'lab', status: 'exited' }), agentPane(8, { group: 'lab', status: 'error' })]);
  const main = tabButton(h, 'Main');
  main.rightClick();
  assert.deepEqual(h.labels(), ['Rename tab', 'Move tab left', 'Move tab right', 'Close finished agent panes (0)', 'Delete tab']);
  assert.equal(['renameTab', 'moveTabLeft', 'moveTabRight', 'closeFinished', 'deleteTab'].every(id => h.off(id)), true);
  assert.equal(h.item('closeFinished').title, 'No exited or failed agent panes in this tab');
  assert.match(h.item('deleteTab').textContent, /The main tab stays/);
  assert.equal(h.doc.activeElement, h.menu(), 'the menu itself has the focus');
  h.key('Tab');
  assert.equal(h.doc.activeElement, main);
  const lab = tabButton(h, 'lab');
  lab.rightClick();
  assert.deepEqual(h.labels(), ['Rename tab', 'Move tab left', 'Move tab right', 'Close finished agent panes (2)', 'Delete tab']);
  assert.equal(h.ws.activeKey, 'main');
  h.confirm = false;
  choose(h, 'closeFinished');
  await settle();
  assert.deepEqual(h.asked, ['Close 2 finished agent panes in tab lab?\n\n#5 old (exited, builder)\n#8 zsh (error, builder)']);
  assert.deepEqual(h.closes, []);
  h.confirm = true;
  lab.rightClick();
  choose(h, 'closeFinished');
  await settle();
  assert.deepEqual(h.closes, [5, 8]);
  assert.deepEqual(h.expected, ['run-5', 'run-8'].map(run => ({ instance: 'loom-1', run, tab: 't1' })), 'only as they were confirmed');
  assert.match(h.notes().at(-1), /Closed 2 finished agent panes\./);
});

test('tab menu: counts again when pressed, keeps a pane that moved or restarted since, and drops an emptied tab', async t => {
  const h = await windowHarness(t, [pane(), agentPane(5, { group: 'lab', status: 'exited' }), agentPane(6, { group: 'lab', status: 'exited' }), agentPane(8, { group: 'lab', status: 'exited' })]);
  const close = h.ws.api.close;
  h.ws.api.close = async id => {
    if (id === h.first) return close(id);
    h.first = id;
    await close(id);
    // While the first is being closed, one moves away and one starts again.
    const rest = [5, 6, 8].filter(each => each !== id);
    await h.ws.moveToTab(rest[0], 'main');
    h.pane(rest[1]).update({ run: 'again', status: 'running' });
  };
  tabButton(h, 'lab').rightClick();
  choose(h, 'closeFinished');
  await settle();
  assert.equal(h.closes.length, 1);
  assert.match(h.notes().at(-1), /Closed 1 finished agent pane; not closed: .*changed, kept.*changed, kept/);
  h.ws.api.close = close;
  // The tab goes with its last pane, and a menu of a tab that is gone does nothing.
  const left = h.ws.members(h.ws.tabs.find(tab => tab.group === 'lab')).map(view => view.id);
  tabButton(h, 'lab').rightClick();
  await h.relist(records => records.filter(record => !left.includes(record.id)));
  assert.equal(h.menus().length, 0);
  assert.deepEqual(h.ws.tabs.map(tab => tab.key), ['main']);
});

// ---- pane list ----

test('list: a row goes, renames, swaps, takes and locks its pane without first opening its tab', async t => {
  const h = await windowHarness(t, [pane(), agentPane(5, { group: 'lab', ...byAgent }), agentPane(6, { group: 'lab' })]);
  rowNode(h, 5).rightClick();
  choose(h, 'lock');
  await settle();
  assert.deepEqual(asks(h), [['guard', 5, true, { run: 'run-5' }]]);
  assert.equal(h.ws.activeKey, 'main', 'Lock is done from the list');
  assert.equal(h.doc.activeElement.dataset.pane, '5', 'where the focus stays');
  h.controls[0].resolve(agentPane(5, { group: 'lab', ...byAgent, guarded: true, controlRevision: 1 }));
  await settle();
  rowNode(h, 5).rightClick();
  choose(h, 'swap:6', 'move');
  assert.equal(h.ws.activeKey, 'main');
  rowNode(h, 5).rightClick();
  choose(h, 'take');
  await settle();
  assert.deepEqual(asks(h)[1], ['take', 5, { run: 'run-5' }]);
  h.controls[1].resolve(agentPane(5, { group: 'lab', ...held, controlRevision: 2 }));
  await settle();
  assert.equal(h.ws.activeKey, 't1', 'then to the pane');
  assert.equal(h.doc.activeElement, body(h, 5));
  rowNode(h, 3).rightClick();
  choose(h, 'rename');
  assert.equal(h.ws.activeKey, 'main');
  assert.equal(h.doc.activeElement, h.pane(3).renameInput);
  h.pane(3).finishRename(false);
  rowNode(h, 6).rightClick();
  choose(h, 'go');
  assert.equal(h.doc.activeElement, body(h, 6));
});

test('list: Close asks as the pane does, and once more for a document; nothing is deleted before the answer', async t => {
  const h = await windowHarness(t, [pane(), pane({ id: 6, run: 'run-6', kind: 'doc', name: 'report' }), pane({ id: 7, run: 'run-7' })]);
  h.confirm = false;
  rowNode(h, 7).rightClick();
  choose(h, 'close');
  rowNode(h, 6).rightClick();
  choose(h, 'close');
  await settle();
  assert.deepEqual(h.asked.length, 2);
  assert.equal(h.asked[0], 'Close pane #7 and end its process?');
  assert.match(h.asked[1], /#6.*report/);
  assert.deepEqual(h.closes, []);
  assert.equal(h.doc.activeElement.dataset.pane, '6');
  h.confirm = true;
  rowNode(h, 6).rightClick();
  choose(h, 'close');
  await settle();
  assert.deepEqual(h.closes, [6]);
  h.asked.length = 0;
  await h.relist(records => [...records, pane({ id: 8, run: 'run-8', kind: 'doc' })]);
  title(h, 8).rightClick();
  choose(h, 'close');
  await settle();
  assert.deepEqual(h.asked, [], 'from its own header a document still closes at once');
  assert.deepEqual(h.closes, [6, 8]);
});

test('list: a stale row opens no menu and says so; a group folds to the state shown', async t => {
  const h = await windowHarness(t, [pane(), pane({ id: 4, run: 'run-4' })]);
  const stale = rowNode(h, 4);
  h.pane(4).update({ run: 'run-9' }); // before the list is drawn again
  assert.equal(stale.rightClick().defaultPrevented, false, 'no Loom menu, so the browser keeps its own');
  assert.equal(h.menus().length, 0);
  assert.match(h.notes().at(-1), /was closed or restarted/);
  groupNode(h, 'k:shell').focus();
  h.key('ContextMenu');
  h.ws.toggleGroup('k:shell', true); // folded meanwhile
  choose(h, 'collapse');
  assert.ok(h.ws.side.collapsed.has('k:shell'));
  assert.equal(h.doc.activeElement.dataset.key, 'k:shell');
  h.key('F10', { shiftKey: true });
  assert.deepEqual(h.labels(), ['Expand group']);
  choose(h, 'expand');
  assert.ok(!h.ws.side.collapsed.has('k:shell'));
  // The group's last pane closed behind its menu: nothing is folded.
  await h.relist(records => [...records, pane({ id: 8, run: 'run-8', kind: 'uart' })]);
  groupNode(h, 'k:uart').focus();
  h.key('ContextMenu');
  await h.relist(records => records.filter(record => record.id !== 8));
  if (h.menus().length) choose(h, 'collapse');
  assert.equal(h.ws.side.collapsed.size, 0);
});

test('peek: its menu keeps it open for focus and clicks; a redraw keeps the way back; clicks elsewhere close both', async t => {
  const h = await windowHarness(t, [pane(held), pane({ id: 4, run: 'run-4' })], { wide: false });
  h.ws.goToSidebar();
  assert.equal(h.ws.side.peek, true);
  rowNode(h, 4).focus();
  h.key('ContextMenu');
  assert.equal(h.ws.side.peek, true, 'the focus went to the menu, not away');
  h.item('lock').fire('pointerdown');
  assert.equal(h.ws.side.peek, true);
  await h.relist({ id: 4, name: 'renamed' });
  h.key('Escape');
  assert.equal(h.doc.activeElement, rowNode(h, 4), 'the redrawn row');
  h.key('ContextMenu');
  await h.relist(records => records.filter(record => record.id !== 4));
  assert.equal(h.menus().length, 0);
  assert.ok(h.doc.querySelector('#side-tree').contains(h.doc.activeElement), 'a row is left to go on from');
  rowNode(h, 3).rightClick();
  h.doc.querySelector('#layout').fire('pointerdown');
  assert.equal(h.menus().length, 0);
  assert.equal(h.ws.side.peek, false);
  h.ws.goToSidebar();
  rowNode(h, 3).rightClick();
  choose(h, 'release');
  await settle();
  assert.equal(h.ws.side.peek, false, 'Release is asked for in the pane');
  h.ws.goToSidebar();
  tabButton(h, 'Main').focus();
  h.key('ContextMenu');
  assert.equal(h.ws.side.peek, false, 'another place\'s menu closes the peek, as before');
  assert.equal(h.menus().length, 1);
});

// ---- review 1 ----

/** The ⌨ button off, as the user and a screen reader get it: disabled for good, or aria-disabled while it waits. */
const buttonOff = h => h.pane(3).ownerBtn.disabled || h.pane(3).ownerBtn.getAttribute('aria-disabled') === 'true';

test('fix 1: while an input change or the release question waits, ⌨ is off as the menu\'s command is, and comes back', async t => {
  const agree = (h, off, when) => {
    title(h).rightClick();
    const id = h.item('release') ? 'release' : 'take';
    assert.deepEqual([h.off(id), buttonOff(h)], [off, off], when);
    h.key('Escape');
  };
  for (const answer of ['done', 'refused']) {
    await t.test('share ' + answer, async t => {
      const h = await windowHarness(t, [pane()]);
      agree(h, false, 'before');
      h.pane(3).shareBtn.press();
      agree(h, true, 'waiting');
      h.pane(3).ownerBtn.focus();
      assert.ok(h.doc.activeElement === h.pane(3).ownerBtn, 'it keeps the keyboard while it waits');
      h.pane(3).ownerBtn.press();
      h.key('X', { code: 'KeyX', ctrlKey: true, shiftKey: true });
      await settle();
      assert.deepEqual(asks(h).map(([name]) => name), ['share'], 'neither the button nor its shortcut sends another');
      if (answer === 'done') h.controls[0].resolve(pane({ ...sharing, controlRevision: 1 }));
      else h.controls[0].reject(Object.assign(new Error('no'), { status: 409 }));
      await settle();
      agree(h, false, 'after');
    });
  }
  for (const [at, what] of [[2, 'cancelled'], [0, 'ready']]) {
    await t.test('release question ' + what, async t => {
      const h = await windowHarness(t, [pane({ ...held, dirty: true, inputRevision: 9 })]);
      h.pane(3).ownerBtn.press();
      await settle();
      const question = h.pane(3).releaseAsk;
      assert.ok(question);
      agree(h, true, 'asking');
      question.querySelectorAll('button')[at].press();
      await settle();
      if (at === 0) {
        agree(h, true, 'releasing');
        h.controls[0].resolve(pane({ generation: 5, controlRevision: 1 }));
        await settle();
      }
      agree(h, false, 'after');
    });
  }
  const h = await windowHarness(t, [pane({ status: 'starting' })]);
  agree(h, false, 'starting stays on');
});

test('fix 2: a pane that moved to another tab under its open menu gets no command from it', async t => {
  for (const id of ['lock', 'share', 'take', 'close', 'rename']) {
    await t.test(id, async t => {
      const h = await windowHarness(t, [pane(), agentPane(5, { group: 'lab' }), agentPane(6, { group: 'lab' })]);
      rowNode(h, 5).rightClick();
      const view = h.pane(5);
      h.tabs.move(5, { tab: 'main' }, 'builder');
      await h.relist();
      assert.ok(h.ws.tabOf(5).key === 'main' && h.pane(5) === view);
      choose(h, id);
      await settle();
      nothingSent(h);
      assert.deepEqual(h.asked, []);
      assert.ok(!h.pane(5).renaming);
      assert.match(h.notes().at(-1), /Pane #5 moved to another tab; nothing was done/);
    });
  }
});

test('fix 3: one DELETE per pane while a clean-up waits, from the tab\'s menu and from the pane\'s', async t => {
  const h = await windowHarness(t, [pane(), agentPane(5, { group: 'lab', status: 'exited' }), agentPane(6, { group: 'lab', status: 'exited' }), agentPane(7, { group: 'lab' })]);
  const close = h.ws.api.close;
  const waiting = [];
  const deletes = [];
  h.ws.api.close = id => { deletes.push(id); return new Promise((resolve, reject) => waiting.push({ resolve: () => resolve(close(id)), reject })); };
  const clean = () => { tabButton(h, 'lab').rightClick(); return h.item('closeFinished'); };
  clean().press();
  await settle();
  assert.deepEqual(deletes, [5]);
  // Again at once: both are taken by the first clean-up, the one being deleted and the one to come.
  assert.equal(clean().querySelector('.menu-label').textContent, 'Close finished agent panes (0)');
  assert.equal(h.off('closeFinished'), true);
  assert.match(h.item('closeFinished').textContent, /being closed/);
  h.key('Escape');
  for (const id of [5, 6]) { rowNode(h, id).rightClick(); choose(h, 'close'); }
  await settle();
  assert.deepEqual(deletes, [5]);
  assert.match(h.notes().join('\n'), /Pane #6 is already being closed/);
  // Another pane finishes meanwhile: it is a candidate of its own.
  await h.relist({ id: 7, status: 'exited' });
  assert.equal(clean().querySelector('.menu-label').textContent, 'Close finished agent panes (1)');
  h.item('closeFinished').press();
  await settle();
  assert.deepEqual(deletes, [5, 7]);
  waiting[0].reject(Object.assign(new Error('busy'), { status: 500 }));
  await settle();
  assert.deepEqual(deletes, [5, 7, 6], 'the first goes on after a failure');
  waiting[1].resolve();
  waiting[2].resolve();
  await settle();
  assert.match(h.notes().join('\n'), /Closed 1 finished agent pane; not closed: #5: busy\./);
  assert.match(h.notes().join('\n'), /Closed 1 finished agent pane\./);
  // The failed one can be tried again.
  assert.equal(clean().querySelector('.menu-label').textContent, 'Close finished agent panes (1)');
  h.item('closeFinished').press();
  await settle();
  assert.deepEqual(deletes, [5, 7, 6, 5]);
});

test('fix 3: a clean-up leaves alone a pane its own menu is closing', async t => {
  const h = await windowHarness(t, [pane(), agentPane(5, { group: 'lab', status: 'exited' }), agentPane(6, { group: 'lab', status: 'exited' })]);
  const deletes = [];
  h.ws.api.close = id => { deletes.push(id); return new Promise(() => {}); };
  rowNode(h, 5).rightClick();
  choose(h, 'close');
  await settle();
  tabButton(h, 'lab').rightClick();
  choose(h, 'closeFinished');
  await settle();
  assert.match(h.asked.at(-1), /^Close 1 finished agent pane in tab lab\?\n\n#6/);
  assert.deepEqual(deletes, [5, 6]);
});

test('fix 4: the name of a pane takes the keyboard, opens the header menu, and a click on it still goes to the pane', async t => {
  const h = await windowHarness(t, [pane(held)]);
  const name = title(h);
  assert.equal(name.tabIndex, 0);
  for (const [key, init] of [['ContextMenu', {}], ['F10', { shiftKey: true }], ['Enter', {}], [' ', {}]]) {
    name.focus();
    assert.ok(h.doc.activeElement === name, key);
    assert.equal(h.key(key, init).defaultPrevented, true, key);
    assert.equal(h.menu()?.getAttribute('aria-label'), 'Pane 3 actions', key);
    h.key('Escape');
    assert.ok(h.doc.activeElement === name, key + ': back on the name');
  }
  h.key('Enter', { isComposing: true });
  h.key('Enter', { repeat: true });
  assert.equal(h.menus().length, 0);
  body(h).focus();
  assert.equal(name.fire('mousedown', { button: 0 }).defaultPrevented, false, 'preventing it would prevent dragging the pane by its name');
  name.press();
  afterPress(t);
  assert.ok(h.doc.activeElement === body(h), 'the keyboard is back in the terminal');
  assert.equal(h.menus().length, 0);
  nothingSent(h);
  h.pane(3).startRename();
  h.pane(3).renameInput.focus();
  assert.equal(h.key('ContextMenu').defaultPrevented, false, 'the name field keeps the browser\'s');
});

test('fix 5: Clear screen empties the lines under a cursor on the first row, in the real xterm, and keeps its line and column', async t => {
  const { Terminal } = createRequire(import.meta.url)('@xterm/xterm');
  const { TermView } = await import('../lib/termview.js');
  const restore = withGlobals({ Terminal });
  t.after(restore);
  const sent = [];
  const view = new TermView({ kind: 'shell', onUserInput: data => sent.push(data), epoch: () => null });
  t.after(() => view.dispose());
  const { term } = view;
  term.resize(20, 5);
  const done = () => new Promise(resolve => term.write('', resolve));
  const lines = () => Array.from({ length: term.buffer.active.length }, (_, at) => term.buffer.active.getLine(at).translateToString(true));
  const at = () => [term.buffer.active.cursorX, term.buffer.active.cursorY];
  view.write('\x1b[2J\x1b[Hfirst line\r\nsecond\r\n\r\nfourth\x1b[1;4H');
  await done();
  assert.deepEqual([lines(), at()], [['first line', 'second', '', 'fourth', ''], [3, 0]]);
  view.clear();
  await done();
  assert.deepEqual([lines(), at()], [['first line', '', '', '', ''], [3, 0]]);
  view.write('XX\r\nnext');
  await done();
  assert.deepEqual(lines(), ['firXX line', 'next', '', '', ''], 'later output goes on from there');
  // A program's own saved cursor is not touched.
  view.write('\x1b[3;7H\x1b7\x1b[1;1H');
  await done();
  view.clear();
  view.write('\x1b8');
  await done();
  assert.deepEqual(at(), [6, 2]);
  // Output still on its way to the screen is drawn first, then cleared.
  view.write('\x1b[2J\x1b[Htop\r\nunder\x1b[H');
  view.clear();
  await done();
  await done();
  assert.deepEqual(lines(), ['top', '', '', '', '']);
  // The usual case: the cursor lower down.
  view.write('\x1b[2J\x1b[Ha\r\nb\r\n$ ');
  await done();
  view.clear();
  await done();
  assert.deepEqual([lines(), at()], [['$ ', '', '', '', ''], [2, 0]]);
  assert.deepEqual([sent, view.pending], [[], 0]);
});

test('fix 5: from the menu with the cursor on the first row: no request, the log whole', async t => {
  const h = await windowHarness(t, [pane(byAgent)]);
  const view = h.pane(3);
  view.output('first\r\nsecond\x1b[H', { first: true });
  const raw = view.store.rawText();
  h.term(3).buffer.active.cursorY = 0;
  h.term(3).lines = [];
  body(h).rightClick();
  choose(h, 'clear');
  await h.tick();
  assert.equal(h.term(3).lines.length, 1, 'erased on the screen itself');
  assert.equal(view.store.rawText(), raw);
  nothingSent(h);
});

test('fix 6: Shift and a secondary click on an open menu is the browser\'s; its key twin is still dropped', async t => {
  const h = await windowHarness(t, [pane(held)]);
  title(h).rightClick();
  const item = h.item('rename');
  assert.equal(item.rightClick(50, 60, { shiftKey: true }).defaultPrevented, false);
  assert.equal(h.menus().length, 1);
  assert.equal(h.item('rename').rightClick(50, 60).defaultPrevented, true);
  h.key('Escape');
  tabButton(h, 'Main').focus();
  h.key('F10', { shiftKey: true });
  assert.equal(h.doc.activeElement.fire('contextmenu', { shiftKey: true }).defaultPrevented, true, 'Shift is still down from Shift+F10');
  assert.equal(h.menus().length, 1);
});

test('fix 6: a click at the very corner of the window opens there; a contextmenu without a pointer opens at its element', async t => {
  const h = await windowHarness(t, [pane(held)]);
  const tab = tabButton(h, 'Main');
  tab.rect = { left: 100, top: 10, width: 60, height: 20 };
  const place = () => [h.menu().style.left, h.menu().style.top];
  tab.rightClick(200, 100);
  h.key('Escape');
  assert.equal(tab.rightClick(0, 0).defaultPrevented, true);
  assert.deepEqual(place(), ['4px', '4px'], 'the corner, inside the margin');
  h.key('Escape');
  assert.equal(tab.fire('contextmenu', { clientX: 0, clientY: 0 }).defaultPrevented, true);
  assert.deepEqual(place(), ['100px', '32px']);
});

test('fix 6: the context key on a row whose pane is gone is left to the browser, and said once', async t => {
  const h = await windowHarness(t, [pane(), pane({ id: 4, run: 'run-4' })]);
  const stale = rowNode(h, 4);
  stale.focus();
  h.pane(4).update({ run: 'run-9' });
  assert.equal(stale.fire('keydown', { key: 'ContextMenu' }).defaultPrevented, false);
  assert.equal(rowNode(h, 4).fire('contextmenu').defaultPrevented, false);
  assert.equal(h.menus().length, 0);
  assert.equal(h.notes().filter(text => /closed or restarted/.test(text)).length, 1);
});

test('fix 8: what opens a menu says so, and whether it is open; a group keeps its own expanded state', async t => {
  const h = await windowHarness(t, [pane(held), pane({ id: 4, run: 'run-4' }), agentPane(5, { group: 'lab' })]);
  const open = node => node.getAttribute('aria-expanded');
  const tab = tabButton(h, 'lab');
  const name = title(h);
  for (const node of [tab, name, rowNode(h, 3), groupNode(h, 'k:shell')]) assert.equal(node.getAttribute('aria-haspopup'), 'menu');
  assert.equal(name.getAttribute('role'), 'button');
  assert.match(name.getAttribute('aria-label'), /zsh.*pane 3/i);
  assert.deepEqual([open(tab), open(name)], ['false', 'false']);
  const ends = { escape: () => h.key('Escape'), outside: () => h.doc.querySelector('#find').press(), closed: () => h.ws.closeMenu(), replaced: () => title(h, 4).rightClick() };
  for (const [how, end] of Object.entries(ends)) {
    for (const node of [tab, name]) {
      node.rightClick();
      assert.equal(open(node), 'true', how);
      end();
      assert.equal(open(node), 'false', how);
      h.ws.closeMenu();
      h.ws.closeFinder(false);
    }
  }
  name.rightClick();
  await h.relist({ name: 'renamed' });
  assert.equal(open(name), 'true', 'a poll does not change it');
  choose(h, 'rename');
  assert.equal(open(name), 'false');
  h.pane(3).finishRename(false);
  h.pane(3).closeBtn.focus();
  h.key('ContextMenu');
  assert.equal(open(name), 'true', 'the header menu, from whichever of its controls');
  h.key('Escape');
  groupNode(h, 'k:shell').focus();
  h.key('ContextMenu');
  assert.equal(open(groupNode(h, 'k:shell')), 'true', 'unfolded');
  choose(h, 'collapse');
  assert.equal(open(groupNode(h, 'k:shell')), 'false', 'folded');
  h.key('ContextMenu');
  assert.equal(open(groupNode(h, 'k:shell')), 'false', 'still folded, with its menu open');
});

// ---- review 2 ----

test('fix 2-1: Clear screen keeps the wrap that waits at the end of a full line, in the real xterm', async t => {
  const { Terminal } = createRequire(import.meta.url)('@xterm/xterm');
  const { TermView } = await import('../lib/termview.js');
  t.after(withGlobals({ Terminal }));
  const full = '12345678901234567890';
  const wide = '가나다라마바사아자차'; // ten characters of two columns
  const start = async text => {
    const view = new TermView({ kind: 'shell', onUserInput: () => assert.fail('sent'), epoch: () => null });
    t.after(() => view.dispose());
    view.term.resize(20, 5);
    const { active } = view.term.buffer;
    const done = () => new Promise(resolve => view.term.write('', resolve));
    const see = () => ({
      lines: Array.from({ length: active.length }, (_, at) => active.getLine(at).translateToString(true)),
      at: [active.cursorX, active.cursorY], wrapped: active.getLine(1).isWrapped,
    });
    view.write(text);
    await done();
    return { view, done, see };
  };
  for (const line of [full, wide]) {
    const { view, done, see } = await start(`\x1b[2J\x1b[H\r\nsecond\r\nthird\r\n\r\nfifth\x1b[H${line}`);
    assert.deepEqual(see(), { lines: [line, 'second', 'third', '', 'fifth'], at: [20, 0], wrapped: false });
    view.clear();
    await done();
    assert.deepEqual(see(), { lines: [line, '', '', '', ''], at: [20, 0], wrapped: false }, 'the wrap still waits');
    view.write('Z');
    await done();
    assert.deepEqual(see(), { lines: [line, 'Z', '', '', ''], at: [1, 1], wrapped: true });
  }
  // The last column without a wrap waiting is another place: the next letter goes there.
  const last = await start(`\x1b[2J\x1b[H${full}\r\nsecond\x1b[1;20H`);
  assert.deepEqual(last.see().at, [19, 0]);
  last.view.clear();
  last.view.write('Z');
  await last.done();
  assert.deepEqual(last.see().lines, [full.slice(0, 19) + 'Z', '', '', '', '']);
  // A full line further down goes through xterm's own clear().
  const lower = await start(`\x1b[2J\x1b[Htop\r\n${full}`);
  assert.deepEqual(lower.see().at, [20, 1]);
  lower.view.clear();
  lower.view.write('Z');
  await lower.done();
  assert.deepEqual(lower.see().lines, [full, 'Z', '', '', '']);
});

test('fix 2-2: a pane row says whether its menu is open, also when the list is drawn again', async t => {
  const h = await windowHarness(t, [pane(held), pane({ id: 4, run: 'run-4' })]);
  const open = id => rowNode(h, id).getAttribute('aria-expanded');
  const both = () => [open(3), open(4)];
  assert.deepEqual(both(), ['false', 'false']);
  rowNode(h, 3).focus();
  for (const [key, init] of [['ContextMenu', {}], ['F10', { shiftKey: true }]]) {
    h.key(key, init);
    assert.deepEqual(both(), ['true', 'false'], key);
    h.key('Escape');
    assert.deepEqual(both(), ['false', 'false'], key);
    assert.ok(h.doc.activeElement === rowNode(h, 3));
  }
  // Drawn again while open: the row now in the list has it, and so it does after the menu closes.
  rowNode(h, 3).rightClick();
  const first = rowNode(h, 3);
  await h.relist({ name: 'renamed' });
  assert.notEqual(rowNode(h, 3), first);
  assert.equal(h.menus().length, 1);
  assert.deepEqual(both(), ['true', 'false']);
  h.key('Escape');
  assert.deepEqual(both(), ['false', 'false']);
  // Restarted meanwhile: another item of the list, the same row to the user.
  rowNode(h, 3).rightClick();
  await h.relist({ run: 'run-9' });
  assert.deepEqual([h.menus().length, ...both()], [1, 'true', 'false']);
  h.ws.closeMenu();
  assert.deepEqual(both(), ['false', 'false']);
  // One menu at a time; another menu of the same pane is not the row's.
  rowNode(h, 3).rightClick();
  rowNode(h, 4).rightClick();
  assert.deepEqual(both(), ['false', 'true']);
  title(h, 4).rightClick();
  assert.deepEqual(both(), ['false', 'false']);
  h.key('Escape');
  // The group keeps its own state with a row's menu open, and the row its own out of sight.
  rowNode(h, 3).rightClick();
  assert.equal(groupNode(h, 'k:shell').getAttribute('aria-expanded'), 'true');
  h.ws.toggleGroup('k:shell', true);
  assert.equal(groupNode(h, 'k:shell').getAttribute('aria-expanded'), 'false');
  assert.equal(rowNode(h, 3).parentNode.hidden, true);
  h.ws.toggleGroup('k:shell', false);
  assert.deepEqual([h.menus().length, ...both()], [1, 'true', 'false']);
  h.ws.toggleGroup('k:shell', true);
  h.ws.closeMenu();
  h.ws.toggleGroup('k:shell', false);
  assert.deepEqual(both(), ['false', 'false']);
  // The arrows still walk the tree.
  groupNode(h, 'k:shell').focus();
  h.key('ArrowRight');
  assert.ok(h.doc.activeElement === rowNode(h, 3));
  h.key('ArrowDown');
  assert.ok(h.doc.activeElement === rowNode(h, 4));
  h.key('ArrowLeft');
  assert.ok(h.doc.activeElement === groupNode(h, 'k:shell'));
});

// ---- M2: captures, the full log, documents ----

const docPane = (id, extra = {}) => pane({ id, run: 'run-' + id, kind: 'doc', name: 'report', doc: { path: '/tmp/out/report.md', fileName: 'report.md', version: 1 }, ...extra });
const INPUT_ITEMS = ['paste', 'take', 'release', 'share', 'lock'];
const T0 = new Date(2026, 11, 19, 14, 2, 3, 45).getTime();
/** Put lines in a pane's retained log, one millisecond apart from T0. */
const fill = (h, id, lines) => lines.forEach((line, at) => h.pane(id).store.append(line + '\n', T0 + at));
const shownRows = h => h.pane(6).logView.rows.querySelectorAll('.lv-row').map(node => node.querySelector('span').textContent);
const optionNode = (h, id) => h.doc.querySelector('#find-results').children.find(node => node.dataset.pane === String(id));

test('capture: the menu of its screen by click and context key, no input command, and Shift+F10 stays the terminal\'s', async t => {
  for (const kind of ['can', 'eth']) {
    await t.test(kind, async t => {
      const h = await windowHarness(t, [pane({ id: 6, run: 'run-6', kind })]);
      const emitted = [];
      const { emit } = h.term(6);
      h.term(6).emit = data => { emitted.push(data); emit(data); };
      body(h, 6).focus();
      for (const open of [() => body(h, 6).rightClick(), () => h.key('ContextMenu')]) {
        assert.equal(open().defaultPrevented, true);
        assert.equal(h.menu().getAttribute('aria-label'), 'Pane 6 capture actions');
        for (const id of INPUT_ITEMS) assert.equal(h.item(id), null, id);
        h.key('Escape');
        assert.equal(h.doc.activeElement, body(h, 6));
      }
      h.key('F10', { shiftKey: true });
      assert.equal(body(h, 6).fire('contextmenu').defaultPrevented, false);
      assert.equal(h.menus().length, 0);
      assert.deepEqual(emitted, ['\x1b[21;2~']);
      nothingSent(h);
    });
  }
});

test('capture: the selection filters the retained log; Clear screen empties the screen only', async t => {
  const h = await windowHarness(t, [pane({ id: 6, run: 'run-6', kind: 'can' })]);
  const view = h.pane(6);
  fill(h, 6, ['7E0 [8] 02 10 03', '7E8 [8] 06 50 03', '7E0 [8] 02 3E 00']);
  h.term(6).word = '7e0 [8]';
  body(h, 6).rightClick();
  choose(h, 'filterLog');
  assert.equal(view.logView.visible, true);
  assert.equal(h.doc.activeElement, view.logView.scroller);
  assert.equal(view.logView.filter.value, '7e0 [8]');
  h.drawLog(6);
  assert.deepEqual(shownRows(h), ['7E0 [8] 02 10 03', '7E0 [8] 02 3E 00']);
  assert.equal(view.logView.count.textContent, '2 / 3 lines');
  view.toggleLog(false);
  h.term(6).word = 'one\ntwo';
  body(h, 6).rightClick();
  assert.deepEqual([h.off('copy'), h.off('filterLog')], [false, true]);
  const before = [view.store.length, view.store.rawText()];
  choose(h, 'clear');
  await h.tick();
  assert.ok(h.term(6).calls.includes('clear'));
  assert.deepEqual([view.store.length, view.store.rawText()], before);
  nothingSent(h);
});

test('log: Copy line is the line that was under the pointer, with its time, whatever the log did since', async t => {
  const h = await windowHarness(t, [pane({ id: 6, run: 'run-6', kind: 'eth' })]);
  const { store, logView } = h.pane(6);
  fill(h, 6, Array.from({ length: 300 }, (_, n) => `line ${n}`));
  const copy = async (row, id) => { row.querySelector('span').rightClick(); choose(h, id); await settle(); return h.clipboard.written.at(-1); };
  let rows = h.drawLog(6);
  assert.equal(await copy(rows[2], 'copyLine'), 'line 2');
  assert.equal(await copy(h.drawLog(6)[2], 'copyTimed'), '14:02:03.047  line 2');
  // Scrolled: the second row drawn is another line now.
  rows = h.drawLog(6, { top: 17 * 200 });
  assert.notEqual(rows[2].querySelector('span').textContent, 'line 2');
  assert.equal(await copy(rows[2], 'copyLine'), rows[2].querySelector('span').textContent);
  // Times hidden: the time is still the line's.
  logView.stamps.checked = false;
  logView.stamps.fire('change');
  rows = h.drawLog(6, { top: 0 });
  assert.equal(rows[0].querySelector('time'), null);
  assert.equal(await copy(rows[1], 'copyTimed'), '14:02:03.046  line 1');
  // Filtered, then dropped from the log and drawn again while the menu is open.
  logView.setFilter('line 29');
  rows = h.drawLog(6);
  assert.equal(rows[1].textContent, 'line 290');
  rows[1].rightClick();
  store.limits.maxLines = 1;
  store.append('drops everything so far\n', T0);
  store.append('newest line 29\n', T0);
  assert.equal(store.length, 1);
  logView.paint();
  assert.equal(logView.rows.querySelectorAll('.lv-row').length, 1);
  choose(h, 'copyTimed');
  await settle();
  assert.equal(h.clipboard.written.at(-1), '14:02:03.335  line 290');
  // A gap keeps the marks it is shown with.
  logView.setFilter('');
  store.limits.maxLines = 100;
  store.gap('output skipped', T0);
  rows = h.drawLog(6);
  assert.equal(await copy(rows.at(-1), 'copyTimed'), '14:02:03.045  — output skipped —');
  assert.equal(await copy(h.drawLog(6).at(-1), 'copyLine'), '— output skipped —');
  nothingSent(h);
});

test('log: another filter with as many results is drawn', async t => {
  const h = await windowHarness(t, [pane({ id: 6, run: 'run-6', kind: 'can' })]);
  const { logView } = h.pane(6);
  fill(h, 6, ['alpha', 'beta']);
  for (const [word, use] of [['alpha', text => logView.setFilter(text)], ['beta', text => logView.setFilter(text)], ['alpha', text => { logView.filter.value = text; logView.filter.fire('input'); }]]) {
    use(word);
    h.drawLog(6);
    assert.deepEqual(shownRows(h), [word]);
  }
});

test('log: a selection inside it is copied as shown and searched for without the times; one that goes beyond is not offered', async t => {
  const h = await windowHarness(t, [pane({ id: 6, run: 'run-6', kind: 'uart' }), pane({ id: 4, run: 'run-4' })]);
  fill(h, 6, ['boot ok', 'temp 21', 'temp 22', 'done']);
  fill(h, 4, ['other']);
  const other = h.drawLog(4)[0];
  const rows = h.drawLog(6);
  const word = at => rows[at].querySelector('span');
  const time = at => rows[at].querySelector('time');
  const { scroller, filter } = h.pane(6).logView;
  h.selection.select([time(1), 0], [word(1), 4]);
  word(1).rightClick();
  choose(h, 'copy');
  await settle();
  assert.equal(h.clipboard.written.at(-1), '14:02:03.046  temp');
  h.selection.select([word(1), 5], [word(2), 4]);
  word(1).rightClick();
  assert.equal(h.off('filterLog'), true, 'two lines');
  choose(h, 'copy');
  await settle();
  assert.equal(h.clipboard.written.at(-1), '21\n14:02:03.047  temp');
  // To the very start of the next line, as a triple click leaves it: one line.
  h.selection.select([word(1), 0], [time(2), 0]);
  word(1).rightClick();
  assert.equal(h.off('filterLog'), false);
  h.key('Escape');
  h.selection.select([time(1), 0], [word(1), 4]);
  scroller.rightClick();
  assert.equal(h.item('copyLine'), null, 'no line under the pointer');
  choose(h, 'filterLog');
  assert.equal(filter.value, 'temp');
  assert.equal(h.doc.activeElement, scroller);
  // From this log into another pane, either way round.
  const [first, second] = h.doc.body.querySelectorAll('.lv-row').indexOf(other) < h.doc.body.querySelectorAll('.lv-row').indexOf(rows[0]) ? [other, rows[0]] : [rows[0], other];
  h.selection.select([first.querySelector('span'), 0], [second.querySelector('span'), 2]);
  for (const node of [rows[0], other]) {
    node.rightClick();
    assert.deepEqual([h.off('copy'), h.off('filterLog'), h.off('copyLine')], [true, true, false]);
    h.item('copy').press();
    h.key('Escape');
  }
  await settle();
  assert.equal(h.clipboard.written.length, 2);
  nothingSent(h);
});

test('log: times, latest, save and the filter stay with its bar, and the way back with the header; the menu repeats none', async t => {
  const h = await windowHarness(t, [pane({ id: 6, run: 'run-6', kind: 'can' })]);
  const { logView, logBtn } = h.pane(6);
  fill(h, 6, ['alpha', 'beta']);
  const saved = [];
  t.mock.method(URL, 'createObjectURL', blob => { saved.push(blob); return 'blob:test'; });
  t.mock.method(URL, 'revokeObjectURL', () => {});
  // With a filter on, not at the end: where each of the six items was offered.
  logView.setFilter('alpha');
  h.drawLog(6)[0].rightClick();
  assert.deepEqual(h.items().map(node => node.dataset.item), ['copyLine', 'copyTimed', 'copy', 'filterLog', 'move']);
  h.key('Escape');
  for (const node of [logView.bar, logView.filter, logView.stamps, logView.tail, logView.saveText, logView.saveRaw]) {
    assert.equal(node.rightClick().defaultPrevented, false, 'the bar keeps the browser\'s menu');
    assert.equal(h.menus().length, 0);
  }
  logView.filter.value = '';
  logView.filter.fire('input');
  h.drawLog(6);
  assert.deepEqual(shownRows(h), ['alpha', 'beta']);
  for (const on of [false, true]) {
    logView.stamps.checked = on;
    logView.stamps.fire('change');
    assert.equal(h.drawLog(6)[0].querySelector('time') !== null, on);
  }
  assert.equal(logView.follow, false);
  logView.tail.press();
  assert.equal(logView.follow, true);
  assert.equal(h.doc.activeElement, logView.scroller);
  logView.saveText.press();
  logView.saveRaw.press();
  assert.deepEqual(await Promise.all(saved.map(blob => blob.text())), [logView.store.toText({ timestamps: true }), logView.store.rawText()]);
  logBtn.press();
  assert.equal(logView.visible, false);
  nothingSent(h);
});

const REPORT = 'Intro words\n\n[site](https://example.com/a) and [local](http://127.0.0.1/x) and [js](javascript:alert(1))\n\n```sh\nmake flash\n```\n\nplain `code`';

test('document: link, code and selection are those of the Markdown shown; nothing types', async t => {
  const h = await windowHarness(t, [docPane(6)]);
  const { docView } = h.pane(6);
  h.showDoc(6, REPORT);
  const { body: page } = docView;
  const all = tag => docView.mdRoot.querySelectorAll(tag);
  assert.equal(all('a').length, 1, 'only the allowed address is a link');
  const clicks = [];
  all('a')[0].addEventListener('click', event => clicks.push(event.target.getAttribute('href')));
  all('a')[0].rightClick();
  assert.equal(h.menu().getAttribute('aria-label'), 'Pane 6 document actions');
  choose(h, 'copyLink');
  await settle();
  assert.deepEqual(h.clipboard.written, ['https://example.com/a']);
  all('a')[0].rightClick();
  choose(h, 'openLink');
  assert.deepEqual(clicks, ['https://example.com/a']);
  for (const blocked of all('.md-link').slice(1)) {
    blocked.rightClick();
    assert.equal(h.item('openLink'), null, blocked.textContent);
    assert.equal(h.item('copyLink'), null);
    h.key('Escape');
  }
  all('pre')[0].firstElementChild.rightClick();
  choose(h, 'copyCode');
  await settle();
  assert.equal(h.clipboard.written.at(-1), 'make flash');
  for (const other of ['.md-lang', 'p']) {
    all(other).at(-1).rightClick();
    assert.equal(h.item('copyCode'), null, other);
    assert.equal(h.item('copyPath'), null, 'by pointer the path is the strip\'s');
    for (const id of [...INPUT_ITEMS, 'clear']) assert.equal(h.item(id), null, id);
    h.key('Escape');
  }
  h.selection.select([all('p')[0], 0], [all('p')[0], 5], 'Intro');
  page.rightClick();
  h.selection.removeAllRanges();
  choose(h, 'copy');
  await settle();
  assert.equal(h.clipboard.written.at(-1), 'Intro', 'as it was when the menu opened');
  h.selection.select([docView.parts.file, 0], [all('p')[0], 5], 'report.md … Intro');
  page.rightClick();
  assert.equal(h.off('copy'), true);
  choose(h, 'selectAll');
  assert.equal(h.selection.range.startContainer, docView.mdRoot);
  page.rightClick();
  choose(h, 'log');
  assert.equal(h.pane(6).logView.visible, true);
  nothingSent(h);
});

test('document: by keyboard, the page has the strip\'s items too; a focused link and a selected code block are its own', async t => {
  const h = await windowHarness(t, [docPane(6)]);
  const { docView } = h.pane(6);
  h.showDoc(6, REPORT);
  for (const [key, init] of [['ContextMenu', {}], ['F10', { shiftKey: true }]]) {
    h.selection.removeAllRanges();
    docView.body.focus();
    h.key(key, init);
    assert.deepEqual(h.items().map(node => node.dataset.item), ['copy', 'selectAll', 'copyPath', 'copyFile', 'move', 'log'], key);
    h.key('Escape');
    assert.equal(h.doc.activeElement, docView.body);
    const code = docView.mdRoot.querySelector('pre').firstElementChild;
    h.selection.select([code, 0], [code, 4], 'make');
    h.key(key, init);
    assert.ok(h.item('copyCode'), key);
    h.key('Escape');
    const link = docView.mdRoot.querySelector('a');
    link.focus();
    h.key(key, init);
    assert.ok(h.item('openLink'), key);
    h.key('Escape');
    assert.equal(h.doc.activeElement, link, key);
  }
});

test('document: a link that a newer version replaced is not opened', async t => {
  const h = await windowHarness(t, [docPane(6)]);
  h.showDoc(6, REPORT);
  const { docView } = h.pane(6);
  const old = docView.mdRoot.querySelector('a');
  let clicks = 0;
  old.addEventListener('click', () => clicks++);
  old.rightClick();
  h.showDoc(6, REPORT + '\n\nmore');
  docView.mdRoot.querySelector('a').addEventListener('click', () => clicks++);
  choose(h, 'openLink');
  assert.equal(clicks, 0);
  assert.match(h.notes().at(-1), /Pane #6: the document changed; the link was not opened/);
});

test('document: the strip, an empty or failed one and an HTML one give the path and name as shown', async t => {
  const name = 'a\u202Eb.md';
  const shown = 'a⟨U+202E⟩b.md';
  for (const [what, text, extra] of [['empty', '', {}], ['missing', '', { state: 'missing' }], ['denied', '', { state: 'denied' }], ['html', '<p>hi', { format: 'html' }]]) {
    await t.test(what, async t => {
      const h = await windowHarness(t, [docPane(6, { doc: { path: '/tmp/' + name, fileName: name, version: 1 } })]);
      const { docView } = h.pane(6);
      h.showDoc(6, text, extra);
      const places = [docView.parts.path, docView.parts.file, docView.strip, ...(what === 'html' ? [] : [docView.empty, docView.body])];
      for (const place of places) {
        place.rightClick();
        assert.deepEqual(h.items().map(node => node.dataset.item), ['copyPath', 'copyFile', 'move', 'log']);
        h.key('Escape');
      }
      docView.body.focus();
      h.key('ContextMenu');
      choose(h, 'copyPath');
      docView.body.focus();
      h.key('F10', { shiftKey: true });
      choose(h, 'copyFile');
      await settle();
      assert.deepEqual(h.clipboard.written, ['/tmp/' + shown, shown]);
      if (what === 'html') {
        assert.equal(docView.frame.getAttribute('sandbox'), '');
        assert.equal(docView.frame.rightClick().defaultPrevented, false, 'the frame is the browser\'s');
        assert.equal(h.menus().length, 0);
      }
      nothingSent(h);
    });
  }
});

// ---- M2: the finder, and where there is no menu ----

test('finder: the row under the pointer, else the selected one; its items are the pane list\'s', async t => {
  const h = await windowHarness(t, [pane(), agentPane(5, { group: 'lab' }), pane({ id: 7, run: 'run-7' })]);
  const results = h.doc.querySelector('#find-results');
  rowNode(h, 5).rightClick();
  const list = h.labels();
  h.key('Escape');
  h.ws.openFinder();
  const query = h.doc.querySelector('#find-query');
  assert.equal(h.ws.finder.shown[h.ws.finder.selected].id, 3);
  optionNode(h, 5).firstElementChild.rightClick();
  assert.equal(h.menu().getAttribute('aria-label'), 'Pane 5 actions', 'not the selected row');
  assert.deepEqual(h.labels(), list);
  assert.equal(query.getAttribute('aria-activedescendant'), 'find-option-3');
  h.item('lock').fire('pointerdown');
  assert.ok(h.ws.finder, 'a press in the menu is not outside the finder');
  choose(h, 'lock');
  await settle();
  assert.deepEqual(asks(h), [['guard', 5, true, { run: 'run-5' }]]);
  h.controls[0].resolve(agentPane(5, { group: 'lab', guarded: true, controlRevision: 1 }));
  await settle();
  assert.ok(h.ws.finder);
  assert.match(optionNode(h, 5).textContent, /🔒/);
  assert.equal(h.doc.activeElement, results);
  for (const [key, init] of [['ContextMenu', {}], ['F10', { shiftKey: true }]]) {
    h.key(key, init);
    assert.equal(h.menu().getAttribute('aria-label'), 'Pane 3 actions', key);
    assert.equal(rowNode(h, 3).getAttribute('aria-expanded'), 'false', 'not the pane list\'s menu');
    h.key('Escape');
    assert.ok(h.ws.finder && h.doc.activeElement === results, key);
  }
  assert.equal(results.rightClick().defaultPrevented, false, 'no row under the pointer');
  for (const node of [query, h.doc.querySelector('#find-kind')]) {
    assert.equal(node.rightClick().defaultPrevented, false);
    node.focus();
    assert.equal(h.key('ContextMenu').defaultPrevented, false);
  }
  query.value = 'nothing like it';
  h.ws.renderFinder({ reset: true });
  results.focus();
  assert.equal(h.key('ContextMenu').defaultPrevented, false, 'no results, no menu');
  assert.equal(h.menus().length, 0);
});

test('finder: Go, Rename, Release, Take and Move leave it for the pane; Close asks first and stays', async t => {
  for (const [id, state, at] of [['go', {}, h => body(h, 5)], ['rename', {}, h => h.pane(5).renameInput], ['release', held, h => body(h, 5)], ['take', {}, h => body(h, 5)], ['tab:main', {}, h => body(h, 5)]]) {
    await t.test(id, async t => {
      const h = await windowHarness(t, [pane(), agentPane(5, { group: 'lab', ...state }), agentPane(6, { group: 'lab' })]);
      h.ws.openFinder();
      optionNode(h, 5).rightClick();
      choose(h, id, id.startsWith('tab:') ? 'move' : undefined);
      await settle();
      if (id === 'take') {
        assert.ok(h.ws.finder, 'until the server answers');
        h.controls[0].resolve(agentPane(5, { group: 'lab', ...held, controlRevision: 1 }));
        await settle();
      }
      assert.equal(h.ws.finder, null);
      assert.equal(h.doc.activeElement, at(h));
    });
  }
  const h = await windowHarness(t, [pane(), docPane(6), pane({ id: 7, run: 'run-7' })]);
  h.ws.openFinder();
  h.confirm = false;
  for (const id of [3, 6]) { optionNode(h, id).rightClick(); choose(h, 'close'); await settle(); }
  assert.equal(h.asked.length, 2);
  assert.match(h.asked[1], /Close document pane #6/);
  assert.deepEqual(h.closes, []);
  h.confirm = true;
  optionNode(h, 3).rightClick();
  choose(h, 'close');
  await settle();
  assert.deepEqual(h.closes, [3]);
  assert.equal(optionNode(h, 3), undefined, 'gone from the results at once');
  assert.ok(h.ws.finder);
  assert.equal(h.doc.activeElement, h.doc.querySelector('#find-results'), 'the next pane does not take the keyboard from it');
});

test('finder: a row whose pane restarted has no menu, and says so', async t => {
  const h = await windowHarness(t, [pane(), pane({ id: 4, run: 'run-4' })]);
  h.ws.openFinder();
  h.pane(4).update({ run: 'run-9' });
  assert.equal(optionNode(h, 4).rightClick().defaultPrevented, false);
  assert.equal(h.menus().length, 0);
  assert.match(h.notes().at(-1), /closed or restarted/);
});

test('followup 1: notices, a divider, the toolbar\'s space and a tab without panes have no menu: every gesture is the browser\'s', async t => {
  const h = await windowHarness(t, [pane(), pane({ id: 4, run: 'run-4' })]);
  h.ws.notify('Saved.', 'info', { action: 'Show', run: () => assert.fail('run') });
  h.ws.showNotice({ id: 3, run: 'run-3', seq: 7, by: 'checker' }, 'Agent checker asks you to look at #3');
  h.ws.showInputNotice({ id: 3, run: 'run-3', seq: 9, type: 'force', by: 'checker', action: 'take', controlRevision: 4, dropped: 0 });
  const notices = h.doc.querySelector('#notices').children;
  assert.deepEqual(notices.map(item => item.querySelectorAll('button').length), [2, 2, 3]);
  const tab = h.ws.addTab({ key: 't1', group: 'lab', draft: true });
  const native = (name, nodes) => {
    assert.ok(nodes.length && nodes.every(Boolean), name);
    for (const node of nodes) {
      assert.deepEqual([node.getAttribute('aria-haspopup'), node.getAttribute('aria-expanded')], [null, null], name);
      const { activeElement } = h.doc;
      node.focus();
      for (const [what, act] of Object.entries({
        'right-click': () => [node.rightClick()],
        // With the contextmenu event the platform then sends for the key.
        ContextMenu: () => [node.fire('keydown', { key: 'ContextMenu' }), node.fire('contextmenu')],
        'Shift+F10': () => [node.fire('keydown', { key: 'F10', shiftKey: true }), node.fire('contextmenu')],
      })) {
        assert.deepEqual(act().map(event => event.defaultPrevented), what === 'right-click' ? [false] : [false, false], `${name}: ${what}`);
        assert.equal(h.menus().length, 0, `${name}: ${what}`);
      }
      activeElement.focus();
    }
  };
  native('notice', notices.flatMap(item => [item, item.querySelector('span'), ...item.querySelectorAll('button')]));
  native('divider', [h.ws.tab.page.querySelector('.divider')]);
  native('toolbar', [h.doc.querySelector('.topbar'), h.doc.querySelector('#grow')]);
  h.ws.render(tab);
  h.ws.activate(tab.key);
  const empty = tab.page.querySelector('.empty');
  native('empty tab', [empty]);
  assert.deepEqual([empty.getAttribute('role'), empty.getAttribute('aria-label'), empty.tabIndex === 0], [null, null, false], 'no stop for the keyboard');
  nothingSent(h);
});

test('followup 1: a divider is dragged, evened out and moved by its keys as before', async t => {
  const h = await windowHarness(t, [pane(), pane({ id: 4, run: 'run-4' })]);
  const bar = h.ws.tab.page.querySelector('.divider');
  Object.assign(bar.parentNode, { clientWidth: 1000, clientHeight: 1000 });
  const ratio = () => h.ws.tab.tree.ratio;
  bar.focus();
  for (const even of [() => h.key('Enter'), () => bar.fire('dblclick')]) {
    h.key('Home');
    assert.ok(ratio() < 0.5);
    even();
    assert.equal(ratio(), 0.5);
  }
  for (const [press, drags] of [[{ button: 2 }, false], [{ button: 0 }, true], [{ button: 0, ctrlKey: true }, true]]) {
    bar.fire('pointerdown', press);
    assert.equal(bar.dataset.dragging === '', drags, JSON.stringify(press));
    bar.fire('lostpointercapture');
  }
});

test('everywhere else the browser\'s own menu stays: toolbar controls, Keys, the list\'s head, the sign-in panel', async t => {
  const h = await windowHarness(t, [pane()]);
  for (const id of ['side-toggle', 'new-tab', 'new-tab-name', 'kind', 'target', 'pane-name', 'split-right', 'find', 'help', 'conn', 'help-panel', 'side-hide', 'sidebar', 'layout', 'auth']) {
    const node = h.doc.querySelector('#' + id);
    assert.equal(node.rightClick().defaultPrevented, false, id);
    node.hidden = false;
    node.focus();
    if (h.doc.activeElement === node) assert.equal(h.key('ContextMenu').defaultPrevented, false, id);
    assert.equal(h.menus().length, 0, id);
  }
  h.ws.authFailed();
  assert.equal(h.doc.querySelector('#topbar').rightClick().defaultPrevented, false);
  assert.equal(h.menus().length, 0);
});

test('each new menu\'s place says it has one, and whether it is open', async t => {
  const h = await windowHarness(t, [pane(), pane({ id: 6, run: 'run-6', kind: 'can' }), docPane(7)]);
  h.showDoc(7, 'text');
  h.pane(3).toggleLog(true);
  h.ws.openFinder();
  const { scroller } = h.pane(3).logView;
  const results = h.doc.querySelector('#find-results');
  const cases = [[scroller, scroller], [h.pane(7).docView.body, h.pane(7).docView.body], [body(h, 6), body(h, 6)], [results, optionNode(h, 3)]];
  for (const [node, target] of cases) {
    if (node === results) h.ws.openFinder();
    const open = () => [node.getAttribute('aria-haspopup'), node.getAttribute('aria-expanded')];
    assert.deepEqual(open(), ['menu', 'false']);
    (target.isConnected ? target : optionNode(h, 3)).rightClick();
    assert.equal(h.menus().length, 1);
    assert.deepEqual(open(), ['menu', 'true']);
    h.key('Escape');
    assert.deepEqual(open(), ['menu', 'false']);
  }
});

test('fix 1-1: the keys on the full log are about the line the selection begins in, else about the log', async t => {
  const h = await windowHarness(t, [pane({ id: 6, run: 'run-6', kind: 'uart' }), pane({ id: 4, run: 'run-4' })]);
  fill(h, 6, ['boot ok', 'temp 21', 'temp 22', 'done']);
  fill(h, 4, ['other']);
  const other = h.drawLog(4)[0].querySelector('span');
  const rows = h.drawLog(6);
  const { scroller } = h.pane(6).logView;
  const word = at => rows[at].querySelector('span');
  const copied = { copyLine: 'temp 21', copyTimed: '14:02:03.046  temp 21' };
  for (const [key, init] of [['ContextMenu', {}], ['F10', { shiftKey: true }]]) {
    const open = () => {
      scroller.focus();
      assert.equal(h.doc.activeElement, scroller);
      assert.equal(h.key(key, init).defaultPrevented, true, key);
      assert.equal(h.menus().length, 1, key);
      assert.equal(h.menu().getAttribute('aria-label'), 'Pane 6 log actions');
    };
    const none = why => {
      open();
      assert.deepEqual([h.item('copyLine'), h.item('copyTimed')], [null, null], `${key}: ${why}`);
      assert.deepEqual([h.off('copy'), h.off('filterLog')], [true, true], `${key}: ${why}`);
      h.key('Escape');
      assert.equal(h.menus().length, 0);
      assert.equal(h.doc.activeElement, scroller, `${key}: back to the log`);
    };
    h.selection.removeAllRanges();
    none('no selection');
    h.selection.select([other, 0], [other, 5]);
    none('a selection in another pane');
    h.selection.select([word(1), 5], [word(2), 4]);
    for (const [id, text] of Object.entries(copied)) {
      open();
      choose(h, id);
      await settle();
      assert.equal(h.clipboard.written.at(-1), text, `${key} ${id}`);
      assert.equal(h.doc.activeElement, scroller);
    }
    open();
    h.key('Escape');
    assert.equal(h.menus().length, 0);
    assert.equal(h.doc.activeElement, scroller, `${key}: back to the log`);
  }
  nothingSent(h);
});

test('fix 1-2: the focused control a menu opens from says it has one, and whether it is open', async t => {
  const h = await windowHarness(t, [pane(held), pane({ id: 4, run: 'run-4', status: 'exited' }), docPane(7)]);
  await h.relist(); // the ended strip comes with the next listing
  h.showDoc(7, REPORT);
  const [three, four] = [h.pane(3), h.pane(4)];
  const places = [
    ...[three.titleEl, three.renameBtn, three.ownerBtn, three.shareBtn, three.lockBtn, three.logBtn, three.moveSel, three.closeBtn].map(node => [node, 'Pane 3 actions']),
    ...[four.reopenBtn, four.endedSave, four.endedClose].map(node => [node, 'Pane 4 ended actions']),
    ...h.pane(7).docView.mdRoot.querySelectorAll('a').map(node => [node, 'Pane 7 document actions']),
  ];
  for (const [node, label] of places) {
    const what = `${label}: ${node.className || node.textContent}`;
    const state = () => [node.getAttribute('aria-haspopup'), node.getAttribute('aria-expanded')];
    const others = () => places.filter(([each]) => each !== node && each !== three.titleEl && each.getAttribute('aria-expanded') === 'true').length;
    assert.deepEqual(state(), ['menu', 'false'], what);
    for (const [key, init] of [['ContextMenu', {}], ['F10', { shiftKey: true }]]) {
      for (const end of [() => h.key('Escape'), () => h.ws.closeMenu()]) {
        node.focus();
        assert.equal(h.doc.activeElement, node, what);
        h.key(key, init);
        assert.equal(h.menu().getAttribute('aria-label'), label, what);
        assert.deepEqual(state(), ['menu', 'true'], `${what} ${key}`);
        assert.equal(others(), 0, `${what}: only the one it came from`);
        end();
        assert.deepEqual(state(), ['menu', 'false'], `${what} ${key}`);
      }
      node.focus();
      h.key(key, init);
      h.key('Escape');
      assert.equal(h.doc.activeElement, node, `${what}: the focus is back`);
    }
    node.rightClick();
    assert.equal(state()[1], 'true', `${what}: by pointer too`);
    h.key('Escape');
    assert.equal(state()[1], 'false', what);
  }
  nothingSent(h);
});

test('M2 places: Shift+right-click and composing are the browser\'s; a refused clipboard is said once and rejects nothing', async t => {
  const rejected = [];
  const watch = reason => rejected.push(reason);
  process.on('unhandledRejection', watch);
  t.after(() => process.off('unhandledRejection', watch));
  const h = await windowHarness(t, [pane(), pane({ id: 6, run: 'run-6', kind: 'can' }), docPane(7)]);
  fill(h, 3, ['one']);
  h.showDoc(7, REPORT);
  h.ws.notify('hello');
  h.term(6).word = '7E0';
  const places = {
    capture: [() => body(h, 6), 'copy'], log: [() => h.drawLog(3)[0], 'copyLine'], document: [() => h.pane(7).docView.mdRoot.querySelector('a'), 'copyLink'],
    strip: [() => h.pane(7).docView.strip, 'copyPath'],
  };
  const { written } = h.clipboard;
  h.setClipboard({ writeText: async () => { throw new DOMException('no', 'NotAllowedError'); } });
  for (const [name, [node, copy]] of Object.entries(places)) {
    assert.equal(node().rightClick(5, 5, { shiftKey: true }).defaultPrevented, false, name);
    h.win.listeners.filter(each => each.type === 'compositionstart').forEach(each => each.listener({}));
    assert.equal(node().rightClick().defaultPrevented, false, name);
    node().fire('pointerdown', { button: 2 });
    h.win.listeners.filter(each => each.type === 'compositionend').forEach(each => each.listener({}));
    assert.equal(node().fire('contextmenu').defaultPrevented, false, name);
    assert.equal(h.menus().length, 0, name);
    const before = h.notes().length;
    node().rightClick();
    choose(h, copy);
    await settle();
    assert.equal(h.notes().length, Math.min(4, before + 1), name);
    assert.match(h.notes().at(-1), /could not copy/i, name);
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([rejected, written], [[], []]);
  nothingSent(h);
});

// ---- wiring and words ----

test('structure: nothing blocks the browser\'s menu everywhere; README tells the gestures and what Clear does', () => {
  const read = path => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const readme = read('../../README.md');
  for (const text of [/right-click/i, /Shift\+F10/, /Shift\+right-click/i, /Clear screen/, /reload/i, /Cmd\+V/, /Close finished agent panes/,
    /Filter log by selection/, /Copy line/, /Copy link address/, /Copy code block/, /HTML document/]) assert.match(readme, text);
  assert.doesNotMatch(readme, /Copy message|Even out|Configure new pane/);
  for (const path of ['../lib/logview.js', '../lib/docview.js', '../lib/markdown.js']) assert.doesNotMatch(read(path), /contextmenu/);
});
