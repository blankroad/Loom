// The body of a document pane (kind `doc`): a source strip that stays above the scrolling body,
// and the document itself. Markdown is parsed and built here (lib/markdown.js) into the page.
// HTML goes as it is into an iframe that is sandboxed with no permission at all before it is
// inserted, behind a fixed Content-Security-Policy meta: the document keeps its own CSS and its
// data: images, and runs no script, loads nothing, submits no form and follows no link. The page
// never reaches into the frame (its origin is opaque anyway), so the frame's scroll position goes
// back to the top when the document changes.
//
// Snapshots come from GET /api/panes/ID/doc?run=RUN. A view asks only while it is visible: on
// first sight, when the pane list reports another version, and once when it is shown again (its
// tab or the window), even if the list did not change. Hiding cancels the request in flight. One
// request at a time; a reply for another run, older than what is shown or than the list already
// reports, arriving while hidden, or after the view was disposed, is dropped. Errors and dropped
// replies are asked again on the next list tick (web/app.js polls the list every second); 401
// goes to the sign-in flow.

import { parseMarkdown, renderMarkdown, visible } from './markdown.js';
import { hasMenu, selectionIn } from './menu.js';
import { creatorName } from './tabs.js';

export const FRAME_POLICY = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'";
export const FRAME_META = `<meta http-equiv="Content-Security-Policy" content="${FRAME_POLICY}">`;

const pad = n => String(n).padStart(2, '0');

/** HH:MM:SS in the user's local time. */
export function clock(ms) {
  const at = new Date(typeof ms === 'number' ? ms : NaN);
  return Number.isFinite(at.getTime()) ? `${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}` : '--:--:--';
}

/**
 * Folder part (with its trailing separator) and file name of a path. The list's own file name
 * decides when the path ends with it; otherwise a Windows path (drive or UNC) splits at / and \,
 * any other at / only (a backslash is a character of a POSIX file name).
 */
export function splitPath(path, fileName = null) {
  const text = String(path ?? '');
  if (typeof fileName === 'string' && fileName && text.endsWith(fileName)) {
    const dir = text.slice(0, text.length - fileName.length);
    if (!dir || dir.endsWith('/') || dir.endsWith('\\')) return { dir, file: fileName };
  }
  const windows = /^(?:[A-Za-z]:[\\/]|\\\\)/.test(text);
  const cut = windows ? Math.max(text.lastIndexOf('/'), text.lastIndexOf('\\')) : text.lastIndexOf('/');
  return { dir: text.slice(0, cut + 1), file: text.slice(cut + 1) };
}

/** Who opened the document: the agent, or the user. */
export function openedBy(info) {
  const agent = creatorName(info);
  return agent ? `Agent ${agent}` : 'Opened by you';
}

const KEEP = { missing: 'File missing', unreadable: 'File unreadable', too_large: 'File over 1 MiB' };
const CLEAR = {
  not_file: 'Not a regular file (a folder, for example) — content cleared',
  type: 'Not a document (its extension or format changed) — content cleared',
  denied: 'Outside the allowed folder (LOOM_DOC_ROOT) — content cleared',
};

/**
 * The strip's state words for a snapshot (or null before the first one): { text, level }.
 * level: 'ok', 'busy' (reading), 'warn' (the last content, kept), 'bad' (cleared).
 */
export function stateText(snapshot) {
  if (!snapshot || snapshot.state === 'loading') return { text: 'Reading', level: 'busy' };
  const { state, stale, readAt } = snapshot;
  if (state === 'ok') return { text: `Updated ${clock(readAt)}`, level: 'ok' };
  if (Object.hasOwn(KEEP, state)) {
    return stale && readAt != null ? { text: `${KEEP[state]} — showing content read at ${clock(readAt)}`, level: 'warn' } : { text: KEEP[state], level: 'bad' };
  }
  if (Object.hasOwn(CLEAR, state)) return { text: CLEAR[state], level: 'bad' };
  return { text: `State ${visible(state)}`, level: 'bad' };
}

/**
 * The reading place in a Markdown body: the last heading at or above the top of the view and
 * how far below it the view starts. `headings`: [{ key, top }] in document order; `n` counts
 * earlier headings with the same key. Null above the first heading.
 */
export function pickAnchor(headings, scrollTop) {
  let found = null;
  const seen = new Map();
  for (const { key, top } of headings) {
    const n = seen.get(key) ?? 0;
    seen.set(key, n + 1);
    if (top <= scrollTop && scrollTop > 0) found = { key, n, delta: scrollTop - top };
  }
  return found;
}

/** Where that place is in the new headings, or null when its heading is gone. */
export function anchorTop(anchor, headings) {
  if (!anchor) return null;
  let n = 0;
  for (const { key, top } of headings) {
    if (key !== anchor.key) continue;
    if (n === anchor.n) return top + anchor.delta;
    n++;
  }
  return null;
}

const isHeading = node => /^H[1-6]$/.test(node.tagName ?? '');

