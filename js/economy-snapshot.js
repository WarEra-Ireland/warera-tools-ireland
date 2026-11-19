/*
 *  ECONOMY SNAPSHOT  (network and the employee model; no DOM)
 *  The economy part of a player's snapshot, valued by the employee model
 *  once, so that EconomyCore.day() only looks values up (it runs in search
 *  workers, which don't load the model).
 *
 *  load(player) fetches the companies, their employees, managers and
 *  regions, product trades, the PP value and manager pay; build(raw) turns
 *  them into the economy EconomyCore.day() values (its header has the
 *  shape). Each company carries `days`: by owner's Management total, the
 *  model's best roster and its day. `trainings` holds, by the same totals,
 *  the trainings a day's energy could pay for, each in money.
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
   *  `homeIncomeTax` is the owner's own country's employee tax.
   */
  function teamOf({ user, companies, homeIncomeTax, toolLog }) {
    const energy = user.skills?.energy;
    return {
      userId: user._id,
      username: user.username,
      management: managementLevel(user.skills?.management),
      // Management points with strategic resources, which set the owner's bonus.
      managementPoints: user.skills?.management?.total ?? 0,
      country: user.country || null,
      homeIncomeTax,
      energy: energy?.total ?? null,
      // The bar as read now; Employee Training adds what regenerates after.
      energyBar: { value: energy?.currentBarValue ?? null, max: energy?.total ?? null, regen: energy?.hourlyBarRegen ?? 0, at: Date.now() },
      ...(toolLog !== undefined ? { toolLog } : {}),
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
      // What a scrap sells for, at recent trades; null when none traded.
      scrapPrice: price('scraps') ?? null,
    };
  }

  // --- The model's values ---

  /*
   *  The owner's Management totals a build can reach: each ordinary level's
   *  value with the prestige put in it, with and without strategic
   *  resources (a Private Mercenary gets none), and every whole total
   *  between. `skill` is the profile's management record, `values` the
   *  config's values by level.
   */
  function managementTotals(values, skill, prestigeSkillBonusLevels = 1) {
    if (!values?.length) return [];
    const prestige = skill?.prestige || 0, strategic = skill?.strategic || 0;
    const reach = values.map((_, level) => Skills.skillValueAtLevel(values, Skills.effectiveLevel(level, prestige, prestigeSkillBonusLevels)));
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
   *  trainings: { total: [{ value, name, company, employee }] }, reason }:
   *  a company the model can't value (its roster or manager didn't load)
   *  has days null; notPlanned is Employee Training's reason for not
   *  planning it (it's valued all the same).
   *  A day is the model's first projected day with no trainings in it:
   *  energy pays for those separately (EconomyCore.day). It's a steady day,
   *  so it leaves out Recruiter's candidates for a seat that opens: they
   *  come once, not every day.
   */
  function valueCompanies(team, market, { totals, now = Date.now() } = {}) {
    const out = { companies: {}, trainings: {}, reason: null };
    const settings = EA.sanitize(null).settings;
    const prepared = EA.snapshotOf(team, market, settings, now);
    if (!prepared.snapshot) return { ...out, reason: prepared.errors.join(' ') };
    const s = { ...prepared.snapshot, ppValue: market.ppValue };
    for (const c of EP.withExclusions(s).companies) out.companies[c.id] = { notPlanned: c.excluded || null, days: null };
    // The same team with every company working: a disabled company's
    // employees report no manager bonus, so it's added back.
    const working = { ...team, companies: team.companies.map(x => !x.company.disabledAt && !x.employees.some(e => e.companyDisabled) ? x : {
      ...x, company: { ...x.company, disabledAt: null },
      employees: x.employees.map(e => {
        const list = e.productionBonus?.contributions;
        const add = Array.isArray(list) && x.managerPct && !list.some(c => c.source === 'manager');
        return { ...e, companyDisabled: false,
                 ...(add ? { productionBonus: { ...e.productionBonus, contributions: [...list, { source: 'manager', percent: x.managerPct }] } } : {}) };
      }) }) };
    const turnedOn = new Set(team.companies.filter((x, i) => x !== working.companies[i]).map(x => x.company._id));
    const on = turnedOn.size ? EA.snapshotOf(working, market, settings, now) : prepared;
    const nowPct = Economy.managementPct(team.managementPoints);
    const entries = new Map(team.companies.map(x => [x.company._id, x]));
    const contractOf = id => entries.get(id)?.manager || null;
    const hasActive = id => { const m = contractOf(id); return !!m && !m.isInactive; };
    const strip = (snapshot) => ({ ...snapshot, ppValue: market.ppValue, days: 1, trainingQuota: 0,
      companies: snapshot.companies.map(({ excluded, ...c }) => c) });
    const steady = (snapshot) => ({ ...snapshot, companies: snapshot.companies.map(({ recruitmentValues, ...c }) => c) });
    const base = strip(on.snapshot || s);
    const membersOf = new Map(base.companies.map(c => [c.id, base.employees.filter(e => e.company === c.id)]));
    // Without its manager's contract a company's bonus can't be charged for.
    const valued = base.companies.map((c, i) => ({ c, i })).filter(({ c }) => !c.disabled
      && !entries.get(c.id)?.rosterMissing && entries.get(c.id)?.manager !== undefined);
    // At `points`, every company's bonus moves with the owner's, and
    // without its manager loses theirs.
    const at = (from, points, withManager) => ({ ...from, managementPct: Economy.managementPct(points),
      management: Math.max(0, (team.management || 0) + points - team.managementPoints),
      companies: from.companies.map(c => ({ ...c, managerPct: withManager ? c.managerPct : 0,
        bonus: c.bonus == null ? c.bonus : c.bonus - nowPct + Economy.managementPct(points) - (withManager ? 0 : c.managerPct || 0) })) });
    const today = strip(s);
    const broken = new Set();
    for (const points of totals) {
      const rosters = new Map();
      for (const withManager of [true, false]) {
        const todo = valued.filter(({ c }) => withManager || hasActive(c.id));
        if (!todo.length) continue;
        const h = new EM.Snapshot(steady(at(base, points, withManager)));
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
        const entry = out.companies[c.id] ||= { notPlanned: null, days: null };
        (entry.days ||= {})[points] = companyDay(c, membersOf.get(c.id), contractOf(c.id),
          rosters.get(`${c.id}|true`), rosters.get(`${c.id}|false`));
      }
      out.trainings[points] = [...trainingsAt(at(today, points, true), team, broken),
        ...(turnedOn.size && on.snapshot ? trainingsAt(at(base, points, true), working, broken, turnedOn) : [])];
    }
    for (const id of broken) out.companies[id].days = null;
    return out;
  }

  /*
   *  The trainings a day's energy could pay for, as Employee Training's
   *  energy curve counts today's: every employee of a working company with
   *  potential left trains up to their trainings a day (not past the
   *  potential), each training worth what the next one adds over their
   *  working life (EmployeeCore.trainingOutlook, Second Wind left out), in
   *  money, each with its company. `snapshot` is the model's at one
   *  Management total (card odds and output bonus); companies in `skip`
   *  couldn't be read; with `only`, just those companies' learners.
   */
  function trainingsAt(snapshot, team, skip, only = null) {
    const s = { ...snapshot, companies: snapshot.companies.map(c => skip.has(c.id) ? { ...c, excluded: 'Not read.' } : c) };
    const place = new Map(s.employees.map((e, i) => [e.id, i]));
    const out = [];
    let h, session;
    try {
      h = new EM.Snapshot(s);
      session = new EM.api.KeepSession(h);
      for (const entry of team.companies) {
        if (entry.rosterMissing || entry.company.disabledAt || skip.has(entry.company._id) || (only && !only.has(entry.company._id))) continue;
        for (const emp of entry.employees) {
          const left = (emp.potentialMax || 0) - (emp.potential || 0);
          if (emp.companyDisabled || !(left > 0) || !place.has(emp._id)) continue;
          let model;
          try { model = session.model(place.get(emp._id), { energyValue: [], coworkers: false }); } catch { continue; }
          const { employee, context } = model;
          const value = EC.trainingOutlook({ ...employee, potentialMax: emp.potentialMax }, context, { depth: 0 }).value * snapshot.ppValue;
          for (let n = Math.min(emp.trainingsPerDay || 1, left); n > 0; n--) out.push({ value, name: emp.name, company: entry.company._id, employee: emp._id });
        }
      }
    } catch {
      return [];
    } finally {
      session?.free();
      h?.free();
    }
    return out;
  }

  // --- Building and loading ---

  // Products and their inputs at the average of their latest trades
  // (EmployeeCore.tradePrice), as of each fetch.
  function productPricesOf(trades) {
    const out = {};
    for (const [code, page] of Object.entries(trades || {})) {
      const list = listOf(page?.data);
      const value = EC.tradePrice(list, Date.parse(page.fetchedAt));
      if (value == null) continue;
      out[code] = { value, fetchedAt: iso(page.fetchedAt),
        tradeDate: iso(list.reduce((m, t) => (t?.createdAt > m ? t.createdAt : m), '') || null),
        taxBasis: 'untaxed', source: 'recent trades' };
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
   *  an unknown company, so its place isn't taken for a new one.
   *  The economy EconomyCore.day() reads: { config, production, trainings,
   *  profile, countries, settings } (EconomyCore's header has the shape);
   *  production is null when the companies didn't load.
   */
  function build(raw, { now } = {}) {
    const g = raw.gameConfig.data, user = raw.profile.data;
    const countries = Object.fromEntries(listOf(raw.countries?.data).map(c => [c._id,
      { taxes: { income: c.taxes?.income ?? 0, market: c.taxes?.market ?? 0, manager: c.taxes?.manager ?? 0 } }]));
    const shape = {
      config: { energyCostPerAction: g.user?.energyCostPerAction ?? null, regenDividedBy: g.user?.regenDividedBy,
                managerJobLevel: g.user?.featureUnlockLevels?.managerJob ?? null,
                upgradesConfig: { automatedEngine: g.upgradesConfig?.automatedEngine || { levels: {} } } },
      profile: { level: user.leveling?.level ?? null, countryId: user.country ?? null },
      countries, settings: {},
    };
    if (!raw.companies?.data) return { ...shape, production: null, trainings: {} };
    const items = {};
    for (const [code, it] of Object.entries(g.items || {})) {
      if (it?.productionPoints > 0) items[code] = { productionPoints: it.productionPoints, productionNeeds: { ...(it.productionNeeds || {}) } };
    }
    const prices = productPricesOf(raw.productTrades);
    const incomeTax = Object.fromEntries(listOf(raw.countries?.data).map(c => [c._id, c.taxes?.income]));
    const rows = listOf(raw.companies.data).filter(r => r?.company?._id);
    const team = teamOf({ user, homeIncomeTax: incomeTax[user.country],
      companies: rows.filter(r => !r.failed).map(r => ({ company: r.company, employees: r.employees, region: r.region || null,
        incomeTax: incomeTax[r.region?.country], manager: r.manager })) });
    const market = marketOf({ config: g, ppValue: raw.ppValue?.data, price: c => prices[c]?.value ?? null });
    const totals = managementTotals(g.skills?.management?.levels && Object.entries(g.skills.management.levels)
      .sort((a, b) => +a[0] - +b[0]).map(([, l]) => l.value), user.skills?.management, g.user?.prestige?.skillBonusLevels ?? 1);
    const valued = market.ppValue ? valueCompanies(team, market, { totals, now: now ?? (Date.parse(raw.companies.fetchedAt) || Date.now()) })
      : { companies: {}, trainings: {}, reason: "The game's PP value didn't load." };
    const companies = rows.map(({ company: c }) => ({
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
        fetchedAt: iso(raw.companies.fetchedAt), items, prices, companies, reason: valued.reason,
        managerRate: Managers.rateBand(raw.managerWageStats?.data, g.skills?.management?.levels)?.average ?? null,
      },
      trainings: valued.trainings,
    };
  }

  const request = (ep, input) => trpc(ep, input, { retry: true });
  const stamped = (data) => ({ data, fetchedAt: new Date().toISOString() });
  const stampedBy = (keys, values) => Object.fromEntries(keys
    .map((key, i) => [key, values[i]]).filter(([, v]) => v != null).map(([key, v]) => [key, stamped(v)]));

  /*
   *  Fetch what build() needs for a resolved player (resolveUsername's
   *  result). Pass profile, gameConfig and countries when they're already
   *  loaded ({ data, fetchedAt }); the rest is fetched here.
   */
  async function load(player, { profile, gameConfig, countries } = {}) {
    [profile, gameConfig, countries] = await Promise.all([
      profile || request('user.getUserById', { userId: player._id }).then(stamped),
      gameConfig || request('gameConfig.getGameConfig', {}).then(stamped),
      countries || request('country.getAllCountries', {}).then(stamped),
    ]);
    const traded = [...Object.entries(gameConfig.data?.items || {}).filter(([, it]) => it.productionPoints > 0).map(([code]) => code), 'scraps'];
    const [companies, ppValue, managerWageStats, sales] = await Promise.all([
      loadCompanies(player),
      request('gameStat.getPpMoneyValue', null).then(stamped).catch(() => null),
      request('managerOffer.getWageStats', {}).then(stamped).catch(() => null),
      trpcManyValues('transaction.getPaginatedTransactions',
        traded.map(itemCode => ({ transactionType: 'trading', itemCode, limit: EC.PRICE_TRADES.sample }))),
    ]);
    return { profile, gameConfig, countries, companies, ppValue, managerWageStats, productTrades: stampedBy(traded, sales) };
  }

  // The player's companies with their employees, manager and region; null
  // when the list didn't load. A company whose record didn't load is kept
  // as { company: { _id }, failed: true }; a missing roster leaves its
  // employees unknown (null), a failed manager lookup its manager undefined.
  async function loadCompanies(player) {
    const list = await request('company.getCompanies', { userId: player._id, perPage: 100 }).catch(() => null);
    if (!list) return null;
    const byCompany = listOf(list).map(companyId => ({ companyId }));
    const [records, rosters, managers] = await Promise.all([
      trpcManyValues('company.getById', byCompany),
      trpcManyValues('employee.getCompanyEmployees', byCompany),
      trpcMany('manager.getByCompanyId', byCompany),
    ]);
    const regionIds = [...new Set(records.map(c => c?.region).filter(Boolean))];
    const regions = await trpcManyValues('region.getById', regionIds.map(regionId => ({ regionId })));
    const regionById = Object.fromEntries(regionIds.map((id, i) => [id, regions[i]]));
    return stamped(records.map((company, i) => !company ? { company: { _id: byCompany[i].companyId }, failed: true }
      : { company, employees: rosters[i],
          manager: managers[i]?.status === 'fulfilled' ? managers[i].value || null : undefined,
          region: regionById[company.region] || null }));
  }

  return { managementLevel, teamOf, marketOf, managementTotals, valueCompanies, productPricesOf, build, load };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = EconomySnapshot;
