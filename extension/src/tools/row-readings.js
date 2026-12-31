/*
 *  READINGS IN THE ROWS OF A RANKING
 *  Every fighter in a battle's rankings and every member in a military
 *  unit's ranks has their health and food, or the damage they can still do,
 *  in their row, and their pill's timer. A mark belongs to the player and
 *  the side they are listed on: a row that moves takes it along, and one
 *  that now shows another player shows that one's in the same drawing.
 *
 *  A place is where the row's component keeps the name together with what
 *  goes under it (the `fighters` and `members` probes); a row whose
 *  component says of none gets no mark, and the diagnostics count it. The
 *  page's layout says only how a mark is fitted there.
 *
 *  Drawing never asks the server for anything. refresh() does, at the pace
 *  of whoever calls it: twenty players at a time, of those in sight.
 *
 *    RowReadings.create({ page, ranges }) -> { changed, look, refresh, report }
 *      page()       the page's state (BattleIntel's), or null
 *      ranges(state, ids)   { shown (the damage left by player's id, empty for none), host (its
 *                   button and panel, to be put over the rows, or null) }
 *      changed()    what is known of the players or the ranges changed
 */
const RowReadings = (() => {
  const NAMES = 'a[href*="/user/"],[data-username]';
  const PLAYER = /^[a-f0-9]{24}$/i;
  // A reading older than this is drawn fainter.
  const STALE = 60000;
  // In a place no wider than this a pill's timer can go beside the damage, so the two are fitted together.
  const TIGHT = 130;

  // The place an element's row has for a mark: `up` elements further out, or that one's own at `into`; null for none.
  function placeOf(el, { up, into }) {
    if (up == null) return null;
    let host = el;
    for (let n = 0; host && n < up; n++) host = host.parentElement;
    return into == null ? host : host?.children[into] ?? null;
  }

  function create({ page, ranges }) {
    const wants = (state, found) => {
      const now = Date.now(), battle = !!state.id;
      state.turns = Infinity;
      const placeless = new Set();
      state.listed = found.flatMap(({ el, given, size }) => {
        if (!PLAYER.test(given.id)) return [];
        const host = placeOf(el, given);
        if (!host) { placeless.add(given.id); return []; }
        return [{ el, host, place: given, id: given.id, rank: given.rank, width: size.width, tight: size.tight }];
      });
      // A row's picture links to the player too, and only their name has a place.
      for (const { id } of state.listed) placeless.delete(id);
      state.placeless = placeless.size;
      const { shown } = ranges(state, [...new Set(state.listed.map(row => row.id))]);
      const of = new Map(state.listed.map(row => [row.el, row]));
      return found.map(({ el }) => {
        const row = of.get(el), saved = row && Players.get(row.id);
        if (!saved) return null;
        const pill = ReadingMarks.pillItems(saved.user), range = shown.get(row.id), stale = now - saved.at > STALE;
        state.turns = Math.min(state.turns, ReadingMarks.pillTurns(saved.user, now), stale ? Infinity : saved.at + STALE + 1, range ? (Math.floor(now / 60000) + 1) * 60000 : Infinity);
        return { up: row.place.up, into: row.place.into, battle, stale, width: row.width,
          items: [...(range ? [[range, 'range']] : ReadingMarks.vitals(saved.user)), ...pill],
          // What the mark is fitted beside, where they can share a line, and what it copies.
          beside: battle && row.tight && pill.length ? row.host.children[1]?.textContent ?? '' : '', pattern: ReadingMarks.pattern() };
      });
    };

    function draw(mark, el, want) {
      const host = placeOf(el, want);
      if (!host) { mark.remove(); return; }
      if (mark.parentElement !== host) host.append(mark);
      ReadingMarks.row(mark, want.items, want.battle);
      mark.toggleAttribute('data-stale', want.stale);
      mark.style.opacity = want.stale ? '0.75' : '';
    }

    // The button for the damage left goes over the rows, or with a military
    // unit's other button. A list that isn't laid out in a column takes it
    // further out, where it has a line of its own.
    function placeRanges(state, host) {
      if (state.panel?.isConnected) { state.panel.append(host); return; }
      const hosts = state.listed.map(row => row.host);
      let list = hosts[0];
      while (list && !hosts.every(el => list.contains(el))) list = list.parentElement;
      for (; list?.parentElement && list !== document.body; list = list.parentElement) {
        const { display, flexDirection } = getComputedStyle(list.parentElement);
        if (list.clientWidth < 240 || list.matches('li,tr,tbody,ul,ol') || (/flex/.test(display) ? !flexDirection.startsWith('column') : !/block|flow/.test(display))) continue;
        list.before(host);
        return;
      }
    }

    const kindOf = (name, value, probe, on) => LiveMarks.kind({
      name, attribute: `data-intel="${value}"`, probe, select: NAMES,
      key: ({ id, side }) => `${id} ${side}`,
      ready: () => on(page()),
      size: (el, given) => {
        const host = placeOf(el, given);
        return { width: host?.parentElement?.clientWidth ?? 0, tight: host?.clientWidth <= TIGHT };
      },
      wanted: found => wants(page(), found),
      add(el, want) {
        const mark = document.createElement('span');
        mark.dataset.intel = value;
        draw(mark, el, want);
        return mark.isConnected ? mark : null;
      },
      update: draw,
      remove: mark => mark.remove(),
      stands: mark => mark.isConnected,
      after(found, sized) {
        const state = page();
        if (!on(state)) return;
        if (!found.length) { state.listed = []; state.placeless = 0; }
        const { host } = ranges(state, []);
        // Where it finds no place, it is looked for again with other rows, or once the page may be laid out another way.
        const first = state.listed[0]?.host;
        if (!host || host.isConnected || !first || (!sized && state.tried === first)) return;
        state.tried = first;
        placeRanges(state, host);
      },
      next: () => page()?.turns ?? Infinity,
    });
    const kinds = [
      kindOf('battle rows', 'fighter', 'fighters', state => !!state?.id),
      kindOf('unit ranks', 'member', 'members', state => state?.type === 'mu'),
    ];
    const changed = () => { for (const kind of kinds) kind.changed(); };

    // Warm at most the initial ten rows per side of a battle, even when the
    // scoreboard fills the viewport, and the first of a unit's, including
    // rows just below the fold. Only visible players are refreshed afterwards.
    const warmingRows = (state, now) => state.initial.size < 20 && state.batches < 2 && now < state.warmUntil;

    /** Reads the players in the rows whose reading is old, twenty at most, no sooner than five seconds after the last. */
    function refresh(state) {
      if (!state.listed) return;
      const now = Date.now(), needed = new Set(), early = new Set(), warming = warmingRows(state, now);
      if (state.type === 'mu') rememberUnit(state);
      state.reused = state.visible = 0;
      for (const { el, id, rank } of state.listed) {
        const box = el.getBoundingClientRect();
        if (!box.width) continue;
        const saved = Players.fresh(id, now);
        if (warming && !state.initial.has(id) && !saved && (state.id ? rank <= 10 : early.size + state.initial.size < 20)) early.add(id);
        // Visibility controls requests, not the lifetime of an existing mark.
        if (box.bottom < 0 || box.top > innerHeight) continue;
        state.visible++;
        if (!saved) needed.add(id);
        else if (saved.source === 'game') state.reused++;
      }
      if (state.loading || state.button?.disabled || document.hidden) return;
      const pending = new Set([...needed, ...early]);
      // Allow one quick catch-up when rows mount separately. Never
      // retry a failed lookup through this shortcut or exceed 20 initial IDs.
      const catchUp = now < state.after;
      if (catchUp && !warming) return;
      const ids = [...pending].filter(id => !catchUp || !state.initial.has(id))
        .slice(0, catchUp ? 20 - state.initial.size : 20);
      if (!ids.length) return;
      state.batches++;
      if (warming) for (const id of ids) state.initial.add(id);
      state.loading = true;
      Players.read(ids, 'batch', { retry: false })
        .then(read => { state.playerError = !read.size; }, () => { state.playerError = true; })
        .finally(() => {
          state.loading = false;
          state.after = Date.now() + 5000;
        });
    }

    // The game's own record of a unit has its members' in it.
    function rememberUnit(state) {
      const mu = Players.loaded('mu.getById'), at = GameData.at('mu.getById');
      if (mu?._id !== state.groupId || !Array.isArray(mu.members) || state.muAt === at) return;
      state.muAt = at;
      for (const member of mu.members) Players.remember(member, at, 'game');
      changed();
    }

    /** The rows of the last look, for the diagnostics. */
    function report(state) {
      if (!state.listed) return null;
      return `${state.listed.length} rows${state.placeless ? `, and ${state.placeless} whose place was NOT found` : ''} · ${state.visible ?? 0} in sight · ${state.batches} player batches · ${state.reused ?? 0} from game${state.playerError ? ' · player lookup failed' : ''}`;
    }

    return { changed, look: () => { for (const kind of kinds) kind.look(); }, refresh, report };
  }

  return { create };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = RowReadings;
