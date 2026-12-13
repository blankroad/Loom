// Type checking: resolves fields against the decode registry, parses literals for the field type,
// checks operator/type combinations, and builds the compiled node tree.
// Port of loom-eth-filter/src/compile.rs.
//
// Lit  = { k: 'uint', v: bigint } | { k: 'bool', v: boolean } | { k: 'bytes', v: Uint8Array }
//      | { k: 'str', v: string } | { k: 'v4'|'v6', addr: Uint8Array, prefix: number }
//      | { k: 'mac', v: Uint8Array } | { k: 'time', v: bigint }  (seconds as nanoseconds)
// Item = { t: 'one', lit } | { t: 'range', lo, hi }
// Sel  = { def, slice: { start: bigint, len: bigint|null } | null }  — start < 0 counts from the end
// Node = { t: 'or'|'and', parts } | { t: 'not', inner } | { t: 'exists', sel } | { t: 'cmp', sel, op, lit }
//      | { t: 'contains', sel, needle } | { t: 'matchStr'|'matchBytes', sel, re } | { t: 'in', sel, items }

import { fieldDef } from '../fields.mjs';
import { FieldType, uintMax } from '../value.mjs';
import { err, MAX_REGEX_LEN, REGEX_SIZE_LIMIT, utf8Len } from './common.mjs';
import { compileRegex, RegexError } from './regex.mjs';

const I64_MIN = -(2n ** 63n);
const I64_MAX = 2n ** 63n - 1n;
const I128_MAX = 2n ** 127n - 1n;
const U64_MAX = 2n ** 64n - 1n;

/** Effective value type after slicing (slices and protocols compare as bytes). */
export function selType(sel) {
  if (sel.slice !== null || sel.def.type === FieldType.Protocol) return FieldType.Bytes;
  return sel.def.type;
}

/** @param {object} ast  @param {string[]} used canonical field names, first-use order (mutated) */
export function compile(ast, used) {
  switch (ast.t) {
    case 'or': case 'and': return { t: ast.t, parts: ast.parts.map(a => compile(a, used)) };
    case 'not': return { t: 'not', inner: compile(ast.inner, used) };
    default: return test(ast.field, ast.rel, used);
  }
}

function sel(f, used) {
  const def = fieldDef(f.name);
  if (!def) throw err(f.pos, 'a known field name', `unknown field \`${f.name}\``);
  if (!used.includes(def.name)) used.push(def.name);
  let slice = null;
  if (f.slice !== null) {
    const t = def.type;
    if (t === FieldType.U8 || t === FieldType.U16 || t === FieldType.U32 || t === FieldType.U64
      || t === FieldType.Bool || t === FieldType.TimeRel) {
      throw err(f.slice.pos, 'a byte-valued field', `\`${def.name}\` cannot be sliced`);
    }
    slice = parseSlice(f.slice.text, f.slice.pos);
  }
  return { def, slice };
}

/** Rust `str::parse::<i64>`: optional sign, ASCII digits, in range; else null. */
function parseI64(s) {
  if (!/^[+-]?[0-9]+$/.test(s)) return null;
  const n = BigInt(s);
  return n < I64_MIN || n > I64_MAX ? null : n;
}

function parseSlice(spec, pos) {
  const bad = () => err(pos + 1, 'a slice like 0:3, :2, 4:, 2-4 or 5', `bad slice \`${spec}\``);
  const int = s => {
    const n = parseI64(s);
    if (n === null) throw bad();
    return n;
  };
  const colon = spec.indexOf(':');
  if (colon >= 0) {
    const a = spec.slice(0, colon);
    const b = spec.slice(colon + 1);
    const start = a === '' ? 0n : int(a);
    let len = null;
    if (b !== '') {
      len = int(b);
      if (len < 0n) throw bad();
    }
    return { start, len };
  }
  // `a-b` (inclusive range); a leading `-` alone means a negative offset.
  const dash = spec.indexOf('-', 1);
  if (dash >= 1) {
    const s = int(spec.slice(0, dash));
    const e = int(spec.slice(dash + 1));
    if (e < s || s < 0n) throw bad();
    const len = e - s + 1n;
    if (len > I64_MAX) throw bad(); // i64 arithmetic in Rust
    return { start: s, len };
  }
  return { start: int(spec), len: 1n };
}

