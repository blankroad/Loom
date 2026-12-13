// ISO 13400 DoIP decoder. Port of loom-eth-decode/src/doip.rs.
// OWNER: eth-auto worker (bodies, private helpers, private constants).
// FROZEN EXPORTS: names, parameters and return shapes below. Do not add or rename exports.
//
// **Temporary**: replaced once the UDS team's no-IO codec exists. Until then this is the minimal
// passive decoder for the eth packet view: header checks, the payload types listed below, and UDS
// hand-off for diagnostic messages. Lengths are checked before any allocation.
import { Decoded, locPos } from './model.mjs';
import { arr, be16, be32, printable, u8At } from './rd.mjs';
import { V } from './value.mjs';
import * as uds from './uds.mjs';

/** TCP/UDP port for DoIP. */
export const DOIP_PORT = 13400;
/** Generic header length. */
export const HEADER_LEN = 8;
/** DoIP messages decoded from one UDP datagram. Over: the rest is ignored with a warning. */
export const MAX_MSGS_PER_DATAGRAM = 16;

const TYPE_NAMES = new Map([
  [0x0000, 'Generic header NACK'],
  [0x0001, 'Vehicle identification request'],
  [0x0002, 'Vehicle identification request (EID)'],
  [0x0003, 'Vehicle identification request (VIN)'],
  [0x0004, 'Vehicle announcement'],
  [0x0005, 'Routing activation request'],
  [0x0006, 'Routing activation response'],
  [0x0007, 'Alive check request'],
  [0x0008, 'Alive check response'],
  [0x4001, 'Entity status request'],
  [0x4002, 'Entity status response'],
  [0x4003, 'Diagnostic power mode request'],
  [0x4004, 'Diagnostic power mode response'],
  [0x8001, 'Diagnostic message'],
  [0x8002, 'Diagnostic message ACK'],
  [0x8003, 'Diagnostic message NACK'],
]);

const lossy = new TextDecoder('utf-8'); // non-fatal: invalid bytes -> U+FFFD (String::from_utf8_lossy)

const hex2 = v => v.toString(16).toUpperCase().padStart(2, '0');
const hex4 = v => v.toString(16).toUpperCase().padStart(4, '0');
const hex16 = v => `0x${hex4(v)}`;
const sub = (base, rel) => ({ buf: base.buf, off: base.off + rel });

/** Payload type name, e.g. 0x8001 -> 'Diagnostic message' (Rust type_name). */
export function typeName(type) { return TYPE_NAMES.get(type) ?? 'Unknown payload type'; }

/**
 * Length of the DoIP message at the start of `b` (Rust frame_len):
 * { len: number } complete length known, { len: null } header incomplete, { error: string } invalid.
 * `error` = not a DoIP header at this position (stream is out of sync).
 */
export function frameLen(b) {
  const v = u8At(b, 0);
  const inv = u8At(b, 1);
  if (v === null || inv === null) return { len: null };
  if (inv !== (~v & 0xff)) return { error: 'version/inverse mismatch' };
  const len = be32(b, 4);
  if (len === null) return { len: null };
  // Over-limit lengths are returned as-is; the caller applies its own cap (stream: MAX_PDU_BYTES).
  return { len: HEADER_LEN + len };
}

/**
 * Decodes one DoIP message (TCP PDU). `firstSeq`: bigint loom seq of the first segment, or null.
 * Returns the summary info text.
 */
