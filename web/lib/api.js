// Same-origin client for the Loom backend. The browser credential arrives in the URL fragment
// (never sent to the server as part of a request line), moves to sessionStorage, and is removed
// from the address bar. Every request carries it as a Bearer token.

import { releaseBody } from './gesture.js';

const TOKEN_KEY = 'loom.browserToken';
/** The picture types the server sends (src/transports/doc-image.mjs). */
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml'];

export class ApiError extends Error {
  constructor(status, message, reason = null) {
    super(message);
    this.status = status;
    this.reason = reason;
  }
}

/**
 * Extract the browser token from the fragment. The server writes "#token=" followed by the
 * percent-encoded token. Decoding is exact: "+" stays "+" (no form decoding).
 */
export function tokenFromFragment(hash) {
  const body = String(hash || '').replace(/^#/, '');
  if (!body) return null;
  for (const part of body.split('&')) {
    const eq = part.indexOf('=');
    if (eq < 0 || part.slice(0, eq) !== 'token') continue;
    const raw = part.slice(eq + 1);
    if (!raw) return null;
    try { return decodeURIComponent(raw); } catch { return null; }
  }
  return null;
}

/** Read the fragment once, store it, and strip it from history. */
export function loadToken(win = globalThis) {
  const fromHash = tokenFromFragment(win.location?.hash);
  if (fromHash) {
    try { win.sessionStorage.setItem(TOKEN_KEY, fromHash); } catch { /* storage disabled */ }
    try { win.history.replaceState(null, '', win.location.pathname + win.location.search); } catch { /* ignore */ }
    return fromHash;
  }
  try { return win.sessionStorage.getItem(TOKEN_KEY); } catch { return null; }
}

export function forgetToken(win = globalThis) {
  try { win.sessionStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ }
}

export function createApi({ token, fetchImpl = globalThis.fetch.bind(globalThis), base = '/api' } = {}) {
  async function request(path, { method = 'GET', body, signal } = {}) {
    const headers = { Accept: 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const reply = await fetchImpl(base + path, {
      method, headers, signal, cache: 'no-store', credentials: 'omit',
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let payload = null;
    try { payload = await reply.json(); } catch { /* non-JSON error page */ }
    if (!reply.ok) throw refusal(reply.status, payload);
    return payload ?? {};
  }

  const refusal = (status, payload) => new ApiError(status, payload && typeof payload.error === 'string' ? payload.error : `HTTP ${status}`,
    payload && typeof payload.reason === 'string' ? payload.reason : null);

  const pane = id => '/panes/' + encodeURIComponent(String(id));

  /**
   * A picture beside the document a doc pane shows at `version`: { unchanged: true } while the file
   * is the one `etag` names, else { type, etag, bytes, pixels, read(), cancel() }. The sizes come
   * before the content, so the caller can leave it. Refusals have an img_* reason.
   */
  async function docImage(id, run, version, path, { etag = null, signal } = {}) {
    const headers = { Accept: IMAGE_TYPES.join(', ') };
    if (token) headers.Authorization = 'Bearer ' + token;
    if (etag) headers['If-None-Match'] = etag;
    const reply = await fetchImpl(base + pane(id) + '/image?' + new URLSearchParams({ run, version, path }), {
      method: 'GET', headers, signal, cache: 'no-store', credentials: 'omit', redirect: 'error',
    });
    if (reply.status === 304) return { unchanged: true };
    if (!reply.ok) throw refusal(reply.status, await reply.json().catch(() => null));
    const cancel = () => { reply.body?.cancel().catch(() => {}); };
    const type = (reply.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    const bytes = Number(reply.headers.get('content-length'));
    const size = /^(\d{1,9})x(\d{1,9})$/.exec(reply.headers.get('x-loom-image-size') ?? '');
    if (!IMAGE_TYPES.includes(type) || !(bytes > 0)) { cancel(); throw new ApiError(415, 'The reply is not a picture', 'img_type'); }
    return {
      unchanged: false, type, etag: reply.headers.get('etag'), bytes, pixels: size ? Number(size[1]) * Number(size[2]) : 0, cancel,
      read: async () => {
        const data = await reply.arrayBuffer();
        if (data.byteLength !== bytes) throw new ApiError(502, 'The picture is incomplete');
        return data;
      },
    };
  }
  const control = (id, body) => request(pane(id) + '/control', { method: 'POST', body }).then(r => r.pane);
  const expected = ({ run, controlRevision }) => ({ ...(run === undefined ? {} : { run }), ...(controlRevision === undefined ? {} : { controlRevision }) });
  const list = signal => request('/panes', { signal }).then(r => ({ ...r, panes: Array.isArray(r.panes) ? r.panes : [] }));
  return {
    list: signal => list(signal).then(r => r.panes),
    /**
     * The panes and the tabs of one moment: { panes, layout }, layout being { instance, revision,
     * tabs, lastChange } (src/tabs.mjs); none from a server older than tabs.
     */
    snapshot: list,
    /**
     * { pane, layout }. `spec.name`, when given, is the user's display name for the new pane;
     * `spec.placement` ({ instance, tab }) the tab to open it in (404 tab_gone opens nothing).
     */
    open: spec => request('/panes', { method: 'POST', body: spec }),
    /** Move pane run `run` to `to`: { tab: ID }, { newTab: {} } or { draftGroup: GROUP }. { pane, layout }. */
    move: (id, { instance, run }, to) => request(pane(id) + '/move', { method: 'POST', body: { instance, run, ...to } }),
    /** Delete a tab as it was shown: its panes (`panes`, IDs) go to tab `to`. { removed, to, moved, layout }. */
    removeTab: (id, { instance, to, panes }) => request('/tabs/' + encodeURIComponent(id) + '?'
      + new URLSearchParams({ instance, to, panes: panes.join(',') }), { method: 'DELETE' }),
    /** Rename a tab other than main ({ instance, name }). { tab, layout }. */
    renameTab: (id, { instance, name }) => request('/tabs/' + encodeURIComponent(id) + '/rename', { method: 'POST', body: { instance, name } }),
    /** Put a tab other than main before tab `before`, or last (null). { tab, layout }. */
    orderTab: (id, { instance, before }) => request('/tabs/' + encodeURIComponent(id) + '/order', { method: 'POST', body: { instance, before } }),
    /** The user's display name for one pane run; null or '' clears it (the purpose shows again). */
    rename: (id, run, name) => request(pane(id), { method: 'PATCH', body: { run, name } }).then(r => r.pane),
    output: (id, cursor, signal) => request(pane(id) + '/output?cursor=' + encodeURIComponent(String(cursor)), { signal }),
    /**
     * `expect` ({ run, controlRevision }) binds a control request to what the user saw: the server
     * refuses it (409 run_changed, stale_control) when that is no longer so. share and guard need
     * the run and name the state wanted (`on`), so repeating one changes nothing.
     */
    take: (id, expect = {}) => control(id, { action: 'take', ...expected(expect) }),
    share: (id, on, expect) => control(id, { action: 'share', on, ...expected(expect) }),
    guard: (id, on, expect) => control(id, { action: 'guard', on, ...expected(expect) }),
    /**
     * Release the lease captured when the release action began ({generation, inputRevision}).
     * ready:true only after the user confirmed the terminal is ready; the server refuses (409)
     * if the lease or the input revision moved since the capture.
     */
    release: (id, captured, { ready = false } = {}) => control(id, releaseBody(captured, { ready })),
    /**
     * Input is bound to the pane run and to the lease generation it was typed under, or the share
     * epoch while the pane is shared (lib/share.js inputMark); the server rejects stale input.
     */
    input: (id, data, generation, run) => request(pane(id) + '/input',
      { method: 'POST', body: { data, generation, ...(run === undefined ? {} : { run }) } }),
    resize: (id, cols, rows) => request(pane(id) + '/resize', { method: 'POST', body: { cols, rows } }),
    /** `expect` ({ instance, run, tab }): close it only if it is still that run, in that tab. */
    close: (id, expect) => request(pane(id) + (expect ? '?' + new URLSearchParams(expect) : ''), { method: 'DELETE' }),
    /**
     * The current document of a doc pane in run `run`: {run, version, format, state, stale,
     * readAt, text}. 409 (reason run_changed) when the pane is now another run.
     */
    doc: (id, run, signal) => request(pane(id) + '/doc?run=' + encodeURIComponent(String(run)), { signal }),
    docImage,
  };
}

/** Read-only traffic capture panes: they display frames and never take input. */
export const CAPTURE_KINDS = ['can', 'eth'];

/** Panes that never take input: captures and documents. */
export const READ_ONLY_KINDS = [...CAPTURE_KINDS, 'doc'];

/** Whether a pane of this kind has a terminal the user can take input for. */
export const takesInput = kind => !READ_ONLY_KINDS.includes(kind);

/** Client-side check before asking the backend; the backend validates again. */
export function validateSpec(spec) {
  if (spec.kind === 'shell') return null;
  const target = String(spec.target ?? '').trim();
  if (CAPTURE_KINDS.includes(spec.kind)) {
    const file = spec.kind === 'eth' && target.startsWith('file:');
    if (file && !/^file:(\/|[A-Za-z]:[\\/])/.test(target)) return 'Give a capture file as file:/absolute/path.pcapng.';
    if (target && !file && !(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,14}$/.test(target) && target !== 'any')) {
      return spec.kind === 'can' ? 'Enter one SocketCAN interface (for example can0) or sim.'
        : 'Enter one network interface (for example eth0 or en5) or sim.';
    }
    const filter = String(spec.filter ?? '').trim();
    if (!filter) return null;
    if ((target || 'sim') === 'sim' || file) return 'A capture filter applies to a live interface; use a display filter.';
    if (filter.length > 256 || !/^[\x20-\x7e]+$/.test(filter) || filter.startsWith('-')) {
      return 'Enter a capture filter such as "udp port 13400" (printable ASCII, not starting with "-").';
    }
    return null;
  }
  if (!target) return spec.kind === 'ssh' ? 'Enter an SSH host or config alias.' : 'Enter a serial port.';
  if (spec.kind === 'ssh') {
    if (target.startsWith('-')) return 'An SSH target cannot start with "-".';
    if (/[\s\0]/.test(target)) return 'An SSH target cannot contain spaces.';
  }
  if (spec.kind === 'uart') {
    if (!Number.isSafeInteger(spec.baudRate) || spec.baudRate <= 0) return 'Choose a baud rate.';
  }
  return null;
}
