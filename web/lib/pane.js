// One pane: the same component for local shells, OpenSSH, UART, CAN or Ethernet capture and
// documents. A thin header carries the stable backend ID, kind, status, input owner, agent
// markers and a few controls; the body holds the xterm screen (a document pane: its DocView,
// lib/docview.js, and no terminal or input queue) and, on demand, the full retained log in the
// same frame.

import { CAPTURE_KINDS, READ_ONLY_KINDS, takesInput } from './api.js';
import { DocView } from './docview.js';
import { LogStore } from './logstore.js';
import { LogView } from './logview.js';
import { hasMenu } from './menu.js';
import { moveChoices } from './menus.js';
import { headState, INPUT_BUSY, inputButtonDisabled, inputMark, isOlder, markStillValid, questionHolds } from './share.js';
import { InputQueue, OutputPoller } from './streams.js';
import { creatorName, creatorTag, displayName, headerText, renameValue, watchersOf } from './tabs.js';
import { TermView } from './termview.js';

const KIND_LABEL = { shell: 'sh', ssh: 'ssh', uart: 'uart', can: 'CAN', eth: 'ETH', doc: 'DOC' };

/**
 * The question to ask before closing a pane, or null to close at once: a running terminal or
 * capture ends its process, connection or capture. A document pane only stops watching its file;
 * it asks only when closed from a list (`fromList`), where the user may not see it.
 */
export function closeQuestion(info, { fromList = false } = {}) {
  if (fromList && info?.kind === 'doc') return `Close document pane #${info.id} ${displayName(info)}? Its file stays.`;
  const running = info?.status === 'running' || info?.status === 'starting';
  if (!running || info.kind === 'doc') return null;
  const what = info.kind === 'ssh' ? 'its SSH connection' : info.kind === 'uart' ? 'its serial port'
    : CAPTURE_KINDS.includes(info.kind) ? 'its capture' : 'its process';
  return `Close pane #${info.id} and end ${what}?`;
}

const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};

export class PaneView {
  /**
   * @param {object} info backend pane record
   * @param {object} ws workspace callbacks: api, notify, focus, swapWith, close, reopen,
   *   toggleInput, takeInput, toggleShare, toggleLock, paneOptions, shortcut, onReset, authFailed,
   *   refresh
   */
  constructor(info, ws) {
    this.id = info.id;
    this.ws = ws;
    this.info = { ...info };
    this.spec = null;
    this.sentSize = '';
    this.resizeTimer = 0;
    this.fitFrame = 0;
    this.noticeAt = new Map();
    this.disposed = false;

    this.buildDom();
    // A click on the header or the strip of a document leaves the browser focusing the pane
    // element itself (also after a click inside the document's frame): the document body takes
    // it, so the page keys and scrolling work again.
    this.node.addEventListener('focus', () => { if (!this.disposed && !this.logView.visible) this.docView?.focus(); });
    this.mount(info);
    this.update(info);
    this.poller.start();
  }

  /**
   * The body of one pane run: its retained log, its output reader, and a terminal with its input
   * queue and size watch, or (kind doc) a document view and no terminal.
   */
  mount(info) {
    this.store = new LogStore();
    this.logView = new LogView(this.store, {
      label: this.label(),
      fileName: () => `loom-pane-${this.id}-${new Date().toISOString().replace(/[:.]/g, '-')}`,
    });
    this.body.append(this.logView.root);
    this.logBtn.setAttribute('aria-pressed', 'false');
    // A document pane's output keeps the document's change notices for the log view; the
    // document itself comes from its own snapshot route.
    this.poller = new OutputPoller({
      read: (cursor, signal) => this.ws.api.output(this.id, cursor, signal),
      onData: (data, meta) => this.output(data, meta),
      onError: (error, attempt) => this.readError(error, attempt),
      isHidden: () => document.hidden,
    });

    if (info.kind === 'doc') {
      // No terminal, input queue or size to report: a document is read-only.
      this.term = null;
      this.input = null;
      this.resizeObserver = null;
      this.screen.hidden = true;
      this.docView = this.makeDocView(info);
      return;
    }
    this.docView = null;
    this.screen.hidden = false;

    this.term = new TermView({
      kind: info.kind,
      onUserInput: (data, epoch) => this.userInput(data, epoch),
      epoch: () => this.inputMark(),
      onDroppedInput: ({ reason }) => (reason === 'replay'
        ? this.throttledNotice('replay', `Pane #${this.id}: keys pressed while retained output was redrawing were not sent.`)
        : this.staleNotice()),
      onTitle: title => { this.termTitle = title; this.renderHeader(); },
      onLargePaste: text => window.confirm(`Paste ${text.length.toLocaleString()} characters into pane #${this.id}?`),
    });
    this.term.open(this.screen);

    this.input = new InputQueue({
      send: (data, generation, run) => this.sendInput(data, generation, run),
      onDrop: dropped => this.inputDropped(dropped),
    });

    this.resizeObserver = new ResizeObserver(() => this.scheduleFit());
    this.resizeObserver.observe(this.screen);
  }

