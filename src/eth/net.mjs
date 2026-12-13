// Link, network and transport layers and the application hand-off.
// Port of loom-eth-decode/src/net.rs (e51cff4^). OWNER: eth-net worker.
//
// The Rust version parsed headers with etherparse 0.21 slices. The small parsers below repeat the
// checks those slices make (lengths, version, IHL, data offset, SLL packet/hardware types, IPv6
// extension chain) and their error Display text, which becomes the warning detail.

import * as doip from './doip.mjs';
import { loc, posFrame } from './model.mjs';
import { be16, be32 } from './rd.mjs';
import * as someip from './someip.mjs';
import { App } from './stream.mjs';
import { fmtIpv4, fmtIpv6, fmtMac, V } from './value.mjs';

/** VLAN tags walked per frame (802.1Q / QinQ). Over: the rest is not decoded (warning). */
export const MAX_VLAN_TAGS = 4;

/** pcap LINKTYPE values handled by decode (Rust `linktype`). */
export const LINKTYPE = Object.freeze({
  /** BSD loopback, host byte order family (macOS `lo0`, Npcap loopback). */
  NULL: 0,
  ETHERNET: 1,
  /** Raw IP (version from the first nibble). */
  RAW: 101,
  /** OpenBSD loopback, network byte order family. */
  LOOP: 108,
  LINUX_SLL: 113,
  IPV4: 228,
  IPV6: 229,
});

// ---- etherparse-equivalent errors ----

const LAYERS = {
  sll: ['Linux Cooked Capture v1 Error', 'Linux Cooked Capture v1 header'],
  eth: ['Ethernet 2 Header Error', 'Ethernet 2 header'],
  vlan: ['VLAN Header Error', 'VLAN header'],
  ipv4: ['IPv4 Header Error', 'IPv4 header'],
  ipAuth: ['IP Authentication Header Error', 'IP Authentication header'],
  ipv6: ['IPv6 Header Error', 'IPv6 header'],
  ipv6Ext: ['IPv6 Extension Header Error', 'IPv6 extension header'],
  ipv6Frag: ['IPv6 Fragment Header Error', 'IPv6 fragment header'],
  udp: ['UDP Header Error', 'UDP header'],
  tcp: ['TCP Header Error', 'TCP header'],
  icmp: ['ICMP Packet Error', 'ICMP packet'],
  icmpTs: ['ICMP Timestamp Error', 'ICMP timestamp message'],
  icmpTsReply: ['ICMP Timestamp Reply Error', 'ICMP timestamp reply message'],
  icmpv6: ['ICMPv6 Packet Error', 'ICMPv6 packet'],
  arp: ['Address Resolution Protocol Packet Error', 'Address Resolution Protocol packet'],
};
const LEN_SOURCES = {
  slice: 'slice length',
  arp: 'length calculated from the ARP \'hw_addr_size\' & \'proto_addr_size\' fields',
};

/** etherparse `LenError` Display text. */
function lenError(layer, required, len, source = 'slice', start = 0) {
  const [title, name] = LAYERS[layer];
  const src = LEN_SOURCES[source];
  const at = start > 0 ? ` ('${name}' starts at overall parsed byte ${start})` : '';
  if (required > len) {
    return `${title}: Not enough data to decode '${name}'. ${required} byte(s) would be required, but only ${len} byte(s) are available based on the ${src}${at}.`;
  }
  return `${title}: Length of ${len} byte(s) is too big for an '${name}' (maximum is ${required} bytes). The ${src} was used to determine the length${at}.`;
}

const hex4U = n => n.toString(16).toUpperCase().padStart(4, '0');
const hex4 = n => n.toString(16).padStart(4, '0');
const sub = (b, start, end = b.length) => (start <= end && end <= b.length ? b.subarray(start, end) : new Uint8Array(0));

