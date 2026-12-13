// Shared limits and the error type of the display filter (Rust loom-eth-filter/src/lib.rs).
// Kept apart from filter.mjs so lexer/parser/compile can import them without an import cycle.

/** Longest filter text (UTF-8 bytes). Over: rejected at position 4096. */
export const MAX_FILTER_LEN = 4096;
/** Deepest nesting of parentheses and `not`. Over: rejected at the offending token. */
export const MAX_DEPTH = 64;
/** AST nodes (tests, logical operators, set items). Over: rejected. */
export const MAX_NODES = 1024;
/** Items in one `in { … }` set. Over: rejected. */
export const MAX_SET_ITEMS = 256;
/** Longest `matches` pattern (UTF-8 bytes). Over: rejected. */
export const MAX_REGEX_LEN = 1024;
/** Compiled regex size limit (bytes, approximated over the JS NFA) for each pattern. Over: rejected. */
export const REGEX_SIZE_LIMIT = 256 * 1024;

/** Compile error with the UTF-8 byte offset in the filter text. */
export class FilterError extends Error {
  constructor(pos, expected, msg) {
    super(`${msg} at offset ${pos} (expected ${expected})`);
    this.name = 'FilterError';
    /** Byte offset of the offending token. */
    this.pos = pos;
    /** What would have been accepted there. */
    this.expected = expected;
    this.msg = msg;
  }
}

export const err = (pos, expected, msg) => new FilterError(pos, expected, msg);

const encoder = new TextEncoder();
/** UTF-8 bytes of a string. */
export const utf8 = s => encoder.encode(s);
/** UTF-8 length of a string. */
export const utf8Len = s => encoder.encode(s).length;
