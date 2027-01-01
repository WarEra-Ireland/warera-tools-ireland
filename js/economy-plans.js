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
 *    snapshotFor(planning, n)    the planner's snapshot for n companies. A
 *                                company that didn't load is one of the n: it
 *                                may be running
 *    planOf(planning, snapshot, result)  the planner's answer as
 *                                EconomyCore reads it but for its trainings,
 *                                null when it has none
 *    plan(planning, n)           the plan for n companies with its trainings,
 *                                made in this thread; null when there is none
 *    withPlans(economy, plans, { later, planning })
 *                                the economy (or a Fighting Build snapshot)
 *                                with { [count]: plan } beside those it has
 *                                already; no plans at all with null. A count
 *                                in `later` is planned on `planning` in this
 *                                thread, once a day with so many companies
 *                                is asked for
 *    here(economy, counts)       the same, planned in this thread
 *    inBrowser(planning, account)  planning as the player set the planner up
 *                                in this browser, with the plans Employee
 *                                Training keeps there
 *    start(planning, { counts, workerFactory, workers, onPlan })
 *                                planned in workers (employee-planner-worker's),
 *                                counts in the order given: { done, stop }.
 *                                Their snapshots are made here in steps, the
 *                                page answering in between.
 *                                done resolves to { [count]: plan }, or null
 *                                when one of them could not be planned, a
 *                                worker went silent or it was stopped. onPlan(count, plan, { snapshot,
 *                                result }) hears each.
 *    trainingsRead(economy, { workerFactory, workers })
 *                                today's trainings worked out in workers,
 *                                before a copy of the economy reads them all
 *                                (EconomySnapshot): resolves once they are,
 *                                those a worker couldn't do in this thread.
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
 *  every count it is asked about, or none, all from the same search (those
 *  it can hardly come to can wait in `later`): two searches of about the
 *  same worth over everyone's working life can differ by a tenth in a day's
 *  money, one keeping people who earn more and retire sooner.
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

  const runningFor = ({ team, market, now, settings }, count) => {
    const most = Math.max(0, count - team.missing.length);
    return [{ ...team, companyLimit: most }, market, { ...EA.sanitize(settings ?? null).settings, runCompanies: most }, now, null, { held: team.held }];
  };
  const priced = ({ snapshot }, { market }) => ({ ...snapshot, ppValue: market.ppValue });
  const snapshotFor = (planning, count) => priced(EA.snapshotOf(...runningFor(planning, count)), planning);
  // The same with the page answering in between; null once `live()` no longer holds.
  const snapshotSoon = async (planning, count, live) => {
    const made = await EA.inSteps(EA.snapshotSteps(...runningFor(planning, count)), live);
    return made && priced(made, planning);
  };

  /*
   *  The team once the plan is followed: { on (the planned companies that
   *  run), goods (company to product), base (the model's snapshot),
   *  arrangement }, those the planner leaves as they are in none of it. An
   *  empty company counts as planned (EconomySnapshot.emptyIn). The
   *  companies are on or off and make what the plan has them make; the
   *  employees are where they work today, and `arrangement` has where each
   *  goes. Normal days (EconomySnapshot.normalDays).
   */
  function followed(planning, snapshot, result) {
    const empty = ES.emptyIn(snapshot, planning.team), left = new Set(result.excluded.map(x => x.company).filter(id => !empty.has(id)));
    const planned = snapshot.companies.filter(c => !left.has(c.id));
    const { enabled = [], disabled = [] } = result.running || {};
    const on = new Set(planned.filter(c => enabled.includes(c.id) || !c.disabled && !disabled.includes(c.id)).map(c => c.id));
    const goods = new Map((result.switched || []).map(w => [w.company, w.product]));
    const margins = Object.fromEntries(planning.market.list.map(p => [p.code, p.perPP]));
    const normal = ES.normalDays({ ...snapshot, companies: planned, employees: snapshot.employees.filter(e => !left.has(e.company)) }, planning.team), { employees } = normal;
    const companies = normal.companies.map(c => {
      // None for a company with nobody in it: the model fills that in itself.
      const bonus = c.disabled ? c.onBonus : c.bonus;
      const made = goods.has(c.id) ? EP.retool({ ...c, bonus }, goods.get(c.id), { margins, types: planning.market.types }) : { ...c, bonus };
      return { ...made, disabled: !on.has(c.id) };
    });
    const known = new Set(employees.map(e => e.id));
    const arrangement = result.arrangement.filter(a => known.has(a.employee));
    const base = { ...normal, companies, tools: snapshot.tools.filter(t => !t.holder || known.has(t.holder)),
      ...(result.figures ? { toolboxValue: result.figures.toolboxValue } : {}), switches: undefined, running: undefined };
    return { on, goods, base, arrangement };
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
    const { on, goods, base, arrangement } = followed(planning, snapshot, result);
    const at = points => {
      const h = new EM.api.Snapshot(ES.atTotal(base, planning.team, points));
      try { return new Map(EM.api.evaluate(h, arrangement).employees.map(r => [r.id, r])); } finally { h.free(); }
    };
    const low = at(LOW), high = at(HIGH);
    const line = (id, of) => { const a = of(low.get(id)); return [a, (of(high.get(id)) - a) / (HIGH - LOW)]; };
    const person = new Map(base.employees.map(e => [e.id, e]));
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

  function withPlans(economy, plans, { later = [], planning } = {}) {
    if (!economy.production) return economy;
    const all = plans && { ...economy.production.plans, ...plans };
    // Not listed among the plans, so that going through them makes none.
    if (all) for (const count of later) if (!all[count]) {
      let made;
      Object.defineProperty(all, count, { get: () => made === undefined ? made = plan(planning, count) : made });
    }
    return Object.freeze({ ...economy, production: Object.freeze({ ...economy.production, plans: all && Object.freeze(all) }) });
  }

  /*
   *  What a plan's trainings are worth. Card odds and output move with the
   *  owner's Management, each about evenly, so a training's worth is close to
   *  a parabola in it: it is worked out at three totals, today's among them,
   *  and read between them.
   *  asked(...) has the totals and the team there as the plan leaves it: who
   *  works where, with which tool, on what, and the stats the game would give
   *  them there, over the plan's days: spare tools follow those that wear out.
   *  The game's own Luck and trainings a day stand for a company whose people
   *  stay the same. EmployeePlanner.trainingOutlooks answers for
   *  each, and withTrainings puts it on the plan: `trainings` by Management
   *  total, as EconomySnapshot has today's.
   */
  function asked(planning, snapshot, result) {
    const { totals = [], team } = planning, low = totals[0], high = totals.at(-1), now = team.managementPoints;
    const at = [...new Set([low, totals.includes(now) && now > low && now < high ? now : Math.round((low + high) / 2), high])].filter(Number.isFinite);
    const { base, arrangement } = followed(planning, snapshot, result), place = new Map(arrangement.map(a => [a.employee, a.company]));
    const holder = new Map(arrangement.filter(a => a.tool).map(a => [a.tool, a.employee]));
    const tools = base.tools.map(({ holder: _, ...t }) => holder.has(t.id) ? { ...t, holder: holder.get(t.id) } : t);
    const held = new Map(tools.filter(t => t.holder).map(t => [t.holder, t]));
    // The game's trait Production is the one on the product someone makes
    // today. The planner counts the traits that go by the product anew where
    // it switches a company, and hands out tools by that.
    const today = new Map(snapshot.companies.map(c => [c.id, c])), then = new Map(base.companies.map(c => [c.id, c]));
    const onGood = (e, c) => EM.api.goodProduction(e.traits, c.product ?? undefined, c.type ?? undefined);
    const traitProduction = (e, c) => e.traitProduction + (c.switch ? onGood(e, c) - onGood(e, today.get(e.company)) : 0);
    const { employees } = EP.moved(base.employees.map(e => {
      const equipped = held.get(e.id) || null;
      return { ...e, equipped, hasTool: !!equipped, traitProduction: traitProduction(e, then.get(place.get(e.id))) };
    }), place, result.running?.enabled);
    const settled = { ...base, employees, tools, companies: base.companies.map(({ switch: _, ...c }) => c) };
    return { at, snapshots: at.map(points => {
      const there = ES.atTotal(settled, team, points);
      return { ...there, employees: EP.reported(there) };
    }) };
  }
  function withTrainings(planning, plan, at, outlooks) {
    const person = new Map(plan.people.map(p => [p.id, p])), answers = outlooks.map(list => new Map(list.map(o => [o.id, o])));
    const learners = (outlooks[0] || []).filter(o => person.has(o.id) && answers.every(a => a.has(o.id)));
    const weights = points => at.map(a => at.reduce((w, b) => a === b ? w : w * (points - b) / (a - b), 1));
    return { ...plan, trainings: Object.fromEntries((planning.totals || []).map(points => {
      const w = weights(points);
      return [points, learners.flatMap(o => ES.trainingsOf({ ...o, value: answers.reduce((sum, a, i) => sum + w[i] * a.get(o.id).value, 0) },
        person.get(o.id).company, planning.market.ppValue))];
    })) };
  }

  function plan(planning, count) {
    const snapshot = snapshotFor(planning, count), result = EP.recommend(snapshot), made = planOf(planning, snapshot, result);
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

  /*
   *  Waits for a worker's word: silent(why) once none has come for a minute,
   *  counted a second at a time while the page is awake. On a locked phone the
   *  worker sleeps with the page, and is given its minute after. { heard, stop }
   */
  const SILENT = 60;
  function listen(silent) {
    let quiet = 0;
    const ticks = setInterval(() => { if (++quiet >= SILENT) { stop(); silent('The worker does not answer.'); } }, 1000);
    const stop = () => clearInterval(ticks);
    return { heard() { quiet = 0; }, stop };
  }

  function start(planning, { counts: list, workerFactory, workers = 1, onPlan = () => {} }) {
    const waiting = [...new Set(list)], left = new Set(waiting), plans = {}, running = new Set();
    let finish, over = false;
    const done = new Promise(resolve => { finish = resolve; });
    const leave = mate => { mate.listening?.stop(); mate.worker.terminate(); running.delete(mate); };
    const end = result => { if (over) return; over = true; for (const mate of [...running]) leave(mate); finish(result); };
    const failed = error => { console.warn('[economy plans]', error); end(null); };
    // One snapshot is made after another: the next reads most of its values
    // from what the last one worked out.
    let making = Promise.resolve();
    function work(worker) {
      const mate = { worker, listening: null };
      let current = null;
      running.add(mate);
      async function send(count) {
        if (over) return;
        const snapshot = await snapshotSoon(planning, count, () => !over);
        if (over) return;
        current = { count, snapshot };
        mate.listening = listen(failed);
        worker.postMessage({ runId: count, snapshot });
      }
      const next = () => {
        if (!waiting.length) return leave(mate);
        const count = waiting.shift();
        current = null;
        making = making.then(() => send(count)).catch(failed);
      };
      worker.onmessage = ({ data }) => {
        if (over || data.runId !== current?.count) return;
        mate.listening.heard();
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
          mate.listening.stop();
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

  // Each economy's trainings being worked out, so they are asked for once.
  const reading = new WeakMap();
  function trainingsRead({ trainings }, { workerFactory, workers = 1 }) {
    const lists = ES.waitingTrainings(trainings), waiting = lists?.totals;
    if (!waiting?.length) return Promise.resolve();
    if (!reading.has(trainings)) {
      const work = () => new Promise((resolve, reject) => {
        const worker = workerFactory();
        let listening = null;
        const end = settle => { listening?.stop(); worker.terminate(); settle(); };
        const lost = why => end(() => reject(new Error(why)));
        const next = () => {
          listening?.stop();
          if (!waiting.length) return end(resolve);
          listening = listen(lost);
          const points = waiting.shift();
          worker.postMessage({ kind: 'outlooks', runId: points, snapshots: lists.snapshotsAt(points) });
        };
        worker.onmessage = ({ data }) => {
          if (data.error) return lost(data.error);
          lists.put(data.runId, data.outlooks);
          next();
        };
        worker.onerror = event => { event.preventDefault?.(); lost(event.message || 'The worker stopped.'); };
        worker.onmessageerror = () => lost('The worker sent an unreadable answer.');
        next();
      });
      reading.set(trainings, Promise.allSettled(Array.from({ length: Math.min(workers, waiting.length) }, work)).then(all => {
        for (const { reason } of all) if (reason) console.warn('[economy trainings]', reason);
        for (const points of lists.totals) trainings[points];
      }));
    }
    return reading.get(trainings);
  }

  function shown(planning, { snapshot, result }, workerFactory) {
    const settings = EA.sanitize(planning.settings ?? null).settings;
    let search = null, stopped = false;
    async function carryOn() {
      // Read for how many companies may run, so without what scouts and trainings are worth.
      const own = EA.snapshotOf(planning.team, planning.market, settings, planning.now, null, { scouts: false, trainings: false }).snapshot;
      if (own?.running?.limit !== snapshot.running?.limit) return result;
      const { plan } = await Kept.carryOn({ quick: result, snapshot, shelf: planning.shelf, setting: Kept.settingOf(settings),
        items: EA.toolItems(planning.team, settings), whole: EA.isWhole(planning.team),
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

  return { counts, snapshotFor, planOf, plan, withPlans, here, inBrowser, start, trainingsRead, shown };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = EconomyPlans;
