// Multi-agent workspace: agents named over the agent socket (X-Loom-Agent / LOOM_AGENT),
// per-agent input leases, watch lists and close rights, group labels, and compatibility for
// legacy single-agent clients.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { validAgentId } from '../src/agent-id.mjs';
import { main } from '../src/cli.mjs';
import { Ownership } from '../src/ownership.mjs';
import { childEnvironment } from '../src/transports/pty.mjs';
import { normalizeGroup } from '../src/workspace.mjs';
import { socketRequest, startLoom, until, windows } from './backend-support.mjs';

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

// Agents are names on the agent socket: role 'alice' sends X-Loom-Agent: alice.
async function team(context, extraEnv) {
  const loom = await startLoom(context, extraEnv);
  return { loom, alice: 'alice', bob: 'bob' };
}

test('agent names: a-z start, 1 to 32 of a-z 0-9 _ -, never the reserved agent or human', () => {
  for (const good of ['alice', 'a', 'loom-builder-0123456789abcdef', 'a_b-c9', 'a'.repeat(32)]) assert.equal(validAgentId(good), true, good);
  for (const bad of ['agent', 'human', 'Alice', '1a', '', 'a'.repeat(33), 'a/b', 'a b', 'Bad!', undefined, 7]) {
    assert.equal(validAgentId(bad), false, String(bad));
  }
});

test('the socket names agents by header, refuses bad and reserved names, and is never the human', async context => {
  const { loom } = await team(context);
  assert.deepEqual(await loom.api('/whoami', { role: 'agent' }), { principal: 'agent', agent: 'agent' }, 'no header: legacy agent');
  assert.deepEqual(await loom.api('/whoami', { role: 'alice' }), { principal: 'agent', agent: 'alice' });
  for (const bad of ['Bad!', 'human', 'agent', 'alice/' + 'A'.repeat(43), '']) {
    const reply = await socketRequest(loom.socket, '/api/whoami', { headers: { 'X-Loom-Agent': bad } });
    assert.equal(reply.status, 400, JSON.stringify(bad));
    assert.match(JSON.parse(reply.text).error, /reserved/);
  }
  // The user's token over the socket is ignored: still an agent, and human-only calls refuse it.
  const bearer = { Authorization: 'Bearer ' + loom.human };
  assert.deepEqual(JSON.parse((await socketRequest(loom.socket, '/api/whoami', { headers: bearer })).text),
    { principal: 'agent', agent: 'agent' });
  const { id } = await loom.open({ kind: 'shell' });
  const resize = await socketRequest(loom.socket, '/api/panes/' + id + '/resize', { method: 'POST',
    headers: { ...bearer, 'Content-Type': 'application/json' }, body: '{"cols":90,"rows":30}' });
  assert.equal(resize.status, 403);
  // Any Host is accepted on the socket (none is checked); static files are not served there.
  assert.equal((await socketRequest(loom.socket, '/api/panes', { headers: { Host: 'example.invalid' } })).status, 200);
  assert.equal((await socketRequest(loom.socket, '/index.html')).status, 404);
});

test('group labels are normalized at creation and validated', () => {
  assert.equal(normalizeGroup(undefined), null);
  assert.equal(normalizeGroup('   '), null);
  assert.equal(normalizeGroup('  Firmware   bring-up \t A '), 'Firmware bring-up A');
  assert.equal(normalizeGroup('Café'), 'Café', 'NFC');
  assert.equal(normalizeGroup('x'.repeat(64)).length, 64);
  for (const bad of [42, 'x'.repeat(65), 'a\u0000b', 'a‮b']) assert.throws(() => normalizeGroup(bad), error => error.status === 400);
});

test('ownership distinguishes agents; the human keeps priority', () => {
  const o = new Ownership();
  o.take('alice');
  assert.deepEqual([o.owner, o.ownerAgent, o.generation], ['agent', 'alice', 1]);
  o.take('alice'); // idempotent
  assert.equal(o.generation, 1);
  assert.throws(() => o.take('bob'), { reason: 'agent_owns' });
  assert.throws(() => o.take('agent'), { reason: 'agent_owns' }, 'the legacy agent is a separate principal');
  assert.throws(() => o.check('bob', 1), { reason: 'agent_owns' });
  assert.throws(() => o.release('bob', { generation: 1 }), { reason: 'agent_owns' });
  o.check('alice', 1);
  o.take('human');
  assert.deepEqual([o.owner, o.ownerAgent, o.generation], ['human', null, 2]);
  assert.throws(() => o.check('alice', 1), { reason: 'human_owns' });
  assert.throws(() => o.take('alice'), { reason: 'human_owns' });
  o.release('human', { generation: 2 });
  o.take('bob');
  assert.deepEqual([o.owner, o.ownerAgent], ['agent', 'bob']);
});

