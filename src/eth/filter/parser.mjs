// Recursive-descent parser → untyped AST. Port of loom-eth-filter/src/parser.rs. Grammar (subset):
//
//   expr   := and ( ("or" | "||") and )*
//   and    := not ( ("and" | "&&") not )*
//   not    := ("not" | "!") not | "(" expr ")" | test
//   test   := FIELD [ "[" SLICE "]" ] [ relop VALUE | "contains" VALUE | ("matches" | "~") STRING
//                                     | "in" "{" item ( [","] item )* "}" ]
//   item   := VALUE | VALUE ".." VALUE | WORD-with-".."
//   relop  := == != < <= > >= | eq ne lt le gt ge
//
// AST:  { t: 'or'|'and', parts } | { t: 'not', inner } | { t: 'test', field, rel }
//   field = { name, pos, slice: { text, pos } | null }
//   rel   = null | { t: 'cmp', op, value, pos } | { t: 'contains'|'matches', value, pos } | { t: 'in', items, pos }
//   item  = { t: 'one', value } | { t: 'range', lo, hi }
//   value = { text, quoted, pos, bytes: Uint8Array, raw, badEscape }

import { err, MAX_DEPTH, MAX_NODES, MAX_SET_ITEMS, utf8 } from './common.mjs';

const isKw = (w, kw) => w.toLowerCase() === kw; // eq_ignore_ascii_case (words are ASCII)
const KEYWORDS = ['and', 'or', 'not', 'eq', 'ne', 'lt', 'le', 'gt', 'ge', 'contains', 'matches', 'in'];
const SYMBOL_OPS = { Eq: 'Eq', Ne: 'Ne', Lt: 'Lt', Le: 'Le', Gt: 'Gt', Ge: 'Ge' };
const WORD_OPS = { eq: 'Eq', ne: 'Ne', lt: 'Lt', le: 'Le', gt: 'Gt', ge: 'Ge' };
const lossy = new TextDecoder('utf-8', { ignoreBOM: true }); // String::from_utf8_lossy

/** Value of an unquoted word. */
export const wordValue = (text, pos) => ({ text, quoted: false, pos, bytes: utf8(text), raw: text, badEscape: null });

const isWord = (t, kw) => t.tok === 'Word' && isKw(t.text, kw);

export class Parser {
  constructor(toks) {
    this.toks = toks;
    this.i = 0;
    this.depth = 0;
    this.nodes = 0;
  }

  // lex() always appends Eof, so the last token exists.
  peek() { return this.toks[this.i] ?? this.toks.at(-1); }

  bump() {
    const t = this.peek();
    if (this.i < this.toks.length) this.i++;
    return t;
  }

  node(pos) {
    if (++this.nodes > MAX_NODES) throw err(pos, 'a smaller expression', `more than ${MAX_NODES} nodes`);
  }

  enter(pos) {
    if (++this.depth > MAX_DEPTH) throw err(pos, 'less nesting', `nesting deeper than ${MAX_DEPTH}`);
  }

  parse() {
    const first = this.peek();
    if (first.tok === 'Eof') throw err(first.pos, 'a field name', 'empty filter');
    const ast = this.expr();
    const t = this.peek();
    if (t.tok !== 'Eof') throw err(t.pos, '`and`, `or` or end of filter', 'unexpected token');
    return ast;
  }

  expr() {
    const pos = this.peek().pos;
    this.enter(pos);
    const parts = [this.and()];
    for (;;) {
      const t = this.peek();
      if (!(t.tok === 'OrOr' || isWord(t, 'or'))) break;
      this.bump();
      parts.push(this.and());
    }
    this.depth--;
    if (parts.length === 1) return parts[0];
    this.node(pos);
    return { t: 'or', parts };
  }

  and() {
    const pos = this.peek().pos;
    const parts = [this.not()];
    for (;;) {
      const t = this.peek();
      if (!(t.tok === 'AndAnd' || isWord(t, 'and'))) break;
      this.bump();
      parts.push(this.not());
    }
    if (parts.length === 1) return parts[0];
    this.node(pos);
    return { t: 'and', parts };
  }

  not() {
    const t = this.peek();
    if (t.tok === 'Bang' || isWord(t, 'not')) {
      this.bump();
      this.enter(t.pos);
      const inner = this.not();
      this.depth--;
      this.node(t.pos);
      return { t: 'not', inner };
    }
    if (t.tok === 'LParen') {
      this.bump();
      const inner = this.expr();
      const close = this.bump();
      if (close.tok !== 'RParen') throw err(close.pos, ')', 'missing closing parenthesis');
      return inner;
    }
    return this.test();
  }

