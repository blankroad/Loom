// Port of loom-eth-pcapng/tests/io.rs plus tests for the incremental capture stream reader.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { CaptureStreamReader } from '../src/eth/capture-stream.mjs';
import {
  decodeRecord, Direction, encodeRecord, ErrorKind, exportSession, Interface, LoomMeta, MAX_BLOCK_BYTES,
  MAX_COMMENT_BYTES, MAX_INTERFACES, Origin, Packet, PcapNgError, PcapNgReader, PcapNgWriter, TimestampResolution,
} from '../src/eth/pcapng.mjs';

const U64_MAX = 0xffff_ffff_ffff_ffffn;
const FIXTURE = new URL('./fixtures/eth/r1-sol.pcapng', import.meta.url);

const iface = res => ({ linktype: 1, snaplen: 65535, name: 'eth-test', tsresol: res });
const packet = (n, ts) => ({ ...Packet.default(), tsNs: BigInt(ts), caplen: n, origlen: n, data: new Uint8Array(n).fill(0xab) });

function file(p, res) {
  const w = new PcapNgWriter();
  w.writeInterface(iface(res));
  w.writePacket(p);
  return w.intoInner();
}

const le32 = (b, off) => new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(off, true);

/** All blocks, or the error that stopped the reader. */
function readAll(bytes) {
  const r = new PcapNgReader(bytes);
  const blocks = [];
  try {
    for (let b = r.nextBlock(); b !== null; b = r.nextBlock()) blocks.push(b);
    return { r, blocks, error: null };
  } catch (error) {
    assert.ok(error instanceof PcapNgError, String(error?.stack ?? error));
    return { r, blocks, error };
  }
}

test('nanosecond/microsecond, multi-interface, comments, truncation roundtrip', () => {
  for (const res of [TimestampResolution.MICRO, TimestampResolution.NANO]) {
    for (const n of [0, 1, 3, 4, 64, 1500, 65_535]) {
      const p = packet(n, 1_700_000_000_123_456_000n);
      p.interfaceId = 1;
      p.origlen += 12;
      p.comments = ['user note 한글', 'loom1 this is a user comment'];
      p.meta = { seq: 42n, dir: Direction.Tx, req: 't-000418', org: Origin.Agent };
      const w = new PcapNgWriter();
      w.writeInterface(iface(TimestampResolution.NANO));
      w.writeInterface(iface(res));
      w.writePacket(p);
      const bytes = w.intoInner();
      const r = new PcapNgReader(bytes);
      assert.deepEqual(r.nextPacket(), p);
      assert.equal(r.interfaces().length, 2);
      assert.equal(r.nextPacket(), null);
      assert.equal(r.lastGoodOffset(), bytes.length);
    }
  }
});

test('nano wire ticks are not self-confirming roundtrip', () => {
  const bytes = file(packet(1, 1_700_000_000_123_456_789n), TimestampResolution.NANO);
  let off = 0;
  let sawIdb = false, sawEpb = false;
  while (off < bytes.length) {
    const n = le32(bytes, off + 4);
    const kind = le32(bytes, off);
    if (kind === 1) {
      const body = Array.from(bytes.subarray(off + 16, off + n - 4));
      assert.ok(body.some((_, i) => [9, 0, 1, 0, 9].every((x, j) => body[i + j] === x)));
      sawIdb = true;
    }
    if (kind === 6) {
      const hi = BigInt(le32(bytes, off + 12)), lo = BigInt(le32(bytes, off + 16));
      assert.equal((hi << 32n) | lo, 1_700_000_000_123_456_789n);
      sawEpb = true;
    }
    off += n;
  }
  assert.ok(sawIdb && sawEpb);
});

