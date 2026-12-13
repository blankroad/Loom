// Byte fixtures for the eth decoder tests. Port of loom-eth-decode/tests/common/mod.rs; frames are
// built with src/eth/build.mjs (the stand-in for etherparse's PacketBuilder). No external files.

import { arpFrame, concat, doip as doipMsg, icmpEchoFrame, TCP_FLAGS, tcpFrame, udpFrame } from '../src/eth/build.mjs';
import { decode, frameMeta, LINKTYPE } from '../src/eth/index.mjs';
import { valueToString } from '../src/eth/value.mjs';

export const VIN = new TextEncoder().encode('LOOM0000000000001');
export const TESTER = [192, 0, 2, 1];
export const ECU = [192, 0, 2, 10];
export const MAC_T = [2, 0, 0, 0, 0, 1];
export const MAC_E = [2, 0, 0, 0, 0, 10];

const u16 = n => [(n >> 8) & 0xff, n & 0xff];
const u32 = n => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const bytes = (...parts) => concat(...parts.map(p => Uint8Array.from(p)));

export const doip = (type, body) => doipMsg(type, Uint8Array.from(body));

export function announcement() {
  return doip(0x0004, bytes(VIN, [0x10, 0x00], [2, 0, 0, 0, 0, 10], [2, 0, 0, 0, 0, 11], [0]));
}

export const routingReq = () => doip(0x0005, [0x0e, 0x00, 0x00, 0, 0, 0, 0]);
export const routingResp = () => doip(0x0006, [0x0e, 0x00, 0x10, 0x00, 0x10, 0, 0, 0, 0]);
export const diag = (sa, ta, uds) => doip(0x8001, bytes(u16(sa), u16(ta), uds));
export const readVinReq = () => diag(0x0e00, 0x1000, [0x22, 0xf1, 0x90]);
export const readVinResp = () => diag(0x1000, 0x0e00, bytes([0x62, 0xf1, 0x90], VIN));
export const nrcResp = () => diag(0x1000, 0x0e00, [0x7f, 0x22, 0x31]);

export function sdOffer() {
  const sd = bytes([0xc0, 0, 0, 0, 0, 0, 0, 16],
    [0x01, 0, 0, 0x10, 0x12, 0x34, 0x00, 0x01, 0x01, 0x00, 0x00, 0x03, 0, 0, 0, 1],
    u32(12), [0, 9, 0x04, 0, 192, 0, 2, 2, 0, 0x11, 0x77, 0x24]);
  return bytes([0xff, 0xff, 0x81, 0x00], u32(8 + sd.length), [0, 0, 0, 1, 1, 1, 0x02, 0], sd);
}

export const udp4 = (src, dst, sp, dp, payload) =>
  udpFrame({ src: MAC_T, dst: MAC_E }, { src, dst, ttl: 64 }, { sport: sp, dport: dp }, Uint8Array.from(payload));

export const udp4Vlan = (vlan, src, dst, sp, dp, payload) =>
  udpFrame({ src: MAC_T, dst: [1, 0, 0x5e, 0x74, 0xe0, 0xf5], vlan: { id: vlan } }, { src, dst, ttl: 64 },
    { sport: sp, dport: dp }, Uint8Array.from(payload));

export function udp6(payload) {
  const a = new Array(16).fill(0);
  a[0] = 0xfd;
  a[15] = 1;
  const b = [...a];
  b[15] = 2;
  return udpFrame({ src: MAC_T, dst: MAC_E }, { src: a, dst: b, hlim: 64 }, { sport: 40000, dport: 13400 },
    Uint8Array.from(payload));
}

/** TCP flags: { syn, ack: number|null, fin, rst } (Rust `Flags`). */
export const flags = ({ syn = false, ack = null, fin = false, rst = false } = {}) => ({ syn, ack, fin, rst });

/** TCP frame. `toEcu` = tester → ECU (50000 → 13400), else ECU → tester. */
export const tcp4 = (toEcu, seq, fl, payload) => tcp4Ports(toEcu, 50000, 13400, seq, fl, payload);

export function tcp4Ports(toEcu, cport, sport, seq, fl, payload = []) {
  const f = flags(fl);
  const [smac, dmac, s, d, sp, dp] = toEcu ? [MAC_T, MAC_E, TESTER, ECU, cport, sport] : [MAC_E, MAC_T, ECU, TESTER, sport, cport];
  let bits = 0;
  if (f.syn) bits |= TCP_FLAGS.SYN;
  if (f.ack !== null) bits |= TCP_FLAGS.ACK;
  if (f.fin) bits |= TCP_FLAGS.FIN;
  if (f.rst) bits |= TCP_FLAGS.RST;
  if (payload.length) bits |= TCP_FLAGS.PSH;
  return tcpFrame({ src: smac, dst: dmac }, { src: s, dst: d, ttl: 64 },
    { sport: sp, dport: dp, seq: seq >>> 0, ack: (f.ack ?? 0) >>> 0, flags: bits, window: 65535 }, Uint8Array.from(payload));
}

