// loom tab list|new|rm|rename|move and loom move: output, exit codes, what is checked before any request, the
// one version question, and the single retry of a delete that raced with another change.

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

/** The real app on a scratch agent socket, with shells that are not real. `requests` are the ones it got. */
async function serve(context) {
  const session = { write() {}, resize() {}, close() {}, backlog: () => 0 };
  const workspace = new Workspace({ transports: { shellSpec: () => ({}), pty: () => ({ ...session }) } });
  const { agentServer } = createApp({ workspace, tokens: { human: randomBytes(32).toString('hex') }, port: 0 });
  const requests = [];
  agentServer.prependListener('request', req => requests.push(req.method + ' ' + req.url.split('?')[0]));
  const dir = scratchDir(context, 'loom-tabs-cli-');
  const socket = windows ? '\\\\.\\pipe\\loom-tabs-cli-' + randomBytes(16).toString('hex') : join(dir, 's.sock');
  await new Promise(resolve => agentServer.listen(socket, resolve));
  const sessionFile = join(dir, 'session.json');
  writeFileSync(sessionFile, JSON.stringify({ url: 'http://127.0.0.1:1', socket, pid: process.pid }));
  context.after(() => { workspace.closeAll(); agentServer.closeAllConnections(); return new Promise(resolve => agentServer.close(resolve)); });
  const as = name => ({ LOOM_SESSION_FILE: sessionFile, LOOM_AGENT: name });
  return { workspace, requests, as };
}

test('AC7 new, move, list and rm: one line per result, tab IDs as the server gives them', async context => {
  const { workspace, requests, as } = await serve(context);
  const mine = workspace.open({ kind: 'shell' }, 'human');
  workspace.take(mine.id, 'human');
  const alice = as('alice');
  const run = async (args, expected, env = alice) => {
    requests.length = 0;
    const result = await cli(args, env);
    assert.deepEqual([result.code, result.out], [0, expected], args.join(' ') + ': ' + result.err);
    assert.equal(requests.filter(line => line === 'GET /api/whoami').length, 1, args.join(' '));
  };
  await run(['open', 'shell', '--name', 'build', '--group', 'fw'], '2\n');
  await run(['tab', 'new', '  my   bench '], 't2\n');
  await run(['tab', 'list'], 'main\tMain\t1\nt1\tfw\t2\nt2\tmy bench\t-\n');
  await run(['move', '1', '--tab', 't2'], '1\tt2\n', as('bob'));
  assert.deepEqual([workspace.get(1).ownership.owner, workspace.get(1).group], ['human', null], 'the user keeps input');
  await run(['move', '1', '--tab', 't2'], '1\tt2\n');
  await run(['move', '2', '--tab', 't2'], '2\tt2\n');
  await run(['tab', 'list'], 'main\tMain\t-\nt2\tmy bench\t1,2\n');
  await run(['move', '2', '--new-tab', 'logs'], '2\tt3\n');
  await run(['tab', 'list', '--json'], JSON.stringify(workspace.layout().tabs, null, 2) + '\n');
  await run(['list'], '1\tshell\trunning\tinput:human\tby:human\t-\t-\tshell\n2\tshell\trunning\tinput:free\tby:alice\t-\tgroup:fw\tshell\n');
  await run(['list', '--details', '--mine'], '2\tshell\trunning\tinput:free\tby:alice\t-\tgroup:fw\tshell\tname:build\tpurpose:build\ttab:t3\n');
  assert.equal(JSON.parse((await cli(['list', '--json', '--mine'], alice)).out)[0].tab, 't3');
  await run(['tab', 'rm', 't3'], 't3\tt2\t1\n');
  await run(['tab', 'rm', 't2'], 't2\tmain\t2\n');
  await run(['tab', 'list'], 'main\tMain\t1,2\n');
});