// ArpHardwareId Debug names (etherparse), used in the SLL "unsupported hardware type" text.
const ARP_HW_NAMES = new Map([
  [0, 'from KA9Q: NET/ROM pseudo'], [1, 'Ethernet'], [2, 'Experimental Ethernet'], [3, 'AX.25 Level 2'],
  [4, 'PROnet token ring'], [5, 'Chaosnet'], [6, 'IEEE 802.2 Ethernet/TR/TB'], [7, 'ARCnet'],
  [8, 'APPLEtalk or Hyperchannel'], [9, 'Lanstar'], [10, 'Autonet Short Address'], [11, 'LocalTalk'],
  [12, 'LocalNet'], [13, 'Ultra link'], [14, 'SMDS'], [15, 'Frame Relay DLCI'],
  [16, 'Asynchronous Transmission Mode (ATM) JXB2'], [17, 'HDLC'], [18, 'Fibre Channel'], [19, 'ATM'],
  [20, 'Serial Line'], [21, 'Asynchronous Transmission Mode (ATM)'], [22, 'MIL-STD-188-220'],
  [23, 'Metricom STRIP (new IANA id)'], [24, 'IEEE 1394 IPv4 - RFC 2734'], [25, 'MAPOS'], [26, 'Twinaxial'],
  [27, 'EUI-64'], [28, 'HIPARP'], [29, 'IP and ARP over ISO 7816-3'], [30, 'ARPSec'], [31, 'IPsec tunnel'],
  [32, 'InfiniBand'], [33, 'TIA-102 Project 25 Common Air Interface (CAI)'], [34, 'Wiegand Interface'],
  [35, 'Pure IP'], [36, 'HW_EXP1'], [37, 'HFI'], [38, 'Unified Bus (UB)'], [256, 'SLIP'], [257, 'CSLIP'],
  [258, 'SLIP6'], [259, 'CSLIP6'], [260, 'Notional KISS type'], [264, 'ADAPT'], [270, 'ROSE'],
  [271, 'CCITT X.25'], [272, 'Boards with X.25 in firmware'], [280, 'Controller Area Network'], [512, 'PPP'],
  [513, 'Cisco HDLC'], [516, 'LAPB'], [517, 'Digital\'s DDCMP protocol'], [518, 'Raw HDLC'], [519, 'Raw IP'],
  [768, 'IPIP tunnel'], [769, 'IP6IP6 tunnel'], [770, 'Frame Relay Access Device'], [771, 'SKIP vif'],
  [772, 'Loopback device'], [773, 'Localtalk device'], [774, 'Fiber Distributed Data Interface'],
  [775, 'AP1000 BIF'], [776, 'sit0 device - IPv6-in-IPv4'], [777, 'IP over DDP tunneller'], [778, 'GRE over IP'],
  [779, 'PIMSM register interface'], [780, 'High Performance Parallel Interface'], [781, 'Nexus 64Mbps Ash'],
  [782, 'Acorn Econet'], [783, 'Linux-IrDA'], [784, 'Point to point fibrechannel'],
  [785, 'Fibrechannel arbitrated loop'], [786, 'Fibrechannel public loop'], [787, 'Fibrechannel fabric'],
  [800, 'Magic type ident for TR'], [801, 'IEEE 802.11'], [802, 'IEEE 802.11 + Prism2 header'],
  [803, 'IEEE 802.11 + radiotap header'], [804, 'IEEE 802.15.4'], [805, 'IEEE 802.15.4 network monitor'],
  [820, 'PhoNet media type'], [821, 'PhoNet pipe header'], [822, 'CAIF media type'], [823, 'GRE over IPv6'],
  [824, 'Netlink header'], [825, 'IPv6 over LoWPAN'], [826, 'Vsock monitor header'],
]);
function arpHwDebug(id) {
  if (id === 0xffff) return '0xFFFF (Void type, nothing is known)';
  if (id === 0xfffe) return '0xFFFE (zero header length)';
  const name = ARP_HW_NAMES.get(id);
  return name ? `${id} (${name})` : '0x' + hex4U(id);
}

// SLL protocol field values that etherparse reads as Linux non-standard ether types, not EtherTypes.
const SLL_NONSTANDARD = new Set([0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0c, 0x0d, 0x0e, 0x10, 0x11,
  0x15, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x1b, 0x1c, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa]);
// ARP hardware types etherparse accepts in an SLL header besides Ethernet: NETLINK, IPGRE, RADIOTAP, FRAD.
const SLL_OTHER_HW = new Set([824, 778, 803, 770]);

/** LinuxSllHeaderSlice::from_slice: { etherType: number|null } or { error }. */
function parseSll(f) {
  if (f.length < 16) return { error: lenError('sll', 16, f.length) };
  const pkt = be16(f, 0);
  if (pkt > 7) {
    return { error: `Linux cooked capture v1 (SLL) Header Error: Encountered '${pkt}' as the packet type, but its not supported.` };
  }
  const hw = be16(f, 2);
  const proto = be16(f, 14);
  if (hw === 1) return { etherType: SLL_NONSTANDARD.has(proto) ? null : proto };
  if (SLL_OTHER_HW.has(hw)) return { etherType: null };
  return { error: `Linux cooked capture v1 (SLL)  Header Error:  Encountered '${arpHwDebug(hw)}' as the ARP harware type, but its not supported.` };
}

/** Ipv4HeaderSlice::from_slice: { hl } or { error }. */
function parseIpv4(b) {
  if (b.length < 20) return { error: lenError('ipv4', 20, b.length) };
  const version = b[0] >> 4;
  const ihl = b[0] & 0xf;
  if (version !== 4) {
    return { error: `IPv4 Header Error: Encountered '${version}' as IP version number in the IPv4 header (must be '4' in an IPv4 header).` };
  }
  if (ihl < 5) {
    return { error: `IPv4 Header Error: The 'internet header length' value '${ihl}' present in the IPv4 header is smaller than the minimum size of an IPv4 header. The minimum allowed value is '5'.` };
  }
  if (b.length < ihl * 4) return { error: lenError('ipv4', ihl * 4, b.length) };
  return { hl: ihl * 4 };
}

