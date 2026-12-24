// Shared fakes for the window tests: a small document with event dispatch, a terminal, and three
// harnesses: one PaneView (harness), the Workspace methods over it with replies held back
// (appHarness), and a whole Workspace on a fake page (windowHarness). Not a test file itself.

export const settle = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };

// ---- pane records ----

/** A pane view as the server sends it. */
export const pane = (extra = {}) => ({
  id: 3, run: 'run-3', kind: 'shell', title: 'zsh', status: 'running', createdBy: 'human', group: null,
  owner: null, ownerAgent: null, generation: 0, dirty: false, inputRevision: 0,
  shared: false, sharedBy: null, sharedAt: null, shareEpoch: null, controlRevision: 0, guarded: false, reclaimed: false, inputEvents: [],
  ...extra,
});
export const AT = new Date(2026, 11, 19, 14, 2).getTime(); // 14:02 local
export const event = (seq, type, by, extra = {}) => ({ seq, type, by, at: AT, from: null, dirty: false, cleared: false, dropped: 0, controlRevision: seq, ...extra });
export const held = { owner: 'human', generation: 4 };
export const byAgent = { owner: 'agent', ownerAgent: 'checker', generation: 5 };
export const sharing = { shared: true, sharedBy: 'human', sharedAt: AT, shareEpoch: 4 };

// ---- document ----

const camel = name => name.replace(/-(\w)/g, (_, letter) => letter.toUpperCase());

