// The pane list beside the workspace (lib/sidebar.js): groups by kind, group and creator, row
// text, tree keys and focus, saved state, the go check and the focus fallback. Plus structure
// checks of index.html, style.css and app.js that back up the browser checks.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import * as F from '../lib/find.js';
import * as L from '../lib/layout.js';
import * as S from '../lib/sidebar.js';
import * as T from '../lib/tabs.js';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const tree = ids => ids.reduce((built, id) => L.split(built, L.ids(built).at(-1), id, 'right'), null);
const tab = (group, index, ids) => ({ key: T.tabKey(group, index), group, index, tree: tree(ids) });
const agent = (id, extra) => ({ id, run: 'r-' + id, createdBy: 'agent', status: 'running', owner: null, ...extra });
const human = (id, extra) => ({ id, run: 'r-' + id, createdBy: 'human', status: 'running', owner: null, group: null, ...extra });

// Six kinds; UART and Shell panes in different tabs; a document; the legacy shared agent; an
// unknown kind; a pane in no tab; panes without a group; a real group named "Ungrouped". Pane 7
// was opened in "fw" and dragged to Main; "fw" overflowed into "fw · 2".
const infos = [
  human(1, { kind: 'shell', title: 'shell', owner: 'human' }),
  agent(2, { kind: 'shell', title: 'shell', group: 'fw', createdByAgent: 'alice', owner: 'agent', ownerAgent: 'alice', name: 'fw-build' }),
  agent(3, { kind: 'uart', title: '/dev/ttyUSB0 @ 115200', group: 'fw', createdByAgent: 'alice', name: 'Boot console', purpose: 'uart-boot-log' }),
  agent(4, { kind: 'uart', title: '/dev/ttyUSB1 @ 115200', group: 'fw', createdByAgent: 'alice', name: 'uart-app-log' }),
  agent(5, { kind: 'eth', title: 'Ethernet simulation', group: 'diag', createdByAgent: 'bob', status: 'exited', name: 'doip-capture' }),
  agent(6, { kind: 'can', title: 'Simulation', group: 'diag', createdByAgent: 'bob', name: 'can-trace' }),
  agent(7, { kind: 'ssh', title: 'pi@board-a', group: 'fw', createdByAgent: 'bob', status: 'error', name: 'board' }),
  agent(8, { kind: 'shell', title: 'shell', group: 'bench rig', createdByAgent: null, owner: 'agent', ownerAgent: null }),
  agent(9, { kind: 'doc', title: 'report.md', group: 'fw', createdByAgent: 'alice', name: 'fw-report' }),
  agent(10, { kind: 'shell', title: 'shell', group: 'Ungrouped', createdByAgent: 'carol', name: 'odd-group' }),
  human(11, { kind: 'gpib', title: 'GPIB bus' }),
  human(12, { kind: 'shell', title: 'shell', status: 'starting', name: '<b>"빌드"</b>' }),
];
const tabs = [tab(null, 1, [1, 7, 11]), tab('fw', 1, [2, 3]), tab('fw', 2, [4, 9]), tab('diag', 1, [5, 6]), tab('Ungrouped', 1, [10]), tab('bench rig', 1, [8])];
const rows = F.rowsFor(infos, tabs);
const shape = groups => groups.map(group => [group.key, group.label, group.count, group.rows.map(row => row.id)]);

