// Pane list beside the workspace (the "Panes" sidebar). Pure helpers, so every rule is tested
// without a DOM: the groups of the list by kind, the rows' text, the items the arrow keys walk,
// the tree keys, the saved open choice (`loom.sidebar.v1`), whether a row may still be gone to,
// and where the keyboard focus goes when its item disappears.
//
// Rows are the finder's rows (lib/find.js rowsFor): the pane's tab is where it is in this window
// now, never its group. The Workspace (app.js) owns the DOM, the focus, the events and the show
// badges; this module only decides.

import * as F from './find.js';
import { STATE_WORDS } from './share.js';

export const KIND_TITLES = { shell: 'Shell', ssh: 'SSH', uart: 'UART', can: 'CAN', eth: 'ETH', doc: 'DOC' };
/** CSS and JS share this one query: at and above it the list is docked, below it it is a peek. */
export const WIDE_QUERY = '(min-width: 900px)';
export const STORE_KEY = 'loom.sidebar.v1';

// Own keys only: an unknown kind named like an object member ("constructor") keeps its own name.
const kindTitle = kind => (typeof kind === 'string' && Object.hasOwn(KIND_TITLES, kind) ? KIND_TITLES[kind]
  : kind == null || kind === '' ? 'unknown' : String(kind));

/**
 * Who holds a row's input, from its inputKey ('free', 'human' or 'agent:ID'; never from the shown
 * text, since an agent may be called "free" or "you"): null when free, else `short` for line two
 * and `long` for the accessible name and tooltip. A shared row says so, with the agent typing in it.
 */
function holderOf(row) {
  const key = typeof row.inputKey === 'string' ? row.inputKey : 'free';
  if (key === 'human') return { short: 'You', long: 'you' };
  if (!key.startsWith('agent:')) return row.shared ? { short: 'shared', long: 'shared' } : null;
  const id = key.slice('agent:'.length);
  const long = id === 'agent' ? 'agent' : 'agent ' + id;
  const short = STATE_WORDS.has(id) ? long : id;
  return row.shared ? { short: 'shared: ' + short, long: 'shared with ' + short } : { short, long };
}

/**
 * The list's groups by kind: [{ key, label, rows, count }]. Each row appears exactly once. The
 * known kinds present come in the finder's order (Shell, SSH, UART, CAN, ETH, DOC), then unknown
 * kinds by name with their own label. Rows in a group go by tab, then place in the tab, then ID;
 * rows in no tab come last.
 */
export function groupsFor(rows) {
  const sorted = F.matchRows(rows);
  const groups = new Map();
  for (const row of sorted) {
    const key = 'k:' + String(row.kind ?? '');
    if (!groups.has(key)) groups.set(key, { key, label: kindTitle(row.kind), rows: [] });
    groups.get(key).rows.push(row);
  }
  const known = F.filterValues(sorted).kind.map(kind => 'k:' + kind);
  const rank = group => { const at = known.indexOf(group.key); return at < 0 ? known.length : at; };
  return [...groups.values()].map(group => ({ ...group, count: group.rows.length }))
    .sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label) || (a.key < b.key ? -1 : 1));
}

/** The item key of a pane row: its ID and run, so a restarted pane is another item. */
export const paneKey = row => `p:${row.id}:${row.run ?? ''}`;

const ASKED = { show: 'an agent asked you to look at it', done: 'an agent is done here', failed: 'an agent failed here', input: 'an agent needs you here' };

/**
 * The text of a row. `head` is line one ("#3 Boot console"); `detail` is line two: the status,
 * input holder (You, or the agent's ID, "agent free" and "agent you" for agents with those IDs;
 * "shared" or "shared: ID" while shared; none when free), "locked" while the user's lock is on,
 * "read only" for documents and "RX only" for CAN and Ethernet captures, and the tab. `label` is
 * the accessible name and `title` the tooltip: both carry everything, the kind too. `show`: what an
 * agent asked for and the user has not answered: 'show', or its signal ('done', 'failed', 'input').
 */
