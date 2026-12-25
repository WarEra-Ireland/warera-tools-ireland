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
    .fv-plan, .fv-line { display:flex; gap:8px; align-items:center; flex-wrap:wrap; margin:8px 0; }
    .fv-plan { justify-content:space-between; font-size:.8rem; }
    .fv-plan input { font-size:16px; user-select:text; width:64px; padding:5px; background:var(--field); color:var(--text); border:1px solid var(--line); }
    .fv-line { border-top:1px solid var(--line); padding-top:7px; font-size:.84rem; }
    .fv-line > span:first-of-type { flex:1; min-width:110px; overflow-wrap:anywhere; }
    .fv-line small { display:block; color:var(--muted); line-height:1.45; }
    .fv-grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(46px,1fr)); gap:9px 6px; margin:10px 0 6px; }
    .fv-tile { position:relative; aspect-ratio:.86; padding:0; border:0; border-radius:6px; background:linear-gradient(145deg,#172127,var(--tone)); box-shadow:0 1px 3px #000; }
    .fv-tile[aria-expanded=true] { outline:2px solid currentColor; }
    .fv-tile img { position:absolute; inset:1% 4% auto; width:92%; height:76%; object-fit:contain; filter:drop-shadow(0 2px 1px #0009); }
    .fv-tile b { position:absolute; bottom:0; left:0; width:100%; background:var(--tone); border-radius:0 0 6px 6px; font-size:11px; line-height:15px; text-align:center; ${GameLook.stroke} }
    .fv-tile i { position:absolute; top:-3px; right:-2px; padding:0 3px; border-radius:5px; font:700 11px/15px system-ui; color:white; background:var(--page); border:1px solid var(--muted); }
    .fv-progress,.fv-folds { display:flex; align-items:center; justify-content:space-between; gap:4px; font-size:12px; margin-top:5px; flex-wrap:wrap; }
    .fv-progress span { color:var(--go); }
    .fv-fold { padding:5px 0; color:var(--text); border:none; background:none; }
    [data-reference] .sec-head { justify-content:space-between; flex-wrap:wrap; font-size:13px; }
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
      await checkAlliance(player);
      const raw = await FightingInputs.load(player, { sample: tables.priceSample, tools: ToolHistory.read,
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

  function dailyFigures(f) {
    const cost = f.dailyFightingCost, net = f.dailyBalance;
    return [
      cost != null && net != null ? tag('Income ' + coins(cost + net) + '/day') : '',
      cost != null ? tag('Fighting ' + coins(cost) + '/day') : '',
      net != null ? tag('Net ' + signed(net) + '/day', net >= 0 ? 'up' : 'down') : '',
    ].join('');
  }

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
        ${dailyFigures(f)}
        ${f.costPer1000Damage == null ? '' : tag(`${coins(f.costPer1000Damage)} per 1,000 damage`)}</div>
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
        <span class="fv-sub">${open ? dailyFigures(f) : tag(`Net ${signed(left)}/day`, left >= 0 ? 'up' : 'down')}${b.buy == null ? tag('Gear to buy: a price missing', 'warn') : b.buy > 0 ? tag(`${coins(b.buy, 0)} gear upfront`) : tag('Gear all worn')}${
          b.pilled ? tag('With pills') : ''}</span>
        ${open ? `<span class="fv-why">${esc(RULE[p.role](brief.settings))}</span>` : ''}
      </button>${open ? startForm(p.role) + wearList(b) : ''}`;
    }).join('');
    return `<section class="sec">
      <div class="sec-head"><h3>Builds to fight with</h3><span class="grow"></span>${brief.searched ? tag(`${count(brief.searched.builds)} tried`) : ''}</div>
      <div class="fv-key"><span>Damage a day</span><span><u></u>yours</span></div>
      <div class="fv-picks">${rows || `<p class="note">${busy ? 'Searching…' : 'No builds found.'}</p>`}</div>
      ${brief.infeasible.map(text => `<p class="note warn">${esc(text)}</p>`).join('')}
      <a class="fv-full" href="${Dock.site}${href()}" target="_blank" rel="noopener">Your skills are kept as they are. Search longer, move skill points, edit a build ↗</a>
    </section>`;
  }

  const listKey = () => 'fighting-list:' + Player.me()?._id;
  let days = '7', checking = null, failed = false;

  function startForm(role) {
    return `<form data-plan="${esc(role)}" class="fv-plan">
      <label>Fight for <input type="text" inputmode="numeric" pattern="0*[1-9][0-9]*" title="Enter a whole number of days greater than zero" autocomplete="off" required value="${esc(days)}"> days</label>
      <button class="key" type="submit">Save &amp; track</button><button type="button" class="key" data-save="${esc(role)}">Save build only</button></form>`;
  }

  const inventories = ['inventory.getById', 'inventory.getMyInventory'];
  function withStock(plan) {
    if (!plan) return null;
    const source = inventories.filter(name => GameData.get(name)?.items)
      .sort((a,b) => GameData.at(b) - GameData.at(a))[0];
    return source ? FightingList.stock(plan, GameData.get(source).items, GameData.at(source), Player.equipped()) : plan;
  }

  // Keep the original gear and supplies independently of purchase progress.
  // Older lists already recorded the phases for each roll.
  const buildKey = () => 'fighting-saved:' + Player.me()._id;
  function saveBuild(plan) {
    const rows = plan.rows.map(({ code, role, slot, rarity, stats, phases }) =>
      ({ code, role, slot, rarity, stats, phases }));
    Bridge.set(buildKey(), { label: plan.label, started: plan.started, days: plan.days, rows });
  }

  let expanded = false;
  function savedBuild(plan) {
    let saved = Bridge.get(buildKey(), null);
    if (!saved) {
      if (!plan) return '';
      saveBuild(plan);
      saved = plan;
    }
    const { rows } = withStock(saved);
    const pill = rows.find(r => r.role === 'pill');
    const phases = pill ? ['buff', 'debuff'] : ['unpilled'];
    const line = r => {
      const name = r.slot ? gearName(r.slot, r) : plainName(r.code);
      const stats = Object.entries(r.stats || {}).map(([key,v]) =>
        esc(cap(key.replace(/([A-Z])/g, ' $1').toLowerCase())) + ' ' + esc(String(v))).join(' · ');
      const status = r.held == null ? '' : r.equipped ? tag('Worn', 'up') :
        r.held ? tag(count(r.held) + ' held') : tag('Missing', 'down');
      return `<div class="fv-line"><span>${name}<small>${stats}</small></span>${status}</div>`;
    };
    const active = plan || saved;
    const title = p => esc(p.label) + ' · ' + p.days + (p.days === 1 ? ' day' : ' days');
    return `${plan ? '' : '<section class="sec" data-reference>'}
      <div class="sec-head"><b>${title(active)}</b>
        <button type="button" class="key" data-expand aria-expanded="${expanded}">${expanded ? 'Hide' : 'Build ▾'}</button></div>
      ${plan && saved.started !== plan.started ? '<small>Saved separately · ' + title(saved) + '</small>' : ''}
      ${expanded ? (pill ? line(pill) : '') + phases.map(phase =>
        (pill ? `<h4>${PHASE[phase]}</h4>` : '') +
        rows.filter(r => r.role !== 'pill' && r.phases?.includes(phase)).map(line).join('')
      ).join('') + '<p class="note">Saved target rolls and supplies. Matching gear may exceed the target. Inventory labels update as the game loads your items.</p>' : ''}
    ${plan ? '' : '</section>'}`;
  }

  let selected = -1;
  const groups = new Set();
  const statText = r => Object.entries(r.stats || {}).map(([key,v]) =>
    esc(cap(key.replace(/([A-Z])/g, ' $1').toLowerCase())) + ' ' + esc(String(v))).join(' · ');

  function gearGrid(plan, indices) {
    if (!indices.length) return '';
    return `<div class="fv-grid">${indices.map(i => {
      const r = plan.rows[i], n = FightingList.remaining(r);
      const name = esc([r.rarity, r.slot === 'weapon' ? r.code : r.slot].join(' '));
      const roll = Object.values(r.stats || {}).join('·');
      return `<button type="button" class="fv-tile" data-item="${i}" aria-expanded="${selected === i}"
        aria-label="${name}, ${statText(r)}, ${n ? 'Buy ' + count(n) : 'Ready'}"
        style="--tone:${GameLook.ground(r.rarity)};color:${rarityColour(r.rarity)}">
        <img src="${esc(GameLook.gearPicture(r.slot, r.code))}" alt="">
        <b>${esc(roll)}</b><i>${n ? '×' + count(n) : '✓'}</i></button>`;
    }).join('')}</div>${indices.includes(selected) ? itemDetail(plan.rows[selected], selected) : ''}`;
  }

  function itemDetail(r, i) {
    const n = FightingList.remaining(r);
    const phases = (r.phases || []).map(p => PHASE[p]).filter(Boolean).join(' · ');
    const held = r.held == null ? (r.worn ? '1 worn' : 'Inventory unknown') :
      count(r.held) + ' held' + (r.equipped ? ' incl. worn' : '') + (r.afterStock ? ' + ' + count(r.afterStock) + ' new' : '');
    return `<label class="fv-line"><input type="checkbox" data-row="${i}" ${n ? '' : 'checked'} ${!n && !r.manual ? 'disabled' : ''}>
      <span>${r.slot ? gearName(r.slot,r) : plainName(r.code)}
      <small>${r.slot ? 'Minimum · ' + statText(r) + '<br>' : ''}${phases ? phases + '<br>' : ''}${held} · ${count(r.target)} needed<br>
      ${count(r.bought)} bought since start${r.perDay == null ? ' · wear unknown' : ''}</small></span>
      ${n ? tag('Buy ' + count(n)) : tag(r.manual ? 'Covered' : 'Ready', 'up')}</label>`;
  }

  function checklist() {
    const plan = withStock(Bridge.get(listKey(), null));
    const saved = savedBuild(plan);
    if (!plan) return saved;
    const pending = [], ready = [], supplies = [];
    let cost = 0, missing = 0;
    plan.rows.forEach((r,i) => {
      const n = FightingList.remaining(r);
      if (n) {
        missing++;
        if (r.unitCost == null) cost = null;
        else if (cost != null) cost += n * r.unitCost;
      }
      (!r.slot ? supplies : n ? pending : ready).push(i);
    });
    const fold = (id, text) => `<button type="button" class="fv-fold" data-fold="${id}" aria-expanded="${groups.has(id)}">${groups.has(id) ? '▾' : '▸'} ${text}</button>`;
    const stocked = supplies.filter(i => !FightingList.remaining(plan.rows[i])).length;
    return `<section class="sec" data-reference>
      ${saved}
      <div class="fv-progress">${tag((plan.rows.length - missing) + '/' + plan.rows.length + ' ready')}
        <span>${missing ? '≈ ' + coins(cost) + ' left' : 'All covered'}</span>
        <button class="key" data-sync aria-label="Check purchases now" ${checking ? 'disabled' : ''}>${checking ? '…' : '↻'}</button></div>
      ${failed ? '<small class="warn">Check failed · progress saved</small>' : ''}
      ${gearGrid(plan,pending)}
      <div class="fv-folds">${ready.length ? fold('ready','Ready gear ' + ready.length) : ''}
        ${supplies.length ? fold('supplies','Supplies ' + stocked + '/' + supplies.length) : ''}</div>
      ${groups.has('ready') ? gearGrid(plan,ready) : ''}
      ${groups.has('supplies') ? supplies.map(i => itemDetail(plan.rows[i],i)).join('') : ''}
      ${expanded ? `<div class="fv-plan"><small>Started ${new Date(plan.started).toLocaleDateString()}${plan.checked ? ' · Checked ' + clock(plan.checked) : ''}</small><button class="key" data-stop>Stop tracking</button></div>` : ''}
    </section>`;
  }

  let marketTimer, queuedPurchase = false;
  function purchaseCompleted() {
    clearTimeout(marketTimer);
    marketTimer = setTimeout(() => sync(true), 250);
  }

  async function sync(purchase = false) {
    if ((!visible && !purchase) || !Player.gate().ok) return;
    if (checking) {
      if (purchase) queuedPurchase = true;
      return;
    }
    if (document.hidden && !purchase) return;
    const key = listKey(), plan = withStock(Bridge.get(key, null));
    if (!plan || (plan.minimumRolls && !purchase && !plan.rows.some(FightingList.remaining) && plan.checked >= plan.stockAt)) return;
    checking = key;
    failed = false;
    try {
      const updated = await FightingList.check(plan, Player.me()._id, input =>
        trpc('transaction.getPaginatedTransactions', input, { fresh: true, retry: false }), Date.now());
      const current = Bridge.get(key, null);
      if (current?.started !== plan.started) return;
      updated.rows.forEach((r,i) => { r.manual = current.rows[i].manual; });
      Bridge.set(key, withStock(updated));
    } catch { failed = true; }
    finally {
      checking = null;
      if (queuedPurchase) {
        queuedPurchase = false;
        purchaseCompleted();
      }
      render();
    }
  }

  const href = () => `#fighting-build${Player.me()?.username ? `?u=${encodeURIComponent(Player.me().username)}` : ''}`;

  let deferred = false;
  function render() {
    if (!el || !visible) return;
    const who = Player.gate();
    if (who.wait) { el.innerHTML = `<p class="note">${esc(who.wait)}</p>`; return; }
    if (!who.ok) { el.innerHTML = `<p class="note">${esc(who.message)}</p>`; return; }
    if (asked !== Player.me().username || (!whole && !busy && !error)) { load(); return; }
    // Replacing a focused input disconnects the Android keyboard even if
    // we immediately focus its replacement. Let the edit finish first.
    if (el.getRootNode().activeElement?.matches('[data-plan] input')) { deferred = true; return; }
    deferred = false;
    // The last whole brief stays until the newer search has ended; with none yet, the one being searched shows as it grows.
    const shown = whole || coming;
    const stage = busy ? STAGES.indexOf(busy.stage) : -1;
    const steps = busy ? `<div class="fv-steps" role="progressbar" aria-valuemin="0" aria-valuemax="${STAGES.length}" aria-valuenow="${stage}" aria-valuetext="${esc(STAGE_TEXT[busy.stage])}">${
      STAGES.map((_, i) => `<i class="${i < stage ? 'done' : i === stage ? 'on' : ''}">${i === stage ? '<b></b>' : ''}</i>`).join('')}</div>` : '';
    const status = busy ? `${STAGE_TEXT[busy.stage]}${busy.note ? ` · ${esc(busy.note)}` : ''}…` : error ? `<span class="warn">${esc(error)}</span>` : `Read at ${clock(whole.at)}`;
    el.innerHTML = `<div class="fv-bar"><span role="status">${status}</span>
        <button type="button" class="key" data-refresh ${busy ? 'disabled' : ''} title="Read your build and the market again">${error && !shown ? 'Try again' : '↻'}</button></div>
      ${steps}${checklist()}${shown ? mineSection(shown.brief) + pickSection(shown.brief) : ''}`;
  }

  // The view waits for the game to load the player and the alliance to answer, and follows who they are.
  GameData.onChange(names => { if (names.some(n => inventories.includes(n) || n === 'inventory.equippedItems' || n === 'user.getMe')) render(); });
  Player.onGate(render);
  if (typeof PerformanceObserver !== 'undefined') {
    const market = new PerformanceObserver(entries => {
      if (entries.getEntries().some(entry => FightingList.marketEvent(entry.name))) purchaseCompleted();
    });
    market.observe({ entryTypes: ['resource'] });
  }
  setInterval(sync, 30000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) sync(); });

  return {
    name: 'fighting', title: 'Fighting Build', css: CSS,
    // The full tool, for the player the game says is playing.
    get href() { return href(); },
    mount(node) {
      el = node;
      el.addEventListener('focusout', e => {
        if (e.target.matches('[data-plan] input') && deferred)
          setTimeout(() => { if (deferred) render(); }, 250);
      });
      for (const event of ['keydown', 'keypress', 'keyup']) el.addEventListener(event, e => {
        if (e.target.matches('[data-plan] input') && e.key !== 'Escape') e.stopPropagation();
      });
      el.addEventListener('input', e => {
        if (e.target.closest('[data-plan]')) days = e.target.value;
      });
      el.addEventListener('submit', e => {
        e.preventDefault();
        const field = e.target.querySelector('input');
        days = field.value;
        field.blur();
        const pick = (whole || coming)?.brief.picks.find(p => p.role === e.target.dataset.plan);
        if (!pick?.build || !Player.gate().ok || !Number.isSafeInteger(Number(days)) || Number(days) < 1) return;
        if ((Bridge.get(listKey(), null) || Bridge.get(buildKey(), null)) &&
            !confirm('Replace your saved build and start a new shopping list? Existing purchase progress will be removed.')) return;
        const plan = FightingList.create(pick, Number(days), Date.now());
        saveBuild(plan);
        Bridge.set(listKey(), withStock(plan));
        selected = -1; groups.clear();
        expanded = false;
        failed = false;
        render();
        el.querySelector('[data-reference]').scrollIntoView({ block: 'nearest' });
      });
      el.addEventListener('click', e => {
        const tile = e.target.closest('[data-item]');
        const fold = e.target.closest('[data-fold]');
        if (tile || fold) {
          if (tile) selected = selected === +tile.dataset.item ? -1 : +tile.dataset.item;
          else {
            const id = fold.dataset.fold;
            if (groups.has(id)) groups.delete(id); else groups.add(id);
            selected = -1;
          }
          render();
          return;
        }
        if (e.target.closest('[data-expand]')) {
          expanded = !expanded;
          render();
          return;
        }
        const save = e.target.closest('[data-save]');
        if (save) {
          const field = save.form.querySelector('input');
          if (!field.reportValidity() || !Number.isSafeInteger(Number(field.value))) return;
          const pick = (whole || coming)?.brief.picks.find(p => p.role === save.dataset.save);
          if (!pick?.build || !Player.gate().ok) return;
          if (Bridge.get(buildKey(), null) && !confirm('Replace your saved build? Your shopping list will stay unchanged.')) return;
          field.blur();
          saveBuild(FightingList.create(pick, Number(field.value), Date.now()));
          expanded = true;
          render();
          el.querySelector('[data-reference]')?.scrollIntoView({ block: 'start' });
          return;
        }
        if (e.target.closest('[data-sync]')) { sync(); render(); return; }
        if (e.target.closest('[data-stop]')) {
          if (confirm('Remove this shopping list? Your saved build will stay available.')) { Bridge.set(listKey(), null); render(); }
          return;
        }
        if (e.target.matches('[data-row]')) {
          const plan = Bridge.get(listKey(), null);
          if (!plan) return;
          selected = -1;
          plan.rows[e.target.dataset.row].manual = e.target.checked;
          Bridge.set(listKey(), plan);
          render();
          return;
        }
        if (e.target.closest('[data-refresh]')) { if (!busy) load(); return; }
        const pick = e.target.closest('[data-pick]');
        if (pick) { opened = opened === pick.dataset.pick ? null : pick.dataset.pick; render(); return; }
        const chip = e.target.closest('.fv-chip');
        if (chip && own) choose('food' in chip.dataset ? { food: chip.dataset.food || null } : { pill: chip.dataset.pill || null });
      });
    },
    shown() {
      visible = true;
      sync();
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
