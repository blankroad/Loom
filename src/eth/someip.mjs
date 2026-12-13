// SOME/IP and SOME/IP-SD decoder. Port of loom-eth-decode/src/someip.rs.
// OWNER: eth-auto worker. FROZEN EXPORTS as below.
//
// Direct implementation (the Rust crate rejected someip_parse: unsafe SD iterators, uncapped owned
// vectors, no byte offsets for hex highlighting). The wire format is small, so it is parsed here with
// explicit caps. Payload semantics (FIBEX/ARXML) are out of scope.
import { Decoded, locPos } from './model.mjs';
import { arr, be16, be24, be32, u8At } from './rd.mjs';
import { V } from './value.mjs';

/** SOME/IP-SD port. */
export const SOMEIP_SD_PORT = 30490;
/** SOME/IP header length (message id .. return code). */
export const HEADER_LEN = 16;
/** Messages decoded from one UDP datagram. Over: ignored with a warning. */
export const MAX_MSGS_PER_DATAGRAM = 64;
/** SD entries decoded per message. Over: ignored with a warning. */
export const MAX_SD_ENTRIES = 64;
/** SD options decoded per message. Over: ignored with a warning. */
export const MAX_SD_OPTIONS = 64;

const SD_SERVICE = 0xffff;
const SD_METHOD = 0x8100;

const MSG_TYPES = new Map([
  [0x00, 'REQUEST'],
  [0x01, 'REQUEST_NO_RETURN'],
  [0x02, 'NOTIFICATION'],
  [0x80, 'RESPONSE'],
  [0x81, 'ERROR'],
  [0x20, 'TP_REQUEST'],
  [0x21, 'TP_REQUEST_NO_RETURN'],
  [0x22, 'TP_NOTIFICATION'],
  [0xa0, 'TP_RESPONSE'],
  [0xa1, 'TP_ERROR'],
]);

const msgTypeName = t => MSG_TYPES.get(t) ?? 'UNKNOWN';

function entryName(t, ttl) {
  switch (t) {
    case 0x00: return 'FindService';
    case 0x01: return ttl === 0 ? 'StopOfferService' : 'OfferService';
    case 0x06: return ttl === 0 ? 'StopSubscribeEventgroup' : 'SubscribeEventgroup';
    case 0x07: return ttl === 0 ? 'SubscribeEventgroupNack' : 'SubscribeEventgroupAck';
    default: return 'UnknownEntry';
  }
}

const hex2 = v => v.toString(16).toUpperCase().padStart(2, '0');
const hex4 = v => v.toString(16).toUpperCase().padStart(4, '0');
const sub = (base, rel) => ({ buf: base.buf, off: base.off + rel });

/** Same contract as doip.frameLen: total length (header length field + 8); error if implausible. */
export function frameLen(b) {
  const len = be32(b, 4);
  if (len === null) return { len: null };
  if (len < 8) return { error: 'SOME/IP length below 8' };
  // Over-limit lengths are returned as-is; the caller applies its own cap (stream: MAX_PDU_BYTES).
  return { len: len + 8 };
}

/**
 * Heuristic for unknown UDP ports (Rust looks_like). Strict check used before decoding an
 * unknown-port payload as SOME/IP: every message must fit exactly.
 */
export function looksLike(payload) {
  let off = 0;
  let n = 0;
  while (off < payload.length) {
    const rest = payload.subarray(off);
    const total = frameLen(rest).len;
    if (total === null || total === undefined) return false;
    if (total > rest.length || total < HEADER_LEN || u8At(rest, 12) !== 1) return false;
    if (msgTypeName(u8At(rest, 14) ?? 0xff) === 'UNKNOWN') return false;
    off += total;
    n++;
    if (n > MAX_MSGS_PER_DATAGRAM) return false;
  }
  return n > 0;
}

