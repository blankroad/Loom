// Loom workspace: discovers backend panes, keeps them in a user-arranged split tree keyed by
// stable pane IDs, and wires each pane's terminal to the backend contract.

import { createApi, forgetToken, loadToken, validateSpec } from './lib/api.js';
import * as L from './lib/layout.js';
import { shortcut, SHORTCUT_HELP } from './lib/keys.js';
import { PaneView } from './lib/pane.js';
import { loadTerminalFont } from './lib/termview.js';

const LAYOUT_KEY = 'loom.layout.v1';
const LIST_INTERVAL_MS = 1000;
const DIVIDER_PX = 4;
const MIN_PANE_W = 140;
const MIN_PANE_H = 64;

const $ = selector => document.querySelector(selector);
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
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

class Workspace {
  constructor(api) {
    this.api = api;
    this.views = new Map();
    this.closed = new Set();
    this.specs = new Map();
    this.tree = null;
    this.focusedId = null;
    this.creating = 0;
    this.listed = false;
    this.autoOpened = false;
    this.listTimer = 0;
    this.listing = null;
    this.online = true;
    this.root = $('#layout');
    this.restoreLayout();
    this.bindToolbar();
    this.bindKeys();
    new ResizeObserver(() => this.clampAll()).observe(this.root);
  }

  // ---- persistence ----

  restoreLayout() {
    try {
      const saved = JSON.parse(localStorage.getItem(LAYOUT_KEY) || 'null');
      this.savedTree = L.parse(saved?.tree);
      this.savedFocus = Number.isSafeInteger(saved?.focused) ? saved.focused : null;
    } catch {
      this.savedTree = null;
    }
  }

  persist() {
    try { localStorage.setItem(LAYOUT_KEY, JSON.stringify({ tree: this.tree, focused: this.focusedId })); } catch { /* full */ }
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
    let changed = false;

    for (const [id, view] of this.views) {
      if (!liveIds.has(id)) { this.drop(id); changed = true; }
    }

    const fresh = [];
    for (const info of live) {
      const view = this.views.get(info.id);
      if (view) { view.update(info); continue; }
      // A pane this browser is creating is placed by openPane once its POST returns.
      if (this.creating && info.createdBy === 'human') continue;
      fresh.push(info);
    }

    if (firstList) {
      for (const info of fresh) this.views.set(info.id, new PaneView(info, this));
      const ids = fresh.map(p => p.id);
      this.tree = L.reconcile(this.savedTree, ids, (tree, id) => this.placeAside(tree, id));
      const focus = this.views.has(this.savedFocus) ? this.savedFocus : L.ids(this.tree)[0] ?? null;
      this.render();
      if (focus != null) this.focus(focus, { content: true });
      if (!live.length && !this.autoOpened) {
        this.autoOpened = true;
        this.openPane({ kind: 'shell' }, { dir: 'right' });
      }
    } else if (fresh.length) {
      for (const info of fresh) {
        this.views.set(info.id, new PaneView(info, this));
        this.tree = this.placeAside(this.tree, info.id);
        if (info.createdBy === 'agent') {
          this.notify(`Agent opened pane #${info.id} (${info.title || info.kind}).`, 'info', {
            action: 'Show', run: () => this.focus(info.id, { content: true }),
          });
        }
      }
      changed = true;
    }
    if (changed) this.render();
    this.renderChrome();
  }

  /** Place a pane the user didn't ask for: split the roomiest pane, keep focus where it is. */
  placeAside(tree, id) {
    if (!tree) return L.leaf(id);
    const box = this.root.getBoundingClientRect();
    const aspect = box.height > 0 ? box.width / box.height : 1.6;
    const roomy = L.roomiest(tree, aspect);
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
    forgetToken();
    clearTimeout(this.listTimer);
    for (const view of this.views.values()) view.poller.stop();
    showAuth('The server rejected this browser session. Open the URL printed by the Loom server again.');
  }

  // ---- pane lifecycle ----

  spec() {
    const kind = $('#kind').value;
    const spec = { kind };
    if (kind !== 'shell') spec.target = $('#target').value.trim();
    if (kind === 'uart') spec.baudRate = Number($('#baud').value);
    return spec;
  }

