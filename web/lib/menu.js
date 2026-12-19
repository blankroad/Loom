// The one context-menu component. It draws the items it is given (lib/menus.js decides them), moves
// the focus among them, places itself inside the window and cleans up after itself. What an item
// does, and whether it still may, is the caller's business (app.js).
//
// Item: { id, label, hint?, note?, disabled?, reason?, checked?, danger?, title?, submenu? }
//   hint     a shortcut that does the same here, as shown to the user ("Ctrl+Shift+X")
//   note     one line of explanation, always shown; reason is the same for a disabled item
//   checked  true or false makes it a check item; leave it out for a plain one
//   submenu  items of its own, one level only
// or { separator: true }. Anything else on an item is the caller's and comes back in onSelect.
//
// Keys: Up and Down go round (separators are passed, disabled items are not: they tell why), Home,
// End, Enter or Space runs once, Right and Left enter and leave a submenu, Escape leaves the
// submenu or closes, Tab closes. Escape and Tab give the focus back (restoreFocus). A pointer
// press or wheel elsewhere, the window losing the focus or its size, and the focus going elsewhere
// only close it.

const MARGIN = 4;
const SUBMENU_LINGER_MS = 250;
// Closings after which the keyboard goes back to where the menu came from.
const RETURNS = new Set(['escape', 'tab', 'gone']);

const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};
const clamp = (value, size, room) => Math.round(Math.max(MARGIN, Math.min(value, room - size - MARGIN)));

/** Where a menu of `size` goes: at a point { x, y }, or under (else over) the element { rect }, inside `viewport`. */
export function placeMenu({ x, y, rect }, size, viewport) {
  if (rect) {
    const below = rect.bottom + 2;
    const above = rect.top - size.height - 2;
    return { left: clamp(rect.left, size.width, viewport.width), top: clamp(below + size.height + MARGIN > viewport.height && above >= MARGIN ? above : below, size.height, viewport.height) };
  }
  return { left: clamp(x, size.width, viewport.width), top: clamp(y, size.height, viewport.height) };
}

/** Where a submenu goes: right of its item, else left of it, inside `viewport`. */
export function placeSubmenu(rect, size, viewport) {
  const right = rect.right - 2;
  const left = rect.left - size.width + 2;
  const x = right + size.width + MARGIN <= viewport.width || left < MARGIN ? right : left;
  return { left: clamp(x, size.width, viewport.width), top: clamp(rect.top - MARGIN, size.height, viewport.height) };
}

/** Name an element as a menu's place for assistive technology; whoever opens the menu keeps aria-expanded. */
export function hasMenu(node) {
  node.setAttribute('aria-haspopup', 'menu');
  node.setAttribute('aria-expanded', 'false');
  return node;
}

/**
 * The page's selection as seen from `root`: { range, text } when it begins and ends in there,
 * { crosses: true } when it goes on outside, {} when nothing in there is selected.
 */
export function selectionIn(root) {
  const selection = window.getSelection?.();
  if (!selection?.rangeCount || selection.isCollapsed) return {};
  const range = selection.getRangeAt(0);
  if (root.contains(range.startContainer) && root.contains(range.endContainer)) return { range, text: String(selection) };
  return range.intersectsNode(root) ? { crosses: true } : {};
}

let menus = 0;

/**
 * Open a menu. `at` is the pointer's { x, y }; without it the menu opens by `anchor`. `onOpen`
 * gets the handle before the first focus, so whoever watches the focus knows the menu by then.
 * `onSelect(item)` runs inside the user's own key or click, after the menu has closed.
 * Returns { element, contains(node), close(reason) }; `onClose(reason)` is called once.
 */
