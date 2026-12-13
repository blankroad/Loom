// Display filter tests. Port of loom-eth-filter/tests/{golden,limits}.rs and tests/common/mod.rs,
// plus evaluator tests over model-built Decoded values and regex engine tests.
//
// Golden *match* cases need the real decoder (src/eth/index.mjs, eth-net + eth-auto); they are
// skipped while that module is missing. Everything else runs on the filter alone.

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';

import { concat, doip as doipMsg, ethernet, icmpEchoFrame, tcpFrame, TCP_FLAGS, udpFrame } from '../src/eth/build.mjs';
import {
  evalCtx, Filter, FilterError, MAX_DEPTH, MAX_FILTER_LEN, MAX_NODES, MAX_REGEX_LEN, MAX_SET_ITEMS,
} from '../src/eth/filter.mjs';
import { compileRegex } from '../src/eth/filter/regex.mjs';
import { Decoded, frameMeta } from '../src/eth/model.mjs';
import { V } from '../src/eth/value.mjs';

const INDEX = new URL('../src/eth/index.mjs', import.meta.url);
const HAVE_DECODE = existsSync(INDEX);
const SKIP_DECODE = HAVE_DECODE ? false : 'waiting for src/eth/index.mjs (eth-net)';

// ---------- fixtures (tests/common/mod.rs) ----------

const MAC_T = [2, 0, 0, 0, 0, 1];
const MAC_E = [2, 0, 0, 0, 0, 0x0a];
const TESTER = [192, 0, 2, 1];
const ECU = [192, 0, 2, 10];
const VIN = new TextEncoder().encode('LOOM0000000000001');
const u16 = n => [(n >> 8) & 0xff, n & 0xff];
const u32 = n => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const B = (...parts) => concat(...parts.map(p => Uint8Array.from(p)));

const doip = (ty, body) => doipMsg(ty, Uint8Array.from(body));
const diag = (sa, ta, uds) => doip(0x8001, B(u16(sa), u16(ta), uds));

// etherparse's PacketBuilder sets DF on IPv4.
function tcp(toEcu, seq, syn, payload) {
  const [sm, dm, s, d, sp, dp] = toEcu ? [MAC_T, MAC_E, TESTER, ECU, 50000, 13400] : [MAC_E, MAC_T, ECU, TESTER, 13400, 50000];
  let flags = syn ? TCP_FLAGS.SYN : TCP_FLAGS.ACK;
  if (payload.length) flags |= TCP_FLAGS.PSH;
  return tcpFrame({ src: sm, dst: dm }, { src: s, dst: d, ttl: 64, df: true },
    { sport: sp, dport: dp, seq, ack: syn ? 0 : 1, flags, window: 65535 }, Uint8Array.from(payload));
}

const udp = (src, dst, port, payload) => udpFrame({ src: MAC_E, dst: [0xff, 0xff, 0xff, 0xff, 0xff, 0xff] },
  { src, dst, ttl: 64, df: true }, { sport: port, dport: port }, Uint8Array.from(payload));

function sdOffer() {
  const sd = B([0xc0, 0, 0, 0, 0, 0, 0, 16], [0x01, 0, 0, 0x10, 0x12, 0x34, 0x00, 0x01, 0x01, 0x00, 0x00, 0x03, 0, 0, 0, 1],
    u32(12), [0, 9, 0x04, 0, 192, 0, 2, 2, 0, 0x11, 0x77, 0x24]);
  return B([0xff, 0xff, 0x81, 0x00], u32(8 + sd.length), [0, 0, 0, 1, 1, 1, 0x02, 0], sd);
}

const FX = ['Req', 'Resp', 'Nrc', 'Ann', 'Sd', 'Arp', 'Icmp', 'V6', 'Syn', 'Two'];

function frame(fx) {
  switch (fx) {
    case 'Req': return tcp(true, 100, false, diag(0x0e00, 0x1000, [0x22, 0xf1, 0x90]));
    case 'Resp': return tcp(false, 500, false, diag(0x1000, 0x0e00, B([0x62, 0xf1, 0x90], VIN)));
    case 'Nrc': return tcp(false, 500, false, diag(0x1000, 0x0e00, [0x7f, 0x22, 0x31]));
    case 'Ann': return udp(ECU, [255, 255, 255, 255], 13400,
      doip(0x0004, B(VIN, [0x10, 0x00, 2, 0, 0, 0, 0, 10, 2, 0, 0, 0, 0, 11, 0])));
    case 'Sd': return udpFrame({ src: MAC_T, dst: [1, 0, 0x5e, 0x74, 0xe0, 0xf5], vlan: { id: 42 } },
      { src: [192, 0, 2, 2], dst: [224, 244, 224, 245], ttl: 64, df: true }, { sport: 30490, dport: 30490 }, sdOffer());
    case 'Arp': return B([0xff, 0xff, 0xff, 0xff, 0xff, 0xff], MAC_T, [0x08, 0x06, 0x00, 0x01, 0x08, 0x00, 6, 4, 0x00, 0x01],
      MAC_T, TESTER, [0, 0, 0, 0, 0, 0], ECU);
    case 'Icmp': return icmpEchoFrame({ src: MAC_T, dst: MAC_E }, { src: TESTER, dst: ECU, ttl: 64, df: true },
      { type: 8, ident: 0x1234, seq: 7, data: new TextEncoder().encode('ping') });
    case 'V6': {
      const a = new Array(16).fill(0);
      a[0] = 0xfd;
      a[15] = 1;
      const b = [...a];
      b[15] = 2;
      return udpFrame({ src: MAC_T, dst: MAC_E }, { src: a, dst: b, hlim: 64 }, { sport: 40000, dport: 13400 },
        doip(0x0005, [0x0e, 0, 0, 0, 0, 0, 0]));
    }
    case 'Syn': return tcp(true, 1000, true, []);
    case 'Two': return tcp(true, 100, false, B(doip(0x0005, [0x0e, 0, 0, 0, 0, 0, 0]), diag(0x0e00, 0x1000, [0x22, 0xf1, 0x90])));
    default: throw new Error(fx);
  }
}