test('R8 tab rename and tab move: one line each, the tab and its result; one read and one change', async context => {
  const { workspace, requests, as } = await serve(context);
  const run = async (args, expected, sent) => {
    requests.length = 0;
    const result = await cli(args, as('alice'));
    assert.deepEqual([result.code, result.out, result.err], [0, expected, ''], args.join(' '));
    if (sent) assert.deepEqual(requests, ['GET /api/whoami', 'GET /api/panes', sent], args.join(' '));
  };
  for (const name of ['one', 'two', 'three']) await run(['tab', 'new', name], 't' + (name === 'one' ? 1 : name === 'two' ? 2 : 3) + '\n');
  await run(['tab', 'rename', 't2', '  build   logs '], 't2\tbuild logs\n', 'POST /api/tabs/t2/rename');
  const { revision } = workspace.layout();
  await run(['tab', 'rename', 't2', 'build logs'], 't2\tbuild logs\n');
  await run(['tab', 'move', 't3', '--before', 't1'], 't3\tt1\n', 'POST /api/tabs/t3/order');
  await run(['tab', 'move', 't1', '--end'], 't1\t-\n', 'POST /api/tabs/t1/order');
  assert.equal(workspace.layout().revision, revision + 2, 'the same name again changed nothing');
  await run(['tab', 'move', 't1', '--end'], 't1\t-\n');
  await run(['tab', 'move', 't2', '--before=t2'], 't2\tt1\n');
  assert.equal(workspace.layout().revision, revision + 2, 'a tab already there changed nothing');
  await run(['tab', 'move', 't2', '--before=t3'], 't2\tt3\n');
  await run(['tab', 'rename', 't3', '--', '-x'], 't3\t-x\n');
  await run(['tab', 'list'], 'main\tMain\t-\nt2\tbuild logs\t-\nt3\t-x\t-\nt1\tone\t-\n');
  assert.deepEqual(workspace.layout().lastChange, { revision: revision + 4, by: 'alice', kind: 'rename', panes: [], from: null, to: 't3' });
});

test('R8 exit codes: 3 for main, 1 for a tab that is not there; nothing changes', async context => {
  const { workspace, as } = await serve(context);
  workspace.createTab('human', { instance: workspace.layout().instance, name: 'one' });
  const before = workspace.layout();
  for (const [args, code, message] of [
    [['tab', 'rename', 'main', 'Home'], 3, /main tab keeps its name/], [['tab', 'move', 'main', '--end'], 3, /main tab stays first/],
    [['tab', 'move', 't1', '--before', 'main'], 3, /main tab stays first/],
    [['tab', 'rename', 't9', 'x'], 1, /No tab "t9"/], [['tab', 'move', 't9', '--end'], 1, /No tab "t9"/], [['tab', 'move', 't1', '--before', 't9'], 1, /No tab "t9"/],
  ]) {
    const result = await cli(args, as('alice'));
    assert.deepEqual([result.code, result.out], [code, ''], args.join(' ') + ': ' + result.err);
    assert.match(result.err, message);
  }
  assert.deepEqual(workspace.layout(), before);
});

test('AC7 exit codes: 3 for main, 1 for a missing tab or pane and for the tab limit', async context => {
  const { workspace, as } = await serve(context);
  workspace.open({ kind: 'shell' }, 'human');
  const before = workspace.layout();
  for (const [args, code, message] of [
    [['tab', 'rm', 'main'], 3, /main tab cannot be deleted/], [['tab', 'rm', 't9'], 1, /No tab t9/],
    [['move', '1', '--tab', 't9'], 1, /No tab "t9"/], [['move', '9', '--tab', 'main'], 1, /No pane 9/], [['move', '9', '--new-tab', 'x'], 1, /No pane 9/],
  ]) {
    const result = await cli(args, as('alice'));
    assert.deepEqual([result.code, result.out], [code, ''], args.join(' ') + ': ' + result.err);
    assert.match(result.err, message);
  }
  assert.deepEqual(workspace.layout(), before);
  for (let i = 0; i < 64; i++) workspace.createTab('human', { instance: before.instance, name: 'x' });
  const full = await cli(['tab', 'new', 'one more'], as('alice'));
  assert.equal(full.code, 1);
  assert.match(full.err, /empty tabs/);
});

