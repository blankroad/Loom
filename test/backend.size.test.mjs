// Size requests on the server (SIZE-M S2, S3): an agent asks every window to give a pane a share of
// its tab's width or height (POST /api/panes/ID/size), or to even out a tab's splits (POST
// /api/tabs/ID/even). The server only records the latest request; each window applies it to its own
// split tree. The real HTTP app runs in this process with fake transports and a controlled clock;
// agents speak through the socket.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';

import { createApp } from '../src/app.mjs';
import { SIZE_INTERVAL_MS, Workspace } from '../src/workspace.mjs';
import { scratchDir, socketRequest, windows } from './backend-support.mjs';

async function serve(context) {
  const session = events => ({ events, write() {}, resize() {}, close() {}, backlog: () => 0 });
  const transports = { shellSpec: () => ({}), pty: (spec, events) => session(events) };
  const clock = { now: 1_000_000 };
  const workspace = new Workspace({ transports, now: () => clock.now });
  const human = randomBytes(32).toString('hex');
  const { server, agentServer } = createApp({ workspace, tokens: { human }, port: 0 });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const socket = windows ? '\\\\.\\pipe\\loom-size-' + randomBytes(16).toString('hex') : join(scratchDir(context, 'loom-size-'), 's.sock');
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
    clock, workspace, api,
    listed: () => api('/panes'),
    layout: async () => (await api('/panes')).layout,
    open: async (name, group = 'fw', role = 'alice') => (await api('/panes', { method: 'POST', role, body: { kind: 'shell', name, group }, status: 201 })).pane,
    size: (pane, body, { role = 'alice', status = 200 } = {}) => api('/panes/' + pane.id + '/size', { method: 'POST', role, status, body: { run: pane.run, ...body } }),
    even: async (tab, { role = 'alice', status = 200, instance } = {}) => api('/tabs/' + tab + '/even',
      { method: 'POST', role, status, body: { instance: instance ?? (await t.layout()).instance } }),
    later: () => { t.clock.now += SIZE_INTERVAL_MS; },
  };
  return t;
}

test('S2 S3 a pane request and a tab request are recorded with one rising seq; nothing else changes', async context => {
  const t = await serve(context);
  const one = await t.open('build');
  const two = await t.open('test', 'fw', 'bob');
  const before = await t.listed();
  assert.ok(before.panes.every(pane => !('size' in pane)), 'no size key before a request');
  assert.ok(before.layout.tabs.every(tab => !('even' in tab)), 'no even key before a request');

  const sized = await t.size(one, { width: 70 });
  assert.deepEqual(sized.pane.size, { seq: 1, by: 'alice', at: t.clock.now, width: 70 });
  const evened = await t.even(one.tab, { role: 'bob' });
  assert.deepEqual(evened.tab.even, { seq: 2, by: 'bob', at: t.clock.now });
  assert.deepEqual(evened.layout.tabs.find(tab => tab.id === one.tab).even, { seq: 2, by: 'bob', at: t.clock.now });
  t.later();
  assert.deepEqual((await t.size(two, { width: 40, height: 30 })).pane.size, { seq: 3, by: 'alice', at: t.clock.now, width: 40, height: 30 }, 'both in one request');
  t.later();
  assert.deepEqual((await t.size(one, { height: 25 })).pane.size, { seq: 4, by: 'alice', at: t.clock.now, height: 25 }, 'the latest request replaces the earlier one');

  const after = await t.listed();
  assert.equal(after.layout.revision, before.layout.revision, 'a size request is no change of the tabs');
  assert.deepEqual(after.layout.lastChange, before.layout.lastChange);
  const strip = ({ size, ...pane }) => pane;
  assert.deepEqual(after.panes.map(strip), before.panes.map(strip), 'input, watches and names stay');
  assert.deepEqual(after.panes.map(pane => pane.size?.seq), [4, 3]);
  const tabs = after.layout.tabs.map(({ even, ...tab }) => tab);
  assert.deepEqual(tabs, before.layout.tabs, 'the tabs stay; only the tab asked has even');
  assert.deepEqual(after.layout.tabs.filter(tab => 'even' in tab).map(tab => tab.id), [one.tab]);
});

