// Incremental reader for a live capture byte stream: `tcpdump -w -` (classic pcap: LE/BE,
// micro/nano magic, linktype, snaplen) or `dumpcap -w -` (pcapng: several sections and IDBs,
// if_tsresol). Chunk boundaries do not matter: bytes are buffered until the next whole block is
// present, then the bounded PcapNgReader (pcapng.mjs) parses exactly that block, so stream and
// file parsing share one validator. New in the JS port (no Rust original).
//
// Packet = { linktype, tsNs: bigint, data: Uint8Array, origLen, interfaceId }.
// A malformed or over-limit block puts the reader into an error state (`error`, a PcapNgError)
// instead of throwing; a stream that ends inside a block is `truncated`. Both are terminal.

import { MAX_BLOCK_BYTES, MAX_PACKET_BYTES, PcapNgError, PcapNgReader } from './pcapng.mjs';

const isShb = (b, s) => b[s] === 0x0a && b[s + 1] === 0x0d && b[s + 2] === 0x0d && b[s + 3] === 0x0a;
const u32 = (b, s, le) => (le
  ? b[s] | (b[s + 1] << 8) | (b[s + 2] << 16) | (b[s + 3] << 24)
  : (b[s] << 24) | (b[s + 1] << 16) | (b[s + 2] << 8) | b[s + 3]) >>> 0;

/** Classic pcap magic -> little endian? (null when not pcap). */
function pcapEndian(b, s) {
  const m = (b[s] << 24 | b[s + 1] << 16 | b[s + 2] << 8 | b[s + 3]) >>> 0;
  if (m === 0xd4c3b2a1 || m === 0x4d3cb2a1) return true;
  if (m === 0xa1b2c3d4 || m === 0xa1b23c4d) return false;
  return null;
}

export class CaptureStreamReader {
  #buf = new Uint8Array(4096);
  #start = 0;
  #end = 0;
  #reader;
  #limit;
  #format = null; // 'pcap' | 'pcapng' | null
  #le = null; // byte order of the classic file or of the current pcapng section
  #pcapHeader = false; // classic file header consumed
  #linktypes = []; // by interface id, current section
  #error = null;
  #truncated = false;
  #ended = false;

  /** `blockLimit`: per-block ceiling, 28..=MAX_BLOCK_BYTES (throws PcapNgError otherwise). */
  constructor({ blockLimit = MAX_BLOCK_BYTES } = {}) {
    const source = {
      read: target => {
        const n = Math.min(target.length, this.#end - this.#start);
        target.set(this.#buf.subarray(this.#start, this.#start + n));
        this.#start += n;
        return n;
      },
    };
    this.#reader = PcapNgReader.withBlockLimit(source, blockLimit);
    this.#limit = blockLimit;
  }

  /** 'pcap' | 'pcapng' once the magic is recognized, else null. */
  get format() { return this.#format; }
  /** PcapNgError that stopped the stream, or null. */
  get error() { return this.#error; }
  /** True when end() came inside a block (or the file header). */
  get truncated() { return this.#truncated; }
  get ended() { return this.#ended; }
  /** Interfaces of the current section (pcap: the single file header interface). */
  get interfaces() { return this.#reader.interfaces(); }
  /** Bytes of the stream that formed complete, valid blocks. */
  get offset() { return this.#reader.lastGoodOffset(); }

  /** Feed bytes; returns the packets completed by them. Ignored after end() or an error. */
  push(chunk) {
    if (this.#ended || this.#error) return [];
    if (!(chunk instanceof Uint8Array || chunk instanceof ArrayBuffer)) throw new TypeError('push() takes bytes');
    const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    this.#append(bytes);
    return this.#drain();
  }

  /** End of stream. Returns the remaining packets (always whole blocks, so none are left). */
  end() {
    if (this.#ended) return [];
    this.#ended = true;
    if (!this.#error && this.#end > this.#start) this.#truncated = true;
    this.#buf = new Uint8Array(0);
    this.#start = this.#end = 0;
    return [];
  }

  #append(bytes) {
    if (bytes.length === 0) return;
    if (this.#end + bytes.length > this.#buf.length) {
      const pending = this.#end - this.#start;
      if (pending + bytes.length <= this.#buf.length && this.#start > 0) {
        this.#buf.copyWithin(0, this.#start, this.#end);
      } else {
        const next = new Uint8Array(Math.max(this.#buf.length * 2, pending + bytes.length));
        next.set(this.#buf.subarray(this.#start, this.#end));
        this.#buf = next;
      }
      this.#start = 0;
      this.#end = pending;
    }
    this.#buf.set(bytes, this.#end);
    this.#end += bytes.length;
  }

  #drain() {
    const out = [];
    while (this.#end > this.#start) {
      if (this.#end - this.#start < this.#need()) break;
      let block;
      try {
        block = this.#reader.nextBlock();
      } catch (err) {
        if (!(err instanceof PcapNgError)) throw err;
        this.#error = err;
        break;
      }
      if (block === null) break;
      if (block.type === 'section') this.#linktypes = [];
      else if (block.type === 'interface') {
        this.#linktypes[block.id] = block.interface.linktype;
        if (this.#format === 'pcap') this.#pcapHeader = true;
      }
      else if (block.type === 'packet') {
        const p = block.packet;
        out.push({ linktype: this.#linktypes[p.interfaceId], tsNs: p.tsNs, data: p.data, origLen: p.origlen, interfaceId: p.interfaceId });
      }
    }
    if (this.#start === this.#end) this.#start = this.#end = 0;
    return out;
  }

  // Bytes the reader consumes for its next block, judged from the buffered header. When the
  // header already makes the block invalid (over the limit, bad length or magic) only the
  // header is required: the reader rejects it before reading further, so an error never
  // waits for bytes that will not come, and a valid block is never read short.
  #need() {
    const b = this.#buf, s = this.#start, avail = this.#end - s;
    if (this.#format === null) {
      if (avail < 4) return 4;
      if (isShb(b, s)) this.#format = 'pcapng';
      else {
        this.#le = pcapEndian(b, s);
        if (this.#le === null) return 4; // unknown magic: the reader reports it
        this.#format = 'pcap';
      }
    }
    if (this.#format === 'pcap') {
      if (!this.#pcapHeader) return 24; // magic + 20-byte file header
      if (avail < 16) return 16;
      const n = u32(b, s + 8, this.#le);
      return n <= MAX_PACKET_BYTES && n + 16 <= this.#limit ? 16 + n : 16;
    }
    if (avail < 8) return 8;
    if (isShb(b, s)) {
      if (avail < 12) return 12;
      const bom = u32(b, s + 8, false);
      if (bom === 0x4d3c2b1a) this.#le = true;
      else if (bom === 0x1a2b3c4d) this.#le = false;
      else return 12;
      const n = u32(b, s + 4, this.#le);
      return n <= this.#limit && n >= 28 && n % 4 === 0 ? n : 12;
    }
    if (this.#le === null) return 8;
    const n = u32(b, s + 4, this.#le);
    return n <= this.#limit && n >= 12 && n % 4 === 0 ? n : 8;
  }
}
