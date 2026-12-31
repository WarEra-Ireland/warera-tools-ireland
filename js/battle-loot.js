/*
 *  BATTLE LOOT FINDER  (#battle-loot)
 *  Every open battle's loot pools and the damage it takes to hold an item
 *  of each. Ranks move for as long as a round runs, so the pools that pay
 *  out soonest come first: every battle in a list, the later ones with a
 *  time to check back, which a column's heading puts in the order of its
 *  damage instead. A row opens to the round's points and each pool's
 *  items; a map shows every pool at once. The sums are BattleLootCore's; this module reads
 *  the battles, their damage rankings and the gear's recent sales, and
 *  draws them. Tournament battles are left out: only the two teams can
 *  fight in them.
 *
 *  The player named in ?u= is found in the rankings so the figures count
 *  the damage they already dealt. Where a ranking wasn't read down to
 *  them, their damage in the battle comes from the game's loot summary
 *  for that player, and their row is looked for near that damage.
 *  Nothing else about the player is read.
 *
 *  The URL carries what is on screen beside the player, so an address
 *  links to it: within= (the time chosen: 15, 30, 60, 180 or any), map=1
 *  (the map open), sort= (round or battle: the pool whose damage orders
 *  the list) and one b= per battle whose row is open, by its id.
 *
 *  Access: citizens of The Emerald Accord's member countries (checkAlliance), lifted by
 *  bypass=1.
 */
