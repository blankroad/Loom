// TCP stream table: stream numbers, relative sequence numbers, analysis flags, and bounded
// per-direction reassembly for application protocols (DoIP 13400, SOME/IP 30490).
// Port of loom-eth-decode/src/stream.rs (e51cff4^). OWNER: eth-net worker.
//
// Policy (plan X8 · E5):
// - Stream key = VLAN id + both endpoints (direction-independent). A client SYN on a closed/reset
//   stream, or with a different ISN, starts a new generation (new `tcp.stream` number).
// - Only streams with a known application port buffer payload. Others are tracked for numbering only.
// - Per direction: in-order delivery; retransmissions/duplicates ignored; overlaps keep the bytes that
//   arrived first; out-of-order segments buffered within caps; mid-stream start = first seen seq;
//   sequence numbers compared with wrapping arithmetic.
// - A hole that cannot be buffered becomes a gap (`tcp_gap` warning, application framing resyncs on
//   the next header or stops for that direction). Cap overruns raise `reassembly_truncated`;
//   the original packet is never altered — only application decoding is skipped.
//
// Shapes
//   Endpoint { ip: Uint8Array(4|16), port: number }
//   Segment  { vlan, src: Endpoint, dst: Endpoint, seq, ack (u32 numbers), syn, ackFlag, fin, rst,
//              payload: Uint8Array, pktSeq: bigint, tsNs: bigint }
//   Pdu      { app, bytes: Uint8Array, firstPkt: bigint, payloadOff: number|null }
//   FeedResult { stream, relSeq, relAck|null, seqFromSyn, ackFromSyn, retransmission, outOfOrder,
//                lostSegment, partial, pdus: Pdu[], warnings: [code, detail][] }
// Stream and conversation numbers are plain numbers (they count packets, far below 2^53).

import * as doip from './doip.mjs';
import * as someip from './someip.mjs';

/**
 * Concurrent streams. Over: idle streams are evicted first, then the least recently used one
 * (warning `stream_evicted`; its later packets get a new stream number).
 */
export const MAX_STREAMS = 1024;
/**
 * Buffered bytes per stream (out-of-order segments + incomplete PDU, both directions).
 * Over: that direction stops application decoding (`reassembly_truncated`).
 */
export const MAX_STREAM_BUFFERED_BYTES = 4 * 1024 * 1024;
/** Buffered bytes over all streams. Over: same as the per-stream cap. */
export const MAX_TOTAL_BUFFERED_BYTES = 64 * 1024 * 1024;
/** Out-of-order segments waiting per direction. Over: declared a gap. */
export const MAX_PENDING_SEGMENTS = 256;
/** How far ahead (bytes) an out-of-order segment may be buffered. Further: declared a gap. */
export const MAX_OOO_DISTANCE = 4 * 1024 * 1024;
/** Largest application PDU reassembled (DoIP / SOME/IP). Over: direction stops app decoding. */
export const MAX_PDU_BYTES = 1_048_576;
/** PDUs emitted for one packet. Over: the rest stays buffered and is emitted with the next packet. */
export const MAX_PDUS_PER_PACKET = 64;
/**
 * UDP conversations tracked for `udp.stream` numbering (operator-upgrade B3a). Over: idle ones are
 * evicted first, then the least recently used one (warning `udp_conversation_evicted`; its later
 * datagrams get a new number).
 */
export const MAX_UDP_CONVERSATIONS = 1024;
/** Idle time after which a stream is evicted (by packet timestamps). bigint ns, like FrameMeta.tsNs. */
export const STREAM_IDLE_NS = 120_000_000_000n;
/** Minimum interval between idle sweeps (by packet timestamps). bigint ns. */
export const SWEEP_INTERVAL_NS = 1_000_000_000n;

/** Application protocol carried by a stream. */
export const App = Object.freeze({ Doip: 'doip', SomeIp: 'someip' });

function appFor(pa, pb) {
  if (pa === doip.DOIP_PORT || pb === doip.DOIP_PORT) return App.Doip;
  if (pa === someip.SOMEIP_SD_PORT || pb === someip.SOMEIP_SD_PORT) return App.SomeIp;
  return null;
}

