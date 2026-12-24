// Runtime configuration shared by the server and the CLI.

import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { resolveDocRoot } from './transports/doc.mjs';

export const DEFAULT_PORT = 4317;
// Pane limits (src/workspace.mjs applies them).
export const DEFAULT_MAX_PANES = 64;
export const DEFAULT_MAX_AGENT_PANES = 8;
// An agent pane's purpose and display name: an ASCII slug (src/workspace.mjs, src/cli.mjs).
export const PURPOSE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
export const PURPOSE_RULE = '1 to 32 characters of a-z 0-9 . _ -, starting with a letter or digit';
// 400 reasons for what an agent request must name; the CLI reports them as usage errors (exit 2).
export const NAMING_REASONS = Object.freeze(['agent_name_required', 'purpose_required', 'group_required', 'invalid_name']);
// GET /api/whoami reports this version. The CLI sends nothing else to a server with another one, so
// raise it with any change the other side must know. Servers before it reported no version.
// 5: size requests (POST /api/panes/ID/size, POST /api/tabs/ID/even).
// 6: raw bytes of UART panes (GET /api/panes/ID/bytes).
// 7: signals (POST /api/signals, and `signals` in GET /api/panes).
export const API_VERSION = 7;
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
  // Panes one agent may keep (exited ones count): 1 to the total limit, default 8 or the total if lower.
  const total = maxPanes ?? DEFAULT_MAX_PANES;
  const agentText = env.LOOM_MAX_AGENT_PANES;
  const maxAgentPanes = agentText ? Number(agentText) : Math.min(DEFAULT_MAX_AGENT_PANES, total);
  if (agentText && (!/^[0-9]+$/.test(agentText) || !Number.isSafeInteger(maxAgentPanes) || maxAgentPanes < 1 || maxAgentPanes > total)) {
    throw new Error('LOOM_MAX_AGENT_PANES must be an integer from 1 to ' + total + ' (LOOM_MAX_PANES)');
  }
  return {
    port: Number(portText),
    maxPanes,
    maxAgentPanes,
    tokens: { human },
    retain,
    defaultShell: env.LOOM_DEFAULT_SHELL !== '0',
    // ETH panes record every packet here as pcapng (one file per pane).
    captureDir: env.LOOM_CAPTURE_DIR || join(homedir(), '.loom', 'captures'),
    // Document panes open files only in this folder and below it when it is set (an absolute path to
    // an existing folder, resolved once here); unset or empty: any folder.
    docRoot: resolveDocRoot(env.LOOM_DOC_ROOT),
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
