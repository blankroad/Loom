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
    [() => tabButton(h, 'lab'), 'Tab lab actions', 'closeFinished'],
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
  for (const id of ['find-query', 'kind', 'side-mode']) assert.equal(h.doc.querySelector('#' + id).rightClick().defaultPrevented, false, id);
  assert.equal(body(h, 6).rightClick().defaultPrevented, false, 'a capture body waits for M2');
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
  title(h).fire('pointerdown', { button: 2 });
  title(h).fire('pointerdown', { button: 0, ctrlKey: true });
  await settle();
  assert.equal(h.doc.activeElement, log);
  title(h).fire('pointerdown', { button: 0 });
  await settle();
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
    ['tab', () => h.ws.activate('g:1:lab')], ['hidden', () => { h.doc.hidden = true; h.doc.listeners.filter(each => each.type === 'visibilitychange').forEach(each => each.listener({})); h.doc.hidden = false; }],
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

test('a menu counts as busy for show requests, and no workspace shortcut runs behind it', async t => {
  const h = await windowHarness(t, [pane(), agentPane(5, { group: 'lab' })]);
  assert.equal(h.ws.overlayOpen(), false);
  tabButton(h, 'Main').rightClick();
  assert.equal(h.ws.overlayOpen(), true);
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
  assert.deepEqual(h.labels(choices), ['Swap with #4 boot', 'Move to lab']);
  assert.deepEqual(h.pane(3).moveSel.children.slice(1).flatMap(node => (node.children.length ? node.children : [node])).map(node => node.textContent), ['swap with #4 boot', 'move to lab'], 'the same choices');
  choose(h, 'swap:4');
  assert.deepEqual(order(), [...before].reverse());
  title(h).rightClick();
  choose(h, 'tab:g:1:lab', 'move');
  assert.equal(h.ws.tabOf(3).key, 'g:1:lab');
  assert.equal(h.ws.activeKey, 'g:1:lab', 'it goes along, as from the select');
  assert.ok(h.pane(3) === views[0] && h.pane(4) === views[1], 'the same panes');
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
  item = open('tab:g:1:lab');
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
  assert.deepEqual(h.labels(), ['Close finished agent panes (0)']);
  assert.equal(h.off('closeFinished'), true);
  assert.equal(h.item('closeFinished').title, 'No exited or failed agent panes in this tab');
  assert.equal(h.doc.activeElement, h.menu(), 'the menu itself has the focus');
  h.key('Tab');
  assert.equal(h.doc.activeElement, main);
  const lab = tabButton(h, 'lab');
  lab.rightClick();
  assert.deepEqual(h.labels(), ['Close finished agent panes (2)']);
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
    h.ws.moveToTab(rest[0], 'main');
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
  assert.equal(h.ws.activeKey, 'g:1:lab', 'then to the pane');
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
  assert.ok(h.ws.side.collapsedSet.has('k:shell'));
  assert.equal(h.doc.activeElement.dataset.key, 'k:shell');
  h.key('F10', { shiftKey: true });
  assert.deepEqual(h.labels(), ['Expand group']);
  choose(h, 'expand');
  assert.ok(!h.ws.side.collapsedSet.has('k:shell'));
  h.key('ContextMenu');
  h.ws.side.mode = 'creator';
  h.ws.renderSidebar();
  choose(h, 'collapse');
  assert.deepEqual(h.ws.side.collapsed.creator, [], 'another grouping meanwhile: nothing');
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
      const { focus } = h.ws;
      h.ws.focus = () => {}; // moved without taking the focus, which would close the menu
      h.ws.moveToTab(5, 'main');
      h.ws.focus = focus;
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
  assert.equal(name.fire('mousedown', { button: 0 }).defaultPrevented, true, 'a press does not move the keyboard to the name');
  name.press();
  await settle();
  assert.ok(h.doc.activeElement === body(h));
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

// ---- wiring and words ----

test('structure: nothing blocks the browser\'s menu everywhere; README tells the gestures and what Clear does', () => {
  const read = path => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const readme = read('../../README.md');
  for (const text of [/right-click/i, /Shift\+F10/, /Shift\+right-click/i, /Clear screen/, /reload/i, /Cmd\+V/, /Close finished agent panes/]) assert.match(readme, text);
  for (const path of ['../lib/logview.js', '../lib/docview.js', '../lib/markdown.js']) assert.doesNotMatch(read(path), /contextmenu/);
});
