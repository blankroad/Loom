import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { main } from '../src/cli.mjs';
import { readCapture } from '../src/eth/analyze.mjs';
import { EthSimulation } from '../src/eth/sim.mjs';
import { captureCommands, openEth, validateEth } from '../src/transports/eth.mjs';
import { startLoom } from './backend-support.mjs';

const scratch = context => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-eth-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/** Classic little-endian microsecond pcap of the first `count` simulator frames. */
function simPcap(count) {
  let t = 1_700_000_000_000_000_000n;
  const sim = new EthSimulation({ clockNs: () => (t += 1_000_000n) });
  const parts = [Buffer.from('d4c3b2a1020004000000000000000000ffff000001000000', 'hex')];
  for (let i = 0; i < count; i++) {
    const { tsNs, data } = sim.next();
    const header = Buffer.alloc(16);
    header.writeUInt32LE(Number(tsNs / 1_000_000_000n), 0);
    header.writeUInt32LE(Number((tsNs % 1_000_000_000n) / 1000n), 4);
    header.writeUInt32LE(data.length, 8);
    header.writeUInt32LE(data.length, 12);
    parts.push(header, Buffer.from(data));
  }
  return Buffer.concat(parts);
}

const sink = () => {
  const events = [];
  return {
    events,
    text: () => events.filter(([kind]) => kind === 'data' || kind === 'notice').map(([, v]) => v).join(''),
    handlers: {
      onData: data => events.push(['data', data]),
      onNotice: text => events.push(['notice', text + '\n']),
      onStatus: status => events.push(['status', status]),
      onExit: code => events.push(['exit', code]),
    },
  };
};

test('ETH accepts sim, one interface or a capture file, with capture and display filters', () => {
  assert.deepEqual(validateEth(), { target: 'sim', file: null, filter: null, display: null, decodeAs: [] });
  assert.equal(validateEth({ target: 'en5', filter: ' udp port 13400 ' }).filter, 'udp port 13400');
  assert.deepEqual(validateEth({ target: 'file:/tmp/x.pcapng', display: 'doip', decodeAs: 'udp:64681=doip, tcp:30501=someip' }),
    { target: 'file:/tmp/x.pcapng', file: '/tmp/x.pcapng', filter: null, display: 'doip', decodeAs: ['udp:64681=doip', 'tcp:30501=someip'] });
  for (const target of ['any', '-i', 'eth0;id', 'file:relative.pcap', 'file:']) assert.throws(() => validateEth({ target }), { status: 400 });
  for (const filter of ['-w /tmp/x', 'udp\nport 1']) assert.throws(() => validateEth({ target: 'en5', filter }), { status: 400 });
  assert.throws(() => validateEth({ target: 'sim', filter: 'udp' }), /live interface/);
  assert.throws(() => validateEth({ display: 'doip.type ==' }), e => e.status === 400 && /Display filter/.test(e.message));
  assert.throws(() => validateEth({ decodeAs: 'udp:0=doip' }), e => e.status === 400 && /Decode As/.test(e.message));
});

test('live capture prefers tcpdump, falls back to dumpcap, and uses dumpcap on Windows', () => {
  assert.deepEqual(captureCommands('eth0', 'udp port 13400', 'linux').map(c => [c.program, c.args]), [
    ['tcpdump', ['-U', '-w', '-', '--immediate-mode', '-i', 'eth0', '--', 'udp port 13400']],
    ['dumpcap', ['-q', '-w', '-', '-i', 'eth0', '-f', 'udp port 13400']],
  ]);
  assert.deepEqual(captureCommands('3', null, 'win32').map(c => c.program), ['dumpcap', 'C:\\Program Files\\Wireshark\\dumpcap.exe']);
  assert.throws(() => openEth({ target: 'Ethernet' }, sink().handlers, { platform: 'win32' }), /dumpcap -D/);
});

function fakeChild() {
  return Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null, kill() { this.killed = true; },
  });
}

