// Tabs on the server: where a new pane goes, moves, deleted and empty tabs, who may do it, and
// what a placement change leaves alone. The real HTTP app runs in this process with fake
// transports, so no device, shell or window is needed.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';

import { createApp } from '../src/app.mjs';
import { GROUP_CAPACITY, MAX_EMPTY_TABS } from '../src/tabs.mjs';
import { Workspace } from '../src/workspace.mjs';
import { rawRequest, scratchDir, socketRequest, windows } from './backend-support.mjs';

async function serve(context, options = {}) {
  const log = { started: 0, closed: 0, written: [] };
  const session = events => {
    log.started += 1;
    return { events, write(data) { log.written.push(data); }, resize() {}, close() { log.closed += 1; }, backlog: () => 0 };
  };
  const live = (spec, events) => { const made = session(events); events.onStatus('running'); return made; };
  const transports = {
    shellSpec: () => ({}), sshSpec: ({ target }) => ({ target }),
    pty: (spec, events) => { if (spec.target === 'broken') throw new Error('no such host'); return session(events); },
    uart: live, can: live, eth: live, checkUartDevice() {},
  };
  const workspace = new Workspace({ transports, ...options });
  const human = randomBytes(32).toString('hex');
  const { server, agentServer } = createApp({ workspace, tokens: { human }, port: 0 });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const socket = windows ? '\\\\.\\pipe\\loom-tabs-' + randomBytes(16).toString('hex') : join(scratchDir(context, 'loom-tabs-'), 's.sock');
  await new Promise(resolve => agentServer.listen(socket, resolve));
  const { port } = server.address();
  context.after(async () => {
    workspace.closeAll();
    for (const each of [server, agentServer]) { each.closeAllConnections(); await new Promise(resolve => each.close(resolve)); }
  });
  async function api(path, { role = 'human', method = 'GET', body, status = 200 } = {}) {
    const headers = body === undefined ? {} : { 'Content-Type': 'application/json' };
    const text = body === undefined ? undefined : JSON.stringify(body);
    let reply;
    if (role === 'human') {
      const response = await fetch('http://127.0.0.1:' + port + '/api' + path, { method, headers: { Authorization: 'Bearer ' + human, ...headers }, body: text });
      reply = { status: response.status, text: await response.text() };
    } else reply = await socketRequest(socket, '/api' + path, { method, headers: { ...(role === 'nameless' ? {} : { 'X-Loom-Agent': role }), ...headers }, body: text });
    const value = JSON.parse(reply.text);
    assert.equal(reply.status, status, method + ' ' + path + ' as ' + role + ' -> ' + JSON.stringify(value));
    return value;
  }
  const t = {
    log, workspace, api, port, human, socket,
    layout: async () => (await api('/panes')).layout,
    /** The tabs as [id, label, pane IDs]. */
    tabs: async () => (await t.layout()).tabs.map(tab => [tab.id, tab.label, tab.panes]),
    agent: async (name, group = 'fw', role = 'alice', extra = {}) => (await api('/panes', { method: 'POST', role, body: { kind: 'shell', name, group, ...extra }, status: 201 })).pane,
    human_: async (extra = {}) => (await api('/panes', { method: 'POST', body: { kind: 'shell', ...extra }, status: 201 })).pane,
    move: async (pane, to, { role = 'human', status = 200, ...change } = {}) => api('/panes/' + pane.id + '/move',
      { method: 'POST', role, status, body: { instance: (await t.layout()).instance, run: pane.run, ...to, ...change } }),
    create: async (name, { role = 'human', status = 201 } = {}) => api('/tabs',
      { method: 'POST', role, status, body: { instance: (await t.layout()).instance, name } }),
    /** Delete a tab as the menu shows it now, or with other expectations. */
    remove: async (id, { role = 'human', status = 200, instance, to, panes } = {}) => {
      const layout = await t.layout();
      const at = layout.tabs.findIndex(tab => tab.id === id);
      const query = new URLSearchParams({ instance: instance ?? layout.instance, to: to ?? layout.tabs[at - 1]?.id ?? '', panes: (panes ?? layout.tabs[at]?.panes ?? []).join(',') });
      return api('/tabs/' + id + '?' + query, { method: 'DELETE', role, status });
    },
    rename: async (id, name, { role = 'human', status = 200, ...change } = {}) => api('/tabs/' + id + '/rename',
      { method: 'POST', role, status, body: { instance: (await t.layout()).instance, name, ...change } }),
    /** Put a tab before another (an ID) or last (null). */
    order: async (id, before, { role = 'human', status = 200, ...change } = {}) => api('/tabs/' + id + '/order',
      { method: 'POST', role, status, body: { instance: (await t.layout()).instance, before, ...change } }),
    exit: pane => workspace.get(pane.id).session.events.onExit(0),
  };
  return t;
}