const U64_MAX = 0xffff_ffff_ffff_ffffn;
const satAdd = (a, b) => (a + b > U64_MAX ? U64_MAX : a + b);
const satSub = (a, b) => (a > b ? a - b : 0n);
const wsub = (a, b) => (a - b) >>> 0; // u32 wrapping_sub
const wadd = (a, b) => (a + b) >>> 0; // u32 wrapping_add
const asI32 = n => n | 0;

/** Rust `(IpAddr, u16)` ordering: IPv4 before IPv6, then address bytes, then port. */
function cmpEndpoint(x, y) {
  if (x.ip.length !== y.ip.length) return x.ip.length - y.ip.length;
  for (let i = 0; i < x.ip.length; i++) if (x.ip[i] !== y.ip[i]) return x.ip[i] - y.ip[i];
  return x.port - y.port;
}
const endpointText = e => `${Array.from(e.ip, b => b.toString(16).padStart(2, '0')).join('')}:${e.port}`;
const keyText = (vlan, a, b) => `${vlan}|${endpointText(a)}|${endpointText(b)}`;

/** Growable byte buffer (Rust `Vec<u8>` for the reassembly buffer). */
class ByteBuf {
  constructor() { this.data = new Uint8Array(0); this.length = 0; }
  push(bytes) {
    const need = this.length + bytes.length;
    if (need > this.data.length) {
      const grown = new Uint8Array(Math.max(need, this.data.length * 2, 256));
      grown.set(this.data.subarray(0, this.length));
      this.data = grown;
    }
    this.data.set(bytes, this.length);
    this.length = need;
  }
  view(start, end = this.length) { return this.data.subarray(start, end); }
  /** Drops the first `n` bytes. */
  drain(n) {
    this.data.copyWithin(0, n, this.length);
    this.length -= n;
  }
  clear() { this.data = new Uint8Array(0); this.length = 0; }
}

class DirState {
  constructor() {
    /** Seq that counts as relative 0 (SYN seq, or first seen seq - 1). */
    this.isn = null;
    /** (C1) `isn` was taken from a SYN of this direction (not from "first seen − 1"). */
    this.isnSyn = false;
    /** Next expected seq for reassembly. */
    this.next = null;
    /** Out-of-order segments: { seq, pkt, bytes }. */
    this.pending = [];
    this.pendingBytes = 0;
    this.buf = new ByteBuf();
    this.bufOff = 0;
    this.bufFirstPkt = null;
    this.fin = false;
    /** Application framing lost (bad header after a gap) — no more app decoding in this direction. */
    this.desync = false;
    /** A cap was hit — no more app decoding in this direction. */
    this.truncated = false;
  }
  buffered() { return Math.max(0, this.buf.length - this.bufOff) + this.pendingBytes; }
  stop() {
    this.clearPending();
    this.buf.clear();
    this.bufOff = 0;
    this.bufFirstPkt = null;
  }
  clearPending() { this.pending = []; this.pendingBytes = 0; }
  /** Rust `Vec::swap_remove` (keeps the same order effects as the original). */
  takePending(i) {
    const item = this.pending[i];
    const last = this.pending.pop();
    if (i < this.pending.length) this.pending[i] = last;
    this.pendingBytes -= item.bytes.length;
    return item;
  }
}

const entryBuffered = e => e.dirs[0].buffered() + e.dirs[1].buffered();

/** TCP stream state for one capture interface. Bounded by the `MAX_*` constants of this module. */
export class StreamTable {
  #decodeAs;

  /** `decodeAs`: a DecodeAs rule set (B3b); null/absent = well-known ports only (Rust `with_decode_as`). */
  constructor({ decodeAs = null } = {}) {
    this.map = new Map(); // key text -> entry
    this.nextId = 0;
    this.bufferedTotal = 0;
    this.lastSweepNs = 0n;
    this.evictedCount = 0;
    /** (B3a) UDP conversations → `udp.stream` (own index space, starts at 0 like `tcp.stream`). */
    this.udp = new Map(); // key text -> { id, lastTs }
    this.nextUdpId = 0;
    this.udpEvictedCount = 0;
    this.#decodeAs = decodeAs ?? null;
  }

