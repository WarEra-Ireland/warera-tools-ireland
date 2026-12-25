/*
 *  EMPLOYEE CORE  (training card values, no DOM)
 *  Scores a training card as the money it adds over the employee's
 *  remaining working life. Config numbers come from the game bundle.
 *  Runs in the browser and the planner worker (global EmployeeCore) and in
 *  Node (module.exports).
 *
 *  Money unit: everything is per "point" of production valued at the
 *  market value of a point (V). Output and wage both scale with V, so
 *  rankings don't depend on it; only the toolbox value does.
 *
 *  Model, per worked hour:
 *    output = (P + T + extra)/4 × (1 + bonus) × sellRatio × V
 *    wage   = P/4 × wageExpectation × V
 *  P is hired plus trained Production (the API's `base`). T is the flat
 *  Production of the employee's own traits (Laborer, Expat, Early Bloomer…)
 *  and `extra` the rest (Rival, Mentor and coworkers' effects); neither is
 *  paid for, as every employee's wage shows. v0.27.4
 *  briefly paid T too; CFG.traitProductionPaid turns that back on. So a
 *  Production drill earns only its margin over the wage it adds, and a
 *  trait's Production earns its full output.
 *  sellRatio is what your product earns per point ÷ V (1 = an average product).
 *  Specialization adds +1% bonus a day on the same product, up to +20%; the
 *  bonus typed in is today's, and it keeps climbing while specialization does.
 *
 *  The rules live in the employee model crate (wasm/src/rules.rs,
 *  hourly.rs, fresh.rs), loaded by js/employee-model.js. This file keeps
 *  the EmployeeCore API over it: it hands the plain objects over (the
 *  module decodes them with the defaults, wasm/src/model.rs) and adds
 *  display text (trait names in js/employee-traits.js).
 *  Input shaping that reads the API (currentTraits, ownTraitProduction,
 *  tradePrice, the situation helpers) stays JS. Tables and calls
 *  that need no shaping (CFG, NUMERIC_CARDS, toolboxRate, …) are the
 *  module's own, EmployeeModel.CFG and EmployeeModel.api; this file exposes
 *  them too, for the tests and the harness.
 *
 *  Handles: EC.subject(e, ctx) decodes an employee in a context once. Pass
 *  it as `e` to any function below that takes (e, ctx) and its ctx argument
 *  is ignored; work shared between calls is kept while it lives. Free it
 *  with .free() when done (garbage collection frees it too). A plain e and
 *  ctx are decoded for that one call.
 *
 *  Nothing here may run before EmployeeModel.ready: the router waits for
 *  it, the planner worker queues on it, and the differential harness
 *  awaits it. The tables are read on first use.
 */
