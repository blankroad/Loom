// `loom install` / `uninstall`, the packaged app's first setup, and what pack.mjs ships.
// Every install runs with a scratch home (and LOCALAPPDATA), so no real ~/.local/bin, ~/.claude,
// ~/.codex or ~/.loom is touched. Nothing here may change a PATH or the Windows registry.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, relative, resolve, sep } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { appSources, packageFileFilter, packedManifest } from '../desktop/pack.mjs';
import {
  autoInstall, cmdShim, defaultBin, install, installCommand, packedInfo, SHIM_MARKER, shShim, stateFile, uninstall,
} from '../src/install.mjs';
import { packagedApp, ROOT, scratchDir, windows } from './backend-support.mjs';

const SKILL = join(ROOT, '.agents', 'skills', 'loom');
const INSTALL_URL = pathToFileURL(join(ROOT, 'src', 'install.mjs')).href;
const linkType = windows ? 'junction' : 'dir';

// The real CLI in a child process, with a scratch home: os.homedir() follows HOME/USERPROFILE.
function loom(args, home, extra = {}, node = []) {
  // One PATH entry whatever its case (Windows names it Path).
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'PATH'));
  Object.assign(env, { HOME: home, USERPROFILE: home, LOCALAPPDATA: join(home, 'AppData', 'Local'), PATH: process.env.PATH, ...extra });
  for (const name of ['LOOM_URL', 'LOOM_AGENT_TOKEN', 'LOOM_AGENT']) delete env[name];
  const result = spawnSync(process.execPath, [...node, join(ROOT, 'src', 'cli.mjs'), ...args], { env, encoding: 'utf8' });
  return { code: result.status, out: result.stdout, err: result.stderr };
}

function homeWith(context, ...agents) {
  const home = scratchDir(context, 'loom-home-');
  for (const name of agents) mkdirSync(join(home, name));
  return home;
}

const sameDir = (a, b) => realpathSync(a).toLowerCase() === realpathSync(b).toLowerCase();

function runShim(bin) {
  if (windows) return spawnSync('"' + join(bin, 'loom.cmd') + '"', ['--help'], { shell: true, encoding: 'utf8' });
  return spawnSync(join(bin, 'loom'), ['--help'], { encoding: 'utf8' });
}

/** Every path below dir with its content or link target, to show that nothing changed. */
function snapshot(dir) {
  const entries = {};
  const walk = path => {
    for (const name of readdirSync(path).sort()) {
      const full = join(path, name);
      const info = lstatSync(full);
      entries[relative(dir, full)] = info.isSymbolicLink() ? '-> ' + readlinkSync(full) : info.isDirectory() ? 'dir' : readFileSync(full, 'utf8');
      if (info.isDirectory()) walk(full);
    }
  };
  walk(dir);
  return entries;
}

// How a log line introduces the command it ends with.
const RUN = windows ? 'run in PowerShell: ' : 'run: ';

const recorded = home => JSON.parse(readFileSync(stateFile(home), 'utf8')).state;

/** The packaged app's start on a scratch home: counts the installs it runs and keeps its log. */
function starter(home, extra = {}) {
  const seen = { runs: [], log: [] };
  const start = root => autoInstall({
    root, home, env: { LOCALAPPDATA: join(home, 'AppData', 'Local'), PATH: '' }, log: line => seen.log.push(line),
    run: options => { seen.runs.push(options.root); return install(options); }, ...extra,
  });
  return Object.assign(seen, { start });
}

test('shim text: marker, quoting for sh and cmd', () => {
  const sh = shShim("/opt/no de/node", "/home/o'brien/loom", 'linux');
  assert.equal(sh.split('\n')[1], '# ' + SHIM_MARKER);
  assert.ok(sh.startsWith('#!/bin/sh\n'));
  assert.ok(sh.includes("exec '/opt/no de/node' '/home/o'\\''brien/loom/src/cli.mjs' \"$@\"\n"));
  assert.ok(shShim('C:\\Program Files\\nodejs\\node.exe', 'C:\\Loom', 'win32')
    .includes("exec 'C:/Program Files/nodejs/node.exe' 'C:/Loom/src/cli.mjs' \"$@\""), 'Git Bash gets forward slashes');

  const cmd = cmdShim('C:\\Program Files\\node%PATH%\\node.exe', 'C:\\R&D ^1\\100%\\Loom');
  assert.equal(cmd, '@rem ' + SHIM_MARKER + '\r\n@"C:\\Program Files\\node%%PATH%%\\node.exe" "C:\\R&D ^1\\100%%\\Loom\\src\\cli.mjs" %*\r\n');

  assert.equal(installCommand("/Apps/it's Loom", '/Apps/no de', 'darwin'), "'/Apps/no de' '/Apps/it'\\''s Loom/src/cli.mjs' install");
  assert.equal(installCommand("C:\\it's Loom\\app", 'C:\\Loom\\node.exe', 'win32'),
    "& 'C:\\Loom\\node.exe' 'C:\\it''s Loom\\app\\src\\cli.mjs' install", 'nothing but the command');
});