/** Decodes one SOME/IP message (TCP PDU, header + payload); returns the info text. */
export function decodeMsg(d, msg, loc, firstSeq) {
  if (msg.length < HEADER_LEN) {
    d.warn('malformed', 'someip', `header needs 16 bytes, have ${msg.length}`);
    return 'SOME/IP [Malformed]';
  }
  const svc = be16(msg, 0) ?? 0;
  const method = be16(msg, 2) ?? 0;
  const len = be32(msg, 4) ?? 0;
  const client = be16(msg, 8) ?? 0;
  const session = be16(msg, 10) ?? 0;
  const pv = u8At(msg, 12) ?? 0;
  const iv = u8At(msg, 13) ?? 0;
  const mt = u8At(msg, 14) ?? 0;
  const rc = u8At(msg, 15) ?? 0;
  const mtn = msgTypeName(mt);
  const l = d.pushLayer('someip', `SOME/IP 0x${hex4(svc)}.0x${hex4(method)} ${mtn}`, locPos(loc, 0, msg.length));
  d.add(l, 'someip.messageid', V.uint(((svc << 16) | method) >>> 0), locPos(loc, 0, 4));
  d.addFull(l, 'someip.serviceid', V.uint(svc), null, locPos(loc, 0, 2), 1);
  d.addFull(l, 'someip.methodid', V.uint(method), null, locPos(loc, 2, 2), 1);
  d.add(l, 'someip.length', V.uint(len), locPos(loc, 4, 4));
  d.add(l, 'someip.clientid', V.uint(client), locPos(loc, 8, 2));
  d.add(l, 'someip.sessionid', V.uint(session), locPos(loc, 10, 2));
  d.add(l, 'someip.protoversion', V.uint(pv), locPos(loc, 12, 1));
  d.add(l, 'someip.interfaceversion', V.uint(iv), locPos(loc, 13, 1));
  d.addShow(l, 'someip.messagetype', V.uint(mt), `0x${hex2(mt)} (${mtn})`, locPos(loc, 14, 1));
  d.add(l, 'someip.returncode', V.uint(rc), locPos(loc, 15, 1));
  if (firstSeq !== null && firstSeq !== undefined) d.add(l, 'loom.pdu_first_seq', V.uint(firstSeq), null);
  if (len + 8 !== msg.length) d.warn('malformed', 'someip', `length field ${len}, message ${msg.length}`);
  if (pv !== 1) d.warn('malformed', 'someip', `protocol version ${pv}`);
  const payload = msg.subarray(HEADER_LEN);
  const ploc = sub(loc, HEADER_LEN);
  if (svc === SD_SERVICE && method === SD_METHOD) return decodeSd(d, payload, ploc);
  if (payload.length > 0) d.add(l, 'someip.payload', V.bytes(payload), locPos(ploc, 0, payload.length));
  return `SOME/IP ${mtn} service=0x${hex4(svc)} method=0x${hex4(method)} client=0x${hex4(client)} session=0x${hex4(session)}`;
}

function decodeSd(d, p, loc) {
  const l = d.pushLayer('someipsd', 'SOME/IP Service Discovery', locPos(loc, 0, p.length));
  const flags = u8At(p, 0);
  const elen = be32(p, 4);
  if (flags === null || elen === null) {
    d.warn('malformed', 'someipsd', 'SD header needs 8 bytes');
    return 'SOME/IP-SD [Malformed]';
  }
  d.add(l, 'someipsd.flags', V.uint(flags), locPos(loc, 0, 1));
  d.addFull(l, 'someipsd.flags.reboot', V.bool((flags & 0x80) !== 0), null, locPos(loc, 0, 1), 1);
  d.addFull(l, 'someipsd.flags.unicast', V.bool((flags & 0x40) !== 0), null, locPos(loc, 0, 1), 1);
  d.add(l, 'someipsd.length_entriesarray', V.uint(elen), locPos(loc, 4, 4));
  const estart = 8;
  const eend = estart + elen;
  if (eend > p.length) {
    d.warn('malformed', 'someipsd', `entries length ${elen} exceeds message`);
    return 'SOME/IP-SD [Malformed]';
  }
  if (elen % 16 !== 0) d.warn('malformed', 'someipsd', `entries length ${elen} not a multiple of 16`);
  const infos = [];
  for (let e = estart; e + 16 <= eend; e += 16) {
    if (infos.length >= MAX_SD_ENTRIES) {
      d.warn('limit_fields', 'someipsd', `more than ${MAX_SD_ENTRIES} entries`);
      break;
    }
    const t = u8At(p, e) ?? 0;
    const svc = be16(p, e + 4) ?? 0;
    const inst = be16(p, e + 6) ?? 0;
    const major = u8At(p, e + 8) ?? 0;
    const ttl = be24(p, e + 9) ?? 0;
    const name = entryName(t, ttl);
    d.addShow(l, 'someipsd.entry.type', V.uint(t), `0x${hex2(t)} (${name})`, locPos(loc, e, 1));
    d.addFull(l, 'someipsd.entry.serviceid', V.uint(svc), null, locPos(loc, e + 4, 2), 1);
    d.addFull(l, 'someipsd.entry.instanceid', V.uint(inst), null, locPos(loc, e + 6, 2), 1);
    d.addFull(l, 'someipsd.entry.majorver', V.uint(major), null, locPos(loc, e + 8, 1), 1);
    d.addFull(l, 'someipsd.entry.ttl', V.uint(ttl), null, locPos(loc, e + 9, 3), 1);
    if (t === 0x06 || t === 0x07) {
      const eg = be16(p, e + 14) ?? 0;
      d.addFull(l, 'someipsd.entry.eventgroupid', V.uint(eg), null, locPos(loc, e + 14, 2), 1);
      infos.push(`${name} 0x${hex4(svc)}.${inst} eg=0x${hex4(eg)} ttl=${ttl}`);
    } else {
      const minor = be32(p, e + 12) ?? 0;
      d.addFull(l, 'someipsd.entry.minorver', V.uint(minor), null, locPos(loc, e + 12, 4), 1);
      infos.push(`${name} 0x${hex4(svc)}.${inst} ttl=${ttl}`);
    }
  }
  const olen = be32(p, eend);
  if (olen !== null) {
    d.add(l, 'someipsd.length_optionsarray', V.uint(olen), locPos(loc, eend, 4));
    const ostart = eend + 4;
    const oend = ostart + olen;
    if (oend <= p.length) decodeSdOptions(d, l, p, ostart, oend, loc);
    else d.warn('malformed', 'someipsd', `options length ${olen} exceeds message`);
  }
  return infos.length === 0 ? 'SOME/IP-SD (no entries)' : `SOME/IP-SD ${infos.join(', ')}`;
}

