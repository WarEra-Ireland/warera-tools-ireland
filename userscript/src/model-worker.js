/*
 *  MODEL WORKER
 *  The employee model beside the game: the site's own planner worker. The
 *  build says where it comes from: MODEL_WORKER, { model, start }, `model`
 *  the kind it runs ('WebAssembly') and start() what starts it, a worker or
 *  something that stands in for one (postMessage, onmessage, onerror,
 *  terminate, and onlost: see below). The game's page forbids WebAssembly,
 *  so the worker runs in the extension's frame, and start() gives the
 *  frame's stand-in for it.
 *
 *  Nothing starts until something is asked of it: the model takes a moment
 *  to start.
 *
 *  The worker takes the site's messages and answers as the site's does, so
 *  a view drives it as the site's pages drive theirs:
 *
 *    start()                            { version, ms, model }, once the model answers
 *    plan(snapshot, options, onProgress)        the plan; onProgress(plan so far)
 *    beginCards(generation, snapshot)   the roster the next card and keep jobs price
 *    cards(generation, job, index)      one employee's cards priced
 *    keep(generation, job, index)       one company's keep rows
 *    career(job, onProgress)            the careers simulated ({ result, arms, … }),
 *                                       or { cancelled: true }; onProgress(completed)
 *    cancelCareer()
 *    post(message, transfer), listen(fn)        the messages themselves
 *    stop()                             ends the worker; what was asked is refused
 *
 *  Beside the site's messages the worker takes the Employee Training
 *  summary's (summary-worker.js has them):
 *
 *    tables()                           what the page needs of the model's tables
 *                                       to fetch with: { priceSample }
 *    toolCodes(codes)                   which of the item codes are tools
 *    summary(raw, { onUpdate, onProgress, onKept })     the summary of a player's
 *                                       employees, from what EmployeeTeam fetched
 *                                       ({ team, market }); onUpdate(summary) each
 *                                       time more of it is known, onProgress({
 *                                       round, comparisons, longer }) as the planner
 *                                       searches. `raw.longer`: it then tries
 *                                       other ways for about 2 s. onKept(kept):
 *                                       the plans to give the next one as `raw.kept`
 *    hurry()                            the summary being worked out goes on with
 *                                       the best plan found so far
 *    stopSummary()                      gives up the summary being worked out
 *    hand({ company, slots, … }, { onProgress })
 *                                       a paid hand judged on the last summary's team,
 *                                       once it is planned; `benchKept`: the last
 *                                       answer's, kept; onProgress({ stage ('plan',
 *                                       'values', 'hands'), done, of })
 *    train({ employee, offers, … }, { onProgress })
 *                                       a dealt hand priced and picked from on it,
 *                                       as soon; onProgress's last stage is 'cards'
 *                                       (`done` of the `of` careers played)
 *
 *  and the fighting build search's (fighting-worker.js has them):
 *
 *    fighting(raw, { ms, own, onUpdate })       the brief of a search for a player's
 *                                       fighting build, from what FightingInputs
 *                                       fetched; it searches for `ms`, and
 *                                       onUpdate(brief) about once a second;
 *                                       `own`: the food and pill of the
 *                                       player's own build
 *    fightingOwn(own)                   the latest search's brief, the player's
 *                                       own build valued on another food or pill
 *    stopFighting()                     ends the search early, with what it found
 *
 *  The worker is told whenever the page is hidden or seen again: the
 *  search waits while the page is hidden, so a phone locked or a tab left
 *  in the background doesn't use up its time.
 *
 *  Each of them is a promise, refused with an Error when the worker cannot
 *  start, stops, or answers that the job failed. A card or keep job of a
 *  generation that beginCards has replaced is refused too: the worker
 *  drops those unanswered. So is a summary that a newer one has replaced.
 *  None is refused for taking long: on a locked phone the page and the
 *  worker stand still together, and go on when it is unlocked.
 *
 *  The stand-in may lose its worker without an error (the extension's frame,
 *  taken off the page, or dropped by a phone short of memory): it then
 *  calls onlost(). A new worker is started in its place and told again,
 *  in the order first sent, what the old one held (the roster card jobs
 *  are priced on, the last summary, the last search) and every question
 *  not yet answered. Those are answered as if nothing had happened, only
 *  later.
 */
