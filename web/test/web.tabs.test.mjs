import assert from 'node:assert/strict';
import { test } from 'node:test';

import { shortcut } from '../lib/keys.js';
import * as L from '../lib/layout.js';
import * as T from '../lib/tabs.js';

const tab = (key, label, ids = [], extra = {}) => ({
  key, label, group: null, index: 1, focused: null,
  tree: ids.reduce((tree, id) => L.split(tree, L.ids(tree).at(-1), id, 'right'), null), ...extra,
});

test('a tab is called what the server calls it; lists to choose from add the ID to a label used twice', () => {
  const tabs = [tab('main', 'Main'), tab('t1', 'lab', [], { group: 'lab' }), tab('t2', 'lab · 2', [], { group: 'lab', index: 2 }), tab('t3', 'lab'), tab('t4', 'Tab 4')];
  assert.deepEqual(tabs.map(T.tabLabel), ['Main', 'lab', 'lab · 2', 'lab', 'Tab 4']);
  assert.deepEqual(tabs.map(each => T.tabName(each, tabs)), ['Main', 'lab (t1)', 'lab · 2', 'lab (t3)', 'Tab 4']);
  const draft = tab('draft:lab · 2', 'lab · 2', [], { group: 'lab · 2', draft: true });
  assert.equal(T.tabName(draft, [...tabs, draft]), 'lab · 2 (not used yet)', 'a draft has no ID of the server');
});

test('a draft goes after the last tab of its group, else to the end', () => {
  const tabs = [tab('main', 'Main'), tab('t1', 'lab', [], { group: 'lab', index: 2 }), tab('t2', 'Tab 2')];
  assert.equal(T.insertAt(tabs, 'lab'), 2);
  assert.equal(T.insertAt(tabs, 'new'), 3);
});

test('R7 a tab dropped on a tab goes before it (left half) or after it (right half), by ID; never before main; its own place is no change', () => {
  const order = ['main', 't1', 't2', 't3'];
  const drop = (dragged, target, after) => T.tabDrop(order, dragged, target, after);
  assert.deepEqual(drop('t3', 't1', false), { before: 't1', same: false });
  assert.deepEqual(drop('t1', 't3', true), { before: null, same: false });
  assert.deepEqual(drop('t3', 't1', true), { before: 't2', same: false });
  assert.deepEqual(drop('t3', 'main', true), { before: 't1', same: false }, 'right after main');
  assert.deepEqual(drop('t1', 't3', false), { before: 't3', same: false });
  assert.equal(drop('t2', 'main', false), null, 'before main');
  assert.equal(drop('main', 't2', false), null, 'main itself');
  assert.equal(drop('t9', 't2', false), null, 'a tab that is gone');
  assert.equal(drop('t2', 't9', false), null);
  for (const [dragged, target, after] of [['t2', 't2', false], ['t2', 't2', true], ['t2', 't1', true], ['t2', 't3', false], ['t1', 'main', true], ['t3', 't3', true]]) {
    assert.equal(drop(dragged, target, after)?.same, true, [dragged, target, after].join(' '));
  }
  // The end: + or the space beside it.
  assert.deepEqual(drop('t1', null, true), { before: null, same: false });
  assert.equal(drop('t3', null, true).same, true);
});

test('a window\'s view round-trips for one server; drafts and empty tabs are left out', () => {
  const tabs = [tab('main', 'Main', [1, 2], { focused: 2 }), tab('t1', 'lab', [3], { focused: 3 }), tab('t2', 'empty'), tab('draft:x', 'x', [], { draft: true })];
  tabs[0].tree = L.setRatio(tabs[0].tree, '', 0.3);
  const back = T.parseView(JSON.stringify(T.viewOf('run-a', tabs, 't1')));
  assert.deepEqual([back.instance, back.active, [...back.tabs.keys()]], ['run-a', 't1', ['main', 't1']]);
  assert.deepEqual(back.tabs.get('main'), { tree: tabs[0].tree, focused: 2 });
  assert.equal(T.viewOf('run-a', tabs, 'draft:x').active, 'main', 'a draft is not there to come back to');
});

