// DoIP / UDS / SOME/IP(-SD) / Decode As — ports of loom-eth-decode tests/decode_as.rs and the
// automotive cases of tests/decode.rs, tests/limits.rs and tests/fuzz.rs, run against the decoders
// directly (whole-frame decoding is tested by the eth-net suite).
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';

import * as build from '../src/eth/build.mjs';
import {
  AppProto, DecodeAs, DecodeAsError, MAX_DECODE_AS_RULES, Transport,
} from '../src/eth/decode-as.mjs';
import * as doip from '../src/eth/doip.mjs';
import { fieldDef } from '../src/eth/fields.mjs';
import { Decoded, MAX_FIELDS, MAX_LAYERS, MAX_WARNINGS, frameMeta, loc } from '../src/eth/model.mjs';
import * as someip from '../src/eth/someip.mjs';
import * as uds from '../src/eth/uds.mjs';
import { valueToString } from '../src/eth/value.mjs';

// ---- fixtures (tests/common/mod.rs) ----

const enc = new TextEncoder();
const VIN = enc.encode('LOOM0000000000001');
const TESTER = [192, 0, 2, 1];
const ECU = [192, 0, 2, 10];
const MAC_T = [2, 0, 0, 0, 0, 1];
const MAC_E = [2, 0, 0, 0, 0, 10];
const bytes = (...parts) => build.concat(...parts.map(p => Uint8Array.from(p)));
const be32 = n => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];

const announcement = () => build.doipAnnouncement({
  vin: 'LOOM0000000000001', logicalAddress: 0x1000, eid: [2, 0, 0, 0, 0, 10], gid: [2, 0, 0, 0, 0, 11], furtherAction: 0,
});
const routingReq = () => build.doip(0x0005, Uint8Array.from([0x0e, 0x00, 0x00, 0, 0, 0, 0]));
const routingResp = () => build.doip(0x0006, Uint8Array.from([0x0e, 0x00, 0x10, 0x00, 0x10, 0, 0, 0, 0]));
const diag = (sa, ta, data) => build.doipDiag(sa, ta, Uint8Array.from(data));
const readVinReq = () => diag(0x0e00, 0x1000, [0x22, 0xf1, 0x90]);
const readVinResp = () => diag(0x1000, 0x0e00, [0x62, 0xf1, 0x90, ...VIN]);
const nrcResp = () => diag(0x1000, 0x0e00, [0x7f, 0x22, 0x31]);

function sdOffer() {
  const sd = bytes([0xc0, 0, 0, 0, 0, 0, 0, 16],
    [0x01, 0, 0, 0x10, 0x12, 0x34, 0x00, 0x01, 0x01, 0x00, 0x00, 0x03, 0, 0, 0, 1],
    be32(12), [0, 9, 0x04, 0, 192, 0, 2, 2, 0, 0x11, 0x77, 0x24]);
  return bytes([0xff, 0xff, 0x81, 0x00], be32(8 + sd.length), [0, 0, 0, 1, 1, 1, 0x02, 0], sd);
}

const fresh = payload => new Decoded(frameMeta(), payload);
const values = (d, name) => d.fieldValues(name).map(valueToString);
const firstU = (d, name) => d.fieldValues(name).find(v => v.kind === 'uint')?.value ?? null;
const countLayers = (d, name) => d.layers.filter(l => l.name === name).length;
const codes = d => d.warnings.map(w => w.code);

function assertRegistered(d) {
  for (const layer of d.layers) {
    assert.ok(fieldDef(layer.name), `layer ${layer.name} not a registered protocol`);
    for (const f of layer.fields) assert.ok(fieldDef(f.name), `field ${f.name} not in registry`);
  }
}

function assertBounded(d) {
  assert.ok(d.layers.length <= MAX_LAYERS);
  assert.ok(d.layers.reduce((n, l) => n + l.fields.length, 0) <= MAX_FIELDS);
  assert.ok(d.warnings.length <= MAX_WARNINGS);
}

/** Runs one DoIP PDU through doip.decode at offset 0 of its own buffer. */
function doipOne(pdu, firstSeq = null) {
  const d = fresh(pdu);
  const info = doip.decode(d, pdu, loc(0, 0), firstSeq);
  return { d, info };
}

/** Deterministic xorshift64* (tests/common Rng). */
class Rng {
  constructor(seed) { this.s = BigInt.asUintN(64, BigInt(seed)); }
  next() {
    let x = this.s;
    x ^= x >> 12n;
    x = BigInt.asUintN(64, x ^ (x << 25n));
    x ^= x >> 27n;
    this.s = x;
    return BigInt.asUintN(64, x * 0x2545F4914F6CDD1Dn);
  }
  below(n) { return n === 0 ? 0 : Number(this.next() % BigInt(n)); }
  bytes(len) { return Uint8Array.from({ length: len }, () => Number((this.next() >> 24n) & 0xffn)); }
}

// ---- tests/decode_as.rs ----

const R = (transport, port, proto) => ({ transport, port, proto });

