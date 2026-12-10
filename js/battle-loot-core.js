/*
 *  BATTLE LOOT FINDER CORE  (plain: no DOM, no network)
 *  What it takes to hold an item of a battle's loot pool. Runs on pages
 *  (global BattleLootCore) and in Node (module.exports).
 *
 *  The game's rules it counts with:
 *  - A round's pool gains one gear item for every `roundItemDamage` dealt
 *    in the round, both sides together; the battle's pool one for every
 *    `battleItemDamage` dealt over the whole battle.
 *  - The damage ranking, both sides merged, holds the items: the most
 *    valuable at rank 1, the next at rank 2, and so on. A round's pool is
 *    paid out when the round ends, the battle's when the battle ends.
 *  - A round ends when a side reaches `pointsToWin`. Every tick gives
 *    points, more of them as the round's points add up, to the side that
 *    has dealt more damage in the round (seen on live rounds: the side
 *    ahead on damage took every tick, and the points changed hands when
 *    the damage lead did). A battle ends when a side has won
 *    `roundsToWin` rounds.
 *  - The game draws the ranking up again every minute or so, while the
 *    damage totals are live: an item dropped since then is in the pool
 *    before any rank shows it.
 *
 *  A pool here is { perItem, damage, count, ranked, others, mine, items,
 *  rivals, loadedAll }: `ranked` the fighters read so far, best first,
 *  `others` those but the player, `mine` the player's own row (its rank
 *  null when only their damage is known), `items` the
 *  pool's items in rank order as far as they were read, `rivals` how many
 *  fighters but the player the whole ranking holds.
 */