test('metadata validation and user comment preservation', () => {
  for (const dir of [Direction.Rx, Direction.Tx]) {
    for (const org of [Origin.Agent, Origin.User, Origin.Script]) {
      const m = { seq: U64_MAX, dir, req: null, org };
      assert.deepEqual(LoomMeta.fromComment(LoomMeta.toComment(m)), m);
    }
  }
  for (const s of [
    'loom1 seq=1 dir=bad org=agent',
    'loom1 seq=1 seq=2 dir=rx org=user',
    'loom2 seq=1 dir=rx org=agent',
    'loom1 seq=1 dir=rx org=agent req=',
    'loom1 seq=1 dir=rx org=agent req=a\tb',
    // JS-specific edges of Rust parsing: overflow, sign, Unicode whitespace, empty part.
    'loom1 seq=18446744073709551616 dir=rx org=agent',
    'loom1 seq=-1 dir=rx org=agent',
    'loom1 seq=1 dir=rx org=agent req=a\u0085b',
    'loom1 seq=1  dir=rx org=agent',
    'loom1 ',
  ]) {
    assert.equal(LoomMeta.fromComment(s), null, s);
  }
  // Rust u64::from_str accepts a leading '+'; '=' may appear inside a value.
  assert.deepEqual(LoomMeta.fromComment('loom1 org=user seq=+7 dir=rx req=a=b'), { seq: 7n, dir: 'rx', req: 'a=b', org: 'user' });
  // U+FEFF is not White_Space in Rust (it is in JS \s).
  assert.equal(LoomMeta.fromComment('loom1 seq=1 dir=rx org=agent req=a\ufeffb').req, 'a\ufeffb');
  assert.throws(() => LoomMeta.toComment({ seq: 0n, dir: Direction.Tx, req: 'has space', org: Origin.Agent }), PcapNgError);
  const p = packet(1, 0);
  p.comments = ['loom1 seq=garbage'];
  assert.deepEqual(new PcapNgReader(file(p, TimestampResolution.NANO)).nextPacket(), p);
});

test('nanosecond codec export copies verbatim and serializes header', () => {
  const header = { interfaces: [iface(TimestampResolution.MICRO), iface(TimestampResolution.NANO)] };
  const json = JSON.stringify(header);
  assert.ok(json.includes('eth-test'));
  assert.ok(json.includes('{"Decimal":6}'));
  const p = packet(3, 1_700_000_000_123_456_789n);
  p.interfaceId = 1;
  const records = [encodeRecord(packet(64, 1)), encodeRecord(p)];
  assert.deepEqual(decodeRecord(records[1]), p);
  const bytes = exportSession(header, records);
  const suffix = Buffer.concat(records);
  assert.deepEqual(Buffer.from(bytes.subarray(bytes.length - suffix.length)), suffix);
  const r = new PcapNgReader(bytes);
  assert.deepEqual(r.nextPacket(), packet(64, 1));
  assert.deepEqual(r.nextPacket(), p);
  assert.equal(r.nextPacket(), null);
  assert.ok(r.interfaces().every(i => i.tsresol.equals(TimestampResolution.NANO)));
  // Sink form: same bytes, chunk by chunk.
  const chunks = [];
  assert.equal(exportSession(header, records, c => chunks.push(Uint8Array.from(c))), undefined);
  assert.deepEqual(Buffer.concat(chunks), Buffer.from(bytes));
});

function bytesOf(...parts) {
  const all = parts.map(p => (p instanceof Uint8Array ? p : Uint8Array.from(p)));
  const out = new Uint8Array(all.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of all) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}
const put16 = (n, be) => { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, n, !be); return b; };
const put32 = (n, be) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, !be); return b; };
const block = (kind, body, be) => bytesOf(put32(kind, be), put32(body.length + 12, be), body, put32(body.length + 12, be));

function manualNg(be, res, ticks) {
  ticks = BigInt.asUintN(64, BigInt(ticks));
  const sh = bytesOf(put32(0x1a2b3c4d, be), put16(1, be), put16(0, be), new Uint8Array(8).fill(255));
  const id = bytesOf(put16(1, be), put16(0, be), put32(65535, be), put16(9, be), put16(1, be), [res, 0, 0, 0], [0, 0, 0, 0]);
  const ep = bytesOf(
    ...[0, Number(ticks >> 32n), Number(ticks & 0xffff_ffffn), 3, 7].map(n => put32(n, be)),
    [1, 2, 3, 0], put16(1, be), put16(4, be), Buffer.from('note'), [0, 0, 0, 0],
  );
  return bytesOf(block(0x0a0d0d0a, sh, be), block(1, id, be), block(0xdeadbeef, [1, 2, 3, 4], be), block(6, ep, be));
}