/** One compound selector: tag, #id, .class, [attr], [attr="value"]. */
function matchesOne(node, selector) {
  const parts = selector.match(/^[a-z]+|#[\w-]+|\.[\w-]+|\[[^\]]+\]/gi) ?? [];
  return parts.length > 0 && parts.every(part => {
    if (part[0] === '#') return node.id === part.slice(1);
    if (part[0] === '.') return node.classList.contains(part.slice(1));
    if (part[0] !== '[') return node.tagName === part.toUpperCase();
    const [, name, , value] = /^\[([\w-]+)(="([^"]*)")?\]$/.exec(part) ?? [];
    const data = name?.startsWith('data-') ? node.dataset[camel(name.slice(5))] : undefined;
    const have = data ?? node.getAttribute(name);
    return value === undefined ? have != null : have === value;
  });
}
const matches = (node, selector) => selector.split(',').some(each => {
  const steps = each.trim().split(/\s+/);
  if (!matchesOne(node, steps.pop())) return false;
  let at = node.parentNode;
  while (steps.length) {
    while (at && !(at instanceof FakeElement && matchesOne(at, steps.at(-1)))) at = at.parentNode;
    if (!at) return false;
    steps.pop();
    at = at.parentNode;
  }
  return true;
});

/** Listeners with their phase; `document` and `window` of the fake page are plain targets. */
class FakeTarget {
  constructor() { this.listeners = []; }
  addEventListener(type, listener, options) {
    this.listeners.push({ type, listener, capture: options === true || !!options?.capture });
  }
  removeEventListener(type, listener, options) {
    const capture = options === true || !!options?.capture;
    this.listeners = this.listeners.filter(each => !(each.type === type && each.listener === listener && each.capture === capture));
  }
  count(type) { return this.listeners.filter(each => each.type === type).length; }
}

export class FakeElement extends FakeTarget {
  constructor(doc, tag) {
    super();
    const names = new Set();
    // Not enumerable: a failed assertion prints its values, and through these a node is the whole page.
    const quiet = {
      ownerDocument: doc, childNodes: [], parentNode: null, listeners: [], style: {}, attrs: new Map(), names,
      classList: {
        add: name => names.add(name), remove: name => names.delete(name), contains: name => names.has(name),
        toggle: (name, on = !names.has(name)) => (on ? names.add(name) : names.delete(name)),
      },
    };
    for (const [key, value] of Object.entries(quiet)) Object.defineProperty(this, key, { value, writable: true, configurable: true, enumerable: false });
    Object.assign(this, { tagName: tag.toUpperCase(), dataset: {}, text: '', id: '', hidden: false, rect: null });
  }
  get className() { return [...this.names].join(' '); }
  set className(value) { this.names.clear(); for (const name of String(value).split(/\s+/).filter(Boolean)) this.names.add(name); }
  get textContent() { return this.text + this.childNodes.map(node => (typeof node === 'string' ? node : node.textContent)).join(''); }
  set textContent(value) { this.childNodes = []; this.text = String(value); }
  get children() { return this.childNodes.filter(node => node instanceof FakeElement); }
  get firstChild() { return this.childNodes[0] ?? null; }
  get firstElementChild() { return this.children[0] ?? null; }
  get isConnected() { for (let at = this; at; at = at.parentNode) if (at === this.ownerDocument.body) return true; return false; }
  append(...nodes) { for (const node of nodes) { node.remove?.(); if (typeof node === 'object') node.parentNode = this; this.childNodes.push(node); } }
  insertBefore(node, next) {
    node.remove();
    node.parentNode = this;
    this.childNodes.splice(this.childNodes.indexOf(next), 0, node);
  }
  replaceChildren(...nodes) {
    for (const node of this.children) if (!nodes.includes(node)) node.remove();
    this.childNodes = [];
    this.append(...nodes);
  }
  remove() {
    const focus = this.ownerDocument.body && this.contains(this.ownerDocument.activeElement);
    if (this.parentNode) this.parentNode.childNodes = this.parentNode.childNodes.filter(node => node !== this);
    this.parentNode = null;
    if (focus) this.ownerDocument.activeElement = this.ownerDocument.body;
  }
  contains(node) { for (let at = node; at; at = at.parentNode) if (at === this) return true; return false; }
  setAttribute(name, value) { this.attrs.set(name, String(value)); }
  getAttribute(name) { return this.attrs.get(name) ?? null; }
  hasAttribute(name) { return this.attrs.has(name); }
  removeAttribute(name) { this.attrs.delete(name); }
  toggleAttribute(name, on) { if (on) this.attrs.set(name, ''); else this.attrs.delete(name); }
  closest(selector) { for (let at = this; at instanceof FakeElement; at = at.parentNode) if (matches(at, selector)) return at; return null; }
  querySelectorAll(selector) { return this.children.flatMap(node => [...(matches(node, selector) ? [node] : []), ...node.querySelectorAll(selector)]); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  /** On the fake page an element is laid out unless it, or something around it, is hidden. */
  get shown() { for (let at = this; at instanceof FakeElement; at = at.parentNode) if (at.hidden) return false; return this.isConnected; }
  getBoundingClientRect() {
    const { left = 0, top = 0, width = 0, height = 0 } = this.rect ?? {};
    return { left, top, width, height, right: left + width, bottom: top + height };
  }
  getClientRects() { return this.shown ? [this.getBoundingClientRect()] : []; }
  get offsetWidth() { return this.rect?.width ?? 0; }
  get offsetHeight() { return this.rect?.height ?? 0; }
  scrollIntoView() {}
  setPointerCapture() {}
  select() {}
  /** Call this element's own listeners only, as a plain object event. */
  dispatch(type, extra = {}) { for (const each of this.listeners) if (each.type === type) each.listener({ type, target: this, preventDefault() {}, stopPropagation() {}, ...extra }); }
  /** A trusted event through window, document and the elements, capture first; returns it. */
  fire(type, init = {}) {
    const doc = this.ownerDocument;
    const path = [];
    for (let at = this; at; at = at.parentNode) path.push(at);
    if (path.at(-1) === doc.body) path.push(doc);
    path.push(doc.defaultView);
    const fired = {
      type, target: this, isTrusted: true, defaultPrevented: false, stopped: false, bubbles: true, detail: 0, button: 0,
      shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, isComposing: false, keyCode: 0, relatedTarget: null,
      preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.stopped = true; }, ...init,
    };
    const before = globalThis.event;
    globalThis.event = fired;
    try {
      const run = (node, capture) => {
        for (const each of [...node.listeners]) {
          if (each.type !== type || each.capture !== capture || !node.listeners.includes(each)) continue;
          if (typeof each.listener === 'function') each.listener.call(node, fired);
        }
      };
      for (const node of [...path].reverse()) { run(node, true); if (fired.stopped) return fired; }
      for (const node of fired.bubbles ? path : [this]) { run(node, false); if (fired.stopped) return fired; }
    } finally { globalThis.event = before; }
    return fired;
  }
  focus() {
    const doc = this.ownerDocument;
    if (!doc.body) { doc.activeElement = this; return; }
    const from = doc.activeElement;
    if (!this.shown || this.disabled || from === this) return;
    doc.activeElement = this;
    if (from instanceof FakeElement && from !== doc.body) {
      from.fire('blur', { bubbles: false, relatedTarget: this });
      from.fire('focusout', { relatedTarget: this });
    }
    if (doc.activeElement !== this) return;
    this.fire('focus', { bubbles: false, relatedTarget: from });
    this.fire('focusin', { relatedTarget: from });
  }
  /** A script's click, as `element.click()`. */
  click() { if (!this.disabled) this.fire('click'); }
  /** A mouse click as the browser sends it: pointerdown, the focus it moves, click. */
  press(init = {}) {
    this.fire('pointerdown', init);
    if (!this.fire('mousedown', init).defaultPrevented) (this.closest('button') ?? this.closest('[tabindex]'))?.focus();
    if (!this.disabled) this.fire('click', { detail: 1, ...init });
  }
  /** A secondary click at a point; returns the contextmenu event. */
  rightClick(x = 40, y = 50, init = {}) {
    const at = { clientX: x, clientY: y, button: 2, ...init };
    this.fire('pointerdown', at);
    return this.fire('contextmenu', at);
  }
}

export class FakeTerminal {
  constructor(options) {
    this.options = { ...options };
    this.cols = 80; this.rows = 24;
    const handle = () => ({ dispose() {} });
    this.parser = { registerOscHandler: handle, registerCsiHandler: handle, registerDcsHandler: handle };
    this.buffer = { active: { type: 'normal', viewportY: 0, baseY: 0 } };
    this.selection = '';
    this.word = ''; // what a right-click outside the selection picks, as xterm does on macOS
    this.lines = [];
    this.calls = [];
  }
  loadAddon() {}
  onData(cb) { this.emit = cb; return { dispose() {} }; }
  onBinary() { return { dispose() {} }; }
  attachCustomKeyEventHandler(fn) { this.keyHandler = fn; }
  open(host) {
    this.host = host;
    const doc = host.ownerDocument;
    if (!doc?.body) return;
    this.element = doc.createElement('div');
    this.element.className = 'xterm';
    this.textarea = doc.createElement('textarea');
    this.textarea.className = 'xterm-helper-textarea';
    Object.assign(this.textarea.style, { left: '16px', top: '30px', width: '8px', height: '15px', zIndex: '-5' });
    this.element.append(this.textarea);
    host.append(this.element);
    this.textarea.addEventListener('keydown', fired => {
      if (this.keyHandler?.(fired) === false) return;
      if (fired.key === 'F10' && fired.shiftKey) { fired.preventDefault(); this.emit('\x1b[21;2~'); }
      else if (fired.key.length === 1 && !fired.ctrlKey) this.emit(fired.key);
    });
    this.textarea.addEventListener('blur', () => { this.textarea.value = ''; });
    // @xterm/xterm Clipboard.ts rightClickHandler: the helper moves under the pointer and is selected.
    this.element.addEventListener('contextmenu', fired => {
      Object.assign(this.textarea.style, { left: `${fired.clientX - 10}px`, top: `${fired.clientY - 10}px`, width: '20px', height: '20px', zIndex: '1000' });
      this.textarea.focus();
      if (this.word) this.selection = this.word;
      this.textarea.value = this.selection;
    });
  }
  write(data, done) { this.lines.push(data); done?.(); }
  paste(text) { this.emit(text); }
  getSelection() { return this.selection; }
  clearSelection() { this.selection = ''; }
  selectAll() { this.calls.push('selectAll'); this.selection = this.lines.join(''); }
  scrollToBottom() { this.calls.push('scrollToBottom'); }
  scrollToLine() {}
  clear() { this.calls.push('clear'); this.lines = []; }
  reset() { this.lines = []; }
  focus() { this.textarea?.focus(); }
  dispose() {}
}

// ---- page selection ----

/**
 * The page's selection, as window.getSelection() gives it. `select([element, offset], [element,
 * offset], text)` selects from one place in the text of an element to another, in page order;
 * `text` is what the browser would copy.
 */
export function fakeSelection(doc) {
  const textIn = element => ({ nodeType: 3, parentNode: element, textContent: element.textContent });
  const all = node => [node, ...node.children.flatMap(all)];
  const selection = {
    range: null, text: '',
    get rangeCount() { return this.range ? 1 : 0; },
    get isCollapsed() { return !this.range; },
    getRangeAt() { return this.range; },
    toString() { return this.text; },
    selectAllChildren(node) { this.range = { startContainer: node, startOffset: 0, endContainer: node, endOffset: node.childNodes.length }; this.text = node.textContent; },
    removeAllRanges() { this.range = null; this.text = ''; },
    select([from, startOffset], [to, endOffset], text = 'selected') {
      this.text = text;
      this.range = {
        startContainer: textIn(from), startOffset, endContainer: textIn(to), endOffset,
        intersectsNode(node) {
          if (node.contains(from) || node.contains(to)) return true;
          const nodes = all(doc.body);
          const at = nodes.indexOf(node);
          return at > nodes.indexOf(from) && at < nodes.indexOf(to);
        },
      };
    },
  };
  return selection;
}

// ---- harnesses ----

/** Put `globals` in place; returns what puts the old ones back. */
export function withGlobals(globals) {
  const saved = {};
  for (const [name, value] of Object.entries(globals)) { saved[name] = Object.getOwnPropertyDescriptor(globalThis, name); Object.defineProperty(globalThis, name, { value, configurable: true, writable: true }); }
  return () => {
    for (const [name, descriptor] of Object.entries(saved)) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  };
}

/** The Workspace class of app.js. Importing it boots it: without xterm it only fills the (fake) sign-in panel. */
async function loadWorkspace() {
  const Terminal = globalThis.Terminal;
  delete globalThis.Terminal;
  const { Workspace } = await import('../app.js');
  globalThis.Terminal = Terminal;
  return Workspace;
}

/**
 * A PaneView on fakes. `type` sends one trusted key; `inputs` are the input requests. `makeWs`
 * replaces the recording workspace, given its api and notify (appHarness).
 */
export async function harness(t, info, makeWs = null) {
  const found = new Map();
  const doc = { hidden: false, activeElement: null, createElement: tag => new FakeElement(doc, tag), createTextNode: text => text,
    querySelector: selector => { if (!found.has(selector)) found.set(selector, new FakeElement(doc, 'div')); return found.get(selector); },
    createDocumentFragment: () => new FakeElement(doc, '#fragment'), addEventListener() {}, removeEventListener() {} };
  const restore = withGlobals({ document: doc, window: { confirm: () => true }, Terminal: FakeTerminal, ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: () => 1, cancelAnimationFrame: () => {} });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const inputs = [];
  const notices = [];
  const calls = [];
  let ws = {
    api: {
      output: () => new Promise(() => {}),
      input: (id, data, generation, run) => new Promise((resolve, reject) => inputs.push({ data, generation, run, resolve, reject })),
      resize: async () => {},
    },
    notify: (text, level, action) => notices.push({ text, level, action }),
    takeInput: id => calls.push(['take', id]), toggleInput: id => calls.push(['toggle', id]),
    toggleShare: id => calls.push(['share', id]), toggleLock: id => calls.push(['lock', id]),
    focus() {}, refresh() { calls.push(['refresh']); }, authFailed() {}, canReopen: () => true,
  };
  if (makeWs) ws = await makeWs(ws);
  const { PaneView } = await import('../lib/pane.js');
  const view = new PaneView(info, ws);
  t.after(() => { view.dispose(); restore(); });
  const trusted = (type, data) => {
    globalThis.event = { type, isTrusted: true, target: view.screen };
    try { view.term.term.emit(data); } finally { delete globalThis.event; }
  };
  const host = (type, extra) => view.screen.dispatch(type, { isTrusted: true, ...extra });
  return { view, ws, doc, inputs, notices, calls, host, trusted, type: data => trusted('keydown', data), tick: async (ms = 10) => { t.mock.timers.tick(ms); await settle(); } };
}

/**
 * The real Workspace methods of app.js (list, controls, notices) over one real PaneView. Every
 * request waits: `controls` and `lists` are the pending ones, `relist` answers one listing.
 */
export async function appHarness(t, info) {
  const controls = [];
  const lists = [];
  const list = () => new Promise((resolve, reject) => lists.push({ resolve, reject }));
  const layout = { instance: 'loom-1', revision: 1, tabs: [{ id: 'main', label: 'Main', group: null, index: 1, panes: [info.id] }], lastChange: null };
  const control = name => (id, ...args) => new Promise((resolve, reject) => controls.push({ name, id, args, resolve, reject }));
  const h = await harness(t, info, async ({ api, notify }) => {
    const Workspace = await loadWorkspace();
    const quiet = Object.fromEntries(['renderTabs', 'refreshPeers', 'reactToReveals', 'reactToSizes', 'setOnline', 'refresh', 'goTo', 'focus', 'authFailed'].map(name => [name, () => {}]));
    return Object.assign(Object.create(Workspace.prototype), quiet, {
      api: { ...api, take: control('take'), share: control('share'), guard: control('guard'), release: control('release'),
        list, snapshot: () => list().then(panes => ({ panes, layout })) },
      notify, canReopen: () => true, views: new Map(), closed: new Set(), tabs: [], layout, inputSeen: new Map(), inputNotices: new Map(), listed: true, finder: null,
    });
  });
  h.ws.views.set(info.id, h.view);
  h.ws.inputChanged({ baseline: true });
  const relist = async next => { const done = h.ws.list(); lists.at(-1).resolve([next]); await done; };
  return { ...h, controls, lists, relist };
}

/**
 * A fake page with the elements of index.html that the Workspace looks up: the tab strip, the
 * pane list (its tree inside it), the layout and the panels. Anything else it asks for by
 * selector is made on demand.
 */
export function fakePage() {
  const doc = new FakeTarget();
  const view = new FakeTarget();
  const made = new Map();
  Object.assign(doc, {
    hidden: false, defaultView: view, parentNode: null,
    createElement: tag => new FakeElement(doc, tag), createTextNode: text => text, createDocumentFragment: () => new FakeElement(doc, '#fragment'),
  });
  doc.body = new FakeElement(doc, 'body');
  doc.body.parentNode = doc;
  doc.activeElement = doc.body;
  const make = (tag, id, parent = doc.body, props = {}) => {
    const node = Object.assign(new FakeElement(doc, tag), { id, ...props });
    parent.append(node);
    made.set('#' + id, node);
    return node;
  };
  const bar = make('header', 'topbar');
  make('button', 'side-toggle', bar);
  make('nav', 'tabs', bar);
  make('button', 'new-tab', bar);
  make('input', 'new-tab-name', bar, { hidden: true, value: '' });
  make('span', 'grow', bar, { className: 'grow' });
  make('span', 'conn', bar, { hidden: true });
  make('button', 'split-right', bar);
  make('button', 'split-down', bar);
  bar.className = 'topbar';
  make('select', 'kind', bar, { value: 'shell' });
  for (const id of ['target', 'filter', 'display', 'pane-name']) make('input', id, bar, { value: '' });
  make('button', 'find', bar);
  make('button', 'help', bar);
  make('div', 'help-panel', doc.body, { hidden: true });
  const finder = make('div', 'finder', doc.body, { hidden: true });
  make('input', 'find-query', finder, { value: '' });
  make('ul', 'find-results', finder);
  make('button', 'find-close', finder);
  const aside = make('aside', 'sidebar');
  make('button', 'side-find', aside);
  make('button', 'side-hide', aside);
  make('ul', 'side-tree', aside);
  make('main', 'layout').rect = { left: 220, top: 30, width: 1000, height: 600 };
  make('div', 'notices');
  make('div', 'auth', doc.body, { hidden: true });
  doc.querySelector = selector => {
    if (made.has(selector)) return made.get(selector);
    const node = doc.body.querySelector(selector);
    if (node || !selector.startsWith('#')) return node;
    return make('div', selector.slice(1));
  };
  doc.querySelectorAll = selector => doc.body.querySelectorAll(selector);
  doc.getElementById = id => doc.body.querySelector('#' + id);
  return { doc, view };
}

/** A browser store; `values` are what it holds. */
export const emptyStore = (values = new Map()) => (
  { values, getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, String(value)), removeItem: key => values.delete(key) });

