// Loom workspace: discovers backend panes and keeps them in user-arranged split trees keyed by
// stable pane IDs, one tree per workspace tab, wiring each pane's terminal to the backend.
//
// Tabs: the server has their order and which panes are in which (src/tabs.mjs), the same for every
// window and for agents; this window has the active tab, each tab's splits and the focused pane
// (arrange). Every tab keeps its own page in the DOM; inactive pages are only hidden, so terminals
// keep their sessions, output polling and scrollback. When someone else moves the pane the user
// types in, the keyboard goes to the page itself, where keys reach no pane. The user renames a tab
// in place (double-click, F2, its menu) and reorders tabs by dragging one or from its menu; main
// keeps its name and stays first. Only the strip scrolls sideways when the tabs do not fit (R9).
//
// Names: every view of a pane (header, menus, notices, pane list, finder, tab tooltip) shows
// T.displayName: the user's or agent's name, else the purpose, the title, the kind. The pane
// list (Panes button, Ctrl+Shift+B; lib/sidebar.js) groups every tab's panes by kind beside the
// layout, or over it in a narrow window, and a row goes to the pane. The finder (Find button, the
// list's Find panes, Ctrl+Shift+F) searches every tab and goes to where a pane is in this window
// now. An agent's show request (`loom show ID`) leaves a notice that stays and a badge on the tab
// and the pane's row (lib/reveal.js), and so does its signal (`loom signal`); only the user's own click goes to the pane. An agent's size
// request (`loom resize`) changes only ratios of this window's split, after any divider drag, and
// leaves a short notice (lib/size.js).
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
import { Alerts } from './lib/alerts.js';
import { closeQuestion, PaneView } from './lib/pane.js';
import * as R from './lib/reveal.js';
import * as SH from './lib/share.js';
import * as S from './lib/sidebar.js';
import * as Z from './lib/size.js';
import * as T from './lib/tabs.js';
import { loadTerminalFont } from './lib/termview.js';

// This window's view of the tabs (lib/tabs.js viewOf): each window has its own in sessionStorage, and
// the last one saved is also in localStorage, where a new window starts from. The layouts saved by
// earlier versions (loom.layout.v1 and v2) name panes without their server and are not read.
const VIEW_KEY = 'loom.view.v3';
const LIST_INTERVAL_MS = 1000;
const DIVIDER_PX = 4;
const MIN_PANE_W = 140;
const MIN_PANE_H = 64;
const MAX_NOTICES = 4;
const MAX_SHOW_NOTICES = 4;
const SIZE_NOTICE_MS = 6000;

