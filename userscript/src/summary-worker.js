/*
 *  THE EMPLOYEE TRAINING SUMMARY, IN THE MODEL WORKER
 *  The summary the Dashboard's Employee Training card shows, worked out
 *  where the employee model is. The game's page has no model, so the page
 *  only fetches (EmployeeTeam) and everything the site does with the
 *  answers happens here, in the site's own modules: the team and prices
 *  are shaped (EconomySnapshot, EmployeeSummary.marketOf), the planner
 *  searches (EmployeePlanner.recommend, then what follows it on the site,
 *  EmployeeKeptPlan.carryOn; told as EmployeeAssignments.planBrief
 *  tells it), and the trainings, hires and keep verdicts are valued and
 *  summed up (EmployeeSummary). The build puts this file under the site's
 *  planner worker, in the same scope, so it uses that worker's own pricing
 *  of an employee and a company.
 *
 *  Messages, beside the planner worker's:
 *    { kind: 'summary:tables' }
 *        → { type: 'summary:tables', priceSample }: what the page needs
 *          of the model's tables to fetch with
 *    { kind: 'summary:toolCodes', n, codes }
 *        → { type: 'summary:toolCodes', n, tools }: which of the item
 *          codes are tools, by the model's own reader
 *    { kind: 'summary', id, team, market, rerolls, kept, longer }
 *        `team`: { user, companies (EmployeeTeam.entries), homeIncomeTax,
 *        tools ({ rows, complete } from EmployeeTeam.readToolLog, or null) }; `market`:
 *        EmployeeTeam.market's answer.
 *        → { type: 'summary', id, summary, steps, done } each time more of
 *          it is known: first with the planner still searching, then with
 *          its steps, then as the values land; done with the last. `steps`:
 *          what to do in the order to do it, by id (StepList)
 *        → { type: 'summary:progress', id, round, comparisons } as the
 *          planner searches, with `longer` once it tries other ways
 *        → { type: 'summary:kept', id, kept } when the plans to keep changed
 *        → { type: 'summary:error', id, error } when it cannot be made
 *        `rerolls`: hands rerolled today, as the page counted them; `kept`:
 *        the plans kept from earlier summaries, as the last 'summary:kept'
 *        gave them; `longer`: whether to try other ways after the quick
 *        search, for about 2 s.
 *    { kind: 'summary:hurry' }  someone waits for the summary: it goes on with the best
 *                               plan found so far, and tries no other ways
 *    { kind: 'summary:stop' }   gives up the summary being worked out
 *    { kind: 'summary:hand', n, company, slots, boost, scoutKept, rerolls, benchKept }
 *        → { type: 'summary:hand', n, hand }: a paid hand in `company` (by
 *          id) judged as the site's Hire tab judges one, on the team of
 *          the last summary asked for (handOf); `slots` the candidates as
 *          the game's recruiting answers carry them, `boost` the hand's
 *          Recruiter boost, `scoutKept` whether Reroll all has been seen
 *          to keep one, `benchKept` the new hands on the bench kept from
 *          an earlier answer's `benchKept` (EmployeeSummary.benchShelf's)
 *    { kind: 'summary:train', n, employee, offers, drawnAt, potential, potentialMax }
 *        → { type: 'summary:train', n, train }: a dealt hand priced and
 *          picked from as the site's Train tab does it, on the team of the
 *          last summary once it is planned (trainOf); `employee` their id,
 *          the rest as the game's Train window has the hand
 *  A newer summary takes the place of one still being worked out.
 *
 *  The planner inputs are the site's defaults: the ones a player saved on
 *  the site are kept in the site's own storage.
 *  The values use the worker's one card session, so card and keep jobs
 *  asked for directly (cards:begin) start it afresh.
 */
