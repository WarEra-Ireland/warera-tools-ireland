/*
 *  TIES IN A BATTLE
 *  Which side of a battle is home, in the player's alliance or has a
 *  defensive pact with their country: a line on each battle's card, and on
 *  a battle's own page also who is on which side, over its two rankings.
 *  A pact on an attacking side is context, never a recommendation to fight.
 *
 *  A card is told by the battle it links to or its component was given (the
 *  `battleSides` probe). One that shows two flags and says no more is
 *  matched with the battles known, by its layout.
 *
 *    BattleTies.create({ page }) -> { changed, look }
 *      page()   the page's state (BattleIntel's), or null. Of it: id (the
 *               battle of a battle's own page), battles (each one's two
 *               sides, [attacker, defender], by its id: a country's record
 *               and its `tie`), side(country) (the same for one country),
 *               complete (whether the ties are known)
 *    BattleTies.relation(home, side)   the tie of two countries, '' for none
 */
const BattleTies = (() => {
  function relation(home, side) {
    const id = side?._id;
    if (!id) return '';
    if (home._id === id) return 'Home';
    const ties = [];
    // The v0.25 alliance rework retired the bilateral allies list.
    if (home.allianceId && home.allianceId === side.allianceId) ties.push('Alliance');
    if (home.defensivePacts?.includes(id)) ties.push('Defensive pact');
    return ties.join(' + ');
  }

  // Defenders and Attackers, over a battle's two rankings.
  const HEADINGS = ['aX6kCp', 'w399f9'];
  // A line needs a card this large, in pixels, and says a tie in short on one narrower than NARROW.
  const WIDE = 140, HIGH = 48, NARROW = 260;
  // Elements looked through around a flag for its card, and for the other side's flag.
  const ROOMS = 16, PAIR = 9;
  const colourOf = tie => tie === 'Defensive pact' ? 'amber' : 'green';

  // The elements from one outwards, each with whether a line has room in it, up to the page's body.
  function roomsOf(el) {
    const rooms = [];
    for (let room = el; room && room !== document.body && rooms.length < ROOMS; room = room.parentElement)
      rooms.push({ fits: room.clientWidth >= WIDE && room.clientHeight >= HIGH && getComputedStyle(room).display !== 'contents', narrow: room.clientWidth < NARROW });
    return rooms;
  }

  const out = (el, n) => { for (; el && n > 0; n--) el = el.parentElement; return el; };
  // How many elements further out from the first of `els` all of them are held, or null.
  function around(els) {
    let up = 1;
    for (let root = els[0].parentElement; root && root !== document.body; root = root.parentElement, up++) if (els.every(el => root.contains(el))) return up;
    return null;
  }

  // What a line says: the defender's tie first, as the scoreboard has them on the left.
  function words(state, [attacker, defender], short) {
    const items = [defender, attacker].filter(side => side.tie).map(side => [`${side.name} · ${short ? side.tie.replace('Alliance + Defensive pact', 'Alliance + Pact').replace('Defensive pact', 'Def. pact') : side.tie}`, colourOf(side.tie)]);
    if (attacker.tie && defender.tie) items.push(['Check MU orders', 'red']);
    if (!items.length && state.id) items.push([state.complete ? 'No listed ties' : 'Ties unavailable', 'gray']);
    return items;
  }

  function create({ page }) {
    // The battles seen on the page: [{ first (its place in `found`), up, sides }], a line each.
    function battlesIn(state, found) {
      const places = [], seen = new Set(), sights = found.map((f, i) => ({ ...f, i })).filter(f => f.size.seen);
      const put = (id, first, up, sides) => { seen.add(id); if (up != null) places.push({ first: first.i, up, sides }); };
      // A battle's own page: the card that holds both sides' links.
      if (state.id && state.battles.has(state.id)) {
        const sides = state.battles.get(state.id), links = sides.map(side => found.findIndex(f => f.given.country === side._id));
        if (links.every(i => i >= 0)) put(state.id, { i: links[0] }, around(links.map(i => found[i].el)), sides);
      }
      if (!state.id) for (const f of sights) if (state.battles.has(f.given.battle)) put(f.given.battle, f, 0, state.battles.get(f.given.battle));
      const groups = new Map(), linked = new Set(seen);
      for (const f of sights) if (f.given.id && !linked.has(f.given.id) && (!state.id || f.given.id === state.id)) groups.set(f.given.id, [...groups.get(f.given.id) || [], f]);
      for (const [id, group] of groups) {
        const sides = [group[0].given.attacker, group[0].given.defender].map(state.side);
        if (sides.every(side => side._id)) put(id, group[0], around(group.map(f => f.el)), sides);
      }
      // Some compact cards only show flags. A pair has to match a battle known, in a card of its own.
      for (const [id, sides] of state.battles) {
        if (seen.has(id) || !sides.some(side => side.tie)) continue;
        const [left, right] = sides.map(side => sights.filter(f => f.given.flag === side.code?.toLowerCase()));
        for (const f of left) {
          let root = f.el.parentElement, up = 1;
          while (root && root !== document.body && up <= PAIR && !right.some(other => other !== f && root.contains(other.el))) { root = root.parentElement; up++; }
          if (root && root !== document.body && up <= PAIR && root.querySelectorAll('img[src*="/flags/"]').length === 2) put(id, f, up, sides);
        }
      }
      state.cards = seen.size;
      return places;
    }

    const cards = LiveMarks.kind({
      name: 'battle cards', attribute: 'data-intel="tie"', probe: 'battleSides', select: 'a[href*="/battle/"],a[href*="/country/"],img[src*="/flags/"],div[style*="scaleX("]',
      key: ({ id, battle, country, flag }) => id ?? battle ?? country ?? flag,
      ready: () => !!page()?.battles,
      size(el) {
        // Read when a line is wanted from there, and kept until the next sizes.
        let rooms = null;
        return { seen: ReadingMarks.inSight(el), rooms: () => rooms ??= roomsOf(el) };
      },
      wanted(found) {
        const state = page(), wants = found.map(() => null);
        for (const { first, up, sides } of battlesIn(state, found)) {
          // A card without a tie gets no line, so its layout isn't read.
          if (!words(state, sides).length) continue;
          const rooms = found[first].size.rooms(), at = rooms.findIndex((room, n) => n >= up && room.fits);
          if (at < 0) continue;
          const [attacker, defender] = sides;
          wants[first] = { up: at, items: words(state, sides, !state.id && rooms[at].narrow), side: attacker.tie && !defender.tie ? 'flex-end' : defender.tie && !attacker.tie ? 'flex-start' : 'center' };
        }
        return wants;
      },
      add(el, want) { const mark = document.createElement('span'); mark.dataset.intel = 'tie'; draw(mark, el, want); return mark.isConnected ? mark : null; },
      update: draw, remove: mark => mark.remove(), stands: mark => mark.isConnected,
      after(found) { const state = page(); if (state && !found.length) state.cards = 0; },
    });
    // The flag links are fixed-size pictures, so the line is one of its own on their shared card.
    function draw(mark, el, { up, items, side }) {
      let host = out(el, up);
      const column = host?.closest('a[href*="/battle/"]')?.firstElementChild;
      if (column && getComputedStyle(column).flexDirection === 'column') host = column;
      if (!host) { mark.remove(); return; }
      if (mark.parentElement !== host) host.append(mark);
      ReadingMarks.badges(mark, items, { line: `flex:0 0 auto;align-self:stretch;align-items:center;width:100%;min-width:0;justify-content:${side};`, each: 'font-size:11px;white-space:normal;text-align:center;max-width:100%;' });
    }

    const headings = LiveMarks.kind({
      name: 'headings', attribute: 'data-intel="heading"', probe: 'messages', select: 'span', args: [HEADINGS],
      key: ({ name }) => name,
      ready: () => { const state = page(); return !!state?.id && !!state.battles?.has(state.id); },
      size: el => ({ seen: ReadingMarks.inSight(el) }),
      wanted(found) {
        const state = page(), [attacker, defender] = state.battles.get(state.id), of = { [HEADINGS[0]]: defender, [HEADINGS[1]]: attacker }, had = new Set();
        return found.map(({ given: { name }, size }) => {
          if (!size.seen || had.has(name)) return null;
          had.add(name);
          const { name: country, tie } = of[name];
          return { items: [[country + (tie ? ' · ' + tie : ''), tie ? colourOf(tie) : 'gray']] };
        });
      },
      add(el, want) { const mark = document.createElement('span'); mark.dataset.intel = 'heading'; over(mark, el, want); return mark; },
      update: over, remove: mark => mark.remove(), stands: mark => mark.isConnected,
    });
    function over(mark, el, { items }) {
      if (mark.parentElement !== el) el.append(mark);
      ReadingMarks.badges(mark, items);
    }

    return { changed() { cards.changed(); headings.changed(); }, look() { cards.look(); headings.look(); } };
  }

  return { create, relation };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = BattleTies;