/** Ipv6HeaderSlice::from_slice: {} or { error }. */
function parseIpv6(b) {
  if (b.length < 40) return { error: lenError('ipv6', 40, b.length) };
  const version = b[0] >> 4;
  if (version !== 6) {
    return { error: `IPv6 Header Error: Encountered '${version}' as IP version number in the IPv6 header (must be '6' in an IPv6 header).` };
  }
  return {};
}

const IPV6_HOP_BY_HOP = 0, IPV6_ROUTE = 43, IPV6_FRAG = 44, AUTH = 51, IPV6_DEST_OPTIONS = 60;

/**
 * Ipv6ExtensionsSlice::from_slice: walks hop-by-hop (first only), routing, destination options,
 * fragment and authentication headers. Returns { fragmented, next, tailLen } or { error }.
 */
function parseIpv6Exts(first, payload) {
  let at = 0;
  let next = first;
  let fragmented = false;
  const raw = () => {
    const rest = payload.length - at;
    if (rest < 8) return { error: lenError('ipv6Ext', 8, rest, 'slice', at) };
    const len = (payload[at + 1] + 1) * 8;
    if (rest < len) return { error: lenError('ipv6Ext', len, rest, 'slice', at) };
    return { len };
  };
  if (next === IPV6_HOP_BY_HOP) {
    const h = raw();
    if (h.error) return h;
    next = payload[at];
    at += h.len;
  }
  for (;;) {
    const rest = payload.length - at;
    if (next === IPV6_HOP_BY_HOP) {
      return { error: 'IPv6 Extension Header Error: Encountered an IPv6 hop-by-hop header not directly after the IPv6 header. This is not allowed according to RFC 8200.' };
    } else if (next === IPV6_DEST_OPTIONS || next === IPV6_ROUTE) {
      const h = raw();
      if (h.error) return h;
      next = payload[at];
      at += h.len;
    } else if (next === IPV6_FRAG) {
      if (rest < 8) return { error: lenError('ipv6Frag', 8, rest, 'slice', at) };
      const word = be16(payload, at + 2);
      // The fragment header fragments the payload when MF is set or the offset is not zero.
      fragmented = fragmented || (word & 1) !== 0 || (word >> 3) !== 0;
      next = payload[at];
      at += 8;
    } else if (next === AUTH) {
      if (rest < 12) return { error: lenError('ipAuth', 12, rest, 'slice', at) };
      const enc = payload[at + 1];
      if (enc < 1) {
        return { error: 'IP Authentication Header Error: Payload Length too small (0). The payload length must be at least 1.' };
      }
      const len = (enc + 2) * 4; // in 4-octet units, unlike the other extension headers
      if (rest < len) return { error: lenError('ipAuth', len, rest, 'slice', at) };
      next = payload[at];
      at += len;
    } else {
      break;
    }
  }
  return { fragmented, next, tailLen: payload.length - at };
}

/** Icmpv4Slice::from_slice: null or the error text. */
function icmp4Error(seg) {
  if (seg.length < 8) return lenError('icmp', 8, seg.length);
  // Timestamp (13) and timestamp reply (14) with code 0 must be exactly 20 bytes.
  if ((seg[0] === 13 || seg[0] === 14) && seg[1] === 0 && seg.length !== 20) {
    return lenError(seg[0] === 13 ? 'icmpTs' : 'icmpTsReply', 20, seg.length);
  }
  return null;
}

/** TcpHeaderSlice::from_slice: { hl } or { error }. */
function parseTcp(seg) {
  if (seg.length < 20) return { error: lenError('tcp', 20, seg.length) };
  const hl = (seg[12] & 0xf0) >> 2;
  if (hl < 20) {
    return { error: `TCP Header Error: 'data offset' too small (${hl >> 2}). The 'data offset' must be at least 5 so the data is not overlapping with the TCP header itself.` };
  }
  if (seg.length < hl) return { error: lenError('tcp', hl, seg.length) };
  return { hl };
}

// ---- decoding ----

/** Per-packet summary state (Rust `Ctx`). */
const newCtx = () => ({ proto: 'Frame', src: '', dst: '', info: '', vlan: 0, vlanTags: 0 });

const U32_MAX = 0xffff_ffff;

