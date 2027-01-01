/*
 *  ECONOMY SNAPSHOT  (network and the employee model; no DOM)
 *  The economy part of a player's snapshot, valued by the employee model
 *  once, so that EconomyCore.day() only looks values up (it runs in search
 *  workers, which don't load the model).
 *
 *  load(player) fetches the companies, their employees, managers and
 *  regions, product trades, the PP value and manager pay (EconomyInputs,
 *  which needs no model); build(raw) turns
 *  them into the economy EconomyCore.day() values (its header has the
 *  shape). Each company carries `days`: by owner's Management total, the
 *  model's best roster and its day. `trainings` holds, by the same totals,
 *  the trainings a day's energy could pay for, each in money: a total's are
 *  worked out when they are first read (trainingLists).
 *
 *  teamOf and marketOf shape the API's answers as the employee model's
 *  snapshot (EmployeeAssignments.snapshotOf) reads them; Employee Training
 *  and the Product Picker build their teams with them too.
 */
const EconomySnapshot = (() => {
  const inNode = typeof module !== 'undefined' && module.exports;
  const EC = inNode ? require('./employee-core.js') : EmployeeCore;
  const EA = inNode ? require('./employee-assignments.js') : EmployeeAssignments;
  const EP = inNode ? require('./employee-planner.js') : EmployeePlanner;
  const EM = inNode ? require('./employee-model.js') : EmployeeModel;
  const Economy = inNode ? require('./economy-core.js') : EconomyCore;
  const Managers = inNode ? require('./manager-core.js') : ManagerCore;
  const Skills = inNode ? require('./skill-rules.js') : SkillRules;
  const Inputs = inNode ? require('./economy-inputs.js') : EconomyInputs;

  const HOURS = 24;
  // A roster change has to gain more than this to be made.
  const EPS = 1e-9;
  const iso = (t) => t == null ? null : new Date(t).toISOString();
  const listOf = (data) => Array.isArray(data) ? data : (data?.items || []);

  // --- The model's inputs ---

  // The owner's Management level for training card odds, as the game reads
  // it: the skill's total less its value at level 0 (level 10 with value and
  // total 11 reads as 10).
  const managementLevel = sk => !sk ? 0 : sk.total == null ? Math.max(0, sk.level || 0)
    : Math.max(0, sk.total - ((sk.value ?? sk.total) - (sk.level ?? 0)));

  /*
   *  A player's team as the model reads it. `user` is user.getUserById's
   *  answer; each of `companies` is { company (company.getById), employees
   *  (employee.getCompanyEmployees, null when it didn't load), region
   *  (region.getById), incomeTax (the region's country's employee tax),
   *  manager (manager.getByCompanyId: null for none, undefined when it
   *  didn't load) }, with anything else carried over to the entry.
   *  `homeIncomeTax` is the owner's own country's employee tax. `missing`
   *  has the companies whose own record didn't load (EmployeeTeam.companies').
   */
  function teamOf({ user, companies, homeIncomeTax, toolLog, missing = [], held = null }) {
    const energy = user.skills?.energy, slots = user.skills?.companies;
    return {
      userId: user._id,
      username: user.username,
      management: managementLevel(user.skills?.management),
      // Management points with strategic resources, which set the owner's bonus.
      managementPoints: user.skills?.management?.total ?? 0,
      country: user.country || null,
      // The most of these companies that may run at once; null when the skill
      // didn't load. One that didn't load may be running, so it takes a place.
      companyLimit: slots ? Math.max(0, Economy.companyLimit(slots.total ?? slots.value) - missing.length) : null,
      missing,
      homeIncomeTax,
      energy: energy?.total ?? null,
      // The bar as read now; Employee Training adds what regenerates after.
      energyBar: { value: energy?.currentBarValue ?? null, max: energy?.total ?? null, regen: energy?.hourlyBarRegen ?? 0, at: Date.now() },
      ...(toolLog !== undefined ? { toolLog } : {}),
      // Where a free slot is kept for a hire on the way: the planner moves nobody into it.
      ...(held?.length ? { held } : {}),
      companies: companies.map(({ company, employees, region, incomeTax, manager, ...rest }) => ({
        ...rest, company,
        employees: (Array.isArray(employees) ? employees : []).filter(e => !e.leftAt).map(e => ({ ...e, traits: EC.currentTraits(e.traits) })),
        rosterMissing: !Array.isArray(employees),
        region: region || null, incomeTax,
        // An inactive manager (offline 3 days) gives no bonus, whatever the contract says.
        managerPct: manager === undefined ? null : manager?.isInactive ? 0 : manager?.productionBonusPercent || 0,
        manager,
      })),
    };
  }

  /*
   *  Product margins over the PP value, as the model reads them. `config`
   *  is the game config, `price(code)` a product's price (recent trades) or
   *  null, `gameValues` gameStat.getPpMoneyValueByItem (for the game's own
   *  margins), `wageStats` managerOffer.getWageStats.
   */
  function marketOf({ config, ppValue, price, gameValues = null, wageStats = null }) {
    const items = config?.items || {};
    const codes = Object.keys(items).filter(c => items[c]?.productionPoints);
    const list = codes.flatMap(code => {
      const perPP = ppValue > 0 ? Economy.marginPerPP(code, items, price)?.perPP : null;
      return perPP == null ? [] : [{ code, perPP, ratio: perPP / ppValue }];
    }).sort((a, b) => b.ratio - a.ratio);
    return {
      ppValue: ppValue > 0 ? ppValue : null, list,
      types: Object.fromEntries(codes.map(c => [c, items[c].type])),
      rarity: Object.fromEntries(codes.map(c => [c, items[c].rarity])),
      // The game's own prices, only for the "Game:" line that repeats its card profit.
      gameMargin: gameValues && ppValue > 0 ? EC.gameMargins(items, gameValues, ppValue) : {},
      engineLevels: config?.upgradesConfig?.automatedEngine?.levels || {},
      // Manager pricing: Management levels → points, and the market's rate band per point.
      managementLevels: config?.skills?.management?.levels || null,
      managerRates: Managers.rateBand(wageStats, config?.skills?.management?.levels),
      // Product switches: the concrete a switch takes, priced at recent trades.
      concretePrice: price('concrete') ?? null, changeItemCost: config?.company?.changeItemCost ?? 5,
      // What a steel sells for, at recent trades (a tool craft takes some); null when none traded.
      steelPrice: price('steel') ?? null,
    };
  }

  // --- The model's values ---

  /*
   *  The owner's Management totals a build can reach: each ordinary level's
   *  value with the mastery put in it, with and without strategic
   *  resources (a Private Mercenary gets none), and every whole total
   *  between. `skill` is the profile's management record, `values` the
   *  config's values by level.
   */
  function managementTotals(values, skill) {
    if (!values?.length) return [];
    const mastery = Skills.masteryOf(skill), strategic = skill?.strategic || 0;
    const reach = values.map((_, level) => Skills.skillValueAtLevel(values, Skills.effectiveLevel(level, mastery)));
    const all = [...reach, ...reach.map(v => v + strategic), skill?.total].filter(Number.isFinite);
    const lo = Math.floor(Math.min(...all)), hi = Math.ceil(Math.max(...all));
    return Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);
  }

  /*
   *  The model's best roster for one company, on a decoded snapshot that
   *  plans only that company (`h`): its day with everyone, then letting go
   *  whoever gains the company most, one at a time while that pays, and
   *  each employee working alone. A tie keeps the larger roster.
   *  { full, best }, each { kept, value, rows }: `value` the model's first
   *  day without the base engine, `rows` its hour-0 rows by id.
   */
  function bestRoster(h, company, members) {
    const memo = new Map();
    const run = (kept) => {
      const key = kept.map(e => e.id).join(',');
      if (!memo.has(key)) {
        const r = EM.api.evaluate(h, kept.map(e => ({ employee: e.id, company: company.id, tool: e.equipped?.id || null })));
        memo.set(key, { kept, value: r.byCompany.find(c => c.id === company.id)?.value ?? 0, rows: new Map(r.employees.map(row => [row.id, row])) });
      }
      return memo.get(key);
    };
    const better = (a, b) => b.value > a.value + EPS ? b : a;
    const full = run(members);
    let best = full;
    while (best.kept.length) {
      const next = best.kept.map(e => run(best.kept.filter(x => x !== e))).reduce(better);
      if (next === best || next.value <= best.value + EPS) break;
      best = next;
    }
    if (members.length > 1) for (const e of members) best = better(best, run([e]));
    return { full, best };
  }

  /*
   *  One company's day at a Management total from its best rosters with
   *  and without its manager (`withManager`, `without`; without is absent
   *  when there's no active manager to let go). A hired manager costs their
   *  hourly pay and is let go when they add less; an inactive one gives no
   *  bonus and costs nothing. Money is a day's; the base engine is
   *  EconomyCore's (enginePP), so engineIncome here is what the employees
   *  add to it (Talks to Machines).
   */
  function companyDay(c, members, contract, withManager, without) {
    const active = contract && !contract.isInactive;
    const pay = active ? HOURS * (contract.hourlyWage || 0) : 0;
    const adds = without ? withManager.best.value - without.best.value : 0;
    const keptManager = !without || adds > pay;
    const chosen = keptManager ? withManager : without;
    const manager = !contract ? null : contract.isInactive
      ? { bonusPct: 0, pay: 0, adds: 0, kept: true, inactive: true }
      : { bonusPct: contract.productionBonusPercent || 0, pay, adds, kept: keptManager, inactive: false };
    const margin = c.margin;
    const keptIds = new Set(chosen.best.kept.map(e => e.id));
    const staff = members.map(e => {
      const kept = keptIds.has(e.id);
      const r = (kept ? chosen.best : chosen.full).rows.get(e.id);
      return { id: e.id, name: e.name, kept, outputPP: HOURS * r.output, wage: HOURS * r.wage, loot: HOURS * r.loot,
               contribution: HOURS * (r.output * margin - r.wage + r.loot) };
    });
    // Let go for losing money, or so the others earn more without them.
    for (const e of staff) if (!e.kept) e.why = e.contribution < 0 ? 'loses' : 'others';
    const sole = keptIds.size === 1 && staff.some(e => e.why === 'others') ? staff.find(e => e.kept) : null;
    const extraPP = HOURS * [...keptIds].reduce((sum, id) => sum + chosen.best.rows.get(id).engineOutput, 0);
    const extra = extraPP * margin;
    // What each employee would make in a new company, with no manager.
    const hires = (without || withManager).full;
    return {
      value: chosen.best.value - (keptManager ? pay : 0),
      engineExtraPP: extraPP, engineExtra: extra,
      employeesIncome: chosen.best.value - extra - (keptManager ? pay : 0),
      staff, manager, alone: sole?.name ?? null,
      hires: members.map(e => hires.rows.get(e.id)).map(r => ({ outputPP: HOURS * r.output, wage: HOURS * r.wage, loot: HOURS * r.loot })),
    };
  }

  /*
   *  Every company's day at each Management total in `totals`, and the
   *  trainings a day could pay for at each, by the employee model. A
   *  disabled company is valued as if turned back on, for a Companies place
   *  to weigh: its staff working, its manager's bonus included (a disabled
   *  company's employees don't report it), and its learners' trainings
   *  valued the same way.
   *  { companies: { id: { notPlanned, days: { total: day } | null } },
   *  trainings: { total: [{ value, company, employee }] } }:
   *  a company the model can't value (its roster or manager didn't load)
   *  has days null; notPlanned is Employee Training's reason for not
   *  planning it (it's valued all the same), and null for one that only has
   *  nobody in it: its day is its engine's alone, and a plan may run it.
   *  A day is the model's first projected day with no trainings in it:
   *  energy pays for those separately (EconomyCore.day). It's a steady day,
   *  so it leaves out Recruiter's scouts for a seat that opens: they come
   *  once, not every day. Only the trainings count what a scout is worth (one
   *  may make someone a Recruiter), and neither they nor the days what
   *  trainings to come are, so the snapshots are made without.
   */
  function valueCompanies(team, market, { totals, now = Date.now() } = {}) {
    const out = { companies: {}, trainings: {} };
    const snapshotOf = of => modelled(of, market, now, { scouts: false });
    const prepared = snapshotOf(team);
    const s = { ...prepared.snapshot, ppValue: market.ppValue };
    const empty = emptyIn(s, team);
    for (const c of EP.withExclusions(s).companies) out.companies[c.id] = { notPlanned: !empty.has(c.id) && c.excluded || null, days: null };
    // The same team with every company working.
    const working = { ...team, companies: team.companies.map(EA.turnedOn) };
    const turnedOn = new Set(team.companies.filter((x, i) => x !== working.companies[i]).map(x => x.company._id));
    const on = turnedOn.size ? snapshotOf(working) : prepared;
    const entries = new Map(team.companies.map(x => [x.company._id, x]));
    const contractOf = id => entries.get(id).manager || null;
    const hasActive = id => { const m = contractOf(id); return !!m && !m.isInactive; };
    const base = { ...normalDays(on.snapshot, team), ppValue: market.ppValue, days: 1 };
    // Someone on their last day has no working days left: the model has no
    // row for them, and a steady day is without them.
    const membersOf = new Map(base.companies.map(c => [c.id, base.employees.filter(e => e.company === c.id && !(EC.workingDays(e) <= 0))]));
    // Without its manager's contract a company's bonus can't be charged for.
    const valued = base.companies.map((c, i) => ({ c, i })).filter(({ c }) => !entries.get(c.id).rosterMissing && entries.get(c.id).manager !== undefined);
    // Without its manager a company's bonus loses theirs.
    const at = (from, points, withManager) => { const there = atTotal(from, team, points); return withManager ? there : { ...there,
      companies: there.companies.map(c => ({ ...c, managerPct: 0, bonus: c.bonus == null ? c.bonus : c.bonus - (c.managerPct || 0) })) }; };
    const broken = new Set(), unread = new Map();
    for (const points of totals) {
      const rosters = new Map();
      for (const withManager of [true, false]) {
        const todo = valued.filter(({ c }) => withManager || hasActive(c.id));
        if (!todo.length) continue;
        const h = new EM.Snapshot(at(base, points, withManager));
        try {
          for (const { c, i } of todo) {
            const only = h.exclude(Uint32Array.from(base.companies.flatMap((_, j) => j === i ? [] : [j])));
            try { rosters.set(`${c.id}|${withManager}`, bestRoster(only, c, membersOf.get(c.id))); }
            catch { broken.add(c.id); }
            finally { only.free(); }
          }
        } finally { h.free(); }
      }
      for (const { c } of valued) {
        if (broken.has(c.id)) continue;
        (out.companies[c.id].days ||= {})[points] = companyDay(c, membersOf.get(c.id), contractOf(c.id),
          rosters.get(`${c.id}|true`), rosters.get(`${c.id}|false`));
      }
      unread.set(points, new Set(broken));
    }
    for (const id of broken) out.companies[id].days = null;
    // The team as it is, and the companies turned back on.
    const learners = [...s.employees, ...base.employees].some(e => e.potentialLeft > 0);
    out.trainings = trainingLists({ totals, skip: unread, market, now, teams: !learners ? []
      : [{ team }, ...(turnedOn.size ? [{ team: working, only: turnedOn }] : [])] });
    return out;
  }

  const modelled = (team, market, now, { scouts }) => EA.snapshotOf(team, market, EA.sanitize(null).settings, now, null, { scouts, trainings: false });
  // The companies of `team`'s snapshot that only have nobody in them, by id.
  // The planner leaves one as it is unless it picks which companies run, but
  // what it earns is known: what its engine makes. Not one whose region or
  // product price didn't load: the model can't value any company without.
  function emptyIn(snapshot, team) {
    const filled = new Set([...snapshot.employees.map(e => e.company), ...team.companies.filter(x => x.rosterMissing).map(x => x.company._id)]);
    return new Set(snapshot.companies.filter(c => !filled.has(c.id) && [c.margin, c.tax].every(Number.isFinite) && c.type && c.country && c.coreCountry).map(c => c.id));
  }
  // The model's snapshot of `team` on normal days: someone away works in it
  // like everyone else, and has the days left the game gives, not those the
  // absence leaves; no trainings to come, and no company left out. One with
  // nobody in it to report its bonus has the model work that out (`vacant`).
  // Over the same days: tools wear out in them, and spares follow.
  function normalDays(snapshot, team) {
    const daysLeft = new Map(team.companies.flatMap(x => x.employees || []).map(e => [e._id, e.retireInDays]));
    const staffed = new Set(snapshot.employees.map(e => e.company));
    return { ...snapshot, trainingQuota: 0,
      companies: snapshot.companies.map(({ excluded, ...c }) => staffed.has(c.id) ? c : { ...c, vacant: true }),
      employees: snapshot.employees.map(({ awayHours, missedDays, ...e }) => ({ ...e, retireInDays: daysLeft.get(e.id) })) };
  }

  // `from`, the model's snapshot of `team`, with the owner's Management at
  // `points`: every company's bonus moves with it, and so do the bonus and
  // the output the game reports of its employees.
  function atTotal(from, team, points) {
    const nowPct = Economy.managementPct(team.managementPoints), change = Economy.managementPct(points) - nowPct;
    const seen = ({ bonus, output, ...o }) => ({ ...o, bonus: bonus + change, output: output == null ? output : output * (100 + bonus + change) / (100 + bonus) });
    return { ...from, managementPct: Economy.managementPct(points),
      management: Math.max(0, (team.management || 0) + points - team.managementPoints),
      employees: change ? from.employees.map(e => e.observed?.bonus == null ? e : { ...e, observed: seen(e.observed) }) : from.employees,
      companies: from.companies.map(c => ({ ...c, bonus: c.bonus == null ? c.bonus : c.bonus - nowPct + Economy.managementPct(points) })) };
  }

  /*
   *  Today's trainings by Management total: { [total]: list }, each list
   *  worked out when it is first read, since a team with many learners takes
   *  the model a third of a second for each and a plan for the companies
   *  replaces nearly all of them (EconomyCore.day); null when it can't be
   *  valued. A copy for a worker or the browser's storage reads every total.
   *  It is frozen, so freezing the snapshot it is in doesn't. `from` has what the lists are made from, plain
   *  data: { totals, teams, skip, market, now }, `teams` [{ team, only }]: with
   *  `only`, just those companies' learners. `skip.get(total)` are the
   *  companies that couldn't be read. The model's snapshots of the teams are
   *  made when a list first asks for them: what a scout is worth takes a while.
   *  waitingTrainings(trainings) works them out elsewhere: { totals (those
   *  not read yet), snapshotsAt(points) (what EmployeePlanner.trainingOutlooks
   *  answers for), put(points, outlooks), kept() }; null for any other
   *  trainings. kept() is a plain copy to store, what is still to be read left
   *  to be worked out: keptTrainings(copy) has the same trainings again.
   */
  const waiting = new WeakMap();
  const waitingTrainings = trainings => waiting.get(trainings) || null;
  const keptTrainings = ({ from, lists }) => trainingLists(from, lists);
  function trainingLists(from, known = []) {
    const { totals, skip, market, now } = from, lists = new Map(known);
    let made = null;
    const teams = () => made ??= from.teams.map(x => ({ ...x, snapshot: { ...normalDays(modelled(x.team, market, now, { scouts: true }).snapshot, x.team), ppValue: market.ppValue } }));
    const snapshotsAt = points => teams().map(({ snapshot, team }) => { const there = atTotal(snapshot, team, points);
      return { ...there, companies: there.companies.map(c => skip.get(points).has(c.id) ? { ...c, excluded: 'Not read.' } : c) }; });
    const put = (points, outlooks) => { lists.set(points, teams().flatMap((x, i) => trainingsAt({ ...x, skip: skip.get(points) }, outlooks[i]))); };
    const read = points => {
      if (!lists.has(points)) {
        try { put(points, snapshotsAt(points).map(s => EP.trainingOutlooks(s))); }
        catch (error) {
          console.warn("[economy] the trainings a day's energy could pay for couldn't be valued", error);
          lists.set(points, null);
        }
      }
      return lists.get(points);
    };
    const trainings = Object.freeze(Object.defineProperties({}, Object.fromEntries(totals.map(points => [points, { enumerable: true, get: () => read(points) }]))));
    waiting.set(trainings, { get totals() { return totals.filter(points => !lists.has(points) && from.teams.length); }, snapshotsAt, put,
      kept: () => ({ from, lists: [...lists] }) });
    return trainings;
  }

  /*
   *  The trainings a day's energy could pay for, as Employee Training's
   *  energy curve counts today's: every employee of a working company with
   *  potential left trains up to their trainings a day (not past the
   *  potential), each training worth what the next one adds over their
   *  working life (`outlooks`, EmployeePlanner.trainingOutlooks'), in money,
   *  each with its company.
   */
  function trainingsAt({ snapshot, team, skip, only }, outlooks) {
    const out = [], known = new Map(outlooks.map(o => [o.id, o]));
    for (const entry of team.companies) {
      if (entry.rosterMissing || entry.company.disabledAt || skip.has(entry.company._id) || (only && !only.has(entry.company._id))) continue;
      for (const emp of entry.employees) {
        const o = emp.companyDisabled ? null : known.get(emp._id);
        if (o) out.push(...trainingsOf(o, entry.company._id, snapshot.ppValue));
      }
    }
    return out;
  }
  // Each training someone can do in a day, in money: an outlook, whose it is
  // and where. The last can be a part of one (`count`), their share of what a
  // Trainer gives the company.
  const trainingsOf = ({ id, value, trainings }, company, ppValue) =>
    Array.from({ length: Math.ceil(trainings - 1e-9) }, (_, i) => ({ value: value * ppValue, company, employee: id,
      ...(trainings - i < 1 - 1e-9 ? { count: trainings - i } : {}) }));

  // --- Building and loading ---

  // Products and their inputs at the average of their latest trades
  // (EmployeeCore.tradePrice), as of each fetch.
  function productPricesOf(trades) {
    const out = {};
    for (const [code, page] of Object.entries(trades || {})) {
      const value = EC.tradePrice(listOf(page?.data), Date.parse(page.fetchedAt));
      if (value != null) out[code] = { value, fetchedAt: iso(page.fetchedAt) };
    }
    return out;
  }

  /*
   *  raw: { profile, gameConfig, countries, companies, ppValue?,
   *         managerWageStats?, productTrades: { [code]: r } }, each r
   *  { data, fetchedAt }: profile.data user.getUserById, gameConfig.data
   *  gameConfig.getGameConfig, countries.data country.getAllCountries,
   *  companies.data [{ company, employees, manager, region }] per owned
   *  company (company.getById, employee.getCompanyEmployees,
   *  manager.getByCompanyId, region.getById), ppValue.data
   *  gameStat.getPpMoneyValue, managerWageStats.data
   *  managerOffer.getWageStats, productTrades a product's latest trades.
   *  A company row with `failed` set (its record didn't load) is kept as
   *  an unknown company, `missing` its place in the player's list, so its
   *  place isn't taken for a new one.
   *  The economy EconomyCore.day() reads: { config, production, trainings,
   *  profile, countries, settings } (EconomyCore's header has the shape);
   *  production is null when the companies didn't load. `planning` beside
   *  them is what EconomyPlans plans on, { team, market, now, totals }, or
   *  null: `totals` are the Management totals a build can reach.
   */
  function build(raw, { now } = {}) {
    const g = raw.gameConfig.data, user = raw.profile.data;
    const countries = Object.fromEntries(listOf(raw.countries?.data).map(c => [c._id,
      { taxes: { manager: c.taxes?.manager ?? 0 } }]));
    const shape = {
      config: { energyCostPerAction: g.user?.energyCostPerAction ?? null, regenDividedBy: g.user?.regenDividedBy,
                managerJobLevel: g.user?.featureUnlockLevels?.managerJob ?? null,
                upgradesConfig: { automatedEngine: g.upgradesConfig?.automatedEngine || { levels: {} } } },
      profile: { level: user.leveling?.level ?? null, countryId: user.country ?? null },
      countries, settings: {},
    };
    if (!raw.companies?.data) return { ...shape, production: null, trainings: {}, planning: null };
    const items = {};
    for (const [code, it] of Object.entries(g.items || {})) {
      if (it?.productionPoints > 0) items[code] = { productionPoints: it.productionPoints, productionNeeds: { ...(it.productionNeeds || {}) } };
    }
    const prices = productPricesOf(raw.productTrades);
    const incomeTax = Object.fromEntries(listOf(raw.countries?.data).map(c => [c._id, c.taxes?.income]));
    const rows = raw.companies.data;
    const missing = rows.map((r, i) => ({ id: r.company._id, place: i + 1, of: rows.length })).filter((_, i) => rows[i].failed);
    const team = teamOf({ user, homeIncomeTax: incomeTax[user.country], missing,
      companies: rows.filter(r => !r.failed).map(r => ({ company: r.company, employees: r.employees, region: r.region,
        incomeTax: incomeTax[r.region?.country], manager: r.manager })),
      toolLog: raw.tools ? { owned: EA.toolLogOf(user._id, raw.tools.rows, raw.tools.mine), complete: raw.tools.complete, at: raw.tools.at } : null, held: raw.tools?.held });
    // The game's own prices keep a plan from switching products on a day's spike, as in Employee Training.
    const market = marketOf({ config: g, ppValue: raw.ppValue?.data, price: c => prices[c]?.value ?? null,
      gameValues: raw.gameValues?.data ?? null, wageStats: raw.managerWageStats?.data ?? null });
    const totals = managementTotals(g.skills?.management?.levels && Object.entries(g.skills.management.levels)
      .sort((a, b) => +a[0] - +b[0]).map(([, l]) => l.value), user.skills?.management);
    now ??= Date.parse(raw.companies.fetchedAt) || Date.now();
    const valued = market.ppValue ? valueCompanies(team, market, { totals, now })
      : { companies: {}, trainings: {} };
    const companies = rows.map(({ company: c, failed }) => ({
      ...(failed ? { missing: missing.find(x => x.id === c._id) } : {}),
      id: c._id, name: c.name || null, item: c.itemCode || null, disabled: !!c.disabledAt,
      engineLevel: c.activeUpgradeLevels?.automatedEngine ?? 0,
      // Break Room level n holds n employees; a company without it has level 1.
      breakRoom: c.activeUpgradeLevels?.breakRoom ?? 1,
      notPlanned: valued.companies[c._id]?.notPlanned ?? null,
      // A disabled company's are for turning it back on.
      days: valued.companies[c._id]?.days ?? null,
    }));
    return {
      ...shape,
      production: {
        fetchedAt: iso(raw.companies.fetchedAt), items, prices, companies,
        managerRate: Managers.rateBand(raw.managerWageStats?.data, g.skills?.management?.levels)?.average ?? null,
      },
      trainings: valued.trainings,
      planning: market.ppValue ? { team: withSelfWork(team, user, g, market), market, now, totals } : null,
    };
  }

  // The team with one full bar of the player's own work on the best-margin
  // product of their running companies: what 10 energy earns, which a
  // planner's snapshot prices a scout's rerolls at.
  function withSelfWork(team, user, config, market) {
    const projectedSelfWork = Economy.fullBarSelfWork({ energy: user.skills?.energy?.total ?? null, production: user.skills?.production?.total ?? null,
      cost: config?.user?.energyCostPerAction ?? null, companies: team.companies.map(x => x.company).filter(c => !c.disabledAt),
      perPP: code => market.list.find(p => p.code === code)?.perPP ?? null });
    return { ...team, totalProfit: { projectedSelfWork } };
  }

  // Each product is priced from as many of its latest trades as the employee model reads.
  const load = (player, given = {}) => Inputs.load(player, { ...given, sample: EC.PRICE_TRADES.sample });

  return { teamOf, withSelfWork, marketOf, managementTotals, valueCompanies, emptyIn, normalDays, atTotal, waitingTrainings, keptTrainings, trainingsOf, productPricesOf, build, load, priceSample: EC.PRICE_TRADES.sample };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = EconomySnapshot;
