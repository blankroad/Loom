// Ownership rules carried over from the old InputArbiter tests
// (crates/loom-console/tests/arbiter_rules.rs), revised for generation-bound leases and
// user-confirmed readiness (.loom/rebuild/lease-update.md).

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Ownership, reason } from '../src/ownership.mjs';

// Release the lease as observed now, as the UI and CLI do.
function rel(o, role, options = {}) {
  return o.release(role, { generation: o.generation, inputRevision: o.inputRevision, ...options });
}

function refused(fn, why, status = 409) {
  assert.throws(fn, error => error.status === status && error.reason === why, why);
}

test('row 1: the agent takes idle input, writes under its generation, and releases', () => {
  const o = new Ownership();
  o.take('agent');
  assert.equal(o.owner, 'agent');
  const lease = o.generation;
  o.check('agent', lease);
  o.wrote('agent');
  assert.equal(o.dirty, false, 'agent input never marks the human draft');
  rel(o, 'agent');
  assert.equal(o.owner, null);
  assert.ok(o.generation > lease);
});

test('writes need the current owner and generation', () => {
  const o = new Ownership();
  refused(() => o.check('agent', 0), reason.NOT_OWNER);
  refused(() => o.check('human', 0), reason.NOT_OWNER, 409);
  o.take('agent');
  refused(() => o.check('agent', undefined), reason.STALE, 400);
  refused(() => o.check('agent', o.generation - 1), reason.STALE);
});

test('a write composed before release and retake is stale, even for the same role', () => {
  const o = new Ownership();
  o.take('agent');
  const old = o.generation;
  rel(o, 'agent');
  o.take('agent');
  refused(() => o.check('agent', old), reason.STALE);
  o.check('agent', o.generation);
});

test('taking twice keeps the lease; only real changes bump the generation', () => {
  const o = new Ownership();
  o.take('agent');
  const lease = o.generation;
  o.take('agent');
  assert.equal(o.generation, lease);
  rel(o, 'agent');
  const free = o.generation;
  refused(() => o.release('agent', { generation: lease }), reason.STALE);
  rel(o, 'agent');
  assert.equal(o.generation, free, 'releasing free input is a no-op');
});

test('row 6: a human take preempts the agent and a late agent write is refused', () => {
  const o = new Ownership();
  o.take('agent');
  const agentLease = o.generation;
  o.take('human');
  assert.equal(o.owner, 'human');
  refused(() => o.check('agent', agentLease), reason.HUMAN_OWNS);
  refused(() => o.take('agent'), reason.HUMAN_OWNS);
  refused(() => rel(o, 'agent'), reason.NOT_OWNER);
});

test('a human keystroke never takes input implicitly', () => {
  const o = new Ownership();
  o.take('agent');
  refused(() => o.check('human', o.generation), reason.NOT_OWNER);
  assert.equal(o.owner, 'agent');
});

test('M1 (e)/(f2): human input keeps the agent out until the user marks the pane ready', () => {
  const o = new Ownership();
  o.take('human');
  o.check('human', o.generation);
  o.wrote('human');
  rel(o, 'human');
  assert.equal(o.dirty, true, 'a plain release leaves the draft protected');
  refused(() => o.take('agent'), reason.DIRTY);
  o.take('human');
  rel(o, 'human', { ready: true });
  assert.equal(o.dirty, false);
  o.take('agent');
  assert.equal(o.owner, 'agent');
});

test('ambiguous edits never clear dirty: Enter, Ctrl-C, Ctrl-D and Ctrl-U all stay dirty', () => {
  for (const key of ['ls\r', '\x03', '\x04', '\x15', 'echo "open quote\r']) {
    const o = new Ownership();
    o.take('human');
    o.wrote('human', key);
    rel(o, 'human');
    refused(() => o.take('agent'), reason.DIRTY);
  }
});

test('only the user can mark a pane ready, and only while owning it', () => {
  const o = new Ownership();
  o.take('human');
  o.wrote('human');
  rel(o, 'human');
  refused(() => rel(o, 'agent', { ready: true }), reason.READY_IS_HUMAN, 403);
  refused(() => rel(o, 'human', { ready: true }), reason.NOT_OWNER);
  assert.equal(o.dirty, true);
});

test('invalidation (disconnect, reopen, exit) drops the lease and stales old writes', () => {
  const o = new Ownership();
  o.take('human');
  const lease = o.generation;
  o.invalidate();
  assert.equal(o.owner, null);
  refused(() => o.check('human', lease), reason.NOT_OWNER);
  o.take('human');
  refused(() => o.check('human', lease), reason.STALE);
});

test('a stale release changes nothing, even when the same role owns a newer lease', () => {
  const o = new Ownership();
  o.take('human');
  const decided = o.generation;
  rel(o, 'human'); // another tab released
  o.take('human'); // and took again
  o.wrote('human');
  refused(() => o.release('human', { generation: decided }), reason.STALE);
  refused(() => o.release('human', { generation: decided, ready: true, inputRevision: o.inputRevision }), reason.STALE);
  assert.equal(o.owner, 'human');
  assert.equal(o.dirty, true);
  refused(() => o.release('human', {}), reason.STALE, 400);
});

test('a ready confirmation cannot clear a draft typed after it began', () => {
  const o = new Ownership();
  o.take('human');
  o.wrote('human');
  const confirmed = { generation: o.generation, inputRevision: o.inputRevision };
  o.wrote('human'); // typed while the dialog was open
  refused(() => o.release('human', { ...confirmed, ready: true }), reason.STALE_INPUT);
  assert.equal(o.owner, 'human');
  assert.equal(o.dirty, true);
  refused(() => o.release('human', { generation: o.generation, ready: true }), reason.STALE_INPUT, 400);
  rel(o, 'human', { ready: true });
  assert.equal(o.dirty, false);
});

test('a barrier veto leaves the lease untouched', () => {
  const o = new Ownership();
  o.take('agent');
  const lease = o.generation;
  const veto = () => { throw Object.assign(new Error('draining'), { status: 409 }); };
  assert.throws(() => o.take('human', { beforeChange: veto }), /draining/);
  assert.throws(() => rel(o, 'agent', { beforeChange: veto }), /draining/);
  assert.equal(o.owner, 'agent');
  assert.equal(o.generation, lease);
});
