#!/usr/bin/env node
// Local, foreground service entry point. Run it under a user service manager to keep
// scheduling outside Herdr. Only the workers it starts occupy Herdr panes.
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';

import { issueAgentToken } from '../src/agent-token.mjs';
import { loopbackOrigin } from '../src/cli.mjs';
import { readSession, sessionFile, writeSession } from '../src/config.mjs';
import { dispatchOnce, herdr, NAME, SESSION } from './loom-job-dispatch.mjs';
import { ID, openStore } from './loom-job-store.mjs';

const HELP = `Usage: node scripts/loom-team.mjs [--config FILE] <command>
  serve                                      Assign work and deliver job completions
  submit TASK ROLE PROMPT_FILE               Queue work for a configured role
  status                                     Show assignments and their Herdr locations
  read ID                                    Read an assignment
  ack ID                                     Acknowledge a received assignment
  cancel ID                                  Retire an unresolved assignment
  collect                                    Close unused task tabs back at their shells

Configuration: --config FILE or LOOM_TEAM_CONFIG. Serve occupies no Herdr pane.`;
const WORKSPACE = /^w[0-9a-z]+$/i;
const ENDED = new Set(['agent_not_found', 'agent_not_running', 'pane_not_found']);
const READY = new Set(['idle', 'done']);

function configuration(file) {
  if (!file) throw new Error('Set --config FILE or LOOM_TEAM_CONFIG');
  const filename = resolve(file);
  const base = dirname(filename);
  const value = JSON.parse(readFileSync(filename, 'utf8'));
  const { session, workspace, profiles, agentsPerTab = 2 } = value;
  if (!SESSION.test(session ?? '') || !WORKSPACE.test(workspace ?? '')) {
    throw new Error('Configure a Herdr session name and workspace ID');
  }
  if (![1, 2].includes(agentsPerTab)) throw new Error('agentsPerTab must be 1 or 2');
  if (!profiles || typeof profiles !== 'object' || Array.isArray(profiles) || !Object.keys(profiles).length) {
    throw new Error('Configure at least one role under profiles');
  }
  for (const [role, profile] of Object.entries(profiles)) {
    if (!NAME.test(role) || !NAME.test(profile?.kind ?? '') || !Array.isArray(profile.args ?? [])
      || (profile.args ?? []).some(arg => typeof arg !== 'string' || arg.includes('\0'))) {
      throw new Error('Invalid worker profile ' + role);
    }
  }
  const cwd = resolve(base, value.cwd ?? '.');
  if (!statSync(cwd).isDirectory()) throw new Error('cwd must be a directory');
  const stateDir = resolve(cwd, value.stateDir ?? '.loom/team');
  const jobsDir = resolve(cwd, value.jobsDir ?? '.loom/jobs');
  if (stateDir === jobsDir) throw new Error('stateDir and jobsDir must be different directories');
  return {
    session, workspace, profiles, agentsPerTab, cwd, filename,
    stateDir, jobsDir,
    deployment: JSON.stringify([session, workspace, cwd]),
    sessionFile: value.sessionFile ? resolve(cwd, value.sessionFile) : sessionFile(),
  };
}

const log = line => console.error('loom-team: ' + line);
const replyReason = reply => reply.error?.code ?? reply.failure ?? 'no_result';

