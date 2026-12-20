// `loom install` / `loom uninstall`: write a `loom` command and link the loom skill into the
// agents' global skill folders, from a checkout or from the packaged app.
//
//   Command shim   POSIX: <bin, default ~/.local/bin>/loom, a sh script.
//                  Windows: <bin, default %LOCALAPPDATA%\Loom\bin>\loom.cmd, plus an
//                  extensionless sh `loom` for Git Bash/MSYS.
//                  Each starts this Node with <root>/src/cli.mjs and carries the marker
//                  "loom-cli-shim v1" on its second line (first on Windows .cmd).
//   Skill links    ~/.claude/skills/loom and ~/.codex/skills/loom -> <root>/.agents/skills/loom
//                  (a symbolic link; a directory junction on Windows, which needs no privilege).
//                  An agent home folder that does not exist is skipped, not created.
//   PATH           Never changed, nor is the Windows registry. Install prints what to add when the
//                  bin folder is not on this process's PATH. Earlier versions added it to the user
//                  Path on Windows and left .loom-path-added; uninstall says so and removes the
//                  marker, not the entry.
//   State          <home>/.loom/install-state.json: what happened last in the default bin folder
//                  (STATES below). An install into another --bin does not touch it.
//
// Only our own shims (marker) and our own links (to .../.agents/skills/loom) are replaced or
// removed. Anything else is left alone and reported as skipped, and then the exit status is 1.

import {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, posix, resolve, win32 } from 'node:path';

export const SHIM_MARKER = 'loom-cli-shim v1';
const PATH_MARKER = '.loom-path-added';
const SKILL_HOMES = ['.claude', '.codex'];

const quoteSh = text => "'" + text.replaceAll("'", "'\\''") + "'";
// Inside double quotes cmd.exe takes & ^ | < > literally; only % still expands (doubled in a
// batch file). Windows paths cannot contain a double quote.
const quoteCmd = text => '"' + text.replaceAll('%', '%%') + '"';
const quotePs = text => "'" + text.replaceAll("'", "''") + "'";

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

/** The full command that installs from this copy, to paste into sh or (Windows) PowerShell: nothing else is in it. */
export function installCommand(root, node = process.execPath, platform = process.platform) {
  if (platform === 'win32') return '& ' + quotePs(node) + ' ' + quotePs(win32.join(root, 'src', 'cli.mjs')) + ' install';
  return quoteSh(node) + ' ' + quoteSh(posix.join(root, 'src', 'cli.mjs')) + ' install';
}

