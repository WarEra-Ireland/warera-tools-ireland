/*
 *  LOOT MARKET
 *  The market the Loot Advisor reads, and what loot is worth on it. load()
 *  reads the scrap, steel and case order books and each craftable item's
 *  recent sales; figures() says what to do with scraps and cases at those
 *  prices, or at the ones given; held() says whether one item is worth
 *  selling. The sums are LootCore's. It reads no player data: what a player
 *  holds is passed in.
 */
const LootMarket = (() => {
  const LC = typeof module !== 'undefined' && module.exports ? require('./loot-core.js') : LootCore;

  // Sales read per item: SALE_PAGES pages of PAGE.
  const SALE_PAGES = 3, PAGE = 100;
  // Batches spent on pages that failed before the load gives up.
  const SALE_RETRIES = 2;
  // Crafts of one rarity kept beside its pick when they pay about the same.
  const NEAR_ROWS = 2;
  // The cases a player can sell or open: their names in the game.
  const CASES = [{ code: 'case1', one: 'Case', many: 'Cases' }, { code: 'case2', one: 'Elite Case', many: 'Elite Cases' }];

  // An item's name, safe to put in markup.
  const itemName = (item) => escapeHtml(cap(item.slot === 'weapon' ? item.code : item.slot));
  // A sum of money: whole from a thousand up.
  const sum = (x) => money(x, Math.abs(x) >= 1000 ? 0 : 2);

  const listOf = (data) => Array.isArray(data) ? data : (data?.items || []);

  // Each item's last sales, a page at a time: every item's next page goes
  // in one batch, and a page that failed is asked for again in the next.
  // An item left unread fails the load: its rolls would pass for unsold.
  async function loadSales(items, fresh) {
    const rows = items.map(() => []), cursors = items.map(() => null), pages = items.map(() => 0);
    let open = items.map((_, i) => i);
    for (let round = 0; round < SALE_PAGES + SALE_RETRIES && open.length; round++) {
      const got = await trpcManyValues('transaction.getPaginatedTransactions', open.map(i => ({
        transactionType: 'itemMarket', itemCode: items[i].code, limit: PAGE, ...(cursors[i] ? { cursor: cursors[i] } : {}),
      })), { fresh });
      open = open.filter((i, k) => {
        const data = got[k];
        if (!data) return true;
        rows[i].push(...listOf(data));
        cursors[i] = data.nextCursor || null;
        return ++pages[i] < SALE_PAGES && cursors[i];
      });
    }
    if (open.length) throw new Error("Couldn't read every item's recent sales. Try again in a minute.");
    return rows;
  }

  /**
   * The market now: { gear, items: { code: item }, grids, fastest (the most
   * any item sells a day), scrapPrice, steelPrice, scrapBuy, cases: { code:
   * bookPrices }, at }. `step(n, state, info)` follows the two reads, as a
   * step list's setStep takes them.
   */
  async function load({ fresh = false, step = () => {} } = {}) {
    step(1, 'active', { sub: 'The scrap, steel and case order books, and the gear a craft can make' });
    const [config, books] = await Promise.all([
      trpc('gameConfig.getGameConfig', {}, { retry: true, fresh }),
      trpcManyValues('tradingOrder.getTopOrders', ['scraps', 'steel', ...CASES.map(c => c.code)].map(itemCode => ({ itemCode })), { fresh }),
    ]);
    const gear = LC.gearOf(config);
    if (!gear.length) throw new Error("The game's item list names no craftable gear.");
    const scraps = LC.bookPrices(books[0]), steel = LC.bookPrices(books[1]);
    step(1, 'done');

    const items = gear.flatMap(g => g.items);
    step(2, 'active', { sub: `The last ${SALE_PAGES * PAGE} sales of each item` });
    const rows = await loadSales(items, fresh);
    const grids = {};
    const now = Date.now();
    items.forEach((item, i) => { grids[item.code] = LC.priceGrid(item, LC.salesOf(item, rows[i]), { now }); });
    step(2, 'done', { count: `${items.length} items` });

    return {
      gear, grids, items: Object.fromEntries(items.map(it => [it.code, it])),
      fastest: Math.max(1, ...items.map(it => grids[it.code]?.perDay || 0)),
      // Scraps are sold, so the highest buy order; steel is bought, so
      // the lowest sell order. An empty side leaves the price to give.
      scrapPrice: scraps.sell, steelPrice: steel.buy, at: new Date(now),
      // What a buyer pays for scraps: the lowest sell order.
      scrapBuy: scraps.buy,
      // A case is sold to the highest buy order, or bought to open at the
      // lowest sell order. Order-book trades carry no market tax.
      cases: Object.fromEntries(CASES.map((c, i) => [c.code, LC.bookPrices(books[2 + i])])),
    };
  }

  /**
   * What to do with loot on a market, at its prices or the ones given: { p,
   * opts, top (the craft to go for, null when selling scraps beats them
   * all), worth (of a scrap), paceOf (a craft's sales a day), groups (each
   * rarity's pick, `top` in its own, then its crafts that pay about the
   * same), cases }.
   * `cases` gives each case's count and price ({ code: { n, price } }); a
   * case comes back with its count (0 when none: the figures are then for
   * one case), price, opened value and plan. Null without a scrap or steel
   * price.
   */
  function figures(market, { scrapPrice = null, steelPrice = null, reroll = true, cases = {} } = {}) {
    const p = { scrapPrice: scrapPrice ?? market.scrapPrice, steelPrice: steelPrice ?? market.steelPrice };
    if (!(p.scrapPrice > 0) || !(p.steelPrice > 0)) return null;
    const opts = LC.options({ gear: market.gear, grids: market.grids, ...p, reroll });
    const paces = new Map(opts.map(o => [o, LC.pace(o, market.grids)]));
    const paceOf = (o) => paces.get(o);
    const choice = LC.pick(opts, paceOf);
    const top = choice.value > p.scrapPrice ? choice : null;
    const worth = top ? top.value : p.scrapPrice;
    const groups = market.gear.map(g => {
      const mine = opts.filter(o => o.rarity === g.rarity);
      // The craft to go for is its own rarity's pick too. Picked among that
      // rarity's crafts alone it could be another: one that sells faster and
      // pays about the same as those, but less than the best of all.
      const first = top?.rarity === g.rarity ? top : LC.pick(mine, paceOf);
      const near = mine.filter(o => o !== first && o.value >= mine[0].value - Math.abs(mine[0].value) * LC.NEAR);
      return [first, ...near.slice(0, NEAR_ROWS)];
    });
    return { p, opts, top, worth, paceOf, groups, cases: CASES.map(c => {
      const book = market.cases[c.code], price = cases[c.code]?.price ?? book.sell, n = Math.floor(cases[c.code]?.n ?? 0);
      const open = LC.openCase(c.code, { gear: market.gear, grids: market.grids, scrapWorth: worth });
      if (!(price > 0)) return { ...c, book, price: null, n, open };
      const plan = LC.casePlan(open, n || 1, price);
      return { ...c, book, price, n, open, plan, opens: plan.gain > 0 };
    }) };
  }

  // The price from which an item of the rarity is worth selling: what its
  // scraps are worth in the best craft. One rule for any item held, crafted
  // or out of a case.
  const lineFor = (f, g) => g.scraps * f.worth;

  /**
   * One item held, as the game records it ({ code, skills, state,
   * maxState }): { item, gear (its rarity's), roll, worn, price, line,
   * sell }. A worn item has no price, since sales are read at full
   * condition; neither has a roll the market has not sold. Null for
   * anything a craft cannot make.
   */
  function held(market, f, record) {
    const item = market.items[record?.code];
    if (!item) return null;
    const gear = market.gear.find(g => g.items.includes(item));
    const roll = item.stats.map(s => record.skills?.[s.key]);
    const worn = !(record.maxState > 0) || record.state !== record.maxState;
    const cell = worn ? null : market.grids[item.code]?.cells.find(c => c.roll.every((v, i) => v === roll[i]));
    const line = lineFor(f, gear), price = cell ? cell.price : null;
    return { item, gear, roll, worn, price, line, sell: price != null && price >= line };
  }

  return { CASES, itemName, sum, load, figures, lineFor, held };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = LootMarket;
