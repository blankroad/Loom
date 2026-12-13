// Linear-time regular expressions for the display filter's `matches` / `~` operator.
//
// The Rust filter used the `regex` crate, which never backtracks. JS RegExp does, and a pattern as
// plain as `.*foo` takes ~100 s on a 256 KiB frame there, so a filter could stall the whole daemon.
// This module keeps the Rust guarantee: it parses the Rust `regex` syntax, compiles it to a
// Thompson NFA and runs a Pike VM, O(pattern × input), with no backtracking.
//
// Only `is_match` is needed, so capture groups, greedy/lazy and leftmost-first priority do not
// change the result and are parsed but not tracked.
//
// Supported (Rust `regex` syntax): literals and escapes (`\n \t \r \a \f \v`, `\xHH`, `\x{H..}`,
// `\uHHHH`, `\u{..}`, `\UHHHHHHHH`, `\U{..}`, escaped punctuation), `.`, classes with ranges,
// negation, nesting, `&&` `--` `~~`, `[[:alpha:]]`, Perl classes `\d \s \w` (+ negations),
// `\p{..}`/`\P{..}` (str mode), anchors `^ $ \A \z`, word boundaries `\b \B \< \>`,
// `\b{start}` `\b{end}` `\b{start-half}` `\b{end-half}`, groups `( )`, `(?: )`, `(?P<n> )`,
// `(?<n> )`, flags `i m s U x R` as `(?flags)` and `(?flags: )`, repetition `* + ? {n} {n,} {n,m}`
// with a lazy `?` suffix. Errors like Rust: look-around and backreferences.
// Not supported (explicit error): the `u` flag (Unicode is fixed per mode, see below).
//
// Modes (Rust RegexBuilder vs bytes::RegexBuilder with unicode(false)):
//   unicode: true  — subject is a JS string, matched by code point; `\w \d \s \b` are Unicode.
//   unicode: false — subject is a Uint8Array; every class is a byte class; `\w \d \s \b` are ASCII;
//                    `\xHH` is a byte; non-ASCII literals and `\p` are errors.

const MAX_NEST = 250; // regex-syntax default nest limit
// Approximate cost of one NFA state against the Rust size limit. Each repeated copy is charged two
// extra states, so `(\\w{100}){100}` is refused like in Rust and the worst case stays bounded
// (about (?s).{1000}x on 256 KiB ≈ 2 s; ordinary patterns on a frame take microseconds).
const INSTR_BYTES = 32;

export class RegexError extends Error {
  constructor(kind, pattern, at, width = 1) {
    super(formatError(kind, pattern, at, width));
    this.name = 'RegexError';
    this.kind = kind;
  }
}

/** Shape of Rust `regex::Error::Syntax` Display (single-line patterns). */
function formatError(kind, pattern, at, width) {
  if (at === null || pattern.includes('\n')) return `regex parse error:\nerror: ${kind}`;
  const chars = Array.from(pattern);
  const col = Math.min(at, chars.length);
  return `regex parse error:\n    ${pattern}\n    ${' '.repeat(col)}${'^'.repeat(Math.max(1, width))}\nerror: ${kind}`;
}

// ---------- character predicates ----------

const propCache = new Map();

function propRegex(body) {
  if (propCache.has(body)) return propCache.get(body);
  let re = null;
  try { re = new RegExp(`^\\p{${body}}$`, 'u'); } catch { re = null; }
  propCache.set(body, re);
  return re;
}

const fromCp = cp => String.fromCodePoint(cp);
const W_UNI = new RegExp('^[\\p{Alphabetic}\\p{M}\\p{Nd}\\p{Pc}\\p{Join_Control}]$', 'u');
const D_UNI = /^\p{Nd}$/u;
const S_UNI = /^\p{White_Space}$/u;

const isAsciiWord = cp => (cp >= 0x30 && cp <= 0x39) || (cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a) || cp === 0x5f;
const isAsciiDigit = cp => cp >= 0x30 && cp <= 0x39;
const isAsciiSpace = cp => cp === 0x20 || (cp >= 0x09 && cp <= 0x0d);
const isSurrogate = cp => cp >= 0xd800 && cp <= 0xdfff;

