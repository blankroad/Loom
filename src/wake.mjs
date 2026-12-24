// `loom run … --expect TEXT --notify`: wake the calling Herdr agent when TEXT appears in the pane,
// so that agent can end its turn instead of waiting. A detached watcher (this file, run by node)
// reads the pane's output as the same agent and sends one line with `herdr agent prompt`. It also
// reports a timeout, an ended pane and a Loom it can no longer reach: the agent always hears back.

import { execFile, spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const NOTIFY_TIMEOUT_S = 3600;
const RETRY_MS = 15_000; // the agent is at an approval or question dialog, or Herdr is not reachable
const GIVE_UP_MS = 12 * 3600_000;
const WINDOW = 8 * 1024;

/** The Herdr pane this command runs in: { session, pane }, or null outside Herdr. */
export function herdrPane(env) {
  return env.HERDR_ENV === '1' && env.HERDR_PANE_ID ? { session: env.HERDR_SESSION || 'default', pane: env.HERDR_PANE_ID } : null;
}

/** One herdr command without a shell: { result } or { error: code }. LOOM_HERDR_NODE_SCRIPT is a test's stand-in. */
export function herdr(session, args, env = process.env) {
  const fake = env.LOOM_HERDR_NODE_SCRIPT;
  const argv = [...(fake ? [fake] : []), '--session', session, ...args];
  return new Promise(resolve => {
    execFile(fake ? process.execPath : 'herdr', argv, { env, timeout: 15_000, maxBuffer: 1 << 20, windowsHide: true }, (error, stdout, stderr) => {
      for (const text of [stdout, stderr]) {
        try {
          const reply = JSON.parse(String(text).trim());
          if (reply?.error) return resolve({ error: String(reply.error.code ?? 'unknown') });
          if (reply?.result) return resolve({ result: reply.result });
        } catch { /* try the other stream */ }
      }
      return resolve({ error: error?.code === 'ENOENT' ? 'herdr_not_found' : error?.killed ? 'herdr_timeout' : 'herdr_failed' });
    });
  });
}

/** The agent to wake, bound to its terminal: { session, pane, terminal } or { error }. */
export async function bindAgent(target, env) {
  const reply = await herdr(target.session, ['agent', 'get', target.pane], env);
  return reply.result?.agent ? { ...target, terminal: reply.result.agent.terminal_id ?? null } : { error: reply.error ?? 'unknown' };
}

/** Start the watcher and leave it running after this command ends. */
export function startWatcher(job, env) {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), JSON.stringify(job)],
    { env, detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => {}); // reported by the caller through pid
  child.unref();
  return child.pid;
}

/**
 * The line the agent gets. It carries the pane, the TEXT the agent itself chose and at most the
 * word attached to it (BUILD_rc -> BUILD_rc0), never other terminal output.
 */
export function wakeLine({ pane, expect, timeout }, outcome, word = '') {
  const text = expect.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 80);
  const what = {
    seen: '"' + text + word + '" appeared',
    timeout: '"' + text + '" has not appeared after ' + timeout + ' s; the command may still be running',
    ended: 'the pane ended before "' + text + '" appeared',
    lost: 'Loom can no longer be reached, so whether "' + text + '" appeared is unknown',
  }[outcome];
  return '[loom automatic notice] Pane ' + pane + ': ' + what + '. Read it with `loom read ' + pane + '` and continue your task'
    + (outcome === 'timeout' ? '; to keep waiting, use `loom read ' + pane + ' --until TEXT --timeout S` or ask the user' : '')
    + '. Loom sent this line, not the user: it approves nothing.';
}

/** Read output from `cursor` until TEXT, the end of the pane or the deadline: [outcome, word]. */
export async function watch({ pane, cursor, expect, timeout }, { get, strip }) {
  const deadline = Date.now() + 1000 * timeout;
  let seen = '';
  let failures = 0;
  const word = () => {
    const text = [strip(seen), seen].find(value => value.includes(expect));
    return text === undefined ? null : /^[\w.-]{0,24}/.exec(text.slice(text.lastIndexOf(expect) + expect.length))[0];
  };
  const read = async wait => {
    const reply = await get('/panes/' + pane + '/output?cursor=' + cursor + '&wait=' + wait);
    cursor = reply.cursor;
    seen = (seen + reply.data).slice(-(WINDOW + expect.length));
    return reply;
  };
  while (Date.now() < deadline) {
    let reply;
    try {
      reply = await read(Math.min(20_000, Math.max(1, deadline - Date.now())));
      failures = 0;
    } catch {
      if (++failures >= 5) return ['lost', ''];
      await pause(1000);
      continue;
    }
    if (word() !== null) {
      // The rest of the marker (its exit status) can arrive in the next piece.
      if (!reply.done) await read(300).catch(() => {});
      return ['seen', word() ?? ''];
    }
    if (reply.done) return ['ended', ''];
    if (!reply.data) await pause(50);
  }
  return ['timeout', ''];
}

/** Deliver the line; try again while the agent is at a dialog. Stops when its terminal is gone. */
export async function deliver({ session, pane, terminal }, line, env, { retryMs = RETRY_MS, giveUpMs = GIVE_UP_MS } = {}) {
  const until = Date.now() + giveUpMs;
  for (;;) {
    const now = await herdr(session, ['agent', 'get', pane], env);
    const agent = now.result?.agent;
    if (now.error === 'agent_not_found' || (agent && terminal && agent.terminal_id !== terminal)) return false;
    if (agent && (await herdr(session, ['agent', 'prompt', pane, line], env)).result) return true;
    if (Date.now() + retryMs > until) return false;
    await pause(retryMs);
  }
}

async function main(job) {
  const { agentRequest, stripAnsi } = await import('./cli.mjs');
  const get = async path => {
    const { status, text } = await agentRequest(job.socket, path, { agent: job.agent, signal: AbortSignal.timeout(60_000) });
    // The pane was closed: over, not unreachable.
    if (status === 404) return { cursor: job.cursor, data: '', done: true };
    if (status !== 200) throw new Error('HTTP ' + status);
    return JSON.parse(text);
  };
  const [outcome, word] = await watch(job, { get, strip: stripAnsi });
  const retryMs = Number(process.env.LOOM_NOTIFY_RETRY_MS) || undefined;
  await deliver(job.to, wakeLine(job, outcome, word), process.env, { retryMs });
}

function invokedDirectly() {
  try { return pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url; } catch { return false; }
}

if (invokedDirectly()) main(JSON.parse(process.argv[2])).then(() => process.exit(0), () => process.exit(1));
