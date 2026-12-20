// Workspace tabs. Pure helpers: tab names, what a window keeps of its own view of the tabs, and
// the per-tab owner/watch summary.
//
// The server decides which tabs there are, in which order, and which panes each holds
// (src/tabs.mjs). A window's tab is {key, label, group, index, tree, focused}: key is the server's
// tab ID, and the split tree and the focused pane are this window's own. A tab the user typed a
// group for (+) and has not used yet is a draft: this window only, key 'draft:GROUP'.

import * as L from './layout.js';

export const MAIN = 'main';
/** Where "Move to a new tab" goes: no tab ID is ever this. */
export const NEW = 'new';
const MAX_GROUP_LENGTH = 64;

/**
 * Client-side tidy-up of a typed group label, matching the server's rules (src/workspace.mjs
 * normalizeGroup): NFC, whitespace runs collapsed, trimmed, case kept, at most 64 code points.
 * Characters the server refuses (control, format, line/paragraph separators) are dropped here
 * so a typed label never fails the open request. A server-normalized label passes unchanged.
 */
export function normalizeGroup(value) {
  if (typeof value !== 'string') return null;
  const text = value.normalize('NFC').replace(/[\p{Zl}\p{Zp}\p{Cc}]/gu, ' ').replace(/\p{Cf}/gu, '')
    .replace(/\s+/gu, ' ').trim();
  const capped = [...text].slice(0, MAX_GROUP_LENGTH).join('').trim();
  return capped || null;
}

export const tabLabel = tab => tab.label;

/** A tab's label, with its ID where another tab has the same one: for lists to choose from. */
export function tabName(tab, tabs) {
  return tabs.some(other => other !== tab && other.label === tab.label) ? `${tab.label} (${tab.draft ? 'not used yet' : tab.key})` : tab.label;
}

const ended = info => info?.status === 'exited' || info?.status === 'error';

/** Where a new draft goes: after the last tab of its group, otherwise at the end. */
export function insertAt(tabs, group) {
  let at = tabs.length;
  tabs.forEach((tab, i) => { if (tab.group === group) at = i + 1; });
  return at;
}

/**
 * Where a tab dragged onto `target` goes: before it, or after it (`after`: its right half); a
 * `target` of null is the end (+ or the space beside it). `order` is the server's tab IDs, main
 * first. Returns { before, same }: the ID it goes before, or null for the end, and whether it is
 * there already; null where it cannot go (main itself, before main, a tab not in `order`).
 */
export function tabDrop(order, dragged, target, after) {
  if (dragged === MAIN || !order.includes(dragged) || (target !== null && !order.includes(target)) || (target === MAIN && !after)) return null;
  const next = order[order.indexOf(dragged) + 1] ?? null;
  if (target === dragged) return { before: next, same: true };
  const rest = order.filter(id => id !== dragged);
  const before = target === null ? null : after ? rest[rest.indexOf(target) + 1] ?? null : target;
  return { before, same: before === next };
}

/**
 * What a window saves of its own: for one server `instance`, the active tab and each tab's split
 * tree and focused pane. Drafts and empty tabs are left out.
 */
export function viewOf(instance, tabs, active) {
  const kept = tabs.filter(tab => !tab.draft && tab.tree);
  return {
    instance, active: tabs.some(tab => tab.key === active && !tab.draft) ? active : MAIN,
    tabs: Object.fromEntries(kept.map(tab => [tab.key, { tree: tab.tree, focused: tab.focused }])),
  };
}

/**
 * A saved view (untrusted text), or null when it is not one: { instance, active, tabs: tab ID →
 * { tree, focused } }. A pane is in one tree only. Which panes a tab holds is still the server's to say.
 */
export function parseView(text) {
  let saved;
  try { saved = JSON.parse(text); } catch { return null; }
  if (typeof saved?.instance !== 'string' || !saved.tabs || typeof saved.tabs !== 'object') return null;
  const seen = new Set();
  const tabs = new Map(Object.entries(saved.tabs).map(([key, raw]) => [key, { tree: L.parse(raw?.tree, seen), focused: raw?.focused ?? null }]));
  return { instance: saved.instance, active: saved.active, tabs };
}

