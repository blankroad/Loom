// The agent socket: token-free agent connections through the session file, TCP for the user
// only, socket permissions and lifetime (POSIX), and the random named pipe (Windows).

import assert from 'node:assert/strict';
import { chmodSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

import { SOCKET_PATH_MAX } from '../src/agent-socket.mjs';
import { failureText, main, runningLine, socketLabel } from '../src/cli.mjs';
import { API_VERSION, agentAddress, socketPath } from '../src/config.mjs';
import { child, fakeAgentSocket, freePort, scratchDir, socketRequest, startLoom, until, windows } from './backend-support.mjs';

function sink() {
  let text = '';
  return { write: chunk => { text += chunk; return true; }, get text() { return text; } };
}

async function cli(args, env, options = {}) {
  const stdout = sink();
  const stderr = sink();
  let code;
  try { code = await main(args, { env, stdout, stderr, ...options }); } catch (error) {
    stderr.write('loom: ' + error.message + '\n');
    code = error.code ?? 1;
  }
  return { code, out: stdout.text, err: stderr.text };
}

const readJson = file => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };
const PIPE = /^\\\\\.\\pipe\\loom-[A-Za-z0-9_.-]+-[0-9a-f]{32}$/;
const skipPosix = windows ? 'Unix socket files and modes are POSIX only' : false;

// A server process on a scratch port for this session file. Resolves when it is up or has exited.
async function serverProcess(context, sessionFile, extra = {}) {
  const env = { ...process.env, LOOM_PORT: String(await freePort()), LOOM_DEFAULT_SHELL: '0', LOOM_SESSION_FILE: sessionFile,
    LOOM_CAPTURE_DIR: join(scratchDir(context, 'loom-captures-'), 'c'), ...extra };
  for (const name of ['LOOM_BROWSER_TOKEN', 'LOOM_AGENT_TOKEN', 'LOOM_URL', 'LOOM_AGENT']) if (!(name in extra)) delete env[name];
  const server = child(context, ['src/server.mjs'], env);
  let exit = null;
  server.ended.then(result => { exit = result; });
  await until(() => exit || server.output().includes('Agent session file'), 'server start or exit');
  return { ...server, exit: () => exit };
}

test('the agent address: session.sock next to the session file; a random named pipe on Windows', () => {
  assert.equal(socketPath({ LOOM_SESSION_FILE: '/x/y/session.json' }), resolve('/x/y/session.sock'));
  assert.equal(socketPath({ LOOM_SESSION_FILE: '/x/y/state' }), resolve('/x/y/state') + '.sock');
  assert.equal(socketPath({ LOOM_SESSION_FILE: join('relative', 'session.json') }), resolve('relative', 'session.sock'));
  const first = agentAddress({}, { platform: 'win32' });
  const second = agentAddress({}, { platform: 'win32' });
  assert.match(first, PIPE);
  assert.notEqual(first, second, 'a new name for every start');
  assert.equal(agentAddress({ LOOM_SESSION_FILE: '/x/s.json' }, { platform: 'linux' }), socketPath({ LOOM_SESSION_FILE: '/x/s.json' }));
});

test('an agent with only a name and LOOM_SESSION_FILE lists, opens, takes, runs, searches, releases and closes', async context => {
  const loom = await startLoom(context);
  const session = readJson(loom.sessionFile);
  assert.deepEqual(Object.keys(session).sort(), ['pid', 'socket', 'url'], 'no token in the session file');
  assert.equal(session.url, loom.url);
  if (windows) assert.match(session.socket, PIPE);
  else {
    assert.equal(session.socket, socketPath({ LOOM_SESSION_FILE: loom.sessionFile }));
    assert.ok(statSync(session.socket).isSocket());
    assert.equal(statSync(session.socket).mode & 0o777, 0o600, 'socket 0600');
    assert.equal(statSync(join(loom.sessionFile, '..')).mode & 0o777, 0o700, 'its directory 0700');
    assert.equal(statSync(loom.sessionFile).mode & 0o777, 0o600, 'session file 0600');
  }

  const env = { LOOM_SESSION_FILE: loom.sessionFile, LOOM_AGENT: 'tester' }; // nothing else: no token, no URL
  assert.equal((await cli(['whoami'], env)).out, 'tester\n');
  const opened = await cli(['open', 'shell', '--name', 'probe', '--group', 'socket'], env);
  assert.equal(opened.code, 0, opened.err);
  const id = opened.out.trim();
  assert.match((await cli(['list'], env)).out, new RegExp('^' + id + '\\tshell\\t', 'm'));
  assert.match((await cli(['take', id], env)).out, /input: agent/);
  const line = windows ? "Write-Output ('SOCK_' + 'RUN')" : "printf 'SOCK_%s\\n' RUN";
  const ran = await cli(['run', id, line, '--expect', 'SOCK_RUN', '--timeout', '15'], env);
  assert.equal(ran.code, 0, ran.err);
  const found = await cli(['search', id, '--literal', 'SOCK_RUN', '--json'], env);
  assert.equal(found.code, 0, found.err);
  assert.ok(JSON.parse(found.out).count >= 1);
  assert.match((await cli(['release', id], env)).out, /input: free/);
  assert.equal((await cli(['close', id], env)).code, 0);
  assert.ok(!(await cli(['list'], env)).out.split('\n').some(row => row.startsWith(id + '\t')));
});

