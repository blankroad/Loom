import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

async function loom(context, extraEnv = {}) {
  const port = await portNumber();
  const tokens = { human: randomBytes(32).toString('hex'), agent: randomBytes(32).toString('hex') };
  const { output } = processOutput(context, process.execPath, ['src/server.mjs'], {
    ...process.env, ...extraEnv, LOOM_PORT: String(port),
    LOOM_BROWSER_TOKEN: tokens.human, LOOM_AGENT_TOKEN: tokens.agent,
  });
  const url = 'http://127.0.0.1:' + port;

  async function api(path, { role = 'human', method = 'GET', body, status = 200 } = {}) {
    const headers = { Authorization: 'Bearer ' + tokens[role] };
    if (body) headers['Content-Type'] = 'application/json';
    const reply = await fetch(url + '/api' + path, { method, headers, body: body && JSON.stringify(body) });
    assert.equal(reply.status, status, method + ' ' + path);
    return reply.json();
  }

  try {
    await until(async () => {
      try { return await api('/panes'); } catch { return false; }
    }, 'Loom API');
  } catch (error) {
    // The server emits credentials at boot. Report only that it produced diagnostics.
    throw new Error(error.message + (output() ? ' (server produced diagnostics)' : ' (server emitted no output)'));
  }
  return api;
}

async function open(api, body) {
  const { pane } = await api('/panes', { method: 'POST', status: 201, body });
  return pane.id;
}

const take = (api, id, role = 'agent') => api('/panes/' + id + '/control',
  { method: 'POST', role, body: { action: 'take' } });
const write = (api, id, data, role = 'agent') => api('/panes/' + id + '/input',
  { method: 'POST', role, body: { data } });
const outputOf = async (api, id) => (await api('/panes/' + id + '/output?cursor=0')).data;

test('native PTY, multiple observers, and independent human input', async context => {
  const api = await loom(context);
  const first = await open(api, { kind: 'shell' });
  const second = await open(api, { kind: 'shell' });
  await api('/watch', { method: 'PUT', role: 'agent', body: { ids: [first, second] } });
  assert.deepEqual((await api('/panes')).panes.filter(pane => pane.watched).map(pane => pane.id), [first, second]);
  await take(api, first);
  const command = process.platform === 'win32'
    ? "Write-Output ('LOOM_' + 'PTY_OK')\r"
    : "printf 'LOOM_%s\\n' PTY_OK\r";
  await write(api, first, command);
  await until(async () => (await outputOf(api, first)).includes('LOOM_PTY_OK'), 'native shell output');
  await take(api, first, 'human');
  const denied = await api('/panes/' + first + '/input',
    { method: 'POST', role: 'agent', body: { data: 'ignored' }, status: 409 });
  assert.ok(denied.error);
  await write(api, first, command.replace('PTY_OK', 'HUMAN_OK'), 'human');
  await until(async () => (await outputOf(api, first)).includes('LOOM_HUMAN_OK'), 'human PTY output');
  assert.ok(!(await outputOf(api, second)).includes('LOOM_HUMAN_OK'));
});

const linuxFixtures = process.env.LOOM_LINUX_FIXTURES === '1' && process.platform === 'linux';

test('UART reads and writes through a real linked PTY device', { skip: !linuxFixtures }, async context => {
  const directory = mkdtempSync(join(tmpdir(), 'loom-uart-'));
  const local = join(directory, 'device');
  const remote = join(directory, 'peer');
  processOutput(context, 'socat', ['pty,raw,echo=0,link=' + local, 'pty,raw,echo=0,link=' + remote]);
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  await until(() => existsSync(local) && existsSync(remote), 'serial fixture');
  const api = await loom(context);
  const id = await open(api, { kind: 'uart', target: local, baudRate: 115200 });
  await until(async () => (await api('/panes')).panes.some(pane => pane.id === id && pane.status === 'running'), 'serial backend');
  const peer = processOutput(context, 'cat', [remote]);
  await take(api, id);
  writeFileSync(remote, 'BOARD_RX\r\n');
  await until(async () => (await outputOf(api, id)).includes('BOARD_RX'), 'UART receive');
  await write(api, id, 'BOARD_TX\r\n');
  await until(() => peer.output().includes('BOARD_TX'), 'UART transmit');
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
  await take(api, id);
  const continuity = randomBytes(12).toString('hex');
  await write(api, id, "loom_session=" + continuity + "; printf 'LOOM_%s %s %s\\n' SSH_OK \"$(id -un)\" \"$SSH_CONNECTION\"\r");
  await until(async () => /LOOM_SSH_OK loomfixture 127\.0\.0\.1 \d+ 127\.0\.0\.1 \d+/.test(await outputOf(api, id)),
    'verified remote SSH output');
  await api('/panes/' + id + '/control', { method: 'POST', role: 'agent', body: { action: 'release' } });
  await take(api, id, 'human');
  await write(api, id, "printf 'LOOM_%s %s\\n' SSH_REUSED \"$loom_session\"\r", 'human');
  await until(async () => (await outputOf(api, id)).includes('LOOM_SSH_REUSED ' + continuity),
    'same SSH shell after handoff');
});