function test(f, rel, used) {
  const s = sel(f, used);
  const ty = selType(s);
  if (rel === null) return { t: 'exists', sel: s };
  switch (rel.t) {
    case 'cmp': {
      if ((rel.op === 'Lt' || rel.op === 'Le' || rel.op === 'Gt' || rel.op === 'Ge') && ty === FieldType.Bool) {
        throw err(rel.pos, '== or !=', `\`${s.def.name}\` is boolean; ordering is not defined`);
      }
      return { t: 'cmp', sel: s, op: rel.op, lit: literal(ty, rel.value) };
    }
    case 'contains': {
      const v = rel.value;
      let needle;
      if (ty === FieldType.Bytes) {
        const lit = literal(FieldType.Bytes, v);
        if (lit.k !== 'bytes') throw err(v.pos, 'bytes or a string', 'bad contains value');
        needle = lit.v;
      } else if (ty === FieldType.Str) {
        needle = v.bytes;
      } else {
        throw err(rel.pos, 'a string or byte field', `\`contains\` not defined for \`${s.def.name}\``);
      }
      return { t: 'contains', sel: s, needle };
    }
    case 'matches': {
      const v = rel.value;
      if (!v.quoted) throw err(v.pos, 'a quoted regular expression', '`matches` needs a quoted string');
      if (utf8Len(v.raw) > MAX_REGEX_LEN) {
        throw err(v.pos, 'a shorter pattern', `pattern longer than ${MAX_REGEX_LEN} bytes`);
      }
      if (ty !== FieldType.Str && ty !== FieldType.Bytes) {
        throw err(rel.pos, 'a string or byte field', `\`matches\` not defined for \`${s.def.name}\``);
      }
      let re;
      try {
        re = compileRegex(v.raw, { unicode: ty === FieldType.Str, sizeLimit: REGEX_SIZE_LIMIT });
      } catch (e) {
        if (e instanceof RegexError) throw err(v.pos, 'a valid regular expression', e.message);
        throw e;
      }
      return { t: ty === FieldType.Str ? 'matchStr' : 'matchBytes', sel: s, re };
    }
    default: { // in
      const orderable = ty !== FieldType.Bool;
      const items = rel.items.map(it => {
        if (it.t === 'one') return { t: 'one', lit: literal(ty, it.value) };
        if (!orderable) throw err(rel.pos, 'single values', 'ranges are not defined for booleans');
        return { t: 'range', lo: literal(ty, it.lo), hi: literal(ty, it.hi) };
      });
      return { t: 'in', sel: s, items };
    }
  }
}

/**
 * Parses a literal for a field type. An unquoted word that names a field (and does not parse
 * as a literal) is reported as an unsupported field-to-field comparison.
 */
function literal(ty, v) {
  if (v.quoted && v.badEscape !== null) {
    throw err(v.badEscape, '\\" \\\\ \\n \\t \\r \\0 \\xHH', 'unknown escape in string');
  }
  try {
    return parseLit(ty, v);
  } catch (e) {
    if (!v.quoted && fieldDef(v.text) !== null) throw err(v.pos, 'a literal', 'comparing two fields is not supported');
    throw e;
  }
}

function parseLit(ty, v) {
  const t = v.text;
  const bad = what => err(v.pos, what, `\`${t}\` is not ${what}`);
  switch (ty) {
    case FieldType.U8: case FieldType.U16: case FieldType.U32: case FieldType.U64: {
      if (v.quoted) throw bad('an integer');
      const n = parseUint(t);
      if (n === null) throw bad('an integer');
      const max = uintMax(ty) ?? U64_MAX;
      if (n > max) throw err(v.pos, 'a smaller integer', `${n} is larger than ${max}`);
      return { k: 'uint', v: n };
    }
    case FieldType.Bool:
      switch (asciiLower(t)) {
        case 'true': case '1': return { k: 'bool', v: true };
        case 'false': case '0': return { k: 'bool', v: false };
        default: throw bad('a boolean (true, false, 1, 0)');
      }
    case FieldType.Bytes: case FieldType.Protocol: {
      if (v.quoted) return { k: 'bytes', v: v.bytes };
      const b = parseBytes(t);
      if (b === null) throw bad('a byte string (aa:bb:cc)');
      return { k: 'bytes', v: b };
    }
    case FieldType.Str: return { k: 'str', v: t };
    case FieldType.Ipv4: {
      const net = t.includes('/') ? parseIpv4Net(t) : wholeAddr(parseIpv4(t), 32);
      if (net === null) throw bad('an IPv4 address or CIDR');
      return { k: 'v4', ...net };
    }
    case FieldType.Ipv6: {
      const net = t.includes('/') ? parseIpv6Net(t) : wholeAddr(parseIpv6(t), 128);
      if (net === null) throw bad('an IPv6 address or CIDR');
      return { k: 'v6', ...net };
    }
    case FieldType.Mac: {
      const b = parseBytes(t);
      if (b === null || b.length !== 6) throw bad('a MAC address (aa:bb:cc:dd:ee:ff)');
      return { k: 'mac', v: b };
    }
    case FieldType.TimeRel: {
      const ns = parseSecs(t);
      if (ns === null) throw bad('seconds (e.g. 1.5)');
      return { k: 'time', v: ns };
    }
    default: throw bad('a literal');
  }
}

