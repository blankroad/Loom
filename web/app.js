// Loom workspace: discovers backend panes and keeps them in user-arranged split trees keyed by
// stable pane IDs, one tree per workspace tab, wiring each pane's terminal to the backend.
//
// Tabs: the main tab holds the user's panes and anything without a group label; each backend
// `group` label gets its own tab, overflowing into further tabs when it has more live
// agent-created panes than fit (lib/tabs.js). Every tab keeps its own page in the DOM; inactive
// pages are only hidden, so terminals keep their sessions, output polling and scrollback.
//
// Names: every view of a pane (header, menus, notices, pane list, finder, tab tooltip) shows
// T.displayName: the user's or agent's name, else the purpose, the title, the kind. The pane
// list (Panes button, Ctrl+Shift+B; lib/sidebar.js) groups every tab's panes by kind, group or
// creator beside the layout, or over it in a narrow window, and a row goes to the pane. The
// finder (Find button, the list's Find panes, Ctrl+Shift+F) searches every tab and goes to where
// a pane is in this window now. An agent's show request (`loom show ID`) switches to the pane
// only while the user is not busy (lib/reveal.js); otherwise it leaves a notice that stays and a
// badge on the tab and the pane's row.
//
// Input: the user and one agent can share a pane's input, a named agent can take it from the user,
// and the user can lock a pane against both (pane header: ⌨, Share, Lock). An agent turning
// sharing on or taking input leaves a notice that stays, with a button that undoes it while
// nothing has changed since (lib/share.js).
//
// Context menus: a terminal, a capture, a full log, a document, a pane's header and ended strip, a
// tab and the rows of the pane list and the finder have their own (lib/menus.js has the items,
// lib/menu.js the component). One is open at a time. An item acts on the pane run its menu was
// opened for, and is checked again when it is chosen. Everywhere else, and inside an HTML
// document's frame, the browser's own menu stays.

import { CAPTURE_KINDS, createApi, forgetToken, loadToken, takesInput, validateSpec } from './lib/api.js';
import * as F from './lib/find.js';
import { writeClipboard } from './lib/gesture.js';
import * as L from './lib/layout.js';
import { contextKey, shortcut, SHORTCUT_HELP } from './lib/keys.js';
import { hasMenu, openMenu } from './lib/menu.js';
import * as M from './lib/menus.js';
import { closeQuestion, PaneView } from './lib/pane.js';
import * as R from './lib/reveal.js';
import * as SH from './lib/share.js';
import * as S from './lib/sidebar.js';
import * as T from './lib/tabs.js';
import { loadTerminalFont } from './lib/termview.js';

const LAYOUT_KEY = 'loom.layout.v1';
const TABS_KEY = 'loom.layout.v2';
const LIST_INTERVAL_MS = 1000;
const DIVIDER_PX = 4;
const MIN_PANE_W = 140;
const MIN_PANE_H = 64;
const MAX_NOTICES = 4;
const MAX_SHOW_NOTICES = 4;

const $ = selector => document.querySelector(selector);
// The browser's store, or null where reading it throws (blocked storage): the list then keeps its
// state for this page only (lib/sidebar.js loadState, saveState).
const sideStore = () => { try { return window.localStorage; } catch { return null; } };
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};

/** Just inside an element's corner: where a menu the keyboard asked for opens over a large area. */
const cornerOf = node => {
  const { left, top } = node.getBoundingClientRect();
  return { x: left + 8, y: top + 8 };
};

/**
 * Size a split's two children. Set inline on the children rather than through an inherited
 * custom property, so a nested split never picks up its own ratio for its outer size. Both
 * children are set because pane elements are reused and may move between first and last place.
 */
function applyRatio(box, ratio) {
  const [first, , second] = box.children;
  if (first) first.style.flex = `0 0 calc(${ratio * 100}% - ${ratio * DIVIDER_PX}px)`;
  if (second) second.style.flex = '1 1 0';
}

/** The window. Exported for the tests, which run its methods on fakes. */
export class Workspace {
  constructor(api) {
    this.api = api;
    this.views = new Map();
    this.closed = new Set();
    this.specs = new Map();
    this.tabs = [];
    this.activeKey = T.MAIN;
    this.tabSeq = 0;
    this.dragging = null;
    this.creating = 0;
    this.listed = false;
    this.autoOpened = false;
    this.listTimer = 0;
    this.listing = null;
    this.online = true;
    // Show requests: what this window has seen (id → "run:seq"), its open notices (id → notice),
    // and the user's activity that decides whether a request may switch tabs.
    this.revealSeen = new Map();
    this.showNotices = new Map(); // notice key (pane:run:seq) → its DOM
    this.showList = []; // open show requests, oldest first
    this.showBadges = new Map(); // pane:run → { id, run } asked and not yet answered (lib/reveal.js pollShows)
    // Input events: the last one this window knows per pane ({ run, seq }) and the open notices
    // (key → { notice, item, button, now }), oldest first.
    this.inputSeen = new Map();
    this.inputNotices = new Map();
    this.lastInputAt = 0;
    this.lastSwitchAt = 0;
    this.composing = false;
    this.finder = null;
    // The open context menu (lib/menu.js), what it belongs to ({ id } or { tab }), and how the last
    // key asked for one: 'taken' here or 'passed' to the shell (bindMenus).
    this.menu = null;
    this.menuOwner = null;
    this.menuKey = null;
    this.menuPress = false; // the last press can ask for a menu, so its contextmenu has a pointer
    this.pressComposing = false;
    this.menuRuns = new Set(); // panes a menu's Close, Reopen or clean-up is working on
    // The pane list: the saved choices (open, mode, collapsed groups) and what is only this
    // page's: the peek of a narrow window, the window width, the items on screen and the
    // keyboard's place in the tree. Ready before the first render (lib/sidebar.js).
    this.side = { ...S.loadState(sideStore()), peek: false, wide: true, groups: [], items: [], collapsedSet: new Set(), signature: null, cursor: null };
    this.sideEls = null;
    this.root = $('#layout');
    this.tabBar = $('#tabs');
    this.restoreLayout();
    this.bindToolbar();
    this.bindTabs();
    this.bindKeys();
    this.bindActivity();
    this.bindFinder();
    this.bindSidebar();
    this.bindMenus();
    new ResizeObserver(() => this.clampAll()).observe(this.root);
  }

  // ---- tabs ----

  get tab() { return this.tabByKey(this.activeKey); }
  get focusedId() { return this.tab?.focused ?? null; }
  tabByKey(key) { return this.tabs.find(tab => tab.key === key) ?? null; }
  tabOf(id) { return this.tabs.find(tab => L.contains(tab.tree, id)) ?? null; }

  addTab({ key, group, index = 1, tree = null, focused = null, draft = false }, at = this.tabs.length) {
    const dom = 'loom-tab-' + ++this.tabSeq;
    const page = el('div', { className: 'page', id: dom + '-page', hidden: key !== this.activeKey });
    page.setAttribute('role', 'tabpanel');
    page.setAttribute('aria-labelledby', dom);
    const tab = { key, group, index, tree, focused, draft, dom, page, button: null };
    this.tabs.splice(at, 0, tab);
    this.root.append(page);
    return tab;
  }

  removeTab(tab) {
    const at = this.tabs.indexOf(tab);
    if (tab.key === T.MAIN || at < 0) return;
    this.tabs.splice(at, 1);
    tab.page.remove();
    tab.button?.remove();
    if (this.menuOwner?.tab === tab) this.closeMenu('gone');
    if (this.activeKey === tab.key) {
      this.activeKey = null;
      this.activate(this.tabs[Math.max(0, at - 1)].key, { content: true });
    }
    this.refreshPeers();
    this.renderTabs();
    this.persist();
  }

  /** Show a tab. Hidden tabs keep their terminals, connections and output polling. */
  activate(key, { content = true } = {}) {
    const tab = this.tabByKey(key);
    if (!tab) return;
    // Visiting a tab answers the show requests of its panes.
    for (const [badge, entry] of this.showBadges) if (L.contains(tab.tree, entry.id)) this.showBadges.delete(badge);
    if (key !== this.activeKey) {
      this.closeMenu();
      const previous = this.activeKey ? this.tabByKey(this.activeKey) : null;
      if (previous) {
        previous.viewports = this.saveViewports(previous);
        for (const view of this.members(previous)) view.sleep();
      }
      this.activeKey = key;
      for (const each of this.tabs) each.page.hidden = each !== tab;
      // An empty tab the user named but never used goes away once they leave it.
      if (previous?.draft && !previous.tree) this.removeTab(previous);
      for (const view of this.members(tab)) { view.scheduleFit(); view.wake(); }
      this.restoreViewports(tab);
      this.clampAll();
      this.persist();
    }
    if (content && tab.focused != null) this.views.get(tab.focused)?.focusContent();
    this.renderTabs();
  }

  members(tab) {
    return L.ids(tab?.tree).map(id => this.views.get(id)).filter(Boolean);
  }

  /** A pane the user can see now: in the active tab of a window that is not hidden. Documents ask only then. */
  docVisible(id) {
    return !document.hidden && this.tabOf(id)?.key === this.activeKey;
  }

  saveViewports(tab) {
    return new Map(this.members(tab).map(view => [view.id, view.term?.saveViewport()]));
  }

  restoreViewports(tab) {
    if (!tab.viewports) return;
    for (const [id, state] of tab.viewports) this.views.get(id)?.term?.restoreViewport(state);
    tab.viewports = null;
  }

  /** Put a discovered pane in its tab: existing placement wins, otherwise by group label. */
  assign(info) {
    const box = this.root.getBoundingClientRect();
    const choice = T.chooseTab(this.tabs, info, {
      capacity: T.capacityFor(box.width, box.height),
      infoOf: id => this.views.get(id)?.info,
    });
    const tab = this.tabByKey(choice.key)
      ?? this.addTab({ key: choice.key, group: choice.group, index: choice.index }, T.insertAt(this.tabs, choice.group));
    tab.draft = false;
    tab.tree = this.placeAside(tab, info.id);
    if (tab.focused == null) tab.focused = info.id;
    return tab;
  }

  moveToTab(id, key) {
    const from = this.tabOf(id);
    const to = this.tabByKey(key);
    const view = this.views.get(id);
    if (!from || !to || from === to || !view) return;
    const viewport = view.term?.saveViewport();
    from.tree = L.remove(from.tree, id);
    if (from.focused === id) from.focused = L.ids(from.tree)[0] ?? null;
    to.tree = this.placeAside(to, id);
    to.draft = false;
    this.render(to);
    if (!from.tree && from.key !== T.MAIN) this.removeTab(from);
    else this.render(from);
    this.focus(id, { content: true });
    view.term?.restoreViewport(viewport);
  }

  // ---- persistence ----

  restoreLayout() {
    const read = key => {
      try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch { return null; }
    };
    // v2 holds every tab; v1 (one tree) is the layout saved before tabs and seeds the main tab.
    const { tabs, active } = T.parseTabs(read(TABS_KEY), read(LAYOUT_KEY));
    this.savedTabs = tabs;
    this.savedActive = active;
  }

  persist() {
    if (!this.listed) return;
    try {
      localStorage.setItem(TABS_KEY, JSON.stringify(T.serializeTabs(this.tabs, this.activeKey)));
      const main = this.tabByKey(T.MAIN);
      localStorage.setItem(LAYOUT_KEY, JSON.stringify({ tree: main?.tree ?? null, focused: main?.focused ?? null }));
    } catch { /* full */ }
  }

  // ---- discovery ----

  start() {
    this.refresh();
  }

  refresh() {
    clearTimeout(this.listTimer);
    if (this.listing) { this.listAgain = true; return this.listing; }
    this.listing = this.list().finally(() => {
      this.listing = null;
      if (this.listAgain) { this.listAgain = false; this.refresh(); return; }
      this.listTimer = setTimeout(() => this.refresh(), LIST_INTERVAL_MS);
    });
    return this.listing;
  }

