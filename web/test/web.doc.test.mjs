// Document panes in the window: the Markdown DOM builder, the sandboxed HTML frame, the source
// strip, snapshot refresh and the pane integration. A small fake document stands in for the
// browser DOM; it records what each iframe carried when it was inserted and every read of its
// inside.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import * as A from '../lib/api.js';
import * as D from '../lib/docview.js';
import * as F from '../lib/find.js';
import * as M from '../lib/markdown.js';
import * as R from '../lib/reveal.js';

// Windows checkouts can turn line ends into CRLF; the source checks below match LF.
const read = path => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const REPORT_MD = read('../../test/fixtures/doc/report.md');
const REPORT_HTML = read('../../test/fixtures/doc/report.html');
const CSP_META = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'">`;

// ---- fake DOM ----

const frameReads = [];

class FakeNode {
  constructor(doc) { this.ownerDocument = doc; this.parentNode = null; this.childNodes = []; }
  get isConnected() {
    for (let node = this; node; node = node.parentNode) if (node === this.ownerDocument.body) return true;
    return false;
  }
  remove() {
    if (!this.parentNode) return;
    const list = this.parentNode.childNodes;
    list.splice(list.indexOf(this), 1);
    this.parentNode = null;
  }
}

class FakeText extends FakeNode {
  constructor(doc, data) { super(doc); this.nodeType = 3; this.data = String(data); }
  get textContent() { return this.data; }
  set textContent(value) { this.data = String(value); }
}

const REFLECTED = { className: 'class', id: 'id', title: 'title', href: 'href', target: 'target', rel: 'rel', srcdoc: 'srcdoc', src: 'src', name: 'name', role: 'role' };

class FakeElement extends FakeNode {
  constructor(doc, tag) {
    super(doc);
    this.nodeType = 1;
    this.tagName = tag.toUpperCase();
    this.attrs = new Map();
    this.dataset = {};
    this.style = {};
    this.listeners = [];
    this.scrollTop = 0;
    this.offsetTop = 0;
    this.offsetWidth = 0;
    this.clientHeight = 0;
    this.clientWidth = 0;
    this.scrollHeight = 0;
  }
  get children() { return this.childNodes.filter(node => node.nodeType === 1); }
  get textContent() { return this.childNodes.map(node => node.textContent).join(''); }
  set textContent(value) {
    for (const node of [...this.childNodes]) node.remove();
    if (value !== '' && value != null) this.append(String(value));
  }
  get hidden() { return this.attrs.has('hidden'); }
  set hidden(on) { this.toggleAttribute('hidden', !!on); }
  get tabIndex() { return this.attrs.has('tabindex') ? Number(this.attrs.get('tabindex')) : -1; }
  set tabIndex(value) { this.attrs.set('tabindex', String(value)); }
  get classList() {
    const names = () => (this.attrs.get('class') ?? '').split(/\s+/).filter(Boolean);
    const write = list => this.attrs.set('class', list.join(' '));
    return {
      contains: name => names().includes(name),
      add: (...more) => write([...new Set([...names(), ...more])]),
      remove: (...less) => write(names().filter(name => !less.includes(name))),
      toggle: (name, force) => {
        const on = force ?? !names().includes(name);
        write(on ? [...new Set([...names(), name])] : names().filter(each => each !== name));
        return on;
      },
    };
  }
  setAttribute(name, value) { this.attrs.set(name.toLowerCase(), String(value)); }
  getAttribute(name) { return this.attrs.has(name.toLowerCase()) ? this.attrs.get(name.toLowerCase()) : null; }
  hasAttribute(name) { return this.attrs.has(name.toLowerCase()); }
  removeAttribute(name) { this.attrs.delete(name.toLowerCase()); }
  toggleAttribute(name, force) {
    const on = force ?? !this.attrs.has(name);
    if (on) this.attrs.set(name, this.attrs.get(name) ?? ''); else this.attrs.delete(name);
    return on;
  }
  append(...nodes) {
    for (let node of nodes) {
      if (typeof node === 'string') node = new FakeText(this.ownerDocument, node);
      if (node.tagName === '#FRAGMENT') { this.append(...node.childNodes); continue; }
      node.remove();
      if (node.tagName === 'IFRAME' && !node.atInsert) {
        node.atInsert = { hasSandbox: node.hasAttribute('sandbox'), sandbox: node.getAttribute('sandbox'), srcdoc: node.getAttribute('srcdoc') };
      }
      node.parentNode = this;
      this.childNodes.push(node);
    }
  }
  prepend(...nodes) {
    const rest = [...this.childNodes];
    for (const node of rest) node.remove();
    this.append(...nodes, ...rest);
  }
  replaceChildren(...nodes) {
    for (const node of [...this.childNodes]) node.remove();
    this.append(...nodes);
  }
  addEventListener(type, listener) { this.listeners.push({ type, listener }); }
  removeEventListener(type, listener) { this.listeners = this.listeners.filter(each => each.type !== type || each.listener !== listener); }
  dispatch(type, extra = {}) {
    const event = { type, target: this, defaultPrevented: false, stopped: false, ...extra,
      preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.stopped = true; } };
    for (let node = this; node && !event.stopped; node = node.parentNode) {
      for (const { type: each, listener } of node.listeners ?? []) if (each === type) listener(event);
    }
    return event;
  }
  closest(selector) {
    const tags = selector.split(',').map(tag => tag.trim().toUpperCase());
    for (let node = this; node; node = node.parentNode) if (tags.includes(node.tagName)) return node;
    return null;
  }
  focus() { this.ownerDocument.activeElement = this; }
  blur() { if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body; }
  select() {}
  getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
  get contentDocument() { frameReads.push('contentDocument'); return null; }
  get contentWindow() { frameReads.push('contentWindow'); return null; }
}
for (const [prop, attr] of Object.entries(REFLECTED)) {
  Object.defineProperty(FakeElement.prototype, prop, {
    get() { return this.getAttribute(attr) ?? ''; },
    set(value) { this.setAttribute(attr, value); },
  });
}

function fakeDocument() {
  const doc = {
    hidden: false,
    listeners: [],
    createElement: tag => new FakeElement(doc, tag),
    createTextNode: data => new FakeText(doc, data),
    createDocumentFragment: () => new FakeElement(doc, '#fragment'),
    addEventListener(type, listener) { doc.listeners.push({ type, listener }); },
    removeEventListener() {},
  };
  doc.body = new FakeElement(doc, 'body');
  doc.activeElement = doc.body;
  return doc;
}

const elements = root => [root, ...root.children.flatMap(elements)];
const tags = root => elements(root).map(node => node.tagName);
const settle = () => new Promise(resolve => setImmediate(resolve));
const later = () => new Promise(resolve => setTimeout(resolve, 5));
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const pad = n => String(n).padStart(2, '0');
const clock = ms => { const at = new Date(ms); return `${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`; };

