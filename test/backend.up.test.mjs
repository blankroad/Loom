// `loom up`: reuse the running workspace for a session file, otherwise start the desktop app.
// Integration tests start desktop/main.mjs with a headless window stand-in on a scratch port and
// session file, and stop only the processes they started.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, linkSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';

import { customWorkspace, launchPlan } from '../src/cli.mjs';
import { API_VERSION, readSession } from '../src/config.mjs';
import { ROOT, child, fakeAgentSocket, freePort, until, windows } from './backend-support.mjs';

const HEADLESS_WINDOW = `// Headless stand-in for desktop/window.mjs.
process.on('message', message => { if (message?.type === 'open') process.send({ type: 'shown' }); });
process.on('disconnect', () => process.exit(0));
setInterval(() => {}, 1 << 30);
`;

// ---- launch plan (no process is started) ----------------------------------------------------

test('up: workspace environment decides whether an app bundle can be used', () => {
  assert.equal(customWorkspace({}), false);
  assert.equal(customWorkspace({ LOOM_PORT: '4317', LOOM_SESSION_FILE: join(homedir(), '.loom', 'session.json') }), false);
  assert.equal(customWorkspace({ LOOM_PORT: '4391' }), true);
  assert.equal(customWorkspace({ LOOM_SESSION_FILE: '/tmp/x/session.json' }), true);
  assert.equal(customWorkspace({ LOOM_AGENT_TOKEN: 'a'.repeat(32) }), false, 'a removed variable names no workspace');
  assert.equal(customWorkspace({ LOOM_CAPTURE_DIR: '/tmp/caps' }), true);
  assert.equal(customWorkspace({ LOOM_DOC_ROOT: '/tmp/reports' }), true, 'a document folder is a server setting up passes on');
  assert.equal(customWorkspace({ LOOM_DOC_ROOT: '' }), false);
});

test('up: the packaged app this CLI runs from is started first', () => {
  // Candidates and expectations follow the host's path rules (a drive and backslashes on Windows),
  // as launchPlan resolves the launcher with them.
  const app = resolve('/Volumes/x/Foo.app');
  const root = join(app, 'Contents', 'Resources', 'app');
  const main = join(root, 'desktop', 'main.mjs');
  const darwin = { platform: 'darwin', launcher: join('..', '..', '..') };
  const exists = path => [app, main, '/Applications/Loom.app'].includes(path);
  const plan = (env, platform, packed) => launchPlan({ env, platform, root, execPath: '/app/node', exists, home: '/home/u', packed });

  assert.deepEqual(plan({}, 'darwin', darwin).plan, { label: app, program: 'open', args: ['-a', app], tracked: false });
  assert.equal(plan({}, 'darwin', null).plan.label, '/Applications/Loom.app', 'a checkout has no packed.json');
  // A custom workspace cannot go through `open`: the app's own node starts desktop/main.mjs.
  assert.deepEqual(plan({ LOOM_PORT: '4391' }, 'darwin', darwin).plan, { label: 'node desktop/main.mjs', program: '/app/node', args: [main], tracked: true });
  const linuxRoot = resolve('/opt/Loom-linux-x64/app');
  const linuxLauncher = resolve('/opt/Loom-linux-x64/loom-app');
  const linux = launchPlan({ env: {}, platform: 'linux', root: linuxRoot, execPath: '/n', home: '/home/u',
    packed: { platform: 'linux', launcher: join('..', 'loom-app') }, exists: path => path === linuxLauncher });
  assert.deepEqual(linux.plan, { label: linuxLauncher, program: linuxLauncher, args: [], tracked: true });
  // Windows starts desktop/main.mjs with this (bundled) node rather than the .cmd launcher.
  const windowsPlan = launchPlan({ env: {}, platform: 'win32', root, execPath: 'C:\\Loom\\node.exe', home: '/home/u',
    packed: { platform: 'win32', launcher: join('..', 'Loom.cmd') }, exists: () => true });
  assert.deepEqual(windowsPlan.plan, { label: 'node desktop/main.mjs', program: 'C:\\Loom\\node.exe', args: [main], tracked: true });
});