const EmployeeCore = (() => {
  const node = typeof module !== 'undefined' && typeof require === 'function';
  const M = typeof EmployeeModel !== 'undefined' ? EmployeeModel : node ? require('./employee-model.js') : null;
  const TEXT = typeof EMPLOYEE_TRAIT_TEXT !== 'undefined' ? EMPLOYEE_TRAIT_TEXT : node ? require('./employee-traits.js') : {};
  const RARITIES = ['common', 'uncommon', 'rare', 'epic', 'legendary'];

  const api = () => {
    if (!M?.api) throw Error('The employee model is not ready: wait for EmployeeModel.ready.');
    return M.api;
  };

  // --- Tables: the module's rules with this file's display text ---

  let T = null;
  function tables() {
    if (T) return T;
    const t = M.TABLES ?? api().tables();
    const missing = [...M.TRAIT_RULES.filter(r => !TEXT[r.code]).map(r => `${r.code} (no text)`),
      ...Object.keys(TEXT).filter(code => !M.TRAIT_RULES.some(r => r.code === code)).map(code => `${code} (no rules)`)];
    if (missing.length) console.error(`[model] Trait tables disagree: ${missing.join(', ')}`);
    // The UI's trait rows: the rules, name and when, and the note as
    // `unpriced` or `partial` by how much the model prices.
    const TRAITS = M.TRAIT_RULES.map(({ priced, ...rules }) => {
      const text = TEXT[rules.code] || {};
      const note = priced === 'unpriced' ? { unpriced: text.note } : priced === 'partial' ? { partial: text.note } : {};
      return { ...rules, name: text.name ?? rules.code, when: text.when ?? '', ...note };
    });
    T = {
      TRAITS, TRAIT: Object.fromEntries(TRAITS.map(r => [r.code, r])),
      DEFAULT_EMPLOYEE: t.defaultEmployee, DEFAULT_CONTEXT: t.defaultContext, DEFAULT_SITUATION: t.defaultSituation,
    };
    return T;
  }
  // --- Input shaping that stays JS ---

  function drill(stat, delta) { return { card: 'drill', stat, delta }; }
  function neg(drop) { return { card: 'negotiation', drop }; }
  function wind(gain) { return { card: 'secondWind', gain }; }

  // Days left to retirement: from retireInDays, else the age; NaN with neither.
  const workingDays = e => api().workingDays(e) ?? NaN;
  // Someone away on an event (no work, no wage) by the game's record: { until },
  // the latest end of their absences as a time, null when one has no end
  // that can be read. Null for someone at work, or back already.
  const awayOf = (emp, now = Date.now()) => {
    const ends = (emp.eventModifiers || []).filter(x => x.kind === 'away').map(x => Date.parse(x.until));
    if (!ends.every(Number.isFinite)) return { until: null };
    const until = Math.max(...ends);
    return until > now ? { until } : null;
  };
  // The Production the wage is paid on. Assumed never below 1, like the
  // stat; NaN when the Production is unknown.
  const paidProduction = e => api().paidProduction(e) ?? NaN;
  // Traits whose Production isn't paid: they compare the employee with coworkers.
  const UNPAID_PRODUCTION = new Set(['rival', 'mentor']);
  // Retired codes and what the game turned them into.
  const RENAMED_TRAITS = { sprinter: 'earlyBloomer' };
  const currentTraits = traits => (traits || []).map(t => RENAMED_TRAITS[t.code] ? { ...t, code: RENAMED_TRAITS[t.code] } : t);
  // An API employee's own trait Production: the flat Production entries in
  // breakdown.production.contributions from traits they hold, but not Rival
  // or Mentor. Coworkers' Mentor bonus carries the code 'mentor' too.
  function ownTraitProduction(emp) {
    const held = new Set(currentTraits(emp?.traits).map(t => t.code));
    return (emp?.breakdown?.production?.contributions || []).reduce((a, c) => {
      const code = RENAMED_TRAITS[c.code] || c.code;
      return !c.percent && held.has(code) && !UNPAID_PRODUCTION.has(code) && Number.isFinite(c.delta) ? a + c.delta : a;
    }, 0);
  }
  function nationalitySituation(nationality, coworkers) {
    return {
      sameNationalityCoworkers: coworkers.filter(e => e.nationality === nationality).length,
      otherNationalities: new Set(coworkers.map(e => e.nationality).filter(n => n && n !== nationality)).size,
    };
  }
  function locationSituation(country, coreCountry, nationality) {
    return { place: country !== nationality ? 'abroad' : coreCountry === nationality ? 'homeCore' : 'home',
      homeCore: coreCountry === nationality };
  }
  function productionStanding(own, peers) {
    const weakerCount = peers.filter(p => p < own).length;
    return { strongerCoworker: peers.some(p => p > own), weakerCoworker: weakerCount > 0, weakerCount };
  }
  // The game's own money per PP of each product, as its UI prices profit:
  // `values` (gameStat.getPpMoneyValueByItem) is money per embodied PP, so a
  // unit is worth value × (its PP plus its inputs' PP), less what its inputs
  // are worth. No market tax. An item without a value takes `ppValue`
  // (gameStat.getPpMoneyValue); a product with an input that has none counts
  // no input cost. { code: money per PP }.
  // In the module (gameMargins).
  const gameMargins = (items, values, ppValue) => api().gameMargins(items, values || {}, Number(ppValue));

  // A product's market price: the volume-weighted average of its latest
  // trades (transaction.getPaginatedTransactions with transactionType
  // 'trading' and limit PRICE_TRADES.sample), leaving out any older than
  // PRICE_TRADES.maxAgeHours before `now`. null with none left.
  const PRICE_TRADES = Object.freeze({ sample: 100, maxAgeHours: 24 });
  function tradePrice(trades, now = Date.now()) {
    const cutoff = now - PRICE_TRADES.maxAgeHours * 3600 * 1000;
    let money = 0, qty = 0;
    for (const tx of trades || []) {
      if (!(tx?.quantity > 0) || typeof tx.money !== 'number' || new Date(tx.createdAt).getTime() < cutoff) continue;
      money += tx.money; qty += tx.quantity;
    }
    return qty > 0 ? money / qty : null;
  }

  const str = v => typeof v === 'string' && v ? v : null;
  const orNull = v => v === undefined ? null : v;

  const HANDLE = Symbol('EmployeeCore.subject');
  // An employee in a context, decoded once (see the header).
  function subject(e, ctx = {}) {
    const h = new (api().Subject)(e, ctx);
    return { [HANDLE]: h, e, ctx, free: () => h.free() };
  }
  // Runs f(handle, e) on a subject, or on a plain e and ctx for this call.
  function via(e, ctx, f) {
    if (e?.[HANDLE]) return f(e[HANDLE], e.e);
    const h = new (api().Subject)(e, ctx);
    try { return f(h, e); } finally { h.free(); }
  }
  // The employee after a card: { ...e } with the traits (held ones kept as
  // they are) and the fields the card set, in the order it set them.
  function employeeAfter(e, o) {
    const next = { ...e };
    if (o.traits) {
      const held = e.traits || [];
      next.traits = o.traits.map(x => typeof x === 'number' ? held[x] : x[1] ? { code: x[0], arg: x[1] } : { code: x[0] });
    }
    return Object.assign(next, o.set);
  }
  // A trait value's note, as text.
  function withNote(code, r) {
    if (r.note) r.note = r.note === 'unpriced' ? tables().TRAIT[code]?.unpriced : tables().TRAIT[code]?.partial;
    return r;
  }

  // --- The rules ---

  const toolboxRate = luck => api().toolboxRate(luck);
  const rarityOdds = (luck, management) => api().rarityOdds(luck, management);
  const canNegotiate = (e, c) => via(e, {}, h => h.canNegotiate(Number(c.drop)));
  // Long shot's chance of its gain, by the employee's Luck.
  const longShotChance = e => via(e, {}, h => h.longShotChance());
  const careerBonus = (e, rate = 1) => via(e, {}, h => h.careerBonus(rate));
  const marginPerPoint = (e, ctx) => via(e, ctx, h => h.marginPerPoint());
  const hourlyProfit = (e, ctx) => via(e, ctx, h => h.hourlyProfit());

  const cardValue = (e, c, ctx, depth = 1) => via(e, ctx, h => orNull(h.cardValue(c, depth)));
  const cardOutcomes = (e, c, ctx = {}) => via(e, ctx, (h, e) => h.cardOutcomes(c).map(o => ({ p: o.p, arg: o.arg, employee: employeeAfter(e, o) })));
  const gameDailyProfit = (e, c, ctx, margin, ppValue) => via(e, ctx, h => orNull(h.gameDailyProfit(c, margin, ppValue)));
  const traitValue = (code, e, ctx = {}, { arg = null, held = false } = {}) =>
    via(e, ctx, h => withNote(code, h.traitValue(String(code), str(arg), !!held)));
  const wildCardOutcomes = (e, ctx = {}) => via(e, ctx, h => h.wildCardOutcomes());
  const cardPool = (e, ctx = {}, { price = null, depth = 1 } = {}) => via(e, ctx, h => h.cardPool(price, depth));
  const trainingOutlook = (e, ctx = {}, { price = null, depth = 1 } = {}) => via(e, ctx, h => h.trainingOutlook(price, depth));
  // What a hand trainingOutlook gave is worth dealt `at` days from now: less
  // the days gone, but for a Health kick's, whose day comes at the end.
  const outlookOn = (e, outlook, at) => via(e, {}, h => h.outlookOn(outlook.value, outlook.team, outlook.whole, at));
  const secondWindValue = (e, c, ctx, depth, price = null) => via(e, ctx, h => h.secondWindValue(Number(c.gain), depth, price));
  const futureLuckValue = (e, delta, ctx = {}) => via(e, ctx, h => h.futureLuckValue(delta));
  const expectedTrainingValue = (e, ctx, depth = 0, price = null) => via(e, ctx, h => h.expectedTrainingValue(depth, price));
  const potentialValue = (e, ctx, potential, alt, trainingValue) => via(e, ctx, h => h.potentialValue(potential, alt, trainingValue ?? undefined));
  const rolledTraitValue = (e, ctx, genders = ['male', 'female']) => via(e, ctx, h => h.rolledTraitValue(genders.map(String)));
  // On this situation, whatever context a subject was made with.
  const comparisonProduction = (e, situation = {}, day = 0) => via(e?.[HANDLE] ? e.e : e, { situation }, h => h.comparisonProduction(day));

  const traitsById = ids => Array.from(ids, id => tables().TRAITS[id]);
  const genderIn = g => typeof g === 'string' ? g : undefined;
  // Traits a Habit (positive) or Wild Card (any) could give.
  const eligibleTraits = (heldCodes, gender, polarities) => traitsById(api().eligibleTraits(heldCodes.map(String), genderIn(gender), polarities));
  const wildCardRisk = (heldCodes, gender) => orNull(api().wildCardRisk(heldCodes.map(String), genderIn(gender)));
  // Rows { production, rival, mentor }: Production after peer effects.
  const peerProduction = rows => Array.from(api().peerProduction(rows));
  // What 10 energy earns elsewhere `day` days from now: ctx.energyValue,
  // a number or a list by day (the last entry holds after it).
  const energyOn = (ctx, day) => api().energyOn(ctx, day);

  // --- Recruiting ---

  // A typed-in candidate over their working life, in PP. cand: { age,
  // gender, wagePP (hourly wage ÷ V), expectation (the card's wage against
  // the market, 1 = market), production, responsibility, luck, potential,
  // trait, traitArg, rarity ('common' to 'legendary') }: either wage will
  // do, and what is left out is a dealt candidate's average (see
  // wasm/src/fresh.rs). { value, output, trait, potential, happiness,
  // wageExpectation, reading (the wage against the market, as read),
  // spread }.
  // The module checks the candidate and fills in the options' defaults
  // (bonus 0, happinessLoss 0, alt 0).
  const candidateValue = (cand, ctx = {}, options = {}) => api().candidateValue(cand, { ...options, ctx });
  // A paid hand of candidates (see wasm/src/fresh.rs). groups: [{ weight,
  // ctx, bonus, happinessLoss, coworkers }]; groups in one setting (ctx,
  // bonus, happinessLoss) share a newcomer. options: { alt, slots, draws,
  // seed, rate: 'slot' | 'reroll' | PP a slot-day, management (levels added
  // to the owner's, for a Recruiter's scouted hand) }; 'slot' is the rate a
  // slot earns taking the best of one hand, 'reroll' the rate it earns
  // rerolling until a hand clears the bar. { best, gross, days, rate,
  // average, coworkers, beat(bar), bar(costs), run(costs), scout(costs) }: bar takes a reroll's cost
  // in PP, or a list of them, the next reroll's first (the last holds after
  // it, the run taken as done at once), or { today, day }: today's from the
  // next reroll on and a whole day's, each day after today starting again
  // from the day's first, the run free to go on tomorrow with the slot
  // charged its rate for each day it stays empty. It gives { bar, rerolls,
  // empty }: the bar the pick must clear, and about how many rerolls and
  // days past today that takes from a hand that doesn't. run(costs) fills a
  // slot from scratch, Recruit then rerolls at those costs (the Recruit's
  // first): { value, gross, days, energy, hands, today, empty }, the hire
  // kept on average (gross over days), the energy's PP over the hands paid
  // for (`today` of them today), the days past today the slot stays empty,
  // and value = gross - the slot's rate for those days and the empty ones -
  // energy.
  // The model's arguments for reroll costs (above), as a list to spread.
  const rerollCosts = costs => {
    const list = x => Float64Array.from([].concat(x), Number);
    return costs && typeof costs === 'object' && !Array.isArray(costs)
      ? [list(costs.today ?? []), costs.day == null ? undefined : list(costs.day)] : [list(costs)];
  };
  const groupsOf = groups => Array.isArray(groups) ? groups : [groups || {}];
  function freshSetValue(groups, options = {}) {
    const set = api().freshSetValue(groupsOf(groups), options);
    const out = set.summary();
    out.beat = bar => set.beat(bar);
    out.bar = costs => set.bar(...rerollCosts(costs));
    out.run = costs => set.run(...rerollCosts(costs));
    // What a Recruiter's scouted Recruit adds to filling the slot by
    // rerolling at `costs` (none: a hand taken as dealt), its hand rolled
    // with the scout's Management levels added, at this hand's rate.
    out.scout = costs => {
      const scouted = api().freshSetValue(groupsOf(groups), { ...options, rate: out.rate,
        management: (options.management || 0) + M.CFG.recruiting.recruiterBoostLevels });
      try { return set.scout(scouted, ...(costs == null ? [new Float64Array()] : rerollCosts(costs))); } finally { scouted.free(); }
    };
    return out;
  }
  // Candidates dealt as the game deals them, for a planner to weigh:
  // `perRarity` of each rarity the odds at `management` levels deal, from
  // `seed`, each { rarity, gender, production, luck, responsibility,
  // expectation (1 = the market's wage), age, potential, trait, arg
  // (Diamond in the Rough's stat; a Specialist's good is left out), weight
  // (the share of dealt candidates it stands for; they sum to 1) }.
  const dealCandidates = ({ management = 0, perRarity = 4, seed = 1 } = {}) => api().dealCandidates({ management, perRarity, seed });
  // A paid hand of `slots` drawn from candidates whose worth is known,
  // [{ value, days, weight }], the pick the best of them, at a slot rate of
  // 0: freshSetValue's summary with beat(bar), bar(costs) and run(costs).
  function freshSetOfValues(candidates, slots) {
    const set = api().freshSetOfValues(candidates, slots);
    const out = set.summary();
    out.beat = bar => set.beat(bar);
    out.bar = costs => set.bar(...rerollCosts(costs));
    out.run = costs => set.run(...rerollCosts(costs));
    return out;
  }
  // How many times the Automated Engine's own output an API employee's
  // traits add while they work beside `coworkers` coworkers: 1 for Talks
  // to Machines alone (the engine's output doubles), else 0.
  const engineShare = (emp, coworkers) => api().engineShare(currentTraits(emp?.traits).map(t => t.code), coworkers);
  // For the planner's career: the employee after an outcome.
  const inputs = Object.freeze({ after: employeeAfter });

  const EC = {
    toolboxRate, RARITIES, currentTraits, ownTraitProduction, paidProduction, engineShare, subject, inputs,
    cardPool, cardOutcomes, gameDailyProfit, gameMargins, tradePrice, PRICE_TRADES, wildCardOutcomes, secondWindValue, energyOn, trainingOutlook, outlookOn, rolledTraitValue, futureLuckValue,
    potentialValue, candidateValue, freshSetValue, dealCandidates, freshSetOfValues, rerollCosts,
    comparisonProduction, productionStanding, peerProduction, nationalitySituation, locationSituation, eligibleTraits, wildCardRisk, canNegotiate, longShotChance, traitValue,
    drill, neg, wind, cardValue, rarityOdds,
    expectedTrainingValue, marginPerPoint, hourlyProfit, careerBonus, workingDays, awayOf,
  };
  // The module's tables, read once it is ready.
  for (const k of ['CFG', 'NUMERIC_CARDS', 'EXCLUSIVE']) Object.defineProperty(EC, k, { enumerable: true, get: () => M[k] });
  for (const k of ['TRAITS', 'TRAIT', 'DEFAULT_EMPLOYEE', 'DEFAULT_CONTEXT', 'DEFAULT_SITUATION']) {
    Object.defineProperty(EC, k, { enumerable: true, get: () => tables()[k] });
  }
  return EC;
})();

if (typeof module !== 'undefined') module.exports = EmployeeCore;