const $ = selector => document.querySelector(selector);
// The browser's store, or null where reading it throws (blocked storage): the list then keeps its
// state for this page only (lib/sidebar.js loadOpen, saveOpen).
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
    this.layout = null; // the newest layout the server sent: { instance, revision, tabs, lastChange }
    this.placing = []; // pane IDs whose place this window is changing now, one entry per request
    this.dragging = null; // { id, run } of the pane being dragged by its grip
    this.tabDragging = null; // { key, instance } of the tab being dragged
    this.editing = null; // { tab, input }: the tab whose name is being typed in place of its button
    this.revealed = null; // the tab on screen as the strip last scrolled to it (revealActive)
    this.outdated = false; // the server is older than this page: nothing is shown or sent
    this.listed = false;
    this.autoOpened = false;
    this.listTimer = 0;
    this.listing = null;
    this.online = true;
    // Show requests: what this window has seen (id → "run:seq"), its open notices and badges.
    this.revealSeen = new Map();
    this.showNotices = new Map(); // notice key (pane:run:seq) → its DOM
    this.showList = []; // open show requests, oldest first
    this.signalSeen = 0; // the seq of the last signal this window saw
    this.alerts = new Alerts(window, sideStore(), () => this.syncAlerts()); // signals while Loom is not in front (lib/alerts.js)
    this.showBadges = new Map(); // pane:run → { id, run, state? } asked and not yet answered (lib/reveal.js pollShows)
    // Input events: the last one this window knows per pane ({ run, seq }) and the open notices
    // (key → { notice, item, button, now }), oldest first.
    this.inputSeen = new Map();
    this.inputNotices = new Map();
    // Size requests (lib/size.js): what this window has seen, those waiting for the user to let go
    // of a divider, oldest first, and each agent's short notice (agent → { item, text, timer }).
    this.sizeSeen = new Map();
    this.sizeWaiting = [];
    this.sizeNotices = new Map();
    this.heldDivider = null; // the divider being dragged, whose release lets them apply
    this.composing = false; // an input method composes: menu gestures are the browser's (bindMenus)
    this.finder = null;
    // The open context menu (lib/menu.js), what it belongs to ({ id } or { tab }), and how the last
    // key asked for one: 'taken' here or 'passed' to the shell (bindMenus).
    this.menu = null;
    this.menuOwner = null;
    this.menuKey = null;
    this.menuPress = false; // the last press can ask for a menu, so its contextmenu has a pointer
    this.pressComposing = false;
    this.menuRuns = new Set(); // panes a menu's Close, Reopen or clean-up is working on
    // The pane list: the saved open choice and what is only this page's: the peek of a narrow
    // window, the window width, the items on screen, the keys of the folded groups and the
    // keyboard's place in the tree. Ready before the first render (lib/sidebar.js).
    this.side = { open: S.loadOpen(sideStore()), peek: false, wide: true, groups: [], items: [], collapsed: new Set(), signature: null, cursor: null };
    this.sideEls = null;
    this.root = $('#layout');
    this.tabBar = $('#tabs');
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

  addTab({ key, label, group = null, index = 1, tree = null, focused = null, draft = false }, at = this.tabs.length) {
    const dom = 'loom-tab-' + ++this.tabSeq;
    // The page itself takes the focus when the pane that had it is gone from it (focusPage).
    const page = el('div', { className: 'page', id: dom + '-page', hidden: key !== this.activeKey, tabIndex: -1 });
    page.setAttribute('role', 'tabpanel');
    page.setAttribute('aria-labelledby', dom);
    const tab = { key, label: label ?? group ?? 'Main', group, index, tree, focused, draft, dom, page, button: null };
    this.tabs.splice(at, 0, tab);
    this.root.append(page);
    return tab;
  }

  /** Take a tab off this window: a draft left unused, or one whose last pane the user closed here. */
  removeTab(tab, { content = true } = {}) {
    const at = this.tabs.indexOf(tab);
    if (tab.key === T.MAIN || at < 0) return;
    this.tabs.splice(at, 1);
    if (this.editing?.tab === tab) this.dropEditor();
    tab.page.remove();
    tab.button?.remove();
    if (this.menuOwner?.tab === tab) this.closeMenu('gone');
    if (this.activeKey === tab.key) {
      this.activeKey = null;
      this.activate(this.tabs[Math.max(0, at - 1)].key, { content });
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
    if (content) {
      // No pane is chosen where the chosen one was moved away.
      if (tab.focused == null && tab.tree) this.focus(L.ids(tab.tree)[0]);
      this.views.get(tab.focused)?.focusContent();
    }
    this.renderTabs();
  }

  /** Give the keyboard to the page of the active tab: no key reaches a pane until the user goes to one. */
  focusPage() {
    this.tab?.page.focus({ preventScroll: true });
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

  // ---- placement (the server's, src/tabs.mjs) ----

  /**
   * Move a pane to a tab (a key, or T.NEW for a new one), as the user asked here. The window goes
   * along once the server did it, unless the user went elsewhere meanwhile or the panes have been
   * moved again since. Returns whether the server moved it.
   */
  async moveToTab(id, key) {
    const view = this.views.get(id);
    const from = this.tabOf(id);
    const target = key === T.NEW ? null : this.tabByKey(key);
    if (!view || !from || !this.layout || target === from || (!target && key !== T.NEW)) return false;
    const { run } = view.info;
    const { instance } = this.layout;
    const { activeKey, finder } = this;
    const active = document.activeElement;
    const stayed = () => (this.activeKey === activeKey || !this.tabByKey(activeKey)) && this.finder === finder
      && [active, document.body, this.tab?.page].includes(document.activeElement);
    this.placing.push(id);
    try {
      const reply = await this.api.move(id, { instance, run }, !target ? { newTab: {} } : target.draft ? { draftGroup: target.group } : { tab: key });
      const follow = stayed();
      this.takeLayout(reply.layout);
      if (follow && this.sameRun(id, view, run) && this.layout.revision === reply.layout.revision && this.tabOf(id)?.key === reply.pane.tab) {
        this.closePeek();
        this.closeFinder(false);
        this.focus(id, { content: true });
      }
      return true;
    } catch (error) {
      this.placeFailed(`Pane #${id} was not moved`, error);
      // The menu it was asked from is closed: the keyboard goes to no pane rather than to another one.
      if (document.activeElement === document.body) this.focusPage();
      return false;
    } finally {
      this.placing.splice(this.placing.indexOf(id), 1);
    }
  }

  /** Delete a tab as its menu showed it: `shown` is { instance, to, panes }. Its panes go to tab `to` and nothing is closed. */
  async deleteTab(tab, shown) {
    if (!this.tabs.includes(tab)) return;
    if (tab.draft) { // only this window knows it
      this.removeTab(tab, { content: false });
      this.tab?.button?.focus();
      return;
    }
    const label = T.tabLabel(tab);
    this.placing.push(...shown.panes);
    try {
      const { to, moved, layout } = await this.api.removeTab(tab.key, shown);
      const name = layout.tabs.find(each => each.id === to)?.label;
      // Still on the button the menu came from, or on the page if a listing took that away first.
      const onButton = [tab.button, this.tab?.page].includes(document.activeElement);
      this.takeLayout(layout);
      if (onButton) this.tab?.button?.focus();
      this.notify(`Deleted tab ${label}` + (moved.length ? `; ${moved.length} pane${moved.length === 1 ? '' : 's'} moved to ${name}.` : '.'), 'info');
    } catch (error) {
      this.placeFailed(`Tab ${label} was not deleted`, error);
    } finally {
      for (const id of shown.panes) this.placing.splice(this.placing.indexOf(id), 1);
    }
  }

  // ---- naming and ordering tabs (src/tabs.mjs rename, order) ----

  /**
   * Type a tab's name in place of its button (double-click, F2, its menu). Enter or leaving the
   * field renames it, Esc or an empty name leaves it as it is. Main keeps its name, and a draft has
   * none on the server yet. Lists meanwhile keep the field, its text and caret (renderTabs).
   */
  startRename(tab) {
    if (!tab?.button || tab.key === T.MAIN || tab.draft || !this.layout || this.outdated || !this.tabs.includes(tab)) return false;
    if (this.editing) this.endRename(this.editing, false, false);
    this.closeMenu();
    const label = T.tabLabel(tab);
    const input = el('input', { className: 'tab-edit', value: label, maxLength: 64, autocomplete: 'off', spellcheck: false });
    input.setAttribute('aria-label', `Rename tab ${label}`);
    const editing = { tab, input };
    this.editing = editing;
    // Its keys are its own: no pane, tab key or menu gesture of the strip hears them.
    input.addEventListener('keydown', event => {
      event.stopPropagation();
      if (event.key === 'Enter' || event.key === 'Escape') {
        event.preventDefault();
        this.endRename(editing, event.key === 'Enter', true);
      }
    });
    input.addEventListener('blur', () => this.endRename(editing, true, false));
    this.renderTabs();
    input.focus();
    input.select();
    return true;
  }

  /**
   * Close the name field; `save` renames the tab if the name is new and not empty; `back` gives the
   * keyboard to the tab. A new name kept by leaving the field gives it back too (R6), at once, so
   * the press that left the field still does what it does (a tab pressed is chosen, a button runs).
   */
  endRename(editing, save, back) {
    if (this.editing !== editing) return;
    const { tab, input } = editing;
    const name = save ? T.normalizeGroup(input.value) : null;
    this.dropEditor();
    const there = this.tabs.includes(tab);
    const renamed = Boolean(name && there && name !== tab.label);
    if ((back || renamed) && there) tab.button?.focus();
    if (renamed) this.renameTab(tab, name);
  }

  /**
   * The tab a click or contextmenu `event` is for, when that tab was pressed while a name was typed
   * and has since moved from under the pointer (the event comes to what is there now); else null.
   * A release more than 4 px from the press is the user's own, so it is left as it comes.
   */
  movedPress(event) {
    const press = this.strayPress;
    this.strayPress = null;
    if (!press || !this.tabs.includes(press.tab) || !press.tab.button?.isConnected) return null;
    if (Math.abs(event.clientX - press.x) > 4 || Math.abs(event.clientY - press.y) > 4) return null;
    return press.tab.button.contains(event.target) ? null : press.tab;
  }

  /** Take the name field away, sending nothing: its tab is drawn again in its place. */
  dropEditor() {
    const { input } = this.editing ?? {};
    this.editing = null;
    if (!input) return;
    this.renderTabs();
    input.remove();
  }

  async renameTab(tab, name) {
    const label = T.tabLabel(tab);
    try {
      const { layout } = await this.api.renameTab(tab.key, { instance: this.layout.instance, name });
      this.takeLayout(layout);
    } catch (error) {
      this.placeFailed(`Tab ${label} was not renamed`, error);
    }
  }

  /** Put tab `key` before tab `before`, or last (null): by ID, whatever changed since it was decided. */
  async orderTab(key, before) {
    const label = T.tabLabel(this.tabByKey(key) ?? { label: key });
    try {
      const { layout } = await this.api.orderTab(key, { instance: this.layout.instance, before });
      this.takeLayout(layout);
    } catch (error) {
      this.placeFailed(`Tab ${label} was not moved`, error);
    }
  }

  /** Where a tab is in the server's order: { main, draft, first, last } (lib/menus.js tabMenu). */
  tabPlace(tab) {
    const order = this.layout?.tabs.map(each => each.id) ?? [];
    const at = tab.draft ? -1 : order.indexOf(tab.key);
    return { main: tab.key === T.MAIN, draft: at < 0, first: at === 1, last: at === order.length - 1, at, order };
  }

  /** Move a tab one place left (-1) or right (1) of where it is now, as the server has it. */
  moveTabBy(tab, step) {
    const { main, draft, at, order } = this.tabPlace(tab);
    if (main || draft || (step < 0 && at <= 1) || (step > 0 && at >= order.length - 1)) return;
    this.orderTab(tab.key, step < 0 ? order[at - 1] : order[at + 2] ?? null);
  }

  placeFailed(what, error) {
    if (error?.status === 401) { this.authFailed(); return; }
    const why = {
      tab_gone: 'that tab is gone', stale_layout: 'its panes or its neighbour changed meanwhile; open its menu again',
      run_changed: 'it was restarted', instance_changed: 'Loom was restarted', main_tab: 'the main tab keeps its name and stays first',
    }[error?.reason] ?? error?.message;
    this.notify(`${what}: ${why}.`, 'warn');
    this.refresh();
  }

  /**
   * A layout that came with the reply to a change. Nothing to do when a listing brought it or a
   * newer one first. Panes it names that this window does not know yet, or no longer names, and
   * another server's layout, are for the next listing, asked for at once.
   */
  takeLayout(layout) {
    if (layout?.instance !== this.layout?.instance) { this.refresh(); return; }
    if (layout.revision > this.layout.revision) this.arrange(layout);
    const named = this.layout.tabs.flatMap(tab => tab.panes);
    if (named.some(id => !this.views.has(id) && !this.closed.has(id)) || [...this.views.keys()].some(id => !named.includes(id))) this.refresh();
  }

  /**
   * Make the tabs those of `layout`: their order, names and panes. Panes that stay keep their place
   * in this window's splits, new ones are placed aside, and a pane that moves keeps its terminal
   * and connection. The tab on screen and the keyboard stay where they are as long as they can:
   *   - the user's pane was moved away: its tab stays and the keyboard goes to the page;
   *   - the tab is gone: to where its panes went if it was deleted, else to the nearest tab on its
   *     left, or to main when changes in between were missed. The keyboard goes along only if what
   *     the user was typing in is on screen there.
   * `changed`: tabs to draw again in any case.
   */
  arrange(layout, changed = []) {
    const before = this.layout;
    this.layout = layout;
    const change = layout.lastChange?.revision === layout.revision && layout.revision === before.revision + 1 ? layout.lastChange : null;
    const missed = layout.revision > before.revision + 1;
    const viewed = this.tab;
    const chosen = viewed?.focused;
    const seen = L.ids(viewed?.tree);
    const order = this.tabs.map(tab => tab.key);
    const active = document.activeElement;
    const typed = [...this.views.values()].find(view => view.node.contains(active)) ?? null;
    const home = new Map(layout.tabs.flatMap(tab => tab.panes.filter(id => this.views.has(id)).map(id => [id, tab.id])));
    const deleted = change?.kind === 'delete' ? this.tabByKey(change.from) : null;
    // The deleted tab's splits go along as they are, if its panes are just the ones that moved.
    const whole = deleted && L.ids(deleted.tree).length === change.panes.length && change.panes.every(id => L.contains(deleted.tree, id) && home.get(id) === change.to)
      ? deleted.tree : null;

    // Out of the trees: what moved or went. A pane's scroll place goes along with it.
    const moved = new Map();
    const touched = new Set(changed);
    for (const tab of this.tabs) {
      for (const id of L.ids(tab.tree)) {
        if (home.get(id) === tab.key) continue;
        const view = this.views.get(id);
        if (view) moved.set(id, tab.viewports?.get(id) ?? view.term?.saveViewport());
        tab.tree = L.remove(tab.tree, id);
        if (tab.focused === id) { tab.focused = null; view?.setFocused(false); }
        touched.add(tab);
      }
    }

    // The tabs. A group the user typed and not used yet becomes the server's tab of that group once there is one.
    const tabs = layout.tabs.map(({ id, label, group, index }) => {
      const draft = index === 1 && group !== null && !this.tabByKey(id) ? this.tabs.find(tab => tab.draft && tab.group === group) : null;
      if (draft && this.activeKey === draft.key) this.activeKey = id;
      const tab = this.tabByKey(id) ?? draft ?? this.addTab({ key: id });
      if (!tab.button || draft) touched.add(tab);
      return Object.assign(tab, { key: id, label, group, index, draft: false });
    });
    const drafts = this.tabs.filter(tab => tab.draft);
    const gone = this.tabs.filter(tab => !tabs.includes(tab) && !tab.draft);
    // A name being typed for a tab that is gone goes with it, unsent.
    const unnamed = gone.includes(this.editing?.tab) ? this.editing.input : null;
    if (unnamed) this.editing = null;
    this.tabs = tabs;
    for (const draft of drafts) this.tabs.splice(T.insertAt(this.tabs, draft.group), 0, draft);

    // Into the trees: what came.
    for (const { id: key, panes } of layout.tabs) {
      const tab = this.tabByKey(key);
      const { tree } = tab;
      if (whole && key === change.to) {
        const box = this.root.getBoundingClientRect();
        tab.tree = tab.tree ? { dir: box.height > box.width ? 'down' : 'right', ratio: 0.5, a: tab.tree, b: whole } : whole;
      }
      tab.tree = L.reconcile(tab.tree, panes.filter(id => this.views.has(id)), (built, id) => this.placeAside(tab, id, built));
      if (tab.tree !== tree) touched.add(tab);
      // The tab on screen shows no choice the user did not make, unless it was empty.
      if (tab.focused == null && (tab !== viewed || !tree && !seen.length)) tab.focused = L.ids(tab.tree)[0] ?? null;
    }

    // The tab on screen.
    if (viewed && gone.includes(viewed)) {
      const left = order.slice(0, order.indexOf(viewed.key)).reverse().find(key => tabs.some(tab => tab.key === key));
      this.activeKey = (change?.kind === 'delete' ? change.to : missed ? null : left) ?? T.MAIN;
      touched.add(this.tab);
    }
    const here = this.tab;
    if (here !== viewed) for (const tab of this.tabs) tab.page.hidden = tab !== here;
    for (const tab of touched) if (this.tabs.includes(tab)) this.render(tab);
    if (here !== viewed) this.restoreViewports(here);
    for (const [id, viewport] of moved) {
      const tab = this.tabOf(id);
      if (tab === here) this.views.get(id).term?.restoreViewport(viewport);
      else if (tab && viewport !== undefined) (tab.viewports ??= new Map()).set(id, viewport);
    }
    const shown = new Set(L.ids(here.tree));
    for (const id of seen) if (!shown.has(id)) this.views.get(id)?.sleep();
    for (const id of shown) if (!seen.includes(id)) { this.views.get(id).scheduleFit(); this.views.get(id).wake(); }

    // The keyboard.
    const lost = node => node === unnamed || gone.some(tab => tab.page === node || tab.button?.contains(node));
    const menuGone = gone.includes(this.menuOwner?.tab);
    if (menuGone) this.closeMenu();
    if (typed && shown.has(typed.id)) {
      if (here.focused !== typed.id) {
        this.views.get(here.focused)?.setFocused(false);
        here.focused = typed.id;
        typed.setFocused(true);
      }
      if (document.activeElement !== active) active.focus({ preventScroll: true });
    } else if (menuGone || lost(active) || (typed && home.has(typed.id)) || (here !== viewed && active === document.body)) this.focusPage();
    for (const tab of gone) {
      tab.page.remove();
      tab.button?.remove();
    }
    unnamed?.remove();
    if ((this.dragging && !this.dragged()) || (this.tabDragging && !tabs.some(tab => tab.key === this.tabDragging.key))) this.endDrag();
    this.refreshPeers();
    this.renderTabs();
    this.persist();
    this.tellMoved(viewed, seen.filter(id => home.has(id) && home.get(id) !== viewed.key && !this.placing.includes(id)), { change, chosen });
  }

  /** One notice for the panes someone else moved out of the tab on screen, with a button to the one the user was in. */
  tellMoved(viewed, ids, { change, chosen }) {
    if (!ids.length) return;
    const who = !change ? null : change.by === 'human' ? 'Another window' : `Agent ${change.by}`;
    const views = ids.map(id => this.views.get(id));
    const names = T.paneNamesText(views.map(view => ({ name: `#${view.id} ${T.displayName(view.info)}` })), 3);
    const places = [...new Set(ids.map(id => T.tabLabel(this.tabOf(id))))].join(', ');
    const target = views.find(view => view.id === chosen) ?? views[0];
    const { run } = target.info;
    const text = change?.kind === 'delete' ? `${who} deleted tab ${T.tabLabel(viewed)}; ${names} moved to ${places}.`
      : who ? `${who} moved ${names} to tab ${places}.` : `${names} moved to tab ${places}.`;
    this.notify(text, 'info', {
      action: 'Show', run: () => {
        if (this.views.get(target.id)?.info.run === run) this.goTo(target.id);
        else this.notify(`Pane #${target.id} was closed or restarted.`, 'warn');
      },
    });
  }

  // ---- this window's own view of the tabs ----

  /** What this window, or for a new window the last one, saved for this server; null for another server's. */
  savedView() {
    const read = store => { try { return T.parseView(window[store].getItem(VIEW_KEY)); } catch { return null; } };
    const saved = read('sessionStorage') ?? read('localStorage');
    return saved?.instance === this.layout.instance ? saved : null;
  }

  persist() {
    if (!this.listed || !this.layout) return;
    const text = JSON.stringify(T.viewOf(this.layout.instance, this.tabs, this.activeKey));
    for (const store of ['sessionStorage', 'localStorage']) {
      try { window[store].setItem(VIEW_KEY, text); } catch { /* blocked or full: this page only */ }
    }
  }

  // ---- discovery ----

  start() {
    this.refresh();
  }

  refresh() {
    clearTimeout(this.listTimer);
    if (this.outdated) return Promise.resolve();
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
    let layout;
    let signals;
    try {
      ({ panes, layout, signals } = await this.api.snapshot());
      this.setOnline(true);
    } catch (error) {
      if (error?.status === 401) return this.authFailed();
      this.setOnline(false, error);
      return;
    }
    if (!layout) return this.tooOld();
    const restarted = !!this.layout && layout.instance !== this.layout.instance;
    if (restarted) this.startOver();
    // Read before a change this window knows of by now: nothing in it is used, or it would close
    // and move back what that change opened and moved.
    if (this.layout && layout.revision < this.layout.revision) { this.listAgain = true; return; }
    const firstList = !this.listed;
    this.listed = true;
    const live = panes.filter(p => Number.isSafeInteger(p?.id) && !this.closed.has(p.id));
    const liveIds = new Set(live.map(p => p.id));
    const went = [...this.views.keys()].filter(id => !liveIds.has(id)).map(id => this.drop(id, { keepTab: true }));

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
      // One this window is opening too: openPane puts it beside its base once its reply is here.
      this.views.set(info.id, new PaneView(info, this));
      fresh.push(info);
    }

    if (firstList) {
      this.restoreTabs(layout, { restarted });
      if (!live.length && !this.autoOpened) {
        this.autoOpened = true;
        this.openPane({ kind: 'shell' }, { dir: 'right' });
      }
    } else if (layout.revision > this.layout.revision || fresh.length || went.length) {
      // New panes go to their tab without moving the active pane or switching tabs.
      this.arrange(layout, went.filter(Boolean));
      for (const info of fresh) {
        // A new pane that also carries a new show request gets one notice, the show notice.
        if (info.createdBy !== 'agent' || this.newReveal(info)) continue;
        const tab = this.tabOf(info.id);
        const where = tab === this.tab ? '' : ` in tab ${T.tabLabel(tab)}`;
        const by = T.creatorName(info);
        this.notify(`${by === 'agent' ? 'Agent' : 'Agent ' + by} opened pane #${info.id} ${T.displayName(info)} (${info.kind})${where}.`, 'info', {
          action: 'Show', run: () => this.goTo(info.id),
        });
      }
    } else if (renamed) this.refreshPeers();
    this.reactToReveals(live, signals, firstList, new Set(fresh.map(info => info.id)));
    this.inputChanged({ baseline: firstList });
    this.reactToSizes(live, layout, firstList);
  }

  // ---- size requests (loom resize) ----

  /** The requests new to this window, applied in seq order once no divider is held (lib/size.js). */
  reactToSizes(live, layout, baseline) {
    const { requests, seen } = Z.planSizes(live, layout.tabs, { seen: this.sizeSeen, baseline });
    this.sizeSeen = seen;
    this.sizeWaiting.push(...requests);
    this.applySizes();
  }

  /** Apply the waiting requests, unless the user is dragging a divider: then when they let go. */
  applySizes() {
    if (this.root.dataset.resizing !== undefined || !this.sizeWaiting.length) return;
    const waiting = this.sizeWaiting;
    this.sizeWaiting = [];
    for (const request of waiting) this.applySize(request);
    this.persist();
  }

  /**
   * One request, to this window's split of the tab named or holding the pane, whether it is on
   * screen or not. Only ratios change: no tab switch, focus move or new terminal.
   */
  applySize(request) {
    if (request.kind === 'tab') {
      const tab = this.tabByKey(request.tab);
      if (!tab) return;
      tab.tree = L.even(tab.tree);
      for (const box of tab.page.querySelectorAll('.split')) this.sizeSplit(tab, box.dataset.path, box);
      this.sizeNotice(request.by, Z.sizeText(request, { label: T.tabLabel(tab) }));
      return;
    }
    const tab = this.tabOf(request.id);
    const view = this.views.get(request.id);
    if (!tab || !view || view.info.run !== request.run) return;
    const applied = [];
    const missed = [];
    for (const axis of Z.AXES) {
      if (request[axis] === undefined) continue;
      // The split beside the pane is solved against the splits above it as they are drawn; only
      // that one changes, and the others keep what was saved.
      const { path, ratio } = L.sizeTo(this.drawnTree(tab), request.id, axis === 'width' ? 'right' : 'down', request[axis] / 100);
      if (path === null) { missed.push(axis); continue; }
      tab.tree = L.setRatio(tab.tree, path, ratio);
      this.sizeSplit(tab, path);
      applied.push(axis);
    }
    const where = tab.key === this.activeKey ? null : T.tabLabel(tab);
    this.sizeNotice(request.by, Z.sizeText(request, { name: T.displayName(view.info), applied, missed, where }));
  }

  /**
   * A tab's tree with the ratios its splits are drawn at now: on the tab on screen, as laid out
   * (drawnRatio), which a divider moved since may have left outside the pixel limits; a hidden tab
   * is drawn at the ratios saved.
   */
  drawnTree(tab) {
    if (tab.key !== this.activeKey) return tab.tree;
    let tree = tab.tree;
    for (const box of tab.page.querySelectorAll('.split')) {
      const node = L.nodeAt(tree, box.dataset.path);
      if (!node || Object.hasOwn(node, 'pane')) continue;
      tree = L.setRatio(tree, box.dataset.path, this.drawnRatio(box, node.dir === 'right', node.ratio));
    }
    return tree;
  }

  /**
   * The share of a split its first side has on screen: by the layout when there is one, else by
   * the size applyRatio gave it, else the saved ratio within the pixel limits.
   */
  drawnRatio(box, across, saved) {
    const first = box.children[0];
    const span = (across ? box.clientWidth : box.clientHeight) - DIVIDER_PX;
    const laid = first ? first.getBoundingClientRect()[across ? 'width' : 'height'] : 0;
    if (span > 0 && laid > 0) return laid / span;
    const styled = Number(/calc\(([\d.]+)%/.exec(first?.style.flex ?? '')?.[1]);
    return Number.isFinite(styled) ? styled / 100 : this.limitRatio(box, across, saved);
  }

  /**
   * Draw one split of a tab at its new ratio, as a divider does: held within the pixel limits on
   * the tab on screen (and kept so in the tree); a hidden tab keeps the ratio itself (clampAll).
   */
  sizeSplit(tab, path, box = [...tab.page.querySelectorAll('.split')].find(node => node.dataset.path === path)) {
    const node = L.nodeAt(tab.tree, path);
    if (!node || Object.hasOwn(node, 'pane')) return;
    let { ratio } = node;
    if (box && tab.key === this.activeKey) {
      ratio = this.limitRatio(box, node.dir === 'right', ratio);
      tab.tree = L.setRatio(tab.tree, path, ratio);
    }
    if (!box) return;
    applyRatio(box, ratio);
    // Its own divider, between its two sides; a split inside one side has its own.
    box.children[1]?.setAttribute('aria-valuenow', String(Math.round(ratio * 100)));
  }

  /**
   * An agent's short notice: it goes by itself after SIZE_NOTICE_MS or with its ×. The agent's
   * next one writes over it while it is there, and lasts from then.
   */
  sizeNotice(by, text) {
    let entry = this.sizeNotices.get(by);
    if (entry?.item.isConnected) {
      clearTimeout(entry.timer);
      entry.text.textContent = text;
    } else {
      const item = el('div', { className: 'notice info size' });
      entry = { item, text: el('span', { textContent: text }), timer: 0 };
      const dismiss = el('button', { type: 'button', textContent: '×', className: 'dismiss' });
      dismiss.setAttribute('aria-label', 'Dismiss');
      dismiss.addEventListener('click', () => item.remove());
      item.append(entry.text, dismiss);
      this.sizeNotices.set(by, entry);
      this.addNotice(item);
    }
    const shown = entry;
    shown.timer = setTimeout(() => {
      shown.item.remove();
      if (this.sizeNotices.get(by) === shown) this.sizeNotices.delete(by);
    }, SIZE_NOTICE_MS);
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

  // ---- show requests and signals ----

  newReveal(info) {
    return Number.isSafeInteger(info.reveal?.seq) && this.revealSeen.get(info.id) !== `${info.run}:${info.reveal.seq}`;
  }

  /** Notices and badges for the new requests, and for panes that closed or restarted since (lib/reveal.js). */
  reactToReveals(live, signals, baseline, freshIds) {
    const { requests, seen } = R.planReveals(live, { seen: this.revealSeen, baseline });
    this.revealSeen = seen;
    const told = R.planSignals(signals, { after: this.signalSeen, baseline });
    this.signalSeen = told.after;
    const front = this.inFront();
    // A signal about the pane the user is in, with Loom in front, says nothing new.
    const known = [...requests.filter(request => this.views.has(request.id)),
      ...told.requests.map(request => (front && request.id !== null && request.id === this.focusedId ? { ...request, seen: true } : request))]
      .sort((a, b) => a.seq - b.seq);
    if (!front) for (const request of told.requests) this.alertSignal(request);
    const opened = id => freshIds.has(id) ? ' (just opened)' : '';
    const result = R.pollShows({ list: this.showList, badges: this.showBadges }, known, this.currentInfos(), MAX_SHOW_NOTICES);
    this.showList = result.list;
    this.showBadges = result.badges;
    for (const request of result.dropped) this.removeNoticeItem(R.noticeKey(request));
    for (const request of result.added) {
      if (request.state) { this.showNotice(request, R.signalLine(request, this.placeOf(request))); continue; }
      const tab = this.tabOf(request.id);
      this.showNotice(request, `Agent ${request.by} asks you to look at #${request.id} ${T.displayName(this.views.get(request.id).info)}${opened(request.id)}`
        + (tab && tab.key !== this.activeKey ? ` in tab ${T.tabLabel(tab)}.` : '.'));
    }
    for (const request of result.closed) this.markClosed(R.noticeKey(request));
  }

  /** The user looks at this window, as far as the browser knows. */
  inFront() { return !document.hidden && (document.hasFocus?.() ?? true); }

  /** The user is in a pane: its badges are answered. The notices stay until used or dismissed. */
  visited(id) {
    if (!this.inFront()) return;
    const answered = [...this.showBadges].filter(([, entry]) => entry.id === id);
    if (!answered.length) return;
    for (const [badge] of answered) this.showBadges.delete(badge);
    this.renderTabs();
    this.renderSidebar();
  }

  /** Where a signal is about: "#3 fw-build", with its tab when that is not the one on screen; '' for no pane. */
  placeOf(request) {
    if (request.id === null) return '';
    const view = this.views.get(request.id);
    if (view?.info.run !== request.run) return `#${request.id}`;
    const tab = this.tabOf(request.id);
    return `#${request.id} ${T.displayName(view.info)}${tab && tab.key !== this.activeKey ? ` in tab ${T.tabLabel(tab)}` : ''}`;
  }

  alertSignal(request) {
    this.alerts.send({
      title: 'Loom', body: R.signalLine(request, this.placeOf(request)), tag: `loom-${this.layout.instance}-${request.seq}`,
      onClick: () => { if (request.id !== null && R.showState(this.currentInfos(), request) === 'ok') this.goTo(request.id); },
    });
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
    if (request.state) item.dataset.signal = request.state;
    const button = el('button', { type: 'button', textContent: 'Show' });
    const dismiss = el('button', { type: 'button', textContent: '×', className: 'dismiss' });
    dismiss.setAttribute('aria-label', 'Dismiss');
    item.append(el('span', { textContent: text }), ...(request.id === null ? [] : [button]), dismiss);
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

  /**
   * First listing of a server: its tabs, with the splits, active tab and focused panes this window
   * saved for it. `restarted`: the page was open before this server, so what the user is typing
   * was meant for another pane and reaches none here.
   */
  restoreTabs(layout, { restarted = false } = {}) {
    this.layout = layout;
    const saved = this.savedView();
    for (const { id: key, label, group, index, panes } of layout.tabs) {
      const tab = this.addTab({ key, label, group, index });
      const own = saved?.tabs.get(key);
      tab.tree = L.reconcile(own?.tree ?? null, panes.filter(id => this.views.has(id)), (built, id) => this.placeAside(tab, id, built));
      tab.focused = L.contains(tab.tree, own?.focused) ? own.focused : L.ids(tab.tree)[0] ?? null;
    }
    this.activeKey = this.tabByKey(saved?.active) ? saved.active : T.MAIN;
    for (const tab of this.tabs) {
      tab.page.hidden = tab.key !== this.activeKey;
      this.render(tab);
    }
    for (const view of this.members(this.tab)) view.wake();
    if (!restarted) this.views.get(this.tab.focused)?.focusContent();
    else if (document.activeElement === document.body) this.focusPage();
  }

  /** Another run of the server answers now: nothing of the earlier one is left here, its pane numbers included. */
  startOver() {
    this.closeMenu();
    this.endDrag();
    this.dropEditor();
    for (const view of this.views.values()) view.dispose();
    for (const tab of this.tabs) {
      tab.page.remove();
      tab.button?.remove();
    }
    for (const key of [...this.showNotices.keys()]) this.removeNoticeItem(key);
    for (const key of [...this.inputNotices.keys()]) this.removeInputNotice(key);
    for (const kept of [this.views, this.closed, this.specs, this.revealSeen, this.showBadges, this.inputSeen, this.menuRuns, this.sizeSeen]) kept.clear();
    this.showList = [];
    this.signalSeen = 0;
    this.sizeWaiting = [];
    this.tabs = [];
    this.layout = null;
    this.listed = false;
    this.autoOpened = true; // a pane opens by itself only when the page does
  }

  /** The server has no tabs: an older Loom. Only that is said; no pane is drawn and nothing is sent. */
  tooOld() {
    this.outdated = true;
    this.closeMenu();
    for (const view of this.views.values()) { view.poller.stop(); view.docView?.stop(); }
    showAuth('This Loom server is older than this page; restart Loom.');
  }

  /** Place a pane the user didn't ask for: split the roomiest pane other than the active one. */
  placeAside(tab, id, tree = tab.tree) {
    if (!tree) return L.leaf(id);
    const box = this.root.getBoundingClientRect();
    const aspect = box.height > 0 ? box.width / box.height : 1.6;
    const roomy = L.roomiest(tree, aspect, tab.focused);
    return L.split(tree, roomy.id, id, roomy.dir);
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
   * Open a pane in the active tab (or, for a reopen, in the replaced pane's tab), beside `base`;
   * if that tab is gone by then, the server opens nothing. In a group tab the request carries that
   * tab's group label, which is all a draft has. `takeInput` is set only when the user expressly
   * asked for a terminal (toolbar, shortcut, reopen): that click is the human's explicit take.
   * Auto-opened panes stay free.
   */
  async openPane(spec, { base, dir = 'right', replace = null, takeInput = false } = {}) {
    const problem = validateSpec(spec);
    if (problem) {
      this.notify(problem, 'warn');
      $('#target').focus();
      return null;
    }
    const old = replace == null ? null : this.views.get(replace);
    const tab = (old ? this.tabOf(replace) : null) ?? this.tab;
    if (!tab || !this.layout || this.outdated) {
      this.notify('Still connecting to the Loom server; try again in a moment.', 'warn');
      return null;
    }
    if (base === undefined) base = tab.focused;
    const group = T.normalizeGroup(old?.info.group) ?? tab.group;
    const { instance } = this.layout;
    const expect = old && { instance, run: old.info.run, tab: tab.key };
    const placement = tab.draft ? {} : { placement: { instance, tab: tab.key } };
    const size = this.estimateSize(base, replace ? null : dir);
    let info;
    let layout;
    try {
      ({ pane: info, layout } = await this.api.open({ ...spec, ...(group ? { group } : {}), ...placement, ...size }));
    } catch (error) {
      if (error?.status === 401) return this.authFailed();
      const why = { tab_gone: `tab ${T.tabLabel(tab)} is gone`, instance_changed: 'Loom was restarted' }[error?.reason] ?? error.message;
      this.notify(`Could not open ${spec.kind}${spec.target ? ' ' + spec.target : ''}: ${why}`, 'error');
      if (error?.reason) this.refresh();
      return null;
    }
    // The name was for this pane: the next one starts unnamed.
    if (spec.name && $('#pane-name').value.trim() === spec.name) $('#pane-name').value = '';
    if (!this.takeOpened(info, layout)) return info;
    this.specs.set(info.id, spec);
    // Beside its base, unless either has been moved since.
    const at = this.tabOf(info.id);
    const here = at.key === info.tab;
    const beside = replace ?? base;
    if (here && beside !== info.id && L.contains(at.tree, beside)) {
      at.tree = L.split(L.remove(at.tree, info.id), beside, info.id, replace == null ? dir : 'right');
      if (replace != null) at.tree = L.swap(at.tree, replace, info.id);
      this.render(at);
    }
    if (expect && !await this.close(replace, { confirmRunning: false, expect })) {
      this.notify(`Opened pane #${info.id}; pane #${replace} was kept.`, 'warn');
    }
    if (here) this.focus(info.id, { content: true });
    if (takeInput && takesInput(info.kind)) this.takeWhenRunning(info.id);
    return info;
  }

  /**
   * A pane this window opened, with the layout its reply came with. A listing may have brought it
   * first, or already dropped it again. Returns whether it is shown here now.
   */
  takeOpened(info, layout) {
    const same = layout.instance === this.layout?.instance;
    const newest = same && layout.revision < this.layout.revision ? this.layout : layout;
    const known = this.views.get(info.id);
    if (same && !known && newest.tabs.some(tab => tab.panes.includes(info.id))) {
      this.views.set(info.id, new PaneView(info, this));
      this.arrange(newest);
    }
    this.takeLayout(layout);
    return same && this.views.get(info.id)?.info.run === info.run && !!this.tabOf(info.id);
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

  /** Returns whether the pane is closed. `expect` ({ instance, run, tab }): only if it is still that run, in that tab. */
  async close(id, { confirmRunning = true, fromList = false, expect } = {}) {
    const view = this.views.get(id);
    if (!view) return true;
    // A document pane closes without a question, except from the pane list: it only stops watching its file.
    const question = closeQuestion(view.info, { fromList });
    if (confirmRunning && question && !window.confirm(question)) return false;
    try {
      await this.api.close(id, expect);
    } catch (error) {
      if (error?.status === 401) { this.authFailed(); return false; }
      if (error?.status !== 404) {
        this.notify(`Could not close #${id}: ${error.message}`, 'error');
        if (error?.status === 409) this.refresh();
        return false;
      }
    }
    if (this.views.get(id) !== view) return true; // a listing dropped it meanwhile
    this.closed.add(id);
    const tab = this.drop(id);
    if (tab) this.render(tab);
    return true;
  }

  /** Forget a pane. Returns its tab, or null when the tab went away with it; `keepTab`: arrange decides about the tab. */
  drop(id, { keepTab = false } = {}) {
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
        // Nor does it go after a pane that moved away in the same listing.
        if (target != null && tab.key === this.activeKey) {
          queueMicrotask(() => { if (this.tab === tab && L.contains(tab.tree, target)) this.focus(target, { content: !this.finder }); });
        }
      }
    }
    this.views.delete(id);
    this.specs.delete(id);
    view?.dispose();
    if (this.menu && this.menuOwner?.id === id) this.closeMenu('gone');
    if (!keepTab && tab && !tab.tree && tab.key !== T.MAIN && !tab.draft) {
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
    this.visited(id);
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
          textContent: tab.key === T.MAIN ? 'No panes. Open one from the toolbar.' : `No panes in ${T.tabLabel(tab)}. `
            + (tab.group === null ? 'Open one from the toolbar, or move one here.' : `A pane opened from the toolbar here joins group “${tab.group}”.`),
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

  /** The tabs a pane of `tab` can move to: the others, then a new one. */
  otherTabs(tab) {
    return [...this.tabs.filter(other => other !== tab).map(other => ({ key: other.key, label: T.tabName(other, this.tabs), tab: other })),
      { key: T.NEW, label: 'a new tab' }];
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
      this.heldDivider = bar;
    });
    bar.addEventListener('pointermove', event => {
      if (!bar.hasPointerCapture(event.pointerId)) return;
      const rect = box.getBoundingClientRect();
      const offset = across ? event.clientX - rect.left : event.clientY - rect.top;
      apply((offset - DIVIDER_PX / 2) / Math.max(1, span()));
    });
    bar.addEventListener('lostpointercapture', () => {
      delete bar.dataset.dragging;
      this.endResize();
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

  /**
   * A divider drag is over: the split is saved and the agents' size requests that came during it
   * apply now, to the split as it is now.
   */
  endResize() {
    this.heldDivider = null;
    delete this.root.dataset.resizing;
    this.persist();
    this.applySizes();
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
    // A tab whose name is being typed shows the field in place of its button.
    const field = this.editing?.input;
    const nodes = this.tabs.map(tab => { const button = this.renderTab(tab); return tab === this.editing?.tab ? field : button; });
    const current = [...this.tabBar.children];
    if (current.length !== nodes.length || current.some((node, i) => node !== nodes[i])) {
      if (field?.parentNode === this.tabBar) {
        // The others go around the field, which stays put: it keeps its text, caret and the keyboard (R5).
        const at = nodes.indexOf(field);
        for (const node of nodes.slice(0, at)) this.tabBar.insertBefore(node, field);
        for (const node of nodes.slice(at + 1)) this.tabBar.append(node);
        for (const node of current) if (!nodes.includes(node)) node.remove();
      } else {
        // Only what changed moves: a tab being pressed stays in the page, so its click still comes
        // (a press on a tab that ends a name field redraws the strip between mousedown and click).
        for (const node of current) if (!nodes.includes(node)) node.remove();
        nodes.forEach((node, i) => {
          const at = this.tabBar.children[i];
          if (at === node) return;
          if (at) this.tabBar.insertBefore(node, at); else this.tabBar.append(node);
        });
      }
      if (focusedTab?.isConnected && document.activeElement !== focusedTab) focusedTab.focus();
    }
    this.revealActive();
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
      button.addEventListener('dblclick', () => this.startRename(tab));
      button.addEventListener('dragstart', event => this.startTabDrag(tab, event));
      // A dragged tab first: its drop ends the drag a pane's would end too.
      this.tabDropPlace(button, () => tab.key);
      this.dropPlace(button, () => tab.key);
      tab.button = button;
    }
    const active = tab.key === this.activeKey;
    tab.button.draggable = tab.key !== T.MAIN && !tab.draft;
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
    // Panes of this tab with an unanswered show request or signal; a badge follows its pane to another tab.
    const asked = R.badgeMarks([...this.showBadges.values()].filter(entry => L.contains(tab.tree, entry.id)));
    parts.show.textContent = asked.text;
    parts.show.hidden = !asked.state;
    parts.show.dataset.signal = asked.state ?? '';
    const members = this.members(tab).map(view => view.info);
    const details = [`${label}: ${summary.count} pane${summary.count === 1 ? '' : 's'}`];
    if (members.length) details.push(T.paneNamesText(members));
    if (tab.group !== null) details.push(`group “${tab.group}”`);
    if (summary.owners.length) details.push(`input held by ${summary.owners.join(', ')}`);
    details.push(...SH.tabNotes(members));
    if (summary.watchers.length) details.push(`watched by ${summary.watchers.join(', ')}`);
    details.push(...asked.details);
    button.title = details.join(' · ') + (tab.key === T.MAIN || tab.draft ? '' : '\nDouble-click or F2 to rename; drag to reorder') + '\nRight-click for tab actions';
    button.setAttribute('aria-label', details.join(', '));
    return button;
  }

  /**
   * Keep the tab on screen in view when the strip scrolls (U-J): once it is chosen, moves, is
   * renamed or tabs come or go, and with `force` (the window resized), not on every listing.
   */
  revealActive(force = false) {
    const tab = this.tab;
    if (!tab?.button?.isConnected) return;
    const mark = [tab.key, this.tabs.indexOf(tab), tab.label, this.tabs.length].join('\n');
    if (!force && mark === this.revealed) return;
    this.revealed = mark;
    tab.button.scrollIntoView({ inline: 'nearest', block: 'nearest' });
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
    window.addEventListener('focus', () => this.visited(this.focusedId)); // back in Loom, in the pane they left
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
      // A tab pressed beside a name field that went away is the tab of this menu (bindTabs).
      const target = this.movedPress(event)?.button ?? event.target;
      if (this.menuPlace(target)?.open(at, target)) event.preventDefault();
    });
  }

  /**
   * The menu an element belongs to: { open(at, target), terminal }, or null where the browser's own
   * stays. `open` returns whether a menu opened; if not, the browser's stays there too.
   */
  menuPlace(target) {
    if (this.unauthorized || this.outdated || !target?.closest) return null;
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
    const shown = this.deletion(tab);
    return this.showMenu({ tab }, {
      label: `Tab ${T.tabLabel(tab)} actions`, at, anchor: tab.button, opener: () => tab.button, restoreFocus: back,
      items: M.tabMenu(views.length, closing, shown.to ? { panes: shown.panes.length, to: shown.label } : { main: tab.key === T.MAIN, panes: 0 }, this.tabPlace(tab)),
      onSelect: ({ id }) => {
        back();
        if (id === 'deleteTab') this.deleteTab(tab, shown);
        else if (id === 'renameTab') this.startRename(tab);
        else if (id === 'moveTabLeft' || id === 'moveTabRight') this.moveTabBy(tab, id === 'moveTabLeft' ? -1 : 1);
        else this.closeFinished(tab);
      },
    });
  }

  /** What deleting a tab does now: { instance, panes, to, label }, its panes and the tab they go to. No `to` for main and a draft. */
  deletion(tab) {
    if (tab.key === T.MAIN || tab.draft) return {};
    const left = this.tabs.slice(0, this.tabs.indexOf(tab)).findLast(each => !each.draft);
    const panes = this.layout.tabs.find(each => each.id === tab.key)?.panes.filter(id => !this.closed.has(id)) ?? [];
    return { instance: this.layout.instance, panes, to: left.key, label: T.tabName(left, this.tabs) };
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
    const moves = this.movesOf(view);
    if (area === 'term' || area === 'capture') {
      // xterm has put its helper textarea under the pointer for the browser's menu.
      view.term.settleHelper();
      const screen = { ...state, moves, selection: view.term.selection(), alternate: view.term.fullScreen };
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
        items: M.logMenu({ ...about, moves }),
      });
    }
    if (area === 'doc') {
      const { docView } = view;
      const about = docView.menuAbout(from, { byKey: !at });
      return this.openPaneItems(view, {
        label: `Pane ${id} document actions`, at: at ?? (about.link ? null : cornerOf(docView.body)), anchor: about.link?.anchor, opener: () => docView.body, from, back,
        items: M.docMenu(info, { ...about, current, moves }),
      });
    }
    if (area === 'head') {
      return this.openPaneItems(view, {
        label: `Pane ${id} actions`, at, anchor: from, opener: () => view.titleEl, from, back,
        items: M.headMenu(info, { ...state, logShown: view.logView.visible, moves }),
      });
    }
    return this.openPaneItems(view, { label: `Pane ${id} ended actions`, at, anchor: from, opener: () => view.ended, from, back, items: M.endedMenu(info, { canReopen: this.canReopen(id), moves }) });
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
      return this.showMenu({}, {
        label: `Group ${item.group.label} actions`, at, anchor: anchor.querySelector('.side-group'), restoreFocus: back,
        items: M.groupMenu(this.side.collapsed.has(item.key)),
        onSelect: ({ on }) => {
          // Its last pane may have closed meanwhile.
          if (this.side.groups.some(group => group.key === item.key)) this.toggleGroup(item.key, on);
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
    } else if (action === 'tab' && (!target || this.tabs.includes(target))) {
      this.closePeek();
      this.closeFinder(false);
      this.moveToTab(id, target ? target.key : T.NEW);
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
   * Each is checked again (same tab and run, still finished), by the server too, then closed the
   * way the × button does.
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
        await this.api.close(info.id, { instance: this.layout.instance, run: info.run, tab: tab.key });
      } catch (error) {
        if (error?.status === 401) return this.authFailed();
        if (error?.status === 409) { failed.push(`#${info.id} changed, kept`); this.refresh(); continue; }
        if (error?.status !== 404) { failed.push(`#${info.id}: ${error.message}`); continue; }
      }
      if (this.views.get(info.id)?.info.run !== info.run) { closed += 1; continue; } // a listing dropped it meanwhile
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
    this.syncAlerts();
    $('#alerts').addEventListener('click', async () => {
      if (await this.alerts.toggle() === 'denied') {
        this.notify('The browser does not allow notifications from Loom; allow them for this address in its site settings, then press the button again.', 'warn');
      }
      this.syncAlerts();
    });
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

  /** The alerts button: shown where alerts can work, pressed while they are on. */
  syncAlerts() {
    const button = $('#alerts');
    const { on, mode } = this.alerts;
    button.hidden = !mode;
    button.textContent = on ? '🔔' : '🔕';
    button.setAttribute('aria-pressed', String(on));
    button.title = `Alerts ${on ? 'on' : 'off'}: a system notification when an agent is done, failed or needs you while Loom is not in front`;
  }

  /**
   * Tab strip keys (arrows, Home/End move between tabs; Enter enters the pane; F2 renames), naming
   * a new tab, and the strip's own sideways scrolling (U-J): a vertical wheel turns into it, and a
   * pane or tab dragged near either end scrolls it.
   */
  bindTabs() {
    // A tab pressed while a name is typed: leaving the field redraws the strip, and the field is
    // wider than its tab, so the pressed tab can move from under a pointer that stays put. The
    // click or menu of that press is still the pressed tab's (movedPress); a pointer that moved
    // away before the release asks for nothing, as for any press.
    window.addEventListener('pointerdown', () => { this.strayPress = null; }, true);
    window.addEventListener('keydown', () => { this.strayPress = null; }, true);
    window.addEventListener('pointercancel', () => { this.strayPress = null; }, true);
    this.tabBar.addEventListener('pointerdown', event => {
      const tab = this.editing && this.tabs.find(each => each.button?.contains(event.target));
      if (tab) this.strayPress = { tab, x: event.clientX, y: event.clientY };
    }, true);
    document.addEventListener('click', event => {
      const tab = this.movedPress(event);
      if (!tab) return;
      event.stopPropagation();
      this.activate(tab.key, { content: true });
    }, true);
    this.tabBar.addEventListener('keydown', event => {
      const at = this.tabs.findIndex(tab => tab.button === event.target);
      if (at < 0) return;
      let next = null;
      if (event.key === 'F2' && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
        event.preventDefault();
        this.startRename(this.tabs[at]);
        return;
      }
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
    const bar = this.tabBar;
    const scrolls = () => bar.scrollWidth > bar.clientWidth;
    bar.addEventListener('wheel', event => {
      if (!scrolls() || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      event.preventDefault();
      bar.scrollLeft += event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
    }, { passive: false });
    // Captured: a tab or + under the pointer takes the drag event for itself.
    bar.addEventListener('dragover', event => {
      if ((this.dragged() == null && !this.tabDragging) || !scrolls()) return;
      const r = bar.getBoundingClientRect();
      const edge = Math.min(40, r.width / 4);
      if (event.clientX < r.left + edge) bar.scrollLeft -= 12;
      else if (event.clientX > r.right - edge) bar.scrollLeft += 12;
    }, true);
    window.addEventListener('resize', () => this.revealActive(true));
    const add = $('#new-tab');
    const name = $('#new-tab-name');
    const finish = commit => {
      const group = commit ? T.normalizeGroup(name.value) : null;
      name.value = '';
      name.hidden = true;
      add.hidden = false;
      if (!group) { if (commit) add.focus(); return; }
      let tab = this.tabs.find(each => each.group === group && each.index === 1);
      if (!tab && !this.layout) return; // still connecting
      if (!tab) {
        tab = this.addTab({ key: 'draft:' + group, group, draft: true }, T.insertAt(this.tabs, group));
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
      // A tab name being typed keeps its keys: no workspace command acts on a pane meanwhile.
      if (this.editing && event.target === this.editing.input) return;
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

  /** IME composition, and the window hidden or shown again. */
  bindActivity() {
    window.addEventListener('compositionstart', () => { this.composing = true; }, true);
    window.addEventListener('compositionend', () => { this.composing = false; }, true);
    // A divider drawn again while it is dragged (the tab changed) loses the pointer without an
    // event of its own: the browser tells the document. The drag is over when the press ends.
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      document.addEventListener(type, () => {
        if (this.heldDivider && !this.heldDivider.isConnected) this.endResize();
      }, true);
    }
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
   * A place outside the panes that takes a dragged one: `key()` is the tab it moves to, or T.NEW.
   * Only a pane dragged in this window counts, not a file, text or another window's, and not in
   * its own tab.
   */
  dropPlace(node, key) {
    const taken = () => {
      const id = this.dragged();
      return id != null && this.tabOf(id)?.key !== key() ? id : null;
    };
    node.addEventListener('dragover', event => {
      if (taken() == null) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = 'move';
      node.dataset.drop = '';
    });
    node.addEventListener('dragleave', event => { if (!node.contains(event.relatedTarget)) delete node.dataset.drop; });
    node.addEventListener('drop', event => {
      const id = taken();
      this.endDrag();
      if (id == null) return;
      event.preventDefault();
      event.stopPropagation();
      this.moveToTab(id, key());
    });
  }

  /** A tab's own drag (R7): not main, a draft or a tab whose name is being typed. It carries its own type, never a pane's. */
  startTabDrag(tab, event) {
    if (tab.key === T.MAIN || tab.draft || !this.layout || this.editing?.tab === tab || !this.tabs.includes(tab)) { event.preventDefault(); return; }
    this.endDrag();
    this.tabDragging = { key: tab.key, instance: this.layout.instance };
    event.dataTransfer.setData('text/x-loom-tab', tab.key);
    event.dataTransfer.effectAllowed = 'move';
    tab.button.dataset.dragging = '';
  }

  /**
   * A place a tab dragged in this window can be dropped: a tab (on its left half it goes before
   * it, on its right half after it) or + and the space beside it (`key()` null: the end). Where it
   * cannot go, or already is, the drop is not taken. What is sent is the tab it goes before, by ID,
   * as the server has the tabs at the drop.
   */
  tabDropPlace(node, key) {
    const where = event => {
      const dragged = this.tabDragging;
      if (!dragged || dragged.instance !== this.layout?.instance) return null;
      const target = key();
      const r = node.getBoundingClientRect();
      const after = target === null || event.clientX >= r.left + r.width / 2;
      const drop = T.tabDrop(this.layout.tabs.map(tab => tab.id), dragged.key, target, after);
      return drop && !drop.same ? { before: drop.before, mark: target === null ? 'end' : after ? 'after' : 'before' } : null;
    };
    node.addEventListener('dragover', event => {
      if (!this.tabDragging) return;
      const drop = where(event);
      if (!drop) { delete node.dataset.tabDrop; return; }
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = 'move';
      node.dataset.tabDrop = drop.mark;
    });
    node.addEventListener('dragleave', event => { if (!node.contains(event.relatedTarget)) delete node.dataset.tabDrop; });
    node.addEventListener('drop', event => {
      const dragged = this.tabDragging;
      if (!dragged) return;
      const drop = where(event);
      this.endDrag();
      if (!drop) return;
      event.preventDefault();
      event.stopPropagation();
      this.orderTab(dragged.key, drop.before);
    });
  }

  /** The pane being dragged, while it is still the run its grip was taken on; else null. */
  dragged() {
    return this.dragging && this.views.get(this.dragging.id)?.info.run === this.dragging.run ? this.dragging.id : null;
  }

  endDrag() {
    this.dragging = null;
    this.tabDragging = null;
    for (const node of document.querySelectorAll('[data-dragging]')) if (node.classList.contains('pane') || node.classList.contains('tab')) delete node.dataset.dragging;
    for (const node of document.querySelectorAll('#layout [data-drop], .topbar [data-drop]')) delete node.dataset.drop;
    for (const node of document.querySelectorAll('.topbar [data-tab-drop]')) delete node.dataset.tabDrop;
  }

  /**
   * Drag a pane by its header: drop in the centre swaps, near an edge docks beside, dropping on
   * another tab moves it there, and on + or the space beside it to a new tab.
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
    const clear = () => { for (const n of document.querySelectorAll('#layout [data-drop]')) delete n.dataset.drop; };
    this.root.addEventListener('dragstart', event => {
      const pane = event.target.closest?.('.phead')?.closest('.pane');
      const view = this.views.get(Number(pane?.dataset.pane));
      if (!view) return;
      this.dragging = { id: view.id, run: view.info.run };
      event.dataTransfer.setData('text/x-loom-pane', String(view.id));
      event.dataTransfer.effectAllowed = 'move';
      pane.dataset.dragging = '';
    });
    // On the window: the pane may be in another tab by then. A drag's end that a removed header never
    // sends is made up for by the next press.
    window.addEventListener('dragend', () => this.endDrag());
    window.addEventListener('pointerdown', () => { if (this.dragging || this.tabDragging) this.endDrag(); }, true);
    for (const end of ['#new-tab', '#grow']) {
      this.tabDropPlace($(end), () => null);
      this.dropPlace($(end), () => T.NEW);
    }
    this.root.addEventListener('dragover', event => {
      const pane = event.target.closest?.('.pane');
      if (this.dragged() == null || !pane || Number(pane.dataset.pane) === this.dragging.id) { clear(); return; }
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
      const id = this.dragged();
      if (id == null || !pane) { this.endDrag(); return; }
      event.preventDefault();
      const target = Number(pane.dataset.pane);
      const zone = zoneOf(event, pane);
      this.endDrag();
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
      aside: $('#sidebar'), toggle: $('#side-toggle'), tree: $('#side-tree'),
      count: $('#side-count'), empty: $('#side-empty'), find: $('#side-find'), hide: $('#side-hide'),
    };
    this.sideEls = els;
    // One boundary for CSS and JS: docked at and above it, a peek below (lib/sidebar.js WIDE_QUERY).
    const media = window.matchMedia(S.WIDE_QUERY);
    this.side.wide = media.matches;
    media.addEventListener('change', () => this.sideWidth(media.matches));
    // A keyboard press of the toggle (no pointer: detail 0) goes on into the tree.
    els.toggle.addEventListener('click', event => this.toggleSidebar({ keyboard: event.detail === 0 }));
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
    // Escape anywhere in a peek (Find panes too) closes it and returns to the toggle.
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
    S.saveOpen(sideStore(), this.side.open);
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

  /** Fold or open a group, for this page only. */
  toggleGroup(key, collapse = !this.side.collapsed.has(key)) {
    if (collapse) this.side.collapsed.add(key);
    else this.side.collapsed.delete(key);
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
    if (!node) { this.sideEls.find.focus(); return; }
    this.side.cursor = key;
    this.syncRoving();
    node.focus({ preventScroll: true });
    if (reveal) node.scrollIntoView?.({ block: 'nearest' });
  }

  /** Into the tree: its last place (the first time, the current pane's row), or from the shortcut the current pane. */
  focusTree({ start = false } = {}) {
    const keys = new Set(this.side.items.map(item => item.key));
    const key = !start && keys.has(this.side.cursor) ? this.side.cursor
      : S.startKey(this.side.groups, this.side.collapsed, this.focusedId);
    this.focusSideItem(key);
  }

  sideKey(event) {
    const item = this.sideItem(event.target);
    const action = S.treeKey(event, item, { expanded: item?.type === 'group' && !this.side.collapsed.has(item.key) });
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
    if (!shown) { side.signature = null; return; }
    const { collapsed } = side;
    const rows = F.rowsFor([...this.views.values()].map(view => view.info), this.tabs);
    const groups = S.groupsFor(rows);
    const items = S.visibleItems(groups, collapsed);
    const badged = new Map([...this.showBadges].map(([key, entry]) => [key, entry.state ?? 'show']));
    const current = this.focusedId;
    const signature = JSON.stringify([groups.map(group => [group.key, group.label, group.rows]), [...collapsed],
      this.activeKey, current, [...badged], this.listed]);
    if (!force && signature === side.signature) return;
    side.signature = signature;
    const before = side.items;
    const active = document.activeElement;
    const focusKey = els.tree.contains(active) ? active.closest?.('[role="treeitem"]')?.dataset.key ?? null : null;
    const scroll = els.tree.scrollTop;
    Object.assign(side, { groups, items });
    els.tree.replaceChildren(...groups.map(group => this.sideGroupNode(group, collapsed.has(group.key), { badged, current })));
    els.tree.scrollTop = scroll;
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
    list.append(...group.rows.map(row => this.sideRowNode(row, { show: badged.get(R.badgeKey(row)) ?? null, current })));
    node.append(head, list);
    return node;
  }

  sideRowNode(row, { show, current }) {
    const text = S.rowText(row, { show });
    const here = row.tabKey != null && row.tabKey === this.activeKey;
    const node = el('li', { className: 'side-row', tabIndex: -1, title: text.title },
      el('span', { className: 'side-line1' },
        el('span', { className: 'side-id', textContent: '#' + row.id }),
        el('span', { className: 'side-name', textContent: row.name }),
        ...(show ? [el('span', { className: 'side-show', textContent: R.BADGE_WORD[show] })] : [])),
      el('span', { className: 'side-line2', textContent: text.detail }));
    node.dataset.key = S.paneKey(row);
    node.dataset.pane = String(row.id);
    node.dataset.status = row.status ?? '';
    if (show) node.dataset.signal = show;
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
