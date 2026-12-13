// Runtime configuration shared by the server and the CLI.

import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const DEFAULT_PORT = 4317;
export const HOST = '127.0.0.1';

export function sessionFile(env = process.env) {
  return env.LOOM_SESSION_FILE || join(homedir(), '.loom', 'session.json');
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
  const given = token(env.LOOM_AGENT_TOKEN, 'LOOM_AGENT_TOKEN');
  const agent = given ?? randomBytes(32).toString('hex');
  if (human === agent) throw new Error('LOOM_BROWSER_TOKEN and LOOM_AGENT_TOKEN must differ');
  const retain = env.LOOM_RETAIN ? Number(env.LOOM_RETAIN) : undefined;
  if (retain !== undefined && (!Number.isSafeInteger(retain) || retain < 1024)) throw new Error('LOOM_RETAIN must be an integer of at least 1024');
  const maxPanes = env.LOOM_MAX_PANES ? Number(env.LOOM_MAX_PANES) : undefined;
  if (maxPanes !== undefined && (!Number.isSafeInteger(maxPanes) || maxPanes < 1 || maxPanes > 1024)) throw new Error('LOOM_MAX_PANES must be an integer from 1 to 1024');
  return {
    port: Number(portText),
    maxPanes,
    tokens: { human, agent },
    retain,
    defaultShell: env.LOOM_DEFAULT_SHELL !== '0',
    // ETH panes record every packet here as pcapng (one file per pane).
    captureDir: env.LOOM_CAPTURE_DIR || join(homedir(), '.loom', 'captures'),
    // A provided agent token stays with whoever provided it unless a session file is named.
    sessionFile: given && !env.LOOM_SESSION_FILE ? null : sessionFile(env),
  };
}

// Write the agent capability where only this account can read it.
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

export function removeSession(file, session) {
  const current = readSession(file);
  if (current && current.agentToken === session.agentToken) rmSync(file, { force: true });
}