const BattleLootCore = (() => {
  const DEFAULT_RULES = {
    roundItemDamage: 200000,
    battleItemDamage: 500000,
    pointsToWin: 300,
    roundsToWin: 2,
    tickPoints: [[1, 1], [100, 2], [200, 3], [300, 4], [400, 5], [500, 6]],
  };
  // A round ticks every two minutes (measured on live rounds: the config
  // doesn't say).
  const TICK_MS = 120000;

  const positive = (x) => typeof x === 'number' && x > 0 ? x : null;

  // The loot and round rules from the game config, with the defaults where
  // it names none.
  function rulesOf(gameConfig) {
    const loot = gameConfig?.loot || {}, battle = gameConfig?.battle || {};
    const steps = Object.entries(battle.tickPoints || {})
      .map(([from, points]) => [Number(from), Number(points)])
      .filter(([from, points]) => Number.isFinite(from) && points > 0)
      .sort((a, b) => a[0] - b[0]);
    return {
      roundItemDamage: positive(loot.damagePerLootItem) ?? DEFAULT_RULES.roundItemDamage,
      battleItemDamage: positive(loot.battleLootDamagePerLootItem) ?? DEFAULT_RULES.battleItemDamage,
      pointsToWin: positive(battle.pointsToWinRound) ?? DEFAULT_RULES.pointsToWin,
      roundsToWin: positive(battle.roundsToWin) ?? DEFAULT_RULES.roundsToWin,
      tickPoints: steps.length ? steps : DEFAULT_RULES.tickPoints,
    };
  }

  // The damage dealt in a battle's current round and over the whole battle.
  // A battle's own totals count its finished rounds only.
  function damageOf(battle) {
    const side = (s) => s?.damages || 0, r = battle?.currentRound;
    const round = side(r?.attacker) + side(r?.defender);
    return { round, battle: side(battle?.attacker) + side(battle?.defender) + round };
  }

  /**
   * A pool from its damage ranking. `rows`: the ranking's rows as the game
   * returns them ({ user, value, rank, lootItem }), in any order; `fighters`
   * how many the whole ranking holds; `me` the player's user id, if any;
   * `own` the player's standing when the rows don't reach them or are
   * behind their damage: { damage, rank, item }, the rank and item null
   * when only the damage is known. It stands for the player when it has
   * more damage than their row.
   * The damage says how many items there are; the rows name the ones the
   * ranking has handed a rank so far.
   */
  function poolOf({ rows, damage, perItem, fighters = null, me = null, own = null }) {
    const ranked = (rows || []).filter(r => r && Number.isFinite(r.value))
      .sort((a, b) => a.rank - b.rank)
      .map(r => ({ user: r.user, damage: r.value, item: r.lootItem || null }));
    const items = [];
    for (const r of ranked) { if (!r.item) break; items.push(r.item); }
    const byDamage = Math.floor(damage / perItem);
    const at = me == null ? -1 : ranked.findIndex(r => r.user === me);
    const others = at < 0 ? ranked : ranked.filter((_, i) => i !== at);
    return {
      perItem, damage,
      count: Math.max(byDamage, items.length),
      ranked,
      others,
      mine: own && own.damage > (at >= 0 ? ranked[at].damage : 0) ? { rank: own.rank ?? null, damage: own.damage, item: own.item || null }
        : at >= 0 ? { rank: at + 1, damage: ranked[at].damage, item: ranked[at].item } : null,
      items,
      rivals: fighters == null ? others.length : Math.max(others.length, fighters - (at >= 0 || own?.damage > 0 ? 1 : 0)),
      loadedAll: fighters == null || ranked.length >= fighters,
    };
  }

  /**
   * Where the player stands after dealing `extra` more damage: { known,
   * rank, holds, item, grown }. A tie leaves the earlier fighter ahead.
   * `item` is the one at that rank now, null when it is a new one or one
   * not read. `grown`: the damage adds items to the pool, so the item may
   * be a better one. Below the rows read the rank is null: the player
   * still holds an item when the pool has one for every fighter, and
   * `known` is false when it can't be told.
   */
  function reach(pool, extra) {
    const total = (pool.mine?.damage || 0) + extra;
    const count = Math.max(pool.count, Math.floor((pool.damage + extra) / pool.perItem));
    const out = { known: true, rank: null, holds: false, item: null, grown: count > pool.count };
    if (!(total > 0)) return out;
    // The others are in rank order: count those with at least this damage.
    let ahead = 0, end = pool.others.length;
    while (ahead < end) {
      const mid = (ahead + end) >> 1;
      if (pool.others[mid].damage >= total) ahead = mid + 1; else end = mid;
    }
    if (ahead === pool.others.length && !pool.loadedAll) {
      if (pool.rivals < count) out.holds = true;
      else if (ahead < count) out.known = false;
      return out;
    }
    out.rank = ahead + 1;
    out.holds = out.rank <= count;
    if (out.holds) out.item = pool.items[out.rank - 1] || null;
    return out;
  }

  /**
   * The least extra damage that leaves the player holding an item:
   * { known, extra, grows, ...reach() }. `grows`: how many items the
   * player's own damage must add to the pool for that. Passing the last
   * holder is one way; pushing the pool to its next item is another, for
   * a pool with fewer fighters than items to come. When the rows read
   * end above the last holder, passing the lowest fighter read still
   * takes an item for certain: that is given with `atMost: true`, the
   * most it can take. With no rows at all: { known: false, over: 0 }.
   */
  function entry(pool) {
    const mine = pool.mine?.damage || 0;
    let best = null;
    for (let k = 0; k <= 1000; k++) {
      const n = pool.count + k;
      const floor = k ? Math.max(0, n * pool.perItem - pool.damage) : 0;
      if (best && floor >= best.extra) break;
      if (!n) continue;
      const holder = pool.others[n - 1];
      // A rank below the rows read: free when the ranking ends above it.
      if (!holder && !pool.loadedAll && n <= pool.rivals) break;
      const need = Math.max(floor, holder ? holder.damage + 1 - mine : 0, mine > 0 ? 0 : 1);
      if (!best || need < best.extra) best = { extra: need, grows: k };
    }
    if (!best) {
      const last = pool.others[pool.others.length - 1];
      if (!last) return { known: false, over: 0 };
      const extra = Math.max(last.damage + 1 - mine, mine > 0 ? 0 : 1);
      return { ...reach(pool, extra), known: true, extra, grows: 0, atMost: true };
    }
    return { ...reach(pool, best.extra), known: true, ...best };
  }

  /**
   * The pool's items, best first: [{ rank, item, held, mine, extra }].
   * `held`: the damage of the fighter at that rank now. `extra`: what the
   * player still needs to finish at that rank or better, null when the
   * rows read don't say. Ends where the rows read end.
   */
  function priceList(pool) {
    const mine = pool.mine?.damage || 0, out = [];
    for (let rank = 1; rank <= pool.count; rank++) {
      const holder = pool.ranked[rank - 1], other = pool.others[rank - 1];
      if (!holder && !pool.loadedAll) break;
      out.push({
        rank, item: pool.items[rank - 1] || null,
        held: holder ? holder.damage : null,
        mine: !!pool.mine && pool.mine.rank === rank,
        extra: other ? Math.max(0, other.damage + 1 - mine) : pool.loadedAll ? (mine > 0 ? 0 : 1) : null,
      });
    }
    return out;
  }

  /**
   * The player's own standing in a pool: null with no damage dealt there,
   * else { damage, rank, holds, item, clear }. `holds`: their rank has an
   * item now (`item` is null while the game hasn't named it). `clear`: for
   * a holder, how far behind them the first fighter without an item is:
   * Infinity when every fighter has one, null when the rows read don't
   * reach that fighter.
   */
  function standing(pool) {
    const mine = pool.mine;
    if (!mine) return null;
    // With no rank read, the damage alone says where the player stands,
    // as far as the rows read can tell.
    const at = mine.rank == null ? reach(pool, 0) : null;
    const rank = mine.rank ?? at.rank, holds = at ? at.holds : rank <= pool.count, next = pool.others[pool.count - 1];
    return {
      damage: mine.damage, rank, holds, item: !holds ? null : at ? at.item || mine.item : mine.item,
      clear: !holds ? null : next ? mine.damage - next.damage : pool.loadedAll || pool.rivals < pool.count ? Infinity : null,
    };
  }

  /**
   * The items of a pool worth stepping up to, cheapest first, at most
   * `max`: [{ extra, item, value, yours, free, atMost, unknown }], `extra`
   * the damage the player still needs. The first is the way in: the item
   * the player holds (`yours`), or the cheapest item (`free` when any hit
   * takes it, `atMost` when the rows read end above the last holder and
   * it may take less); `unknown` with no rows read. Each one after is worth more
   * than the one before by a margin, which widens until they fit.
   * `worth(item)`: what an item brings, with null for one with no name.
   */
  function shelf(pool, { worth, max = 6 }) {
    const way = entry(pool), mine = pool.mine, me = standing(pool);
    const tag = (extra, item, flags) => ({ extra, item: item || null, value: worth(item || null), yours: false, free: false, atMost: false, unknown: false, ...flags });
    const first = me?.holds ? tag(0, me.item, { yours: true })
      : way.known ? tag(way.extra, way.item, { free: !mine && way.extra <= 1 && !way.grows, atMost: !!way.atMost })
      : { ...tag(way.over, null, { unknown: true }), value: 0 };
    const rest = priceList(pool).filter(x => x.extra != null && x.extra > first.extra).reverse();
    for (let margin = 1.25; ; margin *= 1.35) {
      const out = [first];
      let top = first.value;
      for (const x of rest) {
        const value = worth(x.item);
        if (value > top && value >= top * margin) { out.push(tag(x.extra, x.item)); top = value; }
      }
      if (out.length <= Math.max(2, max)) return out;
    }
  }

  // The damage that drops the pool's next item.
  const toNextItem = (pool) => pool.perItem - pool.damage % pool.perItem;

  // The points a tick gives once the round's points add up to `total`.
  function tickPointsAt(rules, total) {
    let points = rules.tickPoints[0][1];
    for (const [from, value] of rules.tickPoints) if (total >= from) points = value;
    return points;
  }

  const SIDES = ['attacker', 'defender'];

  // The ticks a side needs to win a round from `own` points with `total`
  // on the board, taking every one.
  function ticksToWin(rules, own, total) {
    let ticks = 0;
    while (own < rules.pointsToWin && ticks < 10000) {
      const points = tickPointsAt(rules, total);
      own += points; total += points; ticks++;
    }
    return ticks;
  }

  /**
   * The soonest `side` can win a round, as a time in ms: taking every tick
   * from here. A round already won ends at `now`.
   */
  function winAt(round, rules, now, side) {
    const a = round?.attacker?.points || 0, d = round?.defender?.points || 0;
    const ticks = ticksToWin(rules, side === 'attacker' ? a : d, a + d);
    if (!ticks) return now;
    const next = Date.parse(round?.live?.nextTickAt);
    return (Number.isFinite(next) && next > now ? next : now) + (ticks - 1) * TICK_MS;
  }

  // The soonest a round can end: whichever side can win it first.
  const earliestEnd = (round, rules, now) => Math.min(...SIDES.map(side => winAt(round, rules, now, side)));

  // The least time a round takes from its first tick.
  const freshRoundMs = (rules) => ticksToWin(rules, 0, 0) * TICK_MS;

  /**
   * When a battle's two pools pay out, as times in ms: { leader, gap,
   * round: { expected, earliest }, battle: { expected, earliest, decisive } }.
   * `leader`: the side ahead on damage in the round ('attacker',
   * 'defender', or null when level), which takes the ticks; `gap`: by how
   * much damage. `expected`: the round ends when the leader has taken
   * every tick it needs, so it holds only while the lead does. `earliest`:
   * the soonest either side could end it. The battle's pool pays with this
   * round when its winner then has the rounds to win the battle
   * (`decisive`, for the leader); otherwise its times add the least a
   * further round takes, for each round still needed.
   */
  function payouts(battle, rules, now) {
    const round = battle?.currentRound;
    const need = positive(battle?.roundsToWin) ?? rules.roundsToWin;
    const wins = (side) => battle?.[side]?.wonRoundsCount || 0;
    const dealt = (side) => round?.[side]?.damages || 0;
    const leader = dealt('attacker') === dealt('defender') ? null : dealt('attacker') > dealt('defender') ? 'attacker' : 'defender';
    const fresh = freshRoundMs(rules);
    // The battle's end if `side` wins this round and then every round it still needs.
    const battleAt = (side) => winAt(round, rules, now, side) + Math.max(0, need - wins(side) - 1) * fresh;
    const earliest = earliestEnd(round, rules, now);
    const expected = leader ? winAt(round, rules, now, leader) : earliest;
    // After the leader wins this round, the rounds the side nearest to the battle still needs.
    const other = leader === 'attacker' ? 'defender' : 'attacker';
    const left = leader ? Math.max(0, need - Math.max(wins(leader) + 1, wins(other))) : null;
    return {
      leader, gap: Math.abs(dealt('attacker') - dealt('defender')),
      round: { expected, earliest },
      battle: {
        expected: leader ? expected + left * fresh : Math.min(...SIDES.map(battleAt)),
        earliest: Math.min(...SIDES.map(battleAt)),
        decisive: leader ? left === 0 : false,
      },
    };
  }

  /**
   * What a pool item brings: { value, how ('sell' | 'dismantle'), sale,
   * scrap }. `def`: the item's { scraps, stats: [{ key }] }; `grid`: its
   * rolls' recent sale prices ({ cells: [{ roll, price }] }) or null. Sold,
   * it brings its roll's price; dismantled, the scraps a craft of it costs,
   * at `scrapPrice`. The better of the two counts; null with neither.
   */
  function valueOf(item, { def, grid = null, scrapPrice = null } = {}) {
    if (!item || !def) return { value: null, how: null, sale: null, scrap: null };
    const roll = def.stats.map(s => item.skills?.[s.key]);
    const cell = grid?.cells.find(c => c.roll.every((v, i) => v === roll[i]));
    const sale = cell ? cell.price : null;
    const scrap = scrapPrice > 0 && def.scraps > 0 ? def.scraps * scrapPrice : null;
    if (sale == null && scrap == null) return { value: null, how: null, sale, scrap };
    return (sale ?? -1) >= (scrap ?? -1) ? { value: sale, how: 'sell', sale, scrap } : { value: scrap, how: 'dismantle', sale, scrap };
  }

  return { DEFAULT_RULES, TICK_MS, rulesOf, damageOf, poolOf, reach, entry, standing, priceList, shelf, toNextItem, tickPointsAt, winAt, earliestEnd, freshRoundMs, payouts, valueOf };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = BattleLootCore;
