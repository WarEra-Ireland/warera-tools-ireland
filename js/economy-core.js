/*
 *  ECONOMY CORE  (plain: no DOM, no network, no employee model)
 *  The economy rules every tool shares, and a player's economy day at a
 *  set of skills: self-work, trainings, companies and the manager job.
 *  Runs on pages and in the Fighting Build's search workers (global
 *  EconomyCore) and in Node (module.exports).
 *
 *  day(economy, skills, { count }) values a day. `economy` is what doesn't
 *  depend on the skills, read once (the Fighting Build's snapshot is one):
 *    config      { energyCostPerAction, regenDividedBy, managerJobLevel,
 *                  upgradesConfig: { automatedEngine: { levels } } }
 *    production  { items, prices: { code: { value } }, managerRate,
 *                  companies: [{ id, name, item, disabled, engineLevel,
 *                  breakRoom, notPlanned, days }] }, or null unloaded.
 *                  `days` is the employee model's (EconomySnapshot): by the
 *                  owner's Management total, the company's best roster and
 *                  its day { value, employeesIncome, engineExtra,
 *                  engineExtraPP, staff, manager, alone, hires }, without
 *                  the base engine; null when the model couldn't value it.
 *                  One whose record didn't load has `missing`, its place in
 *                  the player's list ({ id, place, of }). A day leaves out
 *                  the companies without `days` and names them (`unread`)
 *                  `plans`, when there: by how many companies may run, who
 *                  works where in them as Employee Training's planner has
 *                  it (EconomyPlans.planOf)
 *    trainings   the trainings a day's energy could pay for, each one's
 *                  money, company and employee: { [Management total]:
 *                  [{ value, company, employee }] } (none when absent). A
 *                  company the day doesn't run trains nobody, and nor does
 *                  an employee its roster lets go. A plan has its own for
 *                  its people, valued where it puts them
 *    profile     { level, countryId }, countries { id: { taxes } },
 *    settings    { managerRate }
 *  `skills` are the skills' values: { energy, production, companies,
 *  management }, strategic and mastery included.
 */
