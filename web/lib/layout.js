// Split-tree layout model. Pure and immutable: every operation returns a new tree.
// A node is either a pane leaf {pane:id} or a split {dir:'right'|'down', ratio, a, b}.
// 'right' places b to the right of a; 'down' places b below a. ratio is a's share.
// Pane IDs are backend IDs and are never renumbered by layout changes.

export const MIN_RATIO = 0.05;
export const MAX_RATIO = 0.95;

export const clampRatio = r => Math.min(MAX_RATIO, Math.max(MIN_RATIO, Number.isFinite(r) ? r : 0.5));

export const leaf = id => ({ pane: id });
const isLeaf = node => node && Object.hasOwn(node, 'pane');

export function ids(tree) {
  if (!tree) return [];
  return isLeaf(tree) ? [tree.pane] : [...ids(tree.a), ...ids(tree.b)];
}

export const contains = (tree, id) => ids(tree).includes(id);

function map(tree, fn) {
  const replaced = fn(tree);
  if (replaced !== tree) return replaced;
  if (isLeaf(tree)) return tree;
  const a = map(tree.a, fn);
  const b = map(tree.b, fn);
  return a === tree.a && b === tree.b ? tree : { ...tree, a, b };
}

/** Put newId next to targetId. before=true places it left of / above the target. */
export function split(tree, targetId, newId, dir = 'right', { before = false, ratio = 0.5 } = {}) {
  if (dir !== 'right' && dir !== 'down') throw new Error('bad split direction');
  if (contains(tree, newId)) return tree;
  if (!tree) return leaf(newId);
  if (!contains(tree, targetId)) return { dir, ratio: clampRatio(ratio), a: tree, b: leaf(newId) };
  return map(tree, node => {
    if (!isLeaf(node) || node.pane !== targetId) return node;
    const fresh = leaf(newId);
    return before
      ? { dir, ratio: clampRatio(1 - ratio), a: fresh, b: node }
      : { dir, ratio: clampRatio(ratio), a: node, b: fresh };
  });
}

/** Remove a pane; its sibling takes the parent's place. */
export function remove(tree, id) {
  if (!tree) return null;
  if (isLeaf(tree)) return tree.pane === id ? null : tree;
  const a = remove(tree.a, id);
  const b = remove(tree.b, id);
  if (!a) return b;
  if (!b) return a;
  return a === tree.a && b === tree.b ? tree : { ...tree, a, b };
}

/** Exchange the positions of two panes. Ratios and structure are unchanged. */
export function swap(tree, first, second) {
  if (first === second || !contains(tree, first) || !contains(tree, second)) return tree;
  return map(tree, node => {
    if (!isLeaf(node)) return node;
    if (node.pane === first) return leaf(second);
    if (node.pane === second) return leaf(first);
    return node;
  });
}

const SIDES = {
  left: { dir: 'right', before: true },
  right: { dir: 'right', before: false },
  top: { dir: 'down', before: true },
  bottom: { dir: 'down', before: false },
};

/** Move a pane next to a target: side left/right/top/bottom; 'center' swaps. */
export function move(tree, id, targetId, side) {
  if (id === targetId || !contains(tree, id) || !contains(tree, targetId)) return tree;
  if (side === 'center') return swap(tree, id, targetId);
  const where = SIDES[side];
  if (!where) return tree;
  return split(remove(tree, id), targetId, id, where.dir, { before: where.before });
}

/** Splits addressed by path strings of 'a'/'b' steps from the root ('' is the root). */
export function nodeAt(tree, path) {
  let node = tree;
  for (const step of path) {
    if (!node || isLeaf(node)) return null;
    node = node[step];
  }
  return node ?? null;
}

export function setRatio(tree, path, ratio) {
  const target = nodeAt(tree, path);
  if (!target || isLeaf(target)) return tree;
  const walk = (node, rest) => {
    if (!rest.length) return { ...node, ratio: clampRatio(ratio) };
    const step = rest[0];
    return { ...node, [step]: walk(node[step], rest.slice(1)) };
  };
  return walk(tree, [...path]);
}

/** Path to the leaf holding id, or null. */
export function pathOf(tree, id, prefix = '') {
  if (!tree) return null;
  if (isLeaf(tree)) return tree.pane === id ? prefix : null;
  return pathOf(tree.a, id, prefix + 'a') ?? pathOf(tree.b, id, prefix + 'b');
}

/** Unit-square rectangles for each pane, ignoring dividers. */
export function rects(tree, box = { x: 0, y: 0, w: 1, h: 1 }, out = new Map()) {
  if (!tree) return out;
  if (isLeaf(tree)) {
    out.set(tree.pane, box);
    return out;
  }
  const r = tree.ratio;
  if (tree.dir === 'right') {
    rects(tree.a, { x: box.x, y: box.y, w: box.w * r, h: box.h }, out);
    rects(tree.b, { x: box.x + box.w * r, y: box.y, w: box.w * (1 - r), h: box.h }, out);
  } else {
    rects(tree.a, { x: box.x, y: box.y, w: box.w, h: box.h * r }, out);
    rects(tree.b, { x: box.x, y: box.y + box.h * r, w: box.w, h: box.h * (1 - r) }, out);
  }
  return out;
}

const EPS = 1e-6;
const overlap = (a0, a1, b0, b1) => Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));

