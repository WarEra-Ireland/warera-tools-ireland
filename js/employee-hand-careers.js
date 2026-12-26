/*
 *  EMPLOYEE HAND CAREERS  (the employee model and its workers; no DOM)
 *  Every dealt hand of the loaded player, priced and played out: the
 *  pricer's values with the plan's moves and tools, then a career
 *  simulation of each card (EmployeeSummary's handPick reads both). The
 *  hand on screen comes first; the others follow in training order, so
 *  stepping through employees finds their choice already made.
 *
 *  create(host): the host says what is loaded, read whenever it is needed:
 *    actions            EmployeeSummary.create's
 *    team, market, plan, taken, cardSettings(), workerFactory()   as there
 *    screen             the employee on screen: { pick (their id), hand
 *                       (EmployeeSummary.pendingHand, or null), … }, with
 *                       what the hand's cards read of them (heldOf)
 *    inputsFor(emp, entry)   the same for another employee, less pick and hand
 *    model()            the employee on screen as the rules read them,
 *                       { employee, context }
 *    rank(kind)         the pricer's priority for the 'selected' hand and
 *                       the other 'hands'
 *    shown()            whether a page with the hands is open (left out: yes)
 *    onChange()         the hand on screen has new careers, or their run
 *                       started, ended or failed
 *    onPreview()        a hand's preview may have changed
 *    onProgress(job)    the run on screen has done more careers
 */