let eth = null;
async function decoded(fx) {
  eth ??= await import(INDEX.href);
  const meta = fx === 'Req'
    ? frameMeta({ seq: 41240n, tsNs: 2_500_000_000n, dir: 'tx', origin: 'agent', requestId: 't-000418' })
    : frameMeta({ seq: 7n, tsNs: 1_000_000_000n });
  return eth.decode(eth.LINKTYPE.ETHERNET, frame(fx), meta, new eth.StreamTable());
}

/** Deterministic xorshift64* PRNG (Rust `Rng`). */
class Rng {
  constructor(seed) { this.s = seed; }
  next() {
    const M = (1n << 64n) - 1n;
    let x = this.s;
    x ^= x >> 12n;
    x ^= (x << 25n) & M;
    x ^= x >> 27n;
    this.s = x;
    return (x * 0x2545f4914f6cdd1dn) & M;
  }
  below(n) { return n === 0 ? 0 : Number(this.next() % BigInt(n)); }
}

// ---------- golden (tests/golden.rs) ----------

const M = (fx, want) => ({ fx, want });
const E = pos => ({ pos });
const T = true, F = false;

const CASES = [
  // presence
  ['doip', M('Req', T)], ['uds', M('Req', T)], ['uds', M('Ann', F)], ['tcp', M('Req', T)], ['udp', M('Req', F)],
  ['someipsd', M('Sd', T)], ['someip', M('Sd', T)], ['vlan', M('Sd', T)], ['vlan', M('Req', F)], ['arp', M('Arp', T)],
  ['icmp', M('Icmp', T)], ['ipv6', M('V6', T)], ['ip', M('V6', F)], ['frame', M('Req', T)], ['loom.request_id', M('Req', T)],
  ['loom.request_id', M('Ann', F)], ['tcp.flags.syn', M('Syn', T)], ['tcp.flags.syn', M('Req', T)],
  ['tcp.analysis.retransmission', M('Req', F)], ['not doip', M('Ann', F)], ['!arp', M('Req', T)], ['  doip  ', M('Req', T)],
  // integers
  ['doip.type == 0x8001', M('Req', T)], ['doip.type == 32769', M('Req', T)], ['doip.type eq 0x8001', M('Req', T)],
  ['doip.type == 0x0004', M('Ann', T)], ['doip.payload_type == 0x0004', M('Ann', T)], ['doip.type != 0x8001', M('Req', F)],
  ['doip.type != 0x8001', M('Ann', T)], ['doip.type != 0x8001', M('Arp', T)], ['doip.type ne 4', M('Ann', F)],
  ['doip.type == 0b100', M('Ann', T)], ['uds.sid == 0x22', M('Req', T)], ['uds.sid == 0x62', M('Resp', T)],
  ['uds.did == 0xf190', M('Req', T)], ['uds.did == 0xF190', M('Resp', T)], ['uds.nrc == 0x31', M('Nrc', T)],
  ['uds.err.code == 49', M('Nrc', T)], ['uds.err.sid == 0x22', M('Nrc', T)], ['uds.nrc == 0x31', M('Resp', F)],
  ['uds.reply == 1', M('Resp', T)], ['uds.reply == true', M('Req', F)], ['uds.reply == false', M('Req', T)],
  ['uds.reply == 0', M('Resp', F)], ['uds.reply == TRUE', M('Resp', T)], ['doip.source_address == 0x0e00', M('Req', T)],
  ['doip.target_address == 0x1000', M('Req', T)], ['doip.source_address == 0x1000', M('Resp', T)],
  ['doip.logical_address == 0x1000', M('Ann', T)], ['doip.further_action == 0', M('Ann', T)],
  ['doip.futher_action == 0', M('Ann', T)], ['doip.length == 7', M('Req', T)], ['doip.length > 6', M('Req', T)],
  ['doip.length < 7', M('Req', F)], ['doip.length >= 7', M('Req', T)], ['doip.length <= 6', M('Req', F)],
  ['doip.length gt 6 and doip.length lt 8', M('Req', T)], ['doip.length ge 8', M('Req', F)], ['doip.length le 7', M('Req', T)],
  ['doip.version == 2', M('Req', T)], ['doip.inverse_version == 0xfd', M('Req', T)],
  // strings
  ['doip.vin == "LOOM0000000000001"', M('Ann', T)], ['doip.vin == LOOM0000000000001', M('Ann', T)],
  ['doip.vin contains "LOOM"', M('Ann', T)], ['doip.vin contains "XYZ"', M('Ann', F)],
  ['doip.vin matches "^LOOM0+1$"', M('Ann', T)], ['doip.vin ~ "^XYZ"', M('Ann', F)], ['doip.vin > "LOOM"', M('Ann', T)],
  ['doip.vin < "LOOM"', M('Ann', F)], ['doip.vin[0:4] == "LOOM"', M('Ann', T)], ['doip.vin[0:4] == 4c:4f:4f:4d', M('Ann', T)],
  // ports, stream, flags
  ['tcp.port == 13400', M('Req', T)], ['tcp.port == 50000', M('Req', T)], ['tcp.srcport == 50000', M('Req', T)],
  ['tcp.dstport == 50000', M('Req', F)], ['tcp.dstport == 50000', M('Resp', T)], ['udp.port == 13400', M('Ann', T)],
  ['udp.port == 13400', M('Req', F)], ['tcp.stream == 0', M('Req', T)], ['tcp.len == 15', M('Req', T)],
  ['tcp.len > 100', M('Req', F)], ['tcp.flags.syn == 1', M('Syn', T)], ['tcp.flags.syn == 1', M('Req', F)],
  ['tcp.flags.push', M('Req', T)], ['tcp.flags.push == true', M('Req', T)], ['tcp.flags.rst == 0', M('Req', T)],
  ['tcp.flags.reset == 1', M('Req', F)], ['tcp.flags.ack == 1', M('Req', T)], ['tcp.seq == 1', M('Req', T)],
  ['tcp.seq == 0', M('Syn', T)], ['tcp.window_size_value == 65535', M('Req', T)], ['tcp.window == 65535', M('Req', T)],
  ['tcp.flags == 0x018', M('Req', T)], ['tcp.flags == 0x002', M('Syn', T)], ['tcp.port in {13400 50000}', M('Req', T)],
  ['udp.length == 48', M('Ann', T)], ['udp.srcport == 40000', M('V6', T)],
  // IPv4
  ['ip.src == 192.0.2.1', M('Req', T)], ['ip.dst == 192.0.2.10', M('Req', T)], ['ip.addr == 192.0.2.10', M('Req', T)],
  ['ip.addr == 192.0.2.10', M('Resp', T)], ['ip.addr == 10.0.0.1', M('Req', F)], ['ip.addr == 192.0.2.0/24', M('Req', T)],
  ['ip.addr == 10.0.0.0/8', M('Req', F)], ['ip.src == 192.0.2.0/30', M('Req', T)], ['ip.dst == 192.0.2.0/30', M('Req', F)],
  ['ip.addr != 192.0.2.1', M('Req', F)], ['ip.addr != 10.1.1.1', M('Req', T)], ['ip.ttl == 64', M('Req', T)],
  ['ip.ttl > 63 && ip.ttl < 65', M('Req', T)], ['ip.proto == 6', M('Req', T)], ['ip.proto == 17', M('Ann', T)],
  ['ip.dst == 255.255.255.255', M('Ann', T)], ['ip.src > 192.0.2.5', M('Resp', T)], ['ip.src < 192.0.2.5', M('Req', T)],
  ['ip.addr in {10.0.0.1, 192.0.2.10}', M('Req', T)], ['ip.addr in {10.0.0.0/8 172.16.0.0/12}', M('Req', F)],
  ['ip.addr in {192.0.2.0/24}', M('Req', T)], ['ip.src in {192.0.2.0..192.0.2.5}', M('Req', T)],
  ['ip.src in {192.0.2.2..192.0.2.5}', M('Req', F)], ['ip.flags.df == 1', M('Req', T)], ['ip.len == 55', M('Req', T)],
  ['ip.src[3] == 01', M('Req', T)], ['ip.src[0:2] == c0:00', M('Req', T)], ['ip.dst == 192.0.2.10/32', M('Req', T)],
  // IPv6
  ['ipv6.src == fd00::1', M('V6', T)], ['ipv6.addr == fd00::2', M('V6', T)], ['ipv6.addr == fd00::/8', M('V6', T)],
  ['ipv6.addr == fe80::/10', M('V6', F)], ['ipv6.dst == fd00::1', M('V6', F)], ['ipv6.hlim == 64', M('V6', T)],
  ['ipv6.nxt == 17', M('V6', T)], ['ipv6.src < fd00::2', M('V6', T)], ['ipv6.addr in {fd00::5..fd00::9}', M('V6', F)],
  // Ethernet, VLAN, slices
  ['eth.src == 02:00:00:00:00:01', M('Req', T)], ['eth.addr == 02:00:00:00:00:0a', M('Req', T)],
  ['eth.dst == 02-00-00-00-00-0a', M('Req', T)], ['eth.dst == 02.00.00.00.00.0a', M('Req', T)],
  ['eth.dst == 0200.0000.000a', E(11)], ['eth.src == 02:00:00:00:00:02', M('Req', F)],
  ['eth.src == 2:0:0:0:0:1', M('Req', T)], ['eth.type == 0x0800', M('Req', T)], ['eth.type == 0x8100', M('Sd', T)],
  ['eth.dst == ff:ff:ff:ff:ff:ff', M('Arp', T)], ['vlan.id == 42', M('Sd', T)], ['vlan.id in {1..41}', M('Sd', F)],
  ['vlan.id in {40..50}', M('Sd', T)], ['vlan.etype == 0x0800', M('Sd', T)], ['vlan.priority == 0', M('Sd', T)],
  ['eth.src[0:3] == 02:00:00', M('Req', T)], ['eth.src[0:3] == 02:00:01', M('Req', F)], ['eth.src[5] == 01', M('Req', T)],
  ['eth.src[-1:1] == 01', M('Req', T)], ['eth.src[4-5] == 00:01', M('Req', T)], ['eth.src[:2] == 02:00', M('Req', T)],
  ['eth.src[4:] == 00:01', M('Req', T)], ['eth.src[6:1] == 00', M('Req', F)], ['eth.src[0:3] > 01:ff:ff', M('Req', T)],
  ['frame[12:2] == 08:00', M('Req', T)], ['frame[12:2] == 81:00', M('Sd', T)], ['frame[12:2] == 0800', M('Req', T)],
  ['frame[0] == 02', M('Req', T)], ['frame contains 22:f1:90', M('Req', T)], ['frame contains "LOOM"', M('Resp', T)],
  ['frame contains "LOOM"', M('Req', F)], ['doip contains 22:f1:90', M('Req', T)], ['doip contains 62:f1:90', M('Req', F)],
  ['uds contains f1:90', M('Req', T)], ['uds == 22:f1:90', M('Req', T)], ['doip[0:2] == 02:fd', M('Req', T)],
  ['doip[2:2] == 80:01', M('Req', T)], ['frame matches "LOOM0+1"', M('Resp', T)], ['frame matches "^\\x02"', M('Req', T)],
  ['doip matches "\\x22\\xf1\\x90$"', M('Req', T)], ['frame contains 2b:2b:2b', M('Req', F)],
  // ARP, ICMP, SOME/IP
  ['arp.opcode == 1', M('Arp', T)], ['arp.opcode == 2', M('Arp', F)], ['arp.src.proto_ipv4 == 192.0.2.1', M('Arp', T)],
  ['arp.dst.proto_ipv4 == 192.0.2.10', M('Arp', T)], ['arp.src.hw_mac == 02:00:00:00:00:01', M('Arp', T)],
  ['icmp.type == 8', M('Icmp', T)], ['icmp.ident == 0x1234 and icmp.seq == 7', M('Icmp', T)], ['icmp.code == 0', M('Icmp', T)],
  ['someipsd.entry.serviceid == 0x1234', M('Sd', T)], ['someipsd.entry.service_id == 0x1234', M('Sd', T)],
  ['someipsd.entry.type == 0x01', M('Sd', T)], ['someipsd.entry.ttl == 3', M('Sd', T)],
  ['someipsd.entry.instanceid == 1', M('Sd', T)], ['someipsd.option.ipv4 == 192.0.2.2', M('Sd', T)],
  ['someipsd.option.port == 30500', M('Sd', T)], ['someip.serviceid == 0xffff and someip.methodid == 0x8100', M('Sd', T)],
  ['someip.service_id == 0xffff', M('Sd', T)], ['someip.messagetype == 0x02', M('Sd', T)],
  ['someipsd.flags.reboot == 1', M('Sd', T)], ['someipsd.flags.unicast == 1', M('Sd', T)],
  ['someipsd.entry.majorver == 1 && someipsd.entry.minorver == 1', M('Sd', T)], ['someip.protoversion == 1', M('Sd', T)],
  // Loom and frame fields
  ['loom.origin == "agent"', M('Req', T)], ['loom.origin == agent', M('Req', T)], ['loom.origin == device', M('Ann', T)],
  ['loom.origin == agent', M('Ann', F)], ['loom.dir == tx', M('Req', T)], ['loom.dir == rx', M('Req', F)],
  ['loom.request_id == "t-000418"', M('Req', T)], ['loom.request_id contains "0418"', M('Req', T)],
  ['loom.request_id matches "^t-[0-9]+$"', M('Req', T)], ['loom.seq == 41240', M('Req', T)], ['loom.seq > 41239', M('Req', T)],
  ['loom.seq in {1..100}', M('Ann', T)], ['frame.len == 69', M('Req', T)], ['frame.len >= 60 && frame.len <= 80', M('Req', T)],
  ['frame.cap_len == 69', M('Req', T)], ['frame.time_relative >= 2.5', M('Req', T)], ['frame.time_relative < 2.5', M('Req', F)],
  ['frame.time_relative == 2.5', M('Req', T)], ['frame.time_relative > 0.000000001', M('Req', T)],
  ['frame.time_delta == 0', M('Req', T)], ['frame.time_relative in {2..3}', M('Req', T)],
  // logic
  ['doip and uds', M('Req', T)], ['doip && !uds', M('Ann', T)], ['doip.type == 0x8001 || doip.type == 0x0004', M('Ann', T)],
  ['(doip.type == 0x8001 || doip.type == 4) and udp', M('Ann', T)], ['(doip.type == 0x8001 || doip.type == 4) and tcp', M('Ann', F)],
  ['not (tcp or udp)', M('Arp', T)], ['!(tcp || udp)', M('Req', F)], ['not not doip', M('Req', T)], ['!!!doip', M('Req', F)],
  ['doip.type in {0x8001 0x8002 0x8003}', M('Req', T)], ['doip.type in {0x8002, 0x8003}', M('Req', F)],
  ['doip.type in {0x0001..0x0008}', M('Ann', T)], ['doip.type in {0x0001 .. 0x0003}', M('Ann', F)],
  ['uds.sid in {0x22, 0x2e, 0x31}', M('Req', T)], ['uds.did in {0xf180..0xf19f}', M('Req', T)],
  ['doip.type == 5 and doip.type == 0x8001', M('Two', T)], ['doip.type != 5', M('Two', F)],
  ['uds.sid == 0x22 and ip.src == 192.0.2.1 and tcp.dstport == 13400 and loom.origin == agent', M('Req', T)],
  ['doip.type == 0x8001 AND uds', M('Req', T)], ['doip or arp', M('Arp', T)], ['doip and arp', M('Arp', F)],
  ['((doip))', M('Req', T)], ['a.b.c', E(0)],
  ['tcp.port == 13400 and not tcp.flags.syn == 1', M('Req', T)], ['tcp.port == 13400 and not tcp.flags.syn == 1', M('Syn', F)],
  // errors (offset)
  ['', E(0)], ['doip.type ==', E(12)], ['doip.type == ', E(13)], ['doip.typo == 1', E(0)], ['DOIP', E(0)],
  ['doip.type == 0x10000', E(13)], ['uds.sid == 256', E(11)], ['ip.src == 300.1.1.1', E(10)], ['ip.src == fd00::1', E(10)],
  ['eth.src == 02:00:00', E(11)], ['doip.type == "x"', E(13)], ['uds.reply == maybe', E(13)],
  ['doip.vin matches LOOM', E(17)], ['doip.vin matches "("', E(17)], ['doip.type contains 1', E(10)],
  ['doip.type matches "1"', E(10)], ['tcp.flags.syn > 0', E(14)], ['len(frame) > 3', E(3)], ['frame.len + 1 == 70', E(10)],
  ['tcp.flags & 0x02', E(10)], ['ip.addr#2 == 192.0.2.1', E(7)], ['ip.src == ip.dst', E(10)], ['doip.type === 1', E(10)],
  ['doip.type !== 1', E(10)], ['doip.type = 1', E(10)], ['doip.type == 1 or', E(17)], ['doip.type == 1 and', E(18)],
  ['(doip', E(5)], ['doip)', E(4)], ['doip.type in {}', E(13)], ['doip.type in {1, 2', E(18)], ['doip.type in 1', E(13)],
  ['doip.type {1}', E(10)], ['"abc"', E(0)], ['and', E(0)], ['doip.type == 1 doip', E(15)],
  ['any ip.addr == 1.1.1.1', E(0)], ['eth.src[0:x] == 02', E(8)], ['eth.src[0:3 == 02', E(12)],
  ['doip.type[0:1] == 01', E(9)], ['doip.vin == "unterminated', E(12)], ['doip.vin == "bad \\q"', E(17)],
  ['$foo', E(0)], ['${foo}', E(0)], ["doip.type == 'a'", E(13)], ['doip.type == 1 ; uds', E(15)],
  ['ip.addr == 10.0.0.0/33', E(11)], ['frame.time_relative > abc', E(22)], ['frame.time_relative > 1.0000000001', E(22)],
  ['doip.type in {1..x}', E(17)], ['tcp.flags.syn in {0..1}', E(14)], ['frame contains', E(14)], ['!', E(1)],
  ['not', E(3)], ['((((((((((', E(10)], ['ip.addr == 192.0.2.1/24/1', E(11)], ['eth.dst == zz:00:00:00:00:00', E(11)],
  ['doip.type == -1', E(13)], ['doip.type == 1.5', E(13)], ['uds.sid ==0x22x', E(10)], ['ipv6.src == 192.0.2.1', E(12)],
  ['loom.seq == 18446744073709551616', E(12)], ['doip.type in {0x8001 0x8002', E(27)], ['doip.type == 1 )', E(15)],
  ['uds.sid ==', E(10)], ['eth.src[2-1] == 00', E(8)], ['doip.type matches', E(17)], ['doip.type == 0x', E(13)],
  ['ip.addr in {10.0.0.1, }', E(22)], ['ip.addr in {,10.0.0.1}', E(12)], ['tcp.port == 13400 &&', E(20)],
  ['eth.src contains', E(16)], ['eth.src[] == 01', E(8)], ['ip.addr == 192.0.2.1 or or doip', E(24)],
  ['ip.ttl < 64 || ip.ttl >', E(23)], ['loom.dir == "tx', E(12)], ['frame[', E(6)], ['doip.type matches """', E(20)],
];

