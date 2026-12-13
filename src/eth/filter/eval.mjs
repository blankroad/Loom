// Evaluation over `Decoded.fieldValues`. Port of loom-eth-filter/src/eval.rs.
// Multi-value fields: a test is true if **any** value satisfies it. `a != b` is evaluated as
// `not (a == b)`.
//
// A value under test (Rust `Val`): { f: FieldValue } (decoded), { bytes: Uint8Array } (a slice) or
// { time: bigint } (computed relative time in ns).

import { FieldType } from '../value.mjs';
import { utf8 } from './common.mjs';

/** @returns {boolean} */
export function evaluate(n, d, cx) {
  switch (n.t) {
    case 'or': return n.parts.some(x => evaluate(x, d, cx));
    case 'and': return n.parts.every(x => evaluate(x, d, cx));
    case 'not': return !evaluate(n.inner, d, cx);
    case 'exists': return values(n.sel, d, cx).length > 0;
    case 'cmp': {
      const vals = values(n.sel, d, cx);
      if (n.op === 'Ne') return !vals.some(v => cmp(v, n.lit) === 0);
      return vals.some(v => {
        const c = cmp(v, n.lit);
        if (c === null) return false;
        switch (n.op) {
          case 'Eq': return c === 0;
          case 'Lt': return c < 0;
          case 'Le': return c <= 0;
          case 'Gt': return c > 0;
          case 'Ge': return c >= 0;
          default: return false;
        }
      });
    }
    case 'contains': return values(n.sel, d, cx).some(v => {
      const h = asBytes(v);
      return h !== null && (n.needle.length === 0 || indexOf(h, n.needle) >= 0);
    });
    case 'matchStr': return values(n.sel, d, cx).some(v => v.f !== undefined && v.f.kind === 'str' && n.re.isMatch(v.f.value));
    case 'matchBytes': return values(n.sel, d, cx).some(v => {
      const b = asBytes(v);
      return b !== null && n.re.isMatch(b);
    });
    case 'in': return values(n.sel, d, cx).some(v => n.items.some(it => {
      if (it.t === 'one') return cmp(v, it.lit) === 0;
      const lo = cmp(v, it.lo);
      const hi = cmp(v, it.hi);
      return lo !== null && lo >= 0 && hi !== null && hi <= 0;
    }));
    default: return false;
  }
}

function values(s, d, cx) {
  if (s.def.type === FieldType.TimeRel) {
    const ts = d.meta.tsNs;
    const v = s.def.name === 'frame.time_delta' ? ts - (cx.prevTsNs ?? ts) : ts - cx.timeRefNs;
    return [{ time: v }];
  }
  const fvs = d.fieldValues(s.def.name);
  if (s.slice === null) return fvs.map(f => ({ f }));
  const out = [];
  for (const fv of fvs) {
    const b = bytesOf(fv);
    if (b === null) continue;
    const cut = applySlice(b, s.slice);
    if (cut !== null) out.push({ bytes: cut });
  }
  return out;
}

function bytesOf(fv) {
  switch (fv.kind) {
    case 'bytes': case 'mac': case 'ipv4': case 'ipv6': return fv.value;
    case 'str': return utf8(fv.value);
    default: return null; // uint, bool
  }
}

function asBytes(v) {
  if (v.f !== undefined) return bytesOf(v.f);
  if (v.bytes !== undefined) return v.bytes;
  return null;
}

function applySlice(b, s) {
  const len = BigInt(b.length);
  const start = s.start < 0n ? len + s.start : s.start;
  if (start < 0n || start > len) return null;
  const end = s.len === null ? len : start + s.len;
  if (end > len) return null;
  return b.subarray(Number(start), Number(end));
}

function indexOf(h, needle) {
  outer: for (let i = 0; i + needle.length <= h.length; i++) {
    for (let j = 0; j < needle.length; j++) if (h[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

const sign = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** Lexicographic order of byte strings (Rust `[u8]::cmp`). */
function cmpBytes(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return sign(a.length, b.length);
}

/** Rust `str::cmp` (UTF-8 byte order = code point order). */
function cmpStr(a, b) {
  if (a === b) return 0;
  const ia = a[Symbol.iterator]();
  const ib = b[Symbol.iterator]();
  for (;;) {
    const x = ia.next();
    const y = ib.next();
    if (x.done || y.done) return x.done && y.done ? 0 : x.done ? -1 : 1;
    const c = sign(x.value.codePointAt(0), y.value.codePointAt(0));
    if (c !== 0) return c;
  }
}

/** True if `a` lies in the network `addr/prefix`. */
function inNet(a, addr, prefix) {
  for (let bit = 0; bit < prefix; bit++) {
    const byte = bit >> 3;
    const mask = 0x80 >> (bit & 7);
    if ((a[byte] & mask) !== (addr[byte] & mask)) return false;
  }
  return true;
}

function network(addr, prefix) {
  const out = Uint8Array.from(addr);
  for (let bit = prefix; bit < out.length * 8; bit++) out[bit >> 3] &= ~(0x80 >> (bit & 7));
  return out;
}

function cmpIp(a, lit, full) {
  if (lit.prefix < full) {
    // CIDR: equal when inside the network, else order by address.
    return inNet(a, lit.addr, lit.prefix) ? 0 : cmpBytes(a, network(lit.addr, lit.prefix));
  }
  return cmpBytes(a, lit.addr);
}

/** Ordering of a value against a literal (-1, 0, 1); null = not comparable (type mismatch). */
function cmp(v, lit) {
  if (v.time !== undefined) return lit.k === 'time' ? sign(v.time, lit.v) : null;
  if (v.bytes !== undefined) return lit.k === 'bytes' ? cmpBytes(v.bytes, lit.v) : null;
  const f = v.f;
  switch (f.kind) {
    case 'uint': return lit.k === 'uint' ? sign(f.value, lit.v) : null;
    case 'bool': return lit.k === 'bool' ? sign(Number(f.value), Number(lit.v)) : null;
    case 'bytes': return lit.k === 'bytes' ? cmpBytes(f.value, lit.v) : null;
    case 'str': return lit.k === 'str' ? cmpStr(f.value, lit.v) : null;
    case 'mac': return lit.k === 'mac' ? cmpBytes(f.value, lit.v) : null;
    case 'ipv4': return lit.k === 'v4' ? cmpIp(f.value, lit, 32) : null;
    case 'ipv6': return lit.k === 'v6' ? cmpIp(f.value, lit, 128) : null;
    default: return null;
  }
}
