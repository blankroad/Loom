// loom resize (SIZE-M S1): a pane's share of its tab's width or height, or a tab's even split. One
// line of output each, the exit codes of the other commands, nothing sent for a usage error, and
// the one version question.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { createApp } from '../src/app.mjs';
import { main } from '../src/cli.mjs';
import { API_VERSION } from '../src/config.mjs';
import { Workspace } from '../src/workspace.mjs';
import { fakeAgentSocket, scratchDir, windows } from './backend-support.mjs';

async function cli(args, env) {
  const out = [];
  const err = [];
  let code;
  try { code = await main(args, { env, stdout: { write: text => out.push(text) }, stderr: { write: text => err.push(text) } }); } catch (error) {
    err.push('loom: ' + error.message + '\n');
    code = error.code ?? 1;
  }
  return { code, out: out.join(''), err: err.join('') };
}

/** The real app on a scratch agent socket with a controlled clock. `requests` are the ones it got. */
async function serve(context) {
  const session = { write() {}, resize() {}, close() {}, backlog: () => 0 };
  const clock = { now: 1_000_000 };
  const workspace = new Workspace({ transports: { shellSpec: () => ({}), pty: () => ({ ...session }) }, now: () => clock.now });
  const { agentServer } = createApp({ workspace, tokens: { human: randomBytes(32).toString('hex') }, port: 0 });
  const requests = [];
  agentServer.prependListener('request', req => requests.push(req.method + ' ' + req.url.split('?')[0]));
  const dir = scratchDir(context, 'loom-size-cli-');
  const socket = windows ? '\\\\.\\pipe\\loom-size-cli-' + randomBytes(16).toString('hex') : join(dir, 's.sock');
  await new Promise(resolve => agentServer.listen(socket, resolve));
  const sessionFile = join(dir, 'session.json');
  writeFileSync(sessionFile, JSON.stringify({ url: 'http://127.0.0.1:1', socket, pid: process.pid }));
  context.after(() => { workspace.closeAll(); agentServer.closeAllConnections(); return new Promise(resolve => agentServer.close(resolve)); });
  const as = name => ({ LOOM_SESSION_FILE: sessionFile, LOOM_AGENT: name });
  return { workspace, requests, as, clock };
}

test('S1 the three forms: one line each, one version question, the request the server recorded', async context => {
  const { workspace, requests, as, clock } = await serve(context);
  const pane = workspace.open({ kind: 'shell' }, 'human');
  const other = workspace.open({ kind: 'shell' }, 'human');
  const { instance } = workspace.layout();
  workspace.move(other.id, 'human', { instance, run: other.run, newTab: {} });
  const run = async (args, expected, sent) => {
    requests.length = 0;
    clock.now += 1000;
    const result = await cli(args, as('alice'));
    assert.deepEqual([result.code, result.out, result.err], [0, expected, ''], args.join(' '));
    assert.deepEqual(requests, ['GET /api/whoami', 'GET /api/panes', sent], args.join(' '));
  };
  await run(['resize', '1', '--width', '70%'], 'pane 1: size request 1 recorded\n', 'POST /api/panes/1/size');
  assert.deepEqual(workspace.get(1).size, { seq: 1, by: 'alice', at: clock.now, width: 70 });
  await run(['resize', '1', '--height=30', '--width', '40'], 'pane 1: size request 2 recorded\n', 'POST /api/panes/1/size');
  assert.deepEqual(workspace.get(1).size, { seq: 2, by: 'alice', at: clock.now, width: 40, height: 30 }, 'both in one request');
  await run(['resize', '2', '--even'], 'tab t1: even request 3 recorded\n', 'POST /api/tabs/t1/even');
  await run(['resize', '--even', '--tab', 'main'], 'tab main: even request 4 recorded\n', 'POST /api/tabs/main/even');
  await run(['resize', '--tab=t1', '--even'], 'tab t1: even request 5 recorded\n', 'POST /api/tabs/t1/even');
  await run(['resize', '1', '--height', '10'], 'pane 1: size request 6 recorded\n', 'POST /api/panes/1/size');
  await run(['resize', '1', '--width', '90%'], 'pane 1: size request 7 recorded\n', 'POST /api/panes/1/size');
  assert.deepEqual(workspace.layout().tabs.map(tab => tab.even?.seq), [4, 5]);
  assert.equal(workspace.layout().revision, 3, 'two opens and a move; the size requests are none');
});

