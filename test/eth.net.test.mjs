// eth decoder: link/network/transport, TCP/UDP streams, limits and deterministic fuzz.
// Ports loom-eth-decode tests/decode.rs, tcp_rel.rs, udp_stream.rs, limits.rs and fuzz.rs.
import assert from 'node:assert/strict';
import test from 'node:test';

import { concat } from '../src/eth/build.mjs';
import {
  decode, Decoded, FIELDS, fieldDef, frameMeta, LIMITS, LINKTYPE, MAX_FIELDS, MAX_FRAME_BYTES, MAX_LAYERS,
  MAX_STREAM_BUFFERED_BYTES, MAX_STREAMS, MAX_TOTAL_BUFFERED_BYTES, MAX_UDP_CONVERSATIONS, MAX_WARNINGS, PORTS,
  STREAM_IDLE_NS, StreamTable, V,
} from '../src/eth/index.mjs';
import {
  announcement, arpRequest, countLayers, dec, ECU, firstU, flags, icmpEcho, meta, nrcResp, nullLoopback, readVinReq,
  readVinResp, Rng, rngReference, routingReq, routingResp, sdOffer, TESTER, tcp4, tcp4Ports, udp4, udp4Vlan, udp6,
  values,
} from './eth-fixtures.mjs';

const hasWarning = (d, code) => d.warnings.some(w => w.code === code);
const layer = (d, name, nth = 0) => d.layers.filter(l => l.name === name)[nth];

function assertRegistered(d) {
  for (const l of d.layers) {
    assert.ok(fieldDef(l.name), `layer ${l.name} not a registered protocol`);
    for (const f of l.fields) assert.ok(fieldDef(f.name), `field ${f.name} not in registry`);
  }
}

// ---- decode.rs ----

test('vehicle announcement over UDP', () => {
  const t = new StreamTable();
  const d = dec(t, 1, udp4(ECU, [255, 255, 255, 255], 13400, 13400, announcement()));
  assertRegistered(d);
  assert.equal(d.summary.proto, 'DoIP');
  assert.equal(d.summary.info, 'Vehicle announcement (0x0004) VIN=LOOM0000000000001 LA=0x1000');
  assert.equal(firstU(d, 'doip.type'), 4n);
  assert.equal(firstU(d, 'doip.payload_type'), 4n, 'alias');
  assert.deepEqual(values(d, 'doip.vin'), ['LOOM0000000000001']);
  assert.equal(firstU(d, 'doip.further_action'), 0n);
  assert.equal(firstU(d, 'doip.futher_action'), 0n, 'old Wireshark spelling');
  assert.equal(d.summary.src, '192.0.2.10');
  assert.deepEqual(d.warnings, []);
});

test('routing activation and UDS over TCP', () => {
  const t = new StreamTable();
  const a = { ack: 1 };
  const syn = dec(t, 1, tcp4(true, 1000, { syn: true }, []));
  assert.equal(syn.summary.info, '50000 → 13400 [SYN] Seq=0 Win=65535 Len=0');
  const sa = dec(t, 2, tcp4(false, 5000, { syn: true, ack: 1001 }, []));
  assert.equal(sa.summary.info, '13400 → 50000 [SYN, ACK] Seq=0 Ack=1 Win=65535 Len=0');

  const rr = routingReq();
  let d = dec(t, 3, tcp4(true, 1001, { ...a, ack: 5001 }, rr));
  assertRegistered(d);
  assert.equal(d.summary.info, 'Routing activation request (0x0005) SA=0x0E00 type=0x00');
  assert.equal(firstU(d, 'tcp.stream'), 0n);
  assert.equal(firstU(d, 'tcp.seq'), 1n);

  const rs = routingResp();
  d = dec(t, 4, tcp4(false, 5001, { ack: 1001 + rr.length }, rs));
  assert.equal(d.summary.info, 'Routing activation response (0x0006) SA=0x0E00 code=0x10 OK');
  assert.equal(firstU(d, 'doip.response_code'), 0x10n);

  const rq = readVinReq();
  const seqC = 1001 + rr.length;
  d = dec(t, 5, tcp4(true, seqC, a, rq));
  assert.equal(d.summary.proto, 'DoIP/UDS');
  assert.equal(d.summary.info, 'Diag 0x0E00→0x1000 22 F1 90 ReadDataByIdentifier');
  assert.equal(firstU(d, 'uds.sid'), 0x22n);
  assert.equal(firstU(d, 'uds.did'), 0xf190n);
  assert.equal(firstU(d, 'doip.source_address'), 0x0e00n);
  // Positions point into the frame (PDU fully inside this segment).
  const pos = layer(d, 'doip').pos;
  assert.equal(pos.buf, 0);
  assert.deepEqual(d.bytesAt(pos), rq);

  const rp = readVinResp();
  d = dec(t, 6, tcp4(false, 5001 + rs.length, a, rp));
  assert.equal(d.summary.info, 'Diag 0x1000→0x0E00 62 F1 90 "LOOM0000000000001"');
  assert.deepEqual(values(d, 'uds.reply'), ['true']);

  d = dec(t, 7, tcp4(false, 5001 + rs.length + rp.length, a, nrcResp()));
  assert.equal(d.summary.info, 'Diag 0x1000→0x0E00 7F 22 31 NRC requestOutOfRange');
  assert.equal(firstU(d, 'uds.nrc'), 0x31n);
  assert.equal(firstU(d, 'uds.err.code'), 0x31n, 'alias');
  assert.equal(firstU(d, 'uds.err.sid'), 0x22n);
});

