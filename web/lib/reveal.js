// What this window does when an agent asks the user to look at a pane (`loom show ID`, the
// pane's `reveal: {seq, by, at}`). Pure helpers, so every rule is tested without a DOM.
//
// A request this window sees for the first time either switches to the pane's tab and
// highlights the pane, or leaves a notice that stays until dismissed and a badge on the tab.
// It switches only when the user is not busy (decideReveal); everything else notifies. The
// first successful listing after a page load is a baseline: requests made before it are never
// replayed.

export const IDLE_MS = 3000;
export const SWITCH_GAP_MS = 5000;

/**
 * 'ignore', 'notify' or 'switch' for one request. All of these must hold to switch:
 *  1. it is new to this window (`baseline` false, `isNew` true) and the newest of this poll
 *     (`latest`; older ones of the same poll notify), for a pane still listed (`paneLive`);
 *  2. the user holds no pane's input (`humanHolds` false);
 *  3. no form field has focus (`typing` false, see isTypingTarget);
 *  4. no palette, dialog, menu or name editor is open (`overlay`) and no IME composition runs;
 *  5. the active tab is not an unused draft tab, which leaving would remove (`draftTab`);
 *  6. the last key or pointer input was IDLE_MS ago or longer (`lastInputAt`);
 *  7. this window last switched on its own SWITCH_GAP_MS ago or longer (`lastSwitchAt`).
 */
export function decideReveal(state) {
  if (state.baseline || !state.isNew || !state.paneLive) return 'ignore';
  if (!state.latest) return 'notify';
  if (state.humanHolds || state.typing || state.overlay || state.composing || state.draftTab) return 'notify';
  if (state.now - state.lastInputAt < IDLE_MS) return 'notify';
  if (state.now - state.lastSwitchAt < SWITCH_GAP_MS) return 'notify';
  return 'switch';
}

/**
 * Whether keys typed now go to a form field: input, textarea, select or contenteditable. The
 * xterm helper textarea is not one: without an input lease its keys never reach the pane.
 */
export function isTypingTarget(element) {
  if (!element) return false;
  if (element.classList?.contains?.('xterm-helper-textarea')) return false;
  if (element.isContentEditable) return true;
  return ['INPUT', 'TEXTAREA', 'SELECT'].includes(String(element.tagName ?? '').toUpperCase());
}

const requestOf = pane => {
  const reveal = pane?.reveal;
  if (!Number.isSafeInteger(pane?.id) || !reveal || !Number.isSafeInteger(reveal.seq)) return null;
  return { id: pane.id, run: pane.run, seq: reveal.seq, by: typeof reveal.by === 'string' && reveal.by ? reveal.by : 'agent' };
};

/**
 * One poll's requests. `panes` are the panes this window lists; `seen` (id → "run:seq") is what
 * it saw before, and a new map is returned with panes that went away forgotten. `context` has
 * `baseline` and the busy signals of decideReveal. Returns { actions, seen }: the requests new to
 * this window, newest first, each with its action.
 */
export function planReveals(panes, { seen, baseline, ...context }) {
  const next = new Map();
  const fresh = [];
  for (const pane of panes) {
    const request = requestOf(pane);
    if (!request) continue;
    const key = `${request.run}:${request.seq}`;
    if (seen.get(request.id) !== key) fresh.push(request);
    next.set(request.id, key);
  }
  fresh.sort((a, b) => b.seq - a.seq);
  const actions = fresh
    .map((request, at) => ({ ...request, action: decideReveal({ ...context, baseline, isNew: true, paneLive: true, latest: at === 0 }) }))
    .filter(request => request.action !== 'ignore');
  return { actions, seen: next };
}

/** One show notice per request: pane, run and seq. */
export const noticeKey = request => `${request.id}:${request.run}:${request.seq}`;

/** One tab badge per pane run that asked and was not yet answered. */
export const badgeKey = request => `${request.id}:${request.run}`;

/**
 * One poll's show notices and badges. `state` is { list, badges }: the open notices, oldest
 * first, and a Map badgeKey → { id, run }. Every request that only notifies badges its pane
 * run, whichever tab it is in, the active one included; a switch badges none. Notices are
 * added oldest seq first, so past `max` the oldest fold, also within one poll; a folded
 * request keeps its badge. Then badges whose pane closed or now runs another run go, and a
 * new run's badge stays. Returns { list, badges, added, dropped, closed }: `added` are the new
 * notices to show, `dropped` the shown ones to fold, `closed` the open notices that can no
 * longer move anywhere.
 */
export function pollShows(state, actions, current, max) {
  const badges = new Map(state.badges);
  let list = state.list;
  const fresh = [];
  const folded = [];
  const asked = actions.filter(entry => entry.action === 'notify').sort((a, b) => a.seq - b.seq);
  for (const request of asked) {
    badges.set(badgeKey(request), { id: request.id, run: request.run });
    const next = addShowNotice(list, request, max);
    if (next.list === list) continue;
    list = next.list;
    fresh.push(request);
    folded.push(...next.dropped);
  }
  for (const [key, entry] of badges) if (showState(current, entry) !== 'ok') badges.delete(key);
  return {
    list,
    badges,
    added: fresh.filter(request => list.includes(request)),
    dropped: folded.filter(request => !fresh.includes(request)),
    closed: closedNotices(list, current),
  };
}

/**
 * Add a request's notice to the open ones (oldest first). A request already listed adds
 * nothing; another seq or run on the same pane is a notice of its own. Past `max` the oldest
 * are dropped: { list, dropped }.
 */
export function addShowNotice(list, request, max) {
  const key = noticeKey(request);
  if (list.some(entry => noticeKey(entry) === key)) return { list, dropped: [] };
  const next = [...list, request];
  const cut = Math.max(0, next.length - max);
  return { list: next.slice(cut), dropped: next.slice(0, cut) };
}

/** The open notices whose pane closed or now runs another run. */
export function closedNotices(list, current) {
  return list.filter(entry => showState(current, entry) !== 'ok');
}

export function removeNotice(list, key) {
  return list.filter(entry => noticeKey(entry) !== key);
}

/** A notice's Show button acts on the same pane run only: 'ok' or 'closed'. */
export function showState(current, { id, run }) {
  const info = current.get(id);
  return info && info.run === run ? 'ok' : 'closed';
}