test('AC6 a bad command, name or ID is exit 2 and nothing is sent', async context => {
  const requests = [];
  const fake = await fakeAgentSocket(context, (req, res) => { requests.push(req.url); res.end('{}'); }, { greet: false });
  const env = { LOOM_SESSION_FILE: fake.sessionFile, LOOM_AGENT: 'alice' };
  for (const args of [
    ['tab'], ['tab', 'ls'], ['tab', 'list', 'x'], ['tab', 'list', '--mine'], ['tab', 'new'], ['tab', 'new', ''], ['tab', 'new', ' \t '], ['tab', 'new', 'a', 'b'],
    ['tab', 'new', 'a', '--json'], ['tab', 'new', 'x'.repeat(65)], ['tab', 'new', 'a\x07b'], ['tab', 'new', '-x'], ['tab', 'rm'], ['tab', 'rm', 'fw'], ['tab', 'rm', '2'],
    ['tab', 'rm', 't0'], ['tab', 'rm', 't1', 't2'], ['tab', 'rm', 't1', '--json'], ['move'], ['move', '1'], ['move', 'x', '--tab', 't1'], ['move', '0', '--tab', 't1'],
    ['move', '1', '2', '--tab', 't1'], ['move', '1', '--tab'], ['move', '1', '--tab', 'fw'], ['move', '1', '--new-tab', ' '], ['move', '1', '--new-tab='],
    ['move', '1', '--tab', 't1', '--new-tab', 'x'], ['move', '1', '--tab', 't1', '--tab', 't2'], ['move', '1', '--tab', 't1', '--json'], ['move', '1', '--to', 't1'],
    ['tab', 'rename'], ['tab', 'rename', 't1'], ['tab', 'rename', 't1', ''], ['tab', 'rename', 't1', ' \t '], ['tab', 'rename', 't1', 'a', 'b'], ['tab', 'rename', 'fw', 'x'],
    ['tab', 'rename', '2', 'x'], ['tab', 'rename', 't1', 'x'.repeat(65)], ['tab', 'rename', 't1', 'a\x07b'], ['tab', 'rename', 't1', '-x'], ['tab', 'rename', 't1', 'x', '--json'],
    ['tab', 'rename', 't1', 'x', '--end'], ['tab', 'rename', 't1', 'x', '--before', 't2'], ['tab', 'move'], ['tab', 'move', 't1'], ['tab', 'move', 't1', 't2'],
    ['tab', 'move', 't1', '--end', '--before', 't2'], ['tab', 'move', 't1', '--before'], ['tab', 'move', 't1', '--before', 'fw'], ['tab', 'move', 't1', '--before='],
    ['tab', 'move', 'fw', '--end'], ['tab', 'move', 't1', '--end', '--end'], ['tab', 'move', 't1', '--before', 't2', '--before', 't3'], ['tab', 'move', 't1', '--end', '--json'],
    ['tab', 'move', 't1', 't2', '--end'], ['tab', 'move', '--end'], ['tab', 'new', 'x', '--end'], ['tab', 'list', '--end'], ['tab', 'rm', 't1', '--before', 't2'],
  ]) {
    const result = await cli(args, env);
    assert.deepEqual([result.code, result.out], [2, ''], JSON.stringify(args) + ': ' + result.err);
  }
  assert.deepEqual(requests, []);
  assert.equal((await cli(['tab'], env)).err, 'loom: tab list [--json] | tab new NAME | tab rm TAB | tab rename TAB NAME | tab move TAB (--before TAB | --end)\n');
});

test('AC6 the longest name is accepted, and one that starts with a dash after --', async context => {
  const { workspace, as } = await serve(context);
  for (const args of [['tab', 'new', '가'.repeat(64)], ['tab', 'new', '--', '-x']]) assert.equal((await cli(args, as('alice'))).code, 0, args.join(' '));
  assert.deepEqual(workspace.layout().tabs.map(tab => tab.label), ['Main', '가'.repeat(64), '-x']);
});