test('VLAN SOME/IP-SD offer', () => {
  const t = new StreamTable();
  const d = dec(t, 1, udp4Vlan(42, [192, 0, 2, 2], [224, 244, 224, 245], 30490, 30490, sdOffer()));
  assertRegistered(d);
  assert.equal(d.summary.proto, 'SOME/IP-SD');
  assert.equal(d.summary.info, 'SOME/IP-SD OfferService 0x1234.1 ttl=3');
  assert.equal(firstU(d, 'vlan.id'), 42n);
  assert.equal(firstU(d, 'someipsd.entry.serviceid'), 0x1234n);
  assert.equal(firstU(d, 'someipsd.entry.service_id'), 0x1234n, 'alias');
  assert.equal(firstU(d, 'someip.serviceid'), 0xffffn);
  assert.deepEqual(values(d, 'someipsd.option.ipv4'), ['192.0.2.2']);
  assert.equal(firstU(d, 'someipsd.option.port'), 0x7724n);
  assert.deepEqual(d.warnings, []);
});

test('ARP, ICMP and IPv6', () => {
  const t = new StreamTable();
  let d = dec(t, 1, arpRequest());
  assertRegistered(d);
  assert.equal(d.summary.proto, 'ARP');
  assert.equal(d.summary.info, 'Who has 192.0.2.10? Tell 192.0.2.1');
  assert.equal(firstU(d, 'arp.opcode'), 1n);

  d = dec(t, 2, icmpEcho());
  assertRegistered(d);
  assert.equal(d.summary.proto, 'ICMP');
  assert.equal(d.summary.info, 'Echo (ping) request id=0x1234, seq=7');

  d = dec(t, 3, udp6(routingReq()));
  assertRegistered(d);
  assert.equal(d.summary.proto, 'DoIP');
  assert.deepEqual(values(d, 'ipv6.addr'), ['fd00::1', 'fd00::2']);
  assert.deepEqual(values(d, 'udp.port'), ['40000', '13400']);
});

test('loopback, raw and SLL linktypes', () => {
  const eth = udp4(TESTER, ECU, 40000, 13400, routingReq());
  const t = new StreamTable();
  let d = decode(LINKTYPE.NULL, nullLoopback(eth), meta(1, 0), t);
  assertRegistered(d);
  assert.equal(firstU(d, 'null.family'), 2n);
  assert.equal(d.summary.proto, 'DoIP');

  const raw = eth.slice(14);
  d = decode(LINKTYPE.RAW, raw, meta(2, 0), t);
  assert.equal(d.summary.proto, 'DoIP');
  d = decode(LINKTYPE.IPV4, raw, meta(3, 0), t);
  assert.equal(d.summary.proto, 'DoIP');

  const sll = concat(Uint8Array.from([0, 0, 0, 1, 0, 6, 2, 0, 0, 0, 0, 1, 0, 0, 0x08, 0x00]), raw);
  d = decode(LINKTYPE.LINUX_SLL, sll, meta(4, 0), t);
  assertRegistered(d);
  assert.equal(firstU(d, 'sll.etype'), 0x0800n);
  assert.equal(d.summary.proto, 'DoIP');

  d = decode(999, raw, meta(5, 0), t);
  assert.equal(d.warnings[0]?.code, 'unknown_linktype');
  assert.ok(d.hasProtocol('frame'));
});

test('TCP PDU split over three segments', () => {
  const t = new StreamTable();
  const pdu = readVinResp();
  const a = Math.floor(pdu.length / 3), b = Math.floor((2 * pdu.length) / 3);
  const fl = { ack: 1 };
  const s1 = dec(t, 10, tcp4(false, 7000, fl, pdu.subarray(0, a)));
  assert.ok(!s1.hasProtocol('doip'));
  assert.ok(s1.summary.info.endsWith('[TCP segment of a reassembled PDU]'), s1.summary.info);
  const s2 = dec(t, 11, tcp4(false, 7000 + a, fl, pdu.subarray(a, b)));
  assert.ok(!s2.hasProtocol('doip'));
  const s3 = dec(t, 12, tcp4(false, 7000 + b, fl, pdu.subarray(b)));
  assertRegistered(s3);
  assert.equal(countLayers(s3, 'doip'), 1);
  assert.equal(firstU(s3, 'loom.pdu_first_seq'), 10n);
  assert.equal(s3.summary.info, 'Diag 0x1000→0x0E00 62 F1 90 "LOOM0000000000001"');
  const pos = layer(s3, 'doip').pos;
  assert.notEqual(pos.buf, 0, 'reassembled PDU lives in its own buffer');
  assert.deepEqual(s3.bytesAt(pos), pdu);
});

