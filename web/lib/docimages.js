// The pictures of a Markdown document pane. The builder (lib/markdown.js) leaves a text in the place
// of each picture; here the address is checked, the file is asked for with the user's token, and
// the text is replaced once the picture has really decoded. A picture's src is a data: address made
// from bytes of a type the server checked: never the document's address, a file path or a token.
//
// Pictures are checked when a document is first shown, shown again or changed, and after that on
// the first list tick RECHECK_MS after the last check, at most two requests at a time. An
// unchanged file answers 304. One that is gone or no picture any more is taken down, and comes
// back with a later check. Hiding, another version, a stale document and the end of the view cancel
// what is under way; a late answer changes nothing.

import { imageText } from './markdown.js';

export const RECHECK_MS = 5000;
export const IMAGES_AT_ONCE = 2;
/** Per pane: places that show a picture, bytes of the different files, pixels of them. */
export const IMAGE_LIMITS = { places: 64, bytes: 20 * 1024 * 1024, pixels: 128_000_000 };

const PATH_MAX = 4096;
const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$|clock\$)$/i;

/**
 * The path an image address in a document means, relative to the document's folder, or null. The
 * address is taken as written: one leading "./" goes and percent escapes are decoded once, part
 * by part. The server checks the result by the same rules (src/transports/doc-image.mjs).
 */