// ---- Markdown DOM ----

const ALLOWED_TAGS = new Set(['DIV', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'P', 'EM', 'STRONG', 'PRE', 'CODE', 'UL', 'OL', 'LI',
  'BLOCKQUOTE', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD', 'BR', 'HR', 'SPAN', 'A']);
const ALLOWED_CLASSES = /^(md|md-[a-z-]+)$/;

function assertFixedMarkup(root) {
  for (const node of elements(root)) {
    assert.ok(ALLOWED_TAGS.has(node.tagName), `tag ${node.tagName}`);
    assert.deepEqual(Object.keys(node.style), [], 'no inline style');
    assert.deepEqual(Object.keys(node.dataset), [], 'no data attributes');
    for (const [name, value] of node.attrs) {
      if (name === 'class') { for (const each of value.split(' ')) assert.match(each, ALLOWED_CLASSES); continue; }
      assert.equal(node.tagName, 'A', `attribute ${name} on ${node.tagName}`);
      assert.ok(['href', 'target', 'rel'].includes(name), `attribute ${name}`);
      if (name === 'target') assert.equal(value, '_blank');
      if (name === 'rel') assert.equal(value, 'noopener noreferrer');
    }
  }
}

test('the report renders with fixed tags only: table alignment classes, code spaces, raw HTML as text', () => {
  const doc = fakeDocument();
  const root = M.renderMarkdown(M.parseMarkdown(REPORT_MD), { document: doc, origin: 'http://127.0.0.1:5000' });
  assertFixedMarkup(root);
  assert.deepEqual(tags(root).filter(tag => ['H1', 'TABLE', 'THEAD', 'TBODY', 'PRE', 'BLOCKQUOTE'].includes(tag)), ['H1', 'TABLE', 'THEAD', 'TBODY', 'PRE', 'BLOCKQUOTE']);
  const table = elements(root).find(node => node.tagName === 'TABLE');
  const rows = elements(table).filter(node => node.tagName === 'TR');
  assert.deepEqual(rows.map(row => row.children.map(cell => cell.textContent)), [
    ['단계', '결과', '시간'], ['compile', '통과', '41 s'], ['unit test', '실패 (2)', '12 s'], ['flash', '건너뜀 | 보드 없음', '-'],
  ]);
  assert.deepEqual(rows[0].children.map(cell => [cell.tagName, cell.getAttribute('class')]), [['TH', null], ['TH', 'md-al-center'], ['TH', 'md-al-right']]);
  assert.deepEqual(rows[3].children.map(cell => cell.getAttribute('class')), [null, 'md-al-center', 'md-al-right']);
  const pre = elements(root).find(node => node.tagName === 'PRE');
  assert.equal(pre.textContent, 'FAIL test_uart_rx: expected <0x55> got <0x00>\n    at uart.c:212');
  assert.ok(elements(root).some(node => node.getAttribute('class') === 'md-lang' && node.textContent === 'text'), 'the language is a text mark');
  const quote = elements(root).find(node => node.tagName === 'BLOCKQUOTE');
  assert.match(quote.textContent, /원시 HTML <b>은<\/b> 텍스트로/);
  assert.ok(!tags(root).includes('B'));
});

test('hostile Markdown still builds only fixed tags and copies no attribute but a checked href', () => {
  const doc = fakeDocument();
  const source = [
    '<img src=x onerror="alert(1)"> <script>alert(2)</script> <a href="https://evil.example" style="x">a</a>',
    '',
    '[js](javascript:alert(1)) [rel](../x.md) [ok](https://ci.example/run/1 "t") ![alt "q"](http://127.0.0.1:9/x.png)',
    '',
    '- [x] done',
    '- [ ] todo',
    '',
    '| a | b |',
    '|:-:|--|',
    '| <i>x</i> | `<u>` |',
    '',
    '```html onload=x',
    '<iframe src=x></iframe>',
    '```',
    '',
    '>'.repeat(40) + ' deep',
  ].join('\n');
  const root = M.renderMarkdown(M.parseMarkdown(source), { document: doc, origin: 'https://loom.lan' });
  assertFixedMarkup(root);
  const anchors = elements(root).filter(node => node.tagName === 'A');
  assert.deepEqual(anchors.map(node => node.href), ['https://ci.example/run/1']);
  assert.match(root.textContent, /<img src=x onerror="alert\(1\)">/);
  assert.match(root.textContent, /\[이미지: alt "q"\]/);
  assert.match(root.textContent, /☑ done/);
  assert.match(root.textContent, /☐ todo/);
  assert.ok(elements(root).some(node => node.getAttribute('class') === 'md-lang' && node.textContent === 'html'));
  assert.ok(elements(root).some(node => node.getAttribute('class') === 'md-limit'), 'depth notice');
});

test('links: http(s) opens a new tab with the address beside it; everything else is text with its address', () => {
  const doc = fakeDocument();
  const origin = 'https://loom.lan:8443';
  const render = source => M.renderMarkdown(M.parseMarkdown(source), { document: doc, origin });
  const ok = render('[CI run](https://ci.example/run/1)');
  const [anchor] = elements(ok).filter(node => node.tagName === 'A');
  assert.deepEqual([anchor.getAttribute('href'), anchor.getAttribute('target'), anchor.getAttribute('rel'), anchor.textContent],
    ['https://ci.example/run/1', '_blank', 'noopener noreferrer', 'CI run']);
  const address = elements(ok).find(node => node.getAttribute('class') === 'md-url');
  assert.equal(address.textContent, 'https://ci.example/run/1');
  // The same text and address: shown once.
  const bare = render('see https://ci.example/run/1');
  assert.equal(elements(bare).filter(node => node.getAttribute('class') === 'md-url').length, 0);
  assert.equal(bare.textContent, 'see https://ci.example/run/1');
  for (const href of ['javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'run/1', '/api/panes',
    'http://127.0.0.1:4317/api/panes', 'http://localhost/x', 'http://[::1]/', 'https://loom.lan:8443/x']) {
    const root = render(`[label](${href})`);
    assert.ok(!tags(root).includes('A'), href);
    assert.match(root.textContent, /label/);
    assert.ok(root.textContent.includes(href), `${href} is shown as text`);
  }
  const bidi = render('[report](javascript:x\u202Egnp.exe) [b](https://ci.example/a\u202Eb)');
  assert.match(bidi.textContent, /javascript:x⟨U\+202E⟩gnp\.exe/);
  assert.match(bidi.textContent, /https:\/\/ci\.example\/a%E2%80%AEb/);
  assert.ok(!bidi.textContent.includes('\u202E'), 'no raw bidirectional control in what the links show');
});

// ---- the document view ----

const fullPath = '/private/var/folders/xy/T/loom-doc/reports/report.md';
const docInfo = (extra = {}, doc = {}) => ({
  id: 4, run: 'run-4', kind: 'doc', title: 'report.md', status: 'running', createdBy: 'agent', createdByAgent: 'builder',
  owner: null, generation: 0, purpose: 'test-report', name: 'test-report', nameBy: 'builder', group: 'fw',
  doc: { path: fullPath, fileName: 'report.md', format: 'markdown', version: 1, state: 'ok', size: 10, mtimeMs: 1, readAt: 1, stale: false, ...doc },
  ...extra,
});
const snap = (version, extra = {}) => ({ run: 'run-4', version, format: 'markdown', state: 'ok', stale: false, readAt: Date.UTC(2026, 11, 18, 5, 4, 3), text: `# v${version}\n\nbody ${version}`, ...extra });

function harness({ info = docInfo(), visible = true } = {}) {
  const doc = fakeDocument();
  const calls = [];
  const replies = [];
  const state = { visible, auth: 0, gone: 0, notices: [] };
  const api = {
    doc(id, run, signal) {
      const reply = deferred();
      calls.push({ id, run, signal });
      replies.push(reply);
      return reply.promise;
    },
  };
  const view = new D.DocView(info, {
    api, document: doc, origin: 'https://loom.lan',
    isVisible: () => state.visible,
    authFailed: () => { state.auth++; },
    gone: () => { state.gone++; },
    notify: text => state.notices.push(text),
  });
  doc.body.append(view.root);
  return { doc, view, calls, replies, state };
}

const bodyText = view => view.body.textContent;

test('a visible document asks once, then only when the version or the run changes', async () => {
  const { view, calls, replies } = harness({ info: docInfo({}, { version: 1 }) });
  assert.equal(calls.length, 1, 'first sight');
  assert.deepEqual([calls[0].id, calls[0].run], [4, 'run-4']);
  view.update(docInfo({}, { version: 1 }));
  assert.equal(calls.length, 1, 'one request in flight per pane');
  replies[0].resolve(snap(1));
  await settle();
  assert.match(bodyText(view), /body 1/);
  view.update(docInfo({}, { version: 1 }));
  view.update(docInfo({}, { version: 1 }));
  assert.equal(calls.length, 1, 'the same version asks nothing');
  view.update(docInfo({}, { version: 2 }));
  assert.equal(calls.length, 2, 'a new version asks once');
  view.update(docInfo({}, { version: 3 }));
  assert.equal(calls.length, 2, 'still one in flight');
  replies[1].resolve(snap(3));
  await settle();
  assert.match(bodyText(view), /body 3/);
  view.update(docInfo({}, { version: 3 }));
  assert.equal(calls.length, 2, 'the reply was already the newest');
});

test('a hidden tab or window asks nothing; coming back asks once for the newest', async () => {
  const { view, calls, replies, state } = harness({ visible: false });
  view.update(docInfo({}, { version: 1 }));
  assert.equal(calls.length, 0);
  state.visible = true;
  view.tick();
  assert.equal(calls.length, 1);
  replies[0].resolve(snap(1));
  await settle();
  state.visible = false;
  for (const version of [2, 3, 4]) view.update(docInfo({}, { version }));
  assert.equal(calls.length, 1, 'no body requests while hidden');
  state.visible = true;
  view.tick();
  view.tick();
  assert.equal(calls.length, 2, 'one request on return');
  replies[1].resolve(snap(4));
  await settle();
  assert.match(bodyText(view), /body 4/);
});

test('an older reply, a 409 and a failure never replace what is shown; the next list tick asks again', async () => {
  const { view, calls, replies, state } = harness();
  replies[0].resolve(snap(3));
  await settle();
  // A retry that comes back older than what is shown is dropped.
  view.retry = true;
  view.update(docInfo({}, { version: 3 }));
  assert.equal(calls.length, 2);
  replies[1].resolve(snap(2));
  await settle();
  assert.match(bodyText(view), /body 3/);
  assert.doesNotMatch(bodyText(view), /body 2/);
  // A reply for another run is dropped too.
  view.update(docInfo({}, { version: 4 }));
  replies[2].resolve(snap(4, { run: 'run-9' }));
  await settle();
  assert.match(bodyText(view), /body 3/);
  // 409 run_changed: nothing shown changes, the next tick asks again.
  view.update(docInfo({}, { version: 4 }));
  assert.equal(calls.length, 4);
  replies[3].reject(Object.assign(new A.ApiError(409, 'run changed', 'run_changed')));
  await settle();
  assert.match(bodyText(view), /body 3/);
  view.update(docInfo({}, { version: 4 }));
  assert.equal(calls.length, 5, 'retried on the next tick');
  replies[4].reject(new A.ApiError(500, 'boom'));
  await settle();
  view.update(docInfo({}, { version: 4 }));
  replies[5].reject(new A.ApiError(500, 'boom'));
  await settle();
  view.update(docInfo({}, { version: 4 }));
  replies[6].reject(new A.ApiError(500, 'boom'));
  await settle();
  assert.equal(state.notices.length, 1, 'one notice after three failures');
  view.update(docInfo({}, { version: 4 }));
  replies[7].resolve(snap(4));
  await settle();
  assert.match(bodyText(view), /body 4/);
  assert.equal(state.auth, 0);
});

test('401 goes to the sign-in flow and stops asking; 404 asks the list again', async () => {
  const { view, calls, replies, state } = harness();
  replies[0].reject(new A.ApiError(404, 'gone'));
  await settle();
  assert.equal(state.gone, 1);
  view.update(docInfo({}, { version: 1 }));
  replies[1].reject(new A.ApiError(401, 'no'));
  await settle();
  assert.equal(state.auth, 1);
  view.update(docInfo({}, { version: 2 }));
  view.tick();
  assert.equal(calls.length, 2, 'no request after the session was refused');
});

test('after dispose: the request is aborted, a late reply changes nothing and nothing more is asked', async () => {
  const { view, calls, replies } = harness();
  const before = view.body.textContent;
  view.dispose();
  assert.equal(calls[0].signal.aborted, true);
  replies[0].resolve(snap(1));
  await settle();
  assert.equal(view.body.textContent, before);
  view.update(docInfo({}, { version: 2 }));
  view.tick();
  assert.equal(calls.length, 1);
  assert.equal(view.root.isConnected, false);
});

test('the strip: document, who opened it, the whole path and the state; the body keeps or clears by state', async () => {
  const readAt = Date.UTC(2026, 11, 18, 5, 4, 3);
  const at = clock(readAt);
  const cases = [
    ['ok', false, `Updated ${at}`, 'ok', true],
    ['missing', true, `File missing — showing content read at ${at}`, 'warn', true],
    ['too_large', true, `File over 1 MiB — showing content read at ${at}`, 'warn', true],
    ['unreadable', true, `File unreadable — showing content read at ${at}`, 'warn', true],
    ['not_file', false, /^Not a regular file .* — content cleared$/, 'bad', false],
    ['type', false, /^Not a document .* — content cleared$/, 'bad', false],
    ['denied', false, /^Outside the allowed folder \(LOOM_DOC_ROOT\) — content cleared$/, 'bad', false],
  ];
  for (const [state, stale, expected, level, keeps] of cases) {
    const { view, replies } = harness();
    assert.equal(view.parts.state.textContent, 'Reading', 'before the first reply');
    assert.equal(view.parts.label.textContent, 'Document');
    assert.equal(view.parts.by.textContent, 'Agent builder');
    assert.equal(view.parts.path.title, fullPath);
    assert.equal(view.parts.file.textContent, 'report.md');
    assert.equal(view.parts.dir.textContent, '/private/var/folders/xy/T/loom-doc/reports/');
    replies[0].resolve(snap(1, { readAt }));
    await settle();
    view.update(docInfo({}, { version: 2, state }));
    replies[1].resolve(snap(2, { state, stale, readAt: keeps ? readAt : null, text: keeps ? snap(1).text : '' }));
    await settle();
    if (typeof expected === 'string') assert.equal(view.parts.state.textContent, expected, state);
    else assert.match(view.parts.state.textContent, expected, state);
    assert.equal(view.parts.state.dataset.level, level, state);
    assert.equal(/body 1/.test(bodyText(view)), keeps, `${state} keeps the last content: ${keeps}`);
    if (!keeps) assert.match(view.empty.textContent, expected instanceof RegExp ? expected : /./, 'the reason in the body');
    assert.equal(view.empty.hidden, keeps);
  }
  // loading: before anything was read.
  const { view, replies } = harness({ info: docInfo({}, { version: 0, state: 'loading' }) });
  replies[0].resolve(snap(0, { state: 'loading', readAt: null, text: '' }));
  await settle();
  assert.equal(view.parts.state.textContent, 'Reading');
  assert.equal(view.parts.state.dataset.level, 'busy');
  // A state this window does not know is shown as it is, control characters visible.
  assert.deepEqual(D.stateText({ state: 'lost\u202E', stale: false, readAt: null }), { text: 'State lost⟨U+202E⟩', level: 'bad' });
  assert.deepEqual(D.stateText({ state: 'missing', stale: false, readAt: null }), { text: 'File missing', level: 'bad' });
});

test('a document the user opened says so; control characters in the path are visible', () => {
  const { view } = harness({ info: docInfo({ createdBy: 'human', createdByAgent: null }, { path: '/tmp/a\u202Eb/r\u0007.md', fileName: 'r\u0007.md' }) });
  assert.equal(view.parts.by.textContent, 'Opened by you');
  assert.equal(view.parts.dir.textContent, '/tmp/a⟨U+202E⟩b/');
  assert.equal(view.parts.file.textContent, 'r⟨U+0007⟩.md');
  assert.equal(view.parts.path.title, '/tmp/a⟨U+202E⟩b/r⟨U+0007⟩.md');
  assert.deepEqual(D.splitPath('C:\\reports\\x.md'), { dir: 'C:\\reports\\', file: 'x.md' });
  assert.deepEqual(D.splitPath('x.md'), { dir: '', file: 'x.md' });
});

test('HTML: the frame is sandboxed with an empty value before insertion and gets the CSP meta, then the text as it is', async () => {
  frameReads.length = 0;
  const { view, replies } = harness({ info: docInfo({}, { format: 'html', fileName: 'report.html', path: '/tmp/report.html' }) });
  const text = '\uFEFF' + REPORT_HTML;
  replies[0].resolve(snap(1, { format: 'html', text }));
  await settle();
  const [frame] = elements(view.root).filter(node => node.tagName === 'IFRAME');
  assert.ok(frame, 'a frame');
  assert.deepEqual(frame.atInsert, { hasSandbox: true, sandbox: '', srcdoc: D.FRAME_META + text });
  assert.equal(D.FRAME_META, CSP_META);
  assert.ok(frame.srcdoc.startsWith(CSP_META));
  assert.equal(frame.srcdoc.slice(CSP_META.length), text, 'the text byte for byte');
  assert.equal(frame.getAttribute('sandbox'), '');
  assert.equal(frame.getAttribute('referrerpolicy'), 'no-referrer');
  // A new version: the same frame, still sandboxed, new text.
  view.update(docInfo({}, { format: 'html', version: 2 }));
  replies[1].resolve(snap(2, { format: 'html', text: '<p>v2</p>' }));
  await settle();
  const again = elements(view.root).filter(node => node.tagName === 'IFRAME');
  assert.equal(again.length, 1);
  assert.equal(again[0].getAttribute('sandbox'), '');
  assert.equal(again[0].srcdoc, CSP_META + '<p>v2</p>');
  // Cleared: the frame goes empty and hidden.
  view.update(docInfo({}, { format: 'html', version: 3 }));
  replies[2].resolve(snap(3, { format: 'html', state: 'not_file', text: '', readAt: null }));
  await settle();
  assert.equal(again[0].hidden, true);
  assert.equal(again[0].srcdoc, CSP_META);
  assert.deepEqual(frameReads, [], 'the page never reads inside the frame');
});

test('the page code never reaches into the frame or writes HTML strings', () => {
  for (const file of ['../lib/docview.js', '../lib/markdown.js', '../lib/pane.js', '../app.js']) {
    const source = read(file);
    for (const word of ['contentDocument', 'contentWindow', 'innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'postMessage']) {
      assert.ok(!source.includes(word), `${file} uses ${word}`);
    }
  }
  assert.doesNotMatch(read('../lib/docview.js'), /sandbox['"]?\s*,\s*['"][a-z]/, 'no sandbox token');
});

test('Markdown keeps the reading place by the nearest heading above it', () => {
  const headings = [{ key: 'H1:a', top: 0 }, { key: 'H2:b', top: 400 }, { key: 'H2:c', top: 900 }, { key: 'H2:b', top: 1200 }];
  assert.equal(D.pickAnchor(headings, 0), null, 'at the top');
  assert.deepEqual(D.pickAnchor(headings, 450), { key: 'H2:b', n: 0, delta: 50 });
  assert.deepEqual(D.pickAnchor(headings, 1250), { key: 'H2:b', n: 1, delta: 50 });
  // A section grew above: the place follows its heading.
  const after = [{ key: 'H1:a', top: 0 }, { key: 'H2:new', top: 300 }, { key: 'H2:b', top: 700 }, { key: 'H2:c', top: 1200 }, { key: 'H2:b', top: 1500 }];
  assert.equal(D.anchorTop({ key: 'H2:b', n: 0, delta: 50 }, after), 750);
  assert.equal(D.anchorTop({ key: 'H2:b', n: 1, delta: 50 }, after), 1550);
  assert.equal(D.anchorTop({ key: 'H2:gone', n: 0, delta: 50 }, after), null, 'gone: keep the same scrollTop');
});

test('a Markdown refresh keeps the scroll place in the body', async () => {
  const { view, replies } = harness();
  replies[0].resolve(snap(1, { text: '# a\n\nx\n\n## b\n\ny' }));
  await settle();
  const heads = () => elements(view.body).filter(node => /^H[1-6]$/.test(node.tagName));
  heads()[0].offsetTop = 0;
  heads()[1].offsetTop = 500;
  view.body.scrollTop = 520;
  // Fake layout: every heading of the next render is 200px further down.
  view.layout = root => { for (const node of elements(root)) if (/^H[1-6]$/.test(node.tagName)) node.offsetTop = node.textContent === 'b' ? 700 : 0; };
  view.update(docInfo({}, { version: 2 }));
  replies[1].resolve(snap(2, { text: '# a\n\nnew\n\nlines\n\n## b\n\ny' }));
  await settle();
  assert.equal(view.body.scrollTop, 720);
});

// ---- the pane ----

async function paneHarness(info = docInfo()) {
  const doc = fakeDocument();
  globalThis.document = doc;
  globalThis.window = { confirm: () => { throw new Error('no confirm'); } };
  const calls = { doc: [], rename: [], focus: [] };
  const replies = [];
  const ws = {
    api: {
      output: () => new Promise(() => {}),
      doc: (id, run, signal) => { const reply = deferred(); calls.doc.push({ id, run, signal }); replies.push(reply); return reply.promise; },
    },
    notify() {}, focus: id => calls.focus.push(id), canReopen: () => true, renamePane: (...args) => calls.rename.push(args),
    authFailed() {}, refresh() {}, toggleInput: () => { throw new Error('no input'); }, moveToTab() {}, swapWith() {}, close() {}, reopen() {},
    docVisible: () => true,
  };
  const { PaneView } = await import('../lib/pane.js');
  const view = new PaneView(info, ws);
  doc.body.append(view.node);
  return { doc, view, ws, calls, replies };
}

test('a document pane has no terminal, input queue or resize watch; DOC and read only in its header', async () => {
  const { view, calls, replies } = await paneHarness();
  try {
    assert.equal(view.term, null);
    assert.equal(view.input, null);
    assert.equal(view.resizeObserver, null);
    assert.equal(view.kind.textContent, 'DOC');
    assert.equal(view.ownerBtn.textContent, 'read only');
    assert.equal(view.ownerBtn.disabled, true);
    assert.equal(view.node.dataset.kind, 'doc');
    assert.match(view.node.getAttribute('aria-label'), /read-only document/);
    assert.ok(view.body.childNodes.includes(view.docView.root));
    assert.equal(calls.doc.length, 1);
    replies[0].resolve(snap(1));
    await settle();
    assert.match(view.docView.body.textContent, /body 1/);
    // Ended: no Reopen for a document.
    view.update({ status: 'exited' });
    assert.equal(view.reopenBtn.hidden, true);
    // Header pointer down gives focus back to the page body (also after a click in a frame).
    view.head.dispatch('pointerdown');
    await settle();
    assert.equal(globalThis.document.activeElement, view.docView.body);
    // The browser then focuses the pane element itself (mousedown on a non-focusable part of the
    // header): that focus goes on to the document body too.
    view.node.focus();
    view.node.dispatch('focus');
    assert.equal(globalThis.document.activeElement, view.docView.body);
    // Keys the terminal would send go nowhere: there is no terminal to type in.
    view.scheduleFit();
    view.pushSize?.();
  } finally {
    view.dispose();
  }
});

test('a new run of the document pane replaces its view in the same place and drops the old reply', async () => {
  const { view, calls, replies } = await paneHarness();
  try {
    const old = view.docView;
    const node = view.node;
    view.update(docInfo({ run: 'run-5' }, { version: 1 }));
    assert.notEqual(view.docView, old);
    assert.equal(old.disposed, true);
    assert.equal(calls.doc[0].signal.aborted, true);
    assert.equal(view.node, node, 'the same pane element: the same place in its tab');
    assert.ok(view.body.childNodes.includes(view.docView.root));
    assert.ok(!view.body.childNodes.includes(old.root));
    assert.equal(calls.doc.at(-1).run, 'run-5');
    replies[0].resolve(snap(1, { text: '# old run' }));
    await settle();
    assert.doesNotMatch(view.body.textContent, /old run/);
    replies.at(-1).resolve(snap(1, { run: 'run-5', text: '# new run' }));
    await settle();
    assert.match(view.docView.body.textContent, /new run/);
  } finally {
    view.dispose();
  }
  assert.equal(view.docView.disposed, true);
});

test('rename works on a document pane as on any other', async () => {
  const { view, calls } = await paneHarness();
  try {
    view.renameBtn.dispatch('click');
    assert.equal(view.renaming, true);
    view.renameInput.value = '  빌드 보고서 ';
    view.renameInput.dispatch('keydown', { key: 'Enter' });
    assert.deepEqual(calls.rename, [[4, '빌드 보고서']]);
  } finally {
    view.dispose();
  }
});

test('documents take no input and close without a question; other panes keep theirs', async () => {
  const { closeQuestion } = await import('../lib/pane.js');
  assert.deepEqual(A.READ_ONLY_KINDS, ['can', 'eth', 'doc']);
  assert.equal(A.takesInput('doc'), false);
  assert.equal(A.takesInput('eth'), false);
  assert.equal(A.takesInput('shell'), true);
  assert.equal(closeQuestion(docInfo()), null);
  assert.equal(closeQuestion({ id: 2, kind: 'shell', status: 'running' }), 'Close pane #2 and end its process?');
  assert.equal(closeQuestion({ id: 3, kind: 'ssh', status: 'starting' }), 'Close pane #3 and end its SSH connection?');
  assert.equal(closeQuestion({ id: 5, kind: 'can', status: 'running' }), 'Close pane #5 and end its capture?');
  assert.equal(closeQuestion({ id: 6, kind: 'uart', status: 'exited' }), null);
  const app = read('../app.js');
  assert.match(app, /toggleInput\(id\) \{\n\s+const view = this\.views\.get\(id\);\n\s+if \(!view \|\| !takesInput\(view\.info\.kind\)/, 'the input shortcut and button');
  assert.match(app, /if \(takeInput && takesInput\(info\.kind\)\) this\.takeWhenRunning/, 'no take after open');
  assert.match(app, /const question = closeQuestion\(view\.info, \{ fromList \}\);/);
  assert.match(closeQuestion(docInfo(), { fromList: true }), /^Close document pane #\d+ .*\? Its file stays\.$/, 'from the pane list it asks once');
  assert.equal(closeQuestion({ id: 2, kind: 'shell', status: 'running' }, { fromList: true }), 'Close pane #2 and end its process?');
  assert.match(read('../lib/pane.js'), /doc: 'DOC'/);
});

test('a show request on a document is told like any pane\'s', () => {
  const { requests } = R.planReveals([docInfo({ reveal: { seq: 3, by: 'builder' } })], { seen: new Map(), baseline: false });
  assert.deepEqual(requests.map(request => [request.id, request.seq, request.by]), [[4, 3, 'builder']]);
});

test('the finder offers doc as a kind', () => {
  const infos = [{ id: 1, run: 'a', kind: 'shell', title: 'shell', createdBy: 'human', status: 'running' }, docInfo()];
  const tabs = [{ key: 'main', label: 'Main', group: null, index: 1, tree: { pane: 1 } }, { key: 't1', label: 'fw', group: 'fw', index: 1, tree: { pane: 4 } }];
  const rows = F.rowsFor(infos, tabs);
  assert.deepEqual(F.filterValues(rows).kind, ['shell', 'doc']);
  assert.deepEqual(F.matchRows(rows, { kind: 'doc' }).map(row => row.id), [4]);
  assert.deepEqual(F.matchRows(rows, { query: 'test-report' }).map(row => row.id), [4]);
});

test('api.doc asks for one run of one pane with the token and the abort signal', async () => {
  const calls = [];
  const api = A.createApi({ token: 'tok', fetchImpl: async (url, init) => { calls.push({ url, init }); return { ok: true, status: 200, json: async () => snap(1) }; } });
  const signal = new AbortController().signal;
  assert.deepEqual(await api.doc(4, 'run 4/x', signal), snap(1));
  assert.equal(calls[0].url, '/api/panes/4/doc?run=run%204%2Fx');
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer tok');
  assert.equal(calls[0].init.signal, signal);
  const refused = A.createApi({ token: 't', fetchImpl: async () => ({ ok: false, status: 409, json: async () => ({ error: 'x', reason: 'run_changed' }) }) });
  await assert.rejects(refused.doc(4, 'r'), error => error.status === 409 && error.reason === 'run_changed');
});

// ---- fix round 1 (DOC-M2 중재 1차) ----

test('fix 2: a late reply older than the list is dropped; the next list tick asks for the newest', async () => {
  const { view, calls, replies } = harness({ info: docInfo({}, { version: 1 }) });
  replies[0].resolve(snap(1));
  await settle();
  view.update(docInfo({}, { version: 2 }));
  assert.equal(calls.length, 2, 'v2 asked');
  view.update(docInfo({}, { version: 3 }));
  assert.equal(calls.length, 2, 'one in flight');
  replies[1].resolve(snap(2));
  await settle();
  assert.match(bodyText(view), /body 1/, 'v2 is older than the list (v3): not shown');
  assert.doesNotMatch(bodyText(view), /body 2/);
  assert.equal(view.shown.version, 1);
  view.update(docInfo({}, { version: 3 }));
  assert.equal(calls.length, 3, 'the next list tick asks again');
  replies[2].resolve(snap(3));
  await settle();
  assert.match(bodyText(view), /body 3/);
  view.update(docInfo({}, { version: 3 }));
  assert.equal(calls.length, 3, 'up to date: nothing more');
  // The first reply too: nothing shown yet, an older reply still waits for the newest.
  const first = harness({ info: docInfo({}, { version: 5 }) });
  first.replies[0].resolve(snap(4));
  await settle();
  assert.equal(first.view.shown, null);
  first.view.update(docInfo({}, { version: 5 }));
  assert.equal(first.calls.length, 2);
  first.replies[1].resolve(snap(5));
  await settle();
  assert.match(bodyText(first.view), /body 5/);
});

test('fix 3: hidden and shown again with the same list version asks once; a request from before hiding is cancelled', async () => {
  const { view, calls, replies, state } = harness({ info: docInfo({}, { version: 1 }) });
  replies[0].resolve(snap(1));
  await settle();
  // Hidden, nothing changed, shown again: one request for the newest.
  state.visible = false;
  view.hide();
  view.update(docInfo({}, { version: 1 }));
  assert.equal(calls.length, 1);
  state.visible = true;
  view.wake();
  view.wake();
  assert.equal(calls.length, 2, 'one request on return, same list version');
  replies[1].resolve(snap(1, { text: '# v1\n\nedited in place' }));
  await settle();
  assert.match(bodyText(view), /edited in place/);
  for (let i = 0; i < 3; i++) view.update(docInfo({}, { version: 1 }));
  assert.equal(calls.length, 2, 'ordinary list ticks with the same version ask nothing');
  // A request in flight when the tab hides: aborted, its late reply changes nothing.
  view.update(docInfo({}, { version: 2 }));
  assert.equal(calls.length, 3);
  state.visible = false;
  view.hide();
  assert.equal(calls[2].signal.aborted, true);
  replies[2].resolve(snap(2));
  await settle();
  assert.doesNotMatch(bodyText(view), /body 2/);
  state.visible = true;
  view.wake();
  assert.equal(calls.length, 4);
  replies[3].resolve(snap(2));
  await settle();
  assert.match(bodyText(view), /body 2/);
  // Hidden without a hide() call (the pane moved to a hidden tab): the next tick cancels.
  view.update(docInfo({}, { version: 3 }));
  assert.equal(calls.length, 5);
  state.visible = false;
  view.update(docInfo({}, { version: 3 }));
  assert.equal(calls[4].signal.aborted, true);
  // A reply that lands while hidden is not shown, and the return asks again.
  state.visible = true;
  view.wake();
  assert.equal(calls.length, 6);
  state.visible = false;
  replies[5].resolve(snap(3));
  await settle();
  assert.doesNotMatch(bodyText(view), /body 3/);
  state.visible = true;
  view.wake();
  assert.equal(calls.length, 7);
});

test('fix 3: the window tells documents when a tab or the window hides, and asks again when shown', async () => {
  const { view, calls, replies } = await paneHarness();
  try {
    replies[0].resolve(snap(1));
    await settle();
    view.sleep();
    view.wake();
    assert.equal(calls.doc.length, 2, 'pane sleep/wake reach the document');
    view.wake();
    assert.equal(calls.doc.length, 2);
  } finally {
    view.dispose();
  }
  const app = read('../app.js');
  assert.match(app, /for \(const view of this\.members\(previous\)\) view\.sleep\(\);/, 'leaving a tab');
  assert.match(app, /visibilitychange', \(\) => \{\n\s+for \(const view of this\.members\(this\.tab\)\) \{\n\s+if \(document\.hidden\) view\.sleep\(\);\n\s+else view\.wake\(\);/, 'the window hidden and shown');
});

test('fix 4: an address as a link label shows its control characters as marks; one anchor per link', () => {
  const doc = fakeDocument();
  const render = source => M.renderMarkdown(M.parseMarkdown(source), { document: doc, origin: 'https://loom.lan' });
  const anchors = root => elements(root).filter(node => node.tagName === 'A');
  const urls = root => elements(root).filter(node => node.getAttribute('class') === 'md-url');
  for (const source of ['<https://ci.example/a\u202Eb>', 'https://ci.example/a\u202Eb', '[https://ci.example/a\u202Eb](https://ci.example/a\u202Eb)']) {
    const root = render(source);
    assert.ok(!root.textContent.includes('\u202E'), `${JSON.stringify(source)}: no raw control`);
    assert.match(root.textContent, /https:\/\/ci\.example\/a⟨U\+202E⟩b/, source);
    assert.equal(anchors(root).length, 1, source);
    assert.equal(anchors(root)[0].getAttribute('href'), 'https://ci.example/a%E2%80%AEb');
  }
  const unsafe = render('<javascript:x\u202Egnp.exe>');
  assert.equal(anchors(unsafe).length, 0);
  assert.equal(unsafe.textContent, 'javascript:x⟨U+202E⟩gnp.exe');
  // An address as the label of a link elsewhere: one anchor, to the link's own address.
  const other = render('[https://a.example/x](https://b.example/y) and [see <https://c.example/>](https://d.example/)');
  assert.deepEqual(anchors(other).map(node => node.getAttribute('href')), ['https://b.example/y', 'https://d.example/']);
  assert.ok(anchors(other).every(anchor => !elements(anchor).slice(1).some(node => node.tagName === 'A')), 'no anchor in an anchor');
  assert.deepEqual(urls(other).map(node => node.textContent), ['https://b.example/y', 'https://d.example/']);
  const same = render('[https://a.example/x](https://a.example/x)');
  assert.equal(anchors(same).length, 1);
  assert.equal(urls(same).length, 0, 'the same text and address: once');
  assert.equal(same.textContent, 'https://a.example/x');
  assertFixedMarkup(other);
  // An address label in code or emphasis keeps its marks (W1), still once and with visible
  // control characters (W3), in one anchor.
  for (const [source, tag] of [['[`https://a.example/x`](https://a.example/x)', 'CODE'], ['[**https://a.example/x**](https://a.example/x)', 'STRONG'],
    ['[*https://a.example/x*](https://a.example/x)', 'EM'], ['[`https://a.example/a\u202Eb`](https://a.example/a\u202Eb)', 'CODE'],
    ['[_https://a.example/a\u202Eb_](https://a.example/a\u202Eb)', 'EM']]) {
    const root = render(source);
    assert.equal(anchors(root).length, 1, source);
    const [anchor] = anchors(root);
    const marked = elements(anchor).find(node => node.tagName === tag);
    assert.ok(marked, `${JSON.stringify(source)} keeps its ${tag}`);
    assert.equal(urls(root).length, 0, `${JSON.stringify(source)}: the address once`);
    assert.ok(!root.textContent.includes('\u202E'), `${JSON.stringify(source)}: no raw control`);
    assert.match(marked.textContent, /^https:\/\/a\.example\/(x|a⟨U\+202E⟩b)$/);
    assertFixedMarkup(root);
  }
});

test('fix 5: at the depth limit the notice and the source show, in valid places', () => {
  const doc = fakeDocument();
  const render = source => M.renderMarkdown(M.parseMarkdown(source), { document: doc });
  const quoted = (levels, text) => '>'.repeat(levels) + ' ' + text;
  const PHRASING = new Set(['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'EM', 'STRONG', 'A', 'SPAN', 'CODE', 'TH', 'TD']);
  const BLOCK = new Set(['DIV', 'P', 'PRE', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'TABLE', 'HR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6']);
  const assertValid = root => {
    for (const node of elements(root)) {
      if (PHRASING.has(node.tagName)) {
        for (const inner of elements(node).slice(1)) assert.ok(!BLOCK.has(inner.tagName), `${inner.tagName} in ${node.tagName}`);
      }
      if (node.tagName === 'A') assert.ok(!elements(node).slice(1).some(inner => inner.tagName === 'A'), 'a in a');
    }
  };
  const limits = root => elements(root).filter(node => node.classList.contains('md-limit'));
  const deep = render(quoted(31, 'a **b** &amp; \\* c'));
  assertValid(deep);
  assertFixedMarkup(deep);
  assert.equal(limits(deep).length, 1);
  assert.match(limits(deep)[0].textContent, /Nested deeper than 32 levels/);
  assert.match(limits(deep)[0].textContent, /a \*\*b\*\* &amp; \\\* c/, 'the source as written');
  const edge = render(quoted(29, 'x *y **z** w* &amp; v'));
  assertValid(edge);
  assertFixedMarkup(edge);
  assert.equal(limits(edge).length, 1);
  assert.equal(limits(edge)[0].tagName, 'SPAN', 'inline: a span in the paragraph');
  assert.match(limits(edge)[0].textContent, /\*\*z\*\*/);
  assert.match(edge.textContent, /x y .*\*\*z\*\*.* w & v/);
  for (const source of [quoted(31, '# t *x*'), ['| a | b |', '|---|---|', '| *c* | d |'].map(line => quoted(30, line)).join('\n'),
    quoted(28, '- [**x**](https://x.example/) <https://y.example/>'), quoted(30, '<https://y.example/> [z](https://z.example/)')]) {
    const root = render(source);
    assertValid(root);
    assertFixedMarkup(root);
  }
});

test('fix 6: the same pane ID as another kind in a new run gets the right body in the same place', async () => {
  class FakeTerminal {
    constructor(options) {
      this.options = { ...options };
      const handle = () => ({ dispose() {} });
      this.parser = { registerOscHandler: handle, registerCsiHandler: handle, registerDcsHandler: handle };
      this.cols = 80; this.rows = 24;
      FakeTerminal.made.push(this);
    }
    loadAddon() {}
    onData() { return { dispose() {} }; }
    onBinary() { return { dispose() {} }; }
    attachCustomKeyEventHandler() {}
    open(host) { this.host = host; }
    focus() {}
    dispose() { this.disposed = true; }
  }
  FakeTerminal.made = [];
  const saved = { Terminal: globalThis.Terminal, ResizeObserver: globalThis.ResizeObserver,
    requestAnimationFrame: globalThis.requestAnimationFrame, cancelAnimationFrame: globalThis.cancelAnimationFrame };
  const observers = [];
  globalThis.Terminal = FakeTerminal;
  globalThis.ResizeObserver = class { constructor() { observers.push(this); } observe() {} disconnect() { this.off = true; } };
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  const { view, ws, calls, replies } = await paneHarness();
  await later(); // the first run's output read is under way
  const outputs = [];
  ws.api.output = (id, cursor, signal) => { outputs.push({ id, cursor, signal }); return new Promise(() => {}); };
  try {
    const node = view.node;
    const oldDoc = view.docView;
    // doc → shell
    view.update({ id: 4, run: 'run-5', kind: 'shell', title: 'zsh', status: 'running', doc: undefined, owner: null, generation: 0 });
    await later();
    // (Identity checks with assert.ok: a failing assert.equal on fake DOM objects prints the
    // whole cyclic graph.)
    assert.ok(view.node === node, 'the same pane element: the same place in its tab');
    assert.equal(oldDoc.disposed, true);
    assert.equal(calls.doc[0].signal.aborted, true);
    assert.ok(view.docView === null, 'no document view');
    assert.equal(FakeTerminal.made.length, 1);
    assert.ok(view.term?.term === FakeTerminal.made[0], 'a terminal');
    assert.ok(FakeTerminal.made[0].host === view.screen, 'in the pane screen');
    assert.equal(view.screen.hidden, false);
    assert.ok(view.input, 'an input queue for the shell');
    assert.ok(view.resizeObserver);
    assert.ok(!view.body.childNodes.includes(oldDoc.root));
    assert.equal(view.kind.textContent, 'sh');
    assert.match(view.ownerBtn.textContent, /⌨/);
    assert.equal(outputs.length, 1, 'the new run reads its output from the start');
    assert.equal(outputs[0].cursor, 0);
    // The old run's late document reply changes nothing.
    replies[0].resolve(snap(1, { text: '# old document' }));
    await settle();
    assert.doesNotMatch(view.body.textContent, /old document/);
    // shell → doc while the shell's release question is open: answered Cancel, gone from the pane.
    const shellTerm = FakeTerminal.made[0];
    const shellInput = view.input;
    let answer = 'pending';
    const asked = view.askRelease().then(value => { answer = value; });
    const box = view.releaseAsk;
    assert.ok(box && view.body.childNodes.includes(box), 'the shell asks how to release');
    view.update(docInfo({ run: 'run-6' }, { version: 1 }));
    // Checked before awaiting the answer: without the fix the question never ends.
    assert.ok(view.releaseAsk === null, 'no release question on the document');
    assert.ok(!view.body.childNodes.includes(box), 'its box is gone');
    await asked;
    assert.equal(answer, null, 'the old run\'s question ends as Cancel');
    const ready = elements(box).find(node => node.tagName === 'BUTTON' && node.textContent === 'Ready · release');
    ready.dispatch('click');
    assert.equal(answer, null, 'a late click changes nothing');
    assert.ok(globalThis.document.activeElement !== ready);
    await later();
    assert.ok(view.node === node, 'the same place');
    assert.equal(shellTerm.disposed, true);
    assert.equal(observers[0].off, true);
    assert.ok(view.term === null, 'no terminal');
    assert.ok(view.input === null, 'no input queue');
    assert.ok(shellInput !== null);
    assert.equal(view.screen.hidden, true);
    assert.equal(view.kind.textContent, 'DOC');
    assert.equal(view.ownerBtn.textContent, 'read only');
    assert.equal(calls.doc.at(-1).run, 'run-6');
    replies.at(-1).resolve(snap(1, { run: 'run-6', text: '# new document' }));
    await settle();
    assert.match(view.docView.body.textContent, /new document/);
    assert.equal(outputs.length, 2);
    assert.equal(outputs[1].cursor, 0);
    // The same kind in a new run keeps the pane body as before (doc → doc: only a new DocView).
    const docBefore = view.docView;
    view.update(docInfo({ run: 'run-7' }, { version: 1 }));
    assert.ok(view.docView !== docBefore, 'a new document view');
    assert.equal(outputs.length, 2, 'doc → doc keeps its output reader');
    // The window releases only for the run it asked about.
    assert.match(read('../app.js'), /const answer = await view\.askRelease\(\);\n.*\n\s+if \(!answer \|\| this\.views\.get\(id\) !== view \|\| view\.info\.run !== captured\.run\) return;/);
  } finally {
    view.dispose();
    Object.assign(globalThis, saved);
  }
});

test('fix 7: the strip takes the file name from the list; a backslash in a POSIX name is part of it', () => {
  const strip = (path, fileName) => {
    const { view } = harness({ info: docInfo({}, { path, fileName }) });
    return [view.parts.dir.textContent, view.parts.file.textContent, view.parts.path.title];
  };
  assert.deepEqual(strip('/srv/reports/a\\b.md', 'a\\b.md'), ['/srv/reports/', 'a\\b.md', '/srv/reports/a\\b.md']);
  assert.deepEqual(strip('/srv/re\\ports/x.md', 'x.md'), ['/srv/re\\ports/', 'x.md', '/srv/re\\ports/x.md']);
  assert.deepEqual(strip('C:\\reports\\x.md', 'x.md'), ['C:\\reports\\', 'x.md', 'C:\\reports\\x.md']);
  assert.deepEqual(strip('/tmp/a\u202Eb/r\\\u0007.md', 'r\\\u0007.md'), ['/tmp/a⟨U+202E⟩b/', 'r\\⟨U+0007⟩.md', '/tmp/a⟨U+202E⟩b/r\\⟨U+0007⟩.md']);
  // Without a file name in the record: a POSIX path splits at / only, a Windows path at both.
  assert.deepEqual(strip('/srv/a\\b.md', undefined).slice(0, 2), ['/srv/', 'a\\b.md']);
  assert.deepEqual(strip('C:\\r/x\\y.md', undefined).slice(0, 2), ['C:\\r/x\\', 'y.md']);
  assert.deepEqual(strip('\\\\server\\share\\y.md', undefined).slice(0, 2), ['\\\\server\\share\\', 'y.md']);
  // A file name that is not the end of the path: the path decides.
  assert.deepEqual(strip('/srv/x.md', 'other.md').slice(0, 2), ['/srv/', 'x.md']);
  assert.deepEqual(strip('/srv/ax.md', 'x.md').slice(0, 2), ['/srv/', 'ax.md'], 'only a whole name after a separator');
  assert.deepEqual(D.splitPath('/srv/a\\b.md'), { dir: '/srv/', file: 'a\\b.md' });
  assert.deepEqual(D.splitPath('C:\\reports\\x.md'), { dir: 'C:\\reports\\', file: 'x.md' });
});