test('a saved view is untrusted: junk is none, a pane is in one tree only, bad leaves go', () => {
  for (const text of [null, '', 'junk', '7', '[]', '{}', '{"instance":"a"}', '{"instance":1,"tabs":{}}', '{"instance":"a","tabs":"x"}']) assert.equal(T.parseView(text), null, String(text));
  const { tabs } = T.parseView(JSON.stringify({ instance: 'a', tabs: {
    main: { tree: { dir: 'right', ratio: 9, a: { pane: 1 }, b: { pane: 1 } } }, t1: { tree: { dir: 'down', ratio: 0.7, a: { pane: 1 }, b: { pane: -4 } } }, t2: null,
  } }));
  assert.deepEqual([...tabs].map(([key, { tree }]) => [key, tree]), [['main', { pane: 1 }], ['t1', null], ['t2', null]]);
});

test('owner, creator and watcher labels use agent IDs, with legacy fallbacks', () => {
  assert.equal(T.ownerName({ owner: 'agent', ownerAgent: 'alice' }), 'alice');
  assert.equal(T.ownerName({ owner: 'agent' }), 'agent', 'older servers have no ownerAgent');
  assert.equal(T.ownerName({ owner: 'agent', ownerAgent: null }), 'agent');
  assert.equal(T.ownerName({ owner: 'human', ownerAgent: null }), 'you');
  assert.equal(T.ownerName({ owner: null }), null);
  assert.equal(T.creatorName({ createdBy: 'agent', createdByAgent: 'bob' }), 'bob');
  assert.equal(T.creatorName({ createdBy: 'agent', createdByAgent: null }), 'agent');
  assert.equal(T.creatorName({ createdBy: 'human' }), null);
  assert.deepEqual(T.watchersOf({ watched: true, watchingAgents: ['bob', 'alice', 'bob'] }), ['bob', 'alice']);
  assert.deepEqual(T.watchersOf({ watched: true }), ['agent'], 'boolean-only server');
  assert.deepEqual(T.watchersOf({ watched: false, watchingAgents: [] }), []);
  const summary = T.summarize([
    { owner: 'agent', ownerAgent: 'alice', watchingAgents: ['bob'] },
    { owner: 'human', watchingAgents: ['alice', 'bob'] },
    { owner: 'agent', ownerAgent: 'alice' },
    undefined,
  ]);
  assert.deepEqual(summary, { count: 3, owners: ['alice'], watchers: ['bob', 'alice'], human: true });
});

test('typed labels are tidied the way the server normalizes them', async () => {
  let server;
  try { ({ normalizeGroup: server } = await import('../../src/workspace.mjs')); } catch { /* web-only checkout */ }
  const typed = ['  Bring   up ', 'lab#2', 'Café', 'a\tb\nc', 'zero​width', 'x'.repeat(80), '\u0007bell', '   ', '한글 그룹', 'line sep'];
  for (const text of typed) {
    const mine = T.normalizeGroup(text);
    if (mine === null) continue;
    assert.ok([...mine].length <= 64, text);
    assert.equal(T.normalizeGroup(mine), mine, 'idempotent: ' + JSON.stringify(text));
    if (server) assert.equal(server(mine), mine, 'the server accepts and keeps ' + JSON.stringify(mine));
  }
  assert.equal(T.normalizeGroup('  Bring   up '), 'Bring up');
  assert.equal(T.normalizeGroup('Café'), 'Café');
  assert.equal(T.normalizeGroup('   '), null);
  assert.equal(T.normalizeGroup(7), null);
});

test('discovery does not split the active pane while another pane exists', () => {
  const tree = L.split(L.leaf(1), 1, 2, 'right', { ratio: 0.8 });
  assert.equal(L.roomiest(tree, 1.6).id, 1);
  assert.equal(L.roomiest(tree, 1.6, 1).id, 2, 'the active pane is skipped');
  assert.equal(L.roomiest(L.leaf(1), 1.6, 1).id, 1, 'unless it is the only pane');
});