test('handwritten big endian, binary resolution, unknown block', () => {
  const p = new PcapNgReader(manualNg(true, 0x80 | 10, 1536)).nextPacket();
  assert.equal(p.tsNs, 1_500_000_000n);
  assert.deepEqual(p.data, Uint8Array.of(1, 2, 3));
  assert.equal(p.origlen, 7);
  assert.deepEqual(p.comments, ['note']);
  const { blocks } = readAll(manualNg(false, 9, 1));
  assert.deepEqual(blocks.map(b => b.type), ['section', 'interface', 'unknown', 'packet']);
  assert.equal(blocks[2].blockType, 0xdeadbeef);
});

test('decimal/binary extremes and precision rejection', () => {
  for (const [res, ticks, want] of [
    [0, 2n, 2_000_000_000n],
    [6, 123n, 123_000n],
    [9, 123n, 123n],
    [10, 123n, 12n],
    [127, U64_MAX, 0n],
    [0x80 | 127, U64_MAX, 0n],
  ]) {
    assert.equal(new PcapNgReader(manualNg(false, res, ticks)).nextPacket().tsNs, want);
  }
  assert.equal(new PcapNgReader(manualNg(false, 6, U64_MAX)).nextPacket().tsNs, U64_MAX * 1000n);
  const w = new PcapNgWriter();
  w.writeInterface(iface(TimestampResolution.MICRO));
  assert.throws(() => w.writePacket(packet(1, 1)), { kind: ErrorKind.Invalid, why: 'timestamp loses precision' });
  assert.throws(() => encodeRecord(packet(1, U64_MAX + 1n)), { why: 'timestamp exceeds u64 ticks' });
  assert.throws(() => TimestampResolution.decimal(39).ticks(0n), { why: 'timestamp resolution too fine for writing' });
  assert.throws(() => TimestampResolution.decimal(128).byte(), { why: 'timestamp resolution exponent' });
  assert.equal(TimestampResolution.binary(10).ticks(1_500_000_000n), 1536n);
});

test('mixed endian sections reset interface ids', () => {
  const r = new PcapNgReader(bytesOf(manualNg(true, 9, 11), manualNg(false, 6, 22)));
  const p0 = r.nextPacket();
  const p1 = r.nextPacket();
  assert.deepEqual([p0.sectionIndex, p0.tsNs], [0n, 11n]);
  assert.deepEqual([p1.sectionIndex, p1.tsNs], [1n, 22_000n]);
  assert.equal(r.interfaces().length, 1);
  assert.equal(r.sectionIndex(), 1n);
});

test('ISB drop stat and new section writer', () => {
  const w = new PcapNgWriter();
  w.writeInterface(iface(TimestampResolution.NANO));
  const stats = { interfaceId: 0, tsNs: 123n, ifDrop: 45n };
  w.writeStatistics(stats);
  w.startSection();
  assert.throws(() => w.writePacket(packet(1, 0)), { why: 'EPB interface id' });
  const { blocks, error } = readAll(w.intoInner());
  assert.equal(error, null);
  assert.deepEqual(blocks.filter(b => b.type === 'statistics').map(b => b.statistics), [stats]);
});

test('classic pcap: all magic variants', () => {
  for (const be of [false, true]) {
    for (const nano of [false, true]) {
      const v = bytesOf(put32(nano ? 0xa1b23c4d : 0xa1b2c3d4, be), put16(2, be), put16(4, be),
        ...[0, 0, 64, 1, 123, 456, 3, 7].map(n => put32(n, be)), [1, 2, 3]);
      const r = new PcapNgReader(v);
      const p = r.nextPacket();
      assert.equal(p.tsNs, 123_000_000_000n + (nano ? 456n : 456_000n));
      assert.deepEqual(p.data, Uint8Array.of(1, 2, 3));
      assert.equal(r.nextPacket(), null);
      assert.deepEqual(r.interfaces(), [{ linktype: 1, snaplen: 64, name: '', tsresol: nano ? TimestampResolution.NANO : TimestampResolution.MICRO }]);
    }
  }
});

