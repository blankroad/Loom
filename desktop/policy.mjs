// Navigation policy for the desktop window. Pure functions so the tests can check them without a GUI.
//
// The window shows one loopback origin: the Loom server it was started with. Everything else is
// either handed to the default browser (http and https links) or refused (file:, custom schemes).

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** Origin of the workspace URL. Refuses anything that is not plain HTTP on a loopback host. */
export function appOrigin(url) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' || !LOOPBACK.has(parsed.hostname)) {
    throw new Error('the desktop window only opens a loopback http URL');
  }
  return parsed.origin;
}

/**
 * Decide what to do with a navigation or new-window request.
 * Returns 'allow' (stay in the window), 'external' (open in the default browser) or 'block'.
 */
export function navigationDecision(target, origin) {
  if (typeof target !== 'string' || target === '') return 'block';
  if (target === 'about:blank') return 'allow';
  let parsed;
  try { parsed = new URL(target); } catch { return 'block'; }
  // The log view saves files through same-origin blob: links.
  if (parsed.protocol === 'blob:') {
    try { return new URL(target.slice('blob:'.length)).origin === origin ? 'allow' : 'block'; } catch { return 'block'; }
  }
  if (parsed.origin === origin) return 'allow';
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return 'external';
  return 'block';
}

/** Command and arguments that open an http(s) URL in the default browser, or null. */
export function externalOpenCommand(url, platform = process.platform) {
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const href = parsed.href;
  if (platform === 'darwin') return ['open', [href]];
  if (platform === 'win32') return ['rundll32.exe', ['url.dll,FileProtocolHandler', href]];
  return ['xdg-open', [href]];
}

/** Replace the browser token in a log line so it never reaches a terminal or log file. */
export function redactToken(line) {
  return String(line).replace(/#token=[^\s]*/g, '#token=<hidden>');
}
