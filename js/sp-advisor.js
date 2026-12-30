/*
 *  SKILL POINT ADVISOR  (#sp-advisor)
 *  Where a player's skill points should go: the next upgrade and a plan
 *  for the levels ahead, both without a reset. A reset is only raised when
 *  the player switches from the economy build to the war build, and then
 *  as an option, not advice.
 *  The advice is SkillPointAdvisorCore's; money a day is the shared
 *  economy model's (EconomySnapshot, valued by the employee model), with
 *  the companies and people as Employee Training's planner would have them
 *  for each number of companies the advice can come to (EconomyPlans); damage
 *  a day the Fighting Build's combat model with the gear the player has
 *  equipped.
 *
 *  Access: citizens of The Emerald Accord's member countries (checkAlliance), lifted by
 *  bypass=1.
 */
const SkillPointAdvisorTool = (() => {
  const SP = SkillPointAdvisorCore;
  const $username = document.getElementById('spa-username');
  const $go = document.getElementById('spa-go');
  const $hint = document.getElementById('spa-hint');
  const $out = document.getElementById('spa-out');
  const steps = makeSteps(document.getElementById('spa-steps'));
  const setStatus = makeStatus(document.getElementById('spa-status'));

  const SKILL_LABEL = {
    energy: 'Energy', production: 'Production', companies: 'Companies', management: 'Management',
    attack: 'Attack', precision: 'Precision', criticalChance: 'Critical chance', criticalDamages: 'Critical damage',
    armor: 'Armor', dodge: 'Dodge', health: 'Health', hunger: 'Hunger', lootChance: 'Loot chance', stamina: 'Stamina',
  };
  const PLAN_LEVELS = 10;
  const label = (k) => SKILL_LABEL[k] || k;
  const itemName = (code) => ITEMS[code]?.name || code;
  const money = (x, d = 2) => x == null ? '—' : `₿${x.toLocaleString('en', { minimumFractionDigits: d, maximumFractionDigits: d })}`;
  const signed = (x, d = 2) => x == null ? '—' : `${x < 0 ? '−' : '+'}${money(Math.abs(x), d)}`;
  const damage = (x) => Math.round(x).toLocaleString('en');
  const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

  // The loaded player: { player, me, economy, todo, scoreEconomy, war, mode, floor,
  // switched }. `switched`: the War build button was pressed while the
  // economy build showed, the only time a reset is mentioned.
  let state = null;
  let loadToken = 0;
  // The planning of the player being loaded.
  let planning = null;

  // The economy with a plan for the companies the player may run today and
  // for each place more, up to all they own. Points are only ever added, so
  // fewer never come up. As it was when they can't be planned. `todo`: the
  // plan Employee Training shows, whose steps are named.
  async function withPlans(economy, me, userId) {
    const all = EconomyPlans.counts(economy);
    if (!economy.planning || !all.length) return { economy };
    const now = Math.min(EconomyCore.companyLimit(SP.valueAt(me, 'companies', me.levels.companies || 0)), all.at(-1));
    const counts = all.filter(n => n >= now);
    const plans = 'Which companies run, who works where, with which tool, and what they make';
    const sub = counts.length === 1 ? plans : `${plans}, with ${counts[0]} to ${counts.at(-1)} companies running`;
    let ready = 0;
    const tell = () => steps.setStep(3, 'active', { sub, count: counts.length > 1 ? `${ready} of ${counts.length}` : '' });
    tell();
    const on = EconomyPlans.inBrowser(economy.planning, userId), workerFactory = EmployeeAssignments.plannerWorker;
    let shown = null;
    const job = EconomyPlans.start(on, { counts, workerFactory, workers: EmployeeAssignments.plannerWorkers(),
      onPlan(count, plan, found) {
        ready++;
        if (planning === mine) tell();
        if (count === now) shown = EconomyPlans.shown(on, found, workerFactory);
      } });
    const mine = planning = { stop() { job.stop(); shown?.stop(); } };
    const made = await job.done;
    return made ? { economy: EconomyPlans.withPlans(economy, made), todo: await shown.done || made[now] } : { economy };
  }

  async function load(username, mode) {
    const token = loadToken;
    steps.setStep(1, 'active', { sub: `Searching for "${username}"` });
    const player = await resolveUsername(username);
    await checkAlliance(player);
    steps.setStep(1, 'done', { count: `→ ${player.username}` });
    steps.setStep(2, 'active', { sub: 'Companies, employees, managers, tools and product prices, valued by the employee model' });
    await EmployeeModel.ready;
    const raw = await EconomySnapshot.load(player, { tools: EmployeeTrainingTool.loadToolLog });
    const built = EconomySnapshot.build(raw);
    const companies = built.production?.companies.length;
    steps.setStep(2, 'done', { count: companies == null ? 'unavailable' : plural(companies, 'company', 'companies') });
    const me = SP.playerOf(raw.profile.data, raw.gameConfig.data);
    const { economy, todo } = await withPlans(built, me, raw.profile.data._id);
    if (token !== loadToken) return null;
    steps.setStep(3, 'done', { sub: '', count: economy === built && companies ? 'counted as they are staffed today' : '' });
    const build = skillBuild(raw.profile.data.skills);
    return { player, me, economy, todo, scoreEconomy: SP.economyScorer(economy, me), war: null,
             mode: mode || (build.kind === 'combat' ? 'war' : 'economy'), floor: undefined, switched: false };
  }

  // The war build's scorer: the Fighting Build's snapshot and the player's
  // equipped gear and ammunition. The game doesn't say which food a player
  // eats, so it's the cheapest health per coin.
  async function loadWar(s) {
    setStatus('Loading fighting prices for the war build…');
    // The companies as the economy build counts them, on the plans it has.
    const loaded = await FightingSnapshot.load(s.player, { tools: EmployeeTrainingTool.loadToolLog }), { plans } = s.economy.production || {};
    const snapshot = plans ? EconomyPlans.withPlans(loaded, plans) : loaded;
    const draft = FightingCompare.profileDraft(snapshot);
    const price = (code) => snapshot.prices[code]?.value ?? null;
    const regen = (code) => snapshot.config.items[code].healthRegenPercent;
    const food = Object.keys(snapshot.config.items).filter(c => regen(c) != null && price(c) > 0)
      .sort((a, b) => price(a) / regen(a) - price(b) / regen(b))[0] || null;
    const strategy = { ...draft, food };
    s.war = { snapshot, strategy, score: SP.warScorer(snapshot, strategy) };
    setStatus('');
  }

  // --- Rendering ---

  const chips = (levels, from = null) => Object.keys(levels)
    .filter(k => from ? levels[k] !== from[k] : levels[k] > 0)
    .map(k => `<span class="spa-chip">${label(k)} ${from ? `${from[k] || 0} → ` : ''}<b>${levels[k]}</b></span>`).join('')
    || '<span class="spa-sub">No points spent.</span>';

  // The companies a day at these levels runs, and what has to be done in
  // the game for it: Employee Training's plan, or where there is none a
  // disabled company turned back on in place of a working one.
  function companiesLine(s) {
    const { me, todo } = s;
    const skills = Object.fromEntries(SP.ECONOMY_SKILLS.map(k => [k, SP.valueAt(me, k, me.levels[k] || 0)]));
    const co = EconomyCore.day(s.economy, skills).companies;
    if (!co.kept?.length) return '';
    const names = (list) => list.map(c => `<b>${escapeHtml(c.name || itemName(c.item))}</b>`).join(', ');
    const more = co.newCompanies ? ` and ${plural(co.newCompanies, 'new company', 'new companies')}` : '';
    const training = `<a href="#training?u=${encodeURIComponent(s.player.username)}&tab=assignments">Employee Training's planner</a>`;
    if (todo) {
      const { companies } = s.economy.production, named = (ids) => names(companies.filter(c => ids.includes(c.id)));
      const steps = [todo.enabled.length ? `turn ${named(todo.enabled)} back on` : '', todo.disabled.length ? `disable ${named(todo.disabled)}` : '',
        todo.moved ? `move ${plural(todo.moved, 'employee')} to another company` : '',
        todo.switched ? `have ${plural(todo.switched, 'company', 'companies')} make another product` : '',
        todo.tools ? `change the tools of ${plural(todo.tools, 'employee')}` : ''].filter(Boolean);
      return `<div class="spa-sub">Runs ${named(companies.filter(c => todo.on.includes(c.id) || c.notPlanned && !c.disabled).map(c => c.id))}${more}.</div>${
        steps.length ? `<div class="spa-tip">💡 The figures here count your companies as ${training} would run them. To get there, ${steps.length > 1 ? `${steps.slice(0, -1).join(', ')} and ${steps.at(-1)}` : steps[0]}: its steps say who and where.</div>` : ''}`;
    }
    const on = co.kept.filter(c => c.turnedOn), off = co.dropped.filter(c => !c.disabled);
    const runs = `Runs ${names(co.kept)}${more}.`;
    if (!on.length) return `<div class="spa-sub">${runs}</div>`;
    const gain = on.reduce((t, c) => t + c.value, 0) - off.slice(0, on.length).reduce((t, c) => t + c.value, 0);
    return `<div class="spa-sub">${runs}</div><div class="spa-tip">💡 Turn ${names(on)} back on${off.length
      ? ` and disable ${names(off.slice(0, on.length))}: ${signed(gain)} a day` : `: ${signed(gain)} a day`}. The figures here assume you do, with everyone where they work now. ${training} also moves people between companies, so it may pick others: follow its plan if they differ.</div>`;
  }

  // Gear by rarity and slot, as the Fighting Build names it; a weapon by name.
  const cap = (x) => x ? x[0].toUpperCase() + x.slice(1) : x;
  const nameOf = (s, code) => {
    const it = s.war?.snapshot.config.items[code];
    if (!it?.slot) return itemName(code);
    return it.slot === 'weapon' ? cap(code) : `${it.rarity ? `${cap(it.rarity)} ` : ''}${it.slot}`;
  };

  function nowCard(s, now) {
    const { me } = s, war = s.mode === 'war';
    const gear = war ? Object.values(s.war.strategy.equipment).filter(Boolean).map(e => nameOf(s, e.code)) : [];
    return `<div class="spa-card">
      <h3>At your levels now</h3>
      <div class="spa-sub">Level ${me.level} · ${plural(me.budget, 'skill point')}, ${me.free} free · ${
        SP.pointsAtLevel(me, me.level + 1) ? `${me.pointsPerLevel} more a level` : `levels past ${SP.SKILL_POINT_LEVELS} bring mastery points, not skill points`}</div>
      <div class="spa-head">${money(now.money)} a day${war ? ` · ${damage(now.damage)} damage a day` : ''}</div>
      <div class="spa-chips">${chips(me.levels)}</div>
      ${companiesLine(s)}
      ${war && now.refused ? `<div class="spa-tip">⚠️ Your gun has no ammunition equipped, and the game refuses a gun's attacks without it: no damage until you equip some.</div>` : ''}
      ${war ? `<div class="spa-sub">Fighting with ${gear.length ? escapeHtml(gear.join(', ')) : 'no gear'}${
        s.war.strategy.ammo ? `, ${escapeHtml(itemName(s.war.strategy.ammo))}` : ''}${s.war.strategy.food ? `, eating ${escapeHtml(itemName(s.war.strategy.food))}` : ''}${
        now.unpriced?.length ? ` · <span class="spa-tag spa-tag-warn" title="Left out of money a day">unpriced: ${escapeHtml(now.unpriced.map(code => nameOf(s, code)).join(', '))}</span>` : ''}</div>` : ''}
    </div>`;
  }

  function nextCard(s, rows, pick) {
    const war = s.mode === 'war', byDamage = war && pick && !pick.fallback;
    const per = (r) => byDamage ? r.damageGain / r.cost : (r.moneyGain ?? -Infinity) / r.cost;
    const below = (r) => war && s.floor != null && (r.money == null || r.money < s.floor);
    const head = !pick ? '<div class="spa-head">Every skill that adds anything is at its highest level.</div>'
      : `<div class="spa-head">${label(pick.skill)} ${pick.from} → ${pick.to} · ${plural(pick.cost, 'point')}</div>
         <div class="spa-sub">${byDamage ? `+${damage(pick.damageGain)} damage a day, money ${money(pick.money)} a day` : `${signed(pick.moneyGain)} a day`}${
           pick.cost <= s.me.free ? '' : SP.pointsAtLevel(s.me, s.me.level + 1) ? ` · you have ${s.me.free} free: save ${pick.cost - s.me.free} more`
             : ` · you have ${s.me.free} free, and levels past ${SP.SKILL_POINT_LEVELS} bring no more`}</div>${
           pick.fallback ? '<div class="spa-tip">Every combat point would take your money a day below your floor, so this is the best economy point.</div>' : ''}`;
    const sorted = [...rows].sort((a, b) => per(b) - per(a));
    return `<div class="spa-card">
      <h3>Your next upgrade</h3>${head}
      <div class="spa-table-wrap"><table class="spa-table">
        <thead><tr><th>Skill</th><th>Level</th><th class="num">Points</th>${war ? '<th class="num">Damage a day</th>' : ''}<th class="num">Money a day</th><th class="num">Per point</th></tr></thead>
        <tbody>${sorted.map(r => `<tr class="${pick && r.skill === pick.skill ? 'spa-best' : below(r) ? 'spa-off' : ''}">
          <td>${label(r.skill)}${below(r) ? ' <span class="spa-tag">below your floor</span>' : ''}</td><td>${r.from} → ${r.to}</td><td class="num">${r.cost}</td>${
          war ? `<td class="num">+${damage(r.damageGain)}</td>` : ''}<td class="num">${signed(r.moneyGain)}</td><td class="num">${
          byDamage ? `+${damage(r.damageGain / r.cost)}` : signed((r.moneyGain ?? 0) / r.cost)}</td></tr>`).join('')}</tbody>
      </table></div>
    </div>`;
  }

  // One row per player level, now and the next PLAN_LEVELS that bring skill
  // points: the points it puts in, or the free points it saves, and the day
  // at that level.
  function planCard(s, planned, score) {
    const war = s.mode === 'war', me = s.me, noMore = !SP.pointsAtLevel(me, me.level + 1);
    let levels = { ...me.levels }, free = me.free;
    const rows = !planned.steps.length ? '' : Array.from({ length: PLAN_LEVELS + 1 }, (_, i) => me.level + i)
      .filter(at => at === me.level || SP.pointsAtLevel(me, at)).map(at => {
      if (at > me.level) free += SP.pointsAtLevel(me, at);
      const from = { ...levels };
      const bought = planned.steps.filter(step => step.level === at);
      for (const step of bought) { levels = { ...levels, [step.skill]: step.to }; free -= step.cost; }
      const day = score(levels, at);
      const what = bought.length ? `<div class="spa-chips">${chips(levels, from)}</div>`
        : `<span class="spa-sub">Save: ${plural(free, 'point')} free</span>`;
      return `<tr><td>${at === me.level ? 'Now' : `Level ${at}`}</td><td>${what}</td>
        <td class="num">${bought.reduce((t, step) => t + step.cost, 0) || ''}</td>${war ? `<td class="num">${damage(day.damage)}</td>` : ''}<td class="num">${money(day.money)}</td></tr>`;
    }).join('');
    return `<div class="spa-card">
      <h3>As you level, without a reset</h3>
      <div class="spa-sub">${noMore ? `Levels past ${SP.SKILL_POINT_LEVELS} bring no skill points, so only your free points are left to put in`
        : `Each level's ${me.pointsPerLevel} points for the next ${PLAN_LEVELS} levels${me.level + PLAN_LEVELS > SP.SKILL_POINT_LEVELS ? `, up to level ${SP.SKILL_POINT_LEVELS}, the last that brings any` : ''}`}, never taking one back.</div>
      ${rows ? `<div class="spa-table-wrap"><table class="spa-table">
        <thead><tr><th>When</th><th>Put points in</th><th class="num">Points</th>${war ? '<th class="num">Damage a day</th>' : ''}<th class="num">Money a day</th></tr></thead>
        <tbody>${rows}</tbody></table></div>` : noMore && !me.free ? '' : '<div class="spa-sub">Nothing left that adds anything.</div>'}
    </div>`;
  }

  // Next to the plans, which never need a reset. With every point free,
  // the best economy split for them; after a switch from the economy build
  // to the war build, a reset as an option: there's no war split to weigh
  // it against here, so it points to the Fighting Build Optimiser.
  function splitCard(s) {
    if (s.mode === 'war') return s.switched ? resetCard(s) : '';
    if (s.me.spent > 0) return '';
    const split = SP.bestEconomySplit(s.me, s.scoreEconomy);
    if (!split) return `<div class="spa-card"><h3>Best split</h3><div class="spa-sub">A product price is missing, so no split can be valued.</div></div>`;
    const r = SP.resetPayback(s.me, s.scoreEconomy, split);
    return `<div class="spa-card">
      <h3>Best split for your points</h3>
      <div class="spa-head">${money(split.money)} a day · ${split.spent} of ${s.me.budget} points</div>
      <div class="spa-chips">${chips(split.levels)}</div>
      <div class="spa-sub">All your points are free. ${split.money - r.keep > 0.005
        ? `Following the plan above gives ${money(r.keep)} a day, ${money(split.money - r.keep)} less.` : 'The plan above gets there too.'}</div>
    </div>`;
  }

  function resetCard(s) {
    const { me } = s, r = me.reset;
    if (!me.spent) return '';
    const when = r.availableAt ? ` The next one is allowed from ${new Date(r.availableAt).toLocaleString()}.` : '';
    return `<div class="spa-card">
      <h3>Moving your points to war</h3>
      <div class="spa-sub">The plan above keeps the points you've spent and adds war points as you level. To move the
        spent ones as well, a reset refunds all ${plural(me.spent, 'point')}, ${r.free ? 'free for you' : `for ${money(r.cost)}`}.${when}
        To plan a whole war split with gear to match, use the <a href="#fighting-build">Fighting Build Optimiser</a>.</div>
    </div>`;
  }

  function render() {
    if (!state) { $out.innerHTML = ''; return; }
    const s = state, war = s.mode === 'war';
    const score = war ? s.war.score : s.scoreEconomy;
    const skills = war ? Object.keys(s.me.tables) : SP.ECONOMY_SKILLS;
    const now = score(s.me.levels);
    // The floor starts at today's money a day; unknown money sets none.
    if (war && s.floor === undefined) s.floor = now.money;
    const floor = war ? s.floor : null;
    const rows = SP.nextUpgrades(s.me, score, s.me.levels, { skills });
    const pick = SP.choose(rows, { mode: s.mode, floor });
    const planned = SP.plan(s.me, score, { mode: s.mode, floor, skills, levelsAhead: PLAN_LEVELS });
    $out.innerHTML = `
      <div class="spa-bar" role="group" aria-label="Build">
        <button type="button" class="spa-mode ${war ? '' : 'active'}" data-spa-mode="economy" aria-pressed="${!war}">Economy build</button>
        <button type="button" class="spa-mode ${war ? 'active' : ''}" data-spa-mode="war" aria-pressed="${war}">War build</button>
        ${war ? `<label class="spa-floor">Money floor ₿ <input id="spa-floor" type="number" step="0.01" inputmode="decimal" value="${s.floor == null ? '' : s.floor.toFixed(2)}" placeholder="none"></label>` : ''}
        ${sectionHelp('How the Skill Point Advisor counts', helpText())}
      </div>
      ${nowCard(s, now)}${nextCard(s, rows, pick)}${planCard(s, planned, score)}${splitCard(s)}`;
  }

  const helpText = () => `<p>An <strong>economy build</strong> weighs a point by the money a day it adds: your companies' engines and
    employees after wages (valued as Employee Training values them, at your Management), self-work with your energy, the trainings
    your energy pays for first, and a manager job with your Management points. The companies are counted as Employee Training's
    planner would run them: which ones are on, who works in which, with which tool, and what they make. It plans again for
    each number of companies, so a Companies level is worth what one more adds after people have moved into it. Past the
    companies you own, a level builds a new one like your median company.</p>
    <p>A <strong>war build</strong> weighs a point by the damage a day it adds with the gear and ammunition you have equipped, at the
    Fighting Build Optimiser's battle settings. The game doesn't say which food you eat, so it's the cheapest health per coin. A
    combat point is only picked while your money a day (income less food, ammunition and gear wear) stays at or above your floor;
    it starts at today's.</p>
    <p>Level N of a skill costs N points, and each player level up to ${SP.SKILL_POINT_LEVELS} brings ${state?.me.pointsPerLevel ?? 4} more;
    the levels after it bring mastery points instead, each a level added to a skill.</p>`;

  // --- Wiring ---

  async function run({ mode } = {}) {
    const username = $username.value.trim();
    if (!username) { $username.focus(); return; }
    const params = hashParams();
    params.set('u', username);
    if (mode) params.set('build', mode);
    writeHash('sp-advisor', params);
    const token = ++loadToken;
    planning?.stop();
    planning = null;
    $go.disabled = true;
    setStatus('');
    $out.innerHTML = '';
    $hint.classList.add('hidden');
    steps.reset();
    try {
      const s = await load(username, mode);
      if (token !== loadToken) return;
      if (s.mode === 'war') await loadWar(s);
      if (token !== loadToken) return;
      state = s;
      RecentPlayers.remember(s.player.username);
      steps.fadeOut(400);
      render();
    } catch (e) {
      if (token !== loadToken) return;
      steps.hide();
      setStatus(e.message, true);
    } finally {
      if (token === loadToken) $go.disabled = false;
    }
  }

  // A war build's prices load once per player; a load that ends after
  // another player has loaded changes nothing.
  // `pressed`: from the build buttons, a step Back returns from. A link or
  // the back button opening the war build is no switch.
  async function setMode(mode, { pressed = false } = {}) {
    const s = state;
    if (!s || s.mode === mode) return;
    const params = hashParams();
    if (pressed) {
      // Named before it is left: a link without ?build= opens the player's own.
      params.set('build', s.mode);
      writeHash('sp-advisor', params);
    }
    params.set('build', mode);
    writeHash('sp-advisor', params, { push: pressed });
    s.switched = pressed && mode === 'war' && s.mode === 'economy';
    s.mode = mode;
    try {
      if (mode === 'war' && !s.war) await loadWar(s);
      if (state === s) render();
    } catch (e) {
      if (state !== s || s.mode !== mode) return;
      s.mode = 'economy';
      s.switched = false;
      const shown = hashParams();
      shown.set('build', 'economy');
      writeHash('sp-advisor', shown);
      render();
      setStatus(e.message, true);
    }
  }

  $out.addEventListener('click', e => {
    const b = e.target.closest('[data-spa-mode]');
    if (b) setMode(b.dataset.spaMode, { pressed: true });
  });
  $out.addEventListener('change', e => {
    if (e.target.id !== 'spa-floor' || !state) return;
    const v = e.target.value.trim() === '' ? NaN : Number(e.target.value);
    state.floor = Number.isFinite(v) ? v : null;
    render();
  });
  $go.addEventListener('click', () => run());
  $username.addEventListener('keydown', e => { if (e.key === 'Enter') run(); });
  RecentPlayers.mount(document.getElementById('spa-recent'), u => { $username.value = u; run(); });

  return {
    // Re-runs only when ?u= differs from what's loaded; ?build=war|economy
    // picks the build.
    activate(params, { refresh = false } = {}) {
      const u = params?.get('u') || new URLSearchParams(location.search).get('u');
      const mode = ['war', 'economy'].includes(params?.get('build')) ? params.get('build') : undefined;
      if (u && (refresh || $username.value.toLowerCase() !== u.toLowerCase())) {
        $username.value = u;
        run({ mode });
      } else if (state && mode && mode !== state.mode) {
        setMode(mode);
      } else if (!$username.value) {
        $username.focus();
      }
    },
  };
})();