/** Every live pane is in exactly one tab, the one its record names. */
async function consistent(t) {
  const { panes, layout } = await t.api('/panes');
  const placed = layout.tabs.flatMap(tab => tab.panes.map(id => [id, tab.id]));
  assert.deepEqual(placed.map(([id]) => id).sort((a, b) => a - b), panes.map(pane => pane.id).sort((a, b) => a - b));
  for (const pane of panes) assert.equal(new Map(placed).get(pane.id), pane.tab, 'pane ' + pane.id);
  assert.equal(layout.tabs[0].id, 'main');
  assert.equal(new Set(layout.tabs.map(tab => tab.id)).size, layout.tabs.length);
  return layout;
}

// ---- AC1: first placement and reuse ----

test('AC1 five live agent panes fill a group tab, the sixth opens the next; the user joins the first', async context => {
  const t = await serve(context);
  assert.equal(GROUP_CAPACITY, 5);
  const free = await t.human_();
  const panes = [];
  for (const name of ['a', 'b', 'c', 'd', 'e', 'f']) panes.push(await t.agent(name));
  const mine = await t.human_({ group: ' fw ' });
  const [a, b, c, d, e, f] = panes.map(pane => pane.id);
  assert.deepEqual(await t.tabs(), [['main', 'Main', [free.id]], ['t1', 'fw', [a, b, c, d, e, mine.id]], ['t2', 'fw · 2', [f]]]);
  const layout = await consistent(t);
  assert.deepEqual(layout.tabs.map(tab => [tab.group, tab.index]), [[null, 1], ['fw', 1], ['fw', 2]]);

  const { tab } = await t.create('  bench   one ');
  assert.deepEqual([tab.id, tab.label, tab.group, tab.panes], ['t3', 'bench one', null, []]);
  await t.move(panes[1], { tab: tab.id }, { role: 'bob' });
  assert.deepEqual(await t.tabs(), [['main', 'Main', [free.id]], ['t1', 'fw', [a, c, d, e, mine.id]], ['t2', 'fw · 2', [f]], ['t3', 'bench one', [b]]]);

  const before = await t.layout();
  const again = await t.api('/panes', { method: 'POST', role: 'alice', body: { kind: 'shell', name: 'b', group: 'fw' } });
  assert.deepEqual([again.pane.id, again.pane.run, again.pane.tab, again.reused], [b, panes[1].run, 't3', true], 'reuse keeps the tab it was moved to');
  assert.deepEqual(again.layout, before, 'and changes nothing');
  const g = await t.agent('g');
  assert.equal(g.tab, 't1', 'the place left free is used');
  await consistent(t);
});

test('AC1 only live agent panes in the tab count, whoever opened them, and a manual tab of the same name never takes a group pane', async context => {
  const t = await serve(context);
  await t.create('fw');
  const panes = [];
  for (const name of ['a', 'b', 'c', 'd', 'e']) panes.push(await t.agent(name, 'fw', name < 'c' ? 'alice' : 'bob'));
  assert.ok(panes.every(pane => pane.tab === 't2'), 'the group has a tab of its own');
  t.exit(panes[0]);
  assert.equal((await t.agent('f')).tab, 't2', 'an exited pane frees its place');
  assert.equal((await t.agent('g')).tab, 't3');
  assert.deepEqual((await t.tabs()).map(([id, label]) => [id, label]), [['main', 'Main'], ['t1', 'fw'], ['t2', 'fw'], ['t3', 'fw · 2']]);
  await t.remove('t2');
  await t.remove('t3');
  assert.equal((await t.agent('h')).tab, 't4', 'a deleted group gets a new tab and a new ID');
});

// ---- AC2: deleting a tab ----

