// xterm.js wrapper shared by every pane kind (shell, SSH, UART). Uses the UMD globals served at
// /vendor/xterm.js (Terminal) and /vendor/addon-fit.js (FitAddon.FitAddon).
//
// Terminal output is untrusted data, and this release sends no automatically generated input:
//  1. Parser hooks swallow every query that would make xterm answer by itself (DA1/2/3,
//     DSR/CPR, DECRQM, window reports, XTVERSION, DECRQSS, XTGETTCAP, OSC colour queries) on
//     all pane kinds. Mouse-tracking and focus-reporting mode sets are ignored, so xterm never
//     produces mouse or focus reports; mouse selection keeps working. OSC 52 (clipboard) and
//     OSC 8 (links) are blocked; titles are only reported as plain text.
//  2. Exact provenance instead of a time window: onData is accepted only while the browser is
//     dispatching a trusted keydown/keypress/input/paste event to this terminal, during our own
//     user-initiated paste call, or as the text committed by an IME composition with a trusted
//     start. Any other data (replies produced while parsing output, focus or mouse reports) is dropped, even if it
//     happens to coincide with a gesture.
//     Each accepted chunk carries the gesture epoch: the input lease, or the share epoch of a
//     shared pane, in force when the gesture began. options.epoch() gives it, or null; it is
//     opaque here and compared by identity, so the same value means the same lease and run.
//     Asynchronous gestures (Ctrl+Shift+V clipboard read, IME composition, large-paste
//     confirmation) capture it at the start and are discarded at completion if the lease moved,
//     even when the human holds input again by then.
//  3. Replay is display-only: while retained output is being parsed (initial load, retention
//     reset) every onData is dropped until xterm's write callback confirms the parse finished.
//  4. Screen writes are capped while xterm is behind; the dropped span is noted on screen with a
//     parser-safe resync line, and the pane's log keeps every character.

import { readClipboard, writeClipboard } from './gesture.js';
import { hasMenu } from './menu.js';

export const MAX_PENDING_WRITE_CHARS = 2 * 1024 * 1024;
export const LARGE_PASTE_CHARS = 16 * 1024;
export const SCROLLBACK_LINES = 50_000;

const TERMINAL_FONT = '"Loom Terminal", "SF Mono", Menlo, Consolas, "DejaVu Sans Mono", ui-monospace, monospace';

export async function loadTerminalFont() {
  const fonts = document.fonts;
  // xterm measures character cells when the first pane opens.
  await Promise.allSettled(['400', '700', 'italic 400', 'italic 700'].map(style => fonts.load(`${style} 13px "Loom Terminal"`)));
}

// What xterm changes on its helper textarea for a right-click (Clipboard.ts moveTextAreaUnderMouseCursor).
const HELPER_PLACE = ['left', 'top', 'width', 'height', 'zIndex'];

const USER_EVENTS = new Set(['keydown', 'keypress', 'input', 'beforeinput', 'paste', 'textInput']);
// DEC private modes whose only effect is to make the terminal generate input on its own.
export const REPORTING_MODES = new Set([9, 1000, 1001, 1002, 1003, 1004, 1005, 1006, 1015, 1016]);

const THEME = {
  background: '#0b0f14', foreground: '#d8dee6', cursor: '#8be4bd', cursorAccent: '#0b0f14',
  selectionBackground: '#2f4a5f', black: '#1b2229', red: '#ff7b72', green: '#8be4bd', yellow: '#e3c46b',
  blue: '#79b8ff', magenta: '#d2a8ff', cyan: '#76e3ea', white: '#c9d1d9', brightBlack: '#6e7681',
  brightRed: '#ffa198', brightGreen: '#b4f0d4', brightYellow: '#f2d98b', brightBlue: '#a5d6ff',
  brightMagenta: '#e2c5ff', brightCyan: '#b3f0ff', brightWhite: '#f0f6fc',
};

/** Flatten xterm CSI params ((number | number[])[]) to numbers. */
const flat = params => Array.from(params, p => (Array.isArray(p) ? p[0] : p));

/** True when every mode in a DECSET/DECRST only enables self-generated reports. */
export function onlyReportingModes(params) {
  const modes = flat(params);
  return modes.length > 0 && modes.every(mode => REPORTING_MODES.has(mode));
}

