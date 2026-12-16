// `loom install` / `loom uninstall`: put a `loom` command on the PATH and link the loom skill
// into the agents' global skill folders, from a checkout or from the packaged app.
//
//   Command shim   POSIX: <bin, default ~/.local/bin>/loom, a sh script.
//                  Windows: <bin, default %LOCALAPPDATA%\Loom\bin>\loom.cmd, plus an
//                  extensionless sh `loom` for Git Bash/MSYS.
//                  Each starts this Node with <root>/src/cli.mjs and carries the marker
//                  "loom-cli-shim v1" on its second line (first on Windows .cmd).
//   Skill links    ~/.claude/skills/loom and ~/.codex/skills/loom -> <root>/.agents/skills/loom
//                  (a symbolic link; a directory junction on Windows, which needs no privilege).
//                  An agent home folder that does not exist is skipped, not created.
//   PATH           Windows only: the bin folder is added to the user Path (HKCU\Environment)
//                  unless --no-path, and uninstall removes the entry only if install added it.
//                  The Path is read as written (%VAR% unexpanded) and written back with its
//                  registry kind, so other entries keep their text and expansion.
//                  POSIX PATH is never changed; install prints a hint instead.
//
// Only our own shims (marker) and our own links (to .../.agents/skills/loom) are replaced or
// removed. Anything else is left alone and reported as skipped, and then the exit status is 1.

import { execFileSync } from 'node:child_process';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, posix, resolve, win32 } from 'node:path';

export const SHIM_MARKER = 'loom-cli-shim v1';
const PATH_MARKER = '.loom-path-added';
const SKILL_HOMES = ['.claude', '.codex'];

const quoteSh = text => "'" + text.replaceAll("'", "'\\''") + "'";
// Inside double quotes cmd.exe takes & ^ | < > literally; only % still expands (doubled in a
// batch file). Windows paths cannot contain a double quote.
const quoteCmd = text => '"' + text.replaceAll('%', '%%') + '"';

/** POSIX sh shim. On Windows (Git Bash) the paths use forward slashes. */
export function shShim(node, root, platform = process.platform) {
  const path = platform === 'win32' ? text => text.replaceAll('\\', '/') : text => text;
  const cli = platform === 'win32' ? win32.join(root, 'src', 'cli.mjs') : posix.join(root, 'src', 'cli.mjs');
  return '#!/bin/sh\n# ' + SHIM_MARKER + '\nexec ' + quoteSh(path(node)) + ' ' + quoteSh(path(cli)) + ' "$@"\n';
}

/** Windows cmd shim. */
export function cmdShim(node, root) {
  return '@rem ' + SHIM_MARKER + '\r\n@' + quoteCmd(node) + ' ' + quoteCmd(win32.join(root, 'src', 'cli.mjs')) + ' %*\r\n';
}

