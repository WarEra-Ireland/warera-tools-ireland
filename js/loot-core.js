/*
 *  LOOT ADVISOR CORE  (plain: no DOM, no network)
 *  What a scrap is worth sold as it is, or crafted into gear that is then
 *  sold. Runs on pages (global LootCore) and in Node (module.exports).
 *
 *  The game's rules it counts with:
 *  - A craft costs scraps and steel by rarity. Craft Random gives one of
 *    the rarity's six items; a chosen item costs twice the steel.
 *  - A new item's stats are each drawn evenly from the item's range.
 *  - A full-condition item dismantles for every scrap it cost, so a roll
 *    nobody pays for loses only its steel.
 *
 *  A roll's price is what rolls like it sold for lately (priceGrid). An
 *  option (a rarity, crafted at random or as one chosen item) is settled
 *  into a sell line: rolls priced at or above it are sold, the others
 *  dismantled. With rerolling, the dismantled scraps are crafted again and
 *  the line is the price where one more craft stops paying for its steel.
 *
 *  A case opens into one gear item: its rarity from the case's table, the
 *  item and its roll as a Craft Random's. The drop is sold or dismantled
 *  like a crafted one, so a case is worth its drops' sales and scraps.
 */
const LootCore = (() => {
  const RARITIES = ['common', 'uncommon', 'rare', 'epic', 'legendary', 'mythic'];
  // Scraps and steel for one Craft Random (client item table). The scraps
  // are also what the new item dismantles for.
  const CRAFT = {
    common:    { scraps: 6,    steel: 1 },
    uncommon:  { scraps: 18,   steel: 2 },
    rare:      { scraps: 54,   steel: 4 },
    epic:      { scraps: 162,  steel: 8 },
    legendary: { scraps: 486,  steel: 16 },
    mythic:    { scraps: 1458, steel: 32 },
  };
  // Choosing the item doubles the steel (client craft window).
  const CHOSEN_STEEL = 2;
  // Craft Random's share of weapons when the config names none. The armour
  // pieces share the rest evenly.
  const WEAPON_CHANCE_PCT = 30;
  // An exact roll is priced on its own sales from this many; below it, on
  // the nearest sales.
  const MIN_EXACT = 3;
  const NEAREST = 5;
  const DAY_MS = 864e5;
  // An item is priced on its sales of the last RECENT_HOURS; when it sold
  // fewer than MIN_RECENT in that time, on its newest MIN_RECENT.
  const RECENT_HOURS = 24;
  const MIN_RECENT = 50;
  // Each case's drop rarity: the client's loot table, cumulative percent
  // from the top rarity down (matched by the global log of case openings).
  const CASES = {
    case1: { mythic: 0.01, legendary: 0.05, epic: 0.9, rare: 8, uncommon: 38, common: 100 },
    case2: { mythic: 0.5, legendary: 3, epic: 18, rare: 50, uncommon: 100, common: 100 },
  };
  // Crafts worth within this of the most pay the same, as far as a day's
  // prices can tell: between them, the one that sells faster is the pick.
  const NEAR = 0.01;

  const median = (xs) => {
    const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  };

  // The craftable gear by rarity: { rarity, scraps, steel, items }, each
  // item { code, slot, chance (of a Craft Random), stats: [{ key, lo, hi }] }.
  function gearOf(gameConfig) {
    const weaponShare = (gameConfig?.loot?.weaponChancePercent ?? WEAPON_CHANCE_PCT) / 100;
    const all = Object.values(gameConfig?.items || {})
      .filter(it => (it.type === 'weapon' || it.type === 'equipment') && it.dynamicStats && CRAFT[it.rarity]);
    return RARITIES.map(rarity => {
      const items = all.filter(it => it.rarity === rarity).map(it => ({
        code: it.code, slot: it.type === 'weapon' ? 'weapon' : it.usage,
        stats: Object.entries(it.dynamicStats).map(([key, [lo, hi]]) => ({ key, lo, hi })),
      }));
      const weapons = items.filter(it => it.slot === 'weapon').length, armour = items.length - weapons;
      for (const it of items) {
        it.chance = it.slot === 'weapon' ? (armour ? weaponShare : 1) / weapons : (weapons ? 1 - weaponShare : 1) / armour;
      }
      return { rarity, ...CRAFT[rarity], items };
    }).filter(g => g.items.length);
  }

  // A page of item market sales as [{ roll, price, at }]: single
  // full-condition items, the roll in the item's stat order. The money is
  // the listed price, which the seller receives; the buyer's tax is on top.
  function salesOf(item, rows) {
    const out = [];
    for (const tx of rows || []) {
      const it = tx?.item;
      if (!it?.skills || tx.quantity !== 1 || !(tx.money > 0)) continue;
      if (!(it.maxState > 0) || it.state !== it.maxState) continue;
      const roll = item.stats.map(s => it.skills[s.key]);
      if (roll.some((v, i) => !Number.isInteger(v) || v < item.stats[i].lo || v > item.stats[i].hi)) continue;
      out.push({ roll, price: tx.money, at: Date.parse(tx.createdAt) });
    }
    return out;
  }

  // The sales that price an item at `now`: the recent ones, or the newest
  // MIN_RECENT when there are fewer. A sale with no date counts as old.
  function recentSales(sales, now) {
    const when = (s) => Number.isFinite(s.at) ? s.at : 0;
    const newest = [...sales].sort((a, b) => when(b) - when(a));
    const recent = newest.filter(s => now - when(s) <= RECENT_HOURS * DAY_MS / 24);
    return recent.length >= MIN_RECENT ? recent : newest.slice(0, MIN_RECENT);
  }

  /**
   * What each roll of an item sells for: { cells: [{ roll, price, samples }],
   * samples, days, old, perDay } or null with no sales. `all` is every sale
   * read; the recent ones set the prices (recentSales): `samples` of them,
   * reaching back `days` from `now` (the newest sale when not given), `old`
   * when that is past the recent window. `perDay` is the pace of all of them.
   * A roll with enough sales of its own is their median; another is the
   * median of the nearest sales. A better roll is never priced below a
   * worse one: each cell ends midway between the highest price at or below
   * it and the lowest at or above.
   */
  function priceGrid(item, all, { now } = {}) {
    if (!all?.length) return null;
    const times = all.map(s => s.at).filter(Number.isFinite);
    if (now == null) now = times.length ? Math.max(...times) : 0;
    const sales = recentSales(all, now);
    const dated = sales.map(s => s.at).filter(Number.isFinite);
    const days = dated.length ? Math.max(0, now - Math.min(...dated)) / DAY_MS : null;
    const sizes = item.stats.map(s => s.hi - s.lo + 1);
    const strides = sizes.map((_, d) => sizes.slice(d + 1).reduce((a, b) => a * b, 1));
    const count = sizes.reduce((a, b) => a * b, 1);
    const indexOf = (roll) => roll.reduce((t, v, d) => t + (v - item.stats[d].lo) * strides[d], 0);
    const rollOf = (i) => item.stats.map((s, d) => s.lo + Math.floor(i / strides[d]) % sizes[d]);
    const exact = Array.from({ length: count }, () => []);
    for (const s of sales) exact[indexOf(s.roll)].push(s.price);
    // How far a sale's roll is from another, each stat over its range. From
    // whole steps apart, so two sales equally far come out exactly equal.
    const apart = (a, b) => a.reduce((t, v, d) => t + ((v - b[d]) / Math.max(1, sizes[d] - 1)) ** 2, 0);
    const raw = new Array(count);
    for (let i = 0; i < count; i++) {
      if (exact[i].length >= MIN_EXACT) { raw[i] = median(exact[i]); continue; }
      const here = rollOf(i);
      const near = sales.map(s => ({ d: apart(s.roll, here), price: s.price }))
        .sort((a, b) => a.d - b.d);
      const reach = near[Math.min(NEAREST, near.length) - 1].d;
      raw[i] = median(near.filter(p => p.d <= reach).map(p => p.price));
    }
    const lo = new Array(count), hi = new Array(count);
    for (let i = 0; i < count; i++) {
      lo[i] = raw[i];
      for (let d = 0; d < sizes.length; d++) if (Math.floor(i / strides[d]) % sizes[d] > 0) lo[i] = Math.max(lo[i], lo[i - strides[d]]);
    }
    for (let i = count - 1; i >= 0; i--) {
      hi[i] = raw[i];
      for (let d = 0; d < sizes.length; d++) if (Math.floor(i / strides[d]) % sizes[d] < sizes[d] - 1) hi[i] = Math.min(hi[i], hi[i + strides[d]]);
    }
    const span = times.length > 1 ? Math.max(...times) - Math.min(...times) : 0;
    return {
      cells: raw.map((_, i) => ({ roll: rollOf(i), price: (lo[i] + hi[i]) / 2, samples: exact[i].length })),
      samples: sales.length, days, old: days == null || days * 24 > RECENT_HOURS,
      perDay: span > 0 ? all.length / span * DAY_MS : null,
    };
  }

  /**
   * Settle rolls [{ price, p }] (p summing to 1) for a craft of `scraps`
   * and `steelCost` money. Rolls at or above the sell line are sold, the
   * others dismantled. With `reroll` the line is where one more craft
   * stops paying for its steel, never below the scraps' own sale value;
   * without it, or when crafting again wouldn't pay, the line is the
   * scraps' sale value and dismantled scraps are sold.
   * Returns { line, rerolls, value (money per scrap), sellShare, avgSale }.
   */
  function settle(rolls, { scraps, steelCost, scrapPrice, reroll }) {
    const sorted = [...rolls].sort((a, b) => b.price - a.price);
    const floor = scraps * scrapPrice;
    let line = floor;
    if (reroll) {
      let p = 0, money = 0;
      for (let i = 0; i < sorted.length; i++) {
        p += sorted[i].p;
        money += sorted[i].p * sorted[i].price;
        const at = (money - steelCost) / p;
        if (i + 1 === sorted.length || at >= sorted[i + 1].price) { line = Math.max(floor, at); break; }
      }
    }
    const rerolls = line > floor;
    let sellShare = 0, sales = 0, kept = 0;
    for (const r of sorted) {
      if (r.price >= line) { sellShare += r.p; sales += r.p * r.price; }
      else kept += r.p * floor;
    }
    return {
      line, rerolls, sellShare, avgSale: sellShare > 0 ? sales / sellShare : null,
      value: rerolls ? line / scraps : (sales + kept - steelCost) / scraps,
    };
  }

  /**
   * Every way to craft, best first: each rarity at random and as each of
   * its items. `grids`: { [code]: priceGrid }. An item with no sales is
   * priced at nothing, so its rolls are dismantled, and named in `unpriced`.
   * Each option: { rarity, code (null for Craft Random), scraps, steel,
   * items: [{ code, chance }], unpriced, ...settle() }.
   */
  function options({ gear, grids, scrapPrice, steelPrice, reroll = true }) {
    const out = [];
    for (const g of gear) {
      const rollsOf = (it, chance) => grids[it.code]
        ? grids[it.code].cells.map(c => ({ price: c.price, p: chance / grids[it.code].cells.length }))
        : [{ price: 0, p: chance }];
      const add = (code, items, steel) => {
        const rolls = items.flatMap(x => rollsOf(x.item, x.chance));
        out.push({
          rarity: g.rarity, code, scraps: g.scraps, steel,
          items: items.map(x => ({ code: x.item.code, chance: x.chance })),
          unpriced: items.filter(x => !grids[x.item.code]).map(x => x.item.code),
          ...settle(rolls, { scraps: g.scraps, steelCost: steel * steelPrice, scrapPrice, reroll }),
        });
      };
      add(null, g.items.map(item => ({ item, chance: item.chance })), g.steel);
      for (const item of g.items) add(item.code, [{ item, chance: 1 }], g.steel * CHOSEN_STEEL);
    }
    return out.sort((a, b) => b.value - a.value);
  }

  /**
   * Which rolls of one item sell at a line: { share, min, max (prices of
   * the sold rolls), cuts }. `cuts` reads along the item's first stat: for
   * a one-stat item a single { from }, the lowest value that sells; for a
   * weapon one { at, from } per value of its second stat, the lowest first
   * stat that sells beside it. `from` is null where nothing sells.
   */
  function sellRule(item, grid, line) {
    if (!grid) return { share: 0, min: null, max: null, cuts: [] };
    const sold = grid.cells.filter(c => c.price >= line);
    const prices = sold.map(c => c.price);
    const lowest = (cells) => cells.length ? Math.min(...cells.map(c => c.roll[0])) : null;
    const cuts = item.stats.length === 1 ? [{ from: lowest(sold) }]
      : Array.from({ length: item.stats[1].hi - item.stats[1].lo + 1 }, (_, i) => item.stats[1].lo + i)
          .map(at => ({ at, from: lowest(sold.filter(c => c.roll[1] === at)) }));
    return { share: sold.length / grid.cells.length, min: prices.length ? Math.min(...prices) : null,
             max: prices.length ? Math.max(...prices) : null, cuts };
  }

  /**
   * How fast what an option lists sells: its items' sales a day, each
   * weighted by its share of the rolls listed. `items`: { code: item }.
   * Null when it lists nothing whose sales a day are known.
   */
  function pace(option, items, grids) {
    let weight = 0, total = 0;
    for (const x of option.items) {
      const grid = grids[x.code];
      if (!grid?.perDay) continue;
      const w = x.chance * sellRule(items[x.code], grid, option.line).share;
      weight += w;
      total += w * grid.perDay;
    }
    return weight > 0 ? total / weight : null;
  }

  // The option to go for: of those worth within NEAR of the most, the one
  // that sells fastest (paceOf(option); unknown counts as slowest).
  function pick(opts, paceOf) {
    const most = Math.max(...opts.map(o => o.value));
    return opts.filter(o => o.value >= most - Math.abs(most) * NEAR).reduce((a, b) => (paceOf(b) ?? 0) > (paceOf(a) ?? 0) ? b : a);
  }

  // The market's price to sell at (the highest buy order) and to buy at
  // (the lowest sell order) from an order book; null for an empty side.
  // `bids`: how many the buy orders shown take in all.
  function bookPrices(book) {
    const of = (orders) => (orders || []).filter(o => typeof o?.price === 'number' && o.price > 0);
    const asks = of(book?.sellOrders), bids = of(book?.buyOrders);
    return {
      sell: bids.length ? Math.max(...bids.map(o => o.price)) : null,
      buy: asks.length ? Math.min(...asks.map(o => o.price)) : null,
      bids: bids.reduce((t, o) => t + (o.quantity > 0 ? o.quantity : 0), 0),
    };
  }

  // The steel money one craft's worth of scraps takes: with weak rolls
  // crafted again, every craft until a roll sells.
  function steelCost(option, steelPrice) {
    return option.steel * steelPrice * (option.rerolls && option.sellShare > 0 ? 1 / option.sellShare : 1);
  }

  /**
   * Buying the scraps for a craft at `scrapBuy` each: { steel (money, for
   * one craft's worth of scraps), outlay (the scraps and the steel), profit,
   * ret (profit over outlay) }.
   */
  function buyCraft(option, { scrapBuy, steelPrice }) {
    const steel = steelCost(option, steelPrice), outlay = option.scraps * scrapBuy + steel;
    const profit = (option.value - scrapBuy) * option.scraps;
    return { steel, outlay, profit, ret: profit / outlay };
  }

  /**
   * Buying a case at `ask` to open (`open` as openCase gives it). The scraps
   * of its dismantled drops go into `craft`, which takes steel too; with no
   * craft (null) they are sold. Returns { steel, outlay, profit, ret, crafts
   * (of `craft`, a case) }.
   */
  function buyCase(open, { ask, craft, steelPrice }) {
    const crafts = craft ? open.scraps / craft.scraps : 0, steel = craft ? crafts * steelCost(craft, steelPrice) : 0;
    const outlay = ask + steel, profit = open.value - ask;
    return { steel, outlay, profit, ret: profit / outlay, crafts };
  }

  // A case's drop rarities: { rarity: share }, the shares summing to 1.
  function caseShares(code) {
    const table = CASES[code], out = {};
    let below = 0;
    for (const rarity of [...RARITIES].reverse()) {
      const share = Math.max(0, (table[rarity] ?? 100) - below) / 100;
      below = Math.max(below, table[rarity] ?? 100);
      if (share > 0) out[rarity] = share;
    }
    return out;
  }

  /**
   * What an opened case is worth, a scrap being worth `scrapWorth` money (sold,
   * or crafted again). A drop is sold when its roll sells for at least what
   * its scraps are worth, and dismantled otherwise; an item with no sales
   * is dismantled. Returns { code, value, sellShare, avgSale (of a drop
   * sold), scraps (dismantled, on average), rarities }: `rarities`
   * highest first, each { rarity, share, scraps (of a drop), keep (its
   * scraps' worth, the price from which it sells), value (of a drop),
   * sellShare }.
   */
  function openCase(code, { gear, grids, scrapWorth }) {
    const shares = caseShares(code);
    const rarities = [];
    for (const g of [...gear].reverse()) {
      const share = shares[g.rarity];
      if (!share) continue;
      const keep = g.scraps * scrapWorth;
      let value = 0, sellShare = 0;
      for (const it of g.items) {
        const cells = grids[it.code]?.cells || [{ price: 0 }];
        for (const c of cells) {
          const p = it.chance / cells.length, sold = c.price >= keep;
          value += p * (sold ? c.price : keep);
          if (sold) sellShare += p;
        }
      }
      rarities.push({ rarity: g.rarity, share, scraps: g.scraps, keep, value, sellShare });
    }
    const sum = (f) => rarities.reduce((t, r) => t + r.share * f(r), 0);
    const sellShare = sum(r => r.sellShare), sales = sum(r => r.value - (1 - r.sellShare) * r.keep);
    return {
      code, value: sum(r => r.value), sellShare, avgSale: sellShare > 0 ? sales / sellShare : null,
      scraps: sum(r => (1 - r.sellShare) * r.scraps), rarities,
    };
  }

  /**
   * `n` cases opened (`open` as openCase gives it) or sold at `price` each:
   * { open, sell, gain, listed, dismantled, scraps }, the drops and scraps
   * as averages.
   */
  function casePlan(open, n, price) {
    const sell = n * price, value = n * open.value;
    return { open: value, sell, gain: value - sell, listed: n * open.sellShare, dismantled: n * (1 - open.sellShare), scraps: n * open.scraps };
  }

  return { RARITIES, CRAFT, CHOSEN_STEEL, MIN_EXACT, RECENT_HOURS, MIN_RECENT, CASES, NEAR, gearOf, salesOf, priceGrid, settle,
           options, sellRule, pace, pick, bookPrices, buyCraft, buyCase, caseShares, openCase, casePlan };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = LootCore;
