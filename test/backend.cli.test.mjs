// Agent CLI: the session socket as the only connection, lease-bound input, send vs run, plain output.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { main, stripAnsi } from '../src/cli.mjs';
import { API_VERSION } from '../src/config.mjs';
import { fakeAgentSocket, startLoom, until, windows } from './backend-support.mjs';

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

test('the CLI sends no token, only the declared name, and only to the session socket', async context => {
  const decoyRequests = [];
  const decoy = createServer((req, res) => { decoyRequests.push(req.url); res.end('{}'); });
  await new Promise(resolve => decoy.listen(0, '127.0.0.1', resolve));
  context.after(() => decoy.close());
  const seen = [];
  const fake = await fakeAgentSocket(context, (req, res) => {
    seen.push({ url: req.url, authorization: req.headers.authorization, agent: req.headers['x-loom-agent'] });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ panes: [] }));
  });
  const removed = { LOOM_URL: 'http://127.0.0.1:' + decoy.address().port, LOOM_AGENT_TOKEN: 'explicit-agent-token-00' };
  for (const extra of [removed, {}]) {
    const named = await cli(['list', '--json'], { LOOM_SESSION_FILE: fake.sessionFile, LOOM_AGENT: 'alice', ...extra });
    assert.equal(named.code, 0, named.err);
  }
  const request = { url: '/api/panes', authorization: undefined, agent: 'alice' };
  assert.deepEqual(seen, [request, request]);
  assert.deepEqual(decoyRequests, [], 'the removed LOOM_URL is never contacted');
});

test('a missing or refused LOOM_AGENT is exit 2 with the fix and no request; help and files need no name', async context => {
  const requests = [];
  const fake = await fakeAgentSocket(context, (req, res) => { requests.push(req.url); res.end('{}'); }, { greet: false });
  const commands = [['list'], ['whoami'], ['open', 'shell', '--name', 'build', '--group', 'fw'], ['read', '1'], ['search', '1', '--literal', 'x'],
    ['send', '1', 'x'], ['take', '1', '--force'], ['tidy', '--group', 'fw'], ['eth', 'list', '3'],
    ['tab', 'list'], ['tab', 'new', 'x'], ['tab', 'rm', 't1'], ['move', '1', '--tab', 't1']];
  for (const args of commands) {
    for (const extra of [{}, { LOOM_AGENT: '' }]) {
      const result = await cli(args, { LOOM_SESSION_FILE: fake.sessionFile, ...extra });
      assert.deepEqual([result.code, result.out], [2, ''], args.join(' ') + ': ' + result.err);
      assert.equal(result.err, "loom: Set LOOM_AGENT to your name: LOOM_AGENT=me loom list (PowerShell: $env:LOOM_AGENT='me'; cmd: set LOOM_AGENT=me)\n");
    }
    for (const name of ['human', 'agent', 'Bad!', 'two\nlines']) {
      const bad = await cli(args, { LOOM_SESSION_FILE: fake.sessionFile, LOOM_AGENT: name });
      assert.deepEqual([bad.code, bad.out], [2, ''], args.join(' '));
      assert.ok(bad.err.startsWith('loom: LOOM_AGENT=' + JSON.stringify(name) + ' is refused. Agent names are '), bad.err);
      assert.match(bad.err, /starting with a letter; "agent" and "human" are reserved\. /);
      assert.ok(bad.err.endsWith("LOOM_AGENT=me loom list (PowerShell: $env:LOOM_AGENT='me'; cmd: set LOOM_AGENT=me)\n"), bad.err);
      assert.equal(bad.err.split('\n').length, 2, 'one line');
    }
  }
  // The name is asked for before the session file is looked at.
  assert.equal((await cli(['list'], { LOOM_SESSION_FILE: fake.sessionFile + '.none' })).code, 2);
  assert.equal((await cli(['--help'], { LOOM_SESSION_FILE: fake.sessionFile })).code, 0);
  const file = await cli(['eth', 'list', 'test/fixtures/eth/r1-sol.pcapng'], { LOOM_SESSION_FILE: fake.sessionFile });
  assert.equal(file.code, 0, file.err);
  assert.deepEqual(requests, [], 'nothing reached the server');
});

