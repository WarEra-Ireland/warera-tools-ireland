/*
 *  ECONOMY PLANS  (the employee model; no DOM, no network)
 *  What a player's companies earn for each number of them that may run,
 *  with the companies on and the people in them as Employee Training's
 *  planner would have them. Going to war with 5 companies in place of 9,
 *  the best people of the 4 that close move into the 5 that stay, and
 *  those with trainings left go on training there: ranking the companies
 *  as they are staffed today misses both.
 *
 *  `planning` (EconomySnapshot.build's) is the team and market a plan is
 *  made on, and the Management totals its trainings are asked for at. One
 *  plan is made for each count, at today's Management: what someone earns
 *  grows evenly with the owner's Management points, so a plan is valued at
 *  two totals and read at any (EconomyCore.companyPortfolio), and another
 *  Management seldom asks for another plan.
 *
 *  Trainings are valued on the plan too: someone it moves trains in their
 *  new company, on the product it makes and beside the people there.
 *
 *    counts(economy)             the counts that differ: from the 2 every
 *                                player may run to all they own
 *    snapshotFor(planning, n)    the planner's snapshot for n companies, null
 *                                when it can't plan this team
 *    planOf(planning, snapshot, result)  the planner's answer as
 *                                EconomyCore reads it but for its trainings,
 *                                null when it has none
 *    plan(planning, n)           the plan for n companies with its trainings,
 *                                made in this thread; null when there is none
 *    withPlans(economy, plans)   the economy (or a Fighting Build snapshot)
 *                                with { [count]: plan } beside those it has
 *                                already; no plans at all with null
 *    here(economy, counts)       the same, planned in this thread
 *    inBrowser(planning, account)  planning as the player set the planner up
 *                                in this browser, with the plans Employee
 *                                Training keeps there
 *    start(planning, { counts, workerFactory, workers, onPlan })
 *                                planned in workers (employee-planner-worker's),
 *                                counts in the order given: { done, stop }.
 *                                done resolves to { [count]: plan }, or null
 *                                when one of them could not be planned or it
 *                                was stopped. onPlan(count, plan, { snapshot,
 *                                result }) hears each.
 *    shown(planning, { snapshot, result }, workerFactory)
 *                                the plan Employee Training shows in this
 *                                browser, from today's quick search: what is
 *                                left of a kept one and its short longer
 *                                search (EmployeeKeptPlan.carryOn). To name
 *                                what to do, { done, stop }; done resolves
 *                                to a plan without trainings (planOf's), or
 *                                null when it failed.
 *
 *  A count without a plan is ranked as before. What a company more is worth
 *  is the difference between two plans, so an economy should have one for
 *  every count it is asked about, or none, all from the same search: two
 *  searches of about the same worth over everyone's working life can differ
 *  by a tenth in a day's money, one keeping people who earn more and retire
 *  sooner.
 */
