// Line search over one pane's retained output (`loom search`). No network here: the caller
// passes `readPage(cursor, signal)`, which answers like GET /api/panes/ID/output?cursor=N.
//
// Coordinates are the pane's cursor: UTF-16 code units of decoded output since the pane run
// started, half-open [from, to). The end cursor E is fixed when a search starts, so output
// that arrives meanwhile is not searched. Every unit of the requested range [from, E) ends up
// in exactly one of: `scanned` (complete lines that were judged), `gaps` (lines that could not
// be judged: trimmed from retention, a partial line at either end, or a line over LINE_MAX) or
// `unscanned` (left for the resume token because of the match limit, time or output budget).
// Text on both sides of a gap is never joined into one line.
//
// A line is the text up to and including LF; its range includes the LF, so consecutive
// lines tile the output. Matching sees the line's `text`: terminal escape sequences (CSI
// including 8-bit CSI, OSC, DCS/SOS/PM/APC strings and other ESC sequences), CR and other
// control characters except tab removed, line by line. Results show that text and, on
// request, the raw line; cursors are always raw.
//
// Budgets: the scan stops at a line boundary when the time budget runs out (an in-flight page
// read is aborted) or when the output would pass REPORT_MAX bytes, and hands out the rest as
// `unscanned` with a resume point. A regex check cannot be interrupted in place, and its cost
// is not bounded by the compiled size alone (class operations run per character), so --regex
// lines are judged in a worker thread: a line past REGEX_LINE_MS becomes a `regex_timeout` gap
// and the worker is replaced; at the budget the worker is terminated mid-line.

import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';

import { REGEX_SIZE_LIMIT } from './eth/filter/common.mjs';
import { compileRegex, RegexError } from './eth/filter/regex.mjs';

/** Longest judged line in code units, LF excluded. A longer line is a `line_too_long` gap. */
export const LINE_MAX = 65536;
/** Longest --literal or --regex pattern in code units. */
export const PATTERN_MAX = 4096;
export const CONTEXT_MAX = 10;
export const LIMIT_DEFAULT = 100;
export const LIMIT_MAX = 1000;
/**
 * Budget for the whole stdout of one page, in bytes. The scan charges an upper bound of the
 * JSON (and human) encoding: ROW_OVERHEAD per row, 10 per control or bidi character, UTF-8
 * bytes otherwise, and RANGE_COST per scanned or gaps entry; the CLI keeps room for the rest
 * of the object. A page stops before a match or range entry that would pass it, and omits
 * context that would.
 */
export const REPORT_MAX = 1 << 22;
/** JSON bytes of one row besides its strings: cursors, keys, before/after brackets, contextOmitted. */
export const ROW_OVERHEAD = 128;
/**
 * Longest one --regex check of one line may run in the worker before that line becomes a
 * `regex_timeout` gap. Ordinary patterns judge a line in microseconds; 1 s leaves room for
 * heavy but legitimate ones while a page of such lines still fits the 15 s budget.
 */
export const REGEX_LINE_MS = 1000;
/** Scan time before a search stops early and hands out a resume token. */
export const TIME_BUDGET_MS = 15_000;
export { REGEX_SIZE_LIMIT };

/** `code` is the CLI exit status: 2 for usage, 1 for a pane or server problem. */
export class SearchError extends Error {
  constructor(message, code = 2) { super(message); this.code = code; }
}

// ---- normalization -----------------------------------------------------------------------

const between = (code, lo, hi) => code >= lo && code <= hi;

// A CSI introduced at i whose parameters start at j: parameters, intermediates, final byte.
function skipCsi(text, i, j) {
  const n = text.length;
  while (j < n && between(text.charCodeAt(j), 0x30, 0x3f)) j++;
  while (j < n && between(text.charCodeAt(j), 0x20, 0x2f)) j++;
  return j < n && between(text.charCodeAt(j), 0x40, 0x7e) ? j + 1 : i + 1;
}

