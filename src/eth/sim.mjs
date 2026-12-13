// Ethernet simulator (main-owned): a repeating bench-ECU scenario built from real frames, so the
// simulated pane goes through the same decoder, filter and recording path as a live capture.
//
// Cycle (one frame per step): DoIP vehicle announcement (UDP broadcast) · SOME/IP-SD OfferService
// (multicast) · TCP handshake to 13400 · routing activation request/response · UDS 22 F190 read VIN
// with DoIP ACK and positive response · UDS 22 F199 answered by NRC 0x31 · TCP close.

import { TCP_FLAGS as F, concat, doip, doipAnnouncement, doipDiag, someip, tcpFrame, udpFrame } from './build.mjs';

export const SIM_LINKTYPE = 1; // Ethernet
export const SIM_VIN = 'LOOMSIM0000000001';
export const SIM_TESTER = Object.freeze({ mac: [2, 0, 0, 0, 0, 0x01], ip: [192, 168, 0, 1], address: 0x0e80 });
export const SIM_ECU = Object.freeze({ mac: [2, 0, 0, 0, 0, 0x10], ip: [192, 168, 0, 10], address: 0x1000 });

const BROADCAST_MAC = [0xff, 0xff, 0xff, 0xff, 0xff, 0xff];
const SD_GROUP = { mac: [0x01, 0x00, 0x5e, 0x60, 0xe0, 0xf5], ip: [224, 224, 224, 245] };
const u16 = n => [(n >> 8) & 0xff, n & 0xff];
const u32 = n => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];

/** SOME/IP-SD OfferService for service 0x1234 instance 1 at the ECU's UDP 30501. */
function sdOffer(session) {
  const entry = [0x01, 0, 0, 0x10, ...u16(0x1234), ...u16(0x0001), 1, 0, 0, 3, ...u32(0)];
  const option = [...u16(9), 0x04, 0, ...SIM_ECU.ip, 0, 0x11, ...u16(30501)];
  const payload = Uint8Array.from([0xc0, 0, 0, 0, ...u32(entry.length), ...entry, ...u32(option.length), ...option]);
  return someip({ serviceId: 0xffff, methodId: 0x8100, sessionId: session, messageType: 0x02 }, payload);
}

export class EthSimulation {
  constructor({ clockNs = () => BigInt(Date.now()) * 1_000_000n } = {}) {
    this.clockNs = clockNs;
    this.cycle = 0;
    this.step = 0;
    this.steps = [];
  }

  #plan() {
    const k = this.cycle++;
    const t = { mac: SIM_TESTER.mac, ip: SIM_TESTER.ip, port: 49152 + (k % 16000) };
    const e = { mac: SIM_ECU.mac, ip: SIM_ECU.ip, port: 13400 };
    let cs = (0x1000_0000 + k * 0x10000) >>> 0; // client sequence
    let ss = (0x2000_0000 + k * 0x10000) >>> 0; // server sequence
    const fromTester = (flags, payload = new Uint8Array(0)) => {
      const frame = tcpFrame({ src: t.mac, dst: e.mac }, { src: t.ip, dst: e.ip, id: k & 0xffff },
        { sport: t.port, dport: e.port, seq: cs, ack: flags & F.SYN && !(flags & F.ACK) ? 0 : ss, flags }, payload);
      cs = (cs + payload.length + (flags & (F.SYN | F.FIN) ? 1 : 0)) >>> 0;
      return frame;
    };
    const fromEcu = (flags, payload = new Uint8Array(0)) => {
      const frame = tcpFrame({ src: e.mac, dst: t.mac }, { src: e.ip, dst: t.ip, id: k & 0xffff },
        { sport: e.port, dport: t.port, seq: ss, ack: cs, flags }, payload);
      ss = (ss + payload.length + (flags & (F.SYN | F.FIN) ? 1 : 0)) >>> 0;
      return frame;
    };
    const data = F.PSH | F.ACK;
    const vin = new TextEncoder().encode(SIM_VIN);
    return [
      () => udpFrame({ src: e.mac, dst: BROADCAST_MAC }, { src: e.ip, dst: [255, 255, 255, 255] }, { sport: 13400, dport: 13400 },
        doipAnnouncement({ vin: SIM_VIN, logicalAddress: SIM_ECU.address, eid: SIM_ECU.mac, gid: SIM_ECU.mac, sync: 0 })),
      () => udpFrame({ src: e.mac, dst: SD_GROUP.mac }, { src: e.ip, dst: SD_GROUP.ip }, { sport: 30490, dport: 30490 },
        sdOffer((k % 0xffff) + 1)),
      () => fromTester(F.SYN),
      () => fromEcu(F.SYN | F.ACK),
      () => fromTester(F.ACK),
      () => fromTester(data, doip(0x0005, Uint8Array.from([...u16(SIM_TESTER.address), 0x00, 0, 0, 0, 0]))),
      () => fromEcu(data, doip(0x0006, Uint8Array.from([...u16(SIM_TESTER.address), ...u16(SIM_ECU.address), 0x10, 0, 0, 0, 0]))),
      () => fromTester(data, doipDiag(SIM_TESTER.address, SIM_ECU.address, Uint8Array.from([0x22, 0xf1, 0x90]))),
      () => fromEcu(data, doip(0x8002, Uint8Array.from([...u16(SIM_ECU.address), ...u16(SIM_TESTER.address), 0x00]))),
      () => fromEcu(data, doipDiag(SIM_ECU.address, SIM_TESTER.address, concat(Uint8Array.from([0x62, 0xf1, 0x90]), vin))),
      () => fromTester(data, doipDiag(SIM_TESTER.address, SIM_ECU.address, Uint8Array.from([0x22, 0xf1, 0x99]))),
      () => fromEcu(data, doipDiag(SIM_ECU.address, SIM_TESTER.address, Uint8Array.from([0x7f, 0x22, 0x31]))),
      () => fromTester(F.FIN | F.ACK),
      () => fromEcu(F.FIN | F.ACK),
      () => fromTester(F.ACK),
    ];
  }

  /** Next frame of the scenario: { linktype, tsNs, data }. Steps run in order within a cycle. */
  next() {
    if (this.step >= this.steps.length) { this.steps = this.#plan(); this.step = 0; }
    return { linktype: SIM_LINKTYPE, tsNs: this.clockNs(), data: this.steps[this.step++]() };
  }
}
