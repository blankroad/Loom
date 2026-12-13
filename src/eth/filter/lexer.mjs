// Tokenizer. Port of loom-eth-filter/src/lexer.rs. Every token carries its UTF-8 byte offset so
// errors point at the input.
//
// Token = { tok, pos } plus, for tok 'Word': text; for tok 'Str': bytes (decoded), raw (source text
// between the quotes, for regex), badEscape (byte offset of the first unknown escape, or null).

import { err, utf8, utf8Len } from './common.mjs';

const WS = /^\p{White_Space}$/u; // Rust char::is_whitespace

/** Unquoted run of `[A-Za-z0-9_.:/-]`: field names, keywords, numbers, addresses, byte strings. */
const wordChar = c => /^[A-Za-z0-9_.:/-]$/.test(c);
const hexDigit = c => (c !== undefined && /^[0-9A-Fa-f]$/.test(c) ? parseInt(c, 16) : null);

const TWO = { '==': 'Eq', '!=': 'Ne', '<=': 'Le', '>=': 'Ge', '&&': 'AndAnd', '||': 'OrOr' };
const ONE = {
  '(': 'LParen', ')': 'RParen', '{': 'LBrace', '}': 'RBrace', '[': 'LBrack', ']': 'RBrack', ',': 'Comma',
  '<': 'Lt', '>': 'Gt', '!': 'Bang', '~': 'Tilde',
};

/** @param {string} src  @returns {Array<object>} tokens, the last one 'Eof' */
export function lex(src) {
  // Code points with their UTF-8 byte offsets.
  const chars = [];
  let off = 0;
  for (const ch of src) {
    chars.push({ ch, pos: off, at: chars.length === 0 ? 0 : chars.at(-1).at + chars.at(-1).ch.length });
    off += utf8Len(ch);
  }
  const total = off;
  const out = [];
  let k = 0;
  while (k < chars.length) {
    const { ch: c, pos, at } = chars[k];
    if (WS.test(c)) { k++; continue; }
    const three = src.slice(at, at + 3);
    const two = src.slice(at, at + 2);
    if (three === '===' || three === '!==') {
      throw err(pos, '== or !=', '`===` and `!==` are not supported; `!=` means not (==)');
    }
    if (two === '${') throw err(pos, 'a field or literal', 'macros are not supported');
    if (TWO[two]) {
      out.push({ tok: TWO[two], pos });
      k += 2;
      continue;
    }
    if (ONE[c]) {
      out.push({ tok: ONE[c], pos });
      k++;
      continue;
    }
    if (c === '"') {
      k++;
      const bytes = [];
      let badEscape = null;
      let end = null;
      while (k < chars.length) {
        const { ch, pos: p } = chars[k++];
        if (ch === '"') { end = k - 1; break; }
        if (ch !== '\\') { bytes.push(...utf8(ch)); continue; }
        if (k >= chars.length) break;
        const e = chars[k++].ch;
        switch (e) {
          case '"': bytes.push(0x22); break;
          case '\\': bytes.push(0x5c); break;
          case 'n': bytes.push(0x0a); break;
          case 't': bytes.push(0x09); break;
          case 'r': bytes.push(0x0d); break;
          case '0': bytes.push(0); break;
          case 'x': {
            // Both digits are consumed even when the first is missing or bad (like Rust).
            const hi = k < chars.length ? hexDigit(chars[k++].ch) : null;
            const lo = k < chars.length ? hexDigit(chars[k++].ch) : null;
            if (hi !== null && lo !== null) bytes.push(hi * 16 + lo);
            else badEscape ??= p;
            break;
          }
          default:
            // Kept for regex use (`\d`, `\.`); an error for plain literals.
            badEscape ??= p;
            bytes.push(0x5c, ...utf8(e));
        }
      }
      if (end === null) throw err(pos, 'closing "', 'unterminated string');
      const raw = src.slice(at + 1, chars[end].at);
      out.push({ tok: 'Str', pos, bytes: Uint8Array.from(bytes), raw, badEscape });
      continue;
    }
    switch (c) {
      case '#': throw err(pos, 'an operator', 'layer operator `#` is not supported');
      case '&': case '|': throw err(pos, '&& or ||', 'bitwise operators are not supported');
      case '+': case '*': case '%': case '^': throw err(pos, 'an operator', 'arithmetic is not supported');
      case '=': throw err(pos, '==', 'single `=`; use `==`');
      case '$': case '@': throw err(pos, 'a field or literal', 'macros and raw field references are not supported');
      case "'": throw err(pos, 'a quoted string "…"', 'character literals are not supported');
      default: break;
    }
    if (wordChar(c)) {
      let s = '';
      while (k < chars.length && wordChar(chars[k].ch)) s += chars[k++].ch;
      out.push({ tok: 'Word', pos, text: s });
      continue;
    }
    throw err(pos, 'a field, literal or operator', `unexpected character \`${c}\``);
  }
  out.push({ tok: 'Eof', pos: total });
  return out;
}
