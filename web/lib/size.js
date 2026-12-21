// What this window does when an agent asks for a size (`loom resize`): a pane's share of its tab's
// width or height (the pane's `size: {seq, by, at, width?, height?}`) or an even split of a tab (the
// tab's `even: {seq, by, at}` in the layout). Pure helpers, so every rule is tested without a DOM.
//
// The window applies each request new to it, in seq order (one seq for both kinds), to its own
// split of the tab that holds the pane, visible or not, and says so in a short notice. It never
// switches tabs or moves the focus. The first successful listing after a page load is a baseline:
// requests made before it are never applied.

export const AXES = ['width', 'height'];
const SHARE_MIN = 10;
const SHARE_MAX = 90;

const validShare = value => Number.isInteger(value) && value >= SHARE_MIN && value <= SHARE_MAX;
const byOf = record => (typeof record.by === 'string' && record.by ? record.by : 'agent');

function paneRequest(pane) {
  const size = pane?.size;
  if (!Number.isSafeInteger(pane?.id) || !size || !Number.isSafeInteger(size.seq)) return null;
  const request = { kind: 'pane', id: pane.id, run: pane.run, seq: size.seq, by: byOf(size) };
  for (const axis of AXES) if (validShare(size[axis])) request[axis] = size[axis];
  return AXES.some(axis => axis in request) ? request : null;
}

function tabRequest(tab) {
  const even = tab?.even;
  if (typeof tab?.id !== 'string' || !even || !Number.isSafeInteger(even.seq)) return null;
  return { kind: 'tab', tab: tab.id, seq: even.seq, by: byOf(even) };
}

/**
 * One listing's requests. `panes` are the panes this window lists, `tabs` the layout's tabs;
 * `seen` ("pane:ID" → "run:seq", "tab:ID" → "seq") is what it saw before, and a new map is
 * returned with the panes and tabs that went away forgotten. Returns { requests, seen }: the
 * requests new to this window, oldest first; none on the `baseline`.
 */
export function planSizes(panes, tabs, { seen, baseline }) {
  const next = new Map();
  const requests = [];
  const note = (key, value, request) => {
    if (!baseline && seen.get(key) !== value) requests.push(request);
    next.set(key, value);
  };
  for (const pane of panes) {
    const request = paneRequest(pane);
    if (request) note('pane:' + request.id, `${request.run}:${request.seq}`, request);
  }
  for (const tab of tabs ?? []) {
    const request = tabRequest(tab);
    if (request) note('tab:' + request.tab, String(request.seq), request);
  }
  return { requests: requests.sort((a, b) => a.seq - b.seq), seen: next };
}

/**
 * The notice of an applied request. A pane's: its display `name`, the axes `applied` and those
 * `missed` for want of a split beside it, and `where`, the label of its tab when that is not the
 * one on screen. A tab's: its `label`.
 */
export function sizeText(request, { name = '', applied = [], missed = [], where = null, label = '' } = {}) {
  const who = `Agent ${request.by}`;
  if (request.kind === 'tab') return `${who} evened out tab ${label}.`;
  const place = where === null ? '' : ` in tab ${where}`;
  if (!applied.length) return `${who} could not resize #${request.id}${place}: nothing beside it.`;
  const done = applied.map(axis => `${axis} ${request[axis]}%`).join(', ');
  const not = missed.length ? `; nothing beside it for ${missed.join(' or ')}` : '';
  return `${who} resized #${request.id} ${name} (${done}${not})${place}.`;
}
