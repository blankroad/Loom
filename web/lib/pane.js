// One pane: the same component for local shells, OpenSSH, UART and CAN or Ethernet capture. A thin
// header carries the stable backend ID, kind, status, input owner, agent markers and a few controls; the body holds
// the xterm screen and, on demand, the full retained log in the same frame.

import { CAPTURE_KINDS } from './api.js';
import { epochStillValid, leaseEpoch } from './gesture.js';
import { LogStore } from './logstore.js';
import { LogView } from './logview.js';
import { InputQueue, OutputPoller } from './streams.js';
import { creatorName, creatorTag, displayName, headerText, ownerName, renameValue, watchersOf } from './tabs.js';
import { TermView } from './termview.js';

const KIND_LABEL = { shell: 'sh', ssh: 'ssh', uart: 'uart', can: 'CAN', eth: 'ETH' };

const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};

export class PaneView {
  /**
   * @param {object} info backend pane record
   * @param {object} ws workspace callbacks: api, notify, focus, swapWith, close, reopen,
   *   toggleInput, paneOptions, shortcut, onReset, authFailed, refresh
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
    this.store = new LogStore();
    this.logView = new LogView(this.store, {
      label: this.label(),
      fileName: () => `loom-pane-${this.id}-${new Date().toISOString().replace(/[:.]/g, '-')}`,
    });
    this.body.append(this.logView.root);

    this.term = new TermView({
      kind: info.kind,
      onUserInput: (data, epoch) => this.userInput(data, epoch),
      epoch: () => leaseEpoch(this.info),
      onDroppedInput: ({ reason }) => (reason === 'replay'
        ? this.throttledNotice('replay', `Pane #${this.id}: keys pressed while retained output was redrawing were not sent.`)
        : this.staleNotice()),
      onTitle: title => { this.termTitle = title; this.renderHeader(); },
      onLargePaste: text => window.confirm(`Paste ${text.length.toLocaleString()} characters into pane #${this.id}?`),
    });
    this.term.open(this.screen);

    this.input = new InputQueue({
      send: (data, generation) => this.sendInput(data, generation),
      onDrop: ({ chars, error }) => this.inputDropped(chars, error),
    });
    this.poller = new OutputPoller({
      read: (cursor, signal) => ws.api.output(this.id, cursor, signal),
      onData: (data, meta) => this.output(data, meta),
      onError: (error, attempt) => this.readError(error, attempt),
      isHidden: () => document.hidden,
    });

    this.resizeObserver = new ResizeObserver(() => this.scheduleFit());
    this.resizeObserver.observe(this.screen);
    this.update(info);
    this.poller.start();
  }

  label() {
    return `#${this.id} ${displayName(this.info)}`;
  }

  buildDom() {
    this.grip = el('span', { className: 'grip', draggable: true, tabIndex: -1 });
    this.grip.title = 'Drag onto another pane: centre swaps, an edge docks beside it';
    this.number = el('b', { className: 'num' });
    this.kind = el('span', { className: 'kind' });
    this.grip.append(this.number, this.kind);
    this.titleEl = el('span', { className: 'ptitle' });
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
    this.dirtyEl.title = 'You typed here and have not marked the terminal ready. The agent cannot take input until you release it as ready.';
    this.watchEl = el('span', { className: 'tag tag-watch', textContent: 'watched', hidden: true });
    this.watchEl.title = 'The agent is observing this pane (observation does not take input)';
    this.ownerBtn = el('button', { type: 'button', className: 'owner' });
    this.logBtn = el('button', { type: 'button', className: 'icon log', textContent: 'log' });
    this.logBtn.setAttribute('aria-pressed', 'false');
    this.logBtn.title = 'Full log view (Ctrl+Shift+L)';
    this.moveSel = el('select', { className: 'move' });
    this.moveSel.title = 'Swap with another pane (Ctrl+Shift+Alt+Arrow) or move to another tab';
    this.closeBtn = el('button', { type: 'button', className: 'icon close', textContent: '×' });
    // One row in a wide pane. A narrow pane (style.css @container pane) wraps at the break:
    // number, name, rename, move and close stay on the first row; status, creator, marks,
    // input holder and log go to the second.
    this.head = el('header', { className: 'phead' },
      this.grip, this.titleEl, this.detailEl, this.renameInput, this.renameBtn, this.statusEl, this.agentMade, this.dirtyEl, this.watchEl,
      el('span', { className: 'spacer' }), this.ownerBtn, this.logBtn, this.moveSel, this.closeBtn, el('span', { className: 'pbreak' }));

    this.screen = el('div', { className: 'screen' });
    this.endedText = el('span');
    this.reopenBtn = el('button', { type: 'button', textContent: 'Reopen' });
    this.endedSave = el('button', { type: 'button', textContent: 'Save log' });
    this.endedClose = el('button', { type: 'button', textContent: 'Close' });
    this.ended = el('div', { className: 'ended', hidden: true }, this.endedText, this.reopenBtn, this.endedSave, this.endedClose);
    this.ended.setAttribute('role', 'status');
    this.body = el('div', { className: 'pbody' }, this.screen);
    this.node = el('section', { className: 'pane', tabIndex: -1 }, this.head, this.body, this.ended);
    this.node.dataset.pane = String(this.id);

    this.node.addEventListener('focusin', () => this.ws.focus(this.id, { fromDom: true }));
    this.node.addEventListener('pointerdown', () => this.ws.focus(this.id, { fromDom: true }), true);
    this.head.addEventListener('pointerdown', event => {
      if (event.target.closest('button,select,input')) return;
      queueMicrotask(() => this.focusContent());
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

  /** Apply a backend record. */
  update(info) {
    const before = this.info;
    this.info = { ...this.info, ...info };
    const status = this.info.status;
    const ended = status === 'exited' || status === 'error';
    if (ended && !(before.status === 'exited' || before.status === 'error')) this.poller.finish();
    // Unsent keys typed under an older lease are dropped, never carried into the new one.
    if (this.info.generation !== before.generation || this.info.owner !== 'human') this.input.expire(this.info.generation);
    this.renderHeader();
    this.ended.hidden = !ended;
    if (ended) {
      const code = this.info.exitCode;
      this.endedText.textContent = status === 'error'
        ? 'Session failed to run' + (code != null ? ` (code ${code})` : '')
        : 'Session ended' + (code != null ? ` · exit ${code}` : '');
      this.reopenBtn.hidden = !this.ws.canReopen(this.id);
    }
  }