function lstat(path) {
  try { return lstatSync(path); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

// ---- what is ours ---------------------------------------------------------------------------

export function defaultBin({ platform = process.platform, home = homedir(), env = process.env } = {}) {
  // join, not win32.join: elsewhere that turns a path into one name full of backslashes.
  if (platform === 'win32') return join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'Loom', 'bin');
  return join(home, '.local', 'bin');
}

function shims({ platform, bin, node, root }) {
  const list = [{ path: join(bin, 'loom'), text: shShim(node, root, platform) }];
  if (platform === 'win32') list.unshift({ path: join(bin, 'loom.cmd'), text: cmdShim(node, root) });
  return list;
}

/** The text of our shim at path, or null when nothing or something else is there. */
function ownShim(path) {
  if (!lstat(path)?.isFile()) return null;
  const text = readFileSync(path, 'utf8');
  return text.split(/\r?\n/, 2).some(line => line.includes(SHIM_MARKER)) ? text : null;
}

const skillLink = (home, name) => join(home, name, 'skills', 'loom');

function linkTarget(link) {
  let target = readlinkSync(link);
  if (target.startsWith('\\\\?\\')) target = target.slice(4); // junction targets on Windows
  return resolve(link, '..', target);
}

function ownLink(link, platform) {
  if (!lstat(link)?.isSymbolicLink()) return false;
  const target = linkTarget(link).replaceAll('\\', '/');
  const tail = '/.agents/skills/loom';
  return platform === 'win32' ? target.toLowerCase().endsWith(tail) : target.endsWith(tail);
}

// Windows takes / and \ alike and ignores case.
const normalPath = (path, platform) => (platform === 'win32' ? path.trim().replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase()
  : path.replace(/\/+$/, ''));
const samePath = (a, b, platform) => normalPath(a, platform) === normalPath(b, platform);

const onPath = (bin, env, platform) => (env.PATH ?? env.Path ?? '').split(platform === 'win32' ? ';' : ':')
  .some(entry => samePath(entry, bin, platform));

/** The marker an earlier version wrote beside the Windows shims after adding bin to the user Path. */
function ownPathMarker(bin, platform) {
  const marker = join(bin, PATH_MARKER);
  return platform === 'win32' && Boolean(lstat(marker)?.isFile()) && samePath(readFileSync(marker, 'utf8'), bin, platform);
}

/** What an install left in the default places: [{ path, current }], current when it starts this copy. Read only. */
function traces({ root, node, platform, home, env }) {
  const bin = resolve(defaultBin({ platform, home, env }));
  const found = [];
  for (const { path, text } of shims({ platform, bin, node, root })) {
    const there = ownShim(path);
    if (there !== null) found.push({ path, current: there === text });
  }
  for (const name of SKILL_HOMES) {
    const link = skillLink(home, name);
    if (ownLink(link, platform)) found.push({ path: link, current: samePath(linkTarget(link), join(root, '.agents', 'skills', 'loom'), platform) });
  }
  if (ownPathMarker(bin, platform)) found.push({ path: join(bin, PATH_MARKER), current: true });
  return found;
}

// ---- the state file -------------------------------------------------------------------------

// started: the app began its one automatic setup. installed / incomplete: the last install put
// everything in place, or skipped or failed at something. existing: an install from before this
// file was found and left as it is. removed: the user uninstalled.
const STATES = ['started', 'installed', 'incomplete', 'existing', 'removed'];

export const stateFile = home => join(home, '.loom', 'install-state.json');

/** The recorded state, or null without a file. Anything unreadable throws: it is never guessed at. */
function readState(file) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    // Windows answers ENOENT, not ENOTDIR, when the folder is a file: setup cannot work there either.
    if (statSync(dirname(file), { throwIfNoEntry: false })?.isDirectory() === false) throw new Error(dirname(file) + ' is not a folder');
    return null;
  }
  let state;
  try { state = JSON.parse(text)?.state; } catch { throw new Error('not JSON'); }
  if (!STATES.includes(state)) throw new Error('not a state this Loom knows');
  return state;
}