/** Decodes `frame` (already cut to MAX_FRAME_BYTES) into `d`. */
export function run(d, lt, frame, streams) {
  const c = newCtx();
  const wireLen = d.meta.origLen ?? Math.min(frame.length, U32_MAX);
  const fl = d.pushLayer('frame', `Frame ${d.meta.seq}: ${wireLen} bytes`, posFrame(0, frame.length));
  d.add(fl, 'frame.len', V.uint(wireLen));
  d.add(fl, 'frame.cap_len', V.uint(frame.length));
  const ll = d.pushLayer('loom', 'Loom');
  d.add(ll, 'loom.seq', V.uint(d.meta.seq));
  if (d.meta.dir) d.add(ll, 'loom.dir', V.str(d.meta.dir));
  d.add(ll, 'loom.origin', V.str(d.meta.origin ?? 'device'));
  if (d.meta.requestId !== null && d.meta.requestId !== undefined) d.add(ll, 'loom.request_id', V.str(d.meta.requestId));

  switch (lt) {
    case LINKTYPE.ETHERNET: ethernet(d, c, frame, 0, streams); break;
    case LINKTYPE.NULL:
    case LINKTYPE.LOOP: nullLoop(d, c, frame, lt, streams); break;
    case LINKTYPE.RAW: {
      const version = frame.length ? frame[0] >> 4 : null;
      if (version === 4) ipv4(d, c, frame, 0, frame.length, streams);
      else if (version === 6) ipv6(d, c, frame, 0, frame.length, streams);
      else d.warn('malformed', 'frame', 'raw IP: unknown version nibble');
      break;
    }
    case LINKTYPE.IPV4: ipv4(d, c, frame, 0, frame.length, streams); break;
    case LINKTYPE.IPV6: ipv6(d, c, frame, 0, frame.length, streams); break;
    case LINKTYPE.LINUX_SLL: sll(d, c, frame, streams); break;
    default:
      d.warn('unknown_linktype', 'frame', `linktype ${lt} not decoded`);
      c.info = `Linktype ${lt}`;
  }

  let proto = c.proto;
  if (d.hasProtocol('uds')) proto = 'DoIP/UDS';
  else if (d.hasProtocol('doip')) proto = 'DoIP';
  else if (d.hasProtocol('someipsd')) proto = 'SOME/IP-SD';
  else if (d.hasProtocol('someip')) proto = 'SOME/IP';
  d.summary.proto = proto;
  d.summary.src = c.src;
  d.summary.dst = c.dst;
  d.summary.len = wireLen;
  d.setInfo(c.info);
}

function nullLoop(d, c, f, lt, streams) {
  if (f.length < 4) {
    d.warn('malformed', 'null', 'loopback header needs 4 bytes');
    return;
  }
  const be = be32(f, 0);
  const le = (f[0] | (f[1] << 8) | (f[2] << 16) | (f[3] << 24)) >>> 0;
  // NULL uses the capturing host's byte order, LOOP uses network order.
  const fam = lt === LINKTYPE.LOOP || be <= 0xff ? be : le;
  const l = d.pushLayer('null', `Null/Loopback family ${fam}`, posFrame(0, 4));
  d.add(l, 'null.family', V.uint(fam), posFrame(0, 4));
  c.proto = 'Null';
  if (fam === 2) ipv4(d, c, f, 4, f.length, streams);
  else if (fam === 24 || fam === 28 || fam === 30) ipv6(d, c, f, 4, f.length, streams);
  else c.info = `Loopback family ${fam}`;
}

function sll(d, c, f, streams) {
  const h = parseSll(f);
  if (h.error) {
    d.warn('malformed', 'sll', h.error);
    return;
  }
  const n = 16;
  const l = d.pushLayer('sll', 'Linux cooked capture', posFrame(0, n));
  d.add(l, 'sll.pkttype', V.uint(be16(f, 0) ?? 0), posFrame(0, 2));
  d.add(l, 'sll.hatype', V.uint(be16(f, 2)), posFrame(2, 2));
  const et = be16(f, 14) ?? 0;
  d.add(l, 'sll.etype', V.uint(et), posFrame(14, 2));
  c.proto = 'SLL';
  if (h.etherType !== null) ethertype(d, c, f, n, h.etherType, streams);
  else c.info = `Linux cooked protocol 0x${hex4U(et)}`;
}

function ethernet(d, c, f, off, streams) {
  const rest = sub(f, off);
  if (rest.length < 14) {
    d.warn('malformed', 'eth', lenError('eth', 14, rest.length));
    c.info = '[Malformed Ethernet]';
    return;
  }
  const dst = rest.subarray(0, 6);
  const src = rest.subarray(6, 12);
  const et = be16(rest, 12);
  const l = d.pushLayer('eth', `Ethernet II, Src: ${fmtMac(src)}, Dst: ${fmtMac(dst)}`, posFrame(off, 14));
  d.add(l, 'eth.dst', V.mac(dst), posFrame(off, 6));
  d.add(l, 'eth.src', V.mac(src), posFrame(off + 6, 6));
  d.add(l, 'eth.type', V.uint(et), posFrame(off + 12, 2));
  c.proto = 'Ethernet';
  c.src = fmtMac(src);
  c.dst = fmtMac(dst);
  ethertype(d, c, f, off + 14, et, streams);
}

function ethertype(d, c, f, off, et, streams) {
  switch (et) {
    case 0x8100: case 0x88a8: case 0x9100: vlan(d, c, f, off, streams); break;
    case 0x0800: ipv4(d, c, f, off, f.length, streams); break;
    case 0x86dd: ipv6(d, c, f, off, f.length, streams); break;
    case 0x0806: arp(d, c, f, off); break;
    default: c.info = `Ethertype 0x${hex4U(et)}`;
  }
}

