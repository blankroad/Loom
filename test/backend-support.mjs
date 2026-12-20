// Shared helpers for backend tests: a real server process on a free loopback port.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { appSources, packedManifest } from '../desktop/pack.mjs';
import { API_VERSION } from '../src/config.mjs';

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

// A private scratch directory removed after the test.
export function scratchDir(context, prefix = 'loom-') {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

/** The root of a stand-in packaged app: the files pack.mjs ships, in a folder named `name`. */
export function packagedApp(context, name = 'Packed Loom') {
  const root = join(realpathSync(scratchDir(context, 'loom-app-')), name, 'app'); // as import.meta.url names it
  for (const [rel, filter] of appSources()) {
    if (existsSync(join(ROOT, rel))) cpSync(join(ROOT, rel), join(root, rel), { recursive: true, filter: path => !filter || filter(path) });
  }
  cpSync(join(ROOT, 'package.json'), join(root, 'package.json'));
  writeFileSync(join(root, 'packed.json'), JSON.stringify(packedManifest()));
  return root;
}

// One HTTP request over the agent socket (a Unix socket, or a named pipe on Windows).
export function socketRequest(socket, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: socket, method, path, headers: { Host: 'loom.local', ...headers } }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

// A scripted HTTP server on a scratch agent socket (a named pipe on Windows) and a session file
// naming it. `handler(req, res)` answers; the CLI reaches it with LOOM_SESSION_FILE. The CLI's
// version question (GET /api/whoami) is answered here as the real server does and listed in
// `greetings`; with `greet: false` the handler gets it too.
export async function fakeAgentSocket(context, handler, { greet = true } = {}) {
  const dir = scratchDir(context, 'loom-fake-');
  const socket = windows ? '\\\\.\\pipe\\loom-test-' + randomBytes(16).toString('hex') : join(dir, 'session.sock');
  const greetings = [];
  const server = createHttpServer((req, res) => {
    if (!greet || req.url !== '/api/whoami') return handler(req, res);
    const agent = req.headers['x-loom-agent'];
    greetings.push(agent);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ principal: 'agent', agent, version: API_VERSION }));
  });
  await new Promise(resolve => server.listen(socket, resolve));
  context.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const sessionFile = join(dir, 'session.json');
  writeFileSync(sessionFile, JSON.stringify({ url: 'http://127.0.0.1:1', socket, pid: process.pid }));
  return { server, socket, sessionFile, greetings };
}