// text[i] is ESC. Returns the index after the escape sequence, or i + 1 when it is malformed
// or unterminated (then only the ESC goes). Each scan stops at the next ESC, so the whole
// normalization stays linear in the line length.
function skipEscape(text, i) {
  const n = text.length;
  const next = i + 1 < n ? text.charCodeAt(i + 1) : -1;
  if (next === 0x5b) return skipCsi(text, i, i + 2);
  if (next === 0x5d || next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) {
    // OSC (ends with BEL or ST), DCS, SOS, PM, APC (end with ST = ESC \)
    for (let j = i + 2; j < n; j++) {
      const code = text.charCodeAt(j);
      if (code === 0x07 && next === 0x5d) return j + 1;
      if (code === 0x1b) return j + 1 < n && text.charCodeAt(j + 1) === 0x5c ? j + 2 : i + 1;
    }
    return i + 1;
  }
  // Other ESC sequences: intermediates 0x20-0x2f, then a final byte 0x30-0x7e (ESC ( B, ESC 7, ESC M …)
  let j = i + 1;
  while (j < n && between(text.charCodeAt(j), 0x20, 0x2f)) j++;
  return j < n && between(text.charCodeAt(j), 0x30, 0x7e) ? j + 1 : i + 1;
}

/**
 * The text a line is matched against and shown as: escape sequences (7-bit, and 8-bit CSI
 * U+009B with its parameters) and control characters except tab removed. Other C1 controls
 * go one by one.
 */
export function normalizeLine(text) {
  let out = '';
  let keep = 0;
  let i = 0;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (code === 0x1b || code === 0x9b) {
      if (i > keep) out += text.slice(keep, i);
      i = code === 0x1b ? skipEscape(text, i) : skipCsi(text, i, i + 1);
      keep = i;
    } else if ((code < 0x20 && code !== 0x09) || between(code, 0x7f, 0x9f)) {
      if (i > keep) out += text.slice(keep, i);
      keep = ++i;
    } else i++;
  }
  return keep === 0 ? text : out + text.slice(keep);
}

// Bidirectional controls (ALM, LRM, RLM, LRE..RLO, LRI..PDI) and line/paragraph separators.
const BIDI = '\\u061c\\u200e\\u200f\\u2028\\u2029\\u202a-\\u202e\\u2066-\\u2069';
const UNSAFE = new RegExp('[\\x00-\\x08\\x0a-\\x1f\\x7f-\\x9f' + BIDI + ']', 'g');
const JSON_UNSAFE = new RegExp('[\\x7f-\\x9f' + BIDI + ']', 'g');
const isUnsafe = code => code < 0x20 || between(code, 0x7f, 0x9f) || code === 0x61c || code === 0x200e || code === 0x200f
  || code === 0x2028 || code === 0x2029 || between(code, 0x202a, 0x202e) || between(code, 0x2066, 0x2069);

/** A line made safe to print on a terminal: control and bidi characters (not tab) become escapes. */
export function escapeLine(text) {
  return text.replace(UNSAFE, ch => {
    const code = ch.charCodeAt(0);
    return code < 0x100 ? '\\x' + code.toString(16).padStart(2, '0') : '\\u{' + code.toString(16) + '}';
  });
}

/**
 * JSON whose text has no raw control, C1 or bidi character: JSON.stringify already escapes
 * C0; DEL, C1 and bidi controls become \uXXXX too. Parsing gives back the same values.
 */
export function safeJson(value) {
  return JSON.stringify(value).replace(JSON_UNSAFE, ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
}

/** Upper bound of the bytes one string costs in JSON or in escaped human output. */
export function textCost(text) {
  let bytes = 2;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (isUnsafe(code)) bytes += 10;
    else if (code === 0x22 || code === 0x5c) bytes += 2;
    else if (between(code, 0xd800, 0xdfff)) bytes += 6; // a pair is 4 bytes; a lone one \udXXX
    else bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : 3;
  }
  return bytes;
}