test('TCP two PDUs in one segment', () => {
  const t = new StreamTable();
  const two = concat(routingReq(), readVinReq());
  const d = dec(t, 1, tcp4(true, 100, { ack: 1 }, two));
  assert.equal(countLayers(d, 'doip'), 2);
  assert.equal(countLayers(d, 'uds'), 1);
  assert.equal(d.summary.info,
    'Routing activation request (0x0005) SA=0x0E00 type=0x00; Diag 0x0E00→0x1000 22 F1 90 ReadDataByIdentifier');
  assert.equal(layer(d, 'doip', 1).pos?.buf, 0);
  assert.deepEqual(values(d, 'doip.type'), ['5', '32769']);
});

test('TCP out of order and retransmission', () => {
  const t = new StreamTable();
  const pdu = readVinResp();
  const h = Math.floor(pdu.length / 2);
  const fl = { ack: 1 };
  // Establish the next expected seq with an empty ACK, then deliver the second half first.
  dec(t, 1, tcp4(false, 9000, fl, []));
  const late = dec(t, 2, tcp4(false, 9000 + h, fl, pdu.subarray(h)));
  assert.deepEqual(values(late, 'tcp.analysis.lost_segment'), ['true']);
  assert.ok(!late.hasProtocol('doip'));
  const fill = dec(t, 3, tcp4(false, 9000, fl, pdu.subarray(0, h)));
  assert.deepEqual(values(fill, 'tcp.analysis.out_of_order'), ['true']);
  assert.equal(countLayers(fill, 'doip'), 1);
  assert.equal(firstU(fill, 'loom.pdu_first_seq'), null, 'first byte arrived in this packet');
  const re = dec(t, 4, tcp4(false, 9000, fl, pdu.subarray(0, h)));
  assert.deepEqual(values(re, 'tcp.analysis.retransmission'), ['true']);
  assert.ok(re.summary.info.startsWith('[TCP Retransmission] '), re.summary.info);
  assert.ok(!re.hasProtocol('doip'));
  // Overlap: re-sent bytes plus new PDU — only the new part is used.
  const more = concat(pdu.subarray(h), routingReq());
  const ov = dec(t, 5, tcp4(false, 9000 + h, fl, more));
  assert.equal(countLayers(ov, 'doip'), 1);
  assert.equal(firstU(ov, 'doip.type'), 5n);
});

test('new SYN after reset gets a new stream number', () => {
  const t = new StreamTable();
  const a = dec(t, 1, tcp4(true, 100, { syn: true }, []));
  dec(t, 2, tcp4(true, 101, { rst: true }, []));
  const b = dec(t, 3, tcp4(true, 500, { syn: true }, []));
  assert.equal(firstU(a, 'tcp.stream'), 0n);
  assert.equal(firstU(b, 'tcp.stream'), 1n);
});

test('meta fields and tree shape', () => {
  // The JSON half of the Rust test (CompactLayers / serde tree) belongs to json.mjs, not ported here.
  const t = new StreamTable();
  const m = frameMeta({ seq: 41240n, tsNs: 5n, dir: 'tx', origin: 'agent', requestId: 't-000418' });
  const d = decode(LINKTYPE.ETHERNET, tcp4(true, 1, { ack: 1 }, readVinReq()), m, t);
  assert.deepEqual(values(d, 'loom.origin'), ['agent']);
  assert.deepEqual(values(d, 'loom.request_id'), ['t-000418']);
  assert.deepEqual(values(d, 'loom.dir'), ['tx']);
  assert.deepEqual(values(d, 'loom.seq'), ['41240']);
  assert.deepEqual(values(d, 'ip.addr'), ['192.0.2.1', '192.0.2.10']);
  const proto = d.fieldValues('doip');
  assert.equal(proto.length, 1);
  assert.deepEqual(proto[0], V.bytes(readVinReq()));
  const tcpFields = layer(d, 'tcp').fields;
  const at = tcpFields.findIndex(f => f.name === 'tcp.flags');
  assert.deepEqual(tcpFields.slice(at + 1, at + 7).map(f => [f.name, f.depth]),
    ['fin', 'syn', 'reset', 'push', 'ack', 'urg'].map(n => [`tcp.flags.${n}`, 1]));
  assert.equal(layer(d, 'tcp').pos.off, 34);
  // Defaults: origin falls back to "device", no dir / request id.
  const plain = dec(new StreamTable(), 1, icmpEcho());
  assert.deepEqual(values(plain, 'loom.origin'), ['device']);
  assert.deepEqual(values(plain, 'loom.dir'), []);
});

test('registry is consistent', () => {
  FIELDS.forEach((f, i) => {
    assert.ok(FIELDS.slice(i + 1).every(g => g.name !== f.name), `duplicate ${f.name}`);
    for (const a of f.aliases) assert.equal(fieldDef(a)?.name, f.name, `alias ${a}`);
    for (const u of f.union) assert.ok(fieldDef(u), `union member ${u}`);
    if (f.name.includes('.')) assert.ok(fieldDef(f.name.split('.')[0]), `protocol of ${f.name}`);
  });
});

