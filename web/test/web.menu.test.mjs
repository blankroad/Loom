// Context menus without a workspace: the component (lib/menu.js: one menu, keys, submenu, hover,
// placement, clean-up) and what each menu offers for a pane in every state (lib/menus.js).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { contextKey, SHORTCUT_HELP } from '../lib/keys.js';
import { openMenu, placeMenu, placeSubmenu } from '../lib/menu.js';
import * as M from '../lib/menus.js';
import { inputButtonDisabled, inputMark } from '../lib/share.js';
import { byAgent, FakeElement, fakePage, held, pane, sharing, withGlobals } from './support.mjs';

// ---- component ----

const ITEMS = [
  { id: 'one', label: 'One', hint: 'Ctrl+Shift+C' },
  { id: 'two', label: 'Two', disabled: true, reason: 'Not now' },
  { separator: true },
  { id: 'three', label: 'Three', checked: true },
  { id: 'more', label: 'More', submenu: [{ id: 'a', label: 'A' }, { separator: true }, { id: 'b', label: 'B', disabled: true, reason: 'No' }, { id: 'c', label: 'C' }] },
  { separator: true },
  { id: 'end', label: 'End', danger: true },
];

/** A page with one button the menu opens from. `open` returns the menu; `ran` are the items run. */
function page(t) {
  const { doc, view } = fakePage();
  Object.assign(view, { innerWidth: 800, innerHeight: 600 });
  const restore = withGlobals({ document: doc, window: view });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(restore);
  const origin = Object.assign(new FakeElement(doc, 'button'), { rect: { left: 10, top: 20, width: 80, height: 20 } });
  doc.body.append(origin);
  origin.focus();
  const ran = [];
  const closes = [];
  const open = (extra = {}) => openMenu({
    label: 'Test actions', items: ITEMS, anchor: origin, onSelect: item => ran.push(item.id),
    restoreFocus: () => origin.focus(), onClose: reason => closes.push(reason), ...extra,
  });
  const at = () => doc.activeElement.dataset?.item ?? null;
  const key = (name, init) => doc.activeElement.fire('keydown', { key: name, ...init });
  const item = id => doc.body.querySelectorAll('[data-item]').find(node => node.dataset.item === id);
  const layers = () => doc.body.querySelectorAll('.menu-layer').length;
  const watched = () => doc.listeners.length + view.listeners.length;
  return { doc, win: view, origin, ran, closes, open, at, key, item, layers, watched };
}

test('menu: roles, names, checks, reasons and shortcuts are exposed; only separators are not items', t => {
  const { doc, open, item } = page(t);
  const menu = open();
  const root = menu.element.querySelector('.menu');
  assert.equal(root.getAttribute('role'), 'menu');
  assert.equal(root.getAttribute('aria-label'), 'Test actions');
  assert.deepEqual(root.querySelectorAll('[data-item]').map(node => node.getAttribute('role')), ['menuitem', 'menuitem', 'menuitemcheckbox', 'menuitem', 'menuitem']);
  assert.equal(root.querySelectorAll('[role="separator"]').length, 2);
  assert.equal(item('three').getAttribute('aria-checked'), 'true');
  assert.equal(item('one').getAttribute('aria-keyshortcuts'), 'Control+Shift+C');
  assert.equal(doc.getElementById(item('one').getAttribute('aria-labelledby')).textContent, 'One');
  assert.equal(item('two').getAttribute('aria-disabled'), 'true');
  const why = doc.getElementById(item('two').getAttribute('aria-describedby'));
  assert.equal(why.textContent, 'Not now', 'the reason is visible text, not only a tooltip');
  assert.equal(item('more').getAttribute('aria-haspopup'), 'menu');
  assert.equal(item('more').getAttribute('aria-expanded'), 'false');
});