  async list() {
    let panes;
    try {
      panes = await this.api.list();
      this.setOnline(true);
    } catch (error) {
      if (error?.status === 401) return this.authFailed();
      this.setOnline(false, error);
      return;
    }
    const firstList = !this.listed;
    this.listed = true;
    const live = panes.filter(p => Number.isSafeInteger(p?.id) && !this.closed.has(p.id));
    const liveIds = new Set(live.map(p => p.id));
    const touched = new Set();

    for (const id of [...this.views.keys()]) {
      if (!liveIds.has(id)) touched.add(this.drop(id));
    }

    const fresh = [];
    let renamed = false;
    for (const info of live) {
      const view = this.views.get(info.id);
      if (view) {
        const before = T.displayName(view.info);
        view.update(info);
        renamed ||= T.displayName(view.info) !== before;
        continue;
      }
      // A pane this browser is creating is placed by openPane once its POST returns.
      if (this.creating && info.createdBy === 'human') continue;
      fresh.push(info);
    }

    if (firstList) {
      this.restoreTabs(fresh);
      if (!live.length && !this.autoOpened) {
        this.autoOpened = true;
        this.openPane({ kind: 'shell' }, { dir: 'right' });
      }
    } else {
      // New panes go to their tab without moving the active pane or switching tabs.
      for (const info of fresh) {
        const view = new PaneView(info, this);
        this.views.set(info.id, view);
        const tab = this.assign(info);
        touched.add(tab);
        view.wake(); // placed now: a document in the active tab asks at once
        // A new pane that also carries a new show request gets one notice, the show notice.
        if (info.createdBy === 'agent' && !this.newReveal(info)) {
          const where = tab === this.tab ? '' : ` in tab ${T.tabLabel(tab)}`;
          const by = T.creatorName(info);
          this.notify(`${by === 'agent' ? 'Agent' : 'Agent ' + by} opened pane #${info.id} ${T.displayName(info)} (${info.kind})${where}.`, 'info', {
            action: 'Show', run: () => this.goTo(info.id),
          });
        }
      }
    }
    for (const tab of touched) if (tab && this.tabs.includes(tab)) this.render(tab);
    if (renamed && !touched.size) this.refreshPeers();
    this.reactToReveals(live, firstList, new Set(fresh.map(info => info.id)));
    this.inputChanged({ baseline: firstList });
  }

  // ---- input changes by agents ----

  /**
   * After a listing or a control reply: notices for the input events new to this window, the open
   * notices' buttons, and every view that names the input holder. It reads the views, which never
   * go back to an older record, so a late listing tells nothing twice.
   */
  inputChanged({ baseline = false } = {}) {
    const current = this.currentInfos();
    const { notices, seen } = SH.planEvents(current.values(), { seen: this.inputSeen, baseline });
    this.inputSeen = seen;
    this.changeNotices(() => {
      for (const notice of notices) this.showInputNotice(notice);
      for (const entry of this.inputNotices.values()) this.syncInputNotice(entry, current);
    });
    this.renderTabs();
  }

  /**
   * One input event's notice, in whichever tab its pane is: it stays until dismissed or used.
   * Its button sends the run and controlRevision of the event, so the server also refuses it
   * once anything changed. Show goes to the pane, where the header has the current controls.
   */
  showInputNotice(notice) {
    const key = SH.noticeKey(notice);
    const item = el('div', { className: 'notice input' }, el('span', { textContent: SH.noticeText(notice) }));
    const now = el('span', { className: 'notice-now', hidden: true });
    item.append(now);
    let button = null;
    if (notice.action) {
      button = el('button', { type: 'button', textContent: notice.action === 'take' ? 'Take back' : 'Turn off' });
      button.setAttribute('aria-label', notice.action === 'take' ? `Take back input of pane ${notice.id}` : `Turn off shared input of pane ${notice.id}`);
      button.addEventListener('click', () => this.useInputNotice(key));
      item.append(button);
    }
    const show = el('button', { type: 'button', textContent: 'Show' });
    show.setAttribute('aria-label', `Show pane ${notice.id}`);
    show.addEventListener('click', () => {
      if (R.showState(this.currentInfos(), notice) === 'ok') this.goTo(notice.id);
    });
    const dismiss = el('button', { type: 'button', textContent: '×', className: 'dismiss' });
    dismiss.setAttribute('aria-label', 'Dismiss');
    dismiss.addEventListener('click', () => this.removeInputNotice(key));
    item.append(show, dismiss);
    this.inputNotices.set(key, { notice, item, button, show, now, busy: false });
    this.addNotice(item);
  }

  syncInputNotice({ notice, button, show, now, busy }, current) {
    show.disabled = R.showState(current, notice) !== 'ok';
    if (!button) return;
    const state = SH.noticeState(notice, current);
    button.disabled = busy || !state.active;
    now.hidden = state.active;
    if (now.textContent !== (state.now ?? '')) now.textContent = state.now ?? '';
  }

  removeInputNotice(key) {
    this.inputNotices.get(key)?.item.remove();
    this.inputNotices.delete(key);
  }

  /** Take back (always a take, never a toggle, then to the pane) or Turn off, under the event's own revision. */
  async useInputNotice(key) {
    const entry = this.inputNotices.get(key);
    if (!entry || entry.busy || !SH.noticeState(entry.notice, this.currentInfos()).active) return;
    const { notice } = entry;
    const expect = { run: notice.run, controlRevision: notice.controlRevision };
    entry.busy = true;
    this.syncInputNotice(entry, this.currentInfos());
    const done = notice.action === 'take' ? await this.takeInput(notice.id, { expect, go: true }) : await this.setShare(notice.id, false, expect);
    entry.busy = false;
    if (done) this.removeInputNotice(key);
    else this.syncInputNotice(entry, this.currentInfos());
  }

  // ---- show requests ----

  newReveal(info) {
    return Number.isSafeInteger(info.reveal?.seq) && this.revealSeen.get(info.id) !== `${info.run}:${info.reveal.seq}`;
  }

  /** What decides whether a show request may switch tabs now (lib/reveal.js decideReveal). */
  busyState() {
    const active = this.tab;
    // In a shared pane the user types without holding the lease: with the focus there, keys go to it.
    const holds = view => view.info.owner === 'human' || (view.info.shared && view.node.contains(document.activeElement));
    return {
      humanHolds: [...this.views.values()].some(holds),
      typing: R.isTypingTarget(document.activeElement),
      overlay: this.overlayOpen(),
      composing: this.composing,
      draftTab: !!active?.draft && !active.tree,
      now: Date.now(),
      lastInputAt: this.lastInputAt,
      lastSwitchAt: this.lastSwitchAt,
    };
  }

  /** A palette, dialog, menu, panel or name editor the user has open. */
  overlayOpen() {
    if (this.finder || this.menu || this.side.peek) return true;
    if (!$('#help-panel').hidden || !$('#new-tab-name').hidden) return true;
    for (const view of this.views.values()) if (view.renaming || view.releaseAsk) return true;
    return false;
  }

  reactToReveals(live, baseline, freshIds) {
    const { actions, seen } = R.planReveals(live, { seen: this.revealSeen, baseline, ...this.busyState() });
    this.revealSeen = seen;
    const known = actions.filter(request => this.views.has(request.id));
    const opened = id => freshIds.has(id) ? ' (just opened)' : '';
    for (const request of known.filter(entry => entry.action === 'switch')) {
      this.lastSwitchAt = Date.now();
      this.goTo(request.id);
      this.notify(`Agent ${request.by} showed you #${request.id} ${T.displayName(this.views.get(request.id).info)}${opened(request.id)}.`, 'info');
    }
    // Notices and badges for the rest, and for panes that closed or restarted since (lib/reveal.js).
    const result = R.pollShows({ list: this.showList, badges: this.showBadges }, known, this.currentInfos(), MAX_SHOW_NOTICES);
    this.showList = result.list;
    this.showBadges = result.badges;
    for (const request of result.dropped) this.removeNoticeItem(R.noticeKey(request));
    for (const request of result.added) {
      const tab = this.tabOf(request.id);
      this.showNotice(request, `Agent ${request.by} asks you to look at #${request.id} ${T.displayName(this.views.get(request.id).info)}${opened(request.id)}`
        + (tab && tab.key !== this.activeKey ? ` in tab ${T.tabLabel(tab)}.` : '.'));
    }
    for (const request of result.closed) this.markClosed(R.noticeKey(request));
  }

  /** Go to a pane: its tab in this window, focus and a brief highlight. The finder does not stay over it. */
  goTo(id) {
    const view = this.views.get(id);
    if (!view) return false;
    this.closeFinder(false);
    this.focus(id, { content: true });
    view.highlight();
    return true;
  }

  /**
   * The notice of a request pollShows added: it stays until dismissed or used, and its Show
   * acts on that pane run only. A later request on the same pane has its own notice.
   */
  showNotice(request, text) {
    const key = R.noticeKey(request);
    const item = el('div', { className: 'notice show' });
    const button = el('button', { type: 'button', textContent: 'Show' });
    const dismiss = el('button', { type: 'button', textContent: '×', className: 'dismiss' });
    dismiss.setAttribute('aria-label', 'Dismiss');
    item.append(el('span', { textContent: text }), button, dismiss);
    this.showNotices.set(key, { item, button, request });
    button.addEventListener('click', () => {
      if (R.showState(this.currentInfos(), request) !== 'ok') { this.markClosed(key); return; }
      this.showBadges.delete(R.badgeKey(request));
      this.forgetNotice(key);
      this.goTo(request.id);
      this.renderTabs();
    });
    dismiss.addEventListener('click', () => this.forgetNotice(key));
    this.addNotice(item);
  }

  /** Dismissed or used: the notice goes; its badge is the caller's business. */
  forgetNotice(key) {
    this.removeNoticeItem(key);
    this.showList = R.removeNotice(this.showList, key);
  }

  removeNoticeItem(key) {
    this.showNotices.get(key)?.item.remove();
    this.showNotices.delete(key);
  }

  /** A notice whose pane closed or restarted can no longer move anywhere. Badges are pollShows'. */
  markClosed(key) {
    const notice = this.showNotices.get(key);
    if (!notice || notice.button.disabled) return;
    notice.button.disabled = true;
    notice.button.textContent = 'pane closed';
  }

  currentInfos() {
    return new Map([...this.views.values()].map(view => [view.id, view.info]));
  }

  /** First listing: rebuild saved tabs with live panes, then place the rest by group label. */
  restoreTabs(fresh) {
    for (const info of fresh) this.views.set(info.id, new PaneView(info, this));
    const live = new Set(fresh.map(info => info.id));
    this.activeKey = this.savedActive;
    for (const saved of this.savedTabs) {
      let tree = saved.tree;
      for (const id of L.ids(tree)) if (!live.has(id)) tree = L.remove(tree, id);
      if (!tree && saved.key !== T.MAIN) continue;
      this.addTab({ ...saved, tree, focused: L.contains(tree, saved.focused) ? saved.focused : null });
    }
    if (!this.tabByKey(T.MAIN)) this.addTab({ key: T.MAIN, group: null }, 0);
    for (const info of fresh) if (!this.tabOf(info.id)) this.assign(info);
    if (!this.tabByKey(this.activeKey)) this.activeKey = T.MAIN;
    for (const tab of this.tabs) {
      tab.page.hidden = tab.key !== this.activeKey;
      if (tab.focused == null) tab.focused = L.ids(tab.tree)[0] ?? null;
      this.render(tab);
    }
    for (const view of this.members(this.tab)) view.wake();
    const focus = this.tab.focused;
    if (focus != null) this.views.get(focus)?.focusContent();
  }

  /** Place a pane the user didn't ask for: split the roomiest pane other than the active one. */
  placeAside(tab, id) {
    if (!tab.tree) return L.leaf(id);
    const box = this.root.getBoundingClientRect();
    const aspect = box.height > 0 ? box.width / box.height : 1.6;
    const roomy = L.roomiest(tab.tree, aspect, tab.focused);
    return L.split(tab.tree, roomy.id, id, roomy.dir);
  }

  setOnline(on, error) {
    if (this.online === on) return;
    this.online = on;
    const badge = $('#conn');
    badge.hidden = on;
    badge.textContent = on ? '' : 'server unreachable · retrying';
    badge.title = error?.message ?? '';
  }

  authFailed() {
    if (this.unauthorized) return;
    this.unauthorized = true;
    this.closeMenu();
    forgetToken();
    clearTimeout(this.listTimer);
    for (const view of this.views.values()) { view.poller.stop(); view.docView?.stop(); }
    showAuth('The server rejected this browser session. Open the URL printed by the Loom server again.');
  }

  // ---- pane lifecycle ----

