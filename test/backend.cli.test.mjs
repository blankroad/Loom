// Agent CLI: credential binding, lease-bound input, send vs run, plain output.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';

import { main, stripAnsi } from '../src/cli.mjs';
import { startLoom, until, windows } from './backend-support.mjs';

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

test('saved credentials go only to their own loopback origin', async context => {
  const directory = mkdtempSync(join(tmpdir(), 'loom-cli-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const requests = [];
  const decoy = createServer((req, res) => { requests.push(req.headers.authorization ?? ''); res.end('{}'); });
  await new Promise(resolve => decoy.listen(0, '127.0.0.1', resolve));
  context.after(() => decoy.close());
  const decoyUrl = 'http://127.0.0.1:' + decoy.address().port;
  const file = join(directory, 'session.json');
  writeFileSync(file, JSON.stringify({ url: 'http://127.0.0.1:1', agentToken: 'saved-agent-token-000000' }));
  const base = { LOOM_SESSION_FILE: file, HOME: directory };

  const mismatch = await cli(['list'], { ...base, LOOM_URL: decoyUrl });
  assert.equal(mismatch.code, 2);
  assert.match(mismatch.err, /belongs to http:\/\/127\.0\.0\.1:1/);
  for (const url of ['http://example.com:4317', 'https://127.0.0.1:4317', 'http://user:pw@127.0.0.1:4317',
    'http://127.0.0.1:4317/api', 'http://127.0.0.1.example.com:4317', 'file:///etc/passwd']) {
    const refused = await cli(['list'], { ...base, LOOM_URL: url, LOOM_AGENT_TOKEN: 'explicit-agent-token-00' });
    assert.equal(refused.code, 2, url);
  }
  assert.deepEqual(requests, [], 'no request reached a mismatched origin');

  // An explicit token may target any loopback origin.
  const explicit = await cli(['list', '--json'], { ...base, LOOM_URL: decoyUrl, LOOM_AGENT_TOKEN: 'explicit-agent-token-00' });
  assert.equal(explicit.code, 1, 'the decoy answers with no pane list');
  assert.deepEqual(requests, ['Bearer explicit-agent-token-00']);
});

test('the CLI never follows a redirect with the bearer token', async context => {
  const requests = [];
  const redirector = createServer((req, res) => {
    requests.push(req.url);
    res.writeHead(307, { Location: 'http://127.0.0.1:1/api/panes' });
    res.end();
  });
  await new Promise(resolve => redirector.listen(0, '127.0.0.1', resolve));
  context.after(() => redirector.close());
  const result = await cli(['list'], { LOOM_URL: 'http://127.0.0.1:' + redirector.address().port, LOOM_AGENT_TOKEN: 'explicit-agent-token-00',
    LOOM_SESSION_FILE: join(tmpdir(), 'loom-no-session-' + process.pid) });
  assert.equal(result.code, 1);
  assert.deepEqual(requests, ['/api/panes']);
});

test('agent flow: open, take, send without Enter, run once, read plain, release, close', async context => {
  const loom = await startLoom(context);
  const env = { LOOM_URL: loom.url, LOOM_AGENT_TOKEN: loom.tokens.agent, LOOM_SESSION_FILE: join(tmpdir(), 'loom-none-' + process.pid) };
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
  const loom = await startLoom(context);
  const env = { LOOM_URL: loom.url, LOOM_AGENT_TOKEN: loom.tokens.agent, LOOM_SESSION_FILE: join(tmpdir(), 'loom-none-' + process.pid) };
  const id = Number((await cli(['open', 'shell'], env)).out);
  await cli(['take', String(id)], env);
  await until(async () => (await loom.output(id)).length > 0, 'prompt');
  const result = await cli(['run', String(id), windows ? 'Write-Output quiet' : 'true', '--expect', 'NEVER_PRINTED_MARKER', '--timeout', '1'], env);
  assert.equal(result.code, 4);
});

test('stripAnsi removes escapes, OSC clipboard writes and stray controls', () => {
  assert.equal(stripAnsi('\x1b[1;31mred\x1b[0m\r\n\x1b]52;c;ZXZpbA==\x07ok\x1b]0;title\x1b\\\x07\x08!'), 'red\nok!');
});