export function decode(d, pdu, loc, firstSeq) {
  const ver = u8At(pdu, 0);
  const inv = u8At(pdu, 1);
  const ty = be16(pdu, 2);
  const len = be32(pdu, 4);
  if (ver === null || inv === null || ty === null || len === null) {
    d.warn('malformed', 'doip', `header needs 8 bytes, have ${pdu.length}`);
    return 'DoIP [Malformed]';
  }
  const name = typeName(ty);
  const l = d.pushLayer('doip', `DoIP v${ver} ${name} (0x${hex4(ty)})`, locPos(loc, 0, pdu.length));
  d.add(l, 'doip.version', V.uint(ver), locPos(loc, 0, 1));
  d.add(l, 'doip.inverse_version', V.uint(inv), locPos(loc, 1, 1));
  d.addShow(l, 'doip.type', V.uint(ty), `0x${hex4(ty)} (${name})`, locPos(loc, 2, 2));
  d.add(l, 'doip.length', V.uint(len), locPos(loc, 4, 4));
  if (firstSeq !== null && firstSeq !== undefined) d.add(l, 'loom.pdu_first_seq', V.uint(firstSeq), null);
  if (inv !== (~ver & 0xff)) {
    d.warn('malformed', 'doip', 'version/inverse mismatch');
    return `DoIP [Malformed] ${name}`;
  }
  const body = pdu.subarray(HEADER_LEN);
  if (body.length !== len) d.warn('malformed', 'doip', `length field ${len}, payload ${body.length}`);
  const b = sub(loc, HEADER_LEN);
  const short = need => {
    if (body.length >= need) return false;
    d.warn('malformed', 'doip', `${name}: needs ${need} bytes, have ${body.length}`);
    return true;
  };

  switch (ty) {
    case 0x0000: {
      if (short(1)) return `${name} (0x0000) [Malformed]`;
      const c = u8At(body, 0) ?? 0;
      d.add(l, 'doip.header_nack_code', V.uint(c), locPos(b, 0, 1));
      return `${name} (0x0000) code=0x${hex2(c)}`;
    }
    case 0x0002: {
      const e = arr(body, 0, 6);
      if (e !== null) d.add(l, 'doip.eid', V.bytes(e), locPos(b, 0, 6));
      return `${name} (0x0002)`;
    }
    case 0x0003: {
      if (body.length >= 17) d.add(l, 'doip.vin', V.str(lossy.decode(body.subarray(0, 17))), locPos(b, 0, 17));
      return `${name} (0x0003)`;
    }
    case 0x0004: {
      if (short(32)) return `${name} (0x0004) [Malformed]`;
      const raw = body.subarray(0, 17);
      const vin = printable(raw) ?? lossy.decode(raw);
      const la = be16(body, 17) ?? 0;
      d.add(l, 'doip.vin', V.str(vin), locPos(b, 0, 17));
      d.add(l, 'doip.logical_address', V.uint(la), locPos(b, 17, 2));
      const e = arr(body, 19, 6);
      if (e !== null) d.add(l, 'doip.eid', V.bytes(e), locPos(b, 19, 6));
      const g = arr(body, 25, 6);
      if (g !== null) d.add(l, 'doip.gid', V.bytes(g), locPos(b, 25, 6));
      const fa = u8At(body, 31);
      if (fa !== null) d.add(l, 'doip.further_action', V.uint(fa), locPos(b, 31, 1));
      const s = u8At(body, 32);
      if (s !== null) d.add(l, 'doip.vin_gid_sync', V.uint(s), locPos(b, 32, 1));
      return `Vehicle announcement (0x0004) VIN=${vin} LA=${hex16(la)}`;
    }
    case 0x0005: {
      if (short(7)) return `${name} (0x0005) [Malformed]`;
      const sa = be16(body, 0) ?? 0;
      const at = u8At(body, 2) ?? 0;
      d.add(l, 'doip.source_address', V.uint(sa), locPos(b, 0, 2));
      d.add(l, 'doip.activation_type', V.uint(at), locPos(b, 2, 1));
      return `Routing activation request (0x0005) SA=${hex16(sa)} type=0x${hex2(at)}`;
    }
    case 0x0006: {
      if (short(9)) return `${name} (0x0006) [Malformed]`;
      const tester = be16(body, 0) ?? 0;
      const entity = be16(body, 2) ?? 0;
      const code = u8At(body, 4) ?? 0;
      d.add(l, 'doip.target_address', V.uint(tester), locPos(b, 0, 2));
      d.add(l, 'doip.source_address', V.uint(entity), locPos(b, 2, 2));
      d.add(l, 'doip.response_code', V.uint(code), locPos(b, 4, 1));
      const ok = code === 0x10 ? ' OK' : '';
      return `Routing activation response (0x0006) SA=${hex16(tester)} code=0x${hex2(code)}${ok}`;
    }
    case 0x0008: {
      const sa = be16(body, 0);
      if (sa !== null) d.add(l, 'doip.source_address', V.uint(sa), locPos(b, 0, 2));
      return `${name} (0x0008)`;
    }
    case 0x4002: {
      if (short(3)) return `${name} (0x4002) [Malformed]`;
      const nt = u8At(body, 0) ?? 0;
      const mx = u8At(body, 1) ?? 0;
      const cur = u8At(body, 2) ?? 0;
      d.add(l, 'doip.node_type', V.uint(nt), locPos(b, 0, 1));
      d.add(l, 'doip.max_sockets', V.uint(mx), locPos(b, 1, 1));
      d.add(l, 'doip.current_sockets', V.uint(cur), locPos(b, 2, 1));
      const m = be32(body, 3);
      if (m !== null) d.add(l, 'doip.max_data_size', V.uint(m), locPos(b, 3, 4));
      return `${name} (0x4002) sockets ${cur}/${mx}`;
    }
    case 0x4004: {
      if (short(1)) return `${name} (0x4004) [Malformed]`;
      const pm = u8At(body, 0) ?? 0;
      d.add(l, 'doip.power_mode', V.uint(pm), locPos(b, 0, 1));
      return `${name} (0x4004) mode=0x${hex2(pm)}`;
    }
    case 0x8001:
    case 0x8002:
    case 0x8003: {
      if (short(ty === 0x8001 ? 4 : 5)) return `${name} (0x${hex4(ty)}) [Malformed]`;
      const sa = be16(body, 0) ?? 0;
      const ta = be16(body, 2) ?? 0;
      d.add(l, 'doip.source_address', V.uint(sa), locPos(b, 0, 2));
      d.add(l, 'doip.target_address', V.uint(ta), locPos(b, 2, 2));
      const arrow = `${hex16(sa)}→${hex16(ta)}`;
      if (ty === 0x8001) {
        const uinfo = uds.decode(d, body.subarray(4), sub(b, 4));
        return `Diag ${arrow} ${uinfo}`;
      }
      const c = u8At(body, 4) ?? 0;
      if (ty === 0x8002) {
        d.add(l, 'doip.ack_code', V.uint(c), locPos(b, 4, 1));
        return `Diag ACK (0x8002) ${arrow}`;
      }
      d.add(l, 'doip.nack_code', V.uint(c), locPos(b, 4, 1));
      return `Diag NACK (0x8003) ${arrow} code=0x${hex2(c)}`;
    }
    default:
      return `${name} (0x${hex4(ty)})`;
  }
}

/** Decodes every DoIP message in one UDP datagram; returns one info text per message. */
export function decodeDatagram(d, payload, loc) {
  const infos = [];
  let off = 0;
  while (off < payload.length) {
    if (infos.length >= MAX_MSGS_PER_DATAGRAM) {
      d.warn('limit_pdus', 'doip', `more than ${MAX_MSGS_PER_DATAGRAM} messages in datagram`);
      break;
    }
    const rest = payload.subarray(off);
    const framed = frameLen(rest);
    const total = framed.len ?? rest.length; // incomplete or invalid header: the rest is one message
    const take = Math.min(total, rest.length);
    infos.push(decode(d, rest.subarray(0, take), sub(loc, off), null));
    if (take === 0) break;
    off += take;
  }
  return infos;
}