test('S2 the user is refused (403); each agent may ask once a second for panes and tabs together (429)', async context => {
  const t = await serve(context);
  const pane = await t.open('build');
  await t.size(pane, { width: 50 }, { role: 'human', status: 403 });
  await t.even(pane.tab, { role: 'human', status: 403 });
  await t.size(pane, { width: 50 }, { role: 'nameless', status: 400 });

  await t.size(pane, { width: 50 });
  t.clock.now += SIZE_INTERVAL_MS - 1;
  assert.equal((await t.size(pane, { width: 60 }, { status: 429 })).reason, 'rate_limited');
  assert.equal((await t.even(pane.tab, { status: 429 })).reason, 'rate_limited', 'a tab request counts with the pane requests');
  await t.even(pane.tab, { role: 'bob' });
  t.clock.now += 1;
  assert.equal((await t.even(pane.tab)).tab.even.seq, 3);
  assert.equal(t.workspace.get(pane.id).size.width, 50, 'a refused request records nothing');
});

test('S2 a malformed request is 400, a pane or tab that is gone 404, another run or instance 409', async context => {
  const t = await serve(context);
  const pane = await t.open('build');
  for (const body of [{ width: 9 }, { width: 91 }, { height: 9 }, { height: 91 }, { width: 50.5 }, { width: '50' }, { width: '50%' }, {},
    { width: null }, { width: 50, zoom: true }, { width: 50, height: 0 }]) {
    await t.size(pane, body, { status: 400 });
  }
  await t.api('/panes/' + pane.id + '/size', { method: 'POST', role: 'alice', body: { width: 50 }, status: 400 });
  for (const width of [10, 90]) { assert.equal((await t.size(pane, { width })).pane.size.width, width); t.later(); }
  await t.size(pane, { width: 50, run: 'ffffffffffffffff-1' }, { status: 409 });
  await t.api('/panes/999/size', { method: 'POST', role: 'alice', body: { run: 'x', width: 50 }, status: 404 });
  assert.equal((await t.even('t99', { status: 404 })).reason, 'tab_gone');
  assert.equal((await t.even(pane.tab, { instance: 'feedface' + 'feedface', status: 409 })).reason, 'instance_changed');
  await t.api('/tabs/' + pane.tab + '/even', { method: 'POST', role: 'alice', body: {}, status: 400 });
  await t.api('/tabs/' + pane.tab + '/even', { method: 'POST', role: 'alice', body: { instance: (await t.layout()).instance, all: true }, status: 400 });
  await t.api('/tabs/' + pane.tab + '/even', { role: 'alice', status: 405 });
  await t.api('/panes/' + pane.id + '/size', { role: 'alice', status: 405 });
  assert.equal(t.workspace.get(pane.id).size.width, 90, 'only the requests that passed were recorded');
});

test('S3 a tab that goes takes its record; a pane that moves keeps its own', async context => {
  const t = await serve(context);
  const pane = await t.open('build');
  const group = pane.tab;
  await t.even(group);
  t.later();
  await t.size(pane, { width: 60 });
  const { instance } = await t.layout();
  const moved = await t.api('/panes/' + pane.id + '/move', { method: 'POST', body: { instance, run: pane.run, newTab: {} } });
  assert.equal(moved.layout.tabs.some(tab => tab.id === group), false, 'its tab went with its last pane');
  assert.deepEqual(moved.pane.size, { seq: 2, by: 'alice', at: t.clock.now, width: 60 });
  t.later();
  await t.even(group, { status: 404 });
  const made = await t.api('/tabs', { method: 'POST', body: { instance, name: 'spare' }, status: 201 });
  assert.equal('even' in made.tab, false);
});