test('TCP serves only the user token; old agent token shapes and the socket never act as the user', async context => {
  const loom = await startLoom(context);
  for (const bearer of ['', 'f'.repeat(64), 'alice/' + 'A'.repeat(43), 'agent-token-0123456789']) {
    await loom.api('/whoami', { bearer, status: 401 });
  }
  assert.deepEqual(await loom.api('/whoami'), { principal: 'human', agent: null, version: API_VERSION });
  const bearer = { Authorization: 'Bearer ' + loom.human };
  const viaSocket = await socketRequest(loom.socket, '/api/whoami', { headers: { ...bearer, 'X-Loom-Agent': 'tester' } });
  assert.deepEqual(JSON.parse(viaSocket.text), { principal: 'agent', agent: 'tester', version: API_VERSION });
  const nameless = await socketRequest(loom.socket, '/api/whoami', { headers: bearer });
  assert.deepEqual([nameless.status, JSON.parse(nameless.text).reason], [400, 'agent_name_required']);
});

test('removed variables are ignored with one warning each; a missing workspace points to loom up', async context => {
  const loom = await startLoom(context);
  const warned = await cli(['whoami'], loom.cliEnv('alice', { LOOM_URL: 'http://example.invalid', LOOM_AGENT_TOKEN: 'x'.repeat(32) }));
  assert.equal(warned.code, 0, warned.err);
  assert.equal(warned.out, 'alice\n');
  assert.match(warned.err, /^loom: LOOM_URL is no longer used.*\nloom: LOOM_AGENT_TOKEN is no longer used.*\n$/);

  const dir = scratchDir(context);
  const none = await cli(['list'], { LOOM_SESSION_FILE: join(dir, 'none.json'), LOOM_AGENT: 'alice' });
  assert.equal(none.code, 1);
  assert.match(none.err, /Loom is not running for .*none\.json .*loom up/);
  writeFileSync(join(dir, 'old.json'), JSON.stringify({ url: 'http://127.0.0.1:1', agentToken: 'old-token-0123456789', pid: 1 }));
  assert.match((await cli(['list'], { LOOM_SESSION_FILE: join(dir, 'old.json'), LOOM_AGENT: 'alice' })).err, /names no agent socket/);
  const gone = windows ? '\\\\.\\pipe\\loom-test-' + 'd'.repeat(32) : join(dir, 'gone.sock');
  writeFileSync(join(dir, 'gone.json'), JSON.stringify({ url: 'http://127.0.0.1:1', socket: gone, pid: 1 }));
  const unreachable = await cli(['list'], { LOOM_SESSION_FILE: join(dir, 'gone.json'), LOOM_AGENT: 'alice' });
  assert.equal(unreachable.code, 1);
  // POSIX names the socket path; a Windows pipe name stays secret (see the next test).
  assert.ok(unreachable.err.includes('Cannot reach Loom at ' + (windows ? 'the agent pipe in ' + join(dir, 'gone.json') : gone)),
    unreachable.err);
  assert.match(unreachable.err, /loom up/);
});

