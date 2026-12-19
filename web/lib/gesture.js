// Gesture epochs. A user gesture (key, paste, clipboard shortcut, IME composition, release
// confirmation) is bound to the input lease in force when it began. Asynchronous completions
// (clipboard read, IME commit, a confirm dialog) are checked against that epoch at the end and
// discarded when the lease moved in between, even if the human holds input again by then.
// While a pane is shared the human types without a lease, under its share epoch; when sharing is
// turned on over the human's own lease the epoch is that generation, so a gesture begun before
// it completes after it.

/** What the human types under: the share epoch while shared, else the human's lease generation, or null when the human can't type into the pane. */
export function leaseEpoch(info) {
  if (!info || info.status !== 'running' || !(info.shared || info.owner === 'human')) return null;
  const epoch = info.shared ? info.shareEpoch : info.generation;
  return Number.isSafeInteger(epoch) ? epoch : null;
}

/** True only while the lease captured at the gesture is still the one in force. */
export function epochStillValid(epoch, info) {
  return epoch !== null && epoch !== undefined && leaseEpoch(info) === epoch;
}

/**
 * Start a clipboard read inside the gesture that asked for it. Resolves { text }, or { failed: true }
 * where the window has no clipboard or the read is refused; it never throws or rejects.
 */
export async function readClipboard() {
  try { return { text: String(await navigator.clipboard.readText() ?? '') }; } catch { return { failed: true }; }
}

/** Write text to the clipboard inside the gesture that asked for it. Resolves whether it worked. */
export async function writeClipboard(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
}

/**
 * Body for a human release, from the pane state captured when the release action began.
 * A ready release also names the input revision the user confirmed against, so new human
 * input in between (from any tab) makes the server refuse it instead of clearing a new draft.
 */
export function releaseBody(captured, { ready = false } = {}) {
  if (!captured || !Number.isSafeInteger(captured.generation)) throw new Error('release needs the captured generation');
  const body = { action: 'release', generation: captured.generation, ...(captured.run === undefined ? {} : { run: captured.run }) };
  if (ready) {
    if (!Number.isSafeInteger(captured.inputRevision)) throw new Error('ready release needs the captured inputRevision');
    body.ready = true;
    body.inputRevision = captured.inputRevision;
  }
  return body;
}
