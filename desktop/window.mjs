// Loom desktop window: a child of desktop/main.mjs. Shows the workspace in the operating
// system's own webview (WKWebView on macOS, WebView2 on Windows, WebKitGTK on Linux) through
// @webviewjs/webview. Receives the tokenised URL over IPC. Exits when the window closes, and
// closes the window when the parent goes away.

import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { decodePng } from './png.mjs';

import { showAlert } from './alert.mjs';
import { appOrigin, externalOpenCommand, navigationDecision } from './policy.mjs';
import { createWithRetry, fallbackDataDir, webviewDataDir } from './webview2.mjs';

const isMac = process.platform === 'darwin';
const ICON = join(dirname(fileURLToPath(import.meta.url)), 'icon', 'loom-256.png');

function report(message) {
  return new Promise(resolve => {
    if (!process.connected) { resolve(); return; }
    process.send(message, () => resolve());
  });
}

async function fail(message) {
  await report({ type: 'error', message });
  process.exit(2);
}

function openExternal(url) {
  const command = externalOpenCommand(url);
  if (!command) return;
  try {
    const child = spawn(command[0], command[1], { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
  } catch { /* no browser launcher */ }
}

function menu() {
  const edit = {
    label: 'Edit',
    submenu: { items: [
      { role: 'undo' }, { role: 'redo' }, { role: 'separator' },
      { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectall' },
    ] },
  };
  // No Close Window shortcut: Cmd+W would end every shell, SSH and UART session at once.
  const view = { label: 'View', submenu: { items: [{ label: 'Reload', id: 'reload', accelerator: 'CmdOrCtrl+R' }, { role: 'fullscreen' }] } };
  const windowMenu = { label: 'Window', submenu: { items: [{ role: 'minimize' }, { role: 'maximize' }] } };
  if (!isMac) return { items: [edit, view, windowMenu] };
  const app = {
    label: 'Loom',
    submenu: { items: [
      { role: 'about' }, { role: 'separator' }, { role: 'services' }, { role: 'separator' },
      { role: 'hide' }, { role: 'hideothers' }, { role: 'showall' }, { role: 'separator' }, { role: 'quit' },
    ] },
  };
  return { items: [app, edit, view, { ...windowMenu, submenu: { items: [...windowMenu.submenu.items, { role: 'bringalltofront' }] } }] };
}

async function open({ url, title = 'Loom' }) {
  let origin;
  try { origin = appOrigin(url); } catch (error) { return fail(error.message); }

  let webviewjs;
  try {
    webviewjs = await import('@webviewjs/webview');
  } catch (error) {
    return fail('the optional @webviewjs/webview package is not installed for this platform'
      + ' (run npm install without --omit=optional): ' + error.message);
  }

  let app;
  let win;
  let webview = null;
  try {
    app = new webviewjs.Application();
    app.setMenu(menu());
    win = app.createBrowserWindow({ title, width: 1280, height: 820, logical: true });
  } catch (error) {
    return fail(error.message);
  }

  let alerts = true; // the page tells the user's choice when it loads and when it changes
  let closing = false;
  let pump;
  // Called from native callbacks inside pumpEvents(); exit outside the pump.
  const quit = () => {
    if (closing) return;
    closing = true;
    setImmediate(() => {
      clearInterval(pump);
      try { app.exit(); } catch { /* already gone */ }
      process.exit(0);
    });
  };

  app.on('custom-menu-click', event => {
    if (event?.customMenuEvent?.id === 'reload') webview?.reload();
  });
  app.on('window-close-requested', quit);
  app.on('application-close-requested', quit);
  win.on('close', quit);
  process.on('message', message => {
    if (message?.type === 'signal' && alerts) {
      let front = false;
      try { front = win.isFocused(); } catch { /* closed */ }
      if (!front) showAlert({ title: String(message.title), body: String(message.body) });
    }
    if (message?.type === 'focus') { try { win.setVisible?.(true); win.focus(); } catch { /* closed */ } }
  });

  // The same pump as app.run(), but the process ends when the application does. It starts before
  // the webview so the window stays responsive while WebView2 retries its start.
  pump = setInterval(() => {
    if (closing) return;
    let alive = false;
    try { alive = app.pumpEvents(); } catch (error) { report({ type: 'error', message: error.message }); }
    if (!alive) quit();
  }, 16);

  const guard = target => {
    const decision = navigationDecision(target, origin);
    if (decision === 'external') openExternal(target);
    return decision === 'allow';
  };
  const create = ({ dataDir, fallback }) => {
    if (fallback) console.log('Loom desktop: WebView2 opens with a temporary data folder, ' + dataDir);
    if (dataDir) mkdirSync(dataDir, { recursive: true });
    return win.createWebview({
      url,
      preload: 'window.loomDesktop = true;', // web/lib/alerts.js: this window shows the alerts
      enableDevtools: process.env.LOOM_DESKTOP_DEVTOOLS === '1',
      webContext: dataDir ? app.createWebContext({ dataDirectory: dataDir }) : undefined,
      navigationHandler: guard,
      // Never a second webview: same-origin requests load in place, others go to the browser.
      newWindowHandler: event => {
        if (guard(event?.url ?? '')) webview?.loadUrl(event.url);
        return false;
      },
    });
  };
  try {
    webview = await createWithRetry(create, {
      dataDir: webviewDataDir(),
      fallbackDir: () => fallbackDataDir(),
      wait: ms => new Promise(resolve => setTimeout(resolve, ms)),
      log: line => console.log('Loom desktop: ' + line),
    });
  } catch (error) {
    if (closing) return;
    const hint = process.platform === 'win32'
      ? ' (check that the Microsoft Edge WebView2 Runtime is installed, and that no stuck msedgewebview2.exe holds '
        + webviewDataDir() + ')'
      : '';
    return fail(error.message + hint);
  }
  if (closing) return;
  webview.onIpcMessage(message => {
    try {
      const { type, on } = JSON.parse(message.body.toString('utf8'));
      if (type === 'alerts') alerts = on === true;
    } catch { /* not from Loom's page */ }
  });

  // A packaged .app shows its bundle icon. Run from a checkout, the Dock would show Node's.
  try {
    const png = readFileSync(ICON);
    if (isMac && !process.execPath.includes('.app/Contents/MacOS/')) app.setDockIcon(png);
    const { width, height, rgba } = decodePng(png);
    win.setWindowIcon(rgba, width, height);
  } catch { /* the icon is cosmetic */ }

  let shown = false;
  webview.on('page-load-finished', () => {
    if (shown) return;
    shown = true;
    try { win.focus(); } catch { /* closed */ }
    report({ type: 'shown' });
  });

}

// The parent's death closes the IPC channel; take the window down with it.
process.on('disconnect', () => process.exit(0));
const timer = setTimeout(() => fail('no workspace URL from the Loom process'), 10000);
process.once('message', message => {
  clearTimeout(timer);
  if (message?.type !== 'open') { fail('unexpected first message'); return; }
  open(message).catch(error => fail(error.message));
});