  test() {
    const t = this.bump();
    if (t.tok === 'Eof') throw err(t.pos, 'a field name', 'filter ends early');
    if (t.tok === 'Str') throw err(t.pos, 'a field name', 'a literal cannot start a test');
    if (t.tok !== 'Word') throw err(t.pos, 'a field name', 'unexpected token');
    const name = t.text;
    if (KEYWORDS.some(k => isKw(name, k))) {
      throw err(t.pos, 'a field name', `keyword \`${name}\` where a field was expected`);
    }
    if (isKw(name, 'any') || isKw(name, 'all')) {
      throw err(t.pos, 'a field name', '`any`/`all` quantifiers are not supported');
    }
    this.node(t.pos);
    if (this.peek().tok === 'LParen') throw err(this.peek().pos, 'an operator', 'functions are not supported');
    const field = { name, pos: t.pos, slice: null };
    if (this.peek().tok === 'LBrack') {
      const open = this.bump();
      const spec = this.bump();
      if (spec.tok !== 'Word') throw err(spec.pos, 'a slice like 0:3, 2-4 or 5', 'bad slice');
      const close = this.bump();
      if (close.tok !== 'RBrack') throw err(close.pos, ']', 'missing closing bracket');
      field.slice = { text: spec.text, pos: open.pos };
    }
    const rt = this.peek();
    const op = SYMBOL_OPS[rt.tok] ?? (rt.tok === 'Word' ? WORD_OPS[rt.text.toLowerCase()] : undefined);
    if (op) {
      this.bump();
      const value = this.value();
      return { t: 'test', field, rel: { t: 'cmp', op, value, pos: rt.pos } };
    }
    if (isWord(rt, 'contains')) {
      this.bump();
      return { t: 'test', field, rel: { t: 'contains', value: this.value(), pos: rt.pos } };
    }
    if (isWord(rt, 'matches') || rt.tok === 'Tilde') {
      this.bump();
      return { t: 'test', field, rel: { t: 'matches', value: this.value(), pos: rt.pos } };
    }
    if (isWord(rt, 'in')) {
      this.bump();
      return { t: 'test', field, rel: { t: 'in', items: this.set(), pos: rt.pos } };
    }
    if (rt.tok === 'LBrace') throw err(rt.pos, 'an operator', '`{` without `in`');
    return { t: 'test', field, rel: null };
  }

  value() {
    const t = this.bump();
    if (t.tok === 'Word') {
      if (this.peek().tok === 'LParen') throw err(this.peek().pos, 'a literal', 'functions are not supported');
      if (this.peek().tok === 'LBrack') throw err(t.pos, 'a literal', 'comparing two fields is not supported');
      return wordValue(t.text, t.pos);
    }
    if (t.tok === 'Str') {
      return { text: lossy.decode(t.bytes), quoted: true, pos: t.pos, bytes: t.bytes, raw: t.raw, badEscape: t.badEscape };
    }
    if (t.tok === 'Eof') throw err(t.pos, 'a value', 'filter ends after operator');
    throw err(t.pos, 'a value', 'unexpected token');
  }

  set() {
    const open = this.bump();
    if (open.tok !== 'LBrace') throw err(open.pos, '{', '`in` needs a set');
    const items = [];
    let afterComma = false;
    for (;;) {
      const t = this.peek();
      if (t.tok === 'RBrace' && !afterComma) {
        this.bump();
        break;
      }
      if (t.tok === 'Comma' && items.length > 0 && !afterComma) {
        this.bump();
        afterComma = true;
        continue;
      }
      if (t.tok === 'Eof') throw err(t.pos, '}', 'unterminated set');
      if (items.length >= MAX_SET_ITEMS) throw err(t.pos, '}', `more than ${MAX_SET_ITEMS} set items`);
      const v = this.value();
      afterComma = false;
      this.node(v.pos);
      // `a .. b` with spaces, or `a..b` as one word.
      const next = this.peek();
      if (next.tok === 'Word' && next.text === '..') {
        this.bump();
        items.push({ t: 'range', lo: v, hi: this.value() });
        continue;
      }
      if (!v.quoted) {
        const at = v.text.indexOf('..');
        if (at > 0 && at + 2 < v.text.length) {
          const a = v.text.slice(0, at);
          const b = v.text.slice(at + 2);
          items.push({ t: 'range', lo: wordValue(a, v.pos), hi: wordValue(b, v.pos + a.length + 2) });
          continue;
        }
      }
      items.push({ t: 'one', value: v });
    }
    if (items.length === 0) throw err(open.pos, 'at least one item', 'empty set');
    return items;
  }
}
