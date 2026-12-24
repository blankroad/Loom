// Headless stand-in for desktop/window.mjs (LOOM_DESKTOP_WINDOW). Receives the workspace URL over
// IPC like the real window, checks that its token opens the API, and records only the outcome
// (never the token) in FAKE_WINDOW_OUT. Exits when FAKE_WINDOW_STOP appears or the parent leaves.

import { existsSync, writeFileSync } from 'node:fs';

const out = process.env.FAKE_WINDOW_OUT;
const record = { pid: process.pid, focus: 0, signals: [] };
const save = () => writeFileSync(out, JSON.stringify(record));

process.on('disconnect', () => process.exit(0));
process.on('message', async message => {
  if (message?.type === 'focus') { record.focus++; save(); return; }
  if (message?.type === 'signal') { record.signals.push([message.title, message.body]); save(); return; }
  if (message?.type !== 'open') return;
  const url = new URL(message.url);
  const token = decodeURIComponent(url.hash.replace(/^#token=/, ''));
  const reply = await fetch(url.origin + '/api/panes', { headers: { Authorization: 'Bearer ' + token } });
  Object.assign(record, { origin: url.origin, status: reply.status, argvHasToken: process.argv.join(' ').includes(token) });
  save();
  process.send({ type: 'shown' });
  const timer = setInterval(() => {
    if (existsSync(process.env.FAKE_WINDOW_STOP)) { clearInterval(timer); process.exit(0); }
  }, 50);
});