test('each command asks for the server version once; another one gets no further request', async context => {
  const requests = [];
  let reply;
  const fake = await fakeAgentSocket(context, (req, res) => {
    requests.push(req.method + ' ' + req.url);
    if (req.url === '/api/whoami') { res.writeHead(reply.status ?? 200, { 'Content-Type': 'application/json' }); return res.end(reply.text); }
    return res.end(JSON.stringify({ panes: [] }));
  }, { greet: false });
  const env = { LOOM_SESSION_FILE: fake.sessionFile, LOOM_AGENT: 'alice' };
  const answer = version => JSON.stringify({ principal: 'agent', agent: 'alice', ...(version === undefined ? {} : { version }) });
  const odd = fields => ({ text: JSON.stringify({ version: API_VERSION, ...fields }) });
  for (reply of [{ text: answer() }, { text: answer(API_VERSION + 1) }, { text: answer(String(API_VERSION)) }, { text: 'not json' }, { text: 'null' },
    // The right version in a reply that is not the one to this agent.
    odd({}), odd({ principal: 'agent' }), odd({ agent: 'alice' }), odd({ principal: 'agent', agent: 7 }), odd({ principal: 'agent', agent: 'bob' }),
    odd({ principal: 'human', agent: null }), { status: 404, text: '{"error":"Not found"}' }, { status: 405, text: '{"error":"Use POST"}' }]) {
    for (const args of [['whoami'], ['list', '--mine'], ['open', 'shell', '--name', 'build', '--group', 'fw'], ['rename', '7', 'x'], ['show', '7'],
      ['tidy', '--group', 'fw', '--apply', '7:r-7'], ['take', '7'], ['take', '7', '--force'], ['share', '7'], ['search', '7', '--literal', 'x'],
      ['tab', 'list'], ['tab', 'new', 'x'], ['tab', 'rm', 't1'], ['tab', 'rename', 't1', 'x'], ['tab', 'move', 't1', '--end'], ['tab', 'move', 't1', '--before', 't2'],
      ['move', '7', '--tab', 't1'], ['move', '7', '--new-tab', 'x']]) {
      requests.length = 0;
      const result = await cli(args, env);
      assert.deepEqual([result.code, result.out], [1, ''], reply.text + ' ' + args.join(' '));
      assert.match(result.err, /update Loom and restart it.*Nothing was changed/, args.join(' '));
      assert.deepEqual(requests, ['GET /api/whoami'], args.join(' '));
    }
  }
  reply = { text: answer(API_VERSION) };
  for (const args of [['list'], ['list', '--mine']]) {
    requests.length = 0;
    assert.equal((await cli(args, env)).code, 0);
    assert.deepEqual(requests, ['GET /api/whoami', 'GET /api/panes'], args.join(' '));
  }
  requests.length = 0;
  assert.equal((await cli(['whoami'], env)).out, 'alice\n');
  assert.deepEqual(requests, ['GET /api/whoami']);
});

test('an unknown option is exit 2 before any request, in the words of its command', async context => {
  const requests = [];
  const fake = await fakeAgentSocket(context, (req, res) => { requests.push(req.url); res.end('{}'); }, { greet: false });
  for (const [args, message] of [
    [['search', '3', '--nope'], 'Unknown search option --nope'],
    [['search', '3', '--nope=1'], 'Unknown search option --nope'],
    [['search', '3', '-x'], 'Unknown search option -x'],
    [['list', '--nope'], 'Unknown option --nope for list'],
    [['list', '-x'], 'Unknown option -x'],
    [['take', '3', '-f'], 'Unknown option -f'],
    [['tidy', '--apply', '-x'], 'Unknown option -x'],
  ]) {
    const result = await cli(args, { LOOM_SESSION_FILE: fake.sessionFile, LOOM_AGENT: 'alice' });
    assert.deepEqual([result.code, result.out, result.err], [2, '', 'loom: ' + message + '; run loom --help\n'], args.join(' '));
  }
  assert.deepEqual(requests, []);
});

test('the CLI never follows a redirect', async context => {
  const requests = [];
  const fake = await fakeAgentSocket(context, (req, res) => {
    requests.push(req.url);
    res.writeHead(307, { Location: 'http://127.0.0.1:1/api/panes' });
    res.end();
  });
  const result = await cli(['list'], { LOOM_SESSION_FILE: fake.sessionFile, LOOM_AGENT: 'alice' });
  assert.equal(result.code, 1);
  assert.deepEqual(requests, ['/api/panes']);
});

