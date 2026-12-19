// What each context menu offers: pure functions from a pane's record and the window's state to
// items (lib/menu.js draws them, app.js runs them). An item that cannot run now stays visible,
// disabled, with the reason.
//
// Share and Lock carry `on`, the state their text promises. The window sends that, never a toggle,
// so a change made while the menu was open cannot turn the command into its opposite.

import { takesInput } from './api.js';
import { ended, headState, holderText, INPUT_BUSY, inputAction, inputButtonDisabled } from './share.js';
import { creatorName, displayName } from './tabs.js';

const LINE = { separator: true };

/** Groups of items with a separator between those that have any. */
const groups = (...parts) => parts.filter(part => part.length).flatMap((part, at) => (at ? [LINE, ...part] : part));
/** An item, disabled when there is a reason to be. */
const unless = (reason, item) => (reason ? { ...item, disabled: true, reason } : item);
const hint = (shown, keys) => (shown ? { hint: keys } : {});

// ---- parts ----

const lifeless = info => (ended(info) ? 'The session has ended' : null);

/** "Take input", "Release input", "Take input alone (ends sharing)" or "Take over from NAME": what the ⌨ button does now. */
function inputItem(info, { busy, current }) {
  const holder = holderText(info);
  const action = inputAction(info);
  const label = action === 'release' ? 'Release input' : info.shared ? 'Take input alone (ends sharing)'
    : holder ? `Take over from ${holder === 'agent' ? 'the agent' : holder}` : 'Take input';
  return unless(inputButtonDisabled(info, busy) ? lifeless(info) ?? INPUT_BUSY : null, {
    id: action, label, ...hint(current, 'Ctrl+Shift+X'), ...(info.shared && holder ? { note: `Shared with ${holder} now` } : {}),
  });
}

/** The input command, then Share and Lock where the server knows them; nothing on a read-only pane. */
function controlItems(info, state) {
  if (!takesInput(info.kind)) return [];
  const { switches, share, lock } = headState(info);
  const why = lifeless(info) ?? (share.disabled ? 'Available while the pane is running' : state.busy ? INPUT_BUSY : null);
  return [inputItem(info, state), ...(switches ? [
    unless(why, { id: 'share', label: 'Share input', checked: share.pressed, on: !share.pressed }),
    unless(why, { id: 'lock', label: 'Lock against agents', checked: lock.pressed, on: !lock.pressed }),
  ] : [])];
}

function pasteItem(info, { busy, mark }) {
  const holder = info.shared ? null : holderText(info);
  const why = lifeless(info) ?? (info.status !== 'running' ? 'The pane is not running yet' : busy ? INPUT_BUSY
    : mark ? null : holder ? `${holder === 'agent' ? 'The agent' : holder} has input` : 'Take input first');
  return unless(why, { id: 'paste', label: 'Paste', hint: 'Ctrl+Shift+V' });
}

function closeItem(info) {
  const creator = creatorName(info);
  return { id: 'close', label: `Close pane #${info.id}`, danger: true, ...(creator ? { note: creator === 'agent' ? 'Opened by the agent' : `Opened by agent ${creator}` } : {}) };
}

const saveItem = { id: 'save', label: 'Save log' };
const renameItem = { id: 'rename', label: 'Rename…' };

/**
 * Where a pane can go: [{ value, action, name, peer | tab }], the panes of its tab (`peers`:
 * { id, info }) to swap with, then the other `tabs` ({ key, label, tab? }). The header's ⇄ select
 * and the menus both list these, in this order.
 */
export function moveChoices(id, peers, tabs = []) {
  return [
    ...peers.filter(peer => peer.id !== id).map(peer => ({ value: String(peer.id), action: 'swap', name: `#${peer.id} ${displayName(peer.info)}`, peer })),
    ...tabs.map(entry => ({ value: 'tab:' + entry.key, action: 'tab', name: entry.label, tab: entry.tab })),
  ];
}

function moveItem(choices) {
  const item = { id: 'move', label: 'Swap or move' };
  if (!choices.length) return unless('No other pane or tab', { ...item, submenu: [] });
  const items = choices.map(choice => (choice.action === 'swap'
    ? { id: 'swap:' + choice.value, label: `Swap with ${choice.name}`, choice } : { id: choice.value, label: `Move to ${choice.name}`, choice }));
  return { ...item, submenu: groups(items.filter(each => each.choice.action === 'swap'), items.filter(each => each.choice.action === 'tab')) };
}

// ---- menus ----
//
// Their state: `busy`, a control request or release question of this pane is open; `current`, the
// pane the workspace shortcuts act on now; `moves`, its moveChoices.

/**
 * A shell, SSH or UART screen. `selection` is its text now, `mark` what typing is sent under
 * (lib/share.js inputMark) and `alternate` whether a full-screen program is on.
 */
export function terminalMenu(info, { selection, mark, busy, current, alternate }) {
  return groups(
    [
      unless(selection ? null : 'Select text first', { id: 'copy', label: 'Copy selection', hint: 'Ctrl+Shift+C' }),
      pasteItem(info, { busy, mark }),
      { id: 'selectAll', label: 'Select all' },
      { id: 'latest', label: 'Scroll to latest' },
    ],
    [inputItem(info, { busy, current })],
    [{ id: 'log', label: 'Full log', on: true, ...hint(current, 'Ctrl+Shift+L') }],
    [unless(alternate ? 'A full-screen program is drawing here' : null, { id: 'clear', label: 'Clear screen', note: 'Full log keeps the output (up to its limit)' })],
  );
}

/** A pane's header, of any kind. `logShown`: its full log is open. */
export function headMenu(info, { busy, current, logShown, moves }) {
  return groups(
    [renameItem, moveItem(moves), { id: 'log', label: 'Full log', checked: !!logShown, on: !logShown, ...hint(current, 'Ctrl+Shift+L') }, saveItem],
    controlItems(info, { busy, current }),
    [closeItem(info)],
  );
}

/** The strip of a pane that exited or failed. */
export function endedMenu(info, { canReopen }) {
  const note = takesInput(info.kind) ? 'Starts a new session and takes input in it' : 'Starts a new capture';
  return groups([saveItem, ...(info.kind !== 'doc' && canReopen ? [{ id: 'reopen', label: 'Reopen', note }] : [])], [closeItem(info)]);
}

/** A pane's row in the pane list. */
export function rowMenu(info, { busy, current, moves }) {
  return groups([{ id: 'go', label: 'Go to pane', hint: 'Enter' }, renameItem, moveItem(moves)], controlItems(info, { busy, current }), [closeItem(info)]);
}

/** A group's row in the pane list. `on`: collapsed. */
export const groupMenu = collapsed => [collapsed ? { id: 'expand', label: 'Expand group', on: false } : { id: 'collapse', label: 'Collapse group', on: true }];

/** A workspace tab with `count` finished agent panes to close; `closing`: some more are being closed now. */
export function tabMenu(count, closing = false) {
  const none = closing ? 'The finished agent panes in this tab are being closed' : 'No exited or failed agent panes in this tab';
  return [unless(count ? null : none, {
    id: 'closeFinished', label: `Close finished agent panes (${count})`,
    title: count ? 'Exited or failed panes that agents opened in this tab. Running panes and your panes stay.' : none,
  })];
}