test('display name: the user or agent name, then the purpose, the title, the kind', () => {
  assert.equal(T.displayName({ kind: 'uart', title: '/dev/ttyUSB0 @ 115200', purpose: 'uart-boot-log', name: 'Boot console', nameBy: 'human' }), 'Boot console');
  assert.equal(T.displayName({ kind: 'shell', title: 'shell', purpose: 'fw-build', name: 'flash', nameBy: 'alice' }), 'flash');
  assert.equal(T.displayName({ kind: 'shell', title: 'shell', purpose: 'fw-build', name: null, nameBy: null }), 'fw-build');
  assert.equal(T.displayName({ kind: 'ssh', title: 'pi@board-a' }), 'pi@board-a', 'an old view without the new fields');
  assert.equal(T.displayName({ kind: 'shell', title: '' }), 'shell');
  assert.equal(T.displayName({ kind: 'can', name: '   ', purpose: '' , title: 'Simulation' }), 'Simulation', 'blank values are no name');
  assert.equal(T.displayName({ kind: 'eth' }), 'eth');
  assert.equal(T.displayName(null), '');
  // The user clears their name: the next poll sends name null, merged over the old record.
  const named = { kind: 'shell', title: 'shell', purpose: 'fw-build', name: '빌드', nameBy: 'human' };
  const cleared = { ...named, ...{ name: null, nameBy: null } };
  assert.equal(T.displayName(named), '빌드');
  assert.equal(T.displayName(cleared), 'fw-build', 'back to the purpose');
});

test('pane header: the display name first, then kind and title dimmed; as before without a name', () => {
  assert.deepEqual(T.headerText({ kind: 'shell', title: 'shell', purpose: 'fw-build', name: 'fw-build' }), { name: 'fw-build', detail: 'shell · shell' });
  assert.deepEqual(T.headerText({ kind: 'uart', title: 'COM3 @ 115200', name: 'Boot console', nameBy: 'human' }), { name: 'Boot console', detail: 'uart · COM3 @ 115200' });
  assert.deepEqual(T.headerText({ kind: 'ssh', title: 'pi@board-a' }), { name: 'pi@board-a', detail: null });
  assert.deepEqual(T.headerText({ kind: 'shell', title: 'shell', purpose: null, name: null }), { name: 'shell', detail: null });
  assert.deepEqual(T.headerText({ kind: 'shell', title: '', name: 'x' }), { name: 'x', detail: 'shell' });
});

test('pane header shows the creating agent ID whatever the name; no creator tag on the user\'s panes', () => {
  const agentPane = { kind: 'shell', title: 'shell', createdBy: 'agent', createdByAgent: 'alice', purpose: 'fw-build', name: 'fw-build', owner: 'agent', ownerAgent: 'bob' };
  const alice = { id: 'alice', head: '', tail: 'alice', clip: false, title: 'Opened by agent alice' };
  assert.deepEqual(T.creatorTag(agentPane), alice);
  assert.deepEqual(T.creatorTag({ ...agentPane, name: 'Boot 로그', nameBy: 'human' }), alice, 'after a user rename');
  assert.deepEqual(T.creatorTag({ ...agentPane, name: null, nameBy: null }), alice, 'after a clear');
  assert.deepEqual(T.creatorTag({ kind: 'shell', createdBy: 'agent', createdByAgent: null }), { id: 'agent', head: '', tail: 'agent', clip: false, title: 'Opened by the agent' }, 'legacy agent');
  assert.equal(T.creatorTag({ kind: 'shell', createdBy: 'human', name: 'mine' }), null);
  assert.equal(T.ownerName(agentPane), 'bob', 'the input holder stays separate');
});

test('two allocator workers of one role stay apart in the header: the full ID, and a tail that never shrinks', async () => {
  // scripts/loom-team.mjs names workers 'loom-' + role (10) + '-' + 16 characters of the job ID.
  const one = T.creatorTag({ createdBy: 'agent', createdByAgent: 'loom-implementa-3f9a2c1d8e7b6a50' });
  const two = T.creatorTag({ createdBy: 'agent', createdByAgent: 'loom-implementa-3f9a2c1d00000001' });
  for (const tag of [one, two]) assert.equal(tag.head + tag.tail, tag.id, 'the whole ID is in the header');
  assert.equal(one.tail, '3f9a2c1d8e7b6a50');
  assert.equal(two.tail, '3f9a2c1d00000001');
  assert.equal(one.head, 'loom-implementa-');
  assert.equal(T.creatorTag({ createdBy: 'agent', createdByAgent: 'build_bot' }).tail, 'build_bot', 'a short ID stays whole');
  const long = T.creatorTag({ createdBy: 'agent', createdByAgent: 'abcdefghijklmnopqrstuvwxyz012345' });
  assert.equal(long.tail, 'uvwxyz012345', 'one long word: its last 12 characters');
  // Only a tail longer than 8 characters may lose its start; a short ID is never cut.
  assert.equal(one.clip, true);
  assert.equal(long.clip, true);
  assert.equal(T.creatorTag({ createdBy: 'agent', createdByAgent: 'build_bot' }).clip, true, '9 characters');
  assert.equal(T.creatorTag({ createdBy: 'agent', createdByAgent: 'alice' }).clip, false);
  assert.equal(T.creatorTag({ createdBy: 'agent', createdByAgent: 'fw-bot12' }).clip, false, '8 characters');
});

