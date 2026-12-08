// Bounded output retention with a monotonic cursor.
//
// The cursor counts UTF-16 code units of decoded terminal text since the pane started.
// Transports decode bytes with a streaming UTF-8 decoder, so a character split across
// reads arrives whole and invalid bytes (for example a raw 8-bit CSI from a UART) become
// U+FFFD. When retention trims the head it cuts after a newline where it can, and never
// inside a surrogate pair, so a reader that resets starts on a clean boundary.

import { StringDecoder } from 'node:string_decoder';

export const DEFAULT_RETAIN = 1 << 20; // code units kept per pane
export const MAX_WAITERS_PER_PANE = 16;
export const MAX_WAITERS = 256;
let waiting = 0; // across all panes
const NEWLINE_SEARCH = 8192;

export function utf8Decoder() {
  const decoder = new StringDecoder('utf8');
  return { write: bytes => decoder.write(bytes), end: () => decoder.end() };
}

export class OutputBuffer {
  #text = '';
  #start = 0; // cursor of #text[0]
  #waiters = new Set();

  constructor(retain = DEFAULT_RETAIN) {
    this.retain = Math.max(1024, retain);
  }

  get start() { return this.#start; }
  get end() { return this.#start + this.#text.length; }

  append(text) {
    if (!text) return;
    this.#text += text;
    if (this.#text.length > this.retain) this.#trim();
    this.wakeAll();
  }

  #trim() {
    let cut = this.#text.length - this.retain;
    const newline = this.#text.indexOf('\n', cut);
    if (newline !== -1 && newline - cut < NEWLINE_SEARCH && newline + 1 < this.#text.length) cut = newline + 1;
    const code = this.#text.charCodeAt(cut);
    if (code >= 0xdc00 && code <= 0xdfff) cut += 1;
    this.#text = this.#text.slice(cut);
    this.#start += cut;
  }

  // Read from `cursor`. A cursor before the retained start or past the end resets the
  // reader to the retained start.
  read(cursor, limit = Infinity) {
    let from = cursor;
    let reset = false;
    if (!Number.isSafeInteger(from) || from < this.#start || from > this.end) {
      reset = from !== 0 || this.#start !== 0;
      from = this.#start;
    }
    let data = this.#text.slice(from - this.#start);
    if (data.length > limit) {
      let size = limit;
      const code = data.charCodeAt(size - 1);
      if (code >= 0xd800 && code <= 0xdbff) size -= 1;
      data = data.slice(0, size);
    }
    return { cursor: from + data.length, reset, data };
  }

  // Resolve once output past `cursor` exists, `ms` passes or `signal` aborts. Past the
  // waiter limits the call resolves at once and the client simply polls again.
  wait(cursor, ms, signal) {
    if (cursor !== this.end || ms <= 0 || signal?.aborted) return Promise.resolve();
    if (this.#waiters.size >= MAX_WAITERS_PER_PANE || waiting >= MAX_WAITERS) return Promise.resolve();
    waiting += 1;
    return new Promise(resolve => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        waiting -= 1;
        clearTimeout(timer);
        this.#waiters.delete(done);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.#waiters.add(done);
      signal?.addEventListener('abort', done, { once: true });
    });
  }

  wakeAll() {
    for (const wake of [...this.#waiters]) wake();
  }
}
