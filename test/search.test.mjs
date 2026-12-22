// Line search logic (src/search.mjs): normalization, patterns, ranges, gaps and resume.
// No server: pages come from an OutputBuffer, the same retention the server reads from.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { OutputBuffer } from '../src/output.mjs';
import {
  compilePattern, decodeToken, encodeToken, escapeLine, formatMatches, LINE_MAX, normalizeLine, patternHash, regexJudge,
  REPORT_MAX, safeJson, searchOutput, SearchError, summarize, TIME_BUDGET_MS,
} from '../src/search.mjs';

// readPage over a buffer, like GET /output?cursor=N with a page size of `page` units.
const pages = (buffer, page = 1 << 20, before = () => {}) => async cursor => {
  await before(cursor);
  return buffer.read(cursor, page);
};

function bufferOf(text, retain = 1 << 20) {
  const buffer = new OutputBuffer(retain);
  buffer.append(text);
  return buffer;
}

// Every unit of [from, end) is in exactly one of scanned, gaps and unscanned, in order.
function assertTiles(result, from, end) {
  const ranges = [...result.scanned, ...result.gaps, ...(result.unscanned ? [result.unscanned] : [])]
    .sort((a, b) => a.from - b.from);
  let at = from;
  for (const range of ranges) {
    assert.equal(range.from, at, 'ranges tile the request: ' + JSON.stringify(ranges));
    assert.ok(range.to > range.from);
    at = range.to;
  }
  assert.equal(at, end, 'ranges reach the fixed end: ' + JSON.stringify(ranges));
}

async function scan(buffer, pattern, options = {}) {
  const { kind = 'literal', ignoreCase = false, page, ...rest } = options;
  const end = rest.end ?? buffer.end;
  const from = rest.from ?? 0;
  const result = await searchOutput({ readPage: pages(buffer, page), test: compilePattern({ kind, pattern, ignoreCase }),
    ...rest, from, end });
  assertTiles(result, from, end);
  return result;
}

test('normalization removes escape sequences, CR and controls but keeps tab and text', () => {
  assert.equal(normalizeLine('\x1b[1;31mERROR\x1b[0m: boot'), 'ERROR: boot');
  assert.equal(normalizeLine('\x1b]0;title\x07ok\x1b]8;;http://x\x1b\\link\x1b]8;;\x1b\\'), 'oklink');
  assert.equal(normalizeLine('a\x1bPq#0;1\x1b\\b\x1b_apc\x1b\\c'), 'abc');
  assert.equal(normalizeLine('\x1b(B\x1b7x\x1bMy\x1b#8z'), 'xyz');
  assert.equal(normalizeLine('col1\tcol2\r'), 'col1\tcol2');
  assert.equal(normalizeLine('progress 10%\rprogress 99%\x08\x07'), 'progress 10%progress 99%');
  assert.equal(normalizeLine('broken \x1b[12'), 'broken [12', 'an unterminated CSI loses only ESC');
  assert.equal(normalizeLine('온도 25°C 😀'), '온도 25°C 😀');
  assert.equal(normalizeLine('c1\u009b31mx'), 'c1x', '8-bit CSI goes with its parameters');
  assert.equal(normalizeLine('c1\u0085y\u009b'), 'c1y', 'other C1 controls go one by one');
  // Linear on hostile input: many unterminated introducers.
  const hostile = '\x1bP'.repeat(30_000) + '\x1b]'.repeat(30_000);
  const started = Date.now();
  normalizeLine(hostile);
  assert.ok(Date.now() - started < 500, 'took ' + (Date.now() - started) + ' ms');
});

test('escapeLine makes control, line separator and bidi characters visible', () => {
  assert.equal(escapeLine('\x1b[31mred\x1b[0m\tok'), '\\x1b[31mred\\x1b[0m\tok');
  assert.equal(escapeLine('a\rb\x00c\x7f\u009b'), 'a\\x0db\\x00c\\x7f\\x9b');
  assert.equal(escapeLine('x\u202ey\u2028'), 'x\\u{202e}y\\u{2028}');
  assert.equal(escapeLine('한글 😀'), '한글 😀');
});