test('rule sets are validated and deduplicated', () => {
  assert.equal(Transport.Tcp, 'tcp');
  assert.equal(Transport.Udp, 'udp');
  assert.equal(AppProto.Doip, 'doip');
  assert.equal(AppProto.SomeIp, 'someip');
  const empty = DecodeAs.create([]);
  assert.ok(empty.isEmpty());
  assert.deepEqual(empty.rules(), new DecodeAs().rules(), 'empty == default');
  assert.ok(DecodeAs.create().isEmpty());
  const d = DecodeAs.create([
    R(Transport.Tcp, 64681, AppProto.Doip),
    R(Transport.Udp, 64681, AppProto.Doip),
    R(Transport.Tcp, 64681, AppProto.Doip),
  ]);
  assert.deepEqual(d.rules(), [R(Transport.Tcp, 64681, AppProto.Doip), R(Transport.Udp, 64681, AppProto.Doip)]);
  assert.throws(() => DecodeAs.create([R(Transport.Udp, 0, AppProto.Doip)]),
    e => e instanceof DecodeAsError && e.kind === 'bad_port');
  assert.throws(() => DecodeAs.create([R(Transport.Udp, 30500, AppProto.Doip), R(Transport.Udp, 30500, AppProto.SomeIp)]),
    e => e instanceof DecodeAsError && e.kind === 'conflict' && e.transport === 'udp' && e.port === 30500);
  const nine = Array.from({ length: 9 }, (_, i) => R(Transport.Udp, 40001 + i, AppProto.SomeIp));
  assert.throws(() => DecodeAs.create(nine),
    e => e instanceof DecodeAsError && e.kind === 'too_many' && e.max === MAX_DECODE_AS_RULES);
  assert.equal(DecodeAs.create(nine.slice(0, 8)).rules().length, 8);
  // 9 entries that dedup to 8 are fine
  assert.equal(DecodeAs.create([...nine.slice(0, 8), nine[0]]).rules().length, 8);
  assert.throws(() => DecodeAs.create([R(Transport.Udp, 0, AppProto.Doip)]), { message: 'decode_as port must be 1..65535' });
  assert.throws(() => DecodeAs.create(nine), { message: 'decode_as allows at most 8 rules' });
  assert.throws(() => DecodeAs.create([R('udp', 30500, 'doip'), R('udp', 30500, 'someip')]),
    { message: 'decode_as maps udp port 30500 to two protocols' });
});

test('lookup prefers the destination port and matches either direction', () => {
  const d = DecodeAs.create([R(Transport.Udp, 64681, AppProto.Doip), R(Transport.Udp, 50000, AppProto.SomeIp)]);
  assert.deepEqual(d.lookup(Transport.Udp, 50000, 64681), R(Transport.Udp, 64681, AppProto.Doip));
  assert.deepEqual(d.lookup(Transport.Udp, 64681, 40000), R(Transport.Udp, 64681, AppProto.Doip));
  assert.deepEqual(d.lookup(Transport.Udp, 50000, 1), R(Transport.Udp, 50000, AppProto.SomeIp));
  assert.equal(d.lookup(Transport.Tcp, 50000, 64681), null, 'transport must match');
  assert.equal(d.lookup(Transport.Udp, 1, 2), null);
});

test('DecodeAs.parse reads CLI rule text (JS addition)', () => {
  const d = DecodeAs.parse(['udp:64681=doip', 'tcp:30501=someip', ' TCP:30501=SomeIP ']);
  assert.deepEqual(d.rules(), [R('udp', 64681, 'doip'), R('tcp', 30501, 'someip')]);
  assert.deepEqual(DecodeAs.parse('udp:1=doip').rules(), [R('udp', 1, 'doip')]);
  assert.ok(DecodeAs.parse([]).isEmpty());
  for (const bad of ['udp64681=doip', 'sctp:1=doip', 'udp:1=uds', 'udp:-1=doip', 'udp:123456=doip', 'udp:1=doip,tcp:2=doip', '']) {
    assert.throws(() => DecodeAs.parse([bad]), e => e instanceof TypeError && e.message.includes(JSON.stringify(bad)), bad);
  }
  assert.throws(() => DecodeAs.parse([7]), TypeError);
  assert.throws(() => DecodeAs.parse(null), TypeError);
  assert.throws(() => DecodeAs.parse(['udp:0=doip']), e => e instanceof DecodeAsError && e.kind === 'bad_port');
  assert.throws(() => DecodeAs.parse(['udp:65536=doip']), e => e instanceof DecodeAsError && e.kind === 'bad_port');
  assert.throws(() => DecodeAs.parse(['udp:9=doip', 'udp:9=someip']), e => e instanceof DecodeAsError && e.kind === 'conflict');
  assert.throws(() => DecodeAs.parse(Array.from({ length: 9 }, (_, i) => `udp:${i + 1}=doip`)),
    e => e instanceof DecodeAsError && e.kind === 'too_many');
});

test('create refuses rule objects of the wrong shape with TypeError', () => {
  for (const bad of [null, 'udp:1=doip', R('sctp', 1, 'doip'), R('udp', 1, 'uds'), R('udp', '1', 'doip'), R('udp', 1.5, 'doip')]) {
    assert.throws(() => DecodeAs.create([bad]), TypeError);
  }
  const d = DecodeAs.create([R('udp', 1, 'doip')]);
  assert.ok(Object.isFrozen(d.rules()) && Object.isFrozen(d.rules()[0]), 'rules are immutable');
});

// Whole-frame Decode As tests need the net layer (src/eth/index.mjs, eth-net worker).
const INDEX = new URL('../src/eth/index.mjs', import.meta.url);
const needsNet = existsSync(INDEX) ? false : 'needs src/eth/index.mjs (eth-net worker)';
const net = () => import(INDEX.href);

const udp4 = (src, dst, sport, dport, payload) =>
  build.udpFrame({ src: MAC_T, dst: MAC_E }, { src, dst, ttl: 64 }, { sport, dport }, payload);
function tcp4Ports(toEcu, cport, sport, seq, { syn = false, ack = null } = {}, payload = new Uint8Array(0)) {
  const [smac, dmac, s, d, sp, dp] = toEcu ? [MAC_T, MAC_E, TESTER, ECU, cport, sport] : [MAC_E, MAC_T, ECU, TESTER, sport, cport];
  const T = build.TCP_FLAGS;
  const flags = (syn ? T.SYN : 0) | (ack !== null ? T.ACK : 0) | (payload.length ? T.PSH : 0);
  return build.tcpFrame({ src: smac, dst: dmac }, { src: s, dst: d, ttl: 64 },
    { sport: sp, dport: dp, seq, ack: ack ?? 0, flags, window: 65535 }, payload);
}
const dec = ({ decode, LINKTYPE, frameMeta: meta }, t, seq, frame) =>
  decode(LINKTYPE.ETHERNET, frame, meta({ seq: BigInt(seq), tsNs: BigInt(seq) * 1_000_000n }), t);

