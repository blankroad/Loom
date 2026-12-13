// A GUI launch (Finder, Dock, a desktop launcher) starts with a minimal PATH, so tools from
// Homebrew or a version manager (ssh wrappers, tcpdump, dumpcap, candump) are missing. Ask the
// user's login shell for its PATH once at startup. Failures and timeouts keep the current PATH.

import { spawn } from 'node:child_process';
import { userInfo } from 'node:os';

const BEGIN = '__LOOM_PATH_BEGIN__';
const END = '__LOOM_PATH_END__';

/** Extract the PATH printed between the markers; shell start-up noise around it is ignored. */
export function parseMarkedPath(output) {
  const text = String(output);
  const end = text.lastIndexOf(END);
  if (end < 0) return null;
  const begin = text.lastIndexOf(BEGIN, end);
  if (begin < 0) return null;
  const value = text.slice(begin + BEGIN.length, end).trim();
  return value === '' ? null : value;
}

/** Login-shell entries first, then entries only the current PATH had. Duplicates and blanks dropped. */
export function mergePath(preferred, current, delimiter = ':') {
  const seen = new Set();
  const out = [];
  for (const list of [preferred, current]) {
    for (const entry of String(list ?? '').split(delimiter)) {
      if (entry === '' || seen.has(entry)) continue;
      seen.add(entry);
      out.push(entry);
    }
  }
  return out.join(delimiter);
}

export function loginShell(env = process.env) {
  if (env.SHELL) return env.SHELL;
  try { return userInfo().shell || null; } catch { return null; }
}

/** Resolve the login shell's PATH. Resolves null on any failure; never rejects. */
export function loginShellPath({ shell = loginShell(), env = process.env, timeoutMs = 5000 } = {}) {
  if (!shell || process.platform === 'win32') return Promise.resolve(null);
  return new Promise(resolve => {
    let output = '';
    let child;
    const done = value => { clearTimeout(timer); resolve(value); };
    const timer = setTimeout(() => { try { child?.kill('SIGKILL'); } catch { /* gone */ } done(null); }, timeoutMs);
    try {
      // detached: a new session without a controlling terminal, so an interactive shell cannot
      // take over the terminal `npm run app` was started from.
      child = spawn(shell, ['-ilc', `printf '%s%s%s' '${BEGIN}' "$PATH" '${END}'`], {
        env, detached: true, stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch { done(null); return; }
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => { if (output.length < 1 << 20) output += chunk; });
    child.on('error', () => done(null));
    child.on('close', () => done(parseMarkedPath(output)));
  });
}