test('r1 sample is read without reinterpreting its timestamp units', () => {
  const r = new PcapNgReader(readFileSync(FIXTURE));
  let count = 0;
  for (let p = r.nextPacket(); p !== null; p = r.nextPacket()) {
    if (count === 0) assert.equal(p.tsNs, 1_700_000_000_000_000_000_000n);
    count += 1;
  }
  assert.equal(count, 9);
});

test('truncated files report recoverable prefix and fuse', () => {
  const bytes = file(packet(64, 123), TimestampResolution.NANO);
  for (let cut = 0; cut < bytes.length; cut++) {
    const { r, error } = readAll(bytes.subarray(0, cut));
    if (error) {
      assert.equal(error.lastGoodOffset, r.lastGoodOffset());
      assert.ok(error.lastGoodOffset <= cut);
      assert.equal(error.kind, ErrorKind.Truncated);
      assert.match(error.message, /^Truncated at \d+, valid prefix \d+$/);
      assert.equal(r.nextBlock(), null, 'fused');
    } else {
      // EOF exactly on a complete block boundary is a valid shorter file.
      assert.equal(r.lastGoodOffset(), cut);
    }
  }
});

test('allocation ceiling and IDB cap are enforced', () => {
  const head = manualNg(false, 9, 1).subarray(0, 28);
  const r = new PcapNgReader(bytesOf(head, put32(6, false), put32(0xffff_ffff, false)));
  assert.equal(r.nextBlock().type, 'section');
  assert.throws(() => r.nextBlock(), e => e.kind === ErrorKind.Limit && e.offset === 36 && e.lastGoodOffset === 28
    && e.message === 'Limit("block bytes") at 36, valid prefix 28');
  const w = new PcapNgWriter();
  for (let i = 0; i < MAX_INTERFACES; i++) w.writeInterface(iface(TimestampResolution.NANO));
  assert.throws(() => w.writeInterface(iface(TimestampResolution.NANO)), { kind: ErrorKind.Limit });
  let all = w.intoInner();
  const len = le32(all, 32);
  all = bytesOf(all, all.subarray(28, 28 + len));
  const { blocks, error } = readAll(all);
  assert.equal(error?.kind, ErrorKind.Limit);
  assert.equal(blocks.filter(b => b.type === 'interface').length, MAX_INTERFACES);
  assert.throws(() => PcapNgReader.withBlockLimit(new Uint8Array(0), 27), { kind: ErrorKind.Limit });
  assert.throws(() => PcapNgReader.withBlockLimit(new Uint8Array(0), MAX_BLOCK_BYTES + 1), { kind: ErrorKind.Limit });
});

test('bad lengths, interfaces, comments and metadata are rejected', () => {
  let p = packet(2, 0);
  p.caplen = 3;
  assert.throws(() => encodeRecord(p), PcapNgError);
  p = packet(2, 0);
  p.origlen = 1;
  assert.throws(() => encodeRecord(p), PcapNgError);
  p = packet(2, 0);
  p.comments = ['x'.repeat(MAX_COMMENT_BYTES + 1)];
  assert.throws(() => encodeRecord(p), { kind: ErrorKind.Limit });
  p = packet(2, 0);
  p.comments = ['loom1 seq=1 dir=rx org=user'];
  assert.throws(() => encodeRecord(p), { why: 'reserved loom1 comment; use meta' });
  p = packet(2, 0);
  p.comments = ['\ud800'];
  assert.throws(() => encodeRecord(p), { why: 'invalid UTF-8' });
  assert.throws(() => Interface.validate({ ...iface(TimestampResolution.NANO), name: 'n'.repeat(256) }), { kind: ErrorKind.Limit });
  assert.throws(() => Interface.validate({ ...iface(TimestampResolution.NANO), linktype: 0x10000 }), PcapNgError);
  const bytes = file(packet(2, 0), TimestampResolution.NANO);
  bytes[bytes.length - 1] ^= 1;
  assert.throws(() => new PcapNgReader(bytes).nextPacket(), PcapNgError);
  const header = { interfaces: [iface(TimestampResolution.NANO)] };
  p = packet(1, 0);
  p.interfaceId = 2;
  const record = encodeRecord(p); // id is session-local
  assert.throws(() => exportSession(header, [record]), { why: 'record interface id' });
});