test('K1 a delete that raced is read again and tried once more, then given up with exit 3', async context => {
  for (const stale of [0, 1, 2]) {
    const requests = [];
    let reads = 0;
    let refusals = stale;
    const fake = await fakeAgentSocket(context, (req, res) => {
      requests.push(req.method + ' ' + req.url);
      const reply = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
      if (req.method === 'GET') {
        reads += 1;
        return reply(200, { panes: [], layout: { instance: 'i1', revision: reads, lastChange: null,
          tabs: [{ id: 'main', label: 'Main', panes: [] }, { id: 't1', label: 'a', panes: [1] }, { id: 't2', label: 'b', panes: reads > 1 ? [5, 7] : [5] }] } });
      }
      if (refusals-- > 0) return reply(409, { error: 'Tab t2 changed', reason: 'stale_layout' });
      return reply(200, { removed: 't2', to: 't1', moved: [5, 7], layout: {} });
    });
    const result = await cli(['tab', 'rm', 't2'], { LOOM_SESSION_FILE: fake.sessionFile, LOOM_AGENT: 'alice' });
    const first = ['GET /api/panes', 'DELETE /api/tabs/t2?instance=i1&to=t1&panes=5'];
    const second = ['GET /api/panes', 'DELETE /api/tabs/t2?instance=i1&to=t1&panes=5%2C7'];
    assert.deepEqual(requests, stale ? [...first, ...second] : first);
    assert.deepEqual([result.code, result.out], stale > 1 ? [3, ''] : [0, 't2\tt1\t2\n'], result.err);
    assert.equal(fake.greetings.length, 1);
  }
});

test('K1 a delete that raced is not tried on another run of Loom, whatever its tabs are', async context => {
  const tabs = {
    'the same ID again': [{ id: 'main', label: 'Main', panes: [1] }, { id: 't1', label: 'other', panes: [2] }],
    'no such ID': [{ id: 'main', label: 'Main', panes: [1] }],
  };
  for (const [what, after] of Object.entries(tabs)) {
    const requests = [];
    const fake = await fakeAgentSocket(context, (req, res) => {
      requests.push(req.method + ' ' + req.url);
      const reply = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
      const restarted = requests.some(request => request.startsWith('DELETE'));
      if (req.method === 'GET') {
        return reply(200, { panes: [], layout: restarted ? { instance: 'B', revision: 1, lastChange: null, tabs: after }
          : { instance: 'A', revision: 9, lastChange: null, tabs: [{ id: 'main', label: 'Main', panes: [] }, { id: 't1', label: 'mine', panes: [5] }] } });
      }
      if (req.url.includes('instance=A')) return reply(409, { error: 'Tab t1 changed', reason: 'stale_layout' });
      return reply(200, { removed: 't1', to: 'main', moved: [2], layout: {} });
    });
    const result = await cli(['tab', 'rm', 't1'], { LOOM_SESSION_FILE: fake.sessionFile, LOOM_AGENT: 'alice' });
    assert.deepEqual(requests, ['GET /api/panes', 'DELETE /api/tabs/t1?instance=A&to=main&panes=5', 'GET /api/panes'], what);
    assert.deepEqual([result.code, result.out], [3, ''], what + ': ' + result.err);
    assert.match(result.err, /Loom was restarted/, what);
  }
});

test('K1 any other 409 is not tried again', async context => {
  const requests = [];
  const fake = await fakeAgentSocket(context, (req, res) => {
    requests.push(req.method);
    res.writeHead(req.method === 'GET' ? 200 : 409, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(req.method === 'GET'
      ? { panes: [{ id: 5, run: 'i1-5', tab: 't1' }], layout: { instance: 'i1', tabs: [{ id: 'main', panes: [] }, { id: 't1', label: 'a', panes: [5] }] } }
      : { error: 'Loom was restarted', reason: 'instance_changed' }));
  });
  const env = { LOOM_SESSION_FILE: fake.sessionFile, LOOM_AGENT: 'alice' };
  for (const args of [['tab', 'rm', 't1'], ['move', '5', '--tab', 'main'], ['tab', 'new', 'x'], ['tab', 'rename', 't1', 'x'], ['tab', 'move', 't1', '--end']]) {
    requests.length = 0;
    assert.equal((await cli(args, env)).code, 3, args.join(' '));
    assert.equal(requests.length, 2, args.join(' '));
  }
});

test('the help names the commands and the version is the one this CLI was made for', async () => {
  const { code, out } = await cli(['--help'], {});
  assert.equal(code, 0);
  for (const line of ['tab list [--json]', 'tab new NAME', 'tab rm TAB', 'tab rename TAB NAME', 'tab move TAB (--before TAB | --end)',
    'move <id> --tab TAB | --new-tab NAME']) assert.ok(out.includes(line), line);
  // 4: tab rename and tab move (TAB2). 5: size requests (SIZE), which this CLI also sends.
  // 6: raw bytes of UART panes (BYTES).
  assert.equal(API_VERSION, 6);
});