  /** Streams currently tracked. */
  len() { return this.map.size; }
  isEmpty() { return this.map.size === 0; }
  /** Bytes currently buffered for reassembly. */
  bufferedBytes() { return this.bufferedTotal; }
  /** Streams evicted so far (idle or LRU). */
  evicted() { return this.evictedCount; }
  /** (B3b) The Decode As rules of this table, or null when none were given. */
  decodeAs() { return this.#decodeAs; }
  /** (B3a) UDP conversations evicted so far (idle or LRU, only when the table was full). */
  udpEvicted() { return this.udpEvictedCount; }

  /** Decode As rule for (transport 'tcp'|'udp', ports) or null. Empty/absent rule sets are not consulted. */
  lookupDecodeAs(transport, srcPort, dstPort) {
    return this.#decodeAs ? this.#decodeAs.lookup(transport, srcPort, dstPort) : null;
  }

  /**
   * (B3a) `udp.stream` number of a datagram: same number for both directions of one VLAN + endpoint
   * pair; a new pair gets the next number. Bounded by MAX_UDP_CONVERSATIONS. Eviction warnings are
   * appended to `warnings` as [code, detail]. Decoder-internal.
   */
  udpConversation(vlan, src, dst, tsNs, warnings) {
    const key = cmpEndpoint(src, dst) <= 0 ? keyText(vlan, src, dst) : keyText(vlan, dst, src);
    const known = this.udp.get(key);
    if (known) {
      known.lastTs = tsNs;
      return known.id;
    }
    if (this.udp.size >= MAX_UDP_CONVERSATIONS) {
      let idle = 0;
      for (const [k, conv] of this.udp) {
        if (satAdd(conv.lastTs, STREAM_IDLE_NS) <= tsNs) { this.udp.delete(k); idle++; }
      }
      this.udpEvictedCount += idle;
      if (idle === 0) {
        let lru = null;
        for (const [k, conv] of this.udp) {
          if (!lru || conv.lastTs < lru[1].lastTs || (conv.lastTs === lru[1].lastTs && conv.id < lru[1].id)) lru = [k, conv];
        }
        if (lru) {
          this.udp.delete(lru[0]);
          this.udpEvictedCount += 1;
          warnings.push(['udp_conversation_evicted', `table full (${MAX_UDP_CONVERSATIONS}), evicted udp stream ${lru[1].id}`]);
        }
      }
    }
    const id = this.nextUdpId++;
    this.udp.set(key, { id, lastTs: tsNs });
    return id;
  }

  #remove(key) {
    const e = this.map.get(key);
    if (!e) return;
    this.map.delete(key);
    this.bufferedTotal = Math.max(0, this.bufferedTotal - entryBuffered(e));
  }

  #sweepIdle(now) {
    let idle = 0;
    for (const [key, e] of this.map) {
      if (satAdd(e.lastTs, STREAM_IDLE_NS) <= now) { this.#remove(key); idle++; }
    }
    this.evictedCount += idle;
    return idle;
  }