test('AC2 deleting a tab moves every pane, ended ones too, to the end of the left neighbour and closes nothing', async context => {
  const t = await serve(context);
  const first = await t.human_();
  const left = await t.agent('left', 'left');
  const running = await t.agent('run');
  const exited = await t.agent('old', 'fw', 'bob');
  const failed = (await t.api('/panes', { method: 'POST', body: { kind: 'ssh', target: 'broken', group: 'fw' }, status: 201 })).pane;
  t.exit(exited);
  t.workspace.get(running.id).output.append('hello');
  t.workspace.take(running.id, 'carol');
  t.workspace.watch([running.id, exited.id], 'carol');
  const group = ['fw', 'fw', 'fw'];
  const source = running.tab;
  const records = async () => (await t.api('/panes')).panes.map(({ tab, ...rest }) => rest);
  const before = await records();
  const cursor = t.workspace.get(running.id).output.end;
  const reply = await t.remove(source, { role: 'dave' });
  assert.deepEqual([reply.removed, reply.to, reply.moved], [source, left.tab, [running.id, exited.id, failed.id]]);
  assert.deepEqual(await t.tabs(), [['main', 'Main', [first.id]], [left.tab, 'left', [left.id, running.id, exited.id, failed.id]]]);
  assert.deepEqual(await records(), before, 'run, status, group, watches and the lease are as they were');
  assert.deepEqual(before.slice(2).map(pane => pane.group), group);
  assert.deepEqual(before.slice(2).map(pane => pane.status), ['running', 'exited', 'error']);
  assert.equal(t.workspace.get(running.id).output.end, cursor);
  assert.deepEqual([t.log.closed, t.log.written], [0, []]);
  assert.deepEqual(t.workspace.watchedBy('carol'), [running.id, exited.id]);

  const { tab } = await t.create('empty');
  assert.deepEqual((await t.remove(tab.id)).moved, []);
  const { revision } = await t.layout();
  const refused = await t.remove('main', { status: 409 });
  assert.equal(refused.reason, 'main_tab');
  assert.equal((await t.remove('t99', { status: 404 })).reason, 'tab_gone');
  assert.equal((await t.layout()).revision, revision);
  await consistent(t);
});

test('AC2 a delete that shows another destination or other panes than there are now is refused', async context => {
  const t = await serve(context);
  const a = await t.agent('a', 'one');
  const b = await t.agent('b', 'two');
  const { revision } = await t.layout();
  for (const wrong of [{ to: 'main' }, { panes: [] }, { panes: [a.id, b.id] }]) {
    assert.equal((await t.remove(b.tab, { ...wrong, status: 409 })).reason, 'stale_layout', JSON.stringify(wrong));
  }
  const { instance } = await t.layout();
  for (const query of ['', '?instance=' + instance, '?instance=' + instance + '&to=main', '?instance=' + instance + '&to=main&panes=x']) {
    await t.api('/tabs/' + b.tab + query, { method: 'DELETE', status: 400 });
  }
  assert.equal((await t.layout()).revision, revision);
  assert.equal((await t.remove(b.tab)).to, a.tab);
});

// ---- AC3: concurrent and late writes ----

test('AC3 moves always apply: two from one view both land, in order; only a target that is gone refuses', async context => {
  const t = await serve(context);
  const pane = await t.agent('a');
  const other = await t.agent('b');
  const { tab: one } = await t.create('one');
  const { tab: two } = await t.create('two');
  const seen = await t.layout();
  const body = to => ({ instance: seen.instance, run: pane.run, tab: to });
  const first = await t.api('/panes/' + pane.id + '/move', { method: 'POST', body: body(one.id) });
  const second = await t.api('/panes/' + pane.id + '/move', { method: 'POST', role: 'bob', body: body(two.id) });
  assert.deepEqual([first.layout.revision, second.layout.revision], [seen.revision + 1, seen.revision + 2]);
  assert.equal(second.pane.tab, two.id);
  assert.deepEqual(second.layout.lastChange, { revision: seen.revision + 2, by: 'bob', kind: 'move', panes: [pane.id], from: one.id, to: two.id });
  assert.equal((await t.move(other, { tab: one.id }, { status: 404 })).reason, 'tab_gone', 'one went with its last pane');
  const still = await t.move(pane, { tab: two.id });
  assert.deepEqual(still.layout, second.layout, 'to its own tab: accepted, nothing changed');
  assert.equal((await t.layout()).revision, seen.revision + 2);
  // A delete decided before the pane arrived is refused; the pane stays.
  assert.equal((await t.remove(two.id, { panes: [], status: 409 })).reason, 'stale_layout');
  await consistent(t);
});

