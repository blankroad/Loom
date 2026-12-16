// Runtime configuration shared by the server and the CLI.

import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const DEFAULT_PORT = 4317;
export const HOST = '127.0.0.1';
/** The longest output long poll the server holds (?wait=MS is capped to it); the CLI's deadlines follow it. */
export const MAX_WAIT_MS = 30_000;

export function sessionFile(env = process.env) {
  return env.LOOM_SESSION_FILE || join(homedir(), '.loom', 'session.json');
}

/** The POSIX agent socket next to the session file: session.json -> session.sock. */
export function socketPath(env = process.env) {
  const file = resolve(sessionFile(env));
  return file.endsWith('.json') ? file.slice(0, -'.json'.length) + '.sock' : file + '.sock';
}

/**
 * Where a starting server listens for agents. POSIX: the socket next to the session file.
 * Windows: a named pipe with a random name per start, written only to the session file, so
 * another account cannot guess it to connect or to claim it first.
 */
export function agentAddress(env = process.env, { platform = process.platform, random = () => randomBytes(16).toString('hex') } = {}) {
  if (platform !== 'win32') return socketPath(env);
  let user = 'user';
  try { user = userInfo().username.replace(/[^A-Za-z0-9_.-]/g, '_') || user; } catch { /* keep the default */ }
  return '\\\\.\\pipe\\loom-' + user + '-' + random();
}

function token(value, name) {
  if (value === undefined || value === '') return null;
  if (!/^[\x21-\x7e]{16,512}$/.test(value)) throw new Error(name + ' must be 16 to 512 printable ASCII characters');
  return value;
}

export function serverConfig(env = process.env) {
  const portText = env.LOOM_PORT ?? String(DEFAULT_PORT);
  if (!/^[0-9]{1,5}$/.test(portText) || Number(portText) > 65535) throw new Error('LOOM_PORT must be a port number');
  const human = token(env.LOOM_BROWSER_TOKEN, 'LOOM_BROWSER_TOKEN') ?? randomBytes(32).toString('hex');
  const retain = env.LOOM_RETAIN ? Number(env.LOOM_RETAIN) : undefined;
  if (retain !== undefined && (!Number.isSafeInteger(retain) || retain < 1024)) throw new Error('LOOM_RETAIN must be an integer of at least 1024');
  const maxPanes = env.LOOM_MAX_PANES ? Number(env.LOOM_MAX_PANES) : undefined;
  if (maxPanes !== undefined && (!Number.isSafeInteger(maxPanes) || maxPanes < 1 || maxPanes > 1024)) throw new Error('LOOM_MAX_PANES must be an integer from 1 to 1024');
  return {
    port: Number(portText),
    maxPanes,
    tokens: { human },
    retain,
    defaultShell: env.LOOM_DEFAULT_SHELL !== '0',
    // ETH panes record every packet here as pcapng (one file per pane).
    captureDir: env.LOOM_CAPTURE_DIR || join(homedir(), '.loom', 'captures'),
    sessionFile: resolve(sessionFile(env)),
    agentAddress: agentAddress(env),
  };
}

// Write the session file ({ url, socket, pid }) where only this account can read it.
export function writeSession(file, session) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + '.' + process.pid + '.tmp';
  writeFileSync(temporary, JSON.stringify(session) + '\n', { mode: 0o600 });
  try { chmodSync(temporary, 0o600); } catch { /* not supported on this filesystem */ }
  renameSync(temporary, file);
}

export function readSession(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

/** Remove the session file only while it still names this server (same pid and socket). */
export function removeSession(file, session) {
  const current = readSession(file);
  if (current && current.pid === session.pid && current.socket === session.socket) rmSync(file, { force: true });
}
