// HTTP surface: static web client, vendored xterm and Mermaid assets and the pane API.
//
// Two listeners share one handler:
//   - The loopback TCP port serves the user only. Only loopback Host names are served, foreign
//     Origins are refused, no CORS headers are ever sent, and every API call needs the browser
//     token as a bearer token. That token is the human, the only privileged principal.
//   - The agent socket (src/agent-socket.mjs) serves agents only. Its file permissions are the
//     credential, so it takes no token, and an Authorization header there is ignored: a socket
//     request is never the human. The agent names itself with X-Loom-Agent (src/agent-id.mjs);
//     without the header every request is 400 agent_name_required. Host is not checked there.
// Every agent can list panes and observe output; input, watch lists and closing are scoped to
// the agent's own name. Request bodies never reach a command line except as a validated SSH
// destination or UART path. The naming rules for agent panes, reuse by purpose and group, rename,
// show requests and tidy are the workspace's (src/workspace.mjs). GET /api/whoami tells a client
// which API version this server speaks (API_VERSION). A document pane's text comes only from
// GET /api/panes/ID/doc?run=RUN, never from the static web paths. The pictures beside a Markdown
// document come only from GET /api/panes/ID/image?run=RUN&version=N&path=REL, to the user only
// (src/transports/doc-image.mjs); If-None-Match gives 304 while the file is the same.
//
// Output, for the user and every agent: GET /api/panes/ID/output?cursor=N|end&wait=MS gives the
// decoded text ({ cursor, reset, data, run, done? }), and GET /api/panes/ID/bytes, with the same
// query, the bytes a UART pane received ({ cursor, reset, gaps, data, run, done? }): data is base64,
// the cursor counts bytes (never mix it with the text cursor), and gaps lists the byte positions in
// this reply where a reconnected port began. Any other pane is 404 no_bytes.
//
// Input control is POST /api/panes/ID/control with { action }: take { run?, controlRevision? },
// release { generation, ready?, inputRevision?, run? }, force { run, controlRevision? } (named
// agents), share { on, run, controlRevision? } (the user and named agents) and guard { on, run,
// controlRevision? } (the user). The reply is { pane, event? }. POST /api/panes/ID/input takes
// { data, generation, run? }; the user of a shared pane sends its shareEpoch as generation, and
// the run.
//
// Tabs, for the user and every agent alike: GET /api/panes adds `layout` ({ instance, revision,
// tabs, lastChange }) and each pane's `tab`. POST /api/tabs { instance, name } makes a tab, POST
// /api/panes/ID/move { instance, run, and tab, newTab or draftGroup } moves a pane, POST
// /api/tabs/ID/rename { instance, name } renames a tab, POST /api/tabs/ID/order { instance, before:
// ID or null } puts it before another or last, and DELETE /api/tabs/ID?instance=I&to=TAB&panes=1,2
// deletes a tab. Main keeps its name and stays first (409 main_tab). Their replies, and an open's,
// carry the new layout. DELETE /api/panes/ID?instance=I&run=R&tab=TAB closes the pane only as it was shown.
//
// Size requests, from agents only (403 for the user): POST /api/panes/ID/size { run, width?, height? }
// asks every window to give the pane that share of its tab (whole percent, 10 to 90), POST
// /api/tabs/ID/even { instance } to even out the tab's splits. The server records the latest of
// each (the pane's `size`, the tab's `even`) and each window applies it to its own split. Not to be
// confused with POST /api/panes/ID/resize { cols, rows }, the terminal size the user's window sets.

import { timingSafeEqual } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, extname, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { AGENT_ID_RULE, validAgentId } from './agent-id.mjs';
import { API_VERSION, MAX_WAIT_MS } from './config.mjs';
import { imageError } from './transports/doc-image.mjs';
import { httpError } from './workspace.mjs';

const require = createRequire(import.meta.url);
const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'web');
const MAX_BODY = 1 << 20;
const MAX_READ = 1 << 20;

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.map': 'application/json; charset=utf-8',
};

function vendorFile(specifier) {
  try { return require.resolve(specifier); } catch { return null; }
}

