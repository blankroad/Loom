// Loom eth decoder entry point: one packet in → tshark-style summary, a layer tree and filterable
// field values. Port of loom-eth-decode/src/lib.rs (e51cff4^). OWNER: eth-net worker.
//
//   import { decode, LINKTYPE, StreamTable, frameMeta } from './index.mjs';
//   const streams = new StreamTable();
//   const d = decode(LINKTYPE.ETHERNET, new Uint8Array(10), frameMeta(), streams);
//   d.warnings.length > 0; // too short for Ethernet: warning, no throw
//
// Every buffer, map and list is bounded (`MAX_*` constants in each module). No input throws.

import * as doip from './doip.mjs';
import { Decoded, frameMeta, MAX_FRAME_BYTES } from './model.mjs';
import { LINKTYPE, MAX_VLAN_TAGS, run } from './net.mjs';
import * as someip from './someip.mjs';
import { StreamTable } from './stream.mjs';
import * as uds from './uds.mjs';

export { AppProto, DecodeAs, DecodeAsError, MAX_DECODE_AS_RULES, Transport } from './decode-as.mjs';
export { FIELDS, fieldDef, protocols } from './fields.mjs';
export {
  Decoded, frameMeta, MAX_BUFFERS, MAX_FIELD_DEPTH, MAX_FIELDS, MAX_FRAME_BYTES, MAX_INFO_LEN, MAX_LAYERS,
  MAX_WARNINGS,
} from './model.mjs';
export { LINKTYPE } from './net.mjs';
export {
  MAX_OOO_DISTANCE, MAX_PDU_BYTES, MAX_PDUS_PER_PACKET, MAX_PENDING_SEGMENTS, MAX_STREAM_BUFFERED_BYTES, MAX_STREAMS,
  MAX_TOTAL_BUFFERED_BYTES, MAX_UDP_CONVERSATIONS, STREAM_IDLE_NS, StreamTable, SWEEP_INTERVAL_NS,
} from './stream.mjs';
export { Base, FieldType, fmtHex, fmtMac, V, valueToString } from './value.mjs';

/** Per-protocol caps, for documentation and tests (Rust `limits`). */
export const LIMITS = Object.freeze({
  DOIP_MAX_MSGS_PER_DATAGRAM: doip.MAX_MSGS_PER_DATAGRAM,
  MAX_VLAN_TAGS,
  SOMEIP_MAX_MSGS_PER_DATAGRAM: someip.MAX_MSGS_PER_DATAGRAM,
  MAX_SD_ENTRIES: someip.MAX_SD_ENTRIES,
  MAX_SD_OPTIONS: someip.MAX_SD_OPTIONS,
  MAX_DIDS_PER_REQUEST: uds.MAX_DIDS_PER_REQUEST,
});

/** Well-known ports (Rust `ports`). */
export const PORTS = Object.freeze({ DOIP_PORT: doip.DOIP_PORT, SOMEIP_SD_PORT: someip.SOMEIP_SD_PORT });

/**
 * Decodes one packet. `streams` holds TCP/UDP state for one capture interface; pass the same table
 * for every packet of that interface, in capture order. `meta` is a frameMeta() result (a partial
 * object is completed with frameMeta's defaults).
 * @param {number} linktype  pcap LINKTYPE
 * @param {Uint8Array} frame
 * @param {ReturnType<typeof frameMeta>} [meta]
 * @param {StreamTable} streams
 * @returns {Decoded}
 */
export function decode(linktype, frame, meta = frameMeta(), streams = new StreamTable()) {
  const bytes = frame instanceof Uint8Array ? frame : Uint8Array.from(frame ?? []);
  const d = new Decoded(frameMeta(meta ?? {}), bytes);
  run(d, linktype, bytes.subarray(0, MAX_FRAME_BYTES), streams);
  return d;
}