function uniWord(cp) {
  if (cp < 0x80) return isAsciiWord(cp);
  return !isSurrogate(cp) && W_UNI.test(fromCp(cp));
}

const PERL = {
  d: [cp => (cp < 0x80 ? isAsciiDigit(cp) : !isSurrogate(cp) && D_UNI.test(fromCp(cp))), isAsciiDigit],
  s: [cp => (cp < 0x80 ? isAsciiSpace(cp) : !isSurrogate(cp) && S_UNI.test(fromCp(cp))), isAsciiSpace],
  w: [uniWord, isAsciiWord],
};

const range = (lo, hi) => cp => cp >= lo && cp <= hi;
const anyOf = (...preds) => cp => preds.some(p => p(cp));

const ASCII_CLASSES = {
  alnum: anyOf(range(0x30, 0x39), range(0x41, 0x5a), range(0x61, 0x7a)),
  alpha: anyOf(range(0x41, 0x5a), range(0x61, 0x7a)),
  ascii: range(0x00, 0x7f),
  blank: cp => cp === 0x09 || cp === 0x20,
  cntrl: anyOf(range(0x00, 0x1f), cp => cp === 0x7f),
  digit: range(0x30, 0x39),
  graph: range(0x21, 0x7e),
  lower: range(0x61, 0x7a),
  print: range(0x20, 0x7e),
  punct: anyOf(range(0x21, 0x2f), range(0x3a, 0x40), range(0x5b, 0x60), range(0x7b, 0x7e)),
  space: isAsciiSpace,
  upper: range(0x41, 0x5a),
  word: isAsciiWord,
  xdigit: anyOf(range(0x30, 0x39), range(0x41, 0x46), range(0x61, 0x66)),
};

/** Simple case variants of a code point (approximation of Unicode simple case folding). */
function caseVariants(cp, unicode) {
  if (cp < 0x80 || !unicode) {
    if (cp >= 0x41 && cp <= 0x5a) return [cp, cp + 0x20];
    if (cp >= 0x61 && cp <= 0x7a) return [cp, cp - 0x20];
    return [cp];
  }
  if (isSurrogate(cp)) return [cp];
  const out = [cp];
  const one = s => {
    const c = s.codePointAt(0);
    if (c !== undefined && fromCp(c) === s && !out.includes(c)) out.push(c);
    return c !== undefined && fromCp(c) === s ? s : null;
  };
  const ch = fromCp(cp);
  const lo = one(ch.toLowerCase());
  const up = one(ch.toUpperCase());
  if (lo) one(lo.toUpperCase());
  if (up) one(up.toLowerCase());
  return out;
}

/** Unicode property name → JS `\p{..}` body (Rust accepts loose names; JS needs canonical ones). */
function resolveProperty(spec) {
  const canon = s => s.trim().split(/[\s_-]+/).filter(Boolean)
    .map(w => w[0].toUpperCase() + w.slice(1).toLowerCase()).join('_');
  const pick = (...bodies) => bodies.find(b => b && propRegex(b)) ?? null;
  const kv = spec.match(/^([^=:!]*)(!=|=|:)(.*)$/);
  if (kv) {
    const key = kv[1].replace(/[\s_-]/g, '').toLowerCase();
    const value = kv[3];
    const prop = { gc: 'General_Category', generalcategory: 'General_Category', sc: 'Script', script: 'Script',
      scx: 'Script_Extensions', scriptextensions: 'Script_Extensions' }[key];
    if (!prop) return null;
    const body = pick(`${prop}=${value.trim()}`, `${prop}=${canon(value)}`, `${prop}=${value.replace(/[\s_-]/g, '').toUpperCase()}`);
    return body ? { body, neg: kv[2] === '!=' } : null;
  }
  const short = spec.replace(/[\s_-]/g, '');
  const body = pick(spec.trim(), canon(spec), short.length <= 2 ? short[0]?.toUpperCase() + short.slice(1).toLowerCase() : null,
    `Script=${spec.trim()}`, `Script=${canon(spec)}`);
  return body ? { body, neg: false } : null;
}