test('sh shim runs the CLI from a root whose path has spaces and quotes', { skip: windows && 'sh shim' }, context => {
  const root = join(scratchDir(context), "it's a root");
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src', 'cli.mjs'), 'console.log(JSON.stringify(process.argv.slice(2)))\n');
  const file = join(root, 'loom');
  writeFileSync(file, shShim(process.execPath, root, process.platform), { mode: 0o755 });
  const result = spawnSync(file, ['a b', "c'd", '$HOME'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), ['a b', "c'd", '$HOME']);
});

// ---- PATH and the registry ------------------------------------------------------------------

test('install, uninstall and the first setup start no other program, on this system or as Windows', context => {
  const dir = scratchDir(context);
  const calls = join(dir, 'calls');
  // Loaded before the code under test: every way to start a program is logged and fails.
  const watch = join(dir, 'watch.mjs');
  writeFileSync(watch, `import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { appendFileSync } from 'node:fs';
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
  cp[name] = program => { appendFileSync(${JSON.stringify(calls)}, name + ' ' + program + '\\n'); throw new Error('started ' + program); };
}
syncBuiltinESMExports();
`);
  const preload = ['--import', pathToFileURL(watch).href];
  const control = spawnSync(process.execPath, [...preload, '--input-type=module', '-e', "import { execFileSync } from 'node:child_process'; execFileSync('control');"]);
  assert.notEqual(control.status, 0);
  assert.equal(readFileSync(calls, 'utf8'), 'execFileSync control\n', 'the watch sees a start');
  rmSync(calls);

  const home = homeWith(context, '.claude');
  for (const args of [['install'], ['install'], ['install', '--no-path'], ['uninstall'], ['uninstall', '--no-path']]) {
    const result = loom(args, home, {}, preload);
    assert.equal(result.code, 0, args.join(' ') + ': ' + result.err);
  }
  const app = join(dir, 'app');
  mkdirSync(app);
  writeFileSync(join(app, 'packed.json'), JSON.stringify(packedManifest('win32')));
  const script = join(dir, 'as-windows.mjs');
  writeFileSync(script, `import { autoInstall, install, uninstall } from ${JSON.stringify(INSTALL_URL)};
const [root, app, home] = process.argv.slice(2);
const options = { root, home, platform: 'win32', env: {} };
const codes = [install(options).code, install(options).code, uninstall(options).code];
const first = autoInstall({ ...options, root: app, home: home + '-new', log() {} });
console.log(JSON.stringify([...codes, first.code]));
`);
  const asWindows = spawnSync(process.execPath, [...preload, script, ROOT, app, join(dir, 'win-home')], { cwd: dir, encoding: 'utf8' });
  assert.equal(asWindows.stdout, '[0,0,0,0]\n', asWindows.stderr);
  assert.ok(!existsSync(calls), existsSync(calls) ? readFileSync(calls, 'utf8') : '');
});