function assignments(store) {
  return store.ids().map(id => store.readJob(id)).filter(record => record && !record.corrupt)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

function bindDeployment(config, store) {
  const marker = join(config.stateDir, 'deployment.json');
  if (!existsSync(marker)) {
    const unlock = store.acquireDispatch();
    if (!unlock) throw new Error('The queue is being initialized; try again');
    try {
      if (!existsSync(marker)) writeSession(marker, { deployment: config.deployment });
    } finally {
      unlock();
    }
  }
  if (readSession(marker)?.deployment !== config.deployment
    || assignments(store).some(job => job.deployment !== config.deployment)) {
    throw new Error('The queue belongs to another workspace or project; use a separate stateDir');
  }
}

function effective(store, job) {
  return store.snapshot(job.id).ack ? 'acknowledged' : job.status;
}

function writeCredentials(config, worker) {
  const root = readSession(config.sessionFile);
  const url = loopbackOrigin(root?.url ?? '');
  if (!url || !root?.agentToken) throw new Error('Start the Loom workspace server with the configured session file');
  writeSession(join(config.stateDir, worker.name + '.session.json'), {
    url, agentToken: issueAgentToken(root.agentToken, worker.name),
  });
}

function identity(agent) {
  return { terminalId: agent.terminal_id, nativeId: agent.agent_session?.value ?? null };
}

function isWorker(agent, worker) {
  if (!agent) return false;
  const observed = identity(agent);
  return observed.terminalId === worker.terminalId && observed.nativeId === worker.nativeId;
}

function update(store, job, status, note = null) {
  job.status = status;
  job.note = note;
  store.writeJob(job);
}

function groupPanes(records, task) {
  const tabs = new Map();
  for (const record of records) {
    const worker = record.worker;
    if (record.task !== task || !worker?.origin) continue;
    const { tabId, paneId } = worker.origin;
    if (!tabs.has(tabId)) tabs.set(tabId, new Map());
    tabs.get(tabId).set(paneId, worker.terminalId);
  }
  return tabs;
}

async function provision(config, store, job, records) {
  const profile = config.profiles[job.role];
  if (!profile) return update(store, job, 'queued', 'Role is no longer configured');
  // Herdr worker name limit and a unique suffix across tasks and service restarts.
  const worker = { name: 'loom-' + job.role.slice(0, 10) + '-' + job.id.replaceAll('-', '').slice(0, 16) };
  writeCredentials(config, worker);
  const workerEnv = [
    '--env', 'LOOM_SESSION_FILE=' + join(config.stateDir, worker.name + '.session.json'),
    '--env', 'LOOM_AGENT_TOKEN=',
    '--env', 'LOOM_BROWSER_TOKEN=',
    '--env', 'LOOM_URL=',
    '--env', 'LOOM_TEAM_CONFIG=' + config.filename,
    '--env', 'LOOM_JOBS_DIR=' + config.jobsDir,
    '--env', 'LOOM_PANE_GROUP=' + job.task,
  ];
  const groups = groupPanes(records, job.task);
  const [panes, tabs] = await Promise.all([
    herdr(config.session, ['pane', 'list', '--workspace', config.workspace]),
    herdr(config.session, ['tab', 'list', '--workspace', config.workspace]),
  ]);
  if (!panes.result || !tabs.result) {
    rmSync(join(config.stateDir, worker.name + '.session.json'), { force: true });
    return update(store, job, 'queued', 'Herdr workspace unavailable');
  }
  let placement;
  for (const tab of [...tabs.result.tabs].reverse()) {
    const owned = groups.get(tab.tab_id);
    const live = panes.result.panes.filter(pane => pane.tab_id === tab.tab_id);
    if (owned && !tab.focused && live.length && live.length < config.agentsPerTab
      && live.every(pane => owned.get(pane.pane_id) === pane.terminal_id)) {
      placement = live[0].pane_id;
      break;
    }
  }

  // Persist before the external call. A lost reply can mean a pane was created.
  update(store, job, 'allocating');
  const common = ['--cwd', config.cwd, ...workerEnv, '--no-focus'];
  const tabCount = tabs.result.tabs.filter(tab => groups.has(tab.tab_id)).length;
  const tabLabel = 'loom-' + job.task + (tabCount ? '-' + (tabCount + 1) : '');
  const answer = await herdr(config.session, placement
    ? ['pane', 'split', placement, '--direction', 'right', ...common]
    : ['tab', 'create', '--workspace', config.workspace, '--label', tabLabel, ...common]);
  const pane = answer.result?.pane ?? answer.result?.root_pane;
  if (!pane?.pane_id || !pane?.tab_id || !pane?.terminal_id) {
    return update(store, job, 'uncertain', 'Pane creation ' + replyReason(answer) + '; inspect Herdr');
  }
  Object.assign(worker, { tabId: pane.tab_id, paneId: pane.pane_id, terminalId: pane.terminal_id,
    origin: { tabId: pane.tab_id, paneId: pane.pane_id } });
  job.worker = worker;
  update(store, job, 'launching');
  const launched = await herdr(config.session, ['agent', 'start', worker.name, '--kind', profile.kind,
    '--pane', worker.paneId, '--timeout', '30000', '--', ...(profile.args ?? [])], { timeout: 33_000 });
  let agent = launched.result?.agent;
  if (agent?.terminal_id === worker.terminalId && profile.kind === 'claude' && !identity(agent).nativeId) {
    // Claude's session hook can arrive shortly after Herdr sees an interactive prompt.
    for (let attempt = 0; attempt < 8 && agent && !identity(agent).nativeId; attempt++) {
      await pause(250);
      agent = (await herdr(config.session, ['agent', 'get', worker.name], { timeout: 2500 })).result?.agent;
      if (agent?.terminal_id !== worker.terminalId) agent = null;
    }
  }
  if (!agent || (profile.kind === 'claude' && !identity(agent).nativeId)) {
    return update(store, job, 'uncertain', 'Worker startup ' + replyReason(launched) + '; inspect or cancel the assignment');
  }
  worker.nativeId = identity(agent).nativeId;
  return sendAssignment(config, store, job, agent);
}

async function sendAssignment(config, store, job, agent) {
  if (agent.terminal_id !== job.worker.terminalId) return update(store, job, 'uncertain', 'Worker terminal changed');
  if (job.worker.nativeId !== undefined && !isWorker(agent, job.worker)) {
    return update(store, job, 'uncertain', 'Worker session changed');
  }
  job.worker.nativeId = identity(agent).nativeId;
  if (!READY.has(agent.agent_status) || agent.interactive_ready !== true || agent.focused) {
    return update(store, job, 'ready', agent.focused ? 'User has the worker pane focused' : 'Worker is ' + agent.agent_status);
  }
  job.worker.paneId = agent.pane_id;
  job.worker.tabId = agent.tab_id;
  job.deliveryAttempted = true;
  update(store, job, 'submitting');
  const note = 'Loom assignment ' + job.id + ' · ' + job.task + ' · ' + job.role
    + '. In this project, read the task with node scripts/loom-team.mjs read ' + job.id
    + ', acknowledge with node scripts/loom-team.mjs ack ' + job.id + ', then perform the task.';
  const answer = await herdr(config.session, ['agent', 'prompt', job.worker.name, note,
    '--wait', '--until', 'working', '--until', 'blocked', '--timeout', '7000'], { timeout: 9000 });
  if (answer.result?.agent) return update(store, job, 'submitted');
  if (answer.error?.code === 'agent_blocked') {
    job.deliveryAttempted = false;
    return update(store, job, 'ready', 'Worker needs user input');
  }
  return update(store, job, 'uncertain', 'Prompt delivery ' + replyReason(answer) + '; inspect the assigned worker');
}

async function allocate(config, store) {
  const records = assignments(store);
  for (const job of records) {
    const state = effective(store, job);
    if (['allocating', 'launching', 'submitting'].includes(state)) {
      update(store, job, 'uncertain', 'Service stopped during ' + state + '; inspect Herdr');
      continue;
    }
    if (state === 'ready') {
      const lookup = await herdr(config.session, ['agent', 'get', job.worker.name]);
      if (lookup.result?.agent) await sendAssignment(config, store, job, lookup.result.agent);
      else if (ENDED.has(lookup.error?.code)) update(store, job, 'uncertain', 'Worker exited before assignment');
      continue;
    }
    if (state !== 'queued') continue;
    const history = records.filter(item => item !== job && item.task === job.task && item.role === job.role);
    if (history.some(item => ['ready', 'allocating', 'launching', 'submitting', 'submitted', 'uncertain'].includes(effective(store, item)))) continue;
    const previous = history.findLast(item => item.worker && effective(store, item) === 'acknowledged')?.worker;
    if (previous) {
      const result = await herdr(config.session, ['agent', 'get', previous.name]);
      if (result.result?.agent && isWorker(result.result.agent, previous)) {
        const { agent } = result.result;
        if (!READY.has(agent.agent_status) || !agent.interactive_ready || agent.focused) continue;
        writeCredentials(config, previous);
        job.worker = { ...previous };
        await sendAssignment(config, store, job, agent);
        continue;
      }
      if (!result.result && !ENDED.has(result.error?.code)) continue;
    }
    try { await provision(config, store, job, records); }
    catch (error) {
      update(store, job, job.status === 'queued' ? 'queued' : 'uncertain', error.message);
    }
  }
}

async function collect(config, store) {
  const records = assignments(store);
  const closing = [];
  const [panes, tabs] = await Promise.all([
    herdr(config.session, ['pane', 'list', '--workspace', config.workspace]),
    herdr(config.session, ['tab', 'list', '--workspace', config.workspace]),
  ]);
  if (!panes.result || !tabs.result) throw new Error('Cannot inspect the configured Herdr workspace');
  for (const tab of tabs.result.tabs) {
    const owners = records.filter(job => job.worker?.origin?.tabId === tab.tab_id);
    if (tab.focused || !owners.length || owners.some(job => !['acknowledged', 'cancelled'].includes(effective(store, job)))) continue;
    const owned = new Map(owners.map(job => [job.worker.origin.paneId, job.worker.terminalId]));
    const current = panes.result.panes.filter(pane => pane.tab_id === tab.tab_id);
    const eligible = group => group.length && group.every(pane => !pane.agent && !pane.focused
      && owned.get(pane.pane_id) === pane.terminal_id);
    if (!eligible(current)) continue;
    const [recentPanes, recentTabs] = await Promise.all([
      herdr(config.session, ['pane', 'list', '--workspace', config.workspace]),
      herdr(config.session, ['tab', 'list', '--workspace', config.workspace]),
    ]);
    const live = recentPanes.result?.panes.filter(pane => pane.tab_id === tab.tab_id) ?? [];
    if (!eligible(live) || !recentTabs.result?.tabs.some(candidate => candidate.tab_id === tab.tab_id
      && !candidate.focused && candidate.pane_count === live.length)) continue;
    const shells = await Promise.all(live.map(pane => herdr(config.session, ['pane', 'process-info', '--pane', pane.pane_id])));
    if (!shells.every(({ result }) => {
      const info = result?.process_info;
      return info?.shell_pid && info.foreground_processes?.length === 1 && info.foreground_processes[0].pid === info.shell_pid;
    })) continue;
    const reply = await herdr(config.session, ['tab', 'close', tab.tab_id]);
    if (reply.result) {
      closing.push(tab.tab_id);
      for (const { worker } of owners) {
        if (live.some(pane => pane.pane_id === worker.origin.paneId && pane.terminal_id === worker.terminalId)) {
          rmSync(join(config.stateDir, worker.name + '.session.json'), { force: true });
        }
      }
    }
  }
  return closing;
}

async function serve(config, store) {
  const jobs = openStore(config.jobsDir);
  const stop = new AbortController();
  process.on('SIGINT', () => stop.abort());
  process.on('SIGTERM', () => stop.abort());
  log('serving ' + config.session + '/' + config.workspace);
  let previousDeliveryMessages = new Set();
  while (!stop.signal.aborted) {
    const unlock = store.acquireDispatch();
    if (unlock) {
      try { await allocate(config, store); }
      catch (error) { log(error.message); }
      finally { unlock(); }
    }
    const deliveryMessages = new Set();
    try {
      await dispatchOnce(jobs, { log: line => {
        if (!previousDeliveryMessages.has(line)) log(line);
        deliveryMessages.add(line);
      } });
    }
    catch (error) { log(error.message); }
    previousDeliveryMessages = deliveryMessages;
    await pause(1500, undefined, { signal: stop.signal }).catch(error => {
      if (error.name !== 'AbortError') throw error;
    });
  }
}

async function main(argv) {
  const file = argv[0] === '--config' ? argv.splice(0, 2)[1] : process.env.LOOM_TEAM_CONFIG;
  const [command, ...args] = argv;
  if (!command || command === '--help' || command === 'help') { console.log(HELP); return; }
  const config = configuration(file);
  const store = openStore(config.stateDir);
  bindDeployment(config, store);
  if (command === 'serve' && !args.length) return serve(config, store);
  if (command === 'submit' && args.length === 3) {
    const [task, role, file] = args;
    if (!NAME.test(task) || !Object.hasOwn(config.profiles, role)) throw new Error('Use a task slug and configured role');
    const prompt = readFileSync(file, 'utf8').trim();
    if (!prompt || Buffer.byteLength(prompt) > 8192 || /[\x00-\x08\x0b-\x1f\x7f]/.test(prompt.replaceAll('\r\n', '\n'))) {
      throw new Error('Assignment prompt must be plain text between 1 and 8192 bytes');
    }
    const job = { id: store.newId(), task, role, deployment: config.deployment,
      createdAt: new Date().toISOString(), prompt: prompt.replaceAll('\r\n', '\n') };
    update(store, job, 'queued');
    console.log(job.id);
    return;
  }
  if (command === 'status' && !args.length) {
    console.log(JSON.stringify(assignments(store).map(({ prompt, deployment, ...job }) => ({ ...job, status: effective(store, job) })), null, 2));
    return;
  }
  if (command === 'read' && args.length === 1 && ID.test(args[0])) {
    const job = store.readJob(args[0]);
    if (!job) throw new Error('Unknown assignment');
    console.log(job.prompt);
    return;
  }
  if (command === 'ack' && args.length === 1 && ID.test(args[0])) {
    let job = store.readJob(args[0]);
    for (let attempt = 0; job?.status === 'submitting' && attempt < 25; attempt++) {
      await pause(100);
      job = store.readJob(args[0]);
    }
    if (!job?.deliveryAttempted || !['submitted', 'uncertain', 'acknowledged'].includes(effective(store, job))) {
      throw new Error('This assignment has no delivery to acknowledge; retry if it is still being submitted');
    }
    store.claimAck(job.id, { at: new Date().toISOString() });
    console.log(job.id);
    return;
  }
  if (command === 'cancel' && args.length === 1 && ID.test(args[0])) {
    const unlock = store.acquireDispatch();
    if (!unlock) throw new Error('An allocation is in progress; try again shortly');
    try {
      const job = store.readJob(args[0]);
      if (!job || ['acknowledged', 'submitted'].includes(effective(store, job))) {
        throw new Error('Cancel is for unresolved allocations; a submitted assignment belongs to the worker');
      }
      update(store, job, 'cancelled', 'Retired by operator');
      console.log(job.id);
    } finally { unlock(); }
    return;
  }
  if (command === 'collect' && !args.length) {
    const unlock = store.acquireDispatch();
    if (!unlock) throw new Error('An allocation is in progress; try again shortly');
    try { console.log(JSON.stringify(await collect(config, store))); }
    finally { unlock(); }
    return;
  }
  throw new Error(HELP);
}

main(process.argv.slice(2)).catch(error => {
  log(error.message);
  process.exitCode = 1;
});