test('a live pcap stream is decoded in any chunking, recorded as pcapng, and filtered for display', async context => {
  const dir = scratch(context);
  const recordPath = join(dir, 'live.pcapng');
  const out = sink();
  const launched = [];
  const handle = openEth({ target: 'eth0', display: 'uds', recordPath }, out.handlers, {
    platform: 'linux',
    launch(program, args) {
      const child = fakeChild();
      launched.push([program, child]);
      if (program === 'tcpdump') queueMicrotask(() => child.emit('error', Object.assign(new Error('spawn'), { code: 'ENOENT' })));
      else queueMicrotask(() => child.emit('spawn'));
      return child;
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(launched.map(([p]) => p), ['tcpdump', 'dumpcap']);
  const child = launched[1][1];
  const bytes = simPcap(16);
  for (let at = 0; at < bytes.length; at += 7) child.stdout.write(bytes.subarray(at, at + 7));
  child.stderr.write('Capturing on \'eth0\'\n');
  await new Promise(resolve => setImmediate(resolve));
  child.emit('close', 0);
  const text = out.text();
  assert.match(text, /Recording every packet to /);
  assert.match(text, /Display filter: uds/);
  const rows = text.split(/\r?\n/).filter(line => / → /.test(line));
  assert.equal(rows.length, 4, text); // two UDS requests and two UDS responses
  assert.match(rows[0], /^\s+8\s+\d+\.\d{6} 192\.168\.0\.1 → 192\.168\.0\.10 DoIP\/UDS 69 Diag 0x0E80→0x1000 22 F1 90/);
  assert.match(rows[3], /7F 22 31 NRC requestOutOfRange/);
  assert.deepEqual(out.events.at(-1), ['exit', 0]);
  assert.equal(readCapture(recordPath).packets.length, 16);
  handle.close();
});

test('live capture explains missing tools and capture permissions', async () => {
  const out = sink();
  openEth({ target: 'eth0' }, out.handlers, {
    platform: 'darwin',
    launch() {
      const child = fakeChild();
      queueMicrotask(() => child.emit('error', Object.assign(new Error('spawn'), { code: 'ENOENT' })));
      return child;
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.match(out.text(), /install tcpdump .* dumpcap/);
  assert.deepEqual(out.events.at(-1), ['status', 'error']);

  const denied = sink();
  openEth({ target: 'en0' }, denied.handlers, {
    platform: 'darwin',
    launch() {
      const child = fakeChild();
      queueMicrotask(() => {
        child.emit('spawn');
        child.stderr.write("tcpdump: en0: You don't have permission to capture on that device\n");
        setImmediate(() => child.emit('close', 1));
      });
      return child;
    },
  });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.match(denied.text(), /\/dev\/bpf/);
  assert.deepEqual(denied.events.at(-1), ['exit', 1]);
});

test('a capture file replays through the decoder and ends the pane', async context => {
  const dir = scratch(context);
  const file = join(dir, 'bench.pcap');
  writeFileSync(file, simPcap(15));
  const out = sink();
  const handle = openEth({ target: 'file:' + file, display: 'doip.type == 0x8001' }, out.handlers);
  assert.equal(handle.capture, file);
  await new Promise(resolve => { const check = () => out.events.some(([k]) => k === 'exit') ? resolve() : setTimeout(check, 5); check(); });
  assert.match(out.text(), /Replayed 15 packets \(4 shown\)/);
  assert.deepEqual(out.events.at(-1), ['exit', 0]);
});

test('agents open, read and analyze a simulated ETH pane through the CLI', async context => {
  const loom = await startLoom(context);
  let output = '';
  const stdout = { write: value => { output += value; } };
  const stderr = { write() {} };
  const env = loom.cliEnv('tester');
  assert.equal(await main(['open', 'eth', '--name', 'doip-trace', '--group', 'Bench', '--decode-as', 'udp:64681=doip', '--json'], { env, stdout }), 0);
  const pane = JSON.parse(output);
  assert.equal(pane.kind, 'eth');
  assert.deepEqual(pane.decodeAs, ['udp:64681=doip']);
  assert.match(pane.capture, /pane\d+\.pcapng$/);
  output = '';
  assert.equal(await main(['read', String(pane.id), '--until', 'NRC requestOutOfRange', '--timeout', '10'], { env, stdout, stderr }), 0);
  assert.match(output, /Vehicle announcement \(0x0004\) VIN=LOOMSIM0000000001/);
  await assert.rejects(main(['read', String(pane.id), '--cursor', 'end', '--until', 'never-printed', '--timeout', '1'], { env, stdout, stderr }),
    e => e.code === 4 && /Timed out/.test(e.message));
  for (const role of ['human', 'tester']) assert.match((await loom.take(pane.id, role, 403)).error, /ETH capture is read-only/);

  output = '';
  assert.equal(await main(['eth', 'list', String(pane.id), '--display', 'uds.sid == 0x22', '--max', '5'], { env, stdout, stderr }), 0);
  assert.match(output, /DoIP\/UDS 69 Diag 0x0E80→0x1000 22 F1 90/);
  assert.match(output, /\(\d+ of \d+ packets/);
  output = '';
  assert.equal(await main(['eth', 'show', String(pane.id), '1'], { env, stdout, stderr }), 0);
  assert.match(output, /doip\.vin: LOOMSIM0000000001/);
  output = '';
  assert.equal(await main(['eth', 'stats', String(pane.id), '--by', 'conv'], { env, stdout, stderr }), 0);
  assert.match(output, /192\.168\.0\.10:13400 ↔ 192\.168\.0\.1:49152 tcp/);
  await assert.rejects(main(['eth', 'list', String(pane.id), '--display', 'uds.sid =='], { env, stdout, stderr }), /Display filter/);
  await loom.api('/panes/' + pane.id, { method: 'DELETE', role: 'tester' });
  assert.ok(existsSync(pane.capture), 'the recording outlives the pane');
});

test('eth commands read a file without a server and export a filtered copy', async context => {
  const dir = scratch(context);
  const file = join(dir, 'bench.pcap');
  writeFileSync(file, simPcap(15));
  let output = '';
  const stdout = { write: value => { output += value; } };
  const env = { LOOM_SESSION_FILE: join(dir, 'no-session.json') }; // no workspace runs
  assert.equal(await main(['eth', 'stats', file], { env, stdout }), 0);
  assert.match(output, /DoIP\/UDS\s+4/);
  assert.match(output, /\(15 of 15 packets\)/);
  output = '';
  const out = join(dir, 'uds.pcapng');
  assert.equal(await main(['eth', 'export', file, '--display', 'uds', '--out', out], { env, stdout }), 0);
  assert.equal(readCapture(out).packets.length, 4);
  await assert.rejects(main(['eth', 'export', file, '--out', out], { env, stdout }), /EEXIST|exists/);
  output = '';
  assert.equal(await main(['eth', 'show', file, '8', '--hex'], { env, stdout }), 0);
  assert.match(output, /uds\.sid: /);
  assert.match(output, /^0000  02 00 00 00 00 10 02 00 00 00 00 01 08 00 45 00/m);
  assert.equal(readFileSync(file).length > 0, true);
});

test('eth commands refuse a missing file, and export keeps timestamps a nanosecond file cannot hold', async context => {
  const dir = scratch(context);
  const stdout = { write: () => true };
  const env = { LOOM_SESSION_FILE: join(dir, 'no-session.json') };
  const missing = join(dir, 'missing.pcap');
  for (const args of [['eth', 'list', missing], ['eth', 'stats', missing], ['eth', 'export', missing, '--out', join(dir, 'x.pcapng')]]) {
    await assert.rejects(main(args, { env, stdout }), error => error.code === 1 && /Cannot read .*ENOENT/.test(error.message), args.join(' '));
  }
  assert.equal(existsSync(join(dir, 'x.pcapng')), false, 'no output from a missing source');
  // r1-sol.pcapng has microsecond ticks beyond what u64 nanoseconds hold: the export falls back to
  // microseconds and keeps every timestamp.
  const fixture = fileURLToPath(new URL('./fixtures/eth/r1-sol.pcapng', import.meta.url));
  const out = join(dir, 'sol.pcapng');
  assert.equal(await main(['eth', 'export', fixture, '--display', 'frame.len > 0', '--out', out], { env, stdout }), 0);
  assert.deepEqual(readCapture(out).packets.map(p => p.tsNs), readCapture(fixture).packets.map(p => p.tsNs));
});
