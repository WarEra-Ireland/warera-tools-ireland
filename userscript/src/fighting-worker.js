/*
 *  THE FIGHTING BUILD SEARCH, IN THE MODEL WORKER
 *  The site's Fighting Build Optimiser values a player's companies with
 *  the employee model, and the game's page has none: so the page only
 *  fetches (FightingInputs) and this worker does the rest with the site's
 *  own modules. It freezes what was fetched into a snapshot
 *  (FightingSnapshot.buildSnapshot), keeps the player's skills where they
 *  are, as the site's page does on a fresh load, and values the build they
 *  fight with today. Then it plans the companies they may run as Employee
 *  Training's planner would (EconomyPlans), values the build again, and
 *  searches (FightingSearch.search, one seed) a round at a time until the
 *  time given is up. What it found is told in brief (FightingBrief) as it
 *  goes.
 *
 *  The time given is counted only while the search runs. A locked phone
 *  goes on with the worker slowed or stood still while the clock runs on,
 *  so the search waits while the page is hidden (the page says when), and
 *  no stretch from one round's start to the next counts for more than
 *  STEP_MOST: a worker stood still while the page is seen loses that much
 *  of the time, not all of it.
 *
 *  Messages, beside the ones before it:
 *    { kind: 'fighting', id, raw, ms, own }
 *        `raw`: FightingInputs.load's answer; `ms`: how long to search;
 *        `own`: the food and pill of the player's own build
 *        (FightingBrief.own's).
 *        → { type: 'fighting', id, brief, done } first with the player's
 *          own build alone, again with the companies planned, then
 *          about once a second as the search goes,
 *          done with the last
 *        → { type: 'fighting:error', id, error } when it cannot be made
 *    { kind: 'fighting:own', n, own }
 *        values the player's own build again with another food or pill,
 *        against the latest search, running or ended, once its companies
 *        are planned
 *        → { type: 'fighting:own', n, brief }, or with `error` when there
 *          is no search to value it against
 *    { kind: 'fighting:stop' }   ends the search; what it found is told, done
 *    { kind: 'fighting:seen', seen }   whether the page is seen: a search
 *        waits while it is not, and goes on when it is
 *  A newer search takes the place of one still running.
 */
(() => {
  const before = self.onmessage;
  // How often the brief is told while the search runs, in milliseconds.
  const TELL_EVERY = 1000;
  // The most one round and the wait before the next count against the time
  // given, in milliseconds. A round takes a few milliseconds on a desktop
  // and a few tens on a phone; anything longer is the worker held still.
  const STEP_MOST = 250;
  // The search running, and the latest one's snapshot, own build and finds: kept after it ends.
  let current = null, kept = null;
  // Whether the page is seen: a search waits while it is not.
  let seen = true;

  const briefOf = (state) => FightingBrief.of(state.snapshot, state.mine, state.found);

  function run({ id, raw, ms = 15000, own = {} }) {
    // What was asked of the search before while it planned is answered by this one.
    const asked = current?.asked || [];
    current?.drop();
    let live = true, ending = false, waiting = false, depth = 0, told = 0, spent = 0, last = 0;
    // A search that waited goes on from now: the time it waited is not counted.
    const wake = () => { if (waiting) { waiting = false; last = Date.now(); setTimeout(round, 0); } };
    const job = current = {
      // The revaluations waiting for the plan; null once it is made.
      asked,
      drop() { live = false; if (current === job) current = null; },
      end() { ending = true; wake(); },
      seen: wake,
    };
    const refuse = (error) => { if (live) { job.drop(); self.postMessage({ type: 'fighting:error', id, error: error?.message || String(error) }); } };
    let state, base;
    const answer = () => { job.asked = null; asked.forEach(revalue); };
    const tell = (done) => {
      told = Date.now();
      self.postMessage({ type: 'fighting', id, brief: briefOf(state), done });
      if (done) job.drop();
    };
    try {
      base = FightingSnapshot.buildSnapshot(raw);
      const snapshot = FightingSnapshot.withSettings(base, { skillLocks: FightingBrief.currentLocks(base) });
      state = kept = { snapshot, mine: FightingBrief.own(snapshot, own), own, found: null };
      tell(false);
    } catch (error) { refuse(error); answer(); return; }
    // The plan takes a second or more, so the build is told before it is made.
    function plan() {
      if (!live) return;
      try {
        const count = FightingCore.companiesNow(base);
        if (count) {
          state.snapshot = FightingSnapshot.withSettings(EconomyPlans.here(base, [count]), { skillLocks: state.snapshot.settings.skillLocks });
          state.mine = FightingBrief.own(state.snapshot, state.own);
          tell(false);
        }
        answer();
      } catch (error) { refuse(error); answer(); return; }
      last = Date.now();
      setTimeout(round, 0);
    }
    // One round, then a turn for whatever message arrived meanwhile.
    function round() {
      if (!live) return;
      try {
        const now = Date.now();
        spent += Math.min(Math.max(now - last, 0), STEP_MOST);
        last = now;
        if (ending || spent >= ms) { tell(true); return; }
        if (!seen) { waiting = true; return; }
        // What a round found is only worked into picks when it is read, so a round that is not told costs nothing more.
        state.found = FightingSearch.search(state.snapshot, { seed: 1, depth: ++depth, checkpoint: state.found?.checkpoint || null });
        // A search that can find nothing says why at once.
        if (state.found.infeasible.length) { tell(true); return; }
        if (Date.now() - told >= TELL_EVERY) tell(false);
        setTimeout(round, 0);
      } catch (error) { refuse(error); }
    }
    setTimeout(plan, 0);
  }

  function revalue(question) {
    if (current?.asked) { current.asked.push(question); return; }
    const { n, own } = question;
    try {
      if (!kept) throw new Error('There is no search to value your build against.');
      kept.own = own;
      kept.mine = FightingBrief.own(kept.snapshot, own);
      self.postMessage({ type: 'fighting:own', n, brief: briefOf(kept) });
    } catch (error) { self.postMessage({ type: 'fighting:own', n, error: error?.message || String(error) }); }
  }

  self.onmessage = event => {
    const data = event.data;
    if (typeof data?.kind !== 'string' || !data.kind.startsWith('fighting')) { before(event); return; }
    // Each waits for the model as a search does, so all are taken in the
    // order sent: a stop or a revaluation sent just after a search, to a
    // worker whose model is still loading, comes after that search.
    if (data.kind === 'fighting:stop') { EmployeeModel.ready.then(() => current?.end(), () => {}); return; }
    if (data.kind === 'fighting:seen') { EmployeeModel.ready.then(() => { seen = data.seen; if (seen) current?.seen(); }, () => {}); return; }
    if (data.kind === 'fighting:own') { EmployeeModel.ready.then(() => revalue(data), () => revalue(data)); return; }
    EmployeeModel.ready.then(() => run(data), error => self.postMessage({ type: 'fighting:error', id: data.id,
      error: `Couldn't load the employee model: ${error.message || error}` }));
  };
})();