export function openMenu({ label, items, at = null, anchor = null, onSelect, restoreFocus, onClose, onOpen }) {
  const base = `loom-menu-${++menus}`;
  const layer = el('div', { className: 'menu-layer' });
  const listening = [];
  let closed = false;
  let sub = null; // { parent: entry, list } while a submenu is open
  let linger = 0;
  let pointer = at;

  const listen = (target, type, handler, options) => {
    target.addEventListener(type, handler, options);
    listening.push(() => target.removeEventListener(type, handler, options));
  };

  function close(reason) {
    if (closed) return;
    closed = true;
    clearTimeout(linger);
    for (const off of listening.splice(0)) off();
    layer.remove();
    onClose?.(reason);
    if (RETURNS.has(reason)) restoreFocus?.(reason);
  }

  // ---- drawing ----

  function row(item, id) {
    const text = item.disabled ? item.reason ?? item.note : item.note;
    const button = el('button', { type: 'button', className: 'menu-item', tabIndex: -1, title: item.title ?? '' },
      el('span', { className: 'menu-check', textContent: item.checked ? '✓' : '' }),
      el('span', { className: 'menu-label', id: id + '-label', textContent: item.label }),
      el('span', { className: 'menu-hint', textContent: item.submenu ? '▸' : item.hint ?? '' }));
    button.dataset.item = item.id;
    button.setAttribute('role', item.checked === undefined ? 'menuitem' : 'menuitemcheckbox');
    button.setAttribute('aria-labelledby', id + '-label');
    if (item.checked !== undefined) button.setAttribute('aria-checked', String(!!item.checked));
    if (item.disabled) button.setAttribute('aria-disabled', 'true');
    if (item.danger) button.dataset.danger = '';
    if (item.hint) button.setAttribute('aria-keyshortcuts', item.hint.replace(/\bCtrl\b/g, 'Control'));
    if (item.submenu) {
      button.setAttribute('aria-haspopup', 'menu');
      button.setAttribute('aria-expanded', 'false');
    }
    if (text) {
      button.append(el('span', { className: 'menu-note', id: id + '-note', textContent: text }));
      button.setAttribute('aria-describedby', id + '-note');
    }
    return button;
  }

  function makeList(entries, name, id) {
    const node = el('div', { className: 'menu', tabIndex: -1 });
    node.setAttribute('role', 'menu');
    node.setAttribute('aria-label', name);
    const list = { node, entries: [] };
    entries.forEach((item, n) => {
      if (item.separator) {
        const line = el('div', { className: 'menu-line' });
        line.setAttribute('role', 'separator');
        node.append(line);
        return;
      }
      const entry = { item, list, button: row(item, `${id}-${n}`) };
      list.entries.push(entry);
      entry.button.addEventListener('click', () => activate(entry));
      entry.button.addEventListener('pointermove', event => hover(entry, event));
      node.append(entry.button);
    });
    return list;
  }

  function put(list, place, target) {
    layer.append(list.node);
    const size = { width: list.node.offsetWidth, height: list.node.offsetHeight };
    const { left, top } = place(target, size, { width: window.innerWidth, height: window.innerHeight });
    list.node.style.left = `${left}px`;
    list.node.style.top = `${top}px`;
  }

  const enter = list => (list.entries.find(entry => !entry.item.disabled)?.button ?? list.node).focus({ preventScroll: true });

  // ---- the submenu ----

  function openSub(parent) {
    clearTimeout(linger);
    if (sub?.parent === parent) return;
    closeSub();
    sub = { parent, list: makeList(parent.item.submenu, parent.item.label, base + '-sub') };
    parent.button.setAttribute('aria-expanded', 'true');
    put(sub.list, placeSubmenu, parent.button.getBoundingClientRect());
  }

  /** Close the submenu; its parent item takes the focus back if it was in there. */
  function closeSub() {
    clearTimeout(linger);
    if (!sub) return;
    const { parent, list } = sub;
    sub = null;
    parent.button.setAttribute('aria-expanded', 'false');
    if (list.node.contains(document.activeElement)) parent.button.focus();
    list.node.remove();
  }

  // ---- what the user does ----

  function activate(entry) {
    if (closed || entry.item.disabled) return;
    if (entry.item.submenu) {
      openSub(entry);
      enter(sub.list);
      return;
    }
    close('select');
    onSelect(entry.item);
  }

  function hover(entry, { clientX: x, clientY: y, pointerType }) {
    // The menu appearing or scrolling under a pointer that did not move chooses nothing.
    if (closed || pointerType === 'touch' || (pointer?.x === x && pointer?.y === y)) return;
    pointer = { x, y };
    if (document.activeElement !== entry.button) entry.button.focus({ preventScroll: true });
    if (entry.list === sub?.list || entry === sub?.parent) clearTimeout(linger);
    else if (entry.item.submenu && !entry.item.disabled) openSub(entry);
    else if (sub) {
      // The way to the submenu may cross other items: it stays for a moment.
      clearTimeout(linger);
      linger = setTimeout(closeSub, SUBMENU_LINGER_MS);
    }
  }

  function onKey(event) {
    if (event.isComposing || event.keyCode === 229) return;
    const inside = sub?.list.node.contains(event.target);
    const { entries } = inside ? sub.list : root;
    const at = entries.findIndex(entry => entry.button === event.target);
    const plain = !event.ctrlKey && !event.altKey && !event.metaKey;
    const go = index => entries[(index + entries.length) % entries.length]?.button.focus();
    const act = {
      ArrowDown: () => go(at + 1), ArrowUp: () => go(at < 0 ? -1 : at - 1), Home: () => go(0), End: () => go(-1),
      ArrowRight: () => { if (entries[at]?.item.submenu) activate(entries[at]); },
      ArrowLeft: () => { if (inside) closeSub(); },
      // A key still held down from before the menu opened runs nothing.
      Enter: () => { if (entries[at] && !event.repeat) activate(entries[at]); },
      Escape: () => { if (inside) closeSub(); else close('escape'); },
      Tab: () => close('tab'),
    };
    act[' '] = act.Enter;
    if (!Object.hasOwn(act, event.key)) return;
    // Also with a modifier: the browser must not click the focused button for it.
    event.preventDefault();
    event.stopPropagation();
    if (plain) act[event.key]();
  }

  const outside = reason => event => { if (!layer.contains(event.target)) close(reason); };

  const root = makeList(items, label, base);
  const handle = { element: layer, contains: node => !!node && layer.contains(node), close };
  listen(layer, 'keydown', onKey);
  // A press keeps the focus where it is: some browsers give buttons none, and it would count as leaving.
  listen(layer, 'mousedown', event => event.preventDefault());
  listen(layer, 'contextmenu', event => {
    if (event.shiftKey) return; // the browser's own menu, as anywhere else
    event.preventDefault();
    event.stopPropagation();
  });
  listen(layer, 'focusout', event => { if (event.relatedTarget && !layer.contains(event.relatedTarget)) close('focus'); });
  listen(document, 'pointerdown', outside('outside'), true);
  listen(document, 'wheel', outside('scroll'), { capture: true, passive: true });
  // A new press outside closes the menu first, so a click outside an open menu belongs to the
  // gesture that opened it (Control+click on macOS).
  listen(document, 'click', event => {
    if (layer.contains(event.target) || !event.detail) return;
    event.preventDefault();
    event.stopPropagation();
  }, true);
  listen(window, 'blur', () => close('blur')); // the window's own: an element's blur does not bubble
  listen(window, 'resize', () => close('resize'));
  document.body.append(layer);
  put(root, placeMenu, at ?? { rect: anchor.getBoundingClientRect() });
  onOpen?.(handle);
  enter(root);
  return handle;
}
