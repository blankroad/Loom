import { spawn } from 'node:child_process';

import { childEnvironment } from './pty.mjs';

// One host interface name. Capture-tool option syntax, lists and "any" stay outside this field.
const INTERFACE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,14}$/;

export function captureInterface(target, message) {
  if (target === undefined || target === null || target === '') return 'sim';
  if (typeof target !== 'string' || !INTERFACE.test(target) || target === 'any') {
    throw Object.assign(new Error(message), { status: 400 });
  }
  return target;
}

/** A periodic synthetic source: `line(tick, seconds)` returns one CRLF-terminated line. */
export function simulate({ onData, onStatus }, line, intervalMs) {
  let tick = 0;
  const emit = () => onData(line(tick++, (Date.now() / 1000).toFixed(6)));
  onStatus('running');
  emit();
  const timer = setInterval(emit, intervalMs);
  timer.unref();
  return { close: () => clearInterval(timer) };
}

/**
 * Relay a capture tool's stdout and stderr into the pane. The tool never gets a shell or a stdin.
 * `explain(stderrText)` may return a one-time hint, for example about capture permissions.
 */
export function spawnCapture(program, args, events, { launch = spawn, missing, explain = () => null } = {}) {
  const child = launch(program, args, {
    env: childEnvironment({ LC_ALL: 'C' }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let closed = false;
  let failed = false;
  let hinted = false;
  const lines = data => data.replace(/\r?\n/g, '\r\n');
  child.stdout.setEncoding('utf8').on('data', data => {
    if (!closed) events.onData(lines(data));
  });
  child.stderr.setEncoding('utf8').on('data', data => {
    if (closed) return;
    events.onData(lines(data));
    const hint = hinted ? null : explain(data);
    if (hint) { hinted = true; events.onNotice(hint); }
  });
  child.once('spawn', () => { if (!closed) events.onStatus('running'); });
  child.once('error', error => {
    if (closed) return;
    failed = true;
    events.onNotice(error.code === 'ENOENT' ? missing : error.message);
    events.onStatus('error');
  });
  child.once('close', code => {
    if (!closed && !failed) events.onExit(code);
  });
  return {
    close() {
      if (closed) return;
      closed = true;
      if (child.exitCode === null && child.signalCode === null) child.kill();
    },
  };
}