test('menu: arrows wrap and skip separators, Home and End, Enter and Space run one item once', t => {
  const { open, at, key, ran, layers, origin, doc, closes } = page(t);
  open();
  assert.equal(at(), 'one', 'the first enabled item');
  const walk = [];
  for (let i = 0; i < 5; i++) { key('ArrowDown'); walk.push(at()); }
  assert.deepEqual(walk, ['two', 'three', 'more', 'end', 'one']);
  key('ArrowUp');
  assert.equal(at(), 'end');
  key('Home');
  assert.equal(at(), 'one');
  key('End');
  assert.equal(at(), 'end');
  const enter = key('Enter');
  assert.equal(enter.defaultPrevented, true, 'so the button does not click as well');
  assert.deepEqual(ran, ['end']);
  assert.equal(layers(), 0);
  assert.deepEqual(closes, ['select']);
  open();
  key('ArrowDown');
  key('ArrowDown');
  key(' ');
  assert.deepEqual(ran, ['end', 'three']);
  open();
  key('Enter', { repeat: true });
  assert.equal(ran.length, 2, 'a key still held from before runs nothing');
  key('Enter', { keyCode: 229 });
  key('Enter', { isComposing: true });
  assert.equal(ran.length, 2, 'nor does a key of an IME composition');
  key('Enter', { ctrlKey: true, shiftKey: true });
  assert.equal(ran.length, 2, 'Ctrl+Shift+Enter is not Enter');
  assert.equal(layers(), 1);
  key('Escape');
  assert.equal(doc.activeElement, origin);
});

test('menu: a disabled item takes the focus, tells why, and never runs', t => {
  const { open, at, key, item, ran, layers } = page(t);
  open();
  key('ArrowDown');
  assert.equal(at(), 'two');
  key('Enter');
  key(' ');
  item('two').press();
  assert.deepEqual(ran, []);
  assert.equal(layers(), 1, 'and the menu stays');
});

test('menu: with nothing enabled the menu itself has the focus, and Escape still returns', t => {
  const { open, key, doc, origin } = page(t);
  const menu = open({ items: [{ id: 'x', label: 'X', disabled: true, reason: 'No' }] });
  assert.equal(doc.activeElement, menu.element.querySelector('.menu'));
  key('ArrowDown');
  assert.equal(doc.activeElement.dataset.item, 'x');
  key('Escape');
  assert.equal(doc.activeElement, origin);
});

test('menu: Escape and Tab return; outside clicks, blur, resize, wheel and lost focus only close; nothing is left behind', t => {
  const { doc, win, open, key, layers, origin, watched, closes } = page(t);
  const other = new FakeElement(doc, 'button');
  doc.body.append(other);
  const before = watched();
  const ends = {
    escape: () => key('Escape'), tab: () => key('Tab'), 'shift tab': () => key('Tab', { shiftKey: true }),
    outside: () => other.fire('pointerdown'), blur: () => new FakeElement(doc, 'x').fire('blur'),
    resize: () => new FakeElement(doc, 'x').fire('resize'), wheel: () => other.fire('wheel'), focus: () => other.focus(),
  };
  for (const [name, end] of Object.entries(ends)) {
    origin.focus();
    open();
    assert.equal(layers(), 1, name);
    end();
    assert.equal(layers(), 0, name);
    assert.equal(watched(), before, name + ': listeners removed');
    if (['escape', 'tab', 'shift tab'].includes(name)) assert.equal(doc.activeElement, origin, name);
    else assert.notEqual(doc.activeElement, origin, name + ': the focus is not taken back');
  }
  assert.equal(closes.length, Object.keys(ends).length, 'each closed once');
  const menu = open();
  menu.close('gone');
  menu.close('again');
  assert.equal(closes.length, Object.keys(ends).length + 1);
  assert.equal(win.count('blur'), 0);
});

test('menu: its reference is out before the first focus, and it holds its own nodes', t => {
  const { open, origin, doc } = page(t);
  let early = null;
  let seen = null;
  origin.addEventListener('focusout', event => { seen = early?.contains(event.relatedTarget); });
  const menu = open({ onOpen: handle => { early = handle; } });
  assert.equal(early, menu);
  assert.equal(seen, true, 'a focusout watcher can tell the focus went to the menu');
  assert.equal(menu.contains(doc.activeElement), true);
  assert.equal(menu.contains(origin), false);
});

