// Shared helpers for backend tests: a real server process on a free loopback port.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const windows = process.platform === 'win32';

export async function until(check, what, ms = 15_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const result = await check();
    if (result) return result;
    if (Date.now() > deadline) throw new Error('Timed out waiting for ' + what);
    await pause(50);
  }
}

export async function freePort() {
  const tcp = createServer();
  await new Promise(resolve => tcp.listen(0, '127.0.0.1', resolve));
  const { port } = tcp.address();
  await new Promise(resolve => tcp.close(resolve));
  return port;
}

// A command line that prints MARKER without the echo containing it.
export function printLine(a, b) {
  return windows ? "Write-Output ('" + a + "' + '" + b + "')\r" : "printf '%s%s\\n' " + a + ' ' + b + '\r';
}

export function child(context, args, env) {
  const proc = spawn(process.execPath, args, { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  proc.stdout.on('data', data => { output += data; });
  proc.stderr.on('data', data => { output += data; });
  const ended = new Promise(resolve => proc.once('close', (code, signal) => resolve({ code, signal })));
  context.after(async () => {
    proc.kill();
    if (await Promise.race([ended.then(() => true), pause(1500, false)])) return;
    proc.kill('SIGKILL');
    await Promise.race([ended, pause(1500)]);
  });
  return { proc, ended, output: () => output };
}

export async function startLoom(context, extraEnv = {}, { tokens: given } = {}) {
  const port = await freePort();
  const tokens = given === null ? null : given ?? { human: randomBytes(32).toString('hex'), agent: randomBytes(32).toString('hex') };
  const captures = mkdtempSync(join(tmpdir(), 'loom-captures-'));
  context.after(() => rmSync(captures, { recursive: true, force: true }));
  const env = { ...process.env, LOOM_PORT: String(port), LOOM_DEFAULT_SHELL: '0', LOOM_CAPTURE_DIR: captures, ...extraEnv };
  delete env.LOOM_BROWSER_TOKEN;
  delete env.LOOM_AGENT_TOKEN;
  if (tokens) Object.assign(env, { LOOM_BROWSER_TOKEN: tokens.human, LOOM_AGENT_TOKEN: tokens.agent });
  const server = child(context, ['src/server.mjs'], env);
  await until(() => server.output().includes('Agent credentials'), 'server start (' + server.output().length + ' bytes of output)');
  const url = 'http://127.0.0.1:' + port;
  const human = tokens?.human ?? /#token=([0-9a-f]+)/.exec(server.output())[1];

  async function api(path, { role = 'human', method = 'GET', body, status = 200, raw } = {}) {
    const token = role === 'human' ? human : role === 'agent' ? tokens?.agent : role;
    const headers = token ? { Authorization: 'Bearer ' + token } : {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const reply = await fetch(url + '/api' + path, { method, headers, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
    const value = await reply.json();
    assert.equal(reply.status, status, method + ' ' + path + ' -> ' + JSON.stringify(value));
    if (status >= 400) assert.equal(typeof value.error, 'string');
    return value;
  }

  const open = async (body, role = 'human') => (await api('/panes', { method: 'POST', role, body, status: 201 })).pane;
  const pane = async id => (await api('/panes')).panes.find(entry => entry.id === id);
  const take = (id, role = 'agent', status = 200) => api('/panes/' + id + '/control', { method: 'POST', role, body: { action: 'take' }, status });
  // Releases the lease observed now unless a generation/inputRevision is given.
  const release = async (id, role = 'agent', { ready, status = 200, generation, inputRevision } = {}) => {
    const now = await pane(id);
    const body = { action: 'release', generation: generation ?? now.generation };
    if (ready !== undefined) Object.assign(body, { ready, inputRevision: inputRevision ?? now.inputRevision });
    return api('/panes/' + id + '/control', { method: 'POST', role, body, status });
  };
  // Writes under the pane's current generation unless one is given.
  const write = async (id, data, role = 'agent', { status = 200, generation } = {}) => api('/panes/' + id + '/input',
    { method: 'POST', role, body: { data, generation: generation ?? (await pane(id)).generation }, status });
  const output = async id => (await api('/panes/' + id + '/output?cursor=0')).data;
  const waitFor = (id, text, what = text) => until(async () => (await output(id)).includes(text), what);
  return { url, port, tokens, human, server, api, open, take, release, write, output, pane, waitFor };
}

// Raw HTTP request with full control over Host and other headers.
export function rawRequest(port, { method = 'GET', path = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers, setHost: !('Host' in headers) }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}
