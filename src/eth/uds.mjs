// UDS (ISO 14229) decoder used inside DoIP diagnostic messages. Port of loom-eth-decode/src/uds.rs.
// OWNER: eth-auto worker. FROZEN EXPORTS as below.
//
// Minimal interpretation — **temporary** (to be replaced by the UDS team's shared codec): service
// names, positive/negative response, NRC names, the DID of 22/62/2E/6E, the routine id of 31/71,
// and the DTC count of a 59 02 response.
import { Decoded, locPos } from './model.mjs';
import { be16, hexSpaced, printable, u8At } from './rd.mjs';
import { V } from './value.mjs';

/** DIDs listed from one 22 request. Over: the rest is not listed (warning). */
export const MAX_DIDS_PER_REQUEST = 64;

const SERVICES = new Map([
  [0x10, 'DiagnosticSessionControl'],
  [0x11, 'ECUReset'],
  [0x14, 'ClearDiagnosticInformation'],
  [0x19, 'ReadDTCInformation'],
  [0x22, 'ReadDataByIdentifier'],
  [0x23, 'ReadMemoryByAddress'],
  [0x24, 'ReadScalingDataByIdentifier'],
  [0x27, 'SecurityAccess'],
  [0x28, 'CommunicationControl'],
  [0x29, 'Authentication'],
  [0x2a, 'ReadDataByPeriodicIdentifier'],
  [0x2c, 'DynamicallyDefineDataIdentifier'],
  [0x2e, 'WriteDataByIdentifier'],
  [0x2f, 'InputOutputControlByIdentifier'],
  [0x31, 'RoutineControl'],
  [0x34, 'RequestDownload'],
  [0x35, 'RequestUpload'],
  [0x36, 'TransferData'],
  [0x37, 'RequestTransferExit'],
  [0x38, 'RequestFileTransfer'],
  [0x3d, 'WriteMemoryByAddress'],
  [0x3e, 'TesterPresent'],
  [0x83, 'AccessTimingParameter'],
  [0x84, 'SecuredDataTransmission'],
  [0x85, 'ControlDTCSetting'],
  [0x86, 'ResponseOnEvent'],
  [0x87, 'LinkControl'],
]);

const NRCS = new Map([
  [0x10, 'generalReject'],
  [0x11, 'serviceNotSupported'],
  [0x12, 'subFunctionNotSupported'],
  [0x13, 'incorrectMessageLengthOrInvalidFormat'],
  [0x14, 'responseTooLong'],
  [0x21, 'busyRepeatRequest'],
  [0x22, 'conditionsNotCorrect'],
  [0x24, 'requestSequenceError'],
  [0x25, 'noResponseFromSubnetComponent'],
  [0x26, 'failurePreventsExecutionOfRequestedAction'],
  [0x31, 'requestOutOfRange'],
  [0x33, 'securityAccessDenied'],
  [0x35, 'invalidKey'],
  [0x36, 'exceedNumberOfAttempts'],
  [0x37, 'requiredTimeDelayNotExpired'],
  [0x70, 'uploadDownloadNotAccepted'],
  [0x71, 'transferDataSuspended'],
  [0x72, 'generalProgrammingFailure'],
  [0x73, 'wrongBlockSequenceCounter'],
  [0x78, 'requestCorrectlyReceived-ResponsePending'],
  [0x7e, 'subFunctionNotSupportedInActiveSession'],
  [0x7f, 'serviceNotSupportedInActiveSession'],
]);

const SUBFUNCTION_SIDS = new Set([0x10, 0x11, 0x19, 0x27, 0x28, 0x29, 0x31, 0x3e, 0x83, 0x85, 0x86, 0x87]);

const hex2 = v => v.toString(16).toUpperCase().padStart(2, '0');

/** Service name for a request SID, or null. */
export function serviceName(sid) { return SERVICES.get(sid) ?? null; }

/** Negative response code name (never null). */
export function nrcName(nrc) { return NRCS.get(nrc) ?? 'unknownNrc'; }

const hasSubfunction = sid => SUBFUNCTION_SIDS.has(sid);

/** Hex of the first `n` bytes without an ellipsis (the info text continues with decoded data). */
const head = (data, n) => hexSpaced(data.subarray(0, n), n);

