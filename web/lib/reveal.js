// What this window does when an agent asks the user to look at a pane (`loom show ID`, the
// pane's `reveal: {seq, by, at}`). Pure helpers, so every rule is tested without a DOM.
//
// A request this window sees for the first time leaves a notice that stays until dismissed or
// used and a badge on the pane's tab and row. The window never switches tabs or moves the focus
// by itself; the notice's Show button does. The first successful listing after a page load is a
// baseline: requests made before it are never replayed.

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

/** One show notice per request: pane, run and seq. */
export const noticeKey = request => `${request.id}:${request.run}:${request.seq}`;

/** One tab badge per pane run that asked and was not yet answered. */
export const badgeKey = request => `${request.id}:${request.run}`;

/**
 * One poll's show notices and badges. `state` is { list, badges }: the open notices, oldest
 * first, and a Map badgeKey → { id, run }. Every request badges its pane run, whichever tab it
 * is in, the active one included. Past `max` notices the oldest fold, also within one poll; a
 * folded request keeps its badge. Then badges whose pane closed or now runs another run go, and
 * a new run's badge stays. Returns { list, badges, added, dropped, closed }: `added` are the new
 * notices to show, `dropped` the shown ones to fold, `closed` the open notices that can no
 * longer move anywhere.
 */
export function pollShows(state, requests, current, max) {
  const badges = new Map(state.badges);
  let list = state.list;
  const fresh = [];
  const folded = [];
  for (const request of requests) {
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
