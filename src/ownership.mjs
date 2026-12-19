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
// - An ordinary agent take never takes input from the human. A forced take (below) does.
// - Only the current owner releases.
// - Any human input marks the pane dirty. A generic PTY cannot know whether the program
//   in front considers a line finished (Ctrl-D, Ctrl-U and Enter in a continuation are
//   all ambiguous), so the human clears it, by releasing with ready: true after
//   confirming the terminal is ready. While dirty an ordinary agent take is refused.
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
//
// Sharing, force and the lock (team-plan/share/SHARE-M1.md):
// - While a pane is shared the user writes without a lease, under `shareEpoch` (E), and the
//   lease is the slot of one agent, which writes under `generation` (G) as before. E and G come
//   from one increasing sequence, so neither ever equals an earlier marker of this pane run.
//   The user and named agents turn sharing on; the user, or the agent that turned it on, turns
//   it off. Turning it off keeps the agent's lease and ends E at once.
// - Sharing a pane the user holds turns the user's G into E: keys typed under it before the
//   window hears of the change are neither refused nor lost. Only the agent slot gets a new G.
// - A user take ends sharing: the user holds input alone.
// - force: a named agent takes input the user holds, or a pane the user left dirty. It never
//   takes from another agent. The old lease's unsent input is discarded and, on a dirty pane,
//   the transport is given one key meant to clear the line, after which the pane is no longer
//   dirty. What the program makes of the key is unknown here.
// - guarded: the user's lock. While on, no agent forces, the holder of the lease included, nor
//   turns sharing on. Ordinary takes, a running share and running leases are unaffected. It
//   lasts for the pane run.
// - reclaimed: the user took input back (from an agent, from sharing, or after a forced take).
//   Until the user releases it or shares the pane, force is refused.
// - controlRevision increments once per real change of any of this, never for input.
//   inputEvents keeps the latest INPUT_EVENTS_MAX of them that another party should hear about.

import { LEGACY_AGENT } from './agent-id.mjs';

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
  LOCKED: 'locked',
  NOT_SHARER: 'not_sharer',
  HUMAN_ONLY: 'human_only',
  AGENT_ONLY: 'agent_only',
  NAMED_AGENT_ONLY: 'named_agent_only',
});

/** How many events a pane keeps. Their `seq` is consecutive, so a reader sees what it missed. */
export const INPUT_EVENTS_MAX = 16;

const roleOf = principal => principal === null ? null : principal === 'human' ? 'human' : 'agent';

/** Throws 403 unless `principal` may ever use `action`: 'force', 'share' or 'guard'. */
export function permit(action, principal) {
  if (action === 'guard') {
    if (principal !== 'human') throw new OwnershipError('Only the user locks or unlocks a pane', reason.HUMAN_ONLY, 403);
    return;
  }
  if (action === 'force' && principal === 'human') {
    throw new OwnershipError('force is for agents; the user takes input with take', reason.AGENT_ONLY, 403);
  }
  if (principal === LEGACY_AGENT) {
    throw new OwnershipError('Set LOOM_AGENT to ' + (action === 'force' ? 'force a take' : 'share panes') + '; the shared legacy agent cannot',
      reason.NAMED_AGENT_ONLY, 403);
  }
}

export class Ownership {
  holder = null; // null | 'human' | agent ID
  generation = 0; // a new marker on every lease change
  dirty = false; // the human typed since the last ready release or line-clearing key of a force
  inputRevision = 0; // increments on every accepted human write
  shared = false;
  sharedBy = null; // who turned sharing on: 'human' or an agent ID
  sharedAt = null;
  shareEpoch = null; // the marker the user writes under while shared
  controlRevision = 0;
  guarded = false;
  reclaimed = false;
  inputEvents = [];
  #marker = 0; // the last marker given out, as a generation or a share epoch
  #events = 0; // the last event number
  #displaced = false; // a forced take overrode the user, who has not taken input back yet
  #carried = false; // E was the user's own lease when an agent turned sharing on
  #now;