function vlan(d, c, f, off, streams) {
  if (c.vlanTags >= MAX_VLAN_TAGS) {
    d.warn('limit_layers', 'vlan', `more than ${MAX_VLAN_TAGS} VLAN tags`);
    return;
  }
  const rest = sub(f, off);
  if (rest.length < 4) {
    d.warn('malformed', 'vlan', lenError('vlan', 4, rest.length));
    return;
  }
  const pcp = (rest[0] >> 5) & 0x7;
  const dei = (rest[0] & 0x10) !== 0;
  const id = ((rest[0] & 0x0f) << 8) | rest[1];
  const et = be16(rest, 2);
  const l = d.pushLayer('vlan', `802.1Q Virtual LAN, PRI: ${pcp}, ID: ${id}`, posFrame(off, 4));
  d.add(l, 'vlan.priority', V.uint(pcp), posFrame(off, 2));
  d.add(l, 'vlan.dei', V.bool(dei), posFrame(off, 2));
  d.add(l, 'vlan.id', V.uint(id), posFrame(off, 2));
  d.add(l, 'vlan.etype', V.uint(et), posFrame(off + 2, 2));
  if (c.vlanTags === 0) c.vlan = id;
  c.vlanTags += 1;
  ethertype(d, c, f, off + 4, et, streams);
}

function arp(d, c, f, off) {
  const rest = sub(f, off);
  if (rest.length < 8) {
    d.warn('malformed', 'arp', lenError('arp', 8, rest.length));
    return;
  }
  const hs = rest[4];
  const ps = rest[5];
  const n = 8 + hs * 2 + ps * 2;
  if (rest.length < n) {
    d.warn('malformed', 'arp', lenError('arp', n, rest.length, 'arp'));
    return;
  }
  const op = be16(rest, 6);
  const l = d.pushLayer('arp', `Address Resolution Protocol (op ${op})`, posFrame(off, n));
  d.add(l, 'arp.hw.type', V.uint(be16(rest, 0)), posFrame(off, 2));
  d.add(l, 'arp.proto.type', V.uint(be16(rest, 2)), posFrame(off + 2, 2));
  d.add(l, 'arp.opcode', V.uint(op), posFrame(off + 6, 2));
  // Addresses are used only when their sizes are the Ethernet / IPv4 ones.
  const sha = hs === 6 ? rest.subarray(8, 8 + hs) : null;
  const spa = ps === 4 ? rest.subarray(8 + hs, 8 + hs + ps) : null;
  const tha = hs === 6 ? rest.subarray(8 + hs + ps, 8 + 2 * hs + ps) : null;
  const tpa = ps === 4 ? rest.subarray(8 + 2 * hs + ps, 8 + 2 * hs + 2 * ps) : null;
  const oSha = off + 8;
  const oSpa = oSha + hs;
  const oTha = oSpa + ps;
  const oTpa = oTha + hs;
  if (sha) d.add(l, 'arp.src.hw_mac', V.mac(sha), posFrame(oSha, 6));
  if (spa) d.add(l, 'arp.src.proto_ipv4', V.ipv4(spa), posFrame(oSpa, 4));
  if (tha) d.add(l, 'arp.dst.hw_mac', V.mac(tha), posFrame(oTha, 6));
  if (tpa) d.add(l, 'arp.dst.proto_ipv4', V.ipv4(tpa), posFrame(oTpa, 4));
  c.proto = 'ARP';
  const s = x => (x ? fmtIpv4(x) : '?');
  if (op === 1) c.info = `Who has ${s(tpa)}? Tell ${s(spa)}`;
  else if (op === 2) c.info = `${s(spa)} is at ${sha ? fmtMac(sha) : '?'}`;
  else c.info = `ARP opcode ${op}`;
}

function ipv4(d, c, f, off, end, streams) {
  const rest = sub(f, off, end);
  const h = parseIpv4(rest);
  if (h.error) {
    d.warn('malformed', 'ip', h.error);
    c.info = '[Malformed IPv4]';
    return;
  }
  const hl = h.hl;
  const total = be16(rest, 2);
  const src = rest.subarray(12, 16);
  const dst = rest.subarray(16, 20);
  const proto = rest[9];
  const ident = be16(rest, 4);
  const df = (rest[6] & 0x40) !== 0;
  const mf = (rest[6] & 0x20) !== 0;
  const l = d.pushLayer('ip', `Internet Protocol Version 4, Src: ${fmtIpv4(src)}, Dst: ${fmtIpv4(dst)}`,
    posFrame(off, Math.min(total, rest.length)));
  d.add(l, 'ip.version', V.uint(4), posFrame(off, 1));
  d.add(l, 'ip.hdr_len', V.uint(hl), posFrame(off, 1));
  d.add(l, 'ip.dsfield', V.uint(rest[1]), posFrame(off + 1, 1));
  d.add(l, 'ip.len', V.uint(total), posFrame(off + 2, 2));
  d.add(l, 'ip.id', V.uint(ident), posFrame(off + 4, 2));
  d.add(l, 'ip.flags.df', V.bool(df), posFrame(off + 6, 1));
  d.add(l, 'ip.flags.mf', V.bool(mf), posFrame(off + 6, 1));
  const frag = (be16(rest, 6) & 0x1fff) * 8;
  d.add(l, 'ip.frag_offset', V.uint(frag), posFrame(off + 6, 2));
  d.add(l, 'ip.ttl', V.uint(rest[8]), posFrame(off + 8, 1));
  d.add(l, 'ip.proto', V.uint(proto), posFrame(off + 9, 1));
  d.add(l, 'ip.checksum', V.uint(be16(rest, 10)), posFrame(off + 10, 2));
  d.add(l, 'ip.src', V.ipv4(src), posFrame(off + 12, 4));
  d.add(l, 'ip.dst', V.ipv4(dst), posFrame(off + 16, 4));
  c.proto = 'IPv4';
  c.src = fmtIpv4(src);
  c.dst = fmtIpv4(dst);
  if (total < hl) {
    d.warn('malformed', 'ip', `total length ${total} below header length ${hl}`);
    return;
  }
  if (total > rest.length) d.warn('truncated', 'ip', `total length ${total}, captured ${rest.length}`);
  if (mf || frag > 0) {
    d.warn('ip_fragment', 'ip', `fragment offset ${frag}, MF ${mf}`);
    c.info = `Fragmented IP protocol (proto=${proto}, off=${frag}, ID=0x${hex4(ident)})`;
    return;
  }
  const pend = off + Math.min(total, rest.length);
  transport(d, c, f, proto, off + hl, pend, { ip: Uint8Array.from(src) }, { ip: Uint8Array.from(dst) }, streams);
}