test('PATH is only read: the hint appears unless the bin folder is already there', context => {
  const home = homeWith(context);
  const bin = join(home, 'Loom', 'bin');
  const hint = (platform, env) => {
    const before = JSON.stringify(env);
    const result = install({ root: ROOT, platform, home, env, bin, skills: false });
    assert.equal(result.code, 0, result.lines.join('\n'));
    assert.equal(JSON.stringify(env), before);
    return result.lines.find(line => line.includes('is not on PATH')) ?? null;
  };
  const missing = hint('win32', {});
  assert.ok(missing.startsWith(bin + ' is not on PATH; add it to your user Path in Windows settings and open a new terminal'), missing);
  assert.ok(missing.endsWith("in PowerShell: & '" + join(bin, 'loom.cmd') + "' --help"), 'ends with the command alone: ' + missing);
  assert.ok(hint('win32', { Path: 'C:\\Tools;%LOCALAPPDATA%\\Loom\\bin' }), 'an unexpanded entry does not work, so it is not this folder');
  const mixed = bin.toUpperCase().replaceAll('/', '\\') + '\\';
  for (const env of [{ Path: 'C:\\Tools;' + mixed }, { PATH: bin + ';' + mixed + ';C:\\Tools' }]) assert.equal(hint('win32', env), null);

  assert.match(hint('linux', { PATH: '/usr/bin' }), /add it in your shell profile, e\.g\. export PATH=/);
  // A POSIX PATH cannot hold a folder with a colon, such as this test's C:\ folder on Windows.
  if (!bin.includes(':')) assert.equal(hint('linux', { PATH: '/usr/bin:' + bin + '/' }), null);
});

test('the Path marker of an earlier version: uninstall explains it and removes only the marker it knows', context => {
  const home = homeWith(context);
  const bin = join(home, 'Loom', 'bin');
  const marker = join(bin, '.loom-path-added');
  const options = { root: ROOT, platform: 'win32', home, env: { Path: bin }, bin, skills: false };
  install(options);
  assert.ok(!existsSync(marker), 'install no longer writes one');
  writeFileSync(marker, bin + '\n');
  install(options);
  assert.equal(readFileSync(marker, 'utf8'), bin + '\n', 'install leaves it');
  const removed = uninstall(options);
  assert.equal(removed.code, 0, removed.lines.join('\n'));
  assert.ok(removed.lines.some(line => line.startsWith('an earlier Loom added ' + bin + ' to your user Path; remove that entry')));
  assert.ok(!existsSync(marker) && !existsSync(join(bin, 'loom.cmd')));

  for (const put of [() => writeFileSync(marker, 'C:\\elsewhere\n'), () => mkdirSync(marker), () => symlinkSync(home, marker, linkType)]) {
    put();
    const before = snapshot(bin);
    const kept = uninstall(options);
    assert.equal(kept.code, 1);
    assert.deepEqual(kept.lines, ['skipped: ' + marker + ': not the marker Loom wrote']);
    assert.deepEqual(snapshot(bin), before);
    rmSync(marker, { recursive: true });
  }
});

// ---- install and uninstall ------------------------------------------------------------------

test('install puts a working shim and both skill links in a scratch home, then reports them current', context => {
  const home = homeWith(context, '.claude', '.codex');
  const bin = join(home, 'bin');
  const first = loom(['install', '--bin', bin], home);
  assert.equal(first.code, 0, first.out + first.err);
  const shim = join(bin, windows ? 'loom.cmd' : 'loom');
  assert.ok(readFileSync(shim, 'utf8').includes(SHIM_MARKER));
  if (!windows) assert.ok(statSync(shim).mode & 0o111, 'executable');
  if (windows) assert.ok(readFileSync(join(bin, 'loom'), 'utf8').includes(SHIM_MARKER), 'sh shim for Git Bash');
  for (const agent of ['.claude', '.codex']) {
    const link = join(home, agent, 'skills', 'loom');
    assert.ok(lstatSync(link).isSymbolicLink(), link + (windows ? ' (junction)' : ''));
    assert.ok(sameDir(link, SKILL));
    assert.ok(existsSync(join(link, 'SKILL.md')));
  }
  assert.match(first.out, /is not on PATH/);

  const help = runShim(bin);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /^Usage: loom/);

  const before = snapshot(home);
  const again = loom(['install', '--bin', bin, '--no-path'], home);
  assert.equal(again.code, 0, again.err);
  assert.equal(again.out.split('\n').filter(line => line.startsWith('already current')).length, windows ? 4 : 3);
  assert.deepEqual(snapshot(home), before, 'a second install changes nothing');
  assert.equal(loom(['install', '--bin', bin], home, { PATH: bin + delimiter + process.env.PATH }).out.includes('not on PATH'), false);

  const removed = loom(['uninstall', '--bin', bin], home);
  assert.equal(removed.code, 0, removed.err);
  assert.ok(!existsSync(shim));
  for (const agent of ['.claude', '.codex']) assert.ok(!existsSync(join(home, agent, 'skills', 'loom')));
  assert.ok(existsSync(join(home, '.claude', 'skills')), 'the skills folder stays');
});