/** A refusal as lib/api.js throws it. */
export const refusal = (status, reason, message = reason) => Object.assign(new Error(message), { status, reason });

/**
 * The server's side of the tabs, as plain as the window needs it (the real one: src/tabs.mjs and
 * its own tests). Panes without a place go to main or to one tab per group; `set` puts them
 * anywhere, as a change by `by`. Every change raises `layout.revision`.
 */
function fakeTabs(h, instance) {
  const layout = { instance, revision: 1, tabs: [{ id: 'main', label: 'Main', group: null, index: 1, panes: [] }], lastChange: null };
  let next = 1;
  const add = (label, group = null) => {
    const tab = { id: 't' + next, label: label ?? 'Tab ' + next, group, index: 1, panes: [] };
    next += 1;
    layout.tabs.push(tab);
    return tab;
  };
  const tabOf = id => layout.tabs.find(tab => tab.panes.includes(id));
  const ofGroup = group => (group == null ? layout.tabs[0] : layout.tabs.find(tab => tab.group === group) ?? add(group, group));
  // Where the user's own go: the group's tab 1, made before its others if it is gone.
  const firstOf = group => {
    const at = layout.tabs.findIndex(tab => tab.group === group);
    if (group == null || at < 0 || layout.tabs[at].index === 1) return ofGroup(group);
    const tab = add(group, group);
    layout.tabs.splice(at, 0, layout.tabs.pop());
    return tab;
  };
  const take = id => {
    const tab = tabOf(id);
    if (!tab) return null;
    tab.panes = tab.panes.filter(each => each !== id);
    if (!tab.panes.length && tab.id !== 'main') layout.tabs = layout.tabs.filter(each => each !== tab);
    return tab.id;
  };
  const commit = (kind, panes, from, to, by = 'human') => {
    layout.revision += 1;
    layout.lastChange = { revision: layout.revision, by, kind, panes, from, to };
  };
  return {
    layout, tabOf,
    copy: () => structuredClone(layout),
    /** Put what the records say in place: panes gone leave, new ones join. */
    sync() {
      const ids = h.records.map(record => record.id);
      for (const id of layout.tabs.flatMap(tab => tab.panes)) if (!ids.includes(id)) commit('close', [id], take(id), null);
      for (const { id, group, createdByAgent } of h.records) {
        if (tabOf(id)) continue;
        const tab = ofGroup(group);
        tab.panes.push(id);
        commit('open', [id], null, tab.id, createdByAgent ?? 'human');
      }
    },
    put(id, tab) { tab.panes.push(id); commit('open', [id], null, tab.id); },
    add, ofGroup, firstOf,
    get: id => layout.tabs.find(tab => tab.id === id),
    move(id, to, by) {
      const tab = to.tab ? this.get(to.tab) : to.draftGroup ? firstOf(to.draftGroup) : add(to.newTab.name);
      if (tab.panes.includes(id)) return;
      const from = take(id);
      tab.panes.push(id);
      commit('move', [id], from, tab.id, by);
    },
    remove(id, by) {
      const at = layout.tabs.findIndex(tab => tab.id === id);
      const [{ panes }] = layout.tabs.splice(at, 1);
      const to = layout.tabs[at - 1];
      to.panes.push(...panes);
      commit('delete', panes, id, to.id, by);
      return { to: to.id, moved: panes };
    },
    /** Rename a tab; the same name changes nothing. */
    rename(id, label, by) {
      const tab = this.get(id);
      if (tab.label === label) return;
      tab.label = label;
      commit('rename', [], null, id, by);
    },
    /** Put a tab before another (an ID) or last (null); where it is already changes nothing. */
    order(id, before, by) {
      const at = layout.tabs.findIndex(tab => tab.id === id);
      if (before === id || before === (layout.tabs[at + 1]?.id ?? null)) return;
      const [tab] = layout.tabs.splice(at, 1);
      layout.tabs.splice(before === null ? layout.tabs.length : layout.tabs.findIndex(each => each.id === before), 0, tab);
      commit('order', [], null, id, by);
    },
  };
}

