// Colours for fenced code: a forward-only scanner that cuts a block into pieces with one of a
// fixed set of types. It returns the text's own pieces, in order and complete, and no markup: the
// Markdown builder (lib/markdown.js) makes the elements. Each language is a table of rules; this
// tells comments, strings, numbers and words apart and is no parser, so a colour can be wrong but
// the text never is.
//
// Cost: every rule either moves on or gives up after a bounded look ahead. A quote that is never
// closed is looked for once, not once per quote, and is then plain text.

/** Longest block that gets colours, in UTF-16 units; a longer one is plain text. */
export const CODE_MAX = 200_000;
/** Coloured pieces in one document; a block that would go past what is left is plain text. */
export const SPANS_MAX = 50_000;
/** Every type a piece can have (class md-tok-TYPE); null is plain text. */
export const TYPES = ['com', 'str', 'num', 'kw', 'lit', 'pre', 'key', 'var', 'add', 'del', 'meta'];

// ---- rules ----
//
// { type, match(text, at, memo, before) → end or 0, on?, at?, after?, keep? }
//   on      the characters it can start with
//   at      'bol' only blanks before it on its line, 'line' the very start of a line
//   after   what the character before it must match (none at the start of the text)
//   keep    what follows still counts as the beginning of the line
// type null passes the piece as plain text; a function gets (text, end) and returns the type.

const pattern = re => (text, at) => {
  re.lastIndex = at;
  const match = re.exec(text);
  return match ? at + match[0].length : 0;
};

/** From `open` to `close` (or to the end of the text). */
const comment = (open, close) => (text, at) => {
  if (!text.startsWith(open, at)) return 0;
  const end = text.indexOf(close, at + open.length);
  return end < 0 ? text.length : end + close.length;
};

/** A quoted text, on one line unless `multi`. Unclosed, it is not a string. */
function quoted(mark, { escape = true, multi = false } = {}) {
  const match = (text, at, memo) => {
    if (at < (memo.get(match) ?? 0) || !text.startsWith(mark, at)) return 0;
    let end = at + mark.length;
    for (; end < text.length; end++) {
      if (escape && text[end] === '\\') { end++; continue; }
      if (!multi && text[end] === '\n') break;
      if (text.startsWith(mark, end)) return end + mark.length;
    }
    memo.set(match, end); // no closing mark before here
    return 0;
  };
  return match;
}

/** A raw string: `open` (a sticky pattern) captures what its closing is made from. */
function raw(open, closing) {
  const match = (text, at, memo) => {
    if (memo.has(match)) return 0;
    open.lastIndex = at;
    const start = open.exec(text);
    if (!start) return 0;
    const close = closing(start[1]);
    const end = text.indexOf(close, at + start[0].length);
    if (end < 0) { memo.set(match, true); return 0; }
    return end + close.length;
  };
  return match;
}