test('install leaves foreign files, directories and links alone and exits 1', context => {
  const home = homeWith(context, '.claude', '.codex');
  const bin = join(home, 'bin');
  mkdirSync(bin);
  const shim = join(bin, windows ? 'loom.cmd' : 'loom');
  writeFileSync(shim, 'someone else\n');
  mkdirSync(join(home, '.claude', 'skills', 'loom'), { recursive: true });
  writeFileSync(join(home, '.claude', 'skills', 'loom', 'SKILL.md'), 'mine\n');
  const elsewhere = join(home, 'elsewhere');
  mkdirSync(elsewhere);
  mkdirSync(join(home, '.codex', 'skills'));
  symlinkSync(elsewhere, join(home, '.codex', 'skills', 'loom'), linkType);

  const result = loom(['install', '--bin', bin], home);
  assert.equal(result.code, 1);
  assert.equal(result.err.split('\n').filter(line => line.startsWith('skipped: ')).length, 3, result.err);
  assert.equal(readFileSync(shim, 'utf8'), 'someone else\n');
  assert.equal(readFileSync(join(home, '.claude', 'skills', 'loom', 'SKILL.md'), 'utf8'), 'mine\n');
  assert.ok(sameDir(join(home, '.codex', 'skills', 'loom'), elsewhere));

  const removed = loom(['uninstall', '--bin', bin], home);
  assert.equal(removed.code, 1, 'nothing of ours, three foreign things');
  assert.equal(readFileSync(shim, 'utf8'), 'someone else\n');
  assert.ok(existsSync(join(home, '.claude', 'skills', 'loom', 'SKILL.md')));
  assert.ok(sameDir(join(home, '.codex', 'skills', 'loom'), elsewhere));
});

test('a missing agent home is skipped without a conflict; an outdated link of ours is replaced', context => {
  const home = homeWith(context, '.claude');
  const bin = join(home, 'bin');
  const result = loom(['install', '--bin', bin], home);
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /not linked: .*\.codex.*does not exist/);
  assert.ok(!existsSync(join(home, '.codex')), 'the agent home is not created');

  // A link to another checkout's .agents/skills/loom is ours and moves to this checkout.
  const old = join(home, 'old-checkout', '.agents', 'skills', 'loom');
  mkdirSync(old, { recursive: true });
  const link = join(home, '.claude', 'skills', 'loom');
  loom(['uninstall', '--bin', bin], home);
  symlinkSync(old, link, linkType);
  const moved = loom(['install', '--bin', bin, '--no-skills'], home);
  assert.ok(sameDir(link, old), '--no-skills leaves links alone');
  assert.equal(moved.code, 0);
  assert.equal(loom(['install', '--bin', bin], home).code, 0);
  assert.ok(sameDir(link, SKILL));
});

test('Windows: loom.cmd runs, the skill junction comes and goes, and the registry Path stays', { skip: !windows && 'Windows only' }, context => {
  // Read only: the value as stored with its registry kind, or the error when there is none.
  const userPath = () => { const { status, stdout } = spawnSync('reg', ['query', 'HKCU\\Environment', '/v', 'Path'], { encoding: 'utf8' }); return { status, stdout }; };
  const before = userPath();
  const home = homeWith(context, '.claude');
  const bin = join(home, 'bin with space & 100%');
  const result = loom(['install', '--bin', bin], home);
  assert.equal(result.code, 0, result.err);
  assert.ok(existsSync(join(bin, 'loom.cmd')) && existsSync(join(bin, 'loom')));
  const help = runShim(bin);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /^Usage: loom/);
  const link = join(home, '.claude', 'skills', 'loom');
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.equal(resolve(readlinkSync(link).replace(/^\\\\\?\\/, '')).toLowerCase(), SKILL.toLowerCase());
  assert.equal(loom(['uninstall', '--bin', bin], home).code, 0);
  assert.ok(!existsSync(link));
  assert.ok(!existsSync(join(bin, 'loom.cmd')));
  assert.deepEqual(userPath(), before);
});

// ---- the packaged app's first setup ---------------------------------------------------------

