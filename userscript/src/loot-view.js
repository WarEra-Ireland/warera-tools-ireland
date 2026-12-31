/*
 *  LOOT ADVISOR, IN THE GAME
 *  What to do with the loot the player holds, beside their inventory: craft
 *  or sell the scraps, open or sell the cases, and for each item whether to
 *  sell or dismantle it. On the inventory page the same answers are marked
 *  on the game's own tiles, and in its craft window every rarity and every
 *  item carries what a scrap is worth crafted that way against sold. The
 *  market and the sums are LootMarket's, the same the site's Loot Advisor
 *  uses; the scraps, cases and items are the ones the game loaded for its
 *  own inventory page. Until the game has loaded them the figures are for
 *  one scrap and one case.
 */
const LootView = (() => {
  const LM = LootMarket;
  const CSS = `
    .held { font-size: 1.1rem; font-variant-numeric: tabular-nums; }
    .basis { font-size: .75rem; color: var(--muted); }
    .what { white-space: nowrap; ${GameLook.stroke} }
    .cmp { display: grid; grid-template-columns: auto 1fr auto; gap: 5px 8px; align-items: center; margin-top: 9px; font-variant-numeric: tabular-nums; }
    .cmp-row { display: contents; color: var(--muted); }
    .cmp-row b { display: block; height: 100%; border-radius: 99px; background: ${GameLook.bar('gray')}; }
    .cmp-row em { font-style: normal; text-align: right; }
    .cmp-row.win { color: var(--text); }
    .cmp-row.win b { background: ${GameLook.bar('green')}; }
    .rar { display: grid; grid-template-columns: auto minmax(48px, 1fr) 56px auto; gap: 6px 8px; align-items: center; margin-top: 11px; font-variant-numeric: tabular-nums; }
    .rar-head span { font-size: .75rem; color: var(--muted); white-space: nowrap; }
    .rar-head span:first-child { grid-column: 1 / 3; }
    .rar-head span:nth-child(2) { text-align: right; }
    .rar-row, .rar-head { display: contents; }
    .rar-name { line-height: 1.2; white-space: nowrap; }
    .rar-name small { display: block; font-size: .75rem; color: var(--muted); }
    .rar-track { position: relative; height: 8px; border-radius: 99px; background: rgb(0 0 0 / .5); }
    .rar-track::before { content: ""; position: absolute; left: 50%; top: -4px; bottom: -4px; width: 1px; background: var(--muted); }
    .rar-track b { position: absolute; top: 0; bottom: 0; min-width: 2px; }
    .rar-track .pos { left: 50%; border-radius: 0 99px 99px 0; background: ${GameLook.bar('gray')}; }
    .rar-track .neg { right: 50%; border-radius: 99px 0 0 99px; background: ${GameLook.bar('red')}; }
    .rar-row.win .pos { background: ${GameLook.bar('green')}; }
    .rar-track .cut.pos { border-radius: 0; -webkit-mask: linear-gradient(270deg, transparent, #000 16px); mask: linear-gradient(270deg, transparent, #000 16px); }
    .rar-track .cut.neg { border-radius: 0; -webkit-mask: linear-gradient(90deg, transparent, #000 16px); mask: linear-gradient(90deg, transparent, #000 16px); }
    .rar-pace { font-size: .75rem; color: var(--muted); text-align: right; line-height: 1.2; }
    .rar-pace i { display: block; height: 5px; margin-bottom: 2px; border-radius: 99px; background: rgb(0 0 0 / .5); overflow: hidden; }
    .rar-pace b { display: block; height: 100%; border-radius: 99px; background: ${GameLook.bar('gray')}; }
    .rar-pct { text-align: right; color: var(--muted); }
    .rar-row.win .rar-pct { color: var(--go); }
    .view:has(.rar) { container: loot / inline-size; }
    @container loot (max-width: 340px) {
      .sec-head { flex-wrap: wrap; gap: 4px 7px; }
      .sec-head .grow:has(+ .verb + .what) { flex-basis: 100%; height: 0; }
      .rar { grid-template-columns: auto minmax(20px, 1fr) 44px auto; column-gap: 5px; }
      .rar-head span { white-space: normal; }
      .rar-pct { font-size: .75rem; }
      .tags .tag { max-width: 100%; white-space: normal; }
    }
  `;

  const { itemName, sum } = LM;
  // What one way pays over selling, as a tag coloured by its sign.
  const versus = (value, base) => {
    const x = value / base - 1;
    return `<span class="tag ${x >= 0 ? 'up' : 'down'}">${x < 0 ? '−' : '+'}${(Math.abs(x) * 100).toFixed(1)}% over selling</span>`;
  };
  const verb = (text, go) => `<b class="verb ${go ? 'go' : 'hold'}">${text}</b>`;
  const rarity = (r, text) => `<span class="what" style="color:${rarityColour(r)}">${text}</span>`;
  // Two bars to compare, each { label, v, win }, their sums to `places`.
  const bars = (rows, places = 2) => {
    const max = Math.max(...rows.map(r => r.v), 1e-9);
    return `<div class="cmp">${rows.map(r => `<div class="cmp-row${r.win ? ' win' : ''}"><span>${r.label}</span><i class="track"><b style="width:${
      (Math.max(0, r.v) / max * 100).toFixed(1)}%"></b></i><em>${places === 2 ? sum(r.v) : money(r.v, places)}</em></div>`).join('')}</div>`;
  };

  let el = null, visible = false, market = null, loading = false, error = '', stepText = '';

  // --- What the game has loaded ---

  // The player's loot: { scraps, cases: { code: count }, gear (the items not
  // equipped) }, or null until the game has loaded their inventory.
  function holdings() {
    const inv = Player.inventory();
    if (!inv) return null;
    const basics = inv.items.basics || {}, held = (k) => Number.isFinite(basics[k]) ? basics[k] : 0;
    const equipped = Player.equipped();
    return {
      scraps: held('scraps'), cases: Object.fromEntries(LM.CASES.map(c => [c.code, held(c.code)])),
      gear: [...(inv.items.weapons || []), ...(inv.items.equipments || [])].filter(it => !equipped.has(it._id)),
    };
  }

  // The loot and its figures on the market read, worked out again only when
  // the market, the items held or those worn have changed: { own, f }, f
  // null without a market or without a scrap or steel price on it.
  let judgedOn = [], judgedAs = null;
  const basis = () => [market, Player.inventory()?.items, [...Player.equipped()].join()];
  const alike = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
  function judged() {
    const now = basis();
    if (!alike(now, judgedOn)) {
      const own = holdings();
      judgedOn = now;
      judgedAs = { own, f: market ? LM.figures(market, { cases: Object.fromEntries(LM.CASES.map(c => [c.code, { n: own?.cases[c.code] }])) }) : null };
    }
    return judgedAs;
  }

  // --- Loading ---

  async function load({ fresh = false } = {}) {
    loading = true;
    error = '';
    render();
    try {
      market = await LM.load({ fresh, step: (n, state, info) => { if (state === 'active') { stepText = info.sub; render(); } } });
    } catch (e) {
      error = e.message;
    }
    loading = false;
    render();
    remark();
  }

  // --- Drawing ---

  // A craft whose figure rests on thin prices.
  const thin = (o) => o.items.some(x => !market.grids[x.code] || market.grids[x.code].old)
    ? '<span class="tag warn" title="Some of this craft\'s items sold little in the last day: their prices rest on few or older sales.">⚠ thin prices</span>' : '';

  // What a craft is called: its item, or Random.
  const craftOf = (o) => o.code ? itemName(market.items[o.code]) : 'Random';

  // Every rarity's craft to go for, each as a bar either side of selling a
  // scrap, how fast what it sells goes, and what a scrap gains in it. The
  // scale follows the crafts that pay; one far worse fades off the edge.
  // A rarity the scraps held do not reach says how many it is short.
  function rarityRows(f, n) {
    const rows = f.groups.map(([o]) => ({ o, x: o.value / f.p.scrapPrice - 1, pace: f.paceOf(o) }));
    const scale = Math.min(Math.max(0.01, ...rows.map(r => Math.abs(r.x))), Math.max(0.08, 2.5 * Math.max(0, ...rows.map(r => r.x))));
    return `<div class="rar"><div class="rar-head"><span>A scrap crafted, against sold</span><span>sold a day</span><span></span></div>
      ${rows.map(({ o, x, pace }) => `<div class="rar-row${o === f.top ? ' win' : ''}">
        <span class="rar-name">${rarity(o.rarity, cap(o.rarity))}<small>${craftOf(o)}${n && n < o.scraps ? ` · <span class="warn">${count(o.scraps - n)} short</span>` : ''}</small></span>
        <span class="rar-track"><b class="${x >= 0 ? 'pos' : 'neg'}${Math.abs(x) > scale ? ' cut' : ''}" style="width:${(Math.min(1, Math.abs(x) / scale) * 50).toFixed(1)}%"></b></span>
        <span class="rar-pace" title="${pace ? `${count(pace)} sold a day on the whole market, of what this craft sells` : 'No sales a day known'}">${
          pace ? `<i><b style="width:${(Math.max(0.04, Math.min(1, Math.sqrt(pace / market.fastest))) * 100).toFixed(0)}%"></b></i>${count(pace)}` : '—'}</span>
        <span class="rar-pct">${CraftRules.percent(x)}</span>
      </div>`).join('')}</div>`;
  }

  // Scraps: the craft to go for against selling them, then every rarity's.
  // The sums are for the scraps held when they can be sold or make a craft;
  // held short of a craft, or not at all, they are for one scrap.
  function scrapSection(f, own) {
    const n = own?.scraps || 0, best = f.top || f.opts[0];
    const per = n && (!f.top || n >= best.scraps) ? n : 1;
    const name = best.code ? `${cap(best.rarity)} ${itemName(market.items[best.code])}` : `Random ${cap(best.rarity)}`;
    const crafts = Math.floor(n / best.scraps);
    return `<section class="sec">
      <div class="sec-head"><h3>Scraps</h3>${n ? `<span class="held">${count(n)}</span>` : ''}${per === 1 ? '<span class="basis">per scrap</span>' : ''}<span class="grow"></span>
        ${f.top ? `${verb('Craft', true)} ${rarity(best.rarity, name)}` : verb('Sell', false)}</div>
      ${bars([{ label: `Craft ${f.top ? '' : name}`, v: best.value * per, win: !!f.top }, { label: 'Sell', v: f.p.scrapPrice * per, win: !f.top }], per === 1 ? 3 : 2)}
      <div class="tags">${f.top ? versus(best.value, f.p.scrapPrice) : ''}
        <span class="tag">${count(best.scraps)} scraps + ${best.steel} steel a craft</span>
        ${f.top && n ? `<span class="tag">${crafts ? `${count(crafts)} craft${crafts > 1 ? 's' : ''} held` : `${count(best.scraps - n)} scraps short`}</span>` : ''}${f.top ? thin(best) : ''}</div>
      ${rarityRows(f, n)}
    </section>`;
  }

  // A case: open or sell, for the cases held or, with none, for one.
  function caseSection(c) {
    const head = `<h3>${c.many}</h3>${c.n ? `<span class="held">${count(c.n)}</span>` : '<span class="basis">per case</span>'}<span class="grow"></span>`;
    if (c.price == null) return `<section class="sec"><div class="sec-head">${head}</div><div class="sub">No buy orders now.</div></section>`;
    return `<section class="sec">
      <div class="sec-head">${head}${verb(c.opens ? 'Open' : 'Sell', c.opens)}</div>
      ${bars([{ label: 'Open', v: c.plan.open, win: c.opens }, { label: 'Sell', v: c.plan.sell, win: !c.opens }])}
      ${c.opens ? `<div class="tags">${versus(c.plan.open, c.plan.sell)}</div>` : ''}
    </section>`;
  }

  // Individual recommendations stay on the inventory tiles.
  function gearSection(f, own) {
    if (!own) return '<p class="note">Your scraps, cases and items show here once the game has loaded your inventory.</p>';
    const rows = own.gear.map(record => LM.held(market, f, record)).filter(Boolean);
    if (!rows.length) return '';
    const sells = rows.filter(r => r.sell), scrapped = rows.filter(r => !r.sell && !r.worn);
    const worn = rows.length - sells.length - scrapped.length;
    return `<section class="sec">
      <div class="sec-head"><h3>Items</h3><span class="held">${count(rows.length)}</span></div>
      <div class="tags">${sells.length ? `<span class="tag up">Sell ${count(sells.length)} · ${sum(sells.reduce((s, r) => s + r.price, 0))}</span>` : ''}
        ${scrapped.length ? `<span class="tag">Dismantle ${count(scrapped.length)} · ${count(scrapped.reduce((s, r) => s + r.gear.scraps, 0))} scraps</span>` : ''}
        ${worn ? `<span class="tag">Worn ${count(worn)} · no price</span>` : ''}</div>
    </section>`;
  }

  function render() {
    if (!el || !visible) return;
    const who = Player.gate();
    if (!who.ok) { el.innerHTML = `<p class="note">${escapeHtml(who.wait || who.message)}</p>`; return; }
    if (!market && !loading && !error) { load(); return; }
    if (!market) {
      el.innerHTML = loading ? `<div class="steps"><i class="on"><b></b></i></div><p class="note">${escapeHtml(stepText || 'Reading the market')}</p>`
        : `<p class="note warn">${escapeHtml(error)}</p><div class="status"><button type="button" class="key" data-refresh>Try again</button></div>`;
      return;
    }
    const { own, f } = judged();
    const loaded = Player.inventory()?.at;
    const stamp = `Prices at ${Figures.time(market.at)}${loaded ? ` · inventory at ${Figures.time(loaded)}` : ''}`;
    el.innerHTML = `<div class="status"><span>${loading ? 'Reading the prices again…' : error ? `<span class="warn">${escapeHtml(error)}</span>` : stamp}</span>
        <button type="button" class="key" data-refresh ${loading ? 'disabled' : ''} title="Read the prices again">↻</button></div>
      ${f ? scrapSection(f, own) + f.cases.map(caseSection).join('') + gearSection(f, own)
          : '<p class="note">Nobody is buying scraps or selling steel now, so there is nothing to compare.</p>'}`;
  }

  // --- On the game's own tiles ---

  // The page that is the player's own inventory, by its address, as last told: on any other nothing is marked.
  let inventoryPage = null;
  const onInventory = () => inventoryPage != null && inventoryPage === location.pathname;

  // An item held against the market (LootMarket.held), looked up once: the
  // tiles are gone through at every update of the page.
  let judgedItems = new Map(), judgedBy = null;
  function judgeItem(f, record) {
    if (judgedBy !== f) { judgedBy = f; judgedItems = new Map(); }
    const key = `${record._id} ${record.state}/${record.maxState}`;
    if (!judgedItems.has(key)) judgedItems.set(key, LM.held(market, f, record));
    return judgedItems.get(key);
  }

  // The mark for a tile, or none: scraps and a case by their code, a
  // weapon or a piece of equipment by the item the tile itself carries.
  // That item is the one the game shows now, so a tile is judged rightly
  // even when the game has changed its inventory since the script last
  // heard it loaded. An equipped item gets no mark, nor one with no price
  // to judge it by (worn down, say).
  function tileMarks({ f }) {
    const byCode = new Map([['scraps', { action: f.top ? 'Craft' : 'Sell' }]]), equipped = Player.equipped();
    for (const c of f.cases) if (c.price != null) byCode.set(c.code, { action: c.opens ? 'Open' : 'Sell' });
    return (tile) => {
      if (!tile.record) return byCode.get(tile.code) ?? null;
      const item = tile.equipped || equipped.has(tile.id) ? null : judgeItem(f, tile.record);
      if (!item || item.worn) return null;
      return { action: item.sell ? 'Sell' : 'Dismantle' };
    };
  }

  // The line under the craft window's items: what its marks' figures are,
  // then, when no craft beats selling, that the scraps are to be sold, or
  // how many scraps the craft to go for is short of, and why it is not the
  // one with the highest figure when it isn't.
  function craftLegend(f, own) {
    const short = f.top && own?.scraps > 0 ? f.top.scraps - own.scraps : 0, more = CraftRules.outdone(f);
    return `<span>% a scrap crafted, against sold at ${money(f.p.scrapPrice, 3)}</span>`
      + (f.top ? '' : `<span style="${GameLook.badge('gray', true)}">Sell</span><span>the scraps: no craft pays more</span>`)
      + (short > 0 ? `<span style="${GameLook.badge('amber')}">${count(short)} scraps short of ${cap(f.top.rarity)}</span>` : '')
      + (more ? `<span style="flex-basis:100%">${cap(f.top.rarity)} ${craftOf(f.top)}: about the same as ${more.rarity === f.top.rarity ? '' : `${cap(more.rarity)} `}${craftOf(more)}, sells faster</span>` : '');
  }

  // The craft window's marks, and those on the tiles, while the page is the
  // player's inventory and the tool is theirs to use. In the craft window a
  // tile that stands for a craft carries that craft's figure; an item just
  // crafted there is judged as any item held.
  const ready = () => onInventory() && Player.gate().ok === true && !!judged().f;
  const craftMarks = CraftWindow.keep(() => { if (!ready()) return null; const { f, own } = judged(); return { figures: f, legend: craftLegend(f, own) }; });
  const itemMarks = ItemTiles.keep({ ready, judge(tiles) {
    const markFor = tileMarks(judged()), { options } = CraftRules.marks(judged().f);
    return tiles.map(tile => {
      const listed = tile.record ? null : CraftWindow.listing(tile.box);
      if (!listed) return markFor(tile);
      const m = options[listed]?.[tile.code];
      return m ? { text: CraftRules.percent(m.x), go: m.go } : null;
    });
  } });
  const remark = () => { craftMarks.changed(); itemMarks.changed(); };

  GameData.want('inventory.getMyInventory');
  // Another's inventory is asked for by its owner: only the player's own has none.
  GameData.want('inventory.getById', input => !!input && typeof input === 'object' && !Object.keys(input).length);
  // Most of what the game changes by itself, a hit's damage say, leaves the loot as it was.
  GameData.onChange((names, answers) => { if (!alike(basis(), judgedOn)) remark(); else if (answers.every(a => a.inPlace)) return; render(); });
  Player.onGate(() => { render(); remark(); });

  return {
    name: 'loot', title: 'Loot Advisor', href: '#loot', css: CSS,
    mount(node) {
      el = node;
      el.addEventListener('click', e => { if (e.target.closest('[data-refresh]')) load({ fresh: true }); });
    },
    shown() { visible = true; render(); },
    hidden() { visible = false; },
    /**
     * Told, again and again, whether the game's page is the player's own
     * inventory: there the market is read without the drawer being opened,
     * and the tiles the game draws are marked.
     */
    beside(inventory) {
      const page = inventory ? location.pathname : null;
      if (page !== inventoryPage) { inventoryPage = page; remark(); }
      if (inventory && Player.gate().ok && !market && !loading && !error) load();
    },
  };
})();
