// Shared input, forced takes and the lock, as the window shows them. Pure helpers, so every rule
// is tested without a DOM; the pane header (lib/pane.js), the lists (lib/find.js, lib/sidebar.js)
// and the workspace (app.js) only draw and send what these decide.
//
// The server's pane view (src/ownership.mjs) has the lease (`owner`, `ownerAgent`, `generation`:
// G), sharing (`shared`, `sharedBy`, `shareEpoch`: E), the user's lock (`guarded`), `reclaimed`,
// `controlRevision` (+1 per change of any of these) and the latest `inputEvents`. While a pane is
// shared the user types under E and the lease is the one agent's slot. An older server sends none
// of the new fields: its panes have no switches and work as before.

import { takesInput } from './api.js';
import { epochStillValid, leaseEpoch } from './gesture.js';
import { ownerName } from './tabs.js';

// ---- who ----

// Agent IDs that read like a state in the lists and the header get "agent" in front there.
export const STATE_WORDS = new Set(['free', 'you', 'shared', 'locked']);
const agentText = id => (STATE_WORDS.has(id) ? 'agent ' + id : id);

/** The agent holding a pane's lease, as text, or null. */
export const holderText = info => (info?.owner === 'agent' ? agentText(ownerName(info)) : null);

/** Whether the server behind this pane view knows sharing and the lock. */
export const supportsShare = info => typeof info?.shared === 'boolean';

/** Input holder for a row or the finder: 'free', 'you', an agent, 'shared' or 'shared: AGENT', and 'locked'. */
export function inputText(info) {
  const holder = holderText(info);
  const text = info?.shared ? (holder ? 'shared: ' + holder : 'shared') : holder ?? ownerName(info) ?? 'free';
  return info?.guarded ? text + ' · locked' : text;
}

/** The sharing and lock parts of a tab's tooltip: which panes, and the agent typing in each. */
export function tabNotes(infos) {
  const listed = infos.filter(Boolean);
  const shared = listed.filter(info => info.shared).map(info => `#${info.id}` + (holderText(info) ? ` (${holderText(info)})` : ''));
  const locked = listed.filter(info => info.guarded).map(info => `#${info.id}`);
  return [shared.length ? 'shared input: ' + shared.join(', ') : null, locked.length ? 'locked: ' + locked.join(', ') : null].filter(Boolean);
}

// ---- markers ----

/**
 * What the user's input is sent under now: { run, generation }, where generation is the lease (G)
 * when the user holds input alone and the share epoch (E) while the pane is shared. Null when the
 * user cannot type. A gesture keeps the marker it began with.
 */
export function inputMark(info) {
  const generation = leaseEpoch(info);
  return generation === null ? null : { run: info.run, generation };
}

/** True while `mark` is still what the user's input is sent under, in the same pane run. */
export function markStillValid(mark, info) {
  return !!mark && mark.run === info?.run && epochStillValid(mark.generation, info);
}

// ---- records and actions ----

/**
 * Whether `next` is a snapshot from before `current`, such as a list asked before a control
 * request and answered after it. Both revisions only grow within a pane run.
 */
export function isOlder(current, next) {
  if (!current || !next || current.run !== next.run) return false;
  const behind = field => Number.isSafeInteger(current[field]) && Number.isSafeInteger(next[field]) && next[field] < current[field];
  return behind('controlRevision') || (current.controlRevision === next.controlRevision && behind('inputRevision'));
}

/** What the input button and Ctrl+Shift+X do: release what the user holds alone, else take it alone. */
export const inputAction = info => (info.owner === 'human' && !info.shared ? 'release' : 'take');

export const ended = info => info?.status === 'exited' || info?.status === 'error';

/**
 * Whether the input command is off, for the header's ⌨ button and the menus alike: on read-only and
 * ended panes, and while an input change or the release question of the pane waits (`busy`).
 */
export const inputButtonDisabled = (info, busy = false) => !takesInput(info.kind) || ended(info) || busy;
export const INPUT_BUSY = 'An input change is under way';

/** Whether an open release question still asks about the lease the user holds. */
export const questionHolds = (asked, now) => now.run === asked.run && now.owner === 'human' && !now.shared && now.generation === asked.generation;