test('golden table has the Rust case count and every compile result / error offset', () => {
  assert.ok(CASES.length >= 200, `only ${CASES.length} cases`);
  assert.equal(CASES.length, 321);
  const failures = [];
  for (const [i, [src, exp]] of CASES.entries()) {
    let f = null, e = null;
    try { f = Filter.compile(src); } catch (x) { if (!(x instanceof FilterError)) throw x; e = x; }
    if ('pos' in exp) {
      if (!e) failures.push(`#${i} \`${src}\`: compiled, want error at ${exp.pos}`);
      else if (e.pos !== exp.pos) failures.push(`#${i} \`${src}\`: error at ${e.pos} (${e.message}), want ${exp.pos}`);
    } else if (!f) failures.push(`#${i} \`${src}\`: unexpected error ${e.message}`);
  }
  assert.deepEqual(failures, []);
});

test('golden table matches on decoded fixtures', { skip: SKIP_DECODE }, async () => {
  const fixtures = {};
  for (const fx of FX) fixtures[fx] = await decoded(fx);
  const failures = [];
  for (const [i, [src, exp]] of CASES.entries()) {
    if ('pos' in exp) continue;
    const m = Filter.compile(src).matches(fixtures[exp.fx]);
    if (m !== exp.want) failures.push(`#${i} \`${src}\` on ${exp.fx}: got ${m}, want ${exp.want}`);
  }
  assert.deepEqual(failures, []);
});