  #newEntry(key, ports, now, warnings) {
    if (this.map.size >= MAX_STREAMS && this.#sweepIdle(now) === 0) {
      let lru = null;
      for (const [k, e] of this.map) if (!lru || e.lastTs < lru[1].lastTs) lru = [k, e];
      if (lru) {
        this.#remove(lru[0]);
        this.evictedCount += 1;
        warnings.push(['stream_evicted', `table full (${MAX_STREAMS}), evicted stream ${lru[1].id}`]);
      }
    }
    const id = this.nextId++;
    const rule = this.lookupDecodeAs('tcp', ports[0], ports[1]);
    const app = rule ? (rule.proto === 'doip' ? App.Doip : App.SomeIp) : appFor(ports[0], ports[1]);
    this.map.set(key, { id, lastTs: now, reset: false, app, dirs: [new DirState(), new DirState()] });
  }

  /** Feeds one TCP segment (decoder-internal); returns a FeedResult. */
  feed(s) {
    const r = {
      stream: 0, relSeq: 0, relAck: null, seqFromSyn: false, ackFromSyn: false,
      retransmission: false, outOfOrder: false, lostSegment: false, partial: false, pdus: [], warnings: [],
    };
    if (satSub(s.tsNs, this.lastSweepNs) >= SWEEP_INTERVAL_NS) {
      this.lastSweepNs = s.tsNs;
      this.#sweepIdle(s.tsNs);
    }
    const forward = cmpEndpoint(s.src, s.dst) <= 0;
    const [a, b] = forward ? [s.src, s.dst] : [s.dst, s.src];
    const key = keyText(s.vlan, a, b);
    const d = forward ? 0 : 1;
    // New generation on a fresh client SYN over a finished or differently-numbered stream.
    if (s.syn && !s.ackFlag) {
      const e = this.map.get(key);
      if (e) {
        const finished = e.reset || (e.dirs[0].fin && e.dirs[1].fin);
        const otherIsn = e.dirs[d].isn !== null && e.dirs[d].isn !== s.seq;
        if (finished || otherIsn) this.#remove(key);
      }
    }
    if (!this.map.has(key)) this.#newEntry(key, [a.port, b.port], s.tsNs, r.warnings);
    const beforeTotal = this.bufferedTotal;
    const e = this.map.get(key);
    if (!e) return r;
    const before = entryBuffered(e);
    e.lastTs = s.tsNs;
    r.stream = e.id;
    if (s.rst) e.reset = true;
    const app = e.app;
    const other = e.dirs[1 - d];
    const otherIsn = other.isn;
    const otherIsnSyn = other.isnSyn;
    const otherDirBuffered = other.buffered();
    const st = e.dirs[d];
    if (s.syn) {
      st.isn = s.seq;
      st.isnSyn = true;
      st.next = wadd(s.seq, 1);
    } else if (st.isn === null) {
      st.isn = wsub(s.seq, 1);
      st.isnSyn = false;
      st.next = s.seq;
    }
    r.relSeq = wsub(s.seq, st.isn ?? s.seq);
    r.relAck = s.ackFlag && otherIsn !== null ? wsub(s.ack, otherIsn) : null;
    r.seqFromSyn = st.isnSyn;
    r.ackFromSyn = r.relAck !== null && otherIsnSyn;
    if (s.fin) st.fin = true;

    const dataSeq = s.syn ? wadd(s.seq, 1) : s.seq;
    if (app !== null && s.payload.length && !st.desync && !st.truncated) {
      const othersTotal = Math.max(0, beforeTotal - before);
      const limit = Math.min(Math.max(0, MAX_STREAM_BUFFERED_BYTES - otherDirBuffered),
        Math.max(0, MAX_TOTAL_BUFFERED_BYTES - othersTotal));
      reassemble(st, app, dataSeq, s.payload, s.pktSeq, limit, r);
    } else if (s.payload.length) {
      // Analysis flags still apply to untracked or stopped directions.
      st.next ??= dataSeq;
      const diff = asI32(wsub(dataSeq, st.next));
      const end = diff + s.payload.length;
      if (end <= 0) {
        r.retransmission = true;
      } else {
        if (diff > 0) r.lostSegment = true;
        st.next = wadd(dataSeq, s.payload.length);
      }
    }
    const after = entryBuffered(e);
    this.bufferedTotal = Math.max(0, beforeTotal - before) + after;
    return r;
  }
}

