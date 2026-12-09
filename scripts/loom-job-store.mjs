// Durable job records for scripts/loom-job.mjs.
//
// One directory (LOOM_JOBS_DIR, absolute, or <cwd>/.loom/jobs), owner-only. Each job is
// a set of small files so that no two writers ever rewrite the same file:
//   <id>.json  job record; written only by the runner (running, then its result)
//   <id>.send  exclusive send intent (O_EXCL); created by exactly one dispatcher
//   <id>.sent  send result {outcome: submitted|uncertain|undeliverable}; by the intent holder
//   <id>.seen  last recipient state a dispatcher observed (display only, last writer wins)
//   <id>.ack   acknowledgement (O_EXCL, idempotent; only after a send attempt)
//   dispatch.lock/  directory held by the one active dispatch pass (see acquireDispatch)
// Delivery is derived from which files exist, so a crash at any point leaves a state
// that is either still pending (nothing sent) or visibly uncertain (never re-sent).
//
// The directory must be private: on POSIX it must belong to this user and grant no
// group or other access. It is created with mode 0700 and then checked; no directory is
// ever chmod'ed. A shared or foreign directory is refused with the command to fix it.

import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

export const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const OWNER_FILE = 0o600;

export class JobError extends Error {
  constructor(message, code = 1) { super(message); this.code = code; }
}

export function jobsDir(env = process.env, cwd = process.cwd()) {
  const configured = env.LOOM_JOBS_DIR;
  if (configured !== undefined && configured !== '') {
    if (!isAbsolute(configured)) throw new JobError('LOOM_JOBS_DIR must be an absolute path', 2);
    return resolve(configured);
  }
  return join(cwd, '.loom', 'jobs');
}

function privateDirectory(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32') return; // ACLs from the user profile; no POSIX mode
  const checked = statSync(dir);
  if (!checked.isDirectory()) throw new JobError(dir + ' is not a directory', 2);
  if (typeof process.getuid === 'function' && checked.uid !== process.getuid()) {
    throw new JobError('The job directory ' + dir + ' belongs to another user; use a private LOOM_JOBS_DIR', 2);
  }
  if ((checked.mode & 0o077) !== 0) {
    throw new JobError('The job directory ' + dir + ' is accessible to other users (mode '
      + (checked.mode & 0o777).toString(8) + '); run: chmod 700 ' + JSON.stringify(dir), 2);
  }
}

const LOCK = 'dispatch.lock';