test('fields used for push-down, in first-use order, canonical names', () => {
  const text = 'doip.payload_type == 4 && (ip.addr == 192.0.2.1 || doip.type == 5) && !arp';
  const f = Filter.compile(text);
  assert.deepEqual([...f.fieldsUsed()], ['doip.type', 'ip.addr', 'arp']);
  assert.equal(f.asStr(), text);
});

test('time context: frame.time_relative and frame.time_delta', () => {
  const f = Filter.compile('frame.time_relative < 1 && frame.time_delta >= 0.5');
  const d = new Decoded(frameMeta({ tsNs: 2_500_000_000n }), new Uint8Array(0)); // ts 2.5 s
  assert.ok(f.matchesWith(d, evalCtx({ timeRefNs: 2_000_000_000n, prevTsNs: 1_900_000_000n })));
  assert.ok(!f.matchesWith(d, evalCtx({ timeRefNs: 0n, prevTsNs: 1_900_000_000n })));
  // Plain objects and numbers are accepted too.
  assert.ok(f.matchesWith(d, { timeRefNs: 2_000_000_000, prevTsNs: 1_900_000_000 }));
  assert.ok(!f.matches(d)); // time_relative 2.5 s with a zero reference
});

test('FilterError carries pos, expected, msg and the Rust Display text', () => {
  assert.throws(() => Filter.compile('doip.type =='), FilterError);
  let got;
  try { Filter.compile('doip.type =='); } catch (x) { got = x; }
  assert.ok(got instanceof Error);
  assert.equal(got.name, 'FilterError');
  assert.equal(got.pos, 12);
  assert.equal(got.expected, 'a value');
  assert.equal(got.msg, 'filter ends after operator');
  assert.equal(got.message, 'filter ends after operator at offset 12 (expected a value)');
  try { Filter.compile('doip.typo == 1'); } catch (x) { got = x; }
  assert.equal(got.message, 'unknown field `doip.typo` at offset 0 (expected a known field name)');
});