test('AC3 an old instance or another run changes nothing, and a refused new tab leaves none behind', async context => {
  const t = await serve(context);
  const pane = await t.agent('a');
  const { revision } = await t.layout();
  const before = await t.tabs();
  assert.equal((await t.move(pane, { tab: 'main' }, { instance: 'older', status: 409 })).reason, 'instance_changed');
  assert.equal((await t.move(pane, { newTab: {} }, { run: 'older-1', status: 409 })).reason, 'run_changed');
  assert.equal((await t.remove(pane.tab, { instance: 'older', status: 409 })).reason, 'instance_changed');
  assert.equal((await t.api('/tabs', { method: 'POST', body: { instance: 'older', name: 'x' }, status: 409 })).reason, 'instance_changed');
  for (const to of [{}, { tab: 'main', newTab: {} }, { tab: 7 }, { newTab: 'x' }, { newTab: { name: '  ' } }, { newTab: { name: 'x', at: 1 } },
    { newTab: { name: 'x'.repeat(65) } }, { draftGroup: ' ' }, { tab: 'main', revision }]) {
    await t.move(pane, to, { status: 400 });
  }
  await t.move(pane, { draftGroup: 'x' }, { role: 'bob', status: 400 });
  await t.move(pane, { tab: 'main' }, { run: undefined, status: 400 });
  await t.move(pane, { tab: 'main' }, { instance: undefined, status: 400 });
  await t.move({ id: 99, run: 'x' }, { tab: 'main' }, { status: 404 });
  for (const name of ['', '  ', undefined, 7, 'x'.repeat(65), 'a\u0007b']) assert.equal((await t.create(name, { status: 400 })).reason, 'invalid_name');
  assert.deepEqual([await t.tabs(), (await t.layout()).revision], [before, revision]);
});

// ---- AC4: empty tabs ----

test('AC4 a used tab goes with its last pane: by a move, a close or tidy; a new empty one stays', async context => {
  const t = await serve(context);
  const { tab: kept } = await t.create('kept');
  const moved = await t.agent('a', 'one');
  const closed = await t.agent('b', 'two');
  const tidied = await t.agent('c', 'three');
  let { revision } = await t.layout();
  const step = async what => { const layout = await consistent(t); assert.equal(layout.revision, ++revision, what + ' is one change'); return layout.tabs.map(tab => tab.id); };
  await t.move(moved, { tab: 'main' });
  assert.deepEqual(await step('move'), ['main', kept.id, closed.tab, tidied.tab]);
  await t.api('/panes/' + closed.id, { method: 'DELETE', role: 'alice' });
  assert.deepEqual(await step('close'), ['main', kept.id, tidied.tab]);
  t.exit(tidied);
  assert.equal((await t.layout()).revision, revision, 'a status is no layout change');
  await t.api('/tidy', { method: 'POST', role: 'alice', body: { group: 'three', apply: [{ id: tidied.id, run: tidied.run }] } });
  assert.deepEqual(await step('tidy'), ['main', kept.id]);
  await t.move(moved, { tab: kept.id });
  assert.deepEqual(await step('fill'), ['main', kept.id], 'main stays, empty too');
  await t.move(moved, { tab: 'main' });
  assert.deepEqual(await step('empty again'), ['main']);
});

test('AC4 empty tabs have their own limit; the pane limit does not stop a group tab or a move to a new tab', async context => {
  const t = await serve(context, { maxPanes: 1 });
  for (let i = 0; i < MAX_EMPTY_TABS; i++) await t.create('tab ' + i);
  assert.equal((await t.create('one more', { status: 429 })).reason, 'tab_limit');
  const pane = await t.agent('only');
  const { layout, pane: now } = await t.move(pane, { newTab: {} });
  assert.equal(layout.tabs.length, MAX_EMPTY_TABS + 2);
  assert.notEqual(now.tab, pane.tab, 'the only pane of a tab goes to a new one');
  assert.deepEqual(layout.tabs.at(-1), { id: now.tab, label: 'Tab ' + now.tab.slice(1), group: null, index: 1, panes: [pane.id] });
  assert.ok(!layout.tabs.some(tab => tab.id === pane.tab));
  assert.equal((await t.move(pane, { newTab: { name: ' my  bench ' } })).layout.tabs.at(-1).label, 'my bench');
});

