#!/usr/bin/env node
// Foreground job runner and completion dispatcher.
//
//   node scripts/loom-job.mjs run --session NAME --agent NAME --pane ID -- EXECUTABLE [ARG...]
//   node scripts/loom-job.mjs dispatch [--watch]
//   node scripts/loom-job.mjs list
//   node scripts/loom-job.mjs ack JOB_ID
//
// `run` executes EXECUTABLE directly (no shell) in the foreground with inherited stdio,
// so the job stays visible in the pane where the user started it. The outcome comes from
// the real process exit, never from terminal text. Records live in LOOM_JOBS_DIR
// (absolute) or <cwd>/.loom/jobs. See scripts/loom-job-store.mjs for the file layout and
// scripts/loom-job-dispatch.mjs for delivery rules.

import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import { basename } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';

import { bindAgent, dispatchOnce } from './loom-job-dispatch.mjs';
import { deliveryOf, ID, JobError, jobsDir, openStore, runnerIdentity, view } from './loom-job-store.mjs';

const USAGE = `Usage:
  node scripts/loom-job.mjs run --session NAME --agent NAME --pane ID -- EXECUTABLE [ARG...]
  node scripts/loom-job.mjs dispatch [--watch]
  node scripts/loom-job.mjs list
  node scripts/loom-job.mjs ack JOB_ID

run       Run EXECUTABLE in this terminal's foreground (no shell; use bash -c or pwsh -Command
          explicitly for shell syntax). Records the real exit status or signal and returns it:
          the exit code, 128+N for signal N, 127 not found, 126 not executable, 125 when the
          job could not be started or bound to the Herdr agent.
dispatch  Send each finished job's event to the Herdr agent bound at run time, only while it
          is idle or done and interactive-ready, one prompt per agent until acknowledged.
          --watch keeps polling in the foreground until interrupted.
list      Print every job as JSON: id, pane, status, exitCode, signal, error, delivery, ...
ack       Acknowledge a delivered job event (idempotent). Waits up to 2.5 s for a send in
          flight; refused (exit 3) when nothing was delivered, so an ack cannot hide an event.

Environment: LOOM_JOBS_DIR (absolute job directory), LOOM_JOB_POLL_MS (watch interval, ms).`;

const PANE = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,63}$/;

function parseRun(argv) {
  const split = argv.indexOf('--');
  if (split === -1 || split === argv.length - 1) throw new JobError('run needs -- EXECUTABLE [ARG...]\n' + USAGE, 2);
  const options = {};
  const head = argv.slice(0, split);
  for (let i = 0; i < head.length; i += 2) {
    const name = head[i];
    const value = head[i + 1];
    if (!['--session', '--agent', '--pane'].includes(name) || value === undefined || value.startsWith('--')) {
      throw new JobError('Unexpected run option ' + name + '\n' + USAGE, 2);
    }
    options[name.slice(2)] = value;
  }
  for (const name of ['session', 'agent', 'pane']) {
    if (!options[name]) throw new JobError('run requires --' + name, 2);
  }
  if (!PANE.test(options.pane)) throw new JobError('--pane must be a pane ID such as w8:p3 or 4', 2);
  return { ...options, executable: argv[split + 1], args: argv.slice(split + 2) };
}

function exitForSignal(signal) {
  const number = constants.signals[signal];
  return number ? 128 + number : 128;
}

function launchExit(code) {
  if (code === 'ENOENT') return 127;
  if (code === 'EACCES' || code === 'EPERM' || code === 'EISDIR' || code === 'ENOEXEC') return 126;
  return 125;
}

