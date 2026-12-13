// Bounded, streaming pcapng/pcap IO and the canonical nanosecond `pcap-epb/1` codec.
// Port of loom-eth-pcapng/src/{lib,wire,reader,writer}.rs (e51cff4^).
//
// The reader pulls from a synchronous byte source (a Uint8Array, or `{ read(target) -> n }`
// where 0 means end of input); the writer hands each finished block to a sink callback or
// collects them. Offsets are absolute byte offsets; `lastGoodOffset` is the end of the last
// completely validated block (the recoverable file prefix).
//
// Value model: section indexes, timestamps (ns and ticks), `LoomMeta.seq` and `ifDrop` are
// bigint; u16/u32 header fields (linktype, snaplen, interfaceId, caplen, origlen) are numbers.
// Errors are thrown as PcapNgError (Rust returns `Result`); the reader never throws anything
// else for any input bytes.

import { readSync } from 'node:fs';

/** Hard/default block ceiling; reject before allocating a block. Callers may lower it. */
export const MAX_BLOCK_BYTES = 1024 * 1024;
/** Per-section IDB ceiling; reject additional interfaces. */
export const MAX_INTERFACES = 256;
/** Packet byte ceiling; reject rather than truncate implicitly. */
export const MAX_PACKET_BYTES = MAX_BLOCK_BYTES - 32;
/** Per-block comment ceiling; reject additional comments. */
export const MAX_COMMENTS = 64;
/** Per-comment UTF-8 byte ceiling; reject before copying. */
export const MAX_COMMENT_BYTES = 4096;
/** Interface name byte ceiling; reject before copying. */
export const MAX_NAME_BYTES = 255;
/** Request-id byte ceiling; reject rather than truncate metadata. */
export const MAX_REQUEST_BYTES = 512;
/** Bounded option visitor count; reject oversized option lists including unknown options. */
export const MAX_OPTIONS = 1024;

const U32_MAX = 0xffff_ffff;
const U64_MAX = 0xffff_ffff_ffff_ffffn;
const U128_MAX = (1n << 128n) - 1n;
const NS = 1_000_000_000n;

const SHB = 0x0a0d0d0a;
const IDB = 1;
const EPB = 6;
const ISB = 5;

// ---------------------------------------------------------------------------------------------
// Errors

export const ErrorKind = Object.freeze({ Io: 'io', Truncated: 'truncated', Invalid: 'invalid', Limit: 'limit' });

/** `kind` is an ErrorKind; `why` the static reason (null for io/truncated). */
export class PcapNgError extends Error {
  constructor(kind, why = null, options = undefined) {
    super('', options);
    this.name = 'PcapNgError';
    this.kind = kind;
    this.why = why;
    this.offset = 0;
    this.lastGoodOffset = 0;
    this.#render();
  }
  static invalid(why) { return new PcapNgError(ErrorKind.Invalid, why); }
  static limit(why) { return new PcapNgError(ErrorKind.Limit, why); }
  static io(cause) { return new PcapNgError(ErrorKind.Io, null, { cause }); }
  /** Stamp the reader position; the message follows (Rust Display). */
  at(offset, lastGoodOffset) {
    this.offset = offset;
    this.lastGoodOffset = lastGoodOffset;
    this.#render();
    return this;
  }
  // Rust: `{kind:?} at {offset}, valid prefix {last_good_offset}`.
  #render() {
    const kind = this.kind === ErrorKind.Truncated ? 'Truncated'
      : this.kind === ErrorKind.Io ? 'Io(' + JSON.stringify(String(this.cause?.message ?? this.cause)) + ')'
        : (this.kind === ErrorKind.Invalid ? 'Invalid' : 'Limit') + '(' + JSON.stringify(this.why) + ')';
    this.message = kind + ' at ' + this.offset + ', valid prefix ' + this.lastGoodOffset;
  }
}

// ---------------------------------------------------------------------------------------------
// Small byte helpers

const padded = n => n + ((4 - (n % 4)) % 4);

const encoder = new TextEncoder();
const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** UTF-8 bytes of a JS string; lone surrogates have no UTF-8 form (Rust strings cannot hold them). */
function utf8(s) {
  if (typeof s !== 'string' || !s.isWellFormed()) throw PcapNgError.invalid('invalid UTF-8');
  return encoder.encode(s);
}
const utf8Len = s => (s.isWellFormed() ? encoder.encode(s).length : Infinity);

const isU = (v, max) => Number.isInteger(v) && v >= 0 && v <= max;
const isBig = (v, max) => typeof v === 'bigint' && v >= 0n && v <= max;

function view(bytes) {
  if (bytes instanceof Uint8Array) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  throw new TypeError('expected a Uint8Array');
}