test('patterns: literal by default, -i, Rust regex syntax, usage errors', () => {
  const literal = compilePattern({ kind: 'literal', pattern: 'a.b' });
  assert.equal(literal('xa.by'), true);
  assert.equal(literal('xaxby'), false, 'a literal has no metacharacters');
  assert.equal(compilePattern({ kind: 'literal', pattern: 'Panic' })('kernel panic'), false);
  assert.equal(compilePattern({ kind: 'literal', pattern: 'Panic', ignoreCase: true })('kernel PANIC'), true);
  const regex = compilePattern({ kind: 'regex', pattern: '^온도\\s+\\d+°C$' });
  assert.equal(regex('온도 25°C'), true);
  assert.equal(regex('실내 온도 25°C'), false, '^ anchors at the line start');
  assert.equal(compilePattern({ kind: 'regex', pattern: 'panic|timeout', ignoreCase: true })('TIMEOUT 3'), true);
  assert.equal(compilePattern({ kind: 'regex', pattern: '\\p{Hangul}+' })('abc 가'), true);
  const usage = (options, pattern) => assert.throws(() => compilePattern(options),
    error => error instanceof SearchError && error.code === 2 && pattern.test(error.message));
  usage({ kind: 'regex', pattern: 'a(?=b)' }, /look-around/);
  usage({ kind: 'regex', pattern: '(' }, /Invalid --regex/);
  usage({ kind: 'regex', pattern: '(\\w{100}){100}' }, /size limit/);
  usage({ kind: 'regex', pattern: 'a)|(b', ignoreCase: true }, /Invalid --regex/);
  usage({ kind: 'literal', pattern: '' }, /non-empty/);
  usage({ kind: 'literal', pattern: 'x'.repeat(4097) }, /longer than 4096/);
  usage({ kind: 'literal', pattern: 'a\nb' }, /CR or LF/);
  usage({ kind: 'glob', pattern: 'x' }, /exactly one/);
});

const SAMPLE = [
  'boot: start\r\n',
  '\x1b[32m온도 25°C OK\x1b[0m\r\n',
  'emoji 😀 PANIC 😀 here\n',
  'plain line\n',
  '\x1b[1;31mPANIC\x1b[0m: kernel\r\n',
  'tail 끝\n',
].join('');

test('matches keep raw cursors and lines through Hangul, surrogate pairs, ANSI and CRLF', async () => {
  const buffer = bufferOf(SAMPLE);
  const plain = await scan(buffer, 'PANIC');
  assert.deepEqual(plain.matches.map(match => Object.keys(match)), [['from', 'to', 'text', 'before', 'after'],
    ['from', 'to', 'text', 'before', 'after']], 'plain text by default, no raw line');
  assert.deepEqual(plain.matches.map(match => match.text), ['emoji 😀 PANIC 😀 here', 'PANIC: kernel']);
  const result = await scan(buffer, 'PANIC', { raw: true });
  assert.equal(result.count, 2);
  assert.deepEqual(result.gaps, []);
  assert.equal(result.unscanned, null);
  const [first, second] = result.matches;
  assert.equal(second.text, 'PANIC: kernel');
  assert.equal(first.line, 'emoji 😀 PANIC 😀 here');
  assert.equal(SAMPLE.slice(first.from, first.to), 'emoji 😀 PANIC 😀 here\n');
  assert.equal(second.line, '\x1b[1;31mPANIC\x1b[0m: kernel', 'line is raw, without CR LF');
  assert.equal(SAMPLE.slice(second.from, second.to), '\x1b[1;31mPANIC\x1b[0m: kernel\r\n');
  const korean = await scan(buffer, '온도 25°C OK');
  assert.equal(korean.count, 1);
  assert.equal(korean.matches[0].from, SAMPLE.indexOf('\x1b[32m온도'));
  // CR is not part of the compared text: "OK" ends the line.
  assert.equal((await scan(buffer, 'OK$', { kind: 'regex' })).count, 1);
});

test('the same output split at every page size gives the same result', async () => {
  // ANSI sequences, CRLF and surrogate pairs land across page boundaries at small sizes.
  const text = SAMPLE.repeat(3) + 'x'.repeat(50) + '\x1b[31mPANIC split\x1b[0m\r\n' + 'no newline at end PANIC';
  const buffer = bufferOf(text);
  const reference = await scan(buffer, 'panic', { ignoreCase: true, context: 2 });
  assert.equal(reference.count, 7);
  assert.deepEqual(reference.gaps, [{ from: text.lastIndexOf('\n') + 1, to: text.length, reason: 'partial_line' }]);
  // Page size 1 cannot pass a surrogate pair (OutputBuffer never splits one); the server reads 1 MiB.
  for (const page of [2, 3, 5, 7, 13, 64, 1000]) {
    assert.deepEqual(await scan(buffer, 'panic', { ignoreCase: true, context: 2, page }), reference, 'page ' + page);
  }
  // Different append chunking does not change cursors either.
  const chunked = new OutputBuffer(1 << 20);
  for (let i = 0; i < text.length; i += 4) chunked.append(text.slice(i, i + 4));
  assert.deepEqual(await scan(chunked, 'panic', { ignoreCase: true, context: 2, page: 3 }), reference);
});

test('a start inside a line and an unfinished last line are partial_line gaps', async () => {
  const text = 'alpha PANIC\nbeta PANIC\ngamma PANIC';
  const buffer = bufferOf(text);
  const mid = await scan(buffer, 'PANIC', { from: 3 });
  assert.deepEqual(mid.gaps, [{ from: 3, to: 12, reason: 'partial_line' }, { from: 23, to: 34, reason: 'partial_line' }]);
  assert.deepEqual(mid.matches.map(match => match.text), ['beta PANIC']);
  const atLine = await scan(buffer, 'PANIC', { from: 12 });
  assert.deepEqual(atLine.gaps, [{ from: 23, to: 34, reason: 'partial_line' }]);
  assert.equal(atLine.count, 1, 'a cursor right after LF starts a whole line');
  const exact = await scan(buffer, 'PANIC', { from: 12, end: 23 });
  assert.deepEqual(exact.gaps, []);
  assert.equal(exact.unscanned, null);
  const empty = await scan(buffer, 'PANIC', { from: 34 });
  assert.deepEqual([empty.count, empty.gaps, empty.scanned, empty.unscanned], [0, [], [], null]);
});