test('up: launch plan order on macOS, Linux and with LOOM_APP', () => {
  const root = '/repo';
  const main = join(root, 'desktop', 'main.mjs');
  const dist = join(root, 'dist', 'Loom.app');
  const has = (...paths) => path => paths.includes(path);
  const plan = (env, platform, exists) => launchPlan({ env, platform, root, execPath: '/bin/node', exists, home: '/home/u', packed: null });

  assert.deepEqual(plan({}, 'darwin', has(dist, '/Applications/Loom.app', main)).plan,
    { label: dist, program: 'open', args: ['-a', dist], tracked: false });
  assert.deepEqual(plan({}, 'darwin', has('/Applications/Loom.app', main)).plan.args, ['-a', '/Applications/Loom.app']);
  const personal = join('/home/u', 'Applications', 'Loom.app');
  assert.deepEqual(plan({}, 'darwin', has(personal, main)).plan.args, ['-a', personal]);
  assert.deepEqual(plan({}, 'darwin', has(main)).plan,
    { label: 'node desktop/main.mjs', program: '/bin/node', args: [main], tracked: true });
  // `open` does not pass LOOM_* settings, so a custom workspace starts the node entry point.
  assert.equal(plan({ LOOM_PORT: '4391' }, 'darwin', has(dist, main)).plan.program, '/bin/node');
  assert.equal(plan({}, 'linux', has(dist, main)).plan.program, '/bin/node');
  assert.equal(plan({}, 'win32', has(main)).plan.program, '/bin/node');

  assert.deepEqual(plan({ LOOM_APP: '/x/Foo.app' }, 'darwin', has('/x/Foo.app', dist, main)).plan.args, ['-a', '/x/Foo.app']);
  const bundleCustom = plan({ LOOM_APP: '/x/Foo.app', LOOM_PORT: '4391' }, 'darwin', has('/x/Foo.app', main));
  assert.equal(bundleCustom.plan.program, '/bin/node');
  assert.match(bundleCustom.notes[0], /does not receive this LOOM_\* environment/);
  assert.deepEqual(plan({ LOOM_APP: '/opt/loom/Loom' }, 'linux', has('/opt/loom/Loom', main)).plan,
    { label: '/opt/loom/Loom', program: '/opt/loom/Loom', args: [], tracked: true });
  assert.match(plan({ LOOM_APP: '/missing' }, 'linux', has(main)).error, /LOOM_APP \/missing does not exist/);
  assert.match(plan({}, 'linux', has()).error, /No Loom app found/);
});

// ---- integration -----------------------------------------------------------------------------

async function workspaceEnv(context, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'loom-up-'));
  writeFileSync(join(dir, 'window.mjs'), HEADLESS_WINDOW);
  const env = {
    ...process.env, LOOM_PORT: String(await freePort()), LOOM_SESSION_FILE: join(dir, 'session.json'),
    LOOM_CAPTURE_DIR: join(dir, 'captures'), LOOM_DEFAULT_SHELL: '0', LOOM_DESKTOP_WINDOW: join(dir, 'window.mjs'),
    LOOM_DESKTOP_DIALOG: '0', LOOM_DESKTOP_LOGIN_PATH: '0', ...extra,
  };
  for (const name of ['LOOM_APP', 'LOOM_URL', 'LOOM_AGENT_TOKEN', 'LOOM_AGENT', 'LOOM_BROWSER_TOKEN', 'LOOM_PANE_GROUP']) {
    if (!(name in extra)) delete env[name];
  }
  // Stop what up started for this workspace: the app process recorded in the session file and
  // every process up reported as started. Nothing else is signalled.
  const started = new Set();
  context.after(async () => {
    const pid = readSession(env.LOOM_SESSION_FILE)?.pid;
    if (pid) started.add(pid);
    for (const id of started) stop(id, 'SIGTERM');
    await until(() => [...started].every(id => !running(id)), 'started processes to exit', 6000).catch(() => {
      for (const id of started) stop(id, 'SIGKILL');
    });
    rmSync(dir, { recursive: true, force: true });
  });
  return { env, dir, started };
}