test('a group the user typed: its first pane, opened or moved there, finds or makes the first tab of that group', async context => {
  const t = await serve(context);
  const a = await t.human_();
  const b = await t.human_();
  const { layout } = await t.move(a, { draftGroup: ' lab ' });
  assert.deepEqual([layout.tabs[1].label, layout.tabs[1].group, layout.tabs[1].index], ['lab', 'lab', 1]);
  assert.equal((await t.move(b, { draftGroup: 'lab' })).pane.tab, 't1');
  assert.equal((await t.human_({ group: 'lab' })).tab, 't1');
  assert.equal((await t.api('/panes')).panes[0].group, null, 'a move does not change the group of the pane');
});

test('the user opens in a group whose first tab is gone: it is made again before the others, which stay', async context => {
  const t = await serve(context, { maxAgentPanes: 32 });
  const panes = [];
  for (const name of ['a', 'b', 'c', 'd', 'e', 'f']) panes.push(await t.agent(name, 'lab'));
  await t.remove('t1');
  const before = await t.layout();
  assert.deepEqual(before.tabs.slice(1).map(tab => [tab.id, tab.label, tab.index, tab.panes]), [['t2', 'lab · 2', 2, [panes[5].id]]]);

  const first = await t.human_({ group: 'lab' });
  const after = await consistent(t);
  assert.deepEqual(after.tabs.slice(1).map(tab => [tab.id, tab.label, tab.index, tab.panes]),
    [['t3', 'lab', 1, [first.id]], ['t2', 'lab · 2', 2, [panes[5].id]]]);
  assert.deepEqual([after.revision, after.lastChange.kind, after.lastChange.to], [before.revision + 1, 'open', 't3'], 'one change');
  assert.equal((await t.human_({ group: 'lab' })).tab, 't3', 'the next one finds it');

  // A tab that is named wins, also the second one; an agent still goes to the first with room.
  const { instance } = after;
  assert.equal((await t.human_({ group: 'lab', placement: { instance, tab: 't2' } })).tab, 't2');
  const live = [];
  for (const name of ['g', 'h', 'i', 'j', 'k', 'l']) live.push((await t.agent(name, 'lab')).tab);
  assert.deepEqual(live, ['t3', 't3', 't3', 't3', 't3', 't2'], 'five live agent panes, the user\'s do not count');
  await consistent(t);
});

test('an agent opens in a group whose first tab is gone: the one left takes it, as before', async context => {
  const t = await serve(context);
  for (const name of ['a', 'b', 'c', 'd', 'e', 'f']) await t.agent(name, 'lab');
  await t.remove('t1');
  assert.equal((await t.agent('g', 'lab')).tab, 't2');
  assert.equal((await t.tabs()).length, 2);
});

// ---- TAB2: renaming and reordering tabs ----

test('R1 R4 a window and an agent (by the socket) rename any tab and put it anywhere after main; each is one change', async context => {
  for (const role of ['human', 'alice']) {
    const t = await serve(context);
    const by = role;
    const a = await t.agent('a', 'fw', 'bob');
    const { tab: bench } = await t.create('bench');
    const { tab: spare } = await t.create('spare');
    let { revision } = await t.layout();

    const renamed = await t.rename(a.tab, '  firm   ware ', { role });
    assert.deepEqual([renamed.tab.id, renamed.tab.label, renamed.tab.group, renamed.tab.index, renamed.tab.panes], [a.tab, 'firm ware', 'fw', 1, [a.id]]);
    assert.deepEqual(renamed.layout.lastChange, { revision: ++revision, by, kind: 'rename', panes: [], from: null, to: a.tab });
    assert.equal(renamed.layout.revision, revision);
    assert.equal((await t.rename(bench.id, 'firm ware', { role })).tab.label, 'firm ware', 'two tabs may share a name');
    revision += 1;
    // A human's tab and an agent's tab alike (U-B).
    assert.equal((await t.rename(bench.id, 'bench 2', { role: role === 'human' ? 'carol' : 'human' })).tab.label, 'bench 2');
    revision += 1;

    const ordered = await t.order(spare.id, a.tab, { role });
    assert.deepEqual(ordered.layout.tabs.map(tab => tab.id), ['main', spare.id, a.tab, bench.id]);
    assert.deepEqual(ordered.layout.lastChange, { revision: ++revision, by, kind: 'order', panes: [], from: null, to: spare.id });
    assert.equal(ordered.tab.id, spare.id);
    const last = await t.order(a.tab, null, { role });
    assert.deepEqual(last.layout.tabs.map(tab => tab.id), ['main', spare.id, bench.id, a.tab]);
    assert.equal(last.layout.revision, ++revision);
    assert.deepEqual((await t.order(a.tab, spare.id, { role })).layout.tabs.map(tab => tab.id), ['main', a.tab, spare.id, bench.id]);
    revision += 1;
    const layout = await consistent(t);
    assert.equal(layout.revision, revision);
    assert.deepEqual(layout.tabs.find(tab => tab.id === a.tab).panes, [a.id], 'panes stay where they are');
  }
});