test('lines over LINE_MAX are line_too_long gaps and context does not cross them', async () => {
  const text = 'before 1\nbefore 2 PANIC\n' + 'y'.repeat(LINE_MAX + 1) + '\nafter PANIC\nlast\n';
  const result = await scan(bufferOf(text), 'PANIC', { context: 3 });
  const long = text.indexOf('yyy');
  assert.deepEqual(result.gaps, [{ from: long, to: long + LINE_MAX + 2, reason: 'line_too_long' }]);
  assert.deepEqual(result.matches.map(match => [match.text, match.before.map(item => item.text), match.after.map(item => item.text)]), [
    ['before 2 PANIC', ['before 1'], []],
    ['after PANIC', [], ['last']],
  ]);
  const fits = 'z'.repeat(LINE_MAX) + '\n';
  assert.deepEqual((await scan(bufferOf(fits), 'zz')).gaps, [], 'exactly LINE_MAX units is judged');
});

test('context is limited to N lines on each side and grouped in human output', async () => {
  const lines = Array.from({ length: 30 }, (_, i) => (i === 10 || i === 13 ? 'MATCH ' : 'row ') + i + '\n');
  const text = lines.join('');
  const result = await scan(bufferOf(text), 'MATCH', { context: 2 });
  assert.deepEqual(result.matches[0].before.map(item => item.text), ['row 8', 'row 9']);
  assert.deepEqual(result.matches[0].after.map(item => item.text), ['row 11', 'row 12']);
  assert.deepEqual(result.matches[1].before.map(item => item.text), ['row 11', 'row 12']);
  const at = i => text.indexOf(lines[i]);
  assert.deepEqual(formatMatches(result.matches), [
    at(8) + '-row 8', at(9) + '-row 9', at(10) + ':MATCH 10', at(11) + '-row 11', at(12) + '-row 12', at(13) + ':MATCH 13',
    at(14) + '-row 14', at(15) + '-row 15',
  ]);
  const apart = await scan(bufferOf(text), 'row 2', { context: 1, kind: 'regex' });
  assert.ok(formatMatches(apart.matches).includes('--'), 'separate groups are split by --');
  const plain = await scan(bufferOf('\x1b[31mA\x1b[0m\nB\nA\n'), 'A');
  assert.deepEqual(formatMatches(plain.matches), ['0:A', '13:A'], 'plain text by default; no -- without context');
  const raw = await scan(bufferOf('\x1b[31mA\x1b[0m\nB\nA\n'), 'A', { raw: true });
  assert.deepEqual(formatMatches(raw.matches, { raw: true }), ['0:\\x1b[31mA\\x1b[0m', '13:A'], '--raw: the escaped raw line');
});

test('a trimmed start is a gap, and the first retained line is partial', async () => {
  const buffer = new OutputBuffer(1024);
  for (let i = 0; i < 200; i++) buffer.append('line ' + String(i).padStart(3, '0') + (i % 10 === 0 ? ' MARK' : '') + '\n');
  assert.ok(buffer.start > 0);
  const result = await scan(buffer, 'MARK', { from: 8 });
  assert.equal(result.gaps[0].from, 8);
  assert.equal(result.gaps[0].to, buffer.start);
  assert.equal(result.gaps[0].reason, 'trimmed');
  assert.equal(result.gaps[1].reason, 'partial_line', 'the character before the retained start is gone');
  assert.equal(result.gaps[1].from, buffer.start);
  assert.ok(result.count > 0);
  assert.equal(result.unscanned, null);
  const zero = await scan(new OutputBuffer(1024), 'MARK'); // nothing written: a complete empty search
  assert.deepEqual([zero.count, zero.gaps, zero.unscanned], [0, [], null]);
  // A search that finds nothing is complete only when nothing was lost.
  const none = await scan(buffer, 'NOPE', { from: 8 });
  assert.equal(none.count, 0);
  assert.ok(none.gaps.length > 0, '0 matches with gaps is an incomplete 0');
  const clean = await scan(bufferOf('a\nb\n'), 'NOPE');
  assert.deepEqual([clean.count, clean.gaps, clean.unscanned], [0, [], null], '0 matches, complete');
});