export class TermView {
  /**
   * @param {{
   *   kind:'shell'|'ssh'|'uart',
   *   onUserInput:(data:string, epoch:object|number|null)=>void,
   *   epoch:()=>object|number|null,
   *   onDroppedInput?:(info:{reason:string, chars:number})=>void,
   *   onTitle?:(title:string)=>void,
   *   onLargePaste?:(text:string)=>boolean,
   * }} options
   */
  constructor(options) {
    const TerminalCtor = globalThis.Terminal;
    const FitCtor = globalThis.FitAddon?.FitAddon;
    if (typeof TerminalCtor !== 'function') throw new Error('xterm.js is not loaded (/vendor/xterm.js)');
    this.o = options;
    this.pending = 0;
    this.replaying = 0;
    this.pasting = null; // { epoch } while our own user paste is being fed to xterm
    this.composing = null; // { epoch } from a trusted compositionstart
    this.composed = null; // { text, epoch } until xterm emits the pending commit
    this.dropping = false;
    this.droppedRun = 0;
    this.stats = { blockedQueries: 0, droppedGenerated: 0, droppedDuringReplay: 0, droppedChars: 0 };
    this.disposables = [];
    this.term = new TerminalCtor({
      scrollback: SCROLLBACK_LINES,
      convertEol: false,
      cursorBlink: false,
      allowProposedApi: false,
      windowOptions: {},
      fontFamily: TERMINAL_FONT,
      fontSize: 13,
      lineHeight: 1.1,
      theme: THEME,
    });
    this.fitAddon = FitCtor ? new FitCtor() : null;
    if (this.fitAddon) this.term.loadAddon(this.fitAddon);
    this.installParserHooks();
    this.disposables.push(this.term.onData(data => this.fromTerminal(data)));
    this.disposables.push(this.term.onBinary(data => this.fromTerminal(data)));
    this.term.attachCustomKeyEventHandler(event => this.onKey(event));
  }

  open(host) {
    this.host = host;
    this.term.open(host);
    if (this.field) hasMenu(this.field);
    this.listen(host, 'paste', this.onPaste, true);
    this.listen(host, 'compositionstart', event => {
      if (event.isTrusted) this.composing = { epoch: this.o.epoch() };
    }, true);
    this.listen(host, 'compositionend', event => {
      const started = this.composing;
      this.composing = null;
      // The trusted start decides: Chrome dispatches the end itself with isTrusted false, however
      // the composition ended (seen in 159). Terminal output can't dispatch either event.
      // A cancelled composition (no text) commits nothing, so its epoch must not wait for the next key.
      if (started && event.data) this.composed = { text: event.data, epoch: started.epoch };
    }, true);
    // A right-click makes xterm move its helper textarea under the pointer for the browser's own
    // menu: on mousedown in Firefox, on contextmenu elsewhere. Remember its place before that.
    this.listen(host, 'mousedown', event => { this.helperPlace = event.button === 2 ? this.readHelper() : null; }, true);
    this.listen(host, 'contextmenu', () => { this.helperPlace ??= this.readHelper(); }, true);
  }

  readHelper() {
    const style = this.term.textarea?.style;
    return style ? Object.fromEntries(HELPER_PLACE.map(name => [name, style[name]])) : null;
  }

  /**
   * A Loom menu opens instead of the browser's: put the helper textarea back where it was. Left
   * under the pointer it would cover the text there, and an input method would open its
   * candidates there, until the cursor moves. (Its copied selection goes when it loses the focus.)
   */
  settleHelper() {
    if (this.helperPlace && this.term.textarea) Object.assign(this.term.textarea.style, this.helperPlace);
    this.helperPlace = null;
  }

  listen(target, type, handler, capture) {
    target.addEventListener(type, handler, { capture });
    this.disposables.push({ dispose: () => target.removeEventListener(type, handler, { capture }) });
  }

  /**
   * Where did the data xterm just emitted come from? Returns { epoch } for user input (epoch is
   * the lease when the gesture began, possibly null) or null for anything terminal-generated.
   */
  provenance(data) {
    if (this.pasting) return { epoch: this.pasting.epoch };
    const event = globalThis.event;
    const trustedInput = event?.isTrusted && USER_EVENTS.has(event.type) && this.host?.contains(event.target);
    // xterm may flush a pending composition synchronously before processing the
    // next keydown. The textarea text can differ from CompositionEvent.data.
    const composed = this.composed;
    if (composed && !data.includes('\x1b')
        && (data === composed.text || (trustedInput && event.type === 'keydown'))) {
      this.composed = null;
      return { epoch: composed.epoch };
    }
    if (trustedInput) {
      // A focus report can't be typed by one key; never let one through.
      if (data === '\x1b[I' || data === '\x1b[O') return null;
      // Text arriving inside an IME composition belongs to the lease the composition began in.
      return { epoch: this.composing ? this.composing.epoch : this.o.epoch() };
    }
    return null;
  }

