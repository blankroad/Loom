// Pane registry: independent sessions, stable monotonically assigned IDs, input
// ownership per pane and the agent's observation set. No HTTP here.

import { OutputBuffer } from './output.mjs';
import { Ownership } from './ownership.mjs';
import { openPty, shellSpec, sshArguments, sshSpec } from './transports/pty.mjs';
import { openUart, validateUart } from './transports/uart.mjs';

export const KINDS = ['shell', 'ssh', 'uart'];
export const DEFAULT_MAX_PANES = 64;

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
  #watched = new Set();

  constructor({ retain, maxPanes = DEFAULT_MAX_PANES, transports = {} } = {}) {
    this.retain = retain;
    this.maxPanes = maxPanes;
    this.transports = {
      pty: transports.pty ?? openPty,
      ptyOptions: transports.ptyOptions ?? {},
      shellSpec: transports.shellSpec ?? shellSpec,
      sshSpec: transports.sshSpec ?? sshSpec,
      uart: transports.uart ?? openUart,
      uartOptions: transports.uartOptions ?? {},
    };
  }

  list() {
    return [...this.#panes.values()].map(pane => this.view(pane));
  }

  view(pane) {
    return {
      id: pane.id, kind: pane.kind, title: pane.title, owner: pane.ownership.owner,
      generation: pane.ownership.generation, dirty: pane.ownership.dirty, inputRevision: pane.ownership.inputRevision,
      createdBy: pane.createdBy, watched: this.#watched.has(pane.id), status: pane.status, exitCode: pane.exitCode,
    };
  }

  get(id) {
    const pane = this.#panes.get(id);
    if (!pane) throw httpError(404, 'No pane ' + id);
    return pane;
  }

  open({ kind, target, baudRate, cols, rows } = {}, createdBy) {
    if (!KINDS.includes(kind)) throw httpError(400, 'kind must be shell, ssh or uart');
    if (this.#panes.size >= this.maxPanes) throw httpError(429, 'At most ' + this.maxPanes + ' panes can be open; close one first');
    cols = size(cols, 80, 'cols');
    rows = size(rows, 24, 'rows');
    let title;
    if (kind === 'shell') {
      if (target !== undefined && target !== null && target !== '') throw httpError(400, 'A shell pane takes no target');
      title = 'shell';
    } else if (kind === 'ssh') {
      sshArguments(target);
      title = target;
    } else {
      ({ target, baudRate } = validateUart({ target, baudRate }, { checkDevice: this.transports.uartOptions.checkDevice ?? true }));
      title = target + ' @ ' + baudRate;
    }
    const pane = {
      id: this.#nextId++, kind, title, createdBy, status: 'starting', exitCode: null,
      output: new OutputBuffer(this.retain), ownership: new Ownership(), session: null, cols, rows,
    };
    this.#panes.set(pane.id, pane);
    const live = () => this.#panes.get(pane.id) === pane;
    const events = {
      onData: text => { if (live()) pane.output.append(text); },
      onNotice: text => { if (live()) pane.output.append(notice(text)); },
      onStatus: status => { if (live() && pane.status !== 'exited') pane.status = status; },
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

  close(id) {
    const pane = this.get(id);
    this.#panes.delete(id);
    this.#watched.delete(id);
    pane.output.wakeAll();
    pane.session?.close();
  }

  watch(ids) {
    if (!Array.isArray(ids) || !ids.every(Number.isSafeInteger)) throw httpError(400, 'ids must be an array of pane IDs');
    const missing = ids.filter(id => !this.#panes.has(id));
    if (missing.length) throw httpError(404, 'No pane ' + missing.join(', '));
    this.#watched = new Set(ids);
  }

  closeAll() {
    for (const id of [...this.#panes.keys()]) this.close(id);
  }
}