export function arpRequest() {
  return bytes([0xff, 0xff, 0xff, 0xff, 0xff, 0xff], MAC_T, [0x08, 0x06], [0x00, 0x01, 0x08, 0x00, 6, 4, 0x00, 0x01],
    MAC_T, TESTER, [0, 0, 0, 0, 0, 0], ECU);
}

/** The arpFrame builder gives the same bytes; kept for parity checks. */
export const arpRequestBuilt = () =>
  arpFrame({ src: MAC_T, dst: [0xff, 0xff, 0xff, 0xff, 0xff, 0xff] }, { opcode: 1, senderMac: MAC_T, senderIp: TESTER, targetIp: ECU });

export const icmpEcho = () => icmpEchoFrame({ src: MAC_T, dst: MAC_E }, { src: TESTER, dst: ECU, ttl: 64 },
  { type: 8, ident: 0x1234, seq: 7, data: new TextEncoder().encode('ping') });

/** BSD NULL loopback (little-endian family 2) + raw IPv4 from an Ethernet frame. */
export const nullLoopback = ethFrame => bytes([2, 0, 0, 0], ethFrame.subarray(14));

export const meta = (seq, tsNs) => frameMeta({ seq: BigInt(seq), tsNs: BigInt(tsNs) });

export const dec = (t, seq, frame) => decode(LINKTYPE.ETHERNET, frame, meta(seq, BigInt(seq) * 1_000_000n), t);

export const values = (d, name) => d.fieldValues(name).map(valueToString);

/** First unsigned value of a field as a bigint, or null. */
export const firstU = (d, name) => d.fieldValues(name).find(v => v.kind === 'uint')?.value ?? null;

export const countLayers = (d, name) => d.layers.filter(l => l.name === name).length;

// ---- deterministic xorshift64* PRNG (Rust `Rng`), with 32-bit halves for speed ----

const M_HI = 0x2545f491, M_LO = 0x4f6cdd1d;

/** Low 64 bits of (ahi:alo) * (bhi:blo) as [hi, lo] (16-bit limbs, exact in doubles). */
function mul64(ahi, alo, bhi, blo) {
  const a = [alo & 0xffff, alo >>> 16, ahi & 0xffff, ahi >>> 16];
  const b = [blo & 0xffff, blo >>> 16, bhi & 0xffff, bhi >>> 16];
  const out = [0, 0, 0, 0];
  let carry = 0;
  for (let k = 0; k < 4; k++) {
    let sum = carry;
    for (let i = 0; i <= k; i++) sum += a[i] * b[k - i];
    out[k] = sum % 0x10000;
    carry = Math.floor(sum / 0x10000);
  }
  return [((out[3] << 16) | out[2]) >>> 0, ((out[1] << 16) | out[0]) >>> 0];
}

export class Rng {
  /** @param {bigint} seed non-zero */
  constructor(seed) {
    const s = BigInt.asUintN(64, BigInt(seed));
    this.hi = Number(s >> 32n);
    this.lo = Number(s & 0xffff_ffffn);
  }

  /** Next output as [hi, lo] u32 halves. */
  nextParts() {
    let { hi, lo } = this;
    // x ^= x >> 12
    lo = (lo ^ ((lo >>> 12) | (hi << 20))) >>> 0;
    hi = (hi ^ (hi >>> 12)) >>> 0;
    // x ^= x << 25
    hi = (hi ^ ((hi << 25) | (lo >>> 7))) >>> 0;
    lo = (lo ^ (lo << 25)) >>> 0;
    // x ^= x >> 27
    lo = (lo ^ ((lo >>> 27) | (hi << 5))) >>> 0;
    hi = (hi ^ (hi >>> 27)) >>> 0;
    this.hi = hi;
    this.lo = lo;
    return mul64(hi, lo, M_HI, M_LO);
  }

  /** Next output as a u64 bigint. */
  next() {
    const [hi, lo] = this.nextParts();
    return (BigInt(hi) << 32n) | BigInt(lo);
  }

  /** next() % n for 0 < n < 2^26 (0 for n = 0). */
  below(n) {
    if (n === 0) return 0;
    const [hi, lo] = this.nextParts();
    return ((hi % n) * (0x1_0000_0000 % n) + (lo % n)) % n;
  }

  /** Low 32 bits of next(). */
  nextU32() { return this.nextParts()[1]; }

  bytes(len) {
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) out[i] = (this.nextParts()[1] >>> 24) & 0xff;
    return out;
  }
}

/** Reference xorshift64* in bigint arithmetic (to check Rng). */
export function rngReference(seed, count) {
  let x = BigInt.asUintN(64, BigInt(seed));
  const out = [];
  for (let i = 0; i < count; i++) {
    x ^= x >> 12n;
    x = BigInt.asUintN(64, x ^ (x << 25n));
    x ^= x >> 27n;
    out.push(BigInt.asUintN(64, x * 0x2545_f491_4f6c_dd1dn));
  }
  return out;
}