// ---------- parser ----------

const isHex = c => /^[0-9A-Fa-f]$/.test(c);
const isMeta = c => '\\.+*?()|[]{}^$#&-~'.includes(c);
const isEscapable = c => isMeta(c) || (c.length === 1 && c.charCodeAt(0) < 0x80 && !/[0-9A-Za-z<>]/.test(c));
const isWs = c => /^\p{White_Space}$/u.test(c);

class Parser {
  constructor(pattern, unicode) {
    this.pattern = pattern;
    this.chars = Array.from(pattern);
    this.i = 0;
    this.unicode = unicode;
    this.flags = { i: false, m: false, s: false, U: false, x: false, R: false };
    this.depth = 0;
    this.names = new Set();
  }

  err(kind, at = this.i, width = 1) { return new RegexError(kind, this.pattern, at, width); }
  eof() { return this.i >= this.chars.length; }
  peek(k = 0) { return this.chars[this.i + k]; }

  /** In verbose mode skips whitespace and `#` comments. */
  space() {
    if (!this.flags.x) return;
    while (!this.eof()) {
      const c = this.peek();
      if (isWs(c)) { this.i++; continue; }
      if (c === '#') {
        while (!this.eof() && this.peek() !== '\n') this.i++;
        continue;
      }
      break;
    }
  }

  nest(at) {
    if (++this.depth > MAX_NEST) throw this.err('exceed the maximum number of nested parentheses/brackets (250)', at);
  }

  parse() {
    const node = this.alt();
    if (!this.eof()) throw this.err('unopened group');
    return node;
  }

  alt() {
    const branches = [this.concat()];
    while (!this.eof() && this.peek() === '|') {
      this.i++;
      branches.push(this.concat());
    }
    return branches.length === 1 ? branches[0] : { t: 'alt', xs: branches };
  }

  concat() {
    const xs = [];
    for (;;) {
      this.space();
      if (this.eof()) break;
      const c = this.peek();
      if (c === '|' || c === ')') break;
      if (c === '*' || c === '+' || c === '?' || c === '{') {
        this.repeat(xs);
        continue;
      }
      xs.push(this.atom());
    }
    return xs.length === 1 ? xs[0] : { t: 'cat', xs };
  }

  repeat(xs) {
    const start = this.i;
    const last = xs.pop();
    if (!last || last.t === 'flags') throw this.err('repetition operator missing expression', start);
    const c = this.peek();
    let min, max;
    if (c === '{') {
      this.i++;
      this.space();
      const lo = this.decimal(start);
      this.space();
      if (this.eof()) throw this.err('unclosed counted repetition', start);
      if (this.peek() === ',') {
        this.i++;
        this.space();
        if (this.peek() === '}') {
          if (lo === null) throw this.err('repetition quantifier expects a valid decimal', start);
          [min, max] = [lo, Infinity];
        } else {
          if (lo === null) throw this.err('repetition quantifier expects a valid decimal', start);
          const hi = this.decimal(start);
          if (hi === null) throw this.err('repetition quantifier expects a valid decimal', start);
          this.space();
          [min, max] = [lo, hi];
        }
      } else {
        if (lo === null) throw this.err('repetition quantifier expects a valid decimal', start);
        [min, max] = [lo, lo];
      }
      if (this.eof() || this.peek() !== '}') throw this.err('unclosed counted repetition', start);
      this.i++;
      if (min > max) throw this.err('invalid repetition count range, the start must be <= the end', start, this.i - start);
    } else {
      this.i++;
      [min, max] = c === '*' ? [0, Infinity] : c === '+' ? [1, Infinity] : [0, 1];
    }
    this.space();
    if (!this.eof() && this.peek() === '?') this.i++; // lazy: same is_match result
    xs.push({ t: 'rep', x: last, min, max });
  }

  decimal(errAt) {
    let s = '';
    while (!this.eof() && /^[0-9]$/.test(this.peek())) s += this.chars[this.i++];
    if (s === '') return null;
    const n = Number(s);
    if (!Number.isSafeInteger(n) || n > 0xffff_ffff) throw this.err('decimal literal invalid', errAt);
    return n;
  }

