// What this window does when an agent asks the user to look at a pane (`loom show ID`, the
// pane's `reveal: {seq, by, at}`). Pure helpers, so every rule is tested without a DOM.
//
// A request this window sees for the first time leaves a notice that stays until dismissed or
// used and a badge on the pane's tab and row. The window never switches tabs or moves the focus
// by itself; the notice's Show button does. The first successful listing after a page load is a
// baseline: requests made before it are never replayed.
//
// A signal (`loom signal done|failed|input`, the `signals` of a listing: {seq, by, at, state, text,
// pane}) goes the same way: a request with a `state` and `text`, whose pane may be none (id null).
// The server numbers both together.

const requestOf = pane => {
  const reveal = pane?.reveal;
  if (!Number.isSafeInteger(pane?.id) || !reveal || !Number.isSafeInteger(reveal.seq)) return null;
  return { id: pane.id, run: pane.run, seq: reveal.seq, by: typeof reveal.by === 'string' && reveal.by ? reveal.by : 'agent' };
};

/**
 * One poll's requests. `panes` are the panes this window lists; `seen` (id → "run:seq") is what
 * it saw before, and a new map is returned with panes that went away forgotten. Returns
 * { requests, seen }: the requests new to this window, oldest first; none on the `baseline`.
 */
export function planReveals(panes, { seen, baseline }) {
  const next = new Map();
  const requests = [];
  for (const pane of panes) {
    const request = requestOf(pane);
    if (!request) continue;
    const key = `${request.run}:${request.seq}`;
    if (!baseline && seen.get(request.id) !== key) requests.push(request);
    next.set(request.id, key);
  }
  return { requests: requests.sort((a, b) => a.seq - b.seq), seen: next };
}

const STATES = ['input', 'failed', 'done']; // the most pressing first
const MARK = { input: '!', failed: '✕', done: '✓', show: '●' };
const SAID = { input: 'needs you', failed: 'failed', done: 'is done' };
/** The word on a pane's row in the list. */
export const BADGE_WORD = { input: 'Needs you', failed: 'Failed', done: 'Done', show: 'Show' };

/** One listing's signals newer than `after`, the last seq this window saw: { requests, after }; none on the `baseline`. */
export function planSignals(signals, { after, baseline }) {
  const fresh = (Array.isArray(signals) ? signals : []).filter(each => Number.isSafeInteger(each?.seq) && each.seq > after && STATES.includes(each.state));
  return {
    after: Math.max(after, ...fresh.map(each => each.seq)),
    requests: baseline ? [] : fresh.map(({ seq, by, state, text, pane }) => ({
      id: Number.isSafeInteger(pane?.id) ? pane.id : null, run: pane?.run ?? null, seq, by: typeof by === 'string' && by ? by : 'agent',
      state, text: typeof text === 'string' ? text : '',
    })),
  };
}

/** What a signal says: "Agent builder is done: BUILD OK (#3 fw-build in tab fw)". `place`: the part in brackets. */
export function signalLine({ by, state, text }, place = '') {
  return `Agent ${by} ${SAID[state]}${text ? ': ' + text : ''}${place ? ` (${place})` : ''}`;
}

/**
 * The marks on a tab for the badges of its panes: { text, state, details }, `state` being the most
 * pressing one ('show' for a show request alone, null for none).
 */
export function badgeMarks(entries) {
  const count = state => entries.filter(entry => (entry.state ?? 'show') === state).length;
  const present = [...STATES, 'show'].filter(count);
  return {
    text: present.map(state => `${MARK[state]} ${count(state)}`).join(' '),
    state: present[0] ?? null,
    details: present.map(state => (state === 'show' ? `${count(state)} show request${count(state) === 1 ? '' : 's'} from agents`
      : `${count(state)} pane${count(state) === 1 ? '' : 's'}: ${BADGE_WORD[state].toLowerCase()}`)),
  };
}

/** One show notice per request: pane, run and seq. */
export const noticeKey = request => `${request.id}:${request.run}:${request.seq}`;

/** One tab badge per pane run that asked and was not yet answered. */
export const badgeKey = request => `${request.id}:${request.run}`;

/**
 * One poll's show notices and badges, signals included. `state` is { list, badges }: the open notices, oldest
 * first, and a Map badgeKey → { id, run, state? }, `state` the pane's latest signal. Every request badges its pane run, whichever tab it
 * is in, the active one included. Past `max` notices the oldest fold, also within one poll; a
 * folded request keeps its badge (addShowNotice spares those without one). Then badges whose pane closed or now runs another run go, and
 * a new run's badge stays. Returns { list, badges, added, dropped, closed }: `added` are the new
 * notices to show, `dropped` the shown ones to fold, `closed` the open notices that can no
 * longer move anywhere. A signal takes the place of the same agent's open one about the same pane.
 * One marked `seen`, about the pane the user is in, only does that: it ends what the pane still showed.
 */
export function pollShows(state, requests, current, max) {
  const badges = new Map(state.badges);
  let list = state.list;
  const fresh = [];
  const folded = [];
  for (const request of requests) {
    const state = request.state ?? badges.get(badgeKey(request))?.state; // a show request leaves the signal's mark
    if (request.seen) badges.delete(badgeKey(request));
    else if (request.id !== null) badges.set(badgeKey(request), { id: request.id, run: request.run, ...(state ? { state } : {}) });
    if (request.state) {
      const earlier = list.filter(entry => entry.state && entry.by === request.by && entry.id === request.id && entry.seq !== request.seq);
      list = list.filter(entry => !earlier.includes(entry));
      folded.push(...earlier);
    }
    if (request.seen) continue;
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
 * are dropped: { list, dropped }. An agent that failed or waits and named no pane has no badge
 * either, so its notice goes only when there is nothing else to drop, the new one included.
 */
export function addShowNotice(list, request, max) {
  const key = noticeKey(request);
  if (list.some(entry => noticeKey(entry) === key)) return { list, dropped: [] };
  const next = [...list, request];
  const only = entry => entry.id === null && entry.state !== 'done'; // the only trace of what needs the user
  const dropped = [...next.filter(entry => !only(entry)), ...next.filter(only)].slice(0, Math.max(0, next.length - max));
  return { list: next.filter(entry => !dropped.includes(entry)), dropped };
}

/** The open notices whose pane closed or now runs another run. */
export function closedNotices(list, current) {
  return list.filter(entry => showState(current, entry) !== 'ok');
}

export function removeNotice(list, key) {
  return list.filter(entry => noticeKey(entry) !== key);
}

/** A notice's Show button acts on the same pane run only: 'ok' or 'closed'. A signal about no pane has none to lose. */
export function showState(current, { id, run }) {
  if (id === null) return 'ok';
  const info = current.get(id);
  return info && info.run === run ? 'ok' : 'closed';
}
