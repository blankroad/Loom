// `loom-pktfilter` display filter: a Wireshark display-filter subset evaluated over the eth decoder
// fields. Port of loom-eth-filter (e51cff4^).
//
// One implementation for three users: the eth worker (push-down), `eth.query`, and the TEST
// evidence verifier. Pipeline: lexer → parser (AST) → type check against the decode field
// registry → evaluator over Decoded.fieldValues.
//
//   const f = Filter.compile('doip.type == 0x8001 && ip.addr == 192.0.2.0/24');
//   f.fieldsUsed();           // ['doip.type', 'ip.addr']
//   Filter.compile('doip.type =='); // throws FilterError, pos 12
//
// Semantics defined by Loom (not version-dependent Wireshark behaviour):
// - multi-value fields: a test is true if any value satisfies it;
// - `a != b` is `not (a == b)` (true when the field is absent);
// - a bare field or protocol name tests presence.
//
// Not supported (explicit error with position): functions, arithmetic and bitwise operators,
// field-to-field comparison, the `#` layer operator, macros, `===`/`!==`, `any`/`all`.
//
// Positions are UTF-8 byte offsets in the filter text, as in Rust.
// `matches` uses a linear-time Rust-syntax regex engine (filter/regex.mjs), not JS RegExp.

import { err, FilterError, MAX_FILTER_LEN, utf8Len } from './filter/common.mjs';
import { compile } from './filter/compile.mjs';
import { evaluate } from './filter/eval.mjs';
import { lex } from './filter/lexer.mjs';
import { Parser } from './filter/parser.mjs';

export {
  FilterError, MAX_DEPTH, MAX_FILTER_LEN, MAX_NODES, MAX_REGEX_LEN, MAX_SET_ITEMS, REGEX_SIZE_LIMIT,
} from './filter/common.mjs';

const toBig = (v, name) => {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number' && Number.isSafeInteger(v)) return BigInt(v);
  throw new TypeError(`${name} must be a bigint or a safe integer`);
};

/**
 * Time references for `frame.time_relative` and `frame.time_delta`.
 * `timeRefNs`: frame.time_relative = tsNs - timeRefNs. `prevTsNs`: timestamp of the previously
 * displayed frame; null → frame.time_delta = 0.
 */
export function evalCtx({ timeRefNs = 0n, prevTsNs = null } = {}) {
  return Object.freeze({
    timeRefNs: toBig(timeRefNs, 'timeRefNs'),
    prevTsNs: prevTsNs === null || prevTsNs === undefined ? null : toBig(prevTsNs, 'prevTsNs'),
  });
}

const DEFAULT_CTX = evalCtx();

/** A compiled display filter. */
export class Filter {
  #src;
  #root;
  #used;

  constructor(src, root, used) {
    this.#src = src;
    this.#root = root;
    this.#used = Object.freeze(used);
  }

  /** Parses and type-checks a filter. Throws FilterError. */
  static compile(text) {
    if (typeof text !== 'string') throw new TypeError('filter text must be a string');
    // A Rust &str is always valid UTF-8; lone surrogates become U+FFFD here.
    const src = text.isWellFormed() ? text : text.toWellFormed();
    const len = utf8Len(src);
    if (len > MAX_FILTER_LEN) {
      throw err(MAX_FILTER_LEN, `at most ${MAX_FILTER_LEN} bytes`, `filter is ${len} bytes long`);
    }
    const ast = new Parser(lex(src)).parse();
    const used = [];
    const root = compile(ast, used);
    return new Filter(src, root, used);
  }

  /** Evaluates with a zero time reference (`frame.time_relative` = packet timestamp). */
  matches(d) {
    return evaluate(this.#root, d, DEFAULT_CTX);
  }

  /** Evaluates with explicit time references (an evalCtx() or a plain { timeRefNs, prevTsNs }). */
  matchesWith(d, ctx) {
    return evaluate(this.#root, d, Object.isFrozen(ctx) && 'timeRefNs' in ctx ? ctx : evalCtx(ctx));
  }

  /** Canonical field names the filter reads, in first-use order (for push-down). */
  fieldsUsed() {
    return this.#used;
  }

  /** The original filter text. */
  asStr() {
    return this.#src;
  }
}