  atom() {
    const at = this.i;
    const c = this.chars[this.i++];
    switch (c) {
      case '(': return this.group(at);
      case '[': return this.charNode(this.bracket(at));
      case '.': {
        const { s, R } = this.flags;
        const pred = s ? () => true : R ? cp => cp !== 0x0a && cp !== 0x0d : cp => cp !== 0x0a;
        return this.charNode({ pred, ci: false });
      }
      case '^': return { t: 'assert', k: this.flags.m ? (this.flags.R ? 'lineStartCrlf' : 'lineStart') : 'textStart' };
      case '$': return { t: 'assert', k: this.flags.m ? (this.flags.R ? 'lineEndCrlf' : 'lineEnd') : 'textEnd' };
      case '\\': return this.escapeAtom(at);
      default: return this.literal(c, at, false);
    }
  }

  literal(c, at, viaHex) {
    let cp = c.codePointAt(0);
    // Bytes mode: only the fixed `\xHH` form may name a byte above 0x7F (Rust `Literal::byte`).
    if (!this.unicode && cp > 0x7f && !viaHex) throw this.err('Unicode not allowed here', at);
    if (!this.flags.i) return this.charNode({ pred: x => x === cp, ci: false });
    const set = new Set(caseVariants(cp, this.unicode));
    const unicode = this.unicode;
    return this.charNode({ pred: x => caseVariants(x, unicode).some(v => set.has(v)), ci: true });
  }

  charNode(cls) { return { t: 'char', cls: finishClass(cls, this.unicode) }; }

  group(at) {
    this.nest(at);
    const saved = { ...this.flags };
    let node;
    if (this.peek() === '?') {
      this.i++;
      const c = this.peek();
      if (c === '=' || c === '!' || (c === '<' && (this.peek(1) === '=' || this.peek(1) === '!'))) {
        throw this.err('look-around, including look-ahead and look-behind, is not supported', at, 3);
      }
      if (c === 'P' && this.peek(1) === '<') { this.i += 2; this.groupName(at); }
      else if (c === '<') { this.i += 1; this.groupName(at); }
      else {
        const scoped = this.flagList(at);
        if (!scoped) { // `(?flags)`: applies to the rest of the enclosing group
          this.depth--;
          return { t: 'flags' };
        }
      }
    }
    node = this.alt();
    if (this.eof() || this.peek() !== ')') throw this.err('unclosed group', at);
    this.i++;
    this.flags = saved;
    this.depth--;
    return node;
  }

  groupName(at) {
    const start = this.i;
    let name = '';
    while (!this.eof() && this.peek() !== '>') name += this.chars[this.i++];
    if (this.eof()) throw this.err('unclosed capture group name', start);
    this.i++;
    if (name === '') throw this.err('empty capture group name', start);
    if (!/^[\p{Alphabetic}_][\p{Alphabetic}\p{Nd}_.[\]]*$/u.test(name)) throw this.err('invalid capture group character', start);
    if (this.names.has(name)) throw this.err('duplicate capture group name', start);
    this.names.add(name);
  }

  /** After `(?`: reads flags; returns true for `(?flags:` (scoped group), false for `(?flags)`. */
  flagList(at) {
    const seen = new Set();
    let neg = false, any = false, lastNeg = false;
    for (;;) {
      if (this.eof()) throw this.err('expected flag but got end of regex', this.i);
      const c = this.chars[this.i++];
      if (c === ':' || c === ')') {
        if (lastNeg) throw this.err('dangling flag negation operator', this.i - 2);
        if (!any && c === ')') throw this.err('empty flag set', at);
        return c === ':';
      }
      if (c === '-') {
        if (neg) throw this.err('repeated negation', this.i - 1);
        neg = true; lastNeg = true; continue;
      }
      if (c === 'u') throw this.err('the `u` flag is not supported here (Unicode is fixed by the field type)', this.i - 1);
      if (!'imsUxR'.includes(c)) throw this.err('unrecognized flag', this.i - 1);
      if (seen.has(c)) throw this.err('duplicate flag', this.i - 1);
      seen.add(c);
      any = true; lastNeg = false;
      this.flags[c] = !neg;
    }
  }