const EmployeeHandCareers = (() => {
  const node = typeof module !== 'undefined' && typeof require === 'function';
  const Summary = node ? require('./employee-summary.js') : EmployeeSummary;
  const Career = node ? require('./employee-career.js') : EmployeeCareer;
  const model = () => (typeof EmployeeModel !== 'undefined' ? EmployeeModel : require('./employee-model.js')).api;
  const { objectId, pendingHand, CAREER_SEED, CAREER_AUTO } = Summary;

  const CAREER_FIRST = 64;
  // Past 4, workers redo too much of each other's work to gain.
  const CAREER_WORKERS = Math.max(2, Math.min(4, ((typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4) - 1));
  // The automatic run's: as many as price the cards, so one on a device with
  // two cores, and one where the browser reports 2 GB of memory or less.
  const autoWorkers = () => {
    const { hardwareConcurrency = 2, deviceMemory = Infinity } = globalThis.navigator || {};
    return deviceMemory <= 2 ? 1 : Math.max(1, Math.min(4, hardwareConcurrency - 1));
  };
  // A worker that says nothing for this many looks in a row (a minute of
  // the page's own time; it reports about four times a second) is given up.
  const LOOK_MS = 5000, SILENT_LOOKS = 12;

  function create(host) {
    const { actions } = host;
    const { findEmployee, actionEmployees, prepareCardPricing, pricingJob, plannedTools, careerArrangement, careerInputs, handRows, withQuotes, handCareer, feedRows, benched, awaitingPlan, loadKey } = actions;
    // The cards in a hand's slots; null for one that couldn't be read.
    const cardsOf = screen => (screen.hand?.slots || []).map(slot => Summary.slotCard(slot, screen.hand.rarity));

    // --- Prices ---
    let lastPriced = null;
    let selectedKey = null;
    // Puts the hands' jobs, and the feed's and the keep step's, where host.rank() now has them.
    function rank() {
      const cardPricer = actions.pricer;
      if (!cardPricer) return;
      actions.rankValues();
      for (const key of prefetchKeys) if (key !== selectedKey) cardPricer.reprioritize(key, host.rank('hands'));
      if (selectedKey) cardPricer.reprioritize(selectedKey, host.rank('selected'));
    }
    function selectedPricing(cards) {
      const { screen } = host, found = findEmployee(screen.pick);
      if (screen.hand?.missing) return { status: 'fallback', reason: 'The hand has a card this tool doesn\'t know. Reload to fetch it again.' };
      if (!cards.length) return { status: 'fallback', reason: 'No hand dealt.' };
      if (awaitingPlan()) { prefetch(); return { status: 'pending' }; }
      const pricer = prepareCardPricing();
      const job = pricingJob(found.emp, cards), key = JSON.stringify(['hand', job]);
      // The hand left behind goes back in line with the others (or last).
      if (selectedKey && selectedKey !== key) pricer.reprioritize(selectedKey, prefetchKeys.includes(selectedKey) ? host.rank('hands') : 9);
      selectedKey = key;
      const batch = pricer.request(selectedKey, [job], host.rank('selected'));
      prefetch();
      return batch;
    }
    // Every other dealt hand, queued behind the selected one in training
    // order, those of people the plan moves into a disabled company last. The batch keys match selectedPricing's, which then reuses them.
    let prefetched = null, prefetchKeys = [];
    const previews = new Map();
    function prefetch() {
      const { plan } = host;
      // Hands queued for an older plan would be priced without its tools.
      if (plan?.running && actions.pricer) {
        for (const key of prefetchKeys) if (key !== selectedKey) actions.pricer.cancel(key);
        prefetchKeys = []; prefetched = null;
        previews.clear();
      }
      // Without prices nothing can be priced (and there are no contexts).
      // Careers wait for the plan too: they are played out where it puts people.
      if (!host.team || !host.market?.ppValue || host.taken.size || plan?.running) { stopAutoCareers(); return; }
      const pricer = prepareCardPricing();
      const wanted = JSON.stringify([actions.revision, pricer.generation, plannedTools(), careerArrangement()]);
      if (prefetched === wanted) return;
      prefetched = wanted;
      previews.clear();
      const order = new Map(feedRows().filter(r => r.kind === 'train').map((r, i) => [r.emp._id, i]));
      const keys = [], careers = [];
      for (const { emp, entry } of actionEmployees()
        .sort((a, b) => benched(a.emp._id) - benched(b.emp._id) || (order.get(a.emp._id) ?? Infinity) - (order.get(b.emp._id) ?? Infinity))) {
        const screen = { ...host.inputsFor(emp, entry), pick: emp._id, hand: pendingHand(emp) };
        if (!screen.hand || screen.hand.missing) continue;
        const cards = cardsOf(screen), job = pricingJob(emp, cards.filter(Boolean));
        keys.push(JSON.stringify(['hand', job]));
        const batch = pricer.request(keys.at(-1), [job], host.rank('hands'));
        const revision = careerRevision(screen);
        previews.set(emp._id, { batch, revision });
        careers.push({ revision, subjectId: emp._id, emp, dealt: screen.hand, batch, hand: cards });
      }
      // The hand on screen first.
      const { pick } = host.screen;
      queueAutoCareers(careers.sort((a, b) => (b.subjectId === pick) - (a.subjectId === pick)));
      // Hands priced for an older plan are dropped.
      for (const key of prefetchKeys) if (!keys.includes(key)) pricer.cancel(key);
      prefetchKeys = keys;
    }

    /**
     * The hand on screen, each slot's card with its value and, for traits
     * rolled on gain, the outcomes (EmployeeSummary's handRows), then the
     * pricer's values with the plan's moves and tools. The rows also carry
     * `shown`, the pricer's batch whose values they have.
     */
    function priced() {
      const { screen } = host;
      const rows = handRows(findEmployee(screen.pick).emp, screen.hand, { model: host.model(), held: screen });
      const cards = rows.map(x => x.c);
      const batch = selectedPricing(cards);
      // While a newer valuation of this same hand runs (the assignment plan
      // landed and moved tools), the last one stays on screen, so the cards
      // and the pick don't flick back to current-company values.
      const handKey = JSON.stringify([loadKey(), screen.pick, cards]);
      if (batch.status === 'done') lastPriced = { key: handKey, batch };
      const shown = batch.status === 'pending' && lastPriced?.key === handKey ? lastPriced.batch : batch;
      withQuotes(rows, batch, shown);
      rows.shown = shown;
      return rows;
    }

    /* --- Career simulation ---
     * Every card in the hand, and taking nothing,
     * played out over sampled careers in planner workers: each card's figure
     * once they are in. Each run adds three times the careers already done
     * (with no limit: each halves the sampling range), split over
     * CAREER_WORKERS workers by pair (careers are paired by number, so the
     * split doesn't change them) and merged in order into one estimate. A
     * finished run's workers are kept for the next run on the same revision,
     * which reuses each worker's simulation caches; a cancel, an error or a
     * new revision ends them. */
    let careerJob = null, careerSeq = 0;
    const previewChanged = () => { if (previews.size) host.onPreview(); };
    const careerRevision = (screen = host.screen) => JSON.stringify([screen, objectId(host.team), objectId(host.market), host.cardSettings(), host.taken.size, careerArrangement(), actions.planKey]);
    function stopCareer(job) {
      for (const worker of job?.workers || []) worker.terminate();
      if (job) { job.workers = null; job.running = false; }
    }
    /** Runs careers for the hand on screen: the first ones, or three times as many more. */
    function start() {
      const { screen } = host;
      const revision = careerRevision();
      const previous = current();
      const done = previous?.stats?.n || 0;
      const count = done ? done * 3 : CAREER_FIRST;
      const kept = previous && !previous.running ? previous.workers : null;
      if (kept) previous.workers = null; else stopCareer(careerJob);
      // Consecutive pairs per worker, in order.
      const size = Math.ceil(count / CAREER_WORKERS);
      const parts = Array.from({ length: Math.ceil(count / size) }, (_, k) => ({ start: done + k * size, count: Math.min(size, count - k * size), completed: 0, result: null, ms: 0 }));
      const job = careerJob = { ...previous, revision, id: ++careerSeq, start: done, count, completed: 0, parts, running: true, error: null, workers: [] };
      const fail = message => { if (careerJob !== job || !job.running) return; job.error = message; stopCareer(job); host.onChange(); previewChanged(); };
      try {
        // Where the cards are played: the last run's, or the hand's as priced.
        const spec = previous?.spec || careerSpec(priced(), screen.pick);
        if (!spec) throw Error('The cards are still being valued.');
        const { snapshot, energyValue, arrangement, plans } = spec;
        Object.assign(job, careerFields(spec));
        parts.forEach((part, k) => {
          const worker = kept?.[k] || host.workerFactory();
          job.workers.push(worker);
          worker.onmessage = ({ data }) => {
            if (careerJob !== job || data.id !== job.id) return;
            if (data.type === 'career:progress') {
              part.completed = data.completed;
              job.completed = parts.reduce((sum, p) => sum + p.completed, 0);
              host.onProgress(job);
            } else if (data.type === 'career:done') {
              Object.assign(part, { result: data.result, completed: part.count, ms: data.computeMs });
              if (parts.some(p => !p.result)) return;
              job.stats = parts.reduce((stats, p) => model().careerMerge(stats, p.result), job.stats);
              const wall = Math.max(...parts.map(p => p.ms));
              Object.assign(job, { arms: data.arms, armPlans: data.armPlans, completed: count, msPerCareer: wall / count });
              job.running = false;
              host.onChange();
              previewChanged();
            } else if (data.type === 'career:error') fail(data.error || 'The simulation failed.');
          };
          worker.onerror = event => fail(event.message || 'The simulation worker failed.');
          worker.postMessage({ kind: 'career', id: job.id, revision, subjectId: screen.pick, hand: cardsOf(screen),
            snapshot, options: { seed: CAREER_SEED, start: part.start, count: part.count, energyValue, arrangement, plans } });
        });
        // Workers the last run had beyond this one's parts.
        for (const worker of kept?.slice(parts.length) || []) worker.terminate();
      } catch (error) { job.error = error.message; stopCareer(job); }
      host.onChange();
      previewChanged();
    }
    /** Ends the run on screen, keeping the careers done before it. */
    function cancel() { stopCareer(careerJob); host.onChange(); previewChanged(); }

    // A priced hand's careers (EmployeeSummary's handCareer: each card on
    // its own plan), or null while its prices are still coming.
    function careerSpec(rows, subjectId, inputs) {
      if (rows.pricing?.status === 'pending' || rows.provisional) return null;
      return handCareer(rows, subjectId, inputs);
    }
    // What a career job keeps of its spec, for handFigures.
    const careerFields = spec => ({ spec, arrangement: spec.arrangement, cardParts: spec.cardParts, planKeys: spec.planKeys, arrangements: spec.arrangements });

    /* --- Dealt hands, simulated ---
     * Every dealt hand is played out over CAREER_AUTO careers as soon as it
     * can be: one hand at a time, shared out over workers of their own, the
     * hand on screen first, each once its prices are in (they say on which
     * plan each card is played). Nothing shows before the hand's careers are
     * all in, and they add up as one worker's would (EmployeeCareer.gather).
     * The part of a worker that fails, or stops answering, is played
     * once more on another. A result is start()'s first run made early: the
     * panel shows it, the pick follows it (EmployeeSummary.handPick), and more
     * careers add to it. Results are kept by the hand's revision. */
    const autoCareers = { done: new Map(), queue: [], running: null, workers: [], watch: null, shared: null, seq: 0 };
    // The careers a hand had when another employee was selected, more than its
    // automatic run once start() has added to them, by the
    // hand's revision: going back finds them, and the next run adds to them.
    const keptCareers = new Map();
    function keepCareer(job) {
      if (!job?.stats) return;
      const { stats, arms, armPlans, msPerCareer, spec, arrangement, cardParts, planKeys, arrangements } = job;
      keptCareers.set(job.revision, { stats, arms, armPlans, msPerCareer, spec, arrangement, cardParts, planKeys, arrangements });
    }
    // A hand's careers by its revision: the run from here, then the kept ones,
    // then its automatic run.
    const careerOf = revision => careerJob?.revision === revision ? careerJob : keptCareers.get(revision) || autoCareers.done.get(revision);
    function endAutoWorkers() {
      clearInterval(autoCareers.watch);
      for (const slot of autoCareers.workers) slot.worker.terminate();
      autoCareers.workers = [];
    }
    function stopAutoCareers() {
      endAutoWorkers();
      Object.assign(autoCareers, { queue: [], running: null, shared: null });
    }
    // `hands`: [{ revision, subjectId, emp, dealt (pendingHand's), batch (its
    // prices), hand (cardsOf's) }] in the order to run them.
    function queueAutoCareers(hands) {
      const wanted = new Set(hands.map(h => h.revision));
      for (const key of autoCareers.done.keys()) if (!wanted.has(key)) autoCareers.done.delete(key);
      for (const key of keptCareers.keys()) if (!wanted.has(key)) keptCareers.delete(key);
      if (autoCareers.running && !wanted.has(autoCareers.running.revision)) { endAutoWorkers(); autoCareers.running = null; }
      autoCareers.queue = hands.filter(h => !autoCareers.done.has(h.revision) && h.revision !== autoCareers.running?.revision);
      autoCareers.shared = null;
      next();
    }
    // The hand on screen goes to the front of the line.
    function hastenAutoCareer(revision) {
      const at = autoCareers.queue.findIndex(h => h.revision === revision);
      if (at > 0) autoCareers.queue.unshift(...autoCareers.queue.splice(at, 1));
    }
    const autoCareerPending = revision => autoCareers.running?.revision === revision || autoCareers.queue.some(h => h.revision === revision);
    /** Plays out the next dealt hand whose prices are in; to call when prices land. */
    function next() {
      if (autoCareers.running) return;
      // They wait while no page shows them (next() is called again).
      if (host.shown && !host.shown()) { endAutoWorkers(); return; }
      // Nothing left: the workers go, and their memory with them.
      if (!autoCareers.queue.length) { endAutoWorkers(); return; }
      // The next hand waits for its prices (next() is called again).
      if (autoCareers.queue[0].batch.status === 'pending') return;
      // The snapshot, energy and arrangement every hand of this line shares.
      if (!autoCareers.shared) {
        try {
          autoCareers.shared = careerInputs();
        } catch (error) {
          // No hand of this line can be played: each says why.
          for (const h of autoCareers.queue.splice(0)) autoCareers.done.set(h.revision, { error: error.message });
          if (careerJob?.revision !== careerRevision() && autoCareers.done.has(careerRevision())) host.onChange();
          previewChanged();
          return;
        }
      }
      const run = autoCareers.running = { ...autoCareers.queue.shift(), id: ++autoCareers.seq };
      let spec;
      try {
        spec = careerSpec(withQuotes(handRows(run.emp, run.dealt), run.batch), run.subjectId, autoCareers.shared) || { error: 'The cards are still being valued.' };
      } catch (error) { spec = { error: error.message }; }
      const settle = result => {
        if (autoCareers.running !== run) return;
        clearInterval(autoCareers.watch);
        autoCareers.done.set(run.revision, result);
        autoCareers.running = null;
        // The hand on screen takes it up, unless a run started here has it.
        if (run.revision === careerRevision() && careerJob?.revision !== run.revision) host.onChange();
        previewChanged();
        next();
      };
      if (spec.error) settle({ error: spec.error }); else playOut(run, spec, settle);
    }
    // Plays out `run`'s careers on the line's workers, consecutive ones on
    // each, and settles it with them all, or with the error that a part's
    // second worker met too.
    function playOut(run, spec, settle) {
      const live = () => autoCareers.running === run;
      const start = () => { const slot = { worker: host.workerFactory(), part: null, silent: 0 }; autoCareers.workers.push(slot); return slot; };
      // The line's first hand starts them. One lost on the way isn't replaced
      // while others are left: they do its part.
      if (!autoCareers.workers.length) {
        try { for (let n = autoWorkers(); n > 0; n--) start(); }
        catch (error) { if (!autoCareers.workers.length) { settle({ error: error.message }); return; } }
      }
      const pool = autoCareers.workers, size = Math.ceil(CAREER_AUTO / pool.length);
      const parts = Array.from({ length: Math.ceil(CAREER_AUTO / size) }, (_, k) => ({ start: k * size, count: Math.min(size, CAREER_AUTO - k * size), lost: false, careers: null, ms: 0 }));
      const waiting = [...parts];
      function give(slot) {
        const part = slot.part = waiting.shift() || null;
        if (!part) return;
        slot.silent = 0;
        slot.worker.onmessage = ({ data }) => {
          if (!live() || data.id !== run.id || slot.part !== part) return;
          slot.silent = 0;
          if (data.type === 'career:done') {
            Object.assign(part, { careers: data.result, ms: data.computeMs });
            slot.part = null;
            if (parts.some(p => !p.careers)) { give(slot); return; }
            settle({ stats: Career.gather(parts.flatMap(p => p.careers)), arms: data.arms, armPlans: data.armPlans,
              computeMs: parts.reduce((ms, p) => ms + p.ms, 0), ...careerFields(spec) });
          } else if (data.type === 'career:error') lose(slot, data.error || 'The simulation failed.');
        };
        slot.worker.onerror = event => lose(slot, event.message || 'The simulation worker failed.');
        slot.worker.onmessageerror = () => lose(slot, 'The simulation worker returned an unreadable result.');
        try {
          // By revision, so the worker frees each hand's simulation when the next arrives.
          slot.worker.postMessage({ kind: 'career', id: run.id, revision: run.revision, subjectId: run.subjectId, hand: run.hand, snapshot: spec.snapshot, apart: true,
            options: { seed: CAREER_SEED, start: part.start, count: part.count, energyValue: spec.energyValue, arrangement: spec.arrangement, plans: spec.plans } });
        } catch (error) { lose(slot, error.message); }
      }
      function lose(slot, error) {
        const { part } = slot, at = pool.indexOf(slot);
        if (at < 0) return;
        slot.worker.terminate();
        pool.splice(at, 1);
        // Between hands, or done with its part: the others carry on.
        if (!live() || !part) return;
        if (part.lost) { endAutoWorkers(); settle({ error }); return; }
        part.lost = true;
        waiting.push(part);
        try {
          const free = pool.length ? pool.find(s => !s.part) : start();
          if (free) give(free);
        } catch (failure) { settle({ error: failure.message }); }
      }
      clearInterval(autoCareers.watch);
      autoCareers.watch = setInterval(() => {
        for (const slot of [...pool]) if (slot.part && ++slot.silent >= SILENT_LOOKS) lose(slot, 'The simulation stopped answering.');
      }, LOOK_MS);
      for (const slot of [...pool]) if (live() && !slot.part) give(slot);
    }

    // --- The hand on screen ---
    /** The simulation of the hand on screen: the one run from here, or the
     * dealt hand's automatic run, which becomes it, its `error` when it
     * failed. Null without either. */
    function current() {
      const revision = careerRevision();
      if (careerJob?.revision === revision) return careerJob;
      const done = careerOf(revision);
      if (!done?.stats && !done?.error) return null;
      stopCareer(careerJob);
      keepCareer(careerJob);
      // `computeMs` is all its workers' time together; the next run splits over CAREER_WORKERS.
      const n = done.stats?.n || 0;
      return careerJob = { revision, id: ++careerSeq, start: 0, count: n, completed: n, parts: [], running: false, error: null, workers: null,
        ...(n ? { msPerCareer: done.computeMs / n / CAREER_WORKERS } : {}), ...done };
    }
    /** Whether the hand on screen waits for its first careers. */
    const waiting = () => !current()?.stats && (autoCareerPending(careerRevision()) || (careerJob?.revision === careerRevision() && !!careerJob.running));
    /** Follows the hand on screen: another hand, or a change to this one's
     * inputs, ends its run (the careers done are kept for coming back). */
    function follow() {
      const revision = careerRevision();
      if (careerJob && careerJob.revision !== revision) { stopCareer(careerJob); keepCareer(careerJob); careerJob = null; }
      hastenAutoCareer(revision);
    }
    /** What a dealt hand's preview reads: the very quotes and careers it has
     * on screen, { batch, career, pending }, or null while it isn't queued. */
    function preview(id) {
      const p = previews.get(id);
      if (!p) return null;
      const career = careerOf(p.revision);
      return { batch: p.batch, career: career?.stats ? career : null, pending: !!(career?.running || autoCareerPending(p.revision)) };
    }

    return { rank, prefetch, priced, start, cancel, next, current, waiting, follow, preview };
  }

  return { create };
})();
if (typeof module !== 'undefined') module.exports = EmployeeHandCareers;
