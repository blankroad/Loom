#!/usr/bin/env node
// Loom workspace server: node src/server.mjs
//
// Binds 127.0.0.1 (LOOM_PORT, default 4317) for the user and prints the browser URL with its
// token in the fragment. Agents connect through the agent socket (src/agent-socket.mjs): a 0600
// Unix socket next to the session file, or a randomly named pipe on Windows. The session file
// ({ url, socket, pid }, mode 0600) tells the CLI where it is; it holds no token.

import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { listenAgent } from './agent-socket.mjs';
import { createApp } from './app.mjs';
import { HOST, removeSession, serverConfig, writeSession } from './config.mjs';
import { Workspace } from './workspace.mjs';

// `transports` (tests) replaces workspace transports, as in new Workspace({ transports }).
export async function startServer(env = process.env, { log = console.log, transports } = {}) {
  const config = serverConfig(env);
  const workspace = new Workspace({ retain: config.retain, maxPanes: config.maxPanes, maxAgentPanes: config.maxAgentPanes,
    policy: config.agentPolicy, captureDir: config.captureDir, docRoot: config.docRoot, ...(transports ? { transports } : {}) });
  const { server, agentServer } = createApp({ workspace, tokens: config.tokens, port: config.port });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, HOST, resolve);
  });
  let agent;
  try {
    agent = await listenAgent(agentServer, config.agentAddress);
  } catch (error) {
    await new Promise(resolve => server.close(() => resolve()));
    throw error;
  }
  const { port } = server.address();
  const url = 'http://' + HOST + ':' + port;
  const session = { url, socket: agent.address, pid: process.pid };
  writeSession(config.sessionFile, session);
  if (config.defaultShell) workspace.open({ kind: 'shell' }, 'human');

  log('Loom workspace: ' + url + '/#token=' + encodeURIComponent(config.tokens.human));
  log('Agent session file: ' + config.sessionFile);
  for (const name of ['LOOM_AGENT_TOKEN', 'LOOM_URL']) {
    if (env[name]) log('loom: ' + name + ' is no longer used; agents connect through the socket in the session file');
  }

  let stopping;
  function stop() {
    stopping ??= new Promise(resolve => {
      // Resolves once every pane has finished closing (a document read in progress let go of its file).
      const panes = workspace.closeAll();
      try { removeSession(config.sessionFile, session); } catch { /* left for the next start to replace */ }
      let open = 3;
      const closed = () => { if (--open === 0) resolve(); };
      panes.then(closed);
      agent.close(closed);
      server.close(closed);
      server.closeAllConnections?.();
      agentServer.closeAllConnections?.();
    });
    return stopping;
  }
  return { server, agentServer, workspace, url, port, socket: agent.address, sessionFile: config.sessionFile, stop };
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
