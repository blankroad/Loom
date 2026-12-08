import assert from 'node:assert/strict';
import { test } from 'node:test';

import { OutputBuffer, utf8Decoder } from '../src/output.mjs';

test('cursor 0 reads everything while nothing was trimmed', () => {
  const out = new OutputBuffer(4096);
  out.append('hello ');
  out.append('\x1b[31mred\x1b[0m');
  assert.deepEqual(out.read(0), { cursor: 18, reset: false, data: 'hello \x1b[31mred\x1b[0m' });
  assert.deepEqual(out.read(18), { cursor: 18, reset: false, data: '' });
  assert.deepEqual(out.read(6), { cursor: 18, reset: false, data: '\x1b[31mred\x1b[0m' });
});

test('stale and future cursors reset to the retained start', () => {
  const out = new OutputBuffer(1024);
  for (let i = 0; i < 300; i++) out.append('line ' + String(i).padStart(4, '0') + '\n');
  assert.ok(out.start > 0);
  const stale = out.read(5);
  assert.equal(stale.reset, true);
  assert.equal(stale.cursor, out.end);
  assert.ok(stale.data.startsWith('line '), 'trimmed after a newline: ' + JSON.stringify(stale.data.slice(0, 12)));
  const future = out.read(out.end + 50);
  assert.equal(future.reset, true);
  assert.equal(future.data, stale.data);
  assert.equal(out.read(0).reset, true, 'cursor 0 after trimming reports the gap');
  assert.equal(out.read(Number.NaN).reset, true);
});

test('retention never splits a surrogate pair', () => {
  const out = new OutputBuffer(1024);
  out.append('😀'.repeat(700)); // no newline to cut at
  const { data } = out.read(0);
  assert.ok(data.length <= 1024);
  const first = data.charCodeAt(0);
  assert.ok(!(first >= 0xdc00 && first <= 0xdfff), 'starts on a whole character');
});

test('a read limit never ends inside a surrogate pair', () => {
  const out = new OutputBuffer(4096);
  out.append('a😀b');
  const part = out.read(0, 2);
  assert.equal(part.data, 'a');
  assert.equal(part.cursor, 1);
  assert.equal(out.read(part.cursor).data, '😀b');
});

test('the streaming decoder keeps multibyte characters split across reads', () => {
  const decoder = utf8Decoder();
  const bytes = Buffer.from('온도 25°C\n', 'utf8');
  let text = '';
  for (const byte of bytes) text += decoder.write(Buffer.from([byte]));
  assert.equal(text, '온도 25°C\n');
});

test('raw 8-bit CSI fixture decodes to a replacement character', () => {
  // crates/loom-console/tests/golden/sanitize/web_raw_8bit_csi.{in,out}
  const decoder = utf8Decoder();
  assert.equal(decoder.write(Buffer.from([0x61, 0x9b, 0x33, 0x31, 0x6d, 0x62])), 'a�31mb');
});

test('waiters wake on new output and time out otherwise', async () => {
  const out = new OutputBuffer(4096);
  const started = Date.now();
  await out.wait(0, 40);
  assert.ok(Date.now() - started >= 30);
  const woke = out.wait(0, 5000);
  setTimeout(() => out.append('x'), 10);
  await woke;
  assert.equal(out.read(0).data, 'x');
  await out.wait(0, 5000); // already behind the end: immediate
});
