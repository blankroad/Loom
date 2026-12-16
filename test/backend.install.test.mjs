// `loom install` / `uninstall`, the packaged app's automatic install, and what pack.mjs ships.
// Every install runs with a scratch home and bin folder and --no-path (or a fake user Path), so
// no real ~/.local/bin, ~/.claude, ~/.codex or Windows registry value is touched.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { test } from 'node:test';

import { appSources, packedManifest } from '../desktop/pack.mjs';
import {
  autoInstall, cmdShim, getUserPathCommand, install, packedInfo, parseUserPath, runPowershell, SHIM_MARKER, setUserPathCommand,
  shShim, uninstall, userPathUpdate,
} from '../src/install.mjs';
import { ROOT, scratchDir, windows } from './backend-support.mjs';

const SKILL = join(ROOT, '.agents', 'skills', 'loom');

// The real CLI in a child process, with a scratch home: os.homedir() follows HOME/USERPROFILE.
function loom(args, home, extra = {}) {
  // One PATH entry whatever its case (Windows names it Path).
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'PATH'));
  Object.assign(env, { HOME: home, USERPROFILE: home, PATH: process.env.PATH, ...extra });
  for (const name of ['LOOM_URL', 'LOOM_AGENT_TOKEN', 'LOOM_AGENT']) delete env[name];
  const result = spawnSync(process.execPath, [join(ROOT, 'src', 'cli.mjs'), ...args], { env, encoding: 'utf8' });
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

