// Offline analysis of a capture file (main-owned): what `tshark -r` gave the old Loom agents, in
// pure JS. Used by `loom eth list|show|stats|export`. Reads pcap or pcapng, tolerates a file that is
// still being written (a partial last packet is ignored and reported).

import { closeSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';

import { CaptureStreamReader } from './capture-stream.mjs';
import { decodedJson } from './json.mjs';
import { decode, frameMeta, StreamTable } from './index.mjs';
import { compileView, summaryLine } from './pipeline.mjs';
import { Packet, PcapNgWriter, TimestampResolution } from './pcapng.mjs';
import { valueToString } from './value.mjs';

export const LIST_DEFAULT = 100;
export const LIST_MAX = 1000;

/** Packets of a capture file: { packets: [{ linktype, tsNs, data, origLen }], truncated, error }. */
export function readCapture(path) {
  const bytes = readFileSync(path); // a file that cannot be read is an error, not an empty capture
  const reader = new CaptureStreamReader();
  let packets = [];
  let error = null;
  try {
    packets = reader.push(bytes);
    const rest = reader.end();
    if (Array.isArray(rest)) packets.push(...rest);
  } catch (failure) { error = failure.message; }
  return { packets, truncated: !!reader.truncated, error: error ?? (reader.error ? String(reader.error.message ?? reader.error) : null) };
}

/**
 * Decodes every packet in order (TCP reassembly needs them all) and yields the ones the display
 * filter selects: { number, tsNs, baseNs, packet, decoded }.
 */
export function* decodeCapture(packets, { display = null, decodeAs = [] } = {}) {
  const view = compileView({ display, decodeAs });
  const streams = new StreamTable({ decodeAs: view.rules });
  const baseNs = packets[0]?.tsNs ?? 0n;
  let prevNs = null;
  for (let i = 0; i < packets.length; i++) {
    const packet = packets[i];
    const decoded = decode(packet.linktype, packet.data, frameMeta({ seq: BigInt(i + 1), tsNs: packet.tsNs, origLen: packet.origLen ?? null }), streams);
    if (view.filter && !view.filter.matchesWith(decoded, { timeRefNs: baseNs, prevTsNs: prevNs })) continue;
    prevNs = packet.tsNs;
    yield { number: i + 1, tsNs: packet.tsNs, baseNs, packet, decoded };
  }
}

function trailer(capture, shown, total, extra = []) {
  const parts = [`${shown} of ${total} packets`, ...extra];
  if (capture.truncated) parts.push('partial: last packet incomplete (file still being written?)');
  if (capture.error) parts.push('partial: ' + capture.error);
  return '(' + parts.join(' · ') + ')';
}

/** Summary rows; the latest `max` rows of the selection, like the old `loom eth trace`. */
export function listRows(capture, { display, decodeAs, max = LIST_DEFAULT } = {}) {
  const rows = [];
  let matched = 0;
  for (const row of decodeCapture(capture.packets, { display, decodeAs })) {
    matched++;
    rows.push(summaryLine(row.number, row.tsNs, row.baseNs, row.decoded.summary));
    if (rows.length > max) rows.shift();
  }
  const extra = matched > rows.length ? [`showing the last ${rows.length}; use --max (≤ ${LIST_MAX})`] : [];
  return [...rows, trailer(capture, matched, capture.packets.length, extra)];
}

function hexdump(bytes) {
  const lines = [];
  for (let off = 0; off < bytes.length; off += 16) {
    const row = bytes.subarray(off, off + 16);
    const hex = Array.from(row, b => b.toString(16).padStart(2, '0')).join(' ');
    const text = Array.from(row, b => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : '.')).join('');
    lines.push(off.toString(16).padStart(4, '0') + '  ' + hex.padEnd(47) + '  ' + text);
  }
  return lines;
}