  spec() {
    const kind = $('#kind').value;
    const spec = { kind };
    if (kind !== 'shell') spec.target = $('#target').value.trim();
    if (CAPTURE_KINDS.includes(kind) && !spec.target) spec.target = 'sim';
    if (kind === 'eth' && $('#filter').value.trim()) spec.filter = $('#filter').value.trim();
    if (kind === 'eth' && $('#display').value.trim()) spec.display = $('#display').value.trim();
    if (kind === 'uart') spec.baudRate = Number($('#baud').value);
    // The user's name for the new pane (optional); the server keeps it as the display name.
    const name = $('#pane-name').value.trim();
    if (name) spec.name = name;
    return spec;
  }

  /**
   * Open a pane in the active tab (or, for a reopen, in the replaced pane's tab). In a group
   * tab the request carries that tab's group label. `takeInput` is set only when the user
   * expressly asked for a terminal (toolbar, shortcut, reopen): that click is the human's
   * explicit take. Auto-opened panes stay free.
   */
  async openPane(spec, { base, dir = 'right', replace = null, takeInput = false } = {}) {
    const problem = validateSpec(spec);
    if (problem) {
      this.notify(problem, 'warn');
      $('#target').focus();
      return null;
    }
    let tab = (replace != null ? this.tabOf(replace) : null) ?? this.tab;
    if (!tab) {
      this.notify('Still connecting to the Loom server; try again in a moment.', 'warn');
      return null;
    }
    if (base === undefined) base = tab.focused;
    const group = replace != null ? T.normalizeGroup(this.views.get(replace)?.info.group) ?? tab.group : tab.group;
    const size = this.estimateSize(base, replace ? null : dir);
    this.creating++;
    let info;
    try {
      info = await this.api.open({ ...spec, ...(group ? { group } : {}), ...size });
    } catch (error) {
      if (error?.status === 401) return this.authFailed();
      this.notify(`Could not open ${spec.kind}${spec.target ? ' ' + spec.target : ''}: ${error.message}`, 'error');
      return null;
    } finally {
      this.creating--;
    }
    // The name was for this pane: the next one starts unnamed.
    if (spec.name && $('#pane-name').value.trim() === spec.name) $('#pane-name').value = '';
    if (!info || !Number.isSafeInteger(info.id) || this.views.has(info.id)) return info;
    if (!this.tabs.includes(tab)) {
      // The tab went away while the request was out (an unused named tab the user left).
      tab = this.tabByKey(tab.key) ?? this.addTab({ key: tab.key, group: tab.group, index: tab.index }, T.insertAt(this.tabs, tab.group));
    }
    this.adoptServerGroup(tab, info);
    tab.draft = false;
    this.specs.set(info.id, spec);
    this.views.set(info.id, new PaneView(info, this));
    if (replace != null && L.contains(tab.tree, replace)) {
      tab.tree = L.split(tab.tree, replace, info.id, 'right');
      tab.tree = L.swap(tab.tree, replace, info.id);
      await this.close(replace, { confirmRunning: false });
    } else {
      tab.tree = tab.tree && L.contains(tab.tree, base) ? L.split(tab.tree, base, info.id, dir) : this.placeAside(tab, info.id);
    }
    this.render(tab);
    this.focus(info.id, { content: true });
    if (takeInput && takesInput(info.kind)) this.takeWhenRunning(info.id);
    return info;
  }

  /** A tab the user just named takes the server's normalized spelling of its label. */
  adoptServerGroup(tab, info) {
    const served = T.normalizeGroup(info.group);
    if (!tab.draft || !served || served === tab.group) return;
    const key = T.tabKey(served, tab.index);
    if (this.tabByKey(key)) return;
    if (this.activeKey === tab.key) this.activeKey = key;
    tab.group = served;
    tab.key = key;
  }

  /** Take input for a pane the user just opened, once the backend reports it running. */
  async takeWhenRunning(id, attempts = 40) {
    for (let i = 0; i < attempts; i++) {
      const view = this.views.get(id);
      if (!view || !takesInput(view.info.kind) || view.info.status === 'exited' || view.info.status === 'error') return;
      // Shared meanwhile (an agent may be that quick): the user types there without a take.
      if (view.info.owner === 'human' || view.info.shared) return;
      if (view.info.status === 'running' && view.info.owner == null) {
        const { run, controlRevision } = view.info;
        try {
          // Only for the state seen here: a take nobody pressed must not end a share made since.
          const pane = await this.api.take(id, { run, controlRevision });
          if (!this.sameRun(id, view, run)) return;
          if (pane) view.update(pane);
          this.inputChanged();
        } catch (error) {
          if (error?.status === 401) this.authFailed();
        }
        return;
      }
      if (view.info.owner === 'agent') return;
      await new Promise(resolve => setTimeout(resolve, 250));
      await this.refresh();
    }
  }

  estimateSize(base, dir) {
    const view = this.views.get(base);
    // Beside a document (no terminal grid) a new pane is sized from the layout.
    if (view?.term) {
      const { cols, rows } = view.term.size;
      if (dir === 'right') return { cols: Math.max(20, Math.floor((cols - 1) / 2)), rows };
      if (dir === 'down') return { cols, rows: Math.max(5, Math.floor((rows - 2) / 2)) };
      return { cols, rows };
    }
    const box = this.root.getBoundingClientRect();
    return { cols: Math.max(40, Math.floor((box.width - 16) / 7.8)), rows: Math.max(10, Math.floor((box.height - 30) / 15.5)) };
  }

  canReopen(id) {
    const view = this.views.get(id);
    // A document pane follows its file; there is nothing to reopen.
    return !!view && view.info.kind !== 'doc' && (view.info.kind === 'shell' || this.specs.has(id) || typeof view.info.target === 'string');
  }

  async reopen(id) {
    const view = this.views.get(id);
    if (!view || !this.canReopen(id)) return;
    const spec = this.specs.get(id) ?? (view.info.kind === 'shell' ? { kind: 'shell' }
      : { kind: view.info.kind, target: view.info.target, ...(view.info.baudRate ? { baudRate: view.info.baudRate } : {}),
        ...(view.info.filter ? { filter: view.info.filter } : {}), ...(view.info.display ? { display: view.info.display } : {}),
        ...(view.info.decodeAs ? { decodeAs: view.info.decodeAs } : {}) });
    await this.openPane(spec, { replace: id, takeInput: true });
  }

  async close(id, { confirmRunning = true, fromList = false } = {}) {
    const view = this.views.get(id);
    if (!view) return;
    // A document pane closes without a question, except from the pane list: it only stops watching its file.
    const question = closeQuestion(view.info, { fromList });
    if (confirmRunning && question && !window.confirm(question)) return;
    try {
      await this.api.close(id);
    } catch (error) {
      if (error?.status === 401) return this.authFailed();
      if (error?.status !== 404) {
        this.notify(`Could not close #${id}: ${error.message}`, 'error');
        return;
      }
    }
    this.closed.add(id);
    const tab = this.drop(id);
    if (tab) this.render(tab);
  }

  /** Forget a pane. Returns its tab, or null when the tab went away with it. */
  drop(id) {
    const view = this.views.get(id);
    const tab = this.tabOf(id);
    if (tab) {
      const hadFocus = tab.focused === id;
      const next = hadFocus ? L.neighbor(tab.tree, id, 'left') ?? L.neighbor(tab.tree, id, 'up')
        ?? L.neighbor(tab.tree, id, 'right') ?? L.neighbor(tab.tree, id, 'down') : null;
      tab.tree = L.remove(tab.tree, id);
      if (hadFocus) {
        tab.focused = next ?? L.ids(tab.tree)[0] ?? null;
        const target = tab.focused;
        // An open finder keeps the keyboard: a pane can be closed from its results.
        if (target != null && tab.key === this.activeKey) queueMicrotask(() => this.focus(target, { content: !this.finder }));
      }
    }
    this.views.delete(id);
    this.specs.delete(id);
    view?.dispose();
    if (this.menu && this.menuOwner?.id === id) this.closeMenu('gone');
    if (tab && !tab.tree && tab.key !== T.MAIN && !tab.draft) {
      this.removeTab(tab);
      return null;
    }
    return tab;
  }

  /** Whether a pane is still the view and run an action began in. A restarted server reuses pane numbers. */
  sameRun(id, view, run) {
    return this.views.get(id) === view && view.info.run === run;
  }

  /**
   * One control request and what it changes on screen. It acts on the pane run shown when it was
   * asked for: `send` gets that run, and a reply that comes once the pane is another run changes
   * nothing. Returns whether the server accepted it for the run shown; a refusal is said once and
   * never sent again (draining: the server's text says when to retry).
   */
  async control(id, what, send) {
    const view = this.views.get(id);
    if (!view) return false;
    const { run } = view.info;
    const waiting = (this.controlling ??= []);
    waiting.push(id);
    view.renderHeader();
    try {
      const pane = await send(view, run);
      if (!this.sameRun(id, view, run)) return false;
      if (pane) view.update(pane);
      this.inputChanged();
      return true;
    } catch (error) {
      if (error?.status === 401) { this.authFailed(); return false; }
      this.notify(`Pane #${id}: could not ${what} (${SH.controlError(error)})`, 'warn');
      this.refresh();
      return false;
    } finally {
      waiting.splice(waiting.indexOf(id), 1);
      this.views.get(id)?.renderHeader();
    }
  }

  /**
   * An input change of this pane waits for its answer, from the server or from the release
   * question. The ⌨ button shows it (PaneView.renderHeader), so whoever changes it draws the header.
   */
  inputBusy(id) {
    return !!this.leaseBusy?.has(id) || !!this.controlling?.includes(id) || !!this.views.get(id)?.releaseAsk;
  }

  setLeaseBusy(id, on) {
    const busy = (this.leaseBusy ??= new Set());
    if (on) busy.add(id);
    else busy.delete(id);
    this.views.get(id)?.renderHeader();
  }

  /**
   * The user takes input alone, from an agent or from sharing too. Never a toggle: the notices
   * call it, and by then the user may hold input already. Keys typed while shared go out first.
   */
  async takeInput(id, { expect, go = false } = {}) {
    const view = this.views.get(id);
    if (!view || !takesInput(view.info.kind) || this.leaseBusy?.has(id)) return false;
    this.setLeaseBusy(id, true);
    try {
      const took = await this.control(id, 'take input', async (_, run) => {
        if (view.info.shared) await view.input?.flush();
        return this.api.take(id, expect ?? { run });
      });
      if (took && go) this.goTo(id);
      else if (took) view.focusContent();
      return took;
    } finally {
      this.setLeaseBusy(id, false);
    }
  }

  /** Turn sharing on or off. `expect`: a notice's run and controlRevision; the header names the run only. */
  setShare(id, on, expect) {
    return this.control(id, on ? 'share input' : 'turn off shared input', async (view, run) => {
      // Keys typed while shared go out before their epoch ends.
      if (!on) await view.input?.flush();
      return this.api.share(id, on, expect ?? { run });
    });
  }

  toggleShare(id) {
    const view = this.views.get(id);
    if (view) this.setShare(id, !view.info.shared);
  }

  /** The user's lock: while on, no agent forces a take or turns sharing on. */
  toggleLock(id) {
    const view = this.views.get(id);
    if (view) this.setLock(id, !view.info.guarded);
  }

  setLock(id, on) {
    return this.control(id, on ? 'lock it' : 'unlock it', (_, run) => this.api.guard(id, on, { run }));
  }

  /**
   * The input button and Ctrl+Shift+X: take input alone, or release what the user already holds
   * alone (lib/share.js inputAction). Typing never takes input. Off while another change waits.
   */
  async toggleInput(id) {
    const view = this.views.get(id);
    if (!view || !takesInput(view.info.kind) || this.inputBusy(id)) return;
    if (SH.inputAction(view.info) === 'take') await this.takeInput(id);
    else await this.releaseInput(id, view.info);
  }