test('a Windows pipe name never appears in CLI messages; the session file is named instead', async context => {
  const dir = scratchDir(context);
  const secret = 'c0ffee'.repeat(5) + '42';
  const pipe = '\\\\.\\pipe\\loom-test-' + secret;
  const file = join(dir, 'pipe.json');
  // LOOM_APP that does not exist: should up ever get past the live pid, it starts nothing.
  const env = { LOOM_SESSION_FILE: file, LOOM_AGENT: 'alice', LOOM_PORT: String(await freePort()), LOOM_APP: join(dir, 'no-app') };
  // The parent (the test runner) is alive and is not this process: up reports it, starts nothing.
  writeFileSync(file, JSON.stringify({ url: 'http://127.0.0.1:1', socket: pipe, pid: process.ppid }));
  for (const args of [['list'], ['whoami'], ['up', '--timeout', '1']]) {
    const result = await cli(args, env);
    assert.equal(result.code, 1, args + ': ' + result.err);
    assert.ok(!(result.out + result.err).includes(secret), args + ' printed the pipe name: ' + result.err);
    assert.ok(result.err.includes(file), args + ' names the session file: ' + result.err);
  }
  const label = socketLabel(pipe, file);
  assert.ok(!label.includes(secret) && label.includes(file), label);
  assert.equal(socketLabel('/run/u/session.sock', file), '/run/u/session.sock', 'POSIX shows the socket path');
  // Error text that carries the address, and the up line for a session without a URL.
  assert.ok(!failureText(new Error('connect to ' + pipe + ' failed'), pipe, file).includes(secret));
  assert.equal(failureText(Object.assign(new Error('x ' + pipe), { code: 'ENOENT' }), pipe, file), 'ENOENT');
  const line = runningLine('running', { session: { pid: 7 }, socket: pipe, file });
  assert.ok(!line.includes(secret) && line.includes('(pid 7)'), line);
});

test('a socket that accepts and never answers ends the CLI with exit 1; long polls keep their wait', async context => {
  const silent = await fakeAgentSocket(context, () => {}, { greet: false }); // never answers
  for (const args of [['whoami'], ['list'], ['read', '1']]) {
    const started = Date.now();
    const result = await cli(args, { LOOM_SESSION_FILE: silent.sessionFile, LOOM_AGENT: 'alice' }, { requestMs: 200 });
    assert.equal(result.code, 1, args + ': ' + result.err);
    assert.match(result.err, /did not answer in time; run loom up/, args.join(' '));
    assert.ok(Date.now() - started < 5000, args + ' ended late');
  }
  // A read with --wait 600 is given its wait on top of the bound: a reply after 400 ms arrives.
  const waits = [];
  const slow = await fakeAgentSocket(context, (req, res) => {
    waits.push(new URL(req.url, 'http://x').searchParams.get('wait'));
    setTimeout(() => res.end(JSON.stringify({ data: 'late reply\n', cursor: 11, run: 'r', done: false })), 400);
  });
  const read = await cli(['read', '1', '--wait', '600'], { LOOM_SESSION_FILE: slow.sessionFile, LOOM_AGENT: 'alice' }, { requestMs: 200 });
  assert.equal(read.code, 0, read.err);
  assert.equal(read.out, 'late reply\n');
  assert.deepEqual(waits, ['600']);

  // A --wait beyond what the server honours (it caps at 30 s) still goes to the server as given,
  // and the client deadline stays within the timer range.
  const huge = await cli(['read', '1', '--wait', '4294967296'], { LOOM_SESSION_FILE: slow.sessionFile, LOOM_AGENT: 'alice' }, { requestMs: 200 });
  assert.equal(huge.code, 0, huge.err);
  assert.equal(huge.out, 'late reply\n');
  assert.deepEqual(waits, ['600', '4294967296']);
});