/** One packet as a tshark -V style tree, or JSON. */
export function showPacket(capture, number, { decodeAs, hex = false, json = false } = {}) {
  if (!Number.isSafeInteger(number) || number < 1 || number > capture.packets.length) {
    throw new Error(`Packet ${number} is not in this capture (1..${capture.packets.length})`);
  }
  let found = null;
  for (const row of decodeCapture(capture.packets.slice(0, number), { decodeAs })) found = row;
  const { decoded, tsNs, baseNs } = found;
  if (json) return [JSON.stringify(decodedJson(decoded), null, 2)];
  const out = [summaryLine(number, tsNs, baseNs, decoded.summary)];
  for (const layer of decoded.layers) {
    out.push(layer.title);
    for (const field of layer.fields) {
      out.push('  ' + '  '.repeat(field.depth) + field.name + ': ' + (field.show ?? valueToString(field.value)));
    }
  }
  for (const warning of decoded.warnings) out.push(`[warning ${warning.code}] ${warning.layer}: ${warning.detail}`);
  if (hex) out.push('', ...hexdump(decoded.frame()));
  return out;
}

/** Counts by protocol (summary column) or by conversation (addresses + transport ports). */
export function stats(capture, { display, decodeAs, by = 'proto' } = {}) {
  if (!['proto', 'conv'].includes(by)) throw new Error('--by is proto or conv');
  const table = new Map();
  let matched = 0;
  for (const { decoded, packet } of decodeCapture(capture.packets, { display, decodeAs })) {
    matched++;
    let key = decoded.summary.proto || '?';
    if (by === 'conv') {
      const port = name => decoded.fieldValues(name)[0];
      const [sp, dp] = ['tcp', 'udp'].map(t => [port(t + '.srcport'), port(t + '.dstport')]).find(([a]) => a) ?? [];
      const end = (addr, p) => addr + (p ? ':' + valueToString(p) : '');
      const a = end(decoded.summary.src, sp);
      const b = end(decoded.summary.dst, dp);
      key = (a < b ? [a, b] : [b, a]).join(' ↔ ') + (sp ? (decoded.hasProtocol('tcp') ? ' tcp' : ' udp') : '');
    }
    const entry = table.get(key) ?? { packets: 0, bytes: 0 };
    entry.packets++;
    entry.bytes += packet.origLen ?? packet.data.length;
    table.set(key, entry);
  }
  const rows = [...table].sort((x, y) => y[1].packets - x[1].packets);
  const width = Math.max(8, ...rows.map(([k]) => k.length));
  return [
    (by === 'proto' ? 'Protocol' : 'Conversation').padEnd(width) + '  packets      bytes',
    ...rows.map(([k, v]) => k.padEnd(width) + '  ' + String(v.packets).padStart(7) + '  ' + String(v.bytes).padStart(9)),
    trailer(capture, matched, capture.packets.length),
  ];
}

/** Resolutions tried for an export, finest first: the first that holds every timestamp exactly. */
const EXPORT_RESOLUTIONS = [TimestampResolution.NANO, TimestampResolution.MICRO, TimestampResolution.decimal(3),
  TimestampResolution.decimal(0)];

function exportResolution(selected) {
  for (const resolution of EXPORT_RESOLUTIONS) {
    try {
      for (const { packet } of selected) resolution.ticks(packet.tsNs);
      return resolution;
    } catch { /* try a coarser resolution */ }
  }
  throw new Error('Cannot export: a packet timestamp does not fit a pcapng file');
}

/**
 * Writes the packets the display filter selects to a new pcapng file (never overwrites) and returns
 * how many. The timestamp resolution is the finest that holds every timestamp. On failure no file is left.
 */
export function exportPackets(capture, out, { display, decodeAs } = {}) {
  const selected = [...decodeCapture(capture.packets, { display, decodeAs })];
  const tsresol = exportResolution(selected);
  const fd = openSync(out, 'wx', 0o600);
  try {
    const writer = new PcapNgWriter(bytes => { let at = 0; while (at < bytes.length) at += writeSync(fd, bytes, at, bytes.length - at); });
    const ids = new Map();
    for (const { packet } of selected) {
      let id = ids.get(packet.linktype);
      if (id === undefined) {
        id = writer.writeInterface({ linktype: packet.linktype, snaplen: 0, name: '', tsresol });
        ids.set(packet.linktype, id);
      }
      writer.writePacket({ ...Packet.default(), interfaceId: id, tsNs: packet.tsNs, caplen: packet.data.length,
        origlen: Math.max(packet.origLen ?? packet.data.length, packet.data.length), data: packet.data });
    }
  } catch (error) {
    closeSync(fd);
    unlinkSync(out);
    throw error;
  }
  closeSync(fd);
  return selected.length;
}