const EconomyCore = (() => {
  const HOURS_PER_DAY = 24;
  const ENERGY_PER_ACTION = 10;
  // Every player can run two companies before any company skill.
  const MIN_COMPANIES = 2;
  // How many companies may run at once, from the Companies skill's value.
  const companyLimit = value => Math.max(MIN_COMPANIES, Math.floor(value || 0));

  // The owner's Management and a hired manager each add this many percent
  // to every employee's output bonus per point (the game client's
  // managementBonusPercentPerLevel; the API's config doesn't carry it), with
  // no cap on either or both together: live rosters show 24% + 24%.
  const MANAGEMENT_PCT_PER_POINT = 2;
  const managementPct = (points) => (points || 0) * MANAGEMENT_PCT_PER_POINT;
  // What a company in its owner's core region adds to the same bonus.
  const CORE_REGION_PCT = 5;

  // An item's money per production point: (sale price − inputs) ÷ its
  // productionPoints, with `items` the config's items and priceOf(code) a
  // price or null. { sale, inputs, perPP }, or null when anything is unpriced.
  function marginPerPP(code, items, priceOf) {
    const item = items?.[code];
    const sale = priceOf(code);
    if (!(item?.productionPoints > 0) || sale == null) return null;
    let inputs = 0;
    for (const [input, qty] of Object.entries(item.productionNeeds || {})) {
      const p = priceOf(input);
      if (p == null) return null;
      inputs += qty * p;
    }
    return { sale, inputs, perPP: (sale - inputs) / item.productionPoints };
  }

  // An Automated Engine's PP a day at a level, from the config's
  // upgradesConfig.automatedEngine.levels.
  const engineDailyProd = (levels, level) => levels?.[level]?.stats?.dailyProd || 0;

  // The best-margin product among `codes` that has a price, ties to the
  // first code alphabetically: { item, margin } or null.
  const bestProduct = (codes, marginOf) => codes.map(code => ({ item: code, margin: marginOf(code) }))
    .filter(t => t.margin != null).sort((a, b) => b.margin - a.margin || a.item.localeCompare(b.item))[0] || null;

  // Self-work: each work makes the Production skill's value in PP of the
  // product (no bonus). A product that loses money isn't worked.
  function selfWork({ works, production, perPP }) {
    const pp = works * production;
    return { works, pp, income: pp * Math.max(0, perPP) };
  }

  /*
   *  One full energy bar spent on self-work, on the best-margin product
   *  among `companies` (company records) that has a price. `energy` is the
   *  bar's size, `production` the Production skill's value, `cost` the
   *  energy a work takes, `perPP(code)` a product's margin per PP or null.
   *  { energy, cost, actions, pp, profit, company, companies }: every
   *  company making that product earns the same per work, `company` is the
   *  first of them. null when a figure is missing or nothing has a price.
   */
  function fullBarSelfWork({ energy, production, cost, companies, perPP }) {
    if (![energy, production, cost].every(Number.isFinite) || energy < 0 || production < 0 || cost <= 0) return null;
    const actions = Math.floor(energy / cost);
    return selfWorkAmong({ energy, cost, actions, pp: actions * production }, companies, perPP);
  }

  // The same bar (fullBarSelfWork's `bar`, null for none) spent on the
  // best-margin product among other `companies`.
  const selfWorkAmong = (bar, companies, perPP) => {
    const best = bar && bestProduct([...new Set(companies.map(c => c.itemCode).filter(Boolean))], perPP);
    if (!best) return null;
    const making = companies.filter(c => c.itemCode === best.item);
    return { ...bar, profit: bar.pp * Math.max(0, best.margin), company: making[0], companies: making };
  };

  /*
   *  Where energy goes: trainings come first while each is worth more than
   *  a self-work, best first, as many as the actions pay for; the rest is
   *  self-worked. `actions` is the energy actions available (a fraction
   *  counts for self-work), `trainings` [{ value, count }] the trainings that
   *  could be done, `count` of each (1 unless given: a share of a Trainer's
   *  can be a part of one), `selfWork` one self-work's value, in the same unit.
   *  { trainings: how many are done, trainingValue, works: actions left for
   *  self-work, last: the last training the actions reach when trainings
   *  outnumber them (else null), marginal: what one action is worth, that
   *  training or a self-work, whichever is more }.
   */
  function spendEnergy({ actions, trainings = [], selfWork: perWork = 0 }) {
    const floor = Math.max(0, perWork);
    const limit = Math.max(0, Math.floor(actions));
    let offered = 0, reached = null, done = 0, trainingValue = 0;
    for (const t of [...trainings].sort((a, b) => b.value - a.value)) {
      const { value, count = 1 } = t, paid = Math.min(count, limit - offered);
      offered += count;
      // Thirds don't add up to the digit.
      if (!(paid > 1e-9)) continue;
      reached = t;
      if (value > floor) { done += paid; trainingValue += paid * value; }
    }
    const last = offered > limit + 1e-9 ? reached : null;
    return { trainings: done, trainingValue, works: actions - done, last, marginal: Math.max(floor, last?.value ?? floor) };
  }

  const median = (xs) => {
    if (!xs.length) return null;
    const s = [...xs].sort((a, b) => a - b), mid = s.length >> 1;
    return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  };

  // An item's margin at the economy's prices, the average of recent trades.
  const productMargin = (economy, code) => {
    const { items, prices } = economy.production;
    return marginPerPP(code, items, c => prices?.[c]?.value ?? null)?.perPP ?? null;
  };

  /*
   *  What the skills don't change, worked out once per economy: each owned
   *  company's margin and base engine output, the market's best product,
   *  the median company a new one copies, and the companies a day can't
   *  count (`unread`: their record or employees didn't load).
   *
   *  Self-work and new companies make the best-margin product among the
   *  companies a day runs (selfWorkTarget), the market's best when it runs
   *  none. `enabledTarget`, the best among the enabled companies, stands in
   *  when the day's companies are unknown.
   */
  const prepared = new WeakMap();
  function prepare(economy) {
    if (prepared.has(economy)) return prepared.get(economy);
    const production = economy.production;
    const engineLevels = economy.config.upgradesConfig?.automatedEngine?.levels;
    let out = null;
    if (production) {
      const companies = production.companies.map(c => ({ ...c, margin: c.item ? productMargin(economy, c.item) : null,
        enginePP: engineDailyProd(engineLevels, c.engineLevel) }));
      const enabled = companies.filter(c => !c.disabled && !c.missing), unread = companies.filter(c => !c.disabled && !c.days);
      const best = (codes) => bestProduct(codes, code => productMargin(economy, code));
      const marketBest = best(Object.keys(production.items));
      const enabledTarget = best([...new Set(enabled.map(c => c.item).filter(Boolean))]) || marketBest;
      const engineLevel = Math.round(median(enabled.map(c => c.engineLevel)) ?? 1);
      const template = {
        engineLevel, enginePP: engineDailyProd(engineLevels, engineLevel),
        slots: Math.max(1, Math.round(median(enabled.map(c => c.breakRoom)) ?? 1)),
      };
      // Prices the income can rest on, for staleness: every owned company's
      // (a disabled one can be turned back on), or the market's best.
      const codes = new Set(companies.length ? [] : marketBest ? [marketBest.item] : []);
      for (const c of companies) if (c.item) codes.add(c.item);
      for (const plan of Object.values(production.plans || {})) for (const code of Object.values(plan?.goods || {})) codes.add(code);
      for (const code of [...codes]) Object.keys(production.items[code]?.productionNeeds || {}).forEach(k => codes.add(k));
      out = { companies, enabled, unread, marketBest, enabledTarget, template, priceCodes: [...codes] };
    }
    prepared.set(economy, out);
    return out;
  }

  /*
   *  One company a day at the owner's Management total, from the employee
   *  model's table: the base engine at its margin, plus what the roster
   *  adds (Talks to Machines' share of the engine, output after wages, a
   *  manager kept only when they add more than they cost). A working
   *  company the model couldn't value, or whose product is unpriced, is
   *  unknown (value null; companyPortfolio leaves out the first). A disabled company is valued as if turned back
   *  on (the model values its own staff the same way); one that can't be
   *  valued, or wouldn't earn anything, stays off (`off`, value 0).
   */
  function companyDay(c, points) {
    const base = { id: c.id, name: c.name, item: c.item, margin: c.margin, disabled: c.disabled, engineLevel: c.engineLevel,
                   notPlanned: c.notPlanned ?? null, enginePP: c.enginePP };
    const none = { engineShare: 0, staff: [], manager: null, alone: null };
    const off = { ...base, ...none, value: 0, engineIncome: 0, employeesIncome: 0, off: true };
    const d = c.days?.[points];
    if (c.margin == null || !d) return c.disabled ? off : { ...base, ...none, value: null, engineIncome: null, employeesIncome: null };
    const engineIncome = c.enginePP * c.margin + d.engineExtra;
    if (c.disabled && !(engineIncome + d.employeesIncome > 0)) return off;
    return { ...base, value: engineIncome + d.employeesIncome, engineIncome, employeesIncome: d.employeesIncome,
             engineShare: c.enginePP > 0 ? d.engineExtraPP / c.enginePP : 0, staff: d.staff, manager: d.manager, alone: d.alone };
  }

  // The product self-work and new companies make: the best-margin one
  // among `rows`, the companies a day runs, or the market's best.
  const selfWorkTarget = (prep, rows) =>
    bestProduct([...new Set(rows.map(r => r.item).filter(Boolean))], code => rows.find(r => r.item === code).margin) || prep.marketBest;

  /*
   *  A company the plan runs, a day at a Management total: like companyDay,
   *  with the people the plan has there, on the good it makes. Everyone
   *  stays, and so does its manager, as the planner has it.
   */
  function plannedDay(economy, c, plan, points) {
    const read = ([low, more]) => low + more * points;
    const item = plan.goods[c.id] ?? c.item, margin = item === c.item ? c.margin : productMargin(economy, item);
    const contract = plan.managers[c.id] || null, people = plan.people.filter(p => p.company === c.id);
    const staff = people.map(p => ({ id: p.id, name: p.name, kept: true, outputPP: read(p.output), wage: p.wage, loot: p.loot,
      contribution: read(p.value) - read(p.engine) * margin, ...(p.from !== c.id ? { from: p.from } : {}) }));
    const extraPP = people.reduce((s, p) => s + read(p.engine), 0), pay = contract?.pay || 0;
    // A percent of the manager's adds as much as one of the owner's.
    const adds = contract ? people.reduce((s, p) => s + p.value[1], 0) / MANAGEMENT_PCT_PER_POINT * contract.bonusPct : 0;
    const engineIncome = (c.enginePP + extraPP) * margin;
    const employeesIncome = staff.reduce((s, e) => s + e.contribution, 0) - pay;
    return { id: c.id, name: c.name, item, margin, disabled: c.disabled, engineLevel: c.engineLevel, notPlanned: null, enginePP: c.enginePP,
             ...(item !== c.item ? { switchedFrom: c.item } : {}), ...(c.disabled ? { turnedOn: true } : {}),
             value: engineIncome + employeesIncome, engineIncome, employeesIncome, engineShare: c.enginePP > 0 ? extraPP / c.enginePP : 0,
             staff, manager: contract && { ...contract, adds, kept: true }, alone: null };
  }

  // The plan for `count` companies of `owned`, null without one.
  const planFor = (economy, count, owned) => economy.production?.plans?.[Math.min(count, owned)] || null;

  /*
   *  The companies a day runs of those owned, `count` at most: { kept,
   *  dropped, plan }. With the planner's plan for that many (`plan`), the
   *  companies it has on with the people it has in them; a company it leaves
   *  as it is stays with its own. Without one, the most profitable with the
   *  people they have today: a disabled one is turned back on when it earns
   *  more than a working one or there's a place for it. An unread company
   *  is in neither list, and takes a place: it may be running.
   */
  function runs(economy, prep, rows, count, points) {
    const plan = planFor(economy, count, rows.length), unread = new Set(prep.unread.map(c => c.id));
    if (plan) {
      const on = new Set(plan.on), stays = r => on.has(r.id) || (r.notPlanned && !r.disabled);
      return { plan, kept: rows.flatMap((r, i) => unread.has(r.id) || !stays(r) ? [] : [on.has(r.id) ? plannedDay(economy, prep.companies[i], plan, points) : r]),
               dropped: rows.filter(r => !unread.has(r.id) && !stays(r)) };
    }
    // Ties keep a working company before a disabled one, then the owned order.
    const order = rows.map((r, i) => i).filter(i => !rows[i].off && !unread.has(rows[i].id))
      .sort((a, b) => rows[b].value - rows[a].value || rows[a].disabled - rows[b].disabled || a - b);
    const keptSet = new Set(order.slice(0, Math.max(0, count - unread.size)));
    return { plan: null, kept: rows.flatMap((r, i) => keptSet.has(i) ? [r.disabled ? { ...r, turnedOn: true } : r] : []),
             dropped: rows.filter((r, i) => !unread.has(r.id) && !keptSet.has(i)) };
  }

  /*
   *  The company count is the Companies skill's capacity, built and run:
   *  owned companies (runs), the ones turned back on marked `turnedOn`, and
   *  for each place beyond them a new company like the median working one:
   *  its engine level and Break Room, each place an employee earning what
   *  the median current one would there (the model's output, wage and
   *  toolboxes, with no manager), making the self-work product
   *  (selfWorkTarget). Construction is free. `plan`, where the planner's
   *  was used: how many people move and companies make something else in it.
   *  `unread`: the companies left out of it all because they didn't load;
   *  the income is only unknown when that leaves none to count.
   */
  function companyPortfolio(economy, skills) {
    const count = companyLimit(skills.companies);
    const prep = prepare(economy);
    const unknown = { count, owned: 0, kept: [], dropped: [], newCompanies: 0, newCompany: null, plan: null, unread: prep?.unread || [],
                      target: prep?.enabledTarget || null, engineIncome: null, employeesIncome: null };
    if (!prep) return unknown;
    const points = skills.management || 0;
    const rows = prep.companies.map(c => companyDay(c, points));
    if (rows.some((r, i) => r.value == null && !prep.unread.includes(prep.companies[i]))) return { ...unknown, owned: rows.length };
    const { plan, kept, dropped } = runs(economy, prep, rows, count, points);
    if (prep.unread.length && !kept.length) return { ...unknown, owned: rows.length };
    const newCompanies = Math.max(0, count - rows.length);
    const target = selfWorkTarget(prep, kept);
    let newCompany = null;
    if (newCompanies && target) {
      const { template } = prep;
      const days = prep.enabled.flatMap(c => c.days?.[points]?.hires || []).map(h => h.outputPP * target.margin - h.wage + h.loot);
      const perEmployee = days.length ? Math.max(0, median(days)) : 0;
      newCompany = { engineLevel: template.engineLevel, slots: template.slots, perEmployee, hired: days.length > 0,
                     engineIncome: template.enginePP * target.margin, employeesIncome: template.slots * perEmployee };
    }
    if (newCompanies && !newCompany) return { ...unknown, owned: rows.length };
    const sum = (key) => kept.reduce((s, r) => s + r[key], 0) + newCompanies * (newCompany?.[key] || 0);
    return { count, owned: rows.length, kept, dropped, newCompanies, newCompany, target, unread: prep.unread,
             plan: plan && { moved: plan.moved, switched: plan.switched },
             engineIncome: sum('engineIncome'), employeesIncome: sum('employeesIncome') };
  }

  // The companies depend only on the Companies and Management values and
  // the economy, and dominate a day's cost, so they're kept per economy.
  const portfolios = new WeakMap();
  function companies(economy, skills) {
    let bySkills = portfolios.get(economy);
    if (!bySkills) portfolios.set(economy, bySkills = new Map());
    const key = `${skills.companies || 0},${skills.management || 0}`;
    if (!bySkills.has(key)) {
      if (bySkills.size >= 1024) bySkills.delete(bySkills.keys().next().value);
      bySkills.set(key, companyPortfolio(economy, skills));
    }
    return bySkills.get(key);
  }

  // Trainings at a Management total (card odds and output bonus move with it).
  const trainingsAt = (trainings, points) => trainings?.[points] || [];

  // Whether today's list, where a day with `portfolio` uses it, couldn't be
  // valued (null). A plan's people have their own.
  const trainingsUnread = (economy, points, portfolio) => (!portfolio.plan || portfolio.kept.some(c => c.notPlanned))
    && economy.trainings?.[points] === null;

  // Whether a day with `portfolio` does a training: its company runs and
  // keeps its employee. With the companies unknown, every training counts.
  function trains(portfolio, t) {
    if (portfolio.engineIncome == null) return true;
    const c = portfolio.kept.find(k => k.id === t.company);
    if (!c) return false;
    return !c.staff.length || c.staff.some(e => e.id === t.employee && e.kept);
  }

  // The trainings a day with `portfolio` can do, worked out once for it
  // (it goes with one Management total). A plan's people train as it values
  // them, in the company it puts them in; today's list is then only for the
  // companies the planner leaves as they are, and left unread when there are
  // none: reading it may be what works it out (EconomySnapshot).
  const countsToday = (economy, portfolio, plan) => !plan || portfolio.kept.some(c => !plan.on.includes(c.id));
  const doable = new WeakMap();
  function trainingsOf(economy, points, portfolio) {
    if (!doable.has(portfolio)) {
      const plan = portfolio.plan && planFor(economy, portfolio.count, portfolio.owned), on = new Set(plan?.on);
      const today = !countsToday(economy, portfolio, plan) ? [] : trainingsAt(economy.trainings, points).filter(t => !on.has(t.company) && trains(portfolio, t));
      doable.set(portfolio, plan ? [...trainingsAt(plan.trainings, points), ...today] : today);
    }
    return doable.get(portfolio);
  }

  // The economy for days with `count` companies, to hand to a worker: without
  // today's trainings where no such day counts them, else as it is.
  function forCount(economy, count) {
    const read = Object.keys(economy.trainings || {}).some(points => {
      const portfolio = companies(economy, { companies: count, management: +points });
      return countsToday(economy, portfolio, portfolio.plan && planFor(economy, portfolio.count, portfolio.owned));
    });
    return read ? economy : Object.freeze({ ...economy, trainings: Object.freeze({}) });
  }

  // A day's energy: it regenerates a tenth of the bar an hour, 10 an action.
  // It pays for the economy's trainings first (spendEnergy), those the
  // portfolio's companies and rosters do (trains), and the rest is
  // self-work at the portfolio's target.
  function energyDay(economy, skills, portfolio) {
    const target = portfolio.target;
    const cost = economy.config.energyCostPerAction || ENERGY_PER_ACTION;
    const actions = HOURS_PER_DAY / economy.config.regenDividedBy * (skills.energy || 0) / cost;
    const production = skills.production || 0;
    const spent = spendEnergy({ actions, trainings: trainingsOf(economy, skills.management || 0, portfolio),
      selfWork: target ? production * target.margin : 0 });
    const work = selfWork({ works: spent.works, production, perPP: target?.margin ?? 0 });
    return {
      selfWork: { worksPerDay: work.works, outputPP: work.pp, item: target?.item ?? null, margin: target?.margin ?? null,
                  income: target ? work.income : null },
      trainings: { count: spent.trainings, income: spent.trainingValue,
                   ...(trainingsUnread(economy, skills.management || 0, portfolio) ? { unread: true } : {}) },
    };
  }

  // The player's own manager job: their Management points at a rate per
  // point an hour (the market average unless set), after their country's
  // manager tax. Manager jobs open at a player level.
  function managerJob(economy, skills) {
    const points = skills.management || 0;
    const openAt = economy.config.managerJobLevel;
    if (openAt != null && (economy.profile.level ?? 0) < openAt) return { points, rate: null, taxPct: 0, openAt, income: 0, locked: true };
    const rate = economy.settings?.managerRate ?? economy.production?.managerRate ?? null;
    const taxPct = economy.countries?.[economy.profile.countryId]?.taxes?.manager || 0;
    return { points, rate, taxPct, openAt, locked: false,
             income: rate == null ? null : HOURS_PER_DAY * points * rate * (1 - taxPct / 100) };
  }

  // A day's money by stream, in the order a total adds them.
  const AMOUNTS = ['engines', 'selfWork', 'trainings', 'employees', 'managerJob'];

  /*
   *  The economy's day at these skills. `count`: the amounts the total adds
   *  (default all of AMOUNTS).
   *  { companies, selfWork, trainings, managerJob, amounts, total }: an
   *  amount is null when something it needs is unpriced, and so is a total
   *  that adds it. Trainings that couldn't be valued are marked `unread`, and
   *  the day goes on without them: all of today's, or, with a plan, those in
   *  the companies it leaves as they are.
   */
  function day(economy, skills, { count = AMOUNTS } = {}) {
    const portfolio = companies(economy, skills);
    const spent = energyDay(economy, skills, portfolio);
    const job = managerJob(economy, skills);
    const amounts = { engines: portfolio.engineIncome, selfWork: spent.selfWork.income, trainings: spent.trainings.income,
                      employees: portfolio.employeesIncome, managerJob: job.income };
    const counted = AMOUNTS.filter(k => count.includes(k)).map(k => amounts[k]);
    const total = counted.some(x => x == null) ? null : counted.reduce((s, x) => s + x, 0);
    return { companies: portfolio, selfWork: spent.selfWork, trainings: spent.trainings, managerJob: job, amounts, total };
  }

  return { MIN_COMPANIES, companyLimit, managementPct, CORE_REGION_PCT, marginPerPP, engineDailyProd,
           bestProduct, selfWork, fullBarSelfWork, selfWorkAmong, spendEnergy, prepare, companies, forCount, managerJob, day };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = EconomyCore;
