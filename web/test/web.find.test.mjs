import assert from 'node:assert/strict';
import { test } from 'node:test';

import * as F from '../lib/find.js';
import * as L from '../lib/layout.js';
import * as T from '../lib/tabs.js';

const tree = ids => ids.reduce((built, id) => L.split(built, L.ids(built).at(-1), id, 'right'), null);
const tab = (key, label, group, index, ids) => ({ key, label, group, index, tree: tree(ids) });

// Five kinds; a group with a space and a Korean group; pane 7 was opened in group "fw" and the
// user dragged it to Main; "fw" overflowed into a second tab; pane 8 is an old view (no purpose,
// name or nameBy) from the legacy shared agent.
const infos = [
  { id: 1, run: 'r-1', kind: 'shell', title: 'shell', group: null, createdBy: 'human', owner: 'human', status: 'running', purpose: null, name: null, nameBy: null },
  { id: 2, run: 'r-2', kind: 'shell', title: 'shell', group: 'fw', createdBy: 'agent', createdByAgent: 'alice', owner: 'agent', ownerAgent: 'alice', status: 'running', purpose: 'fw-build', name: 'fw-build', nameBy: 'alice' },
  { id: 3, run: 'r-3', kind: 'uart', title: '/dev/ttyUSB0 @ 115200', group: 'fw', createdBy: 'agent', createdByAgent: 'alice', owner: null, status: 'running', purpose: 'uart-boot-log', name: 'Boot console', nameBy: 'human', watchingAgents: ['bob'] },
  { id: 4, run: 'r-4', kind: 'can', title: 'Simulation', group: 'fw', createdBy: 'agent', createdByAgent: 'alice', owner: null, status: 'running', purpose: 'can-trace', name: 'can-trace', nameBy: 'alice' },
  { id: 5, run: 'r-5', kind: 'eth', title: 'Ethernet simulation', group: '펌웨어 검증', createdBy: 'agent', createdByAgent: 'bob', owner: null, status: 'exited', purpose: 'doip-capture', name: 'doip-capture', nameBy: 'bob' },
  { id: 6, run: 'r-6', kind: 'shell', title: 'shell', group: '펌웨어 검증', createdBy: 'human', owner: null, status: 'running', purpose: null, name: '빌드 로그', nameBy: 'human' },
  { id: 7, run: 'r-7', kind: 'ssh', title: 'pi@board-a', group: 'fw', createdBy: 'agent', createdByAgent: 'bob', owner: null, status: 'error', purpose: 'board', name: 'board', nameBy: 'bob' },
  { id: 8, run: 'r-8', kind: 'shell', title: 'shell', group: 'bench rig', createdBy: 'agent', createdByAgent: null, owner: 'agent', ownerAgent: null, status: 'running' },
];
const tabs = [tab('main', 'Main', null, 1, [1, 7]), tab('t1', 'fw', 'fw', 1, [2, 3]), tab('t2', 'fw · 2', 'fw', 2, [4]),
  tab('t3', '펌웨어 검증', '펌웨어 검증', 1, [6, 5]), tab('t4', 'bench rig', 'bench rig', 1, [8])];
const rows = F.rowsFor(infos, tabs);
const ids = (options = {}) => F.matchRows(rows, options).map(row => row.id);

test('every row carries its current tab label, overflow index included, and its place in that tab', () => {
  const where = Object.fromEntries(rows.map(row => [row.id, [row.tabLabel, row.position]]));
  assert.deepEqual(where, {
    1: ['Main', 1], 7: ['Main', 2], 2: ['fw', 1], 3: ['fw', 2], 4: ['fw · 2', 1],
    6: ['펌웨어 검증', 1], 5: ['펌웨어 검증', 2], 8: ['bench rig', 1],
  });
  const moved = rows.find(row => row.id === 7);
  assert.equal(moved.group, 'fw', 'the group it was opened in');
  assert.equal(moved.tabKey, T.MAIN, 'but the tab it is in now');
  assert.equal(rows.find(row => row.id === 4).tabKey, 't2');
});

