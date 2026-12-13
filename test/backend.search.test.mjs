// `loom search` against a real server: pane run IDs, the JSON contract, human output,
// observer-only access, paging with --resume, trimmed retention and usage errors.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';

import { main } from '../src/cli.mjs';
import { normalizeLine } from '../src/search.mjs';
import { startLoom } from './backend-support.mjs';

const skip = process.platform === 'win32' ? 'POSIX shell printf' : false;

function sink() {
  let text = '';
  return { write: chunk => { text += chunk; return true; }, get text() { return text; } };
}

async function cli(args, env) {
  const stdout = sink();
  const stderr = sink();
  let code;
  try { code = await main(args, { env, stdout, stderr }); } catch (error) {
    stderr.write('loom: ' + error.message + '\n');
    code = error.code ?? 1;
  }
  return { code, out: stdout.text, err: stderr.text };
}

function scratch(context) {
  const directory = mkdtempSync(join(tmpdir(), 'loom-search-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, 'session.json');
}

async function server(context, extra = {}) {
  const sessionFile = scratch(context);
  const loom = await startLoom(context, { LOOM_SESSION_FILE: sessionFile, ...extra });
  return { loom, env: { LOOM_URL: loom.url, LOOM_AGENT_TOKEN: loom.tokens.agent, LOOM_SESSION_FILE: sessionFile } };
}

async function json(args, env) {
  const result = await cli([...args, '--json'], env);
  assert.equal(result.code, 0, result.err);
  return JSON.parse(result.out);
}

// Wait until the shell has printed its prompt and output stops growing.
async function settle(loom, id) {
  let last = -1;
  for (let round = 0; round < 50; round++) {
    const { cursor } = await loom.api('/panes/' + id + '/output?cursor=end');
    if (cursor === last) return;
    last = cursor;
    await pause(300);
  }
}

function assertTiles(result) {
  const ranges = [...result.scanned, ...result.gaps, ...(result.unscanned ? [result.unscanned] : [])].sort((a, b) => a.from - b.from);
  let at = result.requested.from;
  for (const range of ranges) {
    assert.equal(range.from, at, JSON.stringify(ranges));
    at = range.to;
  }
  assert.equal(at, result.requested.end);
}

test('search: run IDs, JSON and human output, observer access, paging and usage errors', { skip }, async context => {
  const { loom, env } = await server(context);
  const pane = await loom.open({ kind: 'shell' });
  assert.match(pane.run, /^[0-9a-f]{16}-1$/, 'the pane record carries its run ID');
  const listed = JSON.parse((await cli(['list', '--json'], env)).out);
  assert.equal(listed[0].run, pane.run);

  // The user owns input; the agent never takes it and still searches.
  await loom.take(pane.id, 'human');
  await loom.write(pane.id, "for i in 1 2 3 4 5 6 7 8; do printf 'ROW%s_%s\\n' X $i; done; "
    + "printf '\\033[31mERR%s\\033[0m 온도 😀\\r\\n' X; printf '%s%s\\n' DO NE\r", 'human');
  await loom.waitFor(pane.id, 'DONE');
  await settle(loom, pane.id);
  const raw = await loom.output(pane.id);
  const ID = String(pane.id);

  const rows = await json(['search', ID, '--literal', 'ROWX_', '--raw'], env);
  assert.equal(rows.pane, pane.id);
  assert.equal(rows.run, pane.run);
  assert.deepEqual(rows.pattern, { kind: 'literal', ignoreCase: false });
  assert.equal(rows.requested.from, 0);
  assert.ok(rows.requested.end >= raw.length);
  assert.equal(rows.count, 8);
  assertTiles(rows);
  for (const [i, match] of rows.matches.entries()) {
    // line (--raw) is raw: the shell may put a title escape sequence in front of the first row.
    assert.equal(match.text, 'ROWX_' + (i + 1));
    assert.equal(normalizeLine(match.line), match.text);
    assert.equal(raw.slice(match.from, match.to).replace(/\n$/, '').replace(/\r+$/, ''), match.line, 'raw cursors');
  }
  // A prompt after DONE has no newline yet: that last line is a gap, so the 8 are not "complete".
  assert.ok(rows.gaps.every(gap => gap.reason === 'partial_line' && gap.to === rows.requested.end), JSON.stringify(rows.gaps));
  assert.equal(rows.complete, rows.gaps.length === 0);
  assert.equal(rows.unscanned, null);
  assert.equal(rows.next, null);
  assert.equal((await loom.pane(pane.id)).owner, 'human', 'search took no input');
  const plain = await json(['search', ID, '--literal', 'ROWX_'], env);
  assert.ok(plain.matches.every(match => !('line' in match)), 'no raw line without --raw');
  assert.deepEqual(plain.matches.map(match => [match.from, match.to, match.text]),
    rows.matches.map(match => [match.from, match.to, match.text]), '--raw changes only what is shown');

  const human = await cli(['search', ID, '--regex', 'ERRX\\s+온도', '--context', '1'], env);
  assert.equal(human.code, 0, human.err);
  const lines = human.out.trimEnd().split('\n');
  assert.equal(lines.length, 3, human.out);
  assert.match(lines[0], /^\d+-ROWX_8$/);
  assert.match(lines[1], /^\d+:ERRX 온도 😀$/, 'plain text by default, like read');
  assert.match(lines[2], /^\d+-DONE$/);
  const rawHuman = await cli(['search', ID, '--regex', 'ERRX\\s+온도', '--raw'], env);
  assert.match(rawHuman.out, /^\d+:\\x1b\[31mERRX\\x1b\[0m 온도 😀\n$/, '--raw: the original line, escaped');
  assert.ok(!human.out.includes('\x1b') && !rawHuman.out.includes('\x1b'), 'no raw escape reaches stdout');
  assert.match(human.err, rows.gaps.length ? /^search: \[0,\d+\) scanned \d+, 1 match, \d+ unverified \(partial_line \d+\), incomplete\n$/
    : /^search: \[0,\d+\) scanned \d+, 1 match, 0 unverified, complete\n$/);

  const counted = await cli(['search', ID, '--literal', 'rowx_', '-i', '--count'], env);
  assert.equal(counted.code, 0, counted.err);
  assert.equal(counted.out, '8\n');
  assert.equal((await cli(['search', ID, '--literal', 'NOT_IN_OUTPUT'], env)).code, 0, '0 matches is still exit 0');

  // limit -> next -> resume gives the same matches as one search.
  const whole = await json(['search', ID, '--regex', 'ROWX_[0-9]', '--context', '2'], env);
  const pages = [];
  let token = null;
  for (let round = 0; round < 10; round++) {
    const page = await json(['search', ID, '--regex', 'ROWX_[0-9]', '--context', '2', '--limit', '3',
      ...(token ? ['--resume', token] : [])], env);
    assertTiles(page);
    assert.equal(page.requested.end, whole.requested.end, 'the end stays fixed across pages');
    pages.push(...page.matches);
    token = page.next;
    if (!token) break;
    assert.equal(page.unscanned.reason, 'limit');
  }
  assert.equal(token, null);
  assert.deepEqual(pages, whole.matches);

  const first = await json(['search', ID, '--literal', 'ROWX_', '--limit', '2'], env);
  const usage = [
    [['search', ID]],
    [['search', ID, '--literal', 'a', '--regex', 'b']],
    [['search', ID, '--regex', 'a(?=b)'], /look-around/],
    [['search', ID, '--literal', 'a', '--context', '11']],
    [['search', ID, '--literal', 'a', '--limit', '0']],
    [['search', ID, '--literal', 'a', '--from', String(first.requested.end + 1000)], /past the end/],
    [['search', ID, '--literal', 'ROWX_', '--resume', 'garbage']],
    [['search', ID, '--literal', 'ROWX', '--resume', first.next], /different pattern/],
    [['search', ID, '--literal', 'ROWX_', '--context', '1', '--resume', first.next], /different pattern/],
    [['search', ID, '--literal', 'ROWX_', '--resume', first.next, '--from', '0'], /drop --from/],
  ];
  for (const [args, message] of usage) {
    const result = await cli(args, env);
    assert.equal(result.code, 2, args.join(' ') + ': ' + result.err);
    if (message) assert.match(result.err, message);
  }
  assert.equal((await cli(['search', ID, '--literal', 'ROWX_', '--resume', first.next, '--limit', '50'], env)).code, 0,
    'the page size may change between pages');
  const missing = await cli(['search', '99', '--literal', 'a'], env);
  assert.equal(missing.code, 1);
  assert.match(missing.err, /No pane 99/);
  const empty = await json(['search', ID, '--literal', 'x', '--from', String(first.requested.end)], env);
  assert.equal(empty.requested.from, first.requested.end);
});

test('search: trimmed retention is reported, and a token from another run is refused', { skip }, async context => {
  const { loom, env } = await server(context, { LOOM_RETAIN: '4096' });
  const pane = await loom.open({ kind: 'shell' });
  await loom.take(pane.id, 'agent');
  await loom.write(pane.id, "for i in $(seq 1 400); do printf 'LINE%s_%s\\n' X $i; done; printf '%s%s\\n' FIN ISH\r");
  await loom.waitFor(pane.id, 'FINISH');
  await settle(loom, pane.id);
  const ID = String(pane.id);

  const all = await json(['search', ID, '--literal', 'LINEX_', '--limit', '1000'], env);
  assertTiles(all);
  assert.equal(all.gaps[0].reason, 'trimmed');
  assert.equal(all.gaps[0].from, 0);
  assert.equal(all.gaps[1].reason, 'partial_line', 'the first retained line may have lost its start');
  assert.equal(all.gaps[1].from, all.gaps[0].to);
  assert.ok(all.count > 0 && all.count < 400, String(all.count));
  assert.equal(all.matches.at(-1).text, 'LINEX_400');
  assert.equal(all.complete, false);
  const trimmed = all.gaps[0].to;
  const none = await json(['search', ID, '--literal', 'NOT_PRINTED', '--from', '10'], env);
  assert.equal(none.count, 0);
  assert.deepEqual(none.gaps[0], { from: 10, to: trimmed, reason: 'trimmed' }, 'requested 10, unverifiable up to the retained start');
  assert.equal(none.complete, false, '0 matches with a gap is not a complete 0');
  const summary = await cli(['search', ID, '--literal', 'NOT_PRINTED', '--from', '10'], env);
  assert.match(summary.err, new RegExp('^search: \\[10,\\d+\\) scanned \\d+, 0 matches, \\d+ unverified \\(trimmed ' + (trimmed - 10)
    + ', partial_line \\d+\\), incomplete\\n$'));

  // Another server (a restart) hands out the same pane number with a new run.
  const first = await json(['search', ID, '--literal', 'LINEX_', '--limit', '1'], env);
  assert.ok(first.next);
  const other = await server(context);
  const reused = await other.loom.open({ kind: 'shell' });
  assert.equal(reused.id, pane.id);
  assert.notEqual(reused.run, pane.run);
  const refused = await cli(['search', ID, '--literal', 'LINEX_', '--resume', first.next], other.env);
  assert.equal(refused.code, 1, refused.err);
  assert.match(refused.err, /run changed/);
  // A closed pane is gone for good: its number is never handed out again by this server.
  await loom.release(pane.id);
  await loom.api('/panes/' + pane.id, { method: 'DELETE' });
  const closed = await cli(['search', ID, '--literal', 'LINEX_', '--resume', first.next], env);
  assert.equal(closed.code, 1);
  assert.match(closed.err, /No pane/);
});

// ---- review round 1 regressions against a scripted loopback API ----------------------------

// A loopback server that answers the pane list and output reads from `script`, so a run can
// change between two calls exactly where the review placed it.
async function scripted(context, script) {
  const requests = [];
  const fake = createServer((req, res) => {
    requests.push(req.url);
    const reply = script(new URL(req.url, 'http://loopback'), requests.length);
    if (reply === 'drop') return req.socket.destroy();
    if (reply?.truncate) { // headers and part of the body, then the connection breaks
      const whole = JSON.stringify(reply.truncate);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(whole) });
      return res.write(whole.slice(0, whole.length >> 1), () => req.socket.destroy());
    }
    const text = JSON.stringify(reply);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
    res.end(text);
  });
  await new Promise(resolve => fake.listen(0, '127.0.0.1', resolve));
  context.after(() => new Promise(resolve => { fake.closeAllConnections(); fake.close(resolve); }));
  const env = { LOOM_URL: 'http://127.0.0.1:' + fake.address().port, LOOM_AGENT_TOKEN: 'scripted-agent-token-000',
    LOOM_SESSION_FILE: scratch(context) };
  return { env, requests };
}

const list = run => ({ panes: [{ id: 1, kind: 'shell', run }] });
// Like GET /output: from the cursor, at most `page` units (the server reads 1 MiB).
function output(url, text, run, page = Infinity) {
  const given = url.searchParams.get('cursor');
  const cursor = given === 'end' ? text.length : Number(given);
  const data = text.slice(cursor, cursor + page);
  return { cursor: cursor + data.length, reset: false, data, run };
}

test('review 4: a run change before the range check is exit 1, not a usage error', async context => {
  // List: run A. End: run B, whose output is 2 units long.
  const swapped = await scripted(context, url => (url.pathname === '/api/panes' ? list('A-1') : output(url, 'xy', 'B-1')));
  const result = await cli(['search', '1', '--literal', 'HIT', '--from', '3', '--json'], swapped.env);
  assert.equal(result.code, 1, result.err);
  assert.match(result.err, /run changed/);
  assert.equal(result.out, '');

  // A page from another run in the middle of the search (A -> B -> A on the same address).
  const flapping = await scripted(context, (url, n) => (url.pathname === '/api/panes' ? list('A-1')
    : output(url, 'HIT\n', n === 3 ? 'B-1' : 'A-1')));
  const midway = await cli(['search', '1', '--literal', 'HIT', '--json'], flapping.env);
  assert.equal(midway.code, 1, midway.err);
  assert.match(midway.err, /run changed during the search/);
  assert.equal(midway.out, '');

  // Same run throughout: the search runs and the range check applies.
  const steady = await scripted(context, url => (url.pathname === '/api/panes' ? list('A-1') : output(url, 'HIT\n', 'A-1')));
  assert.equal((await cli(['search', '1', '--literal', 'HIT', '--from', '9'], steady.env)).code, 2);
  const found = await cli(['search', '1', '--literal', 'HIT', '--json'], steady.env);
  assert.equal(JSON.parse(found.out).count, 1);
});

test('review 2: a lost connection during the search is exit 1 with no result', async context => {
  const broken = await scripted(context, (url, n) => (url.pathname === '/api/panes' ? list('A-1')
    : n === 3 ? 'drop' : output(url, 'HIT\n', 'A-1')));
  const result = await cli(['search', '1', '--literal', 'HIT', '--json'], broken.env);
  assert.equal(result.code, 1, result.err);
  assert.match(result.err, /Cannot reach Loom/);
  assert.equal(result.out, '');
});

test('review 5: unknown search options are refused; option-like patterns are found', async context => {
  const text = 'HIT\nrun with --cursor here\n';
  const fake = await scripted(context, url => (url.pathname === '/api/panes' ? list('A-1') : output(url, text, 'A-1')));
  for (const args of [['--literal', 'HIT', '--contex', '--json'], ['--literal', 'HIT', '--count=1'], ['--literal', 'HIT', '-x'],
    ['--literal', 'HIT', '--literal', 'HIT'], ['--literal']]) {
    const result = await cli(['search', '1', ...args], fake.env);
    assert.equal(result.code, 2, args.join(' ') + ': ' + result.err);
    assert.equal(result.out, '');
  }
  assert.match((await cli(['search', '1', '--literal', 'HIT', '--contex', '--json'], fake.env)).err, /Unknown search option --contex/);
  for (const args of [['--literal', '--cursor'], ['--literal=--cursor']]) {
    const result = await cli(['search', '1', ...args, '--json'], fake.env);
    assert.equal(result.code, 0, args.join(' ') + ': ' + result.err);
    assert.deepEqual(JSON.parse(result.out).matches.map(match => match.text), ['run with --cursor here']);
  }
  // Other commands parse as before.
  const read = await cli(['read', '1', '--cursor'], fake.env);
  assert.equal(read.code, 2);
  assert.match(read.err, /--cursor needs a value/);
  assert.equal((await cli(['read', '1', '--contex'], fake.env)).code, 0, 'read still ignores unknown switches');
});

// ---- review round 2 regressions -----------------------------------------------------------

test('review 2-1: --json stdout stays within 4 MiB with its ranges and outer object; pages cover everything once', async context => {
  const data = ('x'.repeat(65537) + '\nx\n').repeat(128)
    + ('HIT' + 'x'.repeat(65533) + '\n').repeat(63)
    + 'HIT' + 'x'.repeat(60285) + '\ntail\n';
  const fake = await scripted(context, url => (url.pathname === '/api/panes' ? list('A-1') : output(url, data, 'A-1', 1 << 20)));
  const expected = [];
  for (let at = 0; at < data.length;) {
    const to = data.indexOf('\n', at) + 1;
    if (data.startsWith('HIT', at)) expected.push([at, to]);
    at = to;
  }
  assert.equal(expected.length, 64);
  const seen = [];
  let token = null;
  let at = 0;
  let pages = 0;
  for (; pages < 20; pages++) {
    const result = await cli(['search', '1', '--literal', 'HIT', '--json', ...(token ? ['--resume', token] : [])], fake.env);
    assert.equal(result.code, 0, result.err);
    const bytes = Buffer.byteLength(result.out);
    assert.ok(bytes <= 4194304, 'page ' + pages + ' wrote ' + bytes + ' bytes');
    const page = JSON.parse(result.out);
    assert.equal(page.requested.from, at, 'each page starts where the last one stopped');
    assert.equal(page.requested.end, data.length);
    assert.equal(page.stalled, false, 'an output stop always moves on');
    assertTiles(page);
    seen.push(...page.matches.map(match => [match.from, match.to]));
    if (!page.next) break;
    assert.equal(page.unscanned.reason, 'output');
    at = page.unscanned.from;
    token = page.next;
  }
  assert.ok(pages > 0 && pages < 20, 'needed ' + (pages + 1) + ' pages');
  assert.deepEqual(seen, expected, 'every match exactly once');
});

test('review 2 optional: a reply body that breaks off is a read failure, not a run change', async context => {
  const broken = await scripted(context, (url, n) => (url.pathname === '/api/panes' ? list('A-1')
    : n === 3 ? { truncate: output(url, 'HIT\n', 'A-1') } : output(url, 'HIT\n', 'A-1')));
  const result = await cli(['search', '1', '--literal', 'HIT', '--json'], broken.env);
  assert.equal(result.code, 1, result.err);
  assert.match(result.err, /Cannot read the reply from Loom/);
  assert.doesNotMatch(result.err, /run changed/);
  assert.equal(result.out, '');
});

test('review 2-2: the CLI judges --regex in a worker and exits when done', async context => {
  const fake = await scripted(context, url => (url.pathname === '/api/panes' ? list('A-1') : output(url, 'boot ok\npanic: x\n', 'A-1')));
  const result = await cli(['search', '1', '--regex', 'pan+ic|oops', '--json'], fake.env);
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(JSON.parse(result.out).matches.map(match => match.text), ['panic: x']);
});

test('review 3-1: with the default caps, --limit 1 --context 1 returns the first ax without waiting out the budget', async context => {
  const heavy = Array.from({ length: 4096 }, (_, i) => String.fromCharCode(0x4000 + i)).join('') + '倁'.repeat(4096) + '\n';
  const data = 'ax\n' + heavy.repeat(16) + 'ax\n';
  const pattern = '[' + Array(100).fill('\\p{Any}').join('&&') + ']{1,2700}x';
  const fake = await scripted(context, url => (url.pathname === '/api/panes' ? list('A-1') : output(url, data, 'A-1')));
  const started = Date.now();
  const result = await cli(['search', '1', '--regex', pattern, '--limit', '1', '--context', '1', '--json'], fake.env);
  assert.equal(result.code, 0, result.err);
  const page = JSON.parse(result.out);
  assert.deepEqual(page.matches.map(match => [match.from, match.text, match.after]), [[0, 'ax', []]]);
  assert.deepEqual(page.gaps, []);
  assert.deepEqual(page.unscanned, { from: 3, to: data.length, reason: 'limit' });
  // One slow line runs into the 1 s cap; the 15 s budget is never reached.
  assert.ok(Date.now() - started < 10_000, 'took ' + (Date.now() - started) + ' ms');
});