const VENDOR = {
  '/vendor/xterm.js': () => vendorFile('@xterm/xterm/lib/xterm.js'),
  '/vendor/xterm.css': () => vendorFile('@xterm/xterm/css/xterm.css'),
  '/vendor/addon-fit.js': () => vendorFile('@xterm/addon-fit/lib/addon-fit.js'),
  '/vendor/mermaid.js': () => vendorFile('@mermaid-js/tiny/dist/mermaid.tiny.js'),
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cross-Origin-Opener-Policy': 'same-origin',
};
const PAGE_POLICY = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; "
  + "connect-src 'self'; font-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";
const IMAGE_POLICY = "default-src 'none'; sandbox";

// The page that draws Mermaid diagrams for a document pane (web/lib/diagram.js): the window may frame
// it, and it is sandboxed with scripts only, also when opened by its address. Its origin is opaque,
// so its two scripts are cross-origin to it; they, and nothing else, may be loaded from other
// origins. They are public files of this program and hold no data.
const DIAGRAM_PAGE = resolve(WEB_ROOT, 'diagram-frame.html');
const DIAGRAM_SCRIPT = resolve(WEB_ROOT, 'diagram-frame.js');
const DIAGRAM_HEADERS = {
  'X-Frame-Options': 'SAMEORIGIN',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; object-src 'none'; "
    + "frame-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts",
};
const FOR_DIAGRAMS = { 'Cross-Origin-Resource-Policy': 'cross-origin' };

function send(res, status, body, headers = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(text), ...headers,
  });
  res.end(text);
}

const LOOPBACK_NAMES = ['127.0.0.1', 'localhost', '[::1]'];