test('error offsets are UTF-8 byte offsets', () => {
  let e;
  try { Filter.compile('doip.vin == "é" éx'); } catch (x) { e = x; }
  assert.equal(e.pos, 17); // `"é"` is 4 bytes, the stray `é` starts at byte 17
  assert.match(e.msg, /unexpected character `é`/);
  try { Filter.compile('doip.vin == "日本" and doip.typo'); } catch (x) { e = x; }
  assert.equal(e.pos, 25); // 12 + `"日本"` (8 bytes) + ` and `
});

// ---------- limits (tests/limits.rs) ----------

test('length limit', () => {
  let e;
  try { Filter.compile(`doip.vin == "${'a'.repeat(MAX_FILTER_LEN)}"`); } catch (x) { e = x; }
  assert.equal(e.pos, MAX_FILTER_LEN);
  // Bytes, not UTF-16 units: 2048 two-byte characters are already over.
  try { Filter.compile(`doip.vin == "${'é'.repeat(2048)}"`); } catch (x) { e = x; }
  assert.equal(e.pos, MAX_FILTER_LEN);
});

test('parenthesis depth limit', () => {
  assert.ok(Filter.compile(`${'('.repeat(MAX_DEPTH - 2)}doip${')'.repeat(MAX_DEPTH - 2)}`));
  let e;
  try { Filter.compile(`${'('.repeat(70)}doip${')'.repeat(70)}`); } catch (x) { e = x; }
  assert.equal(e.pos, 64);
  assert.match(e.msg, /nesting/);
});

test('not depth limit', () => {
  let e;
  try { Filter.compile(`${'not '.repeat(70)}doip`); } catch (x) { e = x; }
  assert.equal(e.pos, 63 * 4);
});

test('node limit', () => {
  // Set items count as nodes: 5 sets x 230 single-digit items stay under MAX_FILTER_LEN.
  const set = `ip.ttl in {${Array(230).fill('1').join(' ')}}`;
  const many = Array(5).fill(set).join(' or ');
  assert.ok(many.length < MAX_FILTER_LEN);
  assert.ok(5 * 231 > MAX_NODES);
  let e;
  try { Filter.compile(many); } catch (x) { e = x; }
  assert.match(e.msg, /nodes/);
  assert.ok(Filter.compile(Array(200).fill('doip').join(' or ')));
});