test('the packaged app sets up on its first start only; a restart, a move and a new version change nothing', context => {
  const real = stateFile(homedir());
  const realBefore = existsSync(real) ? readFileSync(real, 'utf8') : null;
  const outer = scratchDir(context, 'loom-outer-');
  const home = join(outer, 'home');
  mkdirSync(join(home, '.claude'), { recursive: true });
  const seen = starter(home);

  assert.equal(packedInfo(ROOT), null, 'this checkout is not a packaged app');
  assert.equal(seen.start(ROOT), null);
  assert.deepEqual([seen.runs, Object.keys(snapshot(home))], [[], ['.claude']], 'a checkout never installs');

  const app = packagedApp(context);
  assert.equal(seen.start(app).code, 0, seen.log.join('\n'));
  assert.deepEqual(seen.runs, [app]);
  assert.equal(recorded(home), 'installed');
  const bin = defaultBin({ home, env: { LOCALAPPDATA: join(home, 'AppData', 'Local') } });
  assert.match(runShim(bin).stdout, /^Usage: loom/);
  assert.ok(sameDir(join(home, '.claude', 'skills', 'loom'), join(app, '.agents', 'skills', 'loom')));

  const before = snapshot(home);
  const logged = seen.log.length;
  assert.equal(seen.start(app), null, 'a restart');
  assert.equal(seen.log.length, logged, 'says nothing');
  writeFileSync(join(app, 'package.json'), '{"version":"99.0.0"}');
  assert.equal(seen.start(app), null, 'a new version in the same place');
  const moved = packagedApp(context, 'Moved Loom');
  assert.equal(seen.start(moved), null, 'a moved copy');
  assert.equal(seen.runs.length, 1);
  assert.deepEqual(snapshot(home), before);
  assert.ok(seen.log.at(-1).endsWith('the app was moved. To use this copy, ' + RUN + installCommand(moved)), seen.log.at(-1));

  // The command from the log, as a user would paste it, points everything at the moved copy.
  if (!windows) {
    const pasted = spawnSync('/bin/sh', ['-c', installCommand(moved)], { env: { HOME: home, PATH: process.env.PATH }, encoding: 'utf8' });
    assert.equal(pasted.status, 0, pasted.stderr);
    assert.ok(sameDir(join(home, '.claude', 'skills', 'loom'), join(moved, '.agents', 'skills', 'loom')));
    const now = seen.log.length;
    assert.equal(seen.start(moved), null);
    assert.equal(seen.log.length, now, 'nothing left to say');
  }
  assert.deepEqual(readdirSync(outer), ['home'], 'nothing is written beside the home');
  assert.equal(existsSync(real) ? readFileSync(real, 'utf8') : null, realBefore, 'the real home is not touched');
});

test('an install from before the state file is recorded and left as it is', context => {
  const app = packagedApp(context);
  const cases = {
    shim: (home, bin) => { mkdirSync(bin, { recursive: true }); writeFileSync(join(bin, 'loom'), shShim('/old/node', '/old/loom')); },
    'skill link': home => {
      mkdirSync(join(home, '.claude', 'skills'), { recursive: true });
      symlinkSync(join(home, 'gone', '.agents', 'skills', 'loom'), join(home, '.claude', 'skills', 'loom'), linkType);
    },
    'Path marker': (home, bin) => { mkdirSync(bin, { recursive: true }); writeFileSync(join(bin, '.loom-path-added'), bin + '\n'); },
  };
  for (const [name, put] of Object.entries(cases)) {
    const home = homeWith(context);
    const env = { LOCALAPPDATA: join(home, 'AppData', 'Local') };
    const platform = name === 'Path marker' ? 'win32' : process.platform;
    put(home, defaultBin({ platform, home, env }));
    const before = snapshot(home);
    const seen = starter(home, { platform, env });
    assert.equal(seen.start(app), null, name);
    assert.equal(seen.start(app), null, name);
    assert.deepEqual(seen.runs, [], name);
    assert.equal(recorded(home), 'existing', name);
    const after = snapshot(home);
    for (const path of Object.keys(before)) assert.equal(after[path], before[path], name + ': ' + path);
    assert.deepEqual(Object.keys(after).filter(path => !(path in before)), ['.loom', join('.loom', 'install-state.json')], name);
    if (name !== 'Path marker') assert.match(seen.log[0], /belongs to another copy of Loom.*To use this copy, run/, name);
  }
});

