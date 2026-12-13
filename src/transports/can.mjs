import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';

import { captureInterface, simulate, spawnCapture } from './capture.mjs';

const CAN_TYPE = '280'; // ARPHRD_CAN

export function validateCan(target) {
  return captureInterface(target, 'Enter one SocketCAN interface (for example can0) or sim');
}

// The 0x310 periodic status ID comes from the old Loom's synthetic BCM fixture.
const simulatedFrame = (tick, now) =>
  '(' + now + ') sim 310#' + (tick % 256).toString(16).padStart(2, '0').toUpperCase() + '00000000000000\r\n';

function readLinkType(interfaceName) {
  return readFileSync('/sys/class/net/' + interfaceName + '/type', 'utf8').trim();
}

export function openCan({ target }, events, {
  platform = process.platform, linkType = readLinkType, launch = spawn,
} = {}) {
  target = validateCan(target);
  if (target === 'sim') return simulate(events, simulatedFrame, 100);
  if (platform !== 'linux') throw new Error('Live CAN requires a Linux SocketCAN host; use sim here');
  let type;
  try { type = linkType(target); }
  catch { throw new Error('SocketCAN interface ' + target + ' was not found'); }
  if (type !== CAN_TYPE) throw new Error(target + ' is not a SocketCAN interface');
  return spawnCapture('candump', ['-L', '-d', target], events, {
    launch, missing: 'candump is missing; install can-utils on the Loom host',
  });
}
