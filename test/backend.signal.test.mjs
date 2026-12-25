// loom signal: an agent tells the user that its work is done, failed or waits for them. The server
// keeps the last signals for the windows; the CLI names the pane; `--hook` turns a Claude Code hook
// event into one. The real app on a scratch agent socket with fake transports and a controlled clock.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';

import { createApp } from '../src/app.mjs';
import { main } from '../src/cli.mjs';
import { API_VERSION } from '../src/config.mjs';
import { hookSignal, SIGNAL_TEXT_MAX } from '../src/signal.mjs';
import { childEnvironment } from '../src/transports/pty.mjs';
import { SIGNAL_BURST, SIGNAL_BURST_MS, SIGNALS_KEPT, Workspace } from '../src/workspace.mjs';
import { scratchDir, socketRequest, windows } from './backend-support.mjs';

async function serve(context) {
  const clock = { now: 1_000_000 };
  const specs = [];
  const workspace = new Workspace({ now: () => clock.now, transports: {
    shellSpec: () => ({ env: { KEEP: '1' } }), sshSpec: () => ({ env: { KEEP: '1' } }),
    pty: spec => { specs.push(spec); return { write() {}, resize() {}, close() {}, backlog: () => 0 }; },
  } });
  const human = randomBytes(32).toString('hex');
  const { server, agentServer } = createApp({ workspace, tokens: { human }, port: 0 });
  const dir = scratchDir(context, 'loom-signal-');
  const socket = windows ? '\\\\.\\pipe\\loom-signal-' + randomBytes(16).toString('hex') : join(dir, 's.sock');
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  await new Promise(resolve => agentServer.listen(socket, resolve));
  const sessionFile = join(dir, 'session.json');
  writeFileSync(sessionFile, JSON.stringify({ url: 'http://127.0.0.1:1', socket, pid: process.pid }));
  context.after(async () => {
    workspace.closeAll();
    for (const each of [server, agentServer]) { each.closeAllConnections(); await new Promise(resolve => each.close(resolve)); }
  });
  const headers = { 'Content-Type': 'application/json' };
  const post = async (body, status = 201, role = 'alice') => {
    const reply = role === 'human'
      ? await fetch('http://127.0.0.1:' + server.address().port + '/api/signals', { method: 'POST', headers: { ...headers, Authorization: 'Bearer ' + human }, body: JSON.stringify(body) })
        .then(async each => ({ status: each.status, text: await each.text() }))
      : await socketRequest(socket, '/api/signals', { method: 'POST', headers: { ...headers, 'X-Loom-Agent': role }, body: JSON.stringify(body) });
    assert.equal(reply.status, status, reply.text);
    return JSON.parse(reply.text);
  };
  const cli = async (args, { env = {}, input = '' } = {}) => {
    const out = [];
    const err = [];
    const code = await main(args, { env: { LOOM_SESSION_FILE: sessionFile, LOOM_AGENT: 'alice', ...env }, stdin: Readable.toWeb(Readable.from([Buffer.from(input)])),
      stdout: { write: text => out.push(text) }, stderr: { write: text => err.push(text) } }).catch(error => { err.push(error.message); return error.code ?? 1; });
    return { code, out: out.join(''), err: err.join('') };
  };
  return { workspace, clock, specs, post, cli, sessionFile, listed: async () => JSON.parse((await socketRequest(socket, '/api/panes', { headers: { 'X-Loom-Agent': 'alice' } })).text).signals };
}

test('a signal is kept for every window, with or without a pane, numbered with the show requests; panes stay as they are', async context => {
  const { workspace, clock, post, listed } = await serve(context);
  const heard = [];
  workspace.onSignal = signal => heard.push(signal);
  const pane = workspace.open({ kind: 'shell' }, 'human');
  const before = JSON.stringify(workspace.list());
  const first = (await post({ state: 'done', text: '  BUILD\n OK‮ ', pane: { id: pane.id, run: pane.run } })).signal;
  assert.deepEqual(first, { seq: 1, by: 'alice', at: clock.now, state: 'done', text: 'BUILD OK', pane: { id: pane.id, run: pane.run } });
  assert.equal(JSON.stringify(workspace.list()), before);
  workspace.reveal(pane.id, 'alice', { run: pane.run });
  const second = (await post({ state: 'input' }, 201, 'bob')).signal;
  assert.deepEqual([second.seq, second.text, second.pane], [3, '', null]);
  assert.deepEqual(await listed(), [first, second]);
  assert.deepEqual(heard, [first, second]);
  workspace.onSignal = () => { throw new Error('the window is gone'); };
  await post({ state: 'failed' }, 201, 'bob');
  assert.equal((await listed()).length, 3);
});