  renderHeader() {
    const { kind, title, owner, status, dirty } = this.info;
    const readOnly = CAPTURE_KINDS.includes(kind);
    const captureLabel = `Read-only ${KIND_LABEL[kind]} capture`;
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
    this.titleEl.hidden = !!this.renaming;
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
    const label = ownerName(this.info) ?? 'free';
    this.ownerBtn.textContent = readOnly ? 'RX only' : '⌨ ' + label;
    this.ownerBtn.dataset.owner = owner ?? 'none';
    this.ownerBtn.title = readOnly ? captureLabel
      : owner === 'human'
      ? 'You have keyboard input. Click to release (Ctrl+Shift+X).'
      : owner === 'agent'
        ? `${label === 'agent' ? 'The agent' : 'Agent ' + label} has keyboard input. Click to take over (Ctrl+Shift+X).`
        : 'Nobody has input. Keys are not sent until you take it: click or press Ctrl+Shift+X.';
    this.ownerBtn.setAttribute('aria-label', readOnly ? captureLabel : `Pane ${this.id} input: ${label}`);
    this.ownerBtn.disabled = readOnly || status === 'exited' || status === 'error';
    this.term.setInputEnabled(owner === 'human');
    this.node.setAttribute('aria-label', `Pane ${this.id}, ${shown.name}, ${KIND_LABEL[kind] ?? kind}, ${title || ''}`
      + (creator ? `, opened by ${creator === 'agent' ? 'the agent' : 'agent ' + creator}` : '')
      + `, ${readOnly ? 'read-only capture' : 'input ' + label}`
      + (watchers.length ? `, watched by ${watchers.join(' ')}` : ''));
    this.closeBtn.title = creator ? `Close agent pane #${this.id}` : `Close pane #${this.id}`;
    this.closeBtn.setAttribute('aria-label', this.closeBtn.title);
  }

