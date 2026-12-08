// Gesture epochs. A user gesture (key, paste, clipboard shortcut, IME composition, release
// confirmation) is bound to the input lease in force when it began. Asynchronous completions
// (clipboard read, IME commit, a confirm dialog) are checked against that epoch at the end and
// discarded when the lease moved in between, even if the human holds input again by then.

/** The human's current lease generation, or null when the human can't type into the pane. */
export function leaseEpoch(info) {
  if (!info || info.owner !== 'human' || info.status !== 'running') return null;
  return Number.isSafeInteger(info.generation) ? info.generation : null;
}

/** True only while the lease captured at the gesture is still the one in force. */
export function epochStillValid(epoch, info) {
  return epoch !== null && epoch !== undefined && leaseEpoch(info) === epoch;
}

/**
 * Body for a human release, from the pane state captured when the release action began.
 * A ready release also names the input revision the user confirmed against, so new human
 * input in between (from any tab) makes the server refuse it instead of clearing a new draft.
 */
export function releaseBody(captured, { ready = false } = {}) {
  if (!captured || !Number.isSafeInteger(captured.generation)) throw new Error('release needs the captured generation');
  const body = { action: 'release', generation: captured.generation };
  if (ready) {
    if (!Number.isSafeInteger(captured.inputRevision)) throw new Error('ready release needs the captured inputRevision');
    body.ready = true;
    body.inputRevision = captured.inputRevision;
  }
  return body;
}
