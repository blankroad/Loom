// Input ownership for one pane. A pure state machine with no I/O.
//
// Rules, from the old InputArbiter (crates/loom-console/src/arbiter.rs) as revised by
// the preliminary review (.loom/rebuild/lease-update.md):
// - Input is a lease: owner null | 'human' | 'agent' plus a generation. Every write
//   names the generation it was composed under and is accepted only from the current
//   owner in the current generation. A write queued or in flight across a take,
//   release, disconnect or reopen is refused, even when the same role takes again.
// - The human always wins. A human take preempts the agent. Taking is explicit: a
//   human keystroke never takes input on its own.
// - The agent never takes input from the human.
// - Only the current owner releases.
// - Any human input marks the pane dirty. A generic PTY cannot know whether the program
//   in front considers a line finished (Ctrl-D, Ctrl-U and Enter in a continuation are
//   all ambiguous), so only the human clears it, by releasing with ready: true after
//   confirming the terminal is ready. While dirty the agent cannot take input.
// - A release names the generation it was decided under; a stale release is refused and
//   changes nothing. A ready release also names the input revision the user confirmed.
//   The revision increments synchronously whenever human bytes are accepted, so a ready
//   confirmation cannot clear a draft typed after it began, even within the same lease.
// - A transport may veto a lease change while accepted input is still draining (the
//   `beforeChange` barrier); the request fails with 409 and nothing changes.
// - Ownership belongs to the pane, not to a browser connection or an agent turn.

export class OwnershipError extends Error {
  constructor(message, reason, status = 409) {
    super(message);
    this.status = status;
    this.reason = reason;
  }
}

export const reason = Object.freeze({
  HUMAN_OWNS: 'human_owns',
  NOT_OWNER: 'not_owner',
  DIRTY: 'dirty',
  STALE: 'stale_generation',
  STALE_INPUT: 'stale_input_revision',
  READY_IS_HUMAN: 'ready_is_human',
});

export class Ownership {
  owner = null; // null | 'human' | 'agent'
  generation = 0; // increments on every lease change
  dirty = false; // the human typed since the last ready release
  inputRevision = 0; // increments on every accepted human write

  #bump(owner) {
    this.owner = owner;
    this.generation += 1;
  }

  take(role, { beforeChange } = {}) {
    if (role === 'human') {
      if (this.owner !== 'human') {
        beforeChange?.();
        this.#bump('human');
      }
      return;
    }
    if (this.owner === 'human') throw new OwnershipError('The user owns input on this pane', reason.HUMAN_OWNS);
    if (this.owner === 'agent') return;
    if (this.dirty) {
      throw new OwnershipError('The user typed in this pane and has not marked it ready; ask the user to release it as ready',
        reason.DIRTY);
    }
    beforeChange?.();
    this.#bump('agent');
  }

  release(role, { generation, ready = false, inputRevision, beforeChange } = {}) {
    if (!Number.isSafeInteger(generation)) throw new OwnershipError('generation must be the pane generation this release was decided under', reason.STALE, 400);
    if (ready && role !== 'human') throw new OwnershipError('Only the user can mark a pane ready', reason.READY_IS_HUMAN, 403);
    if (ready && !Number.isSafeInteger(inputRevision)) throw new OwnershipError('A ready release needs the inputRevision the user confirmed', reason.STALE_INPUT, 400);
    if (generation !== this.generation) throw new OwnershipError('Input lease changed since this release was decided', reason.STALE);
    if (this.owner === null) {
      if (ready) throw new OwnershipError('Take input before releasing it as ready', reason.NOT_OWNER);
      return;
    }
    if (this.owner !== role) throw new OwnershipError('Only the ' + this.owner + ' can release input', reason.NOT_OWNER);
    if (ready && inputRevision !== this.inputRevision) {
      throw new OwnershipError('The user typed after this ready confirmation began; confirm again', reason.STALE_INPUT);
    }
    beforeChange?.();
    if (ready) this.dirty = false;
    this.#bump(null);
  }

  // The transport changed underneath (disconnect, reopen, exit): nobody owns input and
  // anything composed for the old lease is stale.
  invalidate() {
    this.#bump(null);
  }

  // Throws unless `role` may write now under `generation`. Changes nothing.
  check(role, generation) {
    if (!Number.isSafeInteger(generation)) throw new OwnershipError('generation must be the pane generation the input was composed under', reason.STALE, 400);
    if (this.owner !== role) {
      if (this.owner === 'human') throw new OwnershipError('The user owns input on this pane', reason.HUMAN_OWNS);
      throw new OwnershipError('Take input before writing', reason.NOT_OWNER);
    }
    if (generation !== this.generation) throw new OwnershipError('Input lease changed since this input was composed', reason.STALE);
  }

  // Record an accepted write. Call after check() succeeded.
  wrote(role) {
    if (role === 'human') {
      this.dirty = true;
      this.inputRevision += 1;
    }
  }
}