test('udp rule decodes DoIP on a fixture port and marks it', { skip: needsNet }, async () => {
  const m = await net();
  const frame = udp4(TESTER, ECU, 50000, 64681, readVinReq());
  const plain = dec(m, new m.StreamTable(), 1, frame);
  assert.equal(countLayers(plain, 'doip'), 0);
  assert.equal(plain.summary.proto, 'UDP');
  assert.ok(plain.warnings.every(w => w.code !== 'decode_as'));
  const rules = DecodeAs.create([R(Transport.Udp, 64681, AppProto.Doip)]);
  const t = new m.StreamTable({ decodeAs: rules });
  if (typeof t.decodeAs === 'function') assert.equal(t.decodeAs(), rules);
  const d = dec(m, t, 1, frame);
  assert.equal(countLayers(d, 'doip'), 1);
  assert.equal(d.summary.proto, 'DoIP/UDS');
  const w = d.warnings.filter(x => x.code === 'decode_as');
  assert.equal(w.length, 1);
  assert.deepEqual([w[0].layer, w[0].detail], ['udp', 'UDP port 64681 decoded as doip (Decode As)']);
  // the response direction (rule port is the source) too
  const back = dec(m, t, 2, udp4(ECU, TESTER, 64681, 50000, readVinResp()));
  assert.equal(countLayers(back, 'doip'), 1);
  // udp.stream numbering is unaffected
  assert.equal(firstU(d, 'udp.stream'), firstU(back, 'udp.stream'));
});

test('a rule overrides the well-known port', { skip: needsNet }, async () => {
  const m = await net();
  const frame = udp4(TESTER, ECU, 50000, 13400, sdOffer());
  let d = dec(m, new m.StreamTable(), 1, frame);
  assert.equal(countLayers(d, 'someip'), 0, '13400 is DoIP by default');
  const t = new m.StreamTable({ decodeAs: DecodeAs.create([R(Transport.Udp, 13400, AppProto.SomeIp)]) });
  d = dec(m, t, 1, frame);
  assert.ok(countLayers(d, 'someip') >= 1);
  assert.equal(countLayers(d, 'doip'), 0);
});

test('tcp rule reassembles DoIP on a non-standard port', { skip: needsNet }, async () => {
  const m = await net();
  const rules = DecodeAs.create([R(Transport.Tcp, 64681, AppProto.Doip)]);
  const frames = [
    tcp4Ports(true, 50000, 64681, 100, { syn: true }),
    tcp4Ports(true, 50000, 64681, 101, { ack: 1 }, readVinReq()),
  ];
  const plain = new m.StreamTable();
  dec(m, plain, 1, frames[0]);
  assert.equal(countLayers(dec(m, plain, 2, frames[1]), 'doip'), 0);
  const t = new m.StreamTable({ decodeAs: rules });
  dec(m, t, 1, frames[0]);
  const d = dec(m, t, 2, frames[1]);
  assert.equal(countLayers(d, 'doip'), 1);
  assert.equal(d.summary.proto, 'DoIP/UDS');
  assert.notEqual(firstU(d, 'tcp.stream'), null);
  const w = d.warnings.filter(x => x.code === 'decode_as');
  assert.deepEqual([w[0].layer, w[0].detail], ['tcp', 'TCP port 64681 decoded as doip (Decode As)']);
});

// ---- DoIP / UDS (tests/decode.rs cases, decoder-level) ----

test('vehicle announcement', () => {
  const pdu = announcement();
  const d = fresh(pdu);
  const infos = doip.decodeDatagram(d, pdu, loc(0, 0));
  assertRegistered(d);
  assert.deepEqual(infos, ['Vehicle announcement (0x0004) VIN=LOOM0000000000001 LA=0x1000']);
  assert.equal(firstU(d, 'doip.type'), 4n);
  assert.equal(firstU(d, 'doip.payload_type'), 4n, 'alias');
  assert.deepEqual(values(d, 'doip.vin'), ['LOOM0000000000001']);
  assert.equal(firstU(d, 'doip.logical_address'), 0x1000n);
  assert.deepEqual(values(d, 'doip.eid'), ['02000000000a']);
  assert.deepEqual(values(d, 'doip.gid'), ['02000000000b']);
  assert.equal(firstU(d, 'doip.further_action'), 0n);
  assert.equal(firstU(d, 'doip.futher_action'), 0n, 'old Wireshark spelling');
  assert.deepEqual(values(d, 'doip.vin_gid_sync'), [], 'optional sync byte absent');
  assert.deepEqual(d.warnings, []);
  const layer = d.layers.find(l => l.name === 'doip');
  assert.equal(layer.title, 'DoIP v2 Vehicle announcement (0x0004)');
  assert.equal(layer.fields.find(f => f.name === 'doip.type').show, '0x0004 (Vehicle announcement)');

  const withSync = build.doipAnnouncement({ vin: 'LOOM0000000000001', logicalAddress: 0x1000,
    eid: [0, 0, 0, 0, 0, 0], gid: [0, 0, 0, 0, 0, 0], sync: 0x10 });
  const s = doipOne(withSync);
  assert.equal(firstU(s.d, 'doip.vin_gid_sync'), 0x10n);
  assert.deepEqual(s.d.warnings, []);
});

test('routing activation request and response', () => {
  let r = doipOne(routingReq());
  assertRegistered(r.d);
  assert.equal(r.info, 'Routing activation request (0x0005) SA=0x0E00 type=0x00');
  assert.equal(firstU(r.d, 'doip.source_address'), 0x0e00n);
  assert.equal(firstU(r.d, 'doip.activation_type'), 0n);
  assert.deepEqual(r.d.warnings, []);

  r = doipOne(routingResp());
  assertRegistered(r.d);
  assert.equal(r.info, 'Routing activation response (0x0006) SA=0x0E00 code=0x10 OK');
  assert.equal(firstU(r.d, 'doip.response_code'), 0x10n);
  assert.equal(firstU(r.d, 'doip.target_address'), 0x0e00n);
  assert.equal(firstU(r.d, 'doip.source_address'), 0x1000n);

  r = doipOne(build.doip(0x0006, Uint8Array.from([0x0e, 0x00, 0x10, 0x00, 0x04, 0, 0, 0, 0])));
  assert.equal(r.info, 'Routing activation response (0x0006) SA=0x0E00 code=0x04');
});