function lstat(path) {
  try { return lstatSync(path); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

const ours = text => text.split(/\r?\n/, 2).some(line => line.includes(SHIM_MARKER));

// ---- user Path on Windows -------------------------------------------------------------------

// Windows takes / and \ alike and ignores case.
const normalEntry = entry => entry.trim().replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase();

/** %NAME% references expanded from env (names without case, as Windows does); unknown ones stay. */
function expandEntry(entry, env) {
  return entry.replace(/%([^%;]+)%/g, (whole, name) => {
    const key = Object.keys(env).find(candidate => candidate.toLowerCase() === name.toLowerCase());
    return key === undefined ? whole : env[key];
  });
}

/**
 * The user Path with `bin` added or removed, or null when it would not change. Other entries are
 * kept exactly as written (%VAR% included), in order; entries compare without case or trailing
 * slash. Adding also counts an entry that expands to `bin` (with env) as present. Removing takes
 * only the literal entry install wrote.
 */
export function userPathUpdate(current, bin, action, env = {}) {
  const entries = (current ?? '').split(';').filter(entry => entry !== '');
  const target = normalEntry(bin);
  if (action === 'add') {
    return entries.some(entry => normalEntry(expandEntry(entry, env)) === target) ? null : [...entries, bin].join(';');
  }
  if (action === 'remove') {
    return entries.some(entry => normalEntry(entry) === target) ? entries.filter(entry => normalEntry(entry) !== target).join(';') : null;
  }
  throw new Error('action must be add or remove');
}

const quotePs = text => "'" + text.replaceAll("'", "''") + "'";
// -EncodedCommand (UTF-16LE base64) carries the script past command-line quoting unchanged.
const powershell = text => ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(text, 'utf16le').toString('base64')];

/**
 * powershell arguments that print the user Path as written, with %VAR% unexpanded, and its
 * registry kind: {"kind":"ExpandString"|"String"|null,"value":"…"|null}.
 */
export function getUserPathCommand() {
  return powershell([
    "$ErrorActionPreference = 'Stop'",
    'try {',
    '  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    "  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')",
    '  $kind = $null; $value = $null',
    "  if ($key -ne $null -and $key.GetValue('Path') -ne $null) {",
    "    $kind = [string]$key.GetValueKind('Path')",
    "    $value = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)",
    '  }',
    '  [pscustomobject]@{ kind = $kind; value = $value } | ConvertTo-Json -Compress',
    "} catch { [Console]::Error.WriteLine('Cannot read the user Path: ' + $_.Exception.Message); exit 1 }",
  ].join('\n'));
}

/**
 * powershell arguments that set the user Path. An expandable (REG_EXPAND_SZ) Path is written back
 * as one through the registry, then new processes are told the environment changed (the
 * broadcast SetEnvironmentVariable would send, which itself would store REG_SZ). Otherwise
 * SetEnvironmentVariable writes it and broadcasts. A failed write exits 1 with the reason on
 * stderr before any notice; a failed notice after a good write is only a warning.
 */
export function setUserPathCommand(value, kind = null) {
  const failed = "} catch { [Console]::Error.WriteLine('Cannot write the user Path: ' + $_.Exception.Message); exit 1 }";
  if (kind !== 'ExpandString') {
    return powershell([
      "$ErrorActionPreference = 'Stop'",
      "try { [Environment]::SetEnvironmentVariable('Path', " + quotePs(value) + ", 'User')",
      failed,
    ].join('\n'));
  }
  return powershell([
    "$ErrorActionPreference = 'Stop'",
    'try {',
    "  $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')",
    "  $key.SetValue('Path', " + quotePs(value) + ', [Microsoft.Win32.RegistryValueKind]::ExpandString)',
    '  $key.Close()',
    failed,
    'try {',
    "  Add-Type -Namespace LoomInstall -Name Native -MemberDefinition '[DllImport(\"user32.dll\", CharSet = CharSet.Unicode)] "
      + "public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint msg, UIntPtr wParam, string lParam, uint flags, uint timeout, out UIntPtr result);'",
    '  $result = [UIntPtr]::Zero',
    "  [void][LoomInstall.Native]::SendMessageTimeout([IntPtr]0xffff, 0x1A, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$result)",
    "} catch { [Console]::Error.WriteLine('The user Path is written; new terminals may not see it until you sign in again: ' + $_.Exception.Message) }",
  ].join('\n'));
}

/** The reader's output: { value, kind }, kind 'String', 'ExpandString' or null when unset. */
export function parseUserPath(text) {
  const parsed = text.trim() ? JSON.parse(text) : {};
  return { value: typeof parsed.value === 'string' ? parsed.value : '', kind: typeof parsed.kind === 'string' ? parsed.kind : null };
}

/**
 * Run powershell (exe for tests) and return its stdout. A non-zero exit throws
 * "powershell: <first stderr line>", so a failed write never counts as done.
 */
