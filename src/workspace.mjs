// Pane registry: independent sessions, stable monotonically assigned IDs, input
// ownership per pane and each agent's observation set. No HTTP here.
//
// A principal is 'human' or an agent ID. Views have the role fields (owner, createdBy: 'human' |
// 'agent'; watched: any agent watches), the agent IDs (ownerAgent, createdByAgent,
// watchingAgents) and the optional group label set when the pane is opened.
//
// An agent opens a pane with a purpose (`name` in the request) and a group; the user needs
// neither. (creator, group, purpose) is the pane's key: opening the same key again with the same
// connection spec returns the same pane, which is never restarted or resized. The purpose is
// fixed; `name` is the display name the agent or the user can change, and a name the user set
// locks it against agents. Views add purpose, name, nameBy, and reveal (the latest show request)
// and size (the latest size request) once one was made.
//
// Input control (src/ownership.mjs has the rules): take and release, and force, share and guard.
// Views add shared, sharedBy, sharedAt, shareEpoch, controlRevision, guarded, reclaimed and
// inputEvents on every pane; on read-only panes they keep their initial values.
//
// Placement (src/tabs.mjs): which tab a pane is in, the same for every window and agent. The user
// and any agent move any pane and make or delete any tab; that never touches a pane's session,
// group, input or watches. Every such request names the server `instance` it was decided on. A move
// applies whatever else changed as long as its target is there; deleting a tab also names where its
// panes go and which they are, and is refused if that is no longer so.

import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

import { DEFAULT_MAX_AGENT_PANES, DEFAULT_MAX_PANES, PURPOSE, PURPOSE_RULE } from './config.mjs';
import { ByteBuffer, OutputBuffer } from './output.mjs';
import { Ownership, permit } from './ownership.mjs';
import { MAIN, MAX_EMPTY_TABS, Tabs } from './tabs.mjs';
import { SIGNAL_STATES, SIGNAL_TEXT_MAX, signalText } from './signal.mjs';
import { openPty, shellSpec, sshArguments, sshSpec } from './transports/pty.mjs';
import { checkSerialDevice, openUart, validateUart } from './transports/uart.mjs';
import { openCan, validateCan } from './transports/can.mjs';
import { openEth, validateEth } from './transports/eth.mjs';
import { checkDocFile, docPathProblem, docRealPath, openDoc } from './transports/doc.mjs';
import { imageError, readDocImage } from './transports/doc-image.mjs';

export const KINDS = ['shell', 'ssh', 'uart', 'can', 'eth', 'doc'];
// Capture panes display traffic and never take input.
export const CAPTURE_KINDS = ['can', 'eth'];
// Panes nobody types in: the capture panes and document panes (src/transports/doc.mjs).
export const READ_ONLY_KINDS = [...CAPTURE_KINDS, 'doc'];
function refuseCaptureInput(pane) {
  if (pane.kind === 'doc') throw httpError(403, 'A document pane is read-only');
  if (CAPTURE_KINDS.includes(pane.kind)) throw httpError(403, pane.kind.toUpperCase() + ' capture is read-only');
}
export { DEFAULT_MAX_AGENT_PANES, DEFAULT_MAX_PANES };
export const GROUP_MAX = 64;
export const SHOW_INTERVAL_MS = 2000;
// Signals (loom signal): how many the server keeps for the windows, and one agent's limit.
export const SIGNALS_KEPT = 50;
export const SIGNAL_BURST = 5;
export const SIGNAL_BURST_MS = 10_000;
// One size request (a pane's share or a tab's even split, together) per agent in this time.
export const SIZE_INTERVAL_MS = 1000;
// A pane's share of its tab's width or height, in whole percent.
export const SHARE_MIN = 10;
export const SHARE_MAX = 90;

/**
 * The key a forced take sends, meant to clear what the user was typing: Escape in a local shell of a
 * Windows server (PowerShell), Ctrl-U in every other shell, SSH and UART pane. A full-screen
 * program may read either key as something else.
 */
export function clearLineKey(kind, platform = process.platform) {
  return kind === 'shell' && platform === 'win32' ? '\x1b' : '\x15';
}

const TIDY_APPLY_MAX = 1024;
export const NAME_MAX = 64;
const FIX = 'loom open shell --name build --group <task>';

function refused(status, message, reason) {
  return Object.assign(httpError(status, message), { reason });
}

// A display name the user gives: no control, format or line/paragraph separator characters in
// what was sent, then NFC, inner whitespace collapsed, trimmed, at most 64 code points. Empty
// means no name.
export function normalizeHumanName(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw refused(400, 'name must be a string or null', 'invalid_name');
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) throw refused(400, 'name must not contain control characters or line breaks', 'invalid_name');
  const text = value.normalize('NFC').replace(/\s+/gu, ' ').trim();
  if ([...text].length > NAME_MAX) throw refused(400, 'name must be at most ' + NAME_MAX + ' characters', 'invalid_name');
  return text || null;
}

function agentName(value) {
  if (typeof value !== 'string' || !PURPOSE.test(value)) throw refused(400, 'name must be ' + PURPOSE_RULE, 'invalid_name');
  return value;
}

/**
 * How a UART target is compared for reuse. On Windows a COM port (COM3, com3, \\.\COM3) is
 * compared by its number; every other target, and every target elsewhere, exactly as given.
 */
export function uartTargetKey(target, platform = process.platform) {
  if (platform === 'win32') {
    const match = /^(?:\\\\\.\\)?COM([0-9]{1,3})$/i.exec(target);
    if (match) return 'COM' + match[1];
  }
  return target;
}

const ended = pane => pane.status === 'exited' || pane.status === 'error';
const quoted = text => JSON.stringify(text);

const roleOf = principal => principal === 'human' ? 'human' : 'agent';

// Group labels: Unicode NFC, surrounding whitespace trimmed, inner whitespace runs
// collapsed to one space, case kept. Empty means no group. No control characters.
export function normalizeGroup(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw httpError(400, 'group must be a string');
  const text = value.normalize('NFC').replace(/\s+/gu, ' ').trim();
  if (!text) return null;
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text)) throw httpError(400, 'group must not contain control characters');
  if ([...text].length > GROUP_MAX) throw httpError(400, 'group must be at most ' + GROUP_MAX + ' characters');
  return text;
}

// A tab's name follows the group label rules and is never empty.
function tabName(value) {
  let name = null;
  try { name = normalizeGroup(value); } catch (error) { throw refused(400, error.message.replace('group', 'A tab name'), 'invalid_name'); }
  if (name === null) throw refused(400, 'Give the tab a name', 'invalid_name');
  return name;
}

