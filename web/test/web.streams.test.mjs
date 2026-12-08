import assert from 'node:assert/strict';
import { test } from 'node:test';

import { InputQueue, OutputPoller } from '../lib/streams.js';

function fakeTimers() {
  let now = 0;
  let seq = 0;
  const jobs = new Map();
  return {
    setTimeout(cb, ms) { const id = ++seq; jobs.set(id, { at: now + ms, cb }); return id; },
    clearTimeout(id) { jobs.delete(id); },
    async advance(ms) {
      const until = now + ms;
      for (;;) {
        const due = [...jobs.entries()].filter(([, j]) => j.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        jobs.delete(due[0]);
        now = due[1].at;
        due[1].cb();
        for (let i = 0; i < 10; i++) await Promise.resolve();
      }
      now = until;
    },
    get pending() { return jobs.size; },
  };
}

const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

test('input is coalesced, ordered, and tagged with its generation', async () => {
  const timers = fakeTimers();
  const sent = [];
  const q = new InputQueue({ send: async (data, gen) => { sent.push([data, gen]); }, timers });
  q.push('l', 4);
  q.push('s', 4);
  await timers.advance(10);
  q.push('\r', 4);
  await timers.advance(10);
  assert.deepEqual(sent, [['ls', 4], ['\r', 4]]);
  q.push('x\x03', 4);
  await settle();
  assert.deepEqual(sent.at(-1), ['x\x03', 4], 'Ctrl-C flushes immediately');
});

test('a generation change discards unsent input; nothing is merged across leases', async () => {
  const timers = fakeTimers();
  const sent = [];
  const drops = [];
  const q = new InputQueue({ send: async (data, gen) => { sent.push([data, gen]); }, onDrop: d => drops.push(d), timers });
  q.push('rm -rf', 1);
  q.expire(2);
  await timers.advance(10);
  assert.deepEqual(sent, []);
  assert.equal(drops[0].chars, 6);
  assert.ok(drops[0].error.stale);
  q.push('a', 2);
  q.push('b', 3);
  await timers.advance(10);
  assert.deepEqual(sent, [['b', 3]], 'older-generation keys never ride with newer ones');
});

test('a failed send is dropped with everything behind it, never retried', async () => {
  const timers = fakeTimers();
  const calls = [];
  const drops = [];
  let release;
  const q = new InputQueue({
    send: (data, gen) => {
      calls.push([data, gen]);
      return new Promise((_, reject) => { release = () => reject(Object.assign(new Error('stale'), { status: 409 })); });
    },
    onDrop: d => drops.push(d),
    timers,
  });
  q.push('echo hi', 1);
  await timers.advance(10);
  q.push('\r', 1);
  await timers.advance(10);
  assert.equal(calls.length, 1, 'one request in flight');
  release();
  await settle();
  await timers.advance(100);
  assert.equal(calls.length, 1, 'no retry and the queued Enter is not sent');
  assert.equal(drops[0].chars, 8);
  assert.equal(drops[0].error.status, 409);
});

test('poller follows the cursor, reports reset and first, backs off when idle', async () => {
  const timers = fakeTimers();
  const replies = [
    { cursor: 5, reset: true, data: 'hello' },
    { cursor: 5, reset: false, data: '' },
    { cursor: 9, reset: false, data: 'abcd' },
    { cursor: 2, reset: true, data: 'xy' },
  ];
  const cursors = [];
  const seen = [];
  const p = new OutputPoller({
    read: async cursor => { cursors.push(cursor); return replies.shift() ?? { cursor, reset: false, data: '' }; },
    onData: (data, info) => seen.push([data, info.reset, info.first]),
    timers,
  });
  p.start();
  await timers.advance(2000);
  p.stop();
  assert.deepEqual(cursors.slice(0, 5), [0, 5, 5, 9, 2]);
  assert.deepEqual(seen, [['hello', true, true], ['abcd', false, false], ['xy', true, false]]);
  assert.ok(cursors.length < 20, 'idle reads back off');
  assert.equal(timers.pending, 0, 'stop clears the timer');
});

test('poller retries reads after errors and stops when told to', async () => {
  const timers = fakeTimers();
  let n = 0;
  const p = new OutputPoller({
    read: async () => { n++; throw Object.assign(new Error('gone'), { status: n >= 3 ? 404 : 500 }); },
    onData: () => {},
    onError: error => error.status !== 404,
    timers,
  });
  p.start();
  await timers.advance(20_000);
  assert.equal(n, 3);
  assert.ok(p.stopped);
});

test('finish drains remaining output then stops', async () => {
  const timers = fakeTimers();
  const replies = [{ cursor: 3, reset: false, data: 'bye' }, { cursor: 3, reset: false, data: '' }];
  let reads = 0;
  const p = new OutputPoller({ read: async () => { reads++; return replies.shift(); }, onData: () => {}, timers });
  p.finish();
  p.start();
  await timers.advance(5000);
  assert.equal(reads, 2);
  assert.ok(p.stopped);
});