test('R1 R4 a rename or order that changes nothing is accepted and raises nothing', async context => {
  const t = await serve(context);
  const { tab: one } = await t.create('one');
  const { tab: two } = await t.create('two');
  const before = await t.layout();
  const unchanged = [
    await t.rename(one.id, ' one '),
    await t.order(one.id, two.id, { role: 'alice' }),
    await t.order(one.id, one.id),
    await t.order(two.id, null, { role: 'alice' }),
    await t.order(two.id, two.id),
  ];
  for (const reply of unchanged) assert.deepEqual(reply.layout, before);
  assert.deepEqual(unchanged[0].tab, before.tabs[1]);
});

test('R1 main keeps its name and its place; a tab that is gone, another run and a bad request change nothing', async context => {
  const t = await serve(context);
  const { tab: one } = await t.create('one');
  const before = await t.layout();
  for (const role of ['human', 'alice']) {
    assert.equal((await t.rename('main', 'Home', { role, status: 409 })).reason, 'main_tab');
    assert.equal((await t.order('main', null, { role, status: 409 })).reason, 'main_tab');
    const first = await t.order(one.id, 'main', { role, status: 409 });
    assert.deepEqual([first.reason, first.error], ['main_tab', 'The main tab stays first']);
    assert.equal((await t.rename('t99', 'x', { role, status: 404 })).reason, 'tab_gone');
    assert.equal((await t.order('t99', null, { role, status: 404 })).reason, 'tab_gone');
    assert.equal((await t.order(one.id, 't99', { role, status: 404 })).reason, 'tab_gone');
    assert.equal((await t.rename(one.id, 'x', { role, instance: 'older', status: 409 })).reason, 'instance_changed');
    assert.equal((await t.order(one.id, null, { role, instance: 'older', status: 409 })).reason, 'instance_changed');
  }
  for (const name of ['', '  ', undefined, null, 7, 'x'.repeat(65), 'a\u0007b']) assert.equal((await t.rename(one.id, name, { status: 400 })).reason, 'invalid_name', String(name));
  assert.equal((await t.rename(one.id, 'x'.repeat(64))).tab.label.length, 64);
  const named = await t.layout();
  for (const body of [{ name: 'x', instance: undefined }, { name: 'x', at: 1 }]) {
    await t.api('/tabs/' + one.id + '/rename', { method: 'POST', status: 400, body: { instance: named.instance, ...body } });
  }
  for (const body of [{}, { before: 7 }, { before: '' }, { before: null, instance: undefined }, { before: null, revision: 1 }]) {
    await t.api('/tabs/' + one.id + '/order', { method: 'POST', status: 400, body: { instance: named.instance, ...body } });
  }
  for (const body of [null, [], 'x']) await t.api('/tabs/' + one.id + '/order', { method: 'POST', status: 400, body });
  await t.api('/tabs/' + one.id + '/rename', { status: 405 });
  await t.api('/tabs/' + one.id + '/order', { method: 'DELETE', status: 405 });
  await t.api('/tabs/' + one.id + '/colour', { method: 'POST', body: {}, status: 404 });
  const after = await t.layout();
  assert.deepEqual([after.revision, after.tabs.map(tab => [tab.id, tab.label])], [before.revision + 1, [['main', 'Main'], [one.id, 'x'.repeat(64)]]]);
});

