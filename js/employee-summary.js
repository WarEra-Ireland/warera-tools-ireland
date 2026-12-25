/*
 *  EMPLOYEE SUMMARY  (the employee model; no DOM, no network)
 *  What there is to do with a player's employees and what it is worth: the
 *  values behind Employee Training's Next actions, and the summary of them
 *  that the Dashboard's Employee Training card shows.
 *
 *  create(host) keeps those values for one loaded player. The host says
 *  what is loaded, and hears when values land:
 *    team, market, plan  read whenever they are needed, so the host only
 *                        ever replaces them: the team
 *                        (EconomySnapshot.teamOf, with
 *                        totalProfit.projectedSelfWork for self-work), the
 *                        prices (marketOf) and the planner's latest result
 *                        in brief (EmployeeAssignments.planBrief;
 *                        { running: true } while it searches, null for none)
 *    taken               a Map of the cards marked as taken since the load:
 *                        while it holds any, nothing is valued
 *    cardSettings()      the planner inputs to value with, or nothing while
 *                        there are none yet
 *    workerFactory()     a planner worker, for the card pricer
 *                        (EmployeeAssignments.createCardPricer)
 *    workers             how many of them the pricer runs, when that is
 *                        not its own to choose
 *    rank(kind)          the pricer's priority for the 'feed' and 'keep' jobs
 *    rerolls()           how many times a hand was rerolled today, which
 *                        makes the next rerolls dearer (0 if left out)
 *    onPriced()          card prices landed
 *    onKept()            the keep verdicts landed
 *    onHands()           new hands of a hand dealt on the bench were judged
 *                        (benchVerdict; optional)
 *    onJudged(done, of)  how many of those new hands' candidates are judged,
 *                        after each one (optional)
 *    shareJudging(about, take, landed)
 *                        has others judge some of those candidates at the
 *                        same time: take() is the next one's index, or null
 *                        when none is left, and landed(i, judgeDealt(about,
 *                        i)) hands it in. `about` can be posted to a worker.
 *                        Returns what ends it (optional)
 *    benchKept           where those new hands' values are kept from one
 *                        load to the next (benchShelf's; optional)
 *
 *  It also prices what is dealt: a paid hand of candidates (handVerdict,
 *  the Hire tab's) and a dealt hand of training cards (pendingHand,
 *  handRows, withQuotes and handPick, the Train tab's), for the page and
 *  the in-game tools alike.
 *
 *  The values come in passes. The feed (trainings and hires) is valued in
 *  the current companies at once, then by the pricer with the plan's moves
 *  and tools; who is worth keeping is worked out by the pricer after that.
 *  summary().pending names the pass still running.
 *
 *  A plan that turns companies on or off is counted as done before the
 *  player has done it: cards, keep verdicts and the value of energy go by
 *  the companies it runs and by where it puts everyone. Someone it leaves
 *  in a disabled company is valued as today, where they work now.
 *
 *  Runs wherever the employee model does: the page, a planner worker, Node.
 */
