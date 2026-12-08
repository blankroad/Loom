import assert from 'node:assert/strict';
import { test } from 'node:test';

import * as L from '../lib/layout.js';

const two = () => L.split(L.leaf(1), 1, 2, 'right');

test('split keeps IDs and places new panes beside or before the target', () => {
  const t = two();
  assert.deepEqual(L.ids(t), [1, 2]);
  const down = L.split(t, 2, 3, 'down');
  assert.deepEqual(L.ids(down), [1, 2, 3]);
  assert.equal(L.nodeAt(down, 'b').dir, 'down');
  const before = L.split(t, 1, 4, 'right', { before: true });
  assert.deepEqual(L.ids(before), [4, 1, 2]);
  assert.equal(L.split(t, 1, 2, 'down'), t, 'an existing ID is not inserted twice');
  assert.deepEqual(L.ids(L.split(null, 9, 5)), [5]);
});

test('remove collapses the parent and swap exchanges positions only', () => {
  const t = L.split(two(), 2, 3, 'down', { ratio: 0.3 });
  assert.deepEqual(L.ids(L.remove(t, 2)), [1, 3]);
  assert.equal(L.remove(L.leaf(1), 1), null);
  const s = L.swap(t, 1, 3);
  assert.deepEqual(L.ids(s), [3, 2, 1]);
  assert.equal(L.nodeAt(s, 'b').ratio, 0.3, 'ratios unchanged by swap');
  assert.equal(L.swap(t, 1, 99), t);
});

test('move docks a pane on any side of another; centre swaps', () => {
  const t = L.split(two(), 2, 3, 'right');
  const moved = L.move(t, 3, 1, 'top');
  assert.deepEqual(L.ids(moved), [3, 1, 2]);
  assert.equal(L.nodeAt(moved, 'a').dir, 'down');
  assert.deepEqual(L.ids(L.move(t, 1, 3, 'center')), [3, 2, 1]);
  assert.equal(L.move(t, 1, 1, 'left'), t);
});

test('neighbor follows geometry and nudge moves the nearest matching divider', () => {
  // [1 | [2 / 3]]
  const t = L.split(two(), 2, 3, 'down');
  assert.equal(L.neighbor(t, 1, 'right'), 2);
  assert.equal(L.neighbor(t, 3, 'left'), 1);
  assert.equal(L.neighbor(t, 2, 'down'), 3);
  assert.equal(L.neighbor(t, 3, 'up'), 2);
  assert.equal(L.neighbor(t, 1, 'left'), null);
  const r = L.nudge(t, 3, 'left', 0.1);
  assert.equal(r.path, '');
  assert.ok(Math.abs(L.nodeAt(r.tree, '').ratio - 0.4) < 1e-9);
  const d = L.nudge(t, 2, 'down', 0.1);
  assert.equal(d.path, 'b');
  assert.ok(Math.abs(L.nodeAt(d.tree, 'b').ratio - 0.6) < 1e-9);
  assert.equal(L.nudge(t, 1, 'up').path, null);
});

test('ratios are clamped and stored layouts are validated', () => {
  assert.equal(L.setRatio(two(), '', 7).ratio, L.MAX_RATIO);
  assert.equal(L.setRatio(two(), '', -1).ratio, L.MIN_RATIO);
  assert.equal(L.parse({ pane: 'x' }), null);
  assert.deepEqual(L.ids(L.parse({ dir: 'down', ratio: 'z', a: { pane: 1 }, b: { pane: 1 } })), [1], 'duplicate IDs dropped');
  assert.deepEqual(L.parse({ dir: 'down', ratio: 0.2, a: { pane: 1 }, b: { pane: 2 } }),
    { dir: 'down', ratio: 0.2, a: { pane: 1 }, b: { pane: 2 } });
  assert.equal(L.parse({ dir: 'diagonal', a: { pane: 1 }, b: { pane: 2 } }), null);
});

test('reconcile drops closed panes and places new ones without renumbering', () => {
  const t = L.split(two(), 2, 3, 'down');
  const next = L.reconcile(t, [3, 1, 7], (tree, id) => L.split(tree, L.roomiest(tree).id, id, 'right'));
  assert.deepEqual(L.ids(next).sort(), [1, 3, 7]);
  assert.equal(L.roomiest(L.leaf(4), 2).dir, 'right');
  assert.equal(L.roomiest(L.leaf(4), 0.5).dir, 'down');
});