test('child environments never carry a Loom token variable or an agent name', () => {
  const env = childEnvironment({}, {
    PATH: '/bin', loom_browser_token: 'b', LOOM_TEAM_ROOT_TOKEN: 'c', LOOM_SOME_TOKENS: 'd', LOOM_AGENT: 'alice', Loom_Agent: 'bob',
    LOOM_PANE_GROUP: 'kept', LOOM_AGENTS: 'kept',
  });
  assert.deepEqual(Object.keys(env).filter(name => name.toUpperCase().startsWith('LOOM_')), ['LOOM_PANE_GROUP', 'LOOM_AGENTS']);
});

// The legacy agent, and an agent's open without a purpose, work only on a compat server.
const COMPAT = { LOOM_AGENT_POLICY: 'compat' };

test('views keep legacy fields and add agent IDs and the group label', async context => {
  const { loom, alice } = await team(context, COMPAT);
  const human = await loom.open({ kind: 'shell', group: '  Lab   A ' });
  const legacy = await loom.open({ kind: 'shell' }, 'agent');
  const scoped = await loom.open({ kind: 'shell', group: 'Lab A' }, alice);
  await loom.api('/panes', { method: 'POST', role: alice, body: { kind: 'shell', group: 7 }, status: 400 });

  assert.deepEqual(await loom.api('/whoami'), { principal: 'human', agent: null });
  assert.deepEqual(await loom.api('/whoami', { role: 'agent' }), { principal: 'agent', agent: 'agent' });
  assert.deepEqual(await loom.api('/whoami', { role: alice }), { principal: 'agent', agent: 'alice' });
  // TCP takes only the user's token: an old root or scoped agent token is refused there.
  for (const bearer of ['alice/' + 'A'.repeat(43), 'f'.repeat(64), '']) await loom.api('/whoami', { bearer, status: 401 });

  const pick = pane => [pane.group, pane.createdBy, pane.createdByAgent, pane.owner, pane.ownerAgent, pane.watched, pane.watchingAgents];
  assert.deepEqual(pick(human), ['Lab A', 'human', null, null, null, false, []]);
  assert.deepEqual(pick(legacy), [null, 'agent', 'agent', null, null, false, []]);
  assert.deepEqual(pick(scoped), ['Lab A', 'agent', 'alice', null, null, false, []]);

  await loom.take(scoped.id, alice);
  await loom.take(legacy.id, 'agent');
  const listed = (await loom.api('/panes', { role: alice })).panes;
  assert.deepEqual(listed.map(pane => [pane.id, pane.owner, pane.ownerAgent]),
    [[human.id, null, null], [legacy.id, 'agent', 'agent'], [scoped.id, 'agent', 'alice']]);
  // Scoped agents observe any pane's output; only the user resizes.
  await loom.api('/panes/' + human.id + '/output?cursor=0', { role: alice });
  await loom.api('/panes/' + human.id + '/resize', { method: 'POST', role: alice, body: { cols: 90, rows: 30 }, status: 403 });
});

test('agents never write, take or release under another agent; the user still preempts', async context => {
  const { loom, alice, bob } = await team(context);
  const { id } = await loom.open({ kind: 'shell', name: 'lease-probe', group: 'team' }, alice);
  await loom.take(id, alice);
  const refused = await loom.take(id, bob, 409);
  assert.equal(refused.reason, 'agent_owns');
  assert.match(refused.error, /alice/);
  await loom.take(id, 'agent', 409);
  assert.equal((await loom.write(id, 'x', bob, { status: 409 })).reason, 'agent_owns');
  assert.equal((await loom.release(id, bob, { status: 409 })).reason, 'agent_owns');
  const command = windows ? "Write-Output ('LOOM_' + 'SCOPED_OK')" : "printf 'LOOM_%s\\n' SCOPED_OK";
  await loom.write(id, command + '\r', alice);
  await loom.waitFor(id, 'LOOM_SCOPED_OK', 'the scoped agent command ran before the input handoff');

  const before = (await loom.pane(id)).generation;
  await loom.take(id, 'human');
  assert.equal((await loom.write(id, 'x', alice, { generation: before, status: 409 })).reason, 'human_owns');
  await loom.take(id, bob, 409);
  await loom.release(id, 'human');
  await loom.take(id, bob);
  assert.equal((await loom.pane(id)).ownerAgent, 'bob');
  await loom.write(id, 'x', alice, { status: 409 });
  await loom.release(id, bob);
});