  /**
   * Release the lease `expect` names, the one the user saw: its pane run and generation (a new run
   * can have the same number). Never a take, whoever holds input by now. It is captured again as
   * the release begins, and a ready release also names the input revision the user confirmed
   * against. Newer input or a lease change makes the server refuse it.
   */
  async releaseInput(id, { run, generation }) {
    const view = this.views.get(id);
    if (!view || this.leaseBusy?.has(id)) return;
    if (view.info.run !== run || view.info.generation !== generation || SH.inputAction(view.info) !== 'release') {
      this.notify(`Pane #${id}: input changed hands before the release started; nothing was released.`, 'warn');
      return;
    }
    this.setLeaseBusy(id, true);
    try {
      // Deliver keys already typed under this lease, then capture the lease as the release begins.
      await view.input.flush();
      const captured = await this.capture(id);
      const same = this.sameRun(id, view, run);
      if (!same || captured?.run !== run || captured.owner !== 'human' || captured.generation !== generation) {
        // A snapshot read for the run the window has since left is not put on the new one.
        if (captured && same) view.update(captured);
        this.notify(`Pane #${id}: input changed hands before the release started; nothing was released.`, 'warn');
        return;
      }
      view.update(captured);
      let ready = false;
      if (captured.dirty) {
        const answer = await view.askRelease();
        // Cancelled, or the pane is another run now (its body was rebuilt): nothing is released.
        if (!answer || this.views.get(id) !== view || view.info.run !== captured.run) return;
        ready = answer === 'ready';
      }
      await this.control(id, 'release input', () => this.api.release(id, captured, { ready }));
    } catch (error) {
      // The snapshot could not be read: nothing was released.
      if (error?.status === 401) return this.authFailed();
      this.notify(`Pane #${id}: could not release input (${error.message})`, 'warn');
      this.refresh();
    } finally {
      this.setLeaseBusy(id, false);
    }
  }

  /** The user's name for a pane (null clears it), bound to the pane run the header shows. */
  async renamePane(id, name) {
    const view = this.views.get(id);
    if (!view) return;
    try {
      const pane = await this.api.rename(id, view.info.run, name);
      if (pane && this.views.get(id) === view) view.update(pane);
      this.refreshPeers();
      this.renderTabs();
    } catch (error) {
      if (error?.status === 401) return this.authFailed();
      const why = error?.reason === 'run_changed' ? 'the pane was restarted; nothing was renamed' : error?.message;
      this.notify(`Could not rename #${id}: ${why}`, 'warn');
      this.refresh();
    }
  }

  /** Fresh snapshot of one pane, so a release is bound to the server's current lease state. */
  async capture(id) {
    const panes = await this.api.list();
    return panes.find(pane => pane.id === id) ?? null;
  }

  // ---- focus and arrangement ----

  /** Focus a pane, switching to its tab if needed. Each tab remembers its own focused pane. */
  focus(id, { content = false, fromDom = false } = {}) {
    const view = this.views.get(id);
    const tab = this.tabOf(id);
    if (!view || !tab) return;
    if (tab.key !== this.activeKey) this.activate(tab.key, { content: false });
    if (tab.focused !== id) {
      this.views.get(tab.focused)?.setFocused(false);
      tab.focused = id;
      view.setFocused(true);
      this.persist();
      this.renderSidebar();
    }
    if (content && !fromDom) view.focusContent();
  }

  swapWith(a, b) {
    const tab = this.tabOf(a);
    if (!tab || !L.contains(tab.tree, b)) return;
    tab.tree = L.swap(tab.tree, a, b);
    this.render(tab);
  }

  moveTo(id, targetId, side) {
    const tab = this.tabOf(id);
    if (!tab) return;
    const next = L.move(tab.tree, id, targetId, side);
    if (next === tab.tree) return;
    tab.tree = next;
    this.render(tab);
  }

  // ---- rendering ----

  render(tab = this.tab) {
    if (!tab) return;
    const active = document.activeElement;
    const members = this.members(tab);
    const viewports = new Map(members.map(view => [view.id, view.term?.saveViewport()]));
    for (const view of members) view.node.style.flex = '';
    const build = (node, path) => {
      if (!node) {
        return el('div', {
          className: 'empty',
          textContent: tab.group == null ? 'No panes. Open one from the toolbar.'
            : `No panes in ${T.tabLabel(tab)}. A pane opened from the toolbar here joins group “${tab.group}”.`,
        });
      }
      if (Object.hasOwn(node, 'pane')) return this.views.get(node.pane)?.node ?? el('div');
      const box = el('div', { className: 'split' });
      box.dataset.dir = node.dir;
      box.dataset.path = path;
      box.append(build(node.a, path + 'a'), this.divider(tab, box, node, path), build(node.b, path + 'b'));
      applyRatio(box, node.ratio);
      return box;
    };
    tab.page.replaceChildren(build(tab.tree, ''));
    for (const [id, state] of viewports) this.views.get(id)?.term?.restoreViewport(state);
    if (active && active !== document.body && active.isConnected && document.activeElement !== active) {
      active.focus({ preventScroll: true });
    }
    for (const view of members) {
      view.setFocused(view.id === tab.focused);
      view.scheduleFit();
    }
    this.refreshPeers();
    if (tab.key === this.activeKey) this.clampAll();
    this.persist();
    this.renderTabs();
  }

  /** The tabs a pane of `tab` can move to. */
  otherTabs(tab) {
    return this.tabs.filter(other => other !== tab).map(other => ({ key: other.key, label: T.tabLabel(other), tab: other }));
  }

  /** Each pane's swap/move menu: peers in its tab, then the other tabs. */
  refreshPeers() {
    for (const tab of this.tabs) {
      const members = this.members(tab);
      const others = this.otherTabs(tab);
      for (const view of members) view.setPeers(members, others);
    }
  }

  divider(tab, box, node, path) {
    const bar = el('div', { className: 'divider', tabIndex: 0 });
    const across = node.dir === 'right';
    bar.setAttribute('role', 'separator');
    bar.setAttribute('aria-orientation', across ? 'vertical' : 'horizontal');
    bar.setAttribute('aria-valuemin', '5');
    bar.setAttribute('aria-valuemax', '95');
    bar.setAttribute('aria-valuenow', String(Math.round(node.ratio * 100)));
    bar.setAttribute('aria-label', across ? 'Resize left and right panes' : 'Resize upper and lower panes');
    bar.title = 'Drag, or focus and use arrow keys (Shift for larger steps). Double-click to even out.';
    const span = () => (across ? box.clientWidth : box.clientHeight) - DIVIDER_PX;
    const apply = ratio => {
      const limited = this.limitRatio(box, across, ratio);
      tab.tree = L.setRatio(tab.tree, path, limited);
      applyRatio(box, limited);
      bar.setAttribute('aria-valuenow', String(Math.round(limited * 100)));
    };
    bar.addEventListener('pointerdown', event => {
      if (event.button !== 0) return;
      event.preventDefault();
      bar.setPointerCapture(event.pointerId);
      bar.dataset.dragging = '';
      this.root.dataset.resizing = across ? 'x' : 'y';
    });
    bar.addEventListener('pointermove', event => {
      if (!bar.hasPointerCapture(event.pointerId)) return;
      const rect = box.getBoundingClientRect();
      const offset = across ? event.clientX - rect.left : event.clientY - rect.top;
      apply((offset - DIVIDER_PX / 2) / Math.max(1, span()));
    });
    bar.addEventListener('lostpointercapture', () => {
      delete bar.dataset.dragging;
      delete this.root.dataset.resizing;
      this.persist();
    });
    bar.addEventListener('dblclick', () => { apply(0.5); this.persist(); });
    bar.addEventListener('keydown', event => {
      const back = across ? 'ArrowLeft' : 'ArrowUp';
      const fwd = across ? 'ArrowRight' : 'ArrowDown';
      const current = L.nodeAt(tab.tree, path)?.ratio ?? 0.5;
      const step = event.shiftKey ? 0.1 : 0.02;
      let next;
      if (event.key === back) next = current - step;
      else if (event.key === fwd) next = current + step;
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = 1;
      else if (event.key === 'Enter') next = 0.5;
      else return;
      event.preventDefault();
      event.stopPropagation();
      apply(next);
      this.persist();
    });
    return bar;
  }

  /** Keep both sides of a split at least a usable size in pixels. */
  limitRatio(box, across, ratio) {
    const size = (across ? box.clientWidth : box.clientHeight) - DIVIDER_PX;
    if (size <= 0) return L.clampRatio(ratio);
    const min = (across ? MIN_PANE_W : MIN_PANE_H) / size;
    if (min >= 0.5) return 0.5;
    return L.clampRatio(Math.min(1 - min, Math.max(min, ratio)));
  }

  /** Apply pixel limits on the visible tab only; hidden tabs keep their stored ratios. */
  clampAll() {
    const tab = this.tab;
    if (!tab) return;
    for (const box of tab.page.querySelectorAll('.split')) {
      const node = L.nodeAt(tab.tree, box.dataset.path);
      if (!node || Object.hasOwn(node, 'pane')) continue;
      applyRatio(box, this.limitRatio(box, node.dir === 'right', node.ratio));
    }
  }

  /** Tab strip: label, pane count, agents holding input and agents watching, per tab. */
  renderTabs() {
    const focusedTab = document.activeElement?.closest?.('#tabs .tab');
    const buttons = this.tabs.map(tab => this.renderTab(tab));
    const current = [...this.tabBar.children];
    if (current.length !== buttons.length || current.some((node, i) => node !== buttons[i])) {
      this.tabBar.replaceChildren(...buttons);
      if (focusedTab?.isConnected && document.activeElement !== focusedTab) focusedTab.focus();
    }
    // Every change that redraws the tabs (listing, tab switch, placement, names, input, badges)
    // also reaches the pane list and the finder; they skip the work when nothing they show changed.
    this.renderSidebar();
    this.renderFinder();
  }

  renderTab(tab) {
    if (!tab.button) {
      const button = el('button', { type: 'button', className: 'tab', id: tab.dom });
      button.setAttribute('role', 'tab');
      button.setAttribute('aria-controls', tab.page.id);
      button.setAttribute('aria-haspopup', 'menu');
      button.setAttribute('aria-expanded', 'false'); // of its menu (showMenu)
      tab.parts = {
        label: el('span', { className: 'tlabel' }),
        count: el('span', { className: 'tcount' }),
        owner: el('span', { className: 'towner' }),
        watch: el('span', { className: 'twatch' }),
        show: el('span', { className: 'tshow' }),
      };
      button.append(tab.parts.label, tab.parts.count, tab.parts.owner, tab.parts.watch, tab.parts.show);
      button.addEventListener('click', () => this.activate(tab.key, { content: true }));
      button.addEventListener('dragover', event => {
        if (this.dragging == null || this.tabOf(this.dragging) === tab) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        button.dataset.drop = '';
      });
      button.addEventListener('dragleave', () => delete button.dataset.drop);
      button.addEventListener('drop', event => {
        delete button.dataset.drop;
        if (this.dragging == null) return;
        event.preventDefault();
        const id = this.dragging;
        this.dragging = null;
        this.moveToTab(id, tab.key);
      });
      tab.button = button;
    }
    const active = tab.key === this.activeKey;
    const label = T.tabLabel(tab);
    const summary = T.summarize(this.members(tab).map(view => view.info));
    const { button, parts } = tab;
    button.setAttribute('aria-selected', String(active));
    button.tabIndex = active ? 0 : -1;
    button.toggleAttribute('data-active', active);
    button.toggleAttribute('data-agent-input', summary.owners.length > 0);
    parts.label.textContent = label;
    parts.count.textContent = String(summary.count);
    parts.owner.textContent = summary.owners.length ? '⌨ ' + summary.owners.join(' ') : '';
    parts.owner.hidden = !summary.owners.length;
    parts.watch.textContent = summary.watchers.length ? '◉ ' + summary.watchers.join(' ') : '';
    parts.watch.hidden = !summary.watchers.length;
    // Panes of this tab with an unanswered show request; a badge follows its pane to another tab.
    const asked = new Set([...this.showBadges.values()].map(entry => entry.id).filter(id => L.contains(tab.tree, id))).size;
    parts.show.textContent = asked ? '● ' + asked : '';
    parts.show.hidden = !asked;
    const members = this.members(tab).map(view => view.info);
    const details = [`${label}: ${summary.count} pane${summary.count === 1 ? '' : 's'}`];
    if (members.length) details.push(T.paneNamesText(members));
    if (tab.group != null) details.push(`group “${tab.group}”`);
    if (summary.owners.length) details.push(`input held by ${summary.owners.join(', ')}`);
    details.push(...SH.tabNotes(members));
    if (summary.watchers.length) details.push(`watched by ${summary.watchers.join(', ')}`);
    if (asked) details.push(`${asked} show request${asked === 1 ? '' : 's'} from agents`);
    button.title = details.join(' · ') + '\nRight-click for tab actions';
    button.setAttribute('aria-label', details.join(', '));
    return button;
  }

  // ---- context menus (lib/menu.js, lib/menus.js) ----

