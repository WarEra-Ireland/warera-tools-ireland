/* Deterministic paired-career engine. Every card in the live hand, plus
 * taking nothing, is one arm; each sampled career runs every arm on the same
 * random numbers, so differences between arms carry little sampling noise.
 *
 * The engine and its rules run in the employee model (wasm/src/career.rs):
 * `options` come from EmployeePlanner.careerOptions, whose `career` handle
 * holds the subject's company, the hand and the caches. This file keeps the
 * EmployeeCareer API over it: `batch` runs the module a few transitions per
 * step, so `run` keeps its chunking, progress and cancel. The page merges
 * and compares the workers' results with the module's careerMerge and
 * careerCompare directly.
 *
 * Batches merged from several workers can differ from one worker's in their
 * last digits. `run` with `apart` gives each career by itself instead, and
 * `gather` adds them up as the module adds up a batch, to the last digit. */
const EmployeeCareer = (() => {
  // Transitions the module runs per step of the generator.
  const STEP = 64;

  // Yields { completed } as it goes; returns { start, n, mean, m2,
  // curve, decisions, candidates, transitions, rerolls, projections, pools }.
  function* batch({ career, seed, start = 0, count }) {
    if (!career) throw Error('Career options come from EmployeePlanner.careerOptions.');
    const run = career.batch(seed, start, count);
    try {
      for (;;) {
        const finished = run.step(STEP);
        if (finished) return run.result();
        yield run.progress();
      }
    } finally { run.free(); }
  }

  // The same careers one by one: yields { completed } after each, returns
  // [{ totals, curve }], its profit by arm and cumulative by day.
  function* singles({ career, seed, start = 0, count }) {
    if (!career) throw Error('Career options come from EmployeePlanner.careerOptions.');
    const careers = [];
    while (careers.length < count) {
      const run = career.batch(seed, start + careers.length, 1);
      try {
        while (!run.step(STEP));
        const { mean, curve } = run.result();
        careers.push({ totals: mean, curve });
      } finally { run.free(); }
      yield { completed: careers.length };
    }
    return careers;
  }

  // Consecutive careers (singles') as the one batch they make: { n, mean,
  // m2, curve }, by the module's own running sums in the same order.
  function gather(careers) {
    const arms = careers[0].totals.length, days = careers[0].curve[0].length;
    const mean = new Array(arms).fill(0), m2 = mean.map(() => new Array(arms).fill(0)), curve = mean.map(() => new Array(days).fill(0));
    careers.forEach(({ totals, curve: paths }, k) => {
      const before = totals.map((x, i) => x - mean[i]);
      for (let i = 0; i < arms; i++) mean[i] += before[i] / (k + 1);
      for (let i = 0; i < arms; i++) {
        for (let j = 0; j < arms; j++) m2[i][j] += before[i] * (totals[j] - mean[j]);
        for (let d = 0; d < days; d++) curve[i][d] += paths[i][d];
      }
    });
    return { n: careers.length, mean, m2, curve };
  }

  async function run(options, { apart = false, signal, chunkSteps = 128, chunkMs = 8, yieldTask = () => new Promise(resolve => setTimeout(resolve, 0)), onProgress = () => {} } = {}) {
    const iterator = apart ? singles(options) : batch(options);
    let progress;
    try {
      for (;;) {
        if (signal?.aborted) return { cancelled: true };
        const started = performance.now();
        for (let i = 0; i < chunkSteps; i++) {
          const next = iterator.next();
          if (next.done) return { cancelled: false, result: next.value };
          progress = next.value;
          if (performance.now() - started >= chunkMs) break;
        }
        onProgress(progress);
        await yieldTask();
      }
    } finally { iterator.return(); }
  }
  return { batch, run, gather };
})();
if (typeof module !== 'undefined') module.exports = EmployeeCareer;