test('rows show the display name, kind, status, input holder and creator', () => {
  const byId = Object.fromEntries(rows.map(row => [row.id, row]));
  assert.deepEqual([byId[3].name, byId[3].kind, byId[3].status, byId[3].input, byId[3].by], ['Boot console', 'uart', 'running', 'free', 'alice']);
  assert.deepEqual([byId[1].name, byId[1].input, byId[1].by], ['shell', 'you', 'human']);
  assert.deepEqual([byId[2].name, byId[2].input], ['fw-build', 'alice']);
  assert.deepEqual([byId[6].name, byId[6].by], ['빌드 로그', 'human']);
  assert.deepEqual([byId[8].name, byId[8].input, byId[8].by], ['shell', 'agent', 'agent'], 'an old view and the legacy agent');
  assert.equal(byId[5].run, 'r-5');
});

test('no query and no filter lists every pane in tab order, then by place in the tab', () => {
  assert.deepEqual(ids(), [1, 7, 2, 3, 4, 6, 5, 8]);
  assert.deepEqual(ids({ query: '   ' }), [1, 7, 2, 3, 4, 6, 5, 8]);
});

test('free search covers #ID, display name, purpose, title, group and tab label, any case', () => {
  assert.deepEqual(ids({ query: '#3' }), [3]);
  assert.deepEqual(ids({ query: '#30' }), []);
  assert.deepEqual(ids({ query: 'BOOT' }), [3], 'display name and purpose');
  assert.deepEqual(ids({ query: 'can-trace' }), [4], 'purpose');
  assert.deepEqual(ids({ query: 'pi@board' }), [7], 'title');
  assert.deepEqual(ids({ query: 'fw' }), [7, 2, 3, 4], 'group, including the pane moved to Main');
  assert.deepEqual(ids({ query: 'fw · 2' }), [4], 'the overflow tab label');
  assert.deepEqual(ids({ query: 'main' }), [1, 7], 'tab label');
  assert.deepEqual(ids({ query: '검증' }), [6, 5]);
  assert.deepEqual(ids({ query: '펌웨어 검증' }), [6, 5], 'words all match');
  assert.deepEqual(ids({ query: 'bench rig' }), [8]);
  assert.deepEqual(ids({ query: '빌드' }), [6]);
  assert.deepEqual(ids({ query: 'zzz' }), []);
});

test('each filter alone gives the expected panes', () => {
  assert.deepEqual(ids({ kind: 'shell' }), [1, 2, 6, 8]);
  assert.deepEqual(ids({ kind: 'ssh' }), [7]);
  assert.deepEqual(ids({ kind: 'uart' }), [3]);
  assert.deepEqual(ids({ kind: 'can' }), [4]);
  assert.deepEqual(ids({ kind: 'eth' }), [5]);
  assert.deepEqual(ids({ group: 'fw' }), [7, 2, 3, 4], 'by group, wherever the pane is now');
  assert.deepEqual(ids({ group: '펌웨어 검증' }), [6, 5], 'a group with a space is one value');
  assert.deepEqual(ids({ group: 'bench rig' }), [8]);
  assert.deepEqual(ids({ by: 'alice' }), [2, 3, 4]);
  assert.deepEqual(ids({ by: 'bob' }), [7, 5]);
  assert.deepEqual(ids({ by: 'human' }), [1, 6]);
  assert.deepEqual(ids({ by: 'agent' }), [8]);
  assert.deepEqual(ids({ status: 'running' }), [1, 2, 3, 4, 6, 8]);
  assert.deepEqual(ids({ status: 'exited' }), [5]);
  assert.deepEqual(ids({ status: 'error' }), [7]);
  assert.deepEqual(ids({ input: 'human' }), [1]);
  assert.deepEqual(ids({ input: 'agent:alice' }), [2]);
  assert.deepEqual(ids({ input: 'agent:agent' }), [8]);
  assert.deepEqual(ids({ input: 'free' }), [7, 3, 4, 6, 5]);
  assert.deepEqual(ids({ kind: '' }), [1, 7, 2, 3, 4, 6, 5, 8], 'an empty filter is no filter');
});