function ipv6(d, c, f, off, end, streams) {
  const rest = sub(f, off, end);
  const h = parseIpv6(rest);
  if (h.error) {
    d.warn('malformed', 'ipv6', h.error);
    c.info = '[Malformed IPv6]';
    return;
  }
  const src = rest.subarray(8, 24);
  const dst = rest.subarray(24, 40);
  const plen = be16(rest, 4);
  const nxt = rest[6];
  const l = d.pushLayer('ipv6', `Internet Protocol Version 6, Src: ${fmtIpv6(src)}, Dst: ${fmtIpv6(dst)}`,
    posFrame(off, Math.min(40 + plen, rest.length)));
  d.add(l, 'ipv6.version', V.uint(6), posFrame(off, 1));
  d.add(l, 'ipv6.tclass', V.uint(((rest[0] << 4) | (rest[1] >> 4)) & 0xff), posFrame(off, 2));
  d.add(l, 'ipv6.flow', V.uint(((rest[1] & 0xf) << 16) | (rest[2] << 8) | rest[3]), posFrame(off + 1, 3));
  d.add(l, 'ipv6.plen', V.uint(plen), posFrame(off + 4, 2));
  d.add(l, 'ipv6.nxt', V.uint(nxt), posFrame(off + 6, 1));
  d.add(l, 'ipv6.hlim', V.uint(rest[7]), posFrame(off + 7, 1));
  d.add(l, 'ipv6.src', V.ipv6(src), posFrame(off + 8, 16));
  d.add(l, 'ipv6.dst', V.ipv6(dst), posFrame(off + 24, 16));
  c.proto = 'IPv6';
  c.src = fmtIpv6(src);
  c.dst = fmtIpv6(dst);
  const pstart = off + 40;
  const avail = Math.max(0, rest.length - 40);
  if (plen > avail) d.warn('truncated', 'ipv6', `payload length ${plen}, captured ${avail}`);
  const pend = pstart + (plen === 0 ? avail : Math.min(plen, avail));
  const payload = sub(f, pstart, pend);
  const exts = parseIpv6Exts(nxt, payload);
  if (exts.error) {
    d.warn('malformed', 'ipv6', exts.error);
    return;
  }
  if (exts.fragmented) {
    d.warn('ip_fragment', 'ipv6', 'fragmented IPv6 payload');
    c.info = 'Fragmented IPv6 payload';
    return;
  }
  const toff = pend - exts.tailLen;
  transport(d, c, f, exts.next, toff, pend, { ip: Uint8Array.from(src) }, { ip: Uint8Array.from(dst) }, streams);
}

/** `src`/`dst` are { ip } (4 or 16 bytes); the transport decoders add the port. */
function transport(d, c, f, proto, off, end, src, dst, streams) {
  const seg = sub(f, off, end);
  switch (proto) {
    case 1: icmp4(d, c, seg, off); break;
    case 58: icmp6(d, c, seg, off); break;
    case 17: udp(d, c, seg, off, src, dst, streams); break;
    case 6: tcp(d, c, seg, off, src, dst, streams); break;
    default: c.info = `IP protocol ${proto}`;
  }
}