const rowCost = row => ROW_OVERHEAD + textCost(row.text) + (row.line === undefined ? 0 : textCost(row.line));

// The raw line without its LF and trailing CRs: what `line` holds in results.
const shown = raw => raw.replace(/\r+$/, '');

// ---- patterns ----------------------------------------------------------------------------

/** Compile a pattern into `test(normalizedLine) -> boolean`. Throws SearchError (exit 2). */
export function compilePattern({ kind, pattern, ignoreCase = false }) {
  if (kind !== 'literal' && kind !== 'regex') throw new SearchError('search needs exactly one of --literal TEXT or --regex RE');
  if (typeof pattern !== 'string' || pattern === '') throw new SearchError('--' + kind + ' needs a non-empty pattern');
  if (pattern.length > PATTERN_MAX) throw new SearchError('--' + kind + ' is longer than ' + PATTERN_MAX + ' characters');
  if (kind === 'literal') {
    if (/[\r\n]/.test(pattern)) throw new SearchError('--literal matches within one line; it cannot contain CR or LF');
    if (!ignoreCase) return text => text.includes(pattern);
    const needle = pattern.toLowerCase();
    return text => text.toLowerCase().includes(needle);
  }
  let regex;
  try {
    regex = compileRegex(pattern, { unicode: true, sizeLimit: REGEX_SIZE_LIMIT });
    // Checked bare first so error positions point into the user's pattern.
    if (ignoreCase) regex = compileRegex('(?i)' + pattern, { unicode: true, sizeLimit: REGEX_SIZE_LIMIT });
  } catch (error) {
    if (error instanceof RegexError) throw new SearchError('Invalid --regex: ' + error.message);
    throw error;
  }
  return text => regex.isMatch(text);
}

export function patternHash(kind, pattern) {
  return createHash('sha256').update(kind + '\0' + pattern).digest('hex').slice(0, 16);
}

// ---- resume tokens -----------------------------------------------------------------------

const TOKEN_PREFIX = 'v1.';

/**
 * A resume token carries everything that must match on the next page: pane, run, the fixed
 * end, the next position, whether it is a known line start, the start of its before-context,
 * and the pattern identity and options (not --limit or --raw, which only shape a page). It is not a credential; a changed token only makes the next page wrong or refused.
 */
export function encodeToken({ pane, run, end, next, contextFrom, lineStart, kind, hash, ignoreCase, context, count }) {
  const body = { p: pane, r: run, e: end, n: next, c: contextFrom, s: lineStart, k: kind, h: hash, i: ignoreCase, x: context,
    m: count };
  return TOKEN_PREFIX + Buffer.from(JSON.stringify(body)).toString('base64url');
}

export function decodeToken(text) {
  const bad = () => new SearchError('--resume needs a token from an earlier search (its "next")');
  if (typeof text !== 'string' || !text.startsWith(TOKEN_PREFIX) || text.length > 4096) throw bad();
  let body;
  try { body = JSON.parse(Buffer.from(text.slice(TOKEN_PREFIX.length), 'base64url').toString('utf8')); } catch { throw bad(); }
  const whole = value => Number.isSafeInteger(value) && value >= 0;
  if (!body || typeof body !== 'object' || !whole(body.p) || typeof body.r !== 'string' || !whole(body.e) || !whole(body.n)
    || !whole(body.c) || !(body.c <= body.n && body.n <= body.e) || typeof body.s !== 'boolean' || !['literal', 'regex'].includes(body.k)
    || typeof body.h !== 'string' || typeof body.i !== 'boolean' || !whole(body.x) || body.x > CONTEXT_MAX
    || typeof body.m !== 'boolean') throw bad();
  return { pane: body.p, run: body.r, end: body.e, next: body.n, contextFrom: body.c, lineStart: body.s, kind: body.k, hash: body.h,
    ignoreCase: body.i, context: body.x, count: body.m };
}