const EmployeeSummary = (() => {
  const node = typeof module !== 'undefined' && typeof require === 'function';
  const EC = node ? require('./employee-core.js') : EmployeeCore;
  const EP = node ? require('./employee-planner.js') : EmployeePlanner;
  const EA = node ? require('./employee-assignments.js') : EmployeeAssignments;
  const Economy = node ? require('./economy-core.js') : EconomyCore;
  // Read when first used: only marketOf needs it.
  const snapshots = () => node ? require('./economy-snapshot.js') : EconomySnapshot;

  const RARITY_NAME = { common: 'Common', uncommon: 'Uncommon', rare: 'Rare', epic: 'Epic', legendary: 'Legendary' };
  const words = code => code.replace(/([A-Z])/g, ' $1').replace(/^./, ch => ch.toUpperCase());
  const traitName = code => EC.TRAIT[code]?.name || words(code);
  const todayUtc = () => new Date().toISOString().slice(0, 10);
  // A number per object, for memo keys over objects that are replaced
  // rather than changed (team, market, employees).
  const objectIds = new WeakMap();
  let nextObjectId = 0;
  const objectId = x => x == null ? 0 : objectIds.get(x) ?? (objectIds.set(x, ++nextObjectId), nextObjectId);
  // A disabled company's employees don't work, age, train or get paid there.
  const companyIdle = (emp, entry) => !!(emp.companyDisabled || entry.company.disabledAt);
  // What someone earns an hour by the game's current estimate, less the wage
  // it pays them now (none while they are away, though `emp.wage` still says
  // it): 0 in a disabled company, null without the estimate or the price of
  // what they make (`product`, marketOf's row).
  const employeeProfit = (emp, entry, product) => companyIdle(emp, entry) ? 0
    : product && emp.estimate ? emp.estimate.production * product.perPP - emp.estimate.wage : null;
  const canAct = (emp, entry) => !emp.leftAt && !companyIdle(emp, entry);
  // Whether nobody works in a company of the team ({ company, employees }): it is disabled.
  const companyOff = entry => !!entry.company.disabledAt || entry.employees.some(emp => !emp.leftAt && emp.companyDisabled);
  const trainedToday = emp => emp.lastTrainedAt?.slice(0, 10) === new Date().toISOString().slice(0, 10) ? emp.trainingsToday || 0 : 0;
  // Break Room level n holds n employees; a company without it has level 1, the free one.
  const headcountCap = company => company.activeUpgradeLevels?.breakRoom ?? 1;
  const doneToday = emp => trainedToday(emp) >= (emp.trainingsPerDay || 1);
  const untilReset = () => { const d = new Date(); d.setUTCHours(24, 0, 0, 0); return d - Date.now(); };
  // PP as text (whole from 10 up, one decimal below), and money gained or lost.
  const fmtPP = v => Math.abs(v) >= 10 ? Math.round(v).toLocaleString() : v.toFixed(1);
  const signedPP = v => `${v < 0 ? '−' : ''}${fmtPP(Math.abs(v))}`;
  const gainLabel = (value, digits = 2) => `${value < 0 ? '−' : '+'}₿${Math.abs(value).toFixed(digits)}`;
  const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
  const HIRE_LOCK_MS = 12 * 36e5;   // a new hire can't be fired for 12h
  // What values worked out with a plan done count, as text (not escaped).
  // `counted`: countedNames; `who`: whom they are about.
  const namesOf = list => list.length > 1 ? `${list.slice(0, -1).join(', ')} and ${list.at(-1)}` : list[0];
  function countedText(counted, who) {
    if (!counted) return '';
    const { enabled, disabled, place } = counted;
    const does = [enabled.length && `enables ${namesOf(enabled)}`, disabled.length && `disables ${namesOf(disabled)}`, place && `moves ${who} to ${place}`].filter(Boolean);
    return `These count your companies once you follow the plan, which ${namesOf(does)}.`;
  }
  // The later of the 12-hour hire lock and a Long contract's end.
  const fireFrom = emp => {
    const t = Date.parse(emp.createdAt), contract = Date.parse(emp.contractUntil);
    const ends = [Number.isFinite(t) ? t + HIRE_LOCK_MS : NaN, contract].filter(x => Number.isFinite(x) && x > Date.now());
    return ends.length ? new Date(Math.max(...ends)) : null;
  };
  // Fire whoever costs more than they earn, whatever a new set holds,
  // unless firing them on a later day gains more (leave): then fire them
  // then, or replace them now if a fresh set beats even that. Otherwise
  // it's how often a fresh set's pick turns out better.
  // Replace when a new hire, rerolled until a hand clears the bar, beats
  // keeping them by at least the next reroll's price; Close when either
  // side wins by less.
  const keepVerdict = r => r.leave ? (r.gain >= r.reroll ? 'replace' : 'later')
    : r.stay < 0 ? 'fire' : r.gain >= r.reroll ? 'replace' : r.gain > -r.reroll ? 'close' : 'keep';
  // The coworkers' traits someone holds back, as text (not escaped).
  const harmText = r => {
    const list = r.harm.map(h => `${h.name}'s ${traitName(h.trait)}`);
    return list.length > 1 ? `${list.slice(0, -1).join(', ')} and ${list.at(-1)}` : list[0] || '';
  };
  // Why someone is marked Fire: what their presence holds back when their
  // own work pays, else what they cost (not escaped).
  const fireWhy = r => r.harm?.length && r.keep.value >= 0 ? `holds back ${harmText(r)}` : 'costs more than they earn';
  // Marked Fire, and a new hire in their place would lose money too, even
  // rerolling to the bar (after the energy): fire them and leave the slot empty.
  const fireOnly = r => keepVerdict(r) === 'fire' && !(r.run.gross - r.run.energy > 0);
  const odds = p => `${Math.round(p * 100)}%`;
  // Where someone ranks among new hands' best candidates, against the bar.
  const rankText = r => `better than the best of ${odds(1 - r.chance)} of new hands, against ${odds(1 - r.cleared)} to clear the bar`;
  // Why someone is marked Fire or Replace, as text (not escaped).
  const keepWhy = r => keepVerdict(r) === 'fire' ? fireWhy(r) : `below the bar for a new hire: ${rankText(r)}`;
  // A run's Recruit and rerolls, and the days it takes, as words.
  const overDays = empty => Math.round(empty || 0) > 0 ? ` over about ${plural(Math.round(empty) + 1, 'day')}` : '';
  const runText = run => {
    const rerolls = Math.round(run.hands - 1);
    return Number.isFinite(run.hands) ? `Recruit${rerolls > 0 ? ` and about ${plural(rerolls, 'reroll')}` : ''}${overDays(run.empty)} (${Math.round(run.hands) * 10} energy)` : 'no hand clears the bar';
  };
  // How many of `rows`, from the top, `energy` pays for: 10 a training, and
  // about 10 a hand for a Recruit and its rerolls.
  const affordable = (rows, energy) => {
    let n = 0, used = 0;
    for (const r of rows) {
      used += r.energy ?? 10;
      if (used > energy + 1e-9) break;
      n++;
    }
    return n;
  };
  // The next reroll's price in `costs` (rerollPrices').
  const nextPrice = costs => Array.isArray(costs) ? costs[0] : costs.today[0] ?? costs.day[0];
  // `costs` as a keep job's feed reads them.
  const feedCosts = costs => Array.isArray(costs) ? { costs } : { costs: costs.today, day: costs.day };
  // `ctx` with `tool` held until its hours run out (unknown hours: all career),
  // without the tools the team would hand on after it.
  const withTool = (ctx, tool) => ({ ...ctx, situation: { ...ctx.situation, hasTool: true, toolHours: Number.isFinite(tool?.hours) ? tool.hours : null, toolLine: undefined } });

  // --- A dealt candidate ---
  // A candidate as the Hire form has them, strings or numbers: rarity, age,
  // gender, nat (nationality), wage (a day, as the card shows it), expect
  // (the card's coloured %: the wage against the market for their
  // Production), production, happiness, luck, potential, trait and traitArg
  // (Specialist's good or Diamond in the Rough's stat). The card shows the
  // happiness Responsibility gives a newcomer (50 + 3 a point), not the stat.
  const NEW_HIRE_HAPPINESS = 50;
  const respHappiness = n => EC.CFG.respHappiness * n;
  const candResponsibility = h => h == null ? null : (h - NEW_HIRE_HAPPINESS) / EC.CFG.respHappiness;
  const numOrNull = v => v === '' || v == null || !Number.isFinite(+v) ? null : +v;
  // The wage as typed per day (as the card shows it), per hour.
  const hourlyWage = c => { const w = numOrNull(c.wage); return w == null ? null : w / 24; };
  // A dealt candidate's rarity tier: its stat points, potential and whether
  // its trait can be a negative one.
  const RARITIES = ['common', 'uncommon', 'rare', 'epic', 'legendary'];
  const tierOf = c => EC.CFG.recruiting.tiers[RARITIES.indexOf(c.rarity)] || null;
  // The most a stat starts at: a Legendary's most points, the other two at 1.
  const maxStat = () => EC.CFG.recruiting.tiers.at(-1).statPoints.max - 2;
  const stat = n => Number.isInteger(n) && n >= 1 && n <= maxStat();
  // What a candidate still needs before they can be priced, as words.
  function candMissing(c) {
    const age = numOrNull(c.age), wage = numOrNull(c.wage), pct = numOrNull(c.expect), out = [];
    if (!RARITIES.includes(c.rarity)) out.push('rarity');
    if (!c.nat) out.push('nationality');
    if (!['male', 'female'].includes(c.gender)) out.push('gender');
    if (!Number.isInteger(age) || age < 18 || age > 45) out.push('age (18–45)');
    const most = maxStat();
    if (!stat(numOrNull(c.production))) out.push(`Production (1–${most})`);
    if (!stat(numOrNull(c.luck))) out.push(`Luck (1–${most})`);
    if (!stat(candResponsibility(numOrNull(c.happiness)))) out.push(`happiness (${NEW_HIRE_HAPPINESS + respHappiness(1)}–${NEW_HIRE_HAPPINESS + respHappiness(most)}, in steps of ${respHappiness(1)})`);
    if (wage == null && pct == null) out.push('wage or wage expectation');
    if (wage != null && wage < 0) out.push('a wage of 0 or more');
    if (pct != null && pct <= -100) out.push('a wage expectation above −100%');
    return out;
  }
  // A candidate the game dealt, as its recruiting answers carry one (a slot
  // of employee.getCandidates' hand: rarity, nationality, age, gender, base
  // stats, potentialMax, wage an hour, wageExpectation, traits [{ code,
  // arg }]), as the Hire form has them.
  function candFormOf(x) {
    const n = v => Number.isFinite(v) ? v : '';
    const r = x?.base?.responsibility, trait = Array.isArray(x?.traits) ? x.traits[0] : null;
    return {
      rarity: typeof x?.rarity === 'string' ? x.rarity : '', age: n(x?.age), gender: x?.gender || '', nat: x?.nationality || '',
      wage: Number.isFinite(x?.wage) ? x.wage * 24 : '', expect: Number.isFinite(x?.wageExpectation) ? (x.wageExpectation - 1) * 100 : '',
      production: n(x?.base?.production), luck: n(x?.base?.luck), happiness: Number.isFinite(r) ? NEW_HIRE_HAPPINESS + respHappiness(r) : '',
      potential: n(x?.potentialMax), trait: trait?.code || '', traitArg: trait?.code && trait.arg != null ? String(trait.arg) : '',
    };
  }
  // --- A hand dealt on the bench ---
  // A candidate (the Hire form's) as the employee record they'd start with
  // in `entry` once hired: `id` names them, nothing the game reports of
  // them yet. Potential left out is their rarity's middle. A trait whose
  // stat or linked employee isn't known counts for nothing, as for any new
  // hand: with it the planner would leave their whole company as it is.
  function newcomerRecord(c, entry, id, ppValue, now = Date.now()) {
    const production = +c.production, luck = +c.luck, responsibility = candResponsibility(+c.happiness);
    const pct = numOrNull(c.expect), expectation = pct == null ? 1 : 1 + pct / 100;
    const tier = tierOf(c), rule = EC.TRAITS.find(t => t.code === c.trait);
    const known = c.trait && (c.traitArg || !rule?.partner && !rule?.arg);
    const potential = numOrNull(c.potential) ?? (tier ? Math.round((tier.potential.min + tier.potential.max) / 2) : 0);
    return { _id: id, name: c.name || 'Candidate', company: entry.company._id, age: +c.age, gender: c.gender, nationality: c.nat,
      base: { production, luck, responsibility }, trained: { production: 0, luck: 0, responsibility: 0 }, potential: 0, potentialMax: potential,
      wage: hourlyWage(c) ?? expectation * production / EC.CFG.outputDivisor * ppValue, wageExpectation: expectation,
      traits: known ? [{ code: c.trait, ...(c.traitArg ? { arg: c.traitArg } : {}) }] : [],
      createdAt: new Date(now).toISOString(), trainingsToday: 0, trainingsPerDay: 1, companyDisabled: companyOff(entry) };
  }
  // A dealt candidate (EmployeeCore.dealCandidates') as the Hire form has
  // them, of a nationality `nat`; a Specialist's good is the company's.
  const formOfDealt = (d, entry, nat) => ({ rarity: d.rarity, age: d.age, gender: d.gender, nat, wage: '', expect: (d.expectation - 1) * 100,
    production: d.production, luck: d.luck, happiness: NEW_HIRE_HAPPINESS + respHappiness(d.responsibility), potential: d.potential,
    trait: d.trait, traitArg: d.arg ?? (d.trait === 'specialist' ? entry.company.itemCode : '') });
  // How many candidates of each rarity new hands on the bench are judged on.
  const BENCH_DEALT = 12;
  // Candidates' nationalities, as the model deals them: those hired so far,
  // by how many hold them (a citizen of the company's country when nobody is
  // hired yet). `n` of them spread over that mix.
  function nationalities(team, entry, n) {
    const count = new Map();
    for (const x of team.companies) for (const e of x.employees) if (!e.leftAt && e.nationality) count.set(e.nationality, (count.get(e.nationality) || 0) + 1);
    const mix = count.size ? [...count] : [[entry.region?.country, 1]];
    const total = mix.reduce((a, [, k]) => a + k, 0);
    return Array.from({ length: n }, (_, i) => {
      let at = (i + 0.5) / n * total;
      for (const [nat, k] of mix) if ((at -= k) < 0) return nat;
      return mix.at(-1)[0];
    });
  }
  /* A paid hand dealt in a company nobody works in once the plan is
   * carried out (a disabled one: the bench) is judged by the plan, not by
   * working there: a hire waits on the bench, paid nothing, until a plan
   * swaps them into a working company. So a candidate is worth what the
   * plan makes of the team with them on the bench there, moved or swapped
   * for anyone, working or benched (EmployeePlanner.newcomerGain), over a
   * horizon long enough for any candidate's career. New hands are judged
   * the same way, from BENCH_DEALT candidates of each rarity dealt as the
   * game deals them (EmployeeCore.dealCandidates).
   * benchPlan: the plan they are weighed against, the quick search's on
   * the team as it is: { plan, days, home (each employee's company now) },
   * null when the team can't be planned. */
  function benchPlan(team, market, settings, now = Date.now()) {
    const base = EA.snapshotOf(team, market, settings, now);
    if (!base.snapshot) return null;
    const days = settings.horizon === 'career' ? Math.max(base.snapshot.days, EA.careerDays([{ age: 18 }])) : base.snapshot.days;
    const plan = EP.recommend({ ...base.snapshot, days });
    return plan.valid ? { plan, days, home: new Map(base.snapshot.employees.map(e => [e.id, e.company])), now } : null;
  }
  // A newcomer record (newcomerRecord's) on the bench in `entry`, weighed
  // against `bench` (benchPlan's): { value (in PP over bench.days, 0 or more),
  // to (where the plan puts them), swap (whom it moves onto the bench for
  // them, by id), days (their working days) }, null when they can't be:
  // why is said once a plan, since what stops one stops them all.
  function judgeNewcomer(bench, team, market, settings, entry, rec) {
    const company = entry.company._id;
    const { snapshot } = EA.snapshotOf(team, market, settings, bench.now, null, { newcomers: [rec], days: bench.days });
    let gain = null;
    try { gain = snapshot && EP.newcomerGain(snapshot, bench.plan, rec._id, company); } catch (error) {
      if (!bench.failed) console.warn('[hire] a candidate could not be judged by the plan', error);
      bench.failed = true;
    }
    if (!gain) return null;
    const at = gain.plan?.arrangement || [];
    const to = at.find(a => a.employee === rec._id)?.company ?? company;
    // Only someone who leaves the company they go to is swapped with them: the plan may move others in as well.
    const swap = to === company ? null : at.find(a => a.company === company && a.employee !== rec._id && bench.home.get(a.employee) === to)?.employee ?? null;
    return { value: gain.value / market.ppValue, to, swap, days: EC.workingDays(rec) };
  }
  // New hands' candidates as newcomer records on the bench in `entry`:
  // [{ rec, i (their place in dealCandidates' list) }].
  function dealtNewcomers(team, entry, ppValue, { perRarity = BENCH_DEALT, seed = 1, now = Date.now() } = {}) {
    const dealt = EC.dealCandidates({ perRarity, seed });
    const nats = new Map();
    for (const r of RARITIES) {
      const of = dealt.filter(d => d.rarity === r), list = nationalities(team, entry, of.length);
      of.forEach((d, i) => nats.set(d, list[i]));
    }
    return dealt.map((d, i) => ({ i, rec: newcomerRecord(formOfDealt(d, entry, nats.get(d)), entry, `dealt:${i}`, ppValue, now) }));
  }
  // A new hands' candidate judged, as its values are kept: the `i`th of
  // `about` ({ bench, team, market, settings, company (the hand's), recs }).
  function judgeDealt({ bench, team, market, settings, company, recs }, i) {
    return benchValueOf(judgeNewcomer(bench, team, market, settings, team.companies.find(x => x.company._id === company), recs[i]));
  }
  // New hands of judged candidates (`values`: judgeNewcomer's or null, by
  // their place in dealCandidates' list), weighed at the owner's Management
  // and `management` more: EmployeeCore.freshSetOfValues'.
  function benchHands(values, { management = 0, perRarity = BENCH_DEALT, seed = 1 } = {}) {
    const weights = EC.dealCandidates({ management, perRarity, seed }).map(d => d.weight);
    return EC.freshSetOfValues(values.flatMap((v, i) => v ? [{ value: v.value, days: v.days, weight: weights[i] }] : []));
  }
  // --- New hands on the bench, kept ---
  // Judging new hands takes seconds (a planner run a candidate), so their
  // values are kept for the day by the host (create's benchKept), from one
  // load to the next, while nothing they hang on changes in the game: who
  // works where, with what stats, traits, wage and tool, what each company
  // makes, where it is and whether it runs, the company dealt in and the
  // planner inputs (benchSign). Prices are left out: they move a little
  // within a day, the values are PP, and the hand's own candidates are
  // judged at today's.
  // BENCH_FORM changes whenever the values would come out otherwise; the
  // model's build tag, where the page or worker was given one, goes in too.
  const BENCH_FORM = 2, BENCH_KEPT_MOST = 8;
  const modelTag = () => typeof EmployeeModel !== 'undefined' ? EmployeeModel.tag || '' : '';
  function hashText(text) {
    let a = 0x811c9dc5, b = 0x9e3779b9;
    for (let i = 0; i < text.length; i++) {
      a = Math.imul(a ^ text.charCodeAt(i), 0x01000193);
      b = Math.imul(b ^ text.charCodeAt(i), 0x85ebca6b) ^ b >>> 13;
    }
    return `${(a >>> 0).toString(36)}-${(b >>> 0).toString(36)}`;
  }
  function benchSign(team, entry, settings, now = Date.now()) {
    const emp = e => [e._id, e.company, e.base, e.trained, e.potential, e.potentialMax, e.age, e.retireInDays ?? null, e.nationality,
      (e.traits || []).map(t => [t.code, t.arg ?? null, t.revealed ?? null]), e.wage, e.wageExpectation, e.toolItem?._id ?? e.tool ?? null,
      e.specializations ?? null, e.leftAt ?? null, !!e.companyDisabled];
    const company = x => [x.company._id, x.company.itemCode, x.company.region, x.company.activeUpgradeLevels ?? null, companyOff(x), !!x.rosterMissing,
      x.region?.country ?? null, x.employees.map(emp)];
    return hashText(JSON.stringify([BENCH_FORM, modelTag(), BENCH_DEALT, new Date(now).toISOString().slice(0, 10), team.userId ?? null, team.management ?? null,
      entry.company._id, settings, team.companies.map(company)]));
  }
  // What a judged new candidate (judgeNewcomer's) keeps: benchHands reads no more.
  const benchValueOf = v => v && { value: Math.round(v.value * 100) / 100, days: v.days };
  const keptValues = (list, n) => Array.isArray(list) && list.length === n
    && list.every(v => v && Number.isFinite(v.value) && Number.isFinite(v.days)) ? list : null;
  /** One player's kept new hands, today's only and BENCH_KEPT_MOST of them:
   * `store` is { read() (what write was last given, or null), write(o) }.
   * get(sign, n) gives the n values kept under benchSign's `sign`, or null. */
  function benchShelf(store) {
    const read = () => {
      let o = null;
      try { o = store.read(); } catch { /* unreadable: nothing kept */ }
      return o && o.day === todayUtc() && o.list && typeof o.list === 'object' ? o : { day: todayUtc(), list: {} };
    };
    return {
      get: (sign, n) => keptValues(read().list[sign], n),
      set(sign, values) {
        const o = read();
        delete o.list[sign];
        o.list[sign] = values;
        for (const old of Object.keys(o.list).slice(0, -BENCH_KEPT_MOST)) delete o.list[old];
        try { store.write(o); } catch { /* storage blocked */ }
      },
    };
  }

  // Where a value sits among new hands' best (`set`, benchHands'), 0 to 1,
  // a tie counted half: many hands' best is worth nothing to the plan.
  const benchRank = (set, s) => 1 - (set.beat(s) + set.beat(s - 1e-9)) / 2;
  /* A hand on the bench judged at once, for Node: `cands` the Hire form's,
   * { cands: [judgeNewcomer's or null], set (benchHands'), days }; null when
   * the team can't be planned. The page and the tools' worker judge new
   * hands a candidate at a time instead (create's benchVerdict). */
  function benchHand(team, market, settings, entry, cands, { management = 0, seed = 1, perRarity = BENCH_DEALT, now = Date.now() } = {}) {
    const bench = benchPlan(team, market, settings, now);
    if (!bench) return null;
    const judge = rec => judgeNewcomer(bench, team, market, settings, entry, rec);
    const values = dealtNewcomers(team, entry, market.ppValue, { perRarity, seed, now }).map(x => judge(x.rec));
    const set = benchHands(values, { management: (team.management || 0) + management, perRarity, seed });
    return { cands: cands.map((c, i) => candMissing(c).length ? null : judge(newcomerRecord(c, entry, `hand:${i}`, market.ppValue, now))), set, days: bench.days, judged: values.filter(Boolean).length };
  }

  // No swaps into full companies worked out: placements' and handVerdict's default.
  const NO_SIDES = { map: new Map() };
  const cardKey = c => JSON.stringify(Object.fromEntries(Object.entries(c).filter(([k]) => k !== 'value')));

  // The rarity of the hand an employee was dealt and hasn't picked from
  // yet (`pendingTraining.offers` on their record), or null with none.
  function handRarity(emp) {
    const offers = emp.pendingTraining?.offers;
    if (!Array.isArray(offers) || !offers.length) return null;
    return EC.RARITIES.includes(offers[0].rarity) ? offers[0].rarity : null;
  }

  // --- A dealt hand: its cards ---
  // The cards a hand of each rarity can hold, by kind. Trait kinds take one
  // trait (two for a Habit pair) from the lists below.
  // Cut corners and Study buddy name a trait or a coworker for each stat,
  // so they come only from a hand read from the game.
  const TRAIT_KINDS = {
    uncommon:  [{ card: 'reroll' }],
    rare:      [{ card: 'rehab', polarity: 'negative' }, { card: 'wildCard' }],
    epic:      [{ card: 'habit', polarity: 'positive' }],
    legendary: [{ card: 'habitPair', polarity: 'positive' }, { card: 'rehabAll' }],
  };
  // Mentoring isn't in the game's own card pool, so its rarity is unknown:
  // a hand of any rarity may hold it.
  const handKinds = r => [...EC.NUMERIC_CARDS[r], ...(TRAIT_KINDS[r] || []), { card: 'mentoring' }];

  // What a hand's cards read of the employee they were dealt to: the traits
  // they show (each { code, arg? }), their gender, and the trainings left
  // after this hand (the draw spends the potential, so a hand waiting has
  // already used its own).
  const heldOf = emp => ({
    gender: emp.gender === 'female' ? 'female' : 'male',
    potentialLeft: Math.max(0, (emp.potentialMax || 0) - (emp.potential || 0) - (emp.pendingTraining ? 0 : 1)),
    traits: (emp.traits || []).filter(t => t.revealed !== false).map(t => ({ code: t.code, ...(t.arg ? { arg: t.arg } : {}) })),
  });

  // Traits a slot's trait card could name, for an employee `held` (heldOf).
  // Rehab: what the employee holds, or every trait of that polarity when
  // the traits aren't known.
  function traitChoices(kind, held, exclude = []) {
    if (kind.card === 'rehab') {
      const own = held.traits.filter(t => EC.TRAIT[t.code]?.polarity === 'negative').map(t => EC.TRAIT[t.code]);
      return own.length ? own : EC.TRAITS.filter(t => t.polarity === 'negative' && t.weight > 0);
    }
    return EC.eligibleTraits([...held.traits.map(t => t.code), ...exclude], held.gender, [kind.polarity]);
  }
  // A hand read from the game names its traits, so those are the only choices.
  const slotChoices = (kind, slot, part, held, exclude) =>
    slot[part] ? [{ code: slot[part], name: traitName(slot[part]) }] : traitChoices(kind, held, exclude);

  /** The card in a slot of a hand of `rarity` (pendingHand), with its trait(s) chosen for an employee `held` (heldOf); null for an empty slot. */
  function slotCard(slot, rarity, held) {
    const kind = slot.kind || handKinds(rarity)[slot.k];
    if (!kind) return null;
    if (kind.card === 'habit' || kind.card === 'rehab') {
      const list = slotChoices(kind, slot, 'a', held);
      const code = list.some(t => t.code === slot.a) ? slot.a : list[0]?.code;
      return { ...kind, code };
    }
    if (kind.card === 'mentoring') return { ...kind, code: slot.a, to: slot.b };
    if (kind.card === 'habitPair') {
      const first = slotChoices(kind, slot, 'a', held);
      const a = first.some(t => t.code === slot.a) ? slot.a : first[0]?.code;
      const second = slotChoices(kind, slot, 'b', held, [a]);
      const b = second.some(t => t.code === slot.b) ? slot.b : second[0]?.code;
      return { ...kind, codes: [a, b].filter(Boolean) };
    }
    return slot.numeric ? { ...kind, ...slot.numeric } : kind;
  }

  // The hand an employee was dealt and hasn't picked from yet, as hand
  // slots: `pendingTraining.offers` on every employee record. Offers look
  // like { card, rarity, stat, delta } for drills, { card, rarity, delta }
  // for Negotiation (the wage drop) and Second wind, and name the trait in
  // `traitTo` for a habit. Two new habits is a legendary habit with a second
  // trait in `traitTo2`. Rehab names its `trait`. Mentoring names the held
  // `trait` and the step up it becomes, `traitTo`. An offer of no known card,
  // of a trait or stat this tool doesn't know, or without a positive number
  // its card needs, leaves its slot empty and counts in `missing`. { rarity, slots, missing, drawnAt }, or null with no hand.
  const STATS = ['production', 'responsibility', 'luck'];
  function pendingHand(emp) {
    const rarity = handRarity(emp);
    if (!rarity) return null;
    const offers = emp.pendingTraining.offers;
    const kinds = handKinds(rarity);
    const codeOf = t => typeof t === 'string' ? t : t?.code;
    let missing = 0;
    const slots = offers.slice(0, 3).map(o => {
      const card = o.card === 'habit' && o.traitTo2 ? 'habitPair' : o.card;
      const codes = (card === 'mentoring' ? [o.trait, o.traitTo] : [o.traitTo ?? o.trait, o.traitTo2]).map(codeOf).filter(Boolean);
      const polarity = EC.TRAIT[codes[0]]?.polarity;
      const fits = kind => kind.card === card && (
        kind.stat ? kind.stat === o.stat && (!kind.to || kind.to === o.to)
          : kind.card === 'habit' || kind.card === 'rehab' ? polarity === kind.polarity
            : true);
      const k = kinds.findIndex(fits);
      // A card this rarity's list doesn't hold is read from the offer, which
      // names all of it: the card as another rarity holds it, a habit or
      // Rehab of the named trait's polarity, or a Cut corners or Study buddy
      // with its stat and trait or coworker.
      const stat = STATS.includes(o.stat);
      const named = card === 'cutCorners' && stat && codes[0] ? { card, stat: o.stat, delta: o.delta, code: codes[0] }
        : card === 'studyBuddy' && stat && o.coworker ? { card, stat: o.stat, delta: o.delta, coworker: o.coworker } : null;
      const other = k >= 0 ? null : EC.RARITIES.flatMap(handKinds).find(fits)
        || ((card === 'habit' || card === 'rehab') && polarity ? { card, polarity } : null) || named;
      // Every trait an offer names must be one the tools know, a pair's second too.
      if (k < 0 && !other || !codes.every(code => EC.TRAIT[code])) { missing++; console.warn('[training] unknown offer', o); return { k: -1 }; }
      const field = { drill: 'delta', negotiation: 'drop', secondWind: 'gain', cram: 'delta', longShot: 'delta',
        healthKick: 'delta', retrain: 'delta', longContract: 'drop', cutCorners: 'delta', studyBuddy: 'delta' }[card];
      if (field && (!Number.isFinite(o.delta) || o.delta <= 0)) {
        missing++;
        return { k: -1 };
      }
      return { k, ...(other ? { kind: other } : {}), ...(field ? { numeric: { [field]: o.delta } } : {}),
        ...(codes.length ? { a: codes[0], ...(codes[1] ? { b: codes[1] } : {}) } : {}) };
    });
    while (slots.length < 3) { missing++; slots.push({ k: -1 }); }
    return { rarity, slots, missing, drawnAt: emp.pendingTraining.drawnAt || null };
  }

  // An employee's record with the hand the game's Train window shows, which
  // may have been dealt after the record was read: `live` is { offers,
  // drawnAt, potential, potentialMax, boosted }. What the window doesn't
  // say (null) is the record's. A boost the window shows is the employee's
  // too: a hand waiting is the one any boost they had was dealt to. The
  // record itself when the window shows nothing new.
  function liveHand(emp, live) {
    const num = v => Number.isFinite(v) ? v : undefined;
    const pending = emp.pendingTraining || {};
    const boost = typeof live.boosted === 'boolean' ? { boosted: live.boosted } : {};
    const fresh = { ...emp, pendingTraining: { ...pending, offers: live.offers, drawnAt: live.drawnAt ?? pending.drawnAt ?? null, ...boost },
      potential: num(live.potential) ?? emp.potential, potentialMax: num(live.potentialMax) ?? emp.potentialMax,
      ...(boost.boosted === undefined ? {} : { trainingBoost: boost.boosted }) };
    const same = JSON.stringify(live.offers) === JSON.stringify(pending.offers) && fresh.potential === emp.potential && fresh.potentialMax === emp.potentialMax
      && !!fresh.pendingTraining.boosted === !!pending.boosted && !!fresh.trainingBoost === !!emp.trainingBoost;
    return same ? emp : fresh;
  }

  // A card's title, as the game's hand names it.
  function cardTitle(c) {
    if (c.card === 'drill' && c.stat === 'responsibility') return c.delta > 1 ? 'Big morale boost' : 'Morale boost';
    if (c.card === 'drill') return c.delta > 1 ? 'Intensive drill' : 'Drill';
    return { reroll: 'Reroll', negotiation: 'Negotiation', secondWind: 'Second wind', habit: 'New habit', habitPair: 'Two new habits',
      rehab: 'Rehab', rehabAll: 'Clean slate', wildCard: 'Wild card', mentoring: 'Mentoring', cram: 'Cram', doubleDown: 'Double down',
      longShot: 'Long shot', healthKick: 'Health kick', retrain: 'Retrain', cutCorners: 'Cut corners', studyBuddy: 'Study buddy',
      longContract: 'Long contract' }[c.card];
  }

  // The company a Long contract's value moves employee `id` of `team` to,
  // or null. Its plan makes the move before the card, the order the game
  // allows: a waiting hand doesn't stop a move, the contract does once it's taken.
  // `figure` (handFigures'): a careers' figure was played where their
  // arrangement puts the employee (null: where they are), not where the
  // card's own quote plans them. Never a disabled company: nobody works
  // there. `team`: planTeam()'s, with the companies the plan leaves on;
  // `from`: the company the quote starts from, where that isn't theirs
  // today (countedAt's).
  function contractMove(x, id, team, figure = null, from = null) {
    if (x.c.card !== 'longContract' || x.value === null) return null;
    const here = team.companies.find(e => e.employees.some(emp => emp._id === id))?.company._id;
    const to = figure?.careers ? figure.arrangement?.find(a => a.employee === id)?.company
      : (x.plan?.changes || []).find(([who]) => who === id)?.[1] ?? from;
    const entry = to && to !== here ? team.companies.find(e => e.company._id === to) : null;
    return entry && !companyOff(entry) ? entry.company : null;
  }

  // --- A dealt hand: the card to take ---
  // Every dealt hand is played out over CAREER_AUTO careers (the Train
  // tab's career simulation, made early), from seed CAREER_SEED.
  const CAREER_SEED = 1729, CAREER_AUTO = 256;
  const careerApi = () => (typeof EmployeeModel !== 'undefined' ? EmployeeModel : require('./employee-model.js')).api;
  // A random card is a gamble against a sure one when this share of its
  // outcomes is worth less than the runner-up.
  const GAMBLE_SHARE = 0.25;
  // ±1.96 standard errors: the 95% sampling interval.
  const decisive = r => r.standardError !== null && Math.abs(r.mean) > 1.96 * r.standardError;
  // Whether a card's price plans the team again around it: its own
  // arrangement, not the one the hand is priced against.
  const restsOnMove = (x, baseline) => baseline != null && x.value !== x.stay
    && (x.outcomes?.length ? x.outcomes.some(o => o.plan && o.plan.key !== baseline) : !!x.plan && x.plan.key !== baseline);
  // Traits a card gives that change the coworkers' trainings (their speed
  // or their reported Luck): the careers never train a coworker, so on a
  // plan of its own they can't see what that plan is for.
  const COWORKER_TRAITS = ['trainer', 'luckyCharm', 'jinx'];
  const givesCoworkerTrait = (c, arg) => COWORKER_TRAITS.some(code => c.code === code || c.to === code || c.codes?.includes(code) || arg === code);

  /**
   * Where a priced hand's careers are played (careerOptions' `plans`): each
   * card on the plan its price counts, the baseline's (the team's plan
   * without the card) or one of its own, and a card whose outcomes take
   * different plans on each, its first draw kept to that plan's outcomes.
   * A card's figure is then its careers against taking nothing on each of
   * its plans, weighed by their chance, less what each plan costs the team
   * (the price's `cost`): the price's own split, so cards on different
   * plans compare as the price compares them. Played on the baseline's
   * plan, at no cost, as everywhere before: Second Wind (its price counts
   * no plan of its own), and a card whose own plan the careers can't see
   * into, a coworker trait gained there (Trainer, Lucky Charm, Jinx), a
   * Study buddy whose coworker it moves to another company, or a plan that
   * moves the employee into a disabled company, where they have no career.
   * Reroll keeps its price: its new cards each take their own plan, which
   * one plan's careers can't. `rows`: handRows' with the pricer's quotes (withQuotes);
   * `snapshot` careerInputs'; `assigned` the pricer's tools. Null when the
   * rows weren't priced on plans (the pricer fell back).
   *   { plans: [{ key, arrangement, slots: [{ slot, draw }] }],
   *     parts: by slot, [{ plan (index), p, cost }] or null (its price) }
   */
  function careerPlans(rows, snapshot, subjectId, assigned = {}, { light = LIGHT_PLAN, shared = SHARED_PLANS } = {}) {
    const B = rows.baselinePlan;
    if (rows.pricing?.status !== 'done' || !B || rows.baseline == null) return null;
    const home = new Map(snapshot.employees.map(e => [e.id, e.company]));
    const companyOn = (id, plan) => (plan.changes || []).find(([who]) => who === id)?.[1] ?? home.get(id);
    const off = new Set(snapshot.companies.filter(c => c.disabled).map(c => c.id));
    // Each card's groups: [{ plan, p, cost, price, draw }], by plan.
    const cards = [], chance = new Map();
    for (const x of rows) {
      if (x.value === null || x.c.card === 'reroll') continue;
      const groups = new Map();
      const add = (plan, p, cost, value, lo) => {
        const g = groups.get(plan.key) || groups.set(plan.key, { plan, p: 0, cost: 0, price: 0, draw: [] }).get(plan.key);
        g.p += p; g.cost += p * cost; g.price += p * value;
        // The draw's ranges, joined where they meet (the chances may sum a hair past 1).
        if (lo != null && p > 0) {
          const last = g.draw.length - 1, hi = Math.min(1, lo + p);
          if (last > 0 && Math.abs(g.draw[last] - lo) < 1e-12) g.draw[last] = hi; else if (lo < hi) g.draw.push(lo, hi);
        }
      };
      const away = plan => x.c.card === 'studyBuddy' && companyOn(x.c.coworker, plan) !== companyOn(subjectId, plan);
      const own = plan => plan.key !== B.key && !away(plan) && !off.has(companyOn(subjectId, plan));
      if (x.c.card === 'secondWind' || !x.plan) add(B, 1, 0, x.value);
      else if (x.outcomes?.length > 1) {
        let lo = 0;
        for (const o of x.outcomes) {
          if (own(o.plan) && !givesCoworkerTrait(x.c, o.arg)) add(o.plan, o.p, o.cost, o.value, lo);
          else add(B, o.p, 0, o.value, lo);
          lo += o.p;
        }
      } else if (own(x.plan) && !givesCoworkerTrait(x.c, x.outcomes?.[0]?.arg)) add(x.plan, 1, x.cost, x.value);
      else add(B, 1, 0, x.value);
      const list = [...groups.values()];
      for (const g of list) chance.set(g.plan.key, Math.max(chance.get(g.plan.key) ?? 0, list.length === 1 ? 1 : g.p));
      cards.push([x, list]);
    }
    // A plan of its own that no card reaches with a chance of `light` or
    // more adds little to any figure and as much time as any plan: its
    // outcomes count at their price instead of being played. So do all but
    // the `shared` likeliest of those that cards reach only with some of
    // their outcomes (a Wild card's traits calling for several plans).
    const partial = [...chance].filter(([key, p]) => key !== B.key && p >= light && p < 1).sort((a, b) => b[1] - a[1]);
    const dropped = new Set(partial.slice(shared).map(([key]) => key));
    const played = plan => plan.key === B.key || (chance.get(plan.key) >= light && !dropped.has(plan.key));
    const plans = [], at = new Map(), parts = [];
    const planOf = plan => {
      if (!at.has(plan.key)) {
        at.set(plan.key, plans.length);
        plans.push({ key: plan.key, arrangement: EP.planArrangement(snapshot, plan, assigned), slots: [] });
      }
      return at.get(plan.key);
    };
    planOf(B);
    for (const [x, list] of cards) {
      // Every outcome on one plan: any draw, its cost the quote's.
      const whole = list.length === 1;
      parts[x.slot] = list.map(g => {
        // The plan's cost (and price) over its outcomes, weighed by their chance where the figure is.
        const mean = v => g.p > 0 ? v / g.p : 0;
        if (!played(g.plan)) return { plan: null, p: g.p, cost: mean(g.cost), price: mean(g.price) };
        const plan = planOf(g.plan);
        plans[plan].slots.push({ slot: x.slot, draw: whole ? null : g.draw });
        return { plan, p: whole ? 1 : g.p, cost: mean(g.cost) };
      });
    }
    // The baseline's plan goes when no card is played on it.
    const kept = plans.filter(p => p.slots.length), index = new Map(kept.map((p, i) => [p, i]));
    for (const list of parts) for (const part of list || []) if (part.plan !== null) part.plan = index.get(plans[part.plan]);
    return { plans: kept, parts };
  }
  // The chance below which a card's own plan is priced, not played.
  const LIGHT_PLAN = 0.1;
  // How many plans a hand plays that its cards reach only with some of
  // their outcomes.
  const SHARED_PLANS = 1;

  // A card's figure in a career simulation `job`, as arms to weigh:
  // { weights (by arm), cost, pair ([arm, its plan's taking nothing] when
  // it is one arm on one plan), plans (the plans it was played on) }, or
  // null when the careers didn't play it. One arrangement (no `parts`):
  // its arm against taking nothing.
  function armsOf(job, slot) {
    if (!job.cardParts) {
      const i = job.arms.indexOf(slot);
      return i > 0 ? { pair: [i, 0], cost: 0, plans: [] } : null;
    }
    const list = job.cardParts[slot];
    if (!list?.length || list.every(part => part.plan === null)) return null;
    const weights = job.arms.map(() => 0);
    let cost = 0;
    for (const part of list) {
      // An outcome group counted at its price: its value less nothing.
      if (part.plan === null) { cost -= part.p * part.price; continue; }
      const arm = job.arms.findIndex((a, i) => a === slot && job.armPlans[i] === part.plan);
      const none = job.arms.findIndex((a, i) => a === null && job.armPlans[i] === part.plan);
      if (arm < 0 || none < 0) return null;
      weights[arm] += part.p; weights[none] -= part.p; cost += part.p * part.cost;
    }
    const one = list.length === 1 && list[0].p === 1;
    const pair = one && [weights.indexOf(1), weights.indexOf(-1)];
    return { weights, cost, pair: one ? pair : null, plans: list.flatMap(part => part.plan === null ? [] : [part.plan]) };
  }
  // Card a's figure less card b's, paired over the same careers.
  function armsCompare(stats, a, b) {
    const api = careerApi();
    if (a.pair && b.pair && a.pair[1] === b.pair[1]) {
      const r = api.careerCompare(stats, a.pair[0], b.pair[0]);
      return { mean: r.mean - a.cost + b.cost, standardError: r.standardError };
    }
    const weights = (a.weights || unit(stats, a.pair)).map((w, i) => w - (b.weights || unit(stats, b.pair))[i]);
    const r = api.careerContrast(stats, weights);
    return { mean: r.mean - a.cost + b.cost, standardError: r.standardError };
  }
  const unit = (stats, [i, j]) => stats.mean.map((m, k) => (k === i) - (k === j));

  /**
   * Each card's figure in a priced hand: the careers' (career PP against
   * taking nothing, `job` the hand's career simulation: { stats, arms (the
   * hand slot each arm plays, null for taking nothing), arrangement (where
   * they played, careerInputs'), and when they played each card on its own
   * plan (careerPlans) armPlans (each arm's plan), cardParts (careerPlans'
   * parts), and by plan planKeys and arrangements }), or its price until
   * they are in, or for a card they don't play. Map of row to { value
   * (PP), ci (half the 95% sampling range, careers only), careers
   * (whether the figure is theirs), arrangement
   * (the careers' only: where they played it, null for the roster as it
   * stands), newPlan (the price planned the team again around the card,
   * which the careers leave out), onPlan (they played it on a plan of its
   * own, or on each its outcomes take, counted in its figure), priceKept
   * (its price stays once the careers are in: Reroll's on plans), unseen
   * (its price stays: the careers saw no card of the hand change anything)
   * }; rows that can't be priced have none.
   */
  function handFigures(rows, job) {
    const s = job?.stats, api = s ? careerApi() : null, out = new Map();
    for (const x of rows) {
      if (x.value === null) continue;
      const arms = s ? armsOf(job, x.slot) : null;
      if (arms) {
        const r = arms.pair ? api.careerCompare(s, arms.pair[0], arms.pair[1]) : api.careerContrast(s, arms.weights);
        const moved = restsOnMove(x, rows.baseline);
        // Played on its own plan: some part away from the baseline's.
        const onPlan = !!job.cardParts && moved && job.cardParts[x.slot].some(part => job.planKeys[part.plan] !== rows.baseline);
        out.set(x, { value: r.mean - arms.cost, ci: r.standardError === null ? null : 1.96 * r.standardError, careers: true, arm: arms,
          arrangement: job.cardParts ? job.arrangements[arms.plans[0]] : job.arrangement ?? null, newPlan: moved && !onPlan, onPlan,
          same: Math.abs(r.mean) < SAME && r.standardError !== null && r.standardError < SAME });
      } else {
        // Careers played on the cards' own plans leave Reroll at its price (careerPlans).
        out.set(x, { value: x.value, ci: null, careers: false, arm: null, newPlan: false, onPlan: false, priceKept: !!(s && job.cardParts) });
      }
    }
    // Careers in which every card plays out exactly as taking nothing, career
    // by career, see nothing any of them does (an employee for whom no later
    // training pays for its energy, say): they can't rank the hand, so the
    // prices stand, marked `unseen`.
    const played = [...out.values()].filter(f => f.careers);
    if (played.length && played.every(f => f.same)) {
      for (const [x, f] of out) if (f.careers) out.set(x, { value: x.value, ci: null, careers: false, arm: null, newPlan: f.newPlan, onPlan: false, unseen: true });
    }
    return out;
  }
  // PP: a careers' difference this small is none.
  const SAME = 1e-9;

  /**
   * The card to take from a priced hand (create's handRows, with the
   * pricer's quotes), as the Train tab picks it, by each card's figure
   * (handFigures). `career()` gives the hand's career simulation, or null;
   * it is asked only once a card is priced.
   *   { pending: true }  the values are still being worked out
   *   { incomplete: true, figures } a card of the hand couldn't be read:
   *                      the others' prices, and no card to take
   *   { none: true }     no card could be priced
   *   otherwise { best, next (the runner-up, or null), closes (every card
   *   the careers played that they can't tell from best, by rank; none when
   *   best's figure is a price), figures (handFigures'), careers
   *   (how many the figures rest on, 0 for prices), gamble ({ worse }: the
   *   share of best's outcomes priced below next's price, or null: prices
   *   even where the figures are the careers', which give an average
   *   alone), unpriced (traits
   *   among best's outcomes counted as zero), leftOut (rows whose pair
   *   counts one trait), unpricedRows (cards left out, Negotiation below
   *   the wage floor apart) }
   * Rows are the hand's own objects; best null with an empty hand.
   */
  function handPick(rows, career) {
    if (!rows.length) return { best: null };
    if (rows.missing) return { best: null, incomplete: true, figures: handFigures(rows, null), careers: 0 };
    if (rows.pricing?.status === 'pending' && !rows.provisional) return { best: null, pending: true };
    if (!rows.some(x => x.value !== null)) return { best: null, none: true };
    const job = career(), figures = handFigures(rows, job);
    const ranked = [...figures.keys()].sort((a, b) => figures.get(b).value - figures.get(a).value);
    const best = ranked[0], next = ranked[1] || null;
    const a = figures.get(best);
    // Each card's own paired difference from the pick: a card ranked lower
    // can still vary more against it than the runner-up does.
    const closes = a.careers ? ranked.slice(1).filter(x => figures.get(x).careers
      && !decisive(armsCompare(job.stats, a.arm, figures.get(x).arm))) : [];
    const outcomes = best.outcomes.length > 1 ? best.outcomes : best.spread || [];
    let gamble = null, unpriced = [];
    if (next && outcomes.length > 1) {
      const worse = outcomes.reduce((sum, o) => sum + (o.value < next.value ? o.p : 0), 0);
      if (worse >= GAMBLE_SHARE) gamble = { worse };
      unpriced = [...new Set(outcomes.filter(o => o.unpriced).map(o => o.arg))];
    }
    return { best, next, closes, figures, careers: [...figures.values()].some(f => f.careers) ? job.stats.n : 0, gamble, unpriced,
      // The careers ran and saw no card do anything: the figures are prices.
      unseen: [...figures.values()].some(f => f.unseen),
      leftOut: ranked.filter(x => x.leftOut),
      // Negotiation below the wage floor isn't offered, so it isn't left out.
      unpricedRows: rows.filter(x => x.value === null && x.c.card !== 'negotiation') };
  }

  // The rows whose figures assume everyone stays where they are when the
  // pricer fell back to the current companies (a handPick's): its prices,
  // and careers played on the roster as it stands, with no plan to play in.
  const stayingFigures = pick => [...(pick.figures || new Map())].filter(([, f]) => !f.careers || !f.arrangement).map(([x]) => x);

  /*
   *  The market from EmployeeTeam.market()'s answers: every product at the
   *  average of its latest trades (EmployeeCore.tradePrice), as of when
   *  they were read.
   */
  function marketOf({ config, ppValue, gameValues, wageStats, trades, at }) {
    const price = {};
    for (const [code, items] of Object.entries(trades || {})) {
      const value = EC.tradePrice(items, at);
      if (value != null) price[code] = value;
    }
    return snapshots().marketOf({ config, ppValue, price: c => price[c] ?? null, gameValues, wageStats });
  }

  function create(host) {
    // --- The team: products, company names, employees ---
    const productFor = code => host.market?.list.find(p => p.code === code) || null;

    // A company's name, numbered when several share it (new companies are
    // all "My new company"); with its product for lists. The number is ours:
    // the game shows the bare name, so the link and its title tell them apart.
    function companyNumber(company) {
      const name = company.name || 'Company';
      const same = (host.team?.companies || []).map(x => x.company).filter(c => (c.name || 'Company') === name);
      const n = same.findIndex(c => c._id === company._id);
      return same.length > 1 && n >= 0 ? { name, n: n + 1, of: same.length } : null;
    }
    function companyName(company) {
      const k = companyNumber(company);
      return k ? `${k.name} (${k.n})` : company.name || 'Company';
    }

    const actionEmployees = () => (host.team?.companies || []).flatMap(entry => entry.employees.filter(emp => canAct(emp, entry)).map(emp => ({ emp, entry })));
    const allEmployees = () => (host.team?.companies || []).flatMap(x => x.employees);
    function findEmployee(id) {
      for (const entry of host.team?.companies || []) {
        const emp = entry.employees.find(x => x._id === id);
        if (emp) return { emp, entry };
      }
      return null;
    }

    // --- The employee model's view of the team ---
    // Recruiting's session here, beside the pricer's own (EmployeePlanner.keepSession): the
    // feed's hire rows, the Hire tab and hirePrefs. Once per team, prices,
    // day and planner settings (retention reads the tools'); its fresh sets'
    // tables and coworker impacts carry over when the feed or the value of
    // energy lands.
    let keepSessionMemo = { key: null };
    function keepSessionOf(t, m, settings) {
      const key = JSON.stringify([objectId(t), objectId(m), todayUtc(), settings]);
      if (keepSessionMemo.key !== key) {
        const prepared = EA.snapshotOf(t, m, settings);
        keepSessionMemo = { key, errors: prepared.errors, toolboxValue: prepared.snapshot?.toolboxValue || 0,
          session: prepared.snapshot ? EP.keepSession({ ...prepared.snapshot, ppValue: m.ppValue }) : null };
      }
      return keepSessionMemo;
    }
    const plannerSettings = () => host.cardSettings() || EA.sanitize(null).settings;
    // What the values go by besides the plan: the team, prices, day and planner inputs loaded.
    const loadKey = () => JSON.stringify([objectId(host.team), objectId(host.market), todayUtc(), plannerSettings()]);
    // The session for the team and prices loaded now.
    const keepSession = () => host.team && host.market?.ppValue ? keepSessionOf(host.team, host.market, plannerSettings()).session : null;

    // An employee in their company as the rules read them, { employee,
    // context }: the keep session's (EmployeePlanner.keepSession), so the
    // calculator, card jobs, the feed and the keep step read the same
    // contexts. `coworkers` adds each coworker as a model, so cards can price
    // what this one's Production and wage do to their traits; `energy` is
    // what 10 energy earns elsewhere, by day. By the plan it counts as done
    // (countedPlan), where the plan puts them.
    const modelOf = (emp, { coworkers = true, energy = energyCurve() } = {}) =>
      sessionFor(emp._id).model(emp._id, { energyValue: energy, coworkers });

    // --- The card pricer ---
    let cardPricer = null, cardRevision = null, cardErrors = [];
    // When the card pricer's snapshot was taken: the keep step's day 0.
    let cardAt = 0;

    // Handy and Improviser hang on holding a tool. Card values start from the
    // registered tools the assignment plan hands out, and may give the employee
    // another that suits their company (EmployeePlanner cardSession).
    const plannedTool = id => host.plan && !host.plan.running ? (host.plan.tools || []).find(x => x.employee === id)?.tool || null : null;
    const plannedTools = () => Object.fromEntries((host.plan && !host.plan.running ? host.plan.tools || [] : []).map(x => [x.employee, x.tool?.id || null]));
    // The planner's move for an employee, once it has finished searching.
    const plannedMove = id => host.plan && !host.plan.running ? (host.plan.moves || []).find(m => m.employee === id) || null : null;

    // --- The companies the plan enables and disables ---
    // None when it takes the companies as they are. While the planner
    // searches again, a finished plan that turned some on or off stands in
    // for the same team and prices, so nothing goes back to today's
    // companies meanwhile.
    const NO_CHANGE = { enabled: [], disabled: [] };
    const turns = plan => !!(plan?.companies && (plan.companies.enabled.length || plan.companies.disabled.length));
    let lastTurning = null;
    function planNow() {
      const { plan, team, market } = host;
      if (plan?.running) return lastTurning?.team === team && lastTurning.market === market ? lastTurning.plan : null;
      lastTurning = turns(plan) ? { plan, team, market } : null;
      return plan || null;
    }
    const planCompanies = () => planNow()?.companies || NO_CHANGE;
    const opens = companyId => planCompanies().enabled.includes(companyId), closes = companyId => planCompanies().disabled.includes(companyId);
    // Whether nobody works in a company once the plan is carried out.
    const isOff = companyId => { const entry = host.team?.companies.find(x => x.company._id === companyId); return !!entry && !opens(companyId) && (closes(companyId) || companyOff(entry)); };
    // The loaded team with those companies on and off.
    let afterMemo = { team: null, plan: null, after: null };
    function planTeam() {
      const plan = planNow();
      if (afterMemo.team !== host.team || afterMemo.plan !== plan) afterMemo = { team: host.team, plan, after: EA.teamAfter(host.team, planCompanies()) };
      return afterMemo.after;
    }

    // --- The plan counted as done ---
    // One that turns companies on or off: cards, keep verdicts and the value
    // of energy are worked out on the team as it leaves it, all of it done,
    // since people it moves out of a company it disables have no work there.
    // Null for a plan that turns none, whose moves the card pricer finds
    // from where everyone is.
    const countedPlan = () => { const plan = planNow(); return turns(plan) ? plan : null; };
    const planKeys = new WeakMap();
    // A plan's companies and moves as text; null without one.
    function planText(plan) {
      if (!plan) return null;
      if (!planKeys.has(plan)) planKeys.set(plan, JSON.stringify([plan.companies?.enabled || [], plan.companies?.disabled || [], plan.moves || []]));
      return planKeys.get(plan);
    }
    const planKey = () => planText(countedPlan());
    // While the planner searches for an owner whose companies it may turn on
    // or off, nothing new is valued: it would be by the wrong companies.
    const awaitingPlan = () => !!host.plan?.running && !!host.team && !!EA.picksRunning(host.team, plannerSettings());
    // The company (by id) someone's values count them in, when it isn't
    // simply theirs today: where the counted plan has them. Null without one,
    // and for someone it leaves in a disabled company.
    const countedAt = id => !countedPlan() || benched(id) ? null : moveBy(id)?.to ?? findEmployee(id)?.entry.company._id ?? null;
    // The team as the counted plan leaves it, for the model: snapshotOf's.
    let plannedMemo = { key: null };
    function plannedSnapshot() {
      const key = JSON.stringify([loadKey(), planKey()]);
      if (plannedMemo.key !== key) plannedMemo = { key, session: null, prepared: EA.snapshotOf(host.team, host.market, plannerSettings(), Date.now(), countedPlan()) };
      return plannedMemo.prepared;
    }
    // The keep session someone's model comes from.
    const sessionFor = id => countedAt(id) === null ? keepSession() : plannedSession();
    function plannedSession() {
      const { snapshot } = plannedSnapshot();
      return plannedMemo.session ??= snapshot ? EP.keepSession({ ...snapshot, ppValue: host.market.ppValue }) : keepSession();
    }
    // The keep session of the team once every move of the plan is made, for
    // someone idle today whom it puts to work.
    let movedMemo = { key: null };
    function movedSession() {
      if (countedPlan()) return plannedSession();
      const plan = planNow(), key = [loadKey(), plan];
      if (!movedMemo.key?.every((k, i) => k === key[i])) {
        const { snapshot } = EA.snapshotOf(host.team, host.market, plannerSettings(), Date.now(), { ...plan, companies: planCompanies() });
        movedMemo = { key, session: snapshot ? EP.keepSession({ ...snapshot, ppValue: host.market.ppValue }) : keepSession() };
      }
      return movedMemo.session;
    }
    // --- Where a hire goes ---
    // A hire stays for years and the plan's moves are free, so new hands and
    // candidates are valued beside the coworkers any plan leaves in a
    // company, in the slots it leaves free. Where it changes nobody, and for
    // a company nobody works in then, that is the team as it is today.
    const hireSession = entry => !isOff(entry.company._id) && (countedPlan() || changesStaff(entry)) ? movedSession() : keepSession();
    // Who holds a slot of `entry` once the plan is carried out.
    let staffMemo = { team: null, plan: null, by: null };
    function plannedStaff(entry) {
      const { team } = host, plan = planNow();
      if (staffMemo.team !== team || staffMemo.plan !== plan) {
        const to = new Map((plan?.moves || []).map(m => [m.employee, m.to])), by = new Map(team.companies.map(x => [x.company._id, []]));
        for (const x of team.companies) for (const emp of x.employees) by.get(to.get(emp._id) ?? x.company._id)?.push(emp);
        staffMemo = { team, plan, by };
      }
      return staffMemo.by.get(entry.company._id) || entry.employees;
    }
    const changesStaff = entry => {
      const staff = plannedStaff(entry);
      return staff.length !== entry.employees.length || staff.some(emp => !entry.employees.includes(emp));
    };
    const hasRoom = entry => entry.employees.length < headcountCap(entry.company);
    // Whether a hire has a slot to work in there once the plan is carried out.
    const roomPlanned = entry => !entry.rosterMissing && !isOff(entry.company._id) && plannedStaff(entry).length < headcountCap(entry.company);
    // Whom the plan moves into the free slots of `entry`, leaving none.
    const takersOf = entry => isOff(entry.company._id) || !hasRoom(entry) || roomPlanned(entry) ? []
      : plannedStaff(entry).filter(emp => !entry.employees.includes(emp));
    // What has to happen before a hire can work in `entry`: the plan enables
    // it (`opens`), or moves people out of it while it is full (`leaves`,
    // [{ emp, to }]). Null when nothing does.
    function onceOf(entry) {
      const on = opens(entry.company._id), staff = plannedStaff(entry);
      const leaves = hasRoom(entry) ? [] : entry.employees.filter(emp => !staff.includes(emp)).map(emp => ({ emp, to: moveBy(emp._id).to }));
      return on || leaves.length ? { opens: on, leaves } : null;
    }
    // onceOf's in words, to follow "worth most in …"; empty for null.
    function onceText(once) {
      if (!once) return '';
      if (once.opens) return 'once the plan has enabled it';
      const [{ emp, to }] = once.leaves;
      return once.leaves.length > 1 ? "once the plan's moves are made"
        : `once ${emp.name} has moved to ${companyName(host.team.companies.find(x => x.company._id === to)?.company || {})}`;
    }

    // What a toolbox counts as in the values, in money.
    const toolboxValue = () => !host.team || !host.market?.ppValue ? 0
      : countedPlan() ? plannedSnapshot().snapshot?.toolboxValue || 0 : keepSessionOf(host.team, host.market, plannerSettings()).toolboxValue;
    // The counted plan by its companies' names, with where it puts `id` when
    // it moves them: { enabled, disabled, place (or null) }; null without one.
    function countedNames(id) {
      const plan = countedPlan();
      if (!plan) return null;
      const name = companyId => companyName(host.team.companies.find(x => x.company._id === companyId)?.company || {}), to = moveBy(id)?.to;
      return { enabled: plan.companies.enabled.map(name), disabled: plan.companies.disabled.map(name), place: to ? name(to) : null };
    }

    // --- People a plan leaves in a disabled company ---
    // It moves them into one, or disables their own. They would not work, train or age there, so a hand of theirs is worth
    // nothing in that plan. They do work today, and will again once the
    // company is back on, so the hand is valued where they work now, with
    // the tools as they are: as if there were no plan for them.
    // How the assignment plan leaves someone who works now in a disabled
    // company: 'plan', it moves them there; 'closed', it disables the one
    // they stay in; null when it doesn't.
    const moveBy = id => (planNow()?.moves || []).find(m => m.employee === id) || null;
    const benchedWhy = id => {
      const move = moveBy(id), found = findEmployee(id);
      return !found || !canAct(found.emp, found.entry) || !isOff(move ? move.to : found.entry.company._id) ? null : move ? 'plan' : 'closed';
    };
    const benched = id => benchedWhy(id) !== null;
    // Whether a plan of the card pricer moves them into one.
    const benchedBy = (plan, id) => (plan?.changes || []).some(([who, to]) => who === id && isOff(to));

    function prepareCardPricing() {
      if (!cardPricer) cardPricer = EA.createCardPricer({
        workerFactory: host.workerFactory,
        ...(host.workers ? { workers: host.workers, keepWorkers: host.workers } : {}),
        onUpdate: () => {
          if (keepJob && keepJob.batch.status !== 'pending') finishKeep();
          host.onPriced();
        },
      });
      const settings = host.cardSettings();
      // team and market are replaced, never changed in place, so their
      // identity stands for their contents. The snapshot is taken now, so a
      // new UTC day takes another (the keep step's tenures and events). So
      // does another plan counted as done: its snapshot is the team as it
      // leaves it, with today's beside it for those it benches.
      const revision = JSON.stringify([objectId(host.team), objectId(host.market), todayUtc(), settings, planKey()]);
      if (revision !== cardRevision) {
        cardRevision = revision;
        cardAt = Date.now();
        const prepared = settings && !host.taken.size ? EA.snapshotOf(host.team, host.market, settings, cardAt) : { errors: ['No workforce loaded.'] };
        cardErrors = prepared.errors;
        const priced = x => x.errors.length ? null : { ...x.snapshot, ppValue: host.market.ppValue }, today = priced(prepared);
        if (today && countedPlan()) cardPricer.reset(revision, priced(plannedSnapshot()), today);
        else cardPricer.reset(revision, today);
      }
      return cardPricer;
    }
    function pricingJob(emp, cards, feed = false) {
      const today = !!countedPlan() && benched(emp._id);
      const m = modelOf(emp), here = today || !feed && benched(emp._id), tool = here ? null : plannedTool(emp._id);
      return { subjectId: emp._id, cards, ...(today ? { today } : {}), options: { employee: { ...m.employee, potentialMax: emp.potentialMax },
        context: tool ? withTool(m.context, tool) : m.context, feed, assigned: here ? {} : plannedTools() } };
    }

    // --- A dealt hand, priced ---
    // Positive habits a card's new traits would rule out of every future hand
    // (traits that conflict can't both be held), worth something to this
    // employee as a habit now, best first. None once no training is left.
    // `subject` is the employee in their context (EC.subject).
    function blockedHabits(c, subject, held) {
      const codes = held.traits.map(t => t.code);
      const after = c.card === 'habit' ? [...codes, c.code] : c.card === 'habitPair' ? [...codes, ...(c.codes || [])]
        : c.card === 'mentoring' && c.to ? [...codes.filter(code => code !== c.code), c.to] : null;
      if (!after || after.includes(undefined) || !(held.potentialLeft > 0)) return [];
      const open = new Set(EC.eligibleTraits(after, held.gender, ['positive']).map(t => t.code));
      return EC.eligibleTraits(codes, held.gender, ['positive']).filter(t => !after.includes(t.code) && !open.has(t.code))
        .map(t => ({ code: t.code, value: EC.traitValue(t.code, subject).value })).filter(b => b.value > 0)
        .sort((a, b) => b.value - a.value);
    }

    /**
     * A dealt hand's cards (pendingHand) valued where everyone is now, or
     * where the counted plan has them, the
     * Train tab's figures before the pricer's: a row per card that could be
     * read, { slot, c (the card), value (PP over the career, null when it
     * can't be priced), leftOut (the trait of a pair left out of its value),
     * idle (it gives Recruiter where that adds nothing), outcomes (a rolled
     * trait's), spread (a Wild card's), note, when, blocks (blockedHabits) }.
     * The rows carry `days`, the employee's working days left,
     * `missing`, the hand's cards that couldn't be read, `subject`, the
     * employee's id, and `kept`: 'plan' or 'closed' when the assignment plan
     * leaves them in a disabled company (benchedWhy), so the hand is valued
     * where they work now whatever the plan (withQuotes, handCareer), and
     * `counted`: countedNames, when the hand is valued with that plan done. `model`:
     * their { employee, context } (modelOf); `held`: heldOf.
     */
    function handRows(emp, hand, { model = modelOf(emp), held = heldOf(emp) } = {}) {
      const kept = benchedWhy(emp._id), tool = kept ? null : plannedTool(emp._id);
      const ctx = tool ? withTool(model.context, tool) : model.context;
      // Decoded once for the hand's cards (EC.subject), with the record's
      // potential maximum, which the model of the employee leaves out (as pricingJob).
      const subject = EC.subject({ ...model.employee, potentialMax: model.employee.potentialMax ?? emp.potentialMax }, ctx);
      let rows;
      try {
        rows = (hand?.slots || []).map((h, slot) => {
          const c = slotCard(h, hand.rarity, held);
          if (!c) return null;
          const value = EC.cardValue(subject, c);
          const tv = c.card === 'habit' && c.code ? EC.traitValue(c.code, subject) : null;
          const t = EC.TRAIT[c.card === 'mentoring' ? c.to : c.code] || null;
          // A Wild Card's spread, for the verdict (rearranged quotes carry their own outcomes).
          const spread = c.card === 'wildCard' ? EC.wildCardOutcomes(subject) : null;
          const leftOut = c.card === 'habitPair' && value !== null ? c.codes.find(code => EC.traitValue(code, subject).value === null) ?? null : null;
          // Recruiter is worth 0 where no seat it would scout opens while the employee works.
          const idle = (c.code === 'recruiter' || (c.codes || []).includes('recruiter')) && EC.traitValue('recruiter', subject).value === 0;
          return { slot, c, value, leftOut, idle, outcomes: tv?.outcomes || [], spread, note: t?.unpriced, when: t?.when, blocks: blockedHabits(c, subject, held) };
        }).filter(Boolean);
      } finally { subject.free(); }
      // Per-day values average over the employee's remaining working days.
      rows.days = EC.workingDays(model.employee);
      rows.missing = hand?.missing || 0;
      rows.subject = emp._id;
      rows.kept = kept;
      rows.counted = kept ? null : countedNames(emp._id);
      return rows;
    }

    /**
     * The pricer's values put on handRows' rows: `shown` is the batch whose
     * values are shown (the last finished one while `batch`, the one asked
     * for, is still pending). Each row takes its quote (value, stay, plan,
     * outcomes, ...); the rows carry `pricing` (batch), `baseline` (the
     * plan's key without the card) and `provisional` (an older batch shown).
     * A quote counts the best plan around the employee, which can be to swap
     * them into a disabled company: there every card is worth nothing. For
     * a hand `kept` where they work, and one whose plan without a card does
     * that (`kept` is then 'price'), the rows take what each card is worth
     * with everyone where they are, on that plan.
     */
    function withQuotes(rows, batch, shown = batch) {
      const group = shown.result?.groups[0], done = shown.status === 'done';
      if (done && benchedBy(group.baseline, rows.subject)) rows.kept ||= 'price';
      if (done) rows.forEach((row, i) => {
        const q = rows.kept ? stayingQuote(group.quotes[i]) : group.quotes[i];
        Object.assign(row, q, { leftOut: q.leftOut ?? null, note: q.note || row.note });
      });
      const baseline = !done ? null : rows.kept ? STAY : group.baseline ?? null;
      rows.pricing = batch;
      rows.baseline = baseline?.key ?? null;
      rows.baselinePlan = baseline;
      rows.provisional = shown !== batch;
      return rows;
    }

    // The plan that moves nobody and hands out no tool, and a quote on it.
    const STAY = { key: 'stay', kind: 'stay', changes: [], equipment: {}, description: 'stay in current arrangement' };
    const stayingQuote = q => ({ ...q, value: q.stay ?? q.value, cost: 0, plan: STAY, outcomes: q.outcomes.map(o => ({ ...o, value: o.stay ?? o.value, cost: 0, plan: STAY })) });

    // Where careers are played out: the assignment plan's companies and tools
    // once it has finished (what card values count too), the roster as it
    // stands until then. Worked out once per plan.
    const arrangements = new WeakMap();
    function careerArrangement() {
      const plan = host.plan;
      if (!plan || plan.running || !plan.tools) return null;
      if (!arrangements.has(plan)) {
        const to = new Map((plan.moves || []).map(m => [m.employee, m.to]));
        arrangements.set(plan, plan.tools.map(x => ({ employee: x.employee, company: to.get(x.employee) ?? findEmployee(x.employee)?.entry.company._id, tool: x.tool?.id || null })));
      }
      return arrangements.get(plan);
    }
    // What every career simulation of a dealt hand shares: { snapshot,
    // planned (the snapshot as the counted plan leaves the team, for a hand
    // valued so), energyValue, arrangement }. Throws when the team can't
    // be planned.
    function careerInputs() {
      const ready = prepared => {
        if (prepared.errors.length) throw Error(prepared.errors[0]);
        return { ...prepared.snapshot, ppValue: host.market.ppValue };
      };
      const snapshot = ready(EA.snapshotOf(host.team, host.market, host.cardSettings()));
      return { snapshot, planned: countedPlan() ? ready(plannedSnapshot()) : snapshot, energyValue: energyCurve(), arrangement: careerArrangement() };
    }
    // A priced hand's career simulation (`rows` withQuotes'): careerInputs'
    // with, once the hand is priced on plans, each card on its own plan
    // (careerPlans): `plans` for careerOptions, and `cardParts` (its
    // parts), `planKeys` and `arrangements` for handFigures. `key` tells two apart. `inputs`:
    // careerInputs' when already at hand. A hand `kept` where the employee
    // works (withQuotes) is played there, not where the plan puts them.
    function handCareer(rows, subjectId, { planned, ...inputs } = careerInputs()) {
      const here = rows.kept && rows.kept !== 'price';
      if (!here) inputs = { ...inputs, snapshot: planned };
      const spec = careerPlans(rows, inputs.snapshot, subjectId, here ? {} : plannedTools());
      if (!spec) return { ...inputs, ...(rows.kept ? { arrangement: null } : {}), key: JSON.stringify(null) };
      return { ...inputs, plans: spec.plans.map(p => ({ arrangement: p.arrangement, slots: p.slots })), cardParts: spec.parts,
        planKeys: spec.plans.map(p => p.key), arrangements: spec.plans.map(p => p.arrangement),
        key: JSON.stringify([spec.plans.map(p => [p.key, p.slots]), spec.parts]) };
    }

    // --- Where to spend energy ---
    // A training costs 10 energy, a Recruit and its rerolls about 10 a hand. The feed lists every such
    // action open to the player, each priced as the PP it adds over the
    // working life: the next training of each employee with potential left
    // (the average best card of a hand, EmployeeCore.trainingOutlook), and a
    // hire in each company with a free Break Room slot (Recruit, then Reroll
    // all until a hand clears the bar: handRun). Employees that already trained today come
    // after the rest, ready again at 00:00 UTC. Firing costs no energy, so it
    // isn't here: a full company has no hire until Keep or replace says who
    // to let go.

    // The outlook depends on the employee, their coworkers, prices,
    // management and what energy earns elsewhere by day, which every other
    // company's learners set; a card taken elsewhere leaves it as it was.
    let outlookMemo = { market: null, management: null, energy: null, rows: new Map() };
    function trainRow(emp, entry) {
      const energy = energyCurve(), energyKey = energy.join(',') + (planKey() ?? '');
      if (outlookMemo.market !== host.market || outlookMemo.management !== host.team?.management || outlookMemo.energy !== energyKey) {
        outlookMemo = { market: host.market, management: host.team?.management, energy: energyKey, rows: new Map() };
      }
      const key = objectId(emp) + '|' + entry.company._id + '|' + entry.employees.map(objectId).join(',');
      let o = outlookMemo.rows.get(key);
      if (!o) {
        const m = modelOf(emp, { energy });
        o = EC.trainingOutlook({ ...m.employee, potentialMax: emp.potentialMax }, m.context);
        if (outlookMemo.rows.size >= 500) outlookMemo.rows.delete(outlookMemo.rows.keys().next().value);
        outlookMemo.rows.set(key, o);
      }
      const perDay = emp.trainingsPerDay || 1;
      return {
        kind: 'train', value: o.value, emp, entry, outlook: o, perDay,
        ready: trainedToday(emp) < perDay,
        left: (emp.potentialMax || 0) - (emp.potential || 0),
      };
    }

    // Today's scouts: each Recruiter at work scouts one Recruit a day for any
    // company, refilled at 00:00 UTC; the employee record counts those used
    // (recruiterScoutsUsed, on recruiterScoutsUsedAt's day). { left, perDay }.
    function scoutsLeft() {
      let left = 0, perDay = 0;
      for (const x of host.team?.companies || []) {
        if (x.company.disabledAt || x.rosterMissing) continue;
        for (const emp of x.employees) {
          const scouts = canAct(emp, x) ? (emp.traits || []).filter(t => t.code === 'recruiter' && t.revealed !== false).length : 0;
          if (!scouts) continue;
          const used = emp.recruiterScoutsUsedAt && String(emp.recruiterScoutsUsedAt).slice(0, 10) === todayUtc() ? Number(emp.recruiterScoutsUsed) || 0 : 0;
          perDay += scouts;
          left += Math.max(0, scouts - used);
        }
      }
      return { left, perDay };
    }

    // Rerolls done today, as the host counts them (0 when it can't).
    const rerollsDone = () => Math.max(0, Number(host.rerolls?.()) || 0);

    // A paid hand in `company` (by id) at the rate a slot earns rerolling to
    // the bar, and `run`, filling the slot from scratch at the reroll prices
    // (rerollPrices): Recruit, then Reroll all until a hand clears the bar,
    // over as many days as that takes. With
    // `scouted`, a Recruiter scouts the Recruit: the run's hire gains
    // `run.scout`, and the energy is the same. In the team as the plan leaves
    // it (hireSession), with everyone there but `without` (an employee).
    function handRun(company, alt = energyValue().value, scouted = false, without = null) {
      const session = hireSession(host.team.companies.find(x => x.company._id === company));
      const fresh = session.freshSet(company, { alt, rate: 'reroll', without: without?._id });
      const prices = rerollPrices(rerollsDone()), run = fresh.run(prices);
      if (!scouted || !Number.isFinite(run.hands)) return { fresh, run };
      const scout = session.scout(company, { alt, costs: prices, without: without?._id });
      return { fresh, run: { ...run, value: run.value + scout, gross: run.gross + scout, scout } };
    }

    // Filling an empty slot is worth the hire a run ends with over their whole
    // working life (`total`), and takes about 10 energy a hand, today's hands
    // counted against today's energy (`energy`); it ranks by what each 10 of
    // the run's energy earns. `net` is the hire less what the energy would
    // earn otherwise. `staff`: how many of its slots are taken once the plan
    // is carried out; `once`: what it has to do first (onceOf).
    function hireRow(entry, alt, scouted = false) {
      const { fresh, run } = handRun(entry.company._id, alt, scouted);
      return { kind: 'hire', value: run.gross / run.hands, total: run.gross, net: run.gross - run.energy, energy: 10 * run.today,
        entry, fresh, run, cap: headcountCap(entry.company), staff: plannedStaff(entry).length, once: onceOf(entry), ready: true };
    }
    // The feed's hire rows, one for each company with a slot free once the
    // plan is carried out, at today's reroll prices, the best first taking
    // today's scouts (one Recruit each), with the rows re-sorted.
    function withHireRows(rows, alt) {
      const hires = host.team.companies.filter(roomPlanned).map(entry => hireRow(entry, alt)).sort((a, b) => b.value - a.value);
      const scouts = scoutsLeft().left;
      const scouted = hires.map((r, i) => i < scouts ? hireRow(r.entry, alt, true) : r);
      return [...rows.filter(r => r.kind !== 'hire'), ...scouted].sort((a, b) => (b.ready - a.ready) || b.value - a.value);
    }

    // The trainings; hire rows join them once the plan has landed and the
    // trainings are priced (feedRows).
    function energyFeed() {
      if (!host.team || !host.market?.ppValue || host.taken.size) return [];
      const rows = host.team.companies.filter(entry => !entry.rosterMissing).flatMap(entry => entry.employees
        .filter(emp => canAct(emp, entry) && (emp.potentialMax || 0) - (emp.potential || 0) > 0).map(emp => trainRow(emp, entry)));
      return rows.sort((a, b) => (b.ready - a.ready) || (b.value - a.value));
    }

    // The team's feed, worked out once per loaded team and price set.
    let feedMemo = { revision: null, batch: null, rows: [] };
    // What the feed's hire rows are priced with (withHireRows).
    const hirePrices = () => JSON.stringify([rerollPrices(rerollsDone()), scoutsLeft().left, planText(planNow())]);
    function feedRows() {
      if (!host.team || !host.market?.ppValue || host.taken.size) return [];
      const waits = awaitingPlan(), pricer = waits ? cardPricer : prepareCardPricing(), load = loadKey();
      // While the plan searches, the tools it hands out are unknown, so a feed
      // priced then would be thrown away when it lands, and would hold the
      // valuation workers when the real one is asked for.
      const planning = !!host.plan?.running;
      const revision = JSON.stringify([waits ? load : cardRevision, planning ? 'planning' : host.plan ? host.plan.tools : null]);
      if (feedMemo.revision !== revision) {
        // The last feed priced with moves, for the same team, prices and day,
        // stands in while this one is worked out (the planner ran again and
        // moved tools), so Next actions doesn't fall back to current-company
        // values and re-sort twice.
        const carried = feedMemo.base !== load ? null : feedMemo.published ? feedMemo.rows : feedMemo.carried;
        const rows = waits ? [] : energyFeed();
        const trains = planning ? [] : rows.filter(r => r.kind === 'train');
        // Those the counted plan puts to work have no row yet, nothing to act
        // on; their verdict reads what their next training is worth then.
        const waking = planning || !countedPlan() ? [] : host.team.companies.filter(x => !x.rosterMissing).flatMap(entry => entry.employees
          .filter(emp => !canAct(emp, entry) && worksPlanned(emp, entry) && (emp.potentialMax || 0) - (emp.potential || 0) > 0));
        const jobs = [...trains.map(r => r.emp), ...waking].map(emp => {
          const job = pricingJob(emp, [], true);
          job.cards = Object.values(EC.cardPool(job.options.employee, job.options.context, { price: c =>
            c.card === 'negotiation' ? EC.cardValue(job.options.employee, c, job.options.context) : 0 })).flat()
            .map(({ value, ...c }) => c);
          return job;
        });
        // A feed for an older plan would only delay this one.
        if (feedMemo.key) pricer?.cancel(feedMemo.key);
        const key = jobs.length ? JSON.stringify(['feed', jobs]) : null;
        const batch = planning ? { status: 'pending' } : key ? pricer.request(key, jobs, host.rank('feed')) : { status: 'fallback', reason: 'No trainings available.' };
        feedMemo = { revision, base: load, batch, rows, jobs, key, published: false, carried, prices: null };
      }
      const { batch, jobs } = feedMemo;
      if (batch.status === 'done' && !feedMemo.published) {
        const results = feedMemo.outlooks = new Map(jobs.flatMap((job, i) => {
          const group = batch.result.groups[i];
          if (group.valid === false) return [];
          const quotes = new Map(job.cards.map((c, j) => [cardKey(c), group.quotes[j]]));
          const outlook = EC.trainingOutlook(job.options.employee, job.options.context, { price: c => quotes.get(cardKey(c))?.value ?? null });
          return [[job.subjectId, outlook]];
        }));
        feedMemo.rows = feedMemo.rows.map(r => {
          const result = r.kind === 'train' && results.get(r.emp._id);
          if (result) return { ...r, value: result.value, outlook: result,
            basis: 'avg next hand, incl. moves; restricted pairs; unpriced effects count zero' };
          const failed = r.kind === 'train' && batch.result.groups[jobs.findIndex(j => j.subjectId === r.emp._id)];
          return { ...r, basis: failed ? `Values assume nobody moves. ${failed.reason}` : 'current-company hire estimate' };
        });
        feedMemo.published = true;
      }
      // Hire rows follow today's reroll prices, which rerolls done today
      // raise, today's scouts and the plan's moves, with or without trainings
      // to price. Valuing them takes about a second, so they wait for the
      // plan and the trainings rather than being worked out twice.
      const prices = batch.status === 'pending' ? null : hirePrices();
      if (prices !== null && feedMemo.prices !== prices) {
        // A hire's trainings count above what the energy earns otherwise.
        feedMemo.rows = withHireRows(feedMemo.rows, energyValue().value);
        feedMemo.prices = prices;
      }
      if (batch.status === 'pending' && feedMemo.carried) return feedMemo.carried;
      if (batch.status !== 'done') return feedMemo.rows.map(r => ({ ...r,
        pricing: batch.status, basis: batch.status === 'pending' ? 'recalculating; current-company estimate' : `Values assume nobody moves. ${batch.reason}` }));
      return feedMemo.rows;
    }

    // What 10 energy earns elsewhere today, in PP, and where it goes: today's
    // point of energyCurve. Energy is kept for the trainings when they come up
    // and the rest goes to your own work, so it's the last training a day's
    // energy funds when trainings outnumber it, otherwise self-work.
    // { value, from }, value 0 with no team loaded.
    const energyValue = () => energyCurve().length ? energyMemo.today : { value: 0, from: 'self-work' };

    // Energy actions a day, the same daily energy the Assignments planner
    // shares among its learners.
    const dailyActions = () => EA.dailyTrainings(host.team);

    // What 10 energy earns elsewhere on each day from today, for the
    // trainings Second Wind adds (EmployeeCore context energyValue). Each day
    // a day's energy (dailyActions) funds the best trainings left: every
    // employee trains up to trainingsPerDay times until their potential runs
    // out, each training worth their next one today, less the working life
    // gone by then. That value leaves Second Wind out (depth 0), which would
    // price itself. With more trainings than energy, the price is the last one
    // funded; otherwise energy is spare and goes to your own work. Your own
    // work is the floor throughout (0 when unknown). Who trains is who works
    // once the plan is carried out: not those it leaves in a disabled
    // company, and those it puts to work too, each where it has them. Once
    // per team, prices, day and plan.
    let energyMemo = null;
    function energyCurve() {
      if (!host.team || !host.market?.ppValue) return [];
      const key = [host.team, host.market, todayUtc(), planNow()];
      if (energyMemo?.key.every((k, i) => k === key[i])) return energyMemo.curve;
      // The contexts here leave energy out: it is what they would read.
      const learners = host.team.companies.filter(entry => !entry.rosterMissing).flatMap(entry => entry.employees
        .filter(emp => worksPlanned(emp, entry) && (emp.potentialMax || 0) - (emp.potential || 0) > 0).map(emp => {
          const session = canAct(emp, entry) ? sessionFor(emp._id) : movedSession();
          const { employee: e, context: ctx } = session.model(emp._id, { energyValue: [], coworkers: false });
          const subject = EC.subject({ ...e, potentialMax: emp.potentialMax }, ctx), rate = emp.trainingsPerDay || 1, left = emp.potentialMax - (emp.potential || 0);
          try {
            const next = EC.trainingOutlook(subject, {}, { depth: 0 });
            return { on: Array.from({ length: Math.ceil(left / rate) }, (_, d) => EC.outlookOn(subject, next, d)), rate, left, name: emp.name };
          } finally { subject.free(); }
        }));
      const budget = dailyActions() ?? Infinity;
      const self = selfWorkValue();
      const floor = Math.max(0, self?.value ?? 0);
      const curve = [];
      let today = null, spend = null;
      for (let d = 0; ; d++) {
        const units = learners.flatMap(l => Array(Math.max(0, Math.min(l.rate, l.left - l.rate * d)))
          .fill({ value: l.on[d], name: l.name }));
        const { last, marginal } = Economy.spendEnergy({ actions: budget, trainings: units, selfWork: floor });
        if (d === 0) {
          today = last && last.value > floor
            ? { value: last.value, from: `training ${last.name}, the last training a day's energy pays for` }
            : { value: floor, from: self?.from || 'self-work' };
          spend = { values: units.map(u => u.value), budget, floor };
        }
        curve.push(marginal);
        if (!units.length) break;
      }
      energyMemo = { key, curve, today, spend };
      return curve;
    }
    // What each reroll's 10 energy would earn otherwise, as the model's run
    // costs: a day's energy goes to the best trainings and the rest to your
    // own work, so rerolls take the spare own work first, then the trainings
    // it pays for, least valuable first. `day` is a whole day's, and `today`
    // what is left of it after the `done` rerolls today; a run can go on
    // tomorrow, from the day's first again, the slot empty meanwhile. Without
    // a day's energy, today's value for every reroll.
    function rerollPrices(done = 0) {
      const today = energyValue().value;
      if (!energyCurve().length) return [today];
      const { values, budget, floor } = energyMemo.spend;
      if (!Number.isFinite(budget)) return [today];
      const actions = Math.max(0, Math.floor(budget));
      const paid = [...values].sort((a, b) => b - a).slice(0, actions).filter(v => v > floor).reverse();
      const prices = [...Array(actions - paid.length).fill(floor), ...paid];
      return prices.length ? { today: prices.slice(done), day: prices } : [today];
    }

    // Whether someone works once the plan is carried out.
    const worksPlanned = (emp, entry) => !emp.leftAt && !isOff(moveBy(emp._id)?.to ?? entry.company._id);
    // What 10 energy of your own work earns at your best-margin company, in
    // PP at today's prices (the team's totalProfit.projectedSelfWork, as
    // EconomyCore.fullBarSelfWork gives it), of those the plan runs.
    function selfWorkValue() {
      const s = countedPlan() ? EA.selfWorkIn(planTeam(), host.market || { list: [] }) : host.team?.totalProfit?.projectedSelfWork;
      if (!(s?.actions > 0) || !(s.cost > 0) || !(host.market?.ppValue > 0)) return null;
      return { value: s.profit / s.actions * 10 / s.cost / host.market.ppValue, from: `self-work in ${companyName(host.team.companies.find(x => x.company._id === s.company._id)?.company || s.company)}` };
    }

    // Where to self-work (every company making the best-margin product), and
    // how many times (times, 0 when the bar won't overflow) to keep it from
    // filling before training renews at 00:00 UTC (fills: it would, even if
    // there's too little energy to work now): the energy left after the ready
    // actions (10 a training, about 10 a hand for a Recruit), plus what regenerates until the reset, less a full
    // bar. A full bar at the reset funds the next day's trainings; anything
    // over it is lost.
    function overflowWork(energy, ready) {
      const s = host.team?.totalProfit?.projectedSelfWork, bar = host.team?.energyBar;
      if (energy == null || !(bar?.max > 0) || !(s?.cost > 0)) return null;
      const left = Math.max(0, energy - ready.reduce((a, r) => a + (r.energy ?? 10), 0));
      const regen = bar.regen > 0 ? bar.regen * untilReset() / 36e5 : 0;
      const over = left + regen - bar.max;
      const times = Math.max(0, Math.min(Math.floor(left / s.cost), Math.ceil(over / s.cost)));
      const own = c => host.team.companies.find(x => x.company._id === c._id)?.company || c;
      return { times, energy: times * s.cost, after: left < energy, fills: over > 0, companies: (s.companies?.length ? s.companies : [s.company]).map(own) };
    }

    // --- Who is worth keeping ---
    // stay: what keeping them is worth, coworkers' traits included. The slot
    // outlives them, so keeping them is charged the slot's rate (what it
    // earns a day rerolling to the bar) for each working day they hold it:
    // surplus. A new hire is charged the same way, so a young hire doesn't win
    // on working life alone. bar: what keeping them is worth against a new
    // hire; chance: how often a new hand's best beats it. run: replacing them,
    // Recruit and rerolls until a hand clears the bar for a new hire (which
    // `cleared` of new hands do); gain: what that is worth over the bar;
    // reroll: the next 10 energy's price.
    // Worked out by a keep session on the valuation workers
    // (EmployeePlanner.keepSession's row); `projection` is its retention.
    // leave: firing them later (`at`, from the snapshot's time `at`); harm:
    // the coworkers' traits they hold back, by name.
    // `place`: the company (by id) the verdict counts them in, `entry` being
    // theirs today: with a counted plan, where it has them (countedAt). `once`:
    // they don't work today and will there, { company, opens (whether the
    // plan enables it or moves them into one that is on) }; else null.
    function keepRow(r, emp, entry, alt, projection, at, place, once) {
      const keep = { value: r.keep, output: r.own, traits: 0, potential: r.potential, unpriced: projection.unpriced, warnings: projection.warnings || [], coverage: projection.coverage || [] };
      const leaving = { value: r.leaving, notes: ['changes to the remaining roster'] };
      const { fresh, run, slots, stay, days, held, surplus, bar, left, gain, chance, cleared, reroll, harm } = r;
      const leave = r.leave ? { ...r.leave, at: new Date(at + r.leave.day * 864e5) } : null;
      return { emp, entry, keep, leaving, fresh, run, slots, stay, days, held, surplus, bar, left, alt, gain, chance, cleared, reroll, leave, harm, from: fireFrom(emp), place, once };
    }

    // Whether a keep row's verdict is about someone where they work now, to
    // act on there: not one who works only once the plan is carried out, or
    // whom it moves or leaves in a disabled company.
    const actsHere = r => !r.once && r.place === r.entry.company._id && !benched(r.emp._id);

    // Every employee, most worth replacing first, once per team and price set.
    let keepMemo = { key: null, rows: [], reasons: new Map() };
    // Verdicts are worked out on the valuation workers (the card pricer), a
    // company per job, so a change (prices or card values landing) never
    // freezes the page. Each worker keeps its companies' tables, which take
    // longest, for their later passes. Until they're ready the last verdicts
    // stand, matched to the current records; `pending` marks them as such.
    let keepJob = null;
    function keepRows() {
      if (!host.team || !host.market?.ppValue || host.taken.size) return [];
      if (awaitingPlan()) return lastKept();
      const feed = feedRows();
      const alt = energyValue().value, costs = rerollPrices(rerollsDone());
      const pricer = prepareCardPricing();
      const key = JSON.stringify(['keep', objectId(host.team), objectId(host.market), feedMemo.revision, feedMemo.published, alt, costs, todayUtc(), plannerSettings(), pricer.generation]);
      if (keepMemo.key === key) return keepMemo.rows;
      if (keepJob?.key !== key) startKeep(pricer, key, feed, alt, costs);
      if (keepJob.batch.status !== 'pending') finishKeep();
      return keepMemo.key === key ? keepMemo.rows : lastKept();
    }
    function lastKept() {
      const rows = keepMemo.rows.flatMap(r => { const now = findEmployee(r.emp._id); return now ? [{ ...r, ...now }] : []; });
      rows.pending = true;
      return rows;
    }
    // A keep pass: a job per company with someone to value, in roster order,
    // people where the counted plan has them. Those it leaves in a disabled
    // company have the verdict they have today, in jobs of their own.
    // A pass the feed overtakes is dropped; companies already running finish
    // unseen, and their tables stay with their worker.
    function startKeep(pricer, key, feed, alt, costs) {
      if (keepJob) pricer.cancel(keepJob.key);
      const energyValue = energyCurve();
      const training = id => {
        const outlook = feed.find(r => r.kind === 'train' && r.emp._id === id)?.outlook ?? feedMemo.outlooks?.get(id);
        return outlook && { trainingValue: outlook.value, trainingApart: { team: outlook.team, whole: outlook.whole } };
      };
      const planned = !!countedPlan(), groups = new Map();
      for (const { company } of host.team.companies) for (const today of [false, true]) groups.set(`${company._id}|${today}`, { place: company._id, today, people: [] });
      for (const entry of host.team.companies) for (const emp of entry.rosterMissing ? [] : entry.employees) {
        const acts = canAct(emp, entry), today = planned && benched(emp._id);
        if (emp.pendingTraining || !(planned && !today ? worksPlanned(emp, entry) : acts)) continue;
        const place = countedAt(emp._id) ?? entry.company._id;
        groups.get(`${place}|${today}`).people.push({ emp, entry, once: acts ? null : { company: place, opens: opens(place) } });
      }
      const companies = [...groups.values()].filter(g => g.people.length);
      const jobs = companies.map(({ place, today, people }) => ({ kind: 'keep', subjectId: `keep:${place}${today ? ':today' : ''}`, company: place, ...(today ? { today } : {}), alt, energyValue, ...feedCosts(costs),
        employees: people.map(({ emp }) => ({ id: emp._id, ...training(emp._id) })) }));
      const batch = jobs.length ? pricer.request(key, jobs, host.rank('keep')) : { status: 'done', result: { groups: [] } };
      keepJob = { key, team: host.team, market: host.market, alt, companies, batch, at: cardAt };
    }
    // The pass's rows once its batch has settled; a company whose job failed
    // gives each employee its reason, as an employee retention can't value.
    function finishKeep() {
      const { key, alt, companies, batch, at, ...job } = keepJob;
      keepJob = null;
      if (job.team !== host.team || job.market !== host.market || host.taken.size) return;
      const failed = { valid: false, reason: cardErrors.length ? cardErrors.join(' ') : batch.reason };
      const rows = [], reasons = new Map();
      companies.forEach(({ place, people }, i) => {
        const group = batch.status === 'done' ? batch.result.groups[i] : failed;
        people.forEach(({ emp, entry, once }, n) => {
          const got = group.valid === false ? { retention: group } : group.employees[n];
          if (!got.retention.valid) reasons.set(emp._id, got.retention.reason);
          else rows.push(keepRow(got.row, emp, entry, alt, got.retention, at, place, once));
        });
      });
      keepMemo = { key, reasons, rows: rows.sort((a, b) => (keepVerdict(b) === 'fire') - (keepVerdict(a) === 'fire') || b.gain - a.gain) };
      host.onKept();
    }

    // --- A paid hand: who to hire, or reroll ---
    // What a newcomer does to the traits the company's employees hold (all
    // but `without`, if given): a matching hire helps a Nationalist; a foreign
    // hire costs a Xenophobe and helps a Cosmopolitan; gender moves Girl Power
    // and the like; Production moves Rival and Mentor; a higher wage makes an
    // Envious coworker unhappier. { value, notes, parts }: the notes as text,
    // parts each trait moved, { key, text, value }.
    // `session`: the team it is about, today's unless given.
    function newcomerImpact(entry, newcomer, without = null, session = keepSession()) {
      const { value, notes } = session.impact(entry.company._id, newcomer, without?._id);
      const parts = notes.map(n => ({ key: `${n.id}|${n.trait}`, text: `${n.name}'s ${traitName(n.trait)}`, value: n.value }));
      return { value, notes: parts.map(x => x.text), parts };
    }
    // The same for a hire into a slot of `entry`, beside the coworkers the plan leaves there.
    const hireImpact = (entry, newcomer) => newcomerImpact(entry, newcomer, takersOf(entry).at(-1), hireSession(entry));

    // Candidate `c` hired into `entry`, with all the employees the plan
    // leaves there but `without` (a swap's), if given: candidateValue's, with what they do to their
    // coworkers (`coworkers`) and `total`, the two together. Null while they
    // can't be priced.
    function priceCandidate(c, entry, alt, without = null) {
      if (entry.rosterMissing || host.taken.size || !host.market?.ppValue || candMissing(c).length) return null;
      const age = +c.age, wage = hourlyWage(c), pct = numOrNull(c.expect);
      const [production, responsibility, luck] = [+c.production, candResponsibility(+c.happiness), +c.luck];
      // The card's % and the wage each set what they're paid; either stands
      // in for the other.
      const expectation = pct == null ? undefined : 1 + pct / 100;
      const newcomer = { nationality: c.nat, gender: c.gender, production, luck,
        wage: wage ?? expectation * production / EC.CFG.outputDivisor * host.market.ppValue };
      // candidateValue in the company as they'd see it (with `place`).
      // Potential and trait left out count as the rarity's average; Specialist
      // without its good takes the company's, Diamond without its stat each one.
      const session = hireSession(entry);
      const v = session.candidate(entry.company._id, newcomer, { age, gender: c.gender, wagePP: wage == null ? undefined : wage / host.market.ppValue, expectation,
        production, responsibility, luck, potential: numOrNull(c.potential) ?? undefined, trait: c.trait || undefined,
        traitArg: c.trait && c.traitArg ? c.traitArg : undefined, rarity: c.rarity }, alt, without?._id);
      const cw = newcomerImpact(entry, newcomer, without, session);
      return { ...v, coworkers: cw, total: v.value + cw.value };
    }

    // Every company with a free Break Room slot, now or once the plan is
    // carried out: { entry, value, rate, fresh, run, room (whether one is
    // free then) }, value what filling it is worth, Recruit and rerolls until a hand
    // clears the bar, after their energy (null where nobody works once the
    // plan is carried out, and where it fills the slot itself), rate what a slot there earns a day rerolling to the bar
    // (handRun's). `takers`: whom the plan moves into its last free slots;
    // the figures are then those of a hire instead of the last of them
    // (`without`), worked out only when no other slot is left. `once`: what the plan does first (onceOf). While a scout is left today, the next Recruit is scouted
    // wherever it is made: value counts it, and `scout` is what it adds.
    // Best first; once per team, prices, day, plan, value of energy, reroll prices
    // and scouts left.
    let placesMemo = { key: null, list: [] };
    // Whether the plan takes away the free slot a place (hirePlaces') has now.
    const noRoomLater = p => !!p.takers?.length || closes(p.entry.company._id);
    function hirePlaces() {
      if (!host.team || !keepSession()) return [];
      const alt = energyValue().value, scouted = scoutsLeft().left > 0;
      const key = JSON.stringify([keepSessionMemo.key, alt, rerollPrices(rerollsDone()), scouted, planText(planNow())]);
      if (placesMemo.key === key) return placesMemo.list;
      const list = host.team.companies.filter(x => !x.rosterMissing && (hasRoom(x) || roomPlanned(x))).map(entry => {
        const room = roomPlanned(entry), takers = takersOf(entry);
        return { entry, fresh: null, run: null, scout: null, rate: 0, value: null, takers, without: takers.at(-1) ?? null, once: room ? onceOf(entry) : null, room };
      });
      const work = p => {
        try { Object.assign(p, handRun(p.entry.company._id, alt, scouted && p.room, p.without)); } catch { return; /* left unvalued */ }
        Object.assign(p, { scout: p.run.scout ?? null, rate: p.fresh.rate, value: p.room ? p.run.gross - p.run.energy : null });
      };
      for (const p of list) if (!p.takers.length) work(p);
      // A slot the plan fills is only judged when it leaves no other.
      if (list.every(p => p.value == null)) for (const p of list) if (p.takers.length) work(p);
      list.sort((a, b) => (b.value ?? -Infinity) - (a.value ?? -Infinity));
      placesMemo = { key, list };
      return list;
    }

    // Where candidate `c` of a hand in `entry` is worth most against new
    // hands: hired there, hired and moved to another company's free slot
    // (`places`, hirePlaces'), or hired and swapped for someone in a full
    // company, who moves into `entry` (`sides`, the page's swap values, by
    // employee id: { here, there }). Each place's slot is charged at what
    // it earns a day rerolling to the bar, for the candidate's working days;
    // a swap counts only what the one swapped out loses by moving (each
    // slot's rate taken off), since a move that pays on its own pays
    // whoever is hired, so it isn't the candidate's. [{ kind ('here',
    // 'move' or 'swap'), entry, emp (a swap's), v (priceCandidate's), swap
    // (a swap's loss, PP, 0 or less), s }], best first.
    // `keep`: the keep rows, whose fresh sets give a full company's slot
    // rate; read only when there are swaps. Someone the plan moves, or whose
    // row counts them in another company, is not swapped, nor anyone into a
    // slot the plan leaves nobody to fill.
    // `once`: what the plan does first at that place (onceOf), and
    // `trade`: whom it moves from there into `entry`, so that the hire and
    // they swap places.
    function placements(c, entry, alt, places, sides = NO_SIDES, keep = null) {
      const days = EC.workingDays({ age: numOrNull(c.age) });
      const home = places.find(p => p.entry === entry);
      const out = [];
      for (const p of places) {
        if (p.value == null && (p.entry !== entry || noRoomLater(p) && places.some(q => q.value != null))) continue;
        const v = priceCandidate(c, p.entry, alt, p.without);
        if (v) out.push({ kind: p.entry === entry ? 'here' : 'move', entry: p.entry, v, swap: 0, s: v.total - p.rate * days,
          once: p.once ?? null, trade: p.once?.leaves.find(x => x.to === entry.company._id)?.emp ?? null });
      }
      if (home && !noRoomLater(home) && sides.map.size) {
        for (const r of keep ?? keepRows()) {
          const side = sides.map.get(r.emp._id);
          if (!side || r.place !== r.entry.company._id || r.once || moveBy(r.emp._id)) continue;
          const v = priceCandidate(c, r.entry, alt, r.emp);
          if (!v) continue;
          const rate = r.fresh.rate;
          const swap = Math.min(0, (side.there.stay - home.rate * side.there.days) - (side.here.stay - rate * side.here.days));
          out.push({ kind: 'swap', entry: r.entry, emp: r.emp, v, swap, s: v.total - rate * days + swap });
        }
      }
      return out.sort((a, b) => b.s - a.s);
    }

    // A paid hand `cands` in `entry`, judged: each candidate who can be
    // priced at their best place (`options[i]`, placements', worked out here
    // when not given), compared by surplus against new hands in the company
    // where a new hire is worth most (`ref`). Hiring from a paid hand is
    // free; Reroll all deals a new hand of 3 for 10 energy, each reroll
    // priced at what its energy earns otherwise (rerollPrices), so the bar
    // falls as rerolls use up today's energy, until going on tomorrow with
    // the slot empty a day is cheaper. With `management`, rerolls roll at
    // that many more Management levels (a scout the rerolls keep).
    //   ready   [{ i, p (the best place), here (in `entry`), s }]
    //   best    the best of them; fresh, run, prices: the new hands, the bar
    //           (fresh.bar's) and the reroll prices; reachable: a bar exists
    //   rank(s) where a surplus sits among new hands' best candidates, 0 to 1
    //   take    'reroll' (n rerolls to the bar, about), 'empty' (nobody
    //           earns their keep), 'hire' (best) or 'noslot' (the plan
    //           leaves no slot to hire into: `ready` are judged as if hired
    //           in `entry` all the same)
    // `fresh` is null while nothing can be judged.
    function handVerdict(cands, entry, { alt = energyValue().value, places = hirePlaces(), sides = NO_SIDES, options = null, management = 0 } = {}) {
      if (!entry.rosterMissing && isOff(entry.company._id)) return benchVerdict(cands, entry, { management });
      const opts = options || cands.map(c => candMissing(c).length ? [] : placements(c, entry, alt, places, sides));
      const ready = opts.map((list, i) => list.length && { p: list[0], here: list.find(x => x.kind === 'here'), i, s: list[0].s }).filter(Boolean);
      const ref = places.find(p => p.value != null) || places.find(p => p.entry === entry);
      if (!ready.length || !ref) return { ready, best: null, fresh: null, run: null, prices: null, reachable: false, take: null };
      const company = ref.entry.company._id;
      const without = ref.without?._id;
      const fresh = management > 0 ? hireSession(ref.entry).freshSet(company, { alt, rate: 'reroll', management, without })
        : ref.fresh || hireSession(ref.entry).freshSet(company, { alt, rate: 'reroll', without });
      const prices = rerollPrices(rerollsDone()), run = fresh.bar(prices);
      const reachable = Number.isFinite(run.rerolls);
      const best = ready.reduce((a, x) => x.s > a.s ? x : a);
      const take = ref.value == null && noRoomLater(ref) ? 'noslot' : best.s < run.bar && reachable ? 'reroll' : best.p.v.total < 0 ? 'empty' : 'hire';
      return { ready, best, fresh, run, prices, reachable, take, n: Math.max(1, Math.round(run.rerolls)), rank: s => 1 - fresh.beat(s) };
    }

    // --- A hand dealt on the bench ---
    // New hands of one company at a time (benchPlan, dealtNewcomers), once
    // per team, prices, day and planner inputs: a candidate at a time, each
    // in its own task, so the page or worker goes on meanwhile, and shared
    // with others where the host can (host.shareJudging). They don't
    // depend on the hand dealt, so every hand there is judged against them.
    // host.onHands() hears when they are in.
    let benchMemo = { key: null };
    function benchJob(entry) {
      const key = JSON.stringify([loadKey(), entry.company._id]);
      if (benchMemo.key === key) return benchMemo;
      benchMemo.stop?.();
      const { team, market } = host, settings = plannerSettings();
      const job = { key, bench: benchPlan(team, market, settings), cands: new Map(), values: [], judged: 0, of: 0, done: false, waiters: [], stop: null };
      benchMemo = job;
      const finish = () => { job.done = true; for (const w of job.waiters.splice(0)) w(); host.onHands?.(); };
      if (!job.bench) { job.done = true; return job; }
      const dealt = dealtNewcomers(team, entry, market.ppValue, { now: job.bench.now });
      job.of = dealt.length;
      // Kept from an earlier load today: done at once, before anyone waits.
      const shelf = host.benchKept || null, sign = shelf && benchSign(team, entry, settings, job.bench.now);
      const saved = sign && shelf.get(sign, dealt.length);
      if (saved) { job.values = saved; job.done = true; return job; }
      // Each index is judged once, here or by whom the host shares them
      // with. Once all are handed out, those not in yet are judged here too,
      // the last handed out first, so one that never answers holds nothing up.
      const queue = dealt.map((_, i) => i), out = [];
      let timer = null, leave = null;
      const take = () => { const i = queue.shift(); if (i != null) out.push(i); return i ?? null; };
      const landed = (i, value) => {
        if (benchMemo !== job || job.done || job.values[i] !== undefined) return;
        job.values[i] = value;
        out.splice(out.indexOf(i), 1);
        job.judged++;
        host.onJudged?.(job.judged, dealt.length);
        if (job.judged < dealt.length) return;
        job.stop();
        // Some that could not be judged are not kept: the next load tries again.
        if (shelf && job.values.every(Boolean)) shelf.set(sign, job.values);
        finish();
      };
      const about = { bench: job.bench, team, market, settings, company: entry.company._id, recs: dealt.map(d => d.rec) };
      const step = () => {
        const i = take() ?? out.at(-1);
        landed(i, judgeDealt(about, i));
        if (!job.done) timer = setTimeout(step, 0);
      };
      job.stop = () => { clearTimeout(timer); leave?.(); };
      leave = host.shareJudging?.(about, take, landed);
      timer = setTimeout(step, 0);
      return job;
    }
    // Resolves once the new hands of a hand on the bench in `entry` are judged.
    const benchReady = entry => { const job = benchJob(entry); return job.done ? Promise.resolve() : new Promise(resolve => job.waiters.push(resolve)); };
    // handVerdict's for a hand in a company nobody works in once the plan
    // is carried out: each candidate by what the plan makes of them
    // (judgeNewcomer), against new hands judged the same way (benchHands,
    // at `management` levels more). Each ready candidate's place `p` is
    // { kind: 'bench', entry (the company the plan puts them in), emp
    // (whom it moves onto the bench for them, or null), full (that company has
    // no slot today: others must move first), v: { total } }.
    // `pending` while the new hands are still being judged: the candidates
    // are in, the bar and the take aren't, and `judged` ({ done, of }) says
    // how far that is. `days`: the plan's horizon.
    function benchVerdict(cands, entry, { management = 0 } = {}) {
      const job = benchJob(entry);
      const none = { ready: [], best: null, fresh: null, run: null, prices: null, reachable: false, take: null, bench: true, pending: false };
      if (!job.bench) return none;
      const { team, market } = host;
      const ready = cands.flatMap((c, i) => {
        if (candMissing(c).length) return [];
        const k = cardKey(c);
        if (!job.cands.has(k)) job.cands.set(k, judgeNewcomer(job.bench, team, market, plannerSettings(), entry, newcomerRecord(c, entry, `hand:${i}`, market.ppValue, job.bench.now)));
        const v = job.cands.get(k);
        if (!v) return [];
        const to = team.companies.find(x => x.company._id === v.to) || entry;
        const p = { kind: 'bench', entry: to, emp: v.swap ? findEmployee(v.swap)?.emp ?? null : null, v: { total: v.value }, swap: 0, s: v.value, once: null, trade: null,
          full: to !== entry && !v.swap && to.employees.filter(e => !e.leftAt).length >= headcountCap(to.company) };
        return [{ i, s: v.value, here: null, p }];
      });
      const judged = { done: job.judged, of: job.of };
      if (!ready.length) return { ...none, pending: !job.done, judged };
      const best = ready.reduce((a, x) => x.s > a.s ? x : a);
      if (!job.done) return { ...none, ready, best, pending: true, judged, days: job.bench.days };
      const fresh = benchHands(job.values, { management: (team.management || 0) + management });
      const prices = rerollPrices(rerollsDone()), run = fresh.bar(prices), reachable = Number.isFinite(run.rerolls);
      const short = reachable && best.s < run.bar;
      const take = short ? 'reroll' : best.s > 0 ? 'hire' : 'empty';
      return { ready, best, fresh, run, prices, reachable, take, n: Math.max(1, Math.round(run.rerolls)), rank: x => benchRank(fresh, x), bench: true, pending: false, days: job.bench.days };
    }

    // --- What Next actions lists ---
    // The hands waiting for a pick, [{ emp, entry }]: those of people the
    // plan leaves in a disabled company after the rest, which earn from today on.
    const waitingHands = () => actionEmployees().filter(x => handRarity(x.emp)).sort((a, b) => benched(a.emp._id) - benched(b.emp._id));

    // A Craftsman or Laborer working against their trait. Happiness and
    // specialization can still favour staying, so this only invites a comparison.
    function mismatchOf(emp, company) {
      const type = host.market?.types?.[company.itemCode];
      if (!type || emp.leftAt) return null;
      const has = code => (emp.traits || []).some(t => t.code === code && t.revealed !== false);
      if (has('craftsman') && type === 'raw') return 'Craftsman on raw resources';
      if (has('laborer') && type !== 'raw') return `Laborer on ${type === 'weapon' ? 'weapons' : 'manufactured goods'}`;
      return null;
    }

    // Where a mismatched employee would fit: the planner's move if it has
    // one, else the best-priced company of the right type ({ company, planned }).
    function fitFor(emp, entry) {
      const move = (host.plan?.moves || []).find(x => x.employee === emp._id);
      const moved = move && host.team.companies.find(x => x.company._id === move.to);
      if (moved) return { company: moved.company, planned: true };
      const raw = (emp.traits || []).some(t => t.code === 'laborer');
      const fits = host.team.companies.filter(x => !isOff(x.company._id) && !x.rosterMissing && x !== entry && (host.market?.types?.[x.company.itemCode] === 'raw') === raw)
        .sort((a, b) => (productFor(b.company.itemCode)?.ratio ?? 0) - (productFor(a.company.itemCode)?.ratio ?? 0));
      return { company: fits[0]?.company || null, planned: false };
    }

    // Energy now: the bar read at load time, plus what regenerated since.
    function energyNow() {
      const bar = host.team?.energyBar;
      if (!bar || bar.value == null) return null;
      const regen = bar.regen > 0 ? bar.regen * (Date.now() - bar.at) / 36e5 : 0;
      return Math.floor(Math.min(bar.max ?? Infinity, bar.value + regen));
    }

    // When the bar is full: { state: 'unknown' | 'full' | 'still' (it isn't
    // regenerating) | 'filling', ms: how long until then }.
    function energyFull() {
      const bar = host.team?.energyBar;
      if (bar?.value == null || bar.max == null) return { state: 'unknown' };
      if (bar.value >= bar.max) return { state: 'full' };
      if (!(bar.regen > 0)) return { state: 'still' };
      const remaining = (bar.max - bar.value) / bar.regen * 36e5 - (Date.now() - bar.at);
      return remaining <= 0 ? { state: 'full' } : { state: 'filling', ms: remaining };
    }

    const minutesTo10 = now => host.team?.energyBar?.regen > 0 ? Math.ceil((10 - now) / host.team.energyBar.regen * 60) : null;

    // What to spend energy on, best first: trainings, hires and replacements.
    // Replacing someone spends a Recruit's and its rerolls' energy, so it
    // ranks with the trainings by what each 10 of it earns: the hire the run
    // ends with less keeping them, both after the slot's rate. Training and
    // replacing the same employee rule each other out, so only the
    // better-ranked of the two stays.
    // When the planner would move someone marked Replace, the move comes
    // first (moved): it's free, and their verdict changes with the company.
    // A hire that loses money (losing) isn't an action: a coworker's trait
    // can cost more than the newcomer earns (Talks to Machines, Loner).
    // Nor is replacing someone marked Fire when their replacement would lose
    // money too: firing them (fire) costs no energy, and the slot stays empty.
    // Nor is training someone the plan leaves in a disabled company, or
    // hiring in one it disables or into a slot it fills, or firing or replacing anyone it leaves in
    // one: the energy goes to people who will work. Someone who works only
    // once the plan is carried out can't be acted on before.
    function energyActions() {
      const flagged = keepRows().filter(r => ['fire', 'replace'].includes(keepVerdict(r)) && !r.once && !benched(r.emp._id));
      const moved = new Set(flagged.filter(r => plannedMove(r.emp._id)).map(r => r.emp._id));
      const acting = flagged.filter(r => !moved.has(r.emp._id) && !handRarity(r.emp));
      const fire = acting.filter(fireOnly);
      const replace = acting.filter(r => !fireOnly(r))
        .map(r => ({ kind: 'replace', value: (r.gain + r.run.energy) / r.run.hands, total: r.gain + r.run.energy, energy: 10 * r.run.today,
          emp: r.emp, entry: r.entry, keep: r, ready: true }));
      const seen = new Set();
      const feed = feedRows().filter(r => r.kind !== 'hire' || roomPlanned(r.entry));
      const losing = feed.filter(r => r.kind === 'hire' && !(r.net > 0));
      const ready = [...feed.filter(r => r.ready && !(r.kind === 'train' && (handRarity(r.emp) || benched(r.emp._id))) && !losing.includes(r)), ...replace]
        .sort((a, b) => b.value - a.value)
        .filter(r => r.kind === 'hire' || (!seen.has(r.emp._id) && seen.add(r.emp._id)));
      return { moved, ready, losing, fire };
    }
    // Who gets the Train tag, by id: the trainings among the actions the
    // energy on hand pays for, as energyActions ranks them. Without an energy
    // reading, a day's worth of actions.
    function trainTagged() {
      const energy = energyNow() ?? 10 * (dailyActions() ?? 5);
      const { ready } = energyActions();
      return new Set(ready.slice(0, affordable(ready, energy))
        .filter(r => r.kind === 'train').map(r => r.emp._id));
    }

    // The companies whose employees don't work there (disabled), each with
    // those employees: [{ entry, idle }].
    const idleCompanies = () => host.team.companies.map(entry => ({ entry, idle: entry.employees.filter(emp => !emp.leftAt && !canAct(emp, entry)) })).filter(x => x.idle.length);

    // Whether the values behind Next actions are still being worked out, and
    // which: the planner's search ('plan'), the trainings valued with its
    // moves ('values') or who is worth keeping ('keep'); null when up to date.
    function refining() {
      if (host.plan?.running) return 'plan';
      if (feedMemo.batch?.status === 'pending' && feedMemo.jobs?.length !== 0) return 'values';
      return keepRows().pending ? 'keep' : null;
    }

    // The employees' totals an hour, from each company's current estimate:
    // production, wages, manager pay, toolboxes, and profit at today's prices
    // after wages and manager pay (priced: false with a product unpriced).
    function teamTotals() {
      let prod = 0, wage = 0, mgr = 0, boxes = 0, profit = 0, priced = true;
      for (const { company, estimate } of host.team.companies) {
        if (!estimate) continue;
        prod += estimate.production || 0; wage += estimate.wageCost || 0; mgr += estimate.managerCost || 0; boxes += estimate.toolboxes || 0;
        const p = productFor(company.itemCode);
        if (p) profit += (estimate.production || 0) * p.perPP - (estimate.wageCost || 0) - (estimate.managerCost || 0);
        else if (estimate.production) priced = false;
      }
      return { prod, wage, mgr, boxes, profit, priced };
    }

    // What a Spend energy action (energyActions' ready) is worth a day,
    // averaged over the working days it lasts; null without prices or days.
    function actionPerDay(r) {
      const pp = host.market?.ppValue;
      if (!(pp > 0) || !Number.isFinite(r.value)) return null;
      const days = r.kind === 'train' ? EC.workingDays(r.emp) : r.kind === 'replace' ? r.keep.run.days : r.run?.days;
      return days > 0 ? (r.total ?? r.value) * pp / days : null;
    }
    const actionDetail = r => r.kind === 'train' ? `${plural(r.left, 'training')} left`
      : r.kind === 'replace' ? keepWhy(r.keep)
      : `${r.staff} of ${r.cap} slots used${r.once ? ` ${onceText(r.once)}` : ''} · ${runText(r.run)}`;

    // --- The summary ---
    // The loaded account in brief, for the Dashboard's card and the in-game
    // view, from the same rows as Next actions:
    //   employees, energy (with energyMax, energyFull, actions, tenIn),
    //   trainable, trained, hands, untilReset    the meters' figures
    //   gain    extra profit a day on offer, averaged over careers, by source
    //           (assignments: the plan; training, hiring: the Spend energy
    //           actions today's energy pays for),
    //           beside what the employees earn now (profit); null without prices
    //   now     Do now: hands to pick (last, those of people the plan leaves in
    //           a disabled company), moves before firing or replacing, fires
    //   spend   the top three Spend energy actions with their profit a day
    //           (PP when a hire has no working life to average over)
    //   selfWork  how often to work yourself so the bar isn't full when
    //           training renews, and where; null when it won't overflow
    //   plan    the planner's steps in brief, { running: true } while it searches,
    //           with the companies it runs when it picks them (`companies`,
    //           planBrief's). A plan that has to run fewer costs money: its
    //           gain is below 0, and no part of `gain`;
    //           a part with someone away in it has `people`, who it is about
    //           one by one ({ emp, name, away })
    //   check   disabled companies (`enabling`: how many of them the plan turns on), companies not to hire into, mismatches
    //   scouts  today's Recruiter scouts, { left, perDay } (scoutsLeft)
    //   away    on a row of now, spend or check about someone away: EC.awayOf's
    //   pending what is still being valued (refining), reload: a card was taken
    //   profit  what the employees earn now, a day; null with a product unpriced
    function summary() {
      const all = actionEmployees();
      const hand = waitingHands();
      const trainable = all.filter(x => handRarity(x.emp) || doneToday(x.emp) || (x.emp.potentialMax || 0) - (x.emp.potential || 0) > 0);
      const energy = energyNow(), bar = host.team.energyBar;
      const { moved, ready, losing, fire } = energyActions();
      const pp = host.market?.ppValue > 0 ? host.market.ppValue : null;
      const perDay = actionPerDay, detail = actionDetail;
      const at = entry => ({ companyId: entry.company._id, company: companyName(entry.company), itemCode: entry.company.itemCode });
      const who = emp => {
        const away = EC.awayOf(emp);
        return { emp: emp._id, name: emp.name, ...(away ? { away } : {}) };
      };
      const partOf = ({ employees = [], ...part }) => {
        const people = employees.map(id => findEmployee(id)).filter(Boolean).map(x => who(x.emp));
        return people.some(x => x.away) ? { ...part, people } : part;
      };

      // The actions today's energy pays for: the bar now and what regenerates
      // before training renews.
      const budget = energy == null ? (dailyActions() == null ? ready.length : affordable(ready, 10 * dailyActions()))
        : affordable(ready, energy + (bar.regen > 0 ? bar.regen * untilReset() / 36e5 : 0));
      const worth = ready.slice(0, budget);
      const sum = rows => rows.reduce((v, r) => v + (perDay(r) ?? 0), 0);
      const planned = host.plan && !host.plan.running && host.plan.days > 0 && (host.plan.gain > 1e-7 || host.plan.companies?.fewer) ? host.plan : null;
      const totals = teamTotals();
      const work = selfWorkValue() && overflowWork(energy, ready);

      const stopped = idleCompanies(), idle = stopped.flatMap(x => x.idle);
      const check = [
        ...(stopped.length ? [{ kind: 'disabled', companies: stopped.length, ...at(stopped[0].entry), idle: idle.length,
          ...(stopped.some(x => opens(x.entry.company._id)) ? { enabling: stopped.filter(x => opens(x.entry.company._id)).length } : {}),
          moving: host.plan && !host.plan.running ? idle.filter(emp => plannedMove(emp._id)).length : null }] : []),
        ...losing.map(r => ({ kind: 'nohire', ...at(r.entry) })),
        ...all.filter(x => mismatchOf(x.emp, x.entry.company) && !moved.has(x.emp._id) && benchedWhy(x.emp._id) !== 'closed').map(x => {
          const to = fitFor(x.emp, x.entry);
          return { kind: 'mismatch', ...who(x.emp), ...at(x.entry), why: mismatchOf(x.emp, x.entry.company), to: to.planned ? companyName(to.company) : null };
        }),
      ];
      return {
        username: host.team.username,
        employees: allEmployees().length,
        energy,
        energyMax: bar?.max ?? null,
        energyFull: energyFull(),
        actions: energy == null ? null : affordable(ready, energy),
        tenIn: energy != null && energy < 10 && minutesTo10(energy) != null ? minutesTo10(energy) * 6e4 : null,
        trainable: trainable.length,
        trained: trainable.filter(x => doneToday(x.emp) && !handRarity(x.emp)).length,
        hands: hand.length,
        untilReset: untilReset(),
        pending: refining(),
        reload: host.taken.size > 0,
        profit: totals.priced ? totals.profit * 24 : null,
        gain: pp ? {
          assignments: planned ? Math.max(0, planned.gain / planned.days) : 0,
          training: sum(worth.filter(r => r.kind === 'train')),
          hiring: sum(worth.filter(r => r.kind !== 'train')),
        } : null,
        now: [
          ...hand.map(({ emp, entry }) => ({ kind: 'hand', ...who(emp), ...at(entry), detail: `${RARITY_NAME[handRarity(emp)] || 'Training'} hand${{ plan: ', but the plan moves them into a disabled company', closed: ': pick before you disable their company' }[benchedWhy(emp._id)] || ''}` })),
          ...keepRows().filter(r => moved.has(r.emp._id)).map(r => ({ kind: 'move', ...who(r.emp), ...at(r.entry),
            to: companyName(host.team.companies.find(x => x.company._id === plannedMove(r.emp._id).to)?.company || {}), detail: fireOnly(r) ? 'firing' : 'replacing' })),
          ...fire.map(r => ({ kind: 'fire', ...who(r.emp), ...at(r.entry), detail: fireWhy(r) })),
        ],
        ready: ready.length,
        spend: ready.slice(0, 3).map(r => ({
          kind: r.kind, emp: r.emp?._id || null, name: r.emp?.name || null, ...at(r.entry),
          detail: detail(r), perDay: perDay(r), pp: r.value,
        })),
        selfWork: work?.times > 0 ? { times: work.times, energy: work.energy, company: companyName(work.companies[0]), itemCode: work.companies[0].itemCode } : null,
        plan: host.plan?.running ? { running: true } : planned ? {
          gain: planned.gain, days: planned.days, horizon: planned.horizon, cancelled: planned.cancelled, ...(planned.companies ? { companies: planned.companies } : {}),
          steps: (planned.steps || []).map(x => ({ parts: x.parts.map(partOf), perDay: x.value / planned.days })),
        } : null,
        check,
        scouts: scoutsLeft(),
      };
    }

    return {
      productFor, companyNumber, companyName, actionEmployees, allEmployees, findEmployee,
      keepSessionOf, plannerSettings, keepSession, modelOf, prepareCardPricing, pricingJob, plannedTool, plannedTools, plannedMove, benched, benchedWhy, isOff, opens, closes, planTeam, countedAt, countedNames, awaitingPlan, sessionFor, toolboxValue, loadKey, actsHere, waitingHands,
      handRows, withQuotes, careerArrangement, careerInputs, handCareer, feedRows, energyValue, dailyActions, energyCurve, selfWorkValue, overflowWork, keepRows,
      scoutsLeft, handRun, rerollPrices, rerollsDone, newcomerImpact, hireImpact, plannedStaff, roomPlanned, onceOf, onceText, priceCandidate, hirePlaces, placements, handVerdict, benchVerdict, benchReady,
      mismatchOf, fitFor, energyNow, energyFull, minutesTo10, energyActions, actionPerDay, actionDetail, trainTagged, idleCompanies, refining, teamTotals, summary,
      // The card pricer and the revision it prices, once something has asked for values.
      get pricer() { return cardPricer; },
      get revision() { return cardRevision; },
      // The feed as last asked for: { batch, carried, ... }.
      get feed() { return feedMemo; },
      // What the keep session and the keep verdicts were last worked out for,
      // for memos that read them.
      get keepSessionKey() { return keepSessionMemo.key; },
      // The plan the values count as done, as text; null when none.
      get planKey() { return planKey(); },
      // Any finished plan's companies and moves, as text, which a hire's values go by; null without one.
      get hireKey() { return planText(planNow()); },
      get keepKey() { return keepMemo.key; },
      get placesKey() { return placesMemo.key; },
      // Why an employee has no keep verdict, by id.
      get keepReasons() { return keepMemo.reasons; },
      /** Puts the feed's and the keep step's jobs where host.rank() now has them. */
      rankValues() {
        if (feedMemo.key) cardPricer?.reprioritize(feedMemo.key, host.rank('feed'));
        if (keepJob) cardPricer?.reprioritize(keepJob.key, host.rank('keep'));
      },
      /** Ends the pricer and the keep pass under way: the next values start afresh. */
      dropPricing() {
        cardPricer?.dispose();
        cardPricer = null;
        cardRevision = null;
        keepJob = null;
      },
      /** Gives up judging new hands (benchReady never settles): for a team that is no longer the one asked about. */
      stopJudging() {
        benchMemo.stop?.();
        benchMemo = { key: null };
      },
      /** A new UTC day: the feed and the keep verdicts are worked out again. */
      newDay() {
        feedMemo.revision = null;
        keepMemo.key = null;
      },
    };
  }

  return { create, companyOff, marketOf, handRarity, handKinds, heldOf, slotCard, pendingHand, liveHand, cardTitle, handPick, handFigures, careerPlans, careerArms: armsOf, stayingFigures, contractMove, decisive, CAREER_SEED, CAREER_AUTO, RARITY_NAME, words, traitName, todayUtc, objectId, companyIdle, employeeProfit, canAct, trainedToday, headcountCap, doneToday,
    untilReset, plural, fmtPP, signedPP, gainLabel, NEW_HIRE_HAPPINESS, respHappiness, candResponsibility, numOrNull, hourlyWage, RARITIES, tierOf, maxStat, candMissing, candFormOf, newcomerRecord, benchPlan, judgeNewcomer, judgeDealt, dealtNewcomers, benchHands, benchRank, benchHand, benchSign, benchShelf, BENCH_DEALT, NO_SIDES, countedText, keepVerdict, harmText, fireWhy, fireOnly, odds, rankText, keepWhy, overDays, runText, affordable, nextPrice, feedCosts, withTool, cardKey };
})();

if (typeof module !== 'undefined') module.exports = EmployeeSummary;
