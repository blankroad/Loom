// Single instance. The first app listens on a per-user local socket (a named pipe on Windows).
// A later launch for the same session file and port connects, asks the first one to bring its
// window to the front, and exits without starting a server.

import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';

export function instanceAddress({ sessionFile, port, platform = process.platform, env = process.env }) {
  const key = createHash('sha256').update(resolve(String(sessionFile)) + '\0' + String(port)).digest('hex').slice(0, 16);
  let user = 'user';
  try { user = userInfo().username.replace(/[^A-Za-z0-9_.-]/g, '_') || user; } catch { /* keep default */ }
  if (platform === 'win32') return '\\\\.\\pipe\\loom-desktop-' + user + '-' + key;
  // macOS tmpdir() is already per user. Keep the path short: sockets are limited to ~104 bytes.
  return join(env.XDG_RUNTIME_DIR || tmpdir(), 'loom-desktop-' + key + '.sock');
}

function knock(address, timeoutMs) {
  return new Promise(resolvePromise => {
    const socket = createConnection(address);
    let reply = '';
    const finish = value => { clearTimeout(timer); socket.destroy(); resolvePromise(value); };
    const timer = setTimeout(() => finish('timeout'), timeoutMs);
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write('focus\n'));
    socket.on('data', chunk => { reply += chunk; if (reply.includes('\n')) finish('running'); });
    socket.on('error', error => finish(error.code === 'ENOENT' || error.code === 'ECONNREFUSED' ? 'absent' : 'error'));
    socket.on('close', () => finish(reply ? 'running' : 'absent'));
  });
}

function listen(address, onFocus) {
  return new Promise((resolvePromise, reject) => {
    const server = createServer(socket => {
      socket.setEncoding('utf8');
      let line = '';
      socket.on('data', chunk => {
        line += chunk;
        if (!line.includes('\n')) { if (line.length > 64) socket.destroy(); return; }
        if (line.startsWith('focus')) { try { onFocus(); } catch { /* best effort */ } }
        socket.end('ok\n');
      });
      socket.on('error', () => {});
    });
    server.once('error', reject);
    server.listen(address, () => { server.off('error', reject); resolvePromise(server); });
  });
}

/**
 * Claim the instance. Resolves { close() } for the first app, or null when another app is
 * already running (it has been asked to focus its window).
 */
export async function claimInstance(address, onFocus = () => {}, { timeoutMs = 1500, settleMs = 150 } = {}) {
  const pipe = address.startsWith('\\\\');
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const server = await listen(address, onFocus);
      return {
        address,
        close() {
          server.close();
          if (!pipe) { try { rmSync(address, { force: true }); } catch { /* gone */ } }
        },
      };
    } catch (error) {
      // Concurrent launches see the socket path as either in use or already existing.
      if (error.code !== 'EADDRINUSE' && error.code !== 'EEXIST') throw error;
      let state = await knock(address, timeoutMs);
      // A launch that has bound the path but is not listening yet refuses briefly: ask again
      // before treating the socket as stale.
      if (state === 'absent') { await new Promise(resolve => setTimeout(resolve, settleMs)); state = await knock(address, timeoutMs); }
      if (state === 'running' || state === 'timeout') return null;
      // Still nobody answers: a socket left by a crash. Remove it and try again.
      if (!pipe) { try { rmSync(address, { force: true }); } catch { /* gone */ } }
    }
  }
  return null;
}
