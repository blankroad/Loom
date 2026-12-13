// Pane registry: independent sessions, stable monotonically assigned IDs, input
// ownership per pane and each agent's observation set. No HTTP here.
//
// A principal is 'human' or an agent ID ('agent' is the legacy root-token agent). Views
// keep the legacy role fields (owner, createdBy: 'human' | 'agent'; watched: any agent
// watches) and add the agent IDs (ownerAgent, createdByAgent, watchingAgents) and the
// optional group label set when the pane is opened.

import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

import { OutputBuffer } from './output.mjs';
import { Ownership } from './ownership.mjs';
import { openPty, shellSpec, sshArguments, sshSpec } from './transports/pty.mjs';
import { openUart, validateUart } from './transports/uart.mjs';
import { openCan, validateCan } from './transports/can.mjs';
import { openEth, validateEth } from './transports/eth.mjs';

export const KINDS = ['shell', 'ssh', 'uart', 'can', 'eth'];
// Capture panes display traffic and never take input.
export const CAPTURE_KINDS = ['can', 'eth'];
function refuseCaptureInput(pane) {
  if (CAPTURE_KINDS.includes(pane.kind)) throw httpError(403, pane.kind.toUpperCase() + ' capture is read-only');
}
export const DEFAULT_MAX_PANES = 64;
export const GROUP_MAX = 64;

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

export function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function size(value, fallback, name) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value < 2 || value > 1000) throw httpError(400, name + ' must be an integer from 2 to 1000');
  return value;
}

function notice(text) {
  return '\r\n\x1b[2m[loom] ' + text + '\x1b[0m\r\n';
}

export class Workspace {
  #panes = new Map();
  #nextId = 1;
  #watching = new Map(); // agent ID -> Set of pane IDs
  // Pane IDs are never reused within one server, so this instance prefix plus the ID names one
  // pane run: a restarted server that hands out the same number gets a different run.
  #instance = randomBytes(8).toString('hex');

  constructor({ retain, maxPanes = DEFAULT_MAX_PANES, transports = {}, captureDir = null } = {}) {
    this.retain = retain;
    this.captureDir = captureDir;
    this.maxPanes = maxPanes;
    this.transports = {
      pty: transports.pty ?? openPty,
      ptyOptions: transports.ptyOptions ?? {},
      shellSpec: transports.shellSpec ?? shellSpec,
      sshSpec: transports.sshSpec ?? sshSpec,
      uart: transports.uart ?? openUart,
      uartOptions: transports.uartOptions ?? {},
      can: transports.can ?? openCan,
      eth: transports.eth ?? openEth,
    };
  }

  list() {
    return [...this.#panes.values()].map(pane => this.view(pane));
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
      id: pane.id, run: pane.run, kind: pane.kind, title: pane.title, group: pane.group,
      owner: pane.ownership.owner, ownerAgent: pane.ownership.ownerAgent,
      generation: pane.ownership.generation, dirty: pane.ownership.dirty, inputRevision: pane.ownership.inputRevision,
      createdBy: roleOf(pane.createdBy), createdByAgent: pane.createdBy === 'human' ? null : pane.createdBy,
      watched: watchingAgents.length > 0, watchingAgents, status: pane.status, exitCode: pane.exitCode,
      ...(CAPTURE_KINDS.includes(pane.kind) ? { target: pane.target } : {}),
      ...(pane.filter ? { filter: pane.filter } : {}),
      ...(pane.eth ? {
        ...(pane.eth.display ? { display: pane.eth.display } : {}),
        ...(pane.eth.decodeAs.length ? { decodeAs: pane.eth.decodeAs } : {}),
        ...(pane.eth.capture ? { capture: pane.eth.capture } : {}),
      } : {}),
    };
  }

  get(id) {
    const pane = this.#panes.get(id);
    if (!pane) throw httpError(404, 'No pane ' + id);
    return pane;
  }