(() => {
  const site = self.onmessage;

  // Work is done a piece at a time, each in a turn of its own, so that a
  // message that arrived meanwhile is heard between two pieces.
  const waiting = [], channel = new MessageChannel();
  let turning = false;
  // Pieces wait while a hand is judged: someone is looking at it.
  const next = () => { if (!turning && waiting.length && !held?.judging) { turning = true; channel.port2.postMessage(0); } };
  channel.port1.onmessage = () => {
    turning = false;
    if (held?.judging) return;
    const piece = waiting.shift();
    try { piece?.(); } finally { next(); }
  };
  const later = piece => { waiting.push(piece); next(); };
  // Ahead of what waits already: valuing a company can take seconds.
  const soon = piece => { waiting.unshift(piece); next(); };

  // What the card pricer takes for a planner worker (EmployeeAssignments.
  // createCardPricer): its jobs are priced here, by the planner worker's
  // own functions, on its card session.
  function pricingHere() {
    const worker = {
      onmessage: null, ended: false,
      terminate() { worker.ended = true; },
      postMessage(message) {
        later(() => {
          if (worker.ended) return;
          if (message.kind === 'cards:begin') { handle(message); return; }
          worker.onmessage?.({ data: { generation: message.generation, id: message.id, index: message.index,
            result: message.kind === 'keep' ? keepCompany(message.job) : priceSubject(message.job) } });
        });
      },
    };
    return worker;
  }

  // The team as Employee Training has it, with one full bar of the
  // player's own work on their best-margin product for self-work.
  function teamOf(raw, config, market) {
    const { user } = raw;
    const team = EconomySnapshot.teamOf({ user, homeIncomeTax: raw.homeIncomeTax, companies: raw.companies,
      toolLog: raw.tools ? { owned: EmployeeAssignments.toolLogOf(user._id, raw.tools.rows, raw.tools.mine), complete: raw.tools.complete } : null });
    return EconomySnapshot.withSelfWork(team, user, config, market);
  }

  // New hands judged by more workers beside this one (EmployeeSummary's
  // shareJudging), each this same script, for as long as there are any left:
  // one after another they take a phone half a minute.
  const HELPERS = typeof Worker === 'function' ? EmployeeAssignments.plannerWorkers() - 1 : 0;
  // How many of them judged some, the last time.
  let helped = 0;
  function shareJudging(about, take, landed) {
    const crew = [], judged = new Set();
    helped = 0;
    try {
      for (let n = 0; n < HELPERS; n++) {
        const helper = new Worker(self.location.href);
        crew.push(helper);
        const more = () => { const i = take(); if (i == null) helper.terminate(); else helper.postMessage({ kind: 'summary:judge', i }); };
        helper.onmessage = ({ data }) => { if (data?.type === 'summary:judged') { helped = judged.add(helper).size; landed(data.i, data.value); more(); } };
        helper.onerror = e => { e.preventDefault?.(); helper.terminate(); };
        helper.postMessage({ kind: 'summary:judges', about });
        more();
      }
    } catch (error) { console.warn('[summary] judging new hands on one worker', error); }
    return () => { for (const helper of crew) helper.terminate(); };
  }
  // As such a helper: what the candidates are judged on.
  let judging = null;

  let current = null;
  // The team, prices and values of the last summary asked for: hands are
  // judged on them. `rerolls` follows the page's count; `team` takes a hand
  // dealt after the read (trainOf); `waiters` look again each time card values land.
  // `planned` settles once its plan is there; hurry() has it take the best so far.
  // `over` settles when a newer summary takes its place. `judging` counts the
  // hands being judged, and `tells` hear how far that is.
  let held = null;
  function summarise({ id, team: rawTeam, market: rawMarket, rerolls = 0, kept: plans = null, longer = false }) {
    current?.stop();
    held?.abandon();
    let live = true, plan = { running: true }, due = false, settled, hurried = !longer;
    const market = EmployeeSummary.marketOf(rawMarket), team = teamOf(rawTeam, rawMarket.config, market);
    const settings = EmployeeAssignments.sanitize(null).settings;
    const refuse = error => { if (live) { stop(); self.postMessage({ type: 'summary:error', id, error: error?.message || String(error) }); } };
    const waiters = new Set(), tells = new Set();
    let leave;
    const kept = { rerolls, team, waiters, tells, judging: 0, over: new Promise(resolve => { leave = resolve; }), planned: new Promise(resolve => { settled = resolve; }),
      hurry() { hurried = true; },
      // A newer summary takes over: what waits on this one is told so.
      abandon() { kept.gone = true; settled(); leave(); actions.stopJudging(); for (const look of [...waiters]) look(); } };
    const actions = EmployeeSummary.create({
      get team() { return kept.team; }, get market() { return market; }, get plan() { return plan; },
      taken: new Map(), cardSettings: () => settings, workerFactory: pricingHere, workers: 1,
      rank: kind => kind === 'feed' ? 0 : 1, rerolls: () => kept.rerolls,
      onPriced: () => { report(); for (const look of [...waiters]) look(); }, onKept: () => report(),
      shareJudging,
      onJudged: (done, of) => { for (const tell of tells) tell('hands', done, of); },
      // New hands on the bench, kept with the extension: given with each hand asked about, told back once more are judged.
      benchKept: EmployeeSummary.benchShelf({ read: () => kept.bench ?? null, write: o => { kept.bench = o; kept.benchTold = false; } }),
    });
    held = Object.assign(kept, { actions, market });
    function stop() {
      live = false;
      actions.dropPricing();
      settled();
      if (current?.stop === stop) current = null;
      // What was still being priced for a hand is asked for again.
      for (const look of [...waiters]) look();
    }
    // The summary as it stands, once per turn however many values landed in it.
    function report() {
      if (due || !live) return;
      due = true;
      later(() => {
        due = false;
        if (!live) return;
        try {
          const summary = actions.summary();
          self.postMessage({ type: 'summary', id, summary, steps: StepList.of({ actions, team: kept.team, plan, summary }), done: !summary.pending });
          if (!summary.pending) stop();
        } catch (error) { refuse(error); }
      });
    }
    current = { stop };
    report();
    // The longer search, on this one thread: a run each turn, so that what
    // the page asks meanwhile waits for one run at most, and before any
    // valuing, as its time runs out.
    function longerOver(snapshot) {
      return async ({ plan, wanted = null, ms = 0 }) => {
        // The quick search's memory is freed on a timer: before more is taken.
        await new Promise(resolve => setTimeout(resolve, 0));
        const session = EmployeePlanner.longerSession(snapshot), began = performance.now(), cut = () => !live || hurried;
        try {
          const found = await EmployeePlanner.searchLonger(plan, { wanted, more: () => !wanted && !cut() && performance.now() - began < ms,
            sessions: [(from, n, wanted) => new Promise((resolve, reject) => soon(() => {
              try { resolve(wanted ? session.takeUp(from, wanted) : cut() ? null : session.run(from, n)); } catch (error) { reject(error); }
            }))] });
          return { ...found, stopped: !live || !wanted && hurried };
        } finally { session.free(); }
      };
    }
    // The planner's search, as the site's Assignments tab asks for it; no plan when it cannot be made.
    later(async () => {
      if (!live) return;
      try {
        const prepared = EmployeeAssignments.snapshotOf(team, market, settings);
        const quick = prepared.errors.length ? null : EmployeePlanner.recommend(prepared.snapshot, {
          onProgress: partial => self.postMessage({ type: 'summary:progress', id, round: partial.search?.rounds ?? null, comparisons: partial.search?.candidates ?? null }) });
        // The page keeps the plans, as the texts storage would hold.
        const texts = new Map(Object.entries(plans || {}).filter(([, text]) => typeof text === 'string')), before = JSON.stringify([...texts]);
        const shelf = EmployeeKeptPlan.shelf(() => ({ getItem: key => texts.get(key) ?? null, setItem: (key, text) => texts.set(key, text), removeItem: key => texts.delete(key) }), team.userId);
        const result = quick && (await EmployeeKeptPlan.carryOn({ quick, snapshot: prepared.snapshot, items: EmployeeAssignments.toolItems(team, settings), shelf,
          setting: EmployeeKeptPlan.settingOf(settings), search: longerOver(prepared.snapshot), whole: !team.companies.some(x => x.rosterMissing), longer: !hurried,
          onStage: () => self.postMessage({ type: 'summary:progress', id, round: null, comparisons: null, longer: true }) })).plan;
        if (!live) return;
        if (JSON.stringify([...texts]) !== before) self.postMessage({ type: 'summary:kept', id, kept: Object.fromEntries(texts) });
        const named = companyId => { const entry = team.companies.find(x => x.company._id === companyId); return entry ? actions.companyName(entry.company) : null; };
        plan = result?.valid ? EmployeeAssignments.planBrief(result, prepared.snapshot, { horizon: settings.horizon, companyName: named,
          tiers: EmployeeAssignments.toolTiers(team, settings), range: EmployeeAssignments.runRange(team) }) : null;
      } catch (error) {
        console.warn('[summary] the planner failed', error);
        plan = null;
      }
      settled();
      report();
    });
  }

  // Once the trainings of `kept`'s team are valued with its plan: what a
  // reroll's energy earns otherwise goes by them. Who is worth keeping,
  // which takes far longer, changes nothing about a hand. Waited for once: a
  // hand dealt since then changes the team, and the next one doesn't wait
  // for everyone to be valued again.
  const valued = kept => new Promise(resolve => {
    const look = () => {
      if (!kept.gone && !kept.valued && !kept.actions.awaitingPlan()) {
        kept.actions.feedRows();
        if (kept.actions.feed.batch?.status === 'pending' && kept.actions.feed.jobs?.length) return;
      }
      kept.valued = true;
      kept.waiters.delete(look);
      resolve();
    };
    kept.waiters.add(look);
    look();
  });

  // Once hands can be judged on `kept`'s team, or it is gone: planned, a
  // search under way ending with the best it has, and valued.
  async function usable(kept, tell) {
    kept.hurry();
    tell('plan');
    await kept.planned;
    tell('values');
    await valued(kept);
  }

  // A paid hand judged (EmployeeSummary's handVerdict), in brief: for each
  // candidate who could be priced, where they are worth most, their value
  // there, and where they rank among new hands' best; and for the hand,
  // what to do, the bar and the next reroll's price. PP and money. A hand
  // dealt where nobody works waits for new hands to be judged by the plan
  // (benchReady), the first time for this team today. `tell(stage, done, of)`
  // hears what it waits for: 'plan', 'values', then 'hands' with how many of
  // those new hands' candidates are judged.
  async function handOf(data, tell) {
    const kept = held;
    if (!kept) return { error: 'Your employees have not been read yet.' };
    await usable(kept, tell);
    if (kept.gone) return AGAIN;
    tell('hands');
    kept.judging++;
    kept.tells.add(tell);
    try { return await judged(kept, data); } finally { kept.tells.delete(tell); kept.judging--; next(); }
  }
  const AGAIN = { error: 'Your employees were read again: judging this hand again.' };
  async function judged(kept, { company, slots, boost = 0, scoutKept = false, rerolls, benchKept }) {
    const { actions, team, market } = kept;
    if (Number.isFinite(rerolls)) kept.rerolls = rerolls;
    if (benchKept && typeof benchKept === 'object' && kept.benchTold !== false) kept.bench = benchKept;
    const entry = team.companies.find(x => x.company._id === company);
    if (!entry) return { error: "This company isn't among yours as last read." };
    if (entry.rosterMissing) return { error: "This company's employees didn't load." };
    const cands = (slots || []).map(EmployeeSummary.candFormOf);
    // A scouted hand's rerolls roll at the scout's Management only where Reroll all was seen to keep it.
    const management = boost > 0 && scoutKept ? EmployeeModel.CFG.recruiting.recruiterBoostLevels : 0;
    let v = actions.handVerdict(cands, entry, { management }), workers = null;
    if (v.pending) {
      await Promise.race([actions.benchReady(entry), kept.over]);
      if (kept.gone) return AGAIN;
      workers = 1 + helped;
      v = actions.handVerdict(cands, entry, { management });
    }
    const name = x => actions.companyName(x.company);
    const pp = market.ppValue;
    return {
      take: v.take, n: v.n ?? null, reachable: v.reachable, bench: !!v.bench,
      bar: v.fresh && v.reachable ? v.rank(v.run.bar) : null,
      best: v.best ? v.best.i : null,
      next: v.prices ? { pp: EmployeeSummary.nextPrice(v.prices), money: EmployeeSummary.nextPrice(v.prices) * pp } : null,
      over: v.run ? EmployeeSummary.overDays(v.run.empty) : '', management,
      cands: cands.map((c, i) => {
        const x = v.ready.find(r => r.i === i);
        if (!x || !v.fresh) return { i, missing: EmployeeSummary.candMissing(c) };
        return { i, rank: v.rank(x.s), clears: v.reachable ? x.s >= v.run.bar : null, total: x.p.v.total, money: x.p.v.total * pp,
          place: x.p.kind === 'here' && !x.p.once ? null : { kind: x.p.kind, company: name(x.p.entry), once: actions.onceText(x.p.once) || null, trade: x.p.trade?.name ?? null,
            ...(x.p.kind === 'bench' ? { with: x.p.emp?.name ?? null, stays: x.p.entry === entry, full: x.p.full } : {}) } };
      }),
      // With no slot left to hire into: whom the plan moves in here, or null when it disables the company.
      taker: v.take === 'noslot' ? actions.hirePlaces().find(p => p.entry === entry)?.without?.name ?? null : null,
      // How many workers judged the new hands it waited for; null when it waited for none.
      workers,
      // New hands judged since the page last kept them: to keep and give with the next hand.
      ...(kept.benchTold === false ? (kept.benchTold = true, { benchKept: kept.bench }) : {}),
    };
  }

  // A dealt hand priced as the site's Train tab prices it (EmployeeSummary's
  // handRows, the pricer's values with the plan's moves and tools, the
  // career simulation, handPick), on the team of the last summary, once it
  // is planned and valued. `tell` as handOf's, its last stage 'cards' with
  // how many of the careers are played. `employee`: their id; `offers`, `drawnAt`, `potential`,
  // `potentialMax` and `boosted` as the game's window has them, so a hand dealt after the
  // read is priced with the potential its draw spent. In brief: each card's
  // value (PP over the career, money, money a day over the working days
  // left), the card to take and why.
  async function trainOf(data, tell) {
    const started = performance.now();
    const h = held;
    if (!h) return { error: 'Your employees have not been read yet.' };
    await usable(h, tell);
    if (h.gone) return held && held !== h ? trainOf(data, tell) : { error: 'Your employees have not been read yet.' };
    tell('cards');
    const { actions, market } = h, pp = market.ppValue;
    const found = actions.findEmployee(data.employee);
    if (!found) return { error: "This employee isn't among yours as last read." };
    if (!EmployeeSummary.canAct(found.emp, found.entry)) {
      return { error: `${found.emp.name}'s company, ${actions.companyName(found.entry.company)}, is disabled, so they don't work, age, train or get paid there. Their hand waits: the game lets you pick a card once they're in a working company.` };
    }
    if (!(pp > 0)) return { error: "Prices didn't load, so nothing can be valued." };
    // The hand on the record as the window shows it: one dealt after the read changes the team.
    const fresh = EmployeeSummary.liveHand(found.emp, data);
    if (fresh !== found.emp) {
      h.team = { ...h.team, companies: h.team.companies.map(entry => entry !== found.entry ? entry
        : { ...entry, employees: entry.employees.map(emp => emp === found.emp ? fresh : emp) }) };
    }
    const emp = actions.findEmployee(data.employee).emp, hand = EmployeeSummary.pendingHand(emp);
    if (!hand) return { error: "This hand couldn't be read." };
    if (hand.missing) return { error: `${EmployeeSummary.plural(hand.missing, 'card')} in this hand ${hand.missing === 1 ? "isn't" : "aren't"} known to the tools yet.` };
    const who = EmployeeSummary.heldOf(emp);
    const rows = actions.handRows(emp, hand, { held: who });
    const job = actions.pricingJob(emp, rows.map(x => x.c));
    const key = JSON.stringify(['hand', job]);
    // The pricer's answer, once it lands (its batch is changed in place): ahead of the summary's own values.
    const batch = await new Promise(resolve => {
      const look = () => {
        const b = h.gone ? { status: 'fallback', reason: 'A newer read replaced this one.' } : actions.prepareCardPricing().request(key, [job], -1);
        if (b.status !== 'pending') { h.waiters.delete(look); resolve(b); }
      };
      h.waiters.add(look);
      look();
    });
    h.judging++;
    try { return await played(h, { emp, hand, who, rows, batch, started }, tell); } finally { h.judging--; next(); }
  }
  // Its cards priced: the careers played with each, and the card to take.
  async function played(h, { emp, hand, who, rows, batch, started }, tell) {
    const { actions, market } = h, pp = market.ppValue;
    actions.withQuotes(rows, batch);
    // The career simulation the Train tab runs on every dealt hand, where the team can be planned.
    let career = null, simMs = null;
    if (!h.gone) {
      const began = performance.now();
      let options = null;
      try {
        // Each card on the plan its price counts (EmployeeSummary.handCareer).
        const inputs = actions.handCareer(rows, emp._id);
        options = EmployeePlanner.careerOptions(inputs.snapshot, emp._id, hand.slots.map(slot => EmployeeSummary.slotCard(slot, hand.rarity, who)),
          { seed: EmployeeSummary.CAREER_SEED, start: 0, count: EmployeeSummary.CAREER_AUTO, energyValue: inputs.energyValue, arrangement: inputs.arrangement, plans: inputs.plans });
        const all = EmployeeSummary.CAREER_AUTO;
        let told = -Infinity;
        const outcome = await EmployeeCareer.run(options, { onProgress: p => {
          if (performance.now() - told < 100) return;
          told = performance.now();
          tell('cards', p.completed, all);
        } });
        if (!outcome.cancelled) {
          career = { stats: EmployeeModel.api.careerMerge(undefined, outcome.result), arms: options.arms.map(a => a.slot), armPlans: options.arms.map(a => a.plan ?? 0), running: false,
            arrangement: inputs.arrangement, cardParts: inputs.cardParts, planKeys: inputs.planKeys, arrangements: inputs.arrangements };
        }
      } catch (error) {
        console.warn('[summary] the career simulation failed', error);
      } finally { options?.career.free(); }
      simMs = performance.now() - began;
    }
    const pick = EmployeeSummary.handPick(rows, () => career);
    // The moves a card's figure counts, by name ([[who, where, stays]]), or
    // null when its outcomes take different ones (a Wild card's traits).
    // `stays`: they are there now, where the plan the values count would
    // move them away.
    const planMoves = x => {
      if (x.outcomes?.length > 1 && new Set(x.outcomes.map(o => o.plan?.key)).size > 1) return null;
      const moved = (x.outcomes?.length ? x.outcomes[0].plan : x.plan)?.changes || [];
      return moved.flatMap(([id, to]) => {
        const who = actions.findEmployee(id), where = h.team.companies.find(e => e.company._id === to)?.company;
        const stays = who?.entry.company._id === to;
        return who && where && (!stays || rows.counted) ? [[who.emp.name, actions.companyName(where), stays]] : [];
      });
    };
    const days = rows.days > 0 ? rows.days : null;
    // Each card's figure is the careers' once they are in, as on the Train tab.
    const card = x => {
      const f = pick.figures?.get(x), value = f ? f.value : null;
      return { slot: x.slot, card: x.c.card, title: EmployeeSummary.cardTitle(x.c), value,
        money: value == null ? null : value * pp, perDay: value == null || !days ? null : value * pp / days, careers: !!f?.careers, newPlan: !!f?.newPlan, onPlan: !!f?.onPlan, moves: f?.onPlan ? planMoves(x) : null,
        // Played in the plan's arrangement: its moves count where the pricer fell back.
        planned: !!(f?.careers && f.arrangement),
        random: (x.outcomes?.length || 0) > 1 || (x.spread?.length || 0) > 1, leftOut: x.leftOut ? EmployeeSummary.traitName(x.leftOut) : null,
        note: x.value == null ? x.note || null : null, idle: !!x.idle };
    };
    const to = pick.best ? EmployeeSummary.contractMove(pick.best, emp._id, actions.planTeam(), pick.figures.get(pick.best), actions.countedAt(emp._id)) : null;
    return {
      name: emp.name, rarity: hand.rarity, days, pricing: batch.status, reason: batch.status === 'done' ? null : batch.reason || null,
      cards: rows.map(card), best: pick.best ? pick.best.slot : null, closes: (pick.closes || []).map(x => x.slot), none: !!pick.none, unseen: !!pick.unseen,
      // Why the hand counts them where they work now (handRows, withQuotes): 'plan', 'closed', 'price' or null.
      kept: rows.kept || null,
      // What the values count when they go by a plan that turns companies on or off, as text.
      counted: EmployeeSummary.countedText(rows.counted, emp.name) || null,
      gamble: pick.gamble ? { worse: pick.gamble.worse, next: pick.next.slot } : null,
      unpriced: pick.best ? pick.unpriced.map(EmployeeSummary.traitName) : [],
      contract: pick.best?.c.card === 'longContract' ? { to: to ? actions.companyName(to) : null, days: EmployeeModel.CFG.cards.longContractDays } : null,
      careers: career ? career.stats.n : 0, ms: { sim: simMs, whole: performance.now() - started },
    };
  }

  // Tells the page how far the answer to `data` is.
  const teller = ({ kind, n }) => (stage, done = null, of = null) => self.postMessage({ type: `${kind}:progress`, n, stage, done, of });

  function answer(data) {
    if (data.kind === 'summary:stop') { current?.stop(); return; }
    if (data.kind === 'summary:judges') { judging = data.about; return; }
    if (data.kind === 'summary:judge') { self.postMessage({ type: 'summary:judged', i: data.i, value: EmployeeSummary.judgeDealt(judging, data.i) }); return; }
    if (data.kind === 'summary:hurry') { if (current) held.hurry(); return; }
    if (data.kind === 'summary:train') {
      trainOf(data, teller(data)).catch(error => ({ error: error?.message || String(error) }))
        .then(train => self.postMessage({ type: 'summary:train', n: data.n, train }));
      return;
    }
    if (data.kind === 'summary:hand') {
      handOf(data, teller(data)).catch(error => ({ error: error?.message || String(error) }))
        .then(hand => self.postMessage({ type: 'summary:hand', n: data.n, hand }));
      return;
    }
    if (data.kind === 'summary:tables') {
      self.postMessage({ type: 'summary:tables', priceSample: EmployeeCore.PRICE_TRADES.sample });
      return;
    }
    if (data.kind === 'summary:toolCodes') {
      self.postMessage({ type: 'summary:toolCodes', n: data.n, tools: (data.codes || []).filter(code => EmployeeModel.toolTypeOfCode(code)) });
      return;
    }
    try { summarise(data); } catch (error) { self.postMessage({ type: 'summary:error', id: data.id, error: error?.message || String(error) }); }
  }

  self.onmessage = event => {
    const data = event.data;
    if (typeof data?.kind !== 'string' || !data.kind.startsWith('summary')) { site(event); return; }
    EmployeeModel.ready.then(() => answer(data), error => self.postMessage({ type: ['summary:tables', 'summary:toolCodes', 'summary:hand', 'summary:train'].includes(data.kind) ? data.kind : 'summary:error', id: data.id, n: data.n,
      error: `Couldn't load the employee model: ${error.message || error}` }));
  };
})();