  escapeAtom(at) {
    if (this.eof()) throw this.err('incomplete escape sequence, reached end of pattern prematurely', at);
    const c = this.chars[this.i++];
    switch (c) {
      case 'A': return { t: 'assert', k: 'textStart' };
      case 'z': return { t: 'assert', k: 'textEnd' };
      case 'B': return { t: 'assert', k: 'notWordB' };
      case '<': return { t: 'assert', k: 'wordStart' };
      case '>': return { t: 'assert', k: 'wordEnd' };
      case 'b': {
        if (this.peek() === '{') {
          const close = this.chars.indexOf('}', this.i);
          const name = close < 0 ? null : this.chars.slice(this.i + 1, close).join('');
          const k = { start: 'wordStart', end: 'wordEnd', 'start-half': 'wordStartHalf', 'end-half': 'wordEndHalf' }[name];
          if (k) { this.i = close + 1; return { t: 'assert', k }; }
          // Rust treats `\b{` that is not a special word boundary as `\b` followed by a repetition.
        }
        return { t: 'assert', k: 'wordB' };
      }
      default: {
        const cls = this.escapeClass(c, at);
        if (cls.literal !== undefined) return this.literal(fromCp(cls.literal), at, cls.viaHex);
        return this.charNode(cls);
      }
    }
  }

  /** Escape usable inside or outside a class: returns { literal, viaHex } or a class { pred, ci }. */
  escapeClass(c, at) {
    const lit = (cp, viaHex = false) => ({ literal: cp, viaHex });
    switch (c) {
      case 'a': return lit(0x07);
      case 'f': return lit(0x0c);
      case 't': return lit(0x09);
      case 'n': return lit(0x0a);
      case 'r': return lit(0x0d);
      case 'v': return lit(0x0b);
      case 'x': { const fixed = this.peek() !== '{'; return lit(this.hex(2, at), fixed); }
      case 'u': return lit(this.hex(4, at));
      case 'U': return lit(this.hex(8, at));
      case 'd': case 'D': case 's': case 'S': case 'w': case 'W': {
        const base = PERL[c.toLowerCase()][this.unicode ? 0 : 1];
        const neg = c !== c.toLowerCase();
        return { pred: neg ? cp => !base(cp) : base, ci: false };
      }
      case 'p': case 'P': return this.unicodeClass(c === 'P', at);
      default:
        if (/^[0-9]$/.test(c)) throw this.err('backreferences are not supported', at, 2);
        if (isEscapable(c)) return lit(c.codePointAt(0));
        throw this.err('unrecognized escape sequence', at, 2);
    }
  }

  hex(digits, at) {
    let s = '';
    if (this.peek() === '{') {
      this.i++;
      while (!this.eof() && this.peek() !== '}') {
        const h = this.chars[this.i++];
        if (!isHex(h)) throw this.err('invalid hexadecimal digit', this.i - 1);
        s += h;
      }
      if (this.eof()) throw this.err('unclosed hexadecimal literal (missing `}`)', at);
      this.i++;
      if (s === '') throw this.err('hexadecimal literal empty', at);
      if (s.length > 8) throw this.err('hexadecimal literal is not a Unicode scalar value', at);
    } else {
      for (let k = 0; k < digits; k++) {
        if (this.eof()) throw this.err('incomplete escape sequence, reached end of pattern prematurely', at);
        const h = this.chars[this.i++];
        if (!isHex(h)) throw this.err('invalid hexadecimal digit', this.i - 1);
        s += h;
      }
    }
    const cp = parseInt(s, 16);
    if (cp > 0x10ffff || isSurrogate(cp)) throw this.err('hexadecimal literal is not a Unicode scalar value', at);
    return cp;
  }

