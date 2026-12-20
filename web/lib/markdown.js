// Markdown for document panes: a small parser (text → node tree, no DOM) and a builder (tree →
// DOM) that makes only a fixed set of tags with fixed class names and text nodes. Nothing from
// the document becomes markup or an attribute, except a link address that passed linkHref.
//
// Supported: ATX and setext headings, paragraphs, **strong**, *em*, `code`, fenced code (the
// language is a text mark; some have colours, lib/highlight.js), bullet and ordered lists
// (nested), task boxes (a character mark), block quotes, GFM tables (alignment, \| in cells),
// rules, links, autolinks and bare http(s) addresses, images and links to a heading (#its-slug).
// Raw HTML is text. Anything else reads as written.
//
// An image is built as a text in its place, and its address goes nowhere near the page: the
// caller gets both (renderMarkdown `collect`) and decides (lib/docimages.js). Headings get no id:
// the caller gets the elements, with a key and a slug made from the parsed text.
//
// Limits: no node deeper than MAX_DEPTH and at most MAX_NODES nodes in the tree. Past either,
// the rest of the source shows as one plain text block with a notice.

import { SPANS_MAX, highlight } from './highlight.js';

export const MAX_DEPTH = 32;
export const MAX_NODES = 10_000;

const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Control and bidirectional control characters as visible marks (⟨U+202E⟩). */
export function visible(text) {
  return String(text ?? '').replace(UNSAFE, ch => `⟨U+${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}⟩`);
}

const loopbackHost = host => host === 'localhost' || host.endsWith('.localhost') || host === '0.0.0.0'
  || /^127\.\d+\.\d+\.\d+$/.test(host) || host === '[::1]' || host === '[::]' || /^\[::ffff:(7f[0-9a-f]{2}:[0-9a-f]{1,4}|0:0)\]$/.test(host);

/**
 * The address a Markdown link may open, or null when it stays text: only an absolute http(s)
 * address on another host. Relative addresses, other schemes, loopback hosts (localhost,
 * 127.0.0.0/8, [::1], 0.0.0.0) and the page's own origin stay text, so a link can never open
 * Loom itself in place. The result is the parsed, ASCII-only form of the address.
 */