test('retention rotating during the search leaves a trimmed gap and never joins lines', async () => {
  const buffer = new OutputBuffer(1024);
  for (let i = 0; i < 40; i++) buffer.append('old ' + String(i).padStart(3, '0') + ' X\n');
  const end = buffer.end;
  let reads = 0;
  // Each page read lets 600 units of new output arrive, so the unread head is trimmed.
  const readPage = pages(buffer, 100, () => {
    reads += 1;
    if (reads > 1) buffer.append('new ' + 'n'.repeat(595) + '\n');
  });
  const result = await searchOutput({ readPage, from: 0, end, test: compilePattern({ kind: 'literal', pattern: 'X' }) });
  assertTiles(result, 0, end);
  assert.ok(result.gaps.some(gap => gap.reason === 'trimmed'), JSON.stringify(result.gaps));
  assert.ok(result.matches.every(match => /^old \d{3} X$/.test(match.text)), 'no match joins text across a gap');
  assert.ok(result.count < 40 && result.count > 0);
  for (const match of result.matches) assert.ok(match.to <= end, 'nothing past the fixed end');
  assert.ok(!result.matches.some(match => match.text.startsWith('new')), 'output after the fixed end is not searched');
});

test('the run changing under the search is an error', async () => {
  const buffer = bufferOf('a\nb\nc\n');
  const readPage = async cursor => (cursor === 0 ? buffer.read(0, 2) : { cursor: 1, reset: true, data: 'a' });
  await assert.rejects(searchOutput({ readPage, from: 0, end: 6, test: () => true }),
    error => error instanceof SearchError && error.code === 1 && /run changed/.test(error.message));
});

async function paged(buffer, pattern, options) {
  const { pageLimit, page = 7, ...rest } = options;
  const test = compilePattern({ kind: 'literal', pattern });
  const end = buffer.end;
  const all = { matches: [], count: 0, gaps: [], scanned: [] };
  let next = null;
  for (let round = 0; round < 1000; round++) {
    const token = next && decodeToken(next);
    const result = await searchOutput({ readPage: pages(buffer, page), test, end, limit: pageLimit, ...rest,
      from: token ? token.next : 0, resume: token ? { contextFrom: token.contextFrom, lineStart: token.lineStart } : null });
    assertTiles(result, token ? token.next : 0, end);
    all.matches.push(...result.matches);
    all.count += result.count;
    all.gaps.push(...result.gaps);
    all.scanned.push(...result.scanned);
    if (!result.next) return all;
    if (pageLimit !== undefined) {
      assert.equal(result.unscanned.reason, 'limit');
      assert.ok(result.matches.length === pageLimit);
    }
    next = encodeToken({ pane: 1, run: 'r', end, ...result.next, kind: 'literal', hash: patternHash('literal', pattern), ignoreCase: false, context: rest.context ?? 0, count: false });
  }
  throw new Error('did not finish');
}

test('limit, next and resume page through the same result as one search', async () => {
  const lines = [];
  for (let i = 0; i < 60; i++) lines.push((i % 3 === 0 || i === 31 || i === 32 ? 'HIT ' : 'row ') + i + ' 😀\r\n');
  const buffer = bufferOf(lines.join('') + 'partial HIT');
  for (const context of [0, 1, 3]) {
    const whole = await scan(buffer, 'HIT', { context, limit: 1000, page: 7 });
    assert.equal(whole.count, 22);
    for (const pageLimit of [1, 4, 7]) {
      const parts = await paged(buffer, 'HIT', { context, pageLimit });
      assert.deepEqual(parts.matches, whole.matches, 'context ' + context + ', limit ' + pageLimit);
      assert.equal(parts.count, whole.count);
      assert.deepEqual(parts.gaps, whole.gaps);
    }
  }
});

test('count mode ignores the limit; the time budget stops with a resume point', async () => {
  const text = Array.from({ length: 50 }, (_, i) => 'HIT ' + i + '\n').join('');
  const counted = await scan(bufferOf(text), 'HIT', { count: true, limit: 1 });
  assert.deepEqual([counted.count, counted.matches, counted.unscanned, counted.next], [50, [], null, null]);
  let clock = 0;
  const timed = await scan(bufferOf(text), 'HIT', { count: true, now: () => (clock += 1), budgetMs: 10 });
  assert.equal(timed.unscanned.reason, 'time');
  assert.equal(timed.next.next, timed.unscanned.from);
  assert.ok(timed.count > 0 && timed.count < 50);
  const small = await scan(bufferOf(text), 'HIT', { reportMax: 20 });
  assert.equal(small.unscanned.reason, 'output');
  assert.ok(small.matches.length < 50);
});

test('resume tokens round-trip and garbage is a usage error', () => {
  const fields = { pane: 3, run: 'abc-3', end: 900, next: 400, contextFrom: 380, lineStart: true, kind: 'regex', hash: patternHash('regex', 'x'),
    ignoreCase: true, context: 2, count: false };
  assert.deepEqual(decodeToken(encodeToken(fields)), fields);
  for (const bad of ['', 'v1.', 'v2.e30', 'v1.' + Buffer.from('{"p":1}').toString('base64url'),
    encodeToken({ ...fields, next: 901 }), encodeToken({ ...fields, contextFrom: 401 }), encodeToken({ ...fields, context: 11 }),
    encodeToken({ ...fields, lineStart: undefined })]) {
    assert.throws(() => decodeToken(bad), error => error instanceof SearchError && error.code === 2, bad);
  }
  assert.notEqual(patternHash('regex', 'x'), patternHash('literal', 'x'));
});