// ---- tcp_rel.rs ----

const C = 50000;
const S = 40500; // no app protocol: plain TCP
const C_ISN = 1000;
const S_ISN = 5000;
const rel = (seqFromSyn, ackFromSyn) => ({ seqFromSyn, ackFromSyn });

/** Full handshake + data: client 15 B, server 17 B, client 32 B. */
const flow = () => [
  tcp4Ports(true, C, S, C_ISN, { syn: true }, []),
  tcp4Ports(false, C, S, S_ISN, { syn: true, ack: C_ISN + 1 }, []),
  tcp4Ports(true, C, S, C_ISN + 1, { ack: S_ISN + 1 }, []),
  tcp4Ports(true, C, S, C_ISN + 1, { ack: S_ISN + 1 }, new Uint8Array(15).fill(0xaa)),
  tcp4Ports(false, C, S, S_ISN + 1, { ack: C_ISN + 16 }, new Uint8Array(17).fill(0xbb)),
  tcp4Ports(true, C, S, C_ISN + 16, { ack: S_ISN + 18 }, new Uint8Array(32).fill(0xcc)),
];

test('tcp_rel: full context marks every number SYN based', () => {
  const t = new StreamTable();
  const d = flow().map((fr, i) => dec(t, i + 1, fr));
  // SYN: seq from its own SYN, no ack field.
  assert.deepEqual(d[0].tcpRel, rel(true, false));
  assert.equal(firstU(d[0], 'tcp.ack'), null);
  // SYN-ACK: own SYN + client SYN seen.
  assert.deepEqual(d[1].tcpRel, rel(true, true));
  for (const x of d.slice(2)) assert.deepEqual(x.tcpRel, rel(true, true));
  assert.equal(firstU(d[5], 'tcp.seq'), 16n);
  assert.equal(firstU(d[5], 'tcp.ack'), 18n);
  assert.equal(firstU(d[5], 'tcp.seq_raw'), BigInt(C_ISN + 16));
});

test('tcp_rel: mid-stream start is not SYN based and values are unchanged', () => {
  // Decoding starts at the 4th packet (as a show of one packet, or a capture started mid-stream).
  const f = flow();
  const t = new StreamTable();
  const a = dec(t, 4, f[3]);
  assert.deepEqual(a.tcpRel, rel(false, false));
  // Pre-C1 numbers are kept for the list path: first seen − 1 → relative 1; no ack base → no tcp.ack.
  assert.equal(firstU(a, 'tcp.seq'), 1n);
  assert.equal(firstU(a, 'tcp.ack'), null);
  const b = dec(t, 5, f[4]);
  // Server direction first seen here; client's base is first-seen too → ack not SYN based.
  assert.deepEqual(b.tcpRel, rel(false, false));
  assert.equal(firstU(b, 'tcp.ack'), 16n, "ack relative to the client's first-seen base");
  const c = dec(t, 6, f[5]);
  assert.deepEqual(c.tcpRel, rel(false, false));
});

test('tcp_rel: only one direction SYN seen', () => {
  // Server SYN-ACK seen, client SYN not (capture started between them).
  const f = flow();
  const t = new StreamTable();
  const sa = dec(t, 2, f[1]);
  assert.deepEqual(sa.tcpRel, rel(true, false), 'client ISN unknown → ack not SYN based (and absent)');
  const c = dec(t, 3, f[2]);
  assert.deepEqual(c.tcpRel, rel(false, true), 'client seq first-seen; ack relative to the seen server SYN');
  assert.equal(firstU(c, 'tcp.ack'), 1n);
});

test('tcp_rel: new generation after FIN restarts from its own SYN', () => {
  const t = new StreamTable();
  flow().forEach((fr, i) => dec(t, i + 1, fr));
  dec(t, 7, tcp4Ports(true, C, S, C_ISN + 48, { fin: true, ack: S_ISN + 18 }, []));
  dec(t, 8, tcp4Ports(false, C, S, S_ISN + 18, { fin: true, ack: C_ISN + 49 }, []));
  // Reused 4-tuple, new SYN with another ISN: new stream, SYN based again.
  const n = dec(t, 9, tcp4Ports(true, C, S, 9000, { syn: true }, []));
  assert.deepEqual(n.tcpRel, rel(true, false));
  assert.equal(firstU(n, 'tcp.stream'), 1n);
  const d = dec(t, 10, tcp4Ports(true, C, S, 9001, { ack: 1 }, [0xdd, 0xdd, 0xdd]));
  assert.deepEqual(d.tcpRel, rel(true, false), 'server of the new generation not seen');
  assert.equal(firstU(d, 'tcp.seq'), 1n);
});

test('tcp_rel: non-TCP packets have no tcpRel', () => {
  const t = new StreamTable();
  const u = dec(t, 1, udp4(TESTER, ECU, 40000, 65201, [0x78]));
  assert.equal(u.tcpRel, null);
});