/** The adjacent pane in a direction (left/right/up/down), preferring the largest shared edge. */
export function neighbor(tree, id, direction) {
  const all = rects(tree);
  const from = all.get(id);
  if (!from) return null;
  let best = null;
  let bestScore = -Infinity;
  for (const [other, r] of all) {
    if (other === id) continue;
    let gap;
    let shared;
    if (direction === 'right') { gap = r.x - (from.x + from.w); shared = overlap(from.y, from.y + from.h, r.y, r.y + r.h); }
    else if (direction === 'left') { gap = from.x - (r.x + r.w); shared = overlap(from.y, from.y + from.h, r.y, r.y + r.h); }
    else if (direction === 'down') { gap = r.y - (from.y + from.h); shared = overlap(from.x, from.x + from.w, r.x, r.x + r.w); }
    else if (direction === 'up') { gap = from.y - (r.y + r.h); shared = overlap(from.x, from.x + from.w, r.x, r.x + r.w); }
    else return null;
    if (gap < -EPS || shared <= EPS) continue;
    const score = shared - gap * 10;
    if (score > bestScore) { bestScore = score; best = other; }
  }
  return best;
}

/**
 * Move the nearest divider of the matching axis around a pane in the arrow's direction.
 * Returns {tree, path} with the changed split path, or the same tree when nothing applies.
 */
export function nudge(tree, id, direction, delta = 0.05) {
  const axis = direction === 'left' || direction === 'right' ? 'right' : 'down';
  const sign = direction === 'right' || direction === 'down' ? 1 : -1;
  const path = pathOf(tree, id);
  if (path === null) return { tree, path: null };
  for (let depth = path.length - 1; depth >= 0; depth--) {
    const at = path.slice(0, depth);
    const node = nodeAt(tree, at);
    if (node.dir === axis) return { tree: setRatio(tree, at, node.ratio + sign * delta), path: at };
  }
  return { tree, path: null };
}

// The share of the tab along `dir` ('right': width, 'down': height) that the splits on `path`
// from depth `from` to `to` give: each split of that axis passes on its ratio, or the rest of it
// to its b side; a split of the other axis passes on everything.
function share(tree, path, dir, from, to) {
  let result = 1;
  for (let depth = from; depth < to; depth++) {
    const node = nodeAt(tree, path.slice(0, depth));
    if (node.dir === dir) result *= path[depth] === 'a' ? node.ratio : 1 - node.ratio;
  }
  return result;
}

/**
 * Give a pane `target` (0 to 1) of the tab's width (dir 'right') or height ('down') by the
 * nearest split of that axis above it. The pane's share is p·r·q, or p·(1 − r)·q on the b side:
 * p is what the splits above give that split, q what those below give the pane; r is solved
 * for, within the ratio range. Returns { tree, path, ratio } with the split changed, or the same
 * tree and path null when no split of that axis holds the pane (it already spans the tab).
 */
export function sizeTo(tree, id, dir, target) {
  const path = pathOf(tree, id);
  if (path === null) return { tree, path: null };
  for (let depth = path.length - 1; depth >= 0; depth--) {
    const at = path.slice(0, depth);
    if (nodeAt(tree, at).dir !== dir) continue;
    const side = target / (share(tree, path, dir, 0, depth) * share(tree, path, dir, depth + 1, path.length));
    const ratio = clampRatio(path[depth] === 'a' ? side : 1 - side);
    return { tree: setRatio(tree, at, ratio), path: at, ratio };
  }
  return { tree, path: null };
}

// How many panes stand in a line along `dir` in a node: a pane is one, a split of that axis adds
// its sides, a split of the other axis has its longer side.
function across(node, dir) {
  if (isLeaf(node)) return 1;
  const a = across(node.a, dir);
  const b = across(node.b, dir);
  return node.dir === dir ? a + b : Math.max(a, b);
}

/** Even out every split: each side gets its share of the panes in a line along its axis. */
export function even(tree) {
  if (!tree || isLeaf(tree)) return tree;
  const a = across(tree.a, tree.dir);
  const b = across(tree.b, tree.dir);
  return { ...tree, ratio: clampRatio(a / (a + b)), a: even(tree.a), b: even(tree.b) };
}

/**
 * Largest pane by unit area, with the axis that best halves it. `exclude` (the active pane)
 * is chosen only when it is the only pane.
 */
export function roomiest(tree, aspect = 1, exclude = null) {
  let best = null;
  const all = rects(tree);
  for (const [id, r] of all) {
    if (id === exclude && all.size > 1) continue;
    const area = r.w * r.h;
    if (!best || area > best.area + EPS) best = { id, area, dir: r.w * aspect >= r.h ? 'right' : 'down' };
  }
  return best;
}

/** Validate untrusted (stored) JSON into a tree, or null. */
export function parse(value, seen = new Set()) {
  if (!value || typeof value !== 'object') return null;
  if (Object.hasOwn(value, 'pane')) {
    const id = value.pane;
    if (!Number.isSafeInteger(id) || id < 0 || seen.has(id)) return null;
    seen.add(id);
    return leaf(id);
  }
  if (value.dir !== 'right' && value.dir !== 'down') return null;
  const a = parse(value.a, seen);
  const b = parse(value.b, seen);
  if (!a || !b) return a || b;
  return { dir: value.dir, ratio: clampRatio(Number(value.ratio)), a, b };
}

/** Keep only live IDs; add missing ones through place(tree, id) → tree. */
export function reconcile(tree, liveIds, place) {
  const live = new Set(liveIds);
  let next = tree;
  for (const id of ids(tree)) if (!live.has(id)) next = remove(next, id);
  for (const id of liveIds) if (!contains(next, id)) next = place(next, id);
  return next;
}
