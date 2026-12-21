// Size requests in the window (SIZE-M S4-S6): the split arithmetic (lib/layout.js sizeTo, even),
// the plan of one listing's requests (lib/size.js) and what the window does with them: applies
// them in seq order to the tab that holds the pane, visible or not, keeps the terminals, saves the
// view, waits while the user drags a divider and says so in a short notice of its own.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import * as L from '../lib/layout.js';
import * as Z from '../lib/size.js';
import { pane as record, windowHarness } from './support.mjs';

const close = (actual, expected, what) => assert.ok(Math.abs(actual - expected) < 1e-9, `${what}: ${actual} is not ${expected}`);
const width = (tree, id) => L.rects(tree).get(id).w;
const height = (tree, id) => L.rects(tree).get(id).h;
const across = (...ids) => ids.slice(1).reduce((tree, id, at) => L.split(tree, ids[at], id, 'right'), L.leaf(ids[0]));

// ---- S4: a pane's share of its tab ----

test('S4 the nearest split of the axis takes the share, whichever side the pane is on', () => {
  const two = across(1, 2);
  const left = L.sizeTo(two, 1, 'right', 0.7);
  assert.equal(left.path, '');
  close(left.tree.ratio, 0.7, 'a side');
  close(width(left.tree, 1), 0.7, 'pane 1');
  const right = L.sizeTo(two, 2, 'right', 0.7);
  close(right.tree.ratio, 0.3, 'b side');
  close(width(right.tree, 2), 0.7, 'pane 2');
  assert.equal(two.ratio, 0.5, 'the tree it was given is unchanged');
});

test('S4 nested: the splits above the nearest one scale it, the other axis does not', () => {
  // [1 | [2 | 3]]: pane 3 is half of the right half.
  const row = across(1, 2, 3);
  for (const [id, share] of [[3, 0.3], [2, 0.3], [3, 0.2], [2, 0.45]]) {
    const { tree, path } = L.sizeTo(row, id, 'right', share);
    assert.equal(path, 'b');
    close(width(tree, id), share, `pane ${id} at ${share}`);
    close(width(tree, 1), 0.5, 'pane 1 keeps its width');
  }
  // [[1 | 2] / 3] at 0.6: pane 1's width is the inner split's; its height the outer one's.
  const mixed = { dir: 'down', ratio: 0.6, a: across(1, 2), b: L.leaf(3) };
  const wide = L.sizeTo(mixed, 1, 'right', 0.7);
  assert.equal(wide.path, 'a');
  close(width(wide.tree, 1), 0.7, 'width of pane 1');
  close(height(wide.tree, 1), 0.6, 'its height stays');
  const low = L.sizeTo(mixed, 1, 'down', 0.3);
  assert.equal(low.path, '');
  close(height(low.tree, 1), 0.3, 'height of pane 1');
  close(height(L.sizeTo(mixed, 3, 'down', 0.3).tree, 3), 0.3, 'height of pane 3, the b side');
  // [1 | [2 / [3 | 4]]]: pane 4's nearest width split is the innermost; the down split between is no part of it.
  const deep = { dir: 'right', ratio: 0.4, a: L.leaf(1), b: { dir: 'down', ratio: 0.5, a: L.leaf(2), b: across(3, 4) } };
  const { tree, path } = L.sizeTo(deep, 4, 'right', 0.2);
  assert.equal(path, 'bb');
  close(width(tree, 4), 0.2, 'pane 4');
  close(width(tree, 1), 0.4, 'pane 1 keeps its width');
});

test('S4 a pane with nothing beside it on that axis, or not in the tree, changes nothing', () => {
  const tall = L.split(L.leaf(1), 1, 2, 'down');
  for (const [tree, id, dir] of [[L.leaf(1), 1, 'right'], [tall, 1, 'right'], [tall, 2, 'right'], [across(1, 2), 1, 'down'], [across(1, 2), 9, 'right'], [null, 1, 'right']]) {
    const result = L.sizeTo(tree, id, dir, 0.7);
    assert.equal(result.path, null);
    assert.equal(result.tree, tree);
  }
});