/** xorshift64 over two uint32 halves (same sequence as the Rust test's u64 seed). */
class Xorshift {
  constructor(hi, lo) { this.hi = hi >>> 0; this.lo = lo >>> 0; }
  step() {
    let { hi, lo } = this;
    // x ^= x << 13
    hi = (hi ^ ((hi << 13) | (lo >>> 19))) >>> 0; lo = (lo ^ (lo << 13)) >>> 0;
    // x ^= x >> 7
    lo = (lo ^ ((lo >>> 7) | (hi << 25))) >>> 0; hi = (hi ^ (hi >>> 7)) >>> 0;
    // x ^= x << 17
    hi = (hi ^ ((hi << 17) | (lo >>> 15))) >>> 0; lo = (lo ^ (lo << 17)) >>> 0;
    this.hi = hi; this.lo = lo;
  }
  mod(m) { return ((this.hi % m) * (2 ** 32 % m) + (this.lo % m)) % m; }
  get u64() { return (BigInt(this.hi) << 32n) | BigInt(this.lo); }
}

test('xorshift helper matches the Rust u64 sequence', () => {
  const x = new Xorshift(0xc0ffee12, 0x34567890);
  let s = 0xc0ffee1234567890n;
  for (let i = 0; i < 1000; i++) {
    s = BigInt.asUintN(64, s ^ (s << 13n)); s ^= s >> 7n; s = BigInt.asUintN(64, s ^ (s << 17n));
    x.step();
    assert.equal(x.u64, s);
    assert.equal(x.mod(192), Number(s % 192n));
  }
});

/** Feed `bytes` to a CaptureStreamReader in chunks from `sizes()`. */
function stream(bytes, sizes = () => bytes.length, options) {
  const s = new CaptureStreamReader(options);
  const packets = [];
  for (let off = 0; off < bytes.length;) {
    const n = Math.max(1, Math.min(sizes(), bytes.length - off));
    packets.push(...s.push(bytes.subarray(off, off + n)));
    off += n;
  }
  packets.push(...s.end());
  return { s, packets };
}

/** What the stream reader must yield for `bytes`, judged by the file reader. */
function expected(bytes) {
  const { r, blocks, error } = readAll(bytes);
  const linktypes = [];
  const packets = [];
  for (const b of blocks) {
    if (b.type === 'section') linktypes.length = 0;
    if (b.type === 'interface') linktypes[b.id] = b.interface.linktype;
    if (b.type === 'packet') {
      const p = b.packet;
      packets.push({ linktype: linktypes[p.interfaceId], tsNs: p.tsNs, data: p.data, origLen: p.origlen, interfaceId: p.interfaceId });
    }
  }
  return { packets, error, offset: r.lastGoodOffset() };
}

function assertStreamMatches(bytes, sizes) {
  const want = expected(bytes);
  const { s, packets } = stream(bytes, sizes);
  assert.deepEqual(packets, want.packets);
  assert.equal(s.offset, want.offset);
  if (want.error === null) {
    assert.equal(s.error, null);
    assert.equal(s.truncated, false);
  } else if (want.error.kind === ErrorKind.Truncated) {
    assert.equal(s.error, null);
    assert.equal(s.truncated, bytes.length > 0);
  } else {
    assert.equal(s.truncated, false);
    assert.equal(s.error?.kind, want.error.kind);
    assert.equal(s.error.why, want.error.why);
    assert.equal(s.error.offset, want.error.offset);
  }
  return s;
}