const REFUSALS = {
  locked: 'the pane is locked',
  stale_control: 'its input changed in the meantime; look at the pane again',
  run_changed: 'the pane was restarted',
  not_running: 'the pane is not running',
  cannot_discard: 'the waiting input cannot be dropped',
};

/** Why a control request was refused. Draining keeps the server's text: it has the waiting bytes and says to retry. */
export function controlError(error) {
  return (Object.hasOwn(REFUSALS, error?.reason ?? '') ? REFUSALS[error.reason] : null) ?? error?.message ?? 'request failed';
}

// ---- header ----

const clock = at => {
  const time = new Date(at);
  return [time.getHours(), time.getMinutes()].map(part => String(part).padStart(2, '0')).join(':');
};
const eventsOf = info => (Array.isArray(info?.inputEvents) ? info.inputEvents.filter(event => Number.isSafeInteger(event?.seq)) : []);

const DID = {
  force: 'took input', share_on: 'turned sharing on', share_off: 'turned sharing off',
  guard_on: 'locked the pane', guard_off: 'unlocked the pane',
};

/** The latest input changes of a pane, oldest first: "checker turned sharing on at 14:02". */
export function historyLines(info, max = 2) {
  return eventsOf(info).filter(event => event.type === 'invalidated' || Object.hasOwn(DID, event.type)).slice(-max).map(event => {
    const what = event.type === 'invalidated' ? 'the connection changed and sharing ended'
      : `${event.by === 'human' ? 'you' : agentText(event.by)} ${DID[event.type]}`;
    return `${what} at ${clock(event.at)}`;
  });
}

function inputTitle(info, holder) {
  if (info.shared) {
    return `Input is shared${holder ? ` with ${holder}` : ''}: type without taking it. Input may mix on the same line. `
      + 'Click to take input alone and end sharing (Ctrl+Shift+X).';
  }
  if (info.owner === 'human') {
    return 'You have keyboard input. Click to release (Ctrl+Shift+X).'
      + (info.reclaimed ? ' You took it back: agents cannot force a take until you release or share it.' : '');
  }
  if (holder) return `${holder === 'agent' ? 'The agent' : holder.startsWith('agent ') ? 'A' + holder.slice(1) : 'Agent ' + holder} has keyboard input. Click to take over (Ctrl+Shift+X).`;
  return 'Nobody has input. Keys are not sent until you take it: click or press Ctrl+Shift+X.';
}

/**
 * The header's input controls for a pane that takes input: the input button's `label`, `title`
 * and accessible `name`; whether the user can type (`canType`); whether the Share and Lock
 * switches exist (`switches`) and each one's state. The input button and Share carry the latest
 * changes in their tooltip and name.
 */
export function headState(info) {
  const holder = holderText(info);
  const label = info.shared ? (holder ? `you + ${holder}` : 'you · shared') : holder ?? ownerName(info) ?? 'free';
  const history = historyLines(info);
  const titled = text => [text, ...history].join('\n');
  const named = text => [text, ...history].join('. ');
  const running = info.status === 'running';
  const waits = running ? '' : ' Available while the pane is running.';
  const shareTitle = info.shared
    ? 'Sharing is on: you and an agent can both type here, and input may mix on the same line. Click to turn it off; an agent holding input keeps it.'
    : 'Share input: you type without taking it while an agent types too. Input may mix on the same line.';
  return {
    label,
    canType: info.owner === 'human' || !!info.shared,
    state: info.shared ? 'shared' : info.owner ?? 'none',
    title: titled(inputTitle(info, holder)),
    name: named(`Pane ${info.id} input: ${label}`),
    switches: supportsShare(info) && takesInput(info.kind),
    share: { pressed: !!info.shared, disabled: !running, title: titled(shareTitle + waits), name: named(`Share input of pane ${info.id}`) },
    lock: {
      pressed: !!info.guarded,
      disabled: !running,
      mark: info.guarded ? '🔒' : '🔓',
      text: info.guarded ? 'Locked' : 'Lock',
      title: (info.guarded ? 'Agents cannot force a take or turn sharing on. Click to unlock.'
        : 'Lock: agents then cannot force a take or turn sharing on. Sharing and input already given stay.') + waits,
      name: `${info.guarded ? 'Locked' : 'Lock'}: pane ${info.id} against forced takes and sharing by agents`,
    },
  };
}

