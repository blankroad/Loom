// Virtualized view of a pane's LogStore: timestamped plain-text lines, filter, follow-tail,
// and download. Lives inside the same pane as the terminal (no separate output pane).
// Text is rendered with textContent only.

import { stamp } from './logstore.js';
import { hasMenu, selectionIn } from './menu.js';

const ROW_PX = 17;
const OVERSCAN = 30;

/** A line's text as shown: a gap (output the server no longer had) keeps its marks. */
const shownText = line => (line.gap ? `— ${line.s} —` : line.s);

export function download(name, text) {
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};

export class LogView {
  constructor(store, { label, fileName }) {
    this.store = store;
    this.fileName = fileName;
    this.query = '';
    this.matches = null;
    this.matchedVersion = -1;
    this.follow = true;
    this.frame = 0;
    this.shownVersion = -1;
    this.drawn = new WeakMap(); // row → the line it shows: its place in the store may change

    this.filter = el('input', { type: 'search', placeholder: 'Filter', spellcheck: false, className: 'lv-filter' });
    this.filter.setAttribute('aria-label', label + ' log filter');
    this.count = el('span', { className: 'lv-count' });
    this.stamps = el('input', { type: 'checkbox', checked: true });
    const stampLabel = el('label', { className: 'lv-check', title: 'Show arrival times' }, this.stamps, 'time');
    this.saveText = el('button', { type: 'button', textContent: 'Save .log', title: 'Download plain-text log with times' });
    this.saveRaw = el('button', { type: 'button', textContent: 'Raw', title: 'Download raw output including escape sequences' });
    this.tail = el('button', { type: 'button', textContent: '↓ Latest', hidden: true, className: 'lv-tail' });
    this.bar = el('div', { className: 'lv-bar' }, this.filter, this.count, stampLabel, this.tail, this.saveText, this.saveRaw);

    this.spacer = el('div', { className: 'lv-spacer' });
    this.rows = el('div', { className: 'lv-rows' });
    this.scroller = hasMenu(el('div', { className: 'lv-scroll', tabIndex: 0 }, this.spacer, this.rows));
    this.scroller.setAttribute('role', 'log');
    this.scroller.setAttribute('aria-label', label + ' full log');
    this.root = el('div', { className: 'logview', hidden: true }, this.bar, this.scroller);

    this.filter.addEventListener('input', () => this.applyFilter());
    this.stamps.addEventListener('change', () => { this.shownVersion = -1; this.schedule(); });
    this.scroller.addEventListener('scroll', () => {
      const atEnd = this.scroller.scrollTop + this.scroller.clientHeight >= this.scroller.scrollHeight - ROW_PX;
      this.follow = atEnd;
      this.tail.hidden = atEnd;
      this.shownVersion = -1;
      this.schedule();
    });
    this.tail.addEventListener('click', () => { this.follow = true; this.schedule(); this.scroller.focus(); });
    this.saveText.addEventListener('click', () => download(this.fileName() + '.log', this.store.toText({ timestamps: true })));
    this.saveRaw.addEventListener('click', () => download(this.fileName() + '.raw.txt', this.store.rawText()));
  }

  get visible() { return !this.root.hidden; }

  show(on) {
    this.root.hidden = !on;
    if (on) { this.shownVersion = -1; this.schedule(); }
  }

  /** Search for what the filter field holds. Another search can have as many results: draw it anyway. */
  applyFilter() {
    this.query = this.filter.value;
    this.matches = null;
    this.follow = true;
    this.shownVersion = -1;
    this.schedule();
  }

  setFilter(text) {
    this.filter.value = text;
    this.applyFilter();
  }

  /**
   * What a menu opened on `target` (null: by the keyboard) is about, as drawn now: the line under
   * the pointer, or the one the selection begins in, and the selection (lib/menus.js logMenu).
   */
  menuAbout(target) {
    const { range, crosses = false } = selectionIn(this.scroller);
    const from = range?.startContainer;
    const row = (target ?? (from?.nodeType === 3 ? from.parentNode : from))?.closest?.('.lv-row') ?? null;
    const line = this.drawn.get(row);
    return {
      row, line: line ? { text: shownText(line), timed: `${stamp(line.t)}  ${shownText(line)}` } : null,
      ...(range ? this.selected(range) : { text: '', words: '' }), crosses,
    };
  }

  /** The selected part of the rows: `text` with the times that are in it, `words` without them. */
  selected(range) {
    const offset = (node, at, part) => (node.nodeType === 3 ? at : at ? part.textContent.length : 0);
    const cut = part => {
      if (!part || !range.intersectsNode(part)) return '';
      const { startContainer: from, startOffset, endContainer: to, endOffset } = range;
      return part.textContent.slice(part.contains(from) ? offset(from, startOffset, part) : 0,
        part.contains(to) ? offset(to, endOffset, part) : undefined);
    };
    const lines = [...this.rows.querySelectorAll('.lv-row')].filter(row => range.intersectsNode(row))
      .map(row => ({ time: cut(row.querySelector('time')), words: cut(row.querySelector('span')) }));
    // A selection can end at the very start of the next line (a triple click), or begin at a line's end.
    const none = line => line && !line.time && !line.words;
    if (none(lines.at(-1))) lines.pop();
    if (none(lines[0])) lines.shift();
    return { text: lines.map(({ time, words }) => [time, words].filter(Boolean).join('  ')).join('\n'), words: lines.map(line => line.words).join('\n') };
  }

  /** Call when the store changed. Cheap when hidden. */
  changed() {
    if (this.visible) this.schedule();
  }

  schedule() {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => { this.frame = 0; this.paint(); });
  }

  indices() {
    if (!this.query) return null;
    if (this.matches === null || this.matchedVersion !== this.store.version) {
      this.matches = this.store.search(this.query);
      this.matchedVersion = this.store.version;
    }
    return this.matches;
  }

  paint() {
    if (!this.visible) return;
    const picked = this.indices();
    const total = picked ? picked.length : this.store.length;
    const evicted = this.store.evictedLines;
    this.count.textContent = (picked ? `${total} / ${this.store.length}` : `${total}`) + ' lines' +
      (evicted ? ` · ${evicted} older dropped` : '');
    this.spacer.style.height = total * ROW_PX + 'px';
    if (this.follow) this.scroller.scrollTop = this.scroller.scrollHeight;
    const top = this.scroller.scrollTop;
    const first = Math.max(0, Math.floor(top / ROW_PX) - OVERSCAN);
    const last = Math.min(total, Math.ceil((top + this.scroller.clientHeight) / ROW_PX) + OVERSCAN);
    const key = `${this.store.version}:${first}:${last}:${total}`;
    if (key === this.shownVersion) return;
    this.shownVersion = key;
    const withTime = this.stamps.checked;
    const fragment = document.createDocumentFragment();
    for (let i = first; i < last; i++) {
      const line = this.store.line(picked ? picked[i] : i);
      if (!line) continue;
      const row = el('div', { className: line.gap ? 'lv-row lv-gap' : 'lv-row' });
      if (withTime) row.append(el('time', { textContent: stamp(line.t) }));
      row.append(el('span', { textContent: shownText(line) }));
      this.drawn.set(row, { s: line.s, t: line.t, gap: line.gap });
      fragment.append(row);
    }
    this.rows.style.transform = `translateY(${first * ROW_PX}px)`;
    this.rows.replaceChildren(fragment);
  }

  focus() {
    this.scroller.focus({ preventScroll: true });
  }

  dispose() {
    if (this.frame) cancelAnimationFrame(this.frame);
  }
}