test('the log ends with the command alone; on Windows the shell is named before it', context => {
  const root = packagedApp(context, "it's Loom");
  const node = 'C:\\no de\\node.exe';
  const command = installCommand(root, node, 'win32');
  assert.ok(command.startsWith("& 'C:\\no de\\node.exe' '") && command.includes("it''s Loom") && command.endsWith("cli.mjs' install"), command);
  const env = home => ({ LOCALAPPDATA: join(home, 'AppData', 'Local') });
  const cases = {
    'To install, ': home => writeFileSync(stateFile(home), '{'),
    'To retry, ': home => writeFileSync(stateFile(home), '{"state":"started"}'),
    'To use this copy, ': home => {
      const bin = defaultBin({ platform: 'win32', home, env: env(home) });
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, 'loom.cmd'), cmdShim('C:\\old\\node.exe', 'C:\\old'));
    },
  };
  for (const [before, put] of Object.entries(cases)) {
    const home = homeWith(context, '.loom');
    put(home);
    const seen = starter(home, { platform: 'win32', node, env: env(home) });
    seen.start(root);
    assert.ok(seen.log.at(-1).endsWith(before + 'run in PowerShell: ' + command), seen.log.at(-1));
  }
});

test('an agent home that appears after the setup gets no link, only the command in the log', context => {
  const app = packagedApp(context);
  const home = homeWith(context, '.claude');
  const seen = starter(home);
  assert.equal(seen.start(app).code, 0);
  const told = () => { const from = seen.log.length; assert.equal(seen.start(app), null); return seen.log.slice(from); };
  assert.deepEqual(told(), []);

  mkdirSync(join(home, '.codex'));
  const before = snapshot(home);
  const lines = told();
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.ok(lines[0].includes(join(home, '.codex')) && !lines[0].includes(join(home, '.claude')), lines[0]);
  assert.ok(lines[0].endsWith(RUN + installCommand(app)), lines[0]);
  assert.deepEqual([seen.runs.length, snapshot(home)], [1, before], 'no second setup and no link');

  // Something else in its place is the user's; an explicit install would leave it too.
  mkdirSync(join(home, '.codex', 'skills', 'loom'), { recursive: true });
  assert.deepEqual(told(), []);
  rmSync(join(home, '.codex', 'skills'), { recursive: true });

  assert.equal(install({ root: app, home, env: { LOCALAPPDATA: join(home, 'AppData', 'Local') } }).code, 0);
  assert.ok(sameDir(join(home, '.codex', 'skills', 'loom'), join(app, '.agents', 'skills', 'loom')));
  assert.deepEqual(told(), [], 'done');

  // The same for an install from before the state file; after an uninstall nothing is said.
  rmSync(stateFile(home));
  rmSync(join(home, '.codex', 'skills', 'loom'));
  const older = told();
  assert.equal(recorded(home), 'existing');
  assert.ok(older.length === 1 && older[0].includes(join(home, '.codex')) && older[0].endsWith(RUN + installCommand(app)), older.join('\n'));
  assert.equal(loom(['uninstall'], home).code, 0);
  assert.deepEqual([told(), seen.runs.length], [[], 1]);
});

test('after an uninstall the app never sets up again; another --bin does not change the record', context => {
  const app = packagedApp(context);
  const home = homeWith(context, '.claude');
  const seen = starter(home);
  seen.start(app);
  assert.equal(loom(['uninstall'], home).code, 0);
  assert.equal(recorded(home), 'removed');
  const logged = seen.log.length;
  assert.equal(seen.start(app), null);
  assert.equal(seen.start(packagedApp(context, 'Moved Loom')), null);
  assert.deepEqual([seen.runs.length, seen.log.length], [1, logged]);
  assert.ok(!existsSync(join(home, '.claude', 'skills', 'loom')));

  assert.equal(loom(['install', '--no-skills', '--bin', join(home, 'trial')], home).code, 0);
  assert.equal(recorded(home), 'removed', 'a trial elsewhere is not the install');
  assert.equal(loom(['install'], home).code, 0);
  assert.equal(recorded(home), 'installed', 'an explicit install is');
  assert.equal(loom(['uninstall', '--bin', join(home, 'trial')], home).code, 0);
  assert.equal(recorded(home), 'installed');

  // Uninstalling before the first start counts too.
  const fresh = homeWith(context);
  assert.equal(loom(['uninstall'], fresh).code, 0);
  const later = starter(fresh);
  assert.equal(later.start(app), null);
  assert.deepEqual(later.runs, []);
});