const css = async () => (await import('node:fs/promises')).readFile(new URL('../style.css', import.meta.url), 'utf8');
const ruleIn = (text, selector) => text.match(new RegExp('(^|\\n)\\s*' + selector.replace(/[.*+?^${}()|[\]\\>]/g, '\\$&') + ' \\{([^}]*)\\}'))?.[2] ?? '';
const narrowBlock = text => {
  const at = text.search(/@container pane \(max-width: \d+px\) \{/);
  if (at < 0) return '';
  let depth = 0;
  for (let i = text.indexOf('{', at); i < text.length; i++) {
    if (text[i] === '{') depth++;
    if (text[i] === '}' && --depth === 0) return text.slice(at, i + 1);
  }
  return '';
};

test('the creator tag: no width cap, the head shrinks first, only a long tail keeps its end and 8 characters', async () => {
  const text = await css();
  assert.doesNotMatch(ruleIn(text, '.tag-agent'), /max-width/);
  assert.match(ruleIn(text, '.tag-head'), /text-overflow: ellipsis/);
  assert.match(ruleIn(text, '.tag-head'), /flex: 0 20 auto/);
  assert.match(ruleIn(text, '.tag-tail'), /flex: none/, 'a short tail is never cut');
  assert.doesNotMatch(ruleIn(text, '.tag-tail'), /min-width: 8ch/);
  assert.match(ruleIn(text, '.tag-tail.clip'), /justify-content: flex-end/);
  assert.match(ruleIn(text, '.tag-tail.clip'), /min-width: 8ch/);
});

test('a narrow pane gets a two-row header: name, move and close on the first row, state and people on the second', async () => {
  const text = await css();
  assert.match(ruleIn(text, '.pane'), /container: pane \/ inline-size/, 'each pane is a size container');
  const narrow = narrowBlock(text);
  assert.ok(narrow, 'a container query for narrow panes');
  assert.match(ruleIn(narrow, '.phead'), /flex-wrap: wrap/);
  assert.match(ruleIn(narrow, '.phead'), /height: auto/);
  assert.match(ruleIn(narrow, '.pbreak'), /flex-basis: 100%/);
  assert.match(ruleIn(narrow, '.pdetail'), /display: none/, 'the dimmed kind and title go; the name stays');
  // The second row: status, the creator tag, draft and watch marks, then input holder and log.
  for (const selector of ['.pstatus', '.tag-agent > span', '.tag-dirty', '.tag-watch', '.owner', '.log']) {
    assert.match(ruleIn(narrow, selector) || narrow.match(new RegExp('[^}]*' + selector.replace(/[.>]/g, '\\$&') + '[^{]*\\{([^}]*)\\}'))?.[1] || '', /order: 2/, selector);
  }
  assert.match(ruleIn(text, '.pbreak'), /display: none/, 'one row in a wide pane');
  // Move and close never shrink; the name keeps a readable minimum.
  assert.match(ruleIn(text, '.move'), /flex: none/);
  assert.match(ruleIn(text, '.close'), /flex: none/);
  assert.match(ruleIn(narrow, '.ptitle'), /min-width: \d+ch/);
});

test('name editor: Enter saves what is in the field, also an unchanged agent name; empty clears; Escape sends nothing', () => {
  assert.equal(T.renameValue(true, 'fw-build'), 'fw-build', 'the agent name kept as the user\'s own');
  assert.equal(T.renameValue(true, '  Boot   로그 '), 'Boot   로그', 'trimmed; the server folds the rest');
  assert.equal(T.renameValue(true, ''), null);
  assert.equal(T.renameValue(true, '   '), null);
  assert.equal(T.renameValue(false, 'changed'), undefined);
});

test('tab tooltip lists at most 8 display names and counts the rest', () => {
  const many = Array.from({ length: 11 }, (_, i) => ({ kind: 'shell', title: 'shell', purpose: 'p' + i }));
  assert.equal(T.paneNamesText(many), 'p0, p1, p2, p3, p4, p5, p6, p7 and 3 more');
  assert.equal(T.paneNamesText(many.slice(0, 8)), 'p0, p1, p2, p3, p4, p5, p6, p7');
  assert.equal(T.paneNamesText([{ kind: 'ssh', title: 'rig' }, undefined]), 'rig');
  assert.equal(T.paneNamesText([]), '');
});

test('finished agent panes of a tab: only exited or failed panes an agent opened', () => {
  const infos = [
    { id: 1, run: 'a', createdBy: 'human', status: 'exited' },
    { id: 2, run: 'a', createdBy: 'agent', createdByAgent: 'alice', status: 'running' },
    { id: 3, run: 'a', createdBy: 'agent', createdByAgent: 'alice', status: 'exited' },
    { id: 4, run: 'a', createdBy: 'agent', createdByAgent: null, status: 'error' },
    { id: 5, run: 'a', createdBy: 'agent', createdByAgent: 'bob', status: 'starting' },
    { id: 6, run: 'a', createdBy: 'human', status: 'running' },
    undefined,
  ];
  assert.deepEqual(T.finishedAgentPanes(infos).map(info => info.id), [3, 4]);
  assert.deepEqual(T.finishedAgentPanes([]), []);
});

test('Ctrl+Shift+[ and ] switch tabs; plain brackets reach the terminal', () => {
  const key = (code, extra = {}) => ({ type: 'keydown', key: code === 'BracketLeft' ? '{' : '}', code, ctrlKey: true, shiftKey: true, ...extra });
  assert.deepEqual(shortcut(key('BracketLeft')), { type: 'tab', step: -1 });
  assert.deepEqual(shortcut(key('BracketRight')), { type: 'tab', step: 1 });
  assert.equal(shortcut({ type: 'keydown', key: '[', code: 'BracketLeft', ctrlKey: true }), null);
  assert.equal(shortcut(key('BracketLeft', { altKey: true })), null);
});

test('Ctrl+Shift+B goes to the pane list, also from a terminal; IME composition and other modifiers are left alone', async () => {
  const { SHORTCUT_HELP } = await import('../lib/keys.js');
  const key = (extra = {}) => ({ type: 'keydown', key: 'B', code: 'KeyB', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false, ...extra });
  assert.deepEqual(shortcut(key()), { type: 'sidebar' });
  assert.deepEqual(shortcut(key({ key: 'b', code: '' })), { type: 'sidebar' }, 'no code: by key');
  assert.deepEqual(shortcut(key({ target: { className: 'xterm-helper-textarea' } })), { type: 'sidebar' }, 'from a focused terminal');
  assert.equal(shortcut(key({ isComposing: true })), null);
  assert.equal(shortcut(key({ keyCode: 229 })), null);
  assert.equal(shortcut(key({ altKey: true })), null);
  assert.equal(shortcut(key({ metaKey: true })), null);
  assert.equal(shortcut(key({ shiftKey: false })), null, 'Ctrl+B reaches the terminal');
  assert.equal(shortcut(key({ ctrlKey: false })), null);
  assert.equal(shortcut(key({ type: 'keyup' })), null);
  assert.ok(SHORTCUT_HELP.some(([keys, what]) => keys === 'Ctrl+Shift+B' && /pane list/.test(what)));
  // The window listens in the capture phase, so the key arrives before xterm takes it.
  const app = (await import('node:fs/promises')).readFile(new URL('../app.js', import.meta.url), 'utf8');
  assert.match((await app).replace(/\r\n/g, '\n'), /window\.addEventListener\('keydown', event => \{\n\s+const action = shortcut\(event\);[\s\S]*?\}, true\);/);
});