test('UDS read VIN request, positive response and negative response', () => {
  const rq = readVinReq();
  let r = doipOne(rq);
  assertRegistered(r.d);
  assert.equal(r.info, 'Diag 0x0E00→0x1000 22 F1 90 ReadDataByIdentifier');
  assert.equal(firstU(r.d, 'uds.sid'), 0x22n);
  assert.equal(firstU(r.d, 'uds.did'), 0xf190n);
  assert.equal(firstU(r.d, 'doip.source_address'), 0x0e00n);
  assert.equal(firstU(r.d, 'doip.target_address'), 0x1000n);
  assert.deepEqual(values(r.d, 'uds.reply'), ['false']);
  const layer = r.d.layers.find(l => l.name === 'doip');
  assert.equal(layer.pos.buf, 0);
  assert.deepEqual(r.d.bytesAt(layer.pos), rq);
  const udsLayer = r.d.layers.find(l => l.name === 'uds');
  assert.deepEqual(udsLayer.pos, { buf: 0, off: 12, len: 3 });
  assert.equal(udsLayer.title, 'UDS ReadDataByIdentifier');
  assert.equal(udsLayer.fields.find(f => f.name === 'uds.sid').show, '0x22 (ReadDataByIdentifier)');
  assert.deepEqual(udsLayer.fields.find(f => f.name === 'uds.did').pos, { buf: 0, off: 13, len: 2 });

  r = doipOne(readVinResp());
  assertRegistered(r.d);
  assert.equal(r.info, 'Diag 0x1000→0x0E00 62 F1 90 "LOOM0000000000001"');
  assert.deepEqual(values(r.d, 'uds.reply'), ['true']);
  assert.equal(r.d.layers.find(l => l.name === 'uds').title, 'UDS ReadDataByIdentifier positive response');

  r = doipOne(nrcResp());
  assertRegistered(r.d);
  assert.equal(r.info, 'Diag 0x1000→0x0E00 7F 22 31 NRC requestOutOfRange');
  assert.equal(firstU(r.d, 'uds.nrc'), 0x31n);
  assert.equal(firstU(r.d, 'uds.err.code'), 0x31n, 'alias');
  assert.equal(firstU(r.d, 'uds.err.sid'), 0x22n);
  assert.deepEqual(values(r.d, 'uds.reply'), ['true']);
});

test('pdu_first_seq is recorded when the PDU began in an earlier segment', () => {
  const r = doipOne(readVinResp(), 10n);
  assert.equal(firstU(r.d, 'loom.pdu_first_seq'), 10n);
  assert.equal(firstU(doipOne(readVinResp()).d, 'loom.pdu_first_seq'), null);
  const s = fresh(sdOffer());
  someip.decodeMsg(s, sdOffer(), loc(0, 0), 7n);
  assert.equal(firstU(s, 'loom.pdu_first_seq'), 7n);
});

test('two DoIP messages in one datagram, offsets follow the loc', () => {
  const two = build.concat(routingReq(), readVinReq());
  const outer = build.concat(new Uint8Array(42), two);
  const d = fresh(outer);
  const infos = doip.decodeDatagram(d, two, loc(0, 42));
  assert.deepEqual(infos, [
    'Routing activation request (0x0005) SA=0x0E00 type=0x00',
    'Diag 0x0E00→0x1000 22 F1 90 ReadDataByIdentifier',
  ]);
  assert.equal(countLayers(d, 'doip'), 2);
  assert.equal(countLayers(d, 'uds'), 1);
  assert.deepEqual(values(d, 'doip.type'), ['5', '32769']);
  const [first, second] = d.layers.filter(l => l.name === 'doip');
  assert.deepEqual(first.pos, { buf: 0, off: 42, len: 15 });
  assert.deepEqual(second.pos, { buf: 0, off: 57, len: 15 });
  assert.deepEqual(d.bytesAt(second.pos), readVinReq());
});

test('other DoIP payload types', () => {
  const cases = [
    [build.doip(0x0000, Uint8Array.from([0x02])), 'Generic header NACK (0x0000) code=0x02', 'doip.header_nack_code', 2n],
    [build.doip(0x0001), 'Vehicle identification request (0x0001)'],
    [build.doip(0x0002, Uint8Array.from([1, 2, 3, 4, 5, 6])), 'Vehicle identification request (EID) (0x0002)', 'doip.eid', null],
    [build.doip(0x0003, VIN), 'Vehicle identification request (VIN) (0x0003)'],
    [build.doip(0x0007), 'Alive check request (0x0007)'],
    [build.doip(0x0008, Uint8Array.from([0x0e, 0x00])), 'Alive check response (0x0008)', 'doip.source_address', 0x0e00n],
    [build.doip(0x4001), 'Entity status request (0x4001)'],
    [build.doip(0x4002, Uint8Array.from([0, 4, 1, 0, 0, 0x10, 0])), 'Entity status response (0x4002) sockets 1/4', 'doip.max_data_size', 4096n],
    [build.doip(0x4003), 'Diagnostic power mode request (0x4003)'],
    [build.doip(0x4004, Uint8Array.from([1])), 'Diagnostic power mode response (0x4004) mode=0x01', 'doip.power_mode', 1n],
    [build.doip(0x8002, Uint8Array.from([0x10, 0x00, 0x0e, 0x00, 0x00])), 'Diag ACK (0x8002) 0x1000→0x0E00', 'doip.ack_code', 0n],
    [build.doip(0x8003, Uint8Array.from([0x10, 0x00, 0x0e, 0x00, 0x03])), 'Diag NACK (0x8003) 0x1000→0x0E00 code=0x03', 'doip.nack_code', 3n],
    [build.doip(0x1234), 'Unknown payload type (0x1234)'],
  ];
  for (const [pdu, info, field, value] of cases) {
    const r = doipOne(pdu);
    assertRegistered(r.d);
    assert.equal(r.info, info);
    assert.deepEqual(r.d.warnings, [], info);
    if (field && value !== null) assert.equal(firstU(r.d, field), value, field);
    if (field && value === null) assert.equal(r.d.fieldValues(field).length, 1, field);
  }
  assert.deepEqual(values(doipOne(build.doip(0x0003, VIN)).d, 'doip.vin'), ['LOOM0000000000001']);
  assert.equal(doip.typeName(0x8001), 'Diagnostic message');
  assert.equal(doip.typeName(0xffff), 'Unknown payload type');
});