// ---- udp_stream.rs ----

const ascii = s => new TextEncoder().encode(s);
const decodeAt = (t, seq, ts, frame) => decode(LINKTYPE.ETHERNET, frame, meta(seq, ts), t);

test('udp.stream is registered like Wireshark', () => {
  assert.equal(fieldDef('udp.stream')?.desc, 'Stream index');
});

test('udp.stream: both directions share one number and new pairs count up from zero', () => {
  const t = new StreamTable();
  const req = dec(t, 1, udp4(TESTER, ECU, 40000, 65201, ascii('ping')));
  const resp = dec(t, 2, udp4(ECU, TESTER, 65201, 40000, ascii('pong')));
  const otherPort = dec(t, 3, udp4(TESTER, ECU, 40001, 65201, ascii('ping')));
  const again = dec(t, 4, udp4(TESTER, ECU, 40000, 65201, ascii('ping2')));
  assert.equal(firstU(req, 'udp.stream'), 0n);
  assert.equal(firstU(resp, 'udp.stream'), 0n, 'reverse direction = same conversation');
  assert.equal(firstU(otherPort, 'udp.stream'), 1n);
  assert.equal(firstU(again, 'udp.stream'), 0n);
  // VLAN is part of the key; TCP numbering is a separate index space.
  const vlan = dec(t, 5, udp4Vlan(7, TESTER, ECU, 40000, 65201, ascii('ping')));
  assert.equal(firstU(vlan, 'udp.stream'), 2n);
  const tcp = dec(t, 6, tcp4(true, 1000, {}, []));
  assert.equal(firstU(tcp, 'tcp.stream'), 0n);
  assert.equal(firstU(tcp, 'udp.stream'), null);
  // DoIP / SOME/IP over UDP still decode and also carry the conversation index.
  const doip = dec(t, 7, udp4(TESTER, ECU, 50000, 13400, readVinReq()));
  assert.ok(countLayers(doip, 'doip') >= 1);
  assert.equal(firstU(doip, 'udp.stream'), 3n);
});

test('udp.stream: malformed length still numbered and no throw on IPv6', () => {
  const t = new StreamTable();
  const f = udp4(TESTER, ECU, 1, 2, ascii('abcd'));
  // UDP length field below 8 (bytes 38..40 of Ethernet+IPv4+UDP)
  f[38] = 0;
  f[39] = 4;
  const d = dec(t, 1, f);
  assert.equal(firstU(d, 'udp.stream'), 0n);
  assert.ok(hasWarning(d, 'malformed'));
  const v6 = dec(t, 2, udp6(ascii('x')));
  assert.equal(firstU(v6, 'udp.stream'), 1n);
});

test('udp.stream: table is bounded, idle first then LRU with warning', () => {
  const t = new StreamTable();
  // Fill the table at t≈0.
  for (let i = 0; i < MAX_UDP_CONVERSATIONS; i++) {
    const d = decodeAt(t, i, 1000 + i, udp4(TESTER, ECU, 1000 + i, 9, ascii('x')));
    assert.equal(firstU(d, 'udp.stream'), BigInt(i));
  }
  // Keep conversation 0 recent; the others go idle.
  const recent = STREAM_IDLE_NS + 10_000n;
  decodeAt(t, 5000, recent, udp4(TESTER, ECU, 1000, 9, ascii('x')));
  // Full + idle ones exist → idle eviction, no warning, new number.
  let d = decodeAt(t, 5001, recent + 1n, udp4(TESTER, ECU, 60000, 9, ascii('x')));
  assert.equal(firstU(d, 'udp.stream'), BigInt(MAX_UDP_CONVERSATIONS));
  assert.ok(!hasWarning(d, 'udp_conversation_evicted'));
  assert.equal(t.udpEvicted(), MAX_UDP_CONVERSATIONS - 1);
  // The kept conversation keeps its number.
  d = decodeAt(t, 5002, recent + 2n, udp4(TESTER, ECU, 1000, 9, ascii('x')));
  assert.equal(firstU(d, 'udp.stream'), 0n);
  // Refill to the cap with fresh (non-idle) conversations (2 live now: #0 and the newcomer),
  // then one more → no idle entry left → LRU eviction + warning.
  for (let i = 0; i < MAX_UDP_CONVERSATIONS - 2; i++) {
    decodeAt(t, 6000 + i, recent + 3n, udp4(TESTER, ECU, 20000 + i, 9, ascii('x')));
  }
  d = decodeAt(t, 9000, recent + 5n, udp4(TESTER, ECU, 65000, 9, ascii('x')));
  const w = d.warnings.filter(x => x.code === 'udp_conversation_evicted');
  assert.equal(w.length, 1, JSON.stringify(d.warnings));
  assert.ok(w[0].detail.includes(`table full (${MAX_UDP_CONVERSATIONS})`), w[0].detail);
  // LRU = smallest lastTs: the idle-eviction newcomer (#1024, seen at recent+1); #0 was refreshed at recent+2.
  assert.ok(w[0].detail.includes(`evicted udp stream ${MAX_UDP_CONVERSATIONS}`), w[0].detail);
  assert.equal(t.udpEvicted(), MAX_UDP_CONVERSATIONS);
});