test('set limit', () => {
  const items = n => Array.from({ length: n }, (_, i) => String(i)).join(' ');
  let e;
  try { Filter.compile(`doip.type in {${items(MAX_SET_ITEMS + 1)}}`); } catch (x) { e = x; }
  assert.match(e.msg, /set items/);
  assert.ok(Filter.compile(`doip.type in {${items(MAX_SET_ITEMS)}}`));
});

test('regex limits', () => {
  let e;
  try { Filter.compile(`doip.vin matches "${'a'.repeat(MAX_REGEX_LEN + 1)}"`); } catch (x) { e = x; }
  assert.equal(e.pos, 17);
  // A pattern that compiles past REGEX_SIZE_LIMIT is rejected, not built.
  try { Filter.compile('doip.vin matches "(\\\\w{100}){100}"'); e = null; } catch (x) { e = x; }
  assert.ok(e instanceof FilterError);
  assert.match(e.msg, /exceeds size limit/);
  assert.ok(Filter.compile(`doip.vin matches "${'a'.repeat(MAX_REGEX_LEN)}"`));
});

const PIECES = ['doip', 'doip.type', 'ip.addr', 'eth.src', 'uds.sid', 'tcp.port', 'frame', 'loom.seq', 'frame.time_relative',
  '==', '!=', '<', '>=', 'eq', 'contains', 'matches', '~', 'in', '{', '}', '[', ']', '(', ')', ',', '..', 'and', 'or', 'not',
  '!', '&&', '||', '0x8001', '13400', '192.0.2.0/24', 'fd00::1', '02:00:00', '"a.*"', '"x', '0:3', '-1:1', '4-5', '1.5',
  'true', '#', '&', '$', "'", '===', ';', ' ', '  '];

/** Model-built stand-ins when the decoder is not there yet. */
function modelFixtures() {
  const d = new Decoded(frameMeta({ seq: 41240n, tsNs: 2_500_000_000n }), Uint8Array.from([2, 0, 0, 0, 0, 1, 0x22, 0xf1]));
  const l = d.pushLayer('doip', 'DoIP', { buf: 0, off: 0, len: 8 });
  d.add(l, 'doip.type', V.uint(0x8001));
  const ip = d.pushLayer('ip', 'IPv4', null);
  d.add(ip, 'ip.src', V.ipv4([192, 0, 2, 1]));
  d.add(ip, 'ip.dst', V.ipv4([192, 0, 2, 10]));
  const e = d.pushLayer('eth', 'Ethernet', null);
  d.add(e, 'eth.src', V.mac(MAC_T));
  return [d, new Decoded(frameMeta(), new Uint8Array(0))];
}

test('random filter text (100k): never throws anything but FilterError, offsets inside the text', async () => {
  const fixtures = HAVE_DECODE ? [await decoded('Req'), await decoded('Sd'), await decoded('Arp')] : modelFixtures();
  const rng = new Rng(0xc0ffee00deadbeefn);
  const enc = new TextEncoder();
  let compiled = 0;
  for (let i = 0; i < 100_000; i++) {
    let s = '';
    if (i % 5 === 0) {
      const n = rng.below(64);
      for (let k = 0; k < n; k++) s += String.fromCodePoint(rng.below(0x250));
    } else {
      const n = 1 + rng.below(12);
      for (let k = 0; k < n; k++) {
        s += PIECES[rng.below(PIECES.length)];
        if (rng.below(2) === 0) s += ' ';
      }
    }
    let f;
    try {
      f = Filter.compile(s);
    } catch (e) {
      if (!(e instanceof FilterError)) throw new Error(`non-filter error for ${JSON.stringify(s)}: ${e.stack}`);
      assert.ok(e.pos <= enc.encode(s).length, `error offset ${e.pos} past end for \`${s}\``);
      continue;
    }
    compiled++;
    for (const d of fixtures) assert.equal(typeof f.matches(d), 'boolean');
  }
  assert.ok(compiled > 1000, `random generator too weak: ${compiled} compiled`);
});

// ---------- evaluator over model-built Decoded ----------

function sample() {
  const frame = Uint8Array.from([0x02, 0xfd, 0x80, 0x01, 0, 0, 0, 7, 0x0e, 0x00, 0x10, 0x00, 0x22, 0xf1, 0x90, 0x0d, 0x41]);
  const d = new Decoded(frameMeta({ seq: 5n, tsNs: 3_000_000_000n, dir: 'tx', origin: 'agent' }), frame);
  const fr = d.pushLayer('frame', 'Frame', { buf: 0, off: 0, len: frame.length });
  d.add(fr, 'frame.len', V.uint(frame.length));
  const eth = d.pushLayer('eth', 'Ethernet II', null);
  d.add(eth, 'eth.src', V.mac([2, 0, 0, 0, 0, 1]));
  d.add(eth, 'eth.dst', V.mac([2, 0, 0, 0, 0, 0x0a]));
  const ip = d.pushLayer('ip', 'IPv4', null);
  d.add(ip, 'ip.src', V.ipv4([192, 0, 2, 1]));
  d.add(ip, 'ip.dst', V.ipv4([10, 1, 2, 3]));
  d.add(ip, 'ip.flags.df', V.bool(true));
  const v6 = d.pushLayer('ipv6', 'IPv6', null);
  d.add(v6, 'ipv6.src', V.ipv6([0xfd, ...Array(14).fill(0), 1]));
  const tcp = d.pushLayer('tcp', 'TCP', null);
  d.add(tcp, 'tcp.srcport', V.uint(50000));
  d.add(tcp, 'tcp.dstport', V.uint(13400));
  const doipL = d.pushLayer('doip', 'DoIP', { buf: 0, off: 0, len: 15 });
  d.add(doipL, 'doip.type', V.uint(0x8001));
  d.add(doipL, 'doip.vin', V.str('LOOMé0001'));
  d.add(doipL, 'doip.eid', V.bytes([0xaa, 0xbb, 0xcc]));
  const doip2 = d.pushLayer('doip', 'DoIP', null);
  d.add(doip2, 'doip.type', V.uint(5));
  d.add(doip2, 'doip.vin', V.str('Ωmega'));
  return d;
}

const ev = (text, d = sample()) => Filter.compile(text).matches(d);