function sameToken(given, expected) {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export const AGENT_HEADER = 'x-loom-agent';

/** { server, agentServer }: the loopback TCP server for the user, the agent socket server. */
export function createApp({ workspace, tokens, port: configuredPort }) {
  if (!tokens?.human) throw new Error('A browser token is required');
  let port = configuredPort;

  function allowedHost(host) {
    if (!host) return false;
    return LOOPBACK_NAMES.some(name => host === name + ':' + port || (port === 80 && host === name));
  }

  // TCP: 'human' or null. Socket: the declared agent name; none or a bad one is 400.
  function principal(req, agentSocket) {
    if (agentSocket) {
      const name = req.headers[AGENT_HEADER];
      if (name === undefined) {
        throw Object.assign(httpError(400, 'Name this agent in X-Loom-Agent (the loom command sends LOOM_AGENT). ' + AGENT_ID_RULE),
          { reason: 'agent_name_required' });
      }
      if (!validAgentId(name)) throw httpError(400, 'X-Loom-Agent: ' + AGENT_ID_RULE);
      return name;
    }
    const header = req.headers.authorization || '';
    const match = /^Bearer ([\x21-\x7e]+)$/.exec(header);
    return match && sameToken(match[1], tokens.human) ? 'human' : null;
  }

  async function body(req) {
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) throw httpError(415, 'Send JSON with Content-Type application/json');
    const tooLarge = () => Object.assign(httpError(413, 'Request body is too large'), { closeConnection: true });
    if (Number(req.headers['content-length']) > MAX_BODY) throw tooLarge();
    const chunks = [];
    let length = 0;
    for await (const chunk of req) {
      length += chunk.length;
      if (length > MAX_BODY) throw tooLarge();
      chunks.push(chunk);
    }
    try {
      const value = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null');
      if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error();
      return value;
    } catch {
      throw httpError(400, 'Body must be a JSON object');
    }
  }

  function paneId(text) {
    if (!/^[1-9][0-9]{0,15}$/.test(text)) throw httpError(404, 'No pane ' + text);
    return Number(text);
  }

  async function api(req, res, url, agentSocket) {
    const who = principal(req, agentSocket);
    if (!who) return send(res, 401, { error: 'Missing or invalid bearer token' }, { 'WWW-Authenticate': 'Bearer' });
    const parts = url.pathname.split('/').slice(2); // after /api
    const method = req.method;

    if (parts.length === 1 && parts[0] === 'whoami') {
      if (method !== 'GET') throw httpError(405, 'Use GET');
      return send(res, 200, { principal: who === 'human' ? 'human' : 'agent', agent: who === 'human' ? null : who, version: API_VERSION });
    }
    if (parts.length === 1 && parts[0] === 'panes') {
      if (method === 'GET') return send(res, 200, { panes: workspace.list(), layout: workspace.layout(), signals: workspace.signals() });
      if (method === 'POST') {
        // 201 for a new pane; 200 with reused: true when the agent's purpose and group name one.
        const { pane, reused } = workspace.acquire(await body(req), who);
        const reply = { pane: workspace.view(pane), layout: workspace.layout() };
        return reused ? send(res, 200, { ...reply, reused: true }) : send(res, 201, reply);
      }
      throw httpError(405, 'Use GET or POST');
    }
    if (parts[0] === 'tabs' && parts.length <= 2) {
      if (parts.length === 1) {
        if (method !== 'POST') throw httpError(405, 'Use POST');
        return send(res, 201, { tab: workspace.createTab(who, await body(req)), layout: workspace.layout() });
      }
      if (method !== 'DELETE') throw httpError(405, 'Use DELETE');
      const given = name => url.searchParams.get(name) ?? undefined;
      // "1,2", or empty for an empty tab; a bad ID becomes NaN, which removeTab refuses.
      const panes = given('panes')?.split(',').filter((id, at, all) => id || all.length > 1).map(id => (/^[1-9][0-9]{0,15}$/.test(id) ? Number(id) : NaN));
      const result = workspace.removeTab(parts[1], who, { instance: given('instance'), to: given('to'), panes });
      return send(res, 200, { ...result, layout: workspace.layout() });
    }
    if (parts[0] === 'tabs' && parts.length === 3 && ['rename', 'order', 'even'].includes(parts[2])) {
      if (method !== 'POST') throw httpError(405, 'Use POST');
      const request = await body(req);
      const change = { rename: 'renameTab', order: 'orderTab', even: 'even' }[parts[2]];
      const tab = workspace[change](parts[1], who, request);
      return send(res, 200, { tab, layout: workspace.layout() });
    }
    if (parts.length === 1 && parts[0] === 'tidy') {
      if (method !== 'POST') throw httpError(405, 'Use POST');
      const result = workspace.tidy(who, await body(req));
      // An apply replies once the panes it closed have finished closing; a preview closes nothing
      // and waits for nothing. Other closes in progress are not this request's.
      const closed = (result.results ?? []).filter(entry => entry.result === 'closed').map(entry => entry.id);
      if (closed.length) await workspace.closed(closed);
      return send(res, 200, result);
    }
    if (parts.length === 1 && parts[0] === 'signals') {
      if (method !== 'POST') throw httpError(405, 'Use POST');
      return send(res, 201, { signal: workspace.signal(who, await body(req)) });
    }
    if (parts.length === 1 && parts[0] === 'watch') {
      if (method !== 'PUT') throw httpError(405, 'Use PUT');
      if (who === 'human') throw httpError(403, 'Only an agent sets its observation list');
      workspace.watch((await body(req)).ids, who);
      return send(res, 200, { panes: workspace.list(), watching: workspace.watchedBy(who) });
    }
    if (parts[0] !== 'panes' || parts.length < 2 || parts.length > 3) throw httpError(404, 'Not found');
    const id = paneId(parts[1]);
    const action = parts[2];

    if (action === undefined) {
      if (method === 'PATCH') {
        workspace.get(id); // 404 before reading the body
        return send(res, 200, { pane: workspace.view(workspace.rename(id, who, await body(req))) });
      }
      if (method !== 'DELETE') throw httpError(405, 'Use DELETE or PATCH');
      const given = name => url.searchParams.get(name) ?? undefined;
      await workspace.close(id, who, { instance: given('instance'), run: given('run'), tab: given('tab') }); // listed no more at once; the reply waits for the transport to finish
      return send(res, 200, { ok: true });
    }
    if (action === 'output' || action === 'bytes') {
      if (method !== 'GET') throw httpError(405, 'Use GET');
      const pane = workspace.get(id);
      const buffer = action === 'output' ? pane.output : pane.bytes;
      if (!buffer) {
        throw Object.assign(httpError(404, 'Pane ' + id + ' is a pane of kind ' + pane.kind + '; only UART panes keep raw bytes'), { reason: 'no_bytes' });
      }
      const given = url.searchParams.get('cursor');
      // "end" positions a new reader after everything already retained.
      const cursor = given === 'end' ? buffer.end : given === null ? 0 : Number(given);
      const wait = Math.min(MAX_WAIT_MS, Math.max(0, Number(url.searchParams.get('wait')) || 0));
      const ended = () => pane.status === 'exited' || pane.status === 'error';
      if (wait && !ended()) {
        const abort = new AbortController();
        res.once('close', () => abort.abort());
        await buffer.wait(cursor, wait, abort.signal);
        if (abort.signal.aborted) return;
        workspace.get(id); // closed meanwhile: 404
      }
      const reply = buffer.read(cursor, MAX_READ);
      if (action === 'bytes') reply.data = reply.data.toString('base64');
      reply.run = pane.run; // which pane run the cursor belongs to (loom search checks every page)
      if (ended() && reply.cursor === buffer.end) reply.done = true;
      return send(res, 200, reply);
    }
    if (action === 'doc') {
      // A document pane's current text (JSON, no-store, nosniff). The query names the pane run only;
      // the file is the one the pane was opened with.
      if (method !== 'GET') throw httpError(405, 'Use GET');
      return send(res, 200, workspace.docSnapshot(id, url.searchParams.get('run')));
    }
    if (action === 'image') {
      // A picture beside a Markdown document, for the window only: ?run=RUN&version=N&path=REL.
      if (method !== 'GET') throw httpError(405, 'Use GET');
      if (who !== 'human') throw httpError(403, 'Only the window reads the images of a document');
      return sendImage(req, res, id, url.searchParams);
    }
    if (method !== 'POST') throw httpError(405, 'Use POST');
    workspace.get(id); // 404 before reading the body
    const request = await body(req);
    if (action === 'move') {
      const pane = workspace.move(id, who, request);
      return send(res, 200, { pane: workspace.view(pane), layout: workspace.layout() });
    }
    if (action === 'control') {
      // take, release, force, share or guard. `event` is the input event this request made, if any.
      const { pane, event } = workspace.control(id, who, request);
      return send(res, 200, { pane: workspace.view(pane), ...(event ? { event } : {}) });
    }
    if (action === 'input') {
      if (typeof request.data !== 'string') throw httpError(400, 'data must be a string');
      await workspace.input(id, who, request.data, request.generation, { run: request.run });
      return send(res, 200, { ok: true });
    }
    if (action === 'resize') {
      if (who !== 'human') throw httpError(403, 'Only the user resizes the display');
      workspace.resize(id, request.cols, request.rows);
      return send(res, 200, { ok: true });
    }
    if (action === 'reveal') return send(res, 200, { pane: workspace.view(workspace.reveal(id, who, request)) });
    if (action === 'size') return send(res, 200, { pane: workspace.view(workspace.size(id, who, request)) });
    throw httpError(404, 'Not found');
  }

  // Nothing of the file is sent before every check has passed. The headers keep an SVG inert even if
  // something other than an <img> were to open it.
  async function sendImage(req, res, id, query) {
    const fields = [...query.keys()];
    const [run, version, path] = ['run', 'version', 'path'].map(name => query.get(name));
    if (fields.length !== 3 || !run || !/^\d{1,15}$/.test(version ?? '') || !path) throw imageError('img_path');
    const abort = new AbortController();
    res.once('close', () => abort.abort());
    let image;
    try {
      image = await workspace.docImage(id, { run, version: Number(version), path }, { ifNoneMatch: req.headers['if-none-match'] ?? null, signal: abort.signal });
    } catch (error) {
      if (abort.signal.aborted) return;
      throw error;
    }
    if (abort.signal.aborted) return;
    const headers = { ...SECURITY_HEADERS, 'Content-Security-Policy': IMAGE_POLICY, 'Cache-Control': 'no-store', ETag: image.etag };
    if (image.unchanged) { res.writeHead(304, headers); return res.end(); }
    res.writeHead(200, { ...headers, 'Content-Type': image.type, 'Content-Length': image.data.length,
      ...(image.width === null ? {} : { 'X-Loom-Image-Size': image.width + 'x' + image.height }) });
    res.end(image.data);
  }

  function serveFile(req, res, file, type, extra = {}) {
    let info;
    try { info = statSync(file); } catch { info = null; }
    if (!info?.isFile()) return send(res, 404, { error: 'Not found' });
    const headers = { ...SECURITY_HEADERS, 'Content-Type': type, 'Content-Length': info.size, 'Cache-Control': 'no-cache' };
    if (type.startsWith('text/html')) headers['Content-Security-Policy'] = PAGE_POLICY;
    res.writeHead(200, { ...headers, ...extra });
    if (req.method === 'HEAD') return res.end();
    createReadStream(file).pipe(res);
  }

  function staticFile(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'Use GET' });
    const vendor = VENDOR[url.pathname];
    if (vendor) {
      const file = vendor();
      if (!file) return send(res, 404, { error: 'Run npm ci to install the terminal assets' });
      return serveFile(req, res, file, TYPES[extname(file)] || 'application/octet-stream', url.pathname === '/vendor/mermaid.js' ? FOR_DIAGRAMS : {});
    }
    let path;
    try { path = decodeURIComponent(url.pathname); } catch { return send(res, 400, { error: 'Bad path' }); }
    if (path.includes('\0')) return send(res, 400, { error: 'Bad path' });
    if (path.endsWith('/')) path += 'index.html';
    const file = resolve(WEB_ROOT, '.' + normalize('/' + path));
    if (file !== WEB_ROOT && !file.startsWith(WEB_ROOT + sep)) return send(res, 404, { error: 'Not found' });
    if (file.slice(WEB_ROOT.length + 1).split(sep).some(part => part.startsWith('.'))) return send(res, 404, { error: 'Not found' });
    return serveFile(req, res, file, TYPES[extname(file)] || 'application/octet-stream',
      file === DIAGRAM_PAGE ? DIAGRAM_HEADERS : file === DIAGRAM_SCRIPT ? FOR_DIAGRAMS : {});
  }

  async function handle(req, res, agentSocket) {
    if (!agentSocket && !allowedHost(req.headers.host)) return send(res, 403, { error: 'Host must be a loopback address' });
    const origin = req.headers.origin;
    if (origin !== undefined && !LOOPBACK_NAMES.some(name => origin === 'http://' + name + ':' + port)) {
      return send(res, 403, { error: 'Cross-origin requests are refused' });
    }
    if (req.method === 'OPTIONS') return send(res, 403, { error: 'Cross-origin requests are refused' });
    let url;
    try { url = new URL(req.url, 'http://loopback'); } catch { return send(res, 400, { error: 'Bad request' }); }
    try {
      if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
        const site = req.headers['sec-fetch-site'];
        if (site && site !== 'same-origin' && site !== 'none') return send(res, 403, { error: 'Cross-site requests are refused' });
        return await api(req, res, url, agentSocket);
      }
      if (agentSocket) return send(res, 404, { error: 'The agent socket serves /api only' });
      return staticFile(req, res, url);
    } catch (error) {
      if (res.headersSent) return res.destroy();
      const status = Number.isInteger(error.status) ? error.status : 500;
      const message = status === 500 ? 'Internal error' : error.message;
      if (status === 500) console.error('loom: request failed:', error.message);
      // Refuse the rest of an oversized body instead of reading it.
      if (error.closeConnection) res.once('finish', () => req.socket.destroy());
      const reply = status !== 500 && typeof error.reason === 'string' ? { error: message, reason: error.reason } : { error: message };
      return send(res, status, reply, error.closeConnection ? { Connection: 'close' } : {});
    }
  }

  const make = agentSocket => {
    const server = createServer((req, res) => { handle(req, res, agentSocket); });
    server.headersTimeout = 10_000;
    server.requestTimeout = MAX_WAIT_MS + 15_000;
    return server;
  };
  const server = make(false);
  server.on('listening', () => { port = server.address().port; });
  return { server, agentServer: make(true) };
}