test('random bytes 100000: no throws in reader, record codec, metadata or stream reader', () => {
  const x = new Xorshift(0xc0ffee12, 0x34567890);
  for (let i = 0; i < 100_000; i++) {
    x.step();
    const n = x.mod(192);
    let data = new Uint8Array(n);
    for (let j = 0; j < n; j++) {
      x.step();
      data[j] = x.lo & 0xff;
    }
    if (i % 3 === 0) {
      data = manualNg(i % 2 === 0, 9, x.u64);
      for (let k = 0; k < 4; k++) {
        x.step();
        data[x.mod(data.length)] ^= x.hi & 0xff;
      }
    } else if (i % 2 === 0) {
      data = bytesOf(manualNg(i % 4 === 0, 9, 0).subarray(0, 28), data);
    }
    readAll(data);
    try {
      decodeRecord(data);
    } catch (e) {
      assert.ok(e instanceof PcapNgError, String(e?.stack ?? e));
    }
    const s = new TextDecoder('utf-8', { fatal: false }).decode(data);
    LoomMeta.fromComment(s);
    if (i % 10 === 0) assertStreamMatches(data, () => 1 + x.mod(7));
  }
});

test('stream: classic pcap of both byte orders and resolutions, one byte at a time', () => {
  for (const be of [false, true]) {
    for (const nano of [false, true]) {
      const pkt = (sec, sub, data, orig) => bytesOf(...[sec, sub, data.length, orig].map(n => put32(n, be)), data);
      const v = bytesOf(put32(nano ? 0xa1b23c4d : 0xa1b2c3d4, be), put16(2, be), put16(4, be),
        ...[0, 0, 262144, 0x0fff_0071].map(n => put32(n, be)), // linktype 113 with upper FCS bits
        pkt(1, 2, [0xaa, 0xbb], 60), pkt(5, 999, [], 0), pkt(0xffff_ffff, nano ? 999_999_999 : 999_999, [1, 2, 3, 4, 5], 5));
      const { s, packets } = stream(v, () => 1);
      assert.equal(s.format, 'pcap');
      assert.equal(s.error, null);
      assert.equal(s.truncated, false);
      const sub = n => (nano ? BigInt(n) : BigInt(n) * 1000n);
      assert.deepEqual(packets, [
        { linktype: 113, tsNs: 1_000_000_000n + sub(2), data: Uint8Array.of(0xaa, 0xbb), origLen: 60, interfaceId: 0 },
        { linktype: 113, tsNs: 5_000_000_000n + sub(999), data: new Uint8Array(0), origLen: 0, interfaceId: 0 },
        { linktype: 113, tsNs: 0xffff_ffffn * 1_000_000_000n + sub(nano ? 999_999_999 : 999_999), data: Uint8Array.of(1, 2, 3, 4, 5), origLen: 5, interfaceId: 0 },
      ]);
      assert.equal(s.interfaces[0].snaplen, 262144);
      assertStreamMatches(v, () => 3);
    }
  }
});

test('stream: pcapng with several sections, interfaces and resolutions in any chunking', () => {
  const w = new PcapNgWriter();
  w.writeInterface({ linktype: 1, snaplen: 0, name: 'en0', tsresol: TimestampResolution.MICRO });
  w.writeInterface({ linktype: 113, snaplen: 65535, name: 'any', tsresol: TimestampResolution.NANO });
  const p = (id, n, ts) => ({ ...packet(n, ts), interfaceId: id });
  w.writePacket(p(1, 10, 7n));
  w.writePacket(p(0, 60, 2_000n));
  w.writeStatistics({ interfaceId: 0, tsNs: 5_000n, ifDrop: 1n });
  w.startSection();
  w.writeInterface({ linktype: 228, snaplen: 1500, name: '', tsresol: TimestampResolution.binary(10) });
  w.writePacket(p(0, 20, 1_500_000_000n));
  const bytes = bytesOf(w.intoInner(), manualNg(true, 6, 9));
  const want = [
    { linktype: 113, tsNs: 7n, origLen: 10, interfaceId: 1 },
    { linktype: 1, tsNs: 2_000n, origLen: 60, interfaceId: 0 },
    { linktype: 228, tsNs: 1_500_000_000n, origLen: 20, interfaceId: 0 },
    { linktype: 1, tsNs: 9_000n, origLen: 7, interfaceId: 0 },
  ];
  for (const sizes of [() => 1, () => 5, () => 4096]) {
    const { s, packets } = stream(bytes, sizes);
    assert.equal(s.format, 'pcapng');
    assert.equal(s.error, null);
    assert.equal(s.truncated, false);
    assert.equal(s.offset, bytes.length);
    assert.deepEqual(packets.map(({ data, ...rest }) => rest), want);
    assert.deepEqual(packets[3].data, Uint8Array.of(1, 2, 3));
  }
  const x = new Xorshift(1, 2);
  for (let k = 0; k < 50; k++) assertStreamMatches(bytes, () => { x.step(); return 1 + x.mod(300); });
  const fixture = assertStreamMatches(readFileSync(FIXTURE), () => 13);
  assert.equal(fixture.format, 'pcapng');
});