function icmp4(d, c, seg, off) {
  const error = icmp4Error(seg);
  if (error) {
    d.warn('malformed', 'icmp', error);
    return;
  }
  const t = seg[0], code = seg[1];
  const l = d.pushLayer('icmp', 'Internet Control Message Protocol', posFrame(off, seg.length));
  d.add(l, 'icmp.type', V.uint(t), posFrame(off, 1));
  d.add(l, 'icmp.code', V.uint(code), posFrame(off + 1, 1));
  d.add(l, 'icmp.checksum', V.uint(be16(seg, 2)), posFrame(off + 2, 2));
  c.proto = 'ICMP';
  const id = be16(seg, 4), sq = be16(seg, 6);
  if (t === 0 || t === 8) {
    d.add(l, 'icmp.ident', V.uint(id), posFrame(off + 4, 2));
    d.add(l, 'icmp.seq', V.uint(sq), posFrame(off + 6, 2));
    c.info = `Echo (ping) ${t === 8 ? 'request' : 'reply'} id=0x${hex4(id)}, seq=${sq}`;
  } else if (t === 3) c.info = `Destination unreachable (code ${code})`;
  else if (t === 11) c.info = `Time-to-live exceeded (code ${code})`;
  else c.info = `ICMP type ${t} code ${code}`;
}

const ICMPV6_NAMES = { 133: 'Router Solicitation', 134: 'Router Advertisement', 135: 'Neighbor Solicitation', 136: 'Neighbor Advertisement' };

function icmp6(d, c, seg, off) {
  if (seg.length < 8) {
    d.warn('malformed', 'icmpv6', lenError('icmpv6', 8, seg.length));
    return;
  }
  const t = seg[0], code = seg[1];
  const l = d.pushLayer('icmpv6', 'Internet Control Message Protocol v6', posFrame(off, seg.length));
  d.add(l, 'icmpv6.type', V.uint(t), posFrame(off, 1));
  d.add(l, 'icmpv6.code', V.uint(code), posFrame(off + 1, 1));
  d.add(l, 'icmpv6.checksum', V.uint(be16(seg, 2)), posFrame(off + 2, 2));
  c.proto = 'ICMPv6';
  const id = be16(seg, 4), sq = be16(seg, 6);
  if (t === 128 || t === 129) {
    d.add(l, 'icmpv6.echo.identifier', V.uint(id), posFrame(off + 4, 2));
    d.add(l, 'icmpv6.echo.sequence_number', V.uint(sq), posFrame(off + 6, 2));
    c.info = `Echo (ping) ${t === 128 ? 'request' : 'reply'} id=0x${hex4(id)}, seq=${sq}`;
  } else c.info = ICMPV6_NAMES[t] ?? `ICMPv6 type ${t} code ${code}`;
}

/** (B3a) `src`/`dst`/`streams` number the UDP conversation (`udp.stream`). */
function udp(d, c, seg, off, src, dst, streams) {
  if (seg.length < 8) {
    d.warn('malformed', 'udp', lenError('udp', 8, seg.length));
    return;
  }
  const sp = be16(seg, 0), dp = be16(seg, 2), ul = be16(seg, 4);
  const l = d.pushLayer('udp', `User Datagram Protocol, Src Port: ${sp}, Dst Port: ${dp}`,
    posFrame(off, Math.min(seg.length, Math.max(ul, 8))));
  d.add(l, 'udp.srcport', V.uint(sp), posFrame(off, 2));
  d.add(l, 'udp.dstport', V.uint(dp), posFrame(off + 2, 2));
  d.add(l, 'udp.length', V.uint(ul), posFrame(off + 4, 2));
  d.add(l, 'udp.checksum', V.uint(be16(seg, 6)), posFrame(off + 6, 2));
  const w = [];
  const sid = streams.udpConversation(c.vlan, { ...src, port: sp }, { ...dst, port: dp }, d.meta.tsNs, w);
  for (const [code, msg] of w) d.warn(code, 'udp', msg);
  d.add(l, 'udp.stream', V.uint(sid));
  c.proto = 'UDP';
  if (ul < 8) {
    d.warn('malformed', 'udp', `length ${ul} below 8`);
    return;
  }
  if (ul > seg.length) d.warn('truncated', 'udp', `length ${ul}, captured ${seg.length}`);
  const payload = sub(seg, 8, Math.min(ul, seg.length));
  c.info = `${sp} → ${dp} Len=${ul - 8}`;
  if (payload.length === 0) return;
  const at = loc(0, off + 8);
  const rule = streams.lookupDecodeAs('udp', sp, dp);
  let infos = [];
  if (rule) {
    d.warn('decode_as', 'udp', `UDP port ${rule.port} decoded as ${rule.proto} (Decode As)`);
    infos = rule.proto === 'doip' ? doip.decodeDatagram(d, payload, at) : someip.decodeDatagram(d, payload, at);
  } else if (sp === doip.DOIP_PORT || dp === doip.DOIP_PORT) {
    infos = doip.decodeDatagram(d, payload, at);
  } else if (sp === someip.SOMEIP_SD_PORT || dp === someip.SOMEIP_SD_PORT
    || (Math.min(sp, dp) >= 1024 && someip.looksLike(payload))) {
    infos = someip.decodeDatagram(d, payload, at);
  }
  if (infos.length) c.info = infos.join('; ');
}

const TCP_FLAG_NAMES = [[0x01, 'FIN'], [0x02, 'SYN'], [0x04, 'RST'], [0x08, 'PSH'], [0x10, 'ACK'], [0x20, 'URG']];