test('the summary names the scanned range, gaps, unscanned part and the token', () => {
  const line = summarize({ requested: { from: 8200, end: 20000 }, scanned: [{ from: 12000, to: 19000 }],
    gaps: [{ from: 8200, to: 12000, reason: 'trimmed' }], unscanned: { from: 19000, to: 20000, reason: 'limit' }, count: 0,
    complete: false, next: 'v1.TOKEN' });
  assert.equal(line, 'search: [8200,20000) scanned 7000, 0 matches, 3800 unverified (trimmed 3800), unscanned [19000,20000) (limit), incomplete; next: v1.TOKEN');
});

// ---- review round 1 regressions (REVIEW.md reproductions) ----------------------------------

const HIT = compilePattern({ kind: 'literal', pattern: 'HIT' });

test('review 1: a resume point at the retained start still judges its whole line', async () => {
  const buffer = new OutputBuffer(1024);
  buffer.append('HIT 1\nHIT 2\n');
  const end = buffer.end;
  const first = await searchOutput({ readPage: pages(buffer), from: 0, end, test: HIT, limit: 1, context: 1 });
  assert.deepEqual(first.next, { next: 6, contextFrom: 0, lineStart: true });
  buffer.append('x'.repeat(1017));
  assert.equal(buffer.start, 6, 'the before-context line is trimmed, the resume point is the retained start');
  const resumed = await searchOutput({ readPage: pages(buffer), from: 6, end, test: HIT, limit: 1, context: 1,
    resume: { contextFrom: first.next.contextFrom, lineStart: first.next.lineStart } });
  assert.equal(resumed.count, 1);
  assert.deepEqual(resumed.scanned, [{ from: 6, to: 12 }]);
  assert.deepEqual(resumed.gaps, []);
  assert.equal(resumed.unscanned, null);
  assert.deepEqual(resumed.matches, [{ from: 6, to: 12, text: 'HIT 2', before: [], after: [] }]);
});

test('review 2: the time budget aborts a page read in flight and never judges a late line', async () => {
  // The page is held until the test releases it, after the search has already returned.
  let release = null;
  const late = () => new Promise(resolve => { release = () => resolve({ cursor: 4, reset: false, data: 'HIT\n' }); });
  const result = await searchOutput({ readPage: late, from: 0, end: 4, test: HIT, budgetMs: 5 });
  assert.equal(typeof release, 'function', 'the read started and was still pending when the search returned');
  release(); // arrives late and is ignored
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(result.count, 0);
  assert.deepEqual(result.scanned, []);
  assert.deepEqual(result.unscanned, { from: 0, to: 4, reason: 'time' });
  assert.deepEqual(result.next, { next: 0, contextFrom: 0, lineStart: true });

  let sawAbort = false;
  const honours = (cursor, signal) => new Promise((resolve, reject) => signal.addEventListener('abort', () => {
    sawAbort = true;
    reject(new Error('aborted'));
  }));
  assert.equal((await searchOutput({ readPage: honours, from: 0, end: 4, test: HIT, budgetMs: 5 })).unscanned.reason, 'time');
  assert.ok(sawAbort, 'the page read got the abort signal');
  const never = await searchOutput({ readPage: () => new Promise(() => {}), from: 0, end: 4, test: HIT, budgetMs: 5 });
  assert.equal(never.unscanned.reason, 'time', 'a reader that ignores the signal is dropped');
  await assert.rejects(searchOutput({ readPage: async () => { throw new SearchError('Cannot reach Loom', 1); }, from: 0, end: 4,
    test: HIT, budgetMs: 1000 }), /Cannot reach Loom/, 'other read failures are errors, not a time stop');

  // The clock runs out between the page arriving and the line being judged.
  let calls = 0;
  const judged = await searchOutput({ readPage: pages(bufferOf('HIT\n')), from: 0, end: 4, test: HIT, budgetMs: 1000,
    now: () => (calls++ < 2 ? 0 : 1e9) });
  assert.deepEqual([judged.count, judged.unscanned], [0, { from: 0, to: 4, reason: 'time' }]);
});

test('review 2: the time budget is checked while looking for a line end and while filling context', async () => {
  // A 5000-unit line arrives 100 units a page; the clock passes the budget before its LF.
  const buffer = bufferOf('x'.repeat(5000) + '\nHIT\n');
  let clock = 0;
  const long = await searchOutput({ readPage: pages(buffer, 100, () => { clock += 1; }), from: 0, end: buffer.end, test: HIT,
    budgetMs: 10_000, now: () => clock * 1000 });
  assert.deepEqual(long.unscanned, { from: 0, to: buffer.end, reason: 'time' });
  assert.equal(long.count, 0);

  // After the limit the scan only fills the last match's after-context; time stops that too.
  // The clock passes the budget once the page after the match is read.
  let past = false;
  const filling = await searchOutput({ readPage: pages(bufferOf('HIT\n' + 'row\n'.repeat(20)), 4, cursor => { past ||= cursor > 0; }),
    from: 0, end: 84, budgetMs: 1000, test: HIT.bind(null), limit: 1, context: 10, now: () => (past ? 1e9 : 0) });
  assert.equal(filling.unscanned.reason, 'limit');
  assert.deepEqual(filling.matches[0].after, []);
  assert.equal(filling.matches[0].contextOmitted, true, 'cut context is marked');
});