test('stream: a cut anywhere yields the valid prefix and a truncated state, not a throw', () => {
  const pcap = bytesOf(put32(0xa1b2c3d4, false), put16(2, false), put16(4, false), ...[0, 0, 64, 1, 1, 2, 2, 2].map(n => put32(n, false)), [9, 9]);
  const ng = bytesOf(file(packet(64, 123), TimestampResolution.NANO), manualNg(false, 9, 5));
  for (const bytes of [pcap, ng]) {
    for (let cut = 0; cut <= bytes.length; cut++) {
      const s = assertStreamMatches(bytes.subarray(0, cut), () => 2);
      assert.equal(s.ended, true);
      assert.deepEqual(s.push(Uint8Array.of(1)), [], 'ignored after end');
    }
  }
  const empty = new CaptureStreamReader();
  assert.deepEqual(empty.end(), []);
  assert.equal(empty.truncated, false);
  assert.equal(empty.format, null);
});

test('stream: damaged input stops in an error state with the packets before it', () => {
  // Unknown magic.
  let { s, packets } = stream(Uint8Array.of(1, 2, 3, 4, 5, 6), () => 1);
  assert.equal(s.format, null);
  assert.equal(s.error.why, 'capture magic');
  assert.deepEqual(packets, []);
  // Oversized block after one good packet: rejected from its header, before the body arrives.
  const good = file(packet(4, 1), TimestampResolution.NANO);
  const r = new CaptureStreamReader();
  assert.equal(r.push(good).length, 1);
  assert.deepEqual(r.push(bytesOf(put32(6, false), put32(MAX_BLOCK_BYTES + 4, false))), []);
  assert.equal(r.error.kind, ErrorKind.Limit);
  assert.equal(r.error.why, 'block bytes');
  assert.equal(r.error.lastGoodOffset, good.length);
  assert.deepEqual(r.push(new Uint8Array(100)), [], 'fused');
  assert.deepEqual(r.end(), []);
  assert.equal(r.truncated, false);
  // A lower block limit applies to stream blocks and to classic pcap packets.
  const big = file(packet(200, 1), TimestampResolution.NANO);
  ({ s } = stream(big, () => 7, { blockLimit: 128 }));
  assert.equal(s.error.kind, ErrorKind.Limit);
  const pcap = bytesOf(put32(0xa1b2c3d4, true), put16(2, true), put16(4, true), ...[0, 0, 65535, 1, 0, 0, 200, 200].map(n => put32(n, true)), new Uint8Array(200));
  ({ s, packets } = stream(pcap, () => 1, { blockLimit: 128 }));
  assert.equal(s.error.why, 'pcap packet bytes');
  assert.equal(s.error.offset, 40);
  assert.throws(() => new CaptureStreamReader({ blockLimit: 8 }), { kind: ErrorKind.Limit });
  // Bad trailer, caplen over snaplen, bad section byte order.
  const bad = file(packet(2, 0), TimestampResolution.NANO);
  bad[bad.length - 1] ^= 1;
  assert.equal(stream(bad, () => 1).s.error.why, 'block trailer length');
  const overSnap = bytesOf(put32(0xa1b2c3d4, false), put16(2, false), put16(4, false), ...[0, 0, 2, 1, 0, 0, 3, 3].map(n => put32(n, false)), [1, 2, 3]);
  assert.equal(stream(overSnap, () => 1).s.error.why, 'pcap caplen');
  const bom = Uint8Array.from(good);
  bom[8] ^= 0xff;
  assert.equal(stream(bom, () => 1).s.error.why, 'section byte order magic');
});