// ---- the scan ----------------------------------------------------------------------------

// A range entry in `scanned` or `gaps` costs at most this many JSON bytes:
// {"from":9007199254740991,"to":9007199254740991,"reason":"regex_timeout"}, is 73.
export const RANGE_COST = 96;
// Lines judged per batch: bounds the work done past a stop (limit, budget) within a page.
const BATCH_LINES = 512;

/** Whether adding [from, to) to `list` makes a new entry rather than extending the last one. */
function opensRange(list, from, reason) {
  const last = list.at(-1);
  return !(last && last.to === from && last.reason === reason);
}

function addRange(list, from, to, reason) {
  if (to <= from) return;
  if (!opensRange(list, from, reason)) list.at(-1).to = to;
  else list.push(reason === undefined ? { from, to } : { from, to, reason });
}

/**
 * Judges `--regex` lines in a worker thread, so a check that runs too long can be stopped.
 * Verdicts come back in order for the longest judged prefix of `texts`. A line that runs past
 * `lineCapMs` gets 'timeout' and the worker is replaced. When `deadline` passes, the worker is
 * stopped: the line it was checking gets 'cut', and later lines get no verdict. Each verdict is
 * also passed to `want` as it comes in; when `want` returns false the judge stops there.
 * @returns {{ judge(texts: string[], options: {deadline: number, now: () => number,
 *   want?: (verdict: boolean|'timeout'|'cut', index: number) => boolean}): Promise<Array<boolean|'timeout'|'cut'>>,
 *   close(): Promise<void> }}
 */
export function regexJudge({ pattern, ignoreCase = false, lineCapMs = REGEX_LINE_MS, sizeLimit = REGEX_SIZE_LIMIT }) {
  let current = null; // { worker, ended }
  const start = () => {
    const worker = new Worker(new URL('./search-worker.mjs', import.meta.url), { workerData: { pattern, ignoreCase, sizeLimit } });
    let failure = null;
    worker.once('error', error => { failure = error; });
    const ended = new Promise(resolve => worker.once('exit', code => resolve(failure ?? code)));
    return { worker, ended };
  };
  const stop = () => {
    const old = current;
    current = null;
    return old ? old.worker.terminate().then(() => {}, () => {}) : Promise.resolve();
  };

  async function judge(texts, { deadline, now, want = () => true }) {
    const verdicts = [];
    let wanted = true;
    const give = verdict => {
      verdicts.push(verdict);
      wanted = want(verdict, verdicts.length - 1) !== false;
      return wanted;
    };
    while (wanted && verdicts.length < texts.length && now() < deadline) {
      current ??= start();
      const { worker, ended } = current;
      const rest = texts.slice(verdicts.length);
      const state = new Int32Array(new SharedArrayBuffer(4 * (rest.length + 1)));
      state[0] = -1;
      worker.postMessage({ state, texts: rest });
      let seen = -1;
      let since = Date.now();
      for (;;) {
        const done = Atomics.load(state, 0);
        if (done !== seen) {
          for (let i = Math.max(seen, 0); i < done && give(state[i + 1] === 1); i++);
          seen = done;
          since = Date.now();
          if (!wanted) { // the rest of the batch is not needed: stop the worker on it
            await stop();
            return verdicts;
          }
        }
        if (done === rest.length) break;
        // Worker start-up counts against the budget only; each line against the line cap too.
        // The cap is checked first: only a line that itself ran for lineCapMs is a 'timeout'.
        const capLeft = done < 0 ? Infinity : since + lineCapMs - Date.now();
        if (capLeft <= 0) {
          give('timeout');
          await stop();
          break;
        }
        const budgetLeft = deadline - now();
        if (budgetLeft <= 0) { // the line in progress is cut off before its cap: 'cut', not a verdict
          await stop();
          if (done >= 0) give('cut');
          return verdicts;
        }
        const waiting = Atomics.waitAsync(state, 0, done, Math.max(1, Math.min(capLeft, budgetLeft)));
        const outcome = await Promise.race([waiting.async ? waiting.value : Promise.resolve(), ended.then(end => ({ end }))]);
        if (outcome && typeof outcome === 'object' && 'end' in outcome && Atomics.load(state, 0) !== rest.length) {
          current = null;
          const reason = outcome.end instanceof Error ? outcome.end.message : 'exit code ' + outcome.end;
          throw new SearchError('The regex worker stopped: ' + reason, 1);
        }
      }
    }
    return verdicts;
  }
  return { judge, close: stop };
}

