// The workspace's tabs: their order and which pane is in which. Pure data, no pane records, HTTP or
// permissions (src/workspace.mjs checks a request, then makes one change here). How a tab is split
// on screen is each window's own business.
//
// A tab is { id, label, group, index, panes }. `main` is always first and never goes away; every
// other ID is `tN`, never used twice by one server. A group tab takes the panes opened with that
// group and counts its overflow in `index`; a tab someone made has group null. `panes` are IDs in
// the order they joined. A tab that held panes goes with its last one, and its name with it; a tab
// made empty stays until it is used or deleted. Any tab but main can be renamed or put elsewhere
// after main; a group tab keeps its group and index, and is found by them wherever it stands.
//
// Each method is one change and raises `revision` by one; one that changes nothing raises nothing.
// The exception is `even`, a request to the windows (src/workspace.mjs) that changes no tab's make-up:
// a tab then carries `even` ({ seq, by, at }, the latest request), and only then.

export const MAIN = 'main';
export const GROUP_CAPACITY = 5; // live agent panes in a group tab before the next one opens
export const MAX_EMPTY_TABS = 64;

export class Tabs {
  #tabs = [{ id: MAIN, label: 'Main', group: null, index: 1, panes: [] }];
  #next = 1;
  #revision = 0;
  #lastChange = null;

  /** { revision, tabs, lastChange }, a copy. lastChange is { revision, by, kind, panes, from, to }, or null. */
  snapshot() {
    return {
      revision: this.#revision,
      tabs: this.#tabs.map(tab => ({ ...tab, panes: [...tab.panes], ...(tab.even ? { even: { ...tab.even } } : {}) })),
      lastChange: this.#lastChange && { ...this.#lastChange, panes: [...this.#lastChange.panes] },
    };
  }

  get(id) { return this.#tabs.find(tab => tab.id === id) ?? null; }
  tabOf(pane) { return this.#tabs.find(tab => tab.panes.includes(pane)) ?? null; }
  /** The tab whose end a deleted tab's panes go to: the one on its left. */
  leftOf(id) { return this.#tabs[this.#tabs.findIndex(tab => tab.id === id) - 1] ?? null; }
  get empty() { return this.#tabs.filter(tab => tab.id !== MAIN && !tab.panes.length).length; }

  #commit(by, kind, panes, from, to) {
    this.#revision += 1;
    this.#lastChange = { revision: this.#revision, by, kind, panes, from, to };
  }

  #add(tab, at = this.#tabs.length) {
    const made = { id: 't' + this.#next++, index: 1, panes: [], ...tab };
    made.label ??= 'Tab ' + made.id.slice(1);
    this.#tabs.splice(at, 0, made);
    return made;
  }

  // The group's tabs by index, wherever they stand in the row.
  #group(group) {
    return this.#tabs.filter(tab => tab.group === group).sort((a, b) => a.index - b.index);
  }

  // The group's tab `index` wherever it stands, made if there is none: before the group's first
  // higher one, else after its last one, else last.
  #groupTab(group, index) {
    const found = this.#tabs.find(tab => tab.group === group && tab.index === index);
    if (found) return found;
    const at = this.#tabs.findIndex(tab => tab.group === group && tab.index > index);
    const last = this.#tabs.findLastIndex(tab => tab.group === group);
    return this.#add({ label: index > 1 ? group + ' · ' + index : group, group, index }, at >= 0 ? at : last >= 0 ? last + 1 : undefined);
  }

  // Take a pane out of its tab, and the tab away if that emptied it. Returns the tab's ID.
  #take(pane) {
    const tab = this.tabOf(pane);
    tab.panes.splice(tab.panes.indexOf(pane), 1);
    if (!tab.panes.length && tab.id !== MAIN) this.#tabs.splice(this.#tabs.indexOf(tab), 1);
    return tab.id;
  }

  /**
   * A new pane joins the tab `to`, else one of its group, else main. An agent's pane (`agent`) goes
   * to the group's lowest index with room for another live one (`isLive(id)`), else a new index
   * after its highest; the user's to its tab 1, made again if only later ones are left.
   */
  join(pane, by, { to = null, group = null, agent = false, isLive = () => false } = {}) {
    let tab = this.get(to ?? MAIN);
    if (to == null && group !== null) {
      const same = agent ? this.#group(group) : [];
      tab = same.find(each => each.panes.filter(isLive).length < GROUP_CAPACITY)
        ?? this.#groupTab(group, same.length ? same.at(-1).index + 1 : 1);
    }
    tab.panes.push(pane);
    this.#commit(by, 'open', [pane], null, tab.id);
  }

  leave(pane, by) {
    this.#commit(by, 'close', [pane], this.#take(pane), null);
  }

  /** Move a pane to the end of a tab: { tab: ID }, { group } (its first tab) or { label } (a new one; null names it). */
  move(pane, by, { tab, group, label }) {
    const target = tab !== undefined ? this.get(tab) : group !== undefined ? this.#groupTab(group, 1) : this.#add({ label, group: null });
    if (target.panes.includes(pane)) return;
    const from = this.#take(pane);
    target.panes.push(pane);
    this.#commit(by, 'move', [pane], from, target.id);
  }

  /** An empty tab at the end. */
  create(label, by) {
    const { id } = this.#add({ label, group: null });
    this.#commit(by, 'new', [], null, id);
    return id;
  }

  /** Rename a tab other than main; its group and index stay. Returns whether anything changed. */
  rename(id, label, by) {
    const tab = this.get(id);
    if (tab.label === label) return false;
    tab.label = label;
    this.#commit(by, 'rename', [], null, id);
    return true;
  }

  /** Put a tab other than main before another (an ID) or last (null). Returns whether anything changed. */
  order(id, before, by) {
    const from = this.#tabs.findIndex(tab => tab.id === id);
    const next = this.#tabs[from + 1]?.id ?? null;
    if (before === id || before === next) return false;
    const [tab] = this.#tabs.splice(from, 1);
    this.#tabs.splice(before === null ? this.#tabs.length : this.#tabs.findIndex(each => each.id === before), 0, tab);
    this.#commit(by, 'order', [], null, id);
    return true;
  }

  /** Record a request to even out a tab's splits, replacing the one before. Raises no revision. */
  even(id, record) {
    this.get(id).even = record;
  }

  /** Delete a tab; its panes go, in order, to the end of the tab on its left. Returns { to, moved }. */
  remove(id, by) {
    const to = this.leftOf(id);
    const [{ panes }] = this.#tabs.splice(this.#tabs.indexOf(this.get(id)), 1);
    to.panes.push(...panes);
    this.#commit(by, 'delete', [...panes], id, to.id);
    return { to: to.id, moved: [...panes] };
  }
}