test('eval: integers, multi-value any, != as not ==', () => {
  assert.ok(ev('doip.type == 0x8001'));
  assert.ok(ev('doip.type == 5'));
  assert.ok(!ev('doip.type != 5')); // one value is 5
  assert.ok(ev('doip.type > 0x8000'));
  assert.ok(ev('doip.type in {1..5}'));
  assert.ok(!ev('doip.type in {6..0x8000}'));
  assert.ok(ev('tcp.port == 13400 && tcp.port == 50000'));
  assert.ok(ev('udp.port != 1')); // absent field: != is true
  assert.ok(!ev('udp.port == 1'));
});

test('eval: booleans, presence, protocols as bytes', () => {
  assert.ok(ev('ip.flags.df'));
  assert.ok(ev('ip.flags.df == true') && ev('ip.flags.df == 1') && !ev('ip.flags.df == 0'));
  assert.ok(ev('ip.flags.mf != 1'));
  assert.ok(ev('doip') && !ev('udp'));
  assert.ok(ev('doip[0:2] == 02:fd'));
  assert.ok(ev('doip contains 22:f1:90'));
  assert.ok(ev('frame[-2:] == 0d:41'));
  assert.ok(ev('frame[-2] == 0d'));
});

test('eval: strings compare by code point (UTF-8 order), contains, slices', () => {
  assert.ok(ev('doip.vin == "LOOMé0001"'));
  assert.ok(ev('doip.vin > "LOOMz"')); // é (U+00E9) > z
  assert.ok(ev('doip.vin contains "Mé0"'));
  assert.ok(ev('doip.vin[4:2] == c3:a9')); // slices of strings are UTF-8 bytes
  assert.ok(ev('doip.vin[0:4] == "LOOM"'));
  // An astral character sorts above U+FFFD in UTF-8 order (not in UTF-16 order).
  const d = new Decoded(frameMeta(), new Uint8Array(0));
  d.add(d.pushLayer('doip', 'DoIP'), 'doip.vin', V.str('\u{1F600}'));
  assert.ok(ev('doip.vin > "�"', d));
});

test('eval: IPv4/IPv6 CIDR equality and ordering, MAC', () => {
  assert.ok(ev('ip.addr == 10.0.0.0/8'));
  assert.ok(ev('ip.src == 192.0.2.0/24') && !ev('ip.src == 192.0.3.0/24'));
  assert.ok(ev('ip.src < 192.0.3.0/24')); // outside: ordered against the network address
  assert.ok(ev('ip.src > 192.0.1.0/24'));
  assert.ok(ev('ip.src == 192.0.2.77/24')); // host bits ignored for containment
  assert.ok(ev('ip.src == 192.000.002.001/32')); // ipnet accepts leading zeros in CIDR text
  assert.throws(() => Filter.compile('ip.src == 0192.0.2.1/32'), FilterError); // but at most 3 digits
  assert.ok(ev('ipv6.src == fd00::/8') && ev('ipv6.addr == fd00::1') && !ev('ipv6.src == fe80::/10'));
  assert.ok(ev('eth.addr == 02:00:00:00:00:0a') && ev('eth.src < 02:00:00:00:00:02'));
});

test('eval: time fields use meta.tsNs and the context', () => {
  assert.ok(ev('frame.time_relative == 3'));
  assert.ok(ev('frame.time_delta == 0'));
  const f = Filter.compile('frame.time_delta == 0.25');
  assert.ok(f.matchesWith(sample(), evalCtx({ prevTsNs: 2_750_000_000n })));
  assert.ok(Filter.compile('frame.time_relative == -1').matchesWith(sample(), evalCtx({ timeRefNs: 4_000_000_000n })));
});

test('eval: matches on strings (Unicode) and bytes (byte classes)', () => {
  assert.ok(ev('doip.vin matches "^LOOM\\w\\d+$"')); // é is a Unicode word character
  assert.ok(ev('doip.vin matches "(?i)^ωMEGA$"'));
  assert.ok(ev('doip.vin ~ "^.mega$"')); // `.` is one code point
  assert.ok(ev('doip matches "\\x22\\xf1\\x90$"'));
  assert.ok(ev('frame matches "\\x0d.$"'));
  assert.ok(ev('frame matches "(?s)^.{17}$"'));
  assert.ok(!ev('frame matches "\\x0d$"'));
  assert.ok(ev('doip.vin[0:4] matches "^LO+M$"')); // a slice is bytes
});

test('literal parsing details follow Rust (from_str_radix, std vs ipnet addresses)', () => {
  const ok = t => { Filter.compile(t); return true; };
  const bad = t => { try { Filter.compile(t); } catch (e) { return e instanceof FilterError; } return false; };
  assert.ok(bad('doip.type == 0x+1f')); // `+` cannot be part of a word
  assert.ok(ok('eth.src == "+2:0:0:0:0:1"')); // quoted MAC text: from_str_radix accepts a leading +
  assert.ok(bad('doip.type == 0x-1'));
  assert.ok(bad('doip.type == 0B1'));
  assert.ok(ok('doip.type == 0b1'));
  assert.ok(bad('ip.src == 010.0.0.1')); // std rejects octal-looking octets
  assert.ok(ok('ip.src == 010.0.0.1/8')); // ipnet accepts them
  assert.ok(bad('ip.src == 1.2.3.4/033'));
  assert.ok(ok('ipv6.src == ::ffff:192.0.2.1'));
  assert.ok(ok('ipv6.src == 1:2:3:4:5:6:7::'));
  assert.ok(bad('ipv6.src == 1:2:3:4:5:6:7::8')); // std: `::` must stand for at least one group
  assert.ok(ok('ipv6.src == 1:2:3:4:5:6:7::8/128')); // ipnet allows it
  assert.ok(bad('ipv6.src == fd00::12345'));
  assert.ok(ok('frame.time_relative > -.5'));
  assert.ok(bad('frame.time_relative > -'));
  assert.ok(ok('eth.src[-2:2] == 00:01'));
  assert.ok(bad('eth.src[0:-1] == 00'));
  assert.ok(ok('doip.vin contains "a\\qb"')); // strings keep unknown escapes for contains
  assert.ok(bad('doip.vin == "a\\qb"'));
});

// ---------- regex engine ----------

