import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { ROOT, until } from './backend-support.mjs';

const TEAM = join(ROOT, 'scripts', 'loom-team.mjs');

const HERDR = String.raw`
const fs = require('node:fs');
const file = process.env.TEST_HERDR_STATE;
const db = JSON.parse(fs.readFileSync(file, 'utf8'));
const [, , option, session, area, command, ...args] = process.argv;
if (option !== '--session' || session !== 'fixture') process.exit(1);
const pane = id => db.panes.find(p => p.pane_id === id);
let result;
if (area === 'pane' && command === 'list') result = { panes: db.panes };
if (area === 'tab' && command === 'list') result = { tabs: db.tabs };
if (command === 'create' || command === 'split') {
  const tab = command === 'create'
    ? { tab_id: 'w1:t' + (db.tabs.length + 1), focused: false, pane_count: 0 }
    : db.tabs.find(t => t.tab_id === pane(args[0]).tab_id);
  if (command === 'create') db.tabs.push(tab);
  tab.pane_count++;
  const next = db.panes.length + 1;
  const fresh = { pane_id: 'w1:p' + next, tab_id: tab.tab_id, terminal_id: 'term_' + next, focused: false };
  db.panes.push(fresh);
  db.layoutCalls.push({ tab: tab.tab_id, command, args });
  result = command === 'create' ? { root_pane: fresh, tab } : { pane: fresh };
}
if (area === 'agent') {
  const name = args[0];
  if (command === 'start') {
    const p = pane(args[args.indexOf('--pane') + 1]);
    p.agent = 'claude';
    db.agents[name] = { ...p, name, agent_status: 'idle', interactive_ready: true,
      agent_session: { value: 'session-' + name } };
    result = { agent: db.agents[name] };
  }
  if (command === 'get' && db.agents[name]) result = { agent: db.agents[name] };
  if (command === 'prompt' && db.agents[name]) {
    db.prompts.push({ name, text: args[1] });
    result = { agent: { ...db.agents[name], agent_status: 'working' } };
  }
}
if (area === 'pane' && command === 'process-info') {
  result = { process_info: { shell_pid: 12, foreground_processes: [{ pid: 12 }] } };
}
if (area === 'tab' && command === 'close') {
  db.tabs = db.tabs.filter(t => t.tab_id !== args[0]);
  db.panes = db.panes.filter(p => p.tab_id !== args[0]);
  result = { type: 'ok' };
}
if (!result) {
  console.log(JSON.stringify({ error: { code: 'agent_not_found' } }));
  process.exit(1);
}
if (['create', 'split', 'start', 'prompt', 'close'].includes(command)) {
  fs.writeFileSync(file + '.tmp', JSON.stringify(db));
  fs.renameSync(file + '.tmp', file);
}
console.log(JSON.stringify({ result }));
`;