/**
 * The whole window: a real Workspace, started on `infos`, on a fake page. Control requests wait in
 * `controls`, input in `inputs`; `closes` (and what each expected, `expected`), `opens`, `moves`,
 * `removed` (tabs), `renames` and `tabEdits` (['rename', ID, name] and ['order', ID, before]) record
 * the others. `relist` answers a listing; `confirm` is the
 * answer to questions, all of them kept in `asked`. `clipboard` holds the text and what was
 * written; its reads can be held back. `h.tabs` are the server's tabs (fakeTabs): `setup` changes
 * them before the window starts, and `h.old` set there makes it a server without tabs. `restart` is
 * another run of the server. `session` and `local` are the browser's stores.
 */
export async function windowHarness(t, infos, { wide = true, instance = 'loom-1', setup = null, session = emptyStore(), local = emptyStore() } = {}) {
  const { doc, view: win } = fakePage();
  const h = { doc, win, controls: [], inputs: [], closes: [], expected: [], opens: [], moves: [], removed: [], renames: [], tabEdits: [], asked: [], signals: [], confirm: true, records: infos.map(info => ({ ...info })) };
  h.session = session;
  h.local = local;
  h.tabs = fakeTabs(h, instance);
  h.tabs.sync();
  setup?.(h);
  h.clipboard = { text: 'echo hi', reads: 0, written: [], read: null };
  const media = new FakeTarget();
  media.matches = wide;
  h.selection = fakeSelection(doc);
  Object.assign(win, {
    getSelection: () => h.selection,
    innerWidth: 1200, innerHeight: 700, matchMedia: () => media, localStorage: local, sessionStorage: session,
    confirm: question => { h.asked.push(question); return typeof h.confirm === 'function' ? h.confirm(question) : h.confirm; },
  });
  const observers = class { observe() {} disconnect() {} };
  const restore = withGlobals({
    document: doc, window: win, Terminal: FakeTerminal, ResizeObserver: observers, localStorage: win.localStorage,
    requestAnimationFrame: () => 1, cancelAnimationFrame: () => {},
  });
  h.setClipboard = value => Object.defineProperty(globalThis.navigator, 'clipboard', { value, configurable: true });
  h.setClipboard({
    readText: () => { h.clipboard.reads++; return h.clipboard.read ? h.clipboard.read() : Promise.resolve(h.clipboard.text); },
    writeText: async text => { h.clipboard.written.push(text); },
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const Workspace = await loadWorkspace();
  const control = name => (id, ...args) => new Promise((resolve, reject) => h.controls.push({ name, id, args, resolve, reject }));
  const viewOf = record => ({ ...record, tab: h.tabs.tabOf(record.id)?.id });
  /** What GET /api/panes answers now. */
  h.snapshot = () => (h.old ? { panes: h.records } : { panes: h.records.map(viewOf), layout: h.tabs.copy(), signals: structuredClone(h.signals) });
  /** Another run of the server, with these panes. */
  h.restart = (next, records) => {
    h.records = records.map(record => ({ ...record }));
    h.tabs = fakeTabs(h, next);
    h.tabs.sync();
  };
  const replyOf = id => ({ pane: viewOf(h.records.find(record => record.id === id)), layout: h.tabs.copy() });
  const sameInstance = given => { if (given !== h.tabs.layout.instance) throw refusal(409, 'instance_changed'); };
  h.ws = new Workspace({
    list: async () => h.snapshot().panes,
    snapshot: async () => h.snapshot(),
    move: async (id, { instance: given, run }, to) => {
      h.moves.push([id, to]);
      sameInstance(given);
      if (h.records.find(record => record.id === id)?.run !== run) throw refusal(409, 'run_changed');
      if (to.tab && !h.tabs.get(to.tab)) throw refusal(404, 'tab_gone');
      h.tabs.move(id, to);
      return replyOf(id);
    },
    removeTab: async (id, shown) => {
      h.removed.push([id, shown]);
      sameInstance(shown.instance);
      const { panes } = h.tabs.get(id) ?? (() => { throw refusal(404, 'tab_gone'); })();
      if (String([...panes].sort()) !== String([...shown.panes].sort())) throw refusal(409, 'stale_layout');
      return { removed: id, ...h.tabs.remove(id), layout: h.tabs.copy() };
    },
    renameTab: async (id, { instance: given, name }) => {
      h.tabEdits.push(['rename', id, name]);
      sameInstance(given);
      if (!h.tabs.get(id)) throw refusal(404, 'tab_gone');
      if (id === 'main') throw refusal(409, 'main_tab');
      h.tabs.rename(id, name);
      return { tab: structuredClone(h.tabs.get(id)), layout: h.tabs.copy() };
    },
    orderTab: async (id, { instance: given, before }) => {
      h.tabEdits.push(['order', id, before]);
      sameInstance(given);
      if (!h.tabs.get(id) || (before !== null && !h.tabs.get(before))) throw refusal(404, 'tab_gone');
      if (id === 'main' || before === 'main') throw refusal(409, 'main_tab');
      h.tabs.order(id, before);
      return { tab: structuredClone(h.tabs.get(id)), layout: h.tabs.copy() };
    },
    output: () => new Promise(() => {}), doc: () => new Promise(() => {}), resize: async () => {},
    input: (id, data, generation, run) => new Promise((resolve, reject) => h.inputs.push({ id, data, generation, run, resolve, reject })),
    take: control('take'), share: control('share'), guard: control('guard'), release: control('release'),
    close: async (id, expect) => {
      h.closes.push(id);
      h.expected.push(expect);
      if (expect && h.tabs.tabOf(id) && h.tabs.tabOf(id).id !== expect.tab) throw refusal(409, 'stale_layout', `Pane ${id} moved to another tab`);
      h.records = h.records.filter(record => record.id !== id);
      h.tabs.sync();
    },
    open: async spec => {
      h.opens.push(spec);
      const { placement, group = null } = spec;
      if (placement) sameInstance(placement.instance);
      const tab = placement ? h.tabs.get(placement.tab) : h.tabs.firstOf(group);
      if (!tab) throw refusal(404, 'tab_gone');
      const info = pane({ id: 90 + h.opens.length, run: 'new-' + h.opens.length, kind: spec.kind, group });
      h.records.push(info);
      h.tabs.put(info.id, tab);
      return replyOf(info.id);
    },
    rename: async (id, run, name) => { h.renames.push([id, run, name]); return { ...h.records.find(record => record.id === id), name }; },
  });
  t.after(() => { for (const view of h.ws.views.values()) view.dispose(); clearTimeout(h.ws.listTimer); restore(); });
  h.tick = async (ms = 10) => { t.mock.timers.tick(ms); await settle(); };
  /** Change one record on the server (or all, with a function) and let the window list it. */
  h.relist = async (change = {}) => {
    if (typeof change === 'function') h.records = change(h.records);
    else h.records = h.records.map(record => (record.id === (change.id ?? h.records[0].id) ? { ...record, ...change } : record));
    h.tabs.sync();
    h.ws.refresh();
    await settle();
  };
  h.pane = id => h.ws.views.get(id);
  h.term = id => h.pane(id).term.term;
  h.menus = () => doc.body.querySelectorAll('.menu-layer');
  h.menu = () => h.menus()[0]?.querySelector('.menu') ?? null;
  h.items = (menu = h.menu()) => menu.querySelectorAll('[data-item]');
  h.item = id => h.menus()[0]?.querySelectorAll('[data-item]').find(node => node.dataset.item === id) ?? null;
  h.labels = menu => h.items(menu).map(node => node.querySelector('.menu-label').textContent);
  h.off = id => h.item(id).getAttribute('aria-disabled') === 'true';
  h.notes = () => doc.querySelector('#notices').children.map(node => node.textContent);
  /** Open a pane's full log, laid out `height` px high and scrolled to `top`, and draw it; returns its rows. */
  h.drawLog = (id, { height = 170, top = 0 } = {}) => {
    const { logView } = h.pane(id);
    if (!logView.visible) h.pane(id).toggleLog(true);
    logView.follow = false;
    Object.assign(logView.scroller, { clientHeight: height, scrollTop: top, scrollHeight: 100_000 });
    logView.paint();
    return logView.rows.querySelectorAll('.lv-row');
  };
  /** Give a document pane a snapshot of its file. */
  h.showDoc = (id, text, extra = {}) => {
    const { docView } = h.pane(id);
    docView.show({ run: docView.run, version: (docView.shown?.version ?? 0) + 1, format: 'markdown', state: 'ok', stale: false, readAt: 1, text, ...extra });
    return docView;
  };
  h.key = (key, init = {}) => doc.activeElement.fire('keydown', { key, ...init });
  h.ws.start();
  await settle();
  return h;
}