const rs = (p, s) => compileRegex(p, { unicode: true, sizeLimit: 262144 }).isMatch(s);
const rb = (p, s) => compileRegex(p, { unicode: false, sizeLimit: 262144 }).isMatch(typeof s === 'string' ? Uint8Array.from(s, c => c.charCodeAt(0)) : s);
const rejects = (p, unicode = true) => {
  try { compileRegex(p, { unicode, sizeLimit: 262144 }); } catch (e) { return e.name === 'RegexError'; }
  return false;
};

test('regex: Rust syntax subset', () => {
  assert.ok(rs('a|b', 'xb') && !rs('^(a|b)$', 'ab'));
  assert.ok(rs('^a{2,3}$', 'aaa') && !rs('^a{2,3}$', 'aaaa') && rs('^a{2}$', 'aa') && rs('^a{2,}$', 'aaaaa'));
  assert.ok(rs('^a+?b*?c??$', 'a'));
  assert.ok(rs('^[a-c[x-z]]+$', 'abzy') && !rs('^[a-z&&[^aeiou]]+$', 'bad') && rs('^[a-z--[aeiou]]+$', 'bcd'));
  assert.ok(rs('^[a-z~~[c-f]]$', 'a') && !rs('^[a-z~~[c-f]]$', 'd'));
  assert.ok(rs('^[[:alpha:]]+[[:^alpha:]]$', 'ab1') && rs('^[]a]+$', ']a]') && rs('^[a-]+$', '-a'));
  assert.ok(rs('\\Aab\\z', 'ab') && !rs('\\Aab\\z', 'abc'));
  assert.ok(rs('(?m)^b$', 'a\nb\nc') && !rs('^b$', 'a\nb\nc'));
  assert.ok(!rs('a.c', 'a\nc') && rs('(?s)a.c', 'a\nc') && rs('a.c', 'a\rc') && !rs('(?R)a.c', 'a\rc'));
  assert.ok(rs('\\bfoo\\b', 'a foo b') && !rs('\\bfoo\\b', 'afoob') && rs('\\Boo', 'foo'));
  assert.ok(rs('\\<foo\\>', 'foo') && rs('\\b{start}foo\\b{end}', 'x foo y'));
  assert.ok(rs('(?i)HeLLo', 'hello') && rs('(?i:a)b', 'Ab') && !rs('(?i:a)b', 'AB') && rs('(?i)[a-c]+', 'ABC'));
  assert.ok(rs('(?i)k', 'K') && rs('(?i)s', 'ſ')); // Kelvin sign, long s
  assert.ok(rs('(?x) a b  # comment\n c', 'abc'));
  assert.ok(rs('(?P<x>a)(?<y>b)', 'ab'));
  assert.ok(rs('\\x41\\x{42}\\u0043\\U00000044\\u{45}', 'ABCDE'));
  assert.ok(rs('\\p{Greek}+', 'αβγ') && rs('\\p{L}', 'é') && !rs('^\\PL$', 'é') && rs('\\p{sc=Greek}', 'Ω'));
  assert.ok(rs('\\pN', '٣') && rs('\\d', '٣')); // Unicode digits in str mode
  assert.ok(rs('\\.\\+\\*\\?\\(\\)\\[\\]\\{\\}\\^\\$\\#\\&\\-\\~\\/\\%', '.+*?()[]{}^$#&-~/%'));
  assert.ok(rs('', 'anything') && rs('a|', 'zzz'));
  assert.ok(rs('(a*)*b', 'aaab') && rs('(?:)', ''));
});

test('regex: bytes mode is ASCII and byte oriented', () => {
  assert.ok(rb('^\\xff\\x00$', Uint8Array.from([0xff, 0])));
  assert.ok(rb('[\\x80-\\xff]', Uint8Array.from([0x41, 0x90])));
  assert.ok(rb('^[^a]$', Uint8Array.from([0xe9])));
  assert.ok(!rb('\\w', Uint8Array.from([0xe9])) && rb('\\W', Uint8Array.from([0xe9])));
  assert.ok(rb('(?i)abc', 'ABC') && !rb('(?i)\\xe9', Uint8Array.from([0xc9])));
  assert.ok(rb('a.c', 'a\rc') && !rb('a.c', 'a\nc'));
  assert.ok(rejects('é', false) && rejects('\\x{e9}', false) && rejects('\\pL', false) && rejects('[é]', false));
});

test('regex: unsupported or invalid patterns are rejected like Rust', () => {
  for (const p of ['(', ')', '[a', 'a{', 'a{2,1}', '*a', '(?=a)', '(?!a)', '(?<=a)', '(?<!a)', '\\1', '\\9', '\\e', '\\k<a>',
    '(?P<a>x)(?P<a>y)', '(?<>a)', '(?z)', '(?i-)', '(?)', '\\p{NotAProperty}', '[z-a]', '\\x{110000}', '\\xZZ', '(?i)*', 'a{,3}',
    '[[:bogus:]]', '\\', '(?u)a']) {
    assert.ok(rejects(p), p);
  }
  assert.ok(rejects('('.repeat(251) + ')'.repeat(251)));
  assert.ok(!rejects('('.repeat(200) + ')'.repeat(200)));
});

test('regex: linear time on hostile patterns and large inputs (no backtracking)', () => {
  const big = new Uint8Array(262144).fill(0x61); // 256 KiB of `a`
  const cases = [['.*foo', big], ['(a|a)*b', big.subarray(0, 4096)], ['(a+)+$b', big.subarray(0, 4096)], ['a*a*a*a*a*b', big],
    ['(?:a?){30}a{30}', big.subarray(0, 30)]];
  for (const [p, input] of cases) {
    const t = performance.now();
    const m = rb(p, input);
    const ms = performance.now() - t;
    assert.equal(typeof m, 'boolean');
    assert.ok(ms < 5000, `${p}: ${ms.toFixed(0)} ms`);
  }
  assert.ok(rb('(?:a?){30}a{30}', big.subarray(0, 30)));
  const t = performance.now();
  assert.ok(!Filter.compile('frame matches ".*foo"').matches(new Decoded(frameMeta(), big)));
  assert.ok(performance.now() - t < 5000);
});

test('regex: size limit counts expanded repetitions', () => {
  assert.ok(rejects('(\\\\w{100}){100}'));
  assert.ok(rejects('a{1000}{1000}'));
  assert.ok(rejects('a{4294967295}'));
  assert.ok(!rejects('a{1000}'));
});
