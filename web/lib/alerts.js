// System notifications for signals (`loom signal`), for when Loom is not in front. In a browser the
// page shows them itself, once the user has turned alerts on and allowed them; in the desktop app
// the app does (desktop/window.mjs), on unless the user turned them off, and the page only passes
// that choice on.

const KEY = 'loom.alerts';

export class Alerts {
  /** `store`: localStorage or null, where the choice is kept. */
  constructor(win, store) {
    this.win = win;
    this.store = store;
    this.mode = win.loomDesktop ? 'desktop' : typeof win.Notification === 'function' ? 'browser' : null;
    let saved = null;
    try { saved = store?.getItem(KEY) ?? null; } catch { /* kept for this page only */ }
    this.wanted = this.mode === 'desktop' ? saved !== 'off' : saved === 'on';
    this.tellApp();
  }

  get on() { return this.mode === 'desktop' ? this.wanted : this.mode === 'browser' && this.wanted && this.win.Notification.permission === 'granted'; }

  /** The user's click on the button. Resolves 'on', 'off' or 'denied' (the browser does not allow them). */
  async toggle() {
    const want = !this.on;
    if (want && this.mode === 'browser' && this.win.Notification.permission !== 'granted'
      && await this.win.Notification.requestPermission() !== 'granted') return 'denied';
    this.wanted = want;
    try { this.store?.setItem(KEY, want ? 'on' : 'off'); } catch { /* kept for this page only */ }
    this.tellApp();
    return want ? 'on' : 'off';
  }

  tellApp() {
    if (this.mode === 'desktop') this.win.ipc?.postMessage(JSON.stringify({ type: 'alerts', on: this.wanted }));
  }

  /** Show one from the browser. The same `tag` from another Loom window replaces it. */
  send({ title, body, tag, onClick }) {
    if (this.mode !== 'browser' || !this.on) return;
    try {
      const shown = new this.win.Notification(title, { body, tag, icon: '/favicon.png' });
      shown.onclick = () => { this.win.focus(); shown.close(); onClick(); };
    } catch { /* a browser that only notifies from a service worker */ }
  }
}