test('a setup that fails is tried once, says how to retry, and an explicit install recovers', context => {
  const app = packagedApp(context);
  const retry = 'To retry, ' + RUN + installCommand(app);
  const home = homeWith(context);
  const bin = defaultBin({ home, env: { LOCALAPPDATA: join(home, 'AppData', 'Local') } });
  mkdirSync(bin, { recursive: true });
  const foreign = join(bin, windows ? 'loom.cmd' : 'loom');
  writeFileSync(foreign, 'someone else\n');
  const seen = starter(home);
  assert.equal(seen.start(app).code, 1);
  assert.equal(recorded(home), 'incomplete');
  assert.ok(seen.log.some(line => line.startsWith('Loom install: skipped: ' + foreign)), seen.log.join('\n'));
  assert.ok(seen.log.at(-1).endsWith(retry), seen.log.at(-1));
  assert.equal(seen.start(app), null);
  assert.equal(seen.runs.length, 1, 'no second attempt');
  assert.ok(seen.log.at(-1).endsWith('did not finish. ' + retry));
  assert.equal(readFileSync(foreign, 'utf8'), 'someone else\n');
  rmSync(foreign);
  assert.equal(loom(['install'], home).code, 0);
  assert.equal(recorded(home), 'installed');

  const broken = homeWith(context);
  let tries = 0;
  const failing = starter(broken, { run: () => { tries++; throw new Error('disk full'); } });
  assert.deepEqual(failing.start(app), { code: 1, lines: [] }, 'a failure never throws into the app start');
  assert.equal(failing.log.at(-1), 'Loom install failed: disk full. ' + retry);
  assert.equal(recorded(broken), 'incomplete');
  failing.start(app);
  assert.equal(tries, 1);

  // Stopped halfway: the claim is there, the result is not.
  const halfway = homeWith(context);
  mkdirSync(join(halfway, '.loom'));
  writeFileSync(stateFile(halfway), '{"state":"started"}\n');
  const resumed = starter(halfway);
  assert.equal(resumed.start(app), null);
  assert.deepEqual([resumed.runs.length, resumed.log.length], [0, 1]);
  assert.ok(resumed.log[0].endsWith(retry));
});

test('an unreadable state is reported and kept; only an explicit install replaces it', context => {
  const app = packagedApp(context);
  for (const text of ['', '{"state":', 'null', '{"state":"later-version"}']) {
    const home = homeWith(context);
    mkdirSync(join(home, '.loom'));
    writeFileSync(stateFile(home), text);
    const seen = starter(home);
    assert.equal(seen.start(app), null);
    assert.deepEqual(seen.runs, []);
    assert.ok(seen.log[0].startsWith('Loom install: cannot read ' + stateFile(home)), seen.log[0]);
    assert.ok(seen.log[0].endsWith('To install, ' + RUN + installCommand(app)));
    assert.equal(readFileSync(stateFile(home), 'utf8'), text);
    assert.equal(loom(['install'], home).code, 0);
    assert.equal(recorded(home), 'installed');
  }
  // Something that cannot be replaced: the install works, and says that it was not recorded.
  const home = homeWith(context);
  mkdirSync(stateFile(home), { recursive: true });
  writeFileSync(join(stateFile(home), 'keep'), 'mine\n');
  assert.equal(starter(home).start(app), null);
  const explicit = loom(['install'], home);
  assert.equal(explicit.code, 1);
  assert.match(explicit.err, /^skipped: .*install-state\.json: /);
  assert.deepEqual(readdirSync(join(home, '.loom')), ['install-state.json'], 'no temporary file left');
  assert.equal(readFileSync(join(stateFile(home), 'keep'), 'utf8'), 'mine\n');
});