  constructor({ now = Date.now } = {}) { this.#now = now; }

  get owner() { return roleOf(this.holder); } // null | 'human' | 'agent'
  get ownerAgent() { return this.owner === 'agent' ? this.holder : null; }

  /** The fields a pane view adds for sharing, force and the lock. */
  view() {
    return {
      shared: this.shared, sharedBy: this.sharedBy, sharedAt: this.sharedAt, shareEpoch: this.shareEpoch,
      controlRevision: this.controlRevision, guarded: this.guarded, reclaimed: this.reclaimed,
      inputEvents: this.inputEvents.map(event => ({ ...event })),
    };
  }

  #lease(holder) {
    this.holder = holder;
    this.generation = ++this.#marker;
  }

  #unshare() {
    this.shared = false;
    this.sharedBy = null;
    this.sharedAt = null;
    this.shareEpoch = null;
    this.#carried = false;
  }

  // Call after the change and its controlRevision. `from`: who held the lease before it.
  #record(type, by, from, { dirty = this.dirty, cleared = false, dropped = 0 } = {}) {
    const event = { seq: ++this.#events, type, by, at: this.#now(), from, dirty, cleared, dropped, controlRevision: this.controlRevision };
    this.inputEvents.push(event);
    if (this.inputEvents.length > INPUT_EVENTS_MAX) this.inputEvents.shift();
    return { ...event };
  }

  #refuse(principal) {
    if (this.holder === 'human') return new OwnershipError('The user owns input on this pane', reason.HUMAN_OWNS);
    if (this.owner === 'agent' && principal !== 'human') {
      return new OwnershipError('Agent ' + this.holder + ' owns input on this pane', reason.AGENT_OWNS);
    }
    return null;
  }

  #refuseGuarded() {
    if (this.guarded) {
      throw new OwnershipError('The user locked this pane: agents cannot force a take or turn sharing on; ask the user', reason.LOCKED);
    }
  }

  take(principal, { beforeChange } = {}) {
    if (this.holder === principal) return;
    const from = this.holder;
    if (principal === 'human') {
      beforeChange?.();
      const ended = this.shared;
      const back = from !== null || ended || this.#displaced;
      this.#unshare();
      this.#lease('human');
      this.reclaimed = back;
      this.#displaced = false;
      this.controlRevision += 1;
      if (ended) this.#record('share_off', 'human', from);
      return;
    }
    const refused = this.#refuse(principal);
    if (refused) throw refused;
    if (this.dirty && !this.shared) {
      throw new OwnershipError('The user typed in this pane and has not marked it ready; ask the user to release it as ready',
        reason.DIRTY);
    }
    beforeChange?.();
    this.#lease(principal);
    this.controlRevision += 1;
  }

  /**
   * A named agent takes input from the user, or takes a free pane whatever was typed in it.
   * `discard()` drops the transport's unsent input and returns the bytes dropped; it runs first,
   * so when it throws nothing changed. `clear(generation)` runs under the new lease of a dirty
   * pane and returns true once the transport has the key meant to clear the line. That ends
   * `dirty` and is the event's `cleared`; it does not say the line is gone. Returns the event,
   * or null when nothing of the user's was overridden. On a shared pane this is a plain take
   * without the barrier: the user's input there is still valid and stays.
   */
  force(principal, { discard, clear } = {}) {
    permit('force', principal);
    this.#refuseGuarded(); // also the agent that holds the lease: its plain take still succeeds
    if (this.holder === principal) return null;
    if (this.owner === 'agent') throw this.#refuse(principal);
    if (this.shared) {
      this.#lease(principal);
      this.controlRevision += 1;
      return null;
    }
    if (this.reclaimed) {
      throw new OwnershipError('The user took input back on this pane; force works again after the user releases or shares it', reason.LOCKED);
    }
    const from = this.holder;
    const dirty = this.dirty;
    const dropped = discard?.() ?? 0;
    this.#lease(principal);
    this.controlRevision += 1;
    const cleared = dirty && clear?.(this.generation) === true;
    if (cleared) this.dirty = false;
    if (from === null && !dirty && dropped === 0) return null;
    this.#displaced = true;
    return this.#record('force', principal, from, { dirty, cleared, dropped });
  }

  /** Turn sharing on or off. Returns the event, or null when it already was so. */
  share(principal, on, { beforeChange } = {}) {
    permit('share', principal);
    if (this.shared === on) return null;
    const from = this.holder;
    if (!on) {
      if (principal !== 'human' && this.sharedBy !== principal) {
        throw new OwnershipError((this.sharedBy === 'human' ? 'The user' : 'Agent ' + this.sharedBy) + ' shared this pane; only '
          + (this.sharedBy === 'human' ? 'the user' : 'that agent or the user') + ' turns it off', reason.NOT_SHARER);
      }
      this.#unshare();
      this.controlRevision += 1;
      return this.#record('share_off', principal, from);
    }
    if (principal !== 'human') {
      this.#refuseGuarded();
      if (this.owner === 'agent' && from !== principal) throw this.#refuse(principal);
    }
    if (from === 'human') {
      // The user's own waiting input is no reason to wait: its marker stays valid.
      this.shareEpoch = this.generation;
      this.#lease(null);
      this.#carried = principal !== 'human';
    } else {
      beforeChange?.();
      this.shareEpoch = ++this.#marker;
    }
    this.shared = true;
    this.sharedBy = principal;
    this.sharedAt = this.#now();
    this.reclaimed = false;
    if (principal === 'human') this.#displaced = false;
    this.controlRevision += 1;
    return this.#record('share_on', principal, from);
  }

  /** The user's lock. Returns the event, or null when it already was so. */
  guard(principal, on) {
    permit('guard', principal);
    if (this.guarded === on) return null;
    this.guarded = on;
    this.controlRevision += 1;
    return this.#record(on ? 'guard_on' : 'guard_off', principal, this.holder);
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
    this.#lease(null);
    this.reclaimed = false;
    this.controlRevision += 1;
  }

  // The transport changed underneath (disconnect, reopen, exit): nobody owns input, sharing is
  // off and anything composed for the old lease or epoch is stale.
  invalidate() {
    const from = this.holder;
    const ended = this.shared;
    this.#unshare();
    this.#lease(null);
    this.reclaimed = false;
    this.controlRevision += 1;
    if (ended) this.#record('invalidated', null, from);
  }

  /** Whether input queued under `marker` may still be sent: the current lease's, or the user's while shared. */
  accepts(marker) {
    return (this.holder !== null && marker === this.generation) || (this.shared && marker === this.shareEpoch);
  }

  /**
   * Whether a user write must name the pane run: while shared, unless E is the lease the user was
   * already typing under when an agent turned sharing on (such input was composed without one).
   */
  get needsRun() { return this.shared && !this.#carried; }

  // Throws unless `principal` may write now under `generation` (the user's is the share epoch
  // while shared). Changes nothing.
  check(principal, generation) {
    if (!Number.isSafeInteger(generation)) throw new OwnershipError('generation must be the pane generation the input was composed under', reason.STALE, 400);
    const sharing = this.shared && principal === 'human';
    if (!sharing && this.holder !== principal) throw this.#refuse(principal) ?? new OwnershipError('Take input before writing', reason.NOT_OWNER);
    if (generation !== (sharing ? this.shareEpoch : this.generation)) {
      throw new OwnershipError('Input lease changed since this input was composed', reason.STALE);
    }
  }

  // Record an accepted write. Call after check() succeeded.
  wrote(principal) {
    if (principal === 'human') {
      this.dirty = true;
      this.inputRevision += 1;
    }
  }
}
