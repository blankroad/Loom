import { spawn } from 'node:child_process';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';

import { EthPipeline, compileView } from '../eth/pipeline.mjs';
import { PcapngRecorder } from '../eth/recorder.mjs';
import { EthSimulation } from '../eth/sim.mjs';
import { captureInterface } from './capture.mjs';
import { childEnvironment } from './pty.mjs';

export const FILTER_MAX = 256;
export const DISPLAY_MAX = 4096; // the display filter's own MAX_FILTER_LEN
export const DECODE_AS_MAX = 8;
export const SIM_INTERVAL_MS = 250;
const FILE_PREFIX = 'file:';

const bad = message => Object.assign(new Error(message), { status: 400 });

function validateTarget(target) {
  if (typeof target === 'string' && target.startsWith(FILE_PREFIX)) {
    const path = target.slice(FILE_PREFIX.length);
    if (!path || !isAbsolute(path) || path.length > 4096 || path.includes('\0')) {
      throw bad('Give a capture file as file:/absolute/path.pcapng');
    }
    return { target, file: path };
  }
  return { target: captureInterface(target, 'Enter one network interface (for example eth0 or en5), sim, or file:/path.pcapng'), file: null };
}

function decodeAsList(value) {
  if (value === undefined || value === null || value === '') return [];
  const list = Array.isArray(value) ? value : String(value).split(',');
  const rules = list.map(rule => String(rule).trim()).filter(Boolean);
  if (rules.length > DECODE_AS_MAX) throw bad('At most ' + DECODE_AS_MAX + ' Decode As rules');
  return rules;
}

/**
 * `{ target, filter, display, decodeAs }`:
 * - target: sim (default), one interface for tcpdump/dumpcap, or file:/abs/path.pcap(ng) to replay
 * - filter: libpcap capture filter (live interfaces only)
 * - display: Loom display filter (Wireshark subset), applied to the pane's rows; recording keeps everything
 * - decodeAs: rules such as udp:64681=doip (array or comma-separated)
 */
export function validateEth({ target, filter, display, decodeAs } = {}) {
  const source = validateTarget(target);
  if (filter === undefined || filter === null) filter = '';
  if (typeof filter !== 'string') throw bad('A capture filter must be text');
  filter = filter.trim();
  if (filter.length > FILTER_MAX || (filter && !/^[\x20-\x7e]+$/.test(filter)) || filter.startsWith('-')) {
    throw bad('Enter a libpcap capture filter such as "udp port 13400" (printable ASCII, '
      + FILTER_MAX + ' characters at most, not starting with "-")');
  }
  if (filter && (source.target === 'sim' || source.file)) {
    throw bad('A capture filter applies to a live interface; use a display filter for sim and files');
  }
  if (display === undefined || display === null) display = '';
  if (typeof display !== 'string') throw bad('A display filter must be text');
  display = display.trim();
  if (display.length > DISPLAY_MAX) throw bad('A display filter is at most ' + DISPLAY_MAX + ' characters');
  const rules = decodeAsList(decodeAs);
  compileView({ display: display || null, decodeAs: rules }); // 400 with position on a bad filter or rule
  return { ...source, filter: filter || null, display: display || null, decodeAs: rules };
}

function permissionHint(tool, platform) {
  if (platform === 'darwin') return tool + ' cannot open /dev/bpf*: give the Loom user read access to the BPF devices (Wireshark\'s ChmodBPF does this)';
  if (platform === 'win32') return 'dumpcap needs Npcap; install Wireshark with Npcap, or allow non-admin capture in Npcap';
  return tool + ' lacks capture rights: for example, run setcap cap_net_raw,cap_net_admin=eip on the ' + tool + ' binary';
}

/** Live capture tools in preference order; each writes pcap or pcapng to stdout. */
export function captureCommands(target, filter, platform = process.platform) {
  const dumpcap = ['-q', '-w', '-', '-i', target, ...(filter ? ['-f', filter] : [])];
  const tcpdump = ['-U', '-w', '-', '--immediate-mode', '-i', target, ...(filter ? ['--', filter] : [])];
  if (platform === 'win32') {
    return [
      { tool: 'dumpcap', program: 'dumpcap', args: dumpcap },
      { tool: 'dumpcap', program: 'C:\\Program Files\\Wireshark\\dumpcap.exe', args: dumpcap },
    ];
  }
  return [{ tool: 'tcpdump', program: 'tcpdump', args: tcpdump }, { tool: 'dumpcap', program: 'dumpcap', args: dumpcap }];
}