/** A link on the page has its own menu. */
function markLinks(node) {
  for (const child of node.children ?? []) {
    if (child.tagName === 'A') hasMenu(child);
    else markLinks(child);
  }
}

function headingsOf(root) {
  const out = [];
  const walk = node => {
    for (const child of node.children ?? []) {
      if (isHeading(child)) out.push({ key: `${child.tagName}:${child.textContent}`, top: child.offsetTop });
      else walk(child);
    }
  };
  if (root) walk(root);
  return out;
}

export class DocView {
  /**
   * @param {object} info the pane's list record (kind 'doc', with `doc`)
   * @param {object} options api (with doc(id, run, signal)), isVisible(), authFailed(),
   *   gone() (the pane is not there: list again), notify(text), document, origin
   */
  constructor(info, { api, isVisible = () => true, authFailed = () => {}, gone = () => {}, notify = () => {},
    document: doc = globalThis.document, origin = globalThis.location?.origin ?? null } = {}) {
    this.api = api;
    this.isVisible = isVisible;
    this.authFailed = authFailed;
    this.gone = gone;
    this.notify = notify;
    this.d = doc;
    this.origin = origin;
    this.id = info.id;
    this.run = info.run;
    this.info = info;
    this.shown = null;
    this.inflight = null;
    this.retry = false;
    this.again = false;
    this.failures = 0;
    this.stopped = false;
    this.disposed = false;
    this.mdRoot = null;
    this.frame = null;
    this.buildDom();
    this.renderStrip();
    this.tick();
  }