test('close is limited to the creating agent and refused while someone else holds input', async context => {
  const { loom, alice, bob } = await team(context, COMPAT);
  const human = await loom.open({ kind: 'shell' });
  const mine = await loom.open({ kind: 'shell' }, alice);
  const legacy = await loom.open({ kind: 'shell' }, 'agent');
  const close = (id, role, status) => loom.api('/panes/' + id, { method: 'DELETE', role, status });

  await close(human.id, alice, 403);
  await close(mine.id, bob, 403);
  await close(mine.id, 'agent', 403); // the legacy agent did not open it
  await close(legacy.id, alice, 403);

  await loom.take(mine.id, 'human');
  assert.equal((await close(mine.id, alice, 409)).reason, 'human_owns');
  await loom.release(mine.id, 'human');
  assert.equal((await loom.pane(mine.id)).status, 'running', 'refused closes changed nothing');

  await loom.take(mine.id, alice);
  await close(mine.id, alice, 200);
  assert.equal(await loom.pane(mine.id), undefined);
  await close(legacy.id, 'agent', 200);
  await close(human.id, 'human', 200);

  // Racing a user take against an agent close: the pane is either closed with no lease
  // granted, or kept with the user holding input. Never both.
  for (let round = 0; round < 6; round++) {
    const { id } = await loom.open({ kind: 'shell' }, alice);
    const [taken, closed] = await Promise.all([
      fetch(loom.url + '/api/panes/' + id + '/control', {
        method: 'POST', headers: { Authorization: 'Bearer ' + loom.human, 'Content-Type': 'application/json' }, body: '{"action":"take"}',
      }),
      socketRequest(loom.socket, '/api/panes/' + id, { method: 'DELETE', headers: { 'X-Loom-Agent': alice } }),
    ]);
    const after = await loom.pane(id);
    if (closed.status === 200) {
      assert.equal(after, undefined);
      assert.equal(taken.status, 404, 'the take arrived after the close');
    } else {
      assert.equal(closed.status, 409);
      assert.equal(taken.status, 200);
      assert.equal(after.owner, 'human');
      await close(id, 'human', 200);
    }
  }
});

test('each agent keeps its own watch list; watched is their union', async context => {
  const { loom, alice, bob } = await team(context);
  const a = await loom.open({ kind: 'shell' });
  const b = await loom.open({ kind: 'shell' });
  const c = await loom.open({ kind: 'shell', name: 'c', group: 'team' }, bob);
  const watch = (role, ids, status = 200) => loom.api('/watch', { method: 'PUT', role, body: { ids }, status });

  // Concurrent replacements from three principals: none overwrites another.
  const replies = await Promise.all([watch(alice, [a.id, b.id]), watch(bob, [b.id, c.id]), watch('agent', [a.id])]);
  assert.deepEqual(replies.map(reply => reply.watching), [[a.id, b.id], [b.id, c.id], [a.id]]);
  const state = async () => Object.fromEntries((await loom.api('/panes')).panes.map(pane => [pane.id, [pane.watched, pane.watchingAgents]]));
  assert.deepEqual(await state(), { [a.id]: [true, ['agent', 'alice']], [b.id]: [true, ['alice', 'bob']], [c.id]: [true, ['bob']] });

  await watch(alice, []);
  assert.deepEqual(await state(), { [a.id]: [true, ['agent']], [b.id]: [true, ['bob']], [c.id]: [true, ['bob']] });
  await watch('human', [a.id], 403);
  await watch(bob, [999], 404);
  assert.deepEqual((await state())[c.id], [true, ['bob']], 'a refused watch changed nothing');

  await loom.api('/panes/' + c.id, { method: 'DELETE', role: bob });
  assert.deepEqual((await watch(bob, [b.id])).watching, [b.id], 'a closed pane leaves every list');
  for (let round = 0; round < 20; round++) {
    const ids = round % 2 ? [a.id] : [b.id];
    await Promise.all([watch(alice, ids), watch(bob, [a.id, b.id])]);
    const now = await state();
    assert.deepEqual(now[a.id][1].filter(agent => agent !== 'agent').sort(), round % 2 ? ['alice', 'bob'] : ['bob']);
  }
});

