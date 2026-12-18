// Workspace tabs. Pure helpers: which tab a discovered pane belongs to, persisted tab state
// (with the legacy single-tree layout), and the per-tab owner/watch summary.
//
// A tab is {key, group, index, tree, focused}. The main tab has group null and holds the
// user's own shells, SSH and UART panes and anything without a group label. A group tab holds
// panes whose backend record carries that `group` label; when a group already has `capacity`
// live agent-created panes in each of its tabs, the next agent pane overflows into a further
// tab of the same group (index 2, 3, ...). Once placed, a pane stays in its tab: discovery
// never moves an existing pane.

import * as L from './layout.js';

export const MAIN = 'main';
export const DEFAULT_CAPACITY = 2;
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

/**
 * Injective tab key: the decimal index comes first and ends at the first colon, so no group
 * label can imitate another group's overflow tab ('lab' #2 vs a group named 'lab#2').
 */
export function tabKey(group, index = 1) {
  if (group == null) return MAIN;
  return `g:${index}:${group}`;
}

export function tabLabel(tab) {
  if (tab.group == null) return 'Main';
  return tab.index > 1 ? `${tab.group} · ${tab.index}` : tab.group;
}

/** Agent panes per group tab before overflowing: two by default, more on a large layout. */
export function capacityFor(width, height) {
  if (width >= 1700 && height >= 1000) return 4;
  if (width >= 1700) return 3;
  return DEFAULT_CAPACITY;
}

const ended = info => info?.status === 'exited' || info?.status === 'error';

/** An agent-created pane that is still interactive counts toward a group tab's capacity. */
export const agentInteractive = info => info?.createdBy === 'agent' && !ended(info);

/**
 * Pick the tab for a newly discovered pane. Returns {key, group, index, isNew}.
 * `infoOf(id)` gives the backend record of a pane already in a tab.
 */
export function chooseTab(tabs, info, { capacity = DEFAULT_CAPACITY, infoOf = () => null } = {}) {
  const group = normalizeGroup(info?.group);
  if (group == null) return { key: MAIN, group: null, index: 1, isNew: !tabs.some(t => t.key === MAIN) };
  const same = tabs.filter(t => t.group === group).sort((a, b) => a.index - b.index);
  if (agentInteractive(info)) {
    for (const tab of same) {
      const agents = L.ids(tab.tree).filter(id => agentInteractive(infoOf(id))).length;
      if (agents < capacity) return { key: tab.key, group, index: tab.index, isNew: false };
    }
    const index = same.length ? same[same.length - 1].index + 1 : 1;
    return { key: tabKey(group, index), group, index, isNew: true };
  }
  if (same.length) return { key: same[0].key, group, index: same[0].index, isNew: false };
  return { key: tabKey(group, 1), group, index: 1, isNew: true };
}

/** Where a new tab goes: after the last tab of its group, otherwise at the end. */
export function insertAt(tabs, group) {
  let at = tabs.length;
  tabs.forEach((tab, i) => { if (tab.group === group) at = i + 1; });
  return at;
}

/**
 * Read persisted tabs. `saved` is the v2 record {tabs:[...], active}; `legacy` is the v1
 * record {tree, focused}, used for the main tab when no v2 record exists. A pane ID appears in
 * at most one tab. The main tab always exists and comes first.
 */
export function parseTabs(saved, legacy) {
  const seen = new Set();
  const tabs = [];
  const keys = new Set();
  const focusOf = (value, tree) => (Number.isSafeInteger(value) && L.contains(tree, value) ? value : null);
  if (saved && Array.isArray(saved.tabs)) {
    for (const raw of saved.tabs) {
      if (!raw || typeof raw !== 'object') continue;
      const group = raw.group == null ? null : normalizeGroup(raw.group);
      if (raw.group != null && group == null) continue;
      const index = group == null ? 1 : Number.isSafeInteger(raw.index) && raw.index >= 1 ? raw.index : 1;
      const key = tabKey(group, index);
      if (keys.has(key)) continue;
      const tree = L.parse(raw.tree, seen);
      keys.add(key);
      tabs.push({ key, group, index, tree, focused: focusOf(raw.focused, tree) });
    }
  } else if (legacy && typeof legacy === 'object') {
    const tree = L.parse(legacy.tree, seen);
    tabs.push({ key: MAIN, group: null, index: 1, tree, focused: focusOf(legacy.focused, tree) });
  }
  if (!keys.has(MAIN) && !tabs.some(t => t.key === MAIN)) tabs.unshift({ key: MAIN, group: null, index: 1, tree: null, focused: null });
  const main = tabs.findIndex(t => t.key === MAIN);
  if (main > 0) tabs.unshift(...tabs.splice(main, 1));
  const active = typeof saved?.active === 'string' && tabs.some(t => t.key === saved.active) ? saved.active : MAIN;
  return { tabs, active };
}

/** Persisted form: empty group tabs are not kept. */
export function serializeTabs(tabs, active) {
  return {
    tabs: tabs.filter(t => t.key === MAIN || t.tree).map(t => ({ group: t.group, index: t.index, tree: t.tree, focused: t.focused })),
    active,
  };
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