const asciiLower = s => s.replace(/[A-Z]/g, c => c.toLowerCase());
const wholeAddr = (addr, prefix) => (addr === null ? null : { addr, prefix });

/**
 * Rust `uN::from_str_radix`: one optional leading `+`, then at least one digit of the radix
 * (either case), value at most `max`; else null.
 */
function fromStrRadix(s, radix, max) {
  let body = s;
  if (body.length > 1 && body[0] === '+') body = body.slice(1);
  if (body === '') return null;
  const digit = radix === 16 ? /^[0-9A-Fa-f]+$/ : radix === 2 ? /^[01]+$/ : /^[0-9]+$/;
  if (!digit.test(body)) return null;
  const prefix = radix === 16 ? '0x' : radix === 2 ? '0b' : '';
  const n = BigInt(prefix + body);
  return n > max ? null : n;
}

function parseUint(t) {
  if (t.startsWith('0x') || t.startsWith('0X')) return fromStrRadix(t.slice(2), 16, U64_MAX);
  if (t.startsWith('0b')) return fromStrRadix(t.slice(2), 2, U64_MAX);
  if (t === '' || !/^[0-9]+$/.test(t)) return null;
  const n = BigInt(t);
  return n > U64_MAX ? null : n;
}

/** `aa:bb:cc`, `aa-bb-cc`, `aa.bb.cc` (1–2 hex digits per group) or contiguous even-length hex. */
export function parseBytes(t) {
  if (t === '') return null;
  // Any non-ASCII text fails in Rust too (bad digit or non-boundary slice).
  if (/[^\x00-\x7f]/.test(t)) return null;
  const m = t.match(/[:.-]/);
  const out = [];
  if (m) {
    for (const g of t.split(m[0])) {
      if (g.length < 1 || g.length > 2) return null;
      const n = fromStrRadix(g, 16, 0xffn);
      if (n === null) return null;
      out.push(Number(n));
    }
    return Uint8Array.from(out);
  }
  if (t.length % 2 !== 0) return null;
  for (let i = 0; i < t.length; i += 2) {
    const n = fromStrRadix(t.slice(i, i + 2), 16, 0xffn);
    if (n === null) return null;
    out.push(Number(n));
  }
  return Uint8Array.from(out);
}

/** Decimal seconds → nanoseconds (`1`, `1.5`, `-0.25`, up to 9 fractional digits). */
function parseSecs(t) {
  const neg = t.startsWith('-');
  const body = neg ? t.slice(1) : t;
  const dot = body.indexOf('.');
  const int = dot >= 0 ? body.slice(0, dot) : body;
  const frac = dot >= 0 ? body.slice(dot + 1) : '';
  if (int === '' && frac === '') return null;
  if (!/^[0-9]*$/.test(int) || !/^[0-9]*$/.test(frac) || frac.length > 9) return null;
  const i = int === '' ? 0n : BigInt(int);
  const f = frac === '' ? 0n : BigInt(frac) * 10n ** BigInt(9 - frac.length);
  if (i > I128_MAX) return null;
  const ns = i * 1_000_000_000n + f;
  if (ns > I128_MAX) return null;
  return neg ? -ns : ns;
}

// ---- IP addresses ----
// Plain addresses follow Rust std (`Ipv4Addr`/`Ipv6Addr::from_str`); CIDR text follows the `ipnet`
// crate's own parser, which differs: IPv4 octets may have leading zeros there, and `::` may stand
// for zero groups.

/** Minimal cursor parser shared by both grammars. */
class Cur {
  constructor(s) { this.s = s; this.i = 0; }
  eof() { return this.i >= this.s.length; }
  atomically(fn) {
    const at = this.i;
    const r = fn();
    if (r === null) this.i = at;
    return r;
  }
  char(c) { return this.atomically(() => (this.s[this.i] === c ? (this.i++, c) : null)); }
  digit(radix) {
    const c = this.s[this.i];
    if (c === undefined) return null;
    const d = parseInt(c, radix);
    if (Number.isNaN(d) || !/^[0-9A-Za-z]$/.test(c)) return null;
    this.i++;
    return d;
  }
}

// std: read_number(radix, Some(max_digits), allow_zero_prefix) for u8 / u16.
function stdNumber(p, radix, maxDigits, allowZeroPrefix, max) {
  return p.atomically(() => {
    const leadingZero = p.s[p.i] === '0';
    let r = 0, count = 0;
    for (let d = p.digit(radix); d !== null; d = p.digit(radix)) {
      r = r * radix + d;
      if (++count > maxDigits) return null;
    }
    if (count === 0) return null;
    if (!allowZeroPrefix && leadingZero && count > 1) return null;
    return r > max ? null : r;
  });
}