  fromTerminal(data) {
    if (this.replaying > 0) {
      this.stats.droppedDuringReplay++;
      this.o.onDroppedInput?.({ reason: 'replay', chars: data.length });
      return;
    }
    const origin = this.provenance(data);
    if (!origin) {
      this.stats.droppedGenerated++;
      return;
    }
    // The receiver makes the final check of origin.epoch against the lease in force now.
    this.o.onUserInput(data, origin.epoch ?? null);
  }

  stale(chars) {
    this.stats.droppedStale = (this.stats.droppedStale ?? 0) + 1;
    this.o.onDroppedInput?.({ reason: 'lease', chars });
  }

  onKey(event) {
    if (event.type !== 'keydown') return true;
    const key = event.key.toLowerCase();
    if (event.ctrlKey && event.shiftKey && !event.altKey && key === 'c') {
      const text = this.term.getSelection();
      if (text) writeClipboard(text);
      event.preventDefault();
      return false;
    }
    if (event.ctrlKey && event.shiftKey && !event.altKey && key === 'v') {
      event.preventDefault();
      this.pasteFromClipboard();
      return false;
    }
    return true;
  }

  /**
   * Ctrl+Shift+V and the menu's Paste: the clipboard read is asynchronous, so bind it to the lease
   * at the keypress or click. Resolves 'failed' (no clipboard, or refused), 'empty', or 'done' once
   * the text went to paste(), which checks the lease again and may still discard it.
   */
  async pasteFromClipboard() {
    const epoch = this.o.epoch();
    if (epoch === null) { this.stale(0); return 'done'; }
    const { text, failed } = await readClipboard();
    if (failed) return 'failed';
    if (!text) return 'empty';
    this.paste(text, epoch);
    return 'done';
  }

  onPaste = event => {
    const text = event.clipboardData?.getData('text') ?? '';
    if (text.length > LARGE_PASTE_CHARS) {
      event.preventDefault();
      event.stopPropagation();
      this.paste(text, this.o.epoch());
    }
  };

  /**
   * User-initiated paste through xterm so bracketed-paste mode is honoured. `epoch` is the lease
   * when the paste gesture began; it is checked before and after the large-paste confirmation.
   */
  paste(text, epoch) {
    if (!text || this.disposed) return;
    if (epoch === null || epoch === undefined || epoch !== this.o.epoch()) return this.stale(text.length);
    if (text.length > LARGE_PASTE_CHARS && this.o.onLargePaste && !this.o.onLargePaste(text)) return;
    if (epoch !== this.o.epoch()) return this.stale(text.length);
    this.pasting = { epoch };
    try { this.term.paste(text); } finally { this.pasting = null; }
  }

  installParserHooks() {
    const parser = this.term.parser;
    const swallow = () => { this.stats.blockedQueries++; return true; };
    const add = disposable => this.disposables.push(disposable);
    add(parser.registerOscHandler(52, swallow));
    add(parser.registerOscHandler(8, swallow));
    for (const n of [0, 1, 2]) {
      add(parser.registerOscHandler(n, data => {
        if (n !== 1) this.o.onTitle?.(String(data).slice(0, 200));
        return true;
      }));
    }
    for (const id of [
      { final: 'c' }, { prefix: '>', final: 'c' }, { prefix: '=', final: 'c' },
      { final: 'n' }, { prefix: '?', final: 'n' },
      { intermediates: '$', final: 'p' }, { prefix: '?', intermediates: '$', final: 'p' },
      { final: 't' }, { prefix: '>', final: 'q' },
    ]) add(parser.registerCsiHandler(id, swallow));
    for (const id of [{ intermediates: '$', final: 'q' }, { intermediates: '+', final: 'q' }]) {
      add(parser.registerDcsHandler(id, swallow));
    }
    for (const n of [4, 10, 11, 12, 17, 19]) {
      add(parser.registerOscHandler(n, data => (data.includes('?') ? swallow() : false)));
    }
    // Mouse tracking and focus reporting: ignore the mode set when it only enables reports.
    // A mixed sequence falls through; provenance still drops any report xterm generates.
    add(parser.registerCsiHandler({ prefix: '?', final: 'h' }, params => onlyReportingModes(params) && swallow()));
  }

  write(data) {
    if (!data) return;
    if (this.dropping || this.pending + data.length > MAX_PENDING_WRITE_CHARS) {
      this.dropping = true;
      this.droppedRun += data.length;
      this.stats.droppedChars += data.length;
      if (this.pending === 0) this.resync();
      return;
    }
    this.pending += data.length;
    this.term.write(data, () => this.written(data.length));
  }