export function rowText(row, { show = null } = {}) {
  const kind = kindTitle(row.kind);
  const tab = row.tabLabel ?? 'no tab';
  const access = row.kind === 'doc' ? 'read only' : row.kind === 'can' || row.kind === 'eth' ? 'RX only' : null;
  const holder = holderOf(row);
  const locked = row.locked ? 'locked' : null;
  const detail = [row.status,holder?.short, locked, access, tab].filter(Boolean).join(' · ');
  const input = !holder ? 'input free' : row.shared ? `input ${holder.long}` : `input held by ${holder.long}`;
  const by = row.by === 'human' ? 'you' : row.by;
  const parts = [
    `Pane ${row.id}`, row.name, kind, row.status, access ?? input, locked && 'locked against agents',
    row.tabLabel == null ? 'in no tab' : `tab ${row.tabLabel}`,
    row.group == null ? 'no group' : `group “${row.group}”`, `opened by ${by}`,
    show ? ASKED[show] : null,
  ].filter(Boolean);
  const title = [
    `#${row.id} ${row.name}`, [kind, row.status, holder && `input: ${row.shared || holder.short === 'You' ? holder.short : holder.long}`, locked, access].filter(Boolean).join(' · '),
    `tab: ${tab}`, `group: ${row.group ?? '(none)'}`, `opened by: ${by}`,
    row.purpose && row.purpose !== row.name ? `purpose: ${row.purpose}` : null, row.title ? `title: ${row.title}` : null,
    show ? (show === 'show' ? 'show request: ' : 'signal: ') + ASKED[show] : null,
  ].filter(Boolean).join('\n');
  return { head: `#${row.id} ${row.name}`, detail, label: parts.join(', '), title };
}

/**
 * What the arrow keys walk, in order: each group, then its rows when it is not collapsed.
 * `collapsed` is a Set of group keys. Items: { type: 'group', key, group } or
 * { type: 'pane', key, row, groupKey }.
 */
export function visibleItems(groups, collapsed = new Set()) {
  const items = [];
  for (const group of groups) {
    items.push({ type: 'group', key: group.key, group });
    if (collapsed.has(group.key)) continue;
    for (const row of group.rows) items.push({ type: 'pane', key: paneKey(row), row, groupKey: group.key });
  }
  return items;
}

/**
 * What a key does in the tree, for the item that has focus: 'next', 'previous', 'first',
 * 'last', 'expand', 'collapse', 'child', 'parent', 'toggle' (a group's Enter or Space),
 * 'go' (a pane's Enter or Space), 'escape', or null to leave the key alone. Keys inside an IME
 * composition and keys with Ctrl, Alt, Meta or Shift are never taken: workspace shortcuts and
 * the browser keep them.
 */
export function treeKey(event, item, { expanded = true } = {}) {
  if (!item || event.isComposing || event.keyCode === 229) return null;
  if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return null;
  switch (event.key) {
    case 'ArrowDown': return 'next';
    case 'ArrowUp': return 'previous';
    case 'Home': return 'first';
    case 'End': return 'last';
    case 'ArrowRight': return item.type === 'group' ? (expanded ? 'child' : 'expand') : null;
    case 'ArrowLeft': return item.type === 'group' ? (expanded ? 'collapse' : null) : 'parent';
    case 'Enter': case ' ': return item.type === 'group' ? 'toggle' : 'go';
    case 'Escape': return 'escape';
    default: return null;
  }
}

/**
 * The index the focus moves to for a move action, or the same index when it stays (the ends
 * do not wrap). 'child' is the group's first row; 'parent' is the row's group.
 */
export function moveIndex(items, index, action) {
  if (!items.length) return -1;
  const at = Math.min(Math.max(index, 0), items.length - 1);
  if (action === 'next') return Math.min(at + 1, items.length - 1);
  if (action === 'previous') return Math.max(at - 1, 0);
  if (action === 'first') return 0;
  if (action === 'last') return items.length - 1;
  if (action === 'child') return items[at + 1]?.type === 'pane' && items[at + 1].groupKey === items[at].key ? at + 1 : at;
  if (action === 'parent') {
    const parent = items.findIndex(item => item.type === 'group' && item.key === items[at].groupKey);
    return parent < 0 ? at : parent;
  }
  return at;
}

/**
 * Where the keyboard enters the tree: the row of the current pane, its group when that group
 * is collapsed, else the first item; null for an empty list.
 */