export function imagePath(address) {
  const text = String(address ?? '');
  if (!text || text.length > PATH_MAX || /[\\?#]/.test(text)) return null;
  const parts = [];
  for (const written of text.replace(/^\.\//, '').split('/')) {
    let part;
    try { part = decodeURIComponent(written); } catch { return null; }
    if (!part || part === '.' || part === '..' || /[/\\:<>"|?*]|\p{Cc}|%[0-9a-f]{2}|[. ]$/iu.test(part) || RESERVED.test(part.split('.')[0].trimEnd())) return null;
    parts.push(part);
  }
  return parts.join('/');
}

/** Bytes as a data: address of an approved type. */
export function readAsDataUrl(data, type) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(new Blob([data], { type }));
  });
}

/** Decode a picture once, out of the page: its size, or a rejection when it is none. */
export function decodeWith(doc) {
  return src => new Promise((resolve, reject) => {
    const probe = doc.createElement('img');
    probe.addEventListener('load', () => resolve({ width: probe.naturalWidth, height: probe.naturalHeight }));
    probe.addEventListener('error', () => reject(new Error('The picture does not decode')));
    probe.src = src;
  });
}

const REASONS = { img_path: 'path', img_denied: 'path', img_missing: 'missing', img_not_file: 'type', img_type: 'type', img_too_large: 'too_large' };

export class DocImages {
  /**
   * @param {object} options api (with docImage), id and run of the pane, document, isVisible(),
   *   place(change) (runs a change of the page and keeps the reading place), authFailed(),
   *   gone(); for tests now(), toDataUrl(data, type), decode(src)
   */
  constructor({ api, id, run, document: doc, isVisible, place = change => change(), authFailed = () => {}, gone = () => {},
    now = () => performance.now(), toDataUrl = readAsDataUrl, decode = decodeWith(doc) }) {
    Object.assign(this, { api, id, run, d: doc, isVisible, place, authFailed, gone, now, toDataUrl, decode });
    this.files = new Map(); // path → { path, slots, etag, src, width, height, used, held, over, why }
    this.version = null;
    this.ok = false;
    this.round = null;
    this.last = null;
    this.due = false;
  }

  /** The places of a newly built page: [{ el, src, alt }]. Pictures it shares with the last page show at once. */
  set(slots) {
    this.cancel();
    const before = this.files;
    this.files = new Map();
    let places = 0;
    for (const { el, src, alt } of slots) {
      const path = imagePath(src);
      if (path === null || ++places > IMAGE_LIMITS.places) {
        el.textContent = imageText(path === null ? 'path' : 'limit', alt);
        continue;
      }
      if (!this.files.has(path)) {
        this.files.set(path, { ...(before.get(path) ?? { path, etag: null, src: null, used: null, held: null, over: null, why: 'loading' }), slots: [] });
      }
      this.files.get(path).slots.push({ el, alt });
    }
    for (const file of this.files.values()) this.draw(file);
    this.due = true;
  }

  /** The document's version and whether it is the file's present content; not so, what is shown stays as it is. */
  follow({ version, ok }) {
    if (version !== this.version || !ok) {
      this.cancel();
      this.due = true;
    }
    this.version = version;
    this.ok = ok;
    this.tick();
  }

  /** Start a check if one is due. */
  tick() {
    if (!this.ok || this.round || !this.files.size || !this.isVisible()) return;
    if (!this.due && this.now() - this.last < RECHECK_MS) return;
    this.due = false;
    this.last = this.now();
    const round = { abort: new AbortController(), queue: [...this.files.values()], workers: 0 };
    this.round = round;
    while (round.workers < Math.min(IMAGES_AT_ONCE, this.files.size)) { round.workers++; this.work(round); }
  }

  async work(round) {
    while (this.round === round && round.queue.length) await this.check(round.queue.shift(), round);
    if (--round.workers === 0 && this.round === round) this.round = null;
  }

  /** Hidden: what is under way ends; being shown again checks anew. */
  hide() {
    this.cancel();
    this.due = true;
  }

  cancel() {
    this.round?.abort.abort();
    this.round = null;
    for (const file of this.files.values()) file.held = null;
  }

  dispose() {
    this.cancel();
    this.files = new Map();
    this.ok = false;
  }

  /** Whether `need` fits beside what the other files use or have reserved. */
  fits(file, need) {
    const sum = { bytes: need.bytes, pixels: need.pixels };
    for (const other of this.files.values()) {
      if (other === file) continue;
      for (const each of [other.used, other.held]) { sum.bytes += each?.bytes ?? 0; sum.pixels += each?.pixels ?? 0; }
    }
    return sum.bytes <= IMAGE_LIMITS.bytes && sum.pixels <= IMAGE_LIMITS.pixels;
  }

  async check(file, round) {
    const live = () => this.round === round;
    let reply = null;
    try {
      // A file that did not fit is asked for again only once there is room.
      const etag = file.over && this.fits(file, file.over) ? null : file.etag;
      reply = await this.api.docImage(this.id, this.run, this.version, file.path, { etag, signal: round.abort.signal });
      if (!live()) return reply.cancel?.();
      if (reply.unchanged) return undefined;
      const need = { bytes: reply.bytes, pixels: reply.pixels };
      if (!this.fits(file, need)) {
        reply.cancel();
        this.takeDown(file, 'limit', { etag: reply.etag, over: need });
        return undefined;
      }
      file.held = need;
      const data = await reply.read();
      if (!live()) return undefined;
      const src = await this.toDataUrl(data, reply.type);
      if (!live()) return undefined;
      const size = await this.decode(src).catch(() => null);
      if (!live()) return undefined;
      // An SVG may have no size of its own; anything else without one did not decode.
      if (!size || (reply.type !== 'image/svg+xml' && !(size.width > 0 && size.height > 0))) {
        this.takeDown(file, 'type', { etag: reply.etag });
        return undefined;
      }
      Object.assign(file, { etag: reply.etag, src, width: size.width, height: size.height, used: need, held: null, over: null, why: null });
      this.draw(file);
    } catch (error) {
      if (!live()) return undefined;
      file.held = null;
      if (error?.status === 401) { this.dispose(); this.authFailed(); return undefined; }
      if (error?.reason === 'run_changed') return undefined;
      if (Object.hasOwn(REASONS, error?.reason ?? '')) { this.takeDown(file, REASONS[error.reason]); return undefined; }
      if (error?.status === 404) { this.gone(); return undefined; }
      // It changed under the read, or the request failed: what is shown stays until the next check.
      if (!file.src) { file.why = error?.reason === 'img_changed' ? 'changed' : 'failed'; this.draw(file); }
    }
    return undefined;
  }

  takeDown(file, why, { etag = null, over = null } = {}) {
    Object.assign(file, { etag, over, why, src: null, used: null, held: null });
    this.draw(file);
  }

  /** Put the picture, or the text that says why there is none, in each of the file's places. */
  draw(file) {
    this.place(() => {
      for (const { el, alt } of file.slots) {
        if (!file.src) { el.textContent = imageText(file.why, alt); continue; }
        const img = this.d.createElement('img');
        img.className = 'md-image';
        img.setAttribute('alt', alt);
        // The size reserves the place before the browser has decoded this copy.
        if (file.width > 0 && file.height > 0) {
          img.setAttribute('width', String(file.width));
          img.setAttribute('height', String(file.height));
        }
        img.setAttribute('src', file.src);
        el.replaceChildren(img);
      }
    });
  }
}