function running(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

function stop(pid, signal) {
  try { process.kill(pid, signal); } catch { /* already gone */ }
}

function cli(args, env, started) {
  return new Promise(resolve => {
    const proc = spawn(process.execPath, ['src/cli.mjs', ...args], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', data => { stdout += data; });
    proc.stderr.on('data', data => { stderr += data; });
    proc.on('close', code => {
      for (const [, pid] of stderr.matchAll(/loom: starting .* \(pid (\d+)\)/g)) started?.add(Number(pid));
      resolve({ code, stdout, stderr });
    });
  });
}

const skipPosix = windows ? 'POSIX process fixtures' : false;

test('up: reuses a running server and starts nothing', { skip: skipPosix }, async context => {
  const { env, started } = await workspaceEnv(context);
  const server = child(context, ['src/server.mjs'], env);
  await until(() => server.output().includes('Agent session file'), 'server start');
  const human = /#token=([0-9a-f]+)/.exec(server.output())[1];

  const result = await cli(['up'], env, started);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, 'Loom running: http://127.0.0.1:' + env.LOOM_PORT + ' (pid ' + server.proc.pid + ')\n');
  assert.doesNotMatch(result.stderr, /starting/);
  assert.equal(started.size, 0);
  assert.ok(!(result.stdout + result.stderr).includes(human), 'the browser token is never printed');
});

test('up: starts the desktop app when nothing runs, then reuses it', { skip: skipPosix }, async context => {
  const { env, started } = await workspaceEnv(context);
  const first = await cli(['up'], env, started);
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stderr, /^loom: starting node desktop\/main\.mjs \(pid \d+\)\n$/);
  const session = readSession(env.LOOM_SESSION_FILE);
  assert.equal(first.stdout, 'Loom started: http://127.0.0.1:' + env.LOOM_PORT + ' (pid ' + session.pid + ')\n');
  assert.deepEqual([...started], [session.pid], 'the app process is the one up started');

  const whoami = await cli(['whoami'], { ...env, LOOM_AGENT: 'tester' });
  assert.equal(whoami.code, 0, whoami.stderr);
  assert.equal(whoami.stdout, 'tester\n');
  assert.equal((await cli(['whoami'], env)).code, 2, 'only up works without a name');

  const again = await cli(['up'], env, started);
  assert.equal(again.code, 0, again.stderr);
  assert.match(again.stdout, /^Loom running: /);
  assert.equal(started.size, 1, 'no second app');
});

test('up: replaces a stale session file but reports a live server that does not answer', { skip: skipPosix }, async context => {
  const { env, dir, started } = await workspaceEnv(context);
  const gone = spawn(process.execPath, ['-e', '0']);
  await new Promise(resolve => gone.once('close', resolve));
  // A crashed server leaves its session file and a socket file nobody listens on.
  const socket = join(dir, 'session.sock');
  const dead = createServer();
  await new Promise(resolve => dead.listen(join(dir, 'bound.sock'), resolve));
  linkSync(join(dir, 'bound.sock'), socket);
  await new Promise(resolve => dead.close(resolve));
  writeFileSync(env.LOOM_SESSION_FILE, JSON.stringify({ url: 'http://127.0.0.1:' + env.LOOM_PORT, socket, pid: gone.pid }));
  const result = await cli(['up'], env, started);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^Loom started: /);
  assert.notEqual(readSession(env.LOOM_SESSION_FILE).pid, gone.pid);
  assert.equal(readSession(env.LOOM_SESSION_FILE).socket, socket, 'the new app took over the dead socket path');
  assert.equal((await cli(['whoami'], { ...env, LOOM_AGENT: 'tester' })).stdout, 'tester\n');

  // A live process named in the session file that does not answer: report it, start nothing.
  const other = await workspaceEnv(context);
  const hung = child(context, ['-e', 'setInterval(() => {}, 1 << 30)'], other.env);
  writeFileSync(other.env.LOOM_SESSION_FILE, JSON.stringify({
    url: 'http://127.0.0.1:' + other.env.LOOM_PORT, socket: join(other.dir, 'session.sock'), pid: hung.proc.pid,
  }));
  const refused = await cli(['up'], other.env, other.started);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, new RegExp('Loom \\(pid ' + hung.proc.pid + '\\) wrote .* but does not answer at .*session\\.sock'));
  assert.doesNotMatch(refused.stderr, /starting/);
  assert.equal(other.started.size, 0);
});