const Endian = Object.freeze({
  Le: { le: true },
  Be: { le: false },
});
function u16(e, s, off = 0) {
  if (off + 2 > s.length) throw PcapNgError.invalid('short u16');
  return e.le ? s[off] | (s[off + 1] << 8) : (s[off] << 8) | s[off + 1];
}
function u32(e, s, off = 0) {
  if (off + 4 > s.length) throw PcapNgError.invalid('short u32');
  return (e.le
    ? s[off] | (s[off + 1] << 8) | (s[off + 2] << 16) | (s[off + 3] << 24)
    : (s[off] << 24) | (s[off + 1] << 16) | (s[off + 2] << 8) | s[off + 3]) >>> 0;
}
function u64(e, s, off = 0) {
  if (off + 8 > s.length) throw PcapNgError.invalid('short u64');
  const a = BigInt(u32(e, s, off)), b = BigInt(u32(e, s, off + 4));
  return e.le ? (b << 32n) | a : (a << 32n) | b;
}

/** Growable little-endian byte buffer (Rust `Vec<u8>` with `extend(to_le_bytes)`). */
class ByteVec {
  constructor(capacity = 64) { this.buf = new Uint8Array(capacity); this.length = 0; }
  #reserve(n) {
    if (this.length + n <= this.buf.length) return;
    const next = new Uint8Array(Math.max(this.buf.length * 2, this.length + n));
    next.set(this.buf.subarray(0, this.length));
    this.buf = next;
  }
  bytes(b) { this.#reserve(b.length); this.buf.set(b, this.length); this.length += b.length; }
  zeros(n) { this.#reserve(n); this.buf.fill(0, this.length, this.length + n); this.length += n; }
  u16(n) { this.#reserve(2); this.buf[this.length++] = n & 0xff; this.buf[this.length++] = (n >>> 8) & 0xff; }
  u32(n) { this.u16(n & 0xffff); this.u16((n >>> 16) & 0xffff); }
  u64(n) { this.u32(Number(n & 0xffff_ffffn)); this.u32(Number((n >> 32n) & 0xffff_ffffn)); }
  view() { return this.buf.subarray(0, this.length); }
}

// ---------------------------------------------------------------------------------------------
// Timestamp resolution

/** pcapng `if_tsresol`: 10^-exp (decimal) or 2^-exp (binary) seconds per tick. */
export class TimestampResolution {
  constructor(kind, exp) {
    if ((kind !== 'decimal' && kind !== 'binary') || !isU(exp, 0xff)) {
      throw new RangeError('TimestampResolution(decimal|binary, u8)');
    }
    this.kind = kind;
    this.exp = exp;
    Object.freeze(this);
  }
  static decimal(n) { return new TimestampResolution('decimal', n); }
  static binary(n) { return new TimestampResolution('binary', n); }
  static fromByte(n) {
    return n & 128 ? TimestampResolution.binary(n & 127) : TimestampResolution.decimal(n);
  }
  /** The `if_tsresol` option byte. */
  byte() {
    if (this.exp >= 128) throw PcapNgError.invalid('timestamp resolution exponent');
    return this.kind === 'decimal' ? this.exp : 128 | this.exp;
  }
  /** Ticks per second, or null when it does not fit u128. */
  denominator() {
    const den = (this.kind === 'decimal' ? 10n : 2n) ** BigInt(this.exp);
    return den > U128_MAX ? null : den;
  }
  equals(other) { return other instanceof TimestampResolution && other.kind === this.kind && other.exp === this.exp; }
  /**
   * Interpret pcapng ticks (u64 bigint) with floor-to-nanosecond rounding for finer resolutions.
   * bigint (Rust u128) preserves even the full u64 microsecond timestamp domain.
   */
  toNs(ticks) {
    const den = this.denominator();
    return den === null ? 0n : (BigInt(ticks) * NS) / den;
  }
  /** Nanoseconds -> ticks; rejects overflow and any loss of precision. */
  ticks(ns) {
    this.byte();
    if (!isBig(ns, U128_MAX)) throw PcapNgError.invalid('timestamp overflow');
    const den = this.denominator();
    if (den === null) throw PcapNgError.invalid('timestamp resolution too fine for writing');
    const whole = (ns / NS) * den;
    const frac = (ns % NS) * den;
    if (whole > U128_MAX || frac > U128_MAX) throw PcapNgError.invalid('timestamp overflow');
    if (frac % NS !== 0n) throw PcapNgError.invalid('timestamp loses precision');
    const sum = whole + frac / NS;
    if (sum > U128_MAX) throw PcapNgError.invalid('timestamp overflow');
    if (sum > U64_MAX) throw PcapNgError.invalid('timestamp exceeds u64 ticks');
    return sum;
  }
  /** serde's externally tagged enum form: `{"Decimal":9}`. */
  toJSON() { return { [this.kind === 'decimal' ? 'Decimal' : 'Binary']: this.exp }; }
  static MICRO = TimestampResolution.decimal(6);
  static NANO = TimestampResolution.decimal(9);
}

// ---------------------------------------------------------------------------------------------
// Interfaces, session header, metadata, packets (plain objects + Rust associated functions)

/** Interface: `{ linktype: u16, snaplen: u32, name: string, tsresol: TimestampResolution }`. */
export const Interface = Object.freeze({
  validate(i) {
    // JS: the Rust field types are checked here so nothing out of range is ever written.
    if (!i || !isU(i.linktype, 0xffff) || !isU(i.snaplen, U32_MAX) || !(i.tsresol instanceof TimestampResolution)) {
      throw PcapNgError.invalid('interface fields');
    }
    if (utf8(i.name).length > MAX_NAME_BYTES) throw PcapNgError.limit('interface name');
    i.tsresol.byte();
  },
});

/** SessionHeader: `{ interfaces: Interface[] }`. */
export const SessionHeader = Object.freeze({
  validate(h) {
    if (!h || !Array.isArray(h.interfaces)) throw PcapNgError.invalid('session header');
    if (h.interfaces.length > MAX_INTERFACES) throw PcapNgError.limit('interfaces');
    for (const i of h.interfaces) Interface.validate(i);
  },
});

export const Direction = Object.freeze({ Rx: 'rx', Tx: 'tx' });
export const Origin = Object.freeze({ Agent: 'agent', User: 'user', Script: 'script' });
const DIRECTIONS = new Set(Object.values(Direction));
const ORIGINS = new Set(Object.values(Origin));

// Rust `char::is_whitespace` (Unicode White_Space); JS `\s` differs (adds U+FEFF, lacks U+0085).
const WHITESPACE = /[\t-\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/u;
const validReq = v => v !== '' && utf8Len(v) <= MAX_REQUEST_BYTES && !WHITESPACE.test(v);

/** LoomMeta: `{ seq: bigint(u64), dir: 'rx'|'tx', req: string|null, org: 'agent'|'user'|'script' }`. */
export const LoomMeta = Object.freeze({
  toComment(m) {
    if (!m || !isBig(m.seq, U64_MAX) || !DIRECTIONS.has(m.dir) || !ORIGINS.has(m.org)) {
      throw PcapNgError.invalid('loom metadata fields');
    }
    const req = m.req ?? null;
    if (req !== null && (typeof req !== 'string' || !validReq(req))) {
      throw PcapNgError.invalid('request id must be nonempty and whitespace-free');
    }
    let out = 'loom1 seq=' + m.seq + ' dir=' + m.dir + ' org=' + m.org;
    if (req !== null) out += ' req=' + req;
    return out;
  },
  /** Malformed/unknown-version comments remain ordinary user comments, never attribution. */
  fromComment(s) {
    if (typeof s !== 'string' || utf8Len(s) > MAX_COMMENT_BYTES || !s.startsWith('loom1 ')) return null;
    let seq = null, dir = null, req = null, org = null;
    for (const part of s.slice(6).split(' ')) {
      const eq = part.indexOf('=');
      if (eq < 0) return null;
      const k = part.slice(0, eq), v = part.slice(eq + 1);
      if (k === 'seq' && seq === null) {
        // Rust `u64::from_str`: optional '+', ASCII digits, no overflow.
        if (!/^\+?[0-9]+$/.test(v)) return null;
        const n = BigInt(v.replace(/^\+/, ''));
        if (n > U64_MAX) return null;
        seq = n;
      } else if (k === 'dir' && dir === null) {
        if (!DIRECTIONS.has(v)) return null;
        dir = v;
      } else if (k === 'org' && org === null) {
        if (!ORIGINS.has(v)) return null;
        org = v;
      } else if (k === 'req' && req === null && validReq(v)) {
        req = v;
      } else {
        return null;
      }
    }
    if (seq === null || dir === null || org === null) return null;
    return { seq, dir, req, org };
  },
});

/**
 * Packet: `{ interfaceId, sectionIndex: bigint, tsNs: bigint, caplen, origlen, data: Uint8Array,
 * comments: string[], meta: LoomMeta|null }`. User comments; successfully parsed loom1 metadata is
 * held separately in `meta`.
 */
export const Packet = Object.freeze({
  default() {
    return { interfaceId: 0, sectionIndex: 0n, tsNs: 0n, caplen: 0, origlen: 0, data: new Uint8Array(0), comments: [], meta: null };
  },
  validate(p) {
    if (!p || !isU(p.interfaceId, U32_MAX) || !isU(p.caplen, U32_MAX) || !isU(p.origlen, U32_MAX)
      || !(p.data instanceof Uint8Array) || !Array.isArray(p.comments)) {
      throw PcapNgError.invalid('packet fields');
    }
    if (p.data.length > MAX_PACKET_BYTES) throw PcapNgError.limit('packet bytes');
    if (p.caplen !== p.data.length || p.caplen > p.origlen) throw PcapNgError.invalid('caplen/data/origlen mismatch');
    const meta = p.meta ?? null;
    if (p.comments.length + (meta !== null ? 1 : 0) > MAX_COMMENTS) throw PcapNgError.limit('comments');
    for (const c of p.comments) {
      if (utf8(c).length > MAX_COMMENT_BYTES) throw PcapNgError.limit('comment bytes');
      if (LoomMeta.fromComment(c) !== null) throw PcapNgError.invalid('reserved loom1 comment; use meta');
    }
    if (meta !== null) LoomMeta.toComment(meta);
  },
});

// InterfaceStatistics: `{ interfaceId, tsNs: bigint, ifDrop: bigint|null }`.
// Block: { type: 'section', index } | { type: 'interface', id, interface } | { type: 'packet', packet }
//      | { type: 'statistics', statistics } | { type: 'unknown', blockType }.

// ---------------------------------------------------------------------------------------------
// Wire format

/** Walk an option list; `visit(code, data)` for each option before opt_endofopt. */
function options(bytes, e, visit) {
  let off = 0;
  let count = 0;
  while (off < bytes.length) {
    if (bytes.length - off < 4) throw PcapNgError.invalid('short option header');
    count += 1;
    if (count > MAX_OPTIONS) throw PcapNgError.limit('options');
    const code = u16(e, bytes, off);
    const n = u16(e, bytes, off + 2);
    off += 4;
    if (code === 0) {
      if (n !== 0 || bytes.subarray(off).some(b => b !== 0)) throw PcapNgError.invalid('end option');
      return;
    }
    if (n > bytes.length - off) throw PcapNgError.invalid('short option data');
    if (padded(n) > bytes.length - off) throw PcapNgError.invalid('short option padding');
    visit(code, bytes.subarray(off, off + n));
    off += padded(n);
  }
}

function text(s, max) {
  if (s.length > max) throw PcapNgError.limit('text bytes');
  try {
    return strictUtf8.decode(s);
  } catch {
    throw PcapNgError.invalid('invalid UTF-8');
  }
}

function parseEpb(body, e, resolution, section) {
  if (body.length < 20) throw PcapNgError.invalid('short EPB');
  const caplen = u32(e, body, 12);
  const origlen = u32(e, body, 16);
  if (caplen > origlen) throw PcapNgError.invalid('caplen exceeds origlen');
  const n = caplen;
  if (n > MAX_PACKET_BYTES) throw PcapNgError.limit('packet bytes');
  if (padded(n) > body.length - 20) throw PcapNgError.invalid('short EPB packet');
  const ticks = (BigInt(u32(e, body, 4)) << 32n) | BigInt(u32(e, body, 8));
  const packet = {
    interfaceId: u32(e, body),
    sectionIndex: section,
    tsNs: resolution.toNs(ticks),
    caplen,
    origlen,
    data: body.slice(20, 20 + n),
    comments: [],
    meta: null,
  };
  let count = 0;
  options(body.subarray(20 + padded(n)), e, (code, data) => {
    if (code !== 1) return;
    count += 1;
    if (count > MAX_COMMENTS) throw PcapNgError.limit('comments');
    const s = text(data, MAX_COMMENT_BYTES);
    const meta = LoomMeta.fromComment(s);
    if (meta !== null) {
      if (packet.meta !== null) throw PcapNgError.invalid('duplicate Loom metadata');
      packet.meta = meta;
    } else {
      packet.comments.push(s);
    }
  });
  return packet;
}

function appendOption(out, code, data) {
  if (data.length > 0xffff) throw PcapNgError.limit('option bytes');
  if (out.length + 4 + padded(data.length) > MAX_BLOCK_BYTES - 12) throw PcapNgError.limit('block bytes');
  out.u16(code);
  out.u16(data.length);
  out.bytes(data);
  out.zeros(padded(data.length) - data.length);
}

function blockBytes(kind, body) {
  const n = body.length + 12;
  if (n > MAX_BLOCK_BYTES || n % 4 !== 0) throw PcapNgError.limit('block bytes/alignment');
  const out = new ByteVec(n);
  out.u32(kind);
  out.u32(n);
  out.bytes(body);
  out.u32(n);
  return out.view();
}

function epbBytes(p, resolution) {
  Packet.validate(p);
  const ticks = resolution.ticks(p.tsNs);
  const comments = p.comments.map(utf8);
  const meta = p.meta == null ? null : utf8(LoomMeta.toComment(p.meta));
  let n = 20 + padded(p.data.length) + 4;
  for (const c of comments) n += 4 + padded(c.length);
  if (meta !== null) n += 4 + padded(meta.length);
  if (n + 12 > MAX_BLOCK_BYTES) throw PcapNgError.limit('EPB block bytes');
  const body = new ByteVec(n);
  for (const v of [p.interfaceId, Number(ticks >> 32n), Number(ticks & 0xffff_ffffn), p.caplen, p.origlen]) body.u32(v);
  body.bytes(p.data);
  body.zeros(padded(p.data.length) - p.data.length);
  for (const c of comments) appendOption(body, 1, c);
  if (meta !== null) appendOption(body, 1, meta);
  appendOption(body, 0, new Uint8Array(0));
  return blockBytes(EPB, body.view());
}

// ---------------------------------------------------------------------------------------------
// Reader

function cursor(bytes) {
  let pos = 0;
  return {
    read(target) {
      const n = Math.min(target.length, bytes.length - pos);
      target.set(bytes.subarray(pos, pos + n));
      pos += n;
      return n;
    },
  };
}

/** A synchronous byte source over an open file descriptor (for `new PcapNgReader(fdSource(fd))`). */
export const fdSource = fd => ({ read: target => readSync(fd, target, 0, target.length, null) });

const PCAP_MAGIC = [
  [[0xd4, 0xc3, 0xb2, 0xa1], Endian.Le, TimestampResolution.MICRO],
  [[0xa1, 0xb2, 0xc3, 0xd4], Endian.Be, TimestampResolution.MICRO],
  [[0x4d, 0x3c, 0xb2, 0xa1], Endian.Le, TimestampResolution.NANO],
  [[0xa1, 0xb2, 0x3c, 0x4d], Endian.Be, TimestampResolution.NANO],
];
const SHB_MAGIC = [0x0a, 0x0d, 0x0d, 0x0a];
const sameBytes = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Reads classic pcap (LE/BE, micro/nano) and pcapng (any section endianness). Every block is
 * bounded by the block limit before it is allocated; after an error or the end it is fused.
 */
export class PcapNgReader {
  #reader;
  #format = null; // { ng: true, e: Endian|null } | { ng: false, e, res }
  #interfaces = [];
  #section = 0n;
  #seenSection = false;
  #offset = 0;
  #lastGood = 0;
  #limit = MAX_BLOCK_BYTES;
  #done = false;

  /** `source`: Uint8Array/ArrayBuffer, or `{ read(target: Uint8Array) -> bytes read, 0 at end }`. */
  constructor(source) {
    if (source instanceof Uint8Array || source instanceof ArrayBuffer) this.#reader = cursor(view(source));
    else if (source && typeof source.read === 'function') this.#reader = source;
    else throw new TypeError('PcapNgReader needs a Uint8Array or a { read(target) } source');
  }
  static withBlockLimit(source, limit) {
    if (!Number.isInteger(limit) || limit < 28 || limit > MAX_BLOCK_BYTES) {
      throw PcapNgError.limit('block limit must be 28..=1 MiB');
    }
    const r = new PcapNgReader(source);
    r.#limit = limit;
    return r;
  }
  interfaces() { return this.#interfaces.slice(); }
  sectionIndex() { return this.#section; }
  lastGoodOffset() { return this.#lastGood; }
  intoInner() { return this.#reader; }

  #readExactOrEof(buf, allowEof) {
    let n = 0;
    while (n < buf.length) {
      let k;
      try {
        k = this.#reader.read(n === 0 ? buf : buf.subarray(n));
      } catch (err) {
        throw PcapNgError.io(err);
      }
      if (!Number.isInteger(k) || k < 0 || k > buf.length - n) throw PcapNgError.io(new RangeError('source read count'));
      if (k === 0) {
        if (n === 0 && allowEof) return false;
        throw new PcapNgError(ErrorKind.Truncated);
      }
      n += k;
      // Rust checks u64 overflow here; a JS number is exact far beyond any real file.
      this.#offset += k;
    }
    return true;
  }

  /** Next block, or null at a clean end. Throws PcapNgError (then stays at end). */
  nextBlock() {
    if (this.#done) return null;
    let block;
    try {
      block = this.#nextInner();
    } catch (err) {
      this.#done = true;
      if (err instanceof PcapNgError) err.at(this.#offset, this.#lastGood);
      throw err;
    }
    if (block === null) {
      this.#done = true;
      return null;
    }
    this.#lastGood = this.#offset;
    return block;
  }

  nextPacket() {
    for (let b = this.nextBlock(); b !== null; b = this.nextBlock()) {
      if (b.type === 'packet') return b.packet;
    }
    return null;
  }

  #nextInner() {
    if (this.#format === null) {
      const magic = new Uint8Array(4);
      this.#readExactOrEof(magic, false);
      if (sameBytes(magic, SHB_MAGIC)) {
        this.#format = { ng: true, e: null };
        return this.#readNg(magic);
      }
      const known = PCAP_MAGIC.find(([m]) => sameBytes(magic, m));
      if (!known) throw PcapNgError.invalid('capture magic');
      const [, e, res] = known;
      const h = new Uint8Array(20);
      this.#readExactOrEof(h, false);
      if (u16(e, h) !== 2 || u16(e, h, 2) !== 4) throw PcapNgError.invalid('pcap version');
      const snaplen = u32(e, h, 12);
      if (snaplen === 0) throw PcapNgError.invalid('zero pcap snaplen');
      const iface = { linktype: u32(e, h, 16) & 0xffff, snaplen, name: '', tsresol: res };
      this.#interfaces.push(iface);
      this.#format = { ng: false, e, res };
      return { type: 'interface', id: 0, interface: { ...iface } };
    }
    return this.#format.ng ? this.#readNg(null) : this.#readPcap(this.#format.e, this.#format.res);
  }

  #readPcap(e, res) {
    const h = new Uint8Array(16);
    if (!this.#readExactOrEof(h, true)) return null;
    const sec = u32(e, h);
    const sub = u32(e, h, 4);
    const scale = res.equals(TimestampResolution.NANO) ? 1_000_000_000 : 1_000_000;
    if (sub >= scale) throw PcapNgError.invalid('pcap fractional timestamp');
    const n = u32(e, h, 8);
    const orig = u32(e, h, 12);
    if (n > MAX_PACKET_BYTES || n + 16 > this.#limit) throw PcapNgError.limit('pcap packet bytes');
    if (n > orig || n > this.#interfaces[0].snaplen) throw PcapNgError.invalid('pcap caplen');
    const data = new Uint8Array(n);
    this.#readExactOrEof(data, false);
    return {
      type: 'packet',
      packet: { ...Packet.default(), tsNs: BigInt(sec) * NS + res.toNs(BigInt(sub)), caplen: n, origlen: orig, data },
    };
  }

  #readNg(first) {
    let kind = new Uint8Array(4);
    if (first !== null) kind = first;
    else if (!this.#readExactOrEof(kind, true)) return null;
    const len = new Uint8Array(4);
    this.#readExactOrEof(len, false);
    const shb = sameBytes(kind, SHB_MAGIC);
    let e;
    if (shb) {
      const bom = new Uint8Array(4);
      this.#readExactOrEof(bom, false);
      if (sameBytes(bom, [0x4d, 0x3c, 0x2b, 0x1a])) e = Endian.Le;
      else if (sameBytes(bom, [0x1a, 0x2b, 0x3c, 0x4d])) e = Endian.Be;
      else throw PcapNgError.invalid('section byte order magic');
    } else {
      if (!this.#format?.ng || this.#format.e === null) throw PcapNgError.invalid('missing section');
      e = this.#format.e;
    }
    const n = u32(e, len);
    if (n > this.#limit) throw PcapNgError.limit('block bytes');
    if (n < (shb ? 28 : 12) || n % 4 !== 0) throw PcapNgError.invalid('block length');
    const prefix = shb ? 12 : 8;
    const bytes = new Uint8Array(n - prefix);
    this.#readExactOrEof(bytes, false);
    if (u32(e, bytes, bytes.length - 4) !== n) throw PcapNgError.invalid('block trailer length');
    const body = bytes.subarray(0, bytes.length - 4);
    if (shb) {
      if (u16(e, body) !== 1 || u16(e, body, 2) !== 0) throw PcapNgError.invalid('pcapng version');
      // body starts after BOM: version(4), section_length(8), options.
      if (body.length < 12) throw PcapNgError.invalid('short section');
      options(body.subarray(12), e, () => {});
      if (this.#seenSection) {
        if (this.#section === U64_MAX) throw PcapNgError.invalid('section count overflow');
        this.#section += 1n;
      }
      this.#seenSection = true;
      this.#interfaces = [];
      this.#format = { ng: true, e };
      return { type: 'section', index: this.#section };
    }
    const type = u32(e, kind);
    switch (type) {
      case IDB:
        return this.#parseInterface(body, e);
      case EPB: {
        const id = u32(e, body);
        const iface = this.#interfaces[id];
        if (!iface) throw PcapNgError.invalid('EPB interface id');
        const p = parseEpb(body, e, iface.tsresol, this.#section);
        if (iface.snaplen !== 0 && p.caplen > iface.snaplen) throw PcapNgError.invalid('caplen exceeds snaplen');
        return { type: 'packet', packet: p };
      }
      case ISB: {
        if (body.length < 12) throw PcapNgError.invalid('short ISB');
        const id = u32(e, body);
        const iface = this.#interfaces[id];
        if (!iface) throw PcapNgError.invalid('ISB interface id');
        const ticks = (BigInt(u32(e, body, 4)) << 32n) | BigInt(u32(e, body, 8));
        let ifDrop = null;
        options(body.subarray(12), e, (code, data) => {
          if (code !== 5) return;
          if (data.length !== 8) throw PcapNgError.invalid('isb_ifdrop length');
          ifDrop = u64(e, data);
        });
        return { type: 'statistics', statistics: { interfaceId: id, tsNs: iface.tsresol.toNs(ticks), ifDrop } };
      }
      default:
        return { type: 'unknown', blockType: type };
    }
  }

  #parseInterface(body, e) {
    if (this.#interfaces.length >= MAX_INTERFACES) throw PcapNgError.limit('interfaces');
    if (body.length < 8 || u16(e, body, 2) !== 0) throw PcapNgError.invalid('IDB header');
    const iface = { linktype: u16(e, body), snaplen: u32(e, body, 4), name: '', tsresol: TimestampResolution.MICRO };
    let name = false, res = false;
    options(body.subarray(8), e, (code, data) => {
      if (code === 2 && !name) {
        iface.name = text(data, MAX_NAME_BYTES);
        name = true;
      } else if (code === 9 && !res && data.length === 1) {
        iface.tsresol = TimestampResolution.fromByte(data[0]);
        res = true;
      } else if (code === 2 || code === 9) {
        throw PcapNgError.invalid('duplicate/invalid IDB option');
      } else if (code === 14) {
        // Offset would change timestamps; reject instead of silently interpreting incorrectly.
        throw PcapNgError.invalid('if_tsoffset is unsupported');
      }
    });
    const id = this.#interfaces.length;
    this.#interfaces.push(iface);
    return { type: 'interface', id, interface: { ...iface } };
  }
}

// ---------------------------------------------------------------------------------------------
// Writer

const RAW = Symbol('raw write');

/**
 * Little-endian pcapng writer. `sink(chunk: Uint8Array)` receives each finished block; without
 * a sink the blocks are collected and `intoInner()` returns them as one Uint8Array. A block is
 * built and validated completely before anything is written.
 */
export class PcapNgWriter {
  #sink;
  #chunks = [];
  #interfaces = [];

  constructor(sink = null) {
    if (sink !== null && typeof sink !== 'function') throw new TypeError('PcapNgWriter sink must be a function');
    this.#sink = sink;
    this.startSection();
  }

  [RAW](bytes) {
    if (this.#sink) this.#sink(bytes);
    else this.#chunks.push(Uint8Array.from(bytes));
  }

  startSection() {
    const body = new ByteVec(16);
    body.u32(0x1a2b3c4d);
    body.u16(1);
    body.u16(0);
    body.u64(U64_MAX); // section length -1: unknown
    this[RAW](blockBytes(SHB, body.view()));
    this.#interfaces = [];
  }

  /** Returns the new interface id. */
  writeInterface(iface) {
    Interface.validate(iface);
    if (this.#interfaces.length >= MAX_INTERFACES) throw PcapNgError.limit('interfaces');
    const body = new ByteVec(24 + MAX_NAME_BYTES);
    body.u16(iface.linktype);
    body.u16(0);
    body.u32(iface.snaplen);
    if (iface.name !== '') appendOption(body, 2, utf8(iface.name));
    appendOption(body, 9, Uint8Array.of(iface.tsresol.byte()));
    appendOption(body, 0, new Uint8Array(0));
    this[RAW](blockBytes(IDB, body.view()));
    const id = this.#interfaces.length;
    this.#interfaces.push({ ...iface });
    return id;
  }

  writePacket(packet) {
    const iface = packet && isU(packet.interfaceId, U32_MAX) ? this.#interfaces[packet.interfaceId] : undefined;
    if (!iface) throw PcapNgError.invalid('EPB interface id');
    if (iface.snaplen !== 0 && packet.caplen > iface.snaplen) throw PcapNgError.invalid('caplen exceeds snaplen');
    this[RAW](epbBytes(packet, iface.tsresol));
  }

  writeStatistics(stats) {
    const i = stats && isU(stats.interfaceId, U32_MAX) ? this.#interfaces[stats.interfaceId] : undefined;
    if (!i) throw PcapNgError.invalid('ISB interface id');
    const t = i.tsresol.ticks(stats.tsNs);
    const ifDrop = stats.ifDrop ?? null;
    if (ifDrop !== null && !isBig(ifDrop, U64_MAX)) throw PcapNgError.invalid('isb_ifdrop');
    const body = new ByteVec(28);
    for (const n of [stats.interfaceId, Number(t >> 32n), Number(t & 0xffff_ffffn)]) body.u32(n);
    if (ifDrop !== null) {
      const v = new ByteVec(8);
      v.u64(ifDrop);
      appendOption(body, 5, v.view());
    }
    appendOption(body, 0, new Uint8Array(0));
    this[RAW](blockBytes(ISB, body.view()));
  }

  /** Collected bytes (no sink), else the sink. */
  intoInner() {
    if (this.#sink) return this.#sink;
    const out = new Uint8Array(this.#chunks.reduce((n, c) => n + c.length, 0));
    let off = 0;
    for (const c of this.#chunks) {
      out.set(c, off);
      off += c.length;
    }
    return out;
  }

  /** Nothing is buffered beyond the sink; kept for API parity. */
  flush() {}
}

// ---------------------------------------------------------------------------------------------
// Canonical `pcap-epb/1` record codec and session export

/**
 * Canonical EPB record: little endian, timestamps are always u64 nanoseconds.
 * Throws so invalid packets/metadata/oversize timestamps are never silently written.
 */
export function encodeRecord(packet) {
  return Uint8Array.from(epbBytes(packet, TimestampResolution.NANO));
}
export const tryEncodeRecord = encodeRecord;

export function decodeRecord(bytes) {
  const b = view(bytes);
  validateRecord(b);
  return parseEpb(b.subarray(8, b.length - 4), Endian.Le, TimestampResolution.NANO, 0n);
}

function validateRecord(bytes) {
  if (bytes.length > MAX_BLOCK_BYTES) throw PcapNgError.limit('record bytes');
  if (bytes.length < 32 || bytes.length % 4 !== 0) throw PcapNgError.invalid('record size');
  const le = Endian.Le;
  if (u32(le, bytes) !== EPB || u32(le, bytes, 4) !== bytes.length || u32(le, bytes, bytes.length - 4) !== bytes.length) {
    throw PcapNgError.invalid('record envelope');
  }
}

/**
 * Export one canonical capture session (Rust `export`, a reserved word in JS). IDBs are
 * normalized to nanosecond resolution; validated EPB bytes are copied verbatim, without
 * collecting records or re-encoding. With a sink a failure can leave a valid prefix there;
 * callers should use transactional files. Without a sink the file is returned.
 */
export function exportSession(header, records, sink = null) {
  SessionHeader.validate(header);
  const out = new PcapNgWriter(sink);
  for (const i of header.interfaces) out.writeInterface({ ...i, tsresol: TimestampResolution.NANO });
  const le = Endian.Le;
  for (const record of records) {
    const bytes = view(record);
    validateRecord(bytes);
    const i = header.interfaces[u32(le, bytes, 8)];
    if (!i) throw PcapNgError.invalid('record interface id');
    const caplen = u32(le, bytes, 20);
    if (i.snaplen !== 0 && caplen > i.snaplen) throw PcapNgError.invalid('record exceeds snaplen');
    // Validate internal structure using borrowed bytes; the packet data is not copied.
    const body = bytes.subarray(8, bytes.length - 4);
    const n = caplen;
    if (n > MAX_PACKET_BYTES || n > u32(le, bytes, 24) || 20 + padded(n) > body.length) {
      throw PcapNgError.invalid('record packet length');
    }
    let comments = 0;
    let metadataSeen = false;
    options(body.subarray(20 + padded(n)), le, (code, data) => {
      if (code !== 1) return;
      comments += 1;
      if (comments > MAX_COMMENTS || data.length > MAX_COMMENT_BYTES) throw PcapNgError.limit('record comments');
      let s;
      try {
        s = strictUtf8.decode(data);
      } catch {
        throw PcapNgError.invalid('comment UTF-8');
      }
      if (LoomMeta.fromComment(s) !== null) {
        if (metadataSeen) throw PcapNgError.invalid('duplicate Loom metadata');
        metadataSeen = true;
      }
    });
    out[RAW](bytes);
  }
  out.flush();
  return sink ? undefined : out.intoInner();
}
