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
//
// discard() drops that backlog for a forced take and returns the bytes dropped. A write the
// operating system is working on at that moment cannot be withdrawn:
// - Unix: its task is cut to what was already written and stays in the queue until its callback,
//   so it is never retried and the next write does not start a second writer. The kernel may
//   still have taken part of it, so the returned count is an upper bound.
// - Windows: that write stays buffered and is not counted; everything after it goes.
// Neither path closes the terminal or touches bytes the program can already read.

export class UnsupportedPtyError extends Error {}

// Drop what a net.Socket still buffers behind the write in flight. Node has no public call for
// this, so the stream state is checked against its own total before anything is changed.
function discardSocket(socket) {
  if (socket.writableLength === 0) return 0;
  const state = socket._writableState;
  const buffered = state?.buffered;
  const from = state?.bufferedIndex;
  const waiting = Array.isArray(buffered) && Number.isInteger(from) ? buffered.slice(from) : null;
  const units = waiting?.reduce((sum, entry) => sum + entry.chunk.length, 0);
  if (!waiting || !Number.isInteger(state.pendingcb) || units + state.writelen !== state.length) {
    throw new UnsupportedPtyError('This Node version does not expose the waiting ConPTY input');
  }
  buffered.length = from;
  state.length -= units;
  state.pendingcb -= waiting.length;
  return waiting.reduce((sum, { chunk, encoding }) => sum + (typeof chunk === 'string' ? Buffer.byteLength(chunk, encoding) : chunk.length), 0);
}

export function ptyBacklog(term, platform = process.platform) {
  if (platform === 'win32') {
    if (typeof term?._isReady !== 'boolean' || !Array.isArray(term._deferreds) || !term._agent) {
      throw new UnsupportedPtyError('Unsupported node-pty Windows terminal internals; install node-pty 1.1.0');
    }
    let beforeReady = 0;
    let deferred = []; // where the waiting writes are in _deferreds, which also holds resizes
    return {
      // Call with the byte length of every accepted write, just before term.write, which
      // appends one entry to _deferreds until ConPTY is ready.
      wrote(bytes) {
        if (term._isReady) return;
        beforeReady += bytes;
        deferred.push(term._deferreds.length);
      },
      discard() {
        if (term._isReady) return discardSocket(term._agent.inSocket);
        const dropped = beforeReady;
        for (const index of deferred) term._deferreds[index] = { run() {} };
        deferred = [];
        beforeReady = 0;
        return dropped;
      },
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
  const pending = () => {
    let total = 0;
    for (const task of term._writeStream._writeQueue) total += task.buffer.byteLength - task.offset;
    return total;
  };
  return {
    wrote() {},
    pending,
    discard() {
      const tasks = term._writeStream._writeQueue;
      const dropped = pending();
      if (tasks.length) {
        tasks.length = 1;
        tasks[0].buffer = tasks[0].buffer.subarray(0, tasks[0].offset);
      }
      return dropped;
    },
  };
}