  /**
   * Open a pane. `takeInput` is set only when the user expressly asked for a terminal (toolbar,
   * shortcut, reopen): that click is the human's explicit take. Auto-opened panes stay free.
   */
  async openPane(spec, { base = this.focusedId, dir = 'right', replace = null, takeInput = false } = {}) {
    const problem = validateSpec(spec);
    if (problem) {
      this.notify(problem, 'warn');
      $('#target').focus();
      return null;
    }
    const size = this.estimateSize(base, replace ? null : dir);
    this.creating++;
    let info;
    try {
      info = await this.api.open({ ...spec, ...size });
    } catch (error) {
      if (error?.status === 401) return this.authFailed();
      this.notify(`Could not open ${spec.kind}${spec.target ? ' ' + spec.target : ''}: ${error.message}`, 'error');
      return null;
    } finally {
      this.creating--;
    }
    if (!info || !Number.isSafeInteger(info.id) || this.views.has(info.id)) return info;
    this.specs.set(info.id, spec);
    this.views.set(info.id, new PaneView(info, this));
    if (replace != null && L.contains(this.tree, replace)) {
      this.tree = L.split(this.tree, replace, info.id, 'right');
      this.tree = L.swap(this.tree, replace, info.id);
      await this.close(replace, { confirmRunning: false });
    } else {
      this.tree = this.tree && L.contains(this.tree, base) ? L.split(this.tree, base, info.id, dir) : this.placeAside(this.tree, info.id);
    }
    this.render();
    this.focus(info.id, { content: true });
    if (takeInput) this.takeWhenRunning(info.id);
    return info;
  }