test('menu: wheel and clicks inside keep it; a second button or the click of the opening gesture does nothing', t => {
  const { open, item, layers, origin, ran } = page(t);
  let clicks = 0;
  origin.addEventListener('click', () => { clicks++; });
  open();
  item('one').fire('wheel');
  item('one').fire('pointerdown');
  assert.equal(layers(), 1);
  assert.equal(item('one').fire('contextmenu').defaultPrevented, true);
  // macOS Control+click: some browsers send a click after the contextmenu that opened the menu.
  const late = origin.fire('click', { detail: 1, ctrlKey: true });
  assert.equal(late.defaultPrevented, true);
  assert.equal(clicks, 0);
  assert.equal(layers(), 1);
  item('one').press();
  assert.deepEqual(ran, ['one'], 'one click, one command');
});

test('submenu: Right or Enter opens it at its first item, Left or Escape goes back to the parent item', t => {
  const { open, at, key, item, ran, layers, origin, doc } = page(t);
  open();
  key('End');
  key('ArrowUp');
  assert.equal(at(), 'more');
  key('ArrowLeft');
  assert.equal(at(), 'more', 'Left in the menu itself does nothing');
  for (const [enter, leave] of [['ArrowRight', 'ArrowLeft'], ['Enter', 'Escape'], [' ', 'ArrowLeft']]) {
    key(enter);
    assert.equal(at(), 'a', enter);
    assert.equal(item('more').getAttribute('aria-expanded'), 'true');
    key(leave);
    assert.equal(at(), 'more', leave);
    assert.equal(item('more').getAttribute('aria-expanded'), 'false');
    assert.equal(item('a'), undefined);
    assert.equal(layers(), 1);
  }
  key('ArrowRight');
  key('ArrowDown');
  assert.equal(at(), 'b');
  key('Enter');
  assert.deepEqual(ran, [], 'disabled');
  key('ArrowDown');
  key('ArrowDown');
  assert.equal(at(), 'a', 'wraps within the submenu');
  key('ArrowUp');
  key('Enter');
  assert.deepEqual(ran, ['c']);
  assert.equal(layers(), 0);
  origin.focus();
  open();
  key('End');
  key('ArrowUp');
  key('ArrowRight');
  key('Tab');
  assert.equal(layers(), 0);
  assert.equal(doc.activeElement, origin);
});

test('submenu: the pointer opens it; crossing another item on the way leaves it open for a moment; a disabled parent stays shut', t => {
  const { open, item, at, layers, ran } = page(t);
  open({ at: { x: 5, y: 5 } });
  item('three').fire('pointermove', { clientX: 5, clientY: 5 });
  assert.equal(at(), 'one', 'the menu appearing under a still pointer moves nothing');
  item('more').fire('pointermove', { clientX: 20, clientY: 60 });
  assert.equal(at(), 'more', 'the parent keeps the focus');
  assert.ok(item('a'));
  item('end').fire('pointermove', { clientX: 60, clientY: 70 });
  assert.ok(item('a'), 'still there');
  item('a').fire('pointermove', { clientX: 120, clientY: 60 });
  t.mock.timers.tick(1000);
  assert.equal(at(), 'a', 'reached');
  item('one').fire('pointermove', { clientX: 20, clientY: 10 });
  t.mock.timers.tick(1000);
  assert.equal(item('a'), undefined, 'left for good');
  assert.equal(at(), 'one');
  item('more').press();
  item('a').press();
  assert.deepEqual(ran, ['a']);
  assert.equal(layers(), 0);
  open({ items: [{ id: 'm', label: 'M', disabled: true, reason: 'Nothing', submenu: [] }] });
  item('m').fire('pointermove', { clientX: 1, clientY: 2 });
  item('m').press();
  assert.equal(item('m').getAttribute('aria-expanded'), 'false');
});

