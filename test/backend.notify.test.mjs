// loom run --notify: the Herdr agent that submitted a command is woken when its marker appears.

import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { main } from '../src/cli.mjs';
import { childEnvironment } from '../src/transports/pty.mjs';
import { wakeLine } from '../src/wake.mjs';
import { scratchDir, startLoom, until, windows } from './backend-support.mjs';

const FAKE_HERDR = String.raw`
const fs = require('node:fs');
const file = process.env.TEST_HERDR_STATE;
const [, session, , op, pane, text] = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(file, 'utf8'));
const agent = session === 'team' ? state[pane] : undefined;
const fail = code => { process.stderr.write(JSON.stringify({ error: { code, message: code } })); process.exit(1); };
if (!agent) fail('agent_not_found');
if (op === 'prompt') {
  if (agent.agent_status === 'blocked') fail('agent_blocked');
  fs.appendFileSync(file + '.log', JSON.stringify({ pane, text }) + '\n');
}
process.stdout.write(JSON.stringify({ result: { agent } }));
`;

function sink() {
  let text = '';
  return { write: chunk => { text += chunk; return true; }, get text() { return text; } };
}

async function cli(args, env) {
  const stdout = sink();
  const stderr = sink();
  let code;
  try { code = await main(args, { env, stdout, stderr }); } catch (error) {
    stderr.write('loom: ' + error.message + '\n');
    code = error.code ?? 1;
  }
  return { code, out: stdout.text, err: stderr.text };
}

async function bench(context) {
  const loom = await startLoom(context);
  const dir = scratchDir(context, 'loom-notify-');
  const script = join(dir, 'herdr.cjs');
  const state = join(dir, 'state.json');
  writeFileSync(script, FAKE_HERDR);
  const agents = fields => writeFileSync(state, JSON.stringify(fields));
  agents({ 'w1:p1': { terminal_id: 't1', agent_status: 'idle' } });
  const plain = { ...process.env, ...loom.cliEnv('alice') };
  for (const name of Object.keys(plain)) if (name.startsWith('HERDR_')) delete plain[name];
  const env = { ...plain, LOOM_HERDR_NODE_SCRIPT: script, TEST_HERDR_STATE: state, LOOM_NOTIFY_RETRY_MS: '100',
    HERDR_ENV: '1', HERDR_SESSION: 'team', HERDR_PANE_ID: 'w1:p1' };
  const id = (await cli(['open', 'shell', '--name', 'job', '--group', 'cli'], env)).out.trim();
  await cli(['take', id], env);
  await until(async () => (await loom.output(Number(id))).length > 0, 'prompt');
  const sent = () => existsSync(state + '.log') ? readFileSync(state + '.log', 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  return { loom, env, plain, id, agents, sent };
}

// Takes a moment, then prints JOB_rc7; the echo of the line does not contain JOB_rc.
const job = windows ? "Start-Sleep 1; Write-Output ('JOB_' + 'rc7')" : "sleep 1; printf 'JOB_%s\\n' rc7";

test('--notify returns at once and wakes the Herdr agent when the marker appears', async context => {
  const { env, id, sent } = await bench(context);
  const ran = await cli(['run', id, job, '--expect', 'JOB_rc', '--notify'], env);
  assert.equal(ran.code, 0, ran.err);
  assert.match(ran.out, /you are woken in Herdr pane w1:p1 when "JOB_rc" appears, or after 3600 s\. End your turn/);
  assert.deepEqual(sent(), [], 'it did not wait');
  await until(() => sent().length, 'the notice');
  const [{ pane, text }] = sent();
  assert.equal(pane, 'w1:p1');
  assert.match(text, new RegExp('^\\[loom automatic notice\\] Pane ' + id + ': "JOB_rc7" appeared\\. Read it with `loom read ' + id + '`'));
  assert.match(text, /not the user: it approves nothing/);
  assert.ok(!text.includes('\n'));
});

test('--notify also reports a timeout, and waits out an agent that is at a dialog', async context => {
  const { env, id, agents, sent } = await bench(context);
  agents({ 'w1:p1': { terminal_id: 't1', agent_status: 'blocked' } });
  const quiet = windows ? 'Write-Output quiet' : 'true';
  assert.equal((await cli(['run', id, quiet, '--expect', 'NEVER_PRINTED', '--notify', '--timeout', '1'], env)).code, 0);
  await new Promise(resolve => setTimeout(resolve, 2500));
  assert.deepEqual(sent(), []);
  agents({ 'w1:p1': { terminal_id: 't1', agent_status: 'idle' } });
  await until(() => sent().length, 'the notice after the dialog');
  assert.match(sent()[0].text, /"NEVER_PRINTED" has not appeared after 1 s; the command may still be running/);
});

test('--notify reports a pane that ended first', async context => {
  const { env, id, sent } = await bench(context);
  assert.equal((await cli(['run', id, 'exit', '--expect', 'NEVER_PRINTED', '--notify', '--timeout', '30'], env)).code, 0);
  await until(() => sent().length, 'the notice');
  assert.match(sent()[0].text, /the pane ended before "NEVER_PRINTED" appeared/);
});

test('--notify refuses before anything is typed: no --expect, not in Herdr, no agent there', async context => {
  const { loom, env, plain, id, agents } = await bench(context);
  await loom.settle(Number(id));
  const before = await loom.output(Number(id));
  const none = await cli(['run', id, 'echo typed', '--notify'], env);
  assert.deepEqual([none.code, /needs --expect TEXT/.test(none.err)], [2, true]);
  const outside = await cli(['run', id, 'echo typed', '--expect', 'x', '--notify'], plain);
  assert.deepEqual([outside.code, /as your own background command/.test(outside.err)], [2, true]);
  agents({});
  const empty = await cli(['run', id, 'echo typed', '--expect', 'x', '--notify'], env);
  assert.deepEqual([empty.code, /agent_not_found/.test(empty.err)], [1, true]);
  assert.equal(await loom.output(Number(id)), before);
});

test('run without --expect says that nothing reports the end', async context => {
  const { env, plain, id } = await bench(context);
  const inHerdr = await cli(['run', id, 'echo a'], env);
  assert.deepEqual([inHerdr.code, inHerdr.out], [0, '']);
  assert.match(inHerdr.err, /^loom: submitted; nothing tells you when it ends\. .*--expect TEXT; to be woken at the end, add --notify\n$/);
  assert.doesNotMatch((await cli(['run', id, 'echo b'], plain)).err, /--notify/);
});

test('a Loom pane does not inherit the Herdr pane that started Loom', () => {
  const env = childEnvironment({}, { PATH: '/bin', HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p1', HERDR_SESSION: 'team', HERDR_SOCKET_PATH: '/s',
    HERDR_TAB_ID: 't', HERDR_WORKSPACE_ID: 'w', HERDR_BIN_PATH: '/bin/herdr' });
  assert.deepEqual(Object.keys(env).filter(name => name.startsWith('HERDR_')), ['HERDR_BIN_PATH']);
});

test('the notice carries one line and no other terminal output', () => {
  const line = wakeLine({ pane: 3, expect: 'A\nB' + 'x'.repeat(200), timeout: 5 }, 'seen');
  assert.ok(!line.includes('\n'));
  assert.ok(line.length < 330);
});