const ModelWorker = (() => {
  const given = MODEL_WORKER;
  let worker = null, started = null, next = 1, restarts = 0;
  // What has been asked and not yet answered, by the key its answer carries.
  const asked = new Map();
  const listeners = new Set();
  // What a new worker would have to be told again, in the order sent: each
  // question not yet answered ({ message, key }), and what the worker holds
  // ({ message, holds }: the roster card jobs are priced on, the last
  // summary, the last search). A question whose answer the worker keeps
  // names what it holds once answered ({ keeps }).
  const told = [];

  function tell(message, { key = null, keeps = null, holds = null } = {}) {
    if (holds) forget(e => e.holds === holds);
    told.push({ message, key, keeps, holds });
    worker.postMessage(message);
  }
  function forget(which) {
    for (let i = told.length - 1; i >= 0; i--) if (which(told[i])) told.splice(i, 1);
  }

  function settle(key, value, error) {
    const job = asked.get(key);
    if (!job) return;
    asked.delete(key);
    const entry = told.find(e => e.key === key);
    if (entry?.keeps && !error) {
      forget(e => e.holds === entry.keeps);
      Object.assign(entry, { key: null, holds: entry.keeps });
    } else if (entry) told.splice(told.indexOf(entry), 1);
    if (error) job.reject(error); else job.resolve(value);
  }
  function refuseAll(error, only = () => true) {
    for (const [key, job] of [...asked]) if (only(job)) settle(key, null, error);
  }

  function receive(data) {
    for (const fn of listeners) fn(data);
    const type = data?.type;
    if (type === 'model:version') settle('version', data, data.error ? Error(data.error) : null);
    else if (type === 'progress') asked.get(`plan:${data.runId}`)?.onProgress?.(data.result);
    else if (type === 'done') settle(`plan:${data.runId}`, data.result);
    else if (type === 'career:progress') asked.get(`career:${data.id}`)?.onProgress?.(data.completed);
    else if (type === 'career:done') settle(`career:${data.id}`, data);
    else if (type === 'career:cancelled') settle(`career:${data.id}`, { cancelled: true });
    else if (type === 'career:error') settle(`career:${data.id}`, null, Error(data.error));
    else if (type === 'summary:tables') settle('tables', data, data.error ? Error(data.error) : null);
    else if (type === 'summary:toolCodes') settle(`toolCodes:${data.n}`, data.tools, data.error ? Error(data.error) : null);
    else if (type === 'summary:hand:progress' || type === 'summary:train:progress') asked.get(`${type.split(':')[1]}:${data.n}`)?.onProgress?.({ stage: data.stage, done: data.done, of: data.of });
    else if (type === 'summary:hand') settle(`hand:${data.n}`, data.hand, data.error ? Error(data.error) : null);
    else if (type === 'summary:train') settle(`train:${data.n}`, data.train, data.error ? Error(data.error) : null);
    else if (type === 'summary:kept') {
      asked.get(`summary:${data.id}`)?.onKept?.(data.kept);
      // A new worker, told this summary again, goes on from them too.
      for (const { message } of told) if (message.kind === 'summary' && message.id === data.id) message.kept = data.kept;
    }
    else if (type === 'summary:progress') asked.get(`summary:${data.id}`)?.onProgress?.(data);
    else if (type === 'summary') {
      asked.get(`summary:${data.id}`)?.onUpdate?.(data.summary, data.steps);
      if (data.done) settle(`summary:${data.id}`, data.summary);
    }
    else if (type === 'summary:error') settle(`summary:${data.id}`, null, Error(data.error));
    else if (type === 'fighting') {
      asked.get(`fighting:${data.id}`)?.onUpdate?.(data.brief);
      if (data.done) settle(`fighting:${data.id}`, data.brief);
    }
    else if (type === 'fighting:error') settle(`fighting:${data.id}`, null, Error(data.error));
    else if (type === 'fighting:own') settle(`fighting:own:${data.n}`, data.brief, data.error ? Error(data.error) : null);
    else if (type === undefined && data && 'generation' in data) settle(`job:${data.id}`, data.result);
  }

  function end(error) {
    worker?.terminate();
    worker = started = tabled = null;
    refuseAll(error);
    told.length = 0;
  }

  // Whether the page is seen. The worker is told when that changes, and
  // first thing when it starts.
  const seen = () => typeof document === 'undefined' || document.visibilityState !== 'hidden';
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', () => worker?.postMessage({ kind: 'fighting:seen', seen: seen() }));

  // Starts a worker and listens to it: only to the one running now.
  function launch() {
    const w = worker = given.start();
    if (!seen()) w.postMessage({ kind: 'fighting:seen', seen: false });
    w.onmessage = e => { if (worker === w) receive(e.data); };
    w.onerror = e => {
      e.preventDefault?.();
      if (worker === w) end(Error(`The model worker stopped: ${e.message || 'it could not be started'}`));
    };
    w.onlost = () => { if (worker === w) relaunch(); };
  }

  // The worker was lost: a new one is told what the old one held and was asked.
  function relaunch() {
    restarts++;
    try { worker.terminate(); } catch { /* gone already */ }
    launch();
    // What the old worker held is not told again when a newer one is on its way.
    const coming = new Set(told.filter(e => e.key && e.keeps).map(e => e.keeps));
    for (const entry of [...told]) {
      if (entry.cancelled) { settle(entry.key, { cancelled: true }); continue; }
      if (entry.holds && coming.has(entry.holds)) continue;
      worker.postMessage(entry.message);
      if (entry.stopped) worker.postMessage({ kind: 'fighting:stop' });
    }
  }

  function start() {
    if (started) return started;
    const began = performance.now();
    const starting = started = new Promise((resolve, reject) => {
      launch();
      asked.set('version', { resolve: data => resolve({ version: data.version, ms: performance.now() - began, model: given.model }), reject });
      tell({ kind: 'model:version' }, { key: 'version' });
    });
    // A worker that could not start is cleared away, so the next use tries again.
    starting.catch(error => { if (started === starting) end(error); });
    return starting;
  }

  // Sends `message` once the worker has started; the answer that carries `key` settles it.
  async function ask(key, message, more = {}) {
    await start();
    if (!worker) throw Error('The model worker was stopped.');
    return new Promise((resolve, reject) => {
      asked.set(key, { resolve, reject, ...more });
      tell(message, { key, keeps: more.keeps });
    });
  }

  function plan(snapshot, options = {}, onProgress = null) {
    const runId = next++;
    return ask(`plan:${runId}`, { runId, snapshot, options }, { onProgress });
  }

  async function beginCards(generation, snapshot) {
    await post({ kind: 'cards:begin', generation, snapshot });
    refuseAll(Error('A newer roster replaced the one this was asked of.'), job => job.generation !== undefined && job.generation !== generation);
  }
  function priced(kind, generation, job, index) {
    const id = next++;
    return ask(`job:${id}`, { kind, generation, id, index, job }, { generation });
  }

  function career(job, onProgress = null) {
    const id = next++;
    return ask(`career:${id}`, { ...job, kind: 'career', id }, { onProgress });
  }

  // The tables don't change while the worker lives: asked for once.
  let tabled = null;
  function tables() {
    if (!tabled) {
      const asking = tabled = ask('tables', { kind: 'summary:tables' }).then(({ priceSample }) => ({ priceSample }));
      asking.catch(() => { if (tabled === asking) tabled = null; });
    }
    return tabled;
  }

  // Which of `codes` are tools, by the model's own reader: the item codes that are.
  function toolCodes(codes) {
    const n = next++;
    return ask(`toolCodes:${n}`, { kind: 'summary:toolCodes', n, codes });
  }

  // The summary wanted now: the worker makes one at a time, and drops the
  // one it was making for a newer.
  let wanted = 0;
  const REPLACED = 'A newer summary replaced the one this was asked of.', GIVEN_UP = 'The summary was given up.';
  async function summary(raw, { onUpdate = null, onProgress = null, onKept = null } = {}) {
    const id = wanted = next++;
    await start();
    if (wanted !== id) throw Error(wanted ? REPLACED : GIVEN_UP);
    refuseAll(Error(REPLACED), job => job.summary);
    return ask(`summary:${id}`, { kind: 'summary', id, team: raw.team, market: raw.market, rerolls: raw.rerolls ?? 0, kept: raw.kept ?? null, longer: !!raw.longer },
      { summary: true, keeps: 'summary', onUpdate, onProgress, onKept });
  }
  function hurry() { worker?.postMessage({ kind: 'summary:hurry' }); }

  // A paid hand judged on the last summary's team (the worker's handOf):
  // `company` its id, `slots` the candidates as the game has them, `boost`
  // the hand's Recruiter boost, `scoutKept` whether rerolls keep one.
  function hand({ company, slots, boost = 0, scoutKept = false, rerolls = 0, benchKept = null }, { onProgress = null } = {}) {
    const n = next++;
    return ask(`hand:${n}`, { kind: 'summary:hand', n, company, slots, boost, scoutKept, rerolls, benchKept }, { onProgress });
  }
  // A dealt hand priced and picked from as the site's Train tab does it, on
  // the last summary's team (the worker's trainOf): `employee` their id, the
  // rest as the game's Train window has the hand.
  function train({ employee, offers, drawnAt = null, potential = null, potentialMax = null, boosted = null }, { onProgress = null } = {}) {
    const n = next++;
    return ask(`train:${n}`, { kind: 'summary:train', n, employee, offers, drawnAt, potential, potentialMax, boosted }, { onProgress });
  }
  function stopSummary() {
    wanted = 0;
    worker?.postMessage({ kind: 'summary:stop' });
    refuseAll(Error(GIVEN_UP), job => job.summary);
  }

  // The fighting build search wanted now: one at a time, as the summary.
  let fought = 0;
  const SEARCHED_AGAIN = 'A newer search replaced the one this was asked of.';
  async function fighting(raw, { ms = 15000, own = {}, onUpdate = null } = {}) {
    const id = fought = next++;
    await start();
    if (fought !== id) throw Error(SEARCHED_AGAIN);
    refuseAll(Error(SEARCHED_AGAIN), job => job.fighting);
    return ask(`fighting:${id}`, { kind: 'fighting', id, raw, ms, own }, { fighting: true, keeps: 'fighting', onUpdate });
  }
  // The latest search's brief with the player's own build valued again, on another food or pill.
  function fightingOwn(own) {
    const n = next++;
    return ask(`fighting:own:${n}`, { kind: 'fighting:own', n, own });
  }
  // Ends the search early: it answers with what it has found.
  function stopFighting() {
    for (const entry of told) if (entry.key?.startsWith('fighting:') && entry.message.kind === 'fighting') entry.stopped = true;
    worker?.postMessage({ kind: 'fighting:stop' });
  }

  function cancelCareer() {
    for (const entry of told) if (entry.key?.startsWith('career:')) entry.cancelled = true;
    worker?.postMessage({ kind: 'career:cancel' });
  }

  // A message sent on its own is told again to a new worker only when it
  // is the roster card jobs are priced on, and moves nothing it can't send twice.
  async function post(message, transfer = []) {
    await start();
    if (!worker) throw Error('The model worker was stopped.');
    if (message?.kind === 'cards:begin' && !transfer.length) tell(message, { holds: 'cards' });
    else worker.postMessage(message, transfer);
  }

  return {
    model: given.model, start, plan, beginCards, career, post, tables, toolCodes, summary, hurry, stopSummary, hand, train, fighting, fightingOwn, stopFighting,
    cards: (generation, job, index) => priced('cards', generation, job, index),
    keep: (generation, job, index) => priced('keep', generation, job, index),
    cancelCareer,
    listen(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    running: () => !!worker,
    // Whether nothing asked of the worker is still unanswered.
    idle: () => asked.size === 0,
    // How often a lost worker was started again.
    restarts: () => restarts,
    stop: () => end(Error('The model worker was stopped.')),
  };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = ModelWorker;
