// Input and output plumbing for one pane, free of DOM so it can be tested with fake timers.
//
// InputQueue: keystrokes are coalesced for a few milliseconds (Ctrl-C flushes at once) and sent
// strictly in order, one request in flight. Every chunk carries the marker it was typed under:
// the pane run and the lease generation (or the share epoch, lib/share.js inputMark). Chunks of
// different markers are never merged, and a marker change discards whatever older input has not
// been sent. A failed send is never retried: the failed batch and anything typed behind it under
// the same marker are dropped and reported, so a network hiccup or a lease change can't replay or
// reorder terminal input. Input typed since under a newer marker is not part of that failure and
// goes out once. The server rejects an in-flight batch whose marker is stale.
//
// OutputPoller: reads output by cursor with adaptive delay. Read polling is the only thing that
// retries. A reset reply tells the consumer to clear stale screen state.

export const INPUT_COALESCE_MS = 5;
export const MAX_PENDING_INPUT_CHARS = 256 * 1024;

const realTimers = {
  setTimeout: (cb, ms) => globalThis.setTimeout(cb, ms),
  clearTimeout: handle => globalThis.clearTimeout(handle),
};

export class InputQueue {
  /**
   * @param {{send:(data:string, generation:number, run?:string)=>Promise<unknown>,
   *   onDrop?:(info:{chars:number,sent?:number,error:unknown})=>void, timers?:object}} options
   *   onDrop: `chars` were dropped. `sent` of them were in the request that failed, and part of
   *   those may have arrived (a UART takes a long write in pieces); the rest never left.
   */
  constructor({ send, onDrop = () => {}, timers = realTimers }) {
    this.send = send;
    this.onDrop = onDrop;
    this.timers = timers;
    this.pending = '';
    this.generation = null;
    this.run = undefined;
    this.timer = null;
    this.inflight = null;
    this.closed = false;
  }

  push(data, generation, { run, immediate = false } = {}) {
    if (this.closed || !data) return false;
    if (!Number.isSafeInteger(generation)) return false;
    this.expire(generation, run);
    if (this.pending.length + data.length > MAX_PENDING_INPUT_CHARS) {
      this.onDrop({ chars: data.length, error: new Error('input queue full') });
      return false;
    }
    this.generation = generation;
    this.run = run;
    this.pending += data;
    if (immediate || data.includes('\x03')) this.flush();
    else if (this.timer === null) this.timer = this.timers.setTimeout(() => this.flush(), INPUT_COALESCE_MS);
    return true;
  }

  /** The marker moved to `generation` in `run`: drop unsent input typed under another one. */
  expire(generation, run) {
    if (!this.pending || (this.generation === generation && this.run === run)) return 0;
    const chars = this.pending.length;
    this.discard();
    this.onDrop({ chars, error: Object.assign(new Error('input lease changed'), { stale: true }) });
    return chars;
  }

  flush() {
    if (this.timer !== null) {
      this.timers.clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.inflight || !this.pending || this.closed) return this.inflight;
    const batch = this.pending;
    const { generation, run } = this;
    this.pending = '';
    this.inflight = (async () => {
      try {
        await this.send(batch, generation, run);
      } catch (error) {
        let dropped = batch.length;
        if (this.generation === generation && this.run === run) {
          dropped += this.pending.length;
          this.discard();
        }
        this.onDrop({ chars: dropped, sent: batch.length, error });
      } finally {
        this.inflight = null;
      }
      if (this.pending) return this.flush();
      return undefined;
    })();
    return this.inflight;
  }

  /** Discard anything not yet sent. */
  discard() {
    if (this.timer !== null) this.timers.clearTimeout(this.timer);
    this.timer = null;
    this.pending = '';
  }

  close() {
    this.discard();
    this.closed = true;
  }
}

export const POLL_ACTIVE_MS = 16;
export const POLL_IDLE_MIN_MS = 60;
export const POLL_IDLE_MAX_MS = 400;
export const POLL_HIDDEN_MS = 1000;
export const POLL_ERROR_MAX_MS = 5000;

export class OutputPoller {
  /**
   * @param {{
   *   read:(cursor:number, signal?:AbortSignal)=>Promise<{cursor:number,reset:boolean,data:string}>,
   *   onData:(data:string, info:{reset:boolean, first:boolean, cursor:number})=>void,
   *   onError?:(error:unknown, attempt:number)=>boolean|void,
   *   isHidden?:()=>boolean,
   *   timers?:object,
   * }} options onError returning false stops the poller.
   */
  constructor({ read, onData, onError = () => {}, isHidden = () => false, timers = realTimers, cursor = 0 }) {
    Object.assign(this, { read, onData, onError, isHidden, timers });
    this.cursor = cursor;
    this.first = true;
    this.idle = POLL_IDLE_MIN_MS;
    this.errors = 0;
    this.timer = null;
    this.stopped = true;
    this.controller = null;
    this.drainThenStop = false;
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.schedule(0);
  }

  stop() {
    this.stopped = true;
    if (this.timer !== null) this.timers.clearTimeout(this.timer);
    this.timer = null;
    this.controller?.abort();
    this.controller = null;
  }

  /** Read sooner, e.g. right after sending input. */
  poke() {
    if (this.stopped || this.controller) return;
    this.idle = POLL_IDLE_MIN_MS;
    this.schedule(0);
  }

  /** Keep reading until a read returns no data, then stop (process exited). */
  finish() {
    this.drainThenStop = true;
    this.poke();
  }

  schedule(ms) {
    if (this.timer !== null) this.timers.clearTimeout(this.timer);
    this.timer = this.timers.setTimeout(() => { this.timer = null; this.tick(); }, ms);
  }

  async tick() {
    if (this.stopped || this.controller) return;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const marker = controller ?? { abort() {} };
    this.controller = marker;
    let next;
    try {
      const reply = await this.read(this.cursor, controller?.signal);
      if (this.stopped) return;
      this.errors = 0;
      const data = typeof reply?.data === 'string' ? reply.data : '';
      const reset = reply?.reset === true;
      const first = this.first;
      this.first = false;
      if (Number.isFinite(reply?.cursor)) this.cursor = reply.cursor;
      if (data || reset) this.onData(data, { reset, first, cursor: this.cursor });
      if (data) {
        this.idle = POLL_IDLE_MIN_MS;
        next = POLL_ACTIVE_MS;
      } else if (this.drainThenStop) {
        this.controller = null;
        this.stop();
        return;
      } else {
        next = this.isHidden() ? POLL_HIDDEN_MS : this.idle;
        this.idle = Math.min(POLL_IDLE_MAX_MS, Math.round(this.idle * 1.5));
      }
    } catch (error) {
      if (this.stopped) return;
      this.errors++;
      if (this.onError(error, this.errors) === false) {
        this.controller = null;
        this.stop();
        return;
      }
      next = Math.min(POLL_ERROR_MAX_MS, 250 * 2 ** Math.min(this.errors, 5));
    } finally {
      if (this.controller === marker) this.controller = null;
    }
    if (!this.stopped) this.schedule(next);
  }
}