  /** Take input for a pane the user just opened, once the backend reports it running. */
  async takeWhenRunning(id, attempts = 40) {
    for (let i = 0; i < attempts; i++) {
      const view = this.views.get(id);
      if (!view || view.info.status === 'exited' || view.info.status === 'error') return;
      if (view.info.owner === 'human') return;
      if (view.info.status === 'running' && view.info.owner == null) {
        try {
          const pane = await this.api.take(id);
          if (pane) view.update(pane);
          this.renderChrome();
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
    if (view) {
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
    return !!view && (view.info.kind === 'shell' || this.specs.has(id) || typeof view.info.target === 'string');
  }

  reopen(id) {
    const view = this.views.get(id);
    if (!view) return;
    const spec = this.specs.get(id) ?? (view.info.kind === 'shell' ? { kind: 'shell' }
      : { kind: view.info.kind, target: view.info.target, ...(view.info.baudRate ? { baudRate: view.info.baudRate } : {}) });
    this.openPane(spec, { replace: id, takeInput: true });
  }

  async close(id, { confirmRunning = true } = {}) {
    const view = this.views.get(id);
    if (!view) return;
    const running = view.info.status === 'running' || view.info.status === 'starting';
    if (confirmRunning && running) {
      const what = view.info.kind === 'ssh' ? 'its SSH connection' : view.info.kind === 'uart' ? 'its serial port' : 'its process';
      if (!window.confirm(`Close pane #${id} and end ${what}?`)) return;
    }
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
    this.drop(id);
    this.render();
  }

  drop(id) {
    const view = this.views.get(id);
    const hadFocus = this.focusedId === id;
    const next = hadFocus ? L.neighbor(this.tree, id, 'left') ?? L.neighbor(this.tree, id, 'up')
      ?? L.neighbor(this.tree, id, 'right') ?? L.neighbor(this.tree, id, 'down') : null;
    this.tree = L.remove(this.tree, id);
    this.views.delete(id);
    this.specs.delete(id);
    view?.dispose();
    if (hadFocus) {
      this.focusedId = null;
      const target = next ?? L.ids(this.tree)[0];
      if (target != null) queueMicrotask(() => this.focus(target, { content: true }));
    }
  }

  /**
   * Explicit human take or release. Typing never takes input. A release is bound to the lease
   * captured when the action begins: its generation, and for a ready release the input revision
   * the user confirmed against. Newer input or a lease change makes the server refuse it.
   */
  async toggleInput(id) {
    const view = this.views.get(id);
    if (!view || this.leaseBusy?.has(id)) return;
    (this.leaseBusy ??= new Set()).add(id);
    const releasing = view.info.owner === 'human';
    const clickedGeneration = view.info.generation;
    try {
      if (!releasing) {
        const pane = await this.api.take(id);
        if (pane) view.update(pane);
        view.focusContent();
        this.renderChrome();
        return;
      }
      // Deliver keys already typed under this lease, then capture the lease as the release begins.
      await view.input.flush();
      const captured = await this.capture(id);
      if (!captured || captured.owner !== 'human' || captured.generation !== clickedGeneration) {
        if (captured) view.update(captured);
        this.notify(`Pane #${id}: input changed hands before the release started; nothing was released.`, 'warn');
        return;
      }
      view.update(captured);
      let ready = false;
      if (captured.dirty) {
        const answer = await view.askRelease();
        if (!answer) return;
        ready = answer === 'ready';
      }
      const pane = await this.api.release(id, captured, { ready });
      if (pane) view.update(pane);
      this.renderChrome();
    } catch (error) {
      if (error?.status === 401) return this.authFailed();
      this.notify(`Pane #${id}: could not ${releasing ? 'release' : 'take'} input (${error.message})`, 'warn');
      this.refresh();
    } finally {
      this.leaseBusy.delete(id);
    }
  }

  /** Fresh snapshot of one pane, so a release is bound to the server's current lease state. */
  async capture(id) {
    const panes = await this.api.list();
    return panes.find(pane => pane.id === id) ?? null;
  }

  // ---- focus and arrangement ----

  focus(id, { content = false, fromDom = false } = {}) {
    const view = this.views.get(id);
    if (!view) return;
    if (this.focusedId !== id) {
      this.views.get(this.focusedId)?.setFocused(false);
      this.focusedId = id;
      view.setFocused(true);
      this.persist();
    }
    if (content && !fromDom) view.focusContent();
  }

  swapWith(a, b) {
    this.tree = L.swap(this.tree, a, b);
    this.render();
  }

  moveTo(id, targetId, side) {
    const next = L.move(this.tree, id, targetId, side);
    if (next === this.tree) return;
    this.tree = next;
    this.render();
  }

  // ---- rendering ----

  render() {
    const active = document.activeElement;
    const viewports = new Map([...this.views].map(([id, view]) => [id, view.term.saveViewport()]));
    for (const view of this.views.values()) view.node.style.flex = '';
    const build = (node, path) => {
      if (!node) return el('div', { className: 'empty', textContent: 'No panes. Open one from the toolbar.' });
      if (Object.hasOwn(node, 'pane')) return this.views.get(node.pane)?.node ?? el('div');
      const box = el('div', { className: 'split' });
      box.dataset.dir = node.dir;
      box.dataset.path = path;
      box.append(build(node.a, path + 'a'), this.divider(box, node, path), build(node.b, path + 'b'));
      applyRatio(box, node.ratio);
      return box;
    };
    this.root.replaceChildren(build(this.tree, ''));
    for (const [id, state] of viewports) this.views.get(id)?.term.restoreViewport(state);
    if (active && active !== document.body && active.isConnected && document.activeElement !== active) {
      active.focus({ preventScroll: true });
    }
    const order = L.ids(this.tree).map(id => this.views.get(id)).filter(Boolean);
    for (const view of order) {
      view.setPeers(order);
      view.setFocused(view.id === this.focusedId);
      view.scheduleFit();
    }
    this.clampAll();
    this.persist();
    this.renderChrome();
  }

  divider(box, node, path) {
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
      this.tree = L.setRatio(this.tree, path, limited);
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
      const current = L.nodeAt(this.tree, path)?.ratio ?? 0.5;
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

  clampAll() {
    for (const box of this.root.querySelectorAll('.split')) {
      const node = L.nodeAt(this.tree, box.dataset.path);
      if (!node || Object.hasOwn(node, 'pane')) continue;
      const limited = this.limitRatio(box, node.dir === 'right', node.ratio);
      applyRatio(box, limited);
    }
  }

  renderChrome() {
    const watched = [...this.views.values()].filter(v => v.info.watched).map(v => '#' + v.id);
    const badge = $('#watching');
    badge.textContent = watched.length ? 'agent watching ' + watched.join(' ') : '';
    badge.hidden = !watched.length;
    const agentInput = [...this.views.values()].filter(v => v.info.owner === 'agent').map(v => '#' + v.id);
    const typing = $('#agent-input');
    typing.textContent = agentInput.length ? 'agent typing in ' + agentInput.join(' ') : '';
    typing.hidden = !agentInput.length;
  }

  // ---- toolbar and keys ----

  bindToolbar() {
    const kind = $('#kind');
    const syncKind = () => {
      const k = kind.value;
      $('#target').hidden = k === 'shell';
      $('#baud').hidden = k !== 'uart';
      $('#target').placeholder = k === 'ssh' ? 'ssh host or alias' : '/dev/ttyUSB0 or COM3';
      $('#target').setAttribute('aria-label', k === 'ssh' ? 'SSH host or config alias' : 'Serial port');
    };
    kind.addEventListener('change', syncKind);
    syncKind();
    $('#split-right').addEventListener('click', () => this.openPane(this.spec(), { dir: 'right', takeInput: true }));
    $('#split-down').addEventListener('click', () => this.openPane(this.spec(), { dir: 'down', takeInput: true }));
    $('#target').addEventListener('keydown', event => {
      if (event.key === 'Enter') { event.preventDefault(); this.openPane(this.spec(), { dir: 'right', takeInput: true }); }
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

  bindKeys() {
    window.addEventListener('keydown', event => {
      const action = shortcut(event);
      if (!action) return;
      event.preventDefault();
      event.stopPropagation();
      this.runShortcut(action);
    }, true);
    this.bindDrag();
  }

  runShortcut(action) {
    const id = this.focusedId;
    if (action.type === 'new') {
      const view = this.views.get(id);
      const wide = view ? view.node.clientWidth >= view.node.clientHeight * 1.6 : true;
      this.openPane(this.spec(), { dir: wide ? 'right' : 'down', takeInput: true });
      return;
    }
    if (id == null) return;
    if (action.type === 'focus') {
      const next = L.neighbor(this.tree, id, action.dir);
      if (next != null) this.focus(next, { content: true });
    } else if (action.type === 'swap') {
      const next = L.neighbor(this.tree, id, action.dir);
      if (next != null) { this.swapWith(id, next); this.views.get(id)?.focusContent(); }
    } else if (action.type === 'resize') {
      const { tree, path } = L.nudge(this.tree, id, action.dir, 0.04);
      if (path === null) return;
      const box = this.root.querySelector(`.split[data-path="${path}"]`);
      const node = L.nodeAt(tree, path);
      const limited = box ? this.limitRatio(box, node.dir === 'right', node.ratio) : node.ratio;
      this.tree = L.setRatio(tree, path, limited);
      if (box) applyRatio(box, limited);
      box?.querySelector(':scope > .divider')?.setAttribute('aria-valuenow', String(Math.round(limited * 100)));
      this.persist();
    } else if (action.type === 'log') {
      this.views.get(id)?.toggleLog();
    } else if (action.type === 'input') {
      this.toggleInput(id);
    }
  }

  /** Drag a pane by its header grip: drop in the centre swaps, near an edge docks beside. */
  bindDrag() {
    let dragged = null;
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
    const clear = () => { for (const n of this.root.querySelectorAll('[data-drop]')) delete n.dataset.drop; };
    this.root.addEventListener('dragstart', event => {
      const grip = event.target.closest?.('.grip');
      const pane = grip?.closest('.pane');
      if (!pane) return;
      dragged = Number(pane.dataset.pane);
      event.dataTransfer.setData('text/x-loom-pane', String(dragged));
      event.dataTransfer.effectAllowed = 'move';
      pane.dataset.dragging = '';
    });
    this.root.addEventListener('dragend', () => {
      this.root.querySelector('[data-dragging]')?.removeAttribute('data-dragging');
      dragged = null;
      clear();
    });
    this.root.addEventListener('dragover', event => {
      const pane = event.target.closest?.('.pane');
      if (dragged == null || !pane || Number(pane.dataset.pane) === dragged) { clear(); return; }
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
      if (dragged == null || !pane) return;
      event.preventDefault();
      const target = Number(pane.dataset.pane);
      const zone = zoneOf(event, pane);
      const id = dragged;
      dragged = null;
      clear();
      if (target !== id) this.moveTo(id, target, zone);
      this.focus(id, { content: true });
    });
  }

  // ---- notices ----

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
    box.append(item);
    while (box.children.length > 4) box.firstElementChild.remove();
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
