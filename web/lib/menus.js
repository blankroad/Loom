// What each context menu offers: pure functions from a pane's record and the window's state to
// items (lib/menu.js draws them, app.js runs them). An item that cannot run now stays visible,
// disabled, with the reason.
//
// Share and Lock carry `on`, the state their text promises. The window sends that, never a toggle,
// so a change made while the menu was open cannot turn the command into its opposite. An item that
// copies carries the text as `copy`, and one that filters the log its `query`: both as they were
// when the menu opened.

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

const copyItem = (id, label, text, why = 'There is nothing to copy') => unless(text ? null : why, { id, label, copy: text });

/** Search the retained log for what is selected: one line, as the log is searched line by line. */
function filterItem(label, text, why = 'Select text first') {
  const one = text && !/[\r\n]/.test(text) && text.trim();
  return unless(one ? null : text ? 'Select text in one line' : why, { id: 'filterLog', label, query: text });
}

const clearItem = alternate => unless(alternate ? 'A full-screen program is drawing here' : null,
  { id: 'clear', label: 'Clear screen', note: 'Full log keeps the output (up to its limit)' });
const logItem = current => ({ id: 'log', label: 'Full log', on: true, ...hint(current, 'Ctrl+Shift+L') });
const saveItem = { id: 'save', label: 'Save log' };
const renameItem = { id: 'rename', label: 'Rename…' };

/**
 * Where a pane can go: [{ value, action, name, peer | tab }], the panes of its tab (`peers`:
 * { id, info }) to swap with, then the other `tabs` ({ key, label, tab? }), a new one included.
 * The header's ⇄ select and the menus both list these, in this order.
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
export function terminalMenu(info, { selection, mark, busy, current, alternate, moves }) {
  return groups(
    [
      { ...copyItem('copy', 'Copy selection', selection, 'Select text first'), hint: 'Ctrl+Shift+C' },
      pasteItem(info, { busy, mark }),
      { id: 'selectAll', label: 'Select all' },
      { id: 'latest', label: 'Scroll to latest' },
    ],
    [inputItem(info, { busy, current })],
    [moveItem(moves), logItem(current)],
    [clearItem(alternate)],
  );
}

/** A CAN or Ethernet capture's screen: it takes no input. */
export function captureMenu(info, { selection, current, alternate, moves }) {
  return groups(
    [
      { ...copyItem('copy', 'Copy selection', selection, 'Select text first'), hint: 'Ctrl+Shift+C' },
      { id: 'selectAll', label: 'Select all' },
      { id: 'latest', label: 'Scroll to latest' },
    ],
    [filterItem('Filter log by selection', selection)],
    [moveItem(moves), logItem(current)],
    [clearItem(alternate)],
  );
}

/**
 * A pane's full log, of any kind (lib/logview.js menuAbout). `line`: the line the menu is for, as
 * drawn, { text, timed }, or null. `text` is the selection as shown, `words` the same without the
 * times, `crosses` whether it goes on outside this log. What the bar above the log does is not repeated.
 */
export function logMenu({ line, text, words, crosses, moves }) {
  const why = crosses ? 'The selection goes beyond this log' : 'Select text first';
  return groups(
    line ? [copyItem('copyLine', 'Copy line', line.text, 'The line is empty'), copyItem('copyTimed', 'Copy line with time', line.timed)] : [],
    [copyItem('copy', 'Copy selection', text, why), filterItem('Filter by selection', words, why)],
    [moveItem(moves)],
  );
}

/**
 * A document pane (lib/docview.js menuAbout). `markdown`: the menu is for the page, with its
 * selected `text` and the `link` ({ href, … }) or `code` block it was opened on; `source`: the
 * path and file name as the strip shows them, where the menu offers those.
 */
export function docMenu(info, { markdown, text, crosses, link, code, source, current, moves }) {
  return groups(
    link ? [{ id: 'openLink', label: 'Open link', link }, copyItem('copyLink', 'Copy link address', link.href)] : [],
    code == null ? [] : [copyItem('copyCode', 'Copy code block', code, 'The code block is empty')],
    markdown ? [copyItem('copy', 'Copy selection', text, crosses ? 'The selection goes beyond this document' : 'Select text first'), { id: 'selectAll', label: 'Select all' }] : [],
    [...(source?.path ? [copyItem('copyPath', 'Copy path', source.path)] : []), ...(source?.file ? [copyItem('copyFile', 'Copy file name', source.file)] : [])],
    [moveItem(moves), logItem(current)],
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
export function endedMenu(info, { canReopen, moves }) {
  const note = takesInput(info.kind) ? 'Starts a new session and takes input in it' : 'Starts a new capture';
  return groups([saveItem, ...(info.kind !== 'doc' && canReopen ? [{ id: 'reopen', label: 'Reopen', note }] : [])], [moveItem(moves)], [closeItem(info)]);
}

/** A pane's row in the pane list or the finder. */
export function rowMenu(info, { busy, current, moves }) {
  return groups([{ id: 'go', label: 'Go to pane', hint: 'Enter' }, renameItem, moveItem(moves)], controlItems(info, { busy, current }), [closeItem(info)]);
}

/** A group's row in the pane list. `on`: collapsed. */
export const groupMenu = collapsed => [collapsed ? { id: 'expand', label: 'Expand group', on: false } : { id: 'collapse', label: 'Collapse group', on: true }];

/**
 * A workspace tab with `count` finished agent panes to close; `closing`: some more are being closed
 * now. `remove` says what deleting the tab does: { main } for the main tab, which stays, else
 * { panes, to }, how many panes go to the tab of which name. `place` ({ main, draft, first, last })
 * adds Rename tab and Move tab left and right: main keeps its name and stays first, a draft has no
 * name on the server yet, the first tab after main goes no further left and the last no further right.
 */
export function tabMenu(count, closing = false, remove = null, place = null) {
  const none = closing ? 'The finished agent panes in this tab are being closed' : 'No exited or failed agent panes in this tab';
  const fixed = place?.draft ? 'Open or move a pane here first' : null;
  const stays = place?.main ? 'The main tab stays first' : fixed;
  return groups(place ? [
    unless(place.main ? 'The main tab keeps its name' : fixed, { id: 'renameTab', label: 'Rename tab', hint: 'F2' }),
    unless(stays ?? (place.first ? 'Main stays first' : null), { id: 'moveTabLeft', label: 'Move tab left' }),
    unless(stays ?? (place.last ? 'It is the last tab' : null), { id: 'moveTabRight', label: 'Move tab right' }),
  ] : [], [unless(count ? null : none, {
    id: 'closeFinished', label: `Close finished agent panes (${count})`,
    title: count ? 'Exited or failed panes that agents opened in this tab. Running panes and your panes stay.' : none,
  })], remove ? [unless(remove.main ? 'The main tab stays' : null, {
    id: 'deleteTab', label: 'Delete tab',
    note: remove.panes ? `${remove.panes} pane${remove.panes === 1 ? '' : 's'} move${remove.panes === 1 ? 's' : ''} to ${remove.to}; nothing is closed` : 'It has no panes',
  })] : []);
}
