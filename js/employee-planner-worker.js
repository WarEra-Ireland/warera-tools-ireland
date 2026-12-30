/* Runs EmployeePlanner.recommend, its longer search, card pricing, the keep
 * step, what trainings are worth, each company's best switch, new hands on
 * the bench, the answers to events and career simulations off the UI thread,
 * all in the employee model: recommend's search, cardSession's and
 * keepSession's module sessions, and careerOptions' `career` handle driven
 * a few transitions at a time by EmployeeCareer.run. The other scripts hold
 * no model logic, only what hands inputs to the module and the text of its
 * results. The Training page runs a career over several of these workers,
 * a share of the careers each, and merges their results.
 * The page passes the cache tags of its own figures.js, employee-traits.js,
 * employee-core.js, employee-planner.js and employee-career.js, and
 * model= for the employee model (glue, loader and .wasm share one tag), so
 * the worker always loads the same versions as the page. Messages wait for
 * the model to be ready, in the order they came. */
const params = new URL(self.location.href).searchParams;
const tag = name => params.get(name) || '';
importScripts(`figures.js?v=${tag('figures')}`, `wasm/employee_model.js?v=${tag('model')}`, `employee-model.js?v=${tag('model')}`, `employee-traits.js?v=${tag('traits')}`, `employee-core.js?v=${tag('core')}`, `employee-planner.js?v=${tag('planner')}`, `employee-career.js?v=${tag('career')}`);
const CARD_SUBJECT_BUDGET = 60000;
let cardGeneration = 0, session = null, cardSnapshot = null, keep = null;
// The workforce as it is now, when the snapshot has it as a plan leaves it:
// for a job with `today`, someone the plan leaves in a disabled company.
// Its sessions are made at the first such job.
let todaySnapshot = null, todaySession = null, todayKeep = null;
const cardsOver = today => today && todaySnapshot ? todaySession ??= EmployeePlanner.cardSession(todaySnapshot) : session;
const keepOver = today => today && todaySnapshot ? todayKeep ??= EmployeePlanner.keepSession(todaySnapshot) : keep ??= EmployeePlanner.keepSession(cardSnapshot);
// Whether the page should end this worker rather than give it another
// workforce (`spent` in its answers): a call broke off inside the model,
// whose tables may be half made since, or its memory, which never shrinks,
// has outgrown by half what its first workforce took (and SMALL_MEMORY).
const SMALL_MEMORY = 384 * 2 ** 20;
let broken = false, memoryLimit = Infinity;
const memoryUsed = () => EmployeeModel.memory?.buffer.byteLength || 0;
const reasonOf = error => { if (error.name === 'RuntimeError' || error.name === 'RangeError') broken = true; return error.message; };
const isSpent = () => broken || memoryUsed() > memoryLimit;
// One employee's cards per message. The page spreads a batch's employees
// over several workers and keeps the queue, so priorities and cancelling
// happen there, between employees.
function priceSubject({ subjectId, cards, options, today = false }) {
  let budget = CARD_SUBJECT_BUDGET, last = null;
  const quotes = [];
  for (const card of cards.length ? cards : [null]) {
    let result;
    try { result = cardsOver(today).price(subjectId, card ? [card] : [], { ...options, budget }); }
    catch (error) { result = { valid: false, reason: reasonOf(error) || 'Card projection failed.' }; }
    if (!result.valid) return result;
    budget -= result.projections || 0;
    quotes.push(...result.quotes);
    last = result;
  }
  return { ...last, quotes };
}
// One company's keep rows (the Training page's Keep or replace), in roster
// order: each employee's retention, then what their row reads, then the
// row. The session is made at the first keep job of a generation, from the
// card session's snapshot, and keeps each company's tables and coworker
// grid for its later passes, which the page sends back to this worker.
// With `into` (a company), the job is instead what each employee is worth
// kept where they are and moved into that company (a swap's two sides):
// [{ id, here, there }], each { stay, days } or { reason }.
function keepCompany({ employees, alt, energyValue, costs, day, into, today = false }) {
  try {
    const keep = keepOver(today);
    if (into) {
      const stay = (id, company) => { try { return keep.stayIn(id, company, alt); } catch (error) { return { reason: reasonOf(error) || String(error) }; } };
      return { valid: true, employees: employees.map(({ id, company }) => ({ id, here: stay(id, company), there: stay(id, into) })) };
    }
    return { valid: true, employees: employees.map(({ id, trainingValue, trainingApart }) => {
      const retention = keep.retention(id);
      if (!retention.valid) return { retention };
      for (const _ of keep.prepare(id));
      return { retention, row: keep.row(id, { alt, trainingValue, trainingApart, energyValue, costs, day }) };
    }) };
  } catch (error) { return { valid: false, reason: reasonOf(error) || 'The keep step failed.' }; }
}
let careerController = null, careerKept = null;
const CAREER_PROGRESS_MS = 250;
// The last career's options, kept by the page's revision: "Simulate more
// careers" runs further batches on them, so the module's caches carry over.
// With `apart` the result is each career by itself (EmployeeCareer.gather's).
function careerOptions(data) {
  if (data.revision != null && careerKept?.revision === data.revision) {
    const { seed, start, count } = data.options;
    return { ...careerKept.options, ...(seed !== undefined && { seed }), ...(start !== undefined && { start }), ...(count !== undefined && { count }) };
  }
  careerKept?.options.career.free();
  careerKept = null;
  const options = EmployeePlanner.careerOptions(data.snapshot, data.subjectId, data.hand, data.options);
  if (data.revision != null) careerKept = { revision: data.revision, options };
  return options;
}
async function forecast(data) {
  careerController?.abort();
  const controller = careerController = new AbortController();
  const started = performance.now();
  let reported = started;
  try {
    const options = careerOptions(data);
    const onProgress = p => {
      const now = performance.now();
      if (now - reported < CAREER_PROGRESS_MS || careerController !== controller) return;
      reported = now;
      self.postMessage({ type: 'career:progress', id: data.id, completed: p.completed });
    };
    const outcome = await EmployeeCareer.run(options, { apart: data.apart, signal: controller.signal, chunkSteps: 128, chunkMs: 8, onProgress });
    if (careerController !== controller) return;
    if (outcome.cancelled) { self.postMessage({ type: 'career:cancelled', id: data.id }); return; }
    self.postMessage({ type: 'career:done', id: data.id, result: outcome.result, arms: options.arms.map(a => a.slot), armPlans: options.arms.map(a => a.plan ?? 0),
      skipped: options.skipped, horizon: options.horizon, computeMs: performance.now() - started });
  } catch (error) {
    if (careerController === controller) self.postMessage({ type: 'career:error', id: data.id, error: error.message });
  }
}
// --- recommend over two workers ---
// The page may run a plan's search in one worker and its output-only
// comparison alongside in another, joined by a MessageChannel: the
// searching worker sends the comparison its terms once the search is done
// (`{ terms }`), and the other answers with the comparison
// (`{ comparison }`) or, at any time, `{ failed }`, after which the search
// makes the comparison itself (as it does with no port).
let compareLost = null;
function askAlongside(port) {
  let failed = false, waiting = null;
  const answer = comparison => { const resolve = waiting; waiting = null; resolve?.(comparison); };
  compareLost = () => { failed = true; answer(null); };
  port.onmessage = ({ data }) => { if (data.failed) compareLost(); else answer(data.comparison ?? null); };
  return terms => failed ? null : new Promise(resolve => { waiting = resolve; port.postMessage({ terms }); });
}
async function recommend({ runId, snapshot, port }) {
  const onProgress = partial => self.postMessage({ type: 'progress', runId, result: partial });
  let result;
  try {
    result = port ? await EmployeePlanner.recommendWith(snapshot, { onProgress }, askAlongside(port))
      : EmployeePlanner.recommend(snapshot, { onProgress });
  } catch (error) { result = { valid: false, errors: [error.message] }; }
  self.postMessage({ type: 'done', runId, result });
}
// A task's turn, so the terms can come in between rounds.
let turns = null;
const nextTurn = () => new Promise(resolve => {
  turns ??= new MessageChannel();
  turns.port1.onmessage = () => resolve();
  turns.port2.postMessage(null);
});
async function compareAlongside({ snapshot, port }) {
  let terms = null, arrived = null, search = null;
  port.onmessage = ({ data }) => { terms = data.terms; arrived?.(); };
  try {
    search = EmployeePlanner.outputOnlySearch(snapshot);
    // The search stops at the same input errors, and asks for nothing.
    if (!search) { port.postMessage({ failed: 'Invalid input.' }); return; }
    while (!terms && search.step()) await nextTurn();
    if (!terms) await new Promise(resolve => { arrived = resolve; });
    search.settle(terms);
    port.postMessage({ comparison: search.result() });
  } catch (error) { port.postMessage({ failed: error.message || String(error) }); }
  finally { search?.free(); }
}
// --- Searching longer ---
// A run each message (EmployeePlanner.longerSession). The first brings the
// snapshot; `plan` comes only when the run starts from another plan than the
// last one this worker was sent or found. With `wanted`, it takes up that
// plan instead of making a run.
let longer = null;
function lookLonger({ n, snapshot, plan, wanted }) {
  try {
    if (snapshot) { longer?.session.free(); longer = { session: EmployeePlanner.longerSession(snapshot), plan: null }; }
    if (plan) longer.plan = plan;
    const result = wanted ? longer.session.takeUp(longer.plan, wanted) : longer.session.run(longer.plan, n);
    if (result) longer.plan = result;
    self.postMessage({ type: 'longer', n, result });
  } catch (error) { self.postMessage({ type: 'longer', n, error: error.message || String(error) }); }
}
// What the next training is worth to everyone, over each of `snapshots`
// (EmployeePlanner.trainingOutlooks).
function outlooks({ runId, snapshots }) {
  try { self.postMessage({ type: 'outlooks', runId, outlooks: snapshots.map(s => EmployeePlanner.trainingOutlooks(s)) }); }
  catch (error) { self.postMessage({ type: 'outlooks', runId, error: error.message || String(error) }); }
}
// Each company's best switch on its own (EmployeePlanner.singleSwitches).
function switches({ snapshot }) {
  try { self.postMessage({ type: 'switches', result: EmployeePlanner.singleSwitches(snapshot) }); }
  catch (error) { self.postMessage({ type: 'switches', error: error.message || String(error) }); }
}
// --- New hands on the bench judged ---
// EmployeeSummary's `judges`: the first message brings what they are judged
// on and, by address, the scripts that judge. Without a plan to weigh them
// against, this worker makes it.
let bench = null;
function judgeBench({ kind, scripts, about, i, rec }) {
  try {
    if (kind === 'bench') {
      if (typeof EmployeeSummary === 'undefined') importScripts(...scripts);
      bench = about;
      bench.bench ??= EmployeeSummary.benchPlan(bench.team, bench.market, bench.settings, bench.now);
      self.postMessage({ type: 'bench', bench: bench.bench });
    } else self.postMessage({ type: 'bench:judged', i, value: rec ? EmployeeSummary.judgeTyped(bench, rec) : EmployeeSummary.judgeDealt(bench, i) });
  } catch (error) { self.postMessage({ type: kind, i, error: error.message || String(error) }); }
}
// --- Events' answers ---
// What each answer to each of `asks` ({ event, work }) is worth: `event` as
// EventValues takes it, `work` as EmployeeSummary's eventWork gives it, with
// the `prices` of items by code. `scripts`: what weighs them, by address.
function weighEvents({ scripts, prices, asks }) {
  if (typeof EventValues === 'undefined') importScripts(...scripts);
  const sessions = new Map();
  asks.forEach(({ event, work: { from, records, ...work } }, i) => {
    let answer;
    try {
      if (!sessions.has(from)) sessions.set(from, EmployeePlanner.keepSession(from));
      answer = EventValues.price(event, { ...work, session: sessions.get(from), record: id => records[id] ?? null, price: code => prices[code] ?? null, now: Date.now() });
    } catch (error) { answer = { error: error.message || String(error) }; }
    self.postMessage({ type: 'event', i, answer });
  });
  for (const session of sessions.values()) session.free();
}
function handle(data) {
  if (data.kind === 'model:version') { self.postMessage({ type: 'model:version', version: EmployeeModel.version, tag: EmployeeModel.tag }); return; }
  if (data.kind === 'compare') { compareAlongside(data); return; }
  if (data.kind === 'compare:lost') { compareLost?.(); return; }
  if (data.kind === 'longer') { lookLonger(data); return; }
  if (data.kind === 'outlooks') { outlooks(data); return; }
  if (data.kind === 'switches') { switches(data); return; }
  if (data.kind === 'bench' || data.kind === 'bench:judge') { judgeBench(data); return; }
  if (data.kind === 'events') { weighEvents(data); return; }
  if (data.kind === 'career:cancel') { careerController?.abort(); return; }
  if (data.kind === 'career') { forecast(data); return; }
  if (data.kind === 'cards:begin') {
    cardGeneration = data.generation;
    if (session && memoryLimit === Infinity) memoryLimit = Math.max(SMALL_MEMORY, 1.5 * memoryUsed());
    // The last generation's sessions hold the module's caches: free them now,
    // and let go of them first, so none is used should a step below fail.
    const old = [session, keep, todaySession, todayKeep];
    session = keep = todaySession = todayKeep = null;
    cardSnapshot = data.snapshot;
    todaySnapshot = data.today || null;
    try {
      for (const s of old) s?.free();
      session = EmployeePlanner.cardSession(data.snapshot);
    } catch (error) { reasonOf(error); throw error; }
    return;
  }
  if (data.kind === 'cards' || data.kind === 'keep') {
    if (data.generation !== cardGeneration) return;
    self.postMessage({ generation: data.generation, id: data.id, index: data.index, result: data.kind === 'keep' ? keepCompany(data.job) : priceSubject(data.job), spent: isSpent() });
    return;
  }
  recommend(data);
}
// What each message gets back if the model never loads.
function failed(data, error) {
  const message = `Couldn't load the employee model: ${error.message || error}`;
  if (data.kind === 'model:version') self.postMessage({ type: 'model:version', error: message });
  else if (data.kind === 'longer') self.postMessage({ type: 'longer', n: data.n, error: message });
  else if (data.kind === 'outlooks') self.postMessage({ type: 'outlooks', runId: data.runId, error: message });
  else if (data.kind === 'switches') self.postMessage({ type: 'switches', error: message });
  else if (data.kind === 'bench' || data.kind === 'bench:judge') self.postMessage({ type: data.kind, error: message });
  else if (data.kind === 'events') data.asks.forEach((_, i) => self.postMessage({ type: 'event', i, answer: { error: message } }));
  else if (data.kind === 'career') self.postMessage({ type: 'career:error', id: data.id, error: message });
  else if (data.kind === 'cards' || data.kind === 'keep') self.postMessage({ generation: data.generation, id: data.id, index: data.index, result: { valid: false, reason: message }, spent: true });
  else if (data.kind === 'compare') data.port.postMessage({ failed: message });
  else if (data.kind === undefined) self.postMessage({ type: 'done', runId: data.runId, result: { valid: false, errors: [message] } });
}
self.onmessage = ({ data }) => { EmployeeModel.ready.then(() => handle(data), error => failed(data, error)); };