  /** Retained output: rendered display-only, nothing it provokes is sent anywhere. */
  replay(data) {
    if (!data) return;
    this.replaying++;
    this.pending += data.length;
    this.term.write(data, () => {
      this.replaying--;
      this.written(data.length);
    });
  }

  written(n) {
    this.pending -= n;
    if (this.pending === 0 && this.dropping) this.resync();
  }

  resync() {
    const n = this.droppedRun;
    this.dropping = false;
    this.droppedRun = 0;
    // CAN aborts a half-parsed sequence; SGR reset; reverse-video note.
    this.note(`\x18\x1b[0m\r\n\x1b[7m … ${n.toLocaleString()} characters not drawn (kept in the log view) \x1b[0m\r\n`);
  }

  /** A local, parser-safe annotation line. Never sent to the backend. */
  note(text) {
    const line = text.startsWith('\x18') ? text : `\x18\x1b[0m\r\n\x1b[2m${text}\x1b[0m\r\n`;
    this.pending += line.length;
    this.term.write(line, () => this.written(line.length));
  }

  /** Clear stale state after the backend reports that retention skipped output. */
  reset() {
    this.term.reset();
  }

  /** Fit to the host; returns the new size when it changed. */
  fit() {
    if (!this.fitAddon || !this.host?.isConnected || !this.host.clientWidth || !this.host.clientHeight) return null;
    const before = `${this.term.cols}x${this.term.rows}`;
    const proposed = this.fitAddon.proposeDimensions?.();
    if (!proposed || !(proposed.cols >= 2) || !(proposed.rows >= 1)) return null;
    this.fitAddon.fit();
    const after = `${this.term.cols}x${this.term.rows}`;
    return before === after ? null : { cols: this.term.cols, rows: this.term.rows };
  }

  get size() {
    return { cols: this.term.cols, rows: this.term.rows };
  }

  /** Remember the scroll position across DOM re-parenting. */
  saveViewport() {
    const buffer = this.term.buffer.active;
    return { y: buffer.viewportY, bottom: buffer.viewportY >= buffer.baseY };
  }

  restoreViewport(state) {
    if (!state) return;
    if (state.bottom) this.term.scrollToBottom();
    else this.term.scrollToLine(state.y);
  }

  setInputEnabled(enabled) {
    this.term.options.cursorStyle = enabled ? 'block' : 'underline';
    this.term.options.cursorInactiveStyle = enabled ? 'outline' : 'none';
  }

  focus() { this.term.focus(); }

  /** The element that has the keyboard while the terminal does. */
  get field() { return this.term.textarea; }

  selection() { return this.term.getSelection(); }

  selectAll() { this.term.selectAll(); }

  scrollToLatest() { this.term.scrollToBottom(); }

  /** A full-screen program (an editor, a pager) is on: it has no scrollback, and only it can redraw its screen. */
  get fullScreen() { return this.term.buffer.active.type === 'alternate'; }

  /**
   * Empty the screen and scrollback of this window, keeping the cursor's line (the prompt). Nothing
   * is sent: the program, the server's output, the log view and other windows don't know.
   *
   * xterm's clear() does nothing when the cursor is on the first row without scrollback, whatever
   * is below it. Then the rows below are erased by a local write: to row 2, erase it and the rest,
   * back to row 1. It keeps the column and leaves the program's saved cursor alone.
   * Past the end of a full row the cursor waits to wrap, and any move would end that: the next
   * letter would overwrite the last one. From there erasing to the end takes just the rows below.
   *
   * Output xterm has not drawn yet goes first: where the cursor is, is known only after it.
   */
  clear() {
    if (this.disposed || this.fullScreen) return;
    this.term.clearSelection();
    if (this.pending) { this.term.write('', () => this.clear()); return; }
    const { baseY, cursorX, cursorY } = this.term.buffer.active;
    if (baseY !== 0 || cursorY !== 0) { this.term.clear(); return; }
    if (this.term.rows < 2) return;
    const erase = cursorX >= this.term.cols ? '\x1b[J' : '\x1b[2d\x1b[2K\x1b[J\x1b[1d';
    this.pending += erase.length;
    this.term.write(erase, () => this.written(erase.length));
  }

  dispose() {
    this.disposed = true;
    for (const d of this.disposables.splice(0)) { try { d.dispose(); } catch { /* already gone */ } }
    this.term.dispose();
  }
}