  make(tag, className, text) {
    const node = this.d.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  buildDom() {
    const parts = {
      label: this.make('span', 'doc-label', 'Document'),
      by: this.make('span', 'doc-by'),
      path: this.make('span', 'doc-path'),
      dir: this.make('span', 'doc-dir'),
      file: this.make('span', 'doc-file'),
      state: this.make('span', 'doc-state'),
    };
    parts.path.append(parts.dir, parts.file);
    this.parts = parts;
    this.strip = this.make('div', 'doc-strip');
    this.strip.append(parts.label, parts.by, parts.path, parts.state);
    this.strip.setAttribute('role', 'note');
    this.empty = this.make('p', 'doc-empty');
    this.body = hasMenu(this.make('div', 'doc-body'));
    this.body.tabIndex = 0;
    this.body.append(this.empty);
    this.root = this.make('div', 'docview');
    this.root.append(this.strip, this.body);
  }

  /** A newer list record of the same pane run. */
  update(info) {
    if (this.disposed) return;
    this.info = info;
    this.renderStrip();
    this.tick();
  }

  /**
   * Ask for the current snapshot when visible and behind the list, retrying, or shown again.
   * Not visible any more: the request in flight is cancelled (the pane moved to a hidden tab).
   */
  tick() {
    if (this.disposed || this.stopped) return;
    if (!this.isVisible()) { if (this.inflight) this.hide(); return; }
    if (this.inflight) return;
    const want = this.info?.doc?.version;
    if (this.shown && !this.retry && !this.again && !(Number.isSafeInteger(want) && want > this.shown.version)) return;
    this.fetch();
  }

  /** Shown again (its tab or the window): ask once for the newest, whatever the list says. */
  wake() {
    if (this.disposed || this.stopped) return;
    if (!this.inflight) this.again = true;
    this.tick();
  }

  /** Hidden (its tab or the window): cancel the request in flight; being shown again asks anew. */
  hide() {
    if (this.inflight) { this.inflight.abort(); this.inflight = null; }
    this.again = true;
  }

  async fetch() {
    const run = this.run;
    const controller = new AbortController();
    this.inflight = controller;
    this.again = false;
    try {
      const snapshot = await this.api.doc(this.id, run, controller.signal);
      if (this.disposed || this.inflight !== controller || run !== this.run) return;
      if (!snapshot || snapshot.run !== run || !Number.isSafeInteger(snapshot.version)) { this.retry = true; return; }
      this.retry = false;
      this.failures = 0;
      // Hidden meanwhile: not shown; being shown again asks anew.
      if (!this.isVisible()) { this.again = true; return; }
      // Older than what is shown, or than the list already reports: dropped. The next list
      // tick asks again, for the newest (tick: the list is ahead of what is shown).
      if (this.shown && snapshot.version < this.shown.version) return;
      const listed = this.info?.doc?.version;
      if (Number.isSafeInteger(listed) && snapshot.version < listed) return;
      this.show(snapshot);
    } catch (error) {
      if (this.disposed || this.inflight !== controller) return;
      if (error?.status === 401) { this.stop(); this.authFailed(); return; }
      this.retry = true;
      if (error?.status === 404) { this.gone(); return; }
      // 409 run_changed and other failures: the next list tick asks again.
      if (error?.status !== 409 && ++this.failures === 3) {
        this.notify(`Pane #${this.id}: the document could not be read, retrying (${error?.message ?? error})`);
      }
    } finally {
      if (this.inflight === controller) this.inflight = null;
    }
  }

  show(snapshot) {
    const text = typeof snapshot.text === 'string' ? snapshot.text : '';
    const format = snapshot.format === 'html' ? 'html' : 'markdown';
    const same = this.shown && this.shown.text === text && this.shown.format === format;
    this.shown = { run: snapshot.run, version: snapshot.version, format, state: snapshot.state, stale: !!snapshot.stale,
      readAt: snapshot.readAt ?? null, text };
    if (!same) {
      if (format === 'html') this.showHtml(text);
      else this.showMarkdown(text);
    }
    this.renderStrip();
  }

  showMarkdown(text) {
    if (this.frame) { this.frame.remove(); this.frame = null; }
    const place = this.mdRoot ? pickAnchor(headingsOf(this.mdRoot), this.body.scrollTop) : null;
    const scrollTop = this.body.scrollTop;
    this.mdRoot?.remove();
    this.mdRoot = null;
    if (text) {
      this.mdRoot = renderMarkdown(parseMarkdown(text), { document: this.d, origin: this.origin });
      markLinks(this.mdRoot);
      this.body.append(this.mdRoot);
      this.layout(this.mdRoot);
      this.body.scrollTop = anchorTop(place, headingsOf(this.mdRoot)) ?? scrollTop;
    }
  }

  /** Reading offsetTop lays the page out in a browser; tests set positions here. */
  layout() {}

  showHtml(text) {
    if (this.mdRoot) { this.mdRoot.remove(); this.mdRoot = null; }
    if (!this.frame) {
      const frame = this.d.createElement('iframe');
      // No permission at all, set before the frame is in the page: no script, form, popup,
      // top navigation or same-origin access.
      frame.setAttribute('sandbox', '');
      frame.setAttribute('referrerpolicy', 'no-referrer');
      frame.className = 'doc-frame';
      frame.title = `Document of pane ${this.id} (sandboxed: no scripts, no requests)`;
      frame.srcdoc = FRAME_META + text;
      this.frame = frame;
      this.body.append(frame);
    } else {
      this.frame.srcdoc = FRAME_META + text;
    }
    this.frame.hidden = !text;
  }

  renderStrip() {
    const doc = this.info?.doc ?? {};
    const path = visible(doc.path ?? '');
    // visible() marks character by character, so the marked name still ends the marked path.
    const { dir, file } = splitPath(path, typeof doc.fileName === 'string' ? visible(doc.fileName) : null);
    const parts = this.parts;
    parts.by.textContent = openedBy(this.info);
    parts.by.title = parts.by.textContent;
    parts.dir.textContent = dir;
    parts.file.textContent = file;
    parts.path.title = path;
    const state = stateText(this.shown);
    parts.state.textContent = state.text;
    parts.state.dataset.level = state.level;
    parts.state.title = state.text;
    this.root.dataset.level = state.level;
    // Cleared or nothing read yet: say why in the body too.
    const empty = !this.shown?.text;
    this.empty.hidden = !empty;
    this.empty.textContent = empty ? state.text : '';
    this.body.setAttribute('aria-label', `Document ${file}, ${state.text}`);
  }

  focus() {
    this.body.focus({ preventScroll: true });
  }

  /**
   * What a menu opened on `target` is about (lib/menus.js docMenu): the Markdown page, with the
   * selection and the link or code block there, or the source strip, which also speaks for a body
   * without a page (empty, failed, or an HTML frame). The body is the keyboard's only way to the
   * strip (`byKey`), so then the page has the strip's items too.
   */
  menuAbout(target, { byKey = false } = {}) {
    const source = { path: this.parts.path.title, file: this.parts.file.textContent };
    const root = this.mdRoot;
    if (!root || this.strip.contains(target)) return { markdown: false, source };
    const { range, text = '', crosses = false } = selectionIn(root);
    const from = range?.startContainer;
    const on = byKey && target === this.body && from ? (from.nodeType === 3 ? from.parentNode : from) : target;
    const anchor = target.closest('a');
    const href = anchor && root.contains(anchor) ? anchor.getAttribute('href') : null;
    const pre = on.closest('pre');
    const code = pre && root.contains(pre) && pre.parentNode.classList.contains('md-code') ? pre.textContent : null;
    return { markdown: true, text, crosses, link: href ? { href, anchor, root } : null, code, source: byKey ? source : null };
  }

  /** Follow a link as a click on it does, if it is still on the page shown. Returns whether it was. */
  openLink({ href, anchor, root }) {
    if (this.disposed || root !== this.mdRoot || !root.contains(anchor) || anchor.getAttribute('href') !== href) return false;
    anchor.click();
    return true;
  }

  /** Select the Markdown page and nothing around it. */
  selectAll() {
    if (this.mdRoot) window.getSelection()?.selectAllChildren(this.mdRoot);
  }

  /** Stop asking (the session was refused); what is shown stays. */
  stop() {
    this.stopped = true;
    this.inflight?.abort();
    this.inflight = null;
  }

  dispose() {
    this.disposed = true;
    this.stop();
    this.root.remove();
  }
}