  /**
   * A secondary click, the context menu key, and Shift+F10 outside a terminal (there it is the
   * shell's) open the menu of the place they are for (menuPlace). Everywhere else, with Shift held,
   * and while an input method composes, the browser keeps its own menu.
   */
  bindMenus() {
    // The key itself opens the menu; a contextmenu event the platform sends for it opens no second one.
    window.addEventListener('keydown', event => {
      this.menuKey = null;
      const key = this.composing ? null : contextKey(event);
      if (!key) return;
      const inMenu = !!this.menu?.contains(event.target);
      const place = inMenu ? null : this.menuPlace(event.target);
      if (!inMenu && !place) return;
      if ((place?.terminal && key === 'Shift+F10') || (place && !place.open(null, event.target))) { this.menuKey = 'passed'; return; }
      event.preventDefault();
      event.stopPropagation();
      this.menuKey = 'taken';
    }, true);
    window.addEventListener('keydown', () => { this.menuPress = false; }, true);
    window.addEventListener('pointerdown', event => {
      this.menuKey = null;
      this.menuPress = event.button === 2 || event.ctrlKey;
      // The press may end the composition before the contextmenu event comes.
      this.pressComposing = this.composing;
    }, true);
    document.addEventListener('visibilitychange', () => { if (document.hidden) this.closeMenu(); });
    // Bubbling, so a terminal has selected the word under the pointer by now.
    document.addEventListener('contextmenu', event => {
      const { menuKey, menuPress } = this;
      this.menuKey = null;
      this.menuPress = false;
      if (menuKey === 'passed') return;
      if (menuKey === 'taken') { event.preventDefault(); return; }
      if (event.shiftKey || this.composing || this.pressComposing) return;
      // At the pointer, the corner (0, 0) included; by the element when nothing was pressed (assistive technology).
      const at = menuPress || event.clientX || event.clientY ? { x: event.clientX, y: event.clientY } : null;
      if (this.menuPlace(event.target)?.open(at, event.target)) event.preventDefault();
    });
  }

  /**
   * The menu an element belongs to: { open(at, target), terminal }, or null where the browser's own
   * stays. `open` returns whether a menu opened; if not, the browser's stays there too.
   */
  menuPlace(target) {
    if (this.unauthorized || !target?.closest) return null;
    const tab = this.tabs.find(each => each.button?.contains(target));
    if (tab) return { open: at => this.openTabMenu(tab, at) };
    const item = this.sideItem(target);
    if (item) return { open: at => this.openSideMenu(item, at) };
    if (this.finder && $('#find-results').contains(target)) return { open: (at, from) => this.openFoundMenu(at, from) };
    const view = [...this.views.values()].find(each => each.node.contains(target));
    const area = view?.menuArea(target);
    return area ? { terminal: area === 'term' || area === 'capture', open: (at, from) => this.openPaneMenu(view, area, at, from) } : null;
  }

  /**
   * Open a menu in place of the one open now; returns true. `owner`: the pane ({ id }) or tab
   * ({ tab }) it goes away with; `row`: it is the menu of that pane's row in the list. `opener`
   * finds the control named for this menu, which tells whether it is open: a row is drawn again
   * meanwhile (sideRowNode). A group has none: its aria-expanded is whether it is unfolded.
   * `from`: where in a place with several controls the menu was asked for; that control (a button,
   * a link) tells it too, as it is the one with the focus.
   */
  showMenu(owner, { opener, from, ...options }) {
    this.closeMenu();
    this.menuOwner = owner;
    const control = from?.closest('[aria-haspopup="menu"]');
    const tell = open => { for (const node of [opener?.(), control]) node?.setAttribute('aria-expanded', String(open)); };
    tell(true);
    openMenu({
      ...options, onOpen: menu => { this.menu = menu; },
      onClose: () => {
        this.menu = null;
        this.menuOwner = null;
        tell(false);
      },
    });
    return true;
  }

  closeMenu(reason = 'closed') {
    this.menu?.close(reason);
  }

  openTabMenu(tab, at) {
    this.closePeek();
    const back = () => (this.tabs.includes(tab) ? tab : this.tab)?.button?.focus();
    const { views, closing } = this.finishedIn(tab);
    return this.showMenu({ tab }, {
      label: `Tab ${T.tabLabel(tab)} actions`, at, anchor: tab.button, opener: () => tab.button, restoreFocus: back,
      items: M.tabMenu(views.length, closing),
      onSelect: () => { back(); this.closeFinished(tab); },
    });
  }

  /** The menu of one area of a pane (PaneView.menuArea). `at`: the pointer, or null for the keyboard; `from`: where it was asked for. */
  openPaneMenu(view, area, at, from) {
    const { id, info } = view;
    this.closePeek();
    const active = document.activeElement;
    // Back to the control it came from; a click that left the focus nowhere goes to the pane.
    const back = () => {
      if (this.views.get(id) !== view) this.views.get(this.focusedId)?.focusContent();
      else if (active !== document.body && view.node.contains(active) && active.getClientRects().length) active.focus();
      else view.focusContent();
    };
    const current = id === this.focusedId;
    const state = { busy: this.inputBusy(id), current };
    if (area === 'term' || area === 'capture') {
      // xterm has put its helper textarea under the pointer for the browser's menu.
      view.term.settleHelper();
      const screen = { ...state, selection: view.term.selection(), alternate: view.term.fullScreen };
      return this.openPaneItems(view, {
        label: `Pane ${id} ${area === 'term' ? 'terminal' : 'capture'} actions`, at: at ?? cornerOf(view.screen), opener: () => view.term?.field, back,
        items: area === 'term' ? M.terminalMenu(info, { ...screen, mark: view.inputMark() }) : M.captureMenu(info, screen),
      });
    }
    if (area === 'log') {
      const { logView } = view;
      const { row, ...about } = logView.menuAbout(at ? from : null);
      return this.openPaneItems(view, {
        label: `Pane ${id} log actions`, at: at ?? (row ? null : cornerOf(logView.scroller)), anchor: row, opener: () => logView.scroller, back,
        items: M.logMenu(about),
      });
    }
    if (area === 'doc') {
      const { docView } = view;
      const about = docView.menuAbout(from, { byKey: !at });
      return this.openPaneItems(view, {
        label: `Pane ${id} document actions`, at: at ?? (about.link ? null : cornerOf(docView.body)), anchor: about.link?.anchor, opener: () => docView.body, from, back,
        items: M.docMenu(info, { ...about, current }),
      });
    }
    if (area === 'head') {
      return this.openPaneItems(view, {
        label: `Pane ${id} actions`, at, anchor: from, opener: () => view.titleEl, from, back,
        items: M.headMenu(info, { ...state, logShown: view.logView.visible, moves: this.movesOf(view) }),
      });
    }
    return this.openPaneItems(view, { label: `Pane ${id} ended actions`, at, anchor: from, opener: () => view.ended, from, back, items: M.endedMenu(info, { canReopen: this.canReopen(id) }) });
  }

  /** The finder's menu: the result under the pointer, or by the keyboard the selected one. It has the pane list's items. */
  openFoundMenu(at, from) {
    const { shown, selected } = this.finder;
    const results = $('#find-results');
    const option = from.closest('[data-pane]');
    const row = option ? shown.find(each => each.id === Number(option.dataset.pane)) : at ? null : shown[selected];
    if (!row) return false;
    if (!this.sideRowHere(row)) { this.renderFinder(); return false; }
    const view = this.views.get(row.id);
    return this.openPaneItems(view, {
      label: `Pane ${row.id} actions`, at, anchor: option ?? document.getElementById('find-option-' + row.id), opener: () => results, row, found: true,
      back: () => { if (this.finder) results.focus(); else this.views.get(this.focusedId)?.focusContent(); },
      // The workspace's shortcuts wait while the finder is open, so none is shown.
      items: M.rowMenu(view.info, { busy: this.inputBusy(row.id), current: false, moves: this.movesOf(view) }),
    });
  }

  /** Where a pane can go now (lib/menus.js moveChoices), with the run of each pane it can swap with. */
  movesOf(view) {
    const tab = this.tabOf(view.id);
    return M.moveChoices(view.id, this.members(tab).map(peer => ({ id: peer.id, info: peer.info, view: peer, run: peer.info.run })), this.otherTabs(tab));
  }

  /** The menu of a row or group of the pane list. A row whose pane is gone has none. */
  openSideMenu(item, at) {
    const anchor = this.sideNode(item.key);
    const back = () => {
      if (!this.sideShown()) this.sideEls.toggle.focus();
      else if (this.sideNode(item.key)) this.focusSideItem(item.key);
      else this.focusTree();
    };
    if (item.type === 'group') {
      const { mode } = this.side;
      return this.showMenu({}, {
        label: `Group ${item.group.label} actions`, at, anchor: anchor.querySelector('.side-group'), restoreFocus: back,
        items: M.groupMenu(this.side.collapsedSet.has(item.key)),
        onSelect: ({ on }) => {
          if (this.side.mode === mode) this.toggleGroup(item.key, on);
          back();
        },
      });
    }
    const { row } = item;
    if (!this.sideRowHere(row)) return false;
    const view = this.views.get(row.id);
    return this.openPaneItems(view, {
      label: `Pane ${row.id} actions`, at, anchor, back, row,
      // By ID, not by key: the row of a pane restarted meanwhile is another item.
      opener: () => [...this.sideEls.tree.querySelectorAll('.side-row')].find(node => node.dataset.pane === String(row.id)),
      items: M.rowMenu(view.info, { busy: this.inputBusy(row.id), current: row.id === this.focusedId, moves: this.movesOf(view) }),
    });
  }

  /**
   * Show a pane's menu. Its items act only on the run, lease and tab the pane has now: once it is
   * another run, or in another tab, they do nothing. `row` is set from the pane list and, with
   * `found`, from the finder.
   */
  openPaneItems(view, { back, row, found = false, ...options }) {
    const { id } = view;
    const { run, generation } = view.info;
    const tab = this.tabOf(id);
    return this.showMenu({ id, row: !!row && !found }, {
      ...options, restoreFocus: back,
      onSelect: item => {
        const changed = !this.sameRun(id, view, run) ? 'was closed or restarted' : this.tabOf(id) !== tab ? 'moved to another tab' : null;
        if (changed) {
          back();
          this.notify(`Pane #${id} ${changed}; nothing was done.`, 'warn');
          return;
        }
        this.runPaneItem(item, { view, run, generation, tab, back, row, found });
      },
    });
  }

  /**
   * One chosen item of a pane's menu, inside the user's own key or click. The focus goes back to
   * where the menu came from, unless the command has its own place for it. From the pane list or the
   * finder, what is asked or typed in the pane itself (a name, a release question) goes there first.
   */
  runPaneItem(item, { view, run, generation, tab, back, row, found }) {
    const { id } = view;
    const toPane = () => {
      if (!row) return;
      this.closePeek();
      this.goTo(id);
    };
    if (['take', 'release', 'share', 'lock', 'paste'].includes(item.id) && this.inputBusy(id)) {
      back();
      this.notify(`Pane #${id}: an input change is under way; nothing was done.`, 'warn');
      return;
    }
    if (item.choice) { this.runMove(item.choice, { view, tab, back }); return; }
    switch (item.id) {
      case 'go':
        if (found) this.chooseFound(row);
        else this.chooseSideRow(row);
        return;
      case 'rename': toPane(); view.startRename(); return;
      case 'log': view.toggleLog(item.on); return;
      case 'filterLog':
        view.toggleLog(true);
        view.logView.setFilter(item.query);
        return;
      case 'release':
        if (row) toPane();
        else back();
        this.releaseInput(id, { run, generation });
        return;
      default: back();
    }
    if (item.copy !== undefined) {
      writeClipboard(item.copy).then(done => {
        if (!done) this.notify(`Pane #${id}: could not copy; the browser did not allow it. Select the text and use Shift+right-click for the browser's own Copy (or Cmd+C on macOS).`, 'warn');
      });
      return;
    }
    switch (item.id) {
      case 'openLink':
        if (!view.docView.openLink(item.link)) this.notify(`Pane #${id}: the document changed; the link was not opened.`, 'warn');
        break;
      case 'paste':
        view.term.pasteFromClipboard().then(result => {
          if (result === 'failed') this.notify(`Pane #${id}: the browser did not let Loom read the clipboard. Press Cmd+V (Shift+Insert on Windows and Linux) in the terminal to paste.`, 'warn');
          else if (result === 'empty') this.notify(`Pane #${id}: the clipboard has no text to paste.`, 'info');
        });
        break;
      case 'selectAll': (view.term ?? view.docView).selectAll(); break;
      case 'latest': view.term.scrollToLatest(); break;
      case 'clear': view.term.clear(); break;
      case 'take': this.takeInput(id, { go: !!row }); break;
      case 'share': this.setShare(id, item.on); break;
      case 'lock': this.setLock(id, item.on); break;
      case 'save': view.logView.saveText.click(); break;
      case 'reopen': this.oncePerPane(view, () => this.reopen(id)); break;
      case 'close': this.oncePerPane(view, () => this.close(id, { fromList: !!row })); break;
    }
  }