  open({ kind, target, baudRate, cols, rows, group, filter, display, decodeAs } = {}, createdBy) {
    if (!KINDS.includes(kind)) throw httpError(400, 'kind must be shell, ssh, uart, can or eth');
    group = normalizeGroup(group);
    if (this.#panes.size >= this.maxPanes) throw httpError(429, 'At most ' + this.maxPanes + ' panes can be open; close one first');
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
      title = 'shell';
    } else if (kind === 'ssh') {
      sshArguments(target);
      title = target;
    } else if (kind === 'uart') {
      ({ target, baudRate } = validateUart({ target, baudRate }, { checkDevice: this.transports.uartOptions.checkDevice ?? true }));
      title = target + ' @ ' + baudRate;
    } else if (kind === 'can') {
      target = validateCan(target);
      title = target === 'sim' ? 'Simulation' : target;
    } else {
      const spec = validateEth({ target, filter, display, decodeAs });
      ({ target, filter } = spec);
      eth = { display: spec.display, decodeAs: spec.decodeAs, capture: spec.file };
      const source = target === 'sim' ? 'Ethernet simulation' : spec.file ? spec.file.split(/[\\/]/).pop() : target;
      title = [source, filter, spec.display && 'Y: ' + spec.display].filter(Boolean).join(' · ');
    }
    const pane = {
      id: this.#nextId, run: this.#instance + '-' + this.#nextId++, kind, target, filter, eth, title, group, createdBy, status: 'starting', exitCode: null,
      output: new OutputBuffer(this.retain), ownership: new Ownership(), session: null, cols, rows,
    };
    this.#panes.set(pane.id, pane);
    const live = () => this.#panes.get(pane.id) === pane;
    const events = {
      onData: text => { if (live()) pane.output.append(text); },
      onNotice: text => { if (live()) pane.output.append(notice(text)); },
      onStatus: status => {
        if (!live() || pane.status === 'exited') return;
        pane.status = status;
        if (status === 'error') pane.output.wakeAll();
      },
      onInvalidate: () => {
        if (!live()) return;
        pane.ownership.invalidate();
        pane.session?.invalidate?.();
      },
      current: generation => live() && pane.ownership.generation === generation,
      onExit: code => {
        if (!live()) return;
        pane.status = 'exited';
        pane.exitCode = code ?? null;
        pane.ownership.invalidate();
        pane.output.wakeAll();
      },
    };
    try {
      if (kind === 'uart') {
        pane.session = this.transports.uart({ target, baudRate }, events, this.transports.uartOptions);
      } else if (kind === 'can') {
        pane.session = this.transports.can({ target }, events);
      } else if (kind === 'eth') {
        const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
        const recordPath = !eth.capture && this.captureDir ? join(this.captureDir, stamp + '-pane' + pane.id + '.pcapng') : null;
        pane.session = this.transports.eth({ target, filter, display: eth.display, decodeAs: eth.decodeAs, recordPath }, events);
        eth.capture = pane.session.capture ?? eth.capture;
      } else {
        const spec = kind === 'shell' ? this.transports.shellSpec({ cols, rows }) : this.transports.sshSpec({ target, cols, rows });
        pane.session = this.transports.pty(spec, events, this.transports.ptyOptions);
        pane.status = 'running';
      }
    } catch (error) {
      pane.status = 'error';
      pane.output.append(notice('cannot start ' + kind + ': ' + error.message));
    }
    return pane;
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

  take(id, role) {
    const pane = this.get(id);
    refuseCaptureInput(pane);
    if (pane.status === 'exited' || pane.status === 'error') throw httpError(409, 'Pane ' + id + ' is ' + pane.status);
    const before = pane.ownership.generation;
    pane.ownership.take(role, { beforeChange: this.#drained(pane) });
    if (pane.ownership.generation !== before) pane.session?.invalidate?.();
    return pane;
  }

  release(id, role, options = {}) {
    const pane = this.get(id);
    const before = pane.ownership.generation;
    pane.ownership.release(role, { ...options, beforeChange: this.#drained(pane) });
    if (pane.ownership.generation !== before) pane.session?.invalidate?.();
    return pane;
  }

  // Every check happens before anything changes. The returned promise settles when the
  // transport has accepted the bytes (PTY: written to the master; UART: handed to the
  // serial driver).
  async input(id, role, data, generation) {
    const pane = this.get(id);
    refuseCaptureInput(pane);
    if (!pane.session || pane.status !== 'running') throw httpError(409, 'Pane ' + id + ' is ' + pane.status + '; input was not sent');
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
  // other principal holds its input; the check and the close happen in one step.
  close(id, principal = 'human') {
    const pane = this.get(id);
    if (principal !== 'human') {
      if (pane.createdBy !== principal) throw httpError(403, 'An agent closes only panes it opened');
      const holder = pane.ownership.holder;
      if (holder !== null && holder !== principal) {
        throw Object.assign(httpError(409, (holder === 'human' ? 'The user' : 'Agent ' + holder) + ' owns input on pane ' + id + '; it was not closed'),
          { reason: holder === 'human' ? 'human_owns' : 'agent_owns' });
      }
    }
    this.#panes.delete(id);
    for (const ids of this.#watching.values()) ids.delete(id);
    pane.output.wakeAll();
    pane.session?.close();
  }

  // Replace one agent's observation set. Other agents' sets are untouched.
  watch(ids, agent = 'agent') {
    if (!Array.isArray(ids) || !ids.every(Number.isSafeInteger)) throw httpError(400, 'ids must be an array of pane IDs');
    const missing = ids.filter(id => !this.#panes.has(id));
    if (missing.length) throw httpError(404, 'No pane ' + missing.join(', '));
    if (ids.length) this.#watching.set(agent, new Set(ids));
    else this.#watching.delete(agent);
  }

  closeAll() {
    for (const id of [...this.#panes.keys()]) this.close(id);
  }
}
