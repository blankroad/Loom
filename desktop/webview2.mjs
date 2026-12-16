// WebView2 start-up for the desktop window on Windows. Pure helpers so the tests can check them
// without a GUI.
//
// Without a data directory, WebView2 keeps its profile next to the executable: node.exe.WebView2
// beside node.exe. That folder is read-only under Program Files (every start fails), is shared by
// every other Node program that opens a webview, and is still held for a moment by the browser
// processes of a window that just closed (a quick restart fails). So the window always names its
// own folder under %LOCALAPPDATA%\Loom, retries a failed start a few times, and as a last resort
// opens once with a fresh folder in the temp directory (the page then starts without its saved
// local storage, which is better than no window).
//
//   LOOM_DESKTOP_DATA  the WebView2 data folder (default %LOCALAPPDATA%\Loom\WebView2)

import { homedir, tmpdir } from 'node:os';
import { win32 } from 'node:path';

/** Waits before each retry with the same data folder, in milliseconds. */
export const RETRY_DELAYS = [300, 800, 1500];

/** The WebView2 data folder on Windows; null on other systems, whose webviews need none. */
export function webviewDataDir({ env = process.env, platform = process.platform, home = homedir() } = {}) {
  if (platform !== 'win32') return null;
  if (env.LOOM_DESKTOP_DATA) return env.LOOM_DESKTOP_DATA;
  return win32.join(env.LOCALAPPDATA || win32.join(home, 'AppData', 'Local'), 'Loom', 'WebView2');
}

/** A one-off data folder for the last attempt. */
export function fallbackDataDir({ pid = process.pid, now = Date.now(), base = tmpdir() } = {}) {
  return win32.join(base, 'loom-webview2-' + pid + '-' + now.toString(36));
}

/**
 * Run create(attempt) until it returns. attempt is { dataDir, fallback, index }. With no data
 * folder (not Windows) there is exactly one try. Otherwise: the first try, one retry per entry of
 * delays, then one try with fallbackDir(). wait(ms) lets the caller keep its window responsive.
 * The error of the last try is thrown, with the earlier ones in its message.
 */
export async function createWithRetry(create, { dataDir, delays = RETRY_DELAYS, fallbackDir, wait, log = () => {} }) {
  const plan = [{ dataDir, fallback: false }];
  if (dataDir) {
    for (const delay of delays) plan.push({ dataDir, fallback: false, delay });
    if (fallbackDir) plan.push({ dataDir: fallbackDir(), fallback: true, delay: delays.at(-1) ?? 0 });
  }
  const errors = [];
  for (const [index, step] of plan.entries()) {
    if (step.delay) await wait(step.delay);
    try {
      return await create({ dataDir: step.dataDir, fallback: step.fallback, index });
    } catch (error) {
      const message = String(error?.message ?? error);
      errors.push(message);
      if (index < plan.length - 1) log('WebView2 start failed (try ' + (index + 1) + ' of ' + plan.length + '): ' + message);
    }
  }
  const last = errors.at(-1);
  const distinct = [...new Set(errors)];
  const error = new Error(distinct.length > 1 ? last + ' (earlier: ' + distinct.slice(0, -1).join('; ') + ')' : last);
  error.attempts = errors.length;
  throw error;
}