  unicodeClass(negated, at) {
    if (!this.unicode) throw this.err('Unicode not allowed here', at, 2);
    let spec;
    if (this.peek() === '{') {
      const close = this.chars.indexOf('}', this.i);
      if (close < 0) throw this.err('unclosed Unicode class literal', at);
      spec = this.chars.slice(this.i + 1, close).join('');
      this.i = close + 1;
    } else {
      if (this.eof()) throw this.err('incomplete escape sequence, reached end of pattern prematurely', at);
      spec = this.chars[this.i++];
    }
    let neg = negated;
    if (spec.startsWith('^')) { neg = !neg; spec = spec.slice(1); }
    const lower = spec.replace(/[\s_-]/g, '').toLowerCase();
    let pred;
    if (lower === 'any') pred = () => true;
    else if (lower === 'ascii') pred = cp => cp < 0x80;
    else {
      const r = resolveProperty(spec);
      if (!r) throw this.err('Unicode property not found', at, this.i - at);
      const re = propRegex(r.body);
      pred = cp => !isSurrogate(cp) && re.test(fromCp(cp)) !== r.neg;
    }
    return { pred: neg ? cp => !pred(cp) : pred, ci: false };
  }

  /** `[` … `]` (the `[` is consumed). Returns a class { pred, ci }. */
  bracket(at) {
    this.nest(at);
    let negated = false;
    this.space();
    if (this.peek() === '^') { negated = true; this.i++; this.space(); }
    const ci = this.flags.i;
    let first = true;
    let acc = null; // left operand of a set operation
    let op = null;
    let items = [];
    const flush = () => {
      const u = items.slice();
      const pred = cp => u.some(p => p(cp));
      items = [];
      return pred;
    };
    for (;;) {
      this.space();
      if (this.eof()) throw this.err('unclosed character class', at);
      const c = this.peek();
      if (c === ']' && !first) { this.i++; break; }
      const two = c + (this.peek(1) ?? '');
      if (!first && (two === '&&' || two === '--' || two === '~~')) {
        const right = flush();
        acc = acc === null ? right : combine(op, acc, right);
        op = two;
        this.i += 2;
        first = false;
        continue;
      }
      items.push(this.classItem(first));
      first = false;
    }
    const right = flush();
    const body = acc === null ? right : combine(op, acc, right);
    const unicode = this.unicode;
    const folded = ci ? cp => caseVariants(cp, unicode).some(body) : body;
    this.depth--;
    return { pred: negated ? cp => !folded(cp) : folded, ci: false };
  }

  classItem(first) {
    const at = this.i;
    const c = this.peek();
    if (c === '[') {
      const m = this.chars.slice(this.i, this.i + 12).join('').match(/^\[:(\^?)([a-z]+):\]/);
      if (m) {
        const base = ASCII_CLASSES[m[2]];
        if (!base) throw this.err('invalid ASCII class', at, m[0].length);
        this.i += Array.from(m[0]).length;
        return m[1] ? cp => !base(cp) : base;
      }
      this.i++;
      return this.bracket(at).pred;
    }
    const lo = this.classChar(first);
    if (typeof lo === 'function') return lo;
    this.space();
    if (this.peek() === '-' && this.peek(1) !== ']' && this.peek(1) !== undefined && this.peek(1) !== '-') {
      this.i++;
      this.space();
      const hi = this.classChar(false);
      if (typeof hi === 'function') throw this.err('invalid character class range, the start must be <= the end', at);
      if (hi < lo) throw this.err('invalid character class range, the start must be <= the end', at, this.i - at);
      return range(lo, hi);
    }
    return cp => cp === lo;
  }

  /** One class atom: a code point (number) or a predicate (Perl/Unicode class). */
  classChar(first) {
    const at = this.i;
    const c = this.chars[this.i++];
    if (c === '\\') {
      if (this.eof()) throw this.err('unclosed character class', at);
      const e = this.chars[this.i++];
      if ('AzbB<>'.includes(e)) throw this.err('unrecognized escape sequence', at, 2);
      const r = this.escapeClass(e, at);
      if (r.literal === undefined) return r.pred;
      if (!this.unicode && r.literal > 0x7f && !r.viaHex) throw this.err('Unicode not allowed here', at);
      return r.literal;
    }
    if (c === '[' && !first) {
      this.i--;
      throw this.err('unclosed character class', at);
    }
    const cp = c.codePointAt(0);
    if (!this.unicode && cp > 0x7f) throw this.err('Unicode not allowed here', at);
    return cp;
  }
}