/** Agent IDs observing a pane. Older servers send only `watched`, shown as 'agent'. */
export function watchersOf(info) {
  if (Array.isArray(info?.watchingAgents)) {
    const ids = info.watchingAgents.filter(id => typeof id === 'string' && id);
    if (ids.length) return [...new Set(ids)];
  }
  return info?.watched ? ['agent'] : [];
}

/** Display name of the exclusive input owner: 'you', the agent ID, 'agent', or null when free. */
export function ownerName(info) {
  if (info?.owner === 'human') return 'you';
  if (info?.owner === 'agent') return typeof info.ownerAgent === 'string' && info.ownerAgent ? info.ownerAgent : 'agent';
  return null;
}

/** Agent ID that created a pane, when the server says so. */
export function creatorName(info) {
  if (info?.createdBy !== 'agent') return null;
  return typeof info.createdByAgent === 'string' && info.createdByAgent ? info.createdByAgent : 'agent';
}

const text = value => (typeof value === 'string' && value.trim() ? value : null);

/**
 * The one name every view of a pane shows: the name the user or the agent gave, else the
 * purpose the agent opened it for, else its title, else its kind. Older servers send none of
 * the first two, so their panes keep showing the title.
 */
export function displayName(info) {
  if (!info) return '';
  return text(info.name) ?? text(info.purpose) ?? text(info.title) ?? String(info.kind ?? '');
}

/**
 * Pane header text: the display name, then `kind · title` dimmed when the pane has a name or a
 * purpose. Without either it reads as before: the title alone.
 */
export function headerText(info) {
  const name = displayName(info);
  if (!text(info?.name) && !text(info?.purpose)) return { name, detail: null };
  return { name, detail: [info.kind, text(info.title)].filter(Boolean).join(' · ') };
}

/**
 * The header tag of a pane an agent opened: the agent marker and the creating agent's full ID,
 * shown whatever the pane is named. None on the user's panes. The ID comes in two parts: a
 * head that may shrink in a narrow header and a tail that never does, so two allocator workers
 * of one role ('loom-ROLE-' + job ID) stay apart. The tail is the last '-' or '_' word of up
 * to 16 characters, else the last 12 characters; an ID of up to 16 is all tail. `clip`: the
 * tail is longer than 8 characters, so a narrow header may cut its start down to the last 8;
 * a shorter tail is never cut.
 */
export function creatorTag(info) {
  const creator = creatorName(info);
  if (!creator) return null;
  const word = creator.match(/[-_]([^-_]{1,16})$/)?.[1];
  const tail = creator.length <= 16 ? creator : word ?? creator.slice(-12);
  return {
    id: creator,
    head: creator.slice(0, creator.length - tail.length),
    tail,
    clip: tail.length > 8,
    title: creator === 'agent' ? 'Opened by the agent' : 'Opened by agent ' + creator,
  };
}

/**
 * What the name editor sends: undefined when cancelled (no request), otherwise the field's text,
 * trimmed, even when it equals the agent's name (it becomes the user's own); empty is null.
 */
export function renameValue(save, value) {
  if (!save) return undefined;
  return String(value ?? '').trim() || null;
}

/** Display names for a tab's tooltip: at most `max`, then how many more. */
export function paneNamesText(infos, max = 8) {
  const names = infos.filter(Boolean).map(displayName);
  const shown = names.slice(0, max).join(', ');
  return names.length > max ? `${shown} and ${names.length - max} more` : shown;
}

/** Panes an agent opened that have exited or failed: what "close finished agent panes" closes. */
export function finishedAgentPanes(infos) {
  return infos.filter(info => info?.createdBy === 'agent' && ended(info));
}

/** Owner and watcher summary for a tab's live panes. */
export function summarize(infos) {
  const owners = new Set();
  const watchers = new Set();
  let human = false;
  for (const info of infos) {
    if (!info) continue;
    if (info.owner === 'agent') owners.add(ownerName(info));
    if (info.owner === 'human') human = true;
    for (const id of watchersOf(info)) watchers.add(id);
  }
  return { count: infos.filter(Boolean).length, owners: [...owners], watchers: [...watchers], human };
}
