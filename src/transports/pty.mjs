// Native pseudo-terminal sessions through node-pty: local shells and OpenSSH.

import { accessSync, chmodSync, constants, existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { userInfo } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

import { ptyBacklog } from './pty-backlog.mjs';

// Accepted input that may wait in process memory while the program is not reading.
export const PTY_BACKLOG_MAX = 64 * 1024;

const require = createRequire(import.meta.url);
let ptyModule;

// node-pty 1.1.0 publishes its macOS spawn-helper without the execute bit, which makes
// every spawn fail with "posix_spawnp failed". Restore the bit once before first use.
function repairSpawnHelper() {
  if (process.platform === 'win32') return;
  let root;
  try { root = dirname(require.resolve('node-pty/package.json')); } catch { return; }
  for (const dir of ['build/Release', 'build/Debug', 'prebuilds/' + process.platform + '-' + process.arch]) {
    const helper = join(root, dir, 'spawn-helper');
    if (!existsSync(helper)) continue;
    try { accessSync(helper, constants.X_OK); } catch {
      try { chmodSync(helper, statSync(helper).mode | 0o111); } catch { /* reported by spawn */ }
    }
  }
}

function pty() {
  if (!ptyModule) {
    repairSpawnHelper();
    ptyModule = require('node-pty');
  }
  return ptyModule;
}

// Every Loom credential variable (LOOM_BROWSER_TOKEN and anything else named LOOM_*TOKEN*), and
// LOOM_AGENT, so a pane's shell never inherits an agent's name: the user's shell is not an agent.
// The server's agent pane settings stay with the server too, so a Loom started from a pane (a
// test, say) gets its own defaults.
// So does LOOM_PANE, the pane Loom itself was started in: each shell gets its own (src/workspace.mjs).
const SERVER_ONLY = ['LOOM_AGENT', 'LOOM_AGENT_POLICY', 'LOOM_MAX_AGENT_PANES', 'LOOM_PANE'];
// Which Herdr pane started Loom: a Loom pane is not that pane, so a program in it that reports to
// Herdr, or asks to be woken there, would name someone else's agent.
const HERDR_PLACE = ['HERDR_ENV', 'HERDR_PANE_ID', 'HERDR_TAB_ID', 'HERDR_WORKSPACE_ID', 'HERDR_SESSION', 'HERDR_SOCKET_PATH'];
const withheld = name => { const upper = name.toUpperCase(); return HERDR_PLACE.includes(upper)
  || (upper.startsWith('LOOM_') && (upper.includes('TOKEN') || SERVER_ONLY.includes(upper))); };

// Windows environment names are case-insensitive, so these are dropped whatever their spelling.
export function childEnvironment(extra = {}, base = process.env) {
  const env = { ...base, ...extra };
  for (const name of Object.keys(env)) if (withheld(name)) delete env[name];
  if (process.platform !== 'win32') {
    env.TERM = 'xterm-256color';
    env.COLORTERM = env.COLORTERM || 'truecolor';
  }
  return env;
}

function onPath(name) {
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    if (!dir) continue;
    for (const ext of process.platform === 'win32' ? ['.exe', ''] : ['']) {
      const candidate = join(dir, name + ext);
      try { if (statSync(candidate).isFile()) return candidate; } catch { /* next */ }
    }
  }
  return null;
}

function executable(path) {
  try { accessSync(path, constants.X_OK); return statSync(path).isFile(); } catch { return false; }
}

// The operating system's default interactive shell.
export function defaultShell() {
  if (process.platform === 'win32') {
    const shell = onPath('pwsh') || onPath('powershell') || 'powershell.exe';
    return { file: shell, args: ['-NoLogo'] };
  }
  if (process.platform === 'darwin') {
    let shell = process.env.SHELL;
    if (!shell || !executable(shell)) {
      try { shell = userInfo().shell; } catch { shell = null; }
    }
    if (!shell || !executable(shell)) shell = '/bin/zsh';
    return { file: shell, args: ['-l'] };
  }
  for (const shell of [process.env.SHELL, '/bin/bash', '/usr/bin/bash', '/bin/sh']) {
    if (shell && executable(shell)) return { file: shell, args: [] };
  }
  return { file: 'sh', args: [] };
}

// SSH destinations are OpenSSH config aliases or [user@]host[:port] forms. Anything
// shaped like an option, or carrying whitespace or shell syntax, is refused, and the
// destination is passed after "--" so ssh never parses it as an option.
const SSH_TARGET = /^(?!-)[A-Za-z0-9_.@%:[\]-]{1,253}$/;

export function sshArguments(target) {
  if (typeof target !== 'string' || !SSH_TARGET.test(target)) {
    const error = new Error('SSH target must be a configured host alias or [user@]host');
    error.status = 400;
    throw error;
  }
  return ['--', target];
}

export function openPty({ file, args, cols, rows, cwd, env }, { onData, onExit }, { backlogMax = PTY_BACKLOG_MAX } = {}) {
  const term = pty().spawn(file, args, {
    name: 'xterm-256color', cols, rows, cwd, env, encoding: 'utf8',
    useConpty: process.platform === 'win32' ? true : undefined,
  });
  let backlog;
  try { backlog = ptyBacklog(term); } catch (error) {
    try { term.kill(); } catch { /* not started */ }
    throw error;
  }
  const dataSub = term.onData(onData);
  const exitSub = term.onExit(({ exitCode, signal }) => {
    dataSub.dispose();
    exitSub.dispose();
    onExit(signal && !exitCode ? 128 + signal : exitCode);
  });
  return {
    pid: term.pid,
    // Accepted bytes stay queued until the program reads them, unless a forced take discards
    // them; the queue is capped so a stalled program cannot absorb unbounded input.
    write(data) {
      if (data.length === 0) return;
      const bytes = Buffer.byteLength(data, 'utf8');
      const waiting = backlog.pending();
      if (waiting + bytes > backlogMax) {
        throw Object.assign(new Error('The program in this pane is not reading input (' + waiting
          + ' bytes waiting); wait and send again'), { status: 429 });
      }
      backlog.wrote(bytes);
      term.write(data);
    },
    backlog: () => backlog.pending(),
    // A forced take drops the bytes still waiting here; returns how many (see pty-backlog.mjs).
    discard: () => backlog.discard(),
    resize: (c, r) => term.resize(c, r),
    close: () => {
      try { term.kill(); } catch { /* already gone */ }
    },
  };
}

export function shellSpec({ cols, rows }) {
  const { file, args } = defaultShell();
  const home = process.env.HOME || process.env.USERPROFILE || process.cwd();
  return { file, args, cols, rows, cwd: home, env: childEnvironment() };
}

export function sshSpec({ target, cols, rows }) {
  const home = process.env.HOME || process.env.USERPROFILE || process.cwd();
  const file = process.platform === 'win32' ? onPath('ssh') || 'ssh.exe' : 'ssh';
  return { file, args: sshArguments(target), cols, rows, cwd: home, env: childEnvironment() };
}