  /** Swap with a pane or move to a tab, if that is still where the menu found it. */
  runMove({ action, peer, tab: target }, { view, tab, back }) {
    const { id } = view;
    if (action === 'swap' && this.tabOf(peer.id) === tab && this.sameRun(peer.id, peer.view, peer.run)) {
      this.swapWith(id, peer.id);
      back();
    } else if (action === 'tab' && this.tabs.includes(target)) {
      this.closePeek();
      this.closeFinder(false);
      this.moveToTab(id, target.key);
    } else {
      back();
      this.notify(`Pane #${id}: its new place changed; nothing was moved.`, 'warn');
    }
  }

  /** Close and Reopen from a menu run once at a time per pane, and not while a clean-up has it (closeFinished). */
  async oncePerPane(view, run) {
    if (this.menuRuns.has(view)) {
      this.notify(`Pane #${view.id} is already being closed or reopened.`, 'info');
      return;
    }
    this.menuRuns.add(view);
    try { await run(); } finally { this.menuRuns.delete(view); }
  }

  /** The finished agent panes of a tab to clean up; `closing`: a menu is closing or reopening others now. */
  finishedIn(tab) {
    const all = this.members(tab).filter(view => T.finishedAgentPanes([view.info]).length);
    const views = all.filter(view => !this.menuRuns.has(view));
    return { views, closing: views.length < all.length };
  }

  /**
   * Close the exited or failed panes agents opened in one tab, after the user confirms the list.
   * Each is checked again (same tab and run, still finished) and closed the way the × button does.
   * All of them are taken until the end, so no other menu command closes one a second time.
   */
  async closeFinished(tab) {
    if (!this.tabs.includes(tab)) return;
    const { views, closing } = this.finishedIn(tab);
    const finished = views.map(view => ({ ...view.info }));
    if (!finished.length) {
      this.notify(closing ? `The finished agent panes in tab ${T.tabLabel(tab)} are being closed.` : `No finished agent panes in tab ${T.tabLabel(tab)}.`, 'info');
      return;
    }
    const list = finished.map(info => `#${info.id} ${T.displayName(info)} (${info.status}, ${T.creatorName(info)})`).join('\n');
    if (!window.confirm(`Close ${finished.length} finished agent pane${finished.length === 1 ? '' : 's'} in tab ${T.tabLabel(tab)}?\n\n${list}`)) return;
    for (const view of views) this.menuRuns.add(view);
    try { await this.closeEach(finished, tab); } finally { for (const view of views) this.menuRuns.delete(view); }
  }

  async closeEach(finished, tab) {
    let closed = 0;
    const failed = [];
    for (const info of finished) {
      const now = this.views.get(info.id)?.info;
      if (!now || now.run !== info.run || this.tabOf(info.id) !== tab || !T.finishedAgentPanes([now]).length) { failed.push(`#${info.id} changed, kept`); continue; }
      try {
        await this.api.close(info.id);
      } catch (error) {
        if (error?.status === 401) return this.authFailed();
        if (error?.status !== 404) { failed.push(`#${info.id}: ${error.message}`); continue; }
      }
      this.closed.add(info.id);
      const left = this.drop(info.id);
      if (left) this.render(left);
      closed += 1;
    }
    this.renderTabs();
    this.notify(`Closed ${closed} finished agent pane${closed === 1 ? '' : 's'}` + (failed.length ? `; not closed: ${failed.join('; ')}` : '') + '.',
      failed.length ? 'warn' : 'info');
  }

  // ---- toolbar, tabs and keys ----

  bindToolbar() {
    const kind = $('#kind');
    const targets = {
      ssh: ['ssh host or alias', 'SSH host or config alias'],
      uart: ['/dev/ttyUSB0 or COM3', 'Serial port'],
      can: ['sim or can0', 'CAN simulation or SocketCAN interface'],
      eth: ['sim, en5 or file:/path.pcapng', 'Ethernet simulation, network interface or capture file'],
    };
    let previous = kind.value;
    const syncKind = () => {
      const k = kind.value;
      const field = $('#target');
      if (k !== previous && (CAPTURE_KINDS.includes(k) || CAPTURE_KINDS.includes(previous))) field.value = '';
      previous = k;
      field.hidden = k === 'shell';
      $('#baud').hidden = k !== 'uart';
      $('#filter').hidden = k !== 'eth';
      $('#display').hidden = k !== 'eth';
      field.placeholder = targets[k]?.[0] ?? '';
      field.setAttribute('aria-label', targets[k]?.[1] ?? 'Target');
    };
    kind.addEventListener('change', syncKind);
    syncKind();
    $('#split-right').addEventListener('click', () => this.openPane(this.spec(), { dir: 'right', takeInput: true }));
    $('#split-down').addEventListener('click', () => this.openPane(this.spec(), { dir: 'down', takeInput: true }));
    for (const input of [$('#target'), $('#filter'), $('#display'), $('#pane-name')]) {
      input.addEventListener('keydown', event => {
        if (event.isComposing || event.keyCode === 229) return; // Enter that ends an IME composition
        if (event.key === 'Enter') { event.preventDefault(); this.openPane(this.spec(), { dir: 'right', takeInput: true }); }
      });
    }
    $('#find').addEventListener('click', () => this.openFinder());
    const help = $('#help');
    help.title = SHORTCUT_HELP.map(([keys, what]) => `${keys}: ${what}`).join('\n');
    help.addEventListener('click', () => {
      const panel = $('#help-panel');
      panel.hidden = !panel.hidden;
      help.setAttribute('aria-expanded', String(!panel.hidden));
    });
    $('#help-panel').replaceChildren(el('dl', {}, ...SHORTCUT_HELP.flatMap(([keys, what]) => [
      el('dt', { textContent: keys }), el('dd', { textContent: what }),
    ])));
  }

  /** Tab strip keys (arrows, Home/End move between tabs; Enter enters the pane) and naming a new tab. */
  bindTabs() {
    this.tabBar.addEventListener('keydown', event => {
      const at = this.tabs.findIndex(tab => tab.button === event.target);
      if (at < 0) return;
      let next = null;
      if (event.key === 'ArrowRight') next = (at + 1) % this.tabs.length;
      else if (event.key === 'ArrowLeft') next = (at - 1 + this.tabs.length) % this.tabs.length;
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = this.tabs.length - 1;
      else if (event.key === 'Enter' || event.key === ' ' || event.key === 'ArrowDown') {
        event.preventDefault();
        this.activate(this.tabs[at].key, { content: true });
        return;
      } else return;
      event.preventDefault();
      const tab = this.tabs[next];
      this.activate(tab.key, { content: false });
      tab.button?.focus();
    });
    const add = $('#new-tab');
    const name = $('#new-tab-name');
    const finish = commit => {
      const group = commit ? T.normalizeGroup(name.value) : null;
      name.value = '';
      name.hidden = true;
      add.hidden = false;
      if (!group) { if (commit) add.focus(); return; }
      let tab = this.tabByKey(T.tabKey(group, 1));
      if (!tab) {
        tab = this.addTab({ key: T.tabKey(group, 1), group, index: 1, draft: true }, T.insertAt(this.tabs, group));
        this.render(tab);
      }
      this.activate(tab.key, { content: true });
      if (tab.focused == null) $('#kind').focus();
    };
    add.addEventListener('click', () => {
      add.hidden = true;
      name.hidden = false;
      name.focus();
    });
    name.addEventListener('keydown', event => {
      if (event.key === 'Enter') { event.preventDefault(); finish(true); }
      if (event.key === 'Escape') { event.preventDefault(); finish(false); add.focus(); }
    });
    name.addEventListener('blur', () => { if (!name.hidden) finish(false); });
  }

  bindKeys() {
    window.addEventListener('keydown', event => {
      const action = shortcut(event);
      if (!action) return;
      // An open menu has the keyboard: no workspace command runs behind it, nor the browser's for the same keys.
      if (this.menu) { event.preventDefault(); event.stopPropagation(); return; }
      // While the finder is open its fields keep their keys; Ctrl+Shift+F returns to its search.
      if (this.finder && action.type !== 'find') return;
      event.preventDefault();
      event.stopPropagation();
      this.runShortcut(action);
    }, true);
    this.bindDrag();
  }

  /** The user's own key and pointer input, and IME composition: show requests wait for quiet. */
  bindActivity() {
    const active = () => { this.lastInputAt = Date.now(); };
    for (const type of ['keydown', 'pointerdown']) window.addEventListener(type, active, true);
    window.addEventListener('wheel', active, { capture: true, passive: true });
    window.addEventListener('compositionstart', () => { this.composing = true; active(); }, true);
    window.addEventListener('compositionend', () => { this.composing = false; active(); }, true);
    // A window hidden: its documents cancel their requests. Shown again: the visible ones ask
    // once for the newest now rather than on the next list.
    document.addEventListener('visibilitychange', () => {
      for (const view of this.members(this.tab)) {
        if (document.hidden) view.sleep();
        else view.wake();
      }
    });
  }

  runShortcut(action) {
    if (action.type === 'find') {
      this.openFinder();
      return;
    }
    if (action.type === 'sidebar') {
      this.goToSidebar();
      return;
    }
    if (action.type === 'tab') {
      const at = this.tabs.indexOf(this.tab);
      const next = this.tabs[(at + action.step + this.tabs.length) % this.tabs.length];
      if (next) this.activate(next.key, { content: true });
      return;
    }
    const id = this.focusedId;
    if (action.type === 'new') {
      const view = this.views.get(id);
      const wide = view ? view.node.clientWidth >= view.node.clientHeight * 1.6 : true;
      this.openPane(this.spec(), { dir: wide ? 'right' : 'down', takeInput: true });
      return;
    }
    if (id == null) return;
    const tab = this.tab;
    if (action.type === 'focus') {
      const next = L.neighbor(tab.tree, id, action.dir);
      if (next != null) this.focus(next, { content: true });
    } else if (action.type === 'swap') {
      const next = L.neighbor(tab.tree, id, action.dir);
      if (next != null) { this.swapWith(id, next); this.views.get(id)?.focusContent(); }
    } else if (action.type === 'resize') {
      const { tree, path } = L.nudge(tab.tree, id, action.dir, 0.04);
      if (path === null) return;
      const box = tab.page.querySelector(`.split[data-path="${path}"]`);
      const node = L.nodeAt(tree, path);
      const limited = box ? this.limitRatio(box, node.dir === 'right', node.ratio) : node.ratio;
      tab.tree = L.setRatio(tree, path, limited);
      if (box) applyRatio(box, limited);
      box?.querySelector(':scope > .divider')?.setAttribute('aria-valuenow', String(Math.round(limited * 100)));
      this.persist();
    } else if (action.type === 'log') {
      this.views.get(id)?.toggleLog();
    } else if (action.type === 'input') {
      this.toggleInput(id);
    }
  }