test('by kind: the six kinds present in the finder order, unknown kinds last, rows by tab, place, then ID', () => {
  assert.deepEqual(shape(S.groupsFor(rows, 'kind')), [
    ['k:shell', 'Shell', 5, [1, 2, 10, 8, 12]],
    ['k:ssh', 'SSH', 1, [7]],
    ['k:uart', 'UART', 2, [3, 4]],
    ['k:can', 'CAN', 1, [6]],
    ['k:eth', 'ETH', 1, [5]],
    ['k:doc', 'DOC', 1, [9]],
    ['k:gpib', 'gpib', 1, [11]],
  ]);
  assert.deepEqual(shape(S.groupsFor(rows)), shape(S.groupsFor(rows, 'kind')), 'kind is the default');
  // Two unknown kinds go by name, after every known one; a missing kind still has a label.
  const odd = F.rowsFor([human(20, { kind: 'zz' }), human(21, { kind: 'aa' }), human(22, { kind: undefined }), human(23, { kind: 'shell' })], []);
  assert.deepEqual(shape(S.groupsFor(odd, 'kind')), [['k:shell', 'Shell', 1, [23]], ['k:aa', 'aa', 1, [21]], ['k:', 'unknown', 1, [22]], ['k:zz', 'zz', 1, [20]]]);
});

test('by group: no group first, a real "Ungrouped" group apart from it, overflow tabs and moved panes stay in their group', () => {
  const groups = S.groupsFor(rows, 'group');
  assert.deepEqual(shape(groups), [
    ['g0', 'Ungrouped', 3, [1, 11, 12]],
    ['g:bench rig', 'bench rig', 1, [8]],
    ['g:diag', 'diag', 2, [5, 6]],
    ['g:fw', 'fw', 5, [7, 2, 3, 4, 9]],
    ['g:Ungrouped', 'Ungrouped', 1, [10]],
  ]);
  const fw = groups.find(group => group.key === 'g:fw');
  // Pane 7 is in group fw but its row says Main; panes 4 and 9 say fw · 2.
  assert.deepEqual(fw.rows.map(row => row.tabLabel), ['Main', 'fw', 'fw', 'fw · 2', 'fw · 2']);
  assert.equal(S.rowText(fw.rows[0], 'group').detail, 'SSH · error · Main');
  assert.equal(S.rowText(fw.rows[3], 'group').detail, 'UART · running · fw · 2');
});

test('by creator: You first, then agent IDs by name; the legacy agent has its own group', () => {
  assert.deepEqual(shape(S.groupsFor(rows, 'creator')), [
    ['c0', 'You', 3, [1, 11, 12]],
    ['c:agent', 'agent', 1, [8]],
    ['c:alice', 'alice', 4, [2, 3, 4, 9]],
    ['c:bob', 'bob', 3, [7, 5, 6]],
    ['c:carol', 'carol', 1, [10]],
  ]);
});

test('every pane appears exactly once in every mode, and the counts add up', () => {
  for (const mode of S.MODES) {
    const groups = S.groupsFor(rows, mode);
    const listed = groups.flatMap(group => group.rows.map(row => row.id)).sort((a, b) => a - b);
    assert.deepEqual(listed, infos.map(info => info.id), mode);
    assert.ok(groups.every(group => group.count === group.rows.length && group.count > 0), mode + ': no empty group');
    assert.equal(new Set(groups.map(group => group.key)).size, groups.length, mode + ': keys are unique');
  }
  assert.deepEqual(S.groupsFor([], 'kind'), []);
});