  /** Take down the body of the previous run (see mount): nothing of it reads, writes or sends again. */
  unmount() {
    // A release question of the previous run is answered Cancel: it releases nothing, and no
    // input UI of that run stays over the new body.
    this.cancelRelease();
    this.poller.stop();
    this.input?.close();
    if (this.fitFrame) cancelAnimationFrame(this.fitFrame);
    this.fitFrame = 0;
    clearTimeout(this.resizeTimer);
    this.sentSize = '';
    this.resizeObserver?.disconnect();
    this.logView.dispose();
    this.logView.root.remove();
    this.term?.dispose();
    this.docView?.dispose();
    this.term = null;
    this.input = null;
    this.resizeObserver = null;
    this.docView = null;
    this.termTitle = '';
  }

  label() {
    return `#${this.id} ${displayName(this.info)}`;
  }

  /** The document body of one pane run, in the pane body after the log view. */
  makeDocView(info) {
    const view = new DocView(info, {
      api: this.ws.api,
      isVisible: () => this.ws.docVisible?.(this.id) ?? !document.hidden,
      authFailed: () => this.ws.authFailed(),
      gone: () => this.ws.refresh(),
      notify: text => this.ws.notify(text, 'warn'),
    });
    view.root.hidden = this.logView.visible;
    this.body.append(view.root);
    return view;
  }

  /** The pane can be seen again (its tab or the window): a document asks once for the newest. */
  wake() {
    this.docView?.wake();
  }

  /** The pane is hidden (its tab or the window): a document cancels its request. */
  sleep() {
    this.docView?.hide();
  }