test('shim text: marker, quoting for sh and cmd', () => {
  const sh = shShim("/opt/no de/node", "/home/o'brien/loom", 'linux');
  assert.equal(sh.split('\n')[1], '# ' + SHIM_MARKER);
  assert.ok(sh.startsWith('#!/bin/sh\n'));
  assert.ok(sh.includes("exec '/opt/no de/node' '/home/o'\\''brien/loom/src/cli.mjs' \"$@\"\n"));
  assert.ok(shShim('C:\\Program Files\\nodejs\\node.exe', 'C:\\Loom', 'win32')
    .includes("exec 'C:/Program Files/nodejs/node.exe' 'C:/Loom/src/cli.mjs' \"$@\""), 'Git Bash gets forward slashes');

  const cmd = cmdShim('C:\\Program Files\\node%PATH%\\node.exe', 'C:\\R&D ^1\\100%\\Loom');
  assert.equal(cmd, '@rem ' + SHIM_MARKER + '\r\n@"C:\\Program Files\\node%%PATH%%\\node.exe" "C:\\R&D ^1\\100%%\\Loom\\src\\cli.mjs" %*\r\n');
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

test('user Path updates keep other entries, never duplicate, and remove only ours', () => {
  const bin = 'C:\\Users\\u\\AppData\\Local\\Loom\\bin';
  assert.equal(userPathUpdate('', bin, 'add'), bin);
  assert.equal(userPathUpdate(null, bin, 'add'), bin);
  assert.equal(userPathUpdate('C:\\a;%USERPROFILE%\\b', bin, 'add'), 'C:\\a;%USERPROFILE%\\b;' + bin);
  assert.equal(userPathUpdate('C:\\a;' + bin.toUpperCase() + '\\;C:\\b', bin, 'add'), null, 'already there (case, trailing slash)');
  assert.equal(userPathUpdate('C:\\a;' + bin + ';C:\\b;' + bin + '\\', bin, 'remove'), 'C:\\a;C:\\b');
  assert.equal(userPathUpdate('C:\\a;C:\\b', bin, 'remove'), null);
  assert.equal(userPathUpdate('C:\\a;;C:\\b', bin, 'add'), 'C:\\a;C:\\b;' + bin, 'empty entries are dropped');
  // An entry that expands to the bin folder is the same folder: no duplicate. Names ignore case.
  const env = { localappdata: 'C:\\Users\\u\\AppData\\Local' };
  assert.equal(userPathUpdate('%USERPROFILE%\\go\\bin;%LOCALAPPDATA%\\Loom\\bin', bin, 'add', env), null);
  assert.equal(userPathUpdate('%NOPE%\\Loom\\bin', bin, 'add', env), '%NOPE%\\Loom\\bin;' + bin, 'an unknown name stays literal');
  assert.equal(userPathUpdate('%LOCALAPPDATA%\\Loom\\bin;' + bin, bin, 'remove', env), '%LOCALAPPDATA%\\Loom\\bin',
    'remove takes only the literal entry install wrote');
});

// The PowerShell script inside -EncodedCommand (UTF-16LE base64), so no command-line quoting applies.
const script = args => {
  assert.deepEqual(args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-EncodedCommand']);
  return Buffer.from(args[3], 'base64').toString('utf16le');
};

test('the user Path is read raw with its kind and written back with the same kind', () => {
  const read = script(getUserPathCommand());
  assert.match(read, /DoNotExpandEnvironmentNames/, 'the raw text, %VAR% kept');
  assert.match(read, /GetValueKind\('Path'\)/);
  assert.match(read, /ConvertTo-Json/);
  assert.deepEqual(parseUserPath('{"kind":"ExpandString","value":"%USERPROFILE%\\\\go\\\\bin;C:\\\\T"}\r\n'),
    { value: '%USERPROFILE%\\go\\bin;C:\\T', kind: 'ExpandString' });
  assert.deepEqual(parseUserPath('{"kind":null,"value":null}'), { value: '', kind: null }, 'no user Path yet');
  assert.deepEqual(parseUserPath(''), { value: '', kind: null });

  const value = "%USERPROFILE%\\it's;C:\\Loom\\bin";
  const expand = script(setUserPathCommand(value, 'ExpandString'));
  assert.ok(expand.includes("'%USERPROFILE%\\it''s;C:\\Loom\\bin'"), expand);
  assert.match(expand, /SetValue\('Path', .*\[Microsoft\.Win32\.RegistryValueKind\]::ExpandString\)/);
  assert.match(expand, /SendMessageTimeout/, 'new processes are told the environment changed');
  assert.match(expand, /'Environment'/);
  assert.doesNotMatch(expand, /SetEnvironmentVariable/, 'that API would store REG_SZ');
  for (const kind of ['String', null]) {
    const plain = script(setUserPathCommand('C:\\a;C:\\Loom\\bin', kind));
    assert.match(plain, /^try \{ \[Environment\]::SetEnvironmentVariable\('Path', 'C:\\a;C:\\Loom\\bin', 'User'\)$/m);
    assert.doesNotMatch(plain, /RegistryValueKind/);
  }
});

test('Windows install keeps an expandable user Path expandable and its %VAR% entries as written', context => {
  const home = homeWith(context);
  const bin = join(home, 'Loom', 'bin');
  let stored = { value: '%USERPROFILE%\\go\\bin;C:\\Tools', kind: 'ExpandString' };
  const writes = [];
  const userPath = { get: () => stored, set: (value, kind) => { writes.push([value, kind]); stored = { value, kind }; } };
  const options = { root: ROOT, platform: 'win32', home, env: {}, bin, skills: false, userPath };
  assert.equal(install(options).code, 0);
  assert.deepEqual(writes, [['%USERPROFILE%\\go\\bin;C:\\Tools;' + bin, 'ExpandString']]);
  assert.equal(uninstall(options).code, 0);
  assert.deepEqual(writes[1], ['%USERPROFILE%\\go\\bin;C:\\Tools', 'ExpandString']);

  stored = { value: 'C:\\Tools', kind: 'String' };
  install(options);
  assert.deepEqual(writes[2], ['C:\\Tools;' + bin, 'String'], 'a plain REG_SZ Path stays plain');
  uninstall(options);

  // The bin folder written as %LOCALAPPDATA%\Loom\bin is already there: nothing is written.
  const local = homeWith(context);
  const localBin = join(local, 'AppData', 'Local', 'Loom', 'bin');
  stored = { value: '%LOCALAPPDATA%\\Loom\\bin', kind: 'ExpandString' };
  const count = writes.length;
  const again = install({ ...options, home: local, bin: localBin, env: { LOCALAPPDATA: join(local, 'AppData', 'Local') } });
  assert.equal(again.code, 0, again.lines.join('\n'));
  assert.equal(writes.length, count, 'no duplicate of the expanded entry');
  assert.ok(again.lines.some(line => line.startsWith('already on the user Path')));
});

test('a %VAR% entry counts as the bin folder only in an expandable Path; in a REG_SZ Path it is literal', context => {
  const home = homeWith(context);
  const local = join(home, 'AppData', 'Local');
  const bin = join(local, 'Loom', 'bin');
  const raw = '%LOCALAPPDATA%\\Loom\\bin;C:\\Tools';
  for (const kind of ['String', 'ExpandString']) {
    const writes = [];
    const userPath = { get: () => ({ value: raw, kind }), set: (value, written) => { writes.push([value, written]); } };
    const result = install({ root: ROOT, platform: 'win32', home, env: { LOCALAPPDATA: local }, bin, skills: false, userPath });
    assert.equal(result.code, 0, result.lines.join('\n'));
    if (kind === 'String') {
      // Windows never expands a REG_SZ Path, so the literal is not this folder: add the real path.
      assert.deepEqual(writes, [[raw + ';' + bin, 'String']]);
      assert.ok(result.lines.some(line => line.startsWith('added to the user Path')));
    } else {
      assert.deepEqual(writes, [], 'the expandable entry already is this folder');
      assert.ok(result.lines.some(line => line.startsWith('already on the user Path')));
    }
    uninstall({ root: ROOT, platform: 'win32', home, env: {}, bin, path: false });
  }
});

test('a failed Path write is reported, exits 1, and leaves no marker', context => {
  const home = homeWith(context);
  const bin = join(home, 'Loom', 'bin');
  const userPath = { get: () => ({ value: 'C:\\Tools', kind: 'ExpandString' }), set: () => { throw new Error('powershell: Cannot write the user Path: denied'); } };
  const result = install({ root: ROOT, platform: 'win32', home, env: {}, bin, skills: false, userPath });
  assert.equal(result.code, 1);
  assert.ok(result.lines.includes('skipped: user Path: powershell: Cannot write the user Path: denied'), result.lines.join('\n'));
  assert.ok(!result.lines.some(line => line.startsWith('added to the user Path')));
  assert.ok(!existsSync(join(bin, '.loom-path-added')), 'no marker: uninstall must not remove an entry it never added');

  // The PowerShell runner turns a non-zero exit into an error carrying the script's stderr line.
  assert.throws(() => runPowershell(['-e', "process.stderr.write('Cannot write the user Path: denied\\n'); process.exit(1)"], process.execPath),
    /^Error: powershell: Cannot write the user Path: denied$/);
  assert.equal(runPowershell(['-e', "process.stdout.write('{}')"], process.execPath), '{}');
});

test('the Path scripts stop with exit 1 on a failed write, before any change notice', () => {
  for (const kind of ['ExpandString', 'String']) {
    const text = script(setUserPathCommand('C:\\a', kind));
    assert.match(text, /^\$ErrorActionPreference = 'Stop'$/m);
    const write = text.indexOf(kind === 'ExpandString' ? '$key.SetValue(' : 'SetEnvironmentVariable(');
    const fail = text.indexOf('exit 1');
    assert.ok(text.lastIndexOf('try {', write) !== -1 && write < fail, 'the write is inside a try whose catch exits 1');
    if (kind === 'ExpandString') {
      assert.ok(fail < text.indexOf('Add-Type'), 'a failed write never reaches the change notice');
      // A failed notice after a good write is only a warning: the value is stored.
      assert.doesNotMatch(text.slice(text.indexOf('Add-Type')), /exit 1/);
    }
  }
  assert.match(script(getUserPathCommand()), /^\$ErrorActionPreference = 'Stop'$/m);
  assert.match(script(getUserPathCommand()), /exit 1/);
});

test('Windows install adds the bin folder to the user Path once and uninstall removes only that entry', context => {
  // Runs on every platform: the Path is a fake, and junctions are plain links outside Windows.
  const home = homeWith(context);
  const bin = join(home, 'Loom', 'bin');
  let value = 'C:\\Tools;%USERPROFILE%\\go\\bin';
  const writes = [];
  const userPath = { get: () => ({ value, kind: 'String' }), set: next => { writes.push(next); value = next; } };
  const options = { root: ROOT, platform: 'win32', home, env: {}, bin, skills: false, userPath };
  const first = install(options);
  assert.equal(first.code, 0, first.lines.join('\n'));
  assert.equal(value, 'C:\\Tools;%USERPROFILE%\\go\\bin;' + bin);
  assert.ok(first.lines.some(line => /added to the user Path.*new terminal/.test(line)));
  assert.ok(existsSync(join(bin, 'loom.cmd')) && existsSync(join(bin, 'loom')));
  assert.equal(install(options).code, 0);
  assert.equal(writes.length, 1, 'no second write, no duplicate');
  assert.equal(install({ ...options, path: false }).code, 0);
  assert.equal(writes.length, 1, '--no-path never writes');

  value = 'C:\\Mine;' + value;
  const removed = uninstall(options);
  assert.equal(removed.code, 0, removed.lines.join('\n'));
  assert.equal(value, 'C:\\Mine;C:\\Tools;%USERPROFILE%\\go\\bin');
  assert.ok(!existsSync(join(bin, 'loom.cmd')) && !existsSync(join(bin, 'loom')));

  // A Path entry the user had before install is theirs: uninstall leaves it.
  const own = homeWith(context);
  const ownBin = join(own, 'bin');
  value = 'C:\\Tools;' + ownBin;
  install({ ...options, home: own, bin: ownBin });
  uninstall({ ...options, home: own, bin: ownBin });
  assert.equal(value, 'C:\\Tools;' + ownBin);
});

test('install puts a working shim and both skill links in a scratch home, then reports them current', context => {
  const home = homeWith(context, '.claude', '.codex');
  const bin = join(home, 'bin');
  const first = loom(['install', '--bin', bin, '--no-path'], home);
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

  const again = loom(['install', '--bin', bin, '--no-path'], home);
  assert.equal(again.code, 0, again.err);
  assert.equal(again.out.split('\n').filter(line => line.startsWith('already current')).length, windows ? 4 : 3);
  assert.equal(loom(['install', '--bin', bin, '--no-path'], home, { PATH: bin + (windows ? ';' : ':') + process.env.PATH }).out
    .includes('not on PATH'), false);

  const removed = loom(['uninstall', '--bin', bin, '--no-path'], home);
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
  symlinkSync(elsewhere, join(home, '.codex', 'skills', 'loom'), windows ? 'junction' : 'dir');

  const result = loom(['install', '--bin', bin, '--no-path'], home);
  assert.equal(result.code, 1);
  assert.equal(result.err.split('\n').filter(line => line.startsWith('skipped: ')).length, 3, result.err);
  assert.equal(readFileSync(shim, 'utf8'), 'someone else\n');
  assert.equal(readFileSync(join(home, '.claude', 'skills', 'loom', 'SKILL.md'), 'utf8'), 'mine\n');
  assert.ok(sameDir(join(home, '.codex', 'skills', 'loom'), elsewhere));

  const removed = loom(['uninstall', '--bin', bin, '--no-path'], home);
  assert.equal(removed.code, 1, 'nothing of ours, three foreign things');
  assert.equal(readFileSync(shim, 'utf8'), 'someone else\n');
  assert.ok(existsSync(join(home, '.claude', 'skills', 'loom', 'SKILL.md')));
  assert.ok(sameDir(join(home, '.codex', 'skills', 'loom'), elsewhere));
});

test('a missing agent home is skipped without a conflict; an outdated link of ours is replaced', context => {
  const home = homeWith(context, '.claude');
  const bin = join(home, 'bin');
  const result = loom(['install', '--bin', bin, '--no-path'], home);
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /not linked: .*\.codex.*does not exist/);
  assert.ok(!existsSync(join(home, '.codex')), 'the agent home is not created');

  // A link to another checkout's .agents/skills/loom is ours and moves to this checkout.
  const old = join(home, 'old-checkout', '.agents', 'skills', 'loom');
  mkdirSync(old, { recursive: true });
  const link = join(home, '.claude', 'skills', 'loom');
  loom(['uninstall', '--bin', bin, '--no-path'], home);
  symlinkSync(old, link, windows ? 'junction' : 'dir');
  const moved = loom(['install', '--bin', bin, '--no-path', '--no-skills'], home);
  assert.ok(sameDir(link, old), '--no-skills leaves links alone');
  assert.equal(moved.code, 0);
  assert.equal(loom(['install', '--bin', bin, '--no-path'], home).code, 0);
  assert.ok(sameDir(link, SKILL));
});

test('Windows: loom.cmd runs, and the skill junction is created and removed', { skip: !windows && 'Windows only' }, context => {
  const home = homeWith(context, '.claude');
  const bin = join(home, 'bin with space & 100%');
  const result = loom(['install', '--no-path', '--bin', bin], home);
  assert.equal(result.code, 0, result.err);
  assert.ok(existsSync(join(bin, 'loom.cmd')) && existsSync(join(bin, 'loom')));
  const help = runShim(bin);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /^Usage: loom/);
  const link = join(home, '.claude', 'skills', 'loom');
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.equal(resolve(readlinkSync(link).replace(/^\\\\\?\\/, '')).toLowerCase(), SKILL.toLowerCase());
  assert.equal(loom(['uninstall', '--no-path', '--bin', bin], home).code, 0);
  assert.ok(!existsSync(link));
  assert.ok(!existsSync(join(bin, 'loom.cmd')));
});

test('the packaged app installs once per start; a checkout never does', context => {
  const calls = [];
  const run = options => { calls.push(options); return { code: 0, lines: ['installed: /x/loom', 'already current: /y'] }; };
  const logged = [];
  assert.equal(packedInfo(ROOT), null, 'this checkout is not a packaged app');
  assert.equal(autoInstall({ root: ROOT, run, log: line => logged.push(line) }), null);
  assert.deepEqual(calls, []);

  const app = scratchDir(context, 'loom-app-');
  writeFileSync(join(app, 'packed.json'), JSON.stringify(packedManifest('darwin')));
  assert.deepEqual(packedInfo(app), { platform: 'darwin', launcher: join('..', '..', '..') });
  assert.equal(autoInstall({ root: app, run, log: line => logged.push(line) }).code, 0);
  assert.deepEqual(calls, [{ root: app }]);
  assert.deepEqual(logged, ['Loom install: installed: /x/loom'], 'quiet: only changes are logged');

  const failing = autoInstall({ root: app, run: () => { throw new Error('disk full'); }, log: line => logged.push(line) });
  assert.equal(failing.code, 1, 'a failure never throws into the app start');
  assert.equal(logged.at(-1), 'Loom install failed: disk full');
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

test('pack ships the loom skill and marks the app as packaged', () => {
  const sources = appSources().map(([rel]) => rel);
  assert.ok(sources.includes(join('.agents', 'skills', 'loom')));
  assert.ok(sources.includes('README.md'), 'the skill links to ../../../README.md inside the app');
  assert.ok(existsSync(join(ROOT, '.agents', 'skills', 'loom', '..', '..', '..', 'README.md')));
  assert.deepEqual(packedManifest('darwin'), { platform: 'darwin', launcher: join('..', '..', '..') });
  assert.deepEqual(packedManifest('win32'), { platform: 'win32', launcher: join('..', 'Loom.cmd') });
  assert.deepEqual(packedManifest('linux'), { platform: 'linux', launcher: join('..', 'loom-app') });
});