test('S1 exit codes: 1 for a pane or tab that is not there and for the limit, 3 for another run of Loom', async context => {
  const { workspace, as, clock } = await serve(context);
  workspace.open({ kind: 'shell' }, 'human');
  for (const [args, message] of [
    [['resize', '9', '--width', '50'], /No pane 9/], [['resize', '9', '--even'], /No pane 9/], [['resize', '--even', '--tab', 't9'], /No tab "t9"/],
  ]) {
    clock.now += 1000;
    const result = await cli(args, as('alice'));
    assert.deepEqual([result.code, result.out], [1, ''], args.join(' ') + ': ' + result.err);
    assert.match(result.err, message);
  }
  clock.now += 1000;
  assert.equal((await cli(['resize', '1', '--width', '50'], as('alice'))).code, 0);
  for (const args of [['resize', '1', '--height', '50'], ['resize', '1', '--even'], ['resize', '--even', '--tab', 'main']]) {
    const limited = await cli(args, as('alice'));
    assert.deepEqual([limited.code, limited.out], [1, ''], args.join(' '));
    assert.match(limited.err, /one size request per 1 s/);
  }
  assert.equal((await cli(['resize', '1', '--even'], as('bob'))).code, 0, 'each agent has its own limit');
  const human = await cli(['resize', '1', '--width', '50'], as('human'));
  assert.equal(human.code, 2, 'the name human is refused before any request');

  const requests = [];
  const fake = await fakeAgentSocket(context, (req, res) => {
    requests.push(req.method + ' ' + req.url);
    const reply = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (req.method === 'GET') return reply(200, { panes: [{ id: 5, run: 'i1-5', tab: 't1' }], layout: { instance: 'i1', tabs: [{ id: 'main', panes: [] }, { id: 't1', label: 'a', panes: [5] }] } });
    return reply(409, { error: req.url.includes('/size') ? 'Pane 5 is now run i2-5' : 'Loom was restarted', reason: req.url.includes('/size') ? 'run_changed' : 'instance_changed' });
  });
  const env = { LOOM_SESSION_FILE: fake.sessionFile, LOOM_AGENT: 'alice' };
  for (const [args, sent] of [[['resize', '5', '--width', '50'], 'POST /api/panes/5/size'], [['resize', '5', '--even'], 'POST /api/tabs/t1/even'],
    [['resize', '--even', '--tab', 't1'], 'POST /api/tabs/t1/even']]) {
    requests.length = 0;
    const result = await cli(args, env);
    assert.deepEqual([result.code, result.out], [3, ''], args.join(' ') + ': ' + result.err);
    assert.deepEqual(requests, ['GET /api/panes', sent], args.join(' '));
  }
});

test('S1 a bad form is exit 2 and nothing is sent', async context => {
  const requests = [];
  const fake = await fakeAgentSocket(context, (req, res) => { requests.push(req.url); res.end('{}'); }, { greet: false });
  const env = { LOOM_SESSION_FILE: fake.sessionFile, LOOM_AGENT: 'alice' };
  for (const args of [
    ['resize'], ['resize', '1'], ['resize', 'x', '--width', '50'], ['resize', '0', '--width', '50'], ['resize', '1', '2', '--width', '50'],
    ['resize', '1', '--width'], ['resize', '1', '--width', '9'], ['resize', '1', '--width', '91'], ['resize', '1', '--width', '100'], ['resize', '1', '--width', '5'],
    ['resize', '1', '--width', '50.5'], ['resize', '1', '--width', 'half'], ['resize', '1', '--width', '50%%'], ['resize', '1', '--width', '%50'], ['resize', '1', '--width', '050'],
    ['resize', '1', '--width', ''], ['resize', '1', '--width='], ['resize', '1', '--width', '-50'], ['resize', '1', '--width', '50', '--width', '60'],
    ['resize', '1', '--height', '0'], ['resize', '1', '--height', '91%'],
    ['resize', '1', '--even', '--width', '50'], ['resize', '1', '--even', '--height', '50'], ['resize', '1', '--even', '--tab', 't1'], ['resize', '1', '--width', '50', '--tab', 't1'],
    ['resize', '--even'], ['resize', '--tab', 't1'], ['resize', '--even', '--tab'], ['resize', '--even', '--tab', 'fw'], ['resize', '--even', '--tab', '2'],
    ['resize', '--even', '--even', '--tab', 't1'], ['resize', '--even', '--tab', 't1', 't2'], ['resize', '--width', '50', '--tab', 't1'],
    ['resize', '1', '--even', '--json'], ['resize', '1', '--zoom'], ['resize', '1', '--cols', '80'], ['resize', '1', '2', '--even'],
  ]) {
    const result = await cli(args, env);
    assert.deepEqual([result.code, result.out], [2, ''], JSON.stringify(args) + ': ' + result.err);
  }
  assert.deepEqual(requests, []);
  assert.equal((await cli(['resize'], env)).err, 'loom: resize <id> [--width N%] [--height N%] | resize <id> --even | resize --even --tab TAB\n');
});

test('S1 a server of another version gets nothing but the version question', async context => {
  for (const version of [API_VERSION - 1, API_VERSION + 1]) {
    const requests = [];
    const fake = await fakeAgentSocket(context, (req, res) => {
      requests.push(req.method + ' ' + req.url);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(req.url === '/api/whoami' ? { principal: 'agent', agent: 'alice', version } : { panes: [], layout: { instance: 'i', tabs: [] } }));
    }, { greet: false });
    const env = { LOOM_SESSION_FILE: fake.sessionFile, LOOM_AGENT: 'alice' };
    for (const args of [['resize', '1', '--width', '50'], ['resize', '1', '--even'], ['resize', '--even', '--tab', 't1']]) {
      requests.length = 0;
      const result = await cli(args, env);
      assert.deepEqual([result.code, result.out], [1, ''], version + ' ' + args.join(' '));
      assert.match(result.err, /update Loom and restart it/);
      assert.deepEqual(requests, ['GET /api/whoami'], version + ' ' + args.join(' '));
    }
  }
});

test('S1 the help names resize, says what it does not know, and the version is 7', async () => {
  const { code, out } = await cli(['--help'], {});
  assert.equal(code, 0);
  for (const line of ['resize <id> [--width N%] [--height N%]', 'resize <id> --even', 'resize --even --tab TAB', 'size request SEQ recorded']) {
    assert.ok(out.includes(line), line);
  }
  assert.match(out, /does not mean a window has\s+applied it/);
  // 5: size requests (SIZE). 6: raw bytes of UART panes (BYTES). 7: signals.
  assert.equal(API_VERSION, 7);
});