test('filters and the search combine with AND; no match is an empty list', () => {
  assert.deepEqual(ids({ kind: 'shell', by: 'human' }), [1, 6]);
  assert.deepEqual(ids({ query: 'fw', by: 'bob' }), [7]);
  assert.deepEqual(ids({ group: 'fw', status: 'running', input: 'free' }), [3, 4]);
  assert.deepEqual(ids({ kind: 'uart', status: 'exited' }), []);
  assert.deepEqual(ids({ query: 'board', kind: 'shell' }), []);
});

test('filter choices come from the current panes', () => {
  const values = F.filterValues(rows);
  assert.deepEqual(values.kind, ['shell', 'ssh', 'uart', 'can', 'eth']);
  assert.deepEqual(values.group, ['bench rig', 'fw', '펌웨어 검증']);
  assert.deepEqual(values.by.map(v => v.value), ['human', 'agent', 'alice', 'bob']);
  assert.deepEqual(values.status, ['running', 'exited', 'error']);
  assert.deepEqual(values.input.map(v => v.value), ['free', 'human', 'agent:agent', 'agent:alice']);
  assert.deepEqual(values.input.map(v => v.label), ['free', 'you', 'agent', 'alice']);
  const few = F.filterValues(F.rowsFor([infos[0]], tabs));
  assert.deepEqual([few.kind, few.group, few.status], [['shell'], [], ['running']]);
});

test('a pane in no tab is still listed, without a tab', () => {
  const loose = F.rowsFor([{ id: 9, run: 'r-9', kind: 'shell', status: 'starting', createdBy: 'human' }], tabs);
  assert.deepEqual([loose[0].tabLabel, loose[0].position, loose[0].name], [null, null, 'shell']);
  assert.deepEqual(F.matchRows([...rows, ...loose]).map(row => row.id).at(-1), 9, 'after every placed pane');
});

test('the choice is checked again at selection: a closed or restarted pane is not jumped to', () => {
  const current = new Map(infos.map(info => [info.id, info]));
  assert.equal(F.stillThere(current, { id: 3, run: 'r-3' }), true);
  assert.equal(F.stillThere(current, { id: 3, run: 'r-other' }), false, 'another run under the same ID');
  assert.equal(F.stillThere(current, { id: 99, run: 'r-99' }), false);
  assert.equal(F.stillThere(current, { id: 8, run: undefined }), true, 'an old server without runs');
});

test('finder keys: search and results move and choose; filters and the close button keep their own keys', () => {
  const key = (name, extra = {}) => ({ key: name, isComposing: false, keyCode: 0, altKey: false, ...extra });
  for (const place of ['query', 'results']) {
    assert.equal(F.finderKey(key('ArrowDown'), place), 'next', place);
    assert.equal(F.finderKey(key('ArrowUp'), place), 'previous', place);
    assert.equal(F.finderKey(key('Enter'), place), 'choose', place);
    assert.equal(F.finderKey(key('Escape'), place), 'close', place);
    assert.equal(F.finderKey(key('a'), place), null, place);
  }
  for (const place of ['filter', 'close']) {
    assert.equal(F.finderKey(key('ArrowDown'), place), null, place + ': the select changes its value');
    assert.equal(F.finderKey(key('ArrowUp'), place), null, place);
    assert.equal(F.finderKey(key('Enter'), place), null, place + ': Enter presses the button or opens the list');
    assert.equal(F.finderKey(key(' '), place), null, place);
    assert.equal(F.finderKey(key('Escape'), place), 'close', place + ': Escape still closes and restores focus');
  }
  // Keys inside an IME composition stay with the composition.
  for (const name of ['Enter', 'ArrowDown', 'Escape']) {
    assert.equal(F.finderKey(key(name, { isComposing: true }), 'query'), null, name);
    assert.equal(F.finderKey(key(name, { keyCode: 229 }), 'query'), null, name);
  }
});

test('arrow keys move the selection and wrap', () => {
  assert.equal(F.moveSelection(0, 1, 3), 1);
  assert.equal(F.moveSelection(2, 1, 3), 0);
  assert.equal(F.moveSelection(0, -1, 3), 2);
  assert.equal(F.moveSelection(-1, 1, 0), -1, 'nothing to select');
});