const DIGITS = '0123456789';
const QUOTE = (mark, options) => ({ on: mark[0], type: 'str', match: quoted(mark, options) });
const SLASHES = [{ on: '/', type: 'com', match: pattern(/\/\/[^\n]*/y) }, { on: '/', type: 'com', match: comment('/*', '*/') }];
const HASH = { on: '#', after: /\s/, type: 'com', match: pattern(/#[^\n]*/y) };
const NUMBER = { on: DIGITS + '.', type: 'num',
  match: pattern(/(?:0[xX][\da-fA-F](?:['_]?[\da-fA-F])*|0[bBoO][0-7](?:['_]?[0-7])*|\d(?:['_]?\d)*(?:\.(?:\d(?:['_]?\d)*)?)?(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?)(?:[iu](?:8|16|32|64|128|size)|f(?:32|64)|[uUlLfFzZnjJ]{1,3})?/y) };
// A value that ends where a flow item, a comment or the line does (YAML, TOML, INI).
const VALUE_END = '(?=[ \\t]*(?:[,\\]}#;\\r\\n]|$))';
const VALUES = [
  { after: /[\s,[{=:]/, type: 'lit', match: pattern(new RegExp('(?:true|false|null|yes|no|on|off|~)' + VALUE_END, 'iy')) },
  { on: DIGITS + '+-.', after: /[\s,[{=:]/, type: 'num',
    match: pattern(new RegExp('[-+]?(?:0x[\\da-f_]+|0o[0-7_]+|0b[01_]+|\\d[\\d_]*(?:\\.\\d+)?(?:e[-+]?\\d+)?)' + VALUE_END, 'iy')) },
];

const words = groups => new Map(Object.entries(groups).flatMap(([type, list]) => list.split(' ').map(word => [word, type])));

const C_WORDS = 'auto break case char const continue default do double else enum extern float for goto if inline int long register restrict return '
  + 'short signed sizeof static struct switch typedef union unsigned void volatile while bool _Bool _Atomic _Static_assert _Alignas _Noreturn '
  + 'int8_t int16_t int32_t int64_t uint8_t uint16_t uint32_t uint64_t size_t ssize_t intptr_t uintptr_t ptrdiff_t';
const C_RULES = [
  ...SLASHES,
  { on: '#', at: 'bol', type: 'pre', match: pattern(/#[ \t]*[a-z_]+/y) },
  // The file an #include names.
  { on: '<', type: 'str', match: (text, at) => (/#[ \t]*include[ \t]*$/.test(text.slice(Math.max(0, at - 40), at)) ? pattern(/<[^>\n]{1,200}>/y)(text, at) : 0) },
  { on: '"', after: /R/, type: 'str', match: raw(/"([^()\\\s"]{0,16})\(/y, mark => ')' + mark + '"') },
  QUOTE('"'), QUOTE("'"), NUMBER,
];
const JS_REGEX = pattern(/\/(?![*/])(?:\\[^\n]|\[(?:\\[^\n]|[^\]\\\n]){0,300}\]|[^/\\[\n]){1,500}\/[a-z]{0,8}/y);

const SPECS = {
  c: { rules: C_RULES, word: /[A-Za-z_]\w*/y, words: words({ kw: C_WORDS, lit: 'true false NULL nullptr' }) },
  cpp: {
    rules: C_RULES, word: /[A-Za-z_]\w*/y,
    words: words({
      kw: C_WORDS + ' alignas alignof catch class co_await co_return co_yield concept consteval constexpr constinit const_cast decltype delete '
        + 'dynamic_cast explicit export final friend mutable namespace new noexcept operator override private protected public '
        + 'reinterpret_cast requires static_assert static_cast template this thread_local throw try typeid typename using virtual wchar_t',
      lit: 'true false NULL nullptr',
    }),
  },
  python: {
    rules: [
      { on: '#', type: 'com', match: pattern(/#[^\n]*/y) }, { on: '@', at: 'bol', type: 'pre', match: pattern(/@[\w.]+/y) },
      QUOTE('"""', { multi: true }), QUOTE("'''", { multi: true }), QUOTE('"'), QUOTE("'"), NUMBER,
    ],
    word: /[\p{L}_][\p{L}\p{N}_]*/uy,
    words: words({
      kw: 'and as assert async await break class continue def del elif else except finally for from global if import in is lambda match case nonlocal not or '
        + 'pass raise return try while with yield',
      lit: 'True False None',
    }),
  },
  shell: {
    rules: [
      { on: '\\', type: null, match: pattern(/\\[^\n]/y) }, { on: '#', after: /[\s;(|&`]/, type: 'com', match: pattern(/#[^\n]*/y) },
      QUOTE("'", { escape: false, multi: true }), QUOTE('"', { multi: true }),
      { on: '$', type: 'var', match: pattern(/\$(?:[A-Za-z_]\w*|\{[^}\n]{0,200}\}|[\d@*#?$!-])/y) },
    ],
    word: /[\w./~%+@:,-]+/y,
    words: words({
      kw: 'if then elif else fi for in while until do done case esac function select time alias break cd continue declare eval exec exit export local readonly '
        + 'return set shift source trap unset',
      lit: 'true false',
    }),
    number: /^(?:\d+|0x[\da-fA-F]+)$/,
  },
  json: {
    rules: [...SLASHES, { on: '"', type: (text, end) => (pattern(/[ \t\r\n]*:/y)(text, end) ? 'key' : 'str'), match: quoted('"') },
      { on: DIGITS + '-', type: 'num', match: pattern(/-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y) }],
    word: /\w+/y, words: words({ lit: 'true false null' }),
  },
  js: {
    rules: [
      ...SLASHES, QUOTE('"'), QUOTE("'"), QUOTE('`', { multi: true }),
      // A slash where a value may start begins a regular expression; after a value it divides.
      { on: '/', type: 'str', match: (text, at, memo, before) => (before === '' || '([{,;=:!&|?+-*%~^<>'.includes(before) ? JS_REGEX(text, at) : 0) },
      { on: '@', at: 'bol', type: 'pre', match: pattern(/@[\w.]+/y) }, NUMBER,
    ],
    word: /[\p{L}_$][\p{L}\p{N}_$]*/uy,
    words: words({
      kw: 'abstract any as async await boolean break case catch class const continue debugger declare default delete do else enum export extends finally for from '
        + 'function get if implements import in instanceof interface keyof let namespace never new number of override private protected public readonly return '
        + 'satisfies set static string super switch this throw try type typeof unknown var void while with yield',
      lit: 'true false null undefined NaN Infinity',
    }),
  },
  rust: {
    rules: [
      ...SLASHES, { on: '#', type: 'pre', match: pattern(/#!?\[[^\]\n]{0,300}\]/y) },
      { on: 'rb', after: /\W/, type: 'str', match: raw(/b?r(#{0,8})"/y, marks => '"' + marks) }, QUOTE('"', { multi: true }),
      { on: "'", type: 'str', match: pattern(/'(?:\\(?:x[\da-fA-F]{2}|u\{[\da-fA-F_]{1,8}\}|[^\n])|[^\\'\n])'/uy) },
      { on: "'", type: null, match: pattern(/'[A-Za-z_]\w*/y) }, // a lifetime
      NUMBER,
    ],
    word: /[\p{L}_][\p{L}\p{N}_]*/uy,
    words: words({
      kw: 'as async await break const continue crate dyn else enum extern fn for if impl in let loop match mod move mut pub ref return self Self static struct '
        + 'super trait type union unsafe use where while bool char str i8 i16 i32 i64 i128 isize u8 u16 u32 u64 u128 usize f32 f64',
      lit: 'true false None Some Ok Err',
    }),
  },
  yaml: {
    rules: [
      HASH, { on: '-.', at: 'line', type: 'meta', match: pattern(/(?:---|\.\.\.)(?=\s|$)/y) },
      { on: '-?', at: 'bol', keep: true, type: null, match: pattern(/[-?](?=[ \t])/y) },
      { at: 'bol', type: 'key', match: pattern(/(?:"[^"\n]{0,200}"|'[^'\n]{0,200}'|[^\s"'#[\]{},&*!|>%@`][^\n:#]{0,200})(?=[ \t]*:(?:\s|$))/y) },
      QUOTE('"'), QUOTE("'", { escape: false }), { on: '&*!', after: /\s/, type: 'var', match: pattern(/[&*!][\w!/.-]{1,200}/y) }, ...VALUES,
    ],
    word: /[^\s,[\]{}"']+/y,
  },
  toml: {
    rules: [
      HASH, { on: ';', after: /\s/, type: 'com', match: pattern(/;[^\n]*/y) },
      { on: '[', at: 'bol', type: 'pre', match: pattern(/\[{1,2}[^\]\n]{0,200}\]{1,2}(?=[ \t]*(?:[#;\r\n]|$))/y) },
      { at: 'bol', type: 'key', match: pattern(/[^\s=#;[\]"'][^=\n#]{0,200}(?==)/y) },
      QUOTE('"""', { multi: true }), QUOTE("'''", { escape: false, multi: true }), QUOTE('"'), QUOTE("'", { escape: false }), ...VALUES,
    ],
    word: /[^\s,[\]{}"'=]+/y,
  },
  make: {
    rules: [
      { on: '\\', type: null, match: pattern(/\\[^\n]/y) }, { on: '#', type: 'com', match: pattern(/#[^\n]*/y) },
      { at: 'bol', type: 'kw', match: pattern(/(?:-?include|sinclude|ifn?eq|ifn?def|else|endif|define|endef|export|unexport|override|undefine|vpath)(?![\w.:=-])/y) },
      { at: 'bol', type: 'key', match: pattern(/[A-Za-z_][\w.-]{0,200}(?=[ \t]*(?:::?|[?+!])?=)/y) },
      { at: 'line', type: 'key', match: pattern(/[^\s#:=$"'][^:=#\n]{0,200}(?=::?(?:[^=:]|$))/y) },
      { on: '$', type: 'var', match: pattern(/\$(?:\([\w.-]{1,200}\)|\{[\w.-]{1,200}\}|[@<^+?*%|$\w])/y) },
      QUOTE('"'), QUOTE("'", { escape: false }),
    ],
    word: /[\w./%+@,-]+/y,
  },
  dts: {
    rules: [
      ...SLASHES, { on: '#', at: 'bol', type: 'pre', match: pattern(/#[ \t]*(?:include|define|undef|ifn?def|if|elif|else|endif|pragma|error)\b/y) },
      { on: '<', type: 'str', match: (text, at) => (/#[ \t]*include[ \t]*$/.test(text.slice(Math.max(0, at - 40), at)) ? pattern(/<[^>\n]{1,200}>/y)(text, at) : 0) },
      { on: '/', type: 'kw', match: pattern(/\/[a-z][a-z0-9-]{0,40}\/(?=[\s;"]|$)/y) },
      { at: 'bol', type: 'key', match: pattern(/[#A-Za-z_][\w,.+?#-]{0,200}(?=[ \t]*[=;])/y) },
      QUOTE('"'), { on: '&', type: 'var', match: pattern(/&(?:[A-Za-z_]\w*|\{[^}\n]{0,200}\})/y) }, NUMBER,
    ],
    word: /[\w,.+@-]+/y,
  },
};

const NAMES = {
  c: 'c h', cpp: 'cpp c++ cc cxx hpp hh hxx', python: 'python py python3', shell: 'shell sh bash zsh', json: 'json jsonc',
  js: 'js javascript mjs cjs jsx ts typescript tsx', rust: 'rust rs', yaml: 'yaml yml', toml: 'toml ini cfg conf', diff: 'diff patch',
  make: 'make makefile mk', dts: 'dts dtsi devicetree',
};
const LANGUAGES = new Map(Object.entries(NAMES).flatMap(([language, names]) => names.split(' ').map(name => [name, language])));

/** The language a fence name means (any case), or null: no guess is made from the content. */
export const languageOf = name => LANGUAGES.get(String(name ?? '').toLowerCase()) ?? null;

// ---- scanner ----

const OVER = Symbol('over the limit');

/** Collects the pieces; plain text between two coloured ones is one piece. */
class Pieces {
  constructor(text, limit) { this.text = text; this.left = limit; this.from = 0; this.out = []; }
  add(type, at, end) {
    if (--this.left < 0) throw OVER;
    if (at > this.from) this.out.push({ type: null, text: this.text.slice(this.from, at) });
    this.out.push({ type, text: this.text.slice(at, end) });
    this.from = end;
  }
  done() {
    if (this.from < this.text.length) this.out.push({ type: null, text: this.text.slice(this.from) });
    return this.out;
  }
}

function scan(spec, text, pieces) {
  const memo = new Map();
  let at = 0;
  let begin = true; // only blanks so far on this line
  let before = ''; // the last character that was not blank; '(' after a keyword
  while (at < text.length) {
    const ch = text[at];
    if (ch === '\n') { begin = true; at++; continue; }
    if (ch === ' ' || ch === '\t' || ch === '\r') { at++; continue; }
    const previous = at ? text[at - 1] : null;
    let end = 0;
    for (const rule of spec.rules) {
      if (rule.on && !rule.on.includes(ch)) continue;
      if ((rule.at === 'bol' && !begin) || (rule.at === 'line' && previous !== null && previous !== '\n')) continue;
      if (rule.after && previous !== null && !rule.after.test(previous)) continue;
      end = rule.match(text, at, memo, before);
      if (!end) continue;
      const type = typeof rule.type === 'function' ? rule.type(text, end) : rule.type;
      if (type) pieces.add(type, at, end);
      begin = begin && !!rule.keep;
      before = text[end - 1];
      break;
    }
    if (end) { at = end; continue; }
    begin = false;
    spec.word.lastIndex = at;
    const word = spec.word.exec(text)?.[0];
    if (!word) { before = ch; at++; continue; }
    const type = spec.words?.get(word) ?? (spec.number?.test(word) ? 'num' : null);
    if (type) pieces.add(type, at, at + word.length);
    before = type === 'kw' ? '(' : word.at(-1);
    at += word.length;
  }
}

const DIFF_META = /^(?:\+\+\+ |--- |@@|diff |index |Index: |new file|deleted file|old mode|new mode|similarity |rename |copy |Binary )/;

/** A diff is coloured by whole lines. */
function scanDiff(text, pieces) {
  for (let at = 0; at < text.length;) {
    let end = text.indexOf('\n', at);
    if (end < 0) end = text.length;
    const type = DIFF_META.test(text.slice(at, at + 16)) ? 'meta' : text[at] === '+' ? 'add' : text[at] === '-' ? 'del' : null;
    if (type) pieces.add(type, at, end);
    at = end + 1;
  }
}

/**
 * The pieces [{ type, text }] of a block in the language a fence names, with at most `limit`
 * coloured ones, or null when it stays plain: no or another language, too long, too many pieces.
 */
export function highlight(name, text, limit = SPANS_MAX) {
  const language = languageOf(name);
  if (!language || !text || text.length > CODE_MAX) return null;
  const pieces = new Pieces(text, limit);
  try {
    if (language === 'diff') scanDiff(text, pieces);
    else scan(SPECS[language], text, pieces);
  } catch (error) {
    if (error !== OVER) throw error;
    return null;
  }
  return pieces.done();
}