// ---- events and notices ----

const fromAgent = event => typeof event.by === 'string' && event.by !== 'human';
// What a notice's button does: the request it sends. Other events only show in the history.
const actionOf = event => (event.type === 'share_on' && fromAgent(event) ? 'share_off'
  : event.type === 'force' && fromAgent(event) ? 'take' : null);

/**
 * The notices for the input events new to this window. `infos` are the pane views it shows;
 * `seen` (pane ID → { run, seq }) is the last event it knew, and the returned `seen` replaces it
 * (panes that went away are forgotten). On the `baseline` listing, the first after a page load,
 * nothing notifies. An agent turning sharing on, an agent forcing a take, and sharing lost with
 * the connection notify; the user's own changes and an agent turning sharing off do not. The
 * server keeps a limited number of events: `skipped` marks the first notice after a gap in their
 * numbers, and a gap with nothing else to say is a notice of its own (type 'skipped').
 */
export function planEvents(infos, { seen, baseline }) {
  const next = new Map();
  const notices = [];
  for (const info of infos) {
    const events = eventsOf(info);
    const known = seen.get(info.id);
    const last = known?.run === info.run ? known.seq : 0;
    next.set(info.id, { run: info.run, seq: Math.max(last, events.at(-1)?.seq ?? 0) });
    if (baseline) continue;
    const fresh = events.filter(event => event.seq > last);
    if (!fresh.length) continue;
    const notice = event => ({
      id: info.id, run: info.run, seq: event.seq, type: event.type, by: event.by, controlRevision: event.controlRevision,
      dirty: !!event.dirty, cleared: !!event.cleared, dropped: event.dropped || 0, action: actionOf(event),
      ended: info.status === 'exited' || info.status === 'error', skipped: false,
    });
    const told = fresh.filter(event => actionOf(event) || event.type === 'invalidated').map(notice);
    if (fresh[0].seq > last + 1) {
      if (told.length) told[0].skipped = true;
      else told.push({ ...notice(fresh[0]), type: 'skipped', action: null });
    }
    notices.push(...told);
  }
  return { notices, seen: next };
}

export const noticeKey = notice => `${notice.id}:${notice.run}:${notice.seq}`;

/** The words of a notice. The line-clearing key is reported as sent: its effect is unknown. */
export function noticeText(notice) {
  const { id, type, dropped } = notice;
  if (type === 'skipped') return `Input changes on #${id}: earlier changes skipped`;
  const by = agentText(notice.by);
  let text;
  if (type === 'share_on') text = `${by} turned on shared input on #${id}`;
  else if (type === 'force') {
    text = `${by} took input on #${id}`
      + (notice.cleared ? ': a key to clear your unfinished line was sent — check the line'
        : notice.dirty ? ': your unfinished line may still be there — check the line' : '')
      + (dropped > 0 ? `. ${dropped} byte${dropped === 1 ? '' : 's'} of your input not yet sent ${dropped === 1 ? 'was' : 'were'} dropped` : '');
  } else text = `${notice.ended ? 'Session ended' : 'Connection reopened'}: shared input turned off on #${id}`;
  return text + (notice.skipped ? ' (earlier changes skipped)' : '');
}

/**
 * Whether a notice's button may still act (`current`: pane ID → view): only in the same run and
 * while controlRevision is the one the event left, so a later change by anyone ends it. Otherwise
 * `now` says how the pane stands; its header always has the current controls.
 */
export function noticeState(notice, current) {
  const info = current.get(notice.id);
  const ended = now => ({ active: false, now });
  if (!info) return ended('the pane was closed');
  if (info.run !== notice.run) return ended('the pane was restarted');
  if (info.status !== 'running') return ended(`the pane is ${info.status}`);
  if (info.controlRevision === notice.controlRevision) return { active: true, now: null };
  const holder = holderText(info);
  if (info.shared) return ended('now shared' + (holder ? ` with ${holder}` : ''));
  return ended(info.owner === 'human' ? 'you have input now' : holder ? `${holder} has input now` : 'input is free now');
}