test('review 3: the output budget counts context and escaping; later pages find every match', async () => {
  const text = ('HIT' + '\x00'.repeat(65530) + '\n').repeat(15);
  const buffer = bufferOf(text);
  const lines = Array.from({ length: 15 }, (_, i) => [i * 65534, (i + 1) * 65534]);
  for (const raw of [true, false]) {
    const end = buffer.end;
    let from = 0;
    let resume = null;
    const found = [];
    let pagesSeen = 0;
    for (; pagesSeen < 40; pagesSeen++) {
      const page = await searchOutput({ readPage: pages(buffer), from, end, test: HIT, context: 10, raw, resume });
      assertTiles(page, from, end);
      const bytes = Buffer.byteLength(safeJson(page));
      assert.ok(bytes <= REPORT_MAX, 'raw ' + raw + ': a page serializes to ' + bytes + ' bytes');
      found.push(...page.matches.map(match => [match.from, match.to]));
      if (!page.next) break;
      assert.equal(page.unscanned.reason, 'output');
      from = page.next.next;
      resume = page.next;
    }
    assert.deepEqual(found, lines, 'raw ' + raw + ': every match exactly once over ' + (pagesSeen + 1) + ' pages');
    if (raw) assert.ok(pagesSeen > 0, 'raw rows needed more than one page');
    else assert.equal(pagesSeen, 0, 'plain text drops the NULs: one page');
  }
});

test('review optional: 8-bit CSI and SOS strings are removed with their contents', () => {
  assert.equal(normalizeLine('A\x1bXhidden\x1b\\B'), 'AB');
  assert.equal(normalizeLine('A\u009b31mB'), 'AB');
});

test('review optional: bidi controls are escaped for the terminal and JSON parses back to the raw text', async () => {
  const raw = 'A؜‎‏‮B\tC';
  assert.equal(escapeLine(raw), 'A\\u{61c}\\u{200e}\\u{200f}\\u{202e}B\tC');
  const result = await scan(bufferOf(raw + '\n'), 'B', { raw: true });
  assert.deepEqual(formatMatches(result.matches), ['0:A\\u{61c}\\u{200e}\\u{200f}\\u{202e}B\tC']);
  assert.deepEqual(formatMatches(result.matches, { raw: true }), ['0:A\\u{61c}\\u{200e}\\u{200f}\\u{202e}B\tC']);
  const json = safeJson(result);
  assert.ok(!/[؜‎‏‮\u0080-\u009f]/.test(json), json);
  assert.equal(JSON.parse(json).matches[0].line, raw);
  assert.equal(JSON.parse(json).matches[0].text, raw);
});

// ---- review round 2 regressions (REVIEW-2.md reproductions) --------------------------------

// Compiles within the size limit, but each check of the line below runs for seconds.
const CLASS_HEAVY = '[' + Array(100).fill('\\p{Any}').join('&&') + ']{1,2700}x';
const HEAVY_LINE = Array.from({ length: 4096 }, (_, i) => String.fromCharCode(0x4000 + i)).join('') + '倁'.repeat(4096);

async function withJudge(options, use) {
  const judge = regexJudge({ pattern: CLASS_HEAVY, ...options });
  try { return await use(judge); } finally { await judge.close(); }
}

test('review 2-2: a regex line past the line cap is a regex_timeout gap and the search goes on', async () => {
  const text = HEAVY_LINE + '\nax\n';
  const started = Date.now();
  const result = await withJudge({ lineCapMs: 100 }, judge =>
    searchOutput({ readPage: pages(bufferOf(text)), from: 0, end: text.length, judge }));
  assertTiles(result, 0, text.length);
  assert.deepEqual(result.gaps, [{ from: 0, to: 8193, reason: 'regex_timeout' }], 'not recorded as scanned');
  assert.deepEqual(result.scanned, [{ from: 8193, to: 8196 }]);
  assert.deepEqual(result.matches.map(match => match.text), ['ax']);
  assert.equal(result.unscanned, null);
  // Without the cap one check of this line runs for more than 6 s (REVIEW-2.md).
  assert.ok(Date.now() - started < 5000, 'took ' + (Date.now() - started) + ' ms');
});

