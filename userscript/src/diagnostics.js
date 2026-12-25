/*
 *  DIAGNOSTICS
 *  What the game's page lets the script do, and what it has seen of the
 *  game's data: whether WebAssembly runs here, whether the extension's
 *  frame and the tools' server answer, whether the employee model's worker
 *  starts and plans as it should, how long the Employee Training summary took, which
 *  of the player's bars are on the page, and which of the game's procedures
 *  have passed by. The report carries counts and names only, so it can be copied into
 *  a bug report. A second report sketches the page's markup (PageSketch),
 *  for placing a tool on it.
 */
const DiagnosticsView = (() => {
  // How far the page had loaded when the script started: `loading` is in
  // time to hear the game's first requests.
  const STARTED = document.readyState;
  // The smallest WebAssembly module: its header alone.
  const WASM = [0, 97, 115, 109, 1, 0, 0, 0];
  const CSS = `
    .dg textarea { width: 100%; height: 320px; padding: 8px; resize: vertical; font: .75rem/1.45 ui-monospace, monospace; color: inherit;
      background: var(--field); border: 1px solid var(--line); border-radius: 6px; }
    .dg button { margin-top: 8px; padding: 2px 10px; }
  `;

  const outcome = (run) => run().then(() => 'runs', e => `blocked (${e?.name || 'error'}: ${String(e?.message || e).slice(0, 90)})`);
  const wasmHere = () => outcome(() => WebAssembly.compile(new Uint8Array(WASM)));

  const server = () => fetch(`${WORKER_BASE}/healthz`, { signal: AbortSignal.timeout(8000) })
    .then(res => `answers ${res.status}`, e => `no answer (${e?.name || 'error'})`);

  // Settles once the page has been seen for `ms`: a locked phone stops the
  // page's timers and the worker alike, and when it is unlocked the time it
  // was locked is not time the worker took to answer. { done, cancel }.
  function seenFor(ms) {
    let tick = null;
    const done = new Promise(resolve => {
      let seen = 0, last = performance.now();
      tick = setInterval(() => {
        const now = performance.now(), gap = now - last;
        last = now;
        // A tick long overdue comes after the page stood still.
        if (document.visibilityState === 'visible' && gap < 2000) seen += gap;
        if (seen >= ms) { clearInterval(tick); resolve(); }
      }, 500);
    });
    return { done, cancel: () => clearInterval(tick) };
  }

  // The employee model's worker: whether it starts, how long that took, and
  // whether it plans the self-check's roster as the build's model did. It
  // is started for the check and stopped after it, unless something else
  // had it running already or has asked it for something meanwhile.
  async function modelWorker() {
    const kept = ModelWorker.running(), ms = (t) => `${Math.round(t)} ms`;
    const late = seenFor(60000);
    const check = (async () => {
      const { version, ms: startup, model } = await ModelWorker.start();
      const began = performance.now();
      const figure = ModelCheck.figure(await ModelWorker.plan(ModelCheck.roster()));
      const restarts = ModelWorker.restarts();
      return `${kept ? 'already running' : `started in ${ms(startup)}`} (employee model ${version}, ${model})${restarts ? ` · started again ${restarts}× after losing it` : ''}`
        + ` · self-check plan in ${ms(performance.now() - began)}: `
        + (figure === MODEL_CHECK_EXPECTED ? 'the expected answer' : `NOT the expected answer (${figure}, expected ${MODEL_CHECK_EXPECTED})`);
    })();
    try {
      return await Promise.race([check, late.done.then(() => 'no answer in 60 s of the page being seen')]);
    } catch (e) {
      return `failed (${String(e?.message || e).slice(0, 160)})`;
    } finally {
      late.cancel();
      if (!kept && ModelWorker.idle()) ModelWorker.stop();
    }
  }

  // What a kept answer holds, as counts and yes/no. A count the answer
  // doesn't carry reads `none`.
  function gameData() {
    const mark = (v) => v ? 'yes' : 'no';
    const player = GameData.get('user.getMe');
    const inventory = (name, label) => {
      const inv = GameData.get(name), held = (k) => inv?.items?.basics?.[k] ?? 'none';
      return `  ${label}: ${inv ? `seen (weapons ${inv.items?.weapons?.length ?? 'none'}, equipments ${inv.items?.equipments?.length ?? 'none'}, ` +
        `scraps ${held('scraps')}, case1 ${held('case1')}, case2 ${held('case2')})` : 'not seen'}`;
    };
    const records = ['inventory.getById', 'inventory.getMyInventory'].flatMap(name => GameData.get(name)?.items ? [GameData.get(name).items] : [])
      .flatMap(items => [...(items.weapons || []), ...(items.equipments || [])]);
    const ids = new Set(records.map(r => r._id)), tiles = ItemTiles.all();
    return [
      `  item tiles on this page: ${tiles.length} drawn, ${tiles.filter(t => ids.has(t.id)).length} of items in the inventory, ${ItemTiles.marks()} marked`,
      `  user.getMe: ${player ? `seen (country ${mark(player.country)}, username ${mark(player.username)}, equipment ${mark(player.equipment)})`
        : Player.fromBefore() ? 'not seen on this page: the player is the one kept from an earlier page' : 'not seen'}`,
      `  inventory.equippedItems: ${GameData.get('inventory.equippedItems') ? 'seen' : 'not seen'} · ${Player.equipped().size} items equipped`,
      inventory('inventory.getById', 'inventory.getById, the player\'s own'),
      inventory('inventory.getMyInventory', 'inventory.getMyInventory'),
    ];
  }

  // The items the script knows the player holds, for the page sketch.
  function heldRecords() {
    const kinds = [['weapons', 'weapon'], ['equipments', 'equipment']];
    return ['inventory.getById', 'inventory.getMyInventory'].flatMap(name => {
      const items = GameData.get(name)?.items;
      return items ? kinds.flatMap(([list, kind]) => (items[list] || []).map(r => ({ _id: r._id, code: r.code, kind }))) : [];
    });
  }

  async function report() {
    const world = Bridge.pageLink ? `apart from the page, which the extension's script in it reads (${Bridge.pageLink.report()})`
      : `apart from the page${Bridge.handOver ? '' : ', with no way to hand it a function'}`;
    const [wasm, healthz, extension] = await Promise.all([wasmHere(), server(), Bridge.extension.report()]);
    // After the others, so its times are its own.
    const model = await modelWorker();
    const seen = [...GameData.seen()].sort((a, b) => a[0].localeCompare(b[0]));
    return [
      `Irish tools ${SCRIPT_VERSION} · ${Bridge.extension.name} · running ${world}`,
      `Page: ${location.pathname} · started while the page was ${STARTED}`,
      `Extension: ${extension}`,
      `Tools server: ${healthz}`,
      `WebAssembly in the script: ${wasm}`,
      `Model worker: ${model}`,
      `Employee Training: ${TrainingView.timing()}`,
      `Fighting Build: ${FightingView.timing()}`,
      `Bars of the player's on this page: ${BarMarks.report()}`,
      `Battle Intel: ${BattleIntel.report()}`,
      `Craft window: ${CraftWindow.report()}`,
      `Recruit window: ${CandidateCards.report()} · ${HireMarks.report()}`,
      `Train window: ${TrainWindow.report()} · ${TrainMarks.report()}`,
      `Guide: ${Guide.report()}`,
      `Listening to the game: ${GameData.isListening() ? 'yes' : 'no'}`,
      'Game data kept:', ...gameData(),
      `Procedures the game has called (${seen.length}):`, ...seen.map(([name, n]) => `  ${name} ×${n}`),
    ].join('\n');
  }

  let el = null;
  async function run() {
    const out = el.querySelector('textarea');
    out.value = 'Checking…';
    out.value = await report();
  }

  return {
    name: 'diagnostics', title: 'Diagnostics', css: CSS,
    mount(node) {
      el = node;
      el.innerHTML = '<div class="dg"><textarea readonly spellcheck="false" aria-label="Diagnostics report"></textarea><button type="button" class="key" data-copy>Copy</button> <button type="button" class="key" data-again>Check again</button> <button type="button" class="key" data-sketch>Sketch this page</button></div>';
      el.addEventListener('click', async e => {
        if (e.target.closest('[data-again]')) return run();
        if (e.target.closest('[data-sketch]')) { el.querySelector('textarea').value = PageSketch.of({ records: heldRecords() }); return; }
        const copy = e.target.closest('[data-copy]');
        if (!copy) return;
        const out = el.querySelector('textarea');
        try { await navigator.clipboard.writeText(out.value); } catch { out.select(); document.execCommand('copy'); }
        copy.textContent = 'Copied';
        setTimeout(() => { copy.textContent = 'Copy'; }, 1500);
      });
    },
    shown: run,
  };
})();
