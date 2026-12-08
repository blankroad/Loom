// Per-pane retained log. The xterm screen shows the rich view; this keeps a compact plain-text
// copy of every line with its arrival time, plus the raw stream, so the full history stays
// searchable and downloadable after the terminal's scrollback has rolled over.
// Bounded: whole lines are evicted from the front in chunks and counted, so the view can say
// how much fell out of the window. Terminal bytes are data, never interpreted beyond display.

export const MAX_LOG_CHARS = 16 * 1024 * 1024;
export const MAX_LOG_LINES = 250_000;
export const MAX_RAW_CHARS = 8 * 1024 * 1024;
export const MAX_LINE_CHARS = 64 * 1024;
const EVICT_CHUNK = 1024;

// Parser states for stripping escape sequences that may be split across chunks.
const TEXT = 0, ESC = 1, CSI = 2, STR = 3, STR_ESC = 4, CHARSET = 5;

export class LogStore {
  constructor({ maxChars = MAX_LOG_CHARS, maxLines = MAX_LOG_LINES, maxRaw = MAX_RAW_CHARS } = {}) {
    this.limits = { maxChars, maxLines, maxRaw };
    this.clear();
  }

  clear() {
    /** @type {{t:number, s:string, gap?:boolean}[]} closed lines */
    this.lines = [];
    this.chars = 0;
    this.evictedLines = 0;
    this.evictedRaw = 0;
    this.raw = [];
    this.rawChars = 0;
    this.current = '';
    this.currentT = 0;
    this.col = 0;
    this.state = TEXT;
    this.params = '';
    this.version = 0;
  }

  /** Number of lines including the open (unterminated) one. */
  get length() {
    return this.lines.length + (this.current ? 1 : 0);
  }

  line(i) {
    if (i < this.lines.length) return this.lines[i];
    if (i === this.lines.length && this.current) return { t: this.currentT, s: this.current };
    return undefined;
  }

  append(text, now = Date.now()) {
    if (!text) return;
    this.pushRaw(text);
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      const code = text.charCodeAt(i);
      switch (this.state) {
        case TEXT:
          if (code === 0x1b) this.state = ESC;
          else if (code === 0x9b) { this.state = CSI; this.params = ''; }
          else if (ch === '\n') this.closeLine(now);
          else if (ch === '\r') this.col = 0;
          else if (code === 0x08) this.col = Math.max(0, this.col - 1);
          else if (ch === '\t') this.put('\t', now);
          else if (code >= 0x20 && code !== 0x7f && !(code >= 0x80 && code < 0xa0)) this.put(ch, now);
          break;
        case ESC:
          if (ch === '[') { this.state = CSI; this.params = ''; }
          else if (ch === ']' || ch === 'P' || ch === 'X' || ch === '^' || ch === '_') this.state = STR;
          else if ('()*+-./#%'.includes(ch)) this.state = CHARSET;
          else this.state = TEXT;
          break;
        case CSI:
          if (code >= 0x40 && code <= 0x7e) {
            this.state = TEXT;
            if (ch === 'K') this.eraseLine(this.params);
          } else if (code === 0x1b) this.state = ESC;
          else if (this.params.length < 32) this.params += ch;
          break;
        case STR:
          if (code === 0x07) this.state = TEXT;
          else if (code === 0x1b) this.state = STR_ESC;
          break;
        case STR_ESC:
          this.state = ch === '\\' ? TEXT : STR;
          break;
        case CHARSET:
          this.state = TEXT;
          break;
      }
    }
    this.version++;
    this.evict();
  }

  /** A visible separator line, e.g. when the server's retention skipped output. */
  gap(text, now = Date.now()) {
    if (this.current) this.closeLine(now);
    this.lines.push({ t: now, s: text, gap: true });
    this.chars += text.length;
    this.version++;
    this.evict();
  }

  /** CSI K: 0 = to end of line, 1 = to start (blanked), 2 = whole line. */
  eraseLine(params) {
    if (params === '' || params === '0') this.current = this.current.slice(0, this.col);
    else if (params === '1') this.current = ' '.repeat(Math.min(this.col, this.current.length)) + this.current.slice(this.col);
    else if (params === '2') this.current = this.current.length > this.col ? ' '.repeat(this.col) : ' '.repeat(this.current.length);
  }

  put(ch, now) {
    if (!this.current) this.currentT = now;
    if (this.col > this.current.length) this.current = this.current.padEnd(this.col, ' ');
    if (this.col >= this.current.length) {
      if (this.current.length >= MAX_LINE_CHARS) { this.closeLine(now); this.currentT = now; }
      this.current += ch;
    } else {
      this.current = this.current.slice(0, this.col) + ch + this.current.slice(this.col + 1);
    }
    this.col++;
  }

  closeLine(now) {
    const s = this.current.replace(/\s+$/, '');
    this.lines.push({ t: this.currentT || now, s });
    this.chars += s.length + 1;
    this.current = '';
    this.currentT = 0;
    this.col = 0;
  }

  pushRaw(text) {
    this.raw.push(text);
    this.rawChars += text.length;
    while (this.rawChars > this.limits.maxRaw && this.raw.length > 1) {
      const dropped = this.raw.shift();
      this.rawChars -= dropped.length;
      this.evictedRaw += dropped.length;
    }
  }

  evict() {
    const { maxChars, maxLines } = this.limits;
    if (this.chars <= maxChars && this.lines.length <= maxLines) return;
    let drop = 0;
    let freed = 0;
    while (drop < this.lines.length &&
      (this.chars - freed > maxChars || this.lines.length - drop > maxLines || drop < EVICT_CHUNK)) {
      freed += this.lines[drop].s.length + 1;
      drop++;
    }
    this.lines.splice(0, drop);
    this.chars -= freed;
    this.evictedLines += drop;
  }

  /** Indices of lines containing query (case-insensitive). */
  search(query) {
    const q = query.toLowerCase();
    const out = [];
    for (let i = 0; i < this.length; i++) if (this.line(i).s.toLowerCase().includes(q)) out.push(i);
    return out;
  }

  toText({ timestamps = true } = {}) {
    const rows = [];
    if (this.evictedLines) rows.push(`[${this.evictedLines} earlier lines not retained in this browser]`);
    for (let i = 0; i < this.length; i++) {
      const { t, s, gap } = this.line(i);
      const body = gap ? `--- ${s} ---` : s;
      rows.push(timestamps ? `${stamp(t)}  ${body}` : body);
    }
    return rows.join('\n') + '\n';
  }

  rawText() {
    return this.raw.join('');
  }
}

export function stamp(ms) {
  if (!ms) return '--:--:--.---';
  const d = new Date(ms);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}