/**
 * Search [from, end) of one pane run.
 * @param {object} options
 * @param {(cursor: number, signal: AbortSignal) => Promise<{cursor: number, reset: boolean, data: string}>} options.readPage
 *   rejects or resolves late when the signal aborts; either way the page is dropped
 * @param {number} options.from first cursor to judge
 * @param {number} options.end fixed end cursor
 * @param {(text: string) => boolean} [options.test] a synchronous matcher from compilePattern, or
 * @param {{judge: Function}} [options.judge] a batch judge such as regexJudge(...)
 * @param {boolean} [options.raw] also report each row's raw `line`
 * @param {number} [options.reportMax] byte budget for rows and range entries (the caller keeps
 *   room for the rest of its output)
 * @param {{contextFrom: number, lineStart: boolean}|null} [options.resume] resume point. With
 *   lineStart, `from` is a known line start and lines in [contextFrom, from) are read only as
 *   before-context; without it `from` is probed like a fresh search.
 * @returns {Promise<{scanned, gaps, unscanned, count, matches, next: {next, contextFrom, lineStart}|null}>}
 */
export async function searchOutput({ readPage, from, end, test, judge = null, context = 0, limit = LIMIT_DEFAULT,
  count = false, raw = false, resume = null, now = Date.now, budgetMs = TIME_BUDGET_MS, reportMax = REPORT_MAX }) {
  const scanned = [];
  const gaps = [];
  const matches = [];
  let total = 0;
  let reported = 0;
  const deadline = now() + budgetMs;
  const expired = () => now() > deadline;
  const fromKnown = resume?.lineStart === true || from === 0;
  // Both judges stop at the deadline and return the verdicts of the lines finished before it.
  // `want` takes each verdict as it comes in and says whether more are needed.
  const verdictsOf = judge ? (texts, want) => judge.judge(texts, { deadline, now, want }) : async (texts, want) => {
    for (let i = 0; i < texts.length && !expired(); i++) {
      if (!want(test(texts[i]), i)) break;
    }
  };

  let ring = []; // the last `context` complete rows of the current contiguous run
  let pending = []; // matches still collecting after-context
  let phase = 'judge'; // 'after': stopped, only filling after-context; then 'done'
  let stop = null; // { at, reason, lineStart }
  let contextFrom = null;
  // Everything in [from, frontier) is in scanned or gaps; frontierKnown: frontier starts a line.
  let frontier = from;
  let frontierKnown = fromKnown;

  const row = (lineFrom, to, rawText, text) => (raw ? { from: lineFrom, to, text, line: shown(rawText) } : { from: lineFrom, to, text });
  const breakRun = () => { // a gap: context never crosses it
    ring = [];
    pending = [];
    if (phase === 'after') phase = 'done';
  };
  const omitPending = () => {
    for (const match of pending) match.contextOmitted = true;
    pending = [];
  };
  const halt = (reason, at, lineStart) => {
    stop = { at, reason, lineStart };
    contextFrom = ring.length && ring.at(-1).to === at ? ring[0].from : at;
    if (reason !== 'limit' || at >= end) {
      if (at < end) omitPending();
      phase = 'done';
    } else phase = pending.length ? 'after' : 'done';
  };
  // Record a gap if its entry fits the budget; otherwise stop before it.
  const gap = (lineFrom, to, reason, haltKnown) => {
    const cost = to > lineFrom && opensRange(gaps, lineFrom, reason) ? RANGE_COST : 0;
    if (reported + cost > reportMax) {
      halt('output', lineFrom, haltKnown);
      return false;
    }
    reported += cost;
    addRange(gaps, lineFrom, to, reason);
    return true;
  };
  // Append after-context to pending matches unless it would pass the budget.
  const feed = entry => {
    const cost = rowCost(entry) * pending.length;
    if (reported + cost > reportMax) return false;
    reported += cost;
    for (const match of pending) match.after.push(entry);
    pending = pending.filter(match => match.after.length < context);
    return true;
  };
  const pushRing = entry => {
    ring.push(entry);
    if (ring.length > context) ring.shift();
  };

  // One complete line. `rawText` excludes the LF and is null when the line was too long; `text`
  // is its normalized text when computed. `verdict` is true/false/'timeout' when judged before
  // the deadline, 'cut' when the deadline stopped its check, undefined when it was not judged
  // (`asked`: it was handed to the judge). The clock is not read here: a verdict that came in
  // before the deadline is always applied, and the search stops at the first line without one.
  function line({ lineFrom, to, rawText, known, text, asked = false }, verdict) {
    if (to <= from) { // before-context ahead of a resume point
      if (!known || rawText === null) ring = [];
      else if (context) pushRing(row(lineFrom, to, rawText, text ?? normalizeLine(rawText)));
      return;
    }
    if (phase === 'after') { // as in a search without the limit, context stops at a gap
      if (!known || rawText === null || verdict === 'timeout') return breakRun();
      if (!asked || verdict === undefined || verdict === 'cut'
        || !feed(row(lineFrom, to, rawText, text ?? normalizeLine(rawText)))) {
        omitPending();
        phase = 'done';
      } else if (!pending.length) phase = 'done';
      return;
    }
    if (!known || rawText === null) { // needs no judging, so the deadline does not hold it back
      if (!gap(lineFrom, to, known ? 'line_too_long' : 'partial_line', known)) return;
      breakRun();
      frontier = to;
      frontierKnown = true;
      return;
    }
    if (verdict === undefined || verdict === 'cut') return halt('time', lineFrom, true);
    if (verdict === 'timeout') {
      if (!gap(lineFrom, to, 'regex_timeout', true)) return;
      breakRun();
      frontier = to;
      frontierKnown = true;
      return;
    }
    const entry = row(lineFrom, to, rawText, text);
    if (pending.length && !feed(entry)) return halt('output', lineFrom, true);
    const rangeCost = opensRange(scanned, lineFrom, undefined) ? RANGE_COST : 0;
    let match = null;
    let cost = rangeCost;
    if (verdict && !count) {
      const before = ring.slice();
      cost += rowCost(entry) + before.reduce((sum, item) => sum + rowCost(item), 0);
      let omitted = false;
      if (reported + cost > reportMax) {
        // A later page finds this match again; the first match of a page always fits its own row.
        if (matches.length) return halt('output', lineFrom, true);
        while (before.length && reported + cost > reportMax) {
          cost -= rowCost(before.shift());
          omitted = true;
        }
      }
      match = { ...entry, before, after: [] };
      if (omitted) match.contextOmitted = true;
    } else if (reported + cost > reportMax) return halt('output', lineFrom, true);
    reported += cost;
    addRange(scanned, lineFrom, to);
    frontier = to;
    frontierKnown = true;
    if (verdict) total += 1;
    if (match) {
      matches.push(match);
      if (context) pending.push(match);
    }
    if (context) pushRing(entry);
    if (!count && matches.length >= limit) halt('limit', to, true);
    else if (reported >= reportMax) halt('output', to, true);
  }

  // Judge and apply a page's complete lines in batches, so a stop wastes little judging.
  async function apply(lines) {
    for (let k = 0; k < lines.length && phase !== 'done'; k += BATCH_LINES) {
      const batch = lines.slice(k, k + BATCH_LINES);
      const asked = [];
      for (let j = 0; j < batch.length; j++) {
        const item = batch[j];
        if (item.to <= from) continue;
        if (!item.known || item.rawText === null) {
          if (phase === 'after') break; // context ends at this gap
          continue;
        }
        // After a limit only the after-context still needs a verdict, to stop at a timeout.
        if (phase === 'after' && asked.length >= context) break;
        item.text = normalizeLine(item.rawText);
        item.asked = true;
        item.index = j;
        asked.push(item);
      }
      // Lines are applied as their verdicts come in, so the judge stops once the page is done
      // (limit, output budget) instead of judging the rest of the batch.
      let applied = 0;
      const applyTo = stop => {
        for (; applied < stop && phase !== 'done'; applied++) line(batch[applied], batch[applied].verdict);
      };
      if (asked.length) {
        await verdictsOf(asked.map(item => item.text), (verdict, i) => {
          asked[i].verdict = verdict;
          applyTo(asked[i].index + 1);
          return phase !== 'done';
        });
      }
      applyTo(batch.length); // the rest have no verdict: the first unjudged line stops the search
    }
  }

  // The time budget aborts a page read in flight; a reader that ignores the signal is dropped.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(0, budgetMs));
  const aborted = new Promise(resolve => controller.signal.addEventListener('abort', () => resolve(null), { once: true }));
  async function fetchPage(cursor) {
    if (controller.signal.aborted) return null;
    const reading = Promise.resolve().then(() => readPage(cursor, controller.signal));
    reading.catch(() => {}); // settles after an abort with nobody waiting
    try {
      return await Promise.race([reading, aborted]);
    } catch (error) {
      if (controller.signal.aborted) return null;
      throw error;
    }
  }
  const timeUp = () => {
    if (phase === 'judge') halt('time', frontier, frontierKnown);
    else {
      omitPending();
      phase = 'done';
    }
  };

  try {
    if (from < end) {
      // A fresh search past cursor 0 first reads the character before `from` to learn whether
      // `from` starts a line. A resume point at a known line start needs no probe.
      const probe = !fromKnown;
      let pos = resume?.lineStart ? resume.contextFrom : probe ? from - 1 : 0;
      let lineStart = pos;
      let known = true;
      let buffer = ''; // the current line so far, LF excluded; null once over LINE_MAX
      let first = true;

      while (pos < end && phase !== 'done') {
        if (expired()) { timeUp(); break; }
        const asked = pos;
        const reply = await fetchPage(pos);
        if (reply === null) { timeUp(); break; }
        let data = typeof reply.data === 'string' ? reply.data : '';
        let at = reply.cursor - data.length;
        if (!Number.isSafeInteger(reply.cursor) || at < pos) {
          throw new SearchError('Pane output cursor went back from ' + pos + ' to ' + at + '; pane run changed', 1);
        }
        if (at > pos) { // trimmed from retention before it could be read
          const lost = Math.min(at, end);
          if (phase === 'judge') {
            const cut = !first && lineStart < pos && lineStart >= from;
            const trimFrom = Math.max(pos, from);
            const cost = (cut && opensRange(gaps, lineStart, 'partial_line') ? RANGE_COST : 0)
              + (lost > trimFrom ? RANGE_COST : 0);
            if (reported + cost > reportMax) {
              halt('output', frontier, frontierKnown);
              break;
            }
            reported += cost;
            if (cut) addRange(gaps, lineStart, pos, 'partial_line');
            addRange(gaps, trimFrom, lost, 'trimmed');
            if (lost > frontier) {
              frontier = lost;
              frontierKnown = false;
            }
          }
          breakRun();
          pos = lost;
          lineStart = lost;
          // The character before the retained start is gone, unless the token says `from` starts a line.
          known = lost === from && fromKnown;
          buffer = '';
          if (lost >= end) break;
        } else if (first && probe) {
          known = data.charCodeAt(0) === 0x0a;
          frontierKnown = known;
          data = data.slice(1);
          at += 1;
          pos = at;
          lineStart = at;
        }
        first = false;
        const stopAt = Math.min(reply.cursor, end);
        const segment = data.slice(0, stopAt - at);
        if (stopAt <= asked) throw new SearchError('Pane output read made no progress at cursor ' + asked, 1);
        const lines = [];
        let i = 0;
        while (i < segment.length) {
          const lf = segment.indexOf('\n', i);
          const piece = segment.slice(i, lf === -1 ? segment.length : lf);
          if (buffer !== null) buffer = buffer.length + piece.length > LINE_MAX ? null : buffer + piece;
          if (lf === -1) break;
          const to = at + lf + 1;
          lines.push({ lineFrom: lineStart, to, rawText: buffer, known });
          lineStart = to;
          known = true;
          buffer = '';
          i = lf + 1;
        }
        await apply(lines);
        pos = stopAt;
      }
      // An unfinished last line before the fixed end is not judged.
      if (phase === 'judge' && pos >= end && lineStart < end) {
        if (gap(Math.max(lineStart, from), end, 'partial_line', known)) frontier = end;
      }
    }
  } finally {
    clearTimeout(timer);
  }

  const unscanned = stop && stop.at < end ? { from: stop.at, to: end, reason: stop.reason } : null;
  return { scanned, gaps, unscanned, count: total, matches,
    next: unscanned ? { next: stop.at, contextFrom, lineStart: stop.lineStart } : null };
}