function stdIpv4(p) {
  return p.atomically(() => {
    const out = [];
    for (let i = 0; i < 4; i++) {
      const g = p.atomically(() => {
        if (i > 0 && p.char('.') === null) return null;
        return stdNumber(p, 10, 3, false, 0xff);
      });
      if (g === null) return null;
      out.push(g);
    }
    return out;
  });
}

function stdIpv6(p) {
  const readGroups = (groups, limit) => {
    for (let i = 0; i < limit; i++) {
      if (i < limit - 1) {
        const v4 = p.atomically(() => (i > 0 && p.char(':') === null ? null : stdIpv4(p)));
        if (v4 !== null) {
          groups[i] = (v4[0] << 8) | v4[1];
          groups[i + 1] = (v4[2] << 8) | v4[3];
          return [i + 2, true];
        }
      }
      const g = p.atomically(() => (i > 0 && p.char(':') === null ? null : stdNumber(p, 16, 4, true, 0xffff)));
      if (g === null) return [i, false];
      groups[i] = g;
    }
    return [limit, false];
  };
  return p.atomically(() => {
    const head = new Array(8).fill(0);
    const [headSize, headV4] = readGroups(head, 8);
    if (headSize === 8) return head;
    if (headV4) return null;
    if (p.char(':') === null || p.char(':') === null) return null;
    const tail = new Array(7).fill(0);
    const [tailSize] = readGroups(tail, 8 - (headSize + 1));
    for (let k = 0; k < tailSize; k++) head[8 - tailSize + k] = tail[k];
    return head;
  });
}

const groupsToBytes = g => Uint8Array.from(g.flatMap(w => [w >> 8, w & 0xff]));

function whole(s, read) {
  const p = new Cur(s);
  const r = read(p);
  return r !== null && p.eof() ? r : null;
}

/** Rust `Ipv4Addr::from_str`. */
export function parseIpv4(s) {
  const r = whole(s, stdIpv4);
  return r === null ? null : Uint8Array.from(r);
}

/** Rust `Ipv6Addr::from_str`. */
export function parseIpv6(s) {
  const r = whole(s, stdIpv6);
  return r === null ? null : groupsToBytes(r);
}

// ipnet: read_number(radix, max_digits, upto).
function netNumber(p, radix, maxDigits, upto) {
  return p.atomically(() => {
    let r = 0, count = 0;
    for (;;) {
      const d = p.digit(radix);
      if (d === null) return count === 0 ? null : r;
      r = r * radix + d;
      if (++count > maxDigits || r >= upto) return null;
    }
  });
}

function netIpv4(p) {
  return p.atomically(() => {
    const out = [];
    for (let i = 0; i < 4; i++) {
      if (i !== 0 && p.char('.') === null) return null;
      const g = netNumber(p, 10, 3, 0x100);
      if (g === null) return null;
      out.push(g);
    }
    return out;
  });
}

function netIpv6(p) {
  const readGroups = (groups, limit) => {
    let i = 0;
    while (i < limit) {
      if (i < limit - 1) {
        const v4 = p.atomically(() => (i === 0 || p.char(':') !== null ? netIpv4(p) : null));
        if (v4 !== null) {
          groups[i] = (v4[0] << 8) | v4[1];
          groups[i + 1] = (v4[2] << 8) | v4[3];
          return [i + 2, true];
        }
      }
      const g = p.atomically(() => (i === 0 || p.char(':') !== null ? netNumber(p, 16, 4, 0x10000) : null));
      if (g === null) return [i, false];
      groups[i] = g;
      i++;
    }
    return [i, false];
  };
  return p.atomically(() => {
    const head = new Array(8).fill(0);
    const [headSize, headV4] = readGroups(head, 8);
    if (headSize === 8) return head;
    if (headV4) return null;
    if (p.char(':') === null || p.char(':') === null) return null;
    const tail = new Array(8).fill(0);
    const [tailSize] = readGroups(tail, 8 - headSize);
    const gs = new Array(8).fill(0);
    for (let k = 0; k < headSize; k++) gs[k] = head[k];
    for (let k = 0; k < tailSize; k++) gs[8 - tailSize + k] = tail[k];
    return gs;
  });
}

function readNet(s, readAddr, prefixDigits, upto, toBytes) {
  return whole(s, p => p.atomically(() => {
    const a = readAddr(p);
    if (a === null || p.char('/') === null) return null;
    const prefix = netNumber(p, 10, prefixDigits, upto);
    return prefix === null ? null : { addr: toBytes(a), prefix };
  }));
}

/** `ipnet::Ipv4Net::from_str` → { addr, prefix } (host bits kept, like ipnet). */
export const parseIpv4Net = s => readNet(s, netIpv4, 2, 33, a => Uint8Array.from(a));
/** `ipnet::Ipv6Net::from_str`. */
export const parseIpv6Net = s => readNet(s, netIpv6, 3, 129, groupsToBytes);