test('what is refused: the user, a bad state, text or pane, and more than a burst; the oldest go past the limit', async context => {
  const { workspace, clock, post, listed } = await serve(context);
  const pane = workspace.open({ kind: 'shell' }, 'human');
  await post({ state: 'done' }, 403, 'human');
  for (const body of [{}, { state: 'ok' }, { state: 'done', text: 1 }, { state: 'done', text: 'x'.repeat(SIGNAL_TEXT_MAX + 1) }, { state: 'done', more: 1 },
    { state: 'done', pane: 1 }, { state: 'done', pane: null }, { state: 'done', pane: { id: pane.id } }]) await post(body, 400);
  await post({ state: 'done', pane: { id: 99, run: 'x' } }, 404);
  assert.equal((await post({ state: 'done', pane: { id: pane.id, run: 'x' } }, 409)).reason, 'run_changed');
  assert.deepEqual(await listed(), []);
  for (let i = 0; i < SIGNAL_BURST; i++) await post({ state: 'done' });
  assert.equal((await post({ state: 'done' }, 429)).reason, 'rate_limited');
  for (let i = 0; i < SIGNALS_KEPT; i++) await post({ state: 'done' }, 201, 'bob-' + i);
  await post({ state: 'done' }, 429); // others pushed its signals out of the list, not out of the count
  for (let i = 0; i < SIGNALS_KEPT; i++) { clock.now += SIGNAL_BURST_MS; await post({ state: 'done', text: String(i) }); }
  assert.deepEqual((await listed()).map(each => each.text), Array.from({ length: SIGNALS_KEPT }, (_, i) => String(i)));
});

test('the command: the text, the pane, exit codes', async context => {
  const { workspace, clock, cli, listed } = await serve(context);
  const pane = workspace.open({ kind: 'shell' }, 'human');
  assert.deepEqual(await cli(['signal', 'done', 'BUILD', 'OK', '--pane', String(pane.id)]), { code: 0, out: `pane ${pane.id}: signal 1 recorded (done)\n`, err: '' });
  assert.deepEqual(await cli(['signal', 'input', '--', '--force?']), { code: 0, out: 'signal 2 recorded (input)\n', err: '' });
  assert.deepEqual((await listed()).map(({ state, text, pane: at }) => [state, text, at?.id ?? null]), [['done', 'BUILD OK', pane.id], ['input', '--force?', null]]);
  for (const args of [['signal'], ['signal', 'ok'], ['signal', 'done', '--pane', 'x'], ['signal', 'done', '--pnae', '1'], ['signal', 'done', 'x'.repeat(201)], ['signal', '--hook', 'done']]) {
    assert.equal((await cli(args)).code, 2, args.join(' '));
  }
  assert.equal((await cli(['signal', 'done', '--pane', '99'])).code, 1);
  assert.equal((await cli(['signal', 'done'], { env: { LOOM_AGENT: '' } })).code, 2);
  clock.now += SIGNAL_BURST_MS;
  // In a Loom shell: its own pane, unless that one is gone or of another Loom.
  assert.equal((await cli(['signal', 'done'], { env: { LOOM_PANE: pane.id + ':' + pane.run } })).out, `pane ${pane.id}: signal 3 recorded (done)\n`);
  for (const LOOM_PANE of [pane.id + ':other', '99:x', 'junk']) assert.match((await cli(['signal', 'done'], { env: { LOOM_PANE } })).out, /^signal \d+ recorded/, LOOM_PANE);
});

test('a local shell knows its pane; an SSH pane and a Loom started in a pane do not pass one on', async context => {
  const { workspace, specs } = await serve(context);
  const pane = workspace.open({ kind: 'shell' }, 'human');
  workspace.open({ kind: 'ssh', target: 'board' }, 'human');
  assert.deepEqual(specs.map(spec => spec.env), [{ KEEP: '1', LOOM_PANE: pane.id + ':' + pane.run }, { KEEP: '1' }]);
  assert.equal(childEnvironment({}, { LOOM_PANE: '4:old', PATH: '/bin' }).LOOM_PANE, undefined);
});

