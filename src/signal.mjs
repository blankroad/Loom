// `loom signal`: an agent tells the user that its work is done, failed or waits for them. The rules
// of a signal, and what a Claude Code hook event (`loom signal --hook`) says. The server keeps the
// last signals (src/workspace.mjs); each window shows those new to it (web/lib/reveal.js).

import { basename } from 'node:path';

export const SIGNAL_STATES = Object.freeze(['done', 'failed', 'input']);
export const SIGNAL_TEXT_MAX = 200;

/** The text as one line, without controls and marks that change the direction of what follows. */
export function signalText(text) {
  return text.replace(/[‎‏‪-‮⁦-⁩]/g, '').replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, ' ').trim();
}

const cut = text => { const all = [...signalText(text)]; return all.length > SIGNAL_TEXT_MAX ? all.slice(0, SIGNAL_TEXT_MAX - 1).join('') + '…' : all.join(''); };

// Notification types that mean Claude Code waits for the user. The idle one comes a minute after
// Stop, which has been told by then.
const WAITING = ['permission_prompt', 'elicitation_dialog', 'elicitation_url_dialog', 'agent_needs_input'];
// Background tasks that wake Claude Code when they end. A shell or a monitor may also be a server
// that never does, so those are mentioned instead.
const LASTING = ['shell', 'monitor'];

/**
 * The signal of one Claude Code hook event (its JSON input), or null for none: { state, text }. The
 * text names the folder and never quotes the conversation. A subagent, a run without a terminal
 * (claude -p) and a turn that only waits for its own background work say nothing.
 */
export function hookSignal(input, env = {}) {
  let event;
  try { event = JSON.parse(input); } catch { return null; }
  if (event === null || typeof event !== 'object' || event.agent_id || /^sdk/.test(env.CLAUDE_CODE_ENTRYPOINT ?? '')) return null;
  const folder = typeof event.cwd === 'string' ? basename(event.cwd) : '';
  const where = folder ? ' in ' + folder : '';
  if (event.hook_event_name === 'Stop') {
    const tasks = Array.isArray(event.background_tasks) ? event.background_tasks : [];
    const wakes = Array.isArray(event.session_crons) ? event.session_crons : [];
    if (tasks.some(task => !LASTING.includes(task?.type)) || wakes.some(wake => wake?.recurring === false)) return null;
    return { state: 'done', text: cut('turn finished' + where + (tasks.length ? '; still running in the background: ' + tasks.length : '')) };
  }
  if (event.hook_event_name === 'StopFailure') {
    return { state: 'failed', text: cut('turn stopped by an API error' + (typeof event.error === 'string' ? ' (' + event.error + ')' : '') + where) };
  }
  if (event.hook_event_name === 'Notification' && WAITING.includes(event.notification_type)) {
    return { state: 'input', text: cut((typeof event.message === 'string' && event.message ? event.message : 'waiting for you') + where) };
  }
  return null;
}