test('placement: inside a small viewport from every corner; below an anchor or above it; a submenu turns left', () => {
  const viewport = { width: 320, height: 240 };
  const size = { width: 200, height: 180 };
  const inside = ({ left, top }, { width, height }) => left >= 0 && top >= 0 && left + width <= viewport.width && top + height <= viewport.height;
  for (const point of [{ x: 0, y: 0 }, { x: 319, y: 0 }, { x: 0, y: 239 }, { x: 319, y: 239 }]) {
    assert.ok(inside(placeMenu(point, size, viewport), size), JSON.stringify(point));
  }
  assert.deepEqual(placeMenu({ x: 50, y: 20 }, size, viewport), { left: 50, top: 20 }, 'at the pointer when it fits');
  const tall = { width: 200, height: 900 };
  assert.ok(placeMenu({ x: 10, y: 100 }, tall, viewport).top >= 0, 'too tall: from the top (it scrolls)');
  const rect = (left, top) => ({ left, top, width: 80, height: 20, right: left + 80, bottom: top + 20 });
  assert.deepEqual(placeMenu({ rect: rect(10, 10) }, { width: 100, height: 60 }, viewport), { left: 10, top: 32 });
  assert.deepEqual(placeMenu({ rect: rect(10, 200) }, { width: 100, height: 60 }, viewport), { left: 10, top: 138 });
  const sub = { width: 100, height: 60 };
  assert.ok(placeSubmenu(rect(10, 10), sub, viewport).left >= 80, 'to the right');
  assert.ok(placeSubmenu(rect(200, 10), sub, viewport).left + 100 <= 210, 'to the left of its item');
  for (const at of [rect(10, 230), rect(130, 230), rect(240, 0)]) assert.ok(inside(placeSubmenu(at, sub, viewport), sub));
});