async function run(argv, store) {
  const spec = parseRun(argv);
  let target;
  try { target = await bindAgent(spec.session, spec.agent); } catch (error) { throw new JobError(error.message, error.code ?? 125); }
  const job = {
    version: 1, id: store.newId(), pane: spec.pane, target, program: basename(spec.executable), argc: spec.args.length,
    status: 'running', exitCode: null, signal: null, error: null,
    startedAt: new Date().toISOString(), finishedAt: null, runner: runnerIdentity(),
  };
  store.writeJob(job); // durable before the process starts: a crash now reads as lost, not success
  process.stderr.write('loom-job ' + job.id + ': running ' + job.program + ' in pane ' + job.pane
    + '; the result goes to agent ' + target.name + '\n');

  let child;
  const forward = signal => () => { try { child?.kill(signal); } catch { /* already gone */ } };
  // Ctrl-C reaches the whole foreground process group, so the child already has SIGINT.
  // The runner stays alive to record the outcome.
  const handlers = { SIGINT: () => {}, SIGTERM: forward('SIGTERM'), SIGHUP: forward('SIGHUP') };
  for (const [signal, handler] of Object.entries(handlers)) process.on(signal, handler);
  const outcome = await new Promise(resolve => {
    try {
      child = spawn(spec.executable, spec.args, { stdio: 'inherit', windowsHide: false });
    } catch (error) {
      resolve({ error: error.code || 'ESPAWN' });
      return;
    }
    child.once('error', error => resolve({ error: error.code || 'ESPAWN' }));
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  for (const [signal, handler] of Object.entries(handlers)) process.off(signal, handler);

  let code;
  if (outcome.error) {
    job.error = outcome.error;
    code = launchExit(outcome.error);
  } else if (outcome.signal) {
    job.signal = outcome.signal;
    code = exitForSignal(outcome.signal);
  } else {
    job.exitCode = outcome.code;
    code = outcome.code;
  }
  job.status = !job.error && !job.signal && job.exitCode === 0 ? 'completed' : 'failed';
  job.finishedAt = new Date().toISOString();
  try {
    store.writeJob(job);
    process.stderr.write('loom-job ' + job.id + ': ' + job.status + ' ('
      + (job.error ? 'launch error ' + job.error : job.signal ? 'signal ' + job.signal : 'exit ' + job.exitCode) + ')\n');
  } catch (error) {
    // The record stays "running" and reads as lost once this runner exits; never success.
    process.stderr.write('loom-job ' + job.id + ': could not record the result: ' + error.message + '\n');
  }
  return code;
}

async function dispatch(argv, store) {
  const watch = argv.includes('--watch');
  if (argv.some(arg => arg !== '--watch')) throw new JobError('dispatch takes only --watch', 2);
  const log = line => process.stderr.write('loom-job dispatch: ' + line + '\n');
  if (!watch) {
    process.stdout.write(JSON.stringify(await dispatchOnce(store, { log }), null, 2) + '\n');
    return 0;
  }
  const interval = Math.max(250, Number(process.env.LOOM_JOB_POLL_MS) || 2000);
  let stop = false;
  const cancel = () => { stop = true; };
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  log('watching ' + store.dir + ' every ' + interval + ' ms; Ctrl-C stops');
  const lastWaiting = new Map();
  while (!stop) {
    for (const entry of await dispatchOnce(store, { log })) {
      if (entry.action !== 'waiting' && entry.action !== 'skipped') continue;
      const key = entry.id ?? 'pass';
      if (lastWaiting.get(key) !== entry.reason) log((entry.id ? 'job ' + entry.id + ' waiting: ' : '') + entry.reason);
      lastWaiting.set(key, entry.reason);
    }
    for (let waited = 0; waited < interval && !stop; waited += 250) await pause(250);
  }
  process.off('SIGINT', cancel);
  process.off('SIGTERM', cancel);
  log('stopped');
  return 0;
}

function list(argv, store) {
  if (argv.length) throw new JobError('list takes no arguments', 2);
  const jobs = store.ids().map(id => view(store, id))
    .sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)) || a.id.localeCompare(b.id));
  process.stdout.write(JSON.stringify(jobs, null, 2) + '\n');
  return 0;
}

// An acknowledgement is a delivery receipt: it needs a recorded send result first
// (submitted or uncertain). The agent can act before the dispatcher records the result,
// so an ack that finds the send still in flight waits up to ACK_WAIT_MS for it; a send
// that turns out to have delivered nothing returns to pending and the ack is refused.
// Repeating an ack is a no-op. Pending, undeliverable, running and lost jobs cannot be
// acknowledged, so an ack can never hide an event that was not sent.
const ACKABLE = new Set(['submitted', 'uncertain', 'acknowledged']);
const ACK_WAIT_MS = 2500;

async function ack(argv, store) {
  const [id, ...rest] = argv;
  if (!ID.test(id ?? '') || rest.length) throw new JobError('ack takes one job ID', 2);
  if (!store.readJob(id)) throw new JobError('No job ' + id);
  let snapshot = store.snapshot(id);
  let delivery = deliveryOf(snapshot);
  for (let waited = 0; delivery === 'sending' && waited < ACK_WAIT_MS; waited += 100) {
    await pause(100);
    snapshot = store.snapshot(id);
    delivery = deliveryOf(snapshot);
  }
  if (delivery === 'sending') {
    throw new JobError('Job ' + id + ' is still being sent; run the same ack again in a few seconds', 3);
  }
  // Without a recorded send result, "uncertain" could be a partially written or
  // just-released intent. Reconcile it with no dispatcher mutating the queue.
  let release;
  if (delivery === 'uncertain' && !snapshot.sent?.outcome) {
    release = store.acquireDispatch();
    if (!release) throw new JobError('A dispatcher is still active; run the same ack again in a few seconds', 3);
  }
  try {
    if (release) {
      snapshot = store.snapshot(id);
      delivery = deliveryOf(snapshot);
      if (delivery === 'uncertain' && !snapshot.sent?.outcome
        && (!Number.isSafeInteger(snapshot.send?.pid) || typeof snapshot.send?.host !== 'string')) {
        throw new JobError('Job ' + id + ' has an incomplete send record; inspect the queue before proceeding', 3);
      }
    }
    if (!ACKABLE.has(delivery)) {
      throw new JobError('Job ' + id + ' has no delivered event to acknowledge (delivery: ' + delivery + ')', 3);
    }
    store.claimAck(id, { at: new Date().toISOString(), pid: process.pid }); // already acknowledged: no-op
    process.stdout.write(JSON.stringify(view(store, id)) + '\n');
    return 0;
  } finally {
    release?.();
  }
}

export async function main(argv) {
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === 'help') {
    process.stdout.write(USAGE + '\n');
    return command ? 0 : 2;
  }
  const store = openStore(jobsDir());
  switch (command) {
    case 'run': return run(rest, store);
    case 'dispatch': return dispatch(rest, store);
    case 'list': return list(rest, store);
    case 'ack': return ack(rest, store);
    default: throw new JobError('Unknown command ' + command + '\n' + USAGE, 2);
  }
}

main(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => {
  process.stderr.write('loom-job: ' + error.message + '\n');
  process.exitCode = error instanceof JobError ? error.code : 1;
});