function reassemble(st, app, seq, payload, pkt, limit, r) {
  st.next ??= seq;
  const next = st.next;
  const diff = asI32(wsub(seq, next));
  const end = diff + payload.length;
  if (end <= 0) {
    r.retransmission = true;
    return;
  }
  if (diff > 0) {
    r.lostSegment = true;
    if (st.buffered() + payload.length > limit) {
      // Memory cap (per stream or global): stop app decoding for this direction.
      r.warnings.push(['reassembly_truncated', 'stream buffer cap reached']);
      st.truncated = true;
      st.stop();
      r.partial = false;
      return;
    }
    if (diff <= MAX_OOO_DISTANCE && st.pending.length < MAX_PENDING_SEGMENTS) {
      if (!st.pending.some(p => p.seq === seq)) {
        st.pending.push({ seq, pkt, bytes: Uint8Array.from(payload) });
        st.pendingBytes += payload.length;
      }
      r.partial = true;
      return;
    }
    // Cannot buffer: give up on the hole.
    r.warnings.push(['tcp_gap', `${diff} bytes not captured before seq ${seq}`]);
    st.clearPending();
    st.buf.clear();
    st.bufOff = 0;
    st.bufFirstPkt = null;
    st.next = seq;
    deliver(st, app, payload, pkt, 0, limit, r);
  } else {
    if (st.pending.length) r.outOfOrder = true;
    const skip = -diff;
    deliver(st, app, payload.subarray(skip), pkt, skip, limit, r);
  }
  // Drain buffered segments that are now in order.
  while (!st.desync && !st.truncated) {
    const n = st.next;
    if (n === null) break;
    let ready = -1;
    let readyDiff = 0;
    for (let i = 0; i < st.pending.length; i++) {
      const dd = asI32(wsub(st.pending[i].seq, n));
      if (dd <= 0 && (ready < 0 || dd < readyDiff)) { ready = i; readyDiff = dd; }
    }
    if (ready < 0) break;
    const { seq: ps, pkt: fromPkt, bytes } = st.takePending(ready);
    const skip = -asI32(wsub(ps, n));
    if (skip < bytes.length) deliver(st, app, bytes.subarray(skip), fromPkt, null, limit, r);
  }
  if (st.bufOff > 0 && st.bufOff >= st.buf.length) {
    st.buf.clear();
    st.bufOff = 0;
  } else if (st.bufOff > Math.floor(st.buf.length / 2)) {
    st.buf.drain(st.bufOff);
    st.bufOff = 0;
  }
  r.partial = st.buf.length > st.bufOff || st.pending.length > 0;
}

/**
 * Appends in-order bytes and cuts complete PDUs. `fromPayload` = offset of `data` inside the
 * current segment payload (null when the bytes come from an earlier buffered segment).
 */
function deliver(st, app, data, pkt, fromPayload, limit, r) {
  if (!data.length) return;
  if (st.buffered() + data.length > limit) {
    r.warnings.push(['reassembly_truncated', 'stream buffer cap reached']);
    st.truncated = true;
    st.stop();
    return;
  }
  if (st.buf.length === st.bufOff) st.bufFirstPkt = pkt;
  const start = st.buf.length;
  st.buf.push(data);
  if (st.next !== null) st.next = wadd(st.next, data.length);
  for (;;) {
    const avail = st.buf.view(st.bufOff);
    if (!avail.length) break;
    const framed = app === App.Doip ? doip.frameLen(avail) : someip.frameLen(avail);
    if (framed.error !== undefined) {
      r.warnings.push(['app_desync', framed.error]);
      st.desync = true;
      st.stop();
      return;
    }
    const total = framed.len;
    if (total === null) break;
    if (total > MAX_PDU_BYTES) {
      r.warnings.push(['reassembly_truncated', `PDU of ${total} bytes over cap`]);
      st.truncated = true;
      st.stop();
      return;
    }
    if (avail.length < total) break;
    if (r.pdus.length >= MAX_PDUS_PER_PACKET) break;
    const pduStart = st.bufOff;
    const bytes = Uint8Array.from(avail.subarray(0, total));
    const payloadOff = fromPayload !== null && pduStart >= start && pduStart + total <= st.buf.length
      ? fromPayload + (pduStart - start) : null;
    r.pdus.push({ app, bytes, firstPkt: st.bufFirstPkt ?? pkt, payloadOff });
    st.bufOff += total;
    st.bufFirstPkt = st.bufOff < st.buf.length ? pkt : null;
  }
}