test('S4 a share the split cannot give is held within the ratio range', () => {
  const row = across(1, 2, 3);
  const wide = L.sizeTo(row, 3, 'right', 0.9);
  assert.equal(wide.tree.b.ratio, L.MIN_RATIO, 'pane 3 as wide as its half allows');
  close(width(wide.tree, 3), 0.5 * (1 - L.MIN_RATIO), 'pane 3');
  assert.equal(L.sizeTo(row, 2, 'right', 0.9).tree.b.ratio, L.MAX_RATIO);
  assert.equal(L.sizeTo(across(1, 2), 1, 'right', 0.1).tree.ratio, 0.1);
});

// ---- S5: even ----

test('S5 three panes in a row get a third each, not 50/25/25', () => {
  const row = across(1, 2, 3);
  close(width(row, 1), 0.5, 'the halving default');
  const even = L.even(row);
  for (const id of [1, 2, 3]) close(width(even, id), 1 / 3, `pane ${id}`);
  const five = L.even(across(1, 2, 3, 4, 5));
  for (const id of [1, 2, 3, 4, 5]) close(width(five, id), 1 / 5, `pane ${id} of five`);
});

test('S5 a mixed tree: a split of the other axis counts as its larger side', () => {
  // [1 | [2 / [3 | 4]]]: across, 1, 3 and 4 are a third each; down, 2 and the row below are halves.
  const deep = { dir: 'right', ratio: 0.8, a: L.leaf(1), b: { dir: 'down', ratio: 0.1, a: L.leaf(2), b: { dir: 'right', ratio: 0.9, a: L.leaf(3), b: L.leaf(4) } } };
  const even = L.even(deep);
  for (const id of [1, 3, 4]) close(width(even, id), 1 / 3, `width of pane ${id}`);
  close(width(even, 2), 2 / 3, 'pane 2 spans the two beside pane 1');
  close(height(even, 2), 0.5, 'height of pane 2');
  close(height(even, 3), 0.5, 'height of pane 3');
  // [[1 | 2] / [3 | 4 | 5]]: two rows of even width, each row half the height.
  const rows = { dir: 'down', ratio: 0.2, a: across(1, 2), b: across(3, 4, 5) };
  const grid = L.even(rows);
  close(grid.ratio, 0.5, 'two rows');
  for (const id of [1, 2]) close(width(grid, id), 1 / 2, `pane ${id}`);
  for (const id of [3, 4, 5]) close(width(grid, id), 1 / 3, `pane ${id}`);
  assert.deepEqual(L.ids(grid), [1, 2, 3, 4, 5], 'the panes keep their places');
  assert.equal(L.even(null), null);
  assert.deepEqual(L.even(L.leaf(7)), L.leaf(7));
});

// ---- the plan of one listing ----

const sized = (id, run, seq, extra = {}, by = 'bob') => ({ id, run, kind: 'shell', size: { seq, by, at: 1, ...extra } });
const tab = (id, seq, by = 'bob') => ({ id, label: id, panes: [], ...(seq ? { even: { seq, by, at: 1 } } : {}) });

test('the first listing is a baseline: nothing is applied, and the same list again is nothing new', () => {
  const panes = [sized(1, 'a', 4, { width: 70 }), { id: 2, run: 'a', kind: 'shell' }];
  const tabs = [tab('main', 5), tab('t1')];
  const first = Z.planSizes(panes, tabs, { seen: new Map(), baseline: true });
  assert.deepEqual(first.requests, []);
  assert.deepEqual(Z.planSizes(panes, tabs, { seen: first.seen, baseline: false }).requests, []);
});

