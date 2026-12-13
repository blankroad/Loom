#!/usr/bin/env node
// Loom workspace server: node src/server.mjs
//
// Binds 127.0.0.1 (LOOM_PORT, default 4317). Prints the browser URL with its token in
// the fragment. The agent capability goes to a 0600 session file for the CLI, unless the
// caller provided LOOM_AGENT_TOKEN itself.

import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { createApp } from './app.mjs';
import { HOST, removeSession, serverConfig, writeSession } from './config.mjs';
import { Workspace } from './workspace.mjs';

export async function startServer(env = process.env, { log = console.log } = {}) {
  const config = serverConfig(env);
  const workspace = new Workspace({ retain: config.retain, maxPanes: config.maxPanes, captureDir: config.captureDir });
  const server = createApp({ workspace, tokens: config.tokens, port: config.port });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, HOST, resolve);
  });
  const { port } = server.address();
  const url = 'http://' + HOST + ':' + port;
  const session = { url, agentToken: config.tokens.agent, pid: process.pid };
  if (config.sessionFile) writeSession(config.sessionFile, session);
  if (config.defaultShell) workspace.open({ kind: 'shell' }, 'human');

  log('Loom workspace: ' + url + '/#token=' + encodeURIComponent(config.tokens.human));
  log(config.sessionFile ? 'Agent credentials: ' + config.sessionFile : 'Agent credentials: LOOM_AGENT_TOKEN from the environment');

  let stopping;
  function stop() {
    stopping ??= new Promise(resolve => {
      workspace.closeAll();
      if (config.sessionFile) {
        try { removeSession(config.sessionFile, session); } catch { /* left for the next start to replace */ }
      }
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
    return stopping;
  }
  return { server, workspace, url, port, stop };
}

function invokedDirectly() {
  try { return pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url; } catch { return false; }
}
const isMain = invokedDirectly();

if (isMain) {
  try {
    const running = await startServer();
    let signals = 0;
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
      process.on(signal, () => {
        if (++signals > 1) process.exit(1);
        running.stop().then(() => process.exit(0));
        setTimeout(() => process.exit(0), 2000).unref();
      });
    }
  } catch (error) {
    console.error('loom: ' + error.message);
    process.exit(1);
  }
}