// ---- presentation ------------------------------------------------------------------------

/**
 * Human output: `CURSOR:text` for matches, `CURSOR-text` for context, `--` between groups.
 * With raw, the raw line instead of the text. Both are escaped for the terminal.
 */
export function formatMatches(matches, { raw = false } = {}) {
  const rows = new Map();
  for (const match of matches) {
    for (const item of [...match.before, ...match.after]) if (!rows.has(item.from)) rows.set(item.from, { ...item, match: false });
    rows.set(match.from, { ...match, match: true });
  }
  const ordered = [...rows.values()].sort((a, b) => a.from - b.from);
  const grouped = matches.some(match => match.before.length || match.after.length);
  const lines = [];
  let previous = null;
  for (const row of ordered) {
    if (grouped && previous !== null && previous !== row.from) lines.push('--');
    lines.push(row.from + (row.match ? ':' : '-') + escapeLine(raw ? row.line : row.text));
    previous = row.to;
  }
  return lines;
}

const units = list => list.reduce((sum, range) => sum + range.to - range.from, 0);

/** The one-line stderr summary. */
export function summarize(result) {
  const { requested, scanned, gaps, unscanned, count, complete, next } = result;
  const byReason = {};
  for (const gap of gaps) byReason[gap.reason] = (byReason[gap.reason] ?? 0) + gap.to - gap.from;
  const gapText = units(gaps) + ' unverified' + (gaps.length ? ' (' + Object.entries(byReason).map(([reason, size]) => reason + ' ' + size).join(', ') + ')' : '');
  return 'search: [' + requested.from + ',' + requested.end + ') scanned ' + units(scanned) + ', ' + count
    + (count === 1 ? ' match, ' : ' matches, ') + gapText
    + (unscanned ? ', unscanned [' + unscanned.from + ',' + unscanned.to + ') (' + unscanned.reason + ')' : '')
    + (result.matches?.some(match => match.contextOmitted) ? ', context omitted' : '')
    + (complete ? ', complete' : ', incomplete') + (next ? '; next: ' + next : '')
    + (result.stalled ? '\nsearch: stalled: the budget ran out before any line from ' + requested.from
      + ' was checked (slow replies or regex worker start); the token resumes at the same cursor' : '');
}