test('R2 a group tab is found by its index wherever it stands: no second tab of one index for an agent, the user or a drafted group', async context => {
  for (const role of ['human', 'alice']) {
    const t = await serve(context, { maxAgentPanes: 32 });
    const panes = [];
    for (const name of ['a', 'b', 'c', 'd', 'e', 'f']) panes.push(await t.agent(name));
    assert.deepEqual(panes.map(pane => pane.tab), ['t1', 't1', 't1', 't1', 't1', 't2']);
    await t.order('t2', 't1', { role });
    assert.deepEqual((await t.tabs()).map(([id, label]) => [id, label]), [['main', 'Main'], ['t2', 'fw · 2'], ['t1', 'fw']]);

    assert.equal((await t.human_({ group: 'fw' })).tab, 't1', 'the user joins tab 1 of the group');
    const loose = await t.human_();
    assert.equal((await t.move(loose, { draftGroup: 'fw' })).pane.tab, 't1', 'a drafted group finds tab 1');
    t.exit(panes[0]);
    assert.equal((await t.agent('g')).tab, 't1', 'an agent takes the lowest index with room, not the first in the row');
    for (const name of ['h', 'i', 'j', 'k']) assert.equal((await t.agent(name)).tab, 't2');
    const full = await t.agent('l');
    const layout = await consistent(t);
    assert.deepEqual(layout.tabs.map(tab => [tab.id, tab.label, tab.group, tab.index]),
      [['main', 'Main', null, 1], ['t2', 'fw · 2', 'fw', 2], ['t1', 'fw', 'fw', 1], [full.tab, 'fw · 3', 'fw', 3]], role);
    const keys = layout.tabs.filter(tab => tab.group).map(tab => tab.group + ' ' + tab.index);
    assert.equal(new Set(keys).size, keys.length, 'one tab for each group and index');
  }
});

test('R3 a renamed group tab keeps its group and index; an overflow tab is named from the group; a tab that goes takes its name', async context => {
  const t = await serve(context);
  const panes = [];
  for (const name of ['a', 'b', 'c', 'd', 'e']) panes.push(await t.agent(name));
  await t.rename('t1', 'firmware', { role: 'bob' });
  assert.deepEqual((await t.layout()).tabs[1], { id: 't1', label: 'firmware', group: 'fw', index: 1, panes: panes.map(pane => pane.id) });
  t.exit(panes[0]);
  assert.equal((await t.agent('f')).tab, 't1', 'an agent of the group still joins it');
  assert.equal((await t.human_({ group: 'fw' })).tab, 't1', 'and so does the user');
  const g = await t.agent('g');
  assert.deepEqual((await t.tabs()).at(-1), ['t2', 'fw · 2', [g.id]]);
  await t.rename('t2', 'spare');
  await t.api('/panes/' + g.id, { method: 'DELETE', role: 'alice' });
  assert.deepEqual((await t.tabs()).map(([id]) => id), ['main', 't1']);
  assert.deepEqual((await t.tabs()).at(-1).slice(0, 2), ['t1', 'firmware']);
  const h = await t.agent('h');
  assert.deepEqual((await t.tabs()).at(-1), ['t3', 'fw · 2', [h.id]], 'its name went with it');
});

// ---- opening in a tab ----

test('a window opens in the tab it shows, or not at all; agents cannot choose', async context => {
  const t = await serve(context);
  const agent = await t.agent('a');
  const { instance, revision } = await t.layout();
  const open = (placement, status, role) => t.api('/panes', { method: 'POST', role, status, body: { kind: 'shell', group: 'fw', ...(role ? { name: 'z' } : {}), placement } });
  const made = await open({ instance, tab: 'main' }, 201);
  assert.deepEqual([made.pane.tab, made.layout.revision, made.layout.tabs[0].panes], ['main', revision + 1, [made.pane.id]], 'the tab wins over the group');
  const { started } = t.log;
  assert.equal((await open({ instance, tab: 't99' }, 404)).reason, 'tab_gone');
  assert.equal((await open({ instance: 'older', tab: 'main' }, 409)).reason, 'instance_changed');
  for (const bad of [null, 'main', {}, { instance }, { tab: 'main' }, { instance, tab: 'main', draftGroup: 'x' }, { instance, tab: 'main', revision }]) await open(bad, 400);
  await open({ instance, tab: 'main' }, 400, 'alice');
  assert.equal(t.log.started, started, 'nothing was started');
  assert.deepEqual((await t.layout()).revision, revision + 1);
  const again = await t.api('/panes', { method: 'POST', role: 'alice', body: { kind: 'shell', name: 'z', group: 'fw' }, status: 201 });
  assert.equal(again.pane.tab, agent.tab, 'the refused open left no key behind');
});

