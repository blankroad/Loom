// The agent socket: the same HTTP API as the loopback port, reached through a local socket whose
// file permissions are the agent's only credential.
//
// POSIX: a Unix socket next to the session file (session.sock), mode 0600 in a 0700 directory.
//   - A path the kernel cannot bind (sun_path) is refused with the reason.
//   - A socket left by a crashed server is removed; one that answers belongs to another Loom, and
//     this server does not start.
//   - The socket is bound under a temporary name and hard-linked into place, so it is never
//     visible before chmod 0600, two servers cannot both claim the path, and closing removes only
//     the socket this server created (same device and inode).
// Windows: a named pipe (Node cannot listen on AF_UNIX there) with a random name per start, which
//   only the 0600 session file records. The pipe ends with the process.

import { randomBytes } from 'node:crypto';
import { chmodSync, linkSync, lstatSync, mkdirSync, rmSync } from 'node:fs';
import { createConnection } from 'node:net';
import { dirname, join } from 'node:path';

// sun_path is 104 bytes on macOS and BSD, 108 on Linux, including the terminating NUL.
export const SOCKET_PATH_MAX = 103;
const PROBE_MS = 1000;

export const isPipe = address => address.startsWith('\\\\');

function lstat(path) {
  try { return lstatSync(path); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

/** 'live', 'stale' (nothing listens), or an error code. */
export function probeSocket(path, ms = PROBE_MS) {
  return new Promise(done => {
    const socket = createConnection(path);
    const finish = value => { clearTimeout(timer); socket.destroy(); done(value); };
    const timer = setTimeout(() => finish('live'), ms); // accepted but silent still holds the path
    socket.once('connect', () => finish('live'));
    socket.once('error', error => finish(error.code === 'ECONNREFUSED' || error.code === 'ENOENT' ? 'stale' : error.code || 'error'));
  });
}

function listen(server, address) {
  return new Promise((resolve, reject) => {
    const failed = error => reject(error);
    server.once('error', failed);
    server.listen(address, () => { server.off('error', failed); resolve(); });
  });
}

function check(path) {
  const length = Buffer.byteLength(path);
  if (length > SOCKET_PATH_MAX) {
    throw new Error('The agent socket path ' + path + ' is ' + length + ' bytes; Unix sockets allow at most '
      + SOCKET_PATH_MAX + '. Set LOOM_SESSION_FILE to a shorter path');
  }
}

// The socket's directory: created 0700, or made 0700 when this account owns it.
function privateDirectory(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = lstatSync(dir);
  if (typeof process.getuid === 'function' && info.uid === process.getuid() && (info.mode & 0o777) !== 0o700) chmodSync(dir, 0o700);
}

/**
 * Listen on the agent socket. Resolves { address, close() }; close() stops the server and removes
 * the socket only if it is still the one this call created.
 */
export async function listenAgent(server, address) {
  if (isPipe(address)) {
    await listen(server, address);
    return { address, close: done => server.close(done) };
  }
  check(address);
  const dir = dirname(address);
  // Bound first under a short random name in the same directory, then linked into place.
  const temporary = join(dir, '.' + randomBytes(6).toString('hex') + '.sock');
  check(temporary);
  privateDirectory(dir);

  const existing = lstat(address);
  if (existing) {
    if (!existing.isSocket()) throw new Error(address + ' exists and is not a socket; move it away to start Loom');
    const state = await probeSocket(address);
    if (state === 'live') throw new Error('Another Loom is using the agent socket ' + address + '; use it with loom up, or stop it first');
    if (state !== 'stale') throw new Error('Cannot check the agent socket ' + address + ' (' + state + ')');
    rmSync(address, { force: true });
  }

  await listen(server, temporary);
  try {
    chmodSync(temporary, 0o600);
    linkSync(temporary, address);
  } catch (error) {
    await new Promise(resolve => server.close(() => resolve()));
    rmSync(temporary, { force: true });
    if (error.code === 'EEXIST') throw new Error('Another Loom claimed the agent socket ' + address + ' while this one started');
    throw error;
  }
  rmSync(temporary, { force: true });
  const mine = lstatSync(address);
  return {
    address,
    close(done) {
      // Node removes the bound (temporary) name on close; the linked name is removed here.
      const now = lstat(address);
      if (now && now.dev === mine.dev && now.ino === mine.ino) rmSync(address, { force: true });
      server.close(done);
    },
  };
}