test('review 2-2: the budget stops a regex check mid-line, and resuming never repeats a slow line', async () => {
  const text = HEAVY_LINE + '\n' + HEAVY_LINE + '\nax\n';
  // Budget below the line cap. A line cut off after other lines were judged is not scanned: it
  // and the rest are unscanned (time), and the judged lines before it are kept.
  const lead = 'ax\n' + text;
  const cut = await withJudge({ lineCapMs: 60_000 }, judge =>
    searchOutput({ readPage: pages(bufferOf(lead)), from: 0, end: lead.length, judge, budgetMs: 300 }));
  assert.deepEqual([cut.scanned, cut.gaps, cut.count], [[{ from: 0, to: 3 }], [], 1]);
  assert.deepEqual(cut.unscanned, { from: 3, to: lead.length, reason: 'time' });
  assert.deepEqual(cut.next, { next: 3, contextFrom: 3, lineStart: true });
  // The deadline cut off the page's first line before the line cap: it is not a regex_timeout
  // (REVIEW-4), so this page makes no progress; the caller sees next.next === from.
  const first = await withJudge({ lineCapMs: 60_000 }, judge =>
    searchOutput({ readPage: pages(bufferOf(text)), from: 0, end: text.length, judge, budgetMs: 300 }));
  assert.deepEqual([first.scanned, first.gaps], [[], []]);
  assert.deepEqual(first.unscanned, { from: 0, to: text.length, reason: 'time' });
  assert.equal(first.next.next, 0);

  // Line cap below the budget: every page moves past at least one slow line.
  const seen = { gaps: [], scanned: [], matches: [] };
  let pagesRun = 0;
  await withJudge({ lineCapMs: 100 }, async judge => {
    let from = 0;
    let resume = null;
    for (; pagesRun < 10; pagesRun++) {
      const page = await searchOutput({ readPage: pages(bufferOf(text)), from, end: text.length, judge, budgetMs: 400, resume });
      assertTiles(page, from, text.length);
      seen.gaps.push(...page.gaps);
      seen.scanned.push(...page.scanned);
      seen.matches.push(...page.matches.map(match => match.text));
      if (!page.next) break;
      assert.ok(page.next.next > from, 'each page makes progress');
      from = page.next.next;
      resume = page.next;
    }
  });
  assert.ok(pagesRun < 10);
  assert.ok(seen.gaps.every(gap => gap.reason === 'regex_timeout'));
  assert.equal(seen.gaps.reduce((sum, gap) => sum + gap.to - gap.from, 0), 2 * 8193, 'each slow line once');
  assert.deepEqual(seen.scanned, [{ from: 16386, to: 16389 }]);
  assert.deepEqual(seen.matches, ['ax']);
});

// ---- review round 3 regressions (REVIEW-3.md reproductions) --------------------------------

// Page through `text` with the regex judge until done; returns the pages.
async function regexPages(text, { lineCapMs, budgetMs, limit, context = 0, pattern = CLASS_HEAVY, maxPages = 30 }) {
  const result = [];
  const judge = regexJudge({ pattern, lineCapMs });
  try {
    let from = 0;
    let resume = null;
    while (result.length < maxPages) {
      const page = await searchOutput({ readPage: pages(bufferOf(text)), from, end: text.length, judge, budgetMs, limit,
        context, resume });
      assertTiles(page, from, text.length);
      result.push(page);
      if (!page.next) break;
      assert.ok(page.next.next > from, 'page ' + result.length + ' moved on from ' + from);
      from = page.next.next;
      resume = page.next;
    }
  } finally {
    await judge.close();
  }
  return result;
}

const REVIEW3 = (heavyLines) => 'ax\n' + (HEAVY_LINE + '\n').repeat(heavyLines) + 'ax\n';

test('review 3-1: verdicts finished before the deadline are kept; limit 1 returns the first ax', async () => {
  const text = REVIEW3(5);
  const [page] = await regexPages(text, { lineCapMs: 70, budgetMs: 280, limit: 1, context: 1, maxPages: 1 });
  assert.equal(page.count, 1);
  assert.deepEqual(page.matches.map(match => [match.from, match.to, match.text]), [[0, 3, 'ax']]);
  assert.deepEqual(page.matches[0].after, [], 'the next line timed out: no after-context');
  assert.deepEqual(page.unscanned, { from: 3, to: text.length, reason: 'limit' });
});

test('review 3-1: without a limit each page keeps its judged prefix and moves on; resuming ends', async () => {
  const text = REVIEW3(5);
  const all = await regexPages(text, { lineCapMs: 70, budgetMs: 280 });
  assert.ok(all.length < 30, 'finished in ' + all.length + ' pages');
  assert.ok(all[0].next === null || all[0].next.next > 3, 'page 1 kept the first ax and at least one slow line');
  assert.equal(all[0].count, 1);
  const gaps = all.flatMap(page => page.gaps);
  assert.ok(gaps.every(gap => gap.reason === 'regex_timeout'));
  assert.equal(gaps.reduce((sum, gap) => sum + gap.to - gap.from, 0), 5 * 8193, 'every slow line once');
  assert.deepEqual(all.flatMap(page => page.matches.map(match => match.from)), [0, 3 + 5 * 8193]);
  // Limit 1 pages the same way and finds both ax lines once.
  const limited = await regexPages(text, { lineCapMs: 70, budgetMs: 280, limit: 1, context: 1 });
  assert.deepEqual(limited.flatMap(page => page.matches.map(match => match.from)), [0, 3 + 5 * 8193]);
});

