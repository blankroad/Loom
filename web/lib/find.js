// Pane finder. Pure helpers: one row per pane with where it is in this window now (its tab,
// overflow index included, and its place in that tab's split tree), the filter choices, and the
// match. The tab comes from this window's layout, never from the group: the user may have moved
// a pane to another tab.

import * as L from './layout.js';
import { inputText } from './share.js';
import { creatorName, displayName, ownerName, tabLabel } from './tabs.js';

const KINDS = ['shell', 'ssh', 'uart', 'can', 'eth', 'doc'];
const STATUSES = ['starting', 'running', 'exited', 'error'];

/** Where each pane is: id → { key, label, tabIndex, position } (position counts from 1). */
export function locate(tabs) {
  const where = new Map();
  tabs.forEach((tab, tabIndex) => {
    L.ids(tab.tree).forEach((id, at) => where.set(id, { key: tab.key, label: tabLabel(tab), tabIndex, position: at + 1 }));
  });
  return where;
}

/**
 * Rows for the finder. `inputText` and `by` are what the row shows, sharing and the lock included.
 * The input filter is about the lease only: `inputKey` is its value ('free', 'human' or
 * 'agent:ID'; an agent may be called "free") and `input` its label.
 */
export function rowsFor(infos, tabs) {
  const where = locate(tabs);
  return infos.filter(Boolean).map(info => {
    const place = where.get(info.id);
    const owner = ownerName(info);
    return {
      id: info.id, run: info.run, kind: info.kind, name: displayName(info),
      purpose: typeof info.purpose === 'string' ? info.purpose : null, title: typeof info.title === 'string' ? info.title : null,
      group: typeof info.group === 'string' && info.group ? info.group : null, status: info.status,
      inputText: inputText(info), shared: !!info.shared, locked: !!info.guarded,
      input: owner ?? 'free', inputKey: info.owner === 'human' ? 'human' : info.owner === 'agent' ? 'agent:' + owner : 'free',
      by: creatorName(info) ?? 'human',
      tabKey: place?.key ?? null, tabLabel: place?.label ?? null, tabIndex: place?.tabIndex ?? null, position: place?.position ?? null,
    };
  });
}

const fold = value => String(value ?? '').toLocaleLowerCase();

function matchesWord(row, word) {
  const id = /^#(\d+)$/.exec(word);
  if (id) return row.id === Number(id[1]);
  if (/^\d+$/.test(word) && row.id === Number(word)) return true;
  return [row.name, row.purpose, row.title, row.group, row.tabLabel].some(field => field != null && fold(field).includes(word));
}

/**
 * Rows that match every word of `query` (in #ID, display name, purpose, title, group or tab
 * label, any case; `#N` is exactly pane N) and every filter given (an empty filter is none).
 * Sorted by tab, then place in the tab; panes in no tab come last, by ID.
 */
export function matchRows(rows, { query = '', kind, group, by, status, input } = {}) {
  const words = fold(query).split(/\s+/u).filter(Boolean);
  const want = (value, field) => !value || field === value;
  return rows
    .filter(row => want(kind, row.kind) && want(group, row.group) && want(by, row.by) && want(status, row.status) && want(input, row.inputKey))
    .filter(row => words.every(word => matchesWord(row, word)))
    .sort((a, b) => (a.tabIndex ?? Infinity) - (b.tabIndex ?? Infinity) || (a.position ?? 0) - (b.position ?? 0) || a.id - b.id);
}

/** Choices for the filters, from the panes listed now. `by` and `input` are { value, label }. */
export function filterValues(rows) {
  const present = field => new Set(rows.map(row => row[field]).filter(value => value != null));
  const kinds = present('kind');
  const statuses = present('status');
  const agents = values => [...values].filter(value => value !== 'human').sort();
  const creators = present('by');
  const inputs = new Map(rows.map(row => [row.inputKey, row.input]));
  const inputAgents = [...inputs.keys()].filter(key => key.startsWith('agent:')).sort();
  return {
    kind: KINDS.filter(kind => kinds.has(kind)),
    group: [...present('group')].sort((a, b) => a.localeCompare(b)),
    by: [...(creators.has('human') ? [{ value: 'human', label: 'you' }] : []), ...agents(creators).map(id => ({ value: id, label: id }))],
    status: STATUSES.filter(status => statuses.has(status)),
    input: [
      ...(inputs.has('free') ? [{ value: 'free', label: 'free' }] : []),
      ...(inputs.has('human') ? [{ value: 'human', label: 'you' }] : []),
      ...inputAgents.map(key => ({ value: key, label: inputs.get(key) })),
    ],
  };
}

/** Whether the pane a row named is still the same pane run (`current`: id → record). */
export function stillThere(current, { id, run }) {
  const info = current.get(id);
  return !!info && (run === undefined || info.run === run);
}

/**
 * What a key does in the finder, by where the focus is: 'query' (the search field) or
 * 'results' (the list) move with Up and Down and go with Enter; 'filter' (a select) and 'close'
 * (the close button) keep their own keys. Escape closes from anywhere. Keys inside an IME
 * composition do nothing here. Returns 'next', 'previous', 'choose', 'close' or null.
 */
export function finderKey(event, place) {
  if (event.isComposing || event.keyCode === 229) return null;
  if (event.key === 'Escape') return 'close';
  if (place !== 'query' && place !== 'results') return null;
  if (event.key === 'ArrowDown') return 'next';
  if (event.key === 'ArrowUp') return 'previous';
  if (event.key === 'Enter') return 'choose';
  return null;
}

/** Next selected index for an arrow key, wrapping; -1 when there is nothing to select. */
export function moveSelection(index, step, count) {
  if (count <= 0) return -1;
  return ((index + step) % count + count) % count;
}
