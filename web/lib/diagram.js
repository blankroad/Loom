// The Mermaid diagrams of a Markdown document pane. The builder (lib/markdown.js) shows each
// ```mermaid block as code; here the code is drawn and the picture takes its place. Mermaid never
// runs in this page: it runs in web/diagram-frame.html, a hidden iframe sandboxed with scripts and
// nothing else, loaded only while a visible document has a diagram to draw and removed after the
// last one. This is the only module that talks to a frame: it hands over one end of a
// MessageChannel, sends { id, source } and gets the picture back as text. That text is checked
// for its size and shown as the data: address of an <img>, where nothing in it runs or loads; it
// is never markup of this page.
//
// One diagram at a time. Pictures are kept for the sources of the present document, so a change
// elsewhere in the text draws nothing again. The source stays in the block, hidden under a
// picture, and is what "Copy code block" gives. A diagram that is not drawn stays code, with a
// line that says why. The timer bounds the wait for an answer, not the work in the frame.

import { decodeWith, readAsDataUrl } from './docimages.js';
import { visible } from './markdown.js';

export const ANSWER_MS = 5000;
/** Characters of a source, diagrams in a document, bytes of one picture and of all, width or height in px. */
export const DIAGRAM_LIMITS = { source: 20_000, count: 20, picture: 2 * 1024 * 1024, total: 8 * 1024 * 1024, side: 20_000 };

export const NOT_DRAWN = {
  settings: 'Not drawn: settings inside a diagram (%%{…}%% or front matter) are not accepted',
  source: 'Not drawn: over 20,000 characters',
  count: 'Not drawn: over 20 diagrams in one document',
  type: 'Not drawn: no diagram type that is supported here',
  syntax: 'Not drawn: Mermaid could not read it',
  size: 'Not drawn: the picture is too large',
  total: 'Not drawn: over 8 MiB of diagrams in one document',
  time: 'Not drawn: it took too long',
  failed: 'Not drawn: the diagram renderer failed',
};