/** Decodes UDS bytes into a 'uds' layer; returns the info text (`22 F1 90 ReadDataByIdentifier`). */
export function decode(d, data, loc) {
  const sid = u8At(data, 0);
  if (sid === null) {
    d.warn('malformed', 'uds', 'empty diagnostic payload');
    return 'UDS [empty]';
  }
  const negative = sid === 0x7f;
  // Responses are SID + 0x40 (0x50..0x7E, 0xC3..0xC7); requests never collide with that set.
  const positive = !negative && sid >= 0x40 && serviceName(sid - 0x40) !== null;
  const reqSid = positive ? sid - 0x40 : sid;
  const svc = negative ? 'NegativeResponse' : serviceName(reqSid) ?? 'UnknownService';
  const title = positive ? `UDS ${svc} positive response` : `UDS ${svc}`;
  const l = d.pushLayer('uds', title, locPos(loc, 0, data.length));
  d.addShow(l, 'uds.sid', V.uint(sid), `0x${hex2(sid)} (${svc})`, locPos(loc, 0, 1));
  d.add(l, 'uds.reply', V.bool(positive || negative), null);

  if (negative) {
    const rej = u8At(data, 1);
    const nrc = u8At(data, 2);
    if (rej !== null) {
      const n = serviceName(rej) ?? 'UnknownService';
      d.addShow(l, 'uds.err.sid', V.uint(rej), `0x${hex2(rej)} (${n})`, locPos(loc, 1, 1));
    }
    if (nrc === null) {
      d.warn('malformed', 'uds', 'negative response shorter than 3 bytes');
      return `${head(data, 3)} NRC [Malformed]`;
    }
    const name = nrcName(nrc);
    d.addShow(l, 'uds.nrc', V.uint(nrc), `0x${hex2(nrc)} (${name})`, locPos(loc, 2, 1));
    return `${head(data, 3)} NRC ${name}`;
  }

  if (hasSubfunction(reqSid)) {
    const sf = u8At(data, 1);
    if (sf !== null) d.add(l, 'uds.subfunction', V.uint(sf & 0x7f), locPos(loc, 1, 1));
  }

  const suffix = positive ? ' positive' : '';
  if (reqSid === 0x22 && !positive) {
    let n = 0;
    let off = 1;
    for (let did = be16(data, off); did !== null; did = be16(data, off)) {
      if (n >= MAX_DIDS_PER_REQUEST) {
        d.warn('limit_fields', 'uds', `more than ${MAX_DIDS_PER_REQUEST} DIDs`);
        break;
      }
      d.add(l, 'uds.did', V.uint(did), locPos(loc, off, 2));
      n++;
      off += 2;
    }
    return `${hexSpaced(data, 1 + 2 * Math.min(n, 4))} ${svc}`;
  }
  if (reqSid === 0x22 && positive) {
    const did = be16(data, 1);
    if (did !== null) d.add(l, 'uds.did', V.uint(did), locPos(loc, 1, 2));
    const rest = data.subarray(3);
    const txt = printable(rest);
    if (txt !== null) return `${head(data, 3)} "${txt}"`;
    if (rest.length === 0) return head(data, 3);
    return `${head(data, 3)} ${hexSpaced(rest, 8)}`;
  }
  if (reqSid === 0x2e) {
    const did = be16(data, 1);
    if (did !== null) d.add(l, 'uds.did', V.uint(did), locPos(loc, 1, 2));
    return `${head(data, 3)} ${svc}${suffix}`;
  }
  if (reqSid === 0x31) {
    const rid = be16(data, 2);
    if (rid !== null) d.add(l, 'uds.rid', V.uint(rid), locPos(loc, 2, 2));
    return `${head(data, 4)} ${svc}${suffix}`;
  }
  if (reqSid === 0x19 && positive && u8At(data, 1) === 0x02) {
    const recs = Math.max(data.length - 3, 0);
    if (recs % 4 === 0) {
      const n = recs / 4;
      d.add(l, 'uds.dtc_count', V.uint(n), null);
      return `${head(data, 3)} ${svc} positive, ${n} DTC`;
    }
    d.warn('malformed', 'uds', `59 02 record bytes ${recs} not a multiple of 4`);
    return `${head(data, 3)} ${svc} positive [Malformed]`;
  }
  return `${hexSpaced(data, 4)} ${svc}${suffix}`;
}
