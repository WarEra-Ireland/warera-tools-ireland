/*
 *  DAMAGE RIGHT NOW, ON A PROFILE
 *  What the player on a profile, one's own too, could still do in what they wear, in the
 *  best they own and in gear they could buy, as bars, up to all they own
 *  with every coin they have put into more. Builds that cost more than
 *  their coins are drawn apart, under a line. In a pill's debuff each bar
 *  goes on to what they could do once it ends. With no health or food left
 *  for a hit, the bars are what they could do once both are full again.
 *
 *  The bars are DamageRules'. This module reads what they need from the
 *  tools' server (the gear worn, the player's gear transactions, what gear
 *  has sold for) and draws them. Prices are from past sales, never from the
 *  equipment for sale.
 *
 *  It starts folded on every profile, as a bar to go under the player's
 *  health and food: the damage in what they wear, filled up to the most
 *  they can do. Until it is opened that is an estimate, from the gear they
 *  wear, what all their gear is worth and what gear sells for. Their gear transactions are read once it
 *  is opened.
 */
const DamageView = (() => {
  // A player's gear and the market's prices are read again after this long.
  const GEAR_MS = 5 * 60_000, GOODS_MS = 30 * 60_000;
  // The part of their other gear's worth an estimate counts as more of what
  // they wear: at a quarter it came closest to what 76 players' transactions
  // showed: eight in ten within about a sixth, where with none it is a third too low.
  const LIKE_WORN = 0.25;
  const PAGES = 8, PAGE = 100, SALES = 60;
  // An estimate that failed is tried again after this long.
  const AGAIN_MS = 60_000;
  // Where the market's prices are kept, for a page opened anew.
  const KEPT = 'gear-prices-v1';

  const esc = escapeHtml, short = DamageRules.short;
  const coins = (x) => `₿${count(x)}`;
  const CSS = `
    :host { ${GameLook.vars} display: block; width: min(420px, 100%); margin: 8px auto 0; flex-shrink: 0; text-align: left; letter-spacing: normal; text-transform: none; }
    * { box-sizing: border-box; }
    .box { padding: 0 10px; background: var(--card); border: 1px solid var(--line); border-radius: 6px; color: var(--text); font-size: 12px; line-height: 1.4;
      font-weight: var(--app-font-weight, 600); font-variant-numeric: tabular-nums; }
    button { font: inherit; color: inherit; cursor: pointer; }
    button:focus-visible { outline: 2px solid var(--focus); outline-offset: 1px; }
    .box > :first-child { margin-top: 8px; }
    .retry { ${GameLook.key} padding: 3px 9px; }
    .key { display: flex; flex-wrap: wrap; gap: 2px 12px; padding-bottom: 8px; font-size: 11px; color: var(--muted); }
    .key i { display: inline-block; width: 9px; height: 9px; margin-right: 4px; border-radius: 2px; }
    .means { display: grid; grid-template-columns: repeat(3, 1fr); gap: 5px; padding-bottom: 8px; }
    .means div { padding: 5px 7px; background: var(--page); border-radius: 5px; font-size: 11px; line-height: 1.3; color: var(--muted); }
    .means b { display: block; font-size: 13px; font-weight: inherit; color: #E4EEF0; }
    .build { padding: 7px 0; border-top: 1px solid var(--line); }
    .line { display: flex; justify-content: space-between; gap: 8px; }
    .line > :last-child { text-align: right; white-space: nowrap; }
    .name { color: #E4EEF0; }
    .under { font-size: 11px; color: var(--muted); }
    .under b { font-size: 13px; font-weight: inherit; color: #E4EEF0; white-space: nowrap; }
    .free { color: var(--go); } .pay { color: var(--warn); }
    .kit { display: flex; align-items: center; gap: 3px; margin-top: 4px; font-size: 11px; color: var(--muted); }
    .kit span { position: relative; width: 25px; height: 25px; border-radius: 4px; background: var(--field); }
    .kit img { display: block; width: 100%; height: 100%; padding: 2px; object-fit: contain; }
    .kit b { position: absolute; right: 1px; bottom: -1px; font-size: 10px; line-height: 1.2; font-weight: inherit; color: #fff; text-shadow: 0 0 2px #000, 0 0 2px #000, 1px 1px 0 #000; }
    .kit em { margin-left: 3px; font-style: normal; }
    .bar { display: flex; gap: 2px; height: 11px; margin: 5px 0 3px; }
    .bar i { height: 100%; } .bar i:last-child { border-radius: 0 3px 3px 0; }
    .bar { position: relative; }
    .now { background: #F0A35E; } .later { background: repeating-linear-gradient(135deg, #A8652F 0 3px, #6F4522 3px 6px); }
    .bar .plain { position: absolute; top: -2px; bottom: -2px; width: 2px; height: auto; border-radius: 0; background: #E4EEF0; box-shadow: 0 0 0 1px var(--card); }
    .key .plain { width: 2px; height: 11px; border-radius: 0; background: #E4EEF0; vertical-align: -2px; }
    .cut { display: flex; align-items: center; gap: 8px; padding-top: 8px; border-top: 1px solid var(--line); font-size: 11px; color: var(--warn); }
    .cut::after { content: ""; flex: 1; border-top: 1px dashed #6E5521; }
    .cut + .build, .over + .over { border: 0; } .over { padding: 5px 0; } .over .name { color: var(--text); }
    .note { padding: 7px 0; border-top: 1px solid var(--line); font-size: 11px; color: var(--muted); }
    .note:first-child { border: 0; margin: 0; }
  `;
  // The bar's children take no presses, so that one is never lost to a redraw under it.
  const BAR_CSS = `
    :host { ${GameLook.vars} display: block; flex: 1 0 100%; min-width: 0; pointer-events: auto; text-align: left; letter-spacing: normal; text-transform: none; }
    button { position: relative; display: block; box-sizing: border-box; width: 100%; height: 28px; padding: 0; overflow: hidden; background: var(--field); border: 0; border-radius: 4px; cursor: pointer;
      color: #fff; font: inherit; font-size: 12px; line-height: 1; font-weight: var(--app-font-weight, 600); font-variant-numeric: tabular-nums; }
    button:focus-visible { outline: 2px solid var(--focus); outline-offset: 1px; }
    button * { pointer-events: none; }
    i { position: absolute; inset: 0 auto 0 0; }
    .rest { right: 0; background: #4D3119; }
    .later { background: repeating-linear-gradient(135deg, #8A5528 0 3px, #6A411F 3px 6px); }
    .now { background: linear-gradient(45deg, #9A5A23, #C97B36); }
    .words { position: absolute; inset: 0; display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 0 8px; white-space: nowrap; text-shadow: 1px 1px 0 #000, 0 0 3px #000; }
    b { font-size: 14px; font-weight: inherit; }
    .way { margin-left: 4px; font-size: 11px; }
  `;

  // --- What the bars need ---

  let configRead = null;
  /** The game's configuration, from the game when it has loaded it; null until it is here. It is asked for unless `ask` is false. */
  function config(ask = true) {
    const loaded = GameData.get('gameConfig.getGameConfig');
    if (loaded?.items && loaded.skills) return loaded;
    if (!configRead && ask) {
      configRead = { value: null };
      trpc('gameConfig.getGameConfig', {}, { retry: true }).then(c => { configRead.value = c; }, () => { configRead = null; });
    }
    return configRead?.value ?? null;
  }

  let goodsRead = null;
  // What each piece of gear sells for, and the game's own prices, for the food and ammunition.
  function goods(settings) {
    const fresh = (kept) => kept && Date.now() - kept.at < GOODS_MS;
    if (fresh(goodsRead)) return goodsRead.read;
    const kept = Bridge.get(KEPT, null);
    if (fresh(kept) && kept.goods) {
      goodsRead = { at: kept.at, read: Promise.resolve(kept.goods) };
      return goodsRead.read;
    }
    const codes = Object.keys(settings.items).filter(code => DamageRules.SLOTS.includes(settings.items[code].usage));
    const read = Promise.all([
      trpcManyValues('transaction.getPaginatedTransactions', codes.map(itemCode => ({ transactionType: 'itemMarket', itemCode, limit: SALES }))),
      trpc('itemTrading.getPrices', {}, { retry: true }),
    ]).then(([pages, prices]) => {
      const priced = DamageRules.market(Object.fromEntries(codes.map((code, i) => [code, pages[i]?.items])), settings);
      if (!Object.keys(priced).length) throw new Error('No equipment sales came back.');
      return { priced, prices: prices || {} };
    });
    const at = Date.now();
    goodsRead = { at, read };
    read.then(got => Bridge.set(KEPT, { at, goods: got }), () => { if (goodsRead?.read === read) goodsRead = null; });
    return read;
  }

  /** What is kept of a player's gear: { worn, spares (what else they hold), spend (spending()'s), moves (how many transactions that is from) }. */
  const gearOf = (id, worn, rows, settings) => ({ worn, spares: DamageRules.held(rows, id, worn, settings), spend: DamageRules.spending(rows, id, settings), moves: rows.length });

  const gearRead = new Map();
  /**
   * The gear of these players, one promise of gearOf()'s each, from what
   * they wear and the newest PAGES pages of what has come and gone. The
   * pages of all of them are asked for together, and given up once `wanted`
   * says no.
   */
  function gear(ids, settings, wanted) {
    const kept = (id) => {
      const entry = gearRead.get(id);
      // One whose reader left before its end is about to fail.
      return entry && Date.now() - entry.at < GEAR_MS && (entry.whole || entry.wanted());
    };
    const unread = ids.filter(id => !kept(id)).map(id => {
      const entry = { id, at: Date.now(), wanted, whole: false, rows: [] };
      entry.read = new Promise((resolve, reject) => {
        entry.done = (got) => { entry.whole = true; resolve(got); };
        entry.fail = (why) => { if (gearRead.get(id) === entry) gearRead.delete(id); reject(why); };
      });
      entry.read.catch(() => {});
      gearRead.delete(id);
      gearRead.set(id, entry);
      return entry;
    });
    if (unread.length) readGear(unread, settings, wanted);
    const reads = ids.map(id => gearRead.get(id).read);
    while (gearRead.size > 80) gearRead.delete(gearRead.keys().next().value);
    return reads;
  }
  /** What each of these players wears now, in order: null for one that didn't come back. */
  const wearing = (ids) => trpcManyValues('inventory.fetchCurrentEquipment', ids.map(userId => ({ userId })), { fresh: true });

  /** What else a player seems to hold, from what the game says all their gear is worth: more of each piece they wear, in turn. */
  function likely(worn, value, priced) {
    const on = DamageRules.SLOTS.map(slot => worn?.[slot]).filter(item => priced[item?.code]?.price > 0);
    const price = (item) => priced[item.code].price, most = (item) => item.maxState || priced[item.code].uses;
    let left = LIKE_WORN * Math.max(0, (value || 0) - on.reduce((t, item) => t + price(item) * item.state / most(item), 0));
    const out = [];
    // More sets than anyone wears out in one go are of no use.
    for (let set = 0; set < 40; set++) for (const item of on) if (price(item) <= left) {
      left -= price(item);
      out.push({ ...item, state: most(item) });
    }
    return out;
  }

  const wornKept = new Map();
  /**
   * What an estimate goes by, as { gear (gearOf()'s), at, whole }: their gear
   * as it was read in full when that is still kept, else what they wear alone.
   */
  async function glimpse(id, settings) {
    const full = gearRead.get(id);
    if (full?.whole && Date.now() - full.at < GEAR_MS) return { gear: await full.read, at: full.at, whole: true };
    let entry = wornKept.get(id);
    if (!entry || Date.now() - entry.at >= GEAR_MS) {
      const [worn] = await wearing([id]);
      if (!worn) throw new Error('What they wear did not come back.');
      wornKept.delete(id);
      wornKept.set(id, entry = { at: Date.now(), worn });
      if (wornKept.size > 80) wornKept.delete(wornKept.keys().next().value);
    }
    return { gear: gearOf(id, entry.worn, [], settings), at: entry.at, whole: false };
  }

  async function readGear(entries, settings, wanted) {
    const wornRead = trpcMany('inventory.fetchCurrentEquipment', entries.map(({ id }) => ({ userId: id })), { fresh: true });
    const finish = async (entry) => {
      const worn = (await wornRead)[entries.indexOf(entry)];
      if (worn.status !== 'fulfilled') throw worn.reason;
      entry.done(gearOf(entry.id, worn.value, entry.rows, settings));
      entry.rows = null;
    };
    try {
      let left = entries;
      for (let page = 1; left.length; page++) {
        const got = await trpcMany('transaction.getPaginatedTransactions', left.map(({ id, cursor }) =>
          ({ userId: id, limit: PAGE, transactionType: DamageRules.GEAR_MOVES, ...(cursor ? { cursor } : {}) })));
        // Left before the end: not to be kept as the whole.
        if (!wanted()) throw new Error('No longer needed.');
        left = left.filter((entry, i) => {
          const { value, reason } = got[i];
          if (!Array.isArray(value?.items)) { entry.fail(reason || new Error('Their gear transactions did not come back.')); return false; }
          entry.rows.push(...value.items);
          const more = value.nextCursor && value.nextCursor !== entry.cursor && page < PAGES;
          entry.cursor = value.nextCursor;
          if (!more) finish(entry).catch(entry.fail);
          return more;
        });
      }
    } catch (e) { entries.forEach(entry => { if (!entry.whole) entry.fail(e); }); }
  }

  /**
   * The panel's figures: { builds (DamageRules.builds', each with `supplies`,
   * what its ammunition, food and pill cost, or null; the last one of kind
   * 'all' has all their gear and coins to fight with), spend, wealth, cash, ends
   * (when the debuff they are in does, or null), own (whether it is the
   * player's own profile), full (with nothing left to fight with now:
   * DamageRules.refilled()'s, `ends` then being its time; else null) }.
   */
  function figures(user, gear, goods, settings, tax) {
    const f = user.fight, now = valued(user, f, f.rested ? new Date(f.buffs.debuffEndAt).getTime() : null, gear, goods, settings, tax);
    const full = most(now.builds.at(-1)) ? null : DamageRules.refilled(f, settings);
    return { ...(full ? valued(user, { ...f, rested: full }, full.at, gear, goods, settings, tax) : now), full };
  }
  // The figures of a fighter `f`, whose `rested` is how they are at `ends`.
  function valued(user, f, ends, { worn, spares, spend }, { priced, prices }, settings, tax) {
    const builds = DamageRules.builds(f, { worn, spares, goods: priced, config: settings, tax });
    for (const b of builds) {
      const ammo = b.ammo && (b.kind !== 'now' || DamageRules.shoots(worn?.weapon)) ? b.hits * prices[b.ammo] : 0;
      const cost = ammo + b.food * prices[DamageRules.FOOD] + (b.pill && b.hits ? prices[b.pill] : 0);
      b.supplies = Number.isFinite(cost) ? cost : null;
    }
    const now = f.at;
    const kit = DamageOutlook.kit(f, { worn, spares, value: user.gearValue, cash: user.cash, tax, goods: priced, config: settings, until: ends ?? now });
    const all = DamageOutlook.at(kit, now, now).most, later = ends === null ? null : DamageOutlook.at(kit, now, ends).most;
    const within = (key) => Math.max(...builds.filter(b => b.gear <= (user.cash || 0)).map(b => b[key]));
    builds.push({ kind: 'all', damage: Math.max(all, within('damage')), plain: null, later: ends === null ? null : Math.max(later, within('later')), gear: 0, supplies: null });
    return { builds, spend, wealth: user.wealth, cash: user.cash, ends, own: !!user.own };
  }

  // --- The panel ---

  const most = (b) => b.later ?? b.damage;
  const figure = (x) => `<b>${x ? short(x) : 'none'}</b>`;
  // Whose it is: the player's own profile speaks to them.
  const they = (own) => own ? 'you' : 'they', their = (own) => own ? 'your' : 'their';
  const name = (b, own) => b.kind === 'all' ? `All ${their(own)} gear and cash` : b.kind === 'now' ? 'Wearing now' : b.kind === 'owned' ? `Best ${they(own)} own`
    : `Buying ${b.buys.some(p => p.rarity !== b.tier) ? 'up to ' : ''}${b.tier}`;
  // The pieces of a build: what is bought, for one that buys, else what each slot starts in.
  function kit(b, own) {
    const pieces = b.kind === 'bought' ? b.buys : b.set;
    const words = pieces.filter(Boolean).map(p => `${p.rarity} ${p.slot}${p.n > 1 ? ` ×${p.n}` : ''}`).join(', ') || 'nothing';
    return `<div class="kit"><div class="kit" style="margin:0" role="img" aria-label="${esc(words)}">${pieces.map(p => p
      ? `<span style="background:${GameLook.ground(p.rarity)}"><img src="${esc(GameLook.gearPicture(p.slot, p.code))}" alt="">${p.n > 1 ? `<b>×${p.n}</b>` : ''}</span>` : '<span></span>').join('')}</div>${b.kind === 'bought' && b.own ? `<em>+ ${their(own)} own gear</em>` : ''}</div>`;
  }
  function build(b, widest, left, own, full) {
    const wide = (x) => `${Math.max(0, x / widest * 100).toFixed(2)}%`;
    const bar = widest ? `<div class="bar" aria-hidden="true"><i class="now" style="width:${wide(b.damage)}"></i>${b.later === null ? '' : `<i class="later" style="width:${wide(b.later - b.damage)}"></i>`}${b.plain ? `<i class="plain" style="left:${wide(b.plain)}"></i>` : ''}</div>` : '';
    const total = b.later === null ? figure(b.damage) + (b.plain ? ` · no pill ${short(b.plain)}` : '') : full ? figure(b.later) : `${b.damage ? `${figure(b.damage)} now → ` : ''}${figure(b.later)} in ${left}`;
    return `<div class="build${widest ? '' : ' over'}"><div class="line"><span class="name">${name(b, own)}</span>
      <span class="${b.gear ? 'pay' : 'free'}">${b.kind === 'all' ? `the most ${they(own)} can do` : b.gear ? `${coins(b.gear)} · ${b.pieces} piece${b.pieces === 1 ? '' : 's'}` : 'no gear to buy'}</span></div>${b.set ? kit(b, own) : ''}${bar}
      <div class="line under"><span>${total}</span><span>${b.supplies == null ? '' : `${coins(b.supplies)} ${b.pill ? 'ammo, food, pill' : 'ammo and food'}`}</span></div></div>`;
  }

  const leftUntil = (ends, now) => ends === null ? '' : formatDuration(Math.max(1, Math.ceil((ends - now) / 60_000)) * 60_000);

  /**
   * The bar's inside for `m`, figures()'s or null while there are none, as
   * markup: what they do in what they wear, up to the most they can do, in
   * the debuff once it ends, and with nothing left once their bars are full.
   * `rough` marks the figures as an estimate.
   */
  function barHtml(m, { open = false, rough = false } = {}, now = Date.now()) {
    const way = `<span class="way" aria-hidden="true">${open ? '▴' : '▾'}</span>`;
    if (!m?.builds) return `<span class="words"><span>Damage</span>${way}</span>`;
    const worn = m.builds[0], full = most(m.builds.at(-1)), left = leftUntil(m.ends, now);
    const wide = (x) => `${(full ? Math.min(1, x / full) * 100 : 0).toFixed(1)}%`;
    const say = (x) => `<b>${x ? (rough ? '≈' : '') + short(x) : 'none'}</b>`;
    return `<i class="rest"></i>${worn.later === null ? '' : `<i class="later" style="width:${wide(worn.later)}"></i>`}<i class="now" style="width:${wide(worn.damage)}"></i>
      <span class="words"><span>${m.builds.at(-1).damage ? `Damage ${say(worn.damage)}` : 'No damage left'}</span> <span>${full ? `${left ? `in ${left}` : 'all in'} ${say(full)}` : ''}${way}</span></span>`;
  }

  /** The opened panel's inside for `m`: { wait, own }, { error } or figures()'s, as markup. */
  function html(m, now = Date.now()) {
    if (m.wait) return `<div class="note" role="status">Reading ${their(m.own)} gear…</div>`;
    if (m.error) return `<div class="note line" role="status"><span>${esc(m.error)}</span><button type="button" class="retry" data-retry>Retry</button></div>`;
    const { builds, spend, wealth, cash = 0, ends, own, full } = m, within = builds.filter(b => b.gear <= cash), over = builds.filter(b => b.gear > cash);
    const widest = Math.max(1, ...within.map(most)), left = leftUntil(ends, now);
    // Nothing now and no refill to look ahead to: bars would all be empty.
    if (!most(builds.at(-1))) return `<div class="note" role="status">${own ? 'You have' : 'They have'} no health or food left for a hit.</div>`;
    const then = full && (full.phase === 'debuff' ? ', in the debuff' : builds[0].pill ? ', with a pill' : '');
    return `${full ? `<div class="key"><span>No damage left now</span><span><i class="later"></i>in ${left}, health and food full${then}</span></div>`
        : left ? `<div class="key"><span><i class="now"></i>now, in the debuff</span><span><i class="later"></i>in ${left}, with a new pill</span></div>`
        : builds[0].plain ? '<div class="key"><span><i class="now"></i>with a pill</span><span><i class="plain"></i>without one</span></div>' : ''}
      <div class="means"><div><b>${Number.isFinite(wealth) ? `₿${short(wealth)}` : '—'}</b>wealth</div><div><b>${coins(cash)}</b>cash</div><div><b>${coins(spend)}</b>most on gear in a day</div></div>
      ${within.map(b => build(b, widest, left, own, full)).join('')}
      ${over.length ? `<div class="cut">More than the cash ${they(own)} have</div>${over.map(b => build(b, 0, left, own, full)).join('')}` : ''}`;
  }

  function create() {
    const host = document.createElement('div'), bar = document.createElement('div');
    host.dataset.intel = 'damage';
    bar.dataset.intel = 'damage-bar';
    const root = host.attachShadow({ mode: 'open' }), barRoot = bar.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>${CSS}</style><div class="box" role="region" aria-label="Damage right now"></div>`;
    barRoot.innerHTML = `<style>${BAR_CSS}</style><button type="button" data-fold></button>`;
    const box = root.querySelector('.box'), button = barRoot.querySelector('button');
    let user = null, taxOf = null, open = false, run = 0, error = null, busy = false, drawn = '', barDrawn = '';
    // What was read, in full (`read`) or for the estimate (`seen`), and what came of the newer.
    let read = null, seen = null, looking = false, lookAt = 0, at = null, worked = null;

    async function load(settings) {
      const mine = ++run;
      busy = true; error = null;
      try {
        const got = await Promise.all([...gear([user._id], settings, () => mine === run), goods(settings)]);
        if (mine === run) read = { gear: got[0], goods: got[1], at: Date.now() };
      } catch (e) {
        if (mine === run) error = e?.message || 'The gear could not be read.';
      }
      if (mine === run) { busy = false; draw(); }
    }
    async function look(settings) {
      looking = true;
      try {
        const [got, market] = await Promise.all([glimpse(user._id, settings), goods(settings)]);
        const from = { gear: got.gear, goods: market, at: got.at };
        if (!got.whole) seen = from;
        else read ??= from;
        lookAt = Date.now() + GEAR_MS;
      } catch { lookAt = Date.now() + AGAIN_MS; }
      looking = false;
      if (bar.isConnected) draw();
    }
    // Reads what is missing or old, and draws. Drawing alone never asks for anything.
    function follow() {
      const settings = config();
      if (settings && open && !busy && !error && !(read && Date.now() - read.at < GEAR_MS)) load(settings);
      // Once read in full, that stands for as long as the profile is open.
      if (settings && !open && !read && !looking && Date.now() >= lookAt) look(settings);
      if (open) taxOf(true);
      draw();
    }
    function draw() {
      const settings = config(false);
      // Worked out again only for a new reading of the gear or the player, or the tax once it is known.
      const from = read || seen, tax = taxOf(false), state = from && settings ? `${!!read} ${from.at} ${tax} ${JSON.stringify(user.fight)}` : '';
      if (state !== at) {
        at = state;
        worked = null;
        if (state) try { worked = figures(user, read ? from.gear : { ...from.gear, spares: likely(from.gear.worn, user.gearValue, from.goods.priced) }, from.goods, settings, tax); } catch (e) {
          console.error('[irish-tools]', e);
          worked = { error: 'The gear could not be worked out.' };
        }
      }
      // Drawn again as the debuff's time left goes down.
      const words = barHtml(worked, { open, rough: !read });
      if (words !== barDrawn) button.innerHTML = barDrawn = words;
      button.setAttribute('aria-expanded', open);
      host.style.display = open ? '' : 'none';
      if (!open) return;
      const markup = html(error ? { error } : read && worked ? worked : { wait: true, own: !!user.own });
      if (markup !== drawn) box.innerHTML = drawn = markup;
    }
    button.addEventListener('click', () => {
      open = !open;
      // Folded again before it was all read: the rest is left.
      if (!open && busy) { run++; busy = false; }
      follow();
    });
    box.addEventListener('click', e => {
      if (!e.target.closest('[data-retry]')) return;
      error = null; read = null; at = null;
      follow();
    });
    return {
      /** The panel, seen only while it is open, and the bar that opens it. */
      host, bar,
      /**
       * Shows the player of a reading ({ _id, fight, wealth, cash, gearValue }, and `own` for the player's own).
       * `tax(ask)` gives their country's market tax, 0 while it isn't known: with `ask` it is read, once the panel is open.
       */
      show(next, tax) { user = next; taxOf = tax; draw(); },
      /** Reads what the figures shown need, where that is missing or old, and counts down the times: to be called about twice a second. */
      follow,
      close() { open = false; run++; host.remove(); bar.remove(); },
      report: () => !open ? `folded, ${read ? 'read' : seen ? 'estimated' : looking ? 'loading' : 'no estimate'}`
        : error ? `failed (${error})` : busy ? 'loading' : read ? `${read.gear.moves} gear transactions` : 'waiting',
    };
  }

  return { create, config, goods, gear, wearing, gearOf, glimpse, likely, figures, barHtml, html };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = DamageView;