// A request object with only these fields, or 400.
function only(value, fields, what) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw httpError(400, what + ' must be an object');
  for (const field of Object.keys(value)) {
    if (!fields.includes(field)) throw httpError(400, what + ' takes only ' + fields.join(', '));
  }
}

export function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function size(value, fallback, name) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value < 2 || value > 1000) throw httpError(400, name + ' must be an integer from 2 to 1000');
  return value;
}

// Size requests come from agents only; the user drags a divider.
function refuseHumanSize(principal) {
  if (principal === 'human') throw httpError(403, 'Size requests come from agents; the user drags a divider in the window');
}

function notice(text) {
  return '\r\n\x1b[2m[loom] ' + text + '\x1b[0m\r\n';
}

// The pane ended, failed or closed: no wait on it can still be answered by output.
function wakeReaders(pane) {
  pane.output.wakeAll();
  pane.bytes?.wakeAll();
}

export class Workspace {
  #panes = new Map();
  #nextId = 1;
  #watching = new Map(); // agent ID -> Set of pane IDs
  #keys = new Map(); // organized key -> pane
  #shown = new Map(); // agent ID -> time of its last show request
  #closing = new Map(); // pane ID -> its close, while its transport has not finished
  #revealSeq = 0; // show requests and signals together, so a window tells them in order
  #signals = []; // the last SIGNALS_KEPT, oldest first
  #signaled = new Map(); // agent ID -> times of its signals in the last SIGNAL_BURST_MS
  #sized = new Map(); // agent ID -> time of its last size request, pane or tab
  #sizeSeq = 0;
  #tabs = new Tabs();
  // Pane IDs are never reused within one server, so this instance prefix plus the ID names one
  // pane run: a restarted server that hands out the same number gets a different run.
  #instance = randomBytes(8).toString('hex');

  constructor({
    retain, maxPanes = DEFAULT_MAX_PANES, maxAgentPanes, transports = {}, captureDir = null,
    now = Date.now, platform = process.platform, docRoot = null,
  } = {}) {
    this.retain = retain;
    this.captureDir = captureDir;
    // LOOM_DOC_ROOT as a real folder path (src/transports/doc.mjs resolveDocRoot), or null: any folder.
    this.docRoot = docRoot;
    this.maxPanes = maxPanes ?? DEFAULT_MAX_PANES;
    this.maxAgentPanes = Math.min(maxAgentPanes ?? DEFAULT_MAX_AGENT_PANES, this.maxPanes);
    this.onSignal = null; // the desktop app hears of each signal here (desktop/main.mjs)
    this.now = now;
    this.platform = platform;
    this.transports = {
      pty: transports.pty ?? openPty,
      ptyOptions: transports.ptyOptions ?? {},
      shellSpec: transports.shellSpec ?? shellSpec,
      sshSpec: transports.sshSpec ?? sshSpec,
      uart: transports.uart ?? openUart,
      uartOptions: transports.uartOptions ?? {},
      checkUartDevice: transports.checkUartDevice ?? checkSerialDevice,
      can: transports.can ?? openCan,
      eth: transports.eth ?? openEth,
      doc: transports.doc ?? openDoc,
      // { fs, timers, now } for the document watcher, imageFs for its images (tests); the defaults are real.
      docOptions: transports.docOptions ?? {},
    };
  }