test('malformed DoIP messages warn and never throw', () => {
  let r = doipOne(Uint8Array.from([2, 0xfd, 0x80]));
  assert.equal(r.info, 'DoIP [Malformed]');
  assert.deepEqual(r.d.warnings, [{ code: 'malformed', layer: 'doip', detail: 'header needs 8 bytes, have 3' }]);
  assert.equal(r.d.layers.length, 0);

  r = doipOne(Uint8Array.from([2, 0xfc, 0x80, 0x01, 0, 0, 0, 0]));
  assert.equal(r.info, 'DoIP [Malformed] Diagnostic message');
  assert.deepEqual(codes(r.d), ['malformed']);
  assert.equal(r.d.warnings[0].detail, 'version/inverse mismatch');
  assert.equal(countLayers(r.d, 'doip'), 1, 'header fields are still shown');

  r = doipOne(build.doip(0x0005, Uint8Array.from([0x0e, 0x00])));
  assert.equal(r.info, 'Routing activation request (0x0005) [Malformed]');
  assert.equal(r.d.warnings[0].detail, 'Routing activation request: needs 7 bytes, have 2');

  r = doipOne(build.doip(0x0004, VIN));
  assert.equal(r.info, 'Vehicle announcement (0x0004) [Malformed]');
  r = doipOne(build.doip(0x8001, Uint8Array.from([0x0e])));
  assert.equal(r.info, 'Diagnostic message (0x8001) [Malformed]');
  r = doipOne(build.doip(0x8003, Uint8Array.from([0x0e, 0, 0x10, 0])));
  assert.equal(r.info, 'Diagnostic message NACK (0x8003) [Malformed]');
  r = doipOne(build.doip(0x0000));
  assert.equal(r.info, 'Generic header NACK (0x0000) [Malformed]');

  // Length field disagrees with the payload: still decoded, with a warning.
  const lying = routingReq();
  lying[7] = 9;
  r = doipOne(lying);
  assert.equal(r.info, 'Routing activation request (0x0005) SA=0x0E00 type=0x00');
  assert.deepEqual(r.d.warnings, [{ code: 'malformed', layer: 'doip', detail: 'length field 9, payload 7' }]);

  // Non-printable VIN falls back to lossy UTF-8.
  const bad = announcement();
  bad[8] = 0xff;
  r = doipOne(bad);
  assert.equal(values(r.d, 'doip.vin')[0], '�OOM0000000000001');
});

test('DoIP frameLen', () => {
  assert.deepEqual(doip.frameLen(new Uint8Array(0)), { len: null });
  assert.deepEqual(doip.frameLen(Uint8Array.from([2])), { len: null });
  assert.deepEqual(doip.frameLen(Uint8Array.from([2, 0xfd, 0x80, 0x01])), { len: null });
  assert.deepEqual(doip.frameLen(Uint8Array.from([2, 0xfc])), { error: 'version/inverse mismatch' });
  assert.deepEqual(doip.frameLen(readVinReq()), { len: 15 });
  assert.deepEqual(doip.frameLen(Uint8Array.from([2, 0xfd, 0, 0, 0xff, 0xff, 0xff, 0xff])), { len: 8 + 0xffffffff },
    'over-limit lengths are returned as-is');
  assert.equal(doip.DOIP_PORT, 13400);
  assert.equal(doip.HEADER_LEN, 8);
});

test('DoIP datagram message cap', () => {
  const many = build.concat(...Array.from({ length: doip.MAX_MSGS_PER_DATAGRAM + 3 }, () => routingReq()));
  const d = fresh(many);
  const infos = doip.decodeDatagram(d, many, loc(0, 0));
  assert.equal(infos.length, doip.MAX_MSGS_PER_DATAGRAM);
  assert.deepEqual(d.warnings, [{ code: 'limit_pdus', layer: 'doip', detail: 'more than 16 messages in datagram' }]);
  // A broken header swallows the rest of the datagram as one message.
  const tail = build.concat(routingReq(), Uint8Array.from([2, 0xfc, 1, 2, 3]));
  const t = fresh(tail);
  assert.deepEqual(doip.decodeDatagram(t, tail, loc(0, 0)),
    ['Routing activation request (0x0005) SA=0x0E00 type=0x00', 'DoIP [Malformed]']);
  assert.deepEqual(doip.decodeDatagram(fresh(new Uint8Array(0)), new Uint8Array(0), loc(0, 0)), []);
});