// ---- limits.rs ----

test('limits: stream 1025 evicts the LRU', () => {
  const t = new StreamTable();
  let last = null;
  for (let i = 0; i <= MAX_STREAMS; i++) {
    const f = tcp4Ports(true, 10_000 + i, 13400, 1, { syn: true }, []);
    // Same timestamp for all: nothing is idle, so the 1025th must evict the LRU.
    last = decode(LINKTYPE.ETHERNET, f, meta(i, 1000), t);
  }
  assert.ok(hasWarning(last, 'stream_evicted'), JSON.stringify(last.warnings));
  assert.equal(t.len(), MAX_STREAMS);
  assert.equal(t.evicted(), 1);
  assert.equal(firstU(last, 'tcp.stream'), BigInt(MAX_STREAMS));
});

test('limits: idle streams are evicted by timestamp', () => {
  const t = new StreamTable();
  decode(LINKTYPE.ETHERNET, tcp4Ports(true, 1111, 13400, 1, { syn: true }, []), meta(1, 0), t);
  decode(LINKTYPE.ETHERNET, tcp4Ports(true, 2222, 13400, 1, { syn: true }, []), meta(2, STREAM_IDLE_NS + 1n), t);
  assert.equal(t.len(), 1);
  assert.equal(t.evicted(), 1);
});

test('limits: PDU over cap is truncated', () => {
  const t = new StreamTable();
  // Header claims 1 MiB + 1 payload bytes.
  const hdr = concat(Uint8Array.from([2, 0xfd, 0x80, 0x01, 0x00, 0x10, 0x00, 0x01]), new Uint8Array(64));
  let d = dec(t, 1, tcp4(true, 1, { ack: 1 }, hdr));
  assert.ok(hasWarning(d, 'reassembly_truncated'), JSON.stringify(d.warnings));
  assert.equal(t.bufferedBytes(), 0);
  // Later segments of that direction are not app-decoded, but the packet still decodes.
  d = dec(t, 2, tcp4(true, 1 + hdr.length, { ack: 1 }, routingReq()));
  assert.ok(!d.hasProtocol('doip'));
  assert.ok(d.hasProtocol('tcp'));
});

test('limits: out-of-order bytes over 4 MiB are truncated', () => {
  const t = new StreamTable();
  const fl = { ack: 1 };
  // Start the stream with a partial header so the direction is in app mode.
  dec(t, 1, tcp4(true, 1, fl, [2, 0xfd]));
  const chunk = new Uint8Array(60_000).fill(0xaa);
  let truncated = false;
  for (let i = 0; i < 200; i++) {
    // Each segment is ahead of the hole at seq 3 and adjacent to the previous one.
    const d = dec(t, 2 + i, tcp4(true, 1000 + i * 60_000, fl, chunk));
    assert.ok(t.bufferedBytes() <= MAX_STREAM_BUFFERED_BYTES, `buffered ${t.bufferedBytes()}`);
    if (hasWarning(d, 'reassembly_truncated')) {
      truncated = true;
      break;
    }
  }
  assert.ok(truncated, 'cap never hit');
  assert.equal(t.bufferedBytes(), 0);
});

test('limits: many layers and fields stay bounded', () => {
  // 64 SD entries + junk options: fields stay under MAX_FIELDS, warnings under MAX_WARNINGS.
  const parts = [[0xc0, 0, 0, 0], u32(64 * 16 + 16)];
  for (let i = 0; i < 65; i++) parts.push([0x01, 0, 0, 0, 0x12, 0x34, i >> 8, i & 0xff, 1, 0, 0, 3, 0, 0, 0, 1]);
  parts.push(u32(0));
  const sd = Uint8Array.from(parts.flat());
  const p = Uint8Array.from([0xff, 0xff, 0x81, 0x00, ...u32(8 + sd.length), 0, 0, 0, 1, 1, 1, 0x02, 0, ...sd]);
  const t = new StreamTable();
  const d = dec(t, 1, udp4(TESTER, ECU, 30490, 30490, p));
  const n = d.layers.reduce((sum, l) => sum + l.fields.length, 0);
  assert.ok(n <= MAX_FIELDS);
  assert.ok(d.warnings.length <= MAX_WARNINGS);
  assert.ok(hasWarning(d, 'limit_fields'));
});

test('limits: huge frame is cut, not throwing', () => {
  const t = new StreamTable();
  const d = decode(LINKTYPE.ETHERNET, new Uint8Array(MAX_FRAME_BYTES + 10), frameMeta(), t);
  assert.ok(hasWarning(d, 'frame_too_large'));
  assert.equal(d.frame().length, MAX_FRAME_BYTES);
  assert.equal(d.summary.len, MAX_FRAME_BYTES, 'wire length = kept bytes when origLen is unknown');
});

function u32(n) { return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]; }

// ---- fuzz.rs (deterministic) ----