test('agent flow: open, take, send without Enter, run once, read plain, release, close', async context => {
  const loom = await startLoom(context);
  const env = loom.cliEnv('alice');
  const human = await loom.open({ kind: 'shell' });
  const opened = await cli(['open', 'shell', '--name', 'flow', '--group', 'cli'], env);
  assert.equal(opened.code, 0, opened.err);
  const id = Number(opened.out.trim());
  assert.ok(id > human.id);

  assert.equal((await cli(['send', String(id), 'echo', 'x'], env)).code, 3, 'send needs a take first');
  assert.match((await cli(['take', String(id)], env)).out, /input: agent alice\n/);
  assert.equal((await cli(['watch', String(id), String(human.id)], env)).out.trim(), human.id + ' ' + id);

  const sent = await cli(['send', String(id), windows ? "Write-Output ('SEND_' + 'DONE')" : "printf 'SEND_%s\\n' DONE"], env);
  assert.equal(sent.code, 0, sent.err);
  await pause(400);
  assert.ok(!(await loom.output(id)).includes('SEND_DONE'), 'send adds no Enter');
  assert.equal((await cli(['send', String(id), '--key', 'enter'], env)).code, 0);
  await loom.waitFor(id, 'SEND_DONE');

  const command = windows ? "Write-Output ('RUN_' + 'DONE')" : "printf '\\033[31mRUN_%s\\033[0m\\n' DONE";
  const ran = await cli(['run', String(id), command, '--expect', 'RUN_DONE', '--timeout', '15'], env);
  assert.equal(ran.code, 0, ran.err);
  assert.match(ran.out, /RUN_DONE/);
  assert.ok(!ran.out.includes('\x1b'), 'plain output by default');
  assert.match(ran.err, /cursor: \d+/);
  const runs = (await loom.output(id)).split('RUN_DONE').length - 1;
  assert.equal(runs, 1, 'run submitted exactly once');
  assert.equal((await cli(['run', String(id), 'a\nb'], env)).code, 2);

  // Text and a key in one send: the text is not dropped, and it goes first.
  const keyed = await cli(['send', String(id), windows ? "Write-Output ('KEYED_' + 'DONE')" : "printf 'KEYED_%s\\n' DONE", '--key', 'enter'], env);
  assert.equal(keyed.code, 0, keyed.err);
  await loom.waitFor(id, 'KEYED_DONE');

  // A marker that the line itself contains would match its own echo: refused, and nothing is typed.
  const echoed = await cli(['run', String(id), 'rc=$?; printf "ECHO_rc%s" $rc', '--expect', 'ECHO_rc'], env);
  assert.equal(echoed.code, 2);
  assert.match(echoed.err, /Nothing was submitted: the command itself contains "ECHO_rc"/);
  await pause(300);
  // Not a cursor comparison: the prompt after the last command may still be on its way (PowerShell).
  assert.ok(!(await loom.output(id)).includes('ECHO_rc'), 'a refused run types nothing');

  const raw = await cli(['read', String(id), '--raw'], env);
  assert.ok(raw.out.includes('\x1b'), '--raw keeps control sequences');
  const head = await cli(['read', String(id), '--cursor', 'end'], env);
  assert.equal(head.out, '');

  assert.equal((await cli(['take', String(human.id)], env)).code, 0);
  await loom.take(human.id, 'human');
  assert.equal((await cli(['send', String(human.id), 'x'], env)).code, 3, 'the user owns input');
  assert.equal((await cli(['take', String(human.id)], env)).code, 3);
  assert.equal((await cli(['close', String(human.id)], env)).code, 1, 'only agent-opened panes');

  assert.match((await cli(['release', String(id)], env)).out, /input: free/);
  assert.equal((await cli(['close', String(id)], env)).code, 0);
  const listed = await cli(['list'], env);
  assert.ok(!listed.out.split('\n').some(line => line.startsWith(id + '\t')));
  assert.equal((await cli(['frobnicate'], env)).code, 2);
  assert.equal((await cli(['--help'], env)).code, 0);
});

test('run --expect times out with status 4', async context => {
  const loom = await startLoom(context);
  const env = loom.cliEnv('alice');
  const id = Number((await cli(['open', 'shell', '--name', 'quiet', '--group', 'cli'], env)).out);
  await cli(['take', String(id)], env);
  await until(async () => (await loom.output(id)).length > 0, 'prompt');
  const result = await cli(['run', String(id), windows ? 'Write-Output quiet' : 'true', '--expect', 'NEVER_PRINTED_MARKER', '--timeout', '1'], env);
  assert.equal(result.code, 4);
});

test('stripAnsi removes escapes, OSC clipboard writes and stray controls', () => {
  assert.equal(stripAnsi('\x1b[1;31mred\x1b[0m\r\n\x1b]52;c;ZXZpbA==\x07ok\x1b]0;title\x1b\\\x07\x08!'), 'red\nok!');
});

test('a reader that closes early ends the CLI quietly', async () => {
  // `loom … | head`: the pipe is closed before the CLI writes; no EPIPE stack, exit 0.
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/cli.mjs', import.meta.url)), 'eth', 'list',
    fileURLToPath(new URL('./fixtures/eth/r1-sol.pcapng', import.meta.url))], {
    env: { ...process.env, LOOM_SESSION_FILE: '/nonexistent/loom-session.json' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.destroy();
  let err = '';
  child.stderr.on('data', chunk => { err += chunk; });
  const code = await new Promise(resolve => child.on('close', resolve));
  assert.deepEqual([code, err], [0, '']);
});
