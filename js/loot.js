/*
 *  LOOT ADVISOR  (#loot)
 *  What a scrap is worth sold or crafted at each rarity, whether cases bring
 *  more sold or opened, and which rolls are worth selling. It shows these as
 *  bars, tiles and roll maps (one square per roll) for a player who knows
 *  the game; the rules sit behind the help button. A rarity's row opens its
 *  items and rolls under it, for any item held, crafted or out of a case.
 *  A switch turns the page to buying in: the ways to buy scraps or cases
 *  and come out ahead, ranked by the return on everything spent.
 *  The sums are LootCore's; this module reads the market (scrap, steel and
 *  case order books, each item's recent sales) and draws them. It reads no
 *  player data: the case counts are typed, and scraps are compared per
 *  scrap, with no amount.
 */
const LootAdvisorTool = (() => {
  const LC = LootCore;
  const $out = document.getElementById('loot-out');
  const steps = makeSteps(document.getElementById('loot-steps'));
  const setStatus = makeStatus(document.getElementById('loot-status'));

  const STORE_KEY = 'warera:loot-advisor';
  // Sales read per item: SALE_PAGES pages of PAGE.
  const SALE_PAGES = 3, PAGE = 100;
  // Batches spent on pages that failed before the load gives up.
  const SALE_RETRIES = 2;
  // Selling more than this share of an item's daily sales is flagged.
  const DEPTH_SHARE = 0.2;
  // The two questions the page answers.
  const MODES = [['own', 'I have loot'], ['buy', "I'm buying"]];
  // Crafts of one rarity shown beside its pick when they pay about the same.
  const NEAR_ROWS = 2;
  // Armour as the game lists it.
  const SLOTS = ['helmet', 'chest', 'gloves', 'pants', 'boots'];
  // A roll map with more columns than this draws them without gaps.
  const DENSE_MAP = 40;
  // A one-stat item's squares run this many to a row at most, wide enough to carry their value.
  const MAP_ACROSS = 10;
  // A sell order this far above the buy orders is worth pointing out.
  const ASK_GAP = 0.02;
  // The cases a player can sell or open: their names in the game.
  const CASES = [{ code: 'case1', one: 'Case', many: 'Cases' }, { code: 'case2', one: 'Elite Case', many: 'Elite Cases' }];
  const STAT_LABEL = { attack: 'Attack', criticalChance: 'Critical chance', criticalDamages: 'Critical damage',
                       armor: 'Armor', dodge: 'Dodge', precision: 'Precision' };

  const cap = (x) => x ? x[0].toUpperCase() + x.slice(1) : x;
  const statLabel = (k) => STAT_LABEL[k] || escapeHtml(cap(k));
  // An item's name, safe to put in markup.
  const itemName = (item) => escapeHtml(cap(item.slot === 'weapon' ? item.code : item.slot));
  const money = (x, d = 2) => x == null ? '—' : `${x < 0 ? '−' : ''}₿${Math.abs(x).toLocaleString('en', { minimumFractionDigits: d, maximumFractionDigits: d })}`;
  // A sum of money: whole from a thousand up.
  const sum = (x) => money(x, Math.abs(x) >= 1000 ? 0 : 2);
  const count = (x) => Math.round(x).toLocaleString('en');
  const pct = (x) => `${(x * 100).toFixed(0)}%`;
  // A drop chance: whole percent from 10%, finer below.
  const chance = (x) => { const v = x * 100; return `${v >= 10 ? v.toFixed(0) : v >= 1 ? v.toFixed(1) : v.toFixed(2)}%`; };
  // A value against the one it is compared with, coloured by its sign.
  const versus = (value, base) => {
    const x = value / base - 1;
    return `<span class="${x >= 0 ? 'loot-up' : 'loot-down'}">${x < 0 ? '−' : '+'}${(Math.abs(x) * 100).toFixed(1)}%</span>`;
  };
  // What a scrap is worth in a craft, against selling it. Past -100% the
  // craft's steel costs more than its rolls sell for.
  const worth = (value, scrapPrice, unit = '') => `${money(value, 3)}${unit} ${versus(value, scrapPrice)}`;
  const andList = (xs) => xs.length > 1 ? `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}` : xs.join('');
  const listOf = (data) => Array.isArray(data) ? data : (data?.items || []);
  // Rolls' chances are summed, so every roll sold is 1 within rounding.
  const sellsAll = (o) => o.sellShare > 1 - 1e-9;
  const rarityName = (r, text = cap(r)) => `<span class="loot-rarity" style="color:${rarityColour(r)}">${text}</span>`;
  // The action a tile or readout settles on: filled when it is the one that beats selling.
  const verb = (text, go) => `<b class="loot-verb ${go ? 'loot-go' : 'loot-hold'}">${text}</b>`;
  // How fast something sells: the number sold a day, and a meter of it
  // against the market's fastest item. The meter is a square root, so the
  // slow sellers stay apart.
  const paceMeter = (perDay, title = 'sold a day on the whole market') => perDay ? `<span class="loot-pace" title="${count(perDay)} ${title}"><i><b style="width:${
    (Math.max(0.04, Math.min(1, Math.sqrt(perDay / market.fastest))) * 100).toFixed(0)}%"></b></i><small>${count(perDay)}</small></span>` : '<span class="loot-pace"></span>';
  // What a craft's sales a day stand for.
  const CRAFT_PACE = 'sold a day: the market\'s sales of the items this craft sells, each counted as often as the craft sells it';
  const warn = (text, title) => `<span class="loot-warn"${title ? ` title="${escapeHtml(title)}"` : ''}>⚠ ${text}</span>`;

  // The loaded market: { gear, items: { code: item }, grids, fastest (the
  // most any item sells a day), scrapPrice, steelPrice, cases: { code:
  // bookPrices }, at }.
  let market = null;
  // The question asked (MODES), and what the player typed, as text: each
  // case's count, and the prices that replace the market's (blank: none, or
  // the market's), those sold at and, with a b, those bought at. Then
  // rerolling, the rarity whose rolls are open (none when closed), the way
  // of buying in whose rolls are open (none to start with), and the roll
  // tapped.
  const view = { mode: 'own', typed: { case1: '', case2: '', scrap: '', steel: '', pcase1: '', pcase2: '', bscrap: '', bcase1: '', bcase2: '' },
                 reroll: true, rarity: null, closed: false, buyOpen: null, pick: null };
  let loadToken = 0;

  try {
    const saved = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
    if (saved && typeof saved.reroll === 'boolean') view.reroll = saved.reroll;
    if (MODES.some(([k]) => k === saved?.mode)) view.mode = saved.mode;
    for (const { code } of CASES) if (saved?.cases?.[code] >= 0 && saved.cases[code] !== null) view.typed[code] = String(saved.cases[code]);
  } catch { /* a blocked or broken store: the defaults stand */ }
  function remember() {
    const cases = Object.fromEntries(CASES.map(c => [c.code, typedNumber(c.code)]));
    try { localStorage.setItem(STORE_KEY, JSON.stringify({ reroll: view.reroll, mode: view.mode, cases })); } catch { /* not kept */ }
  }
  // A typed field as a number, null when blank or not one.
  function typedNumber(k) {
    const s = view.typed[k].trim(), v = s === '' ? NaN : Number(s.replace(/,/g, ''));
    return Number.isFinite(v) && v >= 0 ? v : null;
  }

  // --- Loading ---

  // Each item's last sales, a page at a time: every item's next page goes
  // in one batch, and a page that failed is asked for again in the next.
  // An item left unread fails the load: its rolls would pass for unsold.
  async function loadSales(items) {
    const rows = items.map(() => []), cursors = items.map(() => null), pages = items.map(() => 0);
    let open = items.map((_, i) => i);
    for (let round = 0; round < SALE_PAGES + SALE_RETRIES && open.length; round++) {
      const got = await trpcManyValues('transaction.getPaginatedTransactions', open.map(i => ({
        transactionType: 'itemMarket', itemCode: items[i].code, limit: PAGE, ...(cursors[i] ? { cursor: cursors[i] } : {}),
      })), { fresh: true });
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

  async function load({ fresh = false } = {}) {
    const token = ++loadToken;
    setStatus('');
    steps.reset();
    try {
      steps.setStep(1, 'active', { sub: 'The scrap, steel and case order books, and the gear a craft can make' });
      const [config, books] = await Promise.all([
        trpc('gameConfig.getGameConfig', {}, { retry: true }),
        trpcManyValues('tradingOrder.getTopOrders', ['scraps', 'steel', ...CASES.map(c => c.code)].map(itemCode => ({ itemCode })), { fresh }),
      ]);
      if (token !== loadToken) return;
      const gear = LC.gearOf(config);
      if (!gear.length) throw new Error("The game's item list names no craftable gear.");
      const scraps = LC.bookPrices(books[0]), steel = LC.bookPrices(books[1]);
      steps.setStep(1, 'done');

      const items = gear.flatMap(g => g.items);
      steps.setStep(2, 'active', { sub: `The last ${SALE_PAGES * PAGE} sales of each item` });
      const rows = await loadSales(items);
      if (token !== loadToken) return;
      const grids = {};
      const now = Date.now();
      items.forEach((item, i) => { grids[item.code] = LC.priceGrid(item, LC.salesOf(item, rows[i]), { now }); });
      steps.setStep(2, 'done', { count: `${items.length} items` });

      market = {
        gear, grids, items: Object.fromEntries(items.map(it => [it.code, it])),
        fastest: Math.max(1, ...items.map(it => grids[it.code]?.perDay || 0)),
        // Scraps are sold, so the highest buy order; steel is bought, so
        // the lowest sell order. An empty side leaves the price to type.
        scrapPrice: scraps.sell, steelPrice: steel.buy, at: new Date(now),
        // What a buyer pays for scraps: the lowest sell order.
        scrapBuy: scraps.buy,
        // A case is sold to the highest buy order, or bought to open at the
        // lowest sell order. Order-book trades carry no market tax.
        cases: Object.fromEntries(CASES.map((c, i) => [c.code, LC.bookPrices(books[2 + i])])),
      };
      steps.fadeOut(400);
      render();
    } catch (e) {
      if (token !== loadToken) return;
      steps.hide();
      setStatus(e.message, true);
      // A failed first load leaves a way to try again; a failed refresh
      // keeps the prices already shown.
      if (!market) $out.innerHTML = '<button type="button" class="loot-refresh" data-loot-refresh>Try again</button>';
      else render();
    }
  }

  // --- Figures ---

  const craftName = (o) => o.code ? `${cap(o.rarity)} ${itemName(market.items[o.code])}` : `Random ${cap(o.rarity)}`;
  const craftLabel = (o) => o.code ? `Craft ${itemName(market.items[o.code])}` : 'Craft Random';

  /**
   * Everything drawn, at the prices typed or the market's: { p, opts, top
   * (the craft to go for, null when selling scraps beats them all), worth
   * (of a scrap), paceOf (a craft's sales a day), groups (each rarity's
   * pick, then its crafts that pay about the same), cases }. Each case: its count
   * (0 when blank, the figures then for one case), price, opened value,
   * and plan. Null without a scrap or steel price.
   */
  function figures() {
    const p = { scrapPrice: typedNumber('scrap') ?? market.scrapPrice, steelPrice: typedNumber('steel') ?? market.steelPrice };
    if (!(p.scrapPrice > 0) || !(p.steelPrice > 0)) return null;
    const opts = LC.options({ gear: market.gear, grids: market.grids, ...p, reroll: view.reroll });
    const paces = new Map(opts.map(o => [o, LC.pace(o, market.items, market.grids)]));
    const paceOf = (o) => paces.get(o);
    const choice = LC.pick(opts, paceOf);
    const top = choice.value > p.scrapPrice ? choice : null;
    const worth = top ? top.value : p.scrapPrice;
    const groups = market.gear.map(g => {
      const mine = opts.filter(o => o.rarity === g.rarity), first = LC.pick(mine, paceOf);
      const near = mine.filter(o => o !== first && o.value >= mine[0].value - Math.abs(mine[0].value) * LC.NEAR);
      return [first, ...near.slice(0, NEAR_ROWS)];
    });
    const cases = CASES.map(c => {
      const book = market.cases[c.code], price = typedNumber('p' + c.code) ?? book.sell, n = Math.floor(typedNumber(c.code) ?? 0);
      const open = LC.openCase(c.code, { gear: market.gear, grids: market.grids, scrapWorth: worth });
      if (!(price > 0)) return { ...c, book, price: null, n, open };
      const plan = LC.casePlan(open, n || 1, price);
      return { ...c, book, price, n, open, plan, opens: plan.gain > 0 };
    });
    // The rolls open on the craft to go for.
    if (!market.gear.some(g => g.rarity === view.rarity)) view.rarity = (top || groups[groups.length - 1][0]).rarity;
    return { p, opts, top, worth, paceOf, groups, cases };
  }

  // The price from which an item of the rarity is worth selling: what its
  // scraps are worth in the best craft. One rule for any item held, crafted
  // or out of a case.
  const lineFor = (f, g) => g.scraps * f.worth;
  // What the squares and meters of a roll map stand for.
  const KEY = '<span class="loot-key"><span><i class="loot-sell"></i>Sell it</span><span><i></i>Dismantle</span><span><i class="loot-key-pace"></i>sold a day</span></span>';

  // --- Drawing ---

  // A typed count or price: text, so the caret survives a redraw.
  const field = (k, cls, label, placeholder, mode = 'numeric') =>
    `<input class="${cls}" data-loot-k="${k}" inputmode="${mode}" value="${escapeHtml(view.typed[k])}" placeholder="${placeholder ?? ''}" size="${
      Math.max(3, view.typed[k].length)}" aria-label="${label}">`;

  // The prices to type over: what loot sells at, or, buying in, what it is
  // bought at.
  function tickerRow() {
    const buying = view.mode === 'buy';
    const chip = (k, label, live) => `<label class="loot-chip">${label} ₿${field(k, '', `${label} price`, live, 'decimal')}</label>`;
    return `<div class="loot-ticker">
      ${buying ? chip('bscrap', 'Scrap', market.scrapBuy) : chip('scrap', 'Scrap', market.scrapPrice)}${chip('steel', 'Steel', market.steelPrice)}
      ${CASES.map(c => buying ? chip('b' + c.code, c.one, market.cases[c.code].buy) : chip('p' + c.code, c.one, market.cases[c.code].sell)).join('')}
      <label class="loot-chip loot-check" title="Dismantle the rolls below the line and craft again with their scraps"><input type="checkbox" data-loot-reroll ${view.reroll ? 'checked' : ''}> Re-craft weak rolls</label>
      <span class="loot-ticker-end">
        <button type="button" class="loot-refresh" data-loot-refresh title="Read the prices again">↻ ${market.at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</button>
        ${sectionHelp('How the Loot Advisor counts', helpText())}
      </span>
    </div>`;
  }

  // Two bars to compare, each { label, v, win }.
  function compareBars(rows) {
    const max = Math.max(...rows.map(r => r.v), 1e-9);
    return `<div class="loot-cmp">${rows.map(r => `<div class="loot-cmp-row ${r.win ? 'loot-win' : ''}"><span>${r.label}</span><i><b style="width:${
      (r.v / max * 100).toFixed(1)}%"></b></i><em>${sum(r.v)}</em></div>`).join('')}</div>`;
  }

  // Bars either side of selling: rows { label, sub, x (a fraction over
  // selling), pace (sales a day), value, attrs }. The scale follows the
  // rows that pay; one far worse fades off the edge. A row of `html` alone
  // is set between the bars as it is. `axis` names the two sides.
  function sideBars(rows, axis = '◂ worse · sell the scraps · better ▸') {
    const bars = rows.filter(r => !r.html);
    const scale = Math.min(Math.max(0.01, ...bars.map(r => Math.abs(r.x))), Math.max(0.08, 2.5 * Math.max(0, ...bars.map(r => r.x))));
    return `<div class="loot-side">${rows.map(r => r.html || `<button type="button" class="loot-side-row" ${r.attrs || ''}>
        <span class="loot-side-label">${r.label}<small>${r.sub}</small></span>
        <span class="loot-side-track"><b class="${r.x >= 0 ? 'loot-pos' : 'loot-neg'}${Math.abs(r.x) > scale ? ' loot-clip' : ''}" style="width:${
          (Math.min(1, Math.abs(r.x) / scale) * 50).toFixed(1)}%"></b></span>
        ${paceMeter(r.pace, CRAFT_PACE)}
        <span class="loot-side-val">${r.value}</span>
      </button>`).join('')}
      <div class="loot-side-axis"><span>${axis}</span><span>sold a day</span></div></div>`;
  }

  // A craft whose figure rests on thin prices: the warning names the items
  // that sold little in the last day.
  function thinPrices(o) {
    const thin = o.items.map(x => market.items[x.code]).filter(item => !market.grids[item.code] || market.grids[item.code].old);
    return thin.length ? ` ${warn('thin prices', `${andList(thin.map(itemName))} sold little in the last day: ${thin.length > 1 ? 'their prices rest' : 'its price rests'} on few or older sales.`)}` : '';
  }

  // Scraps: every rarity's craft to go for against selling, per scrap. A
  // rarity's row opens its rolls right under it: every item's chance and
  // what it pays when chosen, and the roll maps.
  function scrapPanel(f) {
    const { p, top, groups } = f;
    const open = view.closed ? null : view.rarity;
    const rows = groups.flatMap((group, gi) => {
      const g = market.gear[gi], isOpen = g.rarity === open;
      const random = f.opts.find(o => o.rarity === g.rarity && !o.code);
      // An open rarity always shows its random craft, to set the chosen items against.
      const list = isOpen && !group.includes(random) ? [...group, random] : group;
      const out = list.map((o, i) => {
        const tag = o === top ? ` <span class="loot-tag loot-tag-best" title="Within ${pct(LC.NEAR)} of the most money a scrap, and the fastest of those to sell">best</span>` : '';
        return {
          label: i ? `<span class="loot-near" title="${group.includes(o) ? 'Pays about the same as the craft above' : 'The random craft, to set the chosen items against'}">${
            group.includes(o) ? '≈' : '↳'}</span> ${rarityName(o.rarity)}${tag}` : `<span class="loot-chev">${isOpen ? '▾' : '▸'}</span>${rarityName(o.rarity)}${tag}`,
          sub: `${craftLabel(o)} · ${count(o.scraps)} scraps + ${o.steel} steel${thinPrices(o)}`,
          x: o.value / p.scrapPrice - 1, pace: f.paceOf(o),
          value: `${worth(o.value, p.scrapPrice)}<small>${money((o.value - p.scrapPrice) * o.scraps)} a craft</small>`,
          attrs: `data-loot-rarity="${o.rarity}" aria-expanded="${isOpen}"`,
        };
      });
      if (isOpen) out.push({ html: `<div class="loot-detail">
        <div class="loot-detail-head"><small>Crafted or out of a case · choosing an item: ${count(g.scraps)} scraps + ${g.steel * LC.CHOSEN_STEEL} steel a craft</small>${KEY}</div>
        ${mapsBlock(f, g)}</div>` });
      return out;
    });
    return `<section class="loot-panel">
      <div class="loot-panel-head">
        <h3>Scraps</h3>
        ${top ? `${verb('Craft', true)} <span class="loot-what">${rarityName(top.rarity, craftName(top))}</span>` : verb('Sell', false)}
        <span class="loot-figure">${money(top ? top.value : p.scrapPrice, 3)} <small>a scrap</small> ${top ? versus(top.value, p.scrapPrice) : ''}</span>
      </div>
      ${sideBars(rows)}
    </section>`;
  }

  // A case: sell or open, for the count typed (one case when blank).
  function caseTile(c, f) {
    const own = `<span class="loot-own">${field(c.code, 'loot-n', c.many, '0')} ${c.many}</span>`;
    if (c.price == null) return `<section class="loot-tile"><div class="loot-tile-head">${own}</div><div class="loot-none">No buy orders now. Type a ${c.one} price above.</div></section>`;
    const chips = [];
    if (c.opens) {
      chips.push(c.plan.listed >= 1 ? `Sell <b>~${count(c.plan.listed)}</b> drops` : `Sell <b>${pct(c.open.sellShare)}</b> of drops`,
                 `Dismantle the rest: <b>${c.n ? count(c.plan.scraps) : c.open.scraps.toFixed(1)}</b> scraps`);
      // The item most over what the market takes in a day.
      const deep = c.open.rarities.flatMap(r => market.gear.find(g => g.rarity === r.rarity).items.map(item => {
        const grid = market.grids[item.code];
        return { r, item, grid, listed: c.n * r.share * item.chance * LC.sellRule(item, grid, r.keep).share };
      })).filter(x => x.grid?.perDay && x.listed > DEPTH_SHARE * x.grid.perDay).sort((x, y) => y.listed / y.grid.perDay - x.listed / x.grid.perDay)[0];
      if (deep) chips.push(warn(`~${count(deep.listed)} ${cap(deep.r.rarity)} ${itemName(deep.item)} to sell, ${count(deep.grid.perDay)} sold a day`, 'Expect a slow sale or lower prices.'));
    } else {
      // Typed over, the price is the player's own; the market's is what the buy orders pay now.
      chips.push(`Sell ${c.price === c.book.sell ? 'now ' : ''}at <b>${money(c.price, 3)}</b>`);
      if (c.price === c.book.sell && c.book.buy > c.price * (1 + ASK_GAP)) chips.push(`or place a sell order at ${money(c.book.buy, 3)} ${versus(c.book.buy, c.price)}`);
      if (c.price === c.book.sell && c.n > c.book.bids) chips.push(warn(`buy orders take ${count(c.book.bids)}`, 'The rest wait for a buyer, or go for less.'));
    }
    if (c.book.buy > 0 && c.open.value > c.book.buy) chips.push(`<span title="A buy on the order book costs its price: market tax is charged on the item market only.">Buying more at ${money(c.book.buy, 3)} pays ${versus(c.open.value, c.book.buy)}</span>`);
    return `<section class="loot-tile">
      <div class="loot-tile-head">
        ${own}${verb(c.opens ? 'Open' : 'Sell', c.opens)}
        <span class="loot-figure">${sum(c.opens ? c.plan.open : c.plan.sell)}${c.n ? '' : ' <small>a case</small>'} ${c.opens ? versus(c.plan.open, c.plan.sell) : ''}</span>
      </div>
      ${compareBars([{ label: 'Open', v: c.plan.open, win: c.opens }, { label: 'Sell', v: c.plan.sell, win: !c.opens }])}
      ${c.n ? `<div class="loot-each">One ${c.one} opened averages <b>${money(c.open.value)}</b></div>` : ''}
      <ul class="loot-do">${chips.map(x => `<li>${x}</li>`).join('')}</ul>
    </section>`;
  }

  // One square per roll: filled when it is worth selling, brighter for a
  // higher price. A one-stat item's squares carry their value, on as many
  // rows as keep them wide enough to read; a weapon's second stat runs up
  // the side. The square tapped shows what to do with it, its roll and its
  // price on it, where the eye already is.
  function rollMap(item, line) {
    const grid = market.grids[item.code];
    if (!grid) return '<div class="loot-none">No recent sales: dismantle every roll.</div>';
    const max = Math.max(...grid.cells.map(c => c.price)), [a, b] = item.stats, n = a.hi - a.lo + 1;
    // `at` of `across`: the square's place in its row, which keeps the bubble inside the map.
    const cell = (c, at, across) => {
      const sell = c.price >= line, t = sell && max > line ? (c.price - line) / (max - line) : 0, key = `${item.code}:${c.roll.join(',')}`;
      const on = view.pick === key, side = at < across / 3 ? ' loot-tip-start' : at >= across * 2 / 3 ? ' loot-tip-end' : '';
      return `<button type="button" class="loot-cell${sell ? ' loot-sell' : ''}${on ? ` loot-on${side}` : ''}" style="--t:${t.toFixed(2)}" data-loot-roll="${key}"${
        on ? ` data-tip="${sell ? 'Sell it' : 'Dismantle'} · ${c.roll.join(' / ')} · ${money(c.price)}"` : ''} title="${
        c.roll.map((v, i) => `${statLabel(item.stats[i].key)} ${v}`).join(', ')}: ${money(c.price)}">${b ? '' : c.roll[0]}</button>`;
    };
    if (!b) {
      const lines = Math.ceil(n / MAP_ACROSS), across = Math.ceil(n / lines);
      const rows = Array.from({ length: lines }, (_, r) => grid.cells.slice(r * across, (r + 1) * across));
      return `<div class="loot-map" style="--n:${across}">${rows.map(row => `<div class="loot-map-row">${row.map((c, i) => cell(c, i, across)).join('')}</div>`).join('')}
        <div class="loot-map-axis loot-map-name"><span>${statLabel(a.key)}</span></div></div>`;
    }
    const nb = b.hi - b.lo + 1, rows = [];
    for (let v = b.hi; v >= b.lo; v--) {
      rows.push(`<div class="loot-map-row loot-map-y"><span>${v}</span>${Array.from({ length: n }, (_, i) => cell(grid.cells[i * nb + (v - b.lo)], i, n)).join('')}</div>`);
    }
    // Too many columns for gaps between them: the squares run together.
    return `<div class="loot-map${n > DENSE_MAP ? ' loot-dense' : ''}" style="--n:${n}">${rows.join('')}
      <div class="loot-map-axis"><span>${statLabel(b.key)} ↑ · ${a.lo}</span><span>${statLabel(a.key)} →</span><span>${a.hi}</span></div></div>`;
  }

  // An item the market prices poorly: nothing sold, or too little lately.
  // A mark only, its reason on hover: the heading stays on one line.
  const priceTag = (grid) => {
    const why = !grid ? 'No recent sales.' : grid.old ? `Few sales lately: priced on its last ${grid.samples} sales, over ${Math.max(1, Math.round(grid.days))} days.` : '';
    return why ? ` <span class="loot-warn" title="${why}">⚠</span>` : '';
  };

  // A rarity's items: each one's chance in a random craft or a case's drop,
  // what choosing it brings (`chosenFigure(option)`: for loot held, what a
  // scrap is worth in it), its roll map, and the roll tapped.
  function mapsBlock(f, g, chosenFigure) {
    const line = lineFor(f, g), mine = f.opts.filter(o => o.rarity === g.rarity);
    const goFor = f.groups[market.gear.indexOf(g)][0];
    const figure = chosenFigure || ((o) => `<b>${worth(o.value, f.p.scrapPrice, ' a scrap')}</b>${
      o === goFor && o.value > f.p.scrapPrice ? ` <span class="loot-tag loot-tag-best" title="The ${cap(g.rarity)} craft to go for">best</span>` : ''}`);
    const cards = g.items.map(item => {
      const grid = market.grids[item.code], chosen = mine.find(o => o.code === item.code);
      return `<div>
        <div class="loot-item-head"><span>${itemName(item)} <span class="loot-tag" title="How often a Craft Random, or a case's drop of this rarity, gives this item">${
          pct(item.chance)} chance</span>${priceTag(grid)}</span>${paceMeter(grid?.perDay)}</div>
        <div class="loot-item-own" title="Crafting this item by choice, at ${g.steel * LC.CHOSEN_STEEL} steel a craft">chosen ${figure(chosen)}</div>
        ${rollMap(item, line)}
      </div>`;
    });
    // The weapon first, then the armour in the game's order.
    const order = (item) => { const at = SLOTS.indexOf(item.slot); return at < 0 ? SLOTS.length : at; };
    const cardsOf = (weapon) => g.items.map((item, i) => ({ item, card: cards[i] })).filter(x => (x.item.slot === 'weapon') === weapon)
      .sort((x, y) => order(x.item) - order(y.item)).map(x => x.card).join('');
    const [code, roll] = (view.pick || '').split(':');
    const item = g.items.find(it => it.code === code), cell = item && market.grids[code]?.cells.find(c => c.roll.join(',') === roll);
    const list = cell && cell.price >= line;
    const read = cell
      ? `${verb(list ? 'Sell it' : 'Dismantle', list)} <strong>${list ? money(cell.price) : `${count(g.scraps)} scraps`}</strong>
        <span>${itemName(item)} · ${cell.roll.map((v, i) => `${statLabel(item.stats[i].key)} ${v}`).join(' · ')} · sells for ${money(cell.price)} · worth selling from ${money(line)}</span>`
      : `<span>Sell from <b>${money(line)}</b> · tap a roll for its price</span>`;
    return `<div class="loot-items"><div class="loot-weapon">${cardsOf(true)}</div><div class="loot-armour">${cardsOf(false)}</div></div>
      <div class="loot-read">${read}</div>`;
  }

  // --- Buying in ---

  /**
   * Every way to buy in, best return first: the scraps for each rarity's
   * crafts, at the lowest sell order or the price typed, and each case to
   * open. Each: { key and rarity (a craft's), label, needs, ret, profit,
   * unit, pace }.
   */
  function buyRoutes(f) {
    const steelPrice = f.p.steelPrice, scrapBuy = typedNumber('bscrap') ?? market.scrapBuy;
    const routes = [];
    for (const o of scrapBuy > 0 ? f.groups.flat() : []) {
      const b = LC.buyCraft(o, { scrapBuy, steelPrice }), pace = f.paceOf(o);
      routes.push({
        key: `${o.rarity}:${o.code || ''}`, rarity: o.rarity, label: rarityName(o.rarity, craftName(o)),
        needs: `${count(o.scraps)} scraps + ${count(b.steel / steelPrice)} steel · ${money(b.outlay)}${thinPrices(o)}`,
        ret: b.ret, profit: b.profit, unit: 'craft', pace,
      });
    }
    for (const c of f.cases) {
      const ask = typedNumber('b' + c.code) ?? c.book.buy;
      if (!(ask > 0)) continue;
      // The gear a case ends as is mostly its scraps crafted, so it sells at that craft's pace.
      const b = LC.buyCase(c.open, { ask, craft: f.top, steelPrice }), pace = f.top ? f.paceOf(f.top) : null;
      routes.push({
        label: `Open ${c.many}`, needs: `1 ${c.one} + ${(b.steel / steelPrice).toFixed(1)} steel · ${money(b.outlay)}`,
        ret: b.ret, profit: b.profit, unit: 'case', pace,
      });
    }
    return routes.sort((a, b) => b.ret - a.ret);
  }

  // Buying in: every way ranked by its return on everything spent. A craft
  // opens its rarity's items and rolls, as loot held does.
  function buyPanel(f) {
    const routes = buyRoutes(f), best = routes[0];
    if (!best) return '<section class="loot-panel"><div class="loot-none">Nothing is for sale now. Type a scrap or a case price above.</div></section>';
    const pays = best.ret > 0, scrapBuy = typedNumber('bscrap') ?? market.scrapBuy;
    const chosenFigure = (o) => `<b>${versus(1 + LC.buyCraft(o, { scrapBuy, steelPrice: f.p.steelPrice }).ret, 1)} return</b>`;
    const rows = routes.flatMap(r => {
      const open = r.key != null && r.key === view.buyOpen;
      const row = {
        label: `<span class="loot-chev">${r.key == null ? '' : open ? '▾' : '▸'}</span>${r.label}`, sub: r.needs, x: r.ret, pace: r.pace,
        value: `${versus(1 + r.ret, 1)}<small>${money(r.profit)} a ${r.unit}</small>`,
        attrs: r.key != null ? `data-loot-buy="${r.key}" aria-expanded="${open}"` : `data-loot-flat title="A drop's rolls are under its rarity's craft"`,
      };
      if (!open) return [row];
      const g = market.gear.find(x => x.rarity === r.rarity);
      return [row, { html: `<div class="loot-detail">
        <div class="loot-detail-head"><small>Choosing an item: ${count(g.scraps)} scraps + ${g.steel * LC.CHOSEN_STEEL} steel a craft</small>${KEY}</div>
        ${mapsBlock(f, g, chosenFigure)}</div>` }];
    });
    return `<section class="loot-panel">
      <div class="loot-panel-head">
        ${pays ? `${verb('Buy', true)} <span class="loot-what">${best.label}</span>` : verb('Hold', false)}
        <span class="loot-figure"><span class="loot-big">${versus(1 + best.ret, 1)}</span> <small>${money(best.profit)} a ${best.unit}</small></span>
      </div>
      ${sideBars(rows, '◂ loses · break even · gains ▸')}
    </section>`;
  }

  // The whole page is redrawn; a field being typed in keeps its caret.
  function render() {
    if (!market) return;
    const active = document.activeElement, key = active?.dataset?.lootK;
    const caret = key ? [active.selectionStart, active.selectionEnd] : null;
    const f = figures();
    const modes = `<div class="loot-seg loot-mode" role="group">${MODES.map(([k, label]) =>
      `<button type="button" data-loot-mode="${k}" aria-pressed="${view.mode === k}">${label}</button>`).join('')}</div>`;
    $out.innerHTML = modes + tickerRow() + (f
      ? view.mode === 'buy' ? buyPanel(f) : `${scrapPanel(f)}<div class="loot-tiles">${f.cases.map(c => caseTile(c, f)).join('')}</div>`
      : '<section class="loot-panel"><div class="loot-none">Type a scrap price and a steel price to compare.</div></section>');
    if (key) {
      const el = $out.querySelector(`[data-loot-k="${key}"]`);
      if (el) { el.focus(); el.setSelectionRange(caret[0], caret[1]); }
    }
  }

  // A case's drop odds in words, commonest first.
  function rarityOdds(code) {
    const shares = Object.entries(LC.caseShares(code)).sort((a, b) => b[1] - a[1]);
    return andList(shares.map(([r, s]) => `${chance(s)} ${r}`));
  }

  function helpText() {
    const g = market.gear.find(x => x.rarity === 'epic') || market.gear[0];
    const weapon = g.items.find(it => it.slot === 'weapon'), armour = g.items.find(it => it.slot !== 'weapon');
    return `<p><strong>A craft</strong> costs scraps and steel by rarity. Craft Random gives ${
        weapon && armour ? `the weapon ${pct(weapon.chance)} of the time and each armour piece ${pct(armour.chance)}` : 'one of the rarity\'s items'}.
      Choosing the item costs twice the steel. Each stat lands anywhere in its range with the same chance.</p>
      <p><strong>A roll's price</strong> is what rolls like it sold for in the last ${LC.RECENT_HOURS} hours, or in the item's newest
      ${LC.MIN_RECENT} sales when it sold fewer. A better roll is never priced below a worse one. You receive the price you ask; the buyer's tax is on top.</p>
      <p><strong>A scrap is worth</strong> the sales a craft brings in the long run, less the steel, per scrap. A new item dismantles for
      every scrap it cost, so a weak roll costs only its steel. Any item you hold, crafted or out of a case, is worth selling when it sells for more than
      its scraps are worth in the best craft (the scrap price when no craft beats selling).
      With re-crafting off, each scrap is crafted once and dismantled scraps are sold.</p>
      <p><strong>Sold a day</strong> is how many of an item the whole market sells; a craft's is that of the rolls it sells. Crafts worth
      within ${pct(LC.NEAR)} of each other pay the same as far as a day's prices can tell, so of those the one that sells fastest is the best.</p>
      <p><strong>A case</strong> opens into one gear item: a Case is ${rarityOdds('case1')}; an Elite Case ${rarityOdds('case2')}. The item and its roll
      are as a Craft Random's. A drop is treated like any item you hold. A case sells at the highest buy order. Opened, a case is worth the average over
      every drop.</p>
      <p><strong>Buying in</strong> ranks the ways to buy scraps or cases and come out ahead. The return is the profit over everything
      spent: the scraps or the case at the lowest sell order, and the steel, re-crafts included. What comes out is sold as it is for loot
      you hold.</p>
      <p>Everything is an average over many crafts or cases. A few of a high rarity can land well above or below it.</p>`;
  }

  // --- Wiring ---

  $out.addEventListener('input', e => {
    if (!market) return;
    const k = e.target.dataset.lootK;
    if (k) view.typed[k] = e.target.value;
    else if (e.target.matches('[data-loot-reroll]')) view.reroll = e.target.checked;
    else return;
    remember();
    render();
  });
  $out.addEventListener('click', e => {
    const hit = (sel) => e.target.closest(sel);
    if (hit('[data-loot-refresh]')) {
      hit('[data-loot-refresh]').disabled = true;
      load({ fresh: true });
      return;
    }
    if (!market) return;
    const mode = hit('[data-loot-mode]'), buy = hit('[data-loot-buy]');
    const roll = hit('[data-loot-roll]'), rarity = hit('[data-loot-rarity]');
    if (mode) {
      view.mode = mode.dataset.lootMode;
      view.pick = null;
      remember();
    }
    // A way of buying in opens its rolls; the open one's row closes them.
    else if (buy) {
      view.buyOpen = view.buyOpen === buy.dataset.lootBuy ? null : buy.dataset.lootBuy;
      view.pick = null;
    }
    else if (roll) view.pick = view.pick === roll.dataset.lootRoll ? null : roll.dataset.lootRoll;
    else if (rarity) {
      // A rarity's row opens its rolls; the open one's row closes them.
      const r = rarity.dataset.lootRarity;
      view.closed = r === view.rarity ? !view.closed : false;
      view.rarity = r;
      view.pick = null;
    }
    else return;
    render();
  });

  let started = false;
  return {
    // Loads the market once; the refresh button reads it again.
    activate() {
      if (started) return;
      started = true;
      load();
    },
  };
})();