  /**
   * Drag a pane by its header grip: drop in the centre swaps, near an edge docks beside, and
   * dropping on another tab moves it there.
   */
  bindDrag() {
    const zoneOf = (event, node) => {
      const r = node.getBoundingClientRect();
      const x = (event.clientX - r.left) / r.width;
      const y = (event.clientY - r.top) / r.height;
      const edge = Math.min(x, 1 - x, y, 1 - y);
      if (edge > 0.25) return 'center';
      if (edge === x) return 'left';
      if (edge === 1 - x) return 'right';
      return edge === y ? 'top' : 'bottom';
    };
    const clear = () => { for (const n of document.querySelectorAll('#layout [data-drop], #tabs [data-drop]')) delete n.dataset.drop; };
    this.root.addEventListener('dragstart', event => {
      const grip = event.target.closest?.('.grip');
      const pane = grip?.closest('.pane');
      if (!pane) return;
      this.dragging = Number(pane.dataset.pane);
      event.dataTransfer.setData('text/x-loom-pane', String(this.dragging));
      event.dataTransfer.effectAllowed = 'move';
      pane.dataset.dragging = '';
    });
    this.root.addEventListener('dragend', () => {
      this.root.querySelector('[data-dragging]')?.removeAttribute('data-dragging');
      this.dragging = null;
      clear();
    });
    this.root.addEventListener('dragover', event => {
      const pane = event.target.closest?.('.pane');
      if (this.dragging == null || !pane || Number(pane.dataset.pane) === this.dragging) { clear(); return; }
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      const zone = zoneOf(event, pane);
      if (pane.dataset.drop !== zone) { clear(); pane.dataset.drop = zone; }
    });
    this.root.addEventListener('dragleave', event => {
      const pane = event.target.closest?.('.pane');
      if (pane && !pane.contains(event.relatedTarget)) delete pane.dataset.drop;
    });
    this.root.addEventListener('drop', event => {
      const pane = event.target.closest?.('.pane');
      if (this.dragging == null || !pane) return;
      event.preventDefault();
      const target = Number(pane.dataset.pane);
      const zone = zoneOf(event, pane);
      const id = this.dragging;
      this.dragging = null;
      clear();
      if (target !== id) this.moveTo(id, target, zone);
      this.focus(id, { content: true });
    });
  }

  // ---- pane finder ----

  bindFinder() {
    const box = $('#finder');
    hasMenu($('#find-results'));
    const query = $('#find-query');
    this.findFilters = ['kind', 'group', 'by', 'status', 'input'].map(name => ({ name, select: $('#find-' + name) }));
    // Up, Down and Enter belong to the search field and the result list; the filters and the
    // close button keep their own keys (lib/find.js finderKey).
    const keys = event => {
      const place = event.target === query ? 'query' : event.target.closest?.('#find-results') ? 'results'
        : event.target.tagName === 'SELECT' ? 'filter' : event.target.id === 'find-close' ? 'close' : 'other';
      const action = F.finderKey(event, place);
      if (!action) return;
      event.preventDefault();
      event.stopPropagation();
      if (action === 'close') this.closeFinder(true);
      else if (action === 'next' || action === 'previous') this.moveFinder(action === 'next' ? 1 : -1);
      else {
        const row = this.finder?.shown[this.finder.selected];
        if (row) this.chooseFound(row);
      }
    };
    box.addEventListener('keydown', keys);
    query.addEventListener('input', () => this.renderFinder({ reset: true }));
    for (const { select } of this.findFilters) select.addEventListener('change', () => this.renderFinder({ reset: true }));
    $('#find-results').addEventListener('click', event => {
      const option = event.target.closest?.('[data-pane]');
      const row = option && this.finder?.shown.find(entry => entry.id === Number(option.dataset.pane));
      if (row) this.chooseFound(row);
    });
    $('#find-close').addEventListener('click', () => this.closeFinder(true));
    document.addEventListener('pointerdown', event => {
      if (this.finder && !this.menu?.contains(event.target) && !box.contains(event.target) && !$('#find').contains(event.target) && !$('#side-find').contains(event.target)) this.closeFinder(false);
    }, true);
  }

  /**
   * Open the finder (the Find button, the list's Find panes, Ctrl+Shift+F) or return to its
   * search. Opened from a peek, the peek closes first and Escape returns to the Panes toggle.
   */
  openFinder() {
    const query = $('#find-query');
    if (!this.finder) {
      this.closeMenu();
      let returnTo = document.activeElement;
      if (this.side.peek) {
        if (this.sideEls.aside.contains(returnTo)) returnTo = this.sideEls.toggle;
        this.closePeek();
      }
      this.finder = { returnTo, shown: [], selected: -1 };
      $('#finder').hidden = false;
      $('#find').setAttribute('aria-expanded', 'true');
      this.renderFinder({ reset: true });
    }
    query.focus();
    query.select();
  }

  closeFinder(restore) {
    if (!this.finder) return;
    const { returnTo } = this.finder;
    this.finder = null;
    $('#finder').hidden = true;
    $('#find').setAttribute('aria-expanded', 'false');
    if (!restore || !returnTo?.isConnected) return;
    // A hidden element takes no focus: from a list that is hidden now, return to its toggle.
    if (returnTo.getClientRects().length) returnTo.focus();
    else if (returnTo.closest?.('#sidebar')) this.sideEls.toggle.focus();
  }

  /** Rebuild the filter choices and the result list; the selection follows its pane. */
  renderFinder({ reset = false } = {}) {
    const finder = this.finder;
    if (!finder) return;
    const rows = F.rowsFor([...this.views.values()].map(view => view.info), this.tabs);
    const values = F.filterValues(rows);
    const chosen = {};
    for (const { name, select } of this.findFilters) {
      const options = values[name].map(value => (typeof value === 'string' ? { value, label: value } : value));
      // A chosen value stays a choice while it has no pane, so a poll never resets the filter.
      if (select.value && !options.some(option => option.value === select.value)) options.push({ value: select.value, label: select.value });
      // Rebuilt only when the choices change, so a poll never closes an open drop-down.
      const signature = JSON.stringify(options);
      if (select.dataset.signature !== signature) {
        const keep = select.value;
        select.replaceChildren(el('option', { value: '', textContent: `any ${select.dataset.label}` }),
          ...options.map(option => el('option', { value: option.value, textContent: option.label })));
        select.value = keep;
        select.dataset.signature = signature;
      }
      chosen[name] = select.value;
    }
    const previous = finder.shown[finder.selected]?.id;
    finder.shown = F.matchRows(rows, { query: $('#find-query').value, ...chosen });
    const kept = reset ? -1 : finder.shown.findIndex(row => row.id === previous);
    finder.selected = kept >= 0 ? kept : finder.shown.length ? 0 : -1;
    const list = $('#find-results');
    const signature = JSON.stringify([finder.shown, finder.selected, rows.length]);
    if (!reset && list.dataset.signature === signature) return;
    list.dataset.signature = signature;
    list.replaceChildren(...finder.shown.map((row, at) => {
      const where = row.tabLabel == null ? 'no tab' : `${row.tabLabel} · ${row.position}`;
      const option = el('li', { id: 'find-option-' + row.id },
        el('span', { className: 'fid', textContent: '#' + row.id }),
        el('span', { className: 'fname', textContent: row.name }),
        el('span', { className: 'fkind', textContent: row.kind }),
        el('span', { className: 'fwhere', textContent: where }),
        el('span', { className: 'fstatus', textContent: row.status ?? '' }),
        // The column can cut the text: the lock's mark comes first, the whole text is in the tooltip.
        el('span', { className: 'finput', textContent: (row.locked ? '🔒 ' : '') + '⌨ ' + row.inputText }),
        el('span', { className: 'fby', textContent: 'by ' + (row.by === 'human' ? 'you' : row.by) }));
      option.dataset.pane = String(row.id);
      option.dataset.status = row.status ?? '';
      option.setAttribute('role', 'option');
      option.setAttribute('aria-selected', String(at === finder.selected));
      option.title = [row.purpose && `purpose ${row.purpose}`, row.title, row.group && `group “${row.group}”`, `input: ${row.inputText}`].filter(Boolean).join(' · ');
      return option;
    }));
    $('#find-count').textContent = `${finder.shown.length} of ${rows.length} pane${rows.length === 1 ? '' : 's'}`;
    this.syncFinderSelection();
  }

  moveFinder(step) {
    const finder = this.finder;
    if (!finder) return;
    finder.selected = F.moveSelection(finder.selected, step, finder.shown.length);
    const list = $('#find-results');
    for (const option of list.children) option.setAttribute('aria-selected', String(option.dataset.pane === String(finder.shown[finder.selected]?.id)));
    this.syncFinderSelection();
  }

  syncFinderSelection() {
    const row = this.finder?.shown[this.finder.selected];
    const query = $('#find-query');
    if (row) query.setAttribute('aria-activedescendant', 'find-option-' + row.id);
    else query.removeAttribute('aria-activedescendant');
    if (row) document.getElementById('find-option-' + row.id)?.scrollIntoView({ block: 'nearest' });
  }

  /** Go to the chosen pane, if it is still the same pane run; otherwise say so and stay. */
  chooseFound(row) {
    if (!F.stillThere(this.currentInfos(), row)) {
      this.notify(`Pane #${row.id} ${row.name} was closed or restarted; nothing was opened.`, 'warn');
      this.renderFinder();
      return;
    }
    this.closeFinder(false);
    this.goTo(row.id);
  }

  // ---- pane list (lib/sidebar.js) ----