export function startKey(groups, collapsed, current) {
  for (const group of groups) {
    const row = group.rows.find(entry => entry.id === current);
    if (row) return collapsed.has(group.key) ? group.key : paneKey(row);
  }
  return groups[0]?.key ?? null;
}

/**
 * Whether a row the user picked may still be gone to: 'ok', 'stale' (closed, or another run
 * under the same ID; `current` is id → record) or 'no_tab' (not placed in this window; `tabKeyOf`
 * gives a pane's tab key or null). Only 'ok' moves.
 */
export function goCheck(row, current, tabKeyOf) {
  if (!F.stillThere(current, row)) return 'stale';
  if (tabKeyOf(row.id) == null) return 'no_tab';
  return 'ok';
}

/**
 * The item to focus when the focused item (`lost`) is gone from the list: the nearest item of
 * the same group that is still there (next first, then previous), else that group, else the
 * first item, else null (the caller focuses Find panes). A lost group goes to the nearest group
 * still there.
 */
export function fallbackKey(before, after, lost) {
  const present = new Set(after.map(item => item.key));
  if (present.has(lost)) return lost;
  const at = before.findIndex(item => item.key === lost);
  if (at >= 0) {
    const gone = before[at];
    const same = gone.type === 'pane' ? item => item.type === 'pane' && item.groupKey === gone.groupKey : item => item.type === 'group';
    for (let step = 1; step < before.length; step++) {
      for (const near of [before[at + step], before[at - step]]) if (near && same(near) && present.has(near.key)) return near.key;
    }
    if (gone.type === 'pane' && present.has(gone.groupKey)) return gone.groupKey;
  }
  return after[0]?.key ?? null;
}

/**
 * Where the tree focus goes after a redraw, when it was on `focusKey` (null: it was not in the
 * tree, and a redraw never takes it). An item still listed keeps it without being scrolled to
 * (reveal false), so the user's scroll stays even when that item is out of view; a replacement
 * (fallbackKey) is scrolled into view (reveal true). Key null: nothing left, the caller focuses
 * Find panes.
 */
export function refocus(before, after, focusKey) {
  if (focusKey == null) return null;
  if (after.some(item => item.key === focusKey)) return { key: focusKey, reveal: false };
  return { key: fallbackKey(before, after, focusKey), reveal: true };
}

/**
 * What a key on the Panes toggle does while a peek is open: 'close' for Escape (the peek closes,
 * the focus stays on the toggle) and 'leave' for Tab or Shift+Tab (the peek closes and the focus
 * goes on where the browser takes it: the toggle comes before the list, so either way is out of
 * it). Docked or closed, IME composition, other modifiers and other keys: null.
 */
export function toggleKey(event, { peek }) {
  if (!peek || event.isComposing || event.keyCode === 229) return null;
  if (event.ctrlKey || event.altKey || event.metaKey) return null;
  if (event.key === 'Escape') return event.shiftKey ? null : 'close';
  return event.key === 'Tab' ? 'leave' : null;
}

// ---- saved state ----

/**
 * The user's saved open choice from a Storage-like object: only a boolean `open` counts (an older
 * Loom also saved how the list was grouped and folded). A first visit, a broken value or a store
 * that throws (blocked, private mode) is open.
 */
export function loadOpen(storage) {
  try {
    const open = JSON.parse(storage.getItem(STORE_KEY))?.open;
    return typeof open === 'boolean' ? open : true;
  } catch { return true; }
}

/** Save the open choice. Returns false when the store refuses; the list keeps working. */
export function saveOpen(storage, open) {
  try { storage.setItem(STORE_KEY, JSON.stringify({ open: !!open })); return true; } catch { return false; }
}

// ---- docked or peek ----

/**
 * Whether the list is on screen. In a wide window it follows the user's saved `open`; in a
 * narrow one it starts hidden and shows only as a temporary `peek` over the panes.
 */
export const shown = ({ open, peek }, wide) => (wide ? !!open : !!peek);

/** The toggle: a wide window flips the saved `open`; a narrow one flips the unsaved peek. */
export function toggled(view, wide) {
  return wide ? { ...view, open: !view.open, peek: false } : { ...view, peek: !view.peek };
}

/** The window crossed the width boundary: a peek is dropped, the saved `open` stays as it was. */
export const widthChanged = view => ({ ...view, peek: false });