test('UDS services, sub-functions, DIDs, routines and DTC counts', () => {
  const run = data => {
    const bytesIn = Uint8Array.from(data);
    const d = fresh(bytesIn);
    return { d, info: uds.decode(d, bytesIn, loc(0, 0)) };
  };
  let r = run([0x10, 0x83]);
  assert.equal(r.info, '10 83 DiagnosticSessionControl');
  assert.equal(firstU(r.d, 'uds.subfunction'), 3n, 'suppress bit removed');
  r = run([0x50, 0x03, 0x00, 0x32, 0x01, 0xf4]);
  assert.equal(r.info, '50 03 00 32 … DiagnosticSessionControl positive');
  assert.deepEqual(values(r.d, 'uds.reply'), ['true']);
  r = run([0x3e, 0x80]);
  assert.equal(r.info, '3E 80 TesterPresent');
  r = run([0x22, 0xf1, 0x90, 0xf1, 0x8c, 0x01, 0x02, 0x03, 0x04, 0x05]);
  assert.equal(r.info, '22 F1 90 F1 8C 01 02 03 04 … ReadDataByIdentifier');
  assert.deepEqual(values(r.d, 'uds.did'), ['61840', '61836', '258', '772'], 'odd trailing byte ignored');
  r = run([0x62, 0xf1, 0x90]);
  assert.equal(r.info, '62 F1 90');
  r = run([0x62, 0xf1, 0x90, 0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08]);
  assert.equal(r.info, '62 F1 90 00 01 02 03 04 05 06 07 …');
  r = run([0x2e, 0xf1, 0x90, 0x41]);
  assert.equal(r.info, '2E F1 90 WriteDataByIdentifier');
  assert.equal(firstU(r.d, 'uds.did'), 0xf190n);
  r = run([0x6e, 0xf1, 0x90]);
  assert.equal(r.info, '6E F1 90 WriteDataByIdentifier positive');
  r = run([0x31, 0x01, 0xff, 0x00, 0x01]);
  assert.equal(r.info, '31 01 FF 00 RoutineControl');
  assert.equal(firstU(r.d, 'uds.rid'), 0xff00n);
  assert.equal(firstU(r.d, 'uds.subfunction'), 1n);
  r = run([0x71, 0x01, 0xff, 0x00]);
  assert.equal(r.info, '71 01 FF 00 RoutineControl positive');
  r = run([0x59, 0x02, 0xff, 1, 2, 3, 0x08, 4, 5, 6, 0x09]);
  assert.equal(r.info, '59 02 FF ReadDTCInformation positive, 2 DTC');
  assert.equal(firstU(r.d, 'uds.dtc_count'), 2n);
  r = run([0x59, 0x02, 0xff]);
  assert.equal(r.info, '59 02 FF ReadDTCInformation positive, 0 DTC');
  r = run([0x59, 0x02, 0xff, 1, 2]);
  assert.equal(r.info, '59 02 FF ReadDTCInformation positive [Malformed]');
  assert.deepEqual(r.d.warnings, [{ code: 'malformed', layer: 'uds', detail: '59 02 record bytes 2 not a multiple of 4' }]);
  r = run([0xc5, 0x01]);
  assert.equal(r.info, 'C5 01 ControlDTCSetting positive');
  r = run([0xa0, 0x01]);
  assert.equal(r.info, 'A0 01 UnknownService');
  assert.deepEqual(values(r.d, 'uds.reply'), ['false']);
  r = run([0x7f, 0x99, 0x10]);
  assert.equal(r.info, '7F 99 10 NRC generalReject');
  assert.equal(r.d.layers[0].fields.find(f => f.name === 'uds.err.sid').show, '0x99 (UnknownService)');
  r = run([0x7f, 0x22]);
  assert.equal(r.info, '7F 22 NRC [Malformed]');
  assert.deepEqual(r.d.warnings, [{ code: 'malformed', layer: 'uds', detail: 'negative response shorter than 3 bytes' }]);
  r = run([]);
  assert.equal(r.info, 'UDS [empty]');
  assert.deepEqual(r.d.warnings, [{ code: 'malformed', layer: 'uds', detail: 'empty diagnostic payload' }]);
  assert.equal(r.d.layers.length, 0);
  assert.equal(uds.serviceName(0x27), 'SecurityAccess');
  assert.equal(uds.serviceName(0x67), null);
  assert.equal(uds.nrcName(0x78), 'requestCorrectlyReceived-ResponsePending');
  assert.equal(uds.nrcName(0x99), 'unknownNrc');
});

test('UDS DID list cap', () => {
  const data = Uint8Array.from([0x22, ...Array.from({ length: (uds.MAX_DIDS_PER_REQUEST + 5) * 2 }, (_, i) => i & 0xff)]);
  const d = fresh(data);
  const info = uds.decode(d, data, loc(0, 0));
  assert.equal(d.fieldValues('uds.did').length, uds.MAX_DIDS_PER_REQUEST);
  assert.deepEqual(d.warnings, [{ code: 'limit_fields', layer: 'uds', detail: 'more than 64 DIDs' }]);
  assert.equal(info, '22 00 01 02 03 04 05 06 07 … ReadDataByIdentifier');
});

// ---- SOME/IP ----

test('SOME/IP-SD offer', () => {
  const msg = sdOffer();
  const d = fresh(msg);
  const infos = someip.decodeDatagram(d, msg, loc(0, 0));
  assertRegistered(d);
  assert.deepEqual(infos, ['SOME/IP-SD OfferService 0x1234.1 ttl=3']);
  assert.equal(firstU(d, 'someipsd.entry.serviceid'), 0x1234n);
  assert.equal(firstU(d, 'someipsd.entry.service_id'), 0x1234n, 'alias');
  assert.equal(firstU(d, 'someip.serviceid'), 0xffffn);
  assert.equal(firstU(d, 'someip.messageid'), 0xffff8100n);
  assert.deepEqual(values(d, 'someipsd.option.ipv4'), ['192.0.2.2']);
  assert.equal(firstU(d, 'someipsd.option.port'), 0x7724n);
  assert.equal(firstU(d, 'someipsd.option.proto'), 0x11n);
  assert.equal(firstU(d, 'someipsd.entry.minorver'), 1n);
  assert.equal(firstU(d, 'someipsd.entry.ttl'), 3n);
  assert.deepEqual(values(d, 'someipsd.flags.reboot'), ['true']);
  assert.deepEqual(values(d, 'someipsd.flags.unicast'), ['true']);
  assert.deepEqual(values(d, 'someip.payload'), [], 'SD payload is decoded, not dumped');
  assert.deepEqual(d.warnings, []);
  const [sl, sdl] = d.layers;
  assert.equal(sl.title, 'SOME/IP 0xFFFF.0x8100 NOTIFICATION');
  assert.equal(sl.fields.find(f => f.name === 'someip.serviceid').depth, 1);
  assert.equal(sl.fields.find(f => f.name === 'someip.messagetype').show, '0x02 (NOTIFICATION)');
  assert.equal(sdl.title, 'SOME/IP Service Discovery');
  assert.deepEqual(sdl.pos, { buf: 0, off: 16, len: msg.length - 16 });
  const entry = sdl.fields.find(f => f.name === 'someipsd.entry.type');
  assert.equal(entry.show, '0x01 (OfferService)');
  assert.deepEqual(entry.pos, { buf: 0, off: 24, len: 1 });
  assert.ok(someip.looksLike(msg));
});