function decodeSdOptions(d, l, p, start, end, loc) {
  let n = 0;
  for (let o = start; o + 3 <= end;) {
    if (n >= MAX_SD_OPTIONS) {
      d.warn('limit_fields', 'someipsd', `more than ${MAX_SD_OPTIONS} options`);
      return;
    }
    const olen = be16(p, o) ?? 0;
    const ot = u8At(p, o + 2) ?? 0;
    const next = o + 3 + olen;
    if (next > end) {
      d.warn('malformed', 'someipsd', `option length ${olen} exceeds options array`);
      return;
    }
    d.add(l, 'someipsd.option.type', V.uint(ot), locPos(loc, o + 2, 1));
    if ((ot === 0x04 || ot === 0x14 || ot === 0x24) && olen >= 9) {
      const a = arr(p, o + 4, 4);
      if (a !== null) d.addFull(l, 'someipsd.option.ipv4', V.ipv4(a), null, locPos(loc, o + 4, 4), 1);
      endpointTail(d, l, p, o + 9, loc);
    } else if ((ot === 0x06 || ot === 0x16 || ot === 0x26) && olen >= 21) {
      const a = arr(p, o + 4, 16);
      if (a !== null) d.addFull(l, 'someipsd.option.ipv6', V.ipv6(a), null, locPos(loc, o + 4, 16), 1);
      endpointTail(d, l, p, o + 21, loc);
    }
    o = next;
    n++;
  }
}

/** `reserved(1) l4proto(1) port(2)` at `at - 1 ..`: proto at `at`, port at `at + 1`. */
function endpointTail(d, l, p, at, loc) {
  const proto = u8At(p, at);
  if (proto !== null) d.addFull(l, 'someipsd.option.proto', V.uint(proto), null, locPos(loc, at, 1), 1);
  const port = be16(p, at + 1);
  if (port !== null) d.addFull(l, 'someipsd.option.port', V.uint(port), null, locPos(loc, at + 1, 2), 1);
}

/** Decodes every SOME/IP message in one UDP datagram; returns one info text per message. */
export function decodeDatagram(d, payload, loc) {
  const infos = [];
  let off = 0;
  while (off < payload.length) {
    if (infos.length >= MAX_MSGS_PER_DATAGRAM) {
      d.warn('limit_pdus', 'someip', `more than ${MAX_MSGS_PER_DATAGRAM} messages`);
      break;
    }
    const rest = payload.subarray(off);
    const total = frameLen(rest).len;
    const take = total === null || total === undefined ? rest.length : Math.min(total, rest.length);
    infos.push(decodeMsg(d, rest.subarray(0, take), sub(loc, off), null));
    if (take === 0) break;
    off += take;
  }
  return infos;
}
