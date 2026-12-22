/*
 *  FIGHTING BUILD, IN THE GAME
 *  The Fighting Build Optimiser's answer beside the game's pages where a
 *  build is fought with or changed: the build the player fights with
 *  today, in damage a day and what it costs, and the four builds the
 *  search picks, one for each way of spending, each as a bar of its damage
 *  with the player's own marked on it. The player's own is their skills
 *  and what they have equipped, with the food they eat and the pill they
 *  take: the game's API says neither, so both start from what the game's
 *  page shows (the food they hold most of, a pill when one is running
 *  now) and are the player's to set here, kept with the extension. A pick opens to what it wears and uses, with
 *  what the player has on already told apart from what is to be bought.
 *
 *  The game's page has no employee model, and the builds' income rests on
 *  it, so this view only fetches, as the site's tool does (FightingInputs,
 *  through the tools' server, for the player the game says is playing),
 *  and the model worker values and searches (ModelWorker.fighting). The
 *  search keeps the player's skills as they are and runs a quarter of a
 *  minute on one seed: the full tool searches longer and can move skill
 *  points. Nothing is fetched or searched until the view is shown. While a
 *  newer search runs, the last whole one stays on screen.
 */
const FightingView = (() => {
  // A search older than this is run again when the view is shown.
  const STALE_MS = 15 * 60 * 1000;
  // How long the worker searches.
  const SEARCH_MS = 15000;
  // What is being done, in the order it is done: FightingInputs' steps 2 to 4 are the middle three.
  const STAGES = ['start', 'profile', 'companies', 'market', 'value', 'search'];
  const STAGE_TEXT = { start: 'Starting the model', profile: 'Reading your profile', companies: 'Reading your companies', market: 'Reading the market',
                       value: 'Valuing your build', search: 'Searching builds' };
  const SLOT = { weapon: 'Weapon', helmet: 'Helmet', chest: 'Chest', gloves: 'Gloves', pants: 'Pants', boots: 'Boots' };
  const PHASE = { buff: 'On the pill', debuff: 'After the pill' };
  // Each pick's rule, in a few words: what the search held it to.
  const RULE = {
    saver: s => `Most damage that still banks ${coins(s.savingsTarget, 0)} a day`,
    selfFunding: () => 'Most damage without a daily loss',
    moderate: s => `Most damage losing up to ${coins(s.lossAllowance / 2, 0)} a day`,
    full: s => `Most damage losing up to ${coins(s.lossAllowance, 0)} a day`,
  };
  const CSS = `
    .fv-bar { display: flex; align-items: center; gap: 8px; min-height: 22px; padding: 0 4px; font-size: .75rem; color: var(--muted); }
    .fv-bar button { margin-left: auto; padding: 0 8px; }
    .fv-steps { display: flex; gap: 3px; padding: 0 4px; }
    .fv-steps i { flex: 1; height: 6px; border-radius: 99px; background: rgb(0 0 0 / .5); overflow: hidden; }
    .fv-steps i.done { background: ${GameLook.bar('green')}; }
    .fv-steps i.on b { display: block; width: 45%; height: 100%; border-radius: 99px; background: ${GameLook.bar('green')}; animation: fv-slide 1s ease-in-out infinite alternate; }
    @keyframes fv-slide { from { transform: translateX(0); } to { transform: translateX(122%); } }
    @media (prefers-reduced-motion: reduce) { .fv-steps i.on b { animation: none; width: 100%; opacity: .5; } }
    .fv-figure { display: flex; align-items: baseline; gap: 6px; margin-top: 6px; color: var(--muted); }
    .fv-figure b { font-size: 1.5rem; line-height: 1.1; color: var(--text); font-variant-numeric: tabular-nums; ${GameLook.titleFont} ${GameLook.stroke} }
    .fv-choose { display: grid; grid-template-columns: 38px minmax(0, 1fr); gap: 6px 8px; align-items: center; margin-top: 9px; }
    .fv-chips { display: flex; flex-wrap: wrap; gap: 4px; }
    .fv-chip { padding: 1px 7px; border: 1px solid var(--line); border-radius: 6px; background: none; font-size: .75rem; color: var(--muted); white-space: nowrap; }
    .fv-chip:hover { color: var(--text); }
    .fv-chip[aria-pressed="true"] { ${GameLook.key} color: var(--text); }
    .fv-from { margin-top: 6px; font-size: .75rem; color: var(--faint); }
    .fv-picks { margin-top: 4px; }
    .fv-pick { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 3px 8px; align-items: center; width: 100%; padding: 8px 0 7px; border: 0;
      border-top: 1px solid var(--line); background: none; text-align: left; font-variant-numeric: tabular-nums; }
    .fv-pick:first-child { border-top: 0; }
    .fv-pick[disabled] { cursor: default; }
    .fv-name { ${GameLook.stroke} }
    .fv-name i { display: inline-block; width: 1em; font-style: normal; color: var(--muted); }
    .fv-dmg { text-align: right; white-space: nowrap; }
    .fv-track { grid-column: 1 / -1; position: relative; height: 8px; border-radius: 99px; background: rgb(0 0 0 / .5); }
    .fv-track b { display: block; height: 100%; border-radius: 99px; background: ${GameLook.bar('green')}; }
    .fv-track.mine b { background: ${GameLook.bar('gray')}; }
    .fv-track u { position: absolute; top: -3px; bottom: -3px; width: 2px; margin-left: -1px; background: var(--text); box-shadow: 0 0 0 1px var(--edge); }
    .fv-sub { grid-column: 1 / -1; display: flex; flex-wrap: wrap; gap: 4px; }
    .fv-why { grid-column: 1 / -1; font-size: .75rem; color: var(--muted); }
    .pos { color: var(--go); }
    .neg { color: var(--bad); }
    .fv-wear { margin: 0 0 8px; padding: 0; list-style: none; }
    .fv-wear li { display: grid; grid-template-columns: 52px minmax(0, 1fr) auto auto; gap: 8px; align-items: center; padding: 4px 0; border-top: 1px solid var(--line);
      font-variant-numeric: tabular-nums; }
    .fv-wear li.head { display: block; padding-top: 7px; font-size: .75rem; color: var(--muted); text-transform: uppercase; letter-spacing: .04em; }
    .fv-slot { font-size: .75rem; color: var(--muted); }
    .fv-item { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; ${GameLook.stroke} }
    .fv-item small { font-size: .75rem; color: var(--muted); text-shadow: none; }
    .fv-price { text-align: right; white-space: nowrap; }
    .fv-price small { font-size: .75rem; color: var(--muted); }
    .fv-key { display: flex; flex-wrap: wrap; gap: 4px 12px; margin-top: 8px; font-size: .75rem; color: var(--muted); }
    .fv-key span { display: inline-flex; align-items: center; gap: 5px; white-space: nowrap; }
    .fv-key u { display: inline-block; width: 2px; height: 10px; background: var(--text); }
    .fv-full { display: block; padding-top: 6px; border-top: 1px solid var(--line); font-size: .75rem; color: var(--muted); }
    .fv-full:hover { color: var(--text); }
  `;

  const esc = escapeHtml;
  const cap = (x) => x ? x[0].toUpperCase() + x.slice(1) : x;
  const count = (x) => Math.round(x).toLocaleString('en');
  // An amount of money without a sign, and one that says whether it is gained or lost.
  const coins = (x, dp = 2) => x == null ? '—' : `₿${Math.abs(x).toLocaleString('en', { minimumFractionDigits: dp, maximumFractionDigits: dp })}`;
  const signed = (x, dp = 2) => x == null ? '—' : `${x < 0 ? '−' : '+'}${coins(x, Math.abs(x) >= 1000 ? 0 : dp)}`;
  const clock = (at) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const tag = (text, tone = '') => `<span class="tag${tone ? ` ${tone}` : ''}">${text}</span>`;
  const verb = (text, go) => `<b class="verb ${go ? 'go' : 'hold'}">${text}</b>`;
  // An item by the name the game's tiles go by: a weapon by its own, armour by its slot.
  const gearName = (slot, it) => `<span style="color:${rarityColour(it.rarity)}">${esc(cap(it.rarity || ''))} ${esc(slot === 'weapon' ? cap(it.code) : SLOT[slot])}</span>`;
  // Something used up: by the game's name for it where the tools know one.
  const plainName = (code) => esc((typeof ITEMS !== 'undefined' && ITEMS[code]?.name) || cap(code.replace(/([a-z])([A-Z0-9])/g, '$1 $2').toLowerCase()));
  const usedName = (it) => `<span style="color:${rarityColour(it.rarity)}">${plainName(it.code)}</span>`;

  let el = null, visible = false, loadToken = 0, error = '';
  // The last whole brief with whose it is and when it was read, and the one the search is still adding to.
  let whole = null, coming = null;
  // Whose brief is on screen, being read or failed to read.
  let asked = null;
  // While reading or searching: { stage, note }.
  let busy = null;
  // The pick opened to what it wears, by its role.
  let opened = null;
  // The food and pill of the player's own build, { food, pill, set }: `set` once the player chose them here.
  let own = null;
  // How long the last one took, in milliseconds: reading, then until the player's own build was valued, then until the search ended.
  let timing = null;

  // --- The player's own food and pill ---

  const KEPT = (username) => `fighting-own:${username}`;
  // What the player chose here before, or else what the game's page shows:
  // of the foods, the one they hold most of in the inventory the game
  // loaded; a pill when one's buff or debuff is running now.
  function ownFor(username, config) {
    const kept = Bridge.get(KEPT(username), null);
    if (kept && typeof kept === 'object') return { food: kept.food ?? null, pill: kept.pill ?? null, set: true };
    const items = Object.values(config?.items || {});
    const held = ['inventory.getById', 'inventory.getMyInventory'].map(name => GameData.get(name)).find(inv => inv?.items)?.items.basics || {};
    const foods = items.filter(it => typeof it.flatStats?.healthRegenPercent === 'number' && held[it.code] > 0).sort((a, b) => held[b.code] - held[a.code]);
    const pills = items.filter(it => typeof it.flatStats?.buffDurationHours === 'number');
    const { buffEnd, debuffEnd } = Player.effects(), now = Date.now();
    return { food: foods[0]?.code ?? null, pill: buffEnd > now || debuffEnd > now ? pills[0]?.code ?? null : null, set: false };
  }

  // The player's own build on another food or pill: kept, and valued again against the search on screen.
  async function choose(patch) {
    const username = asked;
    own = { ...own, ...patch, set: true };
    Bridge.set(KEPT(username), { food: own.food, pill: own.pill });
    render();
    try {
      const brief = await ModelWorker.fightingOwn({ food: own.food, pill: own.pill });
      if (asked !== username) return;
      if (coming) coming = { ...coming, brief };
      if (whole) whole = { ...whole, brief };
      render();
    } catch { if (asked === username && !busy) load(); }
  }

  // --- Reading and searching ---

  async function load() {
    const token = ++loadToken, began = performance.now(), mine = () => token === loadToken;
    const at = (stage, note = '') => { if (mine()) { busy = { stage, note }; render(); } };
    const username = asked = Player.me().username;
    error = '';
    coming = null;
    if (whole?.username !== username) whole = null;
    at('start');
    try {
      // The worker starts while the player is looked up: it holds how many trades a product's price is read from.
      const [tables, player] = await Promise.all([ModelWorker.tables(), resolveUsername(username)]);
      if (!player) throw new Error(`No War Era player is called "${username}".`);
      enforceIrishOnly(player.country ?? player.countryId, player.username);
      const raw = await FightingInputs.load(player, { sample: tables.priceSample,
        step: (n, state, info) => { if (state === 'active') at(STAGES[n - 1], ''); else if (info?.count) at(STAGES[n - 1], info.count); } });
      if (!mine()) return;
      own = ownFor(username, raw.gameConfig.data);
      const readAt = Date.now(), readMs = performance.now() - began;
      let valued = null;
      at('value');
      const last = await ModelWorker.fighting(raw, { ms: SEARCH_MS, own: { food: own.food, pill: own.pill }, onUpdate: brief => {
        if (!mine()) return;
        valued ??= performance.now() - began;
        coming = { brief, at: readAt, username };
        at('search', brief.searched ? `${count(brief.searched.builds)} builds` : '');
      } });
      if (!mine()) return;
      whole = { brief: last, at: readAt, username };
      timing = { read: readMs, valued: valued ?? performance.now() - began, whole: performance.now() - began, builds: last.searched?.builds ?? 0 };
    } catch (e) {
      if (!mine()) return;
      error = e.message || String(e);
    }
    coming = null;
    busy = null;
    render();
  }

  // --- Drawing ---

  // The player's own build: its damage a day, what fighting costs and
  // leaves, and the food and pill it is valued with, each to change.
  function mineSection({ mine, options }) {
    const f = mine.figures;
    const chips = (kind, list, chosen, none) => `<div class="fv-chips">${[{ code: '' }, ...list.filter(o => o.price != null || o.code === chosen)].map(o =>
      `<button type="button" class="fv-chip" data-${kind}="${esc(o.code)}" aria-pressed="${(chosen || '') === o.code}">${o.code ? plainName(o.code) : none}</button>`).join('')}</div>`;
    return `<section class="sec">
      <div class="sec-head"><h3>Your build</h3><span class="grow"></span>${tag('Your skills and equipped gear')}</div>
      <div class="fv-figure"><b>${count(f.dailyDamage)}</b><span>damage a day</span></div>
      <div class="fv-choose"><span class="fv-slot">Food</span>${chips('food', options.foods, mine.food, 'None')}
        <span class="fv-slot">Pill</span>${chips('pill', options.pills, mine.pill, 'No pill')}</div>
      ${own?.set ? '' : '<div class="fv-from">Food from your inventory, pill if one is running now. Tap to change.</div>'}
      <div class="tags">${!mine.priced ? tag('Some prices unavailable', 'warn') : mine.estimated ? tag('Similar roll pricing') : ''}
        ${f.dailyFightingCost == null ? '' : tag(`${coins(f.dailyFightingCost)} a day to fight`)}
        ${f.costPer1000Damage == null ? '' : tag(`${coins(f.costPer1000Damage)} per 1,000 damage`)}
        ${f.dailyBalance == null ? '' : tag(`${signed(f.dailyBalance)} a day after income`, f.dailyBalance >= 0 ? 'up' : 'down')}</div>
      ${mine.issues.map(text => `<p class="note warn">${esc(text)}</p>`).join('')}
    </section>`;
  }

  // What a pick wears and uses: each slot's item, its roll and price, and
  // whether the player has the same on already. A pilled build lists both
  // of its phases.
  function wearList(build) {
    const { phases, pill } = build.loadout;
    const have = (same) => same ? verb('Worn', false) : verb('Buy', true);
    const use = (same) => same ? verb('Yours', false) : verb('Use', true);
    const rows = phases.flatMap(p => [
      phases.length > 1 ? `<li class="head">${PHASE[p.phase] || esc(p.phase)}</li>` : '',
      ...p.gear.map(g => !g.item ? `<li><span class="fv-slot">${SLOT[g.slot]}</span><span class="fv-item"><small>nothing</small></span><span></span><span></span></li>`
        : `<li><span class="fv-slot">${SLOT[g.slot]}</span><span class="fv-item">${gearName(g.slot, g.item)} <small>${Object.values(g.item.stats).join(' / ')}</small></span>
            <span class="fv-price">${g.item.price == null ? '<small>no price</small>' : coins(g.item.price, g.item.price >= 1000 ? 0 : 2)}</span>${have(g.same)}</li>`),
      p.ammo ? `<li><span class="fv-slot">Ammo</span><span class="fv-item">${usedName(p.ammo)}</span><span></span>${use(p.ammo.same)}</li>` : '',
      p.food ? `<li><span class="fv-slot">Food</span><span class="fv-item">${usedName(p.food)}</span><span></span>${use(p.food.same)}</li>` : '',
    ]);
    if (pill) rows.push(`<li><span class="fv-slot">Pill</span><span class="fv-item">${usedName(pill)}</span><span></span>${use(pill.same)}</li>`);
    return `<ul class="fv-wear">${rows.join('')}</ul>`;
  }

  // The four picks, each a bar of its damage a day with the player's own
  // marked on it, and under it what it leaves a day and what its gear costs.
  function pickSection(brief) {
    const yours = brief.mine.figures.dailyDamage;
    const most = Math.max(yours, ...brief.picks.map(p => p.build?.figures.dailyDamage || 0), 1e-9);
    const mark = `<u style="left:${(yours / most * 100).toFixed(1)}%"></u>`;
    const rows = brief.picks.map(p => {
      const b = p.build, open = b && opened === p.role;
      if (!b) return `<button type="button" class="fv-pick" disabled title="${esc(p.explanation || '')}">
        <span class="fv-name"><i></i>${esc(p.label)}</span><span class="fv-dmg">—</span>
        <span class="fv-why">No such build found</span></button>`;
      const f = b.figures, left = p.role === 'selfFunding' && b.surplus != null ? b.surplus : f.dailyBalance;
      return `<button type="button" class="fv-pick" data-pick="${p.role}" aria-expanded="${open}" title="${esc(RULE[p.role](brief.settings))}">
        <span class="fv-name"><i>${open ? '▾' : '▸'}</i>${esc(p.label)}</span>
        <span class="fv-dmg">${count(f.dailyDamage)}</span>
        <span class="fv-track"><b style="width:${(f.dailyDamage / most * 100).toFixed(1)}%"></b>${mark}</span>
        <span class="fv-sub">${tag(`${signed(left)} a day`, left >= 0 ? 'up' : 'down')}${b.buy == null ? tag('Gear to buy: a price missing', 'warn') : b.buy > 0 ? tag(`${coins(b.buy, 0)} of gear to buy`) : tag('Gear all worn')}${
          b.pilled ? tag('With pills') : ''}</span>
        ${open ? `<span class="fv-why">${esc(RULE[p.role](brief.settings))}</span>` : ''}
      </button>${open ? wearList(b) : ''}`;
    }).join('');
    return `<section class="sec">
      <div class="sec-head"><h3>Builds to fight with</h3><span class="grow"></span>${brief.searched ? tag(`${count(brief.searched.builds)} tried`) : ''}</div>
      <div class="fv-key"><span>Damage a day</span><span><u></u>yours</span></div>
      <div class="fv-picks">${rows || `<p class="note">${busy ? 'Searching…' : 'No builds found.'}</p>`}</div>
      ${brief.infeasible.map(text => `<p class="note warn">${esc(text)}</p>`).join('')}
      <a class="fv-full" href="${Dock.site}${href()}" target="_blank" rel="noopener">Your skills are kept as they are. Search longer, move skill points, edit a build ↗</a>
    </section>`;
  }

  const href = () => `#fighting-build${Player.me()?.username ? `?u=${encodeURIComponent(Player.me().username)}` : ''}`;

  function render() {
    if (!el || !visible) return;
    const who = Player.gate();
    if (who.wait) { el.innerHTML = '<p class="note">Waiting for the game to load your profile. Reload the page if this stays.</p>'; return; }
    if (!who.ok) { el.innerHTML = `<p class="note">${esc(who.message)}</p>`; return; }
    if (asked !== Player.me().username || (!whole && !busy && !error)) { load(); return; }
    // The last whole brief stays until the newer search has ended; with none yet, the one being searched shows as it grows.
    const shown = whole || coming;
    const stage = busy ? STAGES.indexOf(busy.stage) : -1;
    const steps = busy ? `<div class="fv-steps" role="progressbar" aria-valuemin="0" aria-valuemax="${STAGES.length}" aria-valuenow="${stage}" aria-valuetext="${esc(STAGE_TEXT[busy.stage])}">${
      STAGES.map((_, i) => `<i class="${i < stage ? 'done' : i === stage ? 'on' : ''}">${i === stage ? '<b></b>' : ''}</i>`).join('')}</div>` : '';
    const status = busy ? `${STAGE_TEXT[busy.stage]}${busy.note ? ` · ${esc(busy.note)}` : ''}…` : error ? `<span class="warn">${esc(error)}</span>` : `Read at ${clock(whole.at)}`;
    el.innerHTML = `<div class="fv-bar"><span role="status">${status}</span>
        <button type="button" class="key" data-refresh ${busy ? 'disabled' : ''} title="Read your build and the market again">${error && !shown ? 'Try again' : '↻'}</button></div>
      ${steps}${shown ? mineSection(shown.brief) + pickSection(shown.brief) : ''}`;
  }

  // The view waits for the game to load the player, and follows who they are.
  GameData.onChange(names => { if (names.includes('user.getMe')) render(); });

  return {
    name: 'fighting', title: 'Fighting Build', css: CSS,
    // The full tool, for the player the game says is playing.
    get href() { return href(); },
    mount(node) {
      el = node;
      el.addEventListener('click', e => {
        if (e.target.closest('[data-refresh]')) { if (!busy) load(); return; }
        const pick = e.target.closest('[data-pick]');
        if (pick) { opened = opened === pick.dataset.pick ? null : pick.dataset.pick; render(); return; }
        const chip = e.target.closest('.fv-chip');
        if (chip && own) choose('food' in chip.dataset ? { food: chip.dataset.food || null } : { pill: chip.dataset.pill || null });
      });
    },
    shown() {
      visible = true;
      if (whole && !busy && Player.gate().ok && Date.now() - whole.at > STALE_MS) load();
      else render();
    },
    hidden() { visible = false; },
    /** How long the last search took to read, to value the player's own build and to end, in words; for the diagnostics. */
    timing: () => !timing ? 'not searched on this page yet'
      : `read in ${(timing.read / 1000).toFixed(1)} s, own build valued ${((timing.valued - timing.read) / 1000).toFixed(1)} s after, `
        + `searched ${count(timing.builds)} builds by ${((timing.whole - timing.read) / 1000).toFixed(1)} s after reading`,
  };
})();