/** Write the state whole or not at all. With claim, only when there is no file yet (else EEXIST). */
function record(file, state, root, { claim = false } = {}) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + '.' + process.pid + '.tmp';
  try {
    writeFileSync(temporary, JSON.stringify({ state, root, at: new Date().toISOString() }) + '\n', { mode: 0o600 });
    (claim ? linkSync : renameSync)(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

// ---- install / uninstall --------------------------------------------------------------------

/**
 * Install. Returns { code, lines }: code 0 when everything is installed or already current,
 * 1 when anything was skipped because it is not ours (or failed).
 */
export function install({
  root, node = process.execPath, platform = process.platform, home = homedir(), env = process.env, bin, skills = true,
} = {}) {
  const lines = [];
  let code = 0;
  const skip = (target, reason) => { lines.push('skipped: ' + target + ': ' + reason); code = 1; };
  const standard = resolve(defaultBin({ platform, home, env }));
  bin = resolve(bin ?? standard);
  root = resolve(root);

  mkdirSync(bin, { recursive: true });
  for (const shim of shims({ platform, bin, node, root })) {
    const info = lstat(shim.path);
    const there = ownShim(shim.path);
    if (info && there === null) {
      skip(shim.path, info.isFile() ? 'not a Loom shim (no "' + SHIM_MARKER + '" marker)' : 'not a regular file');
      continue;
    }
    if (there === shim.text) {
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
      const link = skillLink(home, name);
      if (!existsSync(agentHome)) { lines.push('not linked: ' + link + ' (' + agentHome + ' does not exist)'); continue; }
      if (!existsSync(join(target, 'SKILL.md'))) { skip(link, target + ' has no SKILL.md'); continue; }
      const info = lstat(link);
      if (info && !info.isSymbolicLink()) { skip(link, 'a real ' + (info.isDirectory() ? 'directory' : 'file') + ' is there'); continue; }
      if (info && !ownLink(link, platform)) { skip(link, 'links to ' + linkTarget(link)); continue; }
      if (info && samePath(linkTarget(link), target, platform)) { lines.push('already current: ' + link); continue; }
      mkdirSync(dirname(link), { recursive: true });
      if (info) unlinkSync(link);
      symlinkSync(target, link, platform === 'win32' ? 'junction' : 'dir');
      lines.push((info ? 'updated: ' : 'linked: ') + link + ' -> ' + target);
    }
  }

  if (samePath(bin, standard, platform)) {
    try { record(stateFile(home), code ? 'incomplete' : 'installed', root); } catch (error) { skip(stateFile(home), error.message); }
  }
  if (!onPath(bin, env, platform)) {
    lines.push(bin + ' is not on PATH; ' + (platform === 'win32'
      ? 'add it to your user Path in Windows settings and open a new terminal, or run it in full in PowerShell: & ' + quotePs(join(bin, 'loom.cmd')) + ' --help'
      : 'add it in your shell profile, e.g. export PATH="' + bin + ':$PATH"'));
  }
  return { code, lines };
}

/** Uninstall: remove only our shims and our skill links, and remember that the user did. */
export function uninstall({ root, platform = process.platform, home = homedir(), env = process.env, bin } = {}) {
  const lines = [];
  let code = 0;
  const skip = (target, reason) => { lines.push('skipped: ' + target + ': ' + reason); code = 1; };
  const standard = resolve(defaultBin({ platform, home, env }));
  bin = resolve(bin ?? standard);
  root = resolve(root ?? '.');

  // First, so the app never sets up again even if a removal below fails.
  if (samePath(bin, standard, platform)) {
    try { record(stateFile(home), 'removed', root); } catch (error) { skip(stateFile(home), error.message); }
  }
  for (const { path } of shims({ platform, bin, node: process.execPath, root })) {
    if (!lstat(path)) continue;
    if (ownShim(path) === null) { skip(path, 'not a Loom shim'); continue; }
    rmSync(path, { force: true });
    lines.push('removed: ' + path);
  }
  for (const name of SKILL_HOMES) {
    const link = skillLink(home, name);
    if (!lstat(link)) continue;
    if (!ownLink(link, platform)) { skip(link, 'not a Loom skill link'); continue; }
    unlinkSync(link);
    lines.push('removed: ' + link);
  }
  const marker = join(bin, PATH_MARKER);
  if (ownPathMarker(bin, platform)) {
    rmSync(marker, { force: true });
    lines.push('an earlier Loom added ' + bin + ' to your user Path; remove that entry in Windows settings if nothing else needs it');
  } else if (platform === 'win32' && lstat(marker)) {
    skip(marker, 'not the marker Loom wrote');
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
 * The packaged app's first setup: one automatic install per user, claimed in the state file before
 * it starts. Later starts, moved or newer copies and earlier installs change nothing; the log
 * names the command that does. A checkout never installs. Never throws into the app's start.
 * Returns the install result, or null when nothing was attempted.
 */
export function autoInstall({
  root, log = () => {}, run = install, node = process.execPath, platform = process.platform, home = homedir(), env = process.env,
} = {}) {
  if (!packedInfo(root)) return null;
  const options = { root, node, platform, home, env };
  const file = stateFile(home);
  const command = (platform === 'win32' ? 'run in PowerShell: ' : 'run: ') + installCommand(root, node, platform);
  let state;
  try { state = readState(file); } catch (error) {
    log('Loom install: cannot read ' + file + ' (' + error.message + '); nothing was changed. To install, ' + command);
    return null;
  }
  if (state === 'removed') return null;
  let claimed = false;
  try {
    const found = traces(options);
    if (state || found.length) {
      if (!state) record(file, 'existing', root, { claim: true });
      const other = found.find(trace => !trace.current);
      // An agent home with nothing where the link goes: most likely an agent set up after the install.
      const unlinked = SKILL_HOMES.filter(name => existsSync(join(home, name)) && !lstat(skillLink(home, name))).map(name => join(home, name));
      if (state === 'started' || state === 'incomplete') log('Loom install: the last setup did not finish. To retry, ' + command);
      else if (other) log('Loom install: ' + other.path + ' belongs to another copy of Loom, or the app was moved. To use this copy, ' + command);
      else if (unlinked.length) log('Loom install: no loom skill in ' + unlinked.join(' and ') + '. To link it, ' + command);
      return null;
    }
    record(file, 'started', root, { claim: true });
    claimed = true;
    const result = run(options);
    for (const line of result.lines) if (!line.startsWith('already')) log('Loom install: ' + line);
    if (result.code) log('Loom install: not everything was set up. To retry, ' + command);
    return result;
  } catch (error) {
    if (!claimed && error.code === 'EEXIST') return null; // another start is doing it
    log('Loom install failed: ' + error.message + '. To retry, ' + command);
    if (claimed) { try { record(file, 'incomplete', root); } catch { /* 'started' says the same */ } }
    return { code: 1, lines: [] };
  }
}