test('a close can be bound to the run and tab the user saw', async context => {
  const t = await serve(context);
  const pane = await t.agent('a');
  const { instance } = await t.layout();
  const close = (query, status) => t.api('/panes/' + pane.id + '?' + new URLSearchParams(query), { method: 'DELETE', status });
  await t.move(pane, { tab: 'main' });
  assert.equal((await close({ instance, run: pane.run, tab: pane.tab }, 409)).reason, 'stale_layout');
  assert.equal((await close({ instance, run: 'older-1' }, 409)).reason, 'run_changed');
  assert.equal((await close({ instance: 'older', run: pane.run }, 409)).reason, 'instance_changed');
  assert.equal(t.log.closed, 0);
  await close({ instance, run: pane.run, tab: 'main' }, 200);
  assert.equal(t.log.closed, 1);
});

// ---- AC5: placement is not ownership ----

test('AC5 an agent moves any pane; what it may close, take or type in stays the same', async context => {
  for (const when of ['before', 'after']) {
    const t = await serve(context);
    const { tab } = await t.create('bench');
    const human = await t.human_({ group: 'fw' });
    t.workspace.take(human.id, 'human');
    const others = await t.agent('b', 'fw', 'bob');
    t.workspace.take(others.id, 'bob');
    const free = await t.agent('free', 'fw', 'bob');
    const can = (await t.api('/panes', { method: 'POST', role: 'bob', body: { kind: 'can', target: 'sim', name: 'can', group: 'fw' }, status: 201 })).pane;
    t.workspace.watch([others.id], 'carol');
    const records = async () => (await t.api('/panes')).panes.map(({ tab: _, ...rest }) => rest);
    const before = await records();
    if (when === 'after') {
      for (const pane of [human, others, can, free]) assert.equal((await t.move(pane, { tab: tab.id }, { role: 'alice' })).pane.tab, tab.id);
      assert.deepEqual(await records(), before, 'lease, revisions, group and watches are untouched');
    }
    for (const pane of [human, others, can]) await t.api('/panes/' + pane.id, { method: 'DELETE', role: 'alice', status: 403 });
    for (const pane of [human, others]) {
      await t.api('/panes/' + pane.id + '/control', { method: 'POST', role: 'alice', body: { action: 'take' }, status: 409 });
      const { generation } = t.workspace.view(t.workspace.get(pane.id));
      await t.api('/panes/' + pane.id + '/input', { method: 'POST', role: 'alice', body: { data: 'x', generation }, status: 409 });
    }
    assert.deepEqual(t.log.written, []);
    await t.api('/panes/' + free.id + '/control', { method: 'POST', role: 'alice', body: { action: 'take' } });
    const preview = await t.api('/tidy', { method: 'POST', role: 'bob', body: { group: 'fw' } });
    assert.deepEqual(preview.kept.map(entry => entry.id), [others.id, free.id, can.id], 'tidy goes by group, not by tab');
  }
});

// ---- AC6: access ----

test('AC6 the new routes keep the guards of the others', async context => {
  const t = await serve(context);
  const pane = await t.human_();
  const routes = [['POST', '/tabs'], ['DELETE', '/tabs/t1'], ['POST', '/panes/' + pane.id + '/move'], ['POST', '/tabs/t1/rename'], ['POST', '/tabs/t1/order']];
  for (const [method, path] of routes) {
    const body = method === 'POST' ? '{}' : undefined;
    const headers = { Host: '127.0.0.1:' + t.port, 'Content-Type': 'application/json' };
    assert.equal((await rawRequest(t.port, { method, path: '/api' + path, headers, body })).status, 401, path);
    assert.equal((await rawRequest(t.port, { method, path: '/api' + path, headers: { ...headers, Authorization: 'Bearer ' + t.human, Origin: 'http://evil.invalid' }, body })).status, 403, path);
    const nameless = await t.api(path, { method, role: 'nameless', body: body && {}, status: 400 });
    assert.equal(nameless.reason, 'agent_name_required', path);
    await t.api(path, { method, body: body && {}, status: 400 });
    assert.equal((await socketRequest(t.socket, '/api' + path, { method, headers: { 'X-Loom-Agent': 'agent', 'Content-Type': 'application/json' }, body })).status, 400, 'a reserved name');
  }
  await t.api('/tabs', { status: 405 });
  await t.api('/tabs/main', { method: 'POST', body: {}, status: 405 });
  await t.api('/panes/' + pane.id + '/move', { status: 405 });
});
