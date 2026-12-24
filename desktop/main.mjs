#!/usr/bin/env node
// Loom desktop app: node desktop/main.mjs (npm run app)
//
// This process runs the ordinary workspace server (startServer) and keeps the session file for
// the agent CLI. The window runs in a child Node process (desktop/window.mjs) so the native
// event loop, which can block during a window drag or menu tracking, never stalls pane I/O.
// The tokenised URL goes to the child over the IPC channel, never argv. Closing the window ends
// the child; this process then stops the workspace (panes closed, session file removed).
//
// Environment, besides the server's own LOOM_* settings:
//   LOOM_DESKTOP_LOGIN_PATH  1 forces, 0 skips reading PATH from the login shell (default: only
//                            when started without a terminal, as from Finder or a launcher)
//   LOOM_DESKTOP_DIALOG      0 reports start-up errors on stderr only
//   LOOM_DESKTOP_DEVTOOLS    1 enables the webview inspector
//   LOOM_DESKTOP_WINDOW      alternative window script (tests use a headless stand-in)
//
// The packaged app (packed.json at its root, written by desktop/pack.mjs) also runs `loom install`
// on its first start for this user, and never again: after a move, an uninstall or a failure the
// log names the command to run. A checkout started with npm run app never does. Install problems
// are logged and never stop the app.

import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { signalLine } from '../web/lib/reveal.js';
import { DEFAULT_PORT, readSession, sessionFile } from '../src/config.mjs';
import { autoInstall } from '../src/install.mjs';
import { startServer } from '../src/server.mjs';
import { showError } from './dialog.mjs';
import { claimInstance, instanceAddress } from './instance.mjs';
import { loginShellPath, mergePath } from './login-path.mjs';
import { redactToken } from './policy.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const started = Date.now();
const log = line => console.log(redactToken(line));

function wantsLoginPath(env) {
  if (process.platform === 'win32' || env.LOOM_DESKTOP_LOGIN_PATH === '0') return false;
  if (env.LOOM_DESKTOP_LOGIN_PATH === '1') return true;
  return !process.stdin.isTTY && !process.stdout.isTTY;
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

function portMessage(port, env) {
  const session = readSession(sessionFile(env));
  let owner = '';
  try {
    if (session && Number(new URL(session.url).port) === port && alive(session.pid)) {
      owner = ' A Loom server (pid ' + session.pid + ') is already running there; use its window or terminal, or stop it first.';
    }
  } catch { /* unreadable session file */ }
  return 'Port ' + port + ' on 127.0.0.1 is already in use, so Loom cannot start.' + (owner
    || ' Stop the program using it, or start Loom with another LOOM_PORT.');
}

async function main() {
  const env = process.env;
  if (wantsLoginPath(env)) {
    const loginPath = await loginShellPath({ env });
    if (loginPath) env.PATH = mergePath(loginPath, env.PATH, delimiter);
  }

  let child = null;
  const port = Number(env.LOOM_PORT ?? DEFAULT_PORT);
  const instance = await claimInstance(
    instanceAddress({ sessionFile: sessionFile(env), port }),
    () => child?.connected && child.send({ type: 'focus' }),
  );
  if (!instance) {
    log('Loom is already running; its window was brought to the front.');
    return 0;
  }

  // The browser token stays in this process and the window's IPC channel. It is not put in
  // process.env, so pane shells never inherit it.
  const browserToken = env.LOOM_BROWSER_TOKEN || randomBytes(32).toString('hex');
  let running;
  try {
    running = await startServer({ ...env, LOOM_BROWSER_TOKEN: browserToken }, { log });
  } catch (error) {
    instance.close();
    await showError(error.code === 'EADDRINUSE' ? portMessage(port, env) : 'Loom could not start: ' + error.message, { env });
    return 1;
  }
  // After the server is up, so the first setup never delays the workspace.
  setImmediate(() => autoInstall({ root: join(here, '..'), log }));

  let finishing;
  const finish = (code, reason) => {
    finishing ??= (async () => {
      if (reason) log('Loom desktop: ' + reason);
      if (child && child.exitCode === null && child.signalCode === null) child.kill();
      await Promise.race([running.stop(), new Promise(resolve => setTimeout(resolve, 3000).unref())]);
      instance.close();
      return code;
    })();
    return finishing;
  };

  const script = env.LOOM_DESKTOP_WINDOW || join(here, 'window.mjs');
  child = fork(script, [], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'], env });
  let windowError = null;
  child.on('message', message => {
    if (message?.type === 'error') windowError = String(message.message);
    if (message?.type === 'shown') log('Loom desktop: window shown in ' + (Date.now() - started) + ' ms');
  });
  child.send({ type: 'open', url: running.url + '/#token=' + encodeURIComponent(browserToken), title: 'Loom' });

  // The window decides whether to alert: it knows if it is in front and what the user chose.
  running.workspace.onSignal = signal => {
    const pane = signal.pane && running.workspace.view(running.workspace.get(signal.pane.id));
    const body = signalLine(signal, pane ? '#' + pane.id + ' ' + (pane.name ?? pane.purpose ?? pane.title) : '');
    if (child.connected) child.send({ type: 'signal', title: 'Loom', body });
  };

  const exited = new Promise(resolve => {
    child.on('exit', async (code, signal) => {
      if (windowError) await showError('The Loom window could not open: ' + windowError, { env });
      resolve(finish(windowError ? 1 : 0, 'window closed' + (code || signal ? ' (' + (signal || 'exit ' + code) + ')' : '')));
    });
    child.on('error', async error => {
      await showError('The Loom window could not start: ' + error.message, { env });
      resolve(finish(1));
    });
  });

  let signals = 0;
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => {
      if (++signals > 1) process.exit(1);
      finish(0, signal).then(code => process.exit(code));
      setTimeout(() => process.exit(0), 4000).unref();
    });
  }
  return exited;
}

main().then(code => process.exit(code), error => {
  process.stderr.write('loom: ' + error.message + '\n');
  process.exit(1);
});
