// One ETH pane's packet path (main-owned): capture bytes or simulated frames -> decode -> display
// filter -> one summary line per shown packet. Every packet (shown or not) goes to the recorder.

import { CaptureStreamReader } from './capture-stream.mjs';
import { DecodeAs } from './decode-as.mjs';
import { Filter } from './filter.mjs';
import { decode, frameMeta, StreamTable } from './index.mjs';

/** Validates display-filter text and Decode As rules up front; throws with a user-facing message. */
export function compileView({ display = null, decodeAs = [] } = {}) {
  let filter = null;
  if (display) {
    try { filter = Filter.compile(display); }
    catch (error) { throw Object.assign(new Error('Display filter: ' + error.message), { status: 400 }); }
  }
  let rules;
  try { rules = DecodeAs.parse(decodeAs); }
  catch (error) { throw Object.assign(new Error('Decode As: ' + error.message), { status: 400 }); }
  return { filter, rules };
}

const time = (ns, base) => (Number(ns - base) / 1e9).toFixed(6);

/** tshark-like row: number, relative time, source, destination, protocol, length, info. */
export function summaryLine(number, tsNs, baseNs, summary) {
  const { src, dst, proto, len, info } = summary;
  return `${String(number).padStart(5)} ${time(tsNs, baseNs).padStart(11)} ${src || '?'} → ${dst || '?'} ${proto || '?'} ${len} ${info}`;
}

export class EthPipeline {
  /**
   * @param {{ filter, rules }} view from compileView
   * @param {{ onLine(text), onNotice(text), recorder?: { write(packet), close() } }} sinks
   */
  constructor(view, { onLine, onNotice, recorder = null }) {
    this.filter = view.filter;
    this.streams = new StreamTable({ decodeAs: view.rules });
    this.reader = null;
    this.onLine = onLine;
    this.onNotice = onNotice;
    this.recorder = recorder;
    this.count = 0;
    this.shown = 0;
    this.baseNs = null;
    this.prevNs = null;
    this.failed = false;
  }

  /** Raw pcap / pcapng bytes from tcpdump, dumpcap or a file. */
  pushBytes(chunk) {
    if (this.failed) return;
    this.reader ??= new CaptureStreamReader();
    let packets;
    try { packets = this.reader.push(chunk); }
    catch (error) { return this.#fail(error); }
    for (const packet of packets) this.pushPacket(packet);
  }

  /** Flushes the stream reader at end of input. */
  end() {
    if (!this.reader || this.failed) return;
    try {
      const rest = this.reader.end();
      for (const packet of Array.isArray(rest) ? rest : []) this.pushPacket(packet);
      if (this.reader.truncated) this.onNotice('The capture ended in the middle of a packet; the partial packet was ignored');
    } catch (error) { this.#fail(error); }
  }

  /** One packet { linktype, tsNs, data, origLen? }. */
  pushPacket(packet) {
    const number = ++this.count;
    this.baseNs ??= packet.tsNs;
    try { this.recorder?.write(packet); }
    catch (error) {
      this.onNotice('Recording stopped: ' + error.message);
      this.recorder = null;
    }
    const meta = frameMeta({ seq: BigInt(number), tsNs: packet.tsNs, origLen: packet.origLen ?? null });
    const decoded = decode(packet.linktype, packet.data, meta, this.streams);
    if (this.filter) {
      const show = this.filter.matchesWith(decoded, { timeRefNs: this.baseNs, prevTsNs: this.prevNs });
      if (!show) return;
    }
    this.prevNs = packet.tsNs;
    this.shown++;
    this.onLine(summaryLine(number, packet.tsNs, this.baseNs, decoded.summary));
  }

  close() {
    try { this.recorder?.close(); } catch { /* the file keeps what was written */ }
    this.recorder = null;
  }

  #fail(error) {
    this.failed = true;
    this.onNotice('Capture stream error: ' + error.message);
  }
}
