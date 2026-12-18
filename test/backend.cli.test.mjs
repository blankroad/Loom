// Agent CLI: the session socket as the only connection, lease-bound input, send vs run, plain output.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';

import { main, stripAnsi } from '../src/cli.mjs';
import { fakeAgentSocket, startLoom, until, windows } from './backend-support.mjs';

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

test('the CLI sends no token, only the declared name, and only to the session socket', async context => {
  const decoyRequests = [];
  const decoy = createServer((req, res) => { decoyRequests.push(req.url); res.end('{}'); });
  await new Promise(resolve => decoy.listen(0, '127.0.0.1', resolve));
  context.after(() => decoy.close());
  const seen = [];
  const fake = await fakeAgentSocket(context, (req, res) => {
    seen.push({ url: req.url, authorization: req.headers.authorization, agent: req.headers['x-loom-agent'] });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ panes: [] }));
  });
  const removed = { LOOM_URL: 'http://127.0.0.1:' + decoy.address().port, LOOM_AGENT_TOKEN: 'explicit-agent-token-00' };
  const legacy = await cli(['list'], { LOOM_SESSION_FILE: fake.sessionFile, ...removed });
  assert.equal(legacy.code, 0, legacy.err);
  const named = await cli(['list', '--json'], { LOOM_SESSION_FILE: fake.sessionFile, LOOM_AGENT: 'alice' });
  assert.equal(named.code, 0, named.err);
  assert.deepEqual(seen, [{ url: '/api/panes', authorization: undefined, agent: undefined },
    { url: '/api/panes', authorization: undefined, agent: 'alice' }]);
  assert.deepEqual(decoyRequests, [], 'the removed LOOM_URL is never contacted');
});

test('the CLI never follows a redirect', async context => {
  const requests = [];
  const fake = await fakeAgentSocket(context, (req, res) => {
    requests.push(req.url);
    res.writeHead(307, { Location: 'http://127.0.0.1:1/api/panes' });
    res.end();
  });
  const result = await cli(['list'], { LOOM_SESSION_FILE: fake.sessionFile });
  assert.equal(result.code, 1);
  assert.deepEqual(requests, ['/api/panes']);
});

// The legacy agent (no LOOM_AGENT) opens panes only on a compat server.
const COMPAT = { LOOM_AGENT_POLICY: 'compat' };

test('agent flow: open, take, send without Enter, run once, read plain, release, close', async context => {
  const loom = await startLoom(context, COMPAT);
  const env = loom.cliEnv();
  const human = await loom.open({ kind: 'shell' });
  const opened = await cli(['open', 'shell'], env);
  assert.equal(opened.code, 0, opened.err);
  const id = Number(opened.out.trim());
  assert.ok(id > human.id);

  assert.equal((await cli(['send', String(id), 'echo', 'x'], env)).code, 3, 'send needs a take first');
  assert.match((await cli(['take', String(id)], env)).out, /input: agent/);
  assert.equal((await cli(['watch', String(id), String(human.id)], env)).out.trim(), human.id + ' ' + id);

  const sent = await cli(['send', String(id), windows ? "Write-Output ('SEND_' + 'DONE')" : "printf 'SEND_%s\\n' DONE"], env);
  assert.equal(sent.code, 0, sent.err);
  await pause(400);
  assert.ok(!(await loom.output(id)).includes('SEND_DONE'), 'send adds no Enter');
  assert.equal((await cli(['send', String(id), '--key', 'enter'], env)).code, 0);
  await loom.waitFor(id, 'SEND_DONE');

  const command = windows ? "Write-Output ('RUN_' + 'DONE')" : "printf '\\033[31mRUN_%s\\033[0m\\n' DONE";
  const ran = await cli(['run', String(id), command, '--expect', 'RUN_DONE', '--timeout', '15'], env);
  assert.equal(ran.code, 0, ran.err);
  assert.match(ran.out, /RUN_DONE/);
  assert.ok(!ran.out.includes('\x1b'), 'plain output by default');
  assert.match(ran.err, /cursor: \d+/);
  const runs = (await loom.output(id)).split('RUN_DONE').length - 1;
  assert.equal(runs, 1, 'run submitted exactly once');
  assert.equal((await cli(['run', String(id), 'a\nb'], env)).code, 2);

  const raw = await cli(['read', String(id), '--raw'], env);
  assert.ok(raw.out.includes('\x1b'), '--raw keeps control sequences');
  const head = await cli(['read', String(id), '--cursor', 'end'], env);
  assert.equal(head.out, '');

  assert.equal((await cli(['take', String(human.id)], env)).code, 0);
  await loom.take(human.id, 'human');
  assert.equal((await cli(['send', String(human.id), 'x'], env)).code, 3, 'the user owns input');
  assert.equal((await cli(['take', String(human.id)], env)).code, 3);
  assert.equal((await cli(['close', String(human.id)], env)).code, 1, 'only agent-opened panes');

  assert.match((await cli(['release', String(id)], env)).out, /input: free/);
  assert.equal((await cli(['close', String(id)], env)).code, 0);
  const listed = await cli(['list'], env);
  assert.ok(!listed.out.split('\n').some(line => line.startsWith(id + '\t')));
  assert.equal((await cli(['frobnicate'], env)).code, 2);
  assert.equal((await cli(['--help'], env)).code, 0);
});

test('run --expect times out with status 4', async context => {
  const loom = await startLoom(context, COMPAT);
  const env = loom.cliEnv();
  const id = Number((await cli(['open', 'shell'], env)).out);
  await cli(['take', String(id)], env);
  await until(async () => (await loom.output(id)).length > 0, 'prompt');
  const result = await cli(['run', String(id), windows ? 'Write-Output quiet' : 'true', '--expect', 'NEVER_PRINTED_MARKER', '--timeout', '1'], env);
  assert.equal(result.code, 4);
});

test('stripAnsi removes escapes, OSC clipboard writes and stray controls', () => {
  assert.equal(stripAnsi('\x1b[1;31mred\x1b[0m\r\n\x1b]52;c;ZXZpbA==\x07ok\x1b]0;title\x1b\\\x07\x08!'), 'red\nok!');
});