test('two-line rows: no kind on line two inside a kind group; holder, read only, RX only, tab and no tab', () => {
  const byId = Object.fromEntries(rows.map(row => [row.id, row]));
  const text = (id, mode = 'kind', extra) => S.rowText(byId[id], mode, extra);
  assert.deepEqual([text(3).head, text(3).detail], ['#3 Boot console', 'running · fw']);
  assert.equal(text(1).detail, 'running · You · Main');
  assert.equal(text(2).detail, 'running · alice · fw', 'an agent holding input');
  assert.equal(text(8).detail, 'running · agent · bench rig', 'the legacy agent');
  assert.equal(text(9).detail, 'running · read only · fw · 2');
  assert.equal(text(6).detail, 'running · RX only · diag');
  assert.equal(text(5).detail, 'exited · RX only · diag');
  assert.equal(text(12).detail, 'starting · no tab');
  assert.equal(text(11).detail, 'running · Main');
  // Other modes put the kind first.
  assert.equal(text(3, 'group').detail, 'UART · running · fw');
  assert.equal(text(9, 'creator').detail, 'DOC · running · read only · fw · 2');
  assert.equal(text(11, 'creator').detail, 'gpib · running · Main');
  // The accessible name and tooltip carry everything, show requests included.
  const label = text(3, 'kind', { show: true }).label;
  for (const part of ['Pane 3', 'Boot console', 'UART', 'running', 'input free', 'tab fw', 'group “fw”', 'opened by alice', 'asked you to look']) {
    assert.ok(label.includes(part), part);
  }
  assert.ok(!text(3).label.includes('asked you'), 'no show request, no mention');
  assert.match(text(3).title, /^#3 Boot console\nUART · running\ntab: fw\ngroup: fw\nopened by: alice\npurpose: uart-boot-log\ntitle: \/dev\/ttyUSB0 @ 115200$/);
  assert.match(text(1).label, /input held by you/);
  assert.match(text(12).label, /in no tab, no group, opened by you/);
  // Names are data: markup stays text for the DOM's textContent.
  assert.equal(text(12).head, '#12 <b>"빌드"</b>');
});

test('visible items: groups and the rows of expanded groups; collapsed rows are skipped', () => {
  const groups = S.groupsFor(rows, 'kind');
  const all = S.visibleItems(groups);
  assert.equal(all.length, groups.length + rows.length);
  assert.deepEqual(all.slice(0, 3).map(item => item.key), ['k:shell', 'p:1:r-1', 'p:2:r-2']);
  const folded = S.visibleItems(groups, new Set(['k:shell', 'k:uart']));
  assert.deepEqual(folded.map(item => item.key), ['k:shell', 'k:ssh', 'p:7:r-7', 'k:uart', 'k:can', 'p:6:r-6', 'k:eth', 'p:5:r-5', 'k:doc', 'p:9:r-9', 'k:gpib', 'p:11:r-11']);
  assert.ok(folded.filter(item => item.type === 'pane').every(item => item.groupKey !== 'k:shell'));
  assert.equal(S.paneKey({ id: 4, run: undefined }), 'p:4:', 'an old server without runs');
});

test('tree keys: arrows, Home/End, expand, collapse, child, parent, Enter and Space; IME and modifiers are left alone', () => {
  const group = { type: 'group', key: 'k:uart' };
  const pane = { type: 'pane', key: 'p:3:r-3', groupKey: 'k:uart' };
  const key = (name, extra = {}) => ({ key: name, isComposing: false, keyCode: 0, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, ...extra });
  assert.equal(S.treeKey(key('ArrowDown'), pane), 'next');
  assert.equal(S.treeKey(key('ArrowUp'), group), 'previous');
  assert.equal(S.treeKey(key('Home'), pane), 'first');
  assert.equal(S.treeKey(key('End'), pane), 'last');
  assert.equal(S.treeKey(key('ArrowRight'), group, { expanded: false }), 'expand');
  assert.equal(S.treeKey(key('ArrowRight'), group, { expanded: true }), 'child');
  assert.equal(S.treeKey(key('ArrowRight'), pane), null);
  assert.equal(S.treeKey(key('ArrowLeft'), group, { expanded: true }), 'collapse');
  assert.equal(S.treeKey(key('ArrowLeft'), group, { expanded: false }), null);
  assert.equal(S.treeKey(key('ArrowLeft'), pane), 'parent');
  assert.equal(S.treeKey(key('Enter'), group), 'toggle');
  assert.equal(S.treeKey(key(' '), group), 'toggle');
  assert.equal(S.treeKey(key('Enter'), pane), 'go');
  assert.equal(S.treeKey(key(' '), pane), 'go');
  assert.equal(S.treeKey(key('Escape'), pane), 'escape');
  assert.equal(S.treeKey(key('Tab'), pane), null, 'Tab leaves the tree');
  assert.equal(S.treeKey(key('a'), pane), null);
  for (const name of ['Enter', 'ArrowDown', 'Escape', ' ']) {
    assert.equal(S.treeKey(key(name, { isComposing: true }), pane), null, name + ' in a composition');
    assert.equal(S.treeKey(key(name, { keyCode: 229 }), pane), null, name + ' keyCode 229');
  }
  for (const mod of ['ctrlKey', 'altKey', 'metaKey', 'shiftKey']) assert.equal(S.treeKey(key('ArrowDown', { [mod]: true }), pane), null, mod);
  assert.equal(S.treeKey(key('ArrowDown'), null), null, 'no item');
});

test('moves stop at the ends; child and parent stay put where there is none', () => {
  const items = S.visibleItems(S.groupsFor(rows, 'kind'), new Set(['k:ssh']));
  const at = key => items.findIndex(item => item.key === key);
  assert.equal(S.moveIndex(items, 0, 'previous'), 0);
  assert.equal(S.moveIndex(items, items.length - 1, 'next'), items.length - 1);
  assert.equal(S.moveIndex(items, 0, 'next'), 1);
  assert.equal(S.moveIndex(items, 5, 'first'), 0);
  assert.equal(S.moveIndex(items, 0, 'last'), items.length - 1);
  assert.equal(S.moveIndex(items, at('k:uart'), 'child'), at('p:3:r-3'));
  assert.equal(S.moveIndex(items, at('k:ssh'), 'child'), at('k:ssh'), 'a collapsed group has no visible child');
  assert.equal(S.moveIndex(items, at('p:4:r-4'), 'parent'), at('k:uart'));
  assert.equal(S.moveIndex([], 0, 'next'), -1);
});

test('the keyboard enters at the current pane, its collapsed group, or the first item', () => {
  const groups = S.groupsFor(rows, 'kind');
  assert.equal(S.startKey(groups, new Set(), 4), 'p:4:r-4');
  assert.equal(S.startKey(groups, new Set(['k:uart']), 4), 'k:uart');
  assert.equal(S.startKey(groups, new Set(), null), 'k:shell');
  assert.equal(S.startKey(groups, new Set(), 999), 'k:shell');
  assert.equal(S.startKey([], new Set(), 1), null);
});

test('go check: a closed pane, another run and a pane in no tab move nowhere; only a live placed row moves once', () => {
  const current = new Map(infos.map(info => [info.id, info]));
  const tabKeyOf = id => tabs.find(each => L.contains(each.tree, id))?.key ?? null;
  const byId = Object.fromEntries(rows.map(row => [row.id, row]));
  const moved = [];
  const pick = row => { if (S.goCheck(row, current, tabKeyOf) === 'ok') moved.push(row.id); };
  assert.equal(S.goCheck(byId[4], current, tabKeyOf), 'ok');
  assert.equal(S.goCheck({ ...byId[4], run: 'r-old' }, current, tabKeyOf), 'stale', 'restarted under the same ID');
  assert.equal(S.goCheck({ ...byId[4], id: 99 }, current, tabKeyOf), 'stale', 'closed');
  assert.equal(S.goCheck(byId[12], current, tabKeyOf), 'no_tab');
  assert.equal(S.goCheck({ ...byId[1], run: undefined }, current, tabKeyOf), 'ok', 'an old server without runs: ID only');
  pick({ ...byId[4], run: 'r-old' });
  pick(byId[12]);
  pick({ ...byId[4], id: 99 });
  assert.deepEqual(moved, []);
  pick(byId[4]);
  assert.deepEqual(moved, [4]);
});

test('focus fallback: nearest row of the same group, then the group, then the first item, then nothing', () => {
  const groups = S.groupsFor(rows, 'kind');
  const before = S.visibleItems(groups);
  const without = (...ids) => S.visibleItems(S.groupsFor(rows.filter(row => !ids.includes(row.id)), 'kind'));
  assert.equal(S.fallbackKey(before, before, 'p:2:r-2'), 'p:2:r-2', 'still there');
  assert.equal(S.fallbackKey(before, without(2), 'p:2:r-2'), 'p:10:r-10', 'the next row of the group');
  assert.equal(S.fallbackKey(before, without(12), 'p:12:r-12'), 'p:8:r-8', 'the last row: the previous one');
  assert.equal(S.fallbackKey(before, without(3, 4), 'p:3:r-3'), 'k:shell', 'its group went with it: the first item');
  assert.equal(S.fallbackKey(before, without(7), 'p:7:r-7'), 'k:shell', 'the only row of a group');
  // The row went but its collapsed group is still there.
  const folded = S.visibleItems(S.groupsFor(rows.filter(row => row.id !== 4), 'kind'), new Set(['k:uart']));
  assert.equal(S.fallbackKey(before, folded, 'p:4:r-4'), 'k:uart', 'the nearer row is hidden: its group');
  // A restarted pane is another item.
  const restarted = S.visibleItems(S.groupsFor(F.rowsFor(infos.map(info => info.id === 3 ? { ...info, run: 'r-new' } : info), tabs), 'kind'));
  assert.equal(S.fallbackKey(before, restarted, 'p:3:r-3'), 'p:4:r-4');
  assert.equal(S.fallbackKey(before, [], 'p:3:r-3'), null, 'an empty list');
  assert.equal(S.fallbackKey([], before, 'p:404:x'), 'k:shell', 'unknown: the first item');
  // A lost group goes to the nearest group still listed.
  assert.equal(S.fallbackKey(before, without(9), 'k:doc'), 'k:gpib');
});

// ---- saved state ----

test('saved state round-trips; broken, foreign or partial values fall back field by field', () => {
  const state = S.setCollapsed(S.setCollapsed({ ...S.defaultState(), open: false, mode: 'group' }, 'group', 'g:fw', true), 'kind', 'k:uart', true);
  assert.deepEqual(S.parseState(S.serializeState(state)), state);
  assert.deepEqual(S.parseState(null), S.defaultState());
  assert.deepEqual(S.defaultState(), { open: true, mode: 'kind', collapsed: { kind: [], group: [], creator: [] } });
  for (const raw of ['{', 'null', '[]', '"x"', '42', 'true', '{"open":"yes","mode":"tab","collapsed":[1]}']) {
    assert.deepEqual(S.parseState(raw), S.defaultState(), raw);
  }
  assert.deepEqual(S.parseState('{"open":false,"mode":"bogus"}'), { ...S.defaultState(), open: false });
  assert.deepEqual(S.parseState('{"mode":"creator","collapsed":{"kind":["k:uart",3,null,"k:uart"],"group":"g:fw"}}').collapsed,
    { kind: ['k:uart'], group: [], creator: [] }, 'non-strings and duplicates dropped, a non-array ignored');
  // Only the user's choices are stored: never a peek or a focus.
  const stored = JSON.parse(S.serializeState({ ...state, peek: true, focus: 'p:1:r-1', query: 'x' }));
  assert.deepEqual(Object.keys(stored).sort(), ['collapsed', 'mode', 'open']);
});

test('a blocked store: reading gives the default, writing says no, nothing throws', () => {
  const blocked = { getItem() { throw new Error('SecurityError'); }, setItem() { throw new Error('QuotaExceededError'); } };
  assert.deepEqual(S.loadState(blocked), S.defaultState());
  assert.equal(S.saveState(blocked, S.defaultState()), false);
  assert.deepEqual(S.loadState(undefined), S.defaultState());
  const memory = new Map();
  const store = { getItem: key => memory.get(key) ?? null, setItem: (key, value) => memory.set(key, value) };
  assert.equal(S.saveState(store, { ...S.defaultState(), mode: 'creator' }), true);
  assert.equal(memory.has('loom.sidebar.v1'), true);
  assert.equal(S.loadState(store).mode, 'creator');
});

test('collapsing in one mode keeps the other modes\' keys; each mode keeps at most 200, the oldest go first', () => {
  let state = S.defaultState();
  state = S.setCollapsed(state, 'kind', 'k:uart', true);
  state = S.setCollapsed(state, 'group', 'g:gone-group', true);
  state = { ...state, mode: 'creator' };
  state = S.setCollapsed(state, 'creator', 'c:alice', true);
  assert.deepEqual(state.collapsed, { kind: ['k:uart'], group: ['g:gone-group'], creator: ['c:alice'] }, 'switching mode or a group not listed now keeps keys');
  state = S.setCollapsed(state, 'kind', 'k:uart', false);
  assert.deepEqual(state.collapsed.kind, []);
  for (let i = 0; i < 205; i++) state = S.setCollapsed(state, 'group', 'g:' + i, true);
  assert.equal(state.collapsed.group.length, S.MAX_COLLAPSED);
  assert.equal(S.MAX_COLLAPSED, 200);
  assert.deepEqual(state.collapsed.group.slice(0, 2), ['g:5', 'g:6'], 'the oldest went');
  assert.equal(state.collapsed.group.at(-1), 'g:204');
  state = S.setCollapsed(state, 'group', 'g:5', true);
  assert.equal(state.collapsed.group.at(-1), 'g:5', 'collapsed again: the newest');
  assert.equal(state.collapsed.group.length, 200);
  const big = JSON.stringify({ collapsed: { creator: Array.from({ length: 300 }, (_, i) => 'c:' + i) } });
  assert.deepEqual(S.parseState(big).collapsed.creator.slice(0, 1), ['c:100'], 'a stored list past the cap keeps its newest 200');
});

test('wide, narrow, wide: the user\'s open choice is kept, a peek is never saved and goes at the boundary', () => {
  let view = { open: true, peek: false };
  assert.equal(S.shown(view, true), true, 'wide and open: docked');
  assert.equal(S.shown(view, false), false, 'narrow: hidden at first');
  view = S.toggled(view, false);
  assert.deepEqual(view, { open: true, peek: true }, 'the toggle in a narrow window peeks; open is untouched');
  assert.equal(S.shown(view, false), true);
  assert.equal(JSON.parse(S.serializeState({ ...S.defaultState(), ...view })).peek, undefined, 'peek not stored');
  view = S.widthChanged(view);
  assert.deepEqual(view, { open: true, peek: false });
  assert.equal(S.shown(view, true), true, 'wide again: the saved open');
  view = S.toggled(view, true);
  assert.deepEqual(view, { open: false, peek: false }, 'the toggle in a wide window flips the saved open');
  view = S.widthChanged(S.toggled(view, false));
  assert.equal(S.shown(view, true), false, 'closed stays closed through a narrow peek');
  assert.equal(S.WIDE_QUERY, '(min-width: 900px)');
});

// ---- fix 1 (arbitration round 1) ----

test('fix 1.1: agents named "free" and "you" hold the input as agents; only the user is You and only a free pane is free', () => {
  const held = F.rowsFor([
    agent(30, { kind: 'shell', name: 'a', owner: 'agent', ownerAgent: 'free' }),
    agent(31, { kind: 'shell', name: 'b', owner: 'agent', ownerAgent: 'you' }),
    human(32, { kind: 'shell', name: 'c', owner: 'human' }),
    human(33, { kind: 'shell', name: 'd' }),
    agent(34, { kind: 'shell', name: 'e', owner: 'agent', ownerAgent: 'side-check' }),
  ], [tab(null, 1, [30, 31, 32, 33, 34])]);
  const text = Object.fromEntries(held.map(row => [row.id, S.rowText(row, 'kind')]));
  assert.equal(text[30].detail, 'running · agent free · Main');
  assert.match(text[30].label, /input held by agent free/);
  assert.doesNotMatch(text[30].label, /input free/);
  assert.match(text[30].title, /input: agent free/);
  assert.equal(text[31].detail, 'running · agent you · Main');
  assert.match(text[31].label, /input held by agent you/);
  assert.doesNotMatch(text[31].label, /input held by you/);
  assert.match(text[31].title, /input: agent you/);
  assert.equal(text[32].detail, 'running · You · Main');
  assert.match(text[32].label, /input held by you/);
  assert.match(text[32].title, /input: You/);
  assert.equal(text[33].detail, 'running · Main');
  assert.match(text[33].label, /input free/);
  assert.equal(text[34].detail, 'running · side-check · Main');
  assert.match(text[34].label, /input held by agent side-check/);
});

test('fix 1.2: unknown kinds, even ones named like object members, are grouped last under their own name', () => {
  const odd = ['constructor', 'gpib', 'toString', '__proto__', 'hasOwnProperty', 'valueOf'];
  const mixed = F.rowsFor([human(40, { kind: 'shell' }), ...odd.map((kind, at) => human(41 + at, { kind })), human(50, { kind: 'doc' })], []);
  for (const mode of S.MODES) {
    const groups = S.groupsFor(mixed, mode);
    assert.equal(groups.reduce((sum, group) => sum + group.count, 0), mixed.length, mode);
  }
  const groups = S.groupsFor(mixed, 'kind');
  assert.deepEqual(groups.slice(0, 2).map(group => [group.key, group.label]), [['k:shell', 'Shell'], ['k:doc', 'DOC']]);
  const unknown = groups.slice(2);
  assert.deepEqual(unknown.map(group => group.label).sort(), [...odd].sort(), 'each under its own name');
  for (const group of unknown) {
    assert.equal(typeof group.label, 'string');
    assert.equal(group.key, 'k:' + group.label);
  }
  for (let at = 1; at < unknown.length; at++) assert.ok(unknown[at - 1].label.localeCompare(unknown[at].label) < 0, 'by name');
  for (const row of mixed) {
    const text = S.rowText(row, 'group');
    assert.equal(text.detail.split(' · ')[0], row.kind === 'shell' ? 'Shell' : row.kind === 'doc' ? 'DOC' : row.kind, `#${row.id}`);
  }
});

test('fix 1.3: a redraw keeps a focused item that is still listed without revealing it; a replacement is revealed', () => {
  const before = S.visibleItems(S.groupsFor(rows, 'kind'), new Set());
  const rowKey = id => S.paneKey(rows.find(row => row.id === id));
  assert.deepEqual(S.refocus(before, before, rowKey(2)), { key: rowKey(2), reveal: false }, 'still there: focus kept, scroll left alone');
  assert.deepEqual(S.refocus(before, before, 'k:can'), { key: 'k:can', reveal: false });
  const after = S.visibleItems(S.groupsFor(rows.filter(row => row.id !== 2), 'kind'), new Set());
  assert.deepEqual(S.refocus(before, after, rowKey(2)), { key: S.fallbackKey(before, after, rowKey(2)), reveal: true }, 'gone: the replacement is shown');
  assert.equal(S.refocus(before, [], rowKey(2)).key, null);
  assert.equal(S.refocus(before, before, null), null, 'focus was not in the tree');
  const app = read('../app.js');
  assert.match(app, /S\.refocus\(/, 'renderSidebar uses it');
  assert.match(app, /focusSideItem\(key, \{ reveal = true \} = \{\}\)/, 'moves reveal by default');
});

test('fix 1.4: with a peek open and the focus on the toggle, Escape closes it there and Tab or Shift+Tab out closes it', () => {
  const key = (k, extra) => ({ key: k, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, isComposing: false, keyCode: 0, ...extra });
  assert.equal(S.toggleKey(key('Escape'), { peek: true }), 'close');
  assert.equal(S.toggleKey(key('Tab'), { peek: true }), 'leave');
  assert.equal(S.toggleKey(key('Tab', { shiftKey: true }), { peek: true }), 'leave');
  assert.equal(S.toggleKey(key('Escape'), { peek: false }), null, 'docked or closed: the toggle keeps its keys');
  assert.equal(S.toggleKey(key('Tab'), { peek: false }), null);
  assert.equal(S.toggleKey(key('Escape', { isComposing: true }), { peek: true }), null, 'IME');
  assert.equal(S.toggleKey(key('Escape', { keyCode: 229 }), { peek: true }), null, 'IME');
  assert.equal(S.toggleKey(key('Tab', { ctrlKey: true }), { peek: true }), null, 'a browser shortcut');
  assert.equal(S.toggleKey(key('Enter'), { peek: true }), null);
  assert.equal(S.toggleKey(key(' '), { peek: true }), null);
  const app = read('../app.js');
  assert.match(app, /els\.toggle\.addEventListener\('keydown', event => \{\n\s+const action = S\.toggleKey\(event, this\.side\);/);
  assert.match(app, /els\.toggle\.addEventListener\('focusout'/, 'the focus going elsewhere from the toggle closes a peek');
});

// ---- structure (backs up the browser checks; does not replace them) ----

test('structure: the Panes toggle comes first; the list and the layout sit side by side in .work', () => {
  const html = read('../index.html');
  const header = html.slice(html.indexOf('<header'), html.indexOf('</header>'));
  assert.match(header, /^<header class="topbar">\s*<button id="side-toggle"[^>]*aria-controls="sidebar"[^>]*aria-expanded="(true|false)"[^>]*>Panes<\/button>/);
  assert.match(html, /<button id="find"[^>]*>Find<\/button>/, 'the finder button reads Find');
  const work = html.slice(html.indexOf('<div class="work">'), html.indexOf('</main>'));
  assert.ok(work.indexOf('<aside id="sidebar"') >= 0 && work.indexOf('<aside id="sidebar"') < work.indexOf('<main id="layout"'));
  assert.match(work, /<ul id="side-tree" class="side-tree" role="tree"/);
  assert.match(work, /<select id="side-mode"[^>]*aria-label="Group panes by"/);
  assert.match(work, /<button id="side-find"[^>]*>Find panes<\/button>/);
  assert.match(work, /<button id="side-hide"[^>]*aria-controls="sidebar"[^>]*aria-label="Hide the pane list"[^>]*>«<\/button>/, 'the list head has its own hide button');
  assert.match(read('../app.js'), /els\.hide\.addEventListener\('click', \(\) => \{ if \(this\.sideShown\(\)\) this\.toggleSidebar\(\); \}\)/);
  for (const id of ['finder', 'find-query', 'tabs', 'layout', 'auth', 'help-panel', 'notices']) assert.match(html, new RegExp(`id="${id}"`), id);
  assert.ok(html.indexOf('id="finder"') < html.indexOf('<div class="work">'), 'panels stay outside the wrapper');
  const css = read('../style.css');
  assert.match(css, /@media \(min-width: 900px\)/, 'the same boundary as WIDE_QUERY');
  assert.match(css, /\.side-tree \{[^}]*scrollbar-width: thin/);
  assert.match(css, /\.layout \{[^}]*min-width: 0/);
  assert.doesNotMatch(css.match(/\.sidebar \{[^}]*\}/)?.[0] ?? '', /transition/);
  const app = read('../app.js');
  assert.match(app, /overlayOpen\(\) \{\n\s+if \(this\.finder \|\| this\.tabMenu \|\| this\.side\.peek\) return true;/, 'a peek is busy; the docked list is not');
});