  list() {
    return [...this.#panes.values()].map(pane => this.view(pane));
  }

  /** { instance, revision, tabs, lastChange }: the tabs as of this moment (src/tabs.mjs). */
  layout() {
    return { instance: this.#instance, ...this.#tabs.snapshot() };
  }

  // The server a placement request was decided on: 400 without one, 409 for another run of Loom.
  #sameInstance(instance) {
    if (typeof instance !== 'string' || !instance) throw httpError(400, 'instance must name the server instance (layout.instance from GET /api/panes)');
    if (instance !== this.#instance) throw refused(409, 'Loom was restarted since this was decided; list the panes again', 'instance_changed');
  }

  #tab(id) {
    if (typeof id !== 'string' || !id) throw httpError(400, 'tab must be a tab ID');
    const tab = this.#tabs.get(id);
    if (!tab) throw refused(404, 'No tab ' + quoted(id) + '; list the tabs again', 'tab_gone');
    return tab;
  }

  /** A new empty tab ({ instance, name }). Returns its record. */
  createTab(principal, request) {
    only(request, ['instance', 'name'], 'A new tab');
    const label = tabName(request.name);
    this.#sameInstance(request.instance);
    if (this.#tabs.empty >= MAX_EMPTY_TABS) {
      throw refused(429, 'At most ' + MAX_EMPTY_TABS + ' empty tabs can wait; use or delete one first', 'tab_limit');
    }
    const id = this.#tabs.create(label, principal);
    return this.layout().tabs.find(tab => tab.id === id);
  }

  /**
   * Rename a tab ({ instance, name }); main keeps its name. A group tab keeps its group and index.
   * The same name again changes nothing. Returns its record.
   */
  renameTab(id, principal, request) {
    only(request, ['instance', 'name'], 'A rename');
    const label = tabName(request.name);
    this.#sameInstance(request.instance);
    if (id === MAIN) throw refused(409, 'The main tab keeps its name', 'main_tab');
    this.#tabs.rename(this.#tab(id).id, label, principal);
    return this.layout().tabs.find(tab => tab.id === id);
  }

  /**
   * Put a tab before another ({ instance, before: ID }) or last (before: null). Main stays first
   * and nothing goes before it. A tab already there changes nothing. Returns its record.
   */
  orderTab(id, principal, request) {
    only(request, ['instance', 'before'], 'An order');
    const { before } = request;
    if (before !== null && (typeof before !== 'string' || !before)) throw httpError(400, 'before must be a tab ID, or null for the end');
    this.#sameInstance(request.instance);
    if (id === MAIN || before === MAIN) throw refused(409, 'The main tab stays first', 'main_tab');
    this.#tab(id);
    if (before !== null) this.#tab(before);
    this.#tabs.order(id, before, principal);
    return this.layout().tabs.find(tab => tab.id === id);
  }

  /**
   * Move a pane to another tab: { instance, run } and one of `tab` (its ID), `newTab` ({ name? };
   * without a name it is called Tab N) or, from a window only, `draftGroup` (the first tab of that
   * group, made if there is none). To the tab it is in changes nothing.
   */
  move(id, principal, request) {
    only(request, ['instance', 'run', 'tab', 'newTab', 'draftGroup'], 'A move');
    const targets = ['tab', 'newTab', 'draftGroup'].filter(field => request[field] !== undefined);
    if (targets.length !== 1) throw httpError(400, 'A move takes exactly one of tab, newTab and draftGroup');
    const [kind] = targets;
    const to = {};
    if (kind === 'newTab') {
      only(request.newTab, ['name'], 'newTab');
      to.label = request.newTab.name === undefined ? null : tabName(request.newTab.name);
    } else if (kind === 'draftGroup') {
      if (principal !== 'human') throw httpError(400, 'Only a window moves a pane to a drafted group tab');
      to.group = normalizeGroup(request.draftGroup);
      if (to.group === null) throw httpError(400, 'draftGroup must not be empty');
    }
    this.#sameInstance(request.instance);
    const pane = this.#current(id, request.run);
    if (kind === 'tab') to.tab = this.#tab(request.tab).id;
    this.#tabs.move(pane.id, principal, to);
    return pane;
  }

  /**
   * Delete a tab. Its panes, ended ones too, go to the end of the tab on its left and stay as they
   * are. `to` and `panes` (IDs) are what the caller was shown: 409 stale_layout if either is no
   * longer right. Returns { removed, to, moved }.
   */
  removeTab(id, principal, { instance, to, panes }) {
    this.#sameInstance(instance);
    if (id === MAIN) throw refused(409, 'The main tab cannot be deleted', 'main_tab');
    const tab = this.#tab(id);
    if (typeof to !== 'string' || !to || !Array.isArray(panes) || !panes.every(Number.isSafeInteger)) {
      throw httpError(400, 'to must be the tab the panes go to, panes their IDs');
    }
    const left = this.#tabs.leftOf(id).id;
    const shown = new Set(panes);
    if (to !== left || shown.size !== tab.panes.length || !tab.panes.every(pane => shown.has(pane))) {
      throw refused(409, 'Tab ' + id + ' changed since this was decided (it now holds ' + (tab.panes.map(pane => '#' + pane).join(', ') || 'no panes')
        + ', which would go to ' + left + '); nothing was changed', 'stale_layout');
    }
    return { removed: id, ...this.#tabs.remove(id, principal) };
  }

  watchers(id) {
    return [...this.#watching].filter(([, ids]) => ids.has(id)).map(([agent]) => agent).sort();
  }

  watchedBy(agent) {
    return [...(this.#watching.get(agent) ?? [])].sort((a, b) => a - b);
  }

  view(pane) {
    const watchingAgents = this.watchers(pane.id);
    return {
      id: pane.id, run: pane.run, kind: pane.kind, title: pane.title, group: pane.group, tab: this.#tabs.tabOf(pane.id)?.id ?? null,
      owner: pane.ownership.owner, ownerAgent: pane.ownership.ownerAgent,
      generation: pane.ownership.generation, dirty: pane.ownership.dirty, inputRevision: pane.ownership.inputRevision,
      ...pane.ownership.view(),
      createdBy: roleOf(pane.createdBy), createdByAgent: pane.createdBy === 'human' ? null : pane.createdBy,
      watched: watchingAgents.length > 0, watchingAgents, status: pane.status, exitCode: pane.exitCode,
      purpose: pane.purpose, name: pane.name, nameBy: pane.nameBy,
      ...(pane.reveal ? { reveal: { ...pane.reveal } } : {}),
      ...(pane.size ? { size: { ...pane.size } } : {}),
      ...(CAPTURE_KINDS.includes(pane.kind) ? { target: pane.target } : {}),
      ...(pane.filter ? { filter: pane.filter } : {}),
      ...(pane.eth ? {
        ...(pane.eth.display ? { display: pane.eth.display } : {}),
        ...(pane.eth.decodeAs.length ? { decodeAs: pane.eth.decodeAs } : {}),
        ...(pane.eth.capture ? { capture: pane.eth.capture } : {}),
      } : {}),
      // The document's real path, name, format and state; never its text (GET /api/panes/ID/doc).
      ...(pane.kind === 'doc' ? { doc: pane.session?.view?.() ?? null } : {}),
    };
  }

  /**
   * The current document of pane `id` in run `run`: { run, version, format, state, stale, readAt,
   * text }. 404 for a pane that is not a document, 409 for another run.
   */
  docSnapshot(id, run) {
    const pane = this.get(id);
    if (pane.kind !== 'doc' || !pane.session) throw httpError(404, 'Pane ' + id + ' is not a document pane');
    this.#current(id, run);
    return { run: pane.run, ...pane.session.snapshot() };
  }

  /**
   * An image beside the Markdown document of pane `id`, as the window shows version `version` of
   * run `run` (src/transports/doc-image.mjs readDocImage). The document must be `ok` at that
   * version before and after the read: 409 img_changed otherwise, 404 for any other pane.
   */
  async docImage(id, { run, version, path }, { ifNoneMatch = null, signal = null } = {}) {
    const current = () => {
      const pane = this.get(id);
      const shown = pane.kind === 'doc' ? pane.session?.snapshot() : null;
      if (shown?.format !== 'markdown') throw httpError(404, 'Pane ' + id + ' is not a Markdown document pane');
      this.#current(id, run);
      if (shown.state !== 'ok' || shown.version !== version) throw imageError('img_changed');
      return pane;
    };
    const { path: doc } = current().session.view();
    const { imageFs } = this.transports.docOptions;
    const image = await readDocImage({ doc, path, root: this.docRoot, platform: this.platform, ifNoneMatch, signal, ...(imageFs ? { fs: imageFs } : {}) });
    current();
    return image;
  }

  get(id) {
    const pane = this.#panes.get(id);
    if (!pane) throw httpError(404, 'No pane ' + id);
    return pane;
  }

  /** Open a pane; see acquire. Returns the pane, new or reused. */
  open(request, createdBy) {
    return this.acquire(request, createdBy).pane;
  }

  /**
   * Open a pane for `createdBy`, or return the agent pane its key already names:
   * { pane, reused }. Order: the request is checked without touching devices, the key is
   * looked up (a reuse changes nothing), then the limits apply, and only a new pane checks
   * its device and starts its transport. All of it is synchronous, so two requests for one
   * key cannot both create a pane.
   *
   * `placement` ({ instance, tab }), from a window only, names the tab to open in; without it the
   * group decides. If that tab is gone nothing is opened.
   */
  acquire({ kind, target, baudRate, cols, rows, group, filter, display, decodeAs, name, placement } = {}, createdBy) {
    if (!KINDS.includes(kind)) throw httpError(400, 'kind must be shell, ssh, uart, can, eth or doc');
    group = normalizeGroup(group);
    const agent = createdBy !== 'human';
    if (placement !== undefined) {
      if (agent) throw httpError(400, 'An agent\'s pane opens in the tab of its group; move it afterwards (loom move)');
      only(placement, ['instance', 'tab'], 'placement');
      this.#sameInstance(placement.instance);
      this.#tab(placement.tab);
    }
    const named = name !== undefined && name !== null;
    let purpose = null;
    let displayName = null;
    if (agent) {
      // An empty or blank purpose is a missing one: the same reason and fix as no name at all.
      if (!named || (typeof name === 'string' && !name.trim())) {
        throw refused(400, 'Give the pane a purpose and a group, for example: ' + FIX, 'purpose_required');
      }
      purpose = agentName(name);
      if (group === null) throw refused(400, 'Give the pane a non-empty group, for example: ' + FIX + ' (or set LOOM_PANE_GROUP)', 'group_required');
      displayName = purpose;
    } else if (named) {
      displayName = normalizeHumanName(name); // the user's display name; it is not a key
    }
    cols = size(cols, 80, 'cols');
    rows = size(rows, 24, 'rows');
    let title;
    if (kind !== 'eth') {
      const given = value => value !== undefined && value !== null && value !== '' && !(Array.isArray(value) && !value.length);
      if (given(filter)) throw httpError(400, 'Only an eth pane takes a capture filter');
      if (given(display) || given(decodeAs)) throw httpError(400, 'Only an eth pane takes a display filter or Decode As rules');
      filter = null;
    }
    let eth = null;
    if (kind === 'shell') {
      if (target !== undefined && target !== null && target !== '') throw httpError(400, 'A shell pane takes no target');
      target = null; // empty, null and omitted are the same shell
      title = 'shell';
    } else if (kind === 'ssh') {
      sshArguments(target);
      title = target;
    } else if (kind === 'uart') {
      ({ target, baudRate } = validateUart({ target, baudRate }, { checkDevice: false }));
      title = target + ' @ ' + baudRate;
    } else if (kind === 'can') {
      target = validateCan(target);
      title = target === 'sim' ? 'Simulation' : target;
    } else if (kind === 'doc') {
      // Only the text here; the file is checked (checkDocFile) for a new pane or a reuse by another path.
      const problem = docPathProblem(target, this.platform);
      if (problem) throw refused(400, problem.message, problem.reason);
    } else {
      const spec = validateEth({ target, filter, display, decodeAs });
      ({ target, filter } = spec);
      eth = { display: spec.display, decodeAs: spec.decodeAs, capture: spec.file };
      const source = target === 'sim' ? 'Ethernet simulation' : spec.file ? spec.file.split(/[\\/]/).pop() : target;
      title = [source, filter, spec.display && 'Y: ' + spec.display].filter(Boolean).join(' · ');
    }
    // What makes two opens the same connection: never the size or the recording path. A document
    // is its real path, known once the file is checked.
    const specOf = value => JSON.stringify([kind, kind === 'uart' ? uartTargetKey(value, this.platform) : value ?? null,
      kind === 'uart' ? baudRate : null, filter ?? null, eth?.display ?? null, eth?.decodeAs ?? []]);
    let doc = null; // the checked document: { real, fileName, format, size }
    const syncFs = this.transports.docOptions.syncFs ? { fs: this.transports.docOptions.syncFs } : {};
    const checkDoc = () => {
      doc ??= checkDocFile(target, { root: this.docRoot, platform: this.platform, ...syncFs });
      return doc;
    };
    let spec = kind === 'doc' ? null : specOf(target);
    const key = purpose === null ? null : JSON.stringify([createdBy, group, purpose]);
    const existing = key === null ? null : this.#keys.get(key);
    if (existing && kind === 'doc') {
      // The real path the pane holds needs no file access. Any other path (a link, a relative or
      // another spelling) is resolved now: it is the same document only if it leads to that real
      // file today, so a link moved to another file is another connection. Only the real path is
      // compared: the pane's file may have changed since (grown past the open limit, say), which
      // the pane shows as its state; the full open check is for a new pane.
      if (existing.kind !== 'doc') spec = specOf(target);
      else if (existing.target === target) spec = existing.spec;
      else if (!ended(existing)) spec = specOf(docRealPath(target, { platform: this.platform, ...syncFs }));
      else spec = specOf(target);
    }
    // Messages name the group as data, never inside a command to paste: a shell would expand a
    // `$` or backquote in it. The agent repeats the --group it gave.
    if (existing) {
      if (ended(existing)) {
        // An exited or failed pane keeps its purpose whatever connection is asked for now.
        throw refused(409, 'Pane ' + existing.id + ' still holds purpose ' + purpose + ' in group ' + quoted(group) + ' but has '
          + (existing.status === 'error' ? 'failed' : 'exited')
          + (existing.spec !== spec ? ' (it was ' + existing.kind + ' ' + quoted(existing.title) + ', another connection)' : '')
          + '. Read its output first (loom read ' + existing.id + '), then free it: loom tidy with the same --group as this open '
          + 'shows it, adding --apply ' + existing.id + ':' + existing.run + ' to that command closes it, or loom close ' + existing.id
          + '. Or open with another --name', 'name_in_use');
      }
      if (existing.spec !== spec) {
        throw refused(409, 'This agent already opened pane ' + existing.id + ' (purpose ' + purpose + ' in group ' + quoted(group)
          + ') as ' + existing.kind + ' ' + quoted(existing.title) + ' with another connection; use another --name for this one, or '
          + 'close pane ' + existing.id + ' first (loom close ' + existing.id + ')', 'spec_mismatch');
      }
      return { pane: existing, reused: true };
    }
    if (this.#panes.size >= this.maxPanes) {
      throw refused(429, 'At most ' + this.maxPanes + ' panes can be open; close one first'
        + (agent ? ' (review yours with loom list --mine; loom tidy with a task\'s --group previews what you can close, then add '
          + '--apply ID:RUN to close them; or loom close ID)' : ''), 'pane_limit');
    }
    if (agent) {
      let count = 0;
      for (const pane of this.#panes.values()) if (pane.createdBy === createdBy) count += 1;
      if (count >= this.maxAgentPanes) {
        throw refused(429, 'Agent ' + createdBy + ' already has ' + count + ' panes, the most one agent may keep (exited ones count). '
          + 'Reuse one with the same --name and --group, or review yours with loom list --mine and free them with '
          + 'loom tidy and the same --group (a preview; then add --apply ID:RUN) or loom close ID', 'agent_limit');
      }
    }
    if (kind === 'uart' && (this.transports.uartOptions.checkDevice ?? true)) this.transports.checkUartDevice(target);
    if (kind === 'doc') {
      // A file that fails the check opens no pane (400 with a doc_* reason).
      const { real, fileName } = checkDoc();
      target = real;
      title = fileName;
      spec = specOf(real);
    }
    const pane = {
      id: this.#nextId, run: this.#instance + '-' + this.#nextId++, kind, target, filter, eth, title, group, createdBy, status: 'starting', exitCode: null,
      output: new OutputBuffer(this.retain), bytes: kind === 'uart' ? new ByteBuffer(this.retain) : null,
      ownership: new Ownership({ now: () => this.now() }), session: null, cols, rows,
      purpose, name: displayName, nameBy: displayName === null ? null : createdBy, reveal: null, size: null, spec, key,
    };
    this.#panes.set(pane.id, pane);
    if (key !== null) this.#keys.set(key, pane);
    this.#tabs.join(pane.id, createdBy, {
      to: placement?.tab, group, agent,
      isLive: id => { const other = this.#panes.get(id); return other.createdBy !== 'human' && !ended(other); },
    });
    const live = () => this.#panes.get(pane.id) === pane;
    const events = {
      onData: text => { if (live()) pane.output.append(text); },
      // UART only: the bytes as received (no notices), and where a reconnect replaced the port.
      onBytes: bytes => { if (live()) pane.bytes.append(bytes); },
      onReopen: () => { if (live()) pane.bytes.gap(); },
      onNotice: text => { if (live()) pane.output.append(notice(text)); },
      onStatus: status => {
        if (!live() || pane.status === 'exited') return;
        pane.status = status;
        if (status === 'error') wakeReaders(pane);
      },
      onInvalidate: () => {
        if (!live()) return;
        pane.ownership.invalidate();
        pane.session?.invalidate?.();
      },
      current: marker => live() && pane.ownership.accepts(marker),
      onExit: code => {
        if (!live()) return;
        pane.status = 'exited';
        pane.exitCode = code ?? null;
        pane.ownership.invalidate();
        wakeReaders(pane);
      },
    };
    try {
      if (kind === 'uart') {
        pane.session = this.transports.uart({ target, baudRate }, events, this.transports.uartOptions);
      } else if (kind === 'can') {
        pane.session = this.transports.can({ target }, events);
      } else if (kind === 'doc') {
        pane.session = this.transports.doc({ path: target, format: doc.format, root: this.docRoot }, events,
          { platform: this.platform, ...this.transports.docOptions });
      } else if (kind === 'eth') {
        const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
        const recordPath = !eth.capture && this.captureDir ? join(this.captureDir, stamp + '-pane' + pane.id + '.pcapng') : null;
        pane.session = this.transports.eth({ target, filter, display: eth.display, decodeAs: eth.decodeAs, recordPath }, events);
        eth.capture = pane.session.capture ?? eth.capture;
      } else {
        const spec = kind === 'shell' ? this.transports.shellSpec({ cols, rows }) : this.transports.sshSpec({ target, cols, rows });
        // A program in a local shell can tell which pane it runs in (loom signal without --pane).
        if (kind === 'shell' && spec.env) spec.env = { ...spec.env, LOOM_PANE: pane.id + ':' + pane.run };
        pane.session = this.transports.pty(spec, events, this.transports.ptyOptions);
        pane.status = 'running';
      }
    } catch (error) {
      pane.status = 'error';
      pane.output.append(notice('cannot start ' + kind + ': ' + error.message));
    }
    return { pane, reused: false };
  }

  // The pane `id` in run `run`: 404 when the ID is unknown, 409 when it names another run.
  #current(id, run) {
    const pane = this.get(id);
    if (typeof run !== 'string' || !run) throw httpError(400, 'run must name the pane run (from list --json)');
    if (pane.run !== run) throw refused(409, 'Pane ' + id + ' is now run ' + pane.run + ', not ' + run + '; list the panes again', 'run_changed');
    return pane;
  }

  /**
   * Change the display name ({ run, name }). The user renames any pane, and an empty name or
   * null clears it; a user name locks it against agents. A named agent renames only a pane it
   * opened, to a non-empty slug, while no user name is set and no one else holds input. The
   * purpose never changes, so the next open of that purpose still finds the pane.
   */
  rename(id, principal, request = {}) {
    for (const field of Object.keys(request)) {
      if (field !== 'run' && field !== 'name') throw httpError(400, 'A rename takes only run and name');
    }
    if (!('name' in request)) throw httpError(400, 'name is required (null clears the user name)');
    const pane = this.#current(id, request.run);
    if (principal === 'human') {
      pane.name = normalizeHumanName(request.name);
      pane.nameBy = pane.name === null ? null : 'human';
      return pane;
    }
    if (pane.createdBy !== principal) throw httpError(403, 'An agent renames only panes it opened');
    const name = agentName(request.name);
    if (pane.nameBy === 'human' && pane.name !== null) {
      throw refused(409, 'The user named pane ' + id + ' ' + quoted(pane.name) + '; agents leave that name as it is', 'name_locked');
    }
    const holder = pane.ownership.holder;
    if (holder !== null && holder !== principal) {
      throw refused(409, (holder === 'human' ? 'The user' : 'Agent ' + holder) + ' owns input on pane ' + id + '; it was not renamed',
        holder === 'human' ? 'human_owns' : 'agent_owns');
    }
    pane.name = name;
    pane.nameBy = principal;
    return pane;
  }

  /**
   * A named agent asks the user to look at a pane ({ run }). Any pane, at most one request per
   * agent every SHOW_INTERVAL_MS. Only the pane's `reveal` record changes: { seq, by, at }, with
   * seq increasing across the server. Input, watches, output and layout stay as they are.
   */
  reveal(id, principal, request = {}) {
    for (const field of Object.keys(request)) {
      if (field !== 'run') throw httpError(400, 'A show request takes only run');
    }
    if (principal === 'human') throw httpError(403, 'Show requests come from agents; the user moves to a pane in the window');
    const pane = this.#current(id, request.run);
    const now = this.now();
    for (const [agent, at] of this.#shown) if (now - at >= SHOW_INTERVAL_MS) this.#shown.delete(agent);
    const last = this.#shown.get(principal);
    if (last !== undefined) {
      throw refused(429, 'Agent ' + principal + ' asked to show a pane ' + (now - last) + ' ms ago; one show request per '
        + SHOW_INTERVAL_MS / 1000 + ' s', 'rate_limited');
    }
    this.#shown.set(principal, now);
    pane.reveal = { seq: ++this.#revealSeq, by: principal, at: now };
    return pane;
  }

  /**
   * A named agent tells the user that its work is done, failed or waits for them: { state, text?,
   * pane? }, `pane` ({ id, run }) being where to look. The server keeps the last ones as
   * { seq, by, at, state, text, pane }, and every window shows those new to it. Nothing else changes.
   */
  signal(principal, request = {}) {
    only(request, ['state', 'text', 'pane'], 'A signal');
    if (principal === 'human') throw httpError(403, 'Signals come from agents, for the user');
    if (!SIGNAL_STATES.includes(request.state)) throw httpError(400, 'state must be one of ' + SIGNAL_STATES.join(', '));
    if (request.text !== undefined && typeof request.text !== 'string') throw httpError(400, 'text must be a string');
    const text = signalText(request.text ?? '');
    if ([...text].length > SIGNAL_TEXT_MAX) throw httpError(400, 'text must be at most ' + SIGNAL_TEXT_MAX + ' characters');
    let place = null;
    if (request.pane !== undefined) {
      if (request.pane === null || typeof request.pane !== 'object') throw httpError(400, 'pane must be { id, run }');
      only(request.pane, ['id', 'run'], 'The pane of a signal');
      const { id, run } = this.#current(request.pane.id, request.pane.run);
      place = { id, run };
    }
    const now = this.now();
    // Counted apart from the kept signals: other agents push those out.
    for (const [agent, times] of this.#signaled) {
      const recent = times.filter(at => now - at < SIGNAL_BURST_MS);
      if (recent.length) this.#signaled.set(agent, recent); else this.#signaled.delete(agent);
    }
    const sent = this.#signaled.get(principal) ?? [];
    if (sent.length >= SIGNAL_BURST) {
      throw refused(429, 'Agent ' + principal + ' sent ' + SIGNAL_BURST + ' signals in ' + SIGNAL_BURST_MS / 1000 + ' s; send one when the work ends', 'rate_limited');
    }
    const signal = { seq: ++this.#revealSeq, by: principal, at: now, state: request.state, text, pane: place };
    this.#signaled.set(principal, [...sent, now]);
    this.#signals = [...this.#signals, signal].slice(-SIGNALS_KEPT);
    try { this.onSignal?.(structuredClone(signal)); } catch { /* the windows still show it */ }
    return structuredClone(signal);
  }

  signals() { return structuredClone(this.#signals); }

  // At most one size request per agent, pane and tab requests together, every SIZE_INTERVAL_MS.
  // Records this one and returns its seq and time.
  #sizeStamp(principal) {
    const now = this.now();
    for (const [agent, at] of this.#sized) if (now - at >= SIZE_INTERVAL_MS) this.#sized.delete(agent);
    const last = this.#sized.get(principal);
    if (last !== undefined) {
      throw refused(429, 'Agent ' + principal + ' asked for a size ' + (now - last) + ' ms ago; one size request per '
        + SIZE_INTERVAL_MS / 1000 + ' s', 'rate_limited');
    }
    this.#sized.set(principal, now);
    return { seq: ++this.#sizeSeq, by: principal, at: now };
  }

  /**
   * A named agent asks every window to give a pane a share of its tab's width, height or both
   * ({ run, width?, height? }, whole percent from SHARE_MIN to SHARE_MAX). Only the pane's `size`
   * record changes: { seq, by, at, width?, height? }, the latest request replacing the one before.
   * seq rises across the server, shared with tab even requests, so a window applies them in order.
   * The tabs' revision stays: their make-up does not change. Each window applies it to its own split.
   */
  size(id, principal, request = {}) {
    only(request, ['run', 'width', 'height'], 'A size request');
    refuseHumanSize(principal);
    const share = {};
    for (const axis of ['width', 'height']) {
      const value = request[axis];
      if (value === undefined) continue;
      if (!Number.isInteger(value) || value < SHARE_MIN || value > SHARE_MAX) {
        throw httpError(400, axis + ' must be a whole percent from ' + SHARE_MIN + ' to ' + SHARE_MAX);
      }
      share[axis] = value;
    }
    if (!Object.keys(share).length) throw httpError(400, 'A size request takes width, height or both');
    const pane = this.#current(id, request.run);
    pane.size = { ...this.#sizeStamp(principal), ...share };
    return pane;
  }

  /**
   * A named agent asks every window to even out the splits of a tab ({ instance }). Only the tab's
   * `even` record changes ({ seq, by, at }, the latest replacing the one before; it goes with the
   * tab). Same seq, limit and refusals as a pane's size request. Returns the tab's record.
   */
  even(id, principal, request) {
    only(request, ['instance'], 'An even request');
    refuseHumanSize(principal);
    this.#sameInstance(request.instance);
    this.#tab(id);
    this.#tabs.even(id, this.#sizeStamp(principal));
    return this.layout().tabs.find(tab => tab.id === id);
  }

  // Why an agent's pane may not be closed by tidy now; [] when it may: it has exited or failed.
  #tidyReasons(pane, principal) {
    const keep = [];
    if (pane.ownership.holder !== null) keep.push('input_held');
    if (pane.ownership.shared) keep.push('shared');
    if (this.watchers(pane.id).some(agent => agent !== principal)) keep.push('watched');
    if (pane.ownership.dirty) keep.push('dirty');
    if (pane.nameBy === 'human' && pane.name !== null) keep.push('name_locked');
    if (pane.status === 'starting') keep.push('starting');
    else if (!ended(pane)) keep.push(['shell', 'doc'].includes(pane.kind) ? 'running' : 'live_connection');
    return keep;
  }

  /**
   * Close what a named agent no longer needs in one of its groups. Without `apply`, a preview:
   * { group, candidates, kept }, each { id, run, kind, status, title, name, purpose, reason },
   * and nothing is closed. With `apply` ([{ id, run }, …]) each entry is checked again now and
   * closed only if it is still a candidate in that run: { group, results: [{ id, run, result:
   * 'closed' | 'kept' | 'gone', reason }] }. Candidates are the agent's exited or failed panes
   * only; one is still kept while anyone holds its input, it is shared, another agent watches it,
   * the user typed in it or the user named it. A pane that is starting, a running shell or
   * document and a live SSH, UART, CAN or ETH connection are kept too.
   */
  tidy(principal, request = {}) {
    if (principal === 'human') throw httpError(403, 'tidy is for agents; the user closes panes in the window');
    for (const field of Object.keys(request)) {
      if (field !== 'group' && field !== 'apply') throw httpError(400, 'tidy takes only group and apply');
    }
    const group = normalizeGroup(request.group);
    if (group === null) throw httpError(400, 'group is required: tidy works on one group of your panes');
    const entry = (pane, reason) => ({ id: pane.id, run: pane.run, kind: pane.kind, status: pane.status, title: pane.title,
      name: pane.name, purpose: pane.purpose, reason });
    if (request.apply === undefined) {
      const candidates = [];
      const kept = [];
      for (const pane of this.#panes.values()) {
        if (pane.createdBy !== principal || pane.group !== group) continue;
        const keep = this.#tidyReasons(pane, principal);
        if (keep.length) kept.push(entry(pane, keep.join(',')));
        else candidates.push(entry(pane, pane.status));
      }
      return { group, candidates, kept };
    }
    const apply = request.apply;
    if (!Array.isArray(apply) || apply.length === 0 || apply.length > TIDY_APPLY_MAX) {
      throw httpError(400, 'apply must list 1 to ' + TIDY_APPLY_MAX + ' { id, run } entries from the preview');
    }
    for (const item of apply) {
      if (item === null || typeof item !== 'object' || !Number.isSafeInteger(item.id) || item.id < 1 || typeof item.run !== 'string' || !item.run) {
        throw httpError(400, 'apply entries are { id, run } with a pane ID and its run');
      }
    }
    const results = [];
    for (const { id, run } of apply) {
      const pane = this.#panes.get(id);
      const result = (outcome, reason = null) => results.push({ id, run, result: outcome, reason });
      if (!pane || pane.run !== run) { result('gone'); continue; }
      if (pane.createdBy !== principal) { result('kept', 'not_yours'); continue; }
      if (pane.group !== group) { result('kept', 'other_group'); continue; }
      const keep = this.#tidyReasons(pane, principal);
      if (keep.length) { result('kept', keep.join(',')); continue; }
      this.close(id, principal);
      result('closed');
    }
    return { group, results };
  }

  /**
   * One control request ({ action, ... }): { pane, event }, where event is the input event this
   * request made, or null. take and release ignore fields they do not know, as they always did;
   * force, share and guard refuse them. Everything happens in one step, without waiting.
   */
  control(id, principal, request) {
    const { action, run, controlRevision } = request;
    const events = this.get(id).ownership.inputEvents;
    const last = events.at(-1)?.seq ?? 0;
    let pane;
    if (action === 'take') pane = this.take(id, principal, { run, controlRevision });
    else if (action === 'release') {
      if (request.ready !== undefined && typeof request.ready !== 'boolean') throw httpError(400, 'ready must be a boolean');
      pane = this.release(id, principal, { generation: request.generation, ready: request.ready === true, inputRevision: request.inputRevision, run });
    } else if (['force', 'share', 'guard'].includes(action)) {
      const { action: _, ...options } = request;
      pane = this[action](id, principal, options);
    } else throw httpError(400, "action must be 'take', 'release', 'force', 'share' or 'guard'");
    const event = pane.ownership.inputEvents.at(-1);
    return { pane, event: event && event.seq > last ? { ...event } : null };
  }

  // The checks force, share and guard share, in order: fields (400), who may ever do this and
  // panes without input (403), then the run, the status and the control revision (409).
  #controllable(id, action, principal, request, fields, { ready }) {
    for (const field of Object.keys(request)) {
      if (!fields.includes(field)) throw httpError(400, 'action ' + action + ' takes only ' + fields.join(', '));
    }
    if (fields.includes('on') && typeof request.on !== 'boolean') throw httpError(400, 'on must be true or false');
    if (typeof request.run !== 'string' || !request.run) throw httpError(400, 'run must name the pane run (from list --json)');
    this.#revision(request);
    const pane = this.get(id);
    permit(action, principal);
    refuseCaptureInput(pane);
    this.#current(id, request.run);
    if (!ready(pane.status)) throw refused(409, 'Pane ' + id + ' is ' + pane.status + '; nothing was changed', 'not_running');
    this.#unchanged(pane, request);
    return pane;
  }

  // controlRevision is optional, and means something only together with the run it counts in.
  #revision({ run, controlRevision }) {
    if (controlRevision === undefined) return;
    if (!Number.isSafeInteger(controlRevision)) throw httpError(400, 'controlRevision must be the pane\'s controlRevision');
    if (run === undefined) throw httpError(400, 'controlRevision needs run');
  }

  #unchanged(pane, { controlRevision }) {
    if (controlRevision !== undefined && controlRevision !== pane.ownership.controlRevision) {
      throw refused(409, 'Input control of pane ' + pane.id + ' changed since this was decided; look at the pane again', 'stale_control');
    }
  }

  // Run one ownership change, then drop the transport's input whose marker no longer holds.
  #change(pane, act) {
    const { generation, shareEpoch } = pane.ownership;
    act(pane.ownership);
    if (pane.ownership.generation !== generation || pane.ownership.shareEpoch !== shareEpoch) pane.session?.invalidate?.();
    return pane;
  }

  /**
   * A named agent takes input from the user, or a free pane whatever was typed in it ({ run,
   * controlRevision? }). Never refused as draining: the unsent input of the old lease is dropped,
   * and on a pane the user typed in the transport gets one key meant to clear the line
   * (clearLineKey), as the first write under the agent's lease. The event's `cleared` says only
   * that the transport took the key, not that the program cleared the line. Bytes the driver, the kernel or the remote side has cannot be recalled.
   */
  force(id, principal, request = {}) {
    const pane = this.#controllable(id, 'force', principal, request, ['run', 'controlRevision'], { ready: status => status === 'running' });
    return this.#change(pane, ownership => ownership.force(principal, {
      discard: () => {
        try { return pane.session.discard?.() ?? 0; } catch (error) {
          throw refused(409, 'The input waiting in pane ' + id + ' cannot be dropped (' + error.message + '); nothing was changed', 'cannot_discard');
        }
      },
      clear: generation => {
        try {
          // The lease may end before a serial driver takes the key; nobody waits for it.
          pane.session.write(clearLineKey(pane.kind, this.platform), generation)?.catch?.(() => {});
          return true;
        } catch { return false; }
      },
    }));
  }

  /** Turn sharing on or off ({ on, run, controlRevision? }): the user, or a named agent. */
  share(id, principal, request = {}) {
    const pane = this.#controllable(id, 'share', principal, request, ['on', 'run', 'controlRevision'], { ready: status => status === 'running' });
    return this.#change(pane, ownership => ownership.share(principal, request.on, { beforeChange: this.#drained(pane) }));
  }

  /** The user's lock against agents' force and sharing ({ on, run, controlRevision? }). */
  guard(id, principal, request = {}) {
    const pane = this.#controllable(id, 'guard', principal, request, ['on', 'run', 'controlRevision'], { ready: status => status !== 'exited' && status !== 'error' });
    return this.#change(pane, ownership => ownership.guard(principal, request.on));
  }

  // Handoff barrier: a PTY lease does not change while input accepted under it is still
  // queued in process memory. The caller gets 409 and retries once the program reads.
  #drained(pane) {
    return () => {
      const waiting = pane.status === 'running' ? pane.session?.backlog?.() ?? 0 : 0;
      if (waiting > 0) {
        throw Object.assign(httpError(409, 'Input is still draining (' + waiting + ' bytes waiting for the program to read); retry shortly'),
          { reason: 'draining' });
      }
    };
  }

  // `run` and `controlRevision` are optional on a take, `run` on a release: older clients send none.
  take(id, role, request = {}) {
    const pane = this.get(id);
    refuseCaptureInput(pane);
    this.#revision(request);
    if (request.run !== undefined) this.#current(id, request.run);
    if (pane.status === 'exited' || pane.status === 'error') throw httpError(409, 'Pane ' + id + ' is ' + pane.status);
    this.#unchanged(pane, request);
    return this.#change(pane, ownership => ownership.take(role, { beforeChange: this.#drained(pane) }));
  }

  release(id, role, { run, ...options } = {}) {
    const pane = this.get(id);
    if (run !== undefined) this.#current(id, run);
    return this.#change(pane, ownership => ownership.release(role, { ...options, beforeChange: this.#drained(pane) }));
  }

  // Every check happens before anything changes. The returned promise settles when the
  // transport has accepted the bytes (PTY: written to the master; UART: handed to the
  // serial driver). `generation` is the lease's, or the share epoch for the user of a shared
  // pane, who also names the pane `run` (optional otherwise).
  async input(id, role, data, generation, { run } = {}) {
    const pane = this.get(id);
    refuseCaptureInput(pane);
    if (run !== undefined) this.#current(id, run);
    if (!pane.session || pane.status !== 'running') throw httpError(409, 'Pane ' + id + ' is ' + pane.status + '; input was not sent');
    if (role === 'human' && run === undefined && pane.ownership.needsRun) {
      throw refused(400, 'Input to a shared pane must name the pane run', 'run_required');
    }
    pane.ownership.check(role, generation);
    if (data.length === 0) return; // nothing to send, nothing typed
    const sent = pane.session.write(data, generation);
    pane.ownership.wrote(role);
    await sent;
  }

  resize(id, cols, rows) {
    const pane = this.get(id);
    pane.cols = size(cols, undefined, 'cols');
    pane.rows = size(rows, undefined, 'rows');
    if (pane.cols === undefined || pane.rows === undefined) throw httpError(400, 'cols and rows are required');
    if (pane.session && pane.status !== 'exited') {
      try { pane.session.resize(pane.cols, pane.rows); } catch { /* the session ended meanwhile */ }
    }
  }

  // The user closes any pane. An agent closes only a pane it opened, and only while no
  // other principal holds its input and it is not shared; the check and the close happen in one step. The pane leaves
  // the list, its key and every watch list at once; the returned promise resolves when its
  // transport has finished closing (a document pane: the read in progress let go of its file).
  // `expected` ({ instance, run, tab }, each optional) is what the caller was shown: a pane that
  // started again or moved meanwhile is not closed.
  close(id, principal = 'human', { instance, run, tab } = {}) {
    if (instance !== undefined) this.#sameInstance(instance);
    const pane = run === undefined ? this.get(id) : this.#current(id, run);
    if (tab !== undefined && this.#tabs.tabOf(id).id !== tab) {
      throw refused(409, 'Pane ' + id + ' moved to another tab since this was decided; it was not closed', 'stale_layout');
    }
    if (principal !== 'human') {
      if (pane.createdBy !== principal) throw httpError(403, 'An agent closes only panes it opened');
      const holder = pane.ownership.holder;
      if (holder !== null && holder !== principal) {
        throw Object.assign(httpError(409, (holder === 'human' ? 'The user' : 'Agent ' + holder) + ' owns input on pane ' + id + '; it was not closed'),
          { reason: holder === 'human' ? 'human_owns' : 'agent_owns' });
      }
      // The user may be typing, whoever turned sharing on.
      if (pane.ownership.shared) {
        throw refused(409, 'Pane ' + id + ' is shared with the user; it was not closed. Turn sharing off first (loom share ' + id + ' --off)', 'shared');
      }
    }
    this.#panes.delete(id);
    this.#tabs.leave(id, principal);
    if (pane.key !== null && this.#keys.get(pane.key) === pane) this.#keys.delete(pane.key);
    for (const ids of this.#watching.values()) ids.delete(id);
    wakeReaders(pane);
    const closing = Promise.resolve(pane.session?.close()).then(() => {}, () => {});
    this.#closing.set(id, closing);
    closing.then(() => { if (this.#closing.get(id) === closing) this.#closing.delete(id); });
    return closing;
  }

  /**
   * Resolves when the closes started so far have finished (see close): of the panes `ids` only,
   * or of every pane. A pane that is not closing resolves at once.
   */
  closed(ids = null) {
    const waits = ids === null ? [...this.#closing.values()] : ids.map(id => this.#closing.get(id)).filter(Boolean);
    return Promise.all(waits).then(() => {});
  }

  // Replace one agent's observation set. Other agents' sets are untouched.
  watch(ids, agent = 'agent') {
    if (!Array.isArray(ids) || !ids.every(Number.isSafeInteger)) throw httpError(400, 'ids must be an array of pane IDs');
    const missing = ids.filter(id => !this.#panes.has(id));
    if (missing.length) throw httpError(404, 'No pane ' + missing.join(', '));
    if (ids.length) this.#watching.set(agent, new Set(ids));
    else this.#watching.delete(agent);
  }

  /** Close every pane at once; resolves when all of them (and earlier closes) have finished. */
  closeAll() {
    for (const id of [...this.#panes.keys()]) this.close(id);
    return this.closed();
  }
}