test('placement: the measured menu is put on the page inside the window; long menus scroll and keep the last item reachable', t => {
  const { doc, open, win } = page(t);
  Object.assign(win, { innerWidth: 300, innerHeight: 200 });
  const create = doc.createElement;
  doc.createElement = tag => { const node = create(tag); node.rect = { left: 0, top: 0, width: 180, height: 120 }; return node; };
  const menu = open({ at: { x: 290, y: 190 } });
  const { style } = menu.element.querySelector('.menu');
  assert.ok(parseInt(style.left, 10) + 180 <= 300 && parseInt(style.top, 10) + 120 <= 200);
  const css = readFileSync(new URL('../style.css', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const rule = css.match(/\n\.menu \{[^}]*\}/)[0];
  assert.match(rule, /max-height: calc\(100vh - \d+px\)/);
  assert.match(rule, /max-width: /);
  assert.match(rule, /overflow-y: auto/);
});

test('keys: the context key and Shift+F10, not with other modifiers, not while composing', () => {
  const key = (name, extra) => ({ type: 'keydown', key: name, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, ...extra });
  assert.equal(contextKey(key('ContextMenu')), 'ContextMenu');
  assert.equal(contextKey(key('F10', { shiftKey: true })), 'Shift+F10');
  for (const other of [key('F10'), key('ContextMenu', { ctrlKey: true }), key('F10', { shiftKey: true, altKey: true }), key('ContextMenu', { isComposing: true }),
    key('ContextMenu', { keyCode: 229 }), key('F10', { shiftKey: true, isComposing: true }), { ...key('ContextMenu'), type: 'keyup' }]) assert.equal(contextKey(other), null);
  const help = SHORTCUT_HELP.map(([keys, what]) => `${keys}: ${what}`).join('\n');
  assert.match(help, /Right-click/);
  assert.match(help, /Context menu key/i);
  assert.match(help, /Shift\+F10[^\n]*not in a terminal|outside a terminal[^\n]*/i);
  assert.match(help, /Shift\+right-click/i);
  assert.match(help, /finished agent panes/);
  for (const place of [/capture/, /log/, /document/, /finder/]) assert.match(SHORTCUT_HELP.find(([keys]) => keys === 'Right-click')[1], place);
  assert.doesNotMatch(SHORTCUT_HELP.find(([keys]) => keys === 'Right-click')[1], /notice|divider|empty|toolbar/);
  assert.match(SHORTCUT_HELP.find(([keys]) => keys === 'Shift+F10')[1], /outside a terminal or capture/);
  assert.match(SHORTCUT_HELP.find(([keys]) => keys === 'Shift+right-click')[1], /HTML document/);
});

// ---- what each menu offers ----

const byId = items => Object.fromEntries(items.filter(item => !item.separator).map(item => [item.id, item]));
const ids = items => items.map(item => (item.separator ? '|' : item.id));
const moves = M.moveChoices(3, [{ id: 3, info: pane() }, { id: 5, info: pane({ id: 5, name: 'fw' }) }], [{ key: 't1', label: 'lab' }]);
const term = (info, extra = {}) => M.terminalMenu(info, { selection: '', mark: inputMark(info), busy: false, current: true, moves, ...extra });
const head = (info, extra = {}) => M.headMenu(info, { busy: false, current: true, logShown: false, moves, ...extra });
const row = (info, extra = {}) => M.rowMenu(info, { busy: false, current: false, moves, ...extra });

const INPUT_STATES = [
  // name, record, command, its text, whether Paste works
  ['S0 free', {}, 'take', /^Take input$/, false],
  ['S1 you alone', held, 'release', /^Release input$/, true],
  ['S1 taken back', { ...held, reclaimed: true }, 'release', /^Release input$/, true],
  ['S2 an agent alone', byAgent, 'take', /^Take over from checker$/, false],
  ['S2 an agent called "you"', { ...byAgent, ownerAgent: 'you' }, 'take', /^Take over from agent you$/, false],
  ['S2 the legacy agent', { ...byAgent, ownerAgent: null }, 'take', /^Take over from the agent$/, false],
  ['S3 shared, free lease', { ...sharing, generation: 5 }, 'take', /^Take input alone \(ends sharing\)$/, true],
  ['S4 shared with an agent', { ...sharing, ...byAgent }, 'take', /^Take input alone \(ends sharing\)$/, true],
];

test('input states: the command, Paste, Share and Lock follow the lease, not who opened or watches the pane', () => {
  for (const [name, state, command, label, canPaste] of INPUT_STATES) {
    for (const guarded of [false, true]) {
      for (const creator of [{}, { createdBy: 'agent', createdByAgent: 'builder', watchingAgents: ['watcher'], watched: true }]) {
        const info = pane({ ...state, guarded, ...creator });
        const where = `${name} guarded=${guarded} by=${info.createdBy}`;
        for (const [area, items] of [['body', term(info)], ['head', head(info)], ['list', row(info)]]) {
          const item = byId(items)[command];
          assert.match(item.label, label, `${where} ${area}`);
          assert.equal(!!item.disabled, false, `${where} ${area}`);
          assert.equal(byId(items)[command === 'take' ? 'release' : 'take'], undefined);
          assert.doesNotMatch(item.label, /builder|watcher/);
        }
        for (const items of [head(info), row(info)]) {
          const { share, lock } = byId(items);
          assert.deepEqual([share.checked, share.on, !!share.disabled], [!!info.shared, !info.shared, false], where);
          assert.deepEqual([lock.checked, lock.on, !!lock.disabled], [guarded, !guarded, false], where);
        }
        const { paste } = byId(term(info));
        assert.equal(!paste.disabled, canPaste, where);
        if (!canPaste) assert.match(paste.reason, command === 'take' && info.owner === 'agent' ? /has input/ : /Take input first/, where);
        assert.equal(byId(term(info)).share, undefined, 'the body has no Share or Lock');
        assert.equal(byId(term(info)).lock, undefined);
      }
    }
  }
  assert.match(byId(head(pane({ ...sharing, ...byAgent }))).take.note, /checker/, 'a shared pane names the agent typing in it');
});

test('every kind in every state: the entries, their state, and the input command matching the header button', () => {
  for (const kind of ['shell', 'ssh', 'uart', 'can', 'eth', 'doc']) {
    const inputs = ['shell', 'ssh', 'uart'].includes(kind);
    for (const status of ['starting', 'running', 'exited', 'error']) {
      for (const state of [{}, held, byAgent, sharing]) {
        const info = pane({ kind, status, ...(inputs ? state : {}) });
        const where = `${kind} ${status}`;
        for (const items of [head(info), row(info)]) {
          const all = byId(items);
          const command = all.take ?? all.release;
          assert.equal(!!command, inputs, where);
          assert.equal(!!all.share, inputs, where);
          if (inputs) {
            assert.equal(!!command.disabled, inputButtonDisabled(info), where);
            assert.equal(!!all.share.disabled, status !== 'running', where);
            assert.equal(!!all.lock.disabled, status !== 'running', where);
            if (command.disabled) assert.ok(command.reason, where);
            if (all.share.disabled) assert.ok(all.share.reason && all.lock.reason, where);
          }
          assert.deepEqual(ids(items).slice(-2), ['|', 'close'], where + ': Close is last, behind a separator');
          assert.match(all.close.label, /^Close pane #3$/);
          assert.equal(ids(items).filter((id, at) => id === '|' && ids(items)[at - 1] === '|').length, 0, 'no double separators');
        }
        if (inputs) {
          const all = byId(term(info));
          assert.equal(!!(all.take ?? all.release).disabled, inputButtonDisabled(info), where);
          if (status !== 'running') assert.ok(all.paste.disabled && all.paste.reason, where);
        }
      }
    }
  }
});

test('terminal body: the order, the selection, the hints, and what Clear screen says', () => {
  assert.deepEqual(ids(term(pane(held))), ['copy', 'paste', 'selectAll', 'latest', '|', 'release', '|', 'move', 'log', '|', 'clear']);
  const none = byId(term(pane(held)));
  assert.equal(none.copy.disabled, true);
  assert.match(none.copy.reason, /select/i);
  const some = byId(term(pane(held), { selection: 'make' }));
  assert.equal(!!some.copy.disabled, false);
  assert.deepEqual([some.copy.hint, some.paste.hint, some.release.hint, some.log.hint], ['Ctrl+Shift+C', 'Ctrl+Shift+V', 'Ctrl+Shift+X', 'Ctrl+Shift+L']);
  assert.equal(some.clear.label, 'Clear screen');
  assert.equal(some.clear.note, 'Full log keeps the output (up to its limit)');
  assert.equal(!!some.clear.disabled, false);
  assert.equal(!!byId(term(pane(byAgent))).clear.disabled, false, 'it needs no input');
  const full = byId(term(pane(held), { alternate: true })).clear;
  assert.ok(full.disabled && full.reason, 'a full-screen program would lose its picture');
  for (const item of [none.selectAll, none.latest]) assert.equal(!!item.disabled, false);
});

test('a busy input change, or an open release question, holds back Paste and every control', () => {
  const info = pane({ ...sharing, ...byAgent });
  for (const items of [term(info, { busy: true }), head(info, { busy: true }), row(info, { busy: true })]) {
    const all = byId(items);
    for (const item of [all.take, all.paste, all.share, all.lock].filter(Boolean)) assert.ok(item.disabled && item.reason, item.id);
    for (const item of [all.rename, all.close, all.copy && all.selectAll].filter(Boolean)) assert.equal(!!item.disabled, false, item.id);
  }
});

test('a server before sharing: no Share or Lock; a lease without a valid generation cannot paste', () => {
  const old = { id: 3, run: 'r', kind: 'shell', title: 'zsh', status: 'running', owner: 'human', generation: 4 };
  assert.deepEqual(ids(head(old)), ['rename', 'move', 'log', 'save', '|', 'release', '|', 'close']);
  assert.equal(!!byId(term(old)).paste.disabled, false);
  assert.equal(byId(term({ ...old, generation: undefined })).paste.disabled, true);
});

test('pane head: the order, the log check, the shortcuts of the current pane only, and who opened it', () => {
  assert.deepEqual(ids(head(pane(held))), ['rename', 'move', 'log', 'save', '|', 'release', 'share', 'lock', '|', 'close']);
  assert.deepEqual(ids(head(pane({ kind: 'doc' }))), ['rename', 'move', 'log', 'save', '|', 'close']);
  assert.equal(byId(head(pane())).log.checked, false);
  assert.equal(byId(head(pane(), { logShown: true })).log.checked, true);
  assert.equal(byId(head(pane(), { current: false })).take.hint, undefined);
  assert.equal(byId(head(pane(), { current: false })).log.hint, undefined);
  assert.equal(byId(head(pane())).take.hint, 'Ctrl+Shift+X');
  assert.match(byId(head(pane({ createdBy: 'agent', createdByAgent: 'builder' }))).close.note, /builder/);
  assert.equal(byId(head(pane())).close.note, undefined);
});

test('swap or move: the panes of the tab, then the other tabs, as the header select lists them; none is disabled with a reason', () => {
  const { move } = byId(head(pane()));
  assert.equal(move.label, 'Swap or move');
  assert.deepEqual(move.submenu.map(item => item.label ?? '|'), ['Swap with #5 fw', '|', 'Move to lab']);
  assert.deepEqual(moves.map(choice => choice.value), ['5', 'tab:t1']);
  const only = byId(head(pane(), { moves: M.moveChoices(3, [{ id: 3, info: pane() }], []) })).move;
  assert.ok(only.disabled && only.reason);
});

test('swap or move is the same in every menu of a pane, wherever it is opened', () => {
  const { move } = byId(head(pane()));
  const others = {
    terminal: term(pane()), capture: M.captureMenu(pane({ kind: 'eth' }), { selection: '', current: true, alternate: false, moves }),
    log: M.logMenu({ line: null, text: '', words: '', crosses: false, moves }), document: M.docMenu(pane({ kind: 'doc' }), { markdown: true, text: '', current: true, moves }),
    ended: M.endedMenu(pane({ status: 'exited' }), { canReopen: true, moves }), row: row(pane()),
  };
  for (const [name, items] of Object.entries(others)) assert.deepEqual(byId(items).move, move, name);
});

test('ended strip: Save log, Reopen when the pane can, and Close last', () => {
  const info = pane({ status: 'exited' });
  assert.deepEqual(ids(M.endedMenu(info, { canReopen: true, moves })), ['save', 'reopen', '|', 'move', '|', 'close']);
  assert.match(byId(M.endedMenu(info, { canReopen: true, moves })).reopen.note, /new session.*takes input/i);
  assert.doesNotMatch(byId(M.endedMenu({ ...info, kind: 'can' }, { canReopen: true, moves })).reopen.note, /input/);
  assert.deepEqual(ids(M.endedMenu(info, { canReopen: false, moves })), ['save', '|', 'move', '|', 'close']);
  assert.deepEqual(ids(M.endedMenu({ ...info, kind: 'doc' }, { canReopen: true, moves })), ['save', '|', 'move', '|', 'close']);
});

test('pane list and tab: the order and words', () => {
  assert.deepEqual(ids(row(pane())), ['go', 'rename', 'move', '|', 'take', 'share', 'lock', '|', 'close']);
  assert.equal(byId(row(pane())).go.hint, 'Enter');
  assert.deepEqual(ids(row(pane({ kind: 'can' }))), ['go', 'rename', 'move', '|', 'close']);
  assert.deepEqual(M.groupMenu(true).map(item => [item.id, item.label]), [['expand', 'Expand group']]);
  assert.deepEqual(M.groupMenu(false).map(item => [item.id, item.label]), [['collapse', 'Collapse group']]);
  const [some] = M.tabMenu(2);
  assert.deepEqual([some.label, !!some.disabled], ['Close finished agent panes (2)', false]);
  assert.equal(some.title, 'Exited or failed panes that agents opened in this tab. Running panes and your panes stay.');
  const [none] = M.tabMenu(0);
  assert.deepEqual([none.label, none.disabled, none.reason], ['Close finished agent panes (0)', true, 'No exited or failed agent panes in this tab']);
});

// ---- reading views (M2) ----

const INPUT_ITEMS = ['paste', 'take', 'release', 'share', 'lock'];

test('capture body: the order, no input command, and a filter for one selected line only', () => {
  for (const kind of ['can', 'eth']) {
    const items = extra => M.captureMenu(pane({ kind }), { selection: '', current: true, alternate: false, moves, ...extra });
    assert.deepEqual(ids(items()), ['copy', 'selectAll', 'latest', '|', 'filterLog', '|', 'move', 'log', '|', 'clear']);
    for (const id of INPUT_ITEMS) assert.equal(byId(items())[id], undefined, id);
    const none = byId(items());
    assert.ok(none.copy.disabled && none.filterLog.disabled && none.copy.reason && none.filterLog.reason);
    const one = byId(items({ selection: '7E0 [8]' }));
    assert.deepEqual([!!one.copy.disabled, one.copy.copy, !!one.filterLog.disabled, one.filterLog.query], [false, '7E0 [8]', false, '7E0 [8]']);
    for (const selection of ['a\nb', 'a\r\nb', '   ']) {
      const more = byId(items({ selection }));
      assert.deepEqual([!!more.copy.disabled, !!more.filterLog.disabled], [false, true], JSON.stringify(selection));
      assert.match(more.filterLog.reason, /one line/);
    }
    assert.deepEqual([one.copy.hint, one.log.hint, one.log.on], ['Ctrl+Shift+C', 'Ctrl+Shift+L', true]);
    assert.equal(byId(items({ current: false })).log.hint, undefined);
    assert.equal(one.clear.note, 'Full log keeps the output (up to its limit)');
  }
});

test('full log: the line and the selection; what the bar above it does is not repeated', () => {
  const state = { line: null, text: '', words: '', crosses: false, moves };
  const items = extra => M.logMenu({ ...state, ...extra });
  assert.deepEqual(ids(items()), ['copy', 'filterLog', '|', 'move']);
  const line = { text: 'boot ok', timed: '14:02:00.000  boot ok' };
  assert.deepEqual(ids(items({ line })), ['copyLine', 'copyTimed', '|', 'copy', 'filterLog', '|', 'move']);
  assert.deepEqual([byId(items({ line })).copyLine.copy, byId(items({ line })).copyTimed.copy], [line.text, line.timed]);
  const blank = byId(items({ line: { text: '', timed: '14:02:00.000  ' } }));
  assert.deepEqual([!!blank.copyLine.disabled, !!blank.copyTimed.disabled], [true, false], 'nothing to copy in an empty line but its time');
  const all = extra => byId(items(extra));
  const some = all({ text: '14:02  boot', words: 'boot' });
  assert.deepEqual([some.copy.copy, some.filterLog.query], ['14:02  boot', 'boot'], 'the time is not searched for');
  assert.ok(all({ text: 'a\nb', words: 'a\nb' }).filterLog.disabled);
  assert.ok(all({ text: '14:02', words: '' }).filterLog.disabled);
  for (const item of [all({ crosses: true }).copy, all({ crosses: true }).filterLog]) assert.ok(item.disabled && /beyond this log/.test(item.reason));
});

test('document: the selection, a link, a code block, and the source strip', () => {
  const source = { path: '/tmp/out/report.md', file: 'report.md' };
  const md = { source: null, text: '', crosses: false, link: null, code: null };
  const items = (about, current = true) => M.docMenu(pane({ kind: 'doc' }), { ...about, current, moves });
  assert.deepEqual(ids(items({ ...md, markdown: true })), ['copy', 'selectAll', '|', 'move', 'log']);
  assert.deepEqual(ids(items({ ...md, markdown: true, source })), ['copy', 'selectAll', '|', 'copyPath', 'copyFile', '|', 'move', 'log']);
  const link = { href: 'https://example.com/a' };
  assert.deepEqual(ids(items({ ...md, markdown: true, link })), ['openLink', 'copyLink', '|', 'copy', 'selectAll', '|', 'move', 'log']);
  assert.equal(byId(items({ ...md, markdown: true, link })).copyLink.copy, 'https://example.com/a');
  assert.equal(byId(items({ ...md, markdown: true, link })).openLink.link, link);
  assert.deepEqual(ids(items({ ...md, markdown: true, code: 'make' })), ['copyCode', '|', 'copy', 'selectAll', '|', 'move', 'log']);
  assert.ok(byId(items({ ...md, markdown: true, code: '' })).copyCode.disabled);
  assert.deepEqual(ids(items({ ...md, source })), ['copyPath', 'copyFile', '|', 'move', 'log']);
  assert.deepEqual([byId(items({ ...md, source })).copyPath.copy, byId(items({ ...md, source })).copyFile.copy], [source.path, source.file]);
  assert.deepEqual(ids(items({ ...md, source: { path: '', file: '' } })), ['move', 'log'], 'nothing shown, nothing to copy');
  assert.ok(byId(items({ ...md, markdown: true })).copy.disabled);
  assert.match(byId(items({ ...md, markdown: true, crosses: true })).copy.reason, /beyond this document/);
  for (const each of items({ ...md, markdown: true, source, link, code: 'x' })) assert.ok(![...INPUT_ITEMS, 'clear', 'close'].includes(each.id), each.id);
  assert.equal(byId(items({ ...md, source }, false)).log.hint, undefined);
});