export function linkHref(raw, { origin = null } = {}) {
  const text = String(raw ?? '').trim();
  if (!/^https?:\/\//i.test(text)) return null;
  let url;
  try { url = new URL(text); } catch { return null; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || loopbackHost(host)) return null;
  if (origin && url.origin === origin) return null;
  return url.href;
}

// ---- parser ----

const LIMIT = Symbol('markdown node limit');

const isBlank = line => /^[ \t]*$/.test(line);
const ATX = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
const HR = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const QUOTE = /^ {0,3}>/;
const FENCE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const LIST = /^( {0,3})([-+*]|\d{1,9}[.)])([ \t]+|$)(.*)$/;
const SETEXT = /^ {0,3}(=+|-+)[ \t]*$/;
const DELIM_CELL = /^:?-+:?$/;
const PUNCT = /[!-/:-@[-`{-~]/;
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };

function columns(text) {
  let col = 0;
  for (const ch of text) col = ch === '\t' ? col + 4 - (col % 4) : col + 1;
  return col;
}

function indentOf(line) {
  return columns(/^[ \t]*/.exec(line)[0]);
}

/** Remove up to `count` columns of leading indentation. */
function stripIndent(line, count) {
  let col = 0;
  let at = 0;
  while (at < line.length && col < count) {
    if (line[at] === ' ') { col++; at++; } else if (line[at] === '\t') {
      const width = 4 - (col % 4);
      if (col + width > count) return ' '.repeat(col + width - count) + line.slice(at + 1);
      col += width;
      at++;
    } else break;
  }
  return line.slice(at);
}

function fenceOf(line) {
  const match = FENCE.exec(line);
  if (!match || (match[2][0] === '`' && match[3].includes('`'))) return null;
  return { indent: match[1].length, mark: match[2], lang: match[3].trim().split(/\s+/)[0] ?? '' };
}

function listMarker(line) {
  if (HR.test(line)) return null;
  const match = LIST.exec(line);
  if (!match) return null;
  const ordered = /\d/.test(match[2]);
  return { indent: match[1].length, marker: match[2], ordered, delim: ordered ? match[2].slice(-1) : match[2], spaces: match[3], rest: match[4] };
}

/** Unescaped cells of a table row: outer pipes dropped, \| kept as a pipe inside a cell. */
function splitRow(line) {
  let text = line.trim();
  if (text.startsWith('|')) text = text.slice(1);
  if (text.endsWith('|') && !text.endsWith('\\|')) text = text.slice(0, -1);
  const cells = [];
  let cell = '';
  for (let at = 0; at < text.length; at++) {
    if (text[at] === '\\' && text[at + 1] === '|') { cell += '|'; at++; continue; }
    if (text[at] === '|') { cells.push(cell.trim()); cell = ''; continue; }
    cell += text[at];
  }
  cells.push(cell.trim());
  return cells;
}

const hasPipe = line => /(^|[^\\])\|/.test(line);

function tableStart(lines, at) {
  const header = lines[at];
  const delimiter = lines[at + 1];
  if (delimiter === undefined || !hasPipe(header) || !hasPipe(delimiter) || indentOf(header) > 3) return null;
  const marks = splitRow(delimiter);
  if (!marks.every(mark => DELIM_CELL.test(mark))) return null;
  const head = splitRow(header);
  if (head.length !== marks.length) return null;
  const align = marks.map(mark => (mark.startsWith(':') && mark.endsWith(':') ? 'center' : mark.endsWith(':') ? 'right' : mark.startsWith(':') ? 'left' : null));
  return { head, align };
}

/** A line that starts another block, so it ends a paragraph or a lazy continuation. */
function startsBlock(line) {
  if (isBlank(line) || ATX.test(line) || HR.test(line) || QUOTE.test(line) || fenceOf(line)) return true;
  const item = listMarker(line);
  return !!item && item.rest.trim() !== '' && (!item.ordered || /^1[.)]$/.test(item.marker));
}

class Parser {
  constructor({ maxDepth, maxNodes }) {
    this.maxDepth = maxDepth;
    this.maxNodes = maxNodes;
    this.count = 0;
  }

  node(fields) {
    if (this.count >= this.maxNodes) throw LIMIT;
    this.count++;
    return fields;
  }

  truncated(text, reason) {
    return this.node({ type: 'truncated', reason, text });
  }

  /** The document: whole top-level blocks until the node limit, then the rest as text. */
  document(lines) {
    const root = this.node({ type: 'doc', children: [] });
    const kept = []; // [first line, node count before] of each top-level block
    let at = 0;
    while (at < lines.length) {
      if (isBlank(lines[at])) { at++; continue; }
      const before = this.count;
      try {
        const next = this.block(lines, at, 1, root.children);
        kept.push([at, before]);
        at = next;
      } catch (error) {
        if (error !== LIMIT) throw error;
        this.count = before;
        let from = at;
        // The notice needs one node: give back whole blocks until it fits.
        while (this.count >= this.maxNodes && kept.length) {
          const [line, count] = kept.pop();
          root.children.pop();
          from = line;
          this.count = count;
        }
        root.children.push(this.truncated(lines.slice(from).join('\n'), 'nodes'));
        return root;
      }
    }
    return root;
  }

  blocks(lines, depth) {
    const out = [];
    let at = 0;
    while (at < lines.length) {
      if (isBlank(lines[at])) { at++; continue; }
      at = this.block(lines, at, depth, out);
    }
    return out;
  }

  /** Parse one block at lines[at] into `out` (nodes at `depth`); returns the next line index. */
  block(lines, at, depth, out) {
    const line = lines[at];
    const fence = fenceOf(line);
    if (fence) return this.code(lines, at, fence, out);
    const heading = ATX.exec(line);
    if (heading) {
      const text = (heading[2] ?? '').replace(/(^|[ \t]+)#+$/, '').trim();
      out.push(this.inlineBlock({ type: 'heading', level: heading[1].length }, text, depth, line));
      return at + 1;
    }
    if (HR.test(line)) { out.push(this.node({ type: 'hr' })); return at + 1; }
    if (QUOTE.test(line)) {
      let end = at;
      while (end < lines.length && QUOTE.test(lines[end])) end++;
      const inner = lines.slice(at, end).map(each => each.replace(/^ {0,3}> ?/, ''));
      if (depth + 1 > this.maxDepth) out.push(this.truncated(lines.slice(at, end).join('\n'), 'depth'));
      else {
        const node = this.node({ type: 'blockquote', children: [] });
        node.children = this.blocks(inner, depth + 1);
        out.push(node);
      }
      return end;
    }
    const item = listMarker(line);
    if (item) return this.list(lines, at, depth, out);
    const table = tableStart(lines, at);
    if (table) return this.table(lines, at, table, depth, out);
    return this.paragraph(lines, at, depth, out);
  }

  code(lines, at, fence, out) {
    const body = [];
    let end = at + 1;
    for (; end < lines.length; end++) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(lines[end]);
      if (close && close[1][0] === fence.mark[0] && close[1].length >= fence.mark.length) { end++; break; }
      body.push(stripIndent(lines[end], fence.indent));
    }
    out.push(this.node({ type: 'code', lang: fence.lang, text: body.join('\n') }));
    return end;
  }

  paragraph(lines, at, depth, out) {
    const body = [lines[at]];
    let end = at + 1;
    for (; end < lines.length; end++) {
      const line = lines[end];
      const setext = SETEXT.exec(line);
      if (setext) {
        out.push(this.inlineBlock({ type: 'heading', level: setext[1][0] === '=' ? 1 : 2 }, body.map(each => each.trim()).join('\n'), depth,
          lines.slice(at, end + 1).join('\n')));
        return end + 1;
      }
      if (startsBlock(line) || tableStart(lines, end)) break;
      body.push(line);
    }
    let text = body.map(each => each.replace(/^[ \t]+/, '')).join('\n');
    text = text.slice(0, text.length - endSpaces(text, ' \t'));
    out.push(this.inlineBlock({ type: 'paragraph' }, text, depth, lines.slice(at, end).join('\n')));
    return end;
  }

  table(lines, at, { head, align }, depth, out) {
    let end = at + 2;
    const rows = [];
    for (; end < lines.length; end++) {
      const line = lines[end];
      if (isBlank(line) || (startsBlock(line) && !hasPipe(line))) break;
      rows.push(splitRow(line));
    }
    // A table holds cells (depth + 1) that hold text (depth + 2).
    if (depth + 2 > this.maxDepth) {
      out.push(this.truncated(lines.slice(at, end).join('\n'), 'depth'));
      return end;
    }
    const node = this.node({ type: 'table', align, head: [], rows: [] });
    const cell = text => this.inlineBlock({ type: 'cell' }, text, depth + 1);
    node.head = head.map(cell);
    node.rows = rows.map(row => align.map((_, column) => cell(row[column] ?? '')));
    out.push(node);
    return end;
  }

  list(lines, at, depth, out) {
    const first = listMarker(lines[at]);
    const items = [];
    let loose = false;
    let end = at;
    while (end < lines.length) {
      const item = listMarker(lines[end]);
      if (!item || item.ordered !== first.ordered || item.delim !== first.delim) break;
      const spaces = columns(item.spaces);
      const width = item.rest === '' || spaces > 4 ? 1 : spaces;
      const contentIndent = item.indent + item.marker.length + width;
      const body = [(spaces > 4 ? ' '.repeat(spaces - 1) : '') + item.rest];
      end++;
      while (end < lines.length) {
        const line = lines[end];
        if (isBlank(line)) { body.push(''); end++; continue; }
        if (indentOf(line) >= contentIndent) { body.push(stripIndent(line, contentIndent)); end++; continue; }
        // A lazy continuation line of the item's last paragraph.
        if (!isBlank(body.at(-1)) && !startsBlock(line) && !listMarker(line)) { body.push(line.replace(/^[ \t]+/, '')); end++; continue; }
        break;
      }
      let trailing = 0;
      while (body.length > 1 && isBlank(body.at(-1))) { body.pop(); trailing++; }
      if (body.some(isBlank)) loose = true;
      items.push(body);
      if (trailing) {
        const next = end < lines.length ? listMarker(lines[end]) : null;
        if (!next || next.ordered !== first.ordered || next.delim !== first.delim) break;
        loose = true;
      }
    }
    // A list holds items (depth + 1) that hold blocks (depth + 2).
    if (depth + 2 > this.maxDepth) {
      out.push(this.truncated(lines.slice(at, end).join('\n'), 'depth'));
      return end;
    }
    const list = this.node({ type: 'list', ordered: first.ordered, loose, children: [] });
    for (const body of items) {
      const task = /^\[([ xX])\](?:[ \t]+|$)/.exec(body[0]);
      if (task) body[0] = body[0].slice(task[0].length);
      const node = this.node({ type: 'item', checked: task ? task[1] !== ' ' : null, children: [] });
      node.children = this.blocks(body, depth + 2);
      list.children.push(node);
    }
    out.push(list);
    return end;
  }

  /** A heading, paragraph or cell at `depth`; if its text would be deeper than the limit, its source under a notice. */
  inlineBlock(node, text, depth, source = text) {
    if (depth + 1 > this.maxDepth) return this.truncated(source, 'depth');
    const made = this.node({ ...node, children: [] });
    made.children = this.inline(text, depth + 1);
    return made;
  }

  /** Inline nodes at `depth`; in a link label (`noLinks`) no other link. */
  inline(text, depth, noLinks = false) {
    return new Inline(this, text, depth, noLinks).parse();
  }
}

/**
 * One run of inline text. Every search for a closing mark resumes where the previous one of
 * the same kind stopped, so unclosed marks cost one scan of the text, not one each.
 */
class Inline {
  constructor(parser, text, depth, noLinks) {
    this.p = parser;
    this.text = text;
    this.depth = depth;
    this.rich = depth <= parser.maxDepth;
    this.noLinks = noLinks;
    this.out = [];
    // Text so far, as pieces joined once at flush, and the spaces and tabs after the last piece
    // kept apart: a line end looks only at those, never at the text so far, so a long log
    // paragraph stays linear (reading the end of a growing string flattens it every time).
    this.pieces = [];
    this.space = '';
    this.cursors = new Map();
    this.runs = null;
    this.brackets = null;
  }

  add(text) {
    if (this.space) { this.pieces.push(this.space); this.space = ''; }
    this.pieces.push(text);
  }

  flush() {
    if (this.space) { this.pieces.push(this.space); this.space = ''; }
    if (this.pieces.length) { this.out.push(this.p.node({ type: 'text', value: this.pieces.join('') })); this.pieces = []; }
  }

  push(node) {
    this.flush();
    this.out.push(node);
  }

  /** Maximal runs of ` * _ : char → [{start, length}] in order. */
  runsOf(ch) {
    if (!this.runs) {
      this.runs = { '`': [], '*': [], _: [] };
      const text = this.text;
      for (let at = 0; at < text.length; at++) {
        const each = text[at];
        if (each === '\\') { at++; continue; }
        if (!(each in this.runs)) continue;
        let end = at;
        while (text[end] === each) end++;
        this.runs[each].push({ start: at, length: end - at });
        at = end - 1;
      }
    }
    return this.runs[ch];
  }

  /** First run of `ch` starting at or after `from` that `ok` accepts, resuming per key. */
  nextRun(key, ch, from, ok) {
    const runs = this.runsOf(ch);
    let index = this.cursors.get(key) ?? 0;
    while (index < runs.length && (runs[index].start < from || !ok(runs[index]))) index++;
    this.cursors.set(key, index);
    return runs[index] ?? null;
  }

  /** Matching ] for every [ and ) for every ( (escapes skipped), in one pass. */
  matches() {
    if (!this.brackets) {
      const close = new Map();
      const open = { '[': [], '(': [] };
      const pair = { ']': '[', ')': '(' };
      const text = this.text;
      for (let at = 0; at < text.length; at++) {
        const ch = text[at];
        if (ch === '\\') { at++; continue; }
        if (ch in open) open[ch].push(at);
        else if (ch in pair && open[pair[ch]].length) close.set(open[pair[ch]].pop(), at);
      }
      this.brackets = close;
    }
    return this.brackets;
  }

  /**
   * A mark at text[from, to) whose own text would be deeper than the depth limit: its source as
   * written, under a notice, in its place. Returns `to`, or null when the mark fits.
   */
  tooDeep(from, to) {
    if (this.depth + 1 <= this.p.maxDepth) return null;
    this.push(this.p.node({ type: 'truncated', reason: 'depth', inline: true, text: this.text.slice(from, to) }));
    return to;
  }

  parse() {
    const text = this.text;
    // Callers keep inline text within the limit (see tooDeep); text past it stays as written.
    if (!this.rich) return text ? [this.p.node({ type: 'text', value: text })] : [];
    let at = 0;
    while (at < text.length) {
      const ch = text[at];
      if (ch === '\\' && at + 1 < text.length) {
        const next = text[at + 1];
        if (next === '\n' && this.rich) { this.push(this.p.node({ type: 'br' })); at = skipSpaces(text, at + 2); continue; }
        if (PUNCT.test(next)) { this.add(next); at += 2; continue; }
      }
      if (ch === ' ' || ch === '\t') { this.space += ch; at++; continue; }
      if (ch === '\n') {
        // Two or more spaces before the line end: a hard break. Spaces and tabs there go.
        const hard = endSpaces(this.space, ' ') >= 2;
        this.space = '';
        if (hard) this.push(this.p.node({ type: 'br' }));
        else this.add('\n');
        at = skipSpaces(text, at + 1);
        continue;
      }
      if (ch === '&') {
        const entity = sticky(ENTITY, text, at);
        const value = entity && decodeEntity(entity[1]);
        if (value !== null && value !== undefined) {
          // A space or tab written as &#32; or &#9; counts at a line end like a typed one.
          if (value === ' ' || value === '\t') this.space += value;
          else this.add(value);
          at += entity[0].length;
          continue;
        }
      }
      if (this.rich) {
        const next = ch === '`' ? this.codeSpan(at)
          : ch === '!' && text[at + 1] === '[' ? this.link(at + 1, true)
            : ch === '[' ? this.link(at, false)
              : ch === '<' ? this.autolink(at)
                : (ch === 'h' || ch === 'H') ? this.bareUrl(at)
                  : (ch === '*' || ch === '_') ? this.emphasis(at)
                    : null;
        if (next !== null) { at = next; continue; }
      }
      if (ch === '`' || ch === '*' || ch === '_') {
        // An unmatched run stays literal as a whole.
        let end = at;
        while (text[end] === ch) end++;
        this.add(text.slice(at, end));
        at = end;
        continue;
      }
      // Plain characters up to the next one that may start something, as one piece.
      let end = at + 1;
      while (end < text.length && !PLAIN_STOP.has(text[end])) end++;
      this.add(text.slice(at, end));
      at = end;
    }
    this.flush();
    return this.out;
  }

  codeSpan(at) {
    const text = this.text;
    let end = at;
    while (text[end] === '`') end++;
    const length = end - at;
    const close = this.nextRun('`' + length, '`', end, run => run.length === length);
    if (!close) return null;
    let inside = text.slice(end, close.start).replace(/\n/g, ' ');
    if (/^ .*[^ ].* $/s.test(inside)) inside = inside.slice(1, -1);
    this.push(this.p.node({ type: 'codespan', text: inside }));
    return close.start + length;
  }

  emphasis(at) {
    const text = this.text;
    const ch = text[at];
    let end = at;
    while (text[end] === ch) end++;
    const run = end - at;
    const after = text[end];
    const before = text[at - 1];
    if (after === undefined || /\s/.test(after)) return null;
    if (ch === '_' && before !== undefined && /[\p{L}\p{N}]/u.test(before)) return null;
    const closes = length => this.nextRun(ch + length, ch, at + run + 1, candidate => {
      if (!(candidate.length === length || candidate.length >= 3)) return false;
      if (/\s/.test(text[candidate.start - 1] ?? ' ')) return false;
      const next = text[candidate.start + candidate.length];
      return !(ch === '_' && next !== undefined && /[\p{L}\p{N}]/u.test(next));
    });
    for (const length of run >= 2 ? [2, 1] : [1]) {
      const close = closes(length);
      if (!close) continue;
      const cut = this.tooDeep(at, close.start + length);
      if (cut !== null) return cut;
      // Marks beyond the ones used stay literal.
      if (run > length) this.add(ch.repeat(run - length));
      const inner = text.slice(at + run, close.start);
      const node = this.p.node({ type: length === 2 ? 'strong' : 'em', children: [] });
      node.children = this.p.inline(inner, this.depth + 1, this.noLinks);
      this.push(node);
      return close.start + length;
    }
    return null;
  }

  /**
   * [label](address "title") or, with `image`, ![alt](address). A label holds no other link
   * (an address written as the label stays its text), only text, marks and images.
   */
  link(open, image) {
    if (this.noLinks && !image) return null;
    const text = this.text;
    const close = this.matches().get(open);
    if (close === undefined || text[close + 1] !== '(') return null;
    const end = this.matches().get(close + 1);
    if (end === undefined) return null;
    const target = /^[ \t\n]*(<[^<>\n]*>|[^\s<>]*)(?:[ \t\n]+("[^"]*"|'[^']*'|\([^)]*\)))?[ \t\n]*$/.exec(text.slice(close + 2, end));
    if (!target) return null;
    const written = target[1].replace(/^<|>$/g, '');
    const href = written.replace(/\\([!-/:-@[-`{-~])/g, '$1');
    const label = text.slice(open + 1, close);
    if (image) {
      // The address as written: a backslash in it is refused later, not removed here.
      this.push(this.p.node({ type: 'image', src: written, alt: label.replace(/\\([!-/:-@[-`{-~])/g, '$1') }));
    } else {
      const cut = this.tooDeep(open, end + 1);
      if (cut !== null) return cut;
      const node = this.p.node({ type: 'link', href, children: [] });
      node.children = this.p.inline(label, this.depth + 1, true);
      this.push(node);
    }
    return end + 1;
  }

  autolink(at) {
    if (this.noLinks) return null;
    const match = sticky(AUTOLINK, this.text, at);
    if (!match) return null;
    return this.pushUrl(match[1], at, at + match[0].length);
  }

  /** A bare http(s) address after a space, the start or one of * _ ~ ( (GFM). */
  bareUrl(at) {
    if (this.noLinks) return null;
    const before = this.text[at - 1];
    if (before !== undefined && !/[\s*_~(]/.test(before)) return null;
    const match = sticky(BARE_URL, this.text, at);
    if (!match) return null;
    let url = match[0].replace(/[.,:;!?'"*_~]+$/, '');
    while (url.endsWith(')') && count(url, '(') < count(url, ')')) url = url.slice(0, -1).replace(/[.,:;!?'"*_~]+$/, '');
    if (!/^https?:\/\/[^/?#]/i.test(url)) return null;
    return this.pushUrl(url, at, at + url.length);
  }

  /** A link whose label is its address, from text[from, to); returns `to`. */
  pushUrl(url, from, to) {
    const cut = this.tooDeep(from, to);
    if (cut !== null) return cut;
    const node = this.p.node({ type: 'link', href: url, children: [] });
    node.children = [this.p.node({ type: 'text', value: url })];
    this.push(node);
    return to;
  }
}

const count = (text, ch) => text.split(ch).length - 1;

/** Characters the inline loop looks at on their own; any other run is copied as one piece. */
const PLAIN_STOP = new Set(['\\', '\n', ' ', '\t', '&', '`', '!', '[', '<', 'h', 'H', '*', '_']);

/** How many of the last characters of `text` are among `chars` (spaces, tabs). */
function endSpaces(text, chars) {
  let at = text.length;
  while (at > 0 && chars.includes(text[at - 1])) at--;
  return text.length - at;
}

const ENTITY = /&(#\d{1,7}|#[xX][0-9a-fA-F]{1,6}|[a-z]{2,8});/y;
const AUTOLINK = /<([a-zA-Z][a-zA-Z0-9+.-]{1,31}:[^\s<>]{0,2048})>/y;
const BARE_URL = /https?:\/\/[^\s<]{1,2048}/iy;

/** A match of a sticky pattern starting exactly at `at`, without copying the text. */
function sticky(pattern, text, at) {
  pattern.lastIndex = at;
  return pattern.exec(text);
}

function skipSpaces(text, at) {
  while (text[at] === ' ' || text[at] === '\t') at++;
  return at;
}

function decodeEntity(name) {
  if (name[0] !== '#') return Object.hasOwn(ENTITIES, name) ? ENTITIES[name] : null;
  const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
  return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '\ufffd';
}

/** Text → node tree { type: 'doc', children }. */
export function parseMarkdown(text, { maxDepth = MAX_DEPTH, maxNodes = MAX_NODES } = {}) {
  const lines = String(text ?? '').split(/\r\n|\r|\n/);
  return new Parser({ maxDepth, maxNodes }).document(lines);
}

/** Nodes in a tree, the root included. */
export function countNodes(node) {
  let total = 1;
  for (const kid of [...(node.children ?? []), ...(node.head ?? []), ...(node.rows ?? []).flat()]) total += countNodes(kid);
  return total;
}

// ---- DOM builder ----

const ALIGN_CLASS = { left: 'md-al-left', center: 'md-al-center', right: 'md-al-right' };
const HEADINGS = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'];
const LIMIT_NOTE = {
  depth: `Nested deeper than ${MAX_DEPTH} levels: the rest of this part is shown as plain text.`,
  nodes: `The document is longer than ${MAX_NODES.toLocaleString('en-US')} elements: the rest is shown as plain text.`,
  inline: `[nested deeper than ${MAX_DEPTH} levels, as written:]`,
};

/** Plain text of a subtree, for comparing a link's label with its address. */
function plain(node) {
  if (node.type === 'text') return node.value;
  if (node.type === 'codespan') return node.text;
  return (node.children ?? []).map(plain).join('');
}

// What stands in a picture's place while there is none.
const IMAGE_TEXT = {
  loading: 'image', missing: 'image not found', type: 'not a supported image', too_large: 'image too large', path: 'image path not allowed',
  changed: 'image changed while loading', failed: 'image could not be loaded', limit: 'image over the limit for one document',
};

/** The text in a picture's place, for one of IMAGE_TEXT's states: "[image not found: ALT]". */
export function imageText(state, alt) {
  const text = IMAGE_TEXT[state] ?? IMAGE_TEXT.failed;
  return alt ? `[${text}: ${visible(alt)}]` : `[${text}]`;
}

/** An alt text on one line. */
const altOf = node => node.alt.replace(/\s+/g, ' ').trim();

/** The text of a heading as read, from the parsed nodes: it does not change when a picture loads. */
function shownText(node) {
  if (node.type === 'image') return altOf(node);
  if (node.type === 'br') return ' ';
  if (node.type === 'text') return node.value;
  if (node.type === 'codespan' || node.type === 'truncated') return node.text;
  return (node.children ?? []).map(shownText).join('');
}

/** Lower case letters, digits, marks, _ and -, with each run of blanks as one hyphen; "section" when nothing is left. */
export function slugOf(text) {
  return String(text).normalize('NFC').toLowerCase().trim().replace(/[^\p{L}\p{N}\p{M}_\-\s]/gu, '').trim().replace(/\s+/g, '-') || 'section';
}

/**
 * The headings of a parsed document in order: [{ node, level, text, key, slug }]. `key` names the
 * heading when the document changes; `slug` is what a #link uses, with the first free number
 * after one that is taken.
 */
export function outline(tree) {
  const out = [];
  const taken = new Set();
  const next = new Map();
  const walk = node => {
    for (const child of node.children ?? []) {
      if (child.type !== 'heading') { walk(child); continue; }
      const text = shownText(child).replace(/\s+/g, ' ').trim();
      const base = slugOf(text);
      let slug = base;
      let n = next.get(base) ?? 1;
      while (taken.has(slug)) slug = `${base}-${n++}`;
      next.set(base, n);
      taken.add(slug);
      out.push({ node: child, level: child.level, text, key: `H${child.level}:${text}`, slug });
    }
  };
  walk(tree);
  return out;
}

/** The slug a link to a place in the document means ("#Setup%20steps" is not decoded twice), or null. */
function fragmentOf(href) {
  if (!/^#./.test(href)) return null;
  try { return decodeURIComponent(href.slice(1)).normalize('NFC').toLowerCase(); } catch { return null; }
}

/** A label that is its link's address, as shown: the same nodes with control characters as marks. */
function shownAddress(nodes) {
  return nodes.map(node => (node.type === 'text' ? { ...node, value: visible(node.value) }
    : node.type === 'codespan' ? { ...node, text: visible(node.text) }
      : node.children ? { ...node, children: shownAddress(node.children) } : node));
}

/**
 * Build the DOM of a parsed document: a `div.md` of fixed tags with fixed class names and text
 * nodes only. `origin` is the page's own origin, which links never open. `collect`, when given, gets
 *   images    [{ el, src, alt }]: the element in the picture's place and the address as written
 *   headings  [{ el, level, text, key, slug }] in order (outline)
 *   jumps     [{ el, heading }]: a button for each link to a heading of this document
 *   diagrams  [{ el, pre, code, source }]: the mermaid code blocks, shown as code (lib/diagram.js draws them)
 * Without it such a link stays text, as it does when no heading has that slug.
 */
export function renderMarkdown(tree, { document: doc = globalThis.document, origin = null, collect = null } = {}) {
  const headings = new Map();
  const slugs = new Map();
  if (collect) {
    for (const { node, ...heading } of outline(tree)) { headings.set(node, heading); slugs.set(heading.slug, heading); }
    Object.assign(collect, { images: [], headings: [...headings.values()], jumps: [], diagrams: [] });
  }
  let spans = SPANS_MAX;
  const make = (tag, className, ...children) => {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    for (const child of children) node.append(child);
    return node;
  };
  const text = value => doc.createTextNode(String(value));
  const inline = nodes => nodes.map(build);
  const tight = (list, item) => (!list.loose && item.children.length >= 1 && item.children[0].type === 'paragraph'
    ? [...inline(item.children[0].children), ...item.children.slice(1).map(build)]
    : item.children.map(build));

  function link(node) {
    const heading = slugs.get(fragmentOf(node.href));
    if (heading) {
      const button = make('button', 'md-jump', ...inline(node.children));
      button.setAttribute('type', 'button');
      collect.jumps.push({ el: button, heading });
      return button;
    }
    const href = linkHref(node.href, { origin });
    const label = plain(node);
    const shown = href ?? node.href;
    const same = label === node.href || label === href;
    // A label that is the address is the address shown (once): it keeps its marks (code,
    // emphasis), and its control characters show as marks too.
    const content = inline(same ? shownAddress(node.children) : node.children);
    const address = same ? [] : [text(' '), make('span', 'md-url', text(visible(shown)))];
    if (!href) return make('span', 'md-link', ...content, ...address);
    const anchor = make('a', null, ...content);
    anchor.setAttribute('href', href);
    anchor.setAttribute('target', '_blank');
    anchor.setAttribute('rel', 'noopener noreferrer');
    return make('span', 'md-link', anchor, ...address);
  }

  /** The content of a code block: its text, cut into coloured pieces where the language has them. */
  function codeText(node) {
    const pieces = highlight(node.lang, node.text, spans);
    if (!pieces) return [text(node.text)];
    return pieces.map(piece => {
      if (!piece.type) return text(piece.text);
      spans--;
      return make('span', `md-tok-${piece.type}`, text(piece.text));
    });
  }

  function build(node) {
    switch (node.type) {
      case 'text': return text(node.value);
      case 'heading': {
        const el = make(HEADINGS[Math.min(6, Math.max(1, node.level)) - 1], null, ...inline(node.children));
        if (collect) headings.get(node).el = el;
        return el;
      }
      case 'paragraph': return make('p', null, ...inline(node.children));
      case 'code': {
        const code = make('code', null, ...codeText(node));
        const pre = make('pre', null, code);
        if (collect && /^mermaid$/i.test(node.lang ?? '')) {
          const el = make('div', 'md-code', make('span', 'md-lang', text(node.lang)), pre);
          collect.diagrams.push({ el, pre, code, source: node.text });
          return el;
        }
        return node.lang ? make('div', 'md-code', make('span', 'md-lang', text(node.lang)), pre) : make('div', 'md-code', pre);
      }
      case 'blockquote': return make('blockquote', null, ...node.children.map(build));
      case 'hr': return make('hr');
      case 'list': return make(node.ordered ? 'ol' : 'ul', null, ...node.children.map(item => {
        const mark = item.checked === null ? [] : [make('span', 'md-task', text(item.checked ? '☑ ' : '☐ '))];
        return make('li', null, ...mark, ...tight(node, item));
      }));
      case 'table': {
        const cell = tag => (each, at) => make(tag, Object.hasOwn(ALIGN_CLASS, node.align[at]) ? ALIGN_CLASS[node.align[at]] : null,
          ...inline(each.children));
        return make('div', 'md-table', make('table', null,
          make('thead', null, make('tr', null, ...node.head.map(cell('th')))),
          make('tbody', null, ...node.rows.map(row => make('tr', null, ...row.map(cell('td')))))));
      }
      case 'em': return make('em', null, ...inline(node.children));
      case 'strong': return make('strong', null, ...inline(node.children));
      case 'codespan': return make('code', null, text(node.text));
      case 'br': return make('br');
      case 'link': return link(node);
      case 'image': {
        const alt = altOf(node);
        const el = make('span', 'md-img', text(imageText('loading', alt)));
        collect?.images.push({ el, src: node.src, alt });
        return el;
      }
      case 'truncated': return node.inline
        // In running text (a paragraph, a mark, a cell): phrasing elements only.
        ? make('span', 'md-limit', make('span', 'md-limit-note', text(LIMIT_NOTE.inline)), text(' '), make('code', null, text(node.text)))
        : make('div', 'md-limit', make('p', 'md-limit-note', text(LIMIT_NOTE[node.reason] ?? LIMIT_NOTE.nodes)),
          make('pre', null, text(node.text)));
      default: return text(plain(node));
    }
  }

  return make('div', 'md', ...tree.children.map(build));
}
