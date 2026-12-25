/* Complete-roster projections. Money is in game currency; percentage bonuses
 * are percentage points. Training valuations remain in EmployeeCore. */
const EmployeePlanner = (() => {
  const EC = typeof module !== 'undefined' ? require('./employee-core.js') : EmployeeCore;
  const has = (e, code) => e.traits.some(t => t.code === code);
  const byId = (a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  const initial = s => s.employees.map(e => ({ employee: e.id, company: e.company, tool: e.equipped?.id || null }));

  /* --- The employee model (wasm/src) ---
   * Projections, the planner's search, card pricing and the input checks
   * run in the crate. A snapshot goes over once per call or session: the
   * module decodes it into its own records, a `Snapshot` handle that every
   * module call of that call or session takes, freed when it ends. A
   * snapshot changed in place afterwards is read anew by the next call. */
  const MODEL = typeof EmployeeModel !== 'undefined' ? EmployeeModel : require('./employee-model.js');
  const api = () => {
    if (!MODEL?.api) throw Error('The employee model is not ready: wait for EmployeeModel.ready.');
    return MODEL.api;
  };
  // `s` decoded by the module; free() it when done.
  const decode = s => new (api().Snapshot)(s);
  // f(handle) over `s` decoded, freed afterwards.
  const decoded = (s, f) => {
    const h = decode(s);
    try { return f(h); } finally { h.free(); }
  };

  // --- Input checks (check::validate in the module), as text ---
  // By problem kind; `i` is the place in the snapshot the problem names.
  const VALIDATE_TEXT = {
    companyIds: () => 'Companies must have unique IDs.', employeeIds: () => 'Employees must have unique IDs.', toolIds: () => 'Tools must have unique IDs.',
    days: () => 'Choose a planning period from 1 to 47 whole days.',
    companyData: (s, i) => `Missing company data for ${s.companies[i].name}.`,
    employeeMissing: (s, i) => `Missing employee data for ${s.employees[i].name}.`,
    employeeData: (s, i) => `Missing employee data for ${s.employees[i].name}.`,
    climberRaise: (s, i) => `Missing weekly wage increase for ${s.employees[i].name}.`,
    toolData: (s, i) => `Invalid bonus or working hours for ${s.tools[i].name}.`,
    assignOnce: () => 'Assign each employee exactly once.', unknown: () => 'Unknown employee or company.',
    notPlanned: (s, i) => `${s.companies[i].name} is not being planned, so its roster and tools stay unchanged.`,
    locked: (s, i) => `${s.employees[i].name} is kept in their current company.`,
    tool: () => 'A tool must have one eligible employee.',
    capacity: (s, i) => `${s.companies[i].name} exceeds its Break Room capacity.`,
    disabled: (s, i) => `${s.companies[i].name} is disabled, so nobody is moved into it except in a swap.`,
  };
  // The snapshot's input errors under an arrangement, as text; `h` is `s` decoded.
  const check = (s, h, arrangement = initial(s)) => api().validate(h, arrangement).map(p => VALIDATE_TEXT[p.kind](s, p.place));
  // Effects the planner cannot reproduce (check::uncertainty): employee place → reason.
  const UNCERTAIN_TEXT = {
    hidden: () => 'has a hidden trait',
    unknown: t => `has a trait the planner does not know (${t.code})`,
    missingArgument: t => `has ${EC.TRAIT[t.code].name} without its stat or partner`,
  };
  const uncertainties = (s, h) => new Map(api().uncertainty(h).map(u => [u.employee, UNCERTAIN_TEXT[u.kind](s.employees[u.employee].traits[u.trait])]));

  const excludedList = s => s.companies.filter(c => c.excluded).map(c => ({ company: c.id, name: c.name, reason: c.excluded }));

  // What a plan counts for the people away in it, by name; '' with nobody away.
  function awayNote(names) {
    const who = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0];
    return names.length ? `${who} ${names.length > 1 ? 'are' : 'is'} away, counted as no work and no wage until they are back.` : '';
  }

  // `recruiter`: say how Recruiter is counted (a card that gives it asks).
  function coverage(s, threshold = null, recruiter = s.employees.some(e => has(e, 'recruiter'))) {
    const notes = ['Earnings assume employees stay, and leave out the chance they quit and future price changes.'];
    const planned = new Set(s.companies.filter(c => !c.excluded).map(c => c.id));
    const away = awayNote(s.employees.filter(e => e.awayHours > 0 && planned.has(e.company)).map(e => e.name));
    if (away) notes.push(away);
    if (threshold) notes.push(`Minimum gain: prices come from recent trades, so the planner first takes ${100 * threshold.priceUncertainty}% off the output whose value depends on prices, netted by product. It recommends a change only if what is left still gains ${threshold.floor.toFixed(2)}, which is ${100 * threshold.floorShare}% of the planned companies' profit over the horizon. Moving or swapping someone moved in the last ${threshold.recentHours / 24} days needs ${threshold.recentFactor} times as much.`);
    if (s.tools.length) notes.push("When a tool runs out, its holder gets the best free tool. A retiring employee's tool passes on with its hours left, to whoever it raises output most. Spares replace only tools that ran out.");
    if (s.toolboxValue > 0) notes.push(`Luck finds toolboxes. A toolbox counts as ${Number(s.toolboxValue).toFixed(2)}, which is what its tool scraps earn when they are crafted into tools for your employees, plus the steel its tool saves when your employees use tools of its rarity. Tools move freely between your employees and companies, so this counts your whole workforce. Tool scraps can't be sold, so the more toolboxes your companies find, the less each one counts for. This is the long-run value: it assumes your employees hold the tools your toolboxes can keep them in, not the tools they hold today.`);
    else notes.push('Toolboxes count as nothing, because no planned employee would use a tool, or your companies already find more tool scraps than their tools could use.');
    if (!s.trainingQuota) notes.push('Trainer and coworker Luck add nothing through training, because nobody has potential left to train or you have no energy for training.');
    else notes.push('Trainer and coworker Luck use an estimate of what extra trainings are worth, at today\'s training values, with an equal share of each day\'s energy.');
    if (s.toolboxValue || s.trainingQuota) notes.push("Unchanged rosters keep the game's reported Luck and training allowance. A changed roster gets Lucky Charm, Jinx and Trainer effects at once. A Trainer gained from a card works at once in the game; how soon moves and the Luck traits take effect is not yet known.");
    if (recruiter) notes.push("Each Recruiter at work scouts one hand a day for any of your companies, rolled as if you had 5 more Management levels. It counts on the days a seat opens in one of your planned companies while they work: a seat that is empty now, or an employee's when they retire inside the horizon. One Recruit a day per Recruiter is scouted, in the companies where rarer candidates are worth most; the Recruit still costs its energy. Rerolls are priced at what 10 energy earns on self-work.");
    if (s.companies.some(c => c.scoutValue == null && s.employees.some(e => e.company === c.id && has(e, 'recruiter')))) notes.push('Recruiter adds nothing in a company the planner leaves out.');
    if (s.employees.some(e => has(e, 'anchor'))) notes.push("This counts Anchor's output penalty but not its protection against quitting.");
    return notes;
  }
  // Who may quit (check::may_quit) of rows { id, minHappiness }, as text;
  // `h` is `s` decoded.
  function riskWarnings(s, rows, h) {
    const at = new Map(s.employees.map((e, i) => [e.id, i]));
    return Array.from(api().quitRisks(h, rows), k => {
      const r = rows[k];
      return `${s.employees[at.get(r.id)].name}'s projected happiness reaches ${r.minHappiness.toFixed(1)} and they may quit. Earnings assume they stay.`;
    });
  }

  function evaluate(snapshot, arrangement = initial(snapshot)) {
    return decoded(snapshot, h => {
      const errors = check(snapshot, h, arrangement);
      if (errors.length) return { valid: false, errors };
      const result = api().evaluate(h, arrangement);
      return { valid: true, ...result, warnings: riskWarnings(snapshot, result.employees, h), coverage: coverage(snapshot), arrangement, excluded: excludedList(snapshot) };
    });
  }

  // Companies whose roster cannot be reproduced are frozen: membership and
  // tools stay as they are, and their profit is left out of every total.
  // Who the planner can't reproduce (check::uncertainty) and the stat check
  // (rebuilt hour-0 rows against the game's,
  // planner::Env::observed_mismatches) run in the module; a company keeps
  // the first reason found. `h` is `snapshot` decoded: returns the snapshot
  // with the exclusions (`s`) and its handle (`h`, to free).
  function exclusions(snapshot, h) {
    const reasons = new Map(snapshot.companies.filter(c => c.excluded).map(c => [c.id, [c.excluded]]));
    const note = (id, reason) => reasons.set(id, [...(reasons.get(id) || []), reason]);
    const why = uncertainties(snapshot, h);
    snapshot.employees.forEach((e, i) => {
      if (!reasons.has(e.company) && why.has(i)) note(e.company, `${e.name} ${why.get(i)}.`);
    });
    const skip = Uint32Array.from(snapshot.companies.flatMap((c, i) => reasons.has(c.id) ? [i] : []));
    for (const m of api().observedMismatches(h, skip)) {
      note(snapshot.companies[m.company].id, `${snapshot.employees[m.employee].name}'s stats or bonuses, as the planner rebuilds them, differ from the game's, so an effect the planner doesn't know may be at work.`);
    }
    const s = { ...snapshot, companies: snapshot.companies.map(c => reasons.has(c.id) ? { ...c, excluded: reasons.get(c.id).join(' ') } : c) };
    return { s, h: h.exclude(Uint32Array.from(s.companies.flatMap((c, i) => c.excluded ? [i] : []))) };
  }
  function withExclusions(snapshot) {
    const { s, h } = decoded(snapshot, h => exclusions(snapshot, h));
    h.free();
    return s;
  }

  // What keeping employee `id` earns in their company and what their leaving
  // costs the rest: the same company's complete career with and without
  // them, `price(place)` (the module's projections). This shares retirement,
  // tool expiry, happiness and trait rules with assignments. `h` is `s`
  // decoded with its exclusions; `errors` its input checks.
  function retained(s, h, errors, id, price) {
    const e = s.employees.find(e => e.id === id);
    const company = s.companies.find(c => c.id === e?.company);
    const reason = errors[0] || !e && 'Employee not loaded.' || company?.excluded;
    if (reason) return { valid: false, reason };
    const { value, own, with: kept, without: left } = price(s.employees.indexOf(e));
    const rows = list => list.map(r => ({ id: s.employees[r.employee].id, minHappiness: r.minHappiness }));
    const baseline = rows(kept), without = rows(left);
    const members = s.employees.filter(x => x.company === company.id);
    return { valid: true, value, own, coworkers: value - own, warnings: [...new Set([...riskWarnings(s, baseline, h), ...riskWarnings(s, without, h)])], coverage: coverage(s),
      unpriced: [...new Set(members.flatMap(e => e.traits.filter(t => EC.TRAIT[t.code]?.unpriced && !(t.code === 'trainer' && s.trainingQuota) && !(t.code === 'recruiter' && company.scoutValue != null)).map(t => t.code)))] };
  }
  // Compare the same company's complete career with and without one employee
  // (pricing::Retention).
  function retentionSession(snapshot) {
    const { s, h } = decoded(snapshot, h => exclusions(snapshot, h));
    const errors = check(s, h);
    const session = new (api().RetentionSession)(h);
    return { price: id => retained(s, h, errors, id, i => session.price(i)), free: () => { session.free(); h.free(); } };
  }

  // The keep step (Keep or replace), recruiting and the employees' models
  // over a snapshot with its ppValue, in the module (wasm/src/keep.rs):
  //   model(id, { energyValue, coworkers })  the employee in their company
  //                   as the rules read them: { employee, context }, each
  //                   coworker a model in their own context unless
  //                   `coworkers` is false
  //   retention(id)   retentionSession's price
  //   prepare(id)     a generator: builds what row(id) reads, a step at a time
  //   row(id, feed)   keeping them against a fresh hire in their slot, in PP;
  //                   feed { alt, trainingValue, trainingApart, energyValue, costs, day }
  //                   (costs and day: EmployeeCore.freshSetValue's run
  //                   costs, today's list and a whole day's); its
  //                   coworkers by name: leave.retires (who retires the
  //                   day before firing them later pays) and harm
  //                   [{ name, trait }] (the traits they hold back)
  // and in a company (by id), with all its employees or all but `without`:
  //   freshSet(company, { alt, slots, rate, management, without })  { best,
  //                   gross, days, rate, average, coworkers, beat(bar),
  //                   bar(costs), run(costs) }
  //                   (EmployeeCore.freshSetValue's; rate 'slot' or 'reroll';
  //                   management: levels added to the rarity odds, each pick
  //                   charged the plain set's rate)
  //   scout(company, { alt, costs, without })  what a Recruiter's scouted
  //                   Recruit adds to filling a slot there, rerolling at
  //                   `costs` to the bar, in PP
  //   impact(company, newcomer, without)  what a newcomer { nationality,
  //                   gender, production, luck, wage } does to the coworkers'
  //                   traits: { value, notes: [{ id, name, trait, value }] },
  //                   each note the change in that trait's value, in PP
  //   stayIn(id, company, alt)  what keeping employee `id` is worth in
  //                   `company`, theirs or one they'd move to: { stay, days }
  //                   (a keep row's stay, trainings at the model's value)
  //   candidate(company, newcomer, cand, alt, without)  a typed candidate
  //                   who is the newcomer (candidateValue's, with `place`)
  function keepSession(snapshot) {
    const { s, h } = decoded(snapshot, h => exclusions(snapshot, h));
    let session;
    try { session = new (api().KeepSession)(h); } catch (error) { h.free(); throw error; }
    const errors = check(s, h);
    const place = new Map(s.employees.map((e, i) => [e.id, i]));
    const companyPlace = new Map(s.companies.map((c, i) => [c.id, i]));
    const roster = (company, without = null) => ({ company: companyPlace.get(company), without: without == null ? null : place.get(without) });
    const retentions = new Map();
    function retention(id) {
      if (!retentions.has(id)) retentions.set(id, retained(s, h, errors, id, i => session.retention(i)));
      return retentions.get(id);
    }
    function* prepare(id) {
      const i = place.get(id);
      while (!session.prepare(i)) yield;
    }
    function freshSet(company, { alt, slots, rate, management, without = null } = {}) {
      const set = session.freshSet(roster(company, without), { alt, slots, rate, management });
      const out = set.summary();
      out.beat = bar => set.beat(bar);
      out.bar = costs => set.bar(...EC.rerollCosts(costs));
      out.run = costs => set.run(...EC.rerollCosts(costs));
      return out;
    }
    const scout = (company, { alt = 0, costs, without = null } = {}) => session.scout(roster(company, without), alt, ...EC.rerollCosts(costs));
    function impact(company, newcomer, without = null) {
      const { value, notes } = session.impact(roster(company, without), newcomer);
      return { value, notes: notes.map(n => ({ id: s.employees[n.employee].id, name: s.employees[n.employee].name, trait: n.trait, value: n.value })) };
    }
    function stayIn(id, company, alt = 0) {
      if (!place.has(id) || !companyPlace.has(company)) throw Error('Employee or company is not in this workforce.');
      return session.stayIn(place.get(id), companyPlace.get(company), alt);
    }
    function candidate(company, newcomer, cand, alt, without = null) {
      const { value, place: where } = session.candidate(roster(company, without), newcomer, cand, { alt });
      return { ...value, place: where };
    }
    function model(id, options) {
      if (!place.has(id)) throw Error('Employee is not in this workforce.');
      return session.model(place.get(id), options);
    }
    function row(id, feed) {
      const r = session.row(place.get(id), feed);
      const name = i => i == null ? null : s.employees[i].name;
      return { ...r, leave: r.leave ? { ...r.leave, retires: name(r.leave.retires) } : null, harm: r.harm.map(x => ({ name: name(x.employee), trait: x.trait })) };
    }
    return { model, retention, prepare, row, freshSet, scout, impact, candidate, stayIn,
      free: () => { session.free(); h.free(); } };
  }

  /* Minimum gain. Prices are recent trades held flat for the horizon, so a
   * gain that hinges on them, or one too small to be worth the effort of
   * making it, is not recommended.
   * - Price exposure: a change's value is linear in margins, gain =
   *   sum over products of margin x change in production points, plus wages,
   *   loot and training. Netted by product, `priceUncertainty` of that sum
   *   comes off the gain: a cross-product swap carries both products' output,
   *   a tool change inside a company only its extra output.
   * - Churn floor: what is left must reach `floorShare` of the planned
   *   companies' baseline profit over the horizon, and at least `floorMin`.
   * - A move or swap of someone moved within `recentHours` needs
   *   `recentFactor` x the floor. Records carry no earlier company, so a move
   *   back is caught only while it is this recent.
   * `minMax` (or a snapshot's `minMax`) turns all of it off: the search then
   * takes any gain, the pure maximum. */
  // CHURN is the module's (planner::churn), read once it is ready: EmployeeModel.CHURN.

  /* Product switches. recommend searches
   * a change kind { company, product } with the moves, swaps and tool changes
   * when given `switches` (an option, or the snapshot's), plain data so it
   * can cross to the worker:
   *   market        { list: [{ code, perPP }], gameMargin, types } (the
   *                 Training page's market)
   *   concretePrice unit price of concrete, for the switch cost
   *   changeItemCost concrete a switch takes (gameConfig; default 5)
   * Every company is a candidate on every other good with a live margin,
   * and item type, re-tooled from its record; how the switches
   * are scored, bounded and pruned is in wasm/src/planner.rs. A change with
   * a switch is taken only if it gains at the worse of today's prices and
   * the game's average margins, after the churn floor. recommend's totals
   * and singleSwitches count each planned company's engine on its good
   * (engineDailyProd), which evaluate leaves out: a switch step's `base` is
   * what it changes in the engine's. */
  const SWITCH_NOTE = "Product switches: the planner tries every company on every good with a market price, with the moves, swaps and tool changes that re-tooling it needs, and counts what its engine makes on each. It re-tools a company only if the plan still gains at the worse of today's prices and the game's average margins, after the minimum gain, and it pays for the switch's concrete at the start. The game keeps saved specialisation per good, and tools stay equipped.";
  const SWITCH_CUT_NOTE = 'The planner hit its search limit before comparing every product switch, so a better switch may exist.';

  /* Which companies run. With the snapshot's `running` ({ limit }), the
   * search may disable a planned company and enable another, or either alone
   * (a `run` step), never with more than `limit` on, those it doesn't plan
   * included; with more on than that, it disables those that cost least
   * once the rest is settled. Its totals then count its managers' pay
   * besides the engines, which weighs one company against another. The
   * result's `running` is { limit, on, notPlanned, enabled, disabled }. */
  const runningNotes = r => ["Companies to run: the planner may disable one company and enable another. Enabling and disabling is free in the game, and counts only against how many may run at once. A company is worth what its employees and its engine make, less their wages and its manager's pay. Someone in a disabled company doesn't work, train or get paid.",
    ...(r.on > r.limit ? [`${r.on} companies stay on, more than the ${r.limit} asked for: the planner leaves ${r.notPlanned} of them as they are.`] : [])];

  /* The two price sets, built once per load: `live` from the market list
   * (order-book margin after inputs, market.list[].perPP) and `game`
   * from EmployeeCore.gameMargins (the game's slow multi-day average). Both
   * are { code: money per PP }. worse(code) is the lower of the two, or the
   * one known; spike(code) flags a live margin far above the game's;
   * ratio(code) is live / game, or null without both. */
  function priceSets({ list = [], gameMargin = {} } = {}, spikeRatio = MODEL.SPIKE_RATIO) {
    const { live, game, codes } = api().priceSets({ list, gameMargin, spikeRatio });
    const rows = new Map(codes.map(r => [r.code, r]));
    const worse = code => rows.get(code)?.worse ?? null;
    const ratio = code => rows.get(code)?.ratio ?? null;
    const spike = code => rows.get(code)?.spike ?? false;
    const worseSet = Object.fromEntries(codes.map(r => [r.code, r.worse]));
    return { live, game, worse, worseSet, ratio, spike, spikeRatio };
  }

  /* `company` (a snapshot company) on `product`. ctx:
   *   types        { code: 'raw' | 'product' | 'weapon' } (market.types)
   *   margins      { code: money per PP }, one price set (priceSets().live …)
   *   concretePrice  unit price of concrete, for the switch cost
   *   changeItemCost concrete per switch (gameConfig company.changeItemCost)
   * Returns the company re-tooled, with `switch`: { from, to, cost, concrete,
   * engineDaily } (engineDaily: engine PP a day). Its margin
   * is the context's for the good, or on its own good the company's; null
   * when neither is known. The same product is no switch and costs nothing.
   * The game's switching rules are in wasm/src/switch.rs. */
  function retool(company, product, ctx = {}) {
    // No regional bonus: regions have none since v0.27, so the engine keeps
    // the company's own (0) on its good and gets none on another.
    const r = api().retool({ company, product, margin: ctx.margins?.[product], type: ctx.types?.[product],
      changeItemCost: ctx.changeItemCost, concretePrice: ctx.concretePrice });
    return { ...company, product, type: r.type ?? undefined, margin: r.margin, engineBonus: r.engineBonus, switch: r.switch };
  }
  /* The switch options as the module reads them (switch::SwitchInput): both
   * price sets, the item types and concrete. The module also takes regional
   * bonuses per company and good; there are none since v0.27, so the list
   * is empty.
   * `codes`: the goods a company can be re-tooled onto, best at the worse
   * price first. */
  function switchContext(opts) {
    if (!opts?.market) return null;
    const sets = priceSets(opts.market), types = opts.market.types || {};
    const live = sets.live, game = sets.game;
    const input = { live, game, types, concretePrice: opts.concretePrice, changeItemCost: opts.changeItemCost, regional: [] };
    const codes = api().switchCodes(input);
    const retooled = (c, product) => retool(c, product, { types, margins: live, concretePrice: opts.concretePrice,
      changeItemCost: opts.changeItemCost });
    // The game's margin for a company's good, or its own (live) when the
    // game has none.
    const gameMargin = c => Number.isFinite(game[c.product]) ? game[c.product] : c.margin;
    // Every other good: no shortlist.
    const products = c => codes.filter(code => code !== c.product);
    return { sets, codes, retool: retooled, gameMargin, products, input };
  }

  /* Best-improvement local search over moves, direct swaps, tool changes
   * and product switches, in the module (planner::Search, which describes
   * the method). Every round scores each employee's options and accepts
   * the single best change, by gain less price exposure among those
   * clearing the minimum gain (CHURN; `minMax` takes any gain), also for
   * someone it moved before. `steps` come from where everyone ends up, each
   * person in one at most: a swap's `employees` each take the next one's
   * place and the last the first's. `search.steps` has, per step, what the
   * plan would lose without it ({ gain, byProduct }, null for a switch).
   * The module
   * runs a round per step(), so `onProgress` gets the plan after each
   * accepted change; notes, warnings and names are added here.
   * `compareOutputOnly`: afterwards, the module searches for output alone
   * with the projections left and keeps that plan if the full model scores
   * it higher (planner::output_only); this assembles the result.
   * Once no change clears the minimum gain, a round also weighs each
   * switch with a follow-up (another change at that company);
   * `followUps`: false skips those rounds. */
  function recommend(snapshot, options = {}) {
    const run = recommendRun(snapshot, options);
    try {
      let step = run.next();
      while (!step.done) step = run.next(step.value.outputOnly());
      return step.value;
    } finally { run.return(); }
  }
  /* recommend, with the output-only comparison made alongside the search
   * in another worker: `compare(terms)` hands the search's
   * outputOnlyTerms() to an outputOnlySearch of the same snapshot and
   * options and resolves to its result(), or to null, which makes the
   * comparison here instead. Resolves to recommend's result. */
  async function recommendWith(snapshot, options, compare) {
    const run = recommendRun(snapshot, options);
    try {
      let step = run.next();
      if (!step.done) {
        const search = step.value, terms = search.outputOnlyTerms();
        step = run.next(terms && ((await compare(terms)) ?? search.outputOnly()));
      }
      return step.value;
    } finally { run.return(); }
  }
  // A plan that picks which companies run (the snapshot's `running`) also
  // plans those without employees: their bonus is worked out, and nobody is
  // hired there meanwhile.
  const planning = s => !s.running ? s
    : { ...s, companies: s.companies.map(c => c.vacant ? { ...c, excluded: undefined, scoutValue: 0 } : c) };
  // Picking which companies run takes more of a search than the module's
  // default allows for (planner::RecommendInput).
  const projectionsFor = s => s.running ? 80000 : undefined;
  /* Three figures a plan is weighed with go by which companies run and who
   * works in them: what one more toolbox is worth, each learner's share of
   * a day's trainings, and the seats a Recruiter can scout for. They stay
   * the same all through a search, so that its plans compare: today's in a
   * quick search, those of the plan it starts from in a longer one. A plan
   * that turns companies on or off is then weighed once more, today's
   * arrangement too, on the figures of its own companies (the result's
   * `figures`). `s` is the snapshot as planning gives it; null when `r`
   * turns nothing on or off, or the snapshot doesn't carry what they are
   * worked out from (`running.trainings`, each company's `onScoutValue`). */
  function figuresOf(s, r) {
    const { enabled = [], disabled = [] } = r.running || {};
    if (!enabled.length && !disabled.length || s.running?.trainings == null) return null;
    const on = new Set(enabled), off = new Set(disabled), at = new Map(r.arrangement.map(a => [a.employee, a.company]));
    const companies = s.companies.map(c => on.has(c.id) ? { ...c, disabled: false, bonus: c.onBonus ?? c.bonus, scoutValue: c.onScoutValue ?? c.scoutValue }
      : off.has(c.id) ? { ...c, disabled: true } : c);
    const employees = s.employees.map(e => ({ ...e, company: at.get(e.id) ?? e.company }));
    const works = new Set(companies.filter(c => !c.disabled).map(c => c.id));
    const learners = employees.filter(e => e.potentialLeft > 0 && works.has(e.company)).length;
    const { toolboxValue, scouting } = decoded({ ...s, companies, employees }, h => ({ toolboxValue: api().toolboxValue(h), scouting: api().scouting(h) }));
    return { toolboxValue: toolboxValue > 0 && Number.isFinite(toolboxValue) ? toolboxValue : 0, trainingQuota: learners ? s.running.trainings / learners : 0,
      ...(scouting ? { scouting } : {}) };
  }
  const withFigures = (s, figures) => figures ? { ...s, ...figures } : s;
  // The module's longer search over a snapshot with its exclusions made; free() it.
  const longerOver = (snapshot, sw, options) => decoded(snapshot, h => new (api().LongerSearch)(h, { switches: sw ? sw.input : null, ...options }));
  // `r` weighed again on the figures of the companies it runs. `s0` is the
  // snapshot searched with its exclusions, `dress` as dresser gives it.
  function weighedByItsCompanies(s, s0, sw, options, dress, r) {
    const figures = figuresOf(s, r);
    return figures ? weighedOn(s0, figures, sw, options, dress, r) : r;
  }
  function weighedOn(s0, figures, sw, options, dress, r) {
    const search = longerOver(withFigures(s0, figures), sw, options);
    try {
      search.from(r);
      search.stand();
      const own = dress(search.result());
      return { ...own, ...(figures ? { figures } : {}), search: { ...r.search, threshold: own.search.threshold, steps: own.search.steps, accepted: own.search.accepted } };
    } finally { search.free(); }
  }
  const sameCompanies = (a, b) => ['enabled', 'disabled'].every(k => [...a.running?.[k] || []].sort().join() === [...b.running?.[k] || []].sort().join());
  // A search's results as recommend gives them: `name` writes the changes'
  // keys as text and names the companies, `dress` adds the notes and
  // warnings too. `s0` is the snapshot searched, `h0` its handle, `sw` its
  // switchContext.
  function dresser(s0, h0, sw) {
    const names = new Map(s0.companies.map(c => [c.id, c.name]));
    // A change's key as text: `t:` a tool, `m:` a move, `s:` a swap, `p:` a
    // company's good (with `|` its follow-up); a tool by its class.
    const toolById = new Map(s0.tools.map(t => [t.id, t]));
    const classOf = id => { const t = toolById.get(id); return t ? `${t.type}|${t.bonus}|${t.hours}` : '-'; };
    const keyText = k => !k ? null
      : k.kind === 'tool' ? `t:${k.employee}:${classOf(k.tool)}${k.from ? `:${k.from}` : ''}`
      : k.kind === 'move' ? `m:${k.employee}:${k.company}:${classOf(k.tool)}`
      : k.kind === 'swap' ? `s:${k.employees.join(':')}:${typeof k.tools === 'string' ? k.tools : `${k.tools.employee}:${classOf(k.tools.tool)}`}`
      : k.kind === 'run' ? `r:${k.disable ?? '-'}>${k.enable ?? '-'}`
      : k.kind === 'product' ? `p:${k.company}:${k.product}${k.tools ? ':tools' : ''}${k.followUp ? `|${keyText(k.followUp)}` : ''}`
      : `o:${k.company}|${keyText(k.followUp)}`;
    const name = r => {
      if (r.switches) for (const w of r.switches) { w.name = names.get(w.company); w.followUp = keyText(w.followUp); }
      for (const a of r.search.accepted) a.key = keyText(a.key);
      for (const h of r.search.switchHolds || []) h.key = keyText(h.key);
      return r;
    };
    const dress = r => {
      const threshold = r.search.threshold;
      r.coverage = sw ? [...coverage(s0, threshold), SWITCH_NOTE, ...(r.search.switchSearch.cut ? [SWITCH_CUT_NOTE] : [])] : coverage(s0, threshold);
      if (r.running) r.coverage.push(...runningNotes(r.running));
      r.warnings = riskWarnings(s0, r.proposed.employees, h0);
      r.excluded = excludedList(s0);
      return name(r);
    };
    return { name, dress };
  }
  // recommend's body: yields the finished search when it needs the
  // output-only comparison, and takes what search.outputOnly() gives.
  // The module fills in the other options' defaults (planner::RecommendInput).
  function* recommendRun(snapshot, { maxProjections = projectionsFor(snapshot), allowMoves, onProgress = null, compareOutputOnly = true, minMax = !!snapshot.minMax, floorAt, switches = snapshot.switches, followUps } = {}) {
    snapshot = planning(snapshot);
    const h = decode(snapshot);
    let h0 = null, search = null;
    try {
      let errors = check(snapshot, h);
      if (errors.length) return { valid: false, errors };
      // Exclusions compare hour-0 rows with the game's stats, so they run on
      // the snapshot as it is, before any company is re-tooled.
      const x = exclusions(snapshot, h), s0 = x.s;
      h0 = x.h;
      errors = check(s0, h0);
      if (errors.length) return { valid: false, errors };
      const sw = switchContext(switches);
      search = new (api().Recommend)(h0, { switches: sw ? sw.input : null, maxProjections, allowMoves, minMax, floorAt, followUps });
      const { name, dress } = dresser(s0, h0, sw);
      const weighed = r => weighedByItsCompanies(snapshot, s0, sw, { allowMoves, minMax, floorAt }, dress, r);
      while (search.step()) if (onProgress) {
        const r = search.result(true);
        // A plan that runs too many companies isn't one to show: the search
        // disables the ones over the limit after it has settled the rest.
        if (!r.running || r.running.on <= Math.max(r.running.limit, r.running.notPlanned)) onProgress(dress(r));
      }
      const primary = dress(search.result(false));
      const comparison = compareOutputOnly ? yield search : null;
      if (!comparison) return weighed(primary);
      const alternative = name(comparison.alternative);
      const stats = { ...primary.search, projections: primary.search.projections + alternative.search.projections + comparison.planned,
        alternativeProjections: alternative.search.projections, selectedOutputOnly: comparison.selected };
      if (!comparison.selected) return weighed({ ...primary, search: stats });
      const scored = { valid: true, ...comparison.scored, warnings: riskWarnings(s0, comparison.scored.employees, h0), coverage: coverage(s0), arrangement: alternative.arrangement, excluded: excludedList(s0) };
      return weighed({ ...primary, proposed: scored, gain: scored.value - primary.baseline.value, arrangement: alternative.arrangement,
        steps: alternative.steps, unused: alternative.unused, warnings: scored.warnings,
        ...(alternative.running ? { running: alternative.running } : {}),
        ...(sw ? { switched: alternative.switched, switches: alternative.switches } : {}),
        search: { ...stats, steps: alternative.search.steps, accepted: alternative.search.accepted, switchHolds: alternative.search.switchHolds } });
    } finally {
      // Freeing a search's caches takes about as long as a round: after the
      // caller has the result (a worker ended after a run skips it).
      if (search) setTimeout(() => search.free(), 0);
      h0?.free(); h.free();
    }
  }

  /* recommend's output-only comparison, searched in another worker
   * alongside recommendWith's search (OutputOnlySearch in the module), for
   * the same snapshot and options: step() runs a round and says whether to
   * go on, settle(terms) takes the search's terms once it has finished,
   * result() gives the comparison; free() it when done. Null when
   * recommend would stop at an input error. */
  function outputOnlySearch(snapshot, { maxProjections = projectionsFor(snapshot), allowMoves, minMax = !!snapshot.minMax, floorAt, switches = snapshot.switches, followUps } = {}) {
    snapshot = planning(snapshot);
    const h = decode(snapshot);
    let h0 = null;
    try {
      if (check(snapshot, h).length) return null;
      const x = exclusions(snapshot, h);
      h0 = x.h;
      if (check(x.s, h0).length) return null;
      const sw = switchContext(switches);
      return new (api().OutputOnlySearch)(h0, { switches: sw ? sw.input : null, maxProjections, allowMoves, minMax, floorAt, followUps });
    } finally { h0?.free(); h.free(); }
  }

  /* Searching longer from a finished plan, in the module (LongerSearch). A
   * session makes numbered runs over the snapshot and options the plan came
   * from: run(plan, n) forces a change on `plan` (recommend's result, or a
   * run's), lets the search settle, and returns the plan it ends on if that
   * is better, a step more having to gain the minimum gain more, else null.
   * What it returns depends on the plan and the number alone, whichever
   * session makes the run. takeUp(plan, wanted) goes on from `wanted` instead,
   * where another plan has everyone ({ arrangement, switched, running }, as
   * a result has them), and returns what it ends on if that is better than
   * `plan`, else null: also when `wanted` doesn't fit the snapshot. Both
   * weigh the two on the figures `plan` was (its `figures`), and `better` is
   * what the one returned gains on it so; it is then weighed on those of its
   * own companies (figuresOf), as every plan is. free() it when done. Throws
   * at what recommend would stop at. */
  function longerSession(snapshot, { allowMoves, minMax = !!snapshot.minMax, floorAt, switches = snapshot.switches } = {}) {
    snapshot = planning(snapshot);
    const h = decode(snapshot);
    let h0 = null;
    try {
      let errors = check(snapshot, h);
      if (errors.length) throw Error(errors[0]);
      const x = exclusions(snapshot, h), s0 = x.s;
      h0 = x.h;
      errors = check(s0, h0);
      if (errors.length) throw Error(errors[0]);
      const sw = switchContext(switches);
      const options = { allowMoves, minMax, floorAt };
      let search = longerOver(s0, sw, options), figured = JSON.stringify(null);
      const handle = h0, { dress } = dresser(s0, handle, sw);
      h0 = null;
      let on = null;
      // The search on `plan`, over the figures it was weighed on.
      function goTo(plan) {
        const figures = JSON.stringify(plan.figures ?? null);
        if (figures !== figured) {
          search.free();
          search = longerOver(withFigures(s0, plan.figures), sw, options);
          figured = figures;
        }
        search.from(plan);
      }
      // What the search ended on from `plan`, with what it gains on it.
      function foundFrom(plan) {
        const found = dress(search.result()), better = found.gain - plan.gain;
        if (sameCompanies(found, plan)) return { ...found, ...(plan.figures ? { figures: plan.figures } : {}), better };
        const own = weighedByItsCompanies(snapshot, s0, sw, options, dress, found);
        // Back to the companies on today: weighed on today's figures.
        return { ...(own === found && plan.figures ? weighedOn(s0, null, sw, options, dress, found) : own), better };
      }
      return {
        run(plan, n) {
          // After a better plan too: every session goes on from it as given.
          if (on !== plan) { goTo(plan); on = plan; }
          if (!search.look(n)) return null;
          on = null;
          return foundFrom(plan);
        },
        takeUp(plan, wanted) {
          goTo(plan);
          on = null;
          return search.takeUp(wanted) ? foundFrom(plan) : null;
        },
        // `plan` as it stands, weighed as a run's plan is.
        weigh(plan) {
          goTo(plan);
          on = null;
          search.stand();
          return foundFrom(plan);
        },
        free() { search.free(); handle.free(); },
      };
    } finally { h0?.free(); h.free(); }
  }
  // Where someone dealt in `company` waits once `plan` is carried out: there,
  // unless the plan needs its last slot for others. Then in a slot it leaves
  // free, in a company that is off before one that runs. Null with none.
  function waitingPlace(snapshot, plan, company) {
    const { enabled = [], disabled = [] } = plan.running || {}, taken = new Map();
    for (const a of plan.arrangement) taken.set(a.company, (taken.get(a.company) || 0) + 1);
    const free = snapshot.companies.filter(c => !c.excluded && (taken.get(c.id) || 0) < c.capacity);
    const off = c => disabled.includes(c.id) || c.disabled && !enabled.includes(c.id);
    return (free.find(c => c.id === company) || free.find(off) || free[0])?.id ?? null;
  }
  /* What a newcomer adds to the team: `plan` is a finished plan of the
   * team without them (recommend's or a longer search's result), and
   * `snapshot` the same team over the same horizon with them (`id`) where
   * they were dealt (`company`), as nobody works there or only on the
   * bench. The search goes on from that plan with them in their
   * waitingPlace and settles, free to move or swap them and anyone else.
   * { value: what the plan it ends on is worth more than `plan`, in money
   * over the horizon, 0 or more; plan: that plan, the one with them where
   * they waited when the search finds none better }. Throws when `plan`
   * doesn't fit the snapshot. */
  function newcomerGain(snapshot, plan, id, company) {
    const place = waitingPlace(snapshot, plan, company);
    if (!place) throw Error('The plan leaves no slot free for a newcomer.');
    const wanted = { arrangement: [...plan.arrangement, { employee: id, company: place, tool: null }], switched: plan.switched, running: plan.running };
    const session = longerSession(snapshot);
    try {
      const start = { ...plan, ...wanted }, found = session.takeUp(start, wanted) ?? session.weigh(start);
      return { value: Math.max(0, found.proposed.value - plan.proposed.value), plan: found };
    } finally { session.free(); }
  }

  // Runs in a row without a better plan after which there is little left to
  // find: small teams get there in a second or two.
  const LONGER_IDLE_RUNS = 400;
  /* Searches longer from `plan` over several sessions at once: `sessions`
   * are functions (plan, n) → a promise of a longerSession's run(plan, n),
   * or with a third argument, of its takeUp(plan, wanted).
   * The runs count in the order of their numbers, from `first`: a better
   * plan is the next run's start, and later runs already made from the old
   * one are made again. So the same number of runs gives the same plan over
   * any number of sessions. Goes on while `more(runs)` allows (runs: how
   * many count so far) and it still finds something (LONGER_IDLE_RUNS).
   * A plan counts as better once it gains the minimum gain on `plan`; a
   * smaller step on the way only starts the next runs.
   * `onBetter(plan, runs, gained)` hears each better plan and what it gains
   * on `plan`, `onRun(runs)` each run.
   * With `wanted` (takeUp's), the runs start from what is left of that plan
   * if it is better by as much, and it is made first.
   * A session that fails is left out; it rejects when none is left, unless a
   * better plan was found by then. Resolves to { plan, runs, next, took, gained }:
   * `next` is the run to go on from another time, `took` the plan `wanted`
   * gave, null when it was no better. */
  async function searchLonger(plan, { sessions, wanted = null, first = 1, more = () => true, onBetter = () => {}, onRun = () => {} }) {
    let best = plan, took = null, next = first, counted = first, foundAt = first, failure = null;
    // Step by step: two plans' own gains may be weighed on other figures (figuresOf).
    let gained = 0;
    let made = new Map(), again = [];
    const enough = () => gained > (plan.search.threshold?.floor ?? 0);
    for (sessions = [...sessions]; wanted && sessions.length;) {
      try { best = await sessions[0](plan, 0, wanted) ?? plan; break; }
      catch (error) { failure = error; sessions.shift(); }
    }
    gained = best === plan ? 0 : best.better;
    if (enough()) { took = best; onBetter(best, 0, gained); } else { best = plan; gained = 0; }
    if (failure && !sessions.length) throw failure;
    let working = sessions.length;
    const goesOn = () => counted - foundAt < LONGER_IDLE_RUNS && more(counted - first);
    async function work(session) {
      while (goesOn()) {
        const from = best, n = again.shift() ?? next++;
        let found;
        try { found = await session(from, n); }
        catch (error) { if (from === best) again.push(n); failure = error; working--; return; }
        if (from !== best) continue;
        made.set(n, found);
        while (made.has(counted) && goesOn()) {
          const better = made.get(counted);
          counted++;
          onRun(counted - first);
          if (!better) continue;
          gained += better.better;
          best = better; foundAt = next = counted;
          made = new Map(); again = [];
          if (enough()) onBetter(best, counted - first, gained);
        }
      }
    }
    await Promise.all(sessions.map(work));
    if (!working && goesOn() && !enough()) throw failure;
    return { plan: enough() ? best : plan, runs: counted - first, next: counted, took, gained: enough() ? gained : 0 };
  }

  /* Each company's best switch on its own (Top
   * Products), in the module (switch::single_switches): the company
   * re-tooled alone and the whole snapshot evaluated at both price sets,
   * the engines counted,
   * against the snapshot as it is, each good alone and with free fitting
   * tools for members left without one; free tools go first to the switch
   * that gains most at the worse price. `opts` is the snapshot's `switches`.
   * Returns null without options, { errors } if the snapshot doesn't
   * validate, else { days, floor, rows } with one row per company in
   * snapshot order: { id, product, verdict, to, tools and toolIds, gain:
   * { live, game } a day net of the concrete, spike, ratio, cost, concrete,
   * payback (days), excluded (reason), candidates (every good tried, best
   * worse-of-two first) }. Verdicts as EmployeeProducts: switch | spike |
   * hold | stay | off. */
  function singleSwitches(snapshot, opts = snapshot.switches) {
    const sw = switchContext(opts);
    if (!sw) return null;
    const { s: s0, h } = decoded(snapshot, h => exclusions(snapshot, h));
    try {
      const errors = check(s0, h);
      if (errors.length) return { errors };
      const out = api().singleSwitches(h, sw.input);
      out.rows.forEach((row, i) => { row.excluded = s0.companies[i].excluded || null; });
      return out;
    } finally { h.free(); }
  }

  // Why a company can't be projected on a good (switch::RetooledTotals).
  const RETOOL_TEXT = { unknownCompany: 'Unknown company.', noMargin: 'The good has no known margin, so the company cannot be planned on it.',
    notPlannable: 'The company cannot be planned on the good.' };
  /* Company `companyId` re-tooled where it stands onto `product`, as Top
   * Products tries it, and projected like `evaluate`: its employees read
   * their saved days on the good, capped; held tools stay on, and the
   * engine is left out. With
   * `arrangement`, that
   * arrangement is projected instead of the roster as it stands.
   * `switches` as singleSwitches takes them. `company` is the company
   * re-tooled (`retool`). */
  function evaluateRetooled(snapshot, companyId, product, { switches = snapshot.switches, arrangement = null } = {}) {
    const sw = switchContext(switches);
    if (!sw) throw Error('Switch options with a market are required.');
    const place = snapshot.companies.findIndex(c => c.id === companyId);
    if (place < 0) throw Error(`Unknown company ${companyId}`);
    return decoded(snapshot, h => {
      const errors = check(snapshot, h, arrangement || initial(snapshot));
      if (errors.length) return { valid: false, errors };
      const r = api().evaluateRetooled(h, { company: place, product, switches: sw.input, arrangement });
      if (r.problem) return { valid: false, errors: [RETOOL_TEXT[r.problem]] };
      return { valid: true, ...r.totals, company: sw.retool(snapshot.companies[place], product),
        warnings: riskWarnings(snapshot, r.totals.employees, h), coverage: coverage(snapshot) };
    });
  }
  /* Card prices for the planner worker (`cards:begin`, `cards`): what a
   * card is worth with the workforce rearranged around the subject. Plans,
   * projections and quotes run in the module (wasm/src/pricing.rs, which
   * describes the method); this merges the inputs, keys the caller's
   * options and cards, and adds the plans' descriptions and the notes.
   * A session keeps its caches for its life; free() it when done. */
  const CARD_PLAN_CAP = 256;
  // By quote kind: the forecasts' notes.
  const QUOTE_NOTES = {
    reroll: 'A fresh hand, including further Rerolls, with rarity rolled again.',
    secondWind: 'Future trainings use an estimate that keeps everyone in their current company, net of what the energy would earn elsewhere.',
    wildCard: 'Prices the trait and the stat separately. Effects other than output that this tool can\'t price count as zero.',
  };
  // By outcome quote note; `assumptions` is the planner's coverage notes.
  const OUTCOME_NOTES = {
    anchor: "This counts Anchor's output penalty but not its protection against quitting.",
    wildCard: 'Effects other than output that this tool can\'t price count as zero.',
  };
  function cardSession(snapshot) {
    const { s: prepared, h: excluded } = decoded(snapshot, h => exclusions(snapshot, h));
    let s, errors, session;
    try {
      const horizon = api().cardHorizon(prepared.employees
        .filter(e => !prepared.companies.find(c => c.id === e.company)?.excluded).map(e => EC.workingDays(e)));
      s = { ...prepared, days: horizon };
      // The session copies what it reads: the handles go once it is made.
      const h = excluded.withDays(horizon);
      try {
        errors = check(s, h);
        const unpriced = MODEL.TRAIT_RULES.flatMap((r, i) => EC.TRAIT[r.code]?.unpriced ? [i] : []);
        session = new (api().CardSession)(h, snapshot.allowMoves !== false, Uint8Array.from(unpriced));
      } finally { h.free(); }
    } finally { excluded.free(); }
    const horizon = s.days;
    const companies = s.companies.filter(c => !c.excluded).sort(byId);
    const tools = new Map(s.tools.map(t => [t.id, t]));
    const toolAt = new Map(s.tools.map((t, i) => [t.id, i]));
    const people = Array.from(session.people(), i => s.employees[i]);
    // Plans as the module numbers them: by state, then index.
    const plans = new Map();
    let notes = null;
    // `budget`: projections the price may run (the module's default 80,000).
    function price(subjectId, cards, { budget, employee = {}, context = {}, feed = false, assigned = {} } = {}) {
      const subject = s.employees.find(e => e.id === subjectId);
      const reason = errors[0] || !subject && 'Employee is not in this workforce.'
        || s.companies.find(c => c.id === subject?.company)?.excluded;
      if (reason) return { valid: false, basis: 'current-company', reason };
      const ctx = { ...context, ppValue: snapshot.ppValue || 1, situation: { ...context.situation,
        gender: subject.gender, product: companies.find(c => c.id === subject.company).product } };
      // The subject's record carries timed happiness events; the rules read
      // today's happiness, unknown unless the options give it. The record's
      // trainings left are before the next draw, which the options' employee
      // has spent already when no hand waits. The module fills in the defaults.
      const e = { ...employee, ...subject, happiness: employee.happiness ?? null, potentialLeft: employee.potentialLeft ?? subject.potentialLeft,
        wageExpectation: employee.wageExpectation ?? api().wageExpectation(subject.wage, EC.paidProduction(subject), snapshot.ppValue || 1) };
      const forecastEmployee = { ...e, luck: employee.luck ?? e.luck };
      const toolOf = x => tools.get(Object.hasOwn(assigned, x.id) ? assigned[x.id] : x.equipped?.id) || null;
      const out = session.price({ subject: s.employees.indexOf(subject), tools: s.employees.map(x => { const t = toolOf(x); return t ? toolAt.get(t.id) : null; }),
        budget, feed, employee: e, forecastEmployee, context: ctx, cards });
      if (out.failure) return { valid: false, basis: 'current-company', reason: out.failure };
      const { state } = out;
      const nameOf = id => s.employees.find(x => x.id === id).name;
      // A state's plan, as the JS objects were: { key, kind, changes,
      // equipment, description }.
      const explain = i => {
        let byState = plans.get(state);
        if (!byState) plans.set(state, byState = new Map());
        let plan = byState.get(i);
        if (plan) return plan;
        const { kind, ...d } = session.plan(state, i);
        const changes = d.changes.map(m => [s.employees[m.employee].id, s.companies[m.company].id]);
        const equipment = Object.fromEntries(people.map((x, j) => [x.id, d.equipment[j] != null ? s.tools[d.equipment[j]].id : null]));
        plan = { key: JSON.stringify([changes, equipment]), kind, changes, equipment, description: kind === 'stay' ? 'stay in current arrangement'
          : kind === 'tool' ? `reassign tools: ${Object.entries(equipment).filter(([id, tool]) => tool !== (toolOf(s.employees.find(x => x.id === id))?.id || null)).map(([id, tool]) => `${nameOf(id)} ${tool ? `gets ${tools.get(tool).name}` : 'has no tool'}`).join('; ')}`
          : `${kind}: ${changes.map(([id, co]) => `${s.employees.find(x => x.id === id).name} to ${s.companies.find(c => c.id === co).name} (${s.companies.find(c => c.id === co).product})`).join('; ')}` };
        byState.set(i, plan);
        return plan;
      };
      // `leftOut`, on such a quote only: the trait of Two new habits its
      // value doesn't count.
      const quoteOf = q => {
        if (q.kind === 'reroll' || q.kind === 'secondWind') return { value: q.value, stay: q.stay, cost: q.cost, outcomes: [], plan: explain(q.plan), forecast: true, note: QUOTE_NOTES[q.kind] };
        if (q.kind === 'wildCard') return { value: q.value, stay: q.stay, outcomes: [], plan: explain(q.plan), coverage: 'trait-plus-stat', note: QUOTE_NOTES.wildCard };
        if (q.kind === 'unpriced') {
          const u = q.unpriced, row = u ? EC.TRAIT[u] : undefined;
          return { value: null, stay: null, outcomes: [], note: u && !row ? 'Trait not known to this tool.'
            : row?.unpriced || (row?.partner ? 'Linked employee is unknown; this trait is not a Habit outcome.' : 'Card is not available.'), plan: explain(q.plan) };
        }
        return { value: q.value, stay: q.stay, cost: q.cost, outcomes: q.outcomes.map(o => ({ p: o.p, arg: o.arg, value: o.value, stay: o.stay, cost: o.cost, plan: explain(o.plan) })),
          plan: explain(q.plan), coverage: q.coverage, note: q.note === 'assumptions' ? (notes ??= coverage(s, null, true).join(' ')) : OUTCOME_NOTES[q.note] ?? null,
          ...(q.unpriced ? { leftOut: q.unpriced } : {}) };
      };
      return { valid: true, basis: 'rearranged', horizon, quotes: out.quotes.map(quoteOf), baseline: explain(out.baseline),
        coverage: { tested: out.tested, total: out.total }, projections: out.projections,
        warnings: out.warnings.map(i => `${s.employees[i].id} is already below 30 happiness.`) };
    }
    return { valid: !errors.length, horizon, price, free: () => session.free() };
  }
  // The career simulation of `subjectId` taking each card in `hand` (and
  // taking nothing), as EmployeeCareer.batch runs it: the subject's company
  // projected a step at a time, every card in `hand` and taking nothing as
  // a paired arm. It runs in the module (wasm/src/career.rs) over the
  // subject's company alone: this checks the inputs. `career` is the
  // module's handle; its caches last across batches. `rules` reads the
  // first state (`employee`), and `hand` the state one card after it too,
  // for inspection.
  // With `arrangement` (the planner's: [{ employee, company, tool }]), the
  // career runs where it puts the subject, among the coworkers and with the
  // tools it gives them, as if the moves were made now: whoever moves starts
  // a new tenure, a roster that changes drops the game's reported Luck and
  // training allowance, which held for the old one (the career works them
  // out on the new roster), and the seats that open are the planned
  // companies'. Product switches
  // are not applied: the company keeps its good.
  // The team's scouted Recruits (the module's `scouting`) with everyone
  // where `companyOf` puts them, once per snapshot and set of moves.
  const scoutings = new WeakMap();
  function scoutingOf(snapshot, companyOf) {
    if (!scoutings.has(snapshot)) scoutings.set(snapshot, new Map());
    const byMoves = scoutings.get(snapshot);
    const moved = snapshot.employees.filter(e => companyOf(e) !== e.company);
    const key = JSON.stringify(moved.map(e => [e.id, companyOf(e)]));
    if (!byMoves.has(key)) {
      const planned = moved.length ? { ...snapshot, employees: snapshot.employees.map(e => moved.includes(e) ? { ...e, company: companyOf(e) } : e) } : snapshot;
      byMoves.set(key, decoded(planned, h => api().scouting(h)) ?? null);
    }
    return byMoves.get(key);
  }
  // With `plans` ([{ arrangement, slots: [{ slot, draw }] }]), each plan's
  // careers run in its own arrangement with only its slots of `hand`, and
  // all of them in one batch on the same random numbers (the module's
  // CareerSet): `arms` then lists every plan's arms in order, taking
  // nothing first, each { plan (its index), slot (null for taking
  // nothing), card }. A slot's `draw` keeps its first draw to those ranges
  // of the draw ([lo, hi, ...]; null for any), so a card whose outcomes
  // take different plans is played on each plan's outcomes alone.
  function careerOptions(snapshot, subjectId, hand, { seed = 1729, start = 0, count = 64, energyValue = 0, arrangement = null, plans = null } = {}) {
    if (plans) {
      if (!plans.length) throw Error('A plan is required.');
      const built = [];
      try {
        for (const p of plans) {
          const kept = new Map(p.slots.map(x => [x.slot, x.draw ?? null]));
          built.push(oneCareer(snapshot, subjectId, hand.map((c, slot) => kept.has(slot) ? c : null), energyValue, p.arrangement ?? null,
            hand.map((c, slot) => kept.get(slot) ?? null)));
        }
      } catch (error) { for (const b of built) b.career.free(); throw error; }
      const set = new (api().CareerSet)();
      for (const b of built) set.add(b.career);
      const arms = built.flatMap((b, plan) => b.arms.map(a => ({ ...a, plan })));
      const played = new Set(arms.map(a => a.slot));
      const career = { batch: (...a) => set.batch(...a), metrics: () => set.metrics(), free: () => { set.free(); for (const b of built) b.career.free(); } };
      return { employee: built[0].employee, arms, skipped: hand.flatMap((c, slot) => c && !played.has(slot) ? [slot] : []), seed, start, count,
        rules: built[0].rules, horizon: Math.max(...built.map(b => b.horizon)), career };
    }
    const one = oneCareer(snapshot, subjectId, hand, energyValue, arrangement, null);
    return { employee: one.employee, arms: one.arms, skipped: Array.from(one.career.skipped()), seed, start, count, rules: one.rules, horizon: one.horizon, career: one.career };
  }
  function oneCareer(snapshot, subjectId, hand, energyValue, arrangement, draws) {
    const placed = arrangement && new Map(arrangement.map(a => [a.employee, a]));
    const companyOf = e => placed?.get(e.id)?.company ?? e.company;
    const found = snapshot.employees.find(e => e.id === subjectId);
    const company = found && snapshot.companies.find(c => c.id === companyOf(found));
    if (!found || !company || company.disabled || company.excluded) throw Error('An active employee is required.');
    const pp = snapshot.ppValue;
    if (!(pp > 0)) throw Error('Market production-point value is required.');
    // Only the subject's company is projected, so only its data must be complete.
    let roster = snapshot.employees.filter(e => companyOf(e) === company.id);
    let tools, changed = false;
    if (placed) {
      changed = roster.some(e => e.company !== company.id) || roster.length !== snapshot.employees.filter(e => e.company === company.id).length;
      roster = roster.map(e => {
        const at = placed.get(e.id);
        const tool = at ? snapshot.tools.find(t => t.id === at.tool) : e.equipped;
        return { ...e, equipped: tool ? { ...tool, holder: e.id } : null,
          ...(e.company !== company.id ? { company: company.id, tenure: 0, moveAgeHours: 0 } : {}),
          ...(changed ? { trainingLuck: undefined, observed: { ...e.observed, luck: undefined, trainingsPerDay: undefined } } : {}) };
      });
      tools = roster.flatMap(e => e.equipped ? [e.equipped] : []);
    } else {
      const ids = new Set(roster.map(e => e.id));
      tools = snapshot.tools.filter(t => ids.has(t.holder) || roster.some(e => e.equipped?.id === t.id));
    }
    const subject = roster.find(e => e.id === subjectId);
    // The team's scouted Recruits come from every company, as planned: the
    // subject's own company carries the table.
    const scouting = company.scoutValue != null ? scoutingOf(snapshot, companyOf) : null;
    const local = { ...snapshot, days: 1, companies: [company], employees: roster, tools, ...(scouting ? { scouting } : {}) };
    const employee = { ...subject, trainingBaseLuck: subject.luck, elapsed: 0 };
    const horizon = EC.workingDays(subject);
    // The tools the company's members hold over time: one that runs out is
    // followed by one the team frees, as the plan hands them out.
    const members = new Set(roster.map(e => e.id));
    const lines = decoded(snapshot, h => api().toolLines(h, [...initial(snapshot), ...(arrangement || [])])).filter(l => members.has(l.employee));
    const career = decoded(local, h => {
      const errors = check(local, h);
      if (errors.length) throw Error(errors[0]);
      for (const [i, reason] of uncertainties(local, h)) throw Error(`${local.employees[i].name} ${reason}.`);
      if (!Number.isFinite(horizon)) throw Error('Working days left are required.');
      // The record's happiness is its events; the career's rules don't read today's.
      return new (api().Career)(h, roster.indexOf(subject), { employee: { ...employee, happiness: null }, energyValue, hand: hand.map(c => c || null),
        ...(draws ? { draws } : {}), planned: changed, tools: lines });
    });
    const arms = [{ slot: null, card: null }, ...Array.from(career.slots(), slot => ({ slot, card: hand[slot] }))];
    const first = e => { if (e !== employee) throw Error('Career rules read the first state only.'); };
    // States one card after the first: the card and its outcome's draw.
    const afterFirst = new WeakMap();
    const rules = {
      retirement: () => horizon,
      next: (e, time) => { first(e); return career.next(time); },
      energyCost: time => career.energyCost(time),
      apply: (e, c, draw) => { first(e); const next = EC.inputs.after(e, career.applyFirst(c, draw)); afterFirst.set(next, { c, draw }); return next; },
      // A step from day `from` to `to`: { employee (clocks and events at `to`), profit }.
      advance: (e, from, to) => { first(e); const { profit, ...at } = career.advanceFirst(from, to); return { employee: { ...e, ...at }, profit }; },
      // The hand dealt when every draw is random(0), in the first state or one
      // card after it.
      hand: (e, random) => {
        const taken = afterFirst.get(e);
        if (!taken) first(e);
        const cards = taken ? career.handAfter(taken.c, taken.draw, random(0)) : career.handFirst(random(0));
        return cards.map(({ value, ...card }) => card);
      },
      metrics: () => career.metrics(),
    };
    return { employee, arms, rules, horizon, career };
  }

  // What the next training is worth to everyone in `snapshot` with potential
  // left, in PP, over their working life (EmployeeCore.trainingOutlook, Second
  // Wind left out): [{ id, value, trainings }], `trainings` how many they can
  // do a day. Someone in a disabled company trains nothing, and someone the
  // rules can't read isn't there.
  function trainingOutlooks(snapshot) {
    const off = new Set(snapshot.companies.filter(c => c.disabled).map(c => c.id)), out = [];
    decoded(snapshot, h => {
      const session = new (api().KeepSession)(h);
      try {
        snapshot.employees.forEach((e, place) => {
          if (!(e.potentialLeft > 0) || off.has(e.company)) return;
          let model;
          try { model = session.model(place, { energyValue: [], coworkers: false }); } catch { return; }
          out.push({ id: e.id, value: EC.trainingOutlook({ ...model.employee, potentialMax: e.potentialMax }, model.context, { depth: 0 }).value,
            trainings: Math.min(e.observed?.trainingsPerDay || 1, e.potentialLeft) });
        });
      } finally { session.free(); }
    });
    return out;
  }

  // The careers' arrangement for a plan of the card pricer (its `changes`
  // and `equipment`): everyone where the plan puts them, with the tools it
  // gives the people it lists, `assigned` (the pricer's) or their own for
  // the rest.
  function planArrangement(snapshot, plan, assigned = {}) {
    const to = new Map(plan.changes || []);
    const equipment = plan.equipment || {};
    return snapshot.employees.map(e => ({ employee: e.id, company: to.get(e.id) ?? e.company,
      tool: Object.hasOwn(equipment, e.id) ? equipment[e.id] : Object.hasOwn(assigned, e.id) ? assigned[e.id] : e.equipped?.id ?? null }));
  }

  const EP = { careerOptions, planArrangement, trainingOutlooks, awayNote, evaluate, withExclusions, switchContext, recommend, recommendWith, outputOnlySearch, longerSession, newcomerGain, searchLonger, priceSets, retool, singleSwitches, evaluateRetooled, cardSession, retentionSession, keepSession, CARD_PLAN_CAP };
  // The module's tables, read once it is ready.
  for (const k of ['CHURN', 'SPECIALIZATION', 'CHANGE_ITEM_COST', 'SPIKE_RATIO']) Object.defineProperty(EP, k, { enumerable: true, get: () => MODEL[k] });
  return EP;
})();
if (typeof module !== 'undefined') module.exports = EmployeePlanner;