test('a Claude Code hook event: done, failed, needs you, or nothing', () => {
  const said = (event, env) => hookSignal(JSON.stringify({ cwd: '/work/fw', ...event }), env);
  const stop = extra => ({ hook_event_name: 'Stop', background_tasks: [], session_crons: [], last_assistant_message: 'SECRET', ...extra });
  assert.deepEqual(said(stop()), { by: 'claude', state: 'done', text: 'turn finished in fw' });
  assert.deepEqual(said(stop({ background_tasks: undefined, session_crons: undefined })), { by: 'claude', state: 'done', text: 'turn finished in fw' }, 'an older version');
  assert.equal(said(stop({ background_tasks: [{ type: 'subagent' }] })), null, 'it goes on by itself');
  assert.equal(said(stop({ session_crons: [{ recurring: false }] })), null);
  assert.deepEqual(said(stop({ background_tasks: [{ type: 'shell', command: 'SECRET' }] })), { by: 'claude', state: 'done', text: 'turn finished in fw; still running in the background: 1' });
  assert.deepEqual(said({ hook_event_name: 'StopFailure', error: 'rate_limit' }), { by: 'claude', state: 'failed', text: 'turn stopped by an API error (rate_limit) in fw' });
  assert.equal(said({ hook_event_name: 'StopFailure', error: 'The key SECRET was refused' }).text, 'turn stopped by an API error in fw');
  for (const [notification_type, what] of [['permission_prompt', 'permission'], ['elicitation_dialog', 'answer'], ['agent_needs_input', 'answer']]) {
    assert.deepEqual(said({ hook_event_name: 'Notification', notification_type, message: 'SECRET?' }), { by: 'claude', state: 'input', text: `waiting for your ${what} in fw` });
  }
  assert.equal([...said(stop({ cwd: '/work/' + 'x'.repeat(500) })).text].length, SIGNAL_TEXT_MAX);
  assert.equal(said(stop({ session_id: '3f2a91c0-77aa' })).by, 'claude-3f2a', 'a session is an agent of its own');
  assert.equal(said(stop({ session_id: '3f2a91c0-77aa' }), { LOOM_AGENT: 'alice' }).by, 'alice');
  for (const session_id of ['', '../x', 7, null]) assert.equal(said(stop({ session_id })).by, 'claude');
  assert.equal(said({ hook_event_name: 'Notification', notification_type: 'idle_prompt' }), null, 'Stop said it');
  assert.equal(said(stop({ agent_id: 'a1' })), null, 'a subagent');
  assert.equal(said(stop(), { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }), null, 'claude -p');
  for (const text of ['', 'null', '[]', '{}', 'x']) assert.equal(hookSignal(text), null, text);
});

test('signal --hook says nothing, never fails, and names itself after its session unless LOOM_AGENT does', async context => {
  const { cli, listed } = await serve(context);
  const input = JSON.stringify({ hook_event_name: 'Stop', cwd: '/work/fw', session_id: '3f2a91c0' });
  const quiet = { code: 0, out: '', err: '' };
  assert.deepEqual(await cli(['signal', '--hook'], { input, env: { LOOM_AGENT: undefined, LOOM_URL: 'x' } }), quiet);
  assert.deepEqual(await cli(['signal', '--hook'], { input }), quiet);
  assert.deepEqual((await listed()).map(each => each.by), ['claude-3f2a', 'alice']);
  assert.deepEqual(await cli(['signal', '--hook'], { input: 'junk' }), quiet);
  assert.deepEqual(await cli(['signal', '--hook'], { input, env: { LOOM_SESSION_FILE: join(scratchDir(context, 'loom-none-'), 'none.json') } }), quiet, 'Loom does not run');
  assert.equal((await listed()).length, 2);
});

test('signal --hook gives up after two seconds in all when Loom does not answer', async context => {
  const { cli, sessionFile } = await serve(context);
  const dir = scratchDir(context, 'loom-slow-');
  const socket = windows ? '\\\\.\\pipe\\loom-slow-' + randomBytes(16).toString('hex') : join(dir, 's.sock');
  const asked = [];
  // The version comes late but in time; the signal itself is never answered.
  const slow = createServer((request, response) => {
    asked.push(request.method + ' ' + request.url);
    if (request.method !== 'GET') return;
    setTimeout(() => { response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify({ version: API_VERSION, principal: 'agent', agent: 'alice' })); }, 1200);
  });
  await new Promise(resolve => slow.listen(socket, resolve));
  context.after(async () => { slow.closeAllConnections(); await new Promise(resolve => slow.close(resolve)); });
  writeFileSync(sessionFile, JSON.stringify({ url: 'http://127.0.0.1:1', socket, pid: process.pid }));
  const started = performance.now();
  assert.deepEqual(await cli(['signal', '--hook'], { input: JSON.stringify({ hook_event_name: 'Stop' }) }), { code: 0, out: '', err: '' });
  const took = performance.now() - started;
  assert.equal(asked.length, 2, asked.join());
  assert.ok(took > 1200 && took < 3000, String(took)); // with 2 s for each request it would be 3.2 s
});