function combine(op, a, b) {
  switch (op) {
    case '&&': return cp => a(cp) && b(cp);
    case '--': return cp => a(cp) && !b(cp);
    default: return cp => a(cp) !== b(cp);
  }
}

/** Precomputes a table for code points < 256 (the whole domain in bytes mode). */
function finishClass({ pred }, unicode) {
  const table = new Uint8Array(256);
  for (let cp = 0; cp < 256; cp++) table[cp] = pred(cp) ? 1 : 0;
  if (!unicode) return { table, slow: () => false };
  const memo = new Map();
  const slow = cp => {
    let r = memo.get(cp);
    if (r === undefined) {
      r = !isSurrogate(cp) && !!pred(cp);
      if (memo.size < 4096) memo.set(cp, r);
    }
    return r;
  };
  return { table, slow };
}

// ---------- compiler (Thompson NFA) ----------

const OP_CHAR = 0, OP_SPLIT = 1, OP_JMP = 2, OP_ASSERT = 3, OP_MATCH = 4;

/** NFA states the node expands to (bounded by `cap` to stop early on huge repetitions). */
function sizeOf(n, cap) {
  switch (n.t) {
    case 'char': case 'assert': return 1;
    case 'flags': case 'empty': return 0;
    case 'cat': { let s = 0; for (const x of n.xs) { s += sizeOf(x, cap); if (s > cap) return cap + 1; } return s; }
    case 'alt': { let s = 0; for (const x of n.xs) { s += sizeOf(x, cap) + 2; if (s > cap) return cap + 1; } return s; }
    case 'rep': {
      const inner = sizeOf(n.x, cap);
      const copies = n.max === Infinity ? Math.max(n.min, 1) : n.max;
      const s = copies * (inner + 2) + 2;
      return s > cap ? cap + 1 : s;
    }
    default: return 0;
  }
}

class Compiler {
  constructor() { this.prog = []; }
  emit(ins) { this.prog.push(ins); return this.prog.length - 1; }

  node(n) {
    switch (n.t) {
      case 'char': this.emit({ op: OP_CHAR, cls: n.cls }); break;
      case 'assert': this.emit({ op: OP_ASSERT, k: n.k }); break;
      case 'flags': case 'empty': break;
      case 'cat': for (const x of n.xs) this.node(x); break;
      case 'alt': {
        const jumps = [];
        for (let k = 0; k < n.xs.length; k++) {
          if (k < n.xs.length - 1) {
            const split = this.emit({ op: OP_SPLIT, x: 0, y: 0 });
            this.prog[split].x = this.prog.length;
            this.node(n.xs[k]);
            jumps.push(this.emit({ op: OP_JMP, x: 0 }));
            this.prog[split].y = this.prog.length;
          } else {
            this.node(n.xs[k]);
          }
        }
        for (const j of jumps) this.prog[j].x = this.prog.length;
        break;
      }
      case 'rep': {
        for (let k = 0; k < n.min; k++) this.node(n.x);
        if (n.max === Infinity) {
          const split = this.emit({ op: OP_SPLIT, x: 0, y: 0 });
          this.prog[split].x = this.prog.length;
          this.node(n.x);
          this.emit({ op: OP_JMP, x: split });
          this.prog[split].y = this.prog.length;
        } else {
          const splits = [];
          for (let k = n.min; k < n.max; k++) {
            const split = this.emit({ op: OP_SPLIT, x: 0, y: 0 });
            this.prog[split].x = this.prog.length;
            splits.push(split);
            this.node(n.x);
          }
          for (const s of splits) this.prog[s].y = this.prog.length;
        }
        break;
      }
      default: break;
    }
  }
}

// ---------- Pike VM ----------

class SparseSet {
  constructor(n) { this.dense = new Uint32Array(n); this.sparse = new Uint32Array(n); this.size = 0; }
  has(v) { const i = this.sparse[v]; return i < this.size && this.dense[i] === v; }
  add(v) { this.sparse[v] = this.size; this.dense[this.size++] = v; }
  clear() { this.size = 0; }
}