test('a dead socket is replaced; a live one stops a second server; a clean stop removes both files', { skip: skipPosix }, async context => {
  const dir = scratchDir(context, 'loom-life-');
  const sessionFile = join(dir, 'session.json');
  const socket = socketPath({ LOOM_SESSION_FILE: sessionFile });
  // A socket file nobody listens on, as a crashed server leaves it.
  const dead = createServer();
  await new Promise(resolve => dead.listen(join(dir, 'bound.sock'), resolve));
  linkSync(join(dir, 'bound.sock'), socket);
  await new Promise(resolve => dead.close(resolve));
  assert.ok(statSync(socket).isSocket());

  const first = await serverProcess(context, sessionFile);
  assert.equal(first.exit(), null, first.output());
  const session = readJson(sessionFile);
  assert.equal(session.socket, socket);
  assert.equal(statSync(socket).mode & 0o777, 0o600);
  const env = { LOOM_SESSION_FILE: sessionFile, LOOM_AGENT: 'tester' };
  assert.equal((await cli(['whoami'], env)).out, 'tester\n');

  const second = await serverProcess(context, sessionFile);
  await until(() => second.exit(), 'second server exit');
  assert.equal(second.exit().code, 1);
  assert.match(second.output(), /Another Loom is using the agent socket .*session\.sock/);
  assert.deepEqual(readJson(sessionFile), session, 'the session file still names the first server');
  assert.equal((await cli(['whoami'], env)).code, 0, 'the first server still answers');

  first.proc.kill('SIGTERM');
  await first.ended;
  assert.equal(existsSync(socket), false, 'socket removed');
  assert.equal(existsSync(sessionFile), false, 'session file removed');
  assert.deepEqual(readdirSync(dir), [], 'no temporary socket left behind');
});

test('the socket directory is made private, and a server removes only its own socket', { skip: skipPosix }, async context => {
  const dir = join(scratchDir(context, 'loom-own-'), 'state');
  mkdirSync(dir, { mode: 0o755 });
  chmodSync(dir, 0o755);
  const sessionFile = join(dir, 'session.json');
  const server = await serverProcess(context, sessionFile);
  assert.equal(server.exit(), null, server.output());
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  const socket = readJson(sessionFile).socket;
  // Someone replaced the socket path meanwhile: stopping must not remove what is there now.
  rmSync(socket);
  writeFileSync(socket, 'not ours');
  server.proc.kill('SIGTERM');
  await server.ended;
  assert.equal(readFileSync(socket, 'utf8'), 'not ours');

  // A path that is not a socket is never removed to start.
  const blocked = await serverProcess(context, sessionFile);
  await until(() => blocked.exit(), 'refused start');
  assert.equal(blocked.exit().code, 1);
  assert.match(blocked.output(), /exists and is not a socket/);
  assert.equal(readFileSync(socket, 'utf8'), 'not ours');
});

test('a socket path the kernel cannot bind is refused with the reason', { skip: skipPosix }, async context => {
  const dir = scratchDir(context, 'loom-long-');
  const sessionFile = join(dir, 'x'.repeat(Math.max(1, SOCKET_PATH_MAX - dir.length)), 'session.json');
  assert.ok(Buffer.byteLength(socketPath({ LOOM_SESSION_FILE: sessionFile })) > 104);
  const server = await serverProcess(context, sessionFile);
  await until(() => server.exit(), 'refused start');
  assert.equal(server.exit().code, 1);
  assert.match(server.output(), /agent socket path .* is \d+ bytes; Unix sockets allow at most 103\. Set LOOM_SESSION_FILE to a shorter path/);
  assert.equal(existsSync(sessionFile), false);
});

test('Windows: the session file names a random pipe and named agents work through it', { skip: !windows && 'named pipes are Windows only' }, async context => {
  const one = await startLoom(context);
  const two = await startLoom(context);
  assert.match(one.socket, PIPE);
  assert.match(two.socket, PIPE);
  assert.notEqual(one.socket, two.socket);
  const alice = one.cliEnv('alice');
  const bob = one.cliEnv('bob');
  assert.equal((await cli(['whoami'], alice)).out, 'alice\n');
  const id = (await cli(['open', 'shell', '--name', 'pipe', '--group', 'windows'], alice)).out.trim();
  assert.match((await cli(['take', id], alice)).out, /input: agent alice/);
  assert.equal((await cli(['send', id, 'x'], bob)).code, 3);
  assert.equal((await cli(['close', id], bob)).code, 1, 'bob did not open it');
  assert.equal((await cli(['watch', id], bob)).out, id + '\n');
  assert.equal((await cli(['watch'], alice)).out, '\n');
  assert.equal((await cli(['whoami'], one.cliEnv('human'))).code, 2);
  assert.equal((await cli(['close', id], alice)).code, 0);
});