const BattleLootTool = (() => {
  const BL = BattleLootCore, SC = LootCore;
  const $out = document.getElementById('bl-out');
  const steps = makeSteps(document.getElementById('bl-steps'), ['Looking up player', 'Reading the battles', 'Reading the damage rankings', 'Pricing the loot']);
  const setStatus = makeStatus(document.getElementById('bl-status'));

  const STORE_KEY = 'warera:battle-loot';
  const PAGE = 100;
  // Ranking pages read per pool: past them, a pool's cheapest item is
  // shown as taking at most what the lowest fighter read has.
  const RANK_PAGES = 20;
  // Further pages a request asks for at most: some 4 KB each, four requests
  // at a time, within reach of a slow connection's time limit.
  const PAGES_PER_REQUEST = 20;
  // Gear prices are read again after this long; the battles on every load.
  const PRICE_TTL_MS = 15 * 60000;
  // Opening the tool again after this long reads the battles again.
  const STALE_MS = 3 * 60000;
  // The choices of how soon a pool must pay to count: minutes (null is any
  // time), the button's label, and the words after "in the next".
  const HORIZONS = [[15, '15m', '15 minutes'], [30, '30m', '30 minutes'], [60, '1h', 'hour'], [180, '3h', '3 hours'], [null, 'Any', '']];
  // The map: its time scale ends at this long, with a strip past it for
  // the pools that pay later; its height, the band along the bottom for
  // pools any hit takes, a flag label's size, the strip's width, and the
  // room one point takes.
  const MAP_SPAN_MS = 6 * 3600000, MAP_H = 380, MAP_BASE = 34, PIN_W = 46, PIN_H = 24, MAP_STRIP = 78, DOT = 11;
  // Flag labels on the map at most, soonest to pay first.
  const MAP_LABELS = 24;
  // Under this width the map is drawn for a phone: lower, with a slimmer
  // strip, fewer time marks, and flags only on the pools about to pay.
  const MAP_NARROW = 560, MAP_H_NARROW = 320, MAP_LABELS_NARROW = 6;
  // A shelf shows this many items of a pool at most; an item's width on
  // it and the space between two, as the styles set them.
  const SHELF_ITEMS = 6, SHELF_TAG = 92, SHELF_GAP = 4;
  // Countdowns are redrawn this often. Battles are read again no sooner
  // than REREAD_MS after the last read, and that often while a round ends
  // within CLOSING_MS.
  const CLOCK_MS = 20000, REREAD_MS = 110000, CLOSING_MS = 10 * 60000;

  const plural = (n, word, many = `${word}s`) => `${count(n)} ${n === 1 ? word : many}`;
  const listOf = (data) => Array.isArray(data) ? data : (data?.items || []);

  // What was read: { at, rules, battles: [{ battle, damage, round, whole }],
  // defs, scrapPrice, floorWorth, countries, regions }. `round` and `whole` are a
  // battle's two rankings ({ rows, fighters, more, own }), null when unread;
  // `own` is the player's standing where the rows stop short of them or are
  // behind their damage, a battle's `dealt` the damage the player dealt in
  // it (`unread`: the game didn't say), and `fresh` the part of that the
  // rankings don't show yet.
  let data = null;
  // Each gear item's recent sale prices by code, and when they were read.
  const prices = { grids: {}, at: {} };
  // The player the battles were read for: { name (as typed), user }.
  let player = null;
  // What was chosen: how soon a pool must pay to count, in minutes (null:
  // any time); whether the map is open; what orders the list (time, or
  // the damage of the round's or the battle's cheapest item); and the
  // battles whose rows are open.
  const view = { horizon: 30, map: false, sort: 'time', open: new Set() };
  // The battles a link named, until they are drawn and scrolled to; and
  // how many of them turned out to be over.
  let linked = null, gone = 0;
  // The width the page was last drawn to.
  let mapWidth = 0;
  // The map's points as drawn, soonest to pay first, and the one being read
  // (a battle's id and its pool).
  let mapPts = [], mapAt = null;
  // The times on the page that call for reading the battles again: when
  // the pools counted pay, and when a later battle comes within reach.
  let watch = { ends: [], checks: [] };
  // Each item's worth by its id, for the prices and battles on screen.
  const valued = new Map();
  let loadToken = 0;
  // The name the last load was asked for, and whether it is still running.
  let asked = '', loading = false;

  try {
    const saved = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
    if (saved && HORIZONS.some(([minutes]) => (minutes ?? 'any') === saved.horizon)) view.horizon = saved.horizon === 'any' ? null : saved.horizon;
    if (saved && saved.map === true) view.map = true;
  } catch { /* a blocked or broken store: the choices start as new */ }
  function remember() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify({ horizon: view.horizon ?? 'any', map: view.map }));
    } catch { /* not kept */ }
  }
  // What a link carries is taken over what was kept: the time chosen, the
  // map, and the battles whose rows are open. True when that changed
  // what is on screen.
  function applyUrl(q) {
    let changed = false;
    const within = HORIZONS.find(([minutes]) => String(minutes ?? 'any') === q.get('within'));
    if (within && within[0] !== view.horizon) { view.horizon = within[0]; changed = true; }
    // An address that says anything of the page says all of it: what it
    // leaves out is as the page starts. One that says nothing (the tool
    // opened again from the menu) leaves the page as it was.
    if (!['within', 'map', 'sort', 'b'].some(key => q.has(key))) return changed;
    const map = q.get('map') === '1', sort = ['round', 'battle'].includes(q.get('sort')) ? q.get('sort') : 'time', ids = q.getAll('b').filter(Boolean);
    if (map !== view.map) { view.map = map; changed = true; }
    if (sort !== view.sort) { view.sort = sort; changed = true; }
    if (ids.join() !== [...view.open].join()) { view.open = new Set(ids); linked = ids.length ? ids : null; changed = true; }
    return changed;
  }
  // The address says what is on screen.
  function syncUrl() {
    if (!player) return;
    const q = hashParams();
    q.set('u', player.user.username);
    q.set('within', String(view.horizon ?? 'any'));
    if (view.map) q.set('map', '1'); else q.delete('map');
    if (view.sort !== 'time') q.set('sort', view.sort); else q.delete('sort');
    q.delete('b');
    for (const id of view.open) q.append('b', id);
    writeHash('battle-loot', q);
  }
  // A link to one battle with its row open. It leaves the player out, so
  // whoever follows it sees the battle as their own name stands in it.
  const linkTo = (id) => `${location.origin}${location.pathname}#battle-loot?${new URLSearchParams({ b: id })}`;
  async function copyLink(btn) {
    const url = linkTo(btn.dataset.blCopy);
    try { await navigator.clipboard.writeText(url); } catch { window.prompt('Link to this battle', url); return; }
    btn.innerHTML = `${ICON.done}<span>Copied</span>`;
    setTimeout(() => { if (btn.isConnected) btn.innerHTML = `${ICON.link}<span>Copy link</span>`; }, 1500);
  }

  // --- Loading ---

  async function loadBattles() {
    const out = [];
    let cursor = null;
    for (let page = 0; page < 5; page++) {
      const got = await trpc('battle.getBattles', { isActive: true, limit: PAGE, ...(cursor ? { cursor } : {}) }, { retry: true, fresh: true });
      out.push(...listOf(got));
      cursor = got?.nextCursor || null;
      if (!cursor) break;
    }
    return out;
  }

  // The named player, held to the alliance gate before anything else is
  // read. A refresh for the same name keeps the player already found.
  async function loadPlayer(name) {
    if (player && player.name.toLowerCase() === name.toLowerCase()) return player;
    return { name, user: (await findPlayer(name)).user };
  }

  const RANKING = 'battleRanking.getRanking';
  const rankInput = (key, id, cursor) => ({ [key]: id, dataType: 'damage', type: 'user', side: 'merged', limit: PAGE, ...(cursor ? { cursor } : {}) });

  // Both rankings of every battle, then further pages of the ones whose
  // pool reaches past the rows read: a pool's last holder sets its price.
  // The further pages are asked for together, and one after another where
  // those don't fit under each other.
  async function loadRankings(battles, rules) {
    const jobs = battles.flatMap(b => [
      { b, key: 'round', input: rankInput('roundId', b.battle.currentRound._id), size: Math.floor(b.damage.round / rules.roundItemDamage) },
      { b, key: 'whole', input: rankInput('battleId', b.battle._id), size: Math.floor(b.damage.battle / rules.battleItemDamage) },
    ]);
    const long = await readInTurn(jobs, 1);
    await readInTurn(await readTogether(long), RANK_PAGES);
  }

  // Reads each ranking from its top, a page after the other, `most` at
  // most. Returns the jobs whose pool reaches further down. What was read
  // before stays until the first page is in.
  async function readInTurn(jobs, most) {
    let open = jobs.map(j => ({ ...j, cursor: null }));
    for (let page = 0; page < most && open.length; page++) {
      const got = await trpcManyValues(RANKING, open.map(j => j.cursor ? { ...j.input, cursor: j.cursor } : j.input), { fresh: true });
      open = open.filter((j, i) => {
        const res = got[i];
        if (!res) return false;
        if (!page) j.b[j.key] = { rows: [], fighters: null, more: false };
        const ranking = j.b[j.key];
        ranking.rows.push(...listOf(res));
        ranking.fighters = res.itemCount ?? ranking.fighters;
        ranking.more = !!res.nextCursor;
        // One row past the pool's size: the fighter a growing pool reaches next.
        if (!ranking.more || ranking.rows.length > j.size) return false;
        // More items than fighters pays everyone: no more rows needed.
        if (ranking.fighters != null && ranking.fighters < j.size) return false;
        j.cursor = res.nextCursor;
        return true;
      });
    }
    return open;
  }

  // Reads all the further pages of rankings whose first page is in, each
  // from the rank it should start at. Returns the jobs whose pages don't
  // fit under each other.
  async function readTogether(jobs) {
    const ask = (asks) => trpcMany(RANKING, asks.map(a => a.input), { fresh: true, maxChunk: PAGES_PER_REQUEST });
    const asks = jobs.flatMap(j => {
      const { fighters } = j.b[j.key];
      j.pages = Math.min(RANK_PAGES, Math.max(2, Math.ceil(Math.min(j.size + 1, fighters ?? Infinity) / PAGE)));
      return Array.from({ length: j.pages - 1 }, (_, k) => ({ j, input: { ...j.input, cursor: k ? BL.cursorAfter((k + 1) * PAGE) : j.cursor } }));
    });
    const got = await ask(asks);
    // Fighters level on damage share a rank. Where they stand across the
    // end of a page, the next one starts below them all: the ones left out
    // are read from the game's own cursor.
    const gaps = [];
    for (const j of jobs) {
      let end = PAGE, above = null;
      j.parts = got.filter((_, i) => asks[i].j === j);
      for (const part of j.parts) {
        const items = listOf(part.value), start = above && items.length ? items[0].rank - 1 : end;
        if (start > end && start - end < PAGE && above.value?.nextCursor) {
          gaps.push({ j, part, input: { ...j.input, cursor: above.value.nextCursor, limit: start - end } });
        }
        end = start + items.length;
        above = part;
      }
    }
    const filled = await ask(gaps);
    gaps.forEach(({ j, part }, i) => j.parts.splice(j.parts.indexOf(part), 0, filled[i]));
    return jobs.filter(j => !joinPages(j));
  }

  // Puts a ranking's further pages under its first. False when they don't
  // fit: the game drew the ranking up again between two of them, or took a
  // cursor for another place. What was read before is then left as it is.
  // A page that couldn't be had ends the ranking there.
  function joinPages({ b, key, parts, pages }) {
    const first = b[key], rows = [...first.rows], ranks = new Map(rows.map(r => [r.user, r.rank])), most = pages * PAGE;
    let { fighters, more } = first, cut = false;
    for (const { value, reason } of parts) {
      // A game that refuses a cursor answers 400 or 500; the rest passes.
      if (reason && (!isTransientError(reason) || reason.timeout || reason.status === 500)) return false;
      if (reason) { cut = true; break; }
      // With a fighter gone, everyone below moved up a rank, one of them maybe past the end of a page.
      if (value?.itemCount < fighters) return false;
      for (const row of listOf(value)) {
        if (ranks.get(row.user) === row.rank) continue;
        // A rank is its row's place in the ranking, or that of the row above when the two are level.
        if (ranks.has(row.user) || (row.rank !== rows.length + 1 && row.rank !== rows.at(-1).rank)) return false;
        ranks.set(row.user, row.rank);
        rows.push(row);
      }
      fighters = value?.itemCount ?? fighters;
      more = !!value?.nextCursor;
    }
    if (!cut && rows.length < Math.min(most, fighters)) return false;
    b[key] = { rows: rows.slice(0, most), fighters, more: more || rows.length > most };
    return true;
  }

  // Pages read from the player's damage down when looking for their row:
  // two where the damage is known, more for a round that holds an unknown
  // part of their damage in the battle.
  const OWN_PAGES = 2, OWN_PAGES_ROUND = 6;

  // The player's damage in each battle, from the game's loot summary for
  // them, and their row in the rankings that weren't read down to them.
  // A ranking long past the rows read is first sampled at the top of each
  // page, to read only the pages their damage falls in.
  async function loadOwn(battles) {
    const id = me();
    const sums = await trpcMany('battleLootSummary.getByBattleAndUser', battles.map(b => ({ battleId: b.battle._id, userId: id })), { fresh: true });
    const jobs = [];
    battles.forEach((b, i) => {
      // The game answers "not found" for a battle the player dealt nothing
      // in. Any other failure leaves their damage unknown.
      const sum = sums[i].value;
      b.unread = sums[i].status === 'rejected' && sums[i].reason?.status !== 404;
      b.dealt = sum?.totalDmg > 0 ? sum.totalDmg : 0;
      if (!b.dealt) return;
      // How much of it is this round's. The summary is first written at
      // the player's first hit in the battle and last at their latest hit
      // or payout, so against the round's start it says: all of it (as
      // when no round is finished), none, or an unknown part.
      const began = Date.parse(b.battle.currentRound.createdAt), firstAt = Date.parse(sum.createdAt), lastAt = Date.parse(sum.updatedAt);
      const inRound = b.inRound = b.damage.battle === b.damage.round || firstAt >= began ? 'all' : lastAt < began ? 'none' : 'some';
      for (const [key, idKey, of] of [['round', 'roundId', b.battle.currentRound._id], ['whole', 'battleId', b.battle._id]]) {
        const ranking = b[key];
        if (!ranking || !ranking.more || ranking.rows.some(row => row.user === id)) continue;
        if (key === 'round' && inRound === 'none') continue;
        const exact = key === 'whole' || inRound === 'all';
        // Until their row is found, the damage alone stands for them.
        if (exact) ranking.own = { damage: b.dealt, rank: null, item: null };
        jobs.push({ ranking, idKey, of, damage: b.dealt, pages: exact ? OWN_PAGES : OWN_PAGES_ROUND, from: ranking.rows.length, fighters: ranking.fighters || 0, tops: new Map() });
      }
    });
    const samples = jobs.flatMap(j => {
      const out = [];
      if (j.fighters - j.from > j.pages * PAGE) for (let at = j.from + PAGE; at < j.fighters; at += PAGE) out.push({ j, at });
      return out;
    });
    if (samples.length) {
      const got = await trpcManyValues(RANKING, samples.map(({ j, at }) => ({ ...rankInput(j.idKey, j.of, BL.cursorAfter(at)), limit: 1 })), { fresh: true });
      samples.forEach(({ j, at }, i) => { const top = listOf(got[i])[0]?.value; if (top != null) j.tops.set(at, top); });
    }
    // From the first page that reaches down to their damage.
    const reads = jobs.flatMap(j => {
      let at = j.from;
      while (at + PAGE < j.fighters && j.tops.get(at + PAGE) > j.damage) at += PAGE;
      return Array.from({ length: j.pages }, (_, k) => at + k * PAGE).filter(from => from < j.fighters || !j.fighters).map(from => ({ j, from }));
    });
    if (reads.length) {
      const got = await trpcManyValues(RANKING, reads.map(({ j, from }) => rankInput(j.idKey, j.of, BL.cursorAfter(from))), { fresh: true });
      reads.forEach(({ j }, i) => {
        const row = listOf(got[i]).find(r => r.user === id);
        if (row) j.ranking.own = { damage: row.value, rank: row.rank, item: row.lootItem || null };
      });
    }
    // The rankings follow the damage by a minute or so. What the player
    // dealt since they were drawn up (`fresh`) counts at once: where it
    // adds to a row's damage, their standing is worked out from the
    // damage instead of read off the row. A hit that new is this round's.
    for (const b of battles) {
      if (!b.dealt) continue;
      const seen = (ranking) => {
        const row = ranking?.rows.find(r => r.user === id);
        return row ? { damage: row.value } : ranking?.own?.rank != null ? ranking.own : null;
      };
      const whole = seen(b.whole), round = seen(b.round);
      // Part of their damage may be this round's, and the round's ranking didn't give their row.
      b.roundUnsure = b.inRound === 'some' && !!b.round?.more && !round;
      b.fresh = whole ? Math.max(0, b.dealt - whole.damage) : 0;
      const now = { whole: b.dealt, round: b.inRound === 'all' ? b.dealt : round && b.fresh ? round.damage + b.fresh : 0 };
      for (const [key, had] of [['whole', whole], ['round', round]]) {
        if (b[key] && now[key] > (had?.damage || 0)) b[key].own = { damage: now[key], rank: null, item: null };
      }
    }
  }

  // One page of recent sales for each gear item seen in a pool and not
  // priced lately. An item whose sales can't be read keeps its old price,
  // or counts as dismantled.
  async function loadPrices(battles, defs) {
    const now = Date.now(), seen = new Set();
    for (const b of battles) for (const ranking of [b.round, b.whole]) {
      for (const row of ranking?.rows || []) if (row.lootItem?.code) seen.add(row.lootItem.code);
    }
    const codes = [...seen].filter(code => defs[code] && !(now - prices.at[code] < PRICE_TTL_MS));
    if (!codes.length) return;
    const got = await trpcManyValues('transaction.getPaginatedTransactions',
      codes.map(code => ({ transactionType: 'itemMarket', itemCode: code, limit: PAGE })), { fresh: true });
    codes.forEach((code, i) => {
      if (!got[i]) return;
      prices.grids[code] = SC.priceGrid(defs[code], SC.salesOf(defs[code], listOf(got[i])), { now });
      prices.at[code] = now;
    });
  }

  // `quiet`: a re-read the page starts itself, without the steps panel.
  async function load(name, { quiet = false } = {}) {
    const token = ++loadToken;
    asked = name;
    loading = true;
    gone = 0;
    setStatus('');
    if (quiet) steps.hide(); else steps.reset();
    // Another name: the last player's battles go before the new ones are read.
    if (player && name.toLowerCase() !== player.name.toLowerCase()) { data = null; $out.innerHTML = ''; }
    // Whether the name passed: until then nothing of an earlier player's stays.
    let passed = false;
    try {
      steps.setStep(1, 'active', { sub: `Searching for "${name}"` });
      const who = await loadPlayer(name);
      if (token !== loadToken) return;
      player = who;
      passed = true;
      steps.setStep(1, 'done', { count: `→ ${player.user.username}` });
      // The name as the game spells it goes in the URL, which is what adds
      // it to the recent players.
      const params = hashParams();
      params.set('u', player.user.username);
      writeHash('battle-loot', params);

      steps.setStep(2, 'active', { sub: 'Every battle under way and its current round' });
      // The battles' places: the largest reads here, and only the page that is
      // drawn at the end needs them, so the rankings don't wait for them.
      const places = Promise.all([
        trpc('country.getAllCountries', {}, { retry: true }).catch(() => null),
        trpc('region.getRegionsObject', {}, { retry: true }).catch(() => null),
      ]);
      const [config, all, book] = await Promise.all([
        trpc('gameConfig.getGameConfig', {}, { retry: true }),
        loadBattles(),
        trpc('tradingOrder.getTopOrders', { itemCode: 'scraps' }, { retry: true, fresh: true }).catch(() => null),
      ]);
      if (token !== loadToken) return;
      const rules = BL.rulesOf(config);
      const defs = {};
      for (const g of SC.gearOf(config)) for (const it of g.items) defs[it.code] = { ...it, rarity: g.rarity, scraps: g.scraps };
      const battles = all.filter(b => b?.currentRound?._id && b.type !== 'tournament')
        .map(battle => ({ battle, damage: BL.damageOf(battle), round: null, whole: null }));
      steps.setStep(2, 'done', { count: plural(battles.length, 'battle') });

      steps.setStep(3, 'active', { sub: 'Who holds each item, and with how much damage' });
      await loadRankings(battles, rules);
      if (token !== loadToken) return;
      if (battles.length && battles.every(b => !b.round && !b.whole)) throw new Error("Couldn't read the battles' damage rankings. Try again in a minute.");
      // Without it the page still shows every pool, less the player's place in some.
      await loadOwn(battles).catch(() => {});
      if (token !== loadToken) return;
      steps.setStep(3, 'done');

      steps.setStep(4, 'active', { sub: 'Recent sales of the gear in the pools' });
      const [[countries, regions]] = await Promise.all([places, loadPrices(battles, defs)]);
      if (token !== loadToken) return;
      steps.setStep(4, 'done');

      const scrapPrice = SC.bookPrices(book).sell;
      // The least a pool item brings: the cheapest gear a pool drops, dismantled.
      const dropped = Object.values(defs).filter(d => d.rarity !== 'common');
      valued.clear();
      data = {
        at: Date.now(), rules, battles, defs, scrapPrice,
        floorWorth: scrapPrice > 0 && dropped.length ? Math.min(...dropped.map(d => d.scraps)) * scrapPrice : 0,
        countries: Object.fromEntries(listOf(countries).map(c => [c._id, c])),
        regions: regions || {},
      };
      loading = false;
      if (quiet) steps.hide(); else steps.fadeOut(400);
      // A re-read keeps the bar as it is and redraws the battles.
      const $refresh = document.getElementById('bl-refresh');
      if ($refresh && document.getElementById('bl-results')) { $refresh.disabled = false; renderResults(); }
      else renderShell();
    } catch (e) {
      if (token !== loadToken) return;
      loading = false;
      steps.hide();
      setStatus(e.message, true);
      // A name that didn't pass shows nothing. Otherwise a failed first
      // load leaves a way to try again, and a failed refresh keeps the
      // battles already shown.
      if (!passed) { data = null; player = null; $out.innerHTML = ''; }
      else if (!data) $out.innerHTML = '<button type="button" id="bl-refresh" class="bl-btn">Try again</button>';
      else { document.getElementById('bl-refresh').disabled = false; paintAge(); }
    }
  }

  // --- Reading a battle ---

  const me = () => player?.user?._id || null;
  // What an item brings (BattleLootCore.valueOf), worked out once per item.
  function worth(item) {
    let w = valued.get(item._id);
    if (!w) {
      w = BL.valueOf(item, { def: data.defs[item.code], grid: prices.grids[item.code], scrapPrice: data.scrapPrice });
      if (item._id) valued.set(item._id, w);
    }
    return w;
  }
  // A ranking with pages left unread holds more fighters than its rows.
  function poolOf(ranking, damage, perItem) {
    if (!ranking) return null;
    const fighters = ranking.more ? Math.max(ranking.fighters || 0, ranking.rows.length + 1) : ranking.rows.length;
    return BL.poolOf({ rows: ranking.rows, damage, perItem, fighters, me: me(), own: ranking.own });
  }

  // " in the next 30 minutes"; empty for any time.
  const within = () => view.horizon == null ? '' : ` in the next ${HORIZONS.find(([minutes]) => minutes === view.horizon)[2]}`;

  const UNREAD = 'the damage you dealt in this battle couldn\'t be read. Refresh to try again';

  // A battle with its two pools: when each pays and what its cheapest item
  // takes. `soon` marks the pools, and with them the battle, that pay
  // within the time chosen.
  function rowOf(b, now) {
    const limit = view.horizon == null ? null : view.horizon * 60000;
    const due = BL.payouts(b.battle, data.rules, now);
    const pools = [
      { key: 'round', due: due.round, pool: poolOf(b.round, b.damage.round, data.rules.roundItemDamage) },
      { key: 'battle', due: due.battle, pool: poolOf(b.whole, b.damage.battle, data.rules.battleItemDamage) },
    ].map(p => ({
      ...p, soon: limit == null || p.due.expected - now <= limit,
      ...(p.pool ? { entry: BL.entry(p.pool), me: BL.standing(p.pool) } : {}),
    }));
    // Where the round holds an unknown part of the player's damage and
    // their row wasn't found, its figures are at most what it takes
    // (`unsure`: why). So are a pool's when their damage couldn't be read
    // and the rows read don't hold them.
    if (b.roundUnsure && pools[0].pool && !pools[0].me) pools[0].unsure = `some of the ${count(b.dealt)} damage you dealt in this battle may be this round's, but your place in the round's ranking wasn't found`;
    if (b.unread) for (const p of pools) if (p.pool && !p.me && !p.pool.loadedAll) p.unsure = UNREAD;
    const live = pools.filter(p => p.pool), counted = live.filter(p => p.soon);
    const needs = (counted.length ? counted : live).filter(p => p.entry.known).map(p => p.entry.extra);
    const pays = Math.min(...pools.map(p => p.due.expected));
    return {
      b, id: b.battle._id, due, pools, live,
      soon: pools.some(p => p.soon),
      // When its first pool pays, and when that comes within the time chosen.
      pays, checkAt: limit == null ? null : pays - limit,
      cheapest: needs.length ? Math.min(...needs) : Infinity,
    };
  }

  // --- Parts ---

  // 4,880, 47.2k, 11.4M
  const short = (x) => x < 10000 ? count(x) : x < 999500 ? `${Figures.num(x / 1000, x < 99950 ? 1 : 0)}k`
    : x < 999.95e6 ? `${Figures.num(x / 1e6, x < 9.995e6 ? 2 : 1)}M` : `${Figures.num(x / 1e9, 1)}B`;
  const dur = (ms) => ms <= 0 ? 'now' : formatDuration(ms);
  // More about a part of the page, shown in a bubble by a tap, the mouse
  // or the keyboard. `stop`: the Tab key lands on it (never inside a
  // row's heading, where a tap opens the row).
  const tip = (text, stop = false) => ` data-bl-tip="${escapeHtml(text)}"${stop ? ' tabindex="0"' : ''}`;
  const poolName = (p) => p.key === 'round' ? 'Round pool' : 'Battle pool';
  const countryOf = (side) => data.countries[side?.country];
  const flagOf = (side) => { const c = countryOf(side); return c ? flag(c.code) : '🏳'; };
  const nameOf = (side) => countryOf(side)?.name || 'Unknown';
  const battleName = (battle) => `${flagOf(battle.attacker)}&nbsp;${escapeHtml(nameOf(battle.attacker))} <span class="bl-vs">vs</span> ${flagOf(battle.defender)}&nbsp;${escapeHtml(nameOf(battle.defender))}`;
  const versus = (battle) => `${nameOf(battle.attacker)} vs ${nameOf(battle.defender)}`;
  // The marks on the buttons: a link to copy, and a way out to the game.
  const icon = (d) => `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;
  const ICON = {
    link: icon('M6.6 9.4a3 3 0 0 0 4.2 0l2.1-2.1a3 3 0 0 0-4.2-4.2l-.9.9M9.4 6.6a3 3 0 0 0-4.2 0L3.1 8.7a3 3 0 0 0 4.2 4.2l.9-.9'),
    out: icon('M9.5 3H13v3.5M13 3 7.5 8.5M11.5 9.5V13H3V4.5h3.5'),
    done: icon('M3 8.5l3.2 3.2L13 4.8'),
    again: icon('M12.1 5.1A5 5 0 1 0 13 8M12.6 2.2v3.1H9.5'),
  };
  // A battle's kind, round and region, a link to it and the way to it in the game.
  function battleFacts(battle) {
    const region = data.regions[battle.defender?.region]?.name;
    const won = (side) => count(battle[side]?.wonRoundsCount || 0);
    return `<div class="bl-facts"><span class="bl-tag">${escapeHtml(cap(battle.type || 'battle'))} · round ${count(battle.currentRound.number || 1)} · rounds won ${won('attacker')}–${won('defender')}${region ? ` · ${escapeHtml(region)}` : ''}</span>
      <span class="bl-links"><button type="button" class="bl-btn bl-small" data-bl-copy="${escapeHtml(battle._id)}">${ICON.link}<span>Copy link</span></button>
        <a class="bl-btn bl-small bl-primary" href="${GAME_BASE}/battle/${encodeURIComponent(battle._id)}" target="_blank" rel="noopener">Open in game${ICON.out}</a></span></div>`;
  }

  // How long until a time, kept current while the page is open: filled
  // when it is close, faded past the time chosen. `plus`: at the earliest.
  function timeChip(at, now, { soon, plus = false, label, stop = false }) {
    const left = at - now;
    return `<span class="bl-time${left <= CLOSING_MS ? ' hot' : soon ? '' : ' far'}" data-bl-until="${at}" data-bl-plus="${plus ? '+' : ''}"${tip(`${label} ${Figures.time(at)}`, stop)}>${dur(left)}${plus ? '+' : ''}</span>`;
  }
  // When a pool pays: a battle's pool that needs another round is hours away at least.
  const poolChip = (p, now, stop = false) => timeChip(p.due.expected, now, { soon: p.soon, stop, plus: p.key === 'battle' && !p.due.decisive,
    label: p.key === 'round' ? 'Paid when the round ends, expected at' : p.due.decisive ? 'Paid with this round, which decides the battle, expected at'
      : 'Paid when the battle ends, not before another round: no sooner than' });

  // "Rare helmet", and its rolls: "Armor 12".
  const itemName = (def) => `${cap(def.rarity)} ${def.slot === 'weapon' ? def.code : def.slot}`;
  const itemStats = (item) => data.defs[item.code].stats.map(s => `${SKILL_LABEL[s.key] || cap(s.key)} ${item.skills?.[s.key] ?? '?'}`);
  function itemTitle(item) {
    const w = worth(item);
    return `${itemName(data.defs[item.code])}: ${itemStats(item).join(', ')}. ${w.value == null ? 'No price' : `${money(w.value)}${w.how === 'dismantle' ? ' dismantled' : ' sold'}`}`;
  }
  // An item as the game shows it, its picture on a ground of its rarity's colour; a dashed
  // box for one with no name yet (just dropped, or past the ranks read).
  function chip(item) {
    const def = data.defs[item?.code];
    if (!def) return `<span class="bl-chip bl-chip-unknown"${tip(`An item with no name yet: worth at least ${money(data.floorWorth)}`)}>?</span>`;
    const what = def.slot === 'weapon' ? def.code : def.slot;
    return `<span class="bl-chip"${RARITY_TIERS.includes(def.rarity) ? ` style="--rar:var(--rar-${def.rarity})"` : ''}${tip(itemTitle(item))}><img src="images/${encodeURIComponent(what)}.webp" alt="${escapeHtml(`${cap(def.rarity)} ${what}`)}"></span>`;
  }
  // An item with what it brings; "≥" for one with no name yet.
  const loot = (item) => data.defs[item?.code]
    ? `<span class="bl-loot">${chip(item)}<span class="bl-val">${money(worth(item).value)}</span></span>`
    : `<span class="bl-loot">${chip(null)}<span class="bl-val est">≥ ${money(data.floorWorth)}</span></span>`;

  // Each side's points towards the round, the rounds it has won, and
  // which side is ahead on damage and so takes the points.
  function tracks(r) {
    const battle = r.b.battle, round = battle.currentRound, need = data.rules.pointsToWin, rounds = battle.roundsToWin || data.rules.roundsToWin;
    return `<div class="bl-tracks">${['attacker', 'defender'].map(side => {
      const points = round[side]?.points || 0, won = battle[side]?.wonRoundsCount || 0, lead = r.due.leader === side;
      return `<div class="bl-track-row${lead ? ' lead' : ''}">
        <span class="bl-flag"${tip(nameOf(battle[side]))}>${flagOf(battle[side])}</span>
        <span class="bl-pips" role="img" aria-label="Rounds won: ${won} of ${rounds}"${tip(`Rounds won: ${won} of ${rounds}`)}>${Array.from({ length: rounds }, (_, i) => `<span class="bl-pip${i < won ? ' won' : ''}"></span>`).join('')}</span>
        <span class="bl-track"><span class="bl-fill" style="width:${Math.min(100, points / need * 100)}%;background:var(--${side === 'attacker' ? 'atk' : 'def'})"></span></span>
        <span class="bl-pts">${count(points)}<span class="bl-of"> / ${count(need)}</span></span>
        <span class="bl-lead"${lead ? tip('Ahead on damage this round, so it takes the points every two minutes', true) : ''}>${lead ? `▶ +${short(r.due.gap)}<span class="bl-wide"> damage</span>` : ''}</span>
      </div>`;
    }).join('')}</div>`;
  }

  // Why a pool's cheapest item is given as "at most".
  const unsureTitle = (p, extra) => `At most ${count(extra)} damage: ${p.unsure}`;
  const atMostTitle = (p, extra) => `At most ${count(extra)} damage: the ranking was read to rank ${count(p.pool.ranked.length)}, and the last item is held further down`;

  // The player's own line in a pool they dealt damage in: their damage and
  // rank, then either the item they hold and how far ahead of the first
  // fighter without one they are, or how far along to the cheapest item.
  function yours(p) {
    const me = p.me, e = p.entry;
    if (!me) return '';
    const who = `<span class="bl-you-tag">You</span><b>${count(me.damage)}</b>${me.rank ? `<span class="bl-sub">rank ${count(me.rank)}</span>` : ''}`;
    if (me.holds) {
      return `<div class="bl-you">${who}<b class="bl-held">✓ holding an item</b>${me.clear == null ? ''
        : me.clear === Infinity ? `<span class="bl-sub bl-hint"${tip('The pool has an item for every fighter', true)}>every fighter gets one</span>`
        : `<span class="bl-sub bl-hint"${tip(`The first fighter without an item is ${count(me.clear)} damage behind you. Others can still pass you before the pool pays.`, true)}>ahead by ${short(me.clear)}</span>`}</div>`;
    }
    if (!e.known) return `<div class="bl-you">${who}</div>`;
    const need = me.damage + e.extra, along = `${count(me.damage)} of the ${count(need)} damage the cheapest item takes${e.atMost ? ' at most' : ''}`;
    return `<div class="bl-you">${who}<span class="bl-progress" role="img" aria-label="${along}"${tip(along)}><span style="width:${(me.damage / need * 100).toFixed(1)}%"></span></span><b${
      e.atMost ? ` class="bl-hint"${tip(atMostTitle(p, e.extra), true)}` : ''}>${e.atMost ? '≤ ' : ''}+${count(e.extra)}</b><span class="bl-sub">to an item</span></div>`;
  }

  // How many items a shelf shows: what one row of the pool's width holds
  // (two rows on a narrow screen, where the pools stack), SHELF_ITEMS at most.
  function shelfRoom() {
    const stacked = matchMedia('(max-width: 720px)').matches;
    const width = (document.getElementById('bl-results')?.clientWidth || 1000) - 30;
    const perRow = Math.floor(((stacked ? width : (width - 28) / 2) + SHELF_GAP) / (SHELF_TAG + SHELF_GAP));
    return Math.max(2, Math.min(SHELF_ITEMS, stacked ? 2 * perRow : perRow));
  }
  // A pool as a shelf: its items cheapest first, each with its name and
  // rolls over the damage it takes and what it brings.
  function shelf(p, r, now) {
    if (!p.pool) return `<div class="bl-pool"><div class="bl-pool-head"><b>${poolName(p)}</b><span class="bl-hint"${tip('Refresh to try again', true)}>not read</span></div></div>`;
    const tags = BL.shelf(p.pool, { max: shelfRoom(), worth: (item) => data.defs[item?.code] ? worth(item).value || 0 : data.floorWorth });
    // With damage already dealt here, every price is what is still to deal.
    const more = p.me ? '+' : '';
    return `<div class="bl-pool${r.soon && !p.soon ? ' bl-late' : ''}">
      <div class="bl-pool-head"><b>${poolName(p)}</b>${poolChip(p, now, true)}<span class="bl-hint"${tip(`The next item drops in ${count(BL.toNextItem(p.pool))} damage`, true)}>${plural(p.pool.count, 'item')}</span></div>
      ${yours(p)}
      <div class="bl-shelf">${tags.map(t => {
        const def = data.defs[t.item?.code];
        const price = t.yours ? '✓ yours' : t.free ? 'any hit' : t.unknown ? 'not read' : (t.atMost || p.unsure ? '≤ ' : '') + more + (t.extra < 100000 ? count(t.extra) : short(t.extra));
        // What a price leaves unsaid: why it is free or at most, or the
        // damage behind a rounded figure.
        const why = t.yours ? '' : t.free ? ` class="bl-hint"${tip('The pool has more items than fighters', true)}`
          : t.unknown ? ` class="bl-hint"${tip('Refresh to try again', true)}`
          : t.atMost ? ` class="bl-hint"${tip(atMostTitle(p, t.extra), true)}` : p.unsure ? ` class="bl-hint"${tip(unsureTitle(p, t.extra), true)}`
          : t.extra >= 100000 ? tip(`${count(t.extra)} damage`, true) : '';
        return `<span class="bl-step${t.yours ? ' yours' : ''}">${chip(t.item)}${
          t.unknown ? '' : `<span class="bl-item">${def ? escapeHtml(itemName(def)) : 'Not named yet'}</span>`}${
          def ? `<span class="bl-stats">${itemStats(t.item).map(x => `<span>${escapeHtml(x)}</span>`).join('')}</span>` : ''}<b${why}>${price}</b><span class="bl-val">${
          def ? money(t.value) : `≥ ${money(data.floorWorth)}`}</span></span>`;
      }).join('')}</div></div>`;
  }

  // --- The board ---

  // The damage the player dealt in a battle; nothing when they dealt none.
  function dealt(r) {
    const mine = r.live.filter(p => p.me), total = Math.max(r.b.dealt || 0, ...mine.map(p => p.me.damage));
    if (!total) return r.pools.some(p => p.unsure === UNREAD) ? `<span class="bl-mine"${tip(`Any damage you dealt here isn't counted: ${UNREAD}`)}><span class="bl-you-tag">You</span><span class="bl-sub">damage not read</span></span>` : '';
    const said = mine.map(p => `${p.key === 'round' ? 'This round' : 'The whole battle'}: ${count(p.me.damage)} damage${p.me.rank ? `, rank ${count(p.me.rank)}` : ''}`).join('. ')
      || `${count(total)} damage in this battle; your place in its rankings wasn't read`;
    // Damage newer than the rankings: the ranks shown are worked out from it.
    const fresh = r.b.fresh ? `. ${count(r.b.fresh)} of it is newer than the game's rankings, which follow within a minute` : '';
    return `<span class="bl-mine"${tip(said + fresh)}><span class="bl-you-tag">You</span><b>${short(total)}</b><span class="bl-sub">damage dealt</span></span>`;
  }
  // A pool in a battle's row: what the player holds, or the damage its
  // cheapest item takes ("more" where they already dealt some). The
  // figure keeps one width, so the items line up down the board.
  function cell(p) {
    const kind = `<span class="bl-kind">${p.key === 'round' ? 'Round' : 'Battle'}</span>`;
    const fig = (html) => `<span class="bl-fig">${html}</span>`;
    if (!p.pool) return `<span class="bl-cell">${kind}${fig(`<span class="bl-sub"${tip('Refresh to try again')}>not read</span>`)}</span>`;
    const e = p.entry, me = p.me;
    const what = me?.holds ? `${fig(`<b class="bl-held"${tip(`You dealt ${count(me.damage)} damage here`)}>✓ yours${me.rank ? ` #${count(me.rank)}` : ''}</b>`)}${loot(me.item)}`
      : !e.known ? fig(`<span class="bl-sub"${tip('Refresh to try again')}>not read</span>`)
      : !me && e.extra <= 1 && !e.grows ? `${fig('<b>any hit</b>')}${loot(e.item)}`
      : `${fig(`<b${e.atMost ? tip(atMostTitle(p, e.extra)) : p.unsure ? tip(unsureTitle(p, e.extra)) : me ? tip(`You dealt ${count(me.damage)} damage here${me.rank ? `: rank ${count(me.rank)}` : ''}`) : ''}>${e.atMost || p.unsure ? '≤ ' : ''}${count(e.extra)}</b>${
        me ? '<span class="bl-unit more">more</span>' : '<span class="bl-unit">damage</span>'}`)}${loot(e.item)}`;
    // A pool that pays later than the time chosen is faded, unless the player holds an item in it.
    return `<span class="bl-cell${p.soon || me?.holds ? '' : ' bl-late'}">${kind}${what}</span>`;
  }
  const rowBody = (r, now) => `${battleFacts(r.b.battle)}${tracks(r)}<div class="bl-pools">${r.pools.map(p => shelf(p, r, now)).join('')}</div>`;
  // One row per battle: the ones that pay within the time chosen (or a
  // line in their place when none does), then the rest, each group in
  // the order its heading chose.
  function board(soon, later, now) {
    const row = (r) => `<details class="bl-row${r.soon ? '' : ' later'}" data-bl-row="${escapeHtml(r.id)}" ${view.open.has(r.id) ? 'open' : ''}>
      <summary>
        <span class="bl-when">${timeChip(r.pays, now, { soon: r.soon, label: 'Its first pool is expected to pay at' })}${
          r.soon || r.checkAt == null ? '' : `<span class="bl-back"${tip('When it comes within the time chosen')}>check at ${Figures.time(r.checkAt)}</span>`}</span>
        <span class="bl-row-name"><span class="bl-name">${battleName(r.b.battle)}</span>${dealt(r)}</span>
        ${r.pools.map(cell).join('')}
      </summary>
      <div class="bl-row-body">${view.open.has(r.id) ? rowBody(r, now) : ''}</div>
    </details>`;
    // A heading orders the list by its column, least first; a narrow screen shows its short name.
    const head = (key, name, short = name) => `<button type="button" class="bl-sort" data-bl-sort="${key}" aria-pressed="${view.sort === key}">${
      short === name ? name : `<span class="bl-wide">${name}</span><span class="bl-narrow">${short}</span>`}</button>`;
    return `<div class="bl-board section-help-card"><span data-bl-help></span><div class="bl-board-head" role="group" aria-label="Order of the battles">${head('time', 'Pays in')}<span>Battle</span>${
      head('round', 'Cheapest item, round pool', 'Round pool')}${head('battle', 'Cheapest item, battle pool', 'Battle pool')}<span></span></div>${
      soon.map(row).join('')}${soon.length || !later.length ? '' : `<div class="bl-none">Nothing pays${within()}. The first pool pays at ${Figures.time(Math.min(...later.map(r => r.pays)))}.</div>`}${later.length ? `<div class="bl-divide">Later: the ranks will move before these pay</div>${later.map(row).join('')}` : ''}</div>`;
  }

  // --- The map ---

  // The pools as the map's points: how long until each pays, the damage
  // its cheapest item takes (none for one the player holds an item in) and
  // that item. `known`: the damage is exact, not an upper bound.
  const mapPoints = (rows, now) => rows.flatMap(r => r.live.map(p => {
    const e = p.entry, held = !!p.me?.holds;
    return { r, p, held, known: held || (e.known && !e.atMost && !p.unsure), t: Math.max(0, p.due.expected - now),
      need: held ? 0 : e.known ? e.extra : 0, item: held ? p.me.item : e.known ? e.item : null };
  }));

  // The map's scales. Time runs across on a square root, so the first
  // hour takes the most room; damage runs up on a logarithm between `lo`
  // and `hi`, with the pools any hit takes on a line of their own (`free`).
  const MAP_MARKS = [[0, 'now'], [15, '15m'], [30, '30m'], [60, '1h'], [120, '2h'], [240, '4h'], [360, '6h']];
  const timeScale = (x0, x1) => (t) => x0 + Math.sqrt(Math.min(t, MAP_SPAN_MS) / MAP_SPAN_MS) * (x1 - x0);
  const damageScale = ({ lo, hi, top, bottom, free }) => (d) => d <= 1 ? free
    : bottom - (Math.log(Math.min(Math.max(d, lo), hi)) - Math.log(lo)) / (Math.log(hi) - Math.log(lo)) * (bottom - top);

  // The map in small, drawn on its fold while that is shut: every pool as
  // a dot on the same two scales, the time chosen shaded. A picture only;
  // the fold is what opens.
  function thumb(pts, width) {
    const W = Math.max(160, width), H = 62, far = pts.filter(q => q.t >= MAP_SPAN_MS).sort((a, b) => a.t - b.t);
    const strip = far.length ? 46 : 0, x0 = 2, xEnd = W - 2, x1 = xEnd - (strip ? strip + 8 : 0), y0 = 5, yBase = 48, band = 9, top = yBase - band - 3;
    const paid = pts.filter(q => q.need > 1).map(q => q.need);
    const lo = paid.length ? Math.min(...paid) : 100, hi = Math.max(paid.length ? Math.max(...paid) : 0, lo * 10);
    const X = timeScale(x0, x1), Y = damageScale({ lo, hi, top: y0, bottom: top, free: yBase - band / 2 });
    const g = [];
    if (strip) g.push(`<rect class="bl-map-strip" x="${xEnd - strip}" y="${y0 - 2}" width="${strip}" height="${yBase - y0 + 2}" rx="3"/>`);
    if (view.horizon != null) {
      const wx = X(view.horizon * 60000);
      g.push(`<rect class="bl-map-win" x="${x0}" y="${y0 - 2}" width="${wx - x0}" height="${yBase - y0 + 2}"/><line class="bl-map-win-edge" x1="${wx}" x2="${wx}" y1="${y0 - 2}" y2="${yBase}"/>`);
    }
    g.push(`<line class="bl-map-grid" x1="${x0}" x2="${x1}" y1="${yBase}" y2="${yBase}"/>`);
    // The time chosen is always named; the other marks where they have room.
    const marks = MAP_MARKS
      .filter(([minutes]) => minutes === view.horizon || !(minutes === 15 || (minutes === 30 && W < 420) || (minutes === 360 && strip)));
    for (const [minutes, label] of marks) {
      if (minutes !== view.horizon && view.horizon != null && Math.abs(X(minutes * 60000) - X(view.horizon * 60000)) < 30) continue;
      g.push(`<text x="${X(minutes * 60000).toFixed(1)}" y="${H - 2}" text-anchor="${minutes ? minutes === 360 ? 'end' : 'middle' : 'start'}"${minutes === view.horizon ? ' class="strong"' : ''}>${label}</text>`);
    }
    if (strip) g.push(`<text x="${xEnd - strip / 2}" y="${H - 2}" text-anchor="middle">6h+</text>`);
    for (const q of pts) {
      const at = far.indexOf(q), x = at < 0 ? X(q.t) : xEnd - strip + 5 + (far.length > 1 ? at / (far.length - 1) : 0.5) * (strip - 10), y = Y(q.need);
      const def = data.defs[q.item?.code], attrs = `class="bl-thumb-pt${q.known ? '' : ' unknown'}${q.p.soon ? '' : ' out'}${q.p.me ? ' mine' : ''}"${def ? ` style="--r:${rarityColour(def.rarity)}"` : ''}`;
      g.push(q.p.key === 'round' ? `<circle ${attrs} cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3"/>`
        : `<rect ${attrs} x="${(x - 2.8).toFixed(1)}" y="${(y - 2.8).toFixed(1)}" width="5.6" height="5.6" rx="1"/>`);
    }
    return `<svg class="bl-thumb" width="${W}" height="${H}" aria-hidden="true">${g.join('')}</svg>`;
  }
  // The map's fold: its name and how many pools it holds, with the map in
  // small while it is shut and what its two scales are once it is open.
  function mapFold(rows, now) {
    const pts = mapPoints(rows, now), soon = pts.filter(q => q.p.soon).length;
    const within = view.horizon == null ? '' : ` · ${count(soon)} ${soon === 1 ? 'pays' : 'pay'} within ${HORIZONS.find(([minutes]) => minutes === view.horizon)[1]}`;
    return `<details class="bl-fold" id="bl-map" ${view.map ? 'open' : ''}>
      <summary><span class="bl-fold-name"><b>Map of every pool</b><span class="bl-sub">${plural(pts.length, 'pool')}${within}</span></span>${
        view.map ? '<span class="bl-caption"><span>↑ damage for the cheapest item</span><span>→ time until it pays</span></span>' : thumb(pts, mapWidth - (mapWidth < MAP_NARROW ? 30 : 262))}</summary>
      ${view.map ? `<div class="bl-fold-body">${chart(pts, now)}</div>` : ''}</details>`;
  }

  // Every pool as a point: the time until it pays across (the near hours
  // spread out), the damage its cheapest item takes up (each line ten
  // times the one below). The time chosen is shaded.
  // Pools that pay past the end of the time scale stand in a strip of
  // their own, and no two points share a spot.
  function chart(pts, now) {
    const narrow = mapWidth < MAP_NARROW;
    const W = Math.max(280, mapWidth - 30), H = narrow ? MAP_H_NARROW : MAP_H;
    const x0 = 46, xEnd = W - 12, y0 = 16, yBase = H - 24, y1 = yBase - MAP_BASE;
    const paid = pts.filter(q => q.need > 1).map(q => q.need);
    const lo = paid.length ? Math.max(1, Math.min(...paid) * 0.6) : 100, hi = Math.max(paid.length ? Math.max(...paid) * 1.5 : 0, lo * 10);
    const Y = damageScale({ lo, hi, top: y0, bottom: y1, free: yBase - MAP_BASE / 2 });
    // The strip is as wide as its most crowded level needs, within reason.
    const late = pts.filter(q => q.t >= MAP_SPAN_MS);
    const crowd = Math.max(0, ...late.map(q => late.filter(o => Math.abs(Y(o.need) - Y(q.need)) < DOT).length / (q.need <= 1 ? 3 : 1)));
    const [least, most] = narrow ? [48, 70] : [MAP_STRIP, 2 * MAP_STRIP];
    const strip = late.length ? Math.min(Math.max(least, Math.ceil(crowd + 1) * DOT), most) : 0;
    const x1 = xEnd - (strip ? strip + (narrow ? 10 : 16) : 0);
    // A level line crosses the time scale, then the strip.
    const spans = strip ? [[x0, x1], [xEnd - strip, xEnd]] : [[x0, x1]];
    const level = (y, cls) => spans.map(([a, b]) => `<line class="${cls}" x1="${a}" x2="${b}" y1="${y}" y2="${y}"/>`).join('');
    const X = timeScale(x0, x1);
    const axis = (d) => d >= 1e6 ? `${d / 1e6}M` : d >= 1000 ? `${d / 1000}k` : String(d);
    const g = [];
    if (strip) g.push(`<rect class="bl-map-strip" x="${xEnd - strip}" y="${y0}" width="${strip}" height="${yBase - y0}"/>`);
    if (view.horizon != null) {
      const wx = X(view.horizon * 60000);
      g.push(`<rect class="bl-map-win" x="${x0}" y="${y0}" width="${wx - x0}" height="${yBase - y0}"/><line class="bl-map-win-edge" x1="${wx}" x2="${wx}" y1="${y0}" y2="${yBase}"/>`);
    }
    for (let d = 10 ** Math.ceil(Math.log10(lo)); d <= hi; d *= 10) {
      g.push(`${level(Y(d), 'bl-map-grid')}<text x="${x0 - 6}" y="${Y(d) + 4}" text-anchor="end">${axis(d)}</text>`);
    }
    g.push(`${level(y1, 'bl-map-grid')}<text x="${x0 - 6}" y="${Y(1) + 4}" text-anchor="end">any hit</text>`);
    // A narrow map names the time chosen and the marks clear of it.
    const chosen = view.horizon == null ? null : X(view.horizon * 60000);
    const marks = !narrow ? MAP_MARKS : MAP_MARKS.filter(([minutes]) => minutes === view.horizon
      || (minutes !== 15 && minutes !== 30 && (chosen == null || Math.abs(X(minutes * 60000) - chosen) >= 26)));
    for (const [minutes, label] of marks) {
      const tx = X(minutes * 60000);
      g.push(`<line class="bl-map-grid" x1="${tx}" x2="${tx}" y1="${yBase}" y2="${yBase + 4}"/><text x="${tx}" y="${H - 6}" text-anchor="${
        minutes ? minutes === 360 ? 'end' : 'middle' : 'start'}"${minutes === view.horizon ? ' class="strong"' : ''}>${label}</text>`);
    }
    // The scale breaks before the strip.
    if (strip) g.push(`<path class="bl-map-axis" fill="none" d="M${x1 + 4} ${yBase + 5}l4 -10M${x1 + 9} ${yBase + 5}l4 -10"/><text x="${xEnd - strip / 2}" y="${H - 6}" text-anchor="middle">6h+</text>`);
    g.push(`${level(yBase, 'bl-map-axis')}<line class="bl-map-axis" x1="${x0}" x2="${x0}" y1="${y0}" y2="${yBase}"/>`);

    // A point that would land on another steps aside: sideways, and in
    // the band of pools any hit takes also up or down. In the strip,
    // where across means nothing, they spread over its width. With no
    // spot free, it takes the one furthest from the others.
    const taken = [];
    const spot = (q) => {
      const far = q.t >= MAP_SPAN_MS, x = far ? xEnd - strip / 2 : X(q.t), y = Y(q.need);
      const reach = far ? Math.floor((strip - DOT) / 2 / DOT) : 2, gap = far ? DOT - 1 : DOT / 2;
      const across = Array.from({ length: 2 * reach + 1 }, (_, i) => (i % 2 ? 1 : -1) * Math.ceil(i / 2) * DOT);
      let best = null, room = -1;
      // The strip's own level first; when that is full, the ones beside it.
      const levels = q.need <= 1 ? [[0, -DOT, DOT]] : far ? [[0], [-DOT, DOT], [-2 * DOT, 2 * DOT]] : [[0]];
      search: for (const dys of levels) for (const dx of across) for (const dy of dys) {
        const at = { x: x + dx, y: y + dy };
        if (!far && (at.x < x0 || at.x > x1)) continue;
        if (q.need > 1 && dy && (at.y < y0 || at.y > y1 - DOT / 2)) continue;
        const near = Math.min(Infinity, ...taken.map(o => Math.max(Math.abs(o.x - at.x), Math.abs(o.y - at.y))));
        if (near >= gap) { best = at; break search; }
        if (near > room) { room = near; best = at; }
      }
      taken.push(best);
      return best;
    };

    // The pools that pay soonest carry their flags, each label set where
    // it is clear of the others; the rest show theirs while they are read.
    const order = [...pts].sort((a, b) => (b.p.soon - a.p.soon) || a.t - b.t || a.need - b.need);
    const soonest = order.filter(q => q.p.soon).length;
    const named = new Set(order.slice(0, narrow ? Math.min(MAP_LABELS_NARROW, soonest) : Math.min(MAP_LABELS, Math.max(10, soonest))));
    const spots = [[6, -PIN_H - 4], [6, 4], [-PIN_W - 6, -PIN_H - 4], [-PIN_W - 6, 4], [6, -2 * PIN_H - 8], [6, PIN_H + 8],
      [-PIN_W - 6, -2 * PIN_H - 8], [-PIN_W - 6, PIN_H + 8], [6, -3 * PIN_H - 12], [-PIN_W - 6, -3 * PIN_H - 12]];
    const placed = [], dots = [], leads = [], pins = [], edge = narrow ? x0 + 2 : 0;
    mapPts = [];
    order.forEach((q, i) => {
      const { x: px, y: py } = spot(q), battle = q.r.b.battle, def = data.defs[q.item?.code], read = q.held || q.p.entry.known;
      const colour = def ? `--r:${rarityColour(def.rarity)}` : '', id = escapeHtml(q.r.id);
      const more = q.p.me ? 'more ' : '', free = q.need <= 1 && !q.p.me;
      const says = q.held ? 'you hold an item' : !read ? 'not read' : !q.known ? `at most ${count(q.need)} ${more}damage for the cheapest item`
        : free ? 'any hit takes an item' : `${count(q.need)} ${more}damage for the cheapest item`;
      const label = escapeHtml(`${versus(battle)}, ${q.p.key} pool: ${says}, pays in ${dur(q.t)}${q.p.key === 'battle' && !q.p.due.decisive ? ' or more' : ''}`);
      // The line under the map while this point is read.
      const what = q.held ? '<b class="bl-held">✓ yours</b>' : !read ? '<span class="bl-sub">not read</span>' : free ? '<b>any hit</b>'
        : `<span><b>${q.known ? '' : '≤ '}${count(q.need)}</b> <span class="bl-sub">${more}damage</span></span>`;
      mapPts.push({ key: `${q.r.id}:${q.p.key}`, html: `<span class="bl-name">${battleName(battle)}</span><span class="bl-sub">${poolName(q.p)}</span>${what}${read ? loot(q.item) : ''}${
        poolChip(q.p, now)}<a class="bl-btn" href="#" data-bl-jump="${id}">See its pools</a>` });
      const kind = `${q.p.key}${q.known ? '' : ' unknown'}`;
      dots.push(`<button type="button" class="bl-dot ${kind}${q.p.soon ? '' : ' out'}" style="left:${px.toFixed(1)}px;top:${py.toFixed(1)}px;${colour}" data-bl-pt="${i}" data-bl-jump="${id}" tabindex="-1" aria-label="${label}"></button>`);
      // A narrow map keeps its flags off the damage scale's figures.
      const inside = ([dx, dy]) => px + dx >= edge && px + dx + PIN_W <= W && py + dy >= 0 && py + dy + PIN_H <= H - 20;
      const clear = ([dx, dy]) => !placed.some(o => Math.abs(o.x - (px + dx)) < PIN_W + 2 && Math.abs(o.y - (py + dy)) < PIN_H + 2);
      const shown = named.has(q);
      const [dx, dy] = (shown && spots.find(at => inside(at) && clear(at))) || spots.find(inside) || spots[0];
      const bx = Math.max(edge, Math.min(W - PIN_W, px + dx)), by = Math.max(0, py + dy);
      if (shown) {
        placed.push({ x: bx, y: by });
        leads.push(`<line class="bl-map-lead" x1="${px.toFixed(1)}" y1="${py.toFixed(1)}" x2="${(bx + PIN_W / 2).toFixed(1)}" y2="${(by + PIN_H / 2).toFixed(1)}"/>`);
      }
      pins.push(`<span class="bl-pin ${kind}${q.held ? ' held' : q.p.me ? ' mine' : ''}${shown ? '' : ' off'}" style="left:${bx.toFixed(1)}px;top:${by.toFixed(1)}px;${colour}" data-bl-pt="${i}" data-bl-jump="${id}" aria-hidden="true">${flagOf(battle.attacker)}${flagOf(battle.defender)}</span>`);
    });
    return `<div class="bl-map" style="width:${W}px;height:${H}px"><svg width="${W}" height="${H}" role="img" aria-label="Every loot pool by the time until it pays and the damage its cheapest item takes">${g.join('')}${leads.join('')}</svg>
        <div role="group" aria-label="The pools, soonest to pay first: the left and right arrow keys step through them, Enter opens the battle">${dots.join('')}${pins.join('')}</div></div>
      <div class="bl-readout" id="bl-map-read"></div>
      <div class="bl-legend"><span><i class="bl-key"></i>Round pool</span><span><i class="bl-key battle"></i>Battle pool</span><span><i class="bl-key held"></i>You hold an item</span><span><i class="bl-key mine"></i>You dealt damage</span><span><i class="bl-key unknown"></i>At most this much</span></div>`;
  }

  // Marks the point of the map being read: its flag label shows, the Tab
  // key lands on it, and the line under the map says what it is.
  function paintMap() {
    const $read = document.getElementById('bl-map-read');
    if (!$read) return;
    const at = mapPts.findIndex(x => x.key === mapAt);
    for (const el of $out.querySelectorAll('[data-bl-pt]')) {
      const mine = Number(el.dataset.blPt) === at;
      el.classList.toggle('on', mine);
      if (el.matches('.bl-dot')) el.tabIndex = mine || (at < 0 && el.dataset.blPt === '0') ? 0 : -1;
    }
    const stepper = `<span class="bl-stepper"><button type="button" class="bl-btn" data-bl-step="-1" aria-label="The pool before"${at <= 0 ? ' disabled' : ''}>‹</button><button type="button" class="bl-btn" data-bl-step="1" aria-label="The next pool"${
      at >= mapPts.length - 1 ? ' disabled' : ''}>›</button></span>`;
    $read.innerHTML = stepper + (at < 0 ? '<span class="bl-sub">Pick a point to read it here.</span>' : mapPts[at].html);
  }
  function pick(pt) {
    const key = mapPts[pt.dataset.blPt]?.key;
    if (!key || key === mapAt) return;
    mapAt = key;
    paintMap();
    paintClock(Date.now());
  }

  // --- The page ---

  // The button that reads the battles again carries the age of the read
  // as a tag, which turns amber, then red, as it ages.
  const AGE_BANDS = [5 * 60000, 15 * 60000];
  function paintAge(now = Date.now()) {
    const el = document.getElementById('bl-refresh');
    if (el.disabled) return;
    const age = Math.max(0, now - data.at);
    el.dataset.age = ['fresh', 'old', 'stale'][AGE_BANDS.filter(b => age >= b).length];
    el.querySelector('[data-bl-do]').textContent = 'Refresh';
    el.querySelector('.bl-refresh-age').textContent = `${shortDuration(age)} old`;
    el.title = `Read at ${Figures.time(data.at)}. Click to read the battles again.`;
    el.setAttribute('aria-label', `Refresh: read at ${Figures.time(data.at)}`);
  }
  function renderShell() {
    $out.innerHTML = `
      <div class="bl-bar">
        <div class="bl-field">Pays within<span class="bl-seg" id="bl-horizon" role="group" aria-label="Pays within">${HORIZONS.map(([minutes, name]) =>
          `<button type="button" data-bl-horizon="${minutes ?? 'any'}">${name}</button>`).join('')}</span></div>
        <div class="bl-read"><button type="button" id="bl-refresh" class="bl-refresh"><span class="bl-refresh-do">${ICON.again}<span data-bl-do>Refresh</span></span><span class="bl-refresh-age"></span></button></div>
      </div>
      <div id="bl-results"></div>`;
    renderResults();
  }

  // The map's fold and the board.
  function renderResults() {
    const $results = document.getElementById('bl-results');
    const now = Date.now();
    // The keyboard's place, on a point of the map or a row, outlasts the redraw.
    const active = document.activeElement, onDot = $results.contains(active) && active.matches('.bl-dot');
    const onRow = $results.contains(active) && active.tagName === 'SUMMARY' ? active.parentElement.dataset.blRow : null;
    hideTip();
    mapWidth = $results.clientWidth || 1000;
    const rows = data.battles.map(b => rowOf(b, now));
    // A battle that is over leaves the rows that are open; of those a link
    // named, the first still on is scrolled to and the rest are counted.
    const on = new Set(rows.map(r => r.id));
    for (const id of [...view.open]) if (!on.has(id)) view.open.delete(id);
    const jump = linked?.find(id => on.has(id));
    if (linked) gone = linked.filter(id => !on.has(id)).length;
    linked = null;
    const byTime = (a, b) => a.pays - b.pays || a.cheapest - b.cheapest;
    // What a pool's cheapest item still takes; a pool the player holds an
    // item in, or one not read, has nothing to take and comes last.
    const takes = (r) => { const p = r.pools.find(x => x.key === view.sort); return p?.pool && p.entry.known && !p.me?.holds ? p.entry.extra : Infinity; };
    const order = view.sort === 'time' ? byTime : (a, b) => takes(a) - takes(b) || byTime(a, b);
    const soon = rows.filter(r => r.soon).sort(order), later = rows.filter(r => !r.soon).sort(order);
    const none = rows.length ? '' : '<div class="bl-sub bl-gone">No battle is open to everyone right now.</div>';
    watch = { ends: soon.flatMap(r => r.pools.filter(p => p.soon).map(p => p.due.expected)), checks: later.map(r => r.checkAt) };

    for (const b of document.querySelectorAll('#bl-horizon button')) b.setAttribute('aria-pressed', String(b.dataset.blHorizon === String(view.horizon ?? 'any')));
    paintAge();
    // The board's help keeps its place, open or shut, through a redraw.
    const help = $results.querySelector('.section-help');
    $results.innerHTML = `${gone ? `<div class="bl-sub bl-gone">${gone > 1 ? `${count(gone)} of the battles linked to are` : 'The battle linked to is'} over.</div>` : ''}${none}${rows.length ? `
      ${mapFold(rows, now)}
      ${board(soon, later, now)}` : ''}`;
    const slot = $results.querySelector('[data-bl-help]');
    if (slot && help) slot.replaceWith(help);
    else if (slot) slot.outerHTML = sectionHelp('How the Battle Loot Finder counts', helpText());
    paintMap();
    if (onDot) $results.querySelector('.bl-dot[tabindex="0"]')?.focus({ preventScroll: true });
    else if (onRow) [...$results.querySelectorAll('[data-bl-row]')].find(el => el.dataset.blRow === onRow)?.querySelector('summary').focus({ preventScroll: true });
    // Once the page has settled, the battle a link named.
    if (jump) setTimeout(() => [...$out.querySelectorAll('[data-bl-row]')].find(el => el.dataset.blRow === jump)?.scrollIntoView({ block: 'center' }), 450);
    syncUrl();
  }

  function helpText() {
    const r = data.rules;
    return `<p><strong>A round's pool</strong> gains one gear item for every ${count(r.roundItemDamage)} damage dealt in the round, both sides together.
      <strong>The battle's pool</strong> gains one for every ${count(r.battleItemDamage)} damage over the whole battle. The same damage counts in both.</p>
      <p><strong>Who gets what:</strong> the fighters are ranked by damage, both sides together, and the best items go to the top: with 12 items
      in a pool, the top 12 each get one. A round's items are paid when the round ends, the battle's when the battle ends.</p>
      <p><strong>The damage shown</strong> is what it takes to pass the fighter holding the last item, or to make the pool drop one more,
      whichever is less. Others keep fighting, so it moves: an item is yours when the pool pays, not before. ≤ means at most: it may take
      less. ✓ marks a pool you hold an item in.</p>
      <p><strong>When a round ends:</strong> at ${count(r.pointsToWin)} points. Every two minutes the side that has dealt more damage in the round
      (marked ▶) takes the points, so the time shown holds while that side stays ahead. A + after a time: another round may follow, which
      takes six hours or more.</p>
      <p><strong>Your damage</strong> is as the game has it right now; its rankings follow about a minute behind.</p>
      <p><strong>An item's worth</strong> is what items like it sold for lately, or what its scraps sell for, whichever is more. An item the
      game hasn't named yet (a dashed box) counts as the cheapest gear dismantled.</p>
      <p>Tournament battles aren't listed: only the two teams can fight in them.</p>`;
  }

  // --- Wiring ---

  $out.addEventListener('click', e => {
    const copy = e.target.closest('[data-bl-copy]');
    if (copy) { copyLink(copy); return; }
    const refresh = e.target.closest('#bl-refresh');
    // With battles on screen they stay put while the new ones are read.
    if (refresh) { refresh.disabled = true; if (data) refresh.querySelector('[data-bl-do]').textContent = 'Reading…'; load(asked, { quiet: !!data }); return; }
    const horizon = e.target.closest('[data-bl-horizon]');
    if (horizon) {
      view.horizon = horizon.dataset.blHorizon === 'any' ? null : Number(horizon.dataset.blHorizon);
      remember();
      renderResults();
      return;
    }
    const sort = e.target.closest('[data-bl-sort]');
    if (sort) {
      view.sort = sort.dataset.blSort;
      renderResults();
      $out.querySelector(`[data-bl-sort="${view.sort}"]`)?.focus({ preventScroll: true });
      return;
    }
    // The arrows under the map step through its points, soonest to pay first.
    const step = e.target.closest('[data-bl-step]');
    if (step) {
      const to = Math.max(0, Math.min(mapPts.length - 1, mapPts.findIndex(x => x.key === mapAt) + Number(step.dataset.blStep)));
      const dot = $out.querySelector(`.bl-dot[data-bl-pt="${to}"]`);
      if (dot) pick(dot);
      const again = $out.querySelector(`[data-bl-step="${step.dataset.blStep}"]`);
      (again?.disabled ? $out.querySelector('[data-bl-step]:not(:disabled)') : again)?.focus({ preventScroll: true });
      return;
    }
    // A tap on a point of the map reads it out; a second tap, like a
    // click or Enter, opens its battle.
    const pt = e.target.closest('[data-bl-pt]');
    if (pt && tap.touch && mapPts[pt.dataset.blPt]?.key !== tap.at) { pick(pt); return; }
    // A point of the map, or the line that reads it out: open that battle's row.
    const jump = e.target.closest('[data-bl-jump]');
    if (!jump) return;
    e.preventDefault();
    const row = [...$out.querySelectorAll('[data-bl-row]')].find(el => el.dataset.blRow === jump.dataset.blJump);
    if (!row) return;
    row.open = true;
    row.querySelector('summary').focus({ preventScroll: true });
    row.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'center' });
  });
  // A row's pools are drawn when it is opened, and the map when it is:
  // `toggle` doesn't bubble.
  $out.addEventListener('toggle', e => {
    hideTip();
    if (e.target.id === 'bl-map') {
      if (view.map === e.target.open) return;
      view.map = e.target.open;
      remember();
      renderResults();
      document.querySelector('#bl-map > summary')?.focus();
      return;
    }
    const id = e.target.dataset?.blRow;
    if (!id || !data) return;
    if (!e.target.open) { view.open.delete(id); syncUrl(); return; }
    view.open.add(id);
    syncUrl();
    const b = data.battles.find(x => x.battle._id === id), now = Date.now();
    if (b) e.target.querySelector('.bl-row-body').innerHTML = rowBody(rowOf(b, now), now);
    paintClock(now);
  }, true);
  // The map, large or small, and the shelves are drawn to the page's width.
  function fitMap() {
    const width = document.getElementById('bl-results')?.clientWidth;
    if (data && width && Math.abs(width - mapWidth) > 16) renderResults();
  }
  window.addEventListener('resize', fitMap);

  // The map's points: the mouse or the keyboard on one reads it out, and
  // the arrow keys step along them, soonest to pay first.
  const tap = { touch: false, at: null };
  $out.addEventListener('pointerdown', e => { tap.touch = e.pointerType !== 'mouse'; tap.at = mapAt; });
  $out.addEventListener('pointerover', e => {
    const pt = e.target.closest('[data-bl-pt]');
    if (pt && e.pointerType === 'mouse') pick(pt);
  });
  $out.addEventListener('focusin', e => { if (e.target.matches('.bl-dot')) pick(e.target); });
  $out.addEventListener('keydown', e => {
    tap.touch = false;
    const step = { ArrowRight: 1, ArrowLeft: -1, Home: -Infinity, End: Infinity }[e.key];
    if (!step || !e.target.matches('.bl-dot')) return;
    const dots = $out.querySelectorAll('.bl-dot');
    e.preventDefault();
    dots[Math.max(0, Math.min(dots.length - 1, Number(e.target.dataset.blPt) + step))].focus();
  });

  // --- Tips ---

  // One bubble for every part that carries a tip: there while the mouse
  // or the keyboard is on the part, and kept by a tap or click until the
  // next one. In a row's heading a tap opens the row instead.
  const $tip = Object.assign(document.createElement('div'), { className: 'bl-tip', id: 'bl-tip', hidden: true });
  $tip.setAttribute('role', 'tooltip');
  document.body.appendChild($tip);
  let tipFor = null, tipKept = false;
  function hideTip() {
    if (!tipFor) return;
    tipFor.removeAttribute('aria-describedby');
    tipFor = null;
    tipKept = false;
    $tip.hidden = true;
  }
  function showTip(el, kept) {
    if (tipFor !== el) hideTip();
    tipFor = el;
    tipKept = kept;
    el.setAttribute('aria-describedby', $tip.id);
    $tip.textContent = el.dataset.blTip;
    $tip.hidden = false;
    // Above the part when there is room, else below; inside the window.
    const at = el.getBoundingClientRect(), w = $tip.offsetWidth, h = $tip.offsetHeight, gap = 8;
    $tip.style.left = `${Math.max(gap, Math.min(at.left + at.width / 2 - w / 2, innerWidth - w - gap))}px`;
    $tip.style.top = `${at.top - h - gap >= gap ? at.top - h - gap : at.bottom + gap}px`;
  }
  $out.addEventListener('pointerover', e => {
    const el = e.target.closest('[data-bl-tip]');
    if (el && e.pointerType === 'mouse' && !tipKept) showTip(el, false);
  });
  $out.addEventListener('pointerout', e => { if (tipFor && !tipKept && !tipFor.contains(e.relatedTarget)) hideTip(); });
  $out.addEventListener('focusin', e => { if (e.target.dataset.blTip && e.target.matches(':focus-visible')) showTip(e.target, false); });
  $out.addEventListener('focusout', () => { if (!tipKept) hideTip(); });
  document.addEventListener('click', e => {
    const el = $out.contains(e.target) ? e.target.closest('[data-bl-tip]') : null;
    if (!el || el.closest('summary')) hideTip();
    else if (tipFor === el && tipKept) hideTip();
    else showTip(el, true);
  });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') hideTip(); });
  document.addEventListener('scroll', hideTip, true);
  window.addEventListener('resize', hideTip);
  window.addEventListener('hashchange', hideTip);

  // Every countdown on the page, as of one moment.
  function paintClock(now) {
    for (const el of $out.querySelectorAll('[data-bl-until]')) el.textContent = dur(Number(el.dataset.blUntil) - now) + (el.dataset.blPlus || '');
    paintAge(now);
  }
  function clockTick() {
    if (!data || !$out.getClientRects().length || document.visibilityState !== 'visible') return;
    const now = Date.now();
    paintClock(now);
    // Read again when a later battle has come within reach, and every
    // couple of minutes while a pool counted pays within CLOSING_MS (a
    // round due to end may have ended, or gone on).
    const reached = watch.checks.some(at => now >= at);
    const due = reached || watch.ends.some(at => at - now <= CLOSING_MS);
    if (due && now - data.at >= REREAD_MS && !loading) load(asked, { quiet: true });
    // Until that read, a battle that has come within the time chosen
    // moves up from what is already read.
    else if (reached && !loading) renderResults();
  }
  setInterval(clockTick, CLOCK_MS);
  document.addEventListener('visibilitychange', clockTick);

  return {
    // Reads the battles for the player in ?u=: on the first visit, and on
    // a later one when they have gone stale or ?u= names another player.
    // What else the URL carries is taken first.
    activate(params, { refresh = false } = {}) {
      const changed = applyUrl(params || hashParams());
      const name = (params?.get('u') || new URLSearchParams(location.search).get('u') || '').trim();
      if (!name) return;
      const same = asked.toLowerCase() === name.toLowerCase();
      if (!refresh && same && (loading || (data && Date.now() - data.at < STALE_MS))) { if (changed && data && !loading) renderResults(); else { fitMap(); if (data) syncUrl(); } return; }
      load(name);
    },
  };
})();
