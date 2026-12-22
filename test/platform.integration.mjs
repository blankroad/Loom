import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { get, request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { test } from 'node:test';

async function until(check, what) {
  for (let attempt = 0; attempt < 120; attempt++) {
    const result = await check();
    if (result) return result;
    await pause(50);
  }
  throw new Error('Timed out waiting for ' + what);
}

async function portNumber() {
  const tcp = createServer();
  await new Promise(resolve => tcp.listen(0, '127.0.0.1', resolve));
  const { port } = tcp.address();
  await new Promise(resolve => tcp.close(resolve));
  return port;
}

function processOutput(context, executable, args, env = process.env) {
  const child = spawn(executable, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', data => { output += data.toString(); });
  child.stderr.on('data', data => { output += data.toString(); });
  const ended = new Promise(resolve => {
    child.once('close', resolve);
    child.once('error', error => { output += error.message; resolve(); });
  });
  context.after(async () => {
    child.kill();
    if (await Promise.race([ended.then(() => true), pause(750, false, { ref: false })])) return;
    child.kill('SIGKILL');
    if (await Promise.race([ended.then(() => true), pause(750, false, { ref: false })])) return;
    child.stdout.destroy();
    child.stderr.destroy();
    child.unref();
  });
  return { child, output: () => output };
}

// One request over the agent socket (a Unix socket, or a named pipe on Windows).
function socketCall(socketPath, path, { method, headers, body }) {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path, method, headers: { Host: 'loom.local', ...headers } }, response => {
      let text = '';
      response.on('data', chunk => { text += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, json: () => JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function loom(context, extraEnv = {}) {
  const port = await portNumber();
  const tokens = { human: randomBytes(32).toString('hex') };
  const state = mkdtempSync(join(tmpdir(), 'loom-platform-'));
  context.after(() => rmSync(state, { recursive: true, force: true }));
  const sessionFile = join(state, 'session.json');
  const { output } = processOutput(context, process.execPath, ['src/server.mjs'], {
    ...process.env, ...extraEnv, LOOM_PORT: String(port), LOOM_BROWSER_TOKEN: tokens.human, LOOM_SESSION_FILE: sessionFile,
    LOOM_CAPTURE_DIR: join(state, 'captures'),
  });
  const url = 'http://127.0.0.1:' + port;

  // The user goes through TCP with the browser token; the agent through the session's socket.
  // Any role other than 'human' is the name of an agent.
  async function api(path, { role = 'human', method = 'GET', body, status = 200 } = {}) {
    const headers = { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(role === 'human' ? {} : { 'X-Loom-Agent': role }) };
    let reply;
    if (role === 'human') {
      reply = await fetch(url + '/api' + path, { method, headers: { ...headers, Authorization: 'Bearer ' + tokens.human },
        body: body && JSON.stringify(body) });
    } else {
      const socket = JSON.parse(readFileSync(sessionFile, 'utf8')).socket;
      reply = await socketCall(socket, '/api' + path, { method, headers, body: body && JSON.stringify(body) });
    }
    assert.equal(reply.status, status, method + ' ' + path);
    return reply.json();
  }

  try {
    await until(async () => {
      try { return await api('/panes') && await api('/panes', { role: 'tester' }); } catch { return false; }
    }, 'Loom API');
  } catch (error) {
    // The server emits credentials at boot. Report only that it produced diagnostics.
    throw new Error(error.message + (output() ? ' (server produced diagnostics)' : ' (server emitted no output)'));
  }
  const page = await fetch(url + '/');
  assert.equal(page.status, 200, 'Loom serves the application from this checkout');
  await page.body?.cancel();
  const authenticated = { Authorization: 'Bearer ' + tokens.human };
  for (const headers of [{}, { ...authenticated, Origin: 'https://example.invalid' }]) {
    const response = await fetch(url + '/api/panes', { headers });
    assert.ok(!response.ok, 'Loom must reject unauthenticated and nonlocal requests');
    await response.body?.cancel();
  }
  const foreignHost = await new Promise((resolve, reject) => {
    get(url + '/api/panes', { headers: { ...authenticated, Host: 'example.invalid' } }, response => {
      response.resume();
      resolve(response.statusCode);
    }).on('error', reject);
  });
  assert.ok(foreignHost >= 400, 'Loom must reject a foreign Host with a valid token');
  api.sessionFile = sessionFile; // where the CLI finds this server
  return api;
}

async function open(api, body) {
  const { pane } = await api('/panes', { method: 'POST', status: 201, body });
  return pane.id;
}

const take = (api, id, role = 'tester') => api('/panes/' + id + '/control',
  { method: 'POST', role, body: { action: 'take' } });
const paneState = async (api, id) => (await api('/panes')).panes.find(pane => pane.id === id);
async function release(api, id, role, ready = false) {
  const { generation, inputRevision } = await paneState(api, id);
  return api('/panes/' + id + '/control', { method: 'POST', role,
    body: { action: 'release', generation, ...(ready ? { ready, inputRevision } : {}) } });
}
// The user of a shared pane writes under its shareEpoch and names the run.
async function write(api, id, data, role = 'tester') {
  const { generation, shared, shareEpoch, run } = await paneState(api, id);
  return api('/panes/' + id + '/input', { method: 'POST', role,
    body: role === 'human' && shared ? { data, generation: shareEpoch, run } : { data, generation } });
}
const control = async (api, id, role, body, status = 200) => api('/panes/' + id + '/control',
  { method: 'POST', role, status, body: { run: (await paneState(api, id)).run, ...body } });
const outputOf = async (api, id) => (await api('/panes/' + id + '/output?cursor=0')).data;

test('native PTY, multiple observers, and independent human input', async context => {
  const api = await loom(context);
  const first = await open(api, { kind: 'shell' });
  const second = await open(api, { kind: 'shell' });
  await api('/watch', { method: 'PUT', role: 'tester', body: { ids: [first, second] } });
  assert.deepEqual((await api('/panes')).panes.filter(pane => pane.watched).map(pane => pane.id), [first, second]);
  const originalLease = (await take(api, first)).pane.generation;
  const command = process.platform === 'win32'
    ? "Write-Output ('LOOM_' + 'PTY_OK')\r"
    : "printf 'LOOM_%s\\n' PTY_OK\r";
  await write(api, first, command);
  await until(async () => (await outputOf(api, first)).includes('LOOM_PTY_OK'), 'native shell output');
  await take(api, first, 'human');
  const denied = await api('/panes/' + first + '/input',
    { method: 'POST', role: 'tester', body: { data: 'ignored', generation: originalLease }, status: 409 });
  assert.ok(denied.error);
  await write(api, first, command.replace('PTY_OK', 'HUMAN_OK'), 'human');
  await until(async () => (await outputOf(api, first)).includes('LOOM_HUMAN_OK'), 'human PTY output');
  assert.ok(!(await outputOf(api, second)).includes('LOOM_HUMAN_OK'));
  const beforeDraft = await paneState(api, first);
  await write(api, first, 'UNFINISHED_TEXT', 'human');
  await api('/panes/' + first + '/control', { method: 'POST', role: 'human', status: 409,
    body: { action: 'release', ready: true, generation: beforeDraft.generation, inputRevision: beforeDraft.inputRevision } });
  assert.equal((await paneState(api, first)).owner, 'human');
  assert.equal((await paneState(api, first)).dirty, true);
  await release(api, first, 'human');
  await api('/panes/' + first + '/control', { method: 'POST', role: 'tester', body: { action: 'take' }, status: 409 });
  await take(api, first, 'human');
  await write(api, first, '\x03', 'human');
  await release(api, first, 'human', true);
  const freshLease = (await take(api, first)).pane.generation;
  assert.ok(freshLease > originalLease);
  await api('/panes/' + first + '/input', { method: 'POST', role: 'tester', body: { data: 'stale', generation: originalLease }, status: 409 });
});

test('native PTY: the user and an agent share input, and a forced take clears the unfinished line', async context => {
  const api = await loom(context);
  const id = await open(api, { kind: 'shell' });
  const print = (a, b) => process.platform === 'win32' ? "Write-Output ('" + a + "' + '" + b + "')" : "printf '%s%s\\n' " + a + ' ' + b;
  const printed = text => until(async () => (await outputOf(api, id)).includes(text), text);
  // Retry while the shell starts: input accepted before ConPTY is ready counts as draining.
  const settled = fn => until(async () => { try { return await fn(); } catch { return false; } }, 'an undrained pane');

  await control(api, id, 'alice', { action: 'share', on: true });
  await write(api, id, print('SHARED_', 'USER') + '\r', 'human');
  await printed('SHARED_USER');
  await settled(() => take(api, id, 'alice'));
  await write(api, id, print('SHARED_', 'AGENT') + '\r', 'alice');
  await printed('SHARED_AGENT');
  await write(api, id, print('SHARED_', 'AGAIN') + '\r', 'human');
  await printed('SHARED_AGAIN');
  await settled(() => release(api, id, 'alice'));
  await control(api, id, 'alice', { action: 'share', on: false });

  await settled(() => take(api, id, 'human'));
  await write(api, id, print('OLD_', 'LINE') + '; ', 'human');
  await control(api, id, 'alice', { action: 'take' }, 409);
  const { pane, event } = await control(api, id, 'alice', { action: 'force' });
  assert.deepEqual([pane.ownerAgent, pane.dirty, event.type, event.cleared], ['alice', false, 'force', true]);
  await write(api, id, print('FORCED_', 'AGENT') + '\r', 'alice');
  await printed('FORCED_AGENT');
  assert.ok(!(await outputOf(api, id)).includes('OLD_LINE'), 'the unfinished line never ran');
});

const linuxFixtures = process.env.LOOM_LINUX_FIXTURES === '1' && process.platform === 'linux';
const serialFixture = linuxFixtures || (process.env.LOOM_UART_FIXTURE === '1' && process.platform !== 'win32');

test('UART reads and writes through a real external PTY device', { skip: !serialFixture }, async context => {
  const directory = mkdtempSync(join(tmpdir(), 'loom-uart-'));
  const deviceFile = join(directory, 'tty');
  const transcript = join(directory, 'rx.log');
  // Reuse the previous Loom desktop smoke fixture. The fixture runs outside the
  // server and records the bytes it receives from the serial transport.
  processOutput(context, 'python3', ['-I', 'test/fixtures/uart_fixture.py', '--state', directory, '--banner-every', '.35']);
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  await until(() => existsSync(deviceFile) && existsSync(transcript), 'serial fixture');
  const device = readFileSync(deviceFile, 'utf8').trim();
  const api = await loom(context);
  const id = await open(api, { kind: 'uart', target: device, baudRate: 115200 });
  await until(async () => (await api('/panes')).panes.some(pane => pane.id === id && pane.status === 'running'), 'serial backend');
  await take(api, id);
  const marker = 'BOARD_TX_' + randomBytes(5).toString('hex');
  await write(api, id, marker + '\r');
  await until(() => readFileSync(transcript, 'utf8').includes(marker + '\r'), 'UART transmit');
  await until(async () => (await outputOf(api, id)).includes('ack:' + marker), 'UART receive');
});

test('loom read --bytes returns the exact bytes of a real external PTY device', { skip: !serialFixture, timeout: 60_000 }, async context => {
  const directory = mkdtempSync(join(tmpdir(), 'loom-uart-'));
  processOutput(context, 'python3', ['-I', 'test/fixtures/uart_fixture.py', '--state', directory, '--banner-every', '0']);
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  await until(() => existsSync(join(directory, 'rx.log')), 'serial fixture');
  const api = await loom(context);
  const id = await open(api, { kind: 'uart', target: readFileSync(join(directory, 'tty'), 'utf8').trim(), baudRate: 115200 });
  await until(async () => (await paneState(api, id)).status === 'running', 'serial backend');
  await take(api, id, 'human'); // reading needs no input

  const env = { ...process.env, LOOM_SESSION_FILE: api.sessionFile, LOOM_AGENT: 'tester' };
  const cli = (...args) => {
    const child = spawn(process.execPath, ['src/cli.mjs', 'read', String(id), '--bytes', ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const run = { child, out: '', err: '' };
    child.stdout.on('data', chunk => { run.out += chunk; });
    child.stderr.on('data', chunk => { run.err += chunk; });
    run.ended = new Promise(resolve => child.once('close', resolve));
    context.after(() => { child.kill('SIGKILL'); });
    return run;
  };
  const followed = cli('--follow', '--json');
  // Every byte value, a cut UTF-8 character, 0xFF in a row, then random bytes.
  const sent = Buffer.concat([Buffer.from(Array.from({ length: 256 }, (_, value) => value)), Buffer.from([0xe2, 0x9c]),
    Buffer.alloc(64, 0xff), randomBytes(40_000)]);
  writeFileSync(join(directory, 'send.part'), sent);
  renameSync(join(directory, 'send.part'), join(directory, 'send'));

  // The device printed its banner first, so look for the block in everything received.
  let once;
  await until(async () => {
    once = cli();
    assert.equal(await once.ended, 0, once.err);
    return Buffer.from(once.out, 'base64').includes(sent);
  }, 'the bytes in loom read --bytes');
  const all = Buffer.from(once.out, 'base64');
  assert.ok(all.subarray(-sent.length).equals(sent), 'nothing after them');
  assert.equal(once.err, 'cursor: ' + all.length + '\n');

  const replies = () => followed.out.split('\n').slice(0, -1).map(line => JSON.parse(line));
  const bytes = () => Buffer.concat(replies().map(reply => Buffer.from(reply.data, 'base64')));
  await until(() => bytes().length >= all.length, 'the bytes in loom read --bytes --follow --json');
  assert.ok(bytes().equals(all));
  assert.equal(replies().at(-1).cursor, all.length);
  assert.ok(replies().every(reply => !reply.reset && reply.gaps.length === 0));
  assert.equal(followed.err, '');
  assert.equal((await paneState(api, id)).owner, 'human');
});

test('real OpenSSH shell survives agent input release', { skip: !linuxFixtures }, async context => {
  const directory = mkdtempSync(join(tmpdir(), 'loom-ssh-'));
  chmodSync(directory, 0o755);
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const hostKey = join(directory, 'host');
  const clientKey = join(directory, 'client');
  for (const key of [hostKey, clientKey]) execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);
  const port = await portNumber();
  const config = join(directory, 'sshd_config');
  writeFileSync(config, [
    'ListenAddress 127.0.0.1', 'Port ' + port, 'HostKey ' + hostKey,
    'AuthorizedKeysFile ' + clientKey + '.pub', 'StrictModes no', 'PasswordAuthentication no',
    'KbdInteractiveAuthentication no', 'UsePAM no', 'AllowUsers loomfixture',
  ].join('\n') + '\n');
  const sshd = processOutput(context, '/usr/sbin/sshd', ['-D', '-e', '-f', config]);
  await until(() => sshd.output().includes('Server listening'), 'local OpenSSH fixture');
  const knownHost = join(directory, 'known_hosts');
  // The fixture pins the key generated locally for this one loopback server.
  const hostKeyLine = execFileSync('ssh-keygen', ['-y', '-f', hostKey], { encoding: 'utf8' });
  writeFileSync(knownHost, '[127.0.0.1]:' + port + ' ' + hostKeyLine);
  const bin = join(directory, 'bin');
  mkdirSync(bin);
  const clientConfig = join(directory, 'ssh_config');
  writeFileSync(clientConfig, [
    'Host loom-fixture', 'HostName 127.0.0.1', 'Port ' + port, 'User loomfixture',
    'IdentityFile ' + clientKey, 'IdentitiesOnly yes', 'UserKnownHostsFile ' + knownHost,
    'GlobalKnownHostsFile /dev/null', 'StrictHostKeyChecking yes', 'BatchMode yes',
  ].join('\n') + '\n');
  writeFileSync(join(bin, 'ssh'), '#!/bin/sh\nexec /usr/bin/ssh -F "' + clientConfig + '" "$@"\n', { mode: 0o755 });
  const api = await loom(context, { PATH: bin + ':' + process.env.PATH });
  const id = await open(api, { kind: 'ssh', target: 'loom-fixture' });
  await until(async () => (await outputOf(api, id)).includes('loomfixture@'), 'SSH login prompt');
  await take(api, id);
  const continuity = randomBytes(12).toString('hex');
  await write(api, id, "loom_session=" + continuity + "; printf 'LOOM_%s %s %s\\n' SSH_OK \"$(id -un)\" \"$SSH_CONNECTION\"\r");
  await until(async () => /LOOM_SSH_OK loomfixture 127\.0\.0\.1 \d+ 127\.0\.0\.1 \d+/.test(await outputOf(api, id)),
    'verified remote SSH output');
  await release(api, id, 'tester');
  await take(api, id, 'human');
  await write(api, id, "printf 'LOOM_%s %s\\n' SSH_REUSED \"$loom_session\"\r", 'human');
  await until(async () => (await outputOf(api, id)).includes('LOOM_SSH_REUSED ' + continuity),
    'same SSH shell after handoff');
});
