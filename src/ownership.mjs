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
// - Principals are 'human' or an agent ID ('agent' is the legacy root-token agent).
//   Agents are distinct: one agent never takes, writes or releases under another
//   agent's lease. `owner` keeps the legacy role view (null | 'human' | 'agent') and
//   `ownerAgent` names the agent holding it.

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
  AGENT_OWNS: 'agent_owns',
});

const roleOf = principal => principal === null ? null : principal === 'human' ? 'human' : 'agent';

export class Ownership {
  holder = null; // null | 'human' | agent ID
  generation = 0; // increments on every lease change
  dirty = false; // the human typed since the last ready release
  inputRevision = 0; // increments on every accepted human write

  get owner() { return roleOf(this.holder); } // null | 'human' | 'agent'
  get ownerAgent() { return this.owner === 'agent' ? this.holder : null; }

  #bump(holder) {
    this.holder = holder;
    this.generation += 1;
  }

  #refuse(principal) {
    if (this.holder === 'human') return new OwnershipError('The user owns input on this pane', reason.HUMAN_OWNS);
    if (this.owner === 'agent' && principal !== 'human') {
      return new OwnershipError('Agent ' + this.holder + ' owns input on this pane', reason.AGENT_OWNS);
    }
    return null;
  }

  take(principal, { beforeChange } = {}) {
    if (principal === 'human') {
      if (this.holder !== 'human') {
        beforeChange?.();
        this.#bump('human');
      }
      return;
    }
    if (this.holder === principal) return;
    const refused = this.#refuse(principal);
    if (refused) throw refused;
    if (this.dirty) {
      throw new OwnershipError('The user typed in this pane and has not marked it ready; ask the user to release it as ready',
        reason.DIRTY);
    }
    beforeChange?.();
    this.#bump(principal);
  }

  release(principal, { generation, ready = false, inputRevision, beforeChange } = {}) {
    if (!Number.isSafeInteger(generation)) throw new OwnershipError('generation must be the pane generation this release was decided under', reason.STALE, 400);
    if (ready && principal !== 'human') throw new OwnershipError('Only the user can mark a pane ready', reason.READY_IS_HUMAN, 403);
    if (ready && !Number.isSafeInteger(inputRevision)) throw new OwnershipError('A ready release needs the inputRevision the user confirmed', reason.STALE_INPUT, 400);
    if (generation !== this.generation) throw new OwnershipError('Input lease changed since this release was decided', reason.STALE);
    if (this.owner === null) {
      if (ready) throw new OwnershipError('Take input before releasing it as ready', reason.NOT_OWNER);
      return;
    }
    if (this.holder !== principal) {
      throw new OwnershipError('Only the ' + (this.owner === 'human' ? 'user' : 'agent ' + this.holder) + ' can release input',
        this.owner === 'agent' && principal !== 'human' ? reason.AGENT_OWNS : reason.NOT_OWNER);
    }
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

  // Throws unless `principal` may write now under `generation`. Changes nothing.
  check(principal, generation) {
    if (!Number.isSafeInteger(generation)) throw new OwnershipError('generation must be the pane generation the input was composed under', reason.STALE, 400);
    if (this.holder !== principal) throw this.#refuse(principal) ?? new OwnershipError('Take input before writing', reason.NOT_OWNER);
    if (generation !== this.generation) throw new OwnershipError('Input lease changed since this input was composed', reason.STALE);
  }

  // Record an accepted write. Call after check() succeeded.
  wrote(principal) {
    if (principal === 'human') {
      this.dirty = true;
      this.inputRevision += 1;
    }
  }
}