test('SOME/IP request with payload and SD entry kinds', () => {
  const msg = build.someip({ serviceId: 0x1234, methodId: 0x0001, clientId: 0x0e00, sessionId: 0x0042, messageType: 0x00 },
    Uint8Array.from([1, 2, 3]));
  const d = fresh(msg);
  const info = someip.decodeMsg(d, msg, loc(0, 0), null);
  assertRegistered(d);
  assert.equal(info, 'SOME/IP REQUEST service=0x1234 method=0x0001 client=0x0E00 session=0x0042');
  assert.deepEqual(values(d, 'someip.payload'), ['010203']);
  assert.equal(firstU(d, 'someip.length'), 11n);
  assert.deepEqual(d.warnings, []);

  const entry = (type, ttl, tail) => [type, 0, 0, 0x10, 0x12, 0x34, 0x00, 0x02, 0x01, ...be32(ttl).slice(1), ...tail];
  const sd = bytes([0x80, 0, 0, 0], be32(16 * 5),
    entry(0x00, 3, [0, 0, 0, 0]), entry(0x01, 0, [0, 0, 0, 0]), entry(0x06, 5, [0, 0, 0x00, 0x07]),
    entry(0x07, 0, [0, 0, 0x00, 0x07]), entry(0x09, 1, [0, 0, 0, 0]), be32(0));
  const sdMsg = build.someip({ serviceId: 0xffff, methodId: 0x8100, messageType: 0x02 }, sd);
  const s = fresh(sdMsg);
  assert.equal(someip.decodeMsg(s, sdMsg, loc(0, 0), null),
    'SOME/IP-SD FindService 0x1234.2 ttl=3, StopOfferService 0x1234.2 ttl=0, SubscribeEventgroup 0x1234.2 eg=0x0007 ttl=5, '
    + 'SubscribeEventgroupNack 0x1234.2 eg=0x0007 ttl=0, UnknownEntry 0x1234.2 ttl=1');
  assert.deepEqual(values(s, 'someipsd.entry.eventgroupid'), ['7', '7']);
  assert.equal(firstU(s, 'someipsd.length_optionsarray'), 0n);
  assert.deepEqual(s.warnings, []);

  const ack = bytes([0, 0, 0, 0], be32(16), entry(0x07, 3, [0, 0, 0, 1]));
  const ackMsg = build.someip({ serviceId: 0xffff, methodId: 0x8100 }, ack);
  assert.equal(someip.decodeMsg(fresh(ackMsg), ackMsg, loc(0, 0), null), 'SOME/IP-SD SubscribeEventgroupAck 0x1234.2 eg=0x0001 ttl=3');

  const none = build.someip({ serviceId: 0xffff, methodId: 0x8100 }, Uint8Array.from([0, 0, 0, 0, 0, 0, 0, 0]));
  assert.equal(someip.decodeMsg(fresh(none), none, loc(0, 0), null), 'SOME/IP-SD (no entries)');
});

test('SOME/IP-SD IPv6 endpoint and unknown options', () => {
  const v6 = [0xfd, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1];
  const opts = bytes([0, 21, 0x06, 0], v6, [0, 0x06, 0x77, 0x25], [0, 2, 0x01, 0, 0xaa]);
  const sd = bytes([0, 0, 0, 0], be32(0), be32(opts.length), opts);
  const msg = build.someip({ serviceId: 0xffff, methodId: 0x8100 }, sd);
  const d = fresh(msg);
  someip.decodeMsg(d, msg, loc(0, 0), null);
  assertRegistered(d);
  assert.deepEqual(values(d, 'someipsd.option.type'), ['6', '1']);
  assert.deepEqual(values(d, 'someipsd.option.ipv6'), ['fd00::1']);
  assert.equal(firstU(d, 'someipsd.option.proto'), 6n);
  assert.equal(firstU(d, 'someipsd.option.port'), 0x7725n);
  assert.deepEqual(d.warnings, []);
});

test('malformed SOME/IP warns and never throws', () => {
  const run = msg => {
    const d = fresh(msg);
    return { d, info: someip.decodeMsg(d, msg, loc(0, 0), null) };
  };
  let r = run(new Uint8Array(15));
  assert.equal(r.info, 'SOME/IP [Malformed]');
  assert.deepEqual(r.d.warnings, [{ code: 'malformed', layer: 'someip', detail: 'header needs 16 bytes, have 15' }]);

  const msg = build.someip({ serviceId: 1, methodId: 2, protoVersion: 2 }, Uint8Array.from([9]));
  msg[7] = 20;
  r = run(msg);
  assert.deepEqual(r.d.warnings, [
    { code: 'malformed', layer: 'someip', detail: 'length field 20, message 17' },
    { code: 'malformed', layer: 'someip', detail: 'protocol version 2' },
  ]);

  r = run(build.someip({ serviceId: 0xffff, methodId: 0x8100 }, Uint8Array.from([0, 0, 0])));
  assert.equal(r.info, 'SOME/IP-SD [Malformed]');
  assert.equal(r.d.warnings[0].detail, 'SD header needs 8 bytes');
  assert.equal(countLayers(r.d, 'someipsd'), 1);

  r = run(build.someip({ serviceId: 0xffff, methodId: 0x8100 }, bytes([0, 0, 0, 0], be32(32), new Uint8Array(16))));
  assert.equal(r.info, 'SOME/IP-SD [Malformed]');
  assert.equal(r.d.warnings[0].detail, 'entries length 32 exceeds message');

  r = run(build.someip({ serviceId: 0xffff, methodId: 0x8100 }, bytes([0, 0, 0, 0], be32(20), [0x01, 0, 0, 0, 0, 1, 0, 1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0])));
  assert.equal(r.info, 'SOME/IP-SD OfferService 0x0001.1 ttl=1');
  assert.deepEqual(codes(r.d), ['malformed']);
  assert.equal(r.d.warnings[0].detail, 'entries length 20 not a multiple of 16');

  r = run(build.someip({ serviceId: 0xffff, methodId: 0x8100 }, bytes([0, 0, 0, 0], be32(0), be32(99), [1, 2])));
  assert.equal(r.d.warnings[0].detail, 'options length 99 exceeds message');

  r = run(build.someip({ serviceId: 0xffff, methodId: 0x8100 }, bytes([0, 0, 0, 0], be32(0), be32(5), [0, 9, 0x04, 0, 1])));
  assert.equal(r.d.warnings[0].detail, 'option length 9 exceeds options array');
});