function startLive(commands, pipeline, events, { launch, platform }) {
  let closed = false;
  let child = null;
  let hinted = false;
  const attempt = index => {
    const { tool, program, args } = commands[index];
    const proc = launch(program, args, { env: childEnvironment({ LC_ALL: 'C' }), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    child = proc;
    let missing = false;
    proc.stdout.on('data', chunk => { if (!closed) pipeline.pushBytes(chunk); });
    proc.stderr.setEncoding('utf8').on('data', text => {
      if (closed) return;
      events.onNotice(text.trimEnd());
      if (!hinted && /permission|not permitted|npcap|access is denied/i.test(text)) {
        hinted = true;
        events.onNotice(permissionHint(tool, platform));
      }
    });
    proc.once('spawn', () => { if (!closed) events.onStatus('running'); });
    proc.once('error', error => {
      if (closed) return;
      if (error.code === 'ENOENT' && index + 1 < commands.length) { missing = true; return attempt(index + 1); }
      missing = true;
      events.onNotice(error.code === 'ENOENT'
        ? 'No capture tool found: install tcpdump (Linux, macOS) or Wireshark\'s dumpcap (any OS)'
        : error.message);
      pipeline.close();
      events.onStatus('error');
    });
    proc.once('close', code => {
      if (closed || missing) return;
      pipeline.end();
      pipeline.close();
      events.onExit(code);
    });
  };
  attempt(0);
  return () => {
    closed = true;
    if (child && child.exitCode === null && child.signalCode === null) child.kill();
  };
}

function startFile(path, pipeline, events, { readStream = createReadStream } = {}) {
  let closed = false;
  if (!existsSync(path) || !statSync(path).isFile()) throw new Error('Capture file not found: ' + path);
  const stream = readStream(path);
  events.onStatus('running');
  stream.on('data', chunk => { if (!closed) pipeline.pushBytes(chunk); });
  stream.once('error', error => {
    if (closed) return;
    events.onNotice(error.message);
    events.onStatus('error');
  });
  stream.once('end', () => {
    if (closed) return;
    pipeline.end();
    pipeline.close();
    events.onNotice(`Replayed ${pipeline.count} packets (${pipeline.shown} shown) from ${path}`);
    events.onExit(0);
  });
  return () => { closed = true; stream.destroy(); };
}

function startSimulation(pipeline, events, intervalMs) {
  const sim = new EthSimulation();
  events.onStatus('running');
  pipeline.pushPacket(sim.next());
  const timer = setInterval(() => pipeline.pushPacket(sim.next()), intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

/**
 * Opens an ETH pane source. `recordPath`: pcapng file for sim and live captures (a replayed file is
 * its own record). Rows go to events.onData as CRLF lines; notices name the recording and problems.
 */
export function openEth({ target, filter, display, decodeAs, recordPath = null }, events, {
  platform = process.platform, launch = spawn, readStream, simIntervalMs = SIM_INTERVAL_MS,
} = {}) {
  const spec = validateEth({ target, filter, display, decodeAs });
  if (!spec.file && spec.target !== 'sim' && platform === 'win32' && !/^[0-9]{1,3}$/.test(spec.target)) {
    throw new Error('On Windows give the dumpcap interface number from "dumpcap -D"');
  }
  const view = compileView({ display: spec.display, decodeAs: spec.decodeAs });
  const recorder = !spec.file && recordPath ? new PcapngRecorder(recordPath, { name: spec.target }) : null;
  const pipeline = new EthPipeline(view, {
    onLine: line => events.onData(line + '\r\n'),
    onNotice: text => events.onNotice(text),
    recorder,
  });
  if (spec.target === 'sim') events.onNotice('Simulated bench ECU 192.168.0.10: DoIP, UDS and SOME/IP-SD');
  if (recorder) events.onNotice('Recording every packet to ' + recordPath);
  if (spec.display) events.onNotice('Display filter: ' + spec.display);
  let stop;
  try {
    stop = spec.file ? startFile(spec.file, pipeline, events, { readStream })
      : spec.target === 'sim' ? startSimulation(pipeline, events, simIntervalMs)
        : startLive(captureCommands(spec.target, spec.filter, platform), pipeline, events, { launch, platform });
  } catch (error) {
    pipeline.close();
    throw error;
  }
  let closed = false;
  return {
    capture: spec.file ?? recordPath,
    close() {
      if (closed) return;
      closed = true;
      stop();
      pipeline.close();
    },
  };
}
