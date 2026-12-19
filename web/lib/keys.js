// Workspace shortcuts. They use Ctrl+Shift (plus Alt) so ordinary terminal keys reach the shell.
//   Ctrl+Shift+Arrow        focus the neighbouring pane
//   Ctrl+Shift+Alt+Arrow    swap the focused pane with its neighbour
//   Alt+Shift+Arrow         move the nearest divider of the focused pane
//   Ctrl+Shift+Enter        new pane (toolbar profile) split from the focused pane
//   Ctrl+Shift+L            toggle the pane's full log view
//   Ctrl+Shift+X            take the focused pane's input alone (from an agent or from sharing
//                           too), or release it when the user already holds it alone
//   Ctrl+Shift+[ / ]        previous / next workspace tab
//   Ctrl+Shift+F            find a pane in any tab and go to it
//   Ctrl+Shift+B            go to the pane list (opens it when closed; again: back to the pane)

const ARROWS = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' };

export const SHORTCUT_HELP = [
  ['Ctrl+Shift+Arrow', 'focus neighbouring pane'],
  ['Ctrl+Shift+Alt+Arrow', 'swap with neighbouring pane'],
  ['Alt+Shift+Arrow', 'resize (move nearest divider)'],
  ['Ctrl+Shift+Enter', 'new pane from toolbar profile'],
  ['Ctrl+Shift+L', 'toggle full log view'],
  ['Ctrl+Shift+X', 'take input alone (ends sharing, takes it back from an agent); again: release'],
  ['Ctrl+Shift+[ / ]', 'previous / next tab'],
  ['Ctrl+Shift+F', 'find a pane in any tab'],
  ['Ctrl+Shift+B', 'go to the pane list (again: back to the pane)'],
  ['Arrow keys in the pane list', 'move; → ← open and close a group; Enter goes to the pane'],
  ['Arrow keys on tabs', 'switch tab (Enter goes to its pane)'],
  ['Right-click', 'actions for a terminal, capture, log line, document, pane header, ended strip, tab (close its finished agent panes), or pane list or finder row'],
  ['Context menu key', 'the same menu for what has the focus'],
  ['Shift+F10', 'the same, outside a terminal or capture (in a terminal it goes to the shell)'],
  ['Shift+right-click', 'the browser\'s own menu (inside an HTML document any right-click opens it)'],
  ['Ctrl+Shift+C / V', 'copy / paste in terminal'],
];

/**
 * The key that asks for a context menu: 'ContextMenu' or 'Shift+F10', or null. Not with other
 * modifiers and not inside an IME composition. In a terminal Shift+F10 belongs to the shell (app.js).
 */
export function contextKey(event) {
  if (event.type && event.type !== 'keydown') return null;
  if (event.isComposing || event.keyCode === 229 || event.ctrlKey || event.altKey || event.metaKey) return null;
  if (event.key === 'ContextMenu' && !event.shiftKey) return 'ContextMenu';
  return event.key === 'F10' && event.shiftKey ? 'Shift+F10' : null;
}

/** Map a keydown to a workspace action, or null to let the terminal have it. */
export function shortcut(event) {
  if (event.type && event.type !== 'keydown') return null;
  if (event.metaKey || !event.shiftKey) return null;
  const dir = ARROWS[event.key];
  if (dir) {
    if (event.ctrlKey && event.altKey) return { type: 'swap', dir };
    if (event.ctrlKey) return { type: 'focus', dir };
    if (event.altKey) return { type: 'resize', dir };
    return null;
  }
  if (!event.ctrlKey || event.altKey) return null;
  if (event.key === 'Enter') return { type: 'new' };
  const code = event.code || '';
  if (code === 'KeyL' || event.key === 'L' || event.key === 'l') return { type: 'log' };
  if (code === 'KeyX' || event.key === 'X' || event.key === 'x') return { type: 'input' };
  if (code === 'KeyF' || event.key === 'F' || event.key === 'f') return { type: 'find' };
  // The list key waits while an IME composes, so it never ends a composition.
  if (code === 'KeyB' || event.key === 'B' || event.key === 'b') return event.isComposing || event.keyCode === 229 ? null : { type: 'sidebar' };
  if (code === 'BracketLeft' || event.key === '{') return { type: 'tab', step: -1 };
  if (code === 'BracketRight' || event.key === '}') return { type: 'tab', step: 1 };
  return null;
}