/** Why a source is not given to Mermaid at all, or null. */
export function sourceProblem(source) {
  if (source.length > DIAGRAM_LIMITS.source) return 'source';
  return /%%\s*\{/.test(source) || /^\s*---/.test(source) ? 'settings' : null;
}

const within = (value, most) => typeof value === 'number' && value > 0 && value <= most;

export class Diagrams {
  /**
   * @param {object} options document, parent (the element the frame goes in), isVisible(),
   *   place(change) (runs a change of the page and keeps the reading place); for tests
   *   toDataUrl(data, type), decode(src), later(run, ms), forget(timer), channel()
   */
  constructor({ document: doc, parent, isVisible, place = change => change(), toDataUrl = readAsDataUrl, decode = decodeWith(doc),
    later = (run, ms) => setTimeout(run, ms), forget = timer => clearTimeout(timer), channel = () => new MessageChannel() }) {
    Object.assign(this, { d: doc, parent, isVisible, place, toDataUrl, decode, later, forget, channel });
    this.items = new Map(); // source → { source, slots, src, width, height, bytes, why }
    this.ok = false;
    this.frame = null;
    this.port = null;
    this.job = null;
    this.id = 0;
  }

  /** The diagrams of a newly built page: [{ el, pre, code, source }]. Pictures it shares with the last page show at once. */
  set(slots) {
    this.close();
    const before = this.items;
    this.items = new Map();
    slots.forEach((slot, at) => {
      const why = at >= DIAGRAM_LIMITS.count ? 'count' : sourceProblem(slot.source);
      if (why) { this.write(slot, { why }); return; }
      if (!this.items.has(slot.source)) {
        const known = before.get(slot.source) ?? { source: slot.source, src: null, width: 0, height: 0, bytes: 0, why: null };
        // Beside other diagrams there may be room for it now.
        this.items.set(slot.source, { ...known, why: known.why === 'total' ? null : known.why, slots: [] });
      }
      this.items.get(slot.source).slots.push(slot);
    });
    for (const item of this.items.values()) this.draw(item);
  }

  /** Whether the document shown is the file's present content; only then is anything drawn. */
  follow({ ok }) {
    this.ok = ok;
    if (!ok) this.close();
    this.tick();
  }

  /** Draw the next diagram there is, if none is being drawn. */
  tick() {
    if (this.job || !this.ok || !this.isVisible()) return;
    const item = [...this.items.values()].find(each => !each.src && !each.why);
    if (!item) { this.close(); return; }
    const job = { item, id: ++this.id };
    job.timer = this.later(() => { if (this.job === job) { this.close(); this.finish(item, { why: 'time' }); } }, ANSWER_MS);
    this.job = job;
    if (this.port) this.port.postMessage({ id: job.id, source: item.source });
    else if (!this.frame) this.open();
  }

  open() {
    const frame = this.d.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.setAttribute('referrerpolicy', 'no-referrer');
    frame.setAttribute('aria-hidden', 'true');
    frame.setAttribute('tabindex', '-1');
    frame.className = 'doc-diagram-frame';
    // A frame that is moved in the page loads again, and is given a new port then.
    frame.addEventListener('load', () => { if (this.frame === frame) this.connect(); });
    frame.setAttribute('src', '/diagram-frame.html');
    this.frame = frame;
    this.parent.append(frame);
  }

  connect() {
    this.port?.close();
    const { port1, port2 } = this.channel();
    this.port = port1;
    port1.onmessage = ({ data }) => { if (this.port === port1) this.answer(data); };
    // The frame's origin is opaque, so no target origin can name it. The message holds nothing but the port.
    this.frame.contentWindow.postMessage('loom-diagrams', '*', [port2]);
    if (this.job) port1.postMessage({ id: this.job.id, source: this.job.item.source });
  }

  /** Let go of the frame and what it is drawing; a late answer finds nobody. */
  close() {
    if (this.job) this.forget(this.job.timer);
    this.job = null;
    this.port?.close();
    this.port = null;
    this.frame?.remove();
    this.frame = null;
  }

  async answer(data) {
    const { job } = this;
    if (!job || job.answered || data?.id !== job.id) return;
    job.answered = true;
    const result = await this.picture(data).catch(() => ({ why: 'failed' }));
    if (this.job !== job) return;
    this.forget(job.timer);
    this.job = null;
    this.finish(job.item, result);
  }

  /** What an answer comes to: { src, width, height, bytes } or { why }. */
  async picture({ error, svg, width, height }) {
    if (error !== undefined) return { why: ['type', 'syntax', 'size'].includes(error) ? error : 'failed' };
    if (typeof svg !== 'string') return { why: 'failed' };
    const { picture, total, side } = DIAGRAM_LIMITS;
    const bytes = svg.length > picture ? Infinity : new TextEncoder().encode(svg).length;
    if (bytes > picture || !within(width, side) || !within(height, side)) return { why: 'size' };
    if ([...this.items.values()].reduce((sum, each) => sum + each.bytes, bytes) > total) return { why: 'total' };
    const src = await this.toDataUrl(svg, 'image/svg+xml');
    await this.decode(src);
    return { src, width: Math.ceil(width), height: Math.ceil(height), bytes };
  }

  finish(item, result) {
    Object.assign(item, result);
    this.draw(item);
    this.tick();
  }

  /** Hidden: the frame goes; being shown again draws what is left, and tries again where the renderer failed. */
  hide() {
    this.close();
    for (const item of this.items.values()) if (item.why === 'failed') item.why = null;
  }

  dispose() {
    this.close();
    this.items = new Map();
    this.ok = false;
  }

  draw(item) {
    if (item.src || item.why) this.place(() => { for (const slot of item.slots) this.write(slot, item); });
  }

  /** The picture in the block with its code hidden, or the code under a line that says why. */
  write(slot, { src = null, width, height, why }) {
    slot.added?.remove();
    slot.code.hidden = !!src;
    if (!src) {
      slot.added = this.d.createElement('span');
      slot.added.className = 'md-diagram-note';
      slot.added.textContent = NOT_DRAWN[why];
      slot.el.insertBefore(slot.added, slot.pre);
      return;
    }
    const img = this.d.createElement('img');
    img.className = 'md-image';
    img.setAttribute('alt', `Diagram: ${visible(slot.source.replace(/\s+/g, ' ').trim().slice(0, 300))}`);
    img.setAttribute('width', String(width));
    img.setAttribute('height', String(height));
    img.setAttribute('src', src);
    slot.added = img;
    slot.pre.append(img);
  }
}
