// Bounded output retention with a monotonic cursor.
//
// The cursor counts UTF-16 code units of decoded terminal text since the pane started.
// Transports decode bytes with a streaming UTF-8 decoder, so a character split across
// reads arrives whole and invalid bytes (for example a raw 8-bit CSI from a UART) become
// U+FFFD. When retention trims the head it cuts after a newline where it can, and never
// inside a surrogate pair, so a reader that resets starts on a clean boundary.
//
// A UART pane also keeps the bytes themselves (ByteBuffer). Its cursor counts bytes received
// since the pane started, so it is a different number from the text cursor. Retention drops
// exactly the oldest bytes. A reconnect is a position in the bytes (gap), not a reset.

import { StringDecoder } from 'node:string_decoder';

export const DEFAULT_RETAIN = 1 << 20; // code units kept per pane, and bytes per UART pane
export const MAX_WAITERS_PER_PANE = 16; // per buffer
export const MAX_WAITERS = 256;
let waiting = 0; // across all panes, text and byte buffers together
const NEWLINE_SEARCH = 8192;
const BLOCK = 64 * 1024; // bytes are stored in blocks of this size

export function utf8Decoder() {
  const decoder = new StringDecoder('utf8');
  return { write: bytes => decoder.write(bytes), end: () => decoder.end() };
}

// What both buffers share: the cursor rules and the waiting. A subclass has `start` and `end`.
class RetainedBuffer {
  #waiters = new Set();

  constructor(retain = DEFAULT_RETAIN) {
    this.retain = Math.max(1024, retain);
  }

  // Where a read from `cursor` starts. A cursor before the retained start or past the end
  // resets the reader to the retained start.
  position(cursor) {
    if (Number.isSafeInteger(cursor) && cursor >= this.start && cursor <= this.end) return { from: cursor, reset: false };
    return { from: this.start, reset: cursor !== 0 || this.start !== 0 };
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

export class OutputBuffer extends RetainedBuffer {
  #text = '';
  #start = 0; // cursor of #text[0]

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

  // Read from `cursor` (see position).
  read(cursor, limit = Infinity) {
    const { from, reset } = this.position(cursor);
    let data = this.#text.slice(from - this.#start);
    if (data.length > limit) {
      let size = limit;
      const code = data.charCodeAt(size - 1);
      if (code >= 0xd800 && code <= 0xdbff) size -= 1;
      data = data.slice(0, size);
    }
    return { cursor: from + data.length, reset, data };
  }
}

// The raw bytes of a UART pane, copied into a ring of fixed blocks: an append writes only what
// arrived, and dropping the oldest bytes or gaps moves nothing that stays, however much is kept.
export class ByteBuffer extends RetainedBuffer {
  #blocks = []; // by #slot; filled one by one, then reused
  #start = 0;
  #end = 0;
  #firstGap = null; // { at, next } in ascending order, each within start..end
  #lastGap = null;

  get start() { return this.#start; }
  get end() { return this.#end; }

  append(bytes) {
    if (!bytes.length) return;
    for (let at = 0; at < bytes.length;) {
      const offset = this.#end % BLOCK;
      const slot = this.#slot(this.#end);
      const block = this.#blocks[slot] ??= Buffer.allocUnsafeSlow(BLOCK);
      const part = bytes.subarray(at, at + BLOCK - offset);
      block.set(part, offset);
      at += part.length;
      this.#end += part.length;
    }
    this.#start = Math.max(this.#start, this.#end - this.retain);
    while (this.#firstGap && this.#firstGap.at < this.#start) this.#firstGap = this.#firstGap.next;
    if (!this.#firstGap) this.#lastGap = null;
    this.wakeAll();
  }

  // The slot of the block that holds the byte at `cursor`. The retained bytes touch at most one
  // block more than they fill, so a block that takes over a slot replaces one already dropped.
  #slot(cursor) {
    return Math.floor(cursor / BLOCK) % (Math.ceil(this.retain / BLOCK) + 1);
  }

  // The connection was replaced here: the bytes before this position came from the old one, the
  // bytes from it on come from the new one. It wakes nobody.
  gap() {
    if (this.#lastGap?.at === this.#end) return;
    const gap = { at: this.#end, next: null };
    if (this.#lastGap) this.#lastGap.next = gap;
    else this.#firstGap = gap;
    this.#lastGap = gap;
  }

  // Read from `cursor` (see position). `gaps` are the reconnects at from <= N < the new cursor, so
  // a reader that follows the cursor gets each once, together with the first byte after it.
  read(cursor, limit = Infinity) {
    const { from, reset } = this.position(cursor);
    const to = Math.min(this.#end, from + limit);
    const parts = [];
    for (let at = from; at < to;) {
      const offset = at % BLOCK;
      const size = Math.min(BLOCK - offset, to - at);
      parts.push(this.#blocks[this.#slot(at)].subarray(offset, offset + size));
      at += size;
    }
    const gaps = [];
    for (let gap = this.#firstGap; gap && gap.at < to; gap = gap.next) if (gap.at >= from) gaps.push(gap.at);
    return { cursor: to, reset, gaps, data: Buffer.concat(parts) };
  }
}
