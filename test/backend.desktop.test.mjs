// Desktop app: navigation policy, login-shell PATH, single instance, icons, and the
// server/window process pair with a headless window stand-in (no GUI needed).

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { claimInstance, instanceAddress } from '../desktop/instance.mjs';
import { loginShellPath, mergePath, parseMarkedPath } from '../desktop/login-path.mjs';
import { prebuildMatches } from '../desktop/pack.mjs';
import { decodePng } from '../desktop/png.mjs';
import { buildIco } from '../desktop/icon/build.mjs';
import { appOrigin, externalOpenCommand, navigationDecision, redactToken } from '../desktop/policy.mjs';
import { ROOT, child, freePort, until, windows } from './backend-support.mjs';

function scratch(context) {
  const dir = mkdtempSync(join(tmpdir(), 'loom-desktop-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('the window stays on its loopback origin', () => {
  const origin = appOrigin('http://127.0.0.1:4317/#token=abc');
  assert.equal(origin, 'http://127.0.0.1:4317');
  assert.throws(() => appOrigin('https://example.com/'));
  assert.throws(() => appOrigin('http://192.168.0.2:4317/'));
  assert.equal(navigationDecision('http://127.0.0.1:4317/', origin), 'allow');
  assert.equal(navigationDecision('http://127.0.0.1:4317/?x#y', origin), 'allow');
  assert.equal(navigationDecision('blob:http://127.0.0.1:4317/6c1e', origin), 'allow');
  assert.equal(navigationDecision('about:blank', origin), 'allow');
  assert.equal(navigationDecision('http://127.0.0.1:9999/', origin), 'external');
  assert.equal(navigationDecision('https://github.com/ryanoasis/nerd-fonts', origin), 'external');
  assert.equal(navigationDecision('blob:https://evil.example/1', origin), 'block');
  assert.equal(navigationDecision('file:///etc/passwd', origin), 'block');
  assert.equal(navigationDecision('javascript:alert(1)', origin), 'block');
  assert.equal(navigationDecision('', origin), 'block');
  assert.deepEqual(externalOpenCommand('https://a.example/x', 'darwin'), ['open', ['https://a.example/x']]);
  assert.deepEqual(externalOpenCommand('https://a.example/', 'linux'), ['xdg-open', ['https://a.example/']]);
  assert.equal(externalOpenCommand('file:///tmp/x', 'darwin'), null);
  assert.equal(redactToken('Loom workspace: http://127.0.0.1:1/#token=abc123'), 'Loom workspace: http://127.0.0.1:1/#token=<hidden>');
});

test('the login shell PATH is read between markers and merged first', async context => {
  assert.equal(parseMarkedPath('motd\n__LOOM_PATH_BEGIN__/a:/b__LOOM_PATH_END__\nbye'), '/a:/b');
  assert.equal(parseMarkedPath('no markers'), null);
  assert.equal(mergePath('/opt/bin:/usr/bin', '/usr/bin:/bin::/opt/bin'), '/opt/bin:/usr/bin:/bin');
  if (windows) return;
  const home = scratch(context);
  writeFileSync(join(home, '.profile'), 'echo profile noise\nPATH=/loom/test/bin:$PATH\nexport PATH\n');
  const value = await loginShellPath({ shell: '/bin/sh', env: { HOME: home, PATH: '/usr/bin:/bin' } });
  assert.ok(value, 'login shell answered');
  assert.equal(value.split(':')[0], '/loom/test/bin', value);
  assert.equal(await loginShellPath({ shell: join(home, 'missing-shell') }), null);
});

test('a second launch focuses the first instead of starting', { skip: windows && 'unix socket checks' }, async context => {
  const dir = scratch(context);
  const address = instanceAddress({ sessionFile: join(dir, 'session.json'), port: 4317 });
  assert.notEqual(address, instanceAddress({ sessionFile: join(dir, 'other.json'), port: 4317 }));
  let focused = 0;
  const first = await claimInstance(address, () => { focused++; });
  assert.ok(first);
  assert.equal(await claimInstance(address), null);
  await until(() => focused === 1, 'focus request');
  first.close();
  // A socket file left by a crash is replaced.
  writeFileSync(address, '');
  const again = await claimInstance(address);
  assert.ok(again);
  again.close();
  assert.equal(existsSync(address), false);
});

test('simultaneous launches leave exactly one instance', { skip: windows && 'unix socket checks' }, async context => {
  const dir = scratch(context);
  for (let round = 0; round < 5; round++) {
    const address = instanceAddress({ sessionFile: join(dir, 'race-' + round + '.json'), port: 4317 });
    const claims = await Promise.all(Array.from({ length: 4 }, () => claimInstance(address)));
    assert.equal(claims.filter(Boolean).length, 1, 'round ' + round);
    for (const claim of claims) claim?.close();
  }
});

test('three apps started together run one workspace', { skip: windows && 'unix socket checks' }, async context => {
  const dir = scratch(context);
  const env = desktopEnv(dir, await freePort());
  const apps = [0, 1, 2].map(() => child(context, ['desktop/main.mjs'], env));
  await until(() => readJson(env.FAKE_WINDOW_OUT)?.status, 'window open');
  await until(() => readJson(env.FAKE_WINDOW_OUT)?.focus === 2, 'two focus requests');
  writeFileSync(env.FAKE_WINDOW_STOP, '');
  const codes = (await Promise.all(apps.map(app => app.ended))).map(result => result.code);
  assert.deepEqual(codes, [0, 0, 0], apps.map(app => app.output()).join('\n'));
  assert.equal(apps.filter(app => /already running/.test(app.output())).length, 2);
});

test('icons decode and pack into an .ico', () => {
  const { width, height, rgba } = decodePng(readFileSync(join(ROOT, 'desktop', 'icon', 'loom-256.png')));
  assert.equal(width, 256);
  assert.equal(height, 256);
  assert.equal(rgba.length, 256 * 256 * 4);
  assert.equal(rgba[3], 0, 'transparent corner');
  const png = readFileSync(join(ROOT, 'web', 'favicon.png'));
  const ico = buildIco([{ size: 64, png }, { size: 256, png }]);
  assert.equal(ico.readUInt16LE(2), 1);
  assert.equal(ico.readUInt16LE(4), 2);
  assert.equal(ico[6 + 16], 0, '256 px is stored as 0');
  assert.equal(ico.readUInt32LE(6 + 12), 6 + 32);
  assert.match(readFileSync(join(ROOT, 'web', 'index.html'), 'utf8'), /<link rel="icon" href="\/favicon.svg"/);
  assert.ok(prebuildMatches('darwin-x64+arm64', 'darwin', 'arm64'));
  assert.ok(!prebuildMatches('win32-x64', 'darwin', 'x64'));
  assert.ok(!prebuildMatches('linux-arm', 'linux', 'arm64'));
});

function desktopEnv(dir, port, extra = {}) {
  const env = {
    ...process.env, LOOM_PORT: String(port), LOOM_SESSION_FILE: join(dir, 'session.json'), LOOM_CAPTURE_DIR: join(dir, 'captures'),
    LOOM_DEFAULT_SHELL: '0', LOOM_DESKTOP_DIALOG: '0', LOOM_DESKTOP_LOGIN_PATH: '0',
    LOOM_DESKTOP_WINDOW: join(ROOT, 'test', 'fixtures', 'desktop-fake-window.mjs'),
    FAKE_WINDOW_OUT: join(dir, 'window.json'), FAKE_WINDOW_STOP: join(dir, 'stop'), ...extra,
  };
  for (const name of ['LOOM_BROWSER_TOKEN', 'LOOM_AGENT_TOKEN', 'LOOM_URL', 'LOOM_AGENT']) delete env[name];
  return env;
}

const readJson = file => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };

test('the app serves its window, shares the session and cleans up when the window closes', async context => {
  const dir = scratch(context);
  const port = await freePort();
  const env = desktopEnv(dir, port);
  const app = child(context, ['desktop/main.mjs'], env);
  const window = await until(() => readJson(env.FAKE_WINDOW_OUT)?.status && readJson(env.FAKE_WINDOW_OUT), 'window open');
  assert.equal(window.origin, 'http://127.0.0.1:' + port);
  assert.equal(window.status, 200, 'the browser token opens the API');
  assert.equal(window.argvHasToken, false);
  assert.equal(readJson(env.LOOM_SESSION_FILE).url, 'http://127.0.0.1:' + port);
  const { socket } = readJson(env.LOOM_SESSION_FILE);

  const cli = child(context, ['src/cli.mjs', 'list', '--json'], env);
  assert.equal((await cli.ended).code, 0, cli.output());

  const second = child(context, ['desktop/main.mjs'], env);
  assert.equal((await second.ended).code, 0, second.output());
  assert.match(second.output(), /already running/);
  await until(() => readJson(env.FAKE_WINDOW_OUT)?.focus === 1, 'focus forwarded to the window');

  writeFileSync(env.FAKE_WINDOW_STOP, '');
  const { code } = await app.ended;
  assert.equal(code, 0, app.output());
  assert.equal(existsSync(env.LOOM_SESSION_FILE), false, 'session file removed');
  if (!windows) assert.equal(existsSync(socket), false, 'agent socket removed');
  assert.match(app.output(), /#token=<hidden>/);
  assert.doesNotMatch(app.output(), /#token=[0-9a-f]{16}/);
  assert.doesNotMatch(app.output(), /Loom install/, 'a checkout never installs the command');
});

test('the window process ends when the app process dies', { skip: windows && 'POSIX signals' }, async context => {
  const dir = scratch(context);
  const env = desktopEnv(dir, await freePort());
  const app = child(context, ['desktop/main.mjs'], env);
  const { pid } = await until(() => readJson(env.FAKE_WINDOW_OUT)?.status && readJson(env.FAKE_WINDOW_OUT), 'window open');
  app.proc.kill('SIGKILL');
  await app.ended;
  await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 'window exit', 5000);
});

test('an occupied port is reported without touching the session file', async context => {
  const dir = scratch(context);
  const holder = createServer();
  await new Promise(resolve => holder.listen(0, '127.0.0.1', resolve));
  context.after(() => holder.close());
  const env = desktopEnv(dir, holder.address().port);
  writeFileSync(env.LOOM_SESSION_FILE, '{"url":"http://127.0.0.1:1","socket":"keep","pid":1}\n');
  const app = child(context, ['desktop/main.mjs'], env);
  const { code } = await app.ended;
  assert.equal(code, 1);
  assert.match(app.output(), /already in use/);
  assert.equal(readJson(env.LOOM_SESSION_FILE).socket, 'keep');
  assert.equal(existsSync(env.FAKE_WINDOW_OUT), false, 'no window opened');
});