const LINKTYPES = [LINKTYPE.ETHERNET, LINKTYPE.NULL, LINKTYPE.LOOP, LINKTYPE.RAW, LINKTYPE.LINUX_SLL, LINKTYPE.IPV4,
  LINKTYPE.IPV6, 7];

function check(d, t) {
  assert.ok(d.layers.length <= MAX_LAYERS);
  assert.ok(d.layers.reduce((sum, l) => sum + l.fields.length, 0) <= MAX_FIELDS);
  assert.ok(d.warnings.length <= MAX_WARNINGS);
  assert.ok(t.len() <= MAX_STREAMS);
  assert.ok(t.bufferedBytes() <= MAX_TOTAL_BUFFERED_BYTES);
}

test('fuzz: Rng matches the Rust xorshift64*', () => {
  for (const seed of [0x9e37_79b9_7f4a_7c15n, 0xd1b5_4a32_d192_ed03n, 42n]) {
    const r = new Rng(seed);
    assert.deepEqual(Array.from({ length: 64 }, () => r.next()), rngReference(seed, 64));
  }
});

test('fuzz: random bytes 100k', () => {
  const rng = new Rng(0x9e37_79b9_7f4a_7c15n);
  const t = new StreamTable();
  for (let i = 0; i < 100_000; i++) {
    const frame = rng.bytes(rng.below(200));
    const lt = LINKTYPES[rng.below(LINKTYPES.length)];
    check(decode(lt, frame, meta(i, i * 1000), t), t);
  }
});

test('fuzz: mutated fixtures 100k', () => {
  const seeds = [
    udp4(ECU, [255, 255, 255, 255], 13400, 13400, announcement()),
    tcp4(true, 1, { ack: 1 }, readVinReq()),
    tcp4(false, 1, { ack: 1 }, readVinResp()),
    udp4Vlan(42, [192, 0, 2, 2], [224, 244, 224, 245], 30490, 30490, sdOffer()),
    arpRequest(),
    icmpEcho(),
    udp6(routingReq()),
  ];
  const rng = new Rng(0xd1b5_4a32_d192_ed03n);
  const t = new StreamTable();
  for (let i = 0; i < 100_000; i++) {
    let f = seeds[rng.below(seeds.length)].slice();
    const flips = 1 + rng.below(6);
    for (let k = 0; k < flips && f.length; k++) {
      const at = rng.below(f.length);
      f[at] ^= 1 << rng.below(8);
    }
    if (rng.below(10) === 0) f = f.slice(0, rng.below(f.length + 1));
    check(decode(LINKTYPE.ETHERNET, f, meta(i, i * 1000), t), t);
  }
});

test('fuzz: random TCP stream payloads', () => {
  // Random segments on DoIP ports with random seq: exercises reassembly gap/desync paths.
  const rng = new Rng(42n);
  const t = new StreamTable();
  for (let i = 0; i < 20_000; i++) {
    const payload = rng.bytes(rng.below(300));
    if (rng.below(3) === 0 && payload.length >= 8) {
      payload[0] = 2;
      payload[1] = 0xfd;
    }
    const seq = rng.nextU32();
    const port = 50_000 + rng.below(4);
    // Rust evaluates the struct fields in source order: ack, syn, rst, fin.
    const fl = flags({ ack: 1, syn: rng.below(50) === 0, rst: rng.below(80) === 0, fin: rng.below(80) === 0 });
    const f = tcp4Ports(rng.below(2) === 0, port, 13400, seq, fl, payload);
    check(decode(LINKTYPE.ETHERNET, f, meta(i, i * 10_000), t), t);
  }
});

// ---- JS port extras: etherparse checks, IPv6 extension chain, API shape ----

test('index exports limits, ports and linktypes', () => {
  assert.deepEqual(PORTS, { DOIP_PORT: 13400, SOMEIP_SD_PORT: 30490 });
  assert.equal(LIMITS.MAX_VLAN_TAGS, 4);
  assert.deepEqual(LINKTYPE, { NULL: 0, ETHERNET: 1, RAW: 101, LOOP: 108, LINUX_SLL: 113, IPV4: 228, IPV6: 229 });
  const d = decode(LINKTYPE.ETHERNET, new Uint8Array(10), frameMeta(), new StreamTable());
  assert.ok(d instanceof Decoded);
  assert.ok(d.warnings.length > 0); // too short for Ethernet: warning, no throw
});

