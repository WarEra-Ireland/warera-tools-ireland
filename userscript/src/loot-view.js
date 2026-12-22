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
  const STAT_LABEL = { attack: 'Attack', criticalChance: 'Critical chance', criticalDamages: 'Critical damage',
                       armor: 'Armor', dodge: 'Dodge', precision: 'Precision' };
  const CSS = `
    .lt-bar { display: flex; align-items: center; gap: 8px; padding: 0 4px; font-size: .75rem; color: var(--muted); }
    .lt-bar button { margin-left: auto; padding: 0 8px; }
    .held { font-size: 1.1rem; font-variant-numeric: tabular-nums; }
    .basis { font-size: .75rem; color: var(--muted); }
    .what { white-space: nowrap; ${GameLook.stroke} }
    .cmp { display: grid; grid-template-columns: auto 1fr auto; gap: 5px 8px; align-items: center; margin-top: 9px; font-variant-numeric: tabular-nums; }
    .cmp-row { display: contents; color: var(--muted); }
    .cmp-row i { display: block; height: 8px; border-radius: 99px; background: rgb(0 0 0 / .5); overflow: hidden; }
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
    .items { margin: 9px 0 0; padding: 0; list-style: none; }
    .items li { display: grid; grid-template-columns: 1fr auto 78px 72px; gap: 8px; align-items: center; padding: 4px 0; border-top: 1px solid var(--line);
      font-variant-numeric: tabular-nums; }
    .it-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; ${GameLook.stroke} }
    .it-roll { font-size: .75rem; color: var(--muted); white-space: nowrap; }
    .it-val { text-align: right; white-space: nowrap; }
    .it-val small { color: var(--muted); font-size: .75rem; }
    .load { padding: 10px 4px; font-size: .75rem; color: var(--muted); }
    .load i { display: block; height: 6px; margin-bottom: 8px; border-radius: 99px; background: rgb(0 0 0 / .5); overflow: hidden; }
    .load b { display: block; width: 35%; height: 100%; border-radius: 99px; background: ${GameLook.bar('green')}; animation: lt-slide 1.1s ease-in-out infinite alternate; }
    @keyframes lt-slide { from { transform: translateX(0); } to { transform: translateX(186%); } }
    @media (prefers-reduced-motion: reduce) { .load b { animation: none; width: 100%; opacity: .5; } }
  `;

  const cap = (x) => x ? x[0].toUpperCase() + x.slice(1) : x;
  const itemName = (item) => escapeHtml(cap(item.slot === 'weapon' ? item.code : item.slot));
  const money = (x, d = 2) => x == null ? '—' : `${x < 0 ? '−' : ''}₿${Math.abs(x).toLocaleString('en', { minimumFractionDigits: d, maximumFractionDigits: d })}`;
  // A sum of money: whole from a thousand up.
  const sum = (x) => money(x, Math.abs(x) >= 1000 ? 0 : 2);
  const count = (x) => Math.round(x).toLocaleString('en');
  // One value over the one it is compared with, as a tag coloured by its sign.
  const versus = (value, base, over) => {
    const x = value / base - 1;
    return `<span class="tag ${x >= 0 ? 'up' : 'down'}">${x < 0 ? '−' : '+'}${(Math.abs(x) * 100).toFixed(1)}% ${over}</span>`;
  };
  const verb = (text, go) => `<b class="verb ${go ? 'go' : 'hold'}">${text}</b>`;
  const rarity = (r, text) => `<span class="what" style="color:${rarityColour(r)}">${text}</span>`;
  // Two bars to compare, each { label, v, win }, their sums to `places`.
  const bars = (rows, places = 2) => {
    const max = Math.max(...rows.map(r => r.v), 1e-9);
    return `<div class="cmp">${rows.map(r => `<div class="cmp-row${r.win ? ' win' : ''}"><span>${r.label}</span><i><b style="width:${
      (Math.max(0, r.v) / max * 100).toFixed(1)}%"></b></i><em>${places === 2 ? sum(r.v) : money(r.v, places)}</em></div>`).join('')}</div>`;
  };

  let el = null, visible = false, market = null, loading = false, error = '', stepText = '', loadToken = 0;

  // --- What the game has loaded ---

  // The player's inventory as the game last loaded it. The game asks for it
  // two ways: on every page as the inventory with no owner named, and by
  // name in its dismantle window.
  const INVENTORY = ['inventory.getById', 'inventory.getMyInventory'];
  const ownInventory = () => INVENTORY.map(name => ({ data: GameData.get(name), at: GameData.at(name) }))
    .filter(x => x.data?.items).sort((a, b) => b.at - a.at)[0]?.data;

  // The player's loot: { scraps, cases: { code: count }, gear (the items not
  // equipped) }, or null until the game has loaded their inventory.
  function holdings() {
    const inv = ownInventory();
    if (!inv) return null;
    const basics = inv.items.basics || {}, held = (k) => Number.isFinite(basics[k]) ? basics[k] : 0;
    const equipped = Player.equipped();
    return {
      scraps: held('scraps'), cases: Object.fromEntries(LM.CASES.map(c => [c.code, held(c.code)])),
      gear: [...(inv.items.weapons || []), ...(inv.items.equipments || [])].filter(it => !equipped.has(it._id)),
    };
  }

  // The loot and its figures on the market read, worked out again only when
  // the market or what the game loaded has changed: { own, f }, f null
  // without a market or without a scrap or steel price on it.
  let judgedAt = '', judgedAs = null;
  function judged() {
    const now = [market?.at.getTime(), ...INVENTORY.map(GameData.at), GameData.at('user.getMe'), GameData.at('inventory.equippedItems')].join('|');
    if (now !== judgedAt) {
      const own = holdings();
      judgedAt = now;
      judgedAs = { own, f: market ? LM.figures(market, { cases: Object.fromEntries(LM.CASES.map(c => [c.code, { n: own?.cases[c.code] }])) }) : null };
    }
    return judgedAs;
  }

  const gate = Player.gate;

  // --- Loading ---

  async function load({ fresh = false } = {}) {
    const token = ++loadToken;
    loading = true;
    error = '';
    render();
    try {
      const read = await LM.load({ fresh, step: (n, state, info) => { if (token === loadToken && state === 'active') { stepText = info?.sub || ''; render(); } } });
      if (token !== loadToken) return;
      market = read;
    } catch (e) {
      if (token !== loadToken) return;
      error = e.message;
    }
    loading = false;
    render();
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
      <div class="tags">${f.top ? versus(best.value, f.p.scrapPrice, 'over selling') : ''}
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
      ${c.opens ? `<div class="tags">${versus(c.plan.open, c.plan.sell, 'over selling')}</div>` : ''}
    </section>`;
  }

  // The items held and not worn: each one to sell or to dismantle, the ones
  // to sell first.
  function gearSection(f, own) {
    if (!own) return '<p class="note">Your scraps, cases and items show here once the game has loaded your inventory.</p>';
    const rows = own.gear.map(record => LM.held(market, f, record)).filter(Boolean);
    if (!rows.length) return '';
    const rank = (r) => r.sell ? 0 : r.worn ? 2 : 1, tier = (r) => market.gear.indexOf(r.gear);
    rows.sort((a, b) => rank(a) - rank(b) || (a.sell ? b.price - a.price : tier(b) - tier(a)));
    const sells = rows.filter(r => r.sell), scrapped = rows.filter(r => !r.sell && !r.worn);
    const line = (r) => {
      const roll = r.roll.join(' / '), stats = r.roll.map((v, i) => `${STAT_LABEL[r.item.stats[i].key] || cap(r.item.stats[i].key)} ${v}`).join(', ');
      const title = r.worn ? `${stats}: worn, so no price (sales are read at full condition)`
        : r.price == null ? `${stats}: no recent sales`
        : `${stats}: sells for ${money(r.price)}, worth selling from ${money(r.line)}`;
      return `<li title="${escapeHtml(title)}"><span class="it-name" style="color:${rarityColour(r.gear.rarity)}">${cap(r.gear.rarity)} ${itemName(r.item)}</span><span class="it-roll">${roll}</span>
        ${r.worn ? '<span class="tag">worn</span><span class="it-val"><small>no price</small></span>'
          : r.sell ? `${verb('Sell', true)}<span class="it-val">${money(r.price)}</span>`
          : `${verb('Dismantle', false)}<span class="it-val">${count(r.gear.scraps)} <small>scraps</small></span>`}</li>`;
    };
    return `<section class="sec">
      <div class="sec-head"><h3>Items</h3><span class="held">${count(rows.length)}</span></div>
      <div class="tags">${sells.length ? `<span class="tag up">Sell ${count(sells.length)} · ${sum(sells.reduce((s, r) => s + r.price, 0))}</span>` : ''}
        ${scrapped.length ? `<span class="tag">Dismantle ${count(scrapped.length)} · ${count(scrapped.reduce((s, r) => s + r.gear.scraps, 0))} scraps</span>` : ''}</div>
      <ul class="items">${rows.map(line).join('')}</ul>
    </section>`;
  }

  function render() {
    if (!el || !visible) return;
    const who = gate();
    if (who.wait) { el.innerHTML = '<p class="note">Waiting for the game to load your profile. Reload the page if this stays.</p>'; return; }
    if (!who.ok) { el.innerHTML = `<p class="note">${escapeHtml(who.message)}</p>`; return; }
    if (!market && !loading && !error) { load(); return; }
    if (!market) {
      el.innerHTML = loading ? `<div class="load"><i><b></b></i>${escapeHtml(stepText || 'Reading the market')}</div>`
        : `<p class="note warn">${escapeHtml(error)}</p><div class="lt-bar"><button type="button" class="key" data-refresh>Try again</button></div>`;
      return;
    }
    const { own, f } = judged();
    const time = market.at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const loaded = Math.max(...INVENTORY.map(name => GameData.at(name) || 0));
    const stamp = `Prices at ${time}${loaded ? ` · inventory at ${new Date(loaded).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : ''}`;
    el.innerHTML = `<div class="lt-bar"><span>${loading ? 'Reading the prices again…' : error ? `<span class="warn">${escapeHtml(error)}</span>` : stamp}</span>
        <button type="button" class="key" data-refresh ${loading ? 'disabled' : ''} title="Read the prices again">↻</button></div>
      ${f ? scrapSection(f, own) + f.cases.map(caseSection).join('') + gearSection(f, own)
          : '<p class="note">Nobody is buying scraps or selling steel now, so there is nothing to compare.</p>'}`;
  }

  // --- On the game's own tiles ---

  // Whether the page is the player's inventory, and whether it carries marks.
  let onInventory = false, marked = false;

  // The mark for a tile, or none: scraps and a case by their code, a
  // weapon or a piece of equipment by the item the tile itself carries.
  // That item is the one the game shows now, so a tile is judged rightly
  // even when the game has changed its inventory since the script last
  // heard it loaded. An equipped item gets no mark, nor one with no price
  // to judge it by (worn down, say). Null with nothing to go by yet.
  function tileMarks() {
    const { f } = judged();
    if (!f) return null;
    const byCode = new Map([['scraps', { action: f.top ? 'Craft' : 'Sell' }]]), equipped = Player.equipped();
    for (const c of f.cases) if (c.price != null) byCode.set(c.code, { action: c.opens ? 'Open' : 'Sell' });
    return (tile) => {
      if (!tile.record) return byCode.get(tile.code);
      const item = tile.equipped || equipped.has(tile.id) ? null : LM.held(market, f, tile.record);
      if (!item || item.worn) return undefined;
      return { action: item.sell ? 'Sell' : 'Dismantle' };
    };
  }

  // The line under the craft window's items: what its marks' figures are,
  // then, when no craft beats selling, that the scraps are to be sold, or
  // how many scraps the craft to go for is short of.
  function craftLegend(f, own) {
    const short = f.top && own?.scraps > 0 ? f.top.scraps - own.scraps : 0;
    return `<span>% a scrap crafted, against sold at ${money(f.p.scrapPrice, 3)}</span>`
      + (f.top ? '' : `<span style="${GameLook.badge('gray', true)}">Sell</span><span>the scraps: no craft pays more</span>`)
      + (short > 0 ? `<span style="${GameLook.badge('amber')}">${count(short)} scraps short of ${cap(f.top.rarity)}</span>` : '');
  }

  // Marks the tiles drawn now and, when the game has it open, its craft
  // window, or takes the marks off when the page is not the player's
  // inventory or the tool is not theirs to use. In the craft window a tile
  // that stands for a craft carries that craft's figure; an item just
  // crafted there is judged as any item held.
  function markTiles() {
    const markFor = onInventory && gate().ok ? tileMarks() : null;
    if (!markFor) {
      if (marked) { ItemTiles.clear(); CraftWindow.clear(); }
      marked = false;
      return;
    }
    const craft = CraftWindow.look(), { f, own } = judged(), rules = craft ? CraftRules.marks(f) : null;
    const craftMark = (tile) => {
      const m = rules.options[craft.shown]?.[tile.code];
      return m ? { text: CraftRules.percent(m.x), go: m.go } : undefined;
    };
    for (const tile of ItemTiles.all()) ItemTiles.mark(tile.box, craft && !tile.record && craft.dialog.contains(tile.box) ? craftMark(tile) : markFor(tile));
    if (craft) CraftWindow.mark(craft, rules, craftLegend(f, own));
    marked = true;
  }

  GameData.want('inventory.getMyInventory');
  // Another's inventory is asked for by its owner: only the player's own has none.
  GameData.want('inventory.getById', input => !!input && typeof input === 'object' && !Object.keys(input).length);
  GameData.onChange(render);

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
     * and the tiles the game has drawn since the last call are marked.
     */
    beside(inventory) {
      onInventory = inventory;
      if (inventory && gate().ok && !market && !loading && !error) load();
      markTiles();
    },
  };
})();