  /** Swap list for the accessible move fallback, plus the other tabs this pane can move to. */
  setPeers(peers, tabs = []) {
    const options = [el('option', { value: '', textContent: '⇄' })];
    for (const peer of peers) {
      if (peer.id !== this.id) options.push(el('option', { value: String(peer.id), textContent: `swap with #${peer.id} ${displayName(peer.info)}` }));
    }
    if (tabs.length) {
      const group = el('optgroup', { label: 'Move to tab' });
      for (const tab of tabs) group.append(el('option', { value: 'tab:' + tab.key, textContent: `move to ${tab.label}` }));
      options.push(group);
    }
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

  focusContent() {
    if (this.logView.visible) this.logView.focus();
    else this.term.focus();
  }

  toggleLog(force) {
    const on = force ?? !this.logView.visible;
    this.logView.show(on);
    this.screen.hidden = on;
    this.logBtn.setAttribute('aria-pressed', String(on));
    if (!on) this.scheduleFit();
    this.focusContent();
  }

  // ---- output ----

  output(data, { reset, first }) {
    if (this.disposed) return;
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

  /** Final check of a user gesture: it sends only under the lease it began in. */
  userInput(data, epoch) {
    const { owner, status } = this.info;
    if (status !== 'running') {
      this.throttledNotice('status', `Pane #${this.id} is ${status}; keys were not sent.`);
      return;
    }
    if (owner !== 'human') {
      const who = owner === 'agent' ? 'The agent has input' : 'Nobody has input';
      this.throttledNotice('owner', `Pane #${this.id}: ${who}. Keys are not sent until you take input.`,
        { action: 'Take input', run: () => this.ws.toggleInput(this.id) });
      return;
    }
    if (!epochStillValid(epoch, this.info)) return this.staleNotice();
    this.input.push(data, epoch);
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

  async sendInput(data, generation) {
    await this.ws.api.input(this.id, data, generation);
    // The backend marks a pane dirty on every accepted human write; mirror it at once so a
    // release right after typing asks the ready question without waiting for the next list.
    if (!this.info.dirty && this.info.generation === generation) {
      this.info.dirty = true;
      this.renderHeader();
    }
    this.poller.poke();
  }

  /** Ask how to release a pane the user typed in. Resolves 'ready', 'plain' or null. */
  askRelease() {
    this.releaseAsk?.remove();
    return new Promise(resolve => {
      const ready = el('button', { type: 'button', textContent: 'Ready · release' });
      const plain = el('button', { type: 'button', textContent: 'Release, keep protected' });
      const cancel = el('button', { type: 'button', textContent: 'Cancel' });
      const box = el('div', { className: 'release-ask' },
        el('p', { textContent: `You typed in pane #${this.id}. Is the program back at a clean prompt, with nothing half-typed, so the agent can use it?` }),
        el('div', {}, ready, plain, cancel));
      box.setAttribute('role', 'alertdialog');
      box.setAttribute('aria-label', `Release input for pane ${this.id}`);
      const done = answer => {
        box.remove();
        this.releaseAsk = null;
        resolve(answer);
        this.focusContent();
      };
      ready.addEventListener('click', () => done('ready'));
      plain.addEventListener('click', () => done('plain'));
      cancel.addEventListener('click', () => done(null));
      box.addEventListener('keydown', event => { if (event.key === 'Escape') { event.stopPropagation(); done(null); } });
      this.releaseAsk = box;
      this.body.append(box);
      plain.focus();
    });
  }

  inputDropped(chars, error) {
    if (error?.status === 401) return this.ws.authFailed();
    const why = error?.stale ? 'input lease changed'
      : error?.status === 409 ? `refused: ${error.message}` : error?.message ?? 'send failed';
    this.ws.notify(`Pane #${this.id}: ${chars} typed characters not sent (${why}). Nothing is resent automatically.`, 'warn');
    if (error?.status === 409 || error?.status === 404) this.ws.refresh();
  }

  // ---- size ----

  scheduleFit() {
    if (this.fitFrame || this.disposed) return;
    this.fitFrame = requestAnimationFrame(() => {
      this.fitFrame = 0;
      if (this.screen.hidden) return;
      this.term.fit();
      // A pane in a hidden tab has no size yet: never report xterm's default to the backend.
      if (!this.screen.clientWidth || !this.screen.clientHeight) return;
      this.pushSize();
    });
  }

  /** Tell the backend the display size; debounced, independent of input ownership. */
  pushSize() {
    const { cols, rows } = this.term.size;
    const key = `${cols}x${rows}`;
    if (key === this.sentSize || cols < 2 || rows < 1) return;
    const status = this.info.status;
    if (status === 'exited' || status === 'error') return;
    clearTimeout(this.resizeTimer);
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
    this.poller.stop();
    this.input.close();
    clearTimeout(this.resizeTimer);
    clearTimeout(this.highlightTimer);
    if (this.fitFrame) cancelAnimationFrame(this.fitFrame);
    this.resizeObserver.disconnect();
    this.logView.dispose();
    this.term.dispose();
    this.node.remove();
  }
}