test('etherparse error texts become warning details', () => {
  const t = new StreamTable();
  let d = decode(LINKTYPE.ETHERNET, new Uint8Array(10), meta(1, 0), t);
  assert.deepEqual(d.warnings, [{ code: 'malformed', layer: 'eth', detail:
    'Ethernet 2 Header Error: Not enough data to decode \'Ethernet 2 header\'. 14 byte(s) would be required, but only 10 byte(s) are available based on the slice length.' }]);
  assert.equal(d.summary.info, '[Malformed Ethernet]');

  const raw = udp4(TESTER, ECU, 1, 2, [1]).slice(14);
  raw[0] = 0x44; // IHL 4
  d = decode(LINKTYPE.IPV4, raw, meta(2, 0), t);
  assert.equal(d.warnings[0].detail,
    'IPv4 Header Error: The \'internet header length\' value \'4\' present in the IPv4 header is smaller than the minimum size of an IPv4 header. The minimum allowed value is \'5\'.');
  assert.equal(d.summary.info, '[Malformed IPv4]');

  const sll = new Uint8Array(16);
  sll[1] = 9; // packet type 9
  d = decode(LINKTYPE.LINUX_SLL, sll, meta(3, 0), t);
  assert.equal(d.warnings[0].detail,
    'Linux cooked capture v1 (SLL) Header Error: Encountered \'9\' as the packet type, but its not supported.');
  sll[1] = 0;
  sll[3] = 0x20; // hardware type 32 (InfiniBand)
  d = decode(LINKTYPE.LINUX_SLL, sll, meta(4, 0), t);
  assert.equal(d.warnings[0].detail,
    'Linux cooked capture v1 (SLL)  Header Error:  Encountered \'32 (InfiniBand)\' as the ARP harware type, but its not supported.');
  sll[2] = 0x03; sll[3] = 0x38; // NETLINK (824): accepted, not an EtherType
  d = decode(LINKTYPE.LINUX_SLL, sll, meta(5, 0), t);
  assert.deepEqual(d.warnings, []);
  assert.equal(d.summary.info, 'Linux cooked protocol 0x0000');

  const tcp = tcp4(true, 1, { ack: 1 }, []);
  tcp[46] = 0x40; // data offset 4
  d = dec(t, 6, tcp);
  assert.equal(d.warnings[0].detail,
    'TCP Header Error: \'data offset\' too small (4). The \'data offset\' must be at least 5 so the data is not overlapping with the TCP header itself.');
});

test('IPv6 extension headers: skipped, fragments and errors', () => {
  const t = new StreamTable();
  const base = udp6(routingReq());
  const ip = base.slice(14, 54);
  const udpSeg = base.slice(54);
  const withExt = (nxt, ext) => {
    const h = ip.slice();
    h[6] = nxt;
    const body = concat(ext, udpSeg);
    h[4] = body.length >> 8;
    h[5] = body.length & 0xff;
    return concat(base.slice(0, 14), h, body);
  };
  // Hop-by-hop (8 bytes) then UDP.
  let d = dec(t, 1, withExt(0, Uint8Array.from([17, 0, 0, 0, 0, 0, 0, 0])));
  assert.equal(d.summary.proto, 'DoIP');
  assert.deepEqual(d.warnings, []);
  // Fragment header with MF set.
  d = dec(t, 2, withExt(44, Uint8Array.from([17, 0, 0, 1, 0, 0, 0, 7])));
  assert.equal(d.summary.info, 'Fragmented IPv6 payload');
  assert.ok(hasWarning(d, 'ip_fragment'));
  // Atomic fragment (offset 0, MF clear) does not fragment.
  d = dec(t, 3, withExt(44, Uint8Array.from([17, 0, 0, 0, 0, 0, 0, 7])));
  assert.equal(d.summary.proto, 'DoIP');
  // Destination options then hop-by-hop: not allowed.
  d = dec(t, 4, withExt(60, Uint8Array.from([0, 0, 0, 0, 0, 0, 0, 0])));
  assert.equal(d.warnings[0].detail,
    'IPv6 Extension Header Error: Encountered an IPv6 hop-by-hop header not directly after the IPv6 header. This is not allowed according to RFC 8200.');
  // Routing header claiming 16 bytes after an 8-byte destination options header, with too few bytes.
  const short = ip.slice();
  short[6] = 60;
  short[4] = 0; short[5] = 12;
  d = dec(t, 5, concat(base.slice(0, 14), short, Uint8Array.from([43, 0, 0, 0, 0, 0, 0, 0, 17, 1, 0, 0])));
  assert.equal(d.warnings[0].detail,
    'IPv6 Extension Header Error: Not enough data to decode \'IPv6 extension header\'. 8 byte(s) would be required, but only 4 byte(s) are available based on the slice length (\'IPv6 extension header\' starts at overall parsed byte 8).');
});

test('VLAN tags beyond MAX_VLAN_TAGS stop with a warning', () => {
  const frame = udp4Vlan(1, TESTER, ECU, 40000, 65201, [1]);
  const tag = frame.slice(12, 16);
  const stacked = concat(frame.slice(0, 12), tag, tag, tag, tag, frame.slice(12));
  const d = dec(new StreamTable(), 1, stacked);
  assert.equal(countLayers(d, 'vlan'), 4);
  assert.ok(hasWarning(d, 'limit_layers'));
});

test('IPv4 fragments are not handed to the transport', () => {
  const f = udp4(TESTER, ECU, 40000, 13400, routingReq());
  f[20] |= 0x20; // MF
  const d = dec(new StreamTable(), 1, f);
  assert.ok(!d.hasProtocol('udp'));
  assert.equal(d.summary.info, 'Fragmented IP protocol (proto=17, off=0, ID=0x0000)');
});