test('up: concurrent calls converge on one app', { skip: skipPosix }, async context => {
  const { env, started } = await workspaceEnv(context);
  const results = await Promise.all([cli(['up'], env, started), cli(['up'], env, started), cli(['up'], env, started)]);
  for (const result of results) assert.equal(result.code, 0, result.stderr);
  const session = readSession(env.LOOM_SESSION_FILE);
  const line = 'http://127.0.0.1:' + env.LOOM_PORT + ' (pid ' + session.pid + ')\n';
  for (const result of results) assert.ok(result.stdout.endsWith(line), result.stdout);
  // Extra launches hand over to the first instance and exit; one app remains.
  await until(() => [...started].filter(running).length === 1, 'extra app instances to exit', 10_000);
  assert.deepEqual([...started].filter(running), [session.pid]);
});

test('up: an app that loses the start-up race still converges on the winner', { skip: skipPosix }, async context => {
  // The launched app exits 1 at once (as a second instance can while the first claims the
  // single-instance socket); another process then brings the workspace up.
  const { env, dir, started } = await workspaceEnv(context);
  const loser = join(dir, 'losing-app');
  writeFileSync(loser, '#!/bin/sh\nexit 1\n');
  chmodSync(loser, 0o755);
  const pending = cli(['up', '--timeout', '20'], { ...env, LOOM_APP: loser }, started);
  await pause(300);
  const server = child(context, ['src/server.mjs'], env);
  const result = await pending;
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, 'Loom started: http://127.0.0.1:' + env.LOOM_PORT + ' (pid ' + server.proc.pid + ')\n');
});

test('up: removed variables are ignored with a warning; a bad LOOM_AGENT is a usage error', { skip: skipPosix }, async context => {
  const { env, started } = await workspaceEnv(context);
  const server = child(context, ['src/server.mjs'], env);
  await until(() => server.output().includes('Agent session file'), 'server start');
  const found = await cli(['up'], { ...env, LOOM_URL: 'http://example.com', LOOM_AGENT_TOKEN: 'x'.repeat(32), LOOM_AGENT: 'alice' }, started);
  assert.equal(found.code, 0, found.stderr);
  assert.equal(found.stdout, 'Loom running: http://127.0.0.1:' + env.LOOM_PORT + ' (pid ' + server.proc.pid + ')\n');
  assert.match(found.stderr, /LOOM_URL is no longer used/);
  assert.match(found.stderr, /LOOM_AGENT_TOKEN is no longer used/);
  const bad = await cli(['up'], { ...env, LOOM_AGENT: 'human' }, started);
  assert.equal(bad.code, 2);
  assert.equal(started.size, 0);
});

test('up: asks as loom-up without a name; a running Loom of another version is exit 1 and no second start', { skip: skipPosix }, async context => {
  const { env, started } = await workspaceEnv(context);
  for (const [version, name] of [[API_VERSION, undefined], [API_VERSION, 'alice'], [API_VERSION + 1, undefined], [undefined, undefined]]) {
    const asked = [];
    const fake = await fakeAgentSocket(context, (req, res) => {
      asked.push(req.url + ' ' + req.headers['x-loom-agent']);
      res.end(JSON.stringify({ principal: 'agent', agent: req.headers['x-loom-agent'], version }));
    }, { greet: false });
    const result = await cli(['up'], { ...env, LOOM_SESSION_FILE: fake.sessionFile, ...(name ? { LOOM_AGENT: name } : {}) }, started);
    assert.deepEqual(asked, ['/api/whoami ' + (name ?? 'loom-up')], 'one question');
    if (version === API_VERSION) assert.match(result.stdout, /^Loom running: /, result.stderr);
    else assert.match(result.stderr, /update Loom and restart it/);
    assert.equal(result.code, version === API_VERSION ? 0 : 1, result.stderr);
  }
  assert.equal(started.size, 0);
});