export function openStore(dir) {
  privateDirectory(dir);
  const path = (id, ext) => join(dir, id + ext);

  function readJson(file) {
    try { return JSON.parse(readFileSync(file, 'utf8')); } catch (error) {
      if (error.code === 'ENOENT') return null;
      if (error instanceof SyntaxError) return { corrupt: true };
      throw error;
    }
  }

  // Atomic replace: readers see the old or the new record, never a partial one.
  function replace(file, value) {
    const temporary = file + '.' + process.pid + '.' + randomUUID().slice(0, 8) + '.tmp';
    writeFileSync(temporary, JSON.stringify(value) + '\n', { mode: OWNER_FILE });
    try { chmodSync(temporary, OWNER_FILE); } catch { /* not supported here */ }
    renameSync(temporary, file);
  }

  // Exclusive create. Returns false when the file already exists.
  function claim(file, value) {
    try {
      writeFileSync(file, JSON.stringify(value) + '\n', { mode: OWNER_FILE, flag: 'wx' });
      return true;
    } catch (error) {
      if (error.code === 'EEXIST') return false;
      throw error;
    }
  }

  return {
    dir,
    newId: () => randomUUID(),
    writeJob: job => replace(path(job.id, '.json'), job),
    readJob: id => readJson(path(id, '.json')),
    claimSend: (id, intent) => claim(path(id, '.send'), intent),
    readSend: id => readJson(path(id, '.send')),
    // Only the intent holder calls these two.
    writeSent: (id, result) => replace(path(id, '.sent'), result),
    releaseSend: id => rmSync(path(id, '.send'), { force: true }),
    writeSeen: (id, seen) => replace(path(id, '.seen'), seen),
    claimAck: (id, ack) => claim(path(id, '.ack'), ack),
    snapshot(id) {
      return {
        job: readJson(path(id, '.json')), send: readJson(path(id, '.send')), sent: readJson(path(id, '.sent')),
        seen: readJson(path(id, '.seen')), ack: readJson(path(id, '.ack')),
      };
    },
    ids() {
      return readdirSync(dir).filter(name => name.endsWith('.json')).map(name => name.slice(0, -5)).filter(id => ID.test(id));
    },

    // One dispatch pass at a time, local filesystem only. The lock is a directory with a
    // complete owner.json, built under a temporary name and renamed into place, so it is
    // never partial. It is broken only when its owner is a dead process on this host: the
    // breaker renames it to a tombstone named after that owner's token. A tombstone name
    // is used at most once, so a second breaker that judged the same owner dead cannot
    // take a fresh lock (the rename target already exists). A lock from another host or
    // a live process is honored; `holder` reports it for the operator.
    acquireDispatch() {
      const lock = join(dir, LOCK);
      const token = randomUUID();
      const staging = join(dir, LOCK + '.' + token + '.tmp');
      mkdirSync(staging, { mode: 0o700 });
      writeFileSync(join(staging, 'owner.json'), JSON.stringify({ token, pid: process.pid, host: hostname(), at: new Date().toISOString() }), { mode: OWNER_FILE });
      const take = () => { try { renameSync(staging, lock); return true; } catch { return false; } };
      let acquired = take();
      if (!acquired) {
        const holder = readJson(join(lock, 'owner.json'));
        if (holder?.token && holder.host === hostname() && !processAlive(holder.pid)) {
          try {
            renameSync(lock, join(dir, LOCK + '.broken-' + holder.token));
            acquired = take();
          } catch { /* someone else broke it first */ }
        }
      }
      if (!acquired) {
        rmSync(staging, { recursive: true, force: true });
        return null;
      }
      return () => {
        const owner = readJson(join(lock, 'owner.json'));
        if (owner?.token !== token) return;
        try { renameSync(lock, join(dir, LOCK + '.released-' + token)); } catch { return; }
        rmSync(join(dir, LOCK + '.released-' + token), { recursive: true, force: true });
      };
    },
    dispatchHolder: () => readJson(join(dir, LOCK, 'owner.json')),
  };
}

export function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

// A running record whose runner is gone on this host never completed: report it lost.
export function jobStatus(job) {
  if (!job || job.corrupt) return 'corrupt';
  if (job.status !== 'running') return job.status;
  if (job.runner?.host === hostname() && !processAlive(job.runner.pid)) return 'lost';
  return 'running';
}

// pending       completed, nothing sent yet
// sending       a dispatcher holds the send intent right now
// submitted     Herdr accepted the prompt; waiting for ack
// uncertain     a send may or may not have reached the agent (timeout, crash, unknown reply)
// undeliverable the bound agent instance is gone or was replaced; a human must handle it
// acknowledged  the agent ran ack
// none          still running, lost or corrupt: nothing to deliver
export function deliveryOf({ job, send, sent, ack }) {
  if (ack) return 'acknowledged';
  const status = jobStatus(job);
  if (status !== 'completed' && status !== 'failed') return 'none';
  if (sent?.outcome) return sent.outcome;
  if (send) {
    const holderAlive = send.host === hostname() && processAlive(send.pid);
    return holderAlive ? 'sending' : 'uncertain';
  }
  return 'pending';
}

export function view(store, id) {
  const snap = store.snapshot(id);
  const { job, seen } = snap;
  const valid = job && !job.corrupt;
  return {
    id,
    pane: valid ? job.pane : null,
    status: jobStatus(job),
    exitCode: valid ? job.exitCode ?? null : null,
    signal: valid ? job.signal ?? null : null,
    error: valid ? job.error ?? null : null,
    delivery: deliveryOf(snap),
    session: valid ? job.target?.session ?? null : null,
    agent: valid ? job.target?.name ?? null : null,
    recipientState: seen?.state ?? null,
    deliveryNote: snap.sent?.reason ?? seen?.note ?? null,
    program: valid ? job.program ?? null : null,
    startedAt: valid ? job.startedAt ?? null : null,
    finishedAt: valid ? job.finishedAt ?? null : null,
    submittedAt: snap.sent?.outcome === 'submitted' ? snap.sent.at : null,
    acknowledgedAt: snap.ack?.at ?? null,
  };
}

export function runnerIdentity() {
  return { pid: process.pid, host: hostname() };
}