test('new requests come oldest first, pane and tab requests by one seq; a newer seq or a new run is new', () => {
  const panes = [sized(1, 'a', 7, { width: 70 }), sized(2, 'a', 5, { height: 30, width: 40 }, 'alice')];
  const tabs = [tab('main', 6), tab('t1')];
  const { requests, seen } = Z.planSizes(panes, tabs, { seen: new Map(), baseline: false });
  assert.deepEqual(requests, [
    { kind: 'pane', id: 2, run: 'a', seq: 5, by: 'alice', width: 40, height: 30 },
    { kind: 'tab', tab: 'main', seq: 6, by: 'bob' },
    { kind: 'pane', id: 1, run: 'a', seq: 7, by: 'bob', width: 70 },
  ]);
  assert.deepEqual(Z.planSizes(panes, tabs, { seen, baseline: false }).requests, [], 'nothing applied twice');
  const later = Z.planSizes([sized(1, 'a', 9, { height: 20 }), sized(2, 'b', 5, { width: 40 })], [tab('main', 6), tab('t1', 8)], { seen, baseline: false });
  assert.deepEqual(later.requests.map(request => [request.kind, request.seq]), [['pane', 5], ['tab', 8], ['pane', 9]]);
});

test('panes and tabs that went away are forgotten; a pane in another tab keeps its own; broken records are skipped', () => {
  const { seen } = Z.planSizes([sized(1, 'a', 3, { width: 50 }), sized(2, 'a', 4, { width: 50 })], [tab('main', 5), tab('t1', 6)], { seen: new Map(), baseline: true });
  const after = Z.planSizes([sized(2, 'a', 4, { width: 50 })], [tab('main', 5)], { seen, baseline: false });
  assert.deepEqual(after.requests, []);
  assert.deepEqual([...after.seen.keys()].sort(), ['pane:2', 'tab:main']);
  const bad = [sized(5, 'a', 'x', { width: 50 }), sized(6, 'a', 2, { width: 5 }), sized(7, 'a', 3, { width: '50' }), sized(8, 'a', 4), { id: 'x', size: { seq: 1, width: 50 } },
    sized(9, 'a', 5, { width: 95, height: 40 }), { id: 10, run: 'a', size: { seq: 6, width: 50 } }];
  assert.deepEqual(Z.planSizes(bad, [tab('t2', 'x'), { id: 't3', even: { seq: 7 } }], { seen: new Map(), baseline: false }).requests, [
    { kind: 'pane', id: 9, run: 'a', seq: 5, by: 'bob', height: 40 },
    { kind: 'pane', id: 10, run: 'a', seq: 6, by: 'agent', width: 50 },
    { kind: 'tab', tab: 't3', seq: 7, by: 'agent' },
  ]);
});

test('the notice says who, which pane, what and where', () => {
  const request = { kind: 'pane', id: 3, run: 'a', seq: 1, by: 'alice', width: 70 };
  assert.equal(Z.sizeText(request, { name: 'build', applied: ['width'], missed: [] }), 'Agent alice resized #3 build (width 70%).');
  assert.equal(Z.sizeText({ ...request, height: 30 }, { name: 'build', applied: ['width', 'height'], missed: [], where: 'fw' }),
    'Agent alice resized #3 build (width 70%, height 30%) in tab fw.');
  assert.equal(Z.sizeText({ ...request, height: 30 }, { name: 'build', applied: ['width'], missed: ['height'] }),
    'Agent alice resized #3 build (width 70%; nothing beside it for height).');
  assert.equal(Z.sizeText(request, { name: 'build', applied: [], missed: ['width'] }), 'Agent alice could not resize #3: nothing beside it.');
  assert.equal(Z.sizeText(request, { name: 'build', applied: [], missed: ['width'], where: 'fw' }), 'Agent alice could not resize #3 in tab fw: nothing beside it.');
  assert.equal(Z.sizeText({ kind: 'tab', tab: 't1', seq: 2, by: 'bob' }, { label: 'fw' }), 'Agent bob evened out tab fw.');
});

// ---- in the window ----