function tcp(d, c, seg, off, src, dst, streams) {
  const h = parseTcp(seg);
  if (h.error) {
    d.warn('malformed', 'tcp', h.error);
    return;
  }
  const hl = h.hl;
  const sp = be16(seg, 0), dp = be16(seg, 2);
  const seqRaw = be32(seg, 4), ackRaw = be32(seg, 8);
  const bits = seg[13];
  const has = bit => (bits & bit) !== 0;
  const window = be16(seg, 14);
  const payload = seg.subarray(hl);
  const r = streams.feed({
    vlan: c.vlan,
    src: { ...src, port: sp },
    dst: { ...dst, port: dp },
    seq: seqRaw,
    ack: ackRaw,
    syn: has(0x02),
    ackFlag: has(0x10),
    fin: has(0x01),
    rst: has(0x04),
    payload,
    pktSeq: d.meta.seq,
    tsNs: d.meta.tsNs,
  });
  d.tcpRel = { seqFromSyn: r.seqFromSyn, ackFromSyn: r.ackFromSyn };
  for (const [code, msg] of r.warnings) d.warn(code, 'tcp', msg);
  const rule = streams.lookupDecodeAs('tcp', sp, dp);
  if (rule) d.warn('decode_as', 'tcp', `TCP port ${rule.port} decoded as ${rule.proto} (Decode As)`);
  const flags16 = be16(seg, 12) & 0x0fff;
  const l = d.pushLayer('tcp',
    `Transmission Control Protocol, Src Port: ${sp}, Dst Port: ${dp}, Seq: ${r.relSeq}, Len: ${payload.length}`,
    posFrame(off, hl));
  d.add(l, 'tcp.srcport', V.uint(sp), posFrame(off, 2));
  d.add(l, 'tcp.dstport', V.uint(dp), posFrame(off + 2, 2));
  d.add(l, 'tcp.stream', V.uint(r.stream));
  d.add(l, 'tcp.len', V.uint(payload.length));
  d.add(l, 'tcp.seq', V.uint(r.relSeq), posFrame(off + 4, 4));
  d.add(l, 'tcp.seq_raw', V.uint(seqRaw), posFrame(off + 4, 4));
  if (r.relAck !== null) d.add(l, 'tcp.ack', V.uint(r.relAck), posFrame(off + 8, 4));
  if (has(0x10)) d.add(l, 'tcp.ack_raw', V.uint(ackRaw), posFrame(off + 8, 4));
  d.add(l, 'tcp.hdr_len', V.uint(hl), posFrame(off + 12, 1));
  d.add(l, 'tcp.flags', V.uint(flags16), posFrame(off + 12, 2));
  for (const [name, bit] of [['tcp.flags.fin', 0x01], ['tcp.flags.syn', 0x02], ['tcp.flags.reset', 0x04],
    ['tcp.flags.push', 0x08], ['tcp.flags.ack', 0x10], ['tcp.flags.urg', 0x20]]) {
    d.addFull(l, name, V.bool(has(bit)), null, posFrame(off + 13, 1), 1);
  }
  d.add(l, 'tcp.window_size_value', V.uint(window), posFrame(off + 14, 2));
  d.add(l, 'tcp.checksum', V.uint(be16(seg, 16)), posFrame(off + 16, 2));
  let tags = '';
  if (r.retransmission) {
    d.add(l, 'tcp.analysis.retransmission', V.bool(true));
    tags += '[TCP Retransmission] ';
  }
  if (r.outOfOrder) {
    d.add(l, 'tcp.analysis.out_of_order', V.bool(true));
    tags += '[TCP Out-Of-Order] ';
  }
  if (r.lostSegment) {
    d.add(l, 'tcp.analysis.lost_segment', V.bool(true));
    tags += '[TCP Previous segment not captured] ';
  }
  c.proto = 'TCP';
  const ack = r.relAck !== null ? ` Ack=${r.relAck}` : '';
  const flagText = TCP_FLAG_NAMES.filter(([bit]) => has(bit)).map(([, name]) => name).join(', ');
  c.info = `${tags}${sp} → ${dp} [${flagText}] Seq=${r.relSeq}${ack} Win=${window} Len=${payload.length}`;
  const infos = [];
  for (const p of r.pdus) {
    // A PDU wholly inside this segment points into the frame; otherwise it gets its own buffer
    // (255 = no buffer left: positions then resolve to empty bytes, like Rust's u8::MAX).
    const at = p.payloadOff !== null ? loc(0, off + hl + p.payloadOff) : loc(d.addBuffer(p.bytes) ?? 255, 0);
    const first = p.firstPkt !== d.meta.seq ? p.firstPkt : null;
    infos.push(p.app === App.Doip ? doip.decode(d, p.bytes, at, first) : someip.decodeMsg(d, p.bytes, at, first));
  }
  if (infos.length) c.info = tags + infos.join('; ');
  else if (r.partial && payload.length) c.info += ' [TCP segment of a reassembled PDU]';
}