/**
 * Compiles a Rust-syntax pattern. Throws RegexError (syntax, unsupported feature or size limit).
 * @param {string} pattern
 * @param {{ unicode: boolean, sizeLimit: number }} opts
 * @returns {{ isMatch(subject: string|Uint8Array): boolean }}
 */
export function compileRegex(pattern, { unicode, sizeLimit }) {
  const ast = new Parser(pattern, unicode).parse();
  const cap = Math.floor(sizeLimit / INSTR_BYTES);
  if (sizeOf(ast, cap) + 1 > cap) {
    const e = new RegexError('', pattern, null);
    e.message = `Compiled regex exceeds size limit of ${sizeLimit} bytes.`;
    throw e;
  }
  const c = new Compiler();
  c.node(ast);
  c.emit({ op: OP_MATCH });
  const prog = c.prog;
  const isWord = unicode ? uniWord : isAsciiWord;
  const anchored = startsAnchored(ast);
  return { isMatch: subject => run(prog, toUnits(subject, unicode), isWord, anchored) };
}

function startsAnchored(n) {
  if (n.t === 'assert') return n.k === 'textStart';
  if (n.t === 'cat') {
    for (const x of n.xs) {
      if (x.t === 'flags') continue;
      return startsAnchored(x);
    }
  }
  return false;
}

function toUnits(subject, unicode) {
  if (!unicode) return subject;
  const out = [];
  for (const ch of subject) out.push(ch.codePointAt(0));
  return out;
}

function assertion(k, input, i, isWord) {
  const n = input.length;
  const prev = i > 0 ? input[i - 1] : -1;
  const next = i < n ? input[i] : -1;
  switch (k) {
    case 'textStart': return i === 0;
    case 'textEnd': return i === n;
    case 'lineStart': return i === 0 || prev === 0x0a;
    case 'lineEnd': return i === n || next === 0x0a;
    case 'lineStartCrlf': return i === 0 || prev === 0x0a || (prev === 0x0d && next !== 0x0a);
    case 'lineEndCrlf': return i === n || next === 0x0d || (next === 0x0a && prev !== 0x0d);
    default: {
      const a = prev >= 0 && isWord(prev);
      const b = next >= 0 && isWord(next);
      switch (k) {
        case 'wordB': return a !== b;
        case 'notWordB': return a === b;
        case 'wordStart': return !a && b;
        case 'wordEnd': return a && !b;
        case 'wordStartHalf': return !a;
        case 'wordEndHalf': return !b;
        default: return false;
      }
    }
  }
}

function run(prog, input, isWord, anchored) {
  const n = input.length;
  let clist = new SparseSet(prog.length);
  let nlist = new SparseSet(prog.length);
  const stack = new Uint32Array(prog.length * 2 + 2);

  // Follows epsilon edges from `pc` at position `i`; true if MATCH is reachable.
  const add = (list, pc0, i) => {
    let sp = 0;
    stack[sp++] = pc0;
    while (sp > 0) {
      const pc = stack[--sp];
      if (list.has(pc)) continue;
      list.add(pc);
      const ins = prog[pc];
      switch (ins.op) {
        case OP_MATCH: return true;
        case OP_JMP: stack[sp++] = ins.x; break;
        case OP_SPLIT: stack[sp++] = ins.y; stack[sp++] = ins.x; break;
        case OP_ASSERT: if (assertion(ins.k, input, i, isWord)) stack[sp++] = pc + 1; break;
        default: break; // OP_CHAR waits for input
      }
    }
    return false;
  };

  for (let i = 0; ; i++) {
    if ((!anchored || i === 0) && add(clist, 0, i)) return true;
    if (i >= n || (anchored && clist.size === 0)) return false;
    const cp = input[i];
    for (let k = 0; k < clist.size; k++) {
      const ins = prog[clist.dense[k]];
      if (ins.op !== OP_CHAR) continue;
      const ok = cp < 256 ? ins.cls.table[cp] === 1 : ins.cls.slow(cp);
      if (ok && add(nlist, clist.dense[k] + 1, i + 1)) return true;
    }
    [clist, nlist] = [nlist, clist];
    nlist.clear();
  }
}
