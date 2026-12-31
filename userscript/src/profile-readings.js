/*
 *  A PROFILE'S MARKS
 *  Under the header of a player's profile: their health and food, the bar
 *  with the damage left in them and the panel it opens (DamageView), their
 *  pill's timer, what they are built for and when they can change that.
 *
 *  The place is the line of the header's figures with the day they became a
 *  citizen, whose key is the same in every language (the `figures` probe).
 *  The bar and the panel stay on the page as they are, with the focus,
 *  while the marks around them are drawn anew each minute; where the game
 *  draws its header anew they move to it.
 *
 *    ProfileReadings.create({ page, tax }) -> { changed, look, refresh }
 *      page()         the page's state (BattleIntel's), or null. Of it:
 *                     userId, user (their reading, null until it is here)
 *      tax(country, ask)   a country's market tax; with `ask` it is read
 *      refresh(state)      what the damage needs is read, when that is due
 */
const ProfileReadings = (() => {
  function profileItems(user) {
    const [name, colour] = GroupBuilds.builds[user.build];
    const reset = GroupBuilds.resetLabel(user.lastReset, GroupBuilds.cooldown(), Date.now());
    return [...ReadingMarks.vitals(user), ...ReadingMarks.pillItems(user), [name + ' build', colour], [reset, reset === 'Respec ready' ? 'green' : 'gray']];
  }

  // Where a player's name stands. Only for names: the game's own words change with its language.
  function label(root, text) {
    if (!text) return null;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node; (node = walker.nextNode());) {
      if (node.data.trim() !== text) continue;
      const el = node.parentElement;
      if (!el.closest('nav,aside,script,style,svg,[data-intel],[aria-hidden="true"]') && el.getClientRects().length) return el;
    }
    return null;
  }

  // The header's column holding both the citizenship date and the player's name.
  function columnOf(figure, username) {
    for (let row = figure; row?.parentElement && row.parentElement !== document.body; row = row.parentElement) {
      const column = row.parentElement;
      if (column.querySelector('a[href*="/skills"]')) return null;
      if (label(column, username) || column.querySelector('[data-username]')?.dataset.username === username) return column;
    }
    return null;
  }

  // The player's own fight goes by the game's own copy of them, before
  // their record is read again; where that isn't followed, by the bars the
  // game draws.
  function ownFight(state) {
    const bars = Players.ownBars(state.user._id), now = skill => bars?.[skill].currentBarValue ?? BarMarks.left(skill);
    const f = state.user.fight, hp = now('health') ?? f.hp, food = now('hunger') ?? f.bars.food.now;
    if (hp === f.hp && food === f.bars.food.now) return f;
    const had = state.own;
    if (had?.from !== f || had.hp !== hp || had.food !== food)
      state.own = { from: f, hp, food, fight: DamageRules.standing(f, { hp, food }, Date.now()) };
    return state.own.fight;
  }

  function create({ page, tax }) {
    const said = JSON.stringify;
    // The reading to show: the newest there is, once the page's own is here.
    function readingOf(state) {
      const known = state?.userId ? Players.get(state.userId) : null;
      if (known && (Players.fresh(state.userId) || (state.user && Players.ownBars(state.userId)))) state.user = known.user;
      return state?.user ?? null;
    }

    const kind = LiveMarks.kind({
      name: 'profile', attribute: 'data-intel="profile"', probe: 'figures', select: 'div', args: [['createdAt']],
      key: ({ name }) => name,
      ready: () => !!readingOf(page()),
      size: el => ({ seen: ReadingMarks.inSight(el) }),
      wanted(found) {
        const state = page(), user = readingOf(state), at = found.findIndex(f => f.size.seen), now = Date.now();
        const fight = user.fight && ownFight(state);
        // The figures of the damage left are worked out again for another reading only.
        if (state.told?.user !== user || state.told.fight !== fight) state.told = { user, fight, turn: (state.told?.turn || 0) + 1 };
        // Whole minutes are told, so within one from now something says less.
        state.turns = now + 60000 - now % 60000;
        state.turns = Math.min(state.turns, ReadingMarks.pillTurns(user, now));
        return found.map((_, i) => i === at ? { id: user._id, items: profileItems(user), turn: state.told.turn, pattern: ReadingMarks.pattern() } : null);
      },
      add(el, want) {
        const span = document.createElement('span'), mark = { span, sign: null, damage: null };
        span.dataset.intel = 'profile';
        draw(mark, el, want);
        return span.isConnected ? mark : null;
      },
      update: draw,
      remove(mark) { mark.span.remove(); mark.damage?.host.remove(); },
      stands: ({ span, damage }) => span.isConnected && (!damage || (damage.bar.parentElement === span && span.nextElementSibling === damage.host)),
      after(found) { const state = page(); if (state?.user && !found.length) state.place = 'its place NOT found'; },
      next: () => page()?.turns ?? Infinity,
    });

    // The bar and the panel, and what of them has the focus until it goes elsewhere.
    function damageOf(state) {
      const damage = DamageView.create();
      for (const el of [damage.bar, damage.host]) {
        el.addEventListener('focusin', e => { state.focused = e.composedPath()[0]; });
        // Some browsers send this as the element is taken off the page too, which is no leaving: a moment later that can be told.
        el.addEventListener('focusout', () => queueMicrotask(() => { if (el.isConnected && !el.shadowRoot.activeElement) state.focused = null; }));
      }
      return damage;
    }

    function draw(mark, el, want) {
      const state = page(), { user } = state, { span } = mark, column = columnOf(el, user.username);
      state.place = column ? 'its place found' : 'its place NOT found';
      if (!column) { span.remove(); mark.damage?.host.remove(); return; }
      const damage = user.fight ? state.damage ??= damageOf(state) : null;
      // Another profile's, or none any more.
      if (mark.damage && mark.damage !== damage) { mark.damage.host.remove(); mark.sign = null; }
      mark.damage = damage;
      const line = [...column.children].find(child => child.contains(el)), sign = said([want.items, want.pattern, !!damage]);
      if (line.nextElementSibling !== span) line.after(span);
      // The bar goes under health and food, over the badges.
      if (mark.sign !== sign || (damage && damage.bar.parentElement !== span)) { ReadingMarks.profile(span, want.items, damage?.bar); mark.sign = sign; }
      if (damage) {
        if (span.nextElementSibling !== damage.host) span.after(damage.host);
        const own = user._id === Player.me()?._id;
        damage.show(own ? { ...user, own, fight: ownFight(state) } : user, ask => tax(user.country, ask));
      }
      // Moved, or gone with the header the game drew anew, they have lost the focus without being left.
      const { focused } = state;
      if (focused?.isConnected && !focused.getRootNode().activeElement) focused.focus({ preventScroll: true });
    }

    return { changed: kind.changed, look: kind.look, refresh(state) { if (state.damage?.bar.isConnected) state.damage.follow(); } };
  }

  return { create };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = ProfileReadings;