test('the external allocator groups workers, reuses a role, and collects only its empty tabs', { timeout: 45_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-team-'));
  const task = join(dir, 'task.txt');
  const fake = join(dir, 'herdr.cjs');
  const herdrState = join(dir, 'herdr.json');
  const config = join(dir, 'config.json');
  const serverSession = join(dir, 'server-session.json');
  const serverSocket = join(dir, 'server-session.sock');
  const env = { ...process.env, LOOM_HERDR_NODE_SCRIPT: fake, TEST_HERDR_STATE: herdrState };
  const options = { env, cwd: ROOT, encoding: 'utf8', timeout: 5000 };
  const team = (...args) => execFileSync(process.execPath, [TEAM, '--config', config, ...args], options).trim();
  const status = () => JSON.parse(team('status'));
  const loadHerdr = () => JSON.parse(readFileSync(herdrState, 'utf8'));
  const ready = records => records.length === 3 && records.every(job => job.status === 'submitted');
  let service;
  let stopped;
  try {
    writeFileSync(task, 'Fixture assignment. Read files only.');
    writeFileSync(fake, HERDR);
    writeFileSync(herdrState, JSON.stringify({ tabs: [], panes: [], agents: {}, prompts: [], layoutCalls: [] }));
    // The allocator only checks that the workspace's session file names an existing socket.
    writeFileSync(serverSocket, '');
    writeFileSync(serverSession, JSON.stringify({ url: 'http://127.0.0.1:4317', socket: serverSocket, pid: process.pid }));
    const configData = {
      session: 'fixture', workspace: 'w1', sessionFile: serverSession,
      profiles: { builder: { kind: 'claude' }, reviewer: { kind: 'claude' }, tester: { kind: 'claude' } },
    };
    writeFileSync(config, JSON.stringify(configData));
    for (const role of ['builder', 'reviewer', 'tester']) team('submit', 'firmware', role, task);
    service = spawn(process.execPath, [TEAM, '--config', config, 'serve'], { cwd: ROOT, env, stdio: 'ignore' });
    stopped = once(service, 'exit');
    await until(() => ready(status()), 'three assignments', 18_000);
    const first = status();
    assert.equal(new Set(first.map(job => job.worker.tabId)).size, 2);
    const original = first.find(job => job.role === 'builder');
    assert.equal(loadHerdr().prompts.length, 3);
    assert.ok(loadHerdr().layoutCalls.every(call => call.args.includes('--no-focus')));
    assert.ok(loadHerdr().layoutCalls.every(call => call.args.includes('LOOM_BROWSER_TOKEN=')));
    // Each worker gets the workspace's own session file and declares its name; nothing is issued.
    for (const job of first) {
      const call = loadHerdr().layoutCalls.find(entry => entry.args.includes('LOOM_AGENT=' + job.worker.name));
      assert.ok(call, 'LOOM_AGENT for ' + job.worker.name);
      assert.ok(call.args.includes('LOOM_SESSION_FILE=' + serverSession));
      assert.ok(!call.args.some(arg => /^LOOM_(AGENT_TOKEN|URL)=/.test(arg)));
    }
    assert.equal(team('read', original.id), 'Fixture assignment. Read files only.');
    const teamFiles = readdirSync(join(dir, '.loom', 'team'));
    assert.ok(!teamFiles.some(name => name.endsWith('.session.json')), 'no per-worker session files: ' + teamFiles);

    const follow = team('submit', 'firmware', 'builder', task);
    assert.equal(status().find(job => job.id === follow).status, 'queued');
    // A reusable worker gets no follow-up while the workspace is gone: queued with the reason.
    rmSync(serverSocket);
    team('ack', original.id);
    await until(() => /loom up/.test(status().find(job => job.id === follow).note ?? ''), 'reuse waits for the workspace', 10_000);
    assert.equal(status().find(job => job.id === follow).status, 'queued');
    assert.equal(loadHerdr().prompts.length, 3, 'no prompt without a workspace');
    // Once the workspace is back, the same worker gets it.
    writeFileSync(serverSocket, '');
    await until(() => status().some(job => job.id === follow && job.status === 'submitted'), 'same role is reused', 10_000);
    const current = status();
    assert.equal(current.find(job => job.id === follow).worker.name, original.worker.name);
    assert.equal(loadHerdr().layoutCalls.length, 3, 'follow-up does not need a pane');
    service.kill('SIGTERM');
    await stopped;
    service = null;
    assert.deepEqual(JSON.parse(team('collect')), []);
    for (const job of current) team('ack', job.id);
    writeFileSync(config, JSON.stringify({ ...configData, workspace: 'w2' }));
    assert.throws(() => team('collect'), /queue belongs to another workspace/);
    writeFileSync(config, JSON.stringify(configData));
    const db = loadHerdr();
    db.panes.forEach(pane => { delete pane.agent; });
    db.panes.find(pane => pane.pane_id === original.worker.paneId).terminal_id = 'user-terminal';
    writeFileSync(herdrState, JSON.stringify(db));
    const closed = JSON.parse(team('collect'));
    assert.equal(closed.length, 1);
    assert.ok(!closed.includes(original.worker.tabId));

    const moved = first.find(job => job.worker.tabId === original.worker.tabId && job.id !== original.id);
    const updated = loadHerdr();
    updated.panes.find(pane => pane.pane_id === original.worker.paneId).terminal_id = original.worker.terminalId;
    Object.assign(updated.panes.find(pane => pane.pane_id === moved.worker.paneId), { tab_id: 'w1:t99', agent: 'claude' });
    updated.tabs.find(tab => tab.tab_id === original.worker.tabId).pane_count--;
    updated.tabs.push({ tab_id: 'w1:t99', focused: false, pane_count: 1 });
    writeFileSync(herdrState, JSON.stringify(updated));
    assert.deepEqual(JSON.parse(team('collect')), [original.worker.tabId]);
    assert.ok(loadHerdr().tabs.some(tab => tab.tab_id === 'w1:t99'));

    // With no workspace socket, new work stays queued with the reason.
    rmSync(serverSocket);
    const waiting = team('submit', 'other', 'builder', task);
    const again = spawn(process.execPath, [TEAM, '--config', config, 'serve'], { cwd: ROOT, env, stdio: 'ignore' });
    const againStopped = once(again, 'exit');
    try {
      await until(() => /loom up/.test(status().find(job => job.id === waiting).note ?? ''), 'queued with a reason', 10_000);
      assert.equal(status().find(job => job.id === waiting).status, 'queued');
    } finally {
      again.kill('SIGTERM');
      await againStopped;
    }
  } finally {
    if (service) {
      service.kill();
      await stopped;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