export function runPowershell(args, exe = 'powershell.exe') {
  try {
    return execFileSync(exe, args, { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    const reason = String(error.stderr ?? '').trim().split(/\r?\n/)[0] || error.code || 'exit ' + error.status;
    throw new Error('powershell: ' + reason);
  }
}

/** The real user Path (HKCU\Environment). Tests pass a fake with the same get/set shape. */
export const windowsUserPath = {
  get: () => parseUserPath(runPowershell(getUserPathCommand())),
  set: (value, kind) => { runPowershell(setUserPathCommand(value, kind)); },
};

// ---- install / uninstall --------------------------------------------------------------------

export function defaultBin({ platform = process.platform, home = homedir(), env = process.env } = {}) {
  if (platform === 'win32') return win32.join(env.LOCALAPPDATA || win32.join(home, 'AppData', 'Local'), 'Loom', 'bin');
  return join(home, '.local', 'bin');
}

function shims({ platform, bin, node, root }) {
  const list = [{ path: join(bin, 'loom'), text: shShim(node, root, platform) }];
  if (platform === 'win32') list.unshift({ path: join(bin, 'loom.cmd'), text: cmdShim(node, root) });
  return list;
}

function linkTarget(link) {
  let target = readlinkSync(link);
  if (target.startsWith('\\\\?\\')) target = target.slice(4); // junction targets on Windows
  return resolve(link, '..', target);
}

function skillLinkIsOurs(link, platform) {
  const target = linkTarget(link).replaceAll('\\', '/');
  const tail = '/.agents/skills/loom';
  return platform === 'win32' ? target.toLowerCase().endsWith(tail) : target.endsWith(tail);
}

const samePath = (a, b, platform) => (platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

function onPath(bin, env, platform) {
  const delimiter = platform === 'win32' ? ';' : ':';
  const want = platform === 'win32' ? normalEntry(bin) : bin.replace(/\/+$/, '');
  return (env.PATH ?? env.Path ?? '').split(delimiter).some(entry => (platform === 'win32' ? normalEntry(entry)
    : entry.replace(/\/+$/, '')) === want);
}

/**
 * Install. Returns { code, lines }: code 0 when everything is installed or already current,
 * 1 when anything was skipped because it is not ours (or failed).
 */
export function install({
  root, node = process.execPath, platform = process.platform, home = homedir(), env = process.env, bin,
  skills = true, path = true, userPath = windowsUserPath,
} = {}) {
  const lines = [];
  let code = 0;
  const skip = (target, reason) => { lines.push('skipped: ' + target + ': ' + reason); code = 1; };
  bin = resolve(bin ?? defaultBin({ platform, home, env }));
  root = resolve(root);

  mkdirSync(bin, { recursive: true });
  for (const shim of shims({ platform, bin, node, root })) {
    const info = lstat(shim.path);
    if (info && (!info.isFile() || !ours(readFileSync(shim.path, 'utf8')))) {
      skip(shim.path, info.isFile() ? 'not a Loom shim (no "' + SHIM_MARKER + '" marker)' : 'not a regular file');
      continue;
    }
    if (info && readFileSync(shim.path, 'utf8') === shim.text) {
      if (platform !== 'win32') chmodSync(shim.path, 0o755);
      lines.push('already current: ' + shim.path);
      continue;
    }
    const temporary = shim.path + '.' + process.pid + '.tmp';
    writeFileSync(temporary, shim.text, { mode: 0o755 });
    if (platform !== 'win32') chmodSync(temporary, 0o755);
    renameSync(temporary, shim.path);
    lines.push((info ? 'updated: ' : 'installed: ') + shim.path);
  }

  if (skills) {
    const target = join(root, '.agents', 'skills', 'loom');
    for (const name of SKILL_HOMES) {
      const agentHome = join(home, name);
      const link = join(agentHome, 'skills', 'loom');
      if (!existsSync(agentHome)) { lines.push('not linked: ' + link + ' (' + agentHome + ' does not exist)'); continue; }
      if (!existsSync(join(target, 'SKILL.md'))) { skip(link, target + ' has no SKILL.md'); continue; }
      const info = lstat(link);
      if (info && !info.isSymbolicLink()) { skip(link, 'a real ' + (info.isDirectory() ? 'directory' : 'file') + ' is there'); continue; }
      if (info && !skillLinkIsOurs(link, platform)) { skip(link, 'links to ' + linkTarget(link)); continue; }
      if (info && samePath(linkTarget(link), target, platform)) { lines.push('already current: ' + link); continue; }
      mkdirSync(join(agentHome, 'skills'), { recursive: true });
      if (info) unlinkSync(link);
      symlinkSync(target, link, platform === 'win32' ? 'junction' : 'dir');
      lines.push((info ? 'updated: ' : 'linked: ') + link + ' -> ' + target);
    }
  }

  if (platform === 'win32' && path) {
    try {
      const { value, kind } = userPath.get();
      // Windows expands %VAR% only in an expandable (REG_EXPAND_SZ) Path; in REG_SZ it is literal.
      const next = userPathUpdate(value, bin, 'add', kind === 'ExpandString' ? env : {});
      if (next === null) lines.push('already on the user Path: ' + bin);
      else {
        userPath.set(next, kind);
        writeFileSync(join(bin, PATH_MARKER), bin + '\n');
        lines.push('added to the user Path: ' + bin + ' (open a new terminal to use loom)');
      }
    } catch (error) {
      skip('user Path', error.message.split('\n')[0]);
    }
  } else if (!onPath(bin, env, platform)) {
    lines.push(platform === 'win32'
      ? bin + ' is not on PATH; add it, or run install without --no-path'
      : bin + ' is not on PATH; add it in your shell profile, e.g. export PATH="' + bin + ':$PATH"');
  }
  return { code, lines };
}

/** Uninstall: remove only our shims, our skill links and the Path entry install added. */
export function uninstall({
  root, platform = process.platform, home = homedir(), env = process.env, bin, path = true, userPath = windowsUserPath,
} = {}) {
  const lines = [];
  let code = 0;
  const skip = (target, reason) => { lines.push('skipped: ' + target + ': ' + reason); code = 1; };
  bin = resolve(bin ?? defaultBin({ platform, home, env }));

  for (const shim of shims({ platform, bin, node: process.execPath, root: resolve(root ?? '.') })) {
    const info = lstat(shim.path);
    if (!info) continue;
    if (!info.isFile() || !ours(readFileSync(shim.path, 'utf8'))) { skip(shim.path, 'not a Loom shim'); continue; }
    rmSync(shim.path, { force: true });
    lines.push('removed: ' + shim.path);
  }
  for (const name of SKILL_HOMES) {
    const link = join(home, name, 'skills', 'loom');
    const info = lstat(link);
    if (!info) continue;
    if (!info.isSymbolicLink() || !skillLinkIsOurs(link, platform)) { skip(link, 'not a Loom skill link'); continue; }
    unlinkSync(link);
    lines.push('removed: ' + link);
  }
  const marker = join(bin, PATH_MARKER);
  if (platform === 'win32' && path && existsSync(marker)) {
    try {
      const { value, kind } = userPath.get();
      const next = userPathUpdate(value, bin, 'remove');
      if (next !== null) { userPath.set(next, kind); lines.push('removed from the user Path: ' + bin); }
      rmSync(marker, { force: true });
    } catch (error) {
      skip('user Path', error.message.split('\n')[0]);
    }
  }
  return { code, lines };
}

// ---- the packaged app -----------------------------------------------------------------------

/** <root>/packed.json ({ platform, launcher }) written by desktop/pack.mjs, or null in a checkout. */
export function packedInfo(root) {
  try {
    const value = JSON.parse(readFileSync(join(root, 'packed.json'), 'utf8'));
    return typeof value?.launcher === 'string' && typeof value?.platform === 'string' ? value : null;
  } catch { return null; }
}

/**
 * The packaged app installs the command and skill links once per start. A checkout never does.
 * Failures and skips are logged only. Returns the install result, or null when not packaged.
 */
export function autoInstall({ root, log = () => {}, run = install } = {}) {
  if (!packedInfo(root)) return null;
  try {
    const result = run({ root });
    for (const line of result.lines) if (!line.startsWith('already')) log('Loom install: ' + line);
    return result;
  } catch (error) {
    log('Loom install failed: ' + error.message);
    return { code: 1, lines: [] };
  }
}