const lab = (id, extra = {}) => record({ id, run: 'run-' + id, createdBy: 'agent', createdByAgent: 'builder', group: 'lab', ...extra });
const ask = (h, id, seq, share, by = 'builder') => h.relist({ id, size: { seq, by, at: 1, ...share } });
const sizeNotes = h => h.doc.querySelector('#notices').children.filter(node => node.classList.contains('size')).map(node => node.querySelector('span').textContent);
const splitOf = (tab, path = '') => tab.page.querySelectorAll('.split').find(box => box.dataset.path === path);
const laidOut = (box, size = 1004) => Object.assign(box, { clientWidth: size, clientHeight: size });
const saved = h => JSON.parse(h.session.values.get('loom.view.v3'));
/** The share the first side of a split is drawn at, in percent (web/app.js applyRatio). */
const drawn = box => Number(/calc\(([\d.]+)% /.exec(box.children[0].style.flex)?.[1]);

test('S6 a size request is applied at once: the ratio, the divider and the saved view; the terminals stay', async t => {
  const h = await windowHarness(t, [record(), record({ id: 4, run: 'run-4' })]);
  const tab = h.ws.tab;
  const box = laidOut(splitOf(tab));
  const before = { terms: [h.pane(3).term, h.pane(4).term], box, focus: h.doc.activeElement, focused: h.ws.focusedId, active: h.ws.activeKey };
  assert.equal(tab.tree.ratio, 0.5);
  await ask(h, 3, 1, { width: 70 });
  close(tab.tree.ratio, 0.7, 'the tree');
  close(drawn(box) / 100, 0.7, 'drawn');
  assert.equal(box.querySelector('.divider').getAttribute('aria-valuenow'), '70');
  close(saved(h).tabs.main.tree.ratio, 0.7, 'saved for a reload');
  assert.deepEqual({ terms: [h.pane(3).term, h.pane(4).term], box: splitOf(tab), focus: h.doc.activeElement, focused: h.ws.focusedId, active: h.ws.activeKey }, before,
    'no new terminals or splits; focus and tab stay');
  assert.deepEqual(sizeNotes(h), ['Agent builder resized #3 zsh (width 70%).']);
  await h.tick(5_900);
  assert.equal(sizeNotes(h).length, 1);
  await h.tick(200);
  assert.deepEqual(sizeNotes(h), [], 'gone after 6 s');
  await ask(h, 4, 2, { width: 70 });
  close(tab.tree.ratio, 0.3, 'pane 4 is the b side');
});

test('S6 on the visible tab the pixel limits hold; a hidden tab gets the ratio itself and no switch', async t => {
  const h = await windowHarness(t, [record(), record({ id: 4, run: 'run-4' }), lab(5), lab(6)]);
  const main = h.ws.tab;
  laidOut(splitOf(main), 404); // 400 px across: each side keeps 140 px
  await ask(h, 3, 1, { width: 90 });
  close(main.tree.ratio, 1 - 140 / 400, 'held at the pixel limit');
  assert.equal(splitOf(main).querySelector('.divider').getAttribute('aria-valuenow'), '65');
  const lab5 = h.ws.tabOf(5);
  assert.notEqual(lab5, main);
  const focus = h.doc.activeElement;
  await ask(h, 6, 2, { width: 80 }, 'other');
  close(lab5.tree.ratio, 0.2, 'the hidden tab: in the tree, within the ratio range only');
  close(drawn(splitOf(lab5)) / 100, 0.2, 'drawn for when it is shown');
  assert.deepEqual([h.ws.activeKey, h.doc.activeElement], ['main', focus]);
  assert.deepEqual(sizeNotes(h), ['Agent builder resized #3 zsh (width 90%).', 'Agent other resized #6 zsh (width 80%) in tab lab.']);
  close(saved(h).tabs[lab5.key].tree.ratio, 0.2, 'saved');
  h.ws.activate(lab5.key);
  close(lab5.tree.ratio, 0.2, 'shown: the same ratio');
});

test('S6 an even request evens out the tab it names, in this window, wherever the user is', async t => {
  const h = await windowHarness(t, [record(), record({ id: 4, run: 'run-4' }), record({ id: 5, run: 'run-5' })]);
  const main = h.ws.tab;
  main.tree = across(3, 4, 5);
  h.ws.render(main);
  const boxes = [laidOut(splitOf(main)), laidOut(splitOf(main, 'b'), 500)];
  h.tabs.layout.tabs[0].even = { seq: 4, by: 'builder', at: 1 };
  await h.relist();
  for (const id of [3, 4, 5]) close(width(main.tree, id), 1 / 3, `pane ${id}`);
  assert.deepEqual([splitOf(main), splitOf(main, 'b')], boxes, 'the same splits');
  assert.deepEqual(boxes.map(box => box.querySelector('.divider').getAttribute('aria-valuenow')), ['33', '50']);
  assert.deepEqual(sizeNotes(h), ['Agent builder evened out tab Main.']);
  close(saved(h).tabs.main.tree.ratio, 1 / 3, 'saved');
});

test('S6 nothing beside the pane: nothing changes and the notice says so; one axis of two is applied', async t => {
  const h = await windowHarness(t, [record(), lab(5)]);
  await ask(h, 3, 1, { width: 60 });
  assert.equal(h.ws.tab.tree.pane, 3);
  assert.deepEqual(sizeNotes(h), ['Agent builder could not resize #3: nothing beside it.']);
  await h.relist(records => [...records, record({ id: 4, run: 'run-4' })]);
  laidOut(splitOf(h.ws.tab));
  await ask(h, 3, 2, { width: 60, height: 30 });
  close(h.ws.tab.tree.ratio, h.ws.tab.tree.dir === 'right' ? 0.6 : 0.3, 'the one split there is');
  assert.equal(sizeNotes(h).length, 1, 'the same agent: its notice is written over');
  assert.match(sizeNotes(h)[0], /^Agent builder resized #3 zsh \((width 60%; nothing beside it for height|height 30%; nothing beside it for width)\)\.$/);
});

test('S6 the same agent\'s notice is written over and lasts 6 s from then; another agent has its own', async t => {
  const h = await windowHarness(t, [record(), record({ id: 4, run: 'run-4' })]);
  laidOut(splitOf(h.ws.tab));
  await ask(h, 3, 1, { width: 60 });
  await h.tick(4_000);
  await ask(h, 3, 2, { width: 40 });
  await ask(h, 4, 3, { width: 55 }, 'other');
  assert.deepEqual(sizeNotes(h), ['Agent builder resized #3 zsh (width 40%).', 'Agent other resized #4 zsh (width 55%).']);
  await h.tick(5_000);
  assert.equal(sizeNotes(h).length, 2, 'the timer started again');
  h.doc.querySelector('#notices').children.find(node => node.classList.contains('size')).querySelector('.dismiss').click();
  assert.deepEqual(sizeNotes(h), ['Agent other resized #4 zsh (width 55%).'], 'dismissed by hand');
  await h.tick(1_100);
  assert.deepEqual(sizeNotes(h), []);
  await ask(h, 3, 4, { width: 50 });
  assert.deepEqual(sizeNotes(h), ['Agent builder resized #3 zsh (width 50%).'], 'a new one after the last went');
});

test('S6 while the user drags a divider the requests wait, then apply in order; the keys do not hold them', async t => {
  const h = await windowHarness(t, [record(), record({ id: 4, run: 'run-4' })]);
  const tab = h.ws.tab;
  const box = laidOut(splitOf(tab));
  const bar = box.querySelector('.divider');
  bar.fire('pointerdown', { button: 0, pointerId: 1 });
  await ask(h, 3, 1, { width: 70 });
  h.tabs.layout.tabs[0].even = { seq: 2, by: 'other', at: 1 };
  await ask(h, 4, 3, { width: 80 });
  assert.equal(tab.tree.ratio, 0.5, 'nothing while the divider is held');
  assert.deepEqual(sizeNotes(h), []);
  bar.fire('lostpointercapture');
  close(tab.tree.ratio, 0.2, 'applied in seq order: the last one wins');
  assert.deepEqual(sizeNotes(h), ['Agent builder resized #4 zsh (width 80%).', 'Agent other evened out tab Main.']);
  close(saved(h).tabs.main.tree.ratio, 0.2, 'saved');
  bar.focus();
  h.key('ArrowLeft');
  await ask(h, 3, 4, { width: 30 });
  close(tab.tree.ratio, 0.3, 'after an arrow key, at once');
});

test('S6 requests already there when the page opened are not applied; a restarted server is a new baseline', async t => {
  const h = await windowHarness(t, [record({ size: { seq: 3, by: 'builder', at: 1, width: 80 } }), record({ id: 4, run: 'run-4' })], {
    setup: h => { h.tabs.layout.tabs[0].even = { seq: 2, by: 'builder', at: 1 }; },
  });
  assert.equal(h.ws.tab.tree.ratio, 0.5);
  await h.relist();
  assert.equal(h.ws.tab.tree.ratio, 0.5);
  assert.deepEqual(sizeNotes(h), []);
  h.restart('loom-2', [record({ size: { seq: 1, by: 'builder', at: 1, width: 80 } }), record({ id: 4, run: 'run-4' })]);
  await h.relist();
  await h.relist();
  assert.deepEqual(sizeNotes(h), [], 'the new server\'s first list is a baseline too');
});

// ---- fix 1: a split above, held on screen by the pixel limits ----

test('fix 1 on the tab on screen the share counts from the splits as drawn, not as saved; the saved ones stay', async t => {
  const h = await windowHarness(t, [record(), record({ id: 4, run: 'run-4' }), record({ id: 5, run: 'run-5' })]);
  const main = h.ws.tab;
  // [[3 | 4] | 5] saved at 0.9: 600 px across draws it at 1 - 140/600, and the inner split has 456 px.
  main.tree = { dir: 'right', ratio: 0.9, a: across(3, 4), b: L.leaf(5) };
  h.ws.render(main);
  laidOut(splitOf(main), 604);
  laidOut(splitOf(main, 'a'), 460);
  h.ws.clampAll(); // laid out: the window draws the splits within the pixel limits
  const drawnRoot = 1 - 140 / 600;
  await ask(h, 3, 1, { width: 50 });
  close(main.tree.a.ratio, 0.5 / drawnRoot, 'pane 3 is half of the tab as drawn');
  close(drawnRoot * main.tree.a.ratio, 0.5, 'its share on screen');
  assert.equal(main.tree.ratio, 0.9, 'the split above keeps what was saved');
  assert.equal(splitOf(main, 'a').querySelector('.divider').getAttribute('aria-valuenow'), String(Math.round(50 / drawnRoot)));
  await ask(h, 4, 2, { width: 30 });
  close(drawnRoot * (1 - main.tree.a.ratio), 0.3, 'the b side');
  await ask(h, 3, 3, { width: 85 });
  close(main.tree.a.ratio, 1 - 140 / 456, 'still held at the pixel limit of its own split');
  assert.equal(main.tree.ratio, 0.9);
  assert.deepEqual(sizeNotes(h), ['Agent builder resized #3 zsh (width 85%).']);
});

test('fix 1 heights count from the splits as drawn too; a hidden tab counts from the saved ones', async t => {
  const h = await windowHarness(t, [record(), record({ id: 4, run: 'run-4' }), record({ id: 5, run: 'run-5' }), lab(6), lab(7), lab(8)]);
  const main = h.ws.tab;
  main.tree = { dir: 'down', ratio: 0.95, a: { dir: 'down', ratio: 0.5, a: L.leaf(3), b: L.leaf(4) }, b: L.leaf(5) };
  h.ws.render(main);
  Object.assign(splitOf(main), { clientWidth: 1004, clientHeight: 604 });
  Object.assign(splitOf(main, 'a'), { clientWidth: 1004, clientHeight: 536 });
  h.ws.clampAll();
  const drawnRoot = 1 - 64 / 600;
  await ask(h, 3, 1, { height: 40 });
  close(drawnRoot * main.tree.a.ratio, 0.4, 'pane 3 height on screen');
  assert.equal(main.tree.ratio, 0.95);
  const hidden = h.ws.tabOf(6);
  hidden.tree = { dir: 'right', ratio: 0.9, a: across(6, 7), b: L.leaf(8) };
  h.ws.render(hidden);
  await ask(h, 6, 2, { width: 50 });
  close(hidden.tree.a.ratio, 0.5 / 0.9, 'the hidden tab: by the saved ratio, as it will be drawn once its window allows it');
  assert.equal(hidden.tree.ratio, 0.9);
});

// ---- fix 2: the divider held is drawn again ----

for (const [name, release] of [
  ['the press ends (pointerup elsewhere)', h => h.doc.body.fire('pointerup', { pointerId: 1 })],
  ['the browser ends the capture on the document', h => h.doc.body.fire('lostpointercapture', { pointerId: 1 })],
  ['the press is cancelled', h => h.doc.body.fire('pointercancel', { pointerId: 1 })],
]) {
  test(`fix 2 a divider drawn again during the drag no longer holds the requests once ${name}`, async t => {
    const h = await windowHarness(t, [record(), record({ id: 4, run: 'run-4' })]);
    const tab = h.ws.tab;
    const bar = laidOut(splitOf(tab)).querySelector('.divider');
    bar.fire('pointerdown', { button: 0, pointerId: 1 });
    await ask(h, 3, 1, { width: 70 });
    assert.deepEqual(sizeNotes(h), [], 'held while the divider is pressed');
    await h.relist(records => [...records, record({ id: 5, run: 'run-5' })]);
    assert.equal(bar.isConnected, false, 'the tab was drawn again: the pressed divider is gone');
    assert.deepEqual(sizeNotes(h), [], 'still held: the button is still down');
    release(h);
    assert.equal(h.doc.querySelector('#layout').dataset.resizing, undefined, 'the drag is over');
    assert.deepEqual(sizeNotes(h), ['Agent builder resized #3 zsh (width 70%).']);
    const path = L.pathOf(tab.tree, 3);
    const split = L.nodeAt(tab.tree, path.slice(0, -1));
    assert.equal(split.dir, 'right');
    assert.equal(saved(h).tabs.main.tree.ratio, tab.tree.ratio, 'saved');
    await ask(h, 4, 2, { width: 60 });
    assert.equal(sizeNotes(h).length, 1, 'the next one applies at once');
    assert.match(sizeNotes(h)[0], /#4 zsh \(width 60%\)/);
  });
}

test('fix 2 a press that ends elsewhere while the divider is still there ends the drag only once', async t => {
  const h = await windowHarness(t, [record(), record({ id: 4, run: 'run-4' })]);
  const bar = laidOut(splitOf(h.ws.tab)).querySelector('.divider');
  bar.fire('pointerdown', { button: 0, pointerId: 1 });
  await ask(h, 3, 1, { width: 70 });
  h.doc.body.fire('pointerup', { pointerId: 1 });
  assert.equal(h.doc.querySelector('#layout').dataset.resizing, 'x', 'the divider still has the pointer until it loses the capture');
  assert.deepEqual(sizeNotes(h), []);
  bar.fire('lostpointercapture', { pointerId: 1 });
  assert.equal(h.doc.querySelector('#layout').dataset.resizing, undefined);
  assert.deepEqual(sizeNotes(h), ['Agent builder resized #3 zsh (width 70%).']);
});

// ---- fix 2 (2nd round): the splits as they are really drawn; each split's own divider ----

/** A split's own divider: the one between its two sides, not one inside them. */
const ownBar = box => box.children[1];
const five = () => [record({ id: 1, run: 'run-1' }), record({ id: 2, run: 'run-2' }), record(), record({ id: 6, run: 'run-6' }), record({ id: 7, run: 'run-7' })];
/** [[[2 | 3] | 6] | [1 / 7]] at 0.85, 0.83 and 0.5, laid out 1000 px across. */
async function nested(t) {
  const h = await windowHarness(t, five());
  const main = h.ws.tab;
  main.tree = { dir: 'right', ratio: 0.85, a: { dir: 'right', ratio: 0.83, a: across(2, 3), b: L.leaf(6) }, b: { dir: 'down', ratio: 0.5, a: L.leaf(1), b: L.leaf(7) } };
  h.ws.render(main);
  laidOut(splitOf(main), 1004);
  laidOut(splitOf(main, 'a'), 850);
  laidOut(splitOf(main, 'aa'), 702);
  laidOut(splitOf(main, 'b'), 150);
  h.ws.clampAll();
  return { h, main };
}

test('fix 2 (2nd) after the outer divider moved, the middle split counts as drawn, not as its pixel limits would redraw it', async t => {
  const { h, main } = await nested(t);
  const root = splitOf(main);
  ownBar(root).focus();
  h.key('Enter'); // the outer split to 0.5; the middle one is still drawn at 0.83
  assert.equal(main.tree.ratio, 0.5);
  laidOut(splitOf(main, 'a'), 500);
  laidOut(splitOf(main, 'aa'), 416);
  close(drawn(splitOf(main, 'a')) / 100, 0.83, 'the middle split as drawn');
  await ask(h, 2, 1, { width: 23 });
  close(main.tree.a.a.ratio, 0.23 / (0.5 * 0.83), 'pane 2 is 23% of the tab as drawn');
  close(0.5 * 0.83 * main.tree.a.a.ratio, 0.23, 'its share on screen');
  assert.deepEqual([main.tree.ratio, main.tree.a.ratio], [0.5, 0.83], 'the splits above keep what was saved');
  assert.deepEqual([root, splitOf(main, 'a'), splitOf(main, 'aa')].map(box => ownBar(box).getAttribute('aria-valuenow')), ['50', '83', '55']);
});

test('fix 2 (2nd) where the browser lays a split out other than its style, the layout counts', async t => {
  const { h, main } = await nested(t);
  splitOf(main).children[0].rect = { width: 600, height: 600 }; // 600 of the 1000 px across
  await ask(h, 2, 1, { width: 23 });
  close(main.tree.a.a.ratio, 0.23 / (0.6 * 0.83), 'from the outer split as laid out');
  await ask(h, 6, 2, { width: 20 }, 'other');
  close(0.6 * (1 - main.tree.a.ratio), 0.2, 'pane 6 on the b side of the middle split');
  assert.equal(main.tree.ratio, 0.85);
});

test('fix 2 (2nd) a pane request numbers the split it changed, not one inside it', async t => {
  const h = await windowHarness(t, [record(), record({ id: 4, run: 'run-4' }), record({ id: 5, run: 'run-5' })]);
  const main = h.ws.tab;
  main.tree = { dir: 'right', ratio: 0.5, a: across(3, 4), b: L.leaf(5) };
  h.ws.render(main);
  laidOut(splitOf(main), 1004);
  laidOut(splitOf(main, 'a'), 500);
  h.ws.clampAll();
  await ask(h, 5, 1, { width: 30 });
  close(main.tree.ratio, 0.7, 'the outer split');
  assert.deepEqual([ownBar(splitOf(main)).getAttribute('aria-valuenow'), ownBar(splitOf(main, 'a')).getAttribute('aria-valuenow')], ['70', '50']);
});

test('fix 2 (2nd) an even request numbers every split by its own ratio', async t => {
  const { h, main } = await nested(t);
  laidOut(splitOf(main, 'a'), 754);
  laidOut(splitOf(main, 'aa'), 500);
  laidOut(splitOf(main, 'b'), 250);
  h.tabs.layout.tabs[0].even = { seq: 3, by: 'builder', at: 1 };
  await h.relist();
  close(main.tree.ratio, 0.75, 'three across on the left of one');
  close(main.tree.a.ratio, 2 / 3, 'two across on the left of one');
  assert.deepEqual(['', 'a', 'aa', 'b'].map(path => ownBar(splitOf(main, path)).getAttribute('aria-valuenow')), ['75', '67', '50', '50']);
  assert.deepEqual(['', 'a', 'aa', 'b'].map(path => Math.round(drawn(splitOf(main, path)))), [75, 67, 50, 50]);
});