test('the CLI acts as the agent LOOM_AGENT names', async context => {
  const { loom } = await team(context, COMPAT); // unnamed opens and an explicit empty group
  const asAlice = loom.cliEnv('alice');
  const asBob = loom.cliEnv('bob');
  const asLegacy = loom.cliEnv();

  assert.equal((await cli(['whoami'], asAlice)).out, 'alice\n');
  assert.equal((await cli(['whoami'], asLegacy)).out, 'agent\n');
  assert.equal((await cli(['whoami'], loom.cliEnv(null, { LOOM_AGENT: '' }))).out, 'agent\n', 'empty is unset');
  for (const bad of ['Bad!', 'human', 'agent']) {
    const refused = await cli(['whoami'], loom.cliEnv(bad));
    assert.equal(refused.code, 2, bad);
    assert.match(refused.err, /LOOM_AGENT=.* is refused/);
    assert.equal(refused.out, '');
  }

  const opened = await cli(['open', 'shell', '--group', ' Bring  up '], asAlice);
  assert.equal(opened.code, 0, opened.err);
  const id = Number(opened.out);
  const pane = await loom.pane(id);
  assert.deepEqual([pane.group, pane.createdByAgent], ['Bring up', 'alice']);

  // The broker's LOOM_PANE_GROUP is the default; an explicit --group wins, even empty.
  const inGroup = { ...asAlice, LOOM_PANE_GROUP: ' Broker  task ' };
  const byEnv = Number((await cli(['open', 'shell'], inGroup)).out);
  const byFlag = Number((await cli(['open', 'shell', '--group', 'Mine'], inGroup)).out);
  const ungrouped = Number((await cli(['open', 'shell', '--group='], inGroup)).out);
  assert.deepEqual([(await loom.pane(byEnv)).group, (await loom.pane(byFlag)).group, (await loom.pane(ungrouped)).group],
    ['Broker task', 'Mine', null]);
  for (const extra of [byEnv, byFlag, ungrouped]) assert.equal((await cli(['close', String(extra)], asAlice)).code, 0);

  assert.match((await cli(['take', String(id)], asAlice)).out, /input: agent alice/);
  const blocked = await cli(['send', String(id), 'x'], asBob);
  assert.equal(blocked.code, 3);
  assert.match(blocked.err, /Agent alice owns input/);
  assert.equal((await cli(['take', String(id)], asBob)).code, 3);
  assert.equal((await cli(['release', String(id)], asBob)).code, 3);
  assert.equal((await cli(['close', String(id)], asBob)).code, 1, 'bob did not open it');

  const line = windows ? "Write-Output ('TEAM_' + 'OK')" : "printf 'TEAM_%s\\n' OK";
  const ran = await cli(['run', String(id), line, '--expect', 'TEAM_OK', '--timeout', '15'], asAlice);
  assert.equal(ran.code, 0, ran.err);

  assert.equal((await cli(['watch', String(id)], asBob)).out, id + '\n');
  assert.equal((await cli(['watch'], asAlice)).out, '\n');
  const listed = (await cli(['list'], asAlice)).out.split('\n').find(row => row.startsWith(id + '\t'));
  assert.match(listed, /\tinput:agent:alice\tby:alice\twatched:bob\tgroup:Bring up\t/);
  const legacyList = JSON.parse((await cli(['list', '--json'], asLegacy)).out).find(entry => entry.id === id);
  assert.equal(legacyList.owner, 'agent');

  await loom.take(id, 'human');
  assert.equal((await cli(['close', String(id)], asAlice)).code, 3, 'the user holds input');
  await loom.release(id, 'human');
  assert.equal((await cli(['close', String(id)], asAlice)).code, 0);
  await until(async () => (await loom.pane(id)) === undefined, 'close');
});

test('pane shells see neither Loom token variables nor an agent name from the server environment', async context => {
  const { loom, alice } = await team(context, { LOOM_TEAM_ROOT_TOKEN: 'disposable-root-token-value', LOOM_AGENT: 'server-side' });
  const { id } = await loom.open({ kind: 'shell', name: 'probe', group: 'team' }, alice);
  await loom.take(id, alice);
  const probe = windows
    ? "Write-Output ('ENV_' + [bool]$env:LOOM_TEAM_ROOT_TOKEN + '_' + [bool]$env:LOOM_AGENT)\r"
    : "printf 'ENV_%s_%s\\n' \"${LOOM_TEAM_ROOT_TOKEN:-none}\" \"${LOOM_AGENT:-none}\"\r";
  await loom.write(id, probe, alice);
  await loom.waitFor(id, windows ? 'ENV_False_False' : 'ENV_none_none');
  assert.ok(!loom.server.output().includes('disposable-root-token-value'));
});