test('up: a Loom that has no such whoami, or answers it oddly, is another version at once, also while up waits', { skip: skipPosix }, async context => {
  const { env, dir, started } = await workspaceEnv(context);
  let reply;
  let asked = 0;
  const fake = await fakeAgentSocket(context, (req, res) => { asked++; res.writeHead(reply.status ?? 200); res.end(JSON.stringify(reply.value)); },
    { greet: false });
  const odd = [{ status: 404, value: { error: 'Not found' } }, { status: 405, value: { error: 'Use POST' } }, { value: { version: API_VERSION } }];
  for (reply of odd) {
    asked = 0;
    const result = await cli(['up'], { ...env, LOOM_SESSION_FILE: fake.sessionFile }, started);
    assert.deepEqual([result.code, result.stdout, asked], [1, '', 1], JSON.stringify(reply) + ' ' + result.stderr);
    assert.match(result.stderr, /update Loom and restart it/);
    assert.equal(started.size, 0, 'nothing was started');
  }
  // Any other failure is not a version: the live server is reported as before.
  reply = { status: 503, value: { error: 'busy' } };
  const busy = await cli(['up'], { ...env, LOOM_SESSION_FILE: fake.sessionFile }, started);
  assert.equal(busy.code, 1);
  assert.match(busy.stderr, /does not answer at .*\(HTTP 503\)/);

  // The same answers from a server that appears while up waits for the app it started.
  const silent = join(dir, 'silent-app');
  writeFileSync(silent, '#!/bin/sh\ncp "$FAKE_SESSION" "$LOOM_SESSION_FILE"\nexec sleep 30\n');
  chmodSync(silent, 0o755);
  // Its session file names no pid, so the clean-up stops only what up started.
  const session = join(dir, 'fake-session.json');
  writeFileSync(session, JSON.stringify({ url: 'http://127.0.0.1:1', socket: fake.socket }));
  for (reply of odd) {
    asked = 0;
    rmSync(env.LOOM_SESSION_FILE, { force: true });
    const before = started.size;
    const result = await cli(['up', '--timeout', '5'], { ...env, LOOM_APP: silent, FAKE_SESSION: session }, started);
    assert.deepEqual([result.code, result.stdout, asked], [1, '', 1], JSON.stringify(reply) + ' ' + result.stderr);
    assert.match(result.stderr, /update Loom and restart it/);
    assert.equal(started.size, before + 1);
  }
});

test('up: launch failures, timeouts and a foreign port', { skip: skipPosix }, async context => {
  const { env, dir, started } = await workspaceEnv(context);

  const missing = await cli(['up'], { ...env, LOOM_APP: join(dir, 'no-such-app') }, started);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /LOOM_APP .*no-such-app does not exist/);

  const failing = join(dir, 'failing-app');
  writeFileSync(failing, '#!/bin/sh\nexit 7\n');
  chmodSync(failing, 0o755);
  const failed = await cli(['up', '--timeout', '20'], { ...env, LOOM_APP: failing }, started);
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /failing-app exited with code 7 before Loom answered/);

  const silent = join(dir, 'silent-app');
  writeFileSync(silent, '#!/bin/sh\nexec sleep 30\n');
  chmodSync(silent, 0o755);
  const begun = Date.now();
  const late = await cli(['up', '--timeout', '1'], { ...env, LOOM_APP: silent }, started);
  assert.equal(late.code, 4);
  assert.match(late.stderr, /Loom did not answer within 1 s/);
  assert.ok(Date.now() - begun < 8000);

  const usage = await cli(['up', '--timeout', '0'], env, started);
  assert.equal(usage.code, 2);

  const foreign = createServer(socket => socket.destroy());
  await new Promise(resolve => foreign.listen(Number(env.LOOM_PORT), '127.0.0.1', resolve));
  context.after(() => foreign.close());
  const busy = await cli(['up', '--timeout', '5'], env, started);
  assert.equal(busy.code, 1);
  assert.match(busy.stderr, /Port \d+ on 127\.0\.0\.1 is in use by a program that is not the Loom/);
  assert.ok(!existsSync(env.LOOM_SESSION_FILE));
  assert.equal([...started].filter(running).length, 1, 'only the silent stand-in still runs; the test stops it');
});
