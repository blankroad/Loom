// Userspace input backlog of a node-pty terminal.
//
// node-pty's write() returns before the bytes reach the kernel. When the program in the
// pane stops reading, node-pty 1.1.0 keeps the rest in process memory:
// - Unix: UnixTerminal._writeStream._writeQueue holds {buffer, offset} tasks and retries
//   on EAGAIN (src/unixTerminal.ts CustomWriteStream).
// - Windows: before ConPTY is ready, writes wait in WindowsTerminal._deferreds; after
//   that they are buffered by the agent's inSocket (a net.Socket, writableLength).
// This adapter measures that backlog so the workspace can cap it and hold lease changes
// until it drains. It recognizes only those shapes and throws for anything else, so a
// node-pty upgrade fails loudly at spawn instead of silently losing the bound. node-pty
// is pinned to 1.1.0 in package.json for this reason.

export class UnsupportedPtyError extends Error {}

export function ptyBacklog(term, platform = process.platform) {
  if (platform === 'win32') {
    if (typeof term?._isReady !== 'boolean' || !Array.isArray(term._deferreds) || !term._agent) {
      throw new UnsupportedPtyError('Unsupported node-pty Windows terminal internals; install node-pty 1.1.0');
    }
    let beforeReady = 0;
    return {
      // Call with the byte length of every accepted write, before term.write.
      wrote(bytes) { if (!term._isReady) beforeReady += bytes; },
      pending() {
        if (!term._isReady) return beforeReady;
        const socket = term._agent.inSocket;
        if (!socket || typeof socket.writableLength !== 'number') {
          throw new UnsupportedPtyError('Unsupported node-pty ConPTY input socket; install node-pty 1.1.0');
        }
        return socket.writableLength;
      },
    };
  }
  const queue = term?._writeStream?._writeQueue;
  if (!Array.isArray(queue)) throw new UnsupportedPtyError('Unsupported node-pty Unix write queue; install node-pty 1.1.0');
  return {
    wrote() {},
    pending() {
      const tasks = term._writeStream._writeQueue;
      let total = 0;
      for (const task of tasks) total += task.buffer.byteLength - task.offset;
      return total;
    },
  };
}