  bindSidebar() {
    const els = {
      aside: $('#sidebar'), toggle: $('#side-toggle'), tree: $('#side-tree'), mode: $('#side-mode'),
      count: $('#side-count'), empty: $('#side-empty'), find: $('#side-find'), hide: $('#side-hide'),
    };
    this.sideEls = els;
    // One boundary for CSS and JS: docked at and above it, a peek below (lib/sidebar.js WIDE_QUERY).
    const media = window.matchMedia(S.WIDE_QUERY);
    this.side.wide = media.matches;
    media.addEventListener('change', () => this.sideWidth(media.matches));
    // A keyboard press of the toggle (no pointer: detail 0) goes on into the tree.
    els.toggle.addEventListener('click', event => this.toggleSidebar({ keyboard: event.detail === 0 }));
    els.mode.value = this.side.mode;
    els.mode.addEventListener('change', () => {
      this.side.mode = S.MODES.includes(els.mode.value) ? els.mode.value : 'kind';
      this.side.cursor = null;
      this.saveSide();
      this.renderSidebar();
    });
    els.find.addEventListener('click', () => this.openFinder());
    // The « in the list's head hides it (or closes a peek); the focus goes back to the Panes toggle.
    els.hide.addEventListener('click', () => { if (this.sideShown()) this.toggleSidebar(); });
    els.tree.addEventListener('click', event => {
      const item = this.sideItem(event.target);
      if (!item) return;
      if (item.type === 'group') {
        this.toggleGroup(item.key);
        this.focusSideItem(item.key);
      } else this.chooseSideRow(item.row);
    });
    els.tree.addEventListener('keydown', event => this.sideKey(event));
    els.tree.addEventListener('focusin', event => {
      const item = this.sideItem(event.target);
      if (item && item.key !== this.side.cursor) { this.side.cursor = item.key; this.syncRoving(); }
    });
    // Escape anywhere in a peek (the mode choice, Find panes) closes it and returns to the toggle.
    els.aside.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229 || !this.side.peek) return;
      event.preventDefault();
      this.closePeek();
      els.toggle.focus();
    });
    // A peek closes on a pointer outside it and the toggle (the click itself goes on to its
    // target) and when the focus leaves for somewhere else on the page. Its rows' menu is part of it.
    document.addEventListener('pointerdown', event => {
      if (this.side.peek && !this.menu?.contains(event.target) && !els.aside.contains(event.target) && !els.toggle.contains(event.target)) this.closePeek();
    }, true);
    // With the focus on the toggle (a pointer opened the peek), Escape closes it there and
    // Tab or Shift+Tab, which always leave both the toggle and the list, close it as they go.
    els.toggle.addEventListener('keydown', event => {
      const action = S.toggleKey(event, this.side);
      if (!action) return;
      if (action === 'close') event.preventDefault();
      this.closePeek();
    });
    const leaves = event => {
      const to = event.relatedTarget;
      if (this.side.peek && to && !this.menu?.contains(to) && !els.aside.contains(to) && !els.toggle.contains(to)) this.closePeek();
    };
    els.aside.addEventListener('focusout', leaves);
    els.toggle.addEventListener('focusout', leaves);
    this.renderSidebar();
  }

  saveSide() {
    S.saveState(sideStore(), this.side);
  }

  sideShown() {
    return S.shown(this.side, this.side.wide);
  }

  /** The Panes toggle: a wide window flips the saved open choice; a narrow one opens or closes a peek. */
  toggleSidebar({ keyboard = false } = {}) {
    const was = this.sideShown();
    const inside = this.sideEls.aside.contains(document.activeElement);
    if (!was && !this.side.wide) this.beforePeek();
    Object.assign(this.side, S.toggled(this.side, this.side.wide));
    if (this.side.wide) this.saveSide();
    this.renderSidebar();
    if (!was && keyboard) this.focusTree();
    else if (was && inside) this.sideEls.toggle.focus();
  }

  /** Ctrl+Shift+B: open the list if needed and go into it; pressed in the list, back to the pane. */
  goToSidebar() {
    if (this.sideShown() && this.sideEls.aside.contains(document.activeElement)) {
      if (this.side.peek) this.closePeek();
      const view = this.views.get(this.focusedId);
      if (view) view.focusContent();
      else this.sideEls.toggle.focus();
      return;
    }
    if (!this.sideShown()) {
      if (this.side.wide) { this.side.open = true; this.saveSide(); } else { this.beforePeek(); this.side.peek = true; }
      this.renderSidebar();
    }
    this.focusTree({ start: true });
  }

  /** A peek opens over the panes: the panels it could cover close first. */
  beforePeek() {
    this.closeMenu();
    const help = $('#help-panel');
    if (!help.hidden) { help.hidden = true; $('#help').setAttribute('aria-expanded', 'false'); }
  }

  closePeek() {
    if (!this.side.peek) return;
    this.side.peek = false;
    this.renderSidebar();
  }

  /** The window crossed the boundary: a peek goes, the saved open choice decides again. */
  sideWidth(wide) {
    const inside = this.sideEls.aside.contains(document.activeElement);
    this.side.wide = wide;
    Object.assign(this.side, S.widthChanged(this.side));
    this.renderSidebar();
    if (inside && !this.sideShown()) this.sideEls.toggle.focus();
  }

  toggleGroup(key, collapse = !this.side.collapsedSet.has(key)) {
    this.side = S.setCollapsed(this.side, this.side.mode, key, collapse);
    this.saveSide();
    this.renderSidebar();
  }

  sideItem(target) {
    const node = target?.closest?.('[role="treeitem"]');
    if (!node || !this.sideEls.tree.contains(node)) return null;
    return this.side.items.find(item => item.key === node.dataset.key) ?? null;
  }

  sideNode(key) {
    return [...this.sideEls.tree.querySelectorAll('[role="treeitem"]')].find(node => node.dataset.key === key) ?? null;
  }

  /** One item of the tree is in the tab order: the keyboard's place, else the current pane, else the first. */
  syncRoving() {
    const nodes = [...this.sideEls.tree.querySelectorAll('[role="treeitem"]')];
    const visible = new Set(this.side.items.map(item => item.key));
    const current = nodes.find(node => node.getAttribute('aria-current') === 'true' && visible.has(node.dataset.key));
    const chosen = (visible.has(this.side.cursor) && nodes.find(node => node.dataset.key === this.side.cursor))
      || current || nodes.find(node => visible.has(node.dataset.key));
    for (const node of nodes) node.tabIndex = node === chosen ? 0 : -1;
  }

  /** Focus a tree item; `reveal` false keeps the list's scroll (a redraw keeping the focus). */
  focusSideItem(key, { reveal = true } = {}) {
    const node = key == null ? null : this.sideNode(key);
    if (!node) { this.sideEls.mode.focus(); return; }
    this.side.cursor = key;
    this.syncRoving();
    node.focus({ preventScroll: true });
    if (reveal) node.scrollIntoView?.({ block: 'nearest' });
  }

  /** Into the tree: its last place (the first time, the current pane's row), or from the shortcut the current pane. */
  focusTree({ start = false } = {}) {
    const keys = new Set(this.side.items.map(item => item.key));
    const key = !start && keys.has(this.side.cursor) ? this.side.cursor
      : S.startKey(this.side.groups, this.side.collapsedSet, this.focusedId);
    this.focusSideItem(key);
  }

  sideKey(event) {
    const item = this.sideItem(event.target);
    const action = S.treeKey(event, item, { expanded: item?.type === 'group' && !this.side.collapsedSet.has(item.key) });
    if (!action) return;
    event.preventDefault();
    event.stopPropagation();
    const items = this.side.items;
    const at = items.indexOf(item);
    if (action === 'go') { this.chooseSideRow(item.row); return; }
    if (action === 'escape') {
      if (this.side.peek) { this.closePeek(); this.sideEls.toggle.focus(); }
      else this.views.get(this.focusedId)?.focusContent();
      return;
    }
    if (action === 'toggle' || action === 'expand' || action === 'collapse') {
      this.toggleGroup(item.key, action === 'toggle' ? undefined : action === 'collapse');
      this.focusSideItem(item.key);
      return;
    }
    this.focusSideItem(items[S.moveIndex(items, at, action)]?.key ?? item.key);
  }

  /** Whether a row's pane is still the same run and placed in a tab (lib/sidebar.js goCheck); if not, say so. */
  sideRowHere(row) {
    const verdict = S.goCheck(row, this.currentInfos(), id => this.tabOf(id)?.key ?? null);
    if (verdict === 'ok') return true;
    this.notify(verdict === 'stale' ? `Pane #${row.id} ${row.name} was closed or restarted; nothing was opened.`
      : `Pane #${row.id} ${row.name} is not in a tab yet; nothing was opened.`, 'warn');
    this.renderSidebar({ force: true });
    return false;
  }

  /**
   * A row: go to its pane if it is still there, otherwise stay. Going there answers the show
   * request of that pane run (its badge goes, in this tab too); the notices stay until used or
   * dismissed.
   */
  chooseSideRow(row) {
    if (!this.sideRowHere(row)) return;
    if (this.side.peek) this.closePeek();
    this.showBadges.delete(R.badgeKey(row));
    this.goTo(row.id);
    this.renderTabs();
  }

  /**
   * Draw the list: skipped while it is hidden and when nothing it shows changed. A redraw keeps
   * the list's scroll and, when the focus was in the tree, the focused item or the nearest one
   * (lib/sidebar.js fallbackKey); it never takes the focus from elsewhere.
   */
  renderSidebar({ force = false } = {}) {
    const els = this.sideEls;
    if (!els) return;
    const side = this.side;
    const shown = this.sideShown();
    els.aside.hidden = !shown;
    els.aside.toggleAttribute('data-peek', shown && !side.wide);
    els.toggle.setAttribute('aria-expanded', String(shown));
    if (els.mode.value !== side.mode) els.mode.value = side.mode;
    if (!shown) { side.signature = null; return; }
    const rows = F.rowsFor([...this.views.values()].map(view => view.info), this.tabs);
    const groups = S.groupsFor(rows, side.mode);
    const collapsed = new Set(side.collapsed[side.mode]);
    const items = S.visibleItems(groups, collapsed);
    const badged = new Set([...this.showBadges.keys()]);
    const current = this.focusedId;
    const signature = JSON.stringify([side.mode, groups.map(group => [group.key, group.label, group.rows]), [...collapsed],
      this.activeKey, current, [...badged], this.listed]);
    if (!force && signature === side.signature) return;
    side.signature = signature;
    const before = side.items;
    const active = document.activeElement;
    const focusKey = els.tree.contains(active) ? active.closest?.('[role="treeitem"]')?.dataset.key ?? null : null;
    const scroll = els.tree.scrollTop;
    Object.assign(side, { groups, items, collapsedSet: collapsed });
    els.tree.replaceChildren(...groups.map(group => this.sideGroupNode(group, collapsed.has(group.key), { badged, current })));
    els.tree.scrollTop = scroll;
    els.tree.setAttribute('aria-label', `Panes by ${S.MODE_TITLES[side.mode].toLowerCase()}`);
    els.count.textContent = String(rows.length);
    els.count.title = `${rows.length} pane${rows.length === 1 ? '' : 's'} in every tab`;
    els.empty.hidden = rows.length > 0;
    els.empty.textContent = this.listed ? 'No panes. Open one from the toolbar.' : 'Connecting to the Loom server…';
    const keys = new Set(items.map(item => item.key));
    if (side.cursor != null && !keys.has(side.cursor)) side.cursor = S.fallbackKey(before, items, side.cursor);
    this.syncRoving();
    // The focused item, if still listed, keeps the focus and the user's scroll; a replacement is shown.
    const next = S.refocus(before, items, focusKey);
    if (next) this.focusSideItem(next.key, { reveal: next.reveal });
  }

  sideGroupNode(group, collapsed, { badged, current }) {
    const node = el('li', { className: 'side-item', tabIndex: -1 });
    node.dataset.key = group.key;
    node.setAttribute('role', 'treeitem');
    node.setAttribute('aria-level', '1');
    node.setAttribute('aria-haspopup', 'menu');
    node.setAttribute('aria-expanded', String(!collapsed));
    node.setAttribute('aria-label', `${group.label}, ${group.count} pane${group.count === 1 ? '' : 's'}`);
    const head = el('div', { className: 'side-group' },
      el('span', { className: 'side-caret', textContent: collapsed ? '▸' : '▾' }),
      el('span', { className: 'side-glabel', textContent: group.label }),
      el('span', { className: 'side-gcount', textContent: String(group.count) }));
    head.firstChild.setAttribute('aria-hidden', 'true');
    head.title = `${group.label}: ${group.count} pane${group.count === 1 ? '' : 's'} · click or Enter to ${collapsed ? 'open' : 'close'}`;
    const list = el('ul', { hidden: collapsed });
    list.setAttribute('role', 'group');
    list.append(...group.rows.map(row => this.sideRowNode(row, { show: badged.has(R.badgeKey(row)), current })));
    node.append(head, list);
    return node;
  }

  sideRowNode(row, { show, current }) {
    const text = S.rowText(row, this.side.mode, { show });
    const here = row.tabKey != null && row.tabKey === this.activeKey;
    const node = el('li', { className: 'side-row', tabIndex: -1, title: text.title },
      el('span', { className: 'side-line1' },
        el('span', { className: 'side-id', textContent: '#' + row.id }),
        el('span', { className: 'side-name', textContent: row.name }),
        ...(show ? [el('span', { className: 'side-show', textContent: 'Show' })] : [])),
      el('span', { className: 'side-line2', textContent: text.detail }));
    node.dataset.key = S.paneKey(row);
    node.dataset.pane = String(row.id);
    node.dataset.status = row.status ?? '';
    node.toggleAttribute('data-here', here);
    node.setAttribute('role', 'treeitem');
    node.setAttribute('aria-level', '2');
    node.setAttribute('aria-haspopup', 'menu');
    node.setAttribute('aria-expanded', String(!!this.menuOwner?.row && this.menuOwner.id === row.id)); // its menu (showMenu)
    node.setAttribute('aria-label', text.label);
    if (here && row.id === current) node.setAttribute('aria-current', 'true');
    return node;
  }

  // ---- notices ----

  /** Change the notices (add some, or their text). The box scrolls: it stays at the newest unless the user scrolled up. */
  changeNotices(change) {
    const box = $('#notices');
    const atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 8;
    change(box);
    if (atEnd) box.scrollTop = box.scrollHeight;
  }

  /** Add a notice below the others. */
  addNotice(item) {
    this.changeNotices(box => box.append(item));
  }

  notify(text, level = 'info', action) {
    const box = $('#notices');
    const item = el('div', { className: 'notice ' + level });
    item.append(el('span', { textContent: text }));
    if (action) {
      const button = el('button', { type: 'button', textContent: action.action });
      button.addEventListener('click', () => { action.run(); item.remove(); });
      item.append(button);
    }
    const dismiss = el('button', { type: 'button', textContent: '×', className: 'dismiss' });
    dismiss.setAttribute('aria-label', 'Dismiss');
    dismiss.addEventListener('click', () => item.remove());
    item.append(dismiss);
    this.addNotice(item);
    // Input notices all stay until dismissed or used; show notices have their own limit (showNotice).
    const passing = [...box.children].filter(node => !node.classList.contains('show') && !node.classList.contains('input'));
    for (const old of passing.slice(0, Math.max(0, passing.length - MAX_NOTICES))) old.remove();
    setTimeout(() => item.remove(), level === 'error' ? 12000 : 6000);
  }
}

function showAuth(message) {
  const panel = $('#auth');
  $('#auth-message').textContent = message;
  panel.hidden = false;
}

async function boot() {
  if (typeof globalThis.Terminal !== 'function') {
    showAuth('xterm.js did not load from /vendor/xterm.js. Run npm ci and restart the server.');
    return;
  }
  const token = loadToken(window);
  if (!token) {
    showAuth('This page needs the access link printed by the Loom server (it ends with #token=…).');
    return;
  }
  await loadTerminalFont();
  const workspace = new Workspace(createApi({ token }));
  workspace.start();
}

boot();