const EconomyPlans = (() => {
  const inNode = typeof module !== 'undefined' && module.exports;
  const EC = inNode ? require('./employee-core.js') : EmployeeCore;
  const EA = inNode ? require('./employee-assignments.js') : EmployeeAssignments;
  const EP = inNode ? require('./employee-planner.js') : EmployeePlanner;
  const EM = inNode ? require('./employee-model.js') : EmployeeModel;
  const Kept = inNode ? require('./employee-kept-plan.js') : EmployeeKeptPlan;
  const Economy = inNode ? require('./economy-core.js') : EconomyCore;
  const ES = inNode ? require('./economy-snapshot.js') : EconomySnapshot;

  const HOURS = 24;
  // The two Management totals a plan is valued at.
  const LOW = 0, HIGH = 10;

  function counts(economy) {
    const owned = economy.production?.companies.length ?? 0, least = Math.min(Economy.MIN_COMPANIES, owned);
    return owned ? Array.from({ length: owned - least + 1 }, (_, i) => i + least) : [];
  }

  function snapshotFor({ team, market, now, settings }, count) {
    const { snapshot } = EA.snapshotOf({ ...team, companyLimit: count }, market, { ...EA.sanitize(settings ?? null).settings, runCompanies: count }, now);
    return snapshot ? { ...snapshot, ppValue: market.ppValue } : null;
  }

  /*
   *  The team once the plan is followed: { on (the planned companies that
   *  run), goods (company to product), companies, employees, arrangement },
   *  those the planner leaves as they are in none of it. The companies are on
   *  or off and make what the plan has them make; `employees` are where they
   *  work today, and `arrangement` has where each goes. A normal day: someone
   *  away works in it like everyone else.
   */
  function followed(planning, snapshot, result) {
    const left = new Set(result.excluded.map(x => x.company).filter(id => !snapshot.companies.find(c => c.id === id)?.vacant));
    const planned = snapshot.companies.filter(c => !left.has(c.id));
    const { enabled = [], disabled = [] } = result.running || {};
    const on = new Set(planned.filter(c => enabled.includes(c.id) || !c.disabled && !disabled.includes(c.id)).map(c => c.id));
    const goods = new Map((result.switched || []).map(w => [w.company, w.product]));
    const margins = Object.fromEntries(planning.market.list.map(p => [p.code, p.perPP]));
    const daysLeft = new Map(planning.team.companies.flatMap(x => x.employees).map(e => [e._id, e.retireInDays]));
    const companies = planned.map(({ excluded, ...c }) => {
      const bonus = (c.disabled ? c.onBonus : c.bonus)
        ?? snapshot.managementPct + (c.managerPct || 0) + (c.coreCountry && c.coreCountry === snapshot.ownerCountry ? 5 : 0);
      const made = goods.has(c.id) ? EP.retool({ ...c, bonus }, goods.get(c.id), { margins, types: planning.market.types }) : { ...c, bonus };
      return { ...made, disabled: !on.has(c.id) };
    });
    const employees = snapshot.employees.filter(e => !left.has(e.company)).map(({ awayHours, missedDays, ...e }) => ({ ...e, retireInDays: daysLeft.get(e.id) }));
    const known = new Set(employees.map(e => e.id));
    const arrangement = result.arrangement.filter(a => known.has(a.employee));
    return { on, goods, companies, employees, arrangement };
  }

  /*
   *  { on, goods: { company: product }, people: [{ id, name, company, from,
   *  value, output, engine, wage, loot }], managers: { company: { bonusPct,
   *  pay, inactive } }, moved, switched, tools, enabled, disabled }: `moved`
   *  is how many people work in another company than today, `switched` how
   *  many companies make something else, `tools` how many people's tools
   *  change; the last two are company ids.
   *  `value`, `output` and `engine` (the engine output Talks to Machines
   *  adds) are [at LOW, for each point more]. `value` is a day's money,
   *  averaged over the days of the plan the person works: someone just moved
   *  has their specialization to build up, and one who retires leaves the
   *  figure, not a gap in it. Wages, managers' pay and output are a day's too.
   *  Trainings are left out of it (EconomyCore.day adds what the energy pays
   *  for, from the plan's `trainings`: withTrainings).
   *  `on` names the planned companies that run; one the planner leaves as it
   *  is ("not planned") is in none of it.
   */
  function planOf(planning, snapshot, result) {
    if (!result?.valid) return null;
    const { on, goods, companies, employees, arrangement } = followed(planning, snapshot, result), known = new Set(employees.map(e => e.id));
    const base = { ...snapshot, employees, tools: snapshot.tools.filter(t => !t.holder || known.has(t.holder)), trainingQuota: 0,
      ...(result.figures ? { toolboxValue: result.figures.toolboxValue } : {}), switches: undefined, running: undefined };
    const at = points => {
      const managementPct = Economy.managementPct(points), change = managementPct - snapshot.managementPct;
      const h = new EM.api.Snapshot({ ...base, managementPct, companies: companies.map(c => ({ ...c, bonus: c.bonus + change })) });
      try { return new Map(EM.api.evaluate(h, arrangement).employees.map(r => [r.id, r])); } finally { h.free(); }
    };
    const low = at(LOW), high = at(HIGH);
    const line = (id, of) => { const a = of(low.get(id)); return [a, (of(high.get(id)) - a) / (HIGH - LOW)]; };
    const person = new Map(employees.map(e => [e.id, e]));
    const people = arrangement.filter(a => on.has(a.company) && low.has(a.employee) && EC.workingDays(person.get(a.employee)) > 0).map(a => {
      const e = person.get(a.employee), days = Math.min(snapshot.days, EC.workingDays(e));
      return { id: e.id, name: e.name, company: a.company, from: e.company, value: line(e.id, r => r.value / days),
        output: line(e.id, r => HOURS * r.output), engine: line(e.id, r => HOURS * r.engineOutput), wage: HOURS * low.get(e.id).wage, loot: HOURS * low.get(e.id).loot };
    });
    const entries = planning.team.companies.filter(x => on.has(x.company._id));
    const { enabled = [], disabled = [] } = result.running || {};
    return {
      on: [...on], goods: Object.fromEntries(goods), people,
      managers: Object.fromEntries(entries.filter(x => x.manager).map(({ company, manager }) => [company._id, manager.isInactive
        ? { bonusPct: 0, pay: 0, inactive: true } : { bonusPct: manager.productionBonusPercent || 0, pay: HOURS * (manager.hourlyWage || 0), inactive: false }])),
      moved: people.filter(p => p.from !== p.company).length, switched: goods.size, enabled, disabled,
      tools: arrangement.filter(a => (a.tool ?? null) !== (person.get(a.employee).equipped?.id ?? null)).length,
    };
  }

  const withPlans = (economy, plans) => !economy.production ? economy
    : Object.freeze({ ...economy, production: Object.freeze({ ...economy.production, plans: plans && Object.freeze({ ...economy.production.plans, ...plans }) }) });

  /*
   *  What a plan's trainings are worth. Card odds and output move with the
   *  owner's Management, each about evenly, so a training's worth is close to
   *  a parabola in it: it is worked out at three totals, today's among them,
   *  and read between them.
   *  asked(...) has the totals and the team there as the plan leaves it: who
   *  works where, with which tool, on what, and the stats the game would give
   *  them there. The game's own Luck and trainings a day stand for a company
   *  whose people stay the same. EmployeePlanner.trainingOutlooks answers for
   *  each, and withTrainings puts it on the plan: `trainings` by Management
   *  total, as EconomySnapshot has today's.
   */
  function asked(planning, snapshot, result) {
    const { totals = [], team } = planning, low = totals[0], high = totals.at(-1), now = team.managementPoints;
    const at = [...new Set([low, totals.includes(now) && now > low && now < high ? now : Math.round((low + high) / 2), high])].filter(Number.isFinite);
    const { companies, employees: people, arrangement } = followed(planning, snapshot, result);
    const place = new Map(arrangement.map(a => [a.employee, a])), known = new Set(place.keys());
    const others = new Set(result.running?.enabled);
    for (const e of people) if (place.get(e.id).company !== e.company) others.add(e.company).add(place.get(e.id).company);
    const holder = new Map(arrangement.filter(a => a.tool).map(a => [a.tool, a.employee]));
    const tools = snapshot.tools.filter(t => !t.holder || known.has(t.holder)).map(({ holder: _, ...t }) => holder.has(t.id) ? { ...t, holder: holder.get(t.id) } : t);
    const held = new Map(tools.filter(t => t.holder).map(t => [t.holder, t]));
    const employees = people.map(e => {
      const { company } = place.get(e.id), equipped = held.get(e.id) || null;
      return { ...e, company, equipped, hasTool: !!equipped, ...(company !== e.company ? { tenure: 0, moveAgeHours: 0 } : {}),
        ...(others.has(company) ? { trainingLuck: undefined, observed: {} } : {}) };
    });
    const base = { ...snapshot, employees, tools, days: 1, trainingQuota: 0, ...(result.figures ? { toolboxValue: result.figures.toolboxValue } : {}),
      switches: undefined, running: undefined };
    return { at, snapshots: at.map(points => {
      const managementPct = Economy.managementPct(points), change = managementPct - snapshot.managementPct;
      const there = { ...base, managementPct, management: Math.max(0, (team.management || 0) + points - now),
        companies: companies.map(c => ({ ...c, bonus: c.bonus + change })) };
      const rows = new Map((EP.evaluate(there).employees || []).map(r => [r.id, r]));
      return { ...there, employees: employees.map(e => {
        const r = rows.get(e.id);
        return r ? { ...e, trainingLuck: r.luck, observed: { luck: r.luck, trainingsPerDay: r.trainingsPerDay, production: r.production,
          responsibility: r.responsibility, happiness: r.happiness, bonus: r.bonus, output: r.output } } : e;
      }) };
    }) };
  }
  function withTrainings(planning, plan, at, outlooks) {
    const person = new Map(plan.people.map(p => [p.id, p])), answers = outlooks.map(list => new Map(list.map(o => [o.id, o])));
    const learners = (outlooks[0] || []).filter(o => person.has(o.id) && answers.every(a => a.has(o.id)));
    const weights = points => at.map(a => at.reduce((w, b) => a === b ? w : w * (points - b) / (a - b), 1));
    return { ...plan, trainings: Object.fromEntries((planning.totals || []).map(points => {
      const w = weights(points);
      return [points, learners.flatMap(o => ES.trainingsOf({ ...o, value: answers.reduce((sum, a, i) => sum + w[i] * a.get(o.id).value, 0) },
        person.get(o.id), planning.market.ppValue))];
    })) };
  }

  function plan(planning, count) {
    const snapshot = snapshotFor(planning, count), result = snapshot && EP.recommend(snapshot), made = snapshot && planOf(planning, snapshot, result);
    if (!made) return null;
    const { at, snapshots } = asked(planning, snapshot, result);
    return withTrainings(planning, made, at, snapshots.map(EP.trainingOutlooks));
  }
  function here(economy, list) {
    if (!economy.planning) return economy;
    const plans = list.map(n => [n, plan(economy.planning, n)]);
    return withPlans(economy, plans.every(([, p]) => p) ? Object.fromEntries(plans) : null);
  }

  const inBrowser = (planning, account) => planning
    && { ...planning, settings: EA.savedSettings(account), shelf: Kept.shelf(() => localStorage, account) };

  function start(planning, { counts: list, workerFactory, workers = 1, onPlan = () => {} }) {
    const waiting = [...new Set(list)], left = new Set(waiting), plans = {}, running = new Set();
    let finish, over = false;
    const done = new Promise(resolve => { finish = resolve; });
    const end = result => { if (over) return; over = true; for (const w of running) w.terminate(); running.clear(); finish(result); };
    const failed = error => { console.warn('[economy plans]', error); end(null); };
    function work(worker) {
      let current = null;
      running.add(worker);
      const next = () => {
        if (!waiting.length) { running.delete(worker); worker.terminate(); return; }
        const count = waiting.shift(), snapshot = snapshotFor(planning, count);
        if (!snapshot) throw new Error('This team cannot be planned.');
        current = { count, snapshot };
        worker.postMessage({ runId: count, snapshot });
      };
      worker.onmessage = ({ data }) => {
        if (over || data.runId !== current?.count) return;
        const { count, snapshot } = current;
        try {
          if (data.type === 'done') {
            const made = planOf(planning, snapshot, data.result);
            if (!made) throw new Error('The planner has no plan for these companies.');
            const { at, snapshots } = asked(planning, snapshot, data.result);
            Object.assign(current, { result: data.result, made, at });
            worker.postMessage({ kind: 'outlooks', runId: count, snapshots });
            return;
          }
          if (data.type !== 'outlooks') return;
          if (data.error) throw new Error(data.error);
          const plan = withTrainings(planning, current.made, current.at, data.outlooks);
          plans[count] = plan;
          left.delete(count);
          onPlan(count, plan, { snapshot, result: current.result });
          if (!left.size) end(plans); else if (!over) next();
        } catch (error) { failed(error); }
      };
      worker.onerror = event => { event.preventDefault?.(); failed(event.message || 'The planner stopped.'); };
      next();
    }
    if (!left.size) end(plans);
    try { for (let i = Math.min(workers, waiting.length); i > 0; i--) work(workerFactory()); } catch (error) { failed(error); }
    return { done, stop: () => end(null) };
  }

  function shown(planning, { snapshot, result }, workerFactory) {
    const settings = EA.sanitize(planning.settings ?? null).settings;
    let search = null, stopped = false;
    async function carryOn() {
      const own = EA.snapshotOf(planning.team, planning.market, settings, planning.now).snapshot;
      if (own?.running?.limit !== snapshot.running?.limit) return result;
      const { plan } = await Kept.carryOn({ quick: result, snapshot, shelf: planning.shelf, setting: Kept.settingOf(settings),
        items: EA.toolItems(planning.team, settings), whole: !planning.team.companies.some(x => x.rosterMissing),
        async search({ plan, wanted = null, ms = 0 }) {
          if (stopped) return { plan, stopped: true };
          search = EA.searchLonger({ plan, snapshot, wanted, ms, workerFactory, ...(wanted ? { workers: 1 } : {}) });
          return search.done;
        } });
      return plan;
    }
    return { done: carryOn().then(plan => planOf(planning, snapshot, plan)).catch(error => { console.warn('[economy plans]', error); return null; }),
             stop() { stopped = true; search?.stop(); } };
  }

  return { counts, snapshotFor, planOf, plan, withPlans, here, inBrowser, start, shown };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = EconomyPlans;
