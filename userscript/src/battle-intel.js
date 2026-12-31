/*
 *  BATTLE INTEL
 *  What the tools show of other players where the game lists them: health,
 *  food and pills in a battle's rows, a unit's ranks and on profiles, the
 *  damage still left in them, and which side of a battle has a tie with
 *  the viewer's country.
 *
 *  This one knows which page it is and holds what was read for it (its
 *  state); the marks are made by the modules it brings together: the rows
 *  (RowReadings), a battle's ties (BattleTies), a profile (ProfileReadings)
 *  and a group's builds (GroupBuilds). They follow the game's own drawing
 *  and never ask for anything. Everything read is asked for in keep(), or
 *  by a press of a button.
 *
 *    BattleIntel.keep()     follows the page, and reads what is due. To be
 *                           called when the page or the player is another; on
 *                           a page of ours it goes on by itself (PACE).
 *    BattleIntel.report()   for the diagnostics
 */
const BattleIntel = (() => {
  // A version before this one can leave marks behind, updated with the page open.
  for (const el of document.querySelectorAll('[data-intel]')) el.remove();

  for (const name of ['mu.getById', 'battle.getById', 'country.getAllCountries', 'round.getLastHits']) GameData.want(name);
  GameData.want('battleRanking.getRanking', input => input?.type === 'user' && ['attacker', 'defender'].includes(input.side));
  GameData.onChange((names, answers) => names.forEach((name, i) => {
    if (name === 'battleRanking.getRanking') rememberSides(answers[i]);
    if (name === 'round.getLastHits') rememberHits(answers[i]);
  }));

  // Which side each ranked fighter is on, by battle or round, from the
  // rankings the game loads for its own rows.
  const sidesOf = new Map();
  function rememberSides({ data, input }) {
    const rows = data?.items;
    if (!Array.isArray(rows)) return;
    for (const id of [input.battleId, input.roundId]) {
      if (!id) continue;
      if (!sidesOf.has(id)) sidesOf.set(id, new Map());
      for (const row of rows) sidesOf.get(id).set(row.user, input.side);
      if (sidesOf.size > 20) sidesOf.delete(sidesOf.keys().next().value);
    }
  }

  // The hits the game has loaded for its own battle page, by their id, for
  // when the damage left is asked for.
  const heard = new Map();
  function rememberHits({ data, input }) {
    for (const side of ['attacker', 'defender'])
      for (const hit of data?.[side] || []) heard.set(hit._id, { ...hit, side, round: input.roundId });
    while (heard.size > 200) heard.delete(heard.keys().next().value);
  }

  const hasOrder = (state, id, side) => !!state.orders?.[side]?.has(Players.get(id)?.user.country);

  // The round's latest hits, from the game when it has just loaded them.
  // Whoever dealt one without a reading is looked up, twenty at most a time.
  async function readHits(state) {
    const config = DamageView.config();
    if (!config || !state.round || state.hitting || Date.now() < state.hitsAfter) return;
    state.hitting = true;
    try {
      const loaded = GameData.inputOf('round.getLastHits')?.roundId === state.round && Players.loaded('round.getLastHits');
      const got = loaded || await trpc('round.getLastHits', { roundId: state.round }, { fresh: true });
      rememberHits({ data: got, input: { roundId: state.round } });
      const hits = [...heard.values()].filter(h => h.round === state.round && !state.hits.has(h._id));
      // The newest first: a pill taken since a hit leaves it saying nothing.
      const unread = [...new Set(hits.map(h => h.user).reverse())].filter(id => !Players.get(id)).slice(0, 20);
      if (unread.length) await Players.read(unread, 'batch', { retry: false });
      for (const h of hits) {
        const bonus = DamageRules.battleBonus(h, Players.get(h.user)?.user.fight, config, Date.now());
        if (bonus) state.hits.set(h._id, { user: h.user, side: h.side, ordered: hasOrder(state, h.user, h.side), bonus });
        if (state.hits.size > 300) state.hits.delete(state.hits.keys().next().value);
      }
    } catch { /* the rows go on without the battle's bonus */ } finally {
      state.hitting = false;
      state.hitsAfter = Date.now() + 30000;
    }
  }

  // The round as it stands: a battle's own record only names it.
  async function readRound(state) {
    if (!state.round || state.rounding || Date.now() < state.roundAfter) return;
    state.rounding = true;
    try {
      const round = await trpc('round.getById', { roundId: state.round }, { fresh: true });
      if (round?._id === state.round) state.standing = round;
    } catch { /* the last reading stands */ } finally {
      state.rounding = false;
      state.roundAfter = Date.now() + 30000;
    }
  }

  // What the game's rules give each fighter here, read again as orders change.
  async function readBonuses(state) {
    const config = DamageView.config();
    if (!config || !state.battle || state.counting || Date.now() < state.bonusAfter) return;
    state.counting = true;
    try {
      const units = [...state.sides?.keys() || [], ...(state.listed || []).map(row => row.id)].map(id => Players.get(id)?.user.mu);
      await (state.bonus ??= BattleBonus.create()).read(state.battle, units, config);
      state.uncounted = false;
    } catch { state.uncounted = true; } finally {
      state.counting = false;
      state.bonusAfter = Date.now() + 30000;
    }
  }

  // Reads these players' records again, but for those just read.
  async function refreshPlayers(ids) {
    const at = Date.now(), due = ids.filter(id => !Players.fresh(id, at));
    if (due.length) await Players.read(due, 'batch');
  }
  // Everyone who has dealt damage in the battle, each on the side they
  // dealt most for, from its rankings. A page is asked for by the rank it
  // starts after, so all of them can be read together. Resolves to { sides
  // (each fighter's, by id), unread (how many each side has on pages that
  // didn't load) }.
  const PAGE = 100;
  async function everyoneIn(battleId) {
    const input = (side, rank) => ({ battleId, dataType: 'damage', type: 'user', side, limit: PAGE, ...(rank ? { cursor: BattleLootCore.cursorAfter(rank) } : {}) });
    const sides = ['defender', 'attacker'];
    const firsts = await Promise.all(sides.map(side => trpc('battleRanking.getRanking', input(side, 0), { fresh: true, retry: true })));
    const rest = firsts.flatMap((page, i) => Array.from({ length: Math.max(0, Math.ceil((page.itemCount || 0) / PAGE) - 1) }, (_, n) => {
      const from = (n + 1) * PAGE;
      return { side: sides[i], from, size: Math.min(PAGE, page.itemCount - from) };
    }));
    const later = await trpcManyValues('battleRanking.getRanking', rest.map(({ side, from }) => input(side, from)), { fresh: true, maxChunk: 10 });
    const most = new Map(), unread = { defender: 0, attacker: 0 };
    const pages = [...firsts.map((page, i) => ({ side: sides[i], page })), ...rest.map((of, i) => ({ ...of, page: later[i] }))];
    for (const { side, page, size } of pages) {
      if (!page) unread[side] += size;
      for (const row of page?.items || [])
        if (!(most.get(row.user)?.value >= row.value)) most.set(row.user, { side, value: row.value });
    }
    return { sides: new Map([...most].sort((a, b) => b[1].value - a[1].value).map(([id, { side }]) => [id, side])), unread };
  }
  async function everyone(state) {
    let unread = {};
    if (state.id) ({ sides: state.sides, unread } = await everyoneIn(state.id));
    else {
      state.sides = new Map((await GroupBuilds.roster('mu', state.groupId)).map(member => [typeof member === 'string' ? member : member._id, 'member']));
    }
    return { sides: state.sides, unread };
  }

  // What a country adds to a purchase on the market, in percent; 0 until the countries are here, which are read only with `ask`.
  let countriesRead = null;
  function marketTax(id, ask) {
    const loaded = GameData.get('country.getAllCountries') || countriesRead?.value;
    if (ask && !loaded && !countriesRead) {
      countriesRead = { value: null };
      trpc('country.getAllCountries', {}).then(c => { countriesRead.value = c; }, () => { countriesRead = null; });
    }
    return loaded?.find(c => c._id === id)?.taxes?.market || 0;
  }

  // --- The page ---

  const profile = /^\/user\/([a-f0-9]{24})\/?$/i;
  const battle = /^\/battles?(?:\/([a-f0-9]{24}))?\/?$/i;
  const grouped = /^\/(country|mu)(?:\/([a-f0-9]{24}))?(?:\/(?:citizens|members))?\/?$/i;

  // From one look at what is due to the next, in ms, on a page of ours.
  const PACE = 500;
  let current = null, pace = null;
  // The player the tools were last found open to. Only keep() asks whether they are: the marks can be drawn at any moment.
  let passed = '';
  const viewer = me => me ? `${me._id} ${me.country}` : '';

  function clear() {
    current?.panel?.remove();
    current?.damage?.close();
    current?.ranges?.close();
    current = null;
  }

  /** The state of the page there is now, null where there is nothing of ours: a new one with each page. */
  function page() {
    const { pathname } = location, me = Player.me(), who = viewer(me);
    if (!who || who !== passed) { clear(); return null; }
    const group = grouped.exec(pathname), groupId = group ? group[2] || me[group[1]] : undefined;
    if (current?.pathname === pathname && current.who === who && current.groupId === groupId) return current;
    clear();
    const match = battle.exec(pathname);
    const userId = profile.exec(pathname)?.[1] || (/^\/me\/?$/.test(pathname) ? me._id : null);
    if (!match && !userId && !groupId) return null;
    return current = { pathname, who, userId, groupId, type: group?.[1], id: match?.[1], after: 0,
      initial: new Set(), hits: new Map(), hitsAfter: 0, bonusAfter: 0, roundAfter: 0, batches: 0, warmUntil: Date.now() + 15000 };
  }

  const rows = RowReadings.create({ page, ranges });
  const ties = BattleTies.create({ page });
  const profiles = ProfileReadings.create({ page, tax: marketTax });
  const groups = GroupBuilds.create({ page });
  Players.onChange(() => { rows.changed(); profiles.changed(); });

  /** The damage left in the players of the rows, for RowReadings: none until it is asked for. */
  function ranges(state, ids) {
    if (!state.ranges && ids.length < 2) return { shown: new Map(), host: null };
    state.ranges ??= rangesOf(state);
    return { shown: ids.length && state.ranges.inRows() ? state.ranges.show(ids) : new Map(), host: state.ranges.host };
  }
  function rangesOf(state) {
    const HOURS = 12 * DamageRules.HOUR;
    const sideOf = id => !state.id ? 'member' : state.sides?.get(id) || (sidesOf.get(state.id) || sidesOf.get(state.round))?.get(id);
    return DamageRanges.create({
      sides: state.id ? [{ key: 'defender', name: 'Defenders' }, { key: 'attacker', name: 'Attackers' }] : [{ key: 'member', name: 'Members' }],
      everyone: () => everyone(state), refresh: refreshPlayers, side: sideOf, tax: id => marketTax(id, true),
      settle: async () => { if (state.id) { await Promise.all([readRound(state), readHits(state)]); await readBonuses(state); } },
      // A military unit's members are in no battle, so they carry no bonus.
      fighter: id => {
        const saved = Players.get(id);
        if (!saved) return null;
        const { username, fight, country, mu, cash, gearValue } = saved.user;
        const side = sideOf(id);
        return { id, name: username, fight, country, side, cash, value: gearValue,
          bonus: state.id ? BattleBonus.bonusOf([...state.hits.values()], { id, side, ordered: hasOrder(state, id, side), counted: side && state.bonus?.of({ country, mu, side }) || null }) : 1 };
      },
      periods: now => state.id ? state.standing && DamageOutlook.periods({ ...state.battle, currentRound: state.standing }, DamageView.config(), now)
        : { leader: null, gap: 0, periods: [{ key: 'hours', from: now, to: now + HOURS, end: now + HOURS, marks: [] }] },
      redraw: rows.changed,
    });
  }

  async function battles(id) {
    if (id) {
      const loaded = Players.loaded('battle.getById');
      return [loaded?._id === id ? loaded : await trpc('battle.getById', { battleId: id }, { fresh: true })];
    }
    return GroupBuilds.pages('battle.getBattles', { isActive: true });
  }

  function diplomacy(state, [countries, rows], country) {
    const byId = new Map(countries.map(c => [c._id, c]));
    const home = byId.get(country);
    if (!home) throw Error('Missing diplomacy');
    state.complete = Array.isArray(home.defensivePacts) && [...byId.values()].some(c => c.allianceId);
    state.side = id => ({ ...byId.get(id), tie: BattleTies.relation(home, byId.get(id)) });
    const result = new Map();
    for (const row of rows) {
      if (row._id === state.id) {
        state.battle = row;
        state.round = row.currentRound?._id || row.currentRound;
        state.orders = { attacker: new Set(row.attacker?.countryOrders), defender: new Set(row.defender?.countryOrders) };
      }
      const sides = [row.attacker?.country, row.defender?.country].map(state.side);
      if (row._id && sides.every(s => s._id)) result.set(row._id, sides);
    }
    return result;
  }

  async function playerInfo(userId) {
    const now = Date.now(), saved = Players.fresh(userId, now);
    if (saved?.user.fight && Number.isFinite(saved.user.cash)) return saved.user;
    const user = await trpc('user.getUserById', { userId }, { fresh: true });
    if (user?._id !== userId) throw Error('Missing player');
    Players.remember(user, now, 'profile');
    return Players.get(userId)?.user || { ...user, fight: null, build: skillBuild(user.skills).kind,
      lastReset: user.dates ? user.dates.lastSkillsResetAt ?? null : undefined };
  }

  async function diplomacyData(state) {
    const countries = Players.loaded('country.getAllCountries');
    return Promise.all([
      countries || trpc('country.getAllCountries', {}, { fresh: true }),
      battles(state.id).catch(() => { state.partial = true; return []; }),
    ]);
  }

  function keep() {
    clearTimeout(pace);
    const me = Player.me();
    passed = me && Player.gate().ok ? viewer(me) : '';
    const state = page();
    if (!state) return;
    pace = setTimeout(keep, PACE);
    if (document.hidden) return;
    // The game's bars, which the marks here are drawn like, can come or change with no other change to a mark.
    if (ReadingMarks.lookAtBars()) { rows.changed(); profiles.changed(); }
    if (state.groupId) groups.refresh(state);
    if (state.id || state.type === 'mu') {
      rows.refresh(state);
      state.ranges?.follow([...new Set((state.listed || []).map(row => row.id))]);
    }
    if (state.id && state.ranges?.read()) { readHits(state); readBonuses(state); readRound(state); }
    if (state.userId) {
      // Where the game's own copy isn't followed, the bars it draws are looked at.
      if (state.userId === me._id && !Players.ownBars(me._id)) profiles.changed();
      profiles.refresh(state);
    }
    if (!state.groupId && !state.busy && !(Date.now() < state.next)) load(state, me);
  }

  // A profile's record, or the countries and battles there are.
  function load(state, me) {
    state.busy = true;
    state.partial = false;
    (state.userId ? playerInfo(state.userId) : diplomacyData(state)).then(result => {
      if (page() !== state) return;
      if (state.userId) state.user = result;
      else state.battles = diplomacy(state, result, me.country);
      state.failed = false;
    }).catch(() => {
      if (page() !== state) return;
      state.failed = true;
      state.battles = state.user = null;
    }).finally(() => {
      state.busy = false;
      state.next = Date.now() + (state.userId ? 15000 : 60000);
      if (page() !== state) return;
      ties.changed(); rows.changed(); profiles.changed();
    });
  }

  function report() {
    const state = current;
    if (!state) return 'inactive';
    if (state.failed) return 'lookup failed';
    return [state.groupId ? state.button?.textContent || 'Waiting for roster tabs' : state.userId ? 'profile, ' + (state.place || 'not read yet') : (state.cards || 0) + ' battle cards', rows.report(state),
      state.id && state.hits.size + ' hits read', state.bonus && 'bonus ' + (state.uncounted ? 'unavailable' : 'counted'), state.ranges?.report(), state.damage && 'damage: ' + state.damage.report(),
      state.battles && state.battles.size + ' API battles', state.partial ? 'battle API unavailable' : '', state.busy ? 'loading' : ''].filter(Boolean).join(' · ');
  }

  return { keep, report };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = BattleIntel;
