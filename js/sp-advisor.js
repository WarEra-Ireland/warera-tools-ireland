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
  const $out = document.getElementById('spa-out');
  const steps = makeSteps(document.getElementById('spa-steps'), ['Finding player', 'Valuing your companies', 'Planning your companies']);
  const setStatus = makeStatus(document.getElementById('spa-status'));

  const PLAN_LEVELS = 10;
  const label = (k) => SKILL_LABEL[k] || k;
  const itemName = (code) => ITEMS[code]?.name || code;
  const signed = (x) => x == null ? '—' : `${x < 0 ? '−' : '+'}${money(Math.abs(x))}`;
  const plural = (n, word, many = `${word}s`) => `${Figures.num(n)} ${n === 1 ? word : many}`;

  // The loaded player: { player, me, economy, planned, todo, naming,
  // scoreEconomy, fighting, war, mode, floor, switched }. `planned` puts the
  // companies' plans on another snapshot of them, `fighting` is what the war
  // build's is made from, being read. `naming` settles once `todo` is in, null
  // from then on. `switched`: the War build button was pressed while the
  // economy build showed, the only time a reset is mentioned.
  let state = null;
  let loadToken = 0;
  // The planning of the player being loaded.
  let planning = null;

  // The economy with a plan for the companies the player may run today and
  // for each place more their points can buy in the levels planned ahead, up
  // to all they own. Points are only ever added, so fewer never come up; any
  // more than that would be planned as they are asked for. As it was when they
  // can't be planned. `naming`: the plan Employee Training shows, whose steps
  // are named. It is searched for longer, and no figure waits for it.
  async function withPlans(economy, me, userId) {
    const all = EconomyPlans.counts(economy);
    if (!economy.planning || !all.length) return { economy };
    const running = level => Math.min(EconomyCore.companyLimit(SP.valueAt(me, 'companies', level)), all.at(-1));
    const now = running(me.levels.companies || 0), most = Math.max(now, running(SP.reach(me, 'companies', PLAN_LEVELS)));
    const counts = all.filter(n => n >= now && n <= most);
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
    if (!made) return { economy };
    const planned = of => EconomyPlans.withPlans(of, made, { later: all.filter(n => n > most), planning: on });
    return { economy: planned(economy), planned, naming: shown.done.then(plan => plan || made[now]) };
  }

  async function load(username, mode) {
    const token = loadToken;
    steps.setStep(1, 'active', { sub: `Searching for "${username}"` });
    const { user: player } = await findPlayer(username);
    if (token !== loadToken) return null;
    steps.setStep(1, 'done', { count: `→ ${player.username}` });
    steps.setStep(2, 'active', { sub: 'Companies, employees, managers, tools and product prices, valued by the employee model' });
    await EmployeeModel.ready;
    const raw = await EconomySnapshot.load(player, { tools: EmployeeTrainingTool.loadToolLog });
    if (token !== loadToken) return null;
    const built = EconomySnapshot.build(raw);
    const companies = built.production?.companies.length;
    steps.setStep(2, 'done', { count: companies == null ? 'unavailable' : plural(companies, 'company', 'companies') });
    const me = SP.playerOf(raw.profile.data, raw.gameConfig.data);
    const build = mode || (skillBuild(raw.profile.data.skills).kind === 'combat' ? 'war' : 'economy');
    // The war build's prices are read while the companies are planned, and
    // valued after: the planner's search has only so long. A failure is told
    // where they are waited for.
    const fighting = build === 'war' ? readFighting(player) : null;
    fighting?.catch(() => {});
    const { economy, planned = of => of, naming = null } = await withPlans(built, me, raw.profile.data._id);
    if (token !== loadToken) return null;
    steps.setStep(3, 'done', { sub: '', count: economy === built && companies ? 'counted as they are staffed today' : '' });
    return { player, me, economy, planned, todo: null, naming, scoreEconomy: SP.economyScorer(economy, me), fighting, war: null,
             mode: build, floor: undefined, switched: false };
  }
  const readFighting = player => FightingInputs.load(player, { sample: EconomySnapshot.priceSample, tools: EmployeeTrainingTool.loadToolLog });

  // The war build's scorer: the Fighting Build's snapshot and the player's
  // equipped gear and ammunition. The game doesn't say which food a player
  // eats, so it's the cheapest health per coin. The status is the caller's
  // to clear: another player may have the page by then.
  async function loadWar(s) {
    setStatus('Loading fighting prices for the war build…');
    // The companies as the economy build counts them, on the plans it has.
    const reading = s.fighting || readFighting(s.player);
    s.fighting = null;
    const snapshot = s.planned(FightingSnapshot.buildSnapshot(await reading));
    const draft = FightingCompare.profileDraft(snapshot);
    const price = (code) => snapshot.prices[code]?.value ?? null;
    const regen = (code) => snapshot.config.items[code].healthRegenPercent;
    const food = Object.keys(snapshot.config.items).filter(c => regen(c) != null && price(c) > 0)
      .sort((a, b) => price(a) / regen(a) - price(b) / regen(b))[0] || null;
    const strategy = { ...draft, food };
    s.war = { snapshot, strategy, score: SP.warScorer(snapshot, strategy) };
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
    if (!co.kept.length) return '';
    if (s.naming) return '<div class="spa-sub">Working out which companies to run and who to move…</div>';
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

  // Puts the companies' line on the page once the plan it names is in.
  async function nameCompanies(s) {
    const todo = await s.naming;
    s.todo = todo;
    s.naming = null;
    if (state === s) $out.querySelector('[data-spa-companies]').innerHTML = companiesLine(s);
  }

  const trainingsLine = (s) => {
    const skills = Object.fromEntries(SP.ECONOMY_SKILLS.map(k => [k, SP.valueAt(s.me, k, s.me.levels[k] || 0)]));
    const { trainings, companies } = EconomyCore.day(s.economy, skills);
    return trainings.unread ? `<div class="spa-sub">${companies.plan ? "Some of your employees' next trainings couldn't be valued, so they aren't counted."
      : "Your employees' next trainings couldn't be valued, so all your energy is counted as self-work."}</div>` : '';
  };

  // Gear by rarity and slot, as the Fighting Build names it; a weapon by name.
  const nameOf = (s, code) => {
    const it = s.war.snapshot.config.items[code];
    if (!it?.slot) return itemName(code);
    return it.slot === 'weapon' ? cap(code) : `${it.rarity ? `${cap(it.rarity)} ` : ''}${it.slot}`;
  };

  function nowCard(s, now) {
    const { me } = s, war = s.mode === 'war', unknown = war && unknownIncome(s);
    const gear = war ? Object.values(s.war.strategy.equipment).filter(Boolean).map(e => nameOf(s, e.code)) : [];
    return `<div class="spa-card">
      <h3>At your levels now</h3>
      <div class="spa-sub">Level ${me.level} · ${plural(me.budget, 'skill point')}, ${me.free} free · ${
        SP.pointsAtLevel(me, me.level + 1) ? `${me.pointsPerLevel} more a level` : `levels past ${SP.SKILL_POINT_LEVELS} bring mastery points, not skill points`}</div>
      <div class="spa-head">${money(now.money)} a day${war ? ` · ${count(now.damage)} damage a day` : ''}</div>
      <div class="spa-chips">${chips(me.levels)}</div>
      <div data-spa-companies>${companiesLine(s)}</div>${leftOutLine(s)}${unknown ? `<div class="spa-sub">⚠️ ${unknown}, so that income is left out of the money a day.</div>` : ''}${trainingsLine(s)}
      ${war && now.refused ? `<div class="spa-tip">⚠️ Your gun has no ammunition equipped, and the game refuses a gun's attacks without it: no damage until you equip some.</div>` : ''}
      ${war ? `<div class="spa-sub">Fighting with ${gear.length ? escapeHtml(gear.join(', ')) : 'no gear'}${
        s.war.strategy.ammo ? `, ${escapeHtml(itemName(s.war.strategy.ammo))}` : ''}${s.war.strategy.food ? `, eating ${escapeHtml(itemName(s.war.strategy.food))}` : ''}${
        now.unpriced.length ? ` · <span class="spa-tag spa-tag-warn" title="Left out of money a day">unpriced: ${escapeHtml(now.unpriced.map(code => nameOf(s, code)).join(', '))}</span>` : ''}</div>${
        (s.war.snapshot.unread || []).map(id => `<div class="spa-sub">${id === 'league' ? 'Your weekly league' : "Your unit's league"} couldn't be read, so its prize is left out of the money a day.</div>`).join('')}` : ''}
    </div>`;
  }

  // The economy the build on show is valued on.
  const economyOf = (s) => s.mode === 'war' ? s.war.snapshot : s.economy;

  // The companies the money a day leaves out: they didn't load.
  function leftOutLine(s) {
    const text = EmployeeSummaryCard.leftOutText(EconomyCore.prepare(economyOf(s))?.unread || []);
    return text && `<div class="spa-sub">⚠️ ${escapeHtml(text)} Press Load to try again.</div>`;
  }

  // What of the economy couldn't be read or priced, as a sentence's start,
  // empty when nothing. An economy build's money is unknown then; a war
  // build's goes on without it. A war build's gear and supplies without a
  // price are named with the day's figures.
  function unknownIncome(s) {
    const economy = economyOf(s), missing = [];
    if (economy.production) {
      const { companies, unread } = EconomyCore.prepare(economy), running = companies.filter(c => !c.disabled);
      const unpriced = running.filter(c => c.days && c.margin == null);
      if (unread.length && unread.length === running.length) missing.push('none of your companies could be valued');
      if (unpriced.length) missing.push(`what ${unpriced.map(c => `<b>${escapeHtml(c.name || itemName(c.item))}</b>`).join(', ')} ${unpriced.length === 1 ? 'makes or uses' : 'make or use'} has no price`);
      if (EconomyCore.managerJob(economy, {}).income == null) missing.push("manager pay couldn't be loaded");
    } else missing.push("your companies couldn't be loaded");
    const why = missing.join(', and ');
    return why && `${why[0].toUpperCase()}${why.slice(1)}`;
  }
  const unknownMoney = (s) => `${unknownIncome(s) || (EconomyCore.prepare(economyOf(s))?.unread.length ? 'Too few of your companies loaded' : 'A price is missing')
    }, so the money a skill point adds can't be worked out. Press Load to try again.`;

  function nextCard(s, rows, pick) {
    const war = s.mode === 'war', byDamage = war && pick && !pick.fallback;
    const per = (r) => byDamage ? r.damageGain / r.cost : (r.moneyGain ?? -Infinity) / r.cost;
    const below = (r) => war && s.floor != null && (r.money == null || r.money < s.floor);
    const head = !pick ? rows.some(r => r.moneyGain == null) ? `<div class="spa-sub">${unknownMoney(s)}</div>`
      : '<div class="spa-head">Every skill that adds anything is at its highest level.</div>'
      : `<div class="spa-head">${label(pick.skill)} ${pick.from} → ${pick.to} · ${plural(pick.cost, 'point')}</div>
         <div class="spa-sub">${byDamage ? `+${count(pick.damageGain)} damage a day, money ${money(pick.money)} a day` : `${signed(pick.moneyGain)} a day`}${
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
          war ? `<td class="num">+${count(r.damageGain)}</td>` : ''}<td class="num">${signed(r.moneyGain)}</td><td class="num">${
          byDamage ? `+${count(r.damageGain / r.cost)}` : signed(r.moneyGain == null ? null : r.moneyGain / r.cost)}</td></tr>`).join('')}</tbody>
      </table></div>
    </div>`;
  }

  // One row per player level, now and the next PLAN_LEVELS that bring skill
  // points: the points it puts in, or the free points it saves, and the day
  // at that level.
  function planCard(s, planned, score) {
    const war = s.mode === 'war', me = s.me, noMore = !SP.pointsAtLevel(me, me.level + 1);
    let levels = me.levels, free = me.free;
    const rows = !planned.steps.length ? '' : Array.from({ length: PLAN_LEVELS + 1 }, (_, i) => me.level + i)
      .filter(at => at === me.level || SP.pointsAtLevel(me, at)).map(at => {
      if (at > me.level) free += SP.pointsAtLevel(me, at);
      const from = levels;
      const bought = planned.steps.filter(step => step.level === at);
      for (const step of bought) { levels = { ...levels, [step.skill]: step.to }; free -= step.cost; }
      const day = score(levels, at);
      const what = bought.length ? `<div class="spa-chips">${chips(levels, from)}</div>`
        : `<span class="spa-sub">Save: ${plural(free, 'point')} free</span>`;
      return `<tr><td>${at === me.level ? 'Now' : `Level ${at}`}</td><td>${what}</td>
        <td class="num">${bought.reduce((t, step) => t + step.cost, 0) || ''}</td>${war ? `<td class="num">${count(day.damage)}</td>` : ''}<td class="num">${money(day.money)}</td></tr>`;
    }).join('');
    return `<div class="spa-card">
      <h3>As you level, without a reset</h3>
      <div class="spa-sub">${noMore ? `Levels past ${SP.SKILL_POINT_LEVELS} bring no skill points, so only your free points are left to put in`
        : `Each level's ${me.pointsPerLevel} points for the next ${PLAN_LEVELS} levels${me.level + PLAN_LEVELS > SP.SKILL_POINT_LEVELS ? `, up to level ${SP.SKILL_POINT_LEVELS}, the last that brings any` : ''}`}, never taking one back.</div>
      ${rows ? `<div class="spa-table-wrap"><table class="spa-table">
        <thead><tr><th>When</th><th>Put points in</th><th class="num">Points</th>${war ? '<th class="num">Damage a day</th>' : ''}<th class="num">Money a day</th></tr></thead>
        <tbody>${rows}</tbody></table></div>` : noMore && !me.free ? '' : `<div class="spa-sub">${
          score(me.levels).money == null ? unknownMoney(s) : 'Nothing left that adds anything.'}</div>`}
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
    if (!split) return `<div class="spa-card"><h3>Best split</h3><div class="spa-sub">${unknownMoney(s)}</div></div>`;
    const keep = SP.moneyWithoutReset(s.me, s.scoreEconomy);
    return `<div class="spa-card">
      <h3>Best split for your points</h3>
      <div class="spa-head">${money(split.money)} a day · ${split.spent} of ${s.me.budget} points</div>
      <div class="spa-chips">${chips(split.levels)}</div>
      <div class="spa-sub">All your points are free. ${split.money - keep > 0.005
        ? `Following the plan above gives ${money(keep)} a day, ${money(split.money - keep)} less.` : 'The plan above gets there too.'}</div>
    </div>`;
  }

  function resetCard(s) {
    const { me } = s, r = me.reset;
    if (!me.spent) return '';
    const when = r.availableAt ? ` The next one is allowed from ${Figures.moment(r.availableAt)}.` : '';
    return `<div class="spa-card">
      <h3>Moving your points to war</h3>
      <div class="spa-sub">The plan above keeps the points you've spent and adds war points as you level. To move the
        spent ones as well, a reset refunds all ${plural(me.spent, 'point')}, ${r.free ? 'free for you' : `for ${money(r.cost)}`}.${when}
        To plan a whole war split with gear to match, use the <a href="#fighting-build">Fighting Build Optimiser</a>.</div>
    </div>`;
  }

  function render() {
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
    <p>Level N of a skill costs N points, and each player level up to ${SP.SKILL_POINT_LEVELS} brings ${state.me.pointsPerLevel} more;
    the levels after it bring mastery points instead, each a level added to a skill.</p>`;

  // --- Wiring ---

  let asked = '';
  async function run(username, mode) {
    asked = username;
    const params = hashParams();
    params.set('u', username);
    if (mode) params.set('build', mode);
    writeHash('sp-advisor', params);
    const token = ++loadToken;
    planning?.stop();
    planning = null;
    state = null;
    setStatus('');
    $out.innerHTML = '';
    steps.reset();
    try {
      const s = await load(username, mode);
      if (token !== loadToken) return;
      if (s.mode === 'war') await loadWar(s);
      if (token !== loadToken) return;
      setStatus('');
      state = s;
      RecentPlayers.remember(s.player.username);
      steps.fadeOut(400);
      render();
      if (s.naming) nameCompanies(s);
    } catch (e) {
      if (token !== loadToken) return;
      steps.hide();
      setStatus(e.message, true);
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
      if (state !== s) return;
      setStatus('');
      render();
    } catch (e) {
      if (state !== s) return;
      setStatus('');
      if (s.mode !== mode) return;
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

  return {
    // Runs again only for another name, or with `refresh`; ?build=war|economy
    // picks the build.
    activate(params, { refresh = false } = {}) {
      const u = params.get('u');
      const mode = ['war', 'economy'].includes(params.get('build')) ? params.get('build') : undefined;
      if (refresh || asked.toLowerCase() !== u.toLowerCase()) run(u, mode);
      else if (state && mode && mode !== state.mode) setMode(mode);
    },
  };
})();