  buildDom() {
    this.grip = el('span', { className: 'grip' });
    this.number = el('b', { className: 'num' });
    this.kind = el('span', { className: 'kind' });
    this.grip.append(this.number, this.kind);
    // The name is also the header menu's button for the keyboard (and for aria-expanded).
    this.titleEl = el('span', { className: 'ptitle', tabIndex: 0 });
    this.titleEl.setAttribute('role', 'button');
    this.detailEl = el('span', { className: 'pdetail', hidden: true });
    this.renameInput = el('input', { className: 'prename', hidden: true, autocomplete: 'off', spellcheck: false, maxLength: 64 });
    this.renameBtn = el('button', { type: 'button', className: 'icon rename', textContent: '✎' });
    this.statusEl = el('span', { className: 'pstatus' });
    // "A" and the creating agent's ID: a head that may shrink and a tail that never does.
    this.agentHead = el('span', { className: 'tag-head' });
    this.agentTail = el('span', { className: 'tag-tail' });
    this.agentMade = el('span', { className: 'tag tag-agent', hidden: true },
      el('span', { className: 'tag-mark', textContent: 'A' }), this.agentHead, this.agentTail);
    this.agentMade.title = 'Opened by the agent';
    this.dirtyEl = el('span', { className: 'tag tag-dirty', textContent: 'draft', hidden: true });
    this.dirtyEl.title = 'You typed here and have not marked the terminal ready. Until you release it as ready or share it, an agent needs a forced take to get input.';
    this.watchEl = el('span', { className: 'tag tag-watch', textContent: 'watched', hidden: true });
    this.watchEl.title = 'The agent is observing this pane (observation does not take input)';
    this.ownerBtn = el('button', { type: 'button', className: 'owner' });
    // Two switches of their own (aria-pressed): sharing input with an agent, and the user's lock.
    // A narrow pane shows only the marks (style.css @container pane).
    this.shareBtn = el('button', { type: 'button', className: 'icon share' },
      el('span', { className: 'sw-mark', textContent: '👥' }), el('span', { className: 'sw-word', textContent: 'Share' }));
    this.lockMark = el('span', { className: 'sw-mark' });
    this.lockWord = el('span', { className: 'sw-word' });
    this.lockBtn = el('button', { type: 'button', className: 'icon lock' }, this.lockMark, this.lockWord);
    this.logBtn = el('button', { type: 'button', className: 'icon log', textContent: 'log' });
    this.logBtn.setAttribute('aria-pressed', 'false');
    this.logBtn.title = 'Full log view (Ctrl+Shift+L)';
    this.moveSel = el('select', { className: 'move' });
    this.moveSel.title = 'Swap with another pane (Ctrl+Shift+Alt+Arrow) or move to another or a new tab';
    this.closeBtn = el('button', { type: 'button', className: 'icon close', textContent: '×' });
    // One row in a wide pane. A narrow pane (style.css @container pane) wraps at the break:
    // number, name, rename, move and close stay on the first row; status, creator, marks,
    // input holder, Share, Lock and log go to the second.
    // The whole header drags the pane (app.js bindDrag), but not from its controls or the name field.
    this.head = el('header', { className: 'phead', draggable: true },
      this.grip, this.titleEl, this.detailEl, this.renameInput, this.renameBtn, this.statusEl, this.agentMade, this.dirtyEl, this.watchEl,
      el('span', { className: 'spacer' }), this.ownerBtn, this.shareBtn, this.lockBtn, this.logBtn, this.moveSel, this.closeBtn, el('span', { className: 'pbreak' }));

    this.head.title = 'Drag onto another pane: centre swaps, an edge docks beside it. Drag onto a tab to move it there, or onto + or the space beside it for a new tab. Right-click for more';

    this.screen = el('div', { className: 'screen' });
    this.endedText = el('span');
    this.reopenBtn = el('button', { type: 'button', textContent: 'Reopen' });
    this.endedSave = el('button', { type: 'button', textContent: 'Save log' });
    this.endedClose = el('button', { type: 'button', textContent: 'Close' });
    this.ended = el('div', { className: 'ended', hidden: true }, this.endedText, this.reopenBtn, this.endedSave, this.endedClose);
    this.ended.setAttribute('role', 'status');
    // The keyboard opens the header's and the strip's menu from any of their controls.
    for (const node of [this.titleEl, this.renameBtn, this.ownerBtn, this.shareBtn, this.lockBtn, this.logBtn, this.moveSel, this.closeBtn,
      this.ended, this.reopenBtn, this.endedSave, this.endedClose]) hasMenu(node);
    this.body = el('div', { className: 'pbody' }, this.screen);
    this.node = el('section', { className: 'pane', tabIndex: -1 }, this.head, this.body, this.ended);
    this.node.dataset.pane = String(this.id);

    this.node.addEventListener('focusin', () => this.ws.focus(this.id, { fromDom: true }));
    this.node.addEventListener('pointerdown', () => this.ws.focus(this.id, { fromDom: true }), true);
    const control = event => event.target.closest('button,select,input');
    let onControl = false; // the last press in the header was on one of its controls
    this.head.addEventListener('pointerdown', event => { onControl = !!control(event); });
    this.head.addEventListener('dragstart', event => {
      // A click on a control that slips a few pixels stays a click.
      if (onControl) { event.preventDefault(); event.stopPropagation(); }
    });
    // A press on the header, its name included, leaves the keyboard to the terminal. The browser
    // focuses the name or the pane element after this event, and preventing that would prevent the
    // drag too, so the focus goes back after it. A right-click (or Control+click on macOS) is for
    // the header's menu, which takes the focus. Enter, Space or a screen reader's press (detail 0)
    // on the name open that menu.
    this.head.addEventListener('mousedown', event => {
      if (control(event)) return;
      if (event.button || event.ctrlKey) event.preventDefault();
      else setTimeout(() => { if (!this.disposed && !this.renaming) this.focusContent(); }, 0);
    });
    const openMenu = () => this.ws.openPaneMenu(this, 'head', null, this.titleEl);
    this.titleEl.addEventListener('click', event => { if (!event.detail) openMenu(); });
    this.titleEl.addEventListener('keydown', event => {
      if (!['Enter', ' '].includes(event.key) || event.repeat || event.isComposing || event.keyCode === 229) return;
      if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
      event.preventDefault();
      openMenu();
    });
    this.renameBtn.addEventListener('click', () => this.startRename());
    this.renameInput.addEventListener('keydown', event => {
      // Enter that ends an IME composition only commits the composed text.
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); this.finishRename(true); }
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); this.finishRename(false); }
    });
    // Leaving the field cancels. A re-render moves the field and gives its focus back at once,
    // so look again after that before giving up the edit.
    this.renameInput.addEventListener('blur', () => setTimeout(() => {
      if (this.renaming && document.activeElement !== this.renameInput) this.finishRename(false, { refocus: false });
    }, 0));
    this.ownerBtn.addEventListener('click', () => this.ws.toggleInput(this.id));
    // A pointer click on a switch gives the keyboard back to the terminal; a key press on it
    // (detail 0) leaves the focus where it is.
    this.shareBtn.addEventListener('click', event => { this.ws.toggleShare(this.id); if (event.detail) this.focusContent(); });
    this.lockBtn.addEventListener('click', event => { this.ws.toggleLock(this.id); if (event.detail) this.focusContent(); });
    this.logBtn.addEventListener('click', () => this.toggleLog());
    this.moveSel.addEventListener('change', () => {
      const value = this.moveSel.value;
      this.moveSel.value = '';
      if (value.startsWith('tab:')) this.ws.moveToTab(this.id, value.slice(4));
      else if (Number(value)) this.ws.swapWith(this.id, Number(value));
    });
    this.closeBtn.addEventListener('click', () => this.ws.close(this.id));
    this.endedClose.addEventListener('click', () => this.ws.close(this.id));
    this.reopenBtn.addEventListener('click', () => this.ws.reopen(this.id));
    this.endedSave.addEventListener('click', () => this.logView.saveText.click());
  }

  /** Apply a backend record. One from before the record shown (a late list) changes nothing. */
  update(info) {
    const before = this.info;
    if (isOlder(before, info)) return;
    this.info = { ...this.info, ...info };
    // The same pane ID in another run as another kind of body (the server numbers panes from 1
    // again after a restart): a document where a terminal was, or the other way round. The pane
    // keeps its element, so its place in its tab; the old body and its late replies go.
    const remounted = this.info.run !== before.run && (this.info.kind === 'doc') !== (before.kind === 'doc');
    if (remounted) {
      this.unmount();
      this.mount(this.info);
      this.poller.start();
      this.scheduleFit();
    }
    const status = this.info.status;
    const ended = status === 'exited' || status === 'error';
    if (ended && (remounted || !(before.status === 'exited' || before.status === 'error'))) this.poller.finish();
    // Unsent keys typed under an older marker are dropped, never carried into the new one. When
    // sharing starts over the user's own lease the marker stays, and so do the keys.
    const mark = this.inputMark();
    this.input?.expire(mark?.generation, mark?.run);
    // The lease a release question asks about is gone (an agent forced a take, or shared the
    // pane): the question ends as Cancel.
    if (this.releaseAsk && !questionHolds(before, this.info)) this.cancelRelease();
    if (this.docView) {
      // Another run of this pane ID is another document view: the old one and its late replies
      // go, the new one takes the same place in the pane (and so in its tab).
      if (this.info.run !== this.docView.run) {
        this.docView.dispose();
        this.docView = this.makeDocView(this.info);
      } else {
        this.docView.update(this.info);
      }
    }
    this.renderHeader();
    this.ended.hidden = !ended;
    if (ended) {
      const code = this.info.exitCode;
      this.endedText.textContent = status === 'error'
        ? 'Session failed to run' + (code != null ? ` (code ${code})` : '')
        : 'Session ended' + (code != null ? ` · exit ${code}` : '');
      this.reopenBtn.hidden = this.info.kind === 'doc' || !this.ws.canReopen(this.id);
    }
  }

  renderHeader() {
    const { kind, title, owner, status, dirty } = this.info;
    const readOnly = READ_ONLY_KINDS.includes(kind);
    const isDoc = kind === 'doc';
    const captureLabel = isDoc ? 'Read-only document: it takes no input' : `Read-only ${KIND_LABEL[kind]} capture`;
    const watchers = watchersOf(this.info);
    const creator = creatorName(this.info);
    this.node.dataset.kind = kind;
    this.node.dataset.owner = owner ?? 'none';
    this.node.dataset.status = status;
    this.node.toggleAttribute('data-watched', watchers.length > 0);
    this.number.textContent = '#' + this.id;
    this.kind.textContent = KIND_LABEL[kind] ?? kind;
    // The name first; kind and target dimmed after it. The edit field keeps its value and focus
    // while polls update the rest of the header.
    const shown = headerText(this.info);
    this.titleEl.textContent = shown.name;
    this.titleEl.title = [shown.name, shown.detail].filter(Boolean).join(' — ') + (this.termTitle ? ` — ${this.termTitle}` : '');
    this.titleEl.setAttribute('aria-label', `${shown.name}, pane ${this.id} actions`);
    this.titleEl.hidden = !!this.renaming;
    this.head.draggable = !this.renaming; // a press in the name field selects its text
    this.detailEl.textContent = shown.detail ?? '';
    this.detailEl.hidden = !!this.renaming || !shown.detail;
    this.renameBtn.hidden = !!this.renaming;
    this.renameBtn.title = this.info.nameBy === 'human' && this.info.name ? `Rename pane #${this.id} (your name; clear it to show the agent's purpose)` : `Name pane #${this.id}`;
    this.renameBtn.setAttribute('aria-label', `Rename pane ${this.id}, now ${shown.name}`);
    this.renameInput.setAttribute('aria-label', `Name for pane ${this.id}. Enter saves, Escape cancels, empty clears your name`);
    this.statusEl.dataset.status = status;
    this.statusEl.textContent = status === 'running' ? '' : status;
    this.statusEl.title = status;
    // Who opened it stays in the header whatever the pane is named; input has its own button.
    const made = creatorTag(this.info);
    this.agentMade.hidden = !made;
    this.agentHead.textContent = made?.head ?? '';
    this.agentTail.textContent = made?.tail ?? '';
    this.agentTail.classList.toggle('clip', Boolean(made?.clip));
    this.agentMade.title = made?.title ?? '';
    this.dirtyEl.hidden = !dirty;
    this.watchEl.hidden = !watchers.length;
    // Legacy servers report only a boolean: keep the old wording for it.
    this.watchEl.textContent = watchers.length === 1 && watchers[0] === 'agent' ? 'watched' : '◉ ' + watchers.join(' ');
    this.watchEl.title = watchers.length
      ? `Observed by ${watchers.join(', ')} (observation does not take input)` : '';
    const input = headState(this.info);
    this.ownerBtn.textContent = isDoc ? 'read only' : readOnly ? 'RX only' : '⌨ ' + input.label;
    this.ownerBtn.dataset.owner = input.state;
    this.ownerBtn.setAttribute('aria-label', readOnly ? captureLabel : input.name);
    this.ownerBtn.disabled = inputButtonDisabled(this.info);
    // While a change waits it is off for that moment only: aria-disabled, so it keeps the focus.
    const waits = !this.ownerBtn.disabled && inputButtonDisabled(this.info, !!this.ws.inputBusy?.(this.id));
    this.ownerBtn.title = readOnly ? captureLabel : waits ? INPUT_BUSY : input.title;
    if (waits) this.ownerBtn.setAttribute('aria-disabled', 'true');
    else this.ownerBtn.removeAttribute('aria-disabled');
    for (const [button, state] of [[this.shareBtn, input.share], [this.lockBtn, input.lock]]) {
      button.hidden = !input.switches;
      button.disabled = state.disabled;
      button.title = state.title;
      button.setAttribute('aria-pressed', String(state.pressed));
      button.setAttribute('aria-label', state.name);
    }
    this.lockMark.textContent = input.lock.mark;
    this.lockWord.textContent = input.lock.text;
    this.term?.setInputEnabled(input.canType);
    this.node.setAttribute('aria-label', `Pane ${this.id}, ${shown.name}, ${KIND_LABEL[kind] ?? kind}, ${title || ''}`
      + (creator ? `, opened by ${creator === 'agent' ? 'the agent' : 'agent ' + creator}` : '')
      + `, ${isDoc ? 'read-only document' : readOnly ? 'read-only capture' : 'input ' + input.label + (input.lock.pressed ? ', locked' : '')}`
      + (watchers.length ? `, watched by ${watchers.join(' ')}` : ''));
    this.closeBtn.title = creator ? `Close agent pane #${this.id}` : `Close pane #${this.id}`;
    this.closeBtn.setAttribute('aria-label', this.closeBtn.title);
  }

  /** Swap list for the accessible move fallback, plus the other tabs this pane can move to. */
  setPeers(peers, tabs = []) {
    const options = [el('option', { value: '', textContent: '⇄' })];
    const group = el('optgroup', { label: 'Move to tab' });
    for (const { value, action, name } of moveChoices(this.id, peers, tabs)) {
      if (action === 'swap') options.push(el('option', { value, textContent: `swap with ${name}` }));
      else group.append(el('option', { value, textContent: `move to ${name}` }));
    }
    if (tabs.length) options.push(group);
    this.moveSel.replaceChildren(...options);
    this.moveSel.disabled = options.length < 2;
    this.moveSel.setAttribute('aria-label', `Swap or move pane ${this.id}`);
  }

  setFocused(on) {
    this.node.toggleAttribute('data-focused', on);
  }

  /** Briefly mark the pane the user was taken to (finder, Show, an agent's show request). */
  highlight() {
    this.node.removeAttribute('data-highlight');
    void this.node.offsetWidth; // restart the animation
    this.node.setAttribute('data-highlight', '');
    clearTimeout(this.highlightTimer);
    this.highlightTimer = setTimeout(() => this.node.removeAttribute('data-highlight'), 1600);
  }

  /** Inline name editor: Enter saves (empty clears the user's name), Escape cancels. */
  startRename() {
    if (!this.renaming) {
      this.renaming = true;
      this.renameStart = this.info.name ?? '';
      this.renameInput.value = this.renameStart;
      this.renameInput.placeholder = displayName(this.info);
      this.renameInput.hidden = false;
      this.renderHeader();
    }
    this.renameInput.focus();
    this.renameInput.select();
  }

  /** Enter saves what is in the field, also an unchanged agent name (it becomes yours). */
  finishRename(save, { refocus = true } = {}) {
    if (!this.renaming) return;
    const name = renameValue(save, this.renameInput.value);
    this.renaming = false;
    this.renameInput.hidden = true;
    this.renderHeader();
    if (refocus) this.renameBtn.focus();
    if (name !== undefined) this.ws.renamePane(this.id, name);
  }

  /**
   * Which of this pane's context menus an element belongs to: 'head', 'ended', 'log', 'doc',
   * 'term' or 'capture', or null where the browser's own menu stays (the name field, a release
   * question, the log's bar, an HTML document's frame).
   */
  menuArea(target) {
    if (target === this.renameInput) return null;
    if (this.head.contains(target)) return 'head';
    if (this.ended.contains(target)) return 'ended';
    if (this.logView.scroller.contains(target)) return 'log';
    if (this.docView?.root.contains(target)) return target === this.docView.frame ? null : 'doc';
    if (!this.term || !this.screen.contains(target)) return null;
    return takesInput(this.info.kind) ? 'term' : 'capture';
  }

  focusContent() {
    if (this.logView.visible) this.logView.focus();
    else if (this.docView) this.docView.focus();
    else this.term.focus();
  }

  toggleLog(force) {
    const on = force ?? !this.logView.visible;
    this.logView.show(on);
    if (this.docView) this.docView.root.hidden = on;
    else this.screen.hidden = on;
    this.logBtn.setAttribute('aria-pressed', String(on));
    if (!on) this.scheduleFit();
    this.focusContent();
  }

  // ---- output ----

  output(data, { reset, first }) {
    if (this.disposed) return;
    if (!this.term) {
      // A document pane: its change notices go to the log only.
      if (reset) this.store.gap(first ? 'earlier output was not retained by the server' : 'output skipped: the server no longer retained part of this stream');
      if (data) this.store.append(data);
      this.logView.changed();
      return;
    }
    if (reset && !first) {
      this.term.reset();
      this.store.gap('output skipped: the server no longer retained part of this stream');
    } else if (reset && first) {
      this.store.gap('earlier output was not retained by the server');
    }
    if (data) {
      // Retained output (first read, or after a reset) is replayed display-only.
      if (first || reset) this.term.replay(data);
      else this.term.write(data);
      this.store.append(data);
    }
    this.logView.changed();
  }

  readError(error, attempt) {
    if (this.disposed) return false;
    if (error?.status === 401) { this.ws.authFailed(); return false; }
    if (error?.status === 404) { this.ws.refresh(); return false; }
    if (attempt === 3) this.ws.notify(`Pane #${this.id}: output reads failing, retrying (${error?.message ?? error})`, 'warn');
    return true;
  }

  // ---- input ----

  /**
   * What the user types under now (lib/share.js inputMark), or null. The same object while it
   * stays valid, so the terminal compares gestures by identity.
   */
  inputMark() {
    if (!markStillValid(this.mark, this.info)) this.mark = inputMark(this.info);
    return this.mark;
  }

  /** Final check of a user gesture: it sends only under the lease or share epoch it began in. */
  userInput(data, mark) {
    const { status } = this.info;
    if (status !== 'running') {
      this.throttledNotice('status', `Pane #${this.id} is ${status}; keys were not sent.`);
      return;
    }
    if (!this.inputMark()) {
      const { label, state } = headState(this.info);
      const who = state !== 'agent' ? 'Nobody has input' : label === 'agent' ? 'The agent has input' : `${label} has input`;
      // Only takes: by the time it is pressed the user may hold input, and a toggle would release it.
      this.throttledNotice('owner', `Pane #${this.id}: ${who}. Keys are not sent until you take input.`,
        { action: 'Take input', run: () => this.ws.takeInput(this.id) });
      return;
    }
    if (!markStillValid(mark, this.info)) return this.staleNotice();
    this.input.push(data, mark.generation, { run: mark.run });
  }

  staleNotice() {
    this.throttledNotice('lease', `Pane #${this.id}: a paste or IME entry started under an earlier input lease was discarded.`);
  }

  throttledNotice(key, text, action) {
    const now = Date.now();
    if (now - (this.noticeAt.get(key) ?? 0) < 4000) return;
    this.noticeAt.set(key, now);
    this.ws.notify(text, 'warn', action);
  }

  async sendInput(data, generation, run) {
    await this.ws.api.input(this.id, data, generation, run);
    // The backend marks a pane dirty on every accepted human write; mirror it at once so a
    // release right after typing asks the ready question without waiting for the next list.
    if (!this.info.dirty && markStillValid({ run, generation }, this.info)) {
      this.info.dirty = true;
      this.renderHeader();
    }
    this.poller.poke();
  }

  /** Ask how to release a pane the user typed in. Resolves 'ready', 'plain' or null. */
  askRelease() {
    this.cancelRelease();
    return new Promise(resolve => {
      const ready = el('button', { type: 'button', textContent: 'Ready · release' });
      const plain = el('button', { type: 'button', textContent: 'Release · keep draft flag' });
      plain.title = 'An ordinary agent take stays refused. A forced take does not, unless you lock the pane.';
      const cancel = el('button', { type: 'button', textContent: 'Cancel' });
      const box = el('div', { className: 'release-ask' },
        el('p', { textContent: `You typed in pane #${this.id}. Is the program back at a clean prompt, with nothing half-typed, so the agent can use it?` }),
        el('div', {}, ready, plain, cancel));
      box.setAttribute('role', 'alertdialog');
      box.setAttribute('aria-label', `Release input for pane ${this.id}`);
      const done = (answer, refocus = true) => {
        if (this.releaseAsk !== box) return;
        box.remove();
        this.releaseAsk = null;
        this.releaseCancel = null;
        this.renderHeader();
        resolve(answer);
        if (refocus) this.focusContent();
      };
      this.releaseCancel = () => done(null, false);
      ready.addEventListener('click', () => done('ready'));
      plain.addEventListener('click', () => done('plain'));
      cancel.addEventListener('click', () => done(null));
      box.addEventListener('keydown', event => { if (event.key === 'Escape') { event.stopPropagation(); done(null); } });
      this.releaseAsk = box;
      this.renderHeader();
      this.body.append(box);
      plain.focus();
    });
  }

  /** Close a pending release question as Cancel (its run's body or its lease is gone): nothing is released. */
  cancelRelease() {
    if (this.releaseCancel) this.releaseCancel();
    else this.releaseAsk?.remove();
    this.releaseAsk = null;
    this.releaseCancel = null;
  }

  /** Say what was lost: a failed request may have arrived in part, what waited behind it did not. */
  inputDropped({ chars, sent = 0, error }) {
    if (error?.status === 401) return this.ws.authFailed();
    const why = error?.stale ? 'input lease changed'
      : error?.status === 409 ? `refused: ${error.message}` : error?.message ?? 'send failed';
    const waiting = chars - sent;
    const what = sent ? `${sent} typed characters were sent but not confirmed (${why}); some may have arrived, so check the line.${waiting ? ` ${waiting} more not sent.` : ''}`
      : `${chars} typed characters not sent (${why}).`;
    this.ws.notify(`Pane #${this.id}: ${what} Nothing is resent automatically.`, 'warn');
    if (error?.status === 409 || error?.status === 404) this.ws.refresh();
  }

  // ---- size ----

  scheduleFit() {
    if (this.fitFrame || this.disposed || !this.term) return;
    this.fitFrame = requestAnimationFrame(() => {
      this.fitFrame = 0;
      if (this.screen.hidden) return;
      this.term.fit();
      // A pane in a hidden tab has no size yet: never report xterm's default to the backend.
      if (!this.screen.clientWidth || !this.screen.clientHeight) return;
      this.pushSize();
    });
  }

  /**
   * Tell the backend the display size; debounced, independent of input ownership. Each call
   * replaces a report still waiting, so the last size wins: a size that went A → B → A within
   * the delay sends nothing (the backend has A), and A → B → C sends C once.
   */
  pushSize() {
    if (!this.term) return;
    const { cols, rows } = this.term.size;
    if (cols < 2 || rows < 1) return;
    const status = this.info.status;
    if (status === 'exited' || status === 'error') return;
    clearTimeout(this.resizeTimer);
    const key = `${cols}x${rows}`;
    if (key === this.sentSize) return;
    this.resizeTimer = setTimeout(() => {
      this.sentSize = key;
      this.ws.api.resize(this.id, cols, rows).catch(error => {
        this.sentSize = '';
        if (error?.status === 401) this.ws.authFailed();
      });
    }, 120);
  }

  dispose() {
    this.disposed = true;
    this.cancelRelease();
    this.poller.stop();
    this.input?.close();
    clearTimeout(this.resizeTimer);
    clearTimeout(this.highlightTimer);
    if (this.fitFrame) cancelAnimationFrame(this.fitFrame);
    this.resizeObserver?.disconnect();
    this.logView.dispose();
    this.term?.dispose();
    this.docView?.dispose();
    this.node.remove();
  }
}
