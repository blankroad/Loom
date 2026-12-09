import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';

import { childEnvironment } from './pty.mjs';

// A single Linux interface. The candump filter grammar and "any" are deliberately
// outside this interface-name field.
const INTERFACE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,14}$/;
const CAN_TYPE = '280'; // ARPHRD_CAN

export function validateCan(target) {
  if (target === undefined || target === null || target === '') return 'sim';
  if (typeof target !== 'string' || !INTERFACE.test(target) || target === 'any') {
    throw Object.assign(new Error('Enter one SocketCAN interface (for example can0) or sim'), { status: 400 });
  }
  return target;
}

function openSimulation({ onData, onStatus }) {
  let tick = 0;
  const emit = () => {
    const now = (Date.now() / 1000).toFixed(6);
    const count = (tick++ % 256).toString(16).padStart(2, '0').toUpperCase();
    // The 0x310 periodic status ID comes from the old Loom's synthetic BCM fixture.
    onData('(' + now + ') sim 310#' + count + '00000000000000\r\n');
  };
  onStatus('running');
  emit();
  const timer = setInterval(emit, 100);
  timer.unref();
  return { close: () => clearInterval(timer) };
}

function readLinkType(interfaceName) {
  return readFileSync('/sys/class/net/' + interfaceName + '/type', 'utf8').trim();
}

export function openCan({ target }, events, {
  platform = process.platform, linkType = readLinkType, launch = spawn,
} = {}) {
  target = validateCan(target);
  if (target === 'sim') return openSimulation(events);
  if (platform !== 'linux') throw new Error('Live CAN requires a Linux SocketCAN host; use sim here');
  let type;
  try { type = linkType(target); }
  catch { throw new Error('SocketCAN interface ' + target + ' was not found'); }
  if (type !== CAN_TYPE) throw new Error(target + ' is not a SocketCAN interface');

  const child = launch('candump', ['-L', '-d', target], {
    env: childEnvironment({ LC_ALL: 'C' }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let closed = false;
  let failed = false;
  const lines = data => data.replace(/\r?\n/g, '\r\n');
  child.stdout.setEncoding('utf8').on('data', data => {
    if (!closed) events.onData(lines(data));
  });
  child.stderr.setEncoding('utf8').on('data', data => {
    if (!closed) events.onData(lines(data));
  });
  child.once('spawn', () => { if (!closed) events.onStatus('running'); });
  child.once('error', error => {
    if (closed) return;
    failed = true;
    events.onNotice(error.code === 'ENOENT' ? 'candump is missing; install can-utils on the Loom host' : error.message);
    events.onStatus('error');
  });
  child.once('close', code => {
    if (!closed && !failed) events.onExit(code);
  });
  return {
    close() {
      if (closed) return;
      closed = true;
      if (child.exitCode === null && child.signalCode === null) child.kill();
    },
  };
}