test('review 3-2: after-context past a limit stops at a timed-out line, as without the limit', async () => {
  const text = REVIEW3(1);
  const [limited] = await regexPages(text, { lineCapMs: 70, budgetMs: 10_000, limit: 1, context: 1, maxPages: 1 });
  const [open] = await regexPages(text, { lineCapMs: 70, budgetMs: 10_000, context: 1, maxPages: 1 });
  assert.deepEqual(open.gaps, [{ from: 3, to: 8196, reason: 'regex_timeout' }]);
  assert.deepEqual(open.matches[0].after, []);
  assert.deepEqual(limited.matches[0], open.matches[0], 'the first match is the same with and without the limit');
  assert.deepEqual(limited.unscanned, { from: 3, to: text.length, reason: 'limit' });
  // The resumed page records the slow line as a gap.
  const rest = await regexPages(text, { lineCapMs: 70, budgetMs: 10_000, limit: 1, context: 1 });
  assert.deepEqual(rest.flatMap(page => page.gaps), open.gaps);
  assert.deepEqual(rest.flatMap(page => page.matches), open.matches);
});

test('review 3 optional: matches around the 512-line batch boundary page like a one-shot search', async () => {
  const hits = new Set([510, 511, 512, 513, 1024]);
  const text = Array.from({ length: 1030 }, (_, i) => (hits.has(i) ? 'ax\n' : 'row\n')).join('');
  const once = await regexPages(text, { pattern: '^ax$', budgetMs: 10_000, context: 2, limit: 1000 });
  assert.equal(once.length, 1);
  assert.equal(once[0].count, 5);
  const paged = await regexPages(text, { pattern: '^ax$', budgetMs: 10_000, context: 2, limit: 1 });
  assert.equal(paged.length, 6, 'five matches, then the tail');
  assert.deepEqual(paged.flatMap(page => page.matches), once[0].matches);
  // The literal judge batches the same way.
  const literal = await searchOutput({ readPage: pages(bufferOf(text)), from: 0, end: text.length, context: 2,
    test: compilePattern({ kind: 'regex', pattern: '^ax$' }) });
  assert.deepEqual(literal.matches, once[0].matches);
});

test('review 3 self-check: once a page is done the judge stops instead of judging the rest of the batch', async () => {
  const text = REVIEW3(16);
  const judge = regexJudge({ pattern: CLASS_HEAVY, lineCapMs: 60_000 });
  const verdicts = [];
  const spy = { judge: (texts, options) => judge.judge(texts, { ...options,
    want: (verdict, i) => { verdicts.push(verdict); return options.want(verdict, i); } }) };
  try {
    // With the 60 s cap, judging even one slow line would far outlast the test's timeout.
    const page = await searchOutput({ readPage: pages(bufferOf(text)), from: 0, end: text.length, judge: spy,
      budgetMs: 60_000, limit: 1 });
    assert.deepEqual(page.matches.map(match => match.from), [0]);
    assert.deepEqual(verdicts, [true], 'only the first line was judged');
  } finally {
    await judge.close();
  }
}, { timeout: 20_000 });

// ---- review round 4 regressions (REVIEW-4.md reproductions) --------------------------------

test('review 4-1: a line the deadline cuts off before its line cap stays unscanned; a resume finds the match', async () => {
  const text = 'a'.repeat(12000) + 'x\n';
  // The page reply takes all but 250 ms of the budget (the clock jumps ahead when it arrives).
  // The line then starts in the worker and needs about 500 ms: the deadline cuts it off well
  // before the line cap, which is high enough here for a slow machine to finish the resume.
  let skew = 0;
  const slowReply = (cursor, signal) => {
    skew = TIME_BUDGET_MS - 250;
    return pages(bufferOf(text))(cursor, signal);
  };
  const judge = regexJudge({ pattern: '[a-z]{1,2700}x', lineCapMs: 10_000 });
  try {
    const cut = await searchOutput({ readPage: slowReply, from: 0, end: text.length, judge,
      now: () => Date.now() + skew });
    assert.deepEqual([cut.scanned, cut.gaps, cut.count], [[], [], 0], 'not a regex_timeout gap');
    assert.deepEqual(cut.unscanned, { from: 0, to: 12002, reason: 'time' });
    assert.deepEqual(cut.next, { next: 0, contextFrom: 0, lineStart: true });
    const resumed = await searchOutput({ readPage: pages(bufferOf(text)), from: 0, end: text.length, judge,
      resume: cut.next });
    assert.deepEqual([resumed.scanned, resumed.gaps, resumed.count], [[{ from: 0, to: 12002 }], [], 1]);
    assert.equal(resumed.unscanned, null);
  } finally {
    await judge.close();
  }
});

test('review 4 optional: a page that made no progress says so in its summary', () => {
  const base = { requested: { from: 40, end: 90 }, scanned: [], gaps: [], unscanned: { from: 40, to: 90, reason: 'time' },
    count: 0, complete: false, matches: [], next: 'v1.token' };
  assert.doesNotMatch(summarize({ ...base, stalled: false }), /stalled/);
  const lines = summarize({ ...base, stalled: true }).split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[1], /^search: stalled: the budget ran out before any line from 40 was checked/);
});