// A real server with a scratch session file (so its agent socket is scratch too). Roles:
// 'human' is the browser token over TCP; 'nameless' is the agent socket with no name; any other
// string is the agent socket with that name in X-Loom-Agent ('tester' where a test needs just
// some agent). `bearer` sends a raw TCP token.
export async function startLoom(context, extraEnv = {}, { tokens: given } = {}) {
  const port = await freePort();
  const tokens = given === null ? null : given ?? { human: randomBytes(32).toString('hex') };
  const captures = scratchDir(context, 'loom-captures-');
  const sessionFile = extraEnv.LOOM_SESSION_FILE ?? join(scratchDir(context, 'loom-session-'), 'session.json');
  const env = { ...process.env, LOOM_PORT: String(port), LOOM_DEFAULT_SHELL: '0', LOOM_CAPTURE_DIR: captures, ...extraEnv,
    LOOM_SESSION_FILE: sessionFile };
  // The agent pane limit comes only from the test, so a test without it checks the default.
  for (const name of ['LOOM_BROWSER_TOKEN', 'LOOM_AGENT_TOKEN', 'LOOM_URL', 'LOOM_AGENT', 'LOOM_MAX_AGENT_PANES']) {
    if (!(name in extraEnv)) delete env[name];
  }
  if (tokens) env.LOOM_BROWSER_TOKEN = tokens.human;
  const server = child(context, ['src/server.mjs'], env);
  await until(() => server.output().includes('Agent session file'), 'server start (' + server.output().length + ' bytes of output)');
  const url = 'http://127.0.0.1:' + port;
  const human = tokens?.human ?? /#token=([0-9a-f]+)/.exec(server.output())[1];
  const session = JSON.parse(readFileSync(sessionFile, 'utf8'));
  const socket = session.socket;
  // CLI environment for an agent of this server; without a name the CLI refuses to ask it anything.
  const cliEnv = (name, extra = {}) => ({ LOOM_SESSION_FILE: sessionFile, ...(name ? { LOOM_AGENT: name } : {}), ...extra });

  async function api(path, { role = 'human', method = 'GET', body, status = 200, raw, bearer } = {}) {
    const text = raw ?? (body === undefined ? undefined : JSON.stringify(body));
    const headers = body !== undefined || raw !== undefined ? { 'Content-Type': 'application/json' } : {};
    let reply;
    if (role === 'human' || bearer !== undefined) {
      const token = bearer ?? human;
      if (token) headers.Authorization = 'Bearer ' + token;
      const response = await fetch(url + '/api' + path, { method, headers, body: text });
      reply = { status: response.status, text: await response.text() };
    } else {
      if (role !== 'nameless') headers['X-Loom-Agent'] = role;
      reply = await socketRequest(socket, '/api' + path, { method, headers, body: text });
    }
    const value = JSON.parse(reply.text);
    assert.equal(reply.status, status, method + ' ' + path + ' as ' + role + ' -> ' + JSON.stringify(value));
    if (status >= 400) assert.equal(typeof value.error, 'string');
    return value;
  }

  const open = async (body, role = 'human') => (await api('/panes', { method: 'POST', role, body, status: 201 })).pane;
  const pane = async id => (await api('/panes')).panes.find(entry => entry.id === id);
  const take = (id, role = 'tester', status = 200) => api('/panes/' + id + '/control', { method: 'POST', role, body: { action: 'take' }, status });
  // Releases the lease observed now unless a generation/inputRevision is given.
  const release = async (id, role = 'tester', { ready, status = 200, generation, inputRevision } = {}) => {
    const now = await pane(id);
    const body = { action: 'release', generation: generation ?? now.generation };
    if (ready !== undefined) Object.assign(body, { ready, inputRevision: inputRevision ?? now.inputRevision });
    return api('/panes/' + id + '/control', { method: 'POST', role, body, status });
  };
  // Writes under the marker the role has now unless one is given: the pane's generation, or for
  // the user of a shared pane its shareEpoch together with the pane run.
  const write = async (id, data, role = 'tester', { status = 200, generation, run } = {}) => {
    const now = generation === undefined ? await pane(id) : null;
    const sharing = role === 'human' && now?.shared;
    const body = { data, generation: generation ?? (sharing ? now.shareEpoch : now.generation) };
    const named = run ?? (sharing ? now.run : undefined);
    return api('/panes/' + id + '/input', { method: 'POST', role, body: named === undefined ? body : { ...body, run: named }, status });
  };
  // force, share and guard on the pane run listed now.
  const control = async (id, role, body, status = 200) => api('/panes/' + id + '/control',
    { method: 'POST', role, body: { run: (await pane(id)).run, ...body }, status });
  const force = (id, role, status) => control(id, role, { action: 'force' }, status);
  const share = (id, role, on = true, status = 200) => control(id, role, { action: 'share', on }, status);
  const guard = (id, on = true, role = 'human', status = 200) => control(id, role, { action: 'guard', on }, status);
  const output = async id => (await api('/panes/' + id + '/output?cursor=0')).data;
  const waitFor = (id, text, what = text) => until(async () => (await output(id)).includes(text), what);
  // Until the pane has printed something and then nothing more for 300 ms (a shell prints its prompt in pieces).
  const settle = async id => {
    for (let last = 0, now = -1; last === 0 || last !== now;) {
      last = now;
      await pause(300);
      now = (await api('/panes/' + id + '/output?cursor=end')).cursor;
    }
  };
  return { url, port, tokens, human, server, api, open, take, release, force, share, guard, write, output, pane, waitFor, settle, sessionFile, socket, cliEnv };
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