test('SOME/IP frameLen and looksLike', () => {
  assert.deepEqual(someip.frameLen(new Uint8Array(7)), { len: null });
  assert.deepEqual(someip.frameLen(new Uint8Array(8)), { error: 'SOME/IP length below 8' });
  assert.deepEqual(someip.frameLen(sdOffer()), { len: sdOffer().length });
  const req = build.someip({ serviceId: 1, methodId: 1, messageType: 0x00 });
  assert.ok(someip.looksLike(req));
  assert.ok(someip.looksLike(build.concat(req, req)));
  assert.ok(!someip.looksLike(new Uint8Array(0)));
  assert.ok(!someip.looksLike(req.subarray(0, 15)));
  assert.ok(!someip.looksLike(build.concat(req, Uint8Array.from([0]))), 'trailing junk');
  assert.ok(!someip.looksLike(build.someip({ serviceId: 1, methodId: 1, protoVersion: 2 })));
  assert.ok(!someip.looksLike(build.someip({ serviceId: 1, methodId: 1, messageType: 0x42 })));
  assert.ok(!someip.looksLike(readVinReq()));
  const many = build.concat(...Array.from({ length: someip.MAX_MSGS_PER_DATAGRAM + 1 }, () => req));
  assert.ok(!someip.looksLike(many), 'over the datagram cap');
  assert.ok(someip.looksLike(many.subarray(0, req.length * someip.MAX_MSGS_PER_DATAGRAM)));
});

test('SOME/IP datagram message cap and SD entry cap stay bounded', () => {
  const req = build.someip({ serviceId: 1, methodId: 1 });
  const many = build.concat(...Array.from({ length: someip.MAX_MSGS_PER_DATAGRAM + 2 }, () => req));
  const d = fresh(many);
  assert.equal(someip.decodeDatagram(d, many, loc(0, 0)).length, someip.MAX_MSGS_PER_DATAGRAM);
  assert.ok(d.warnings.some(w => w.code === 'limit_pdus' && w.detail === 'more than 64 messages'));
  assertBounded(d);

  // tests/limits.rs many_layers_and_fields_stay_bounded: 64 SD entries + junk options.
  const sd = [0xc0, 0, 0, 0, ...be32(64 * 16 + 16)];
  for (let i = 0; i < 65; i++) sd.push(0x01, 0, 0, 0, 0x12, 0x34, i >> 8, i & 0xff, 1, 0, 0, 3, 0, 0, 0, 1);
  sd.push(...be32(0));
  const p = bytes([0xff, 0xff, 0x81, 0x00], be32(8 + sd.length), [0, 0, 0, 1, 1, 1, 0x02, 0], sd);
  const s = fresh(p);
  someip.decodeDatagram(s, p, loc(0, 0));
  assertBounded(s);
  assert.equal(s.fieldValues('someipsd.entry.type').length, someip.MAX_SD_ENTRIES);
  assert.ok(codes(s).includes('limit_fields'));

  const opts = [];
  for (let i = 0; i < someip.MAX_SD_OPTIONS + 3; i++) opts.push(0, 0, 0x77);
  const o = build.someip({ serviceId: 0xffff, methodId: 0x8100 }, bytes([0, 0, 0, 0], be32(0), be32(opts.length), opts));
  const od = fresh(o);
  someip.decodeMsg(od, o, loc(0, 0), null);
  assert.equal(od.fieldValues('someipsd.option.type').length, someip.MAX_SD_OPTIONS);
  assert.deepEqual(od.warnings, [{ code: 'limit_fields', layer: 'someipsd', detail: 'more than 64 options' }]);
});

// ---- fuzz (tests/fuzz.rs intent: no throw, caps respected) ----

const DECODERS = [
  ['doip.decode', (d, b) => doip.decode(d, b, loc(0, 0), 1n)],
  ['doip.decodeDatagram', (d, b) => doip.decodeDatagram(d, b, loc(0, 0))],
  ['uds.decode', (d, b) => uds.decode(d, b, loc(0, 0))],
  ['someip.decodeMsg', (d, b) => someip.decodeMsg(d, b, loc(0, 0), null)],
  ['someip.decodeDatagram', (d, b) => someip.decodeDatagram(d, b, loc(0, 0))],
];

function fuzzOne(input) {
  doip.frameLen(input);
  someip.frameLen(input);
  someip.looksLike(input);
  for (const [, run] of DECODERS) {
    const d = fresh(input);
    const out = run(d, input);
    assert.ok(typeof out === 'string' || (Array.isArray(out) && out.every(s => typeof s === 'string')));
    assertBounded(d);
    // Every highlighted range lies inside the input.
    for (const layer of d.layers) {
      for (const p of [layer.pos, ...layer.fields.map(f => f.pos)]) {
        if (p) assert.ok(p.buf === 0 && p.off + p.len <= input.length, `${layer.name} pos ${JSON.stringify(p)}`);
      }
    }
  }
}

test('random bytes never throw', () => {
  const rng = new Rng(0x9E3779B97F4A7C15n);
  for (let i = 0; i < 5000; i++) {
    const input = rng.bytes(rng.below(200));
    // Make a third of the inputs look like DoIP or SOME/IP-SD so the decoders get past the header.
    const pick = rng.below(3);
    if (pick === 1 && input.length >= 8) { input[0] = 2; input[1] = 0xfd; }
    if (pick === 2 && input.length >= 16) { input[0] = 0xff; input[1] = 0xff; input[2] = 0x81; input[3] = 0; input[12] = 1; }
    fuzzOne(input);
  }
});

test('mutated fixtures never throw', () => {
  const seeds = [announcement(), routingReq(), routingResp(), readVinReq(), readVinResp(), nrcResp(), sdOffer(),
    build.concat(routingReq(), readVinReq())];
  const rng = new Rng(0xD1B54A32D192ED03n);
  for (let i = 0; i < 5000; i++) {
    let f = Uint8Array.from(seeds[rng.below(seeds.length)]);
    const flips = 1 + rng.below(6);
    for (let k = 0; k < flips && f.length; k++) f[rng.below(f.length)] ^= 1 << rng.below(8);
    if (rng.below(10) === 0) f = f.subarray(0, rng.below(f.length + 1));
    fuzzOne(f);
  }
});
