// Records every packet of an ETH pane to a pcapng file (main-owned). One IDB per linktype seen.

import { closeSync, fsyncSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

import { MAX_PACKET_BYTES, Packet, PcapNgWriter, TimestampResolution } from './pcapng.mjs';

export class PcapngRecorder {
  /** Creates `path` (never overwrites; mode 0600) and writes the section header. */
  constructor(path, { name = '' } = {}) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.path = path;
    this.name = name;
    this.fd = openSync(path, 'wx', 0o600);
    this.interfaces = new Map();
    this.packets = 0;
    this.writer = new PcapNgWriter(bytes => {
      let at = 0;
      while (at < bytes.length) at += writeSync(this.fd, bytes, at, bytes.length - at);
    });
  }

  /** { linktype, tsNs, data, origLen? } -> one EPB; oversized packets are cut to the pcapng limit. */
  write({ linktype, tsNs, data, origLen = null }) {
    if (this.fd === null) return;
    let id = this.interfaces.get(linktype);
    if (id === undefined) {
      id = this.writer.writeInterface({ linktype, snaplen: 0, name: this.name, tsresol: TimestampResolution.NANO });
      this.interfaces.set(linktype, id);
    }
    const kept = data.length > MAX_PACKET_BYTES ? data.subarray(0, MAX_PACKET_BYTES) : data;
    this.writer.writePacket({
      ...Packet.default(), interfaceId: id, tsNs, caplen: kept.length,
      origlen: Math.max(origLen ?? data.length, data.length), data: kept,
    });
    this.packets++;
  }

  close() {
    if (this.fd === null) return;
    const fd = this.fd;
    this.fd = null;
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }
}