test('apps started together set up once', async context => {
  const app = packagedApp(context);
  const home = homeWith(context);
  const script = join(scratchDir(context), 'start.mjs');
  writeFileSync(script, `import { autoInstall } from ${JSON.stringify(INSTALL_URL)};
const [root, home] = process.argv.slice(2);
const result = autoInstall({ root, home, env: {}, log: line => console.error(line) });
console.log(result ? 'ran ' + result.code : 'left');
`);
  const runs = await Promise.all(Array.from({ length: 6 }, () => new Promise(done => {
    const proc = spawn(process.execPath, [script, app, home], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    proc.stdout.on('data', data => { out += data; });
    proc.stderr.on('data', data => { err += data; });
    proc.on('close', () => done({ out: out.trim(), err }));
  })));
  assert.deepEqual(runs.map(run => run.out).sort(), ['left', 'left', 'left', 'left', 'left', 'ran 0'], JSON.stringify(runs));
  assert.ok(!runs.some(run => run.err.includes('cannot read')), 'a state file is never seen half written');
  assert.equal(recorded(home), 'installed');
});

// ---- what pack.mjs ships --------------------------------------------------------------------

test('the app ships the diagram renderer, its page and its licences', () => {
  const web = appSources().find(([source]) => source === 'web')[1];
  for (const file of ['diagram-frame.html', 'diagram-frame.js', join('lib', 'diagram.js')]) assert.ok(web(join(ROOT, 'web', file)), file);
  assert.ok(!web(join(ROOT, 'web', 'test')));
  const tiny = join(ROOT, 'node_modules', '@mermaid-js', 'tiny');
  const keep = packageFileFilter(tiny);
  for (const file of ['package.json', 'LICENSE', 'THIRD_PARTY_NOTICES', 'dist', join('dist', 'mermaid.tiny.js')]) {
    assert.ok(existsSync(join(tiny, file)) && keep(join(tiny, file)), file);
  }
  // One exact version, not a range: the settings of diagram-frame.js were checked with it.
  const { dependencies } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.equal(dependencies['@mermaid-js/tiny'], JSON.parse(readFileSync(join(tiny, 'package.json'), 'utf8')).version);
});

test('every relative link in the docs the app ships resolves inside the app', () => {
  const sources = appSources();
  const shipped = path => {
    const rel = relative(ROOT, path);
    return existsSync(path) && sources.some(([source, filter]) => (rel === source || rel.startsWith(source + sep))
      && (!filter || filter(path)));
  };
  const markdown = [];
  const walk = path => {
    if (!shipped(path)) return;
    if (statSync(path).isDirectory()) for (const name of readdirSync(path)) walk(join(path, name));
    else if (path.endsWith('.md')) markdown.push(path);
  };
  for (const [source] of sources) walk(join(ROOT, source));
  assert.ok(markdown.includes(join(ROOT, 'README.md')) && markdown.includes(join(SKILL, 'SKILL.md')));
  const slug = text => text.trim().toLowerCase().replace(/`/g, '').replace(/[^\p{L}\p{N} _-]/gu, '').replace(/ /g, '-');
  const headings = file => readFileSync(file, 'utf8').split('\n').filter(line => /^#{1,6} /.test(line))
    .map(line => slug(line.replace(/^#+ /, '')));
  const broken = [];
  for (const file of markdown) {
    const text = readFileSync(file, 'utf8').replace(/```[\s\S]*?```/g, '');
    for (const [, target] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^[a-z]+:/.test(target)) continue;
      const [path, anchor] = target.split('#');
      const full = path ? resolve(dirname(file), path) : file;
      if (!shipped(full)) broken.push(relative(ROOT, file) + ' -> ' + target + ' (not in the app)');
      else if (anchor && full.endsWith('.md') && !headings(full).includes(anchor)) broken.push(relative(ROOT, file) + ' -> ' + target + ' (no heading)');
    }
  }
  assert.deepEqual(broken, []);
});

test('pack ships the loom skill and marks the app as packaged', context => {
  const sources = appSources().map(([rel]) => rel);
  assert.ok(sources.includes(join('.agents', 'skills', 'loom')));
  assert.ok(sources.includes('README.md'), 'the skill links to ../../../README.md inside the app');
  assert.ok(existsSync(join(ROOT, '.agents', 'skills', 'loom', '..', '..', '..', 'README.md')));
  assert.deepEqual(packedManifest('darwin'), { platform: 'darwin', launcher: join('..', '..', '..') });
  assert.deepEqual(packedManifest('win32'), { platform: 'win32', launcher: join('..', 'Loom.cmd') });
  assert.deepEqual(packedManifest('linux'), { platform: 'linux', launcher: join('..', 'loom-app') });
  assert.deepEqual(packedInfo(packagedApp(context)), packedManifest());
});
