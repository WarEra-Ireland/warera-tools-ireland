/*
 *  EMPLOYEE TRAINING, IN THE GAME
 *  The Dashboard's Employee Training card beside the game's company pages:
 *  the profit there is to gain and where it comes from, energy and today's
 *  trainings as meters, and Next actions with the planner's steps, each a
 *  link to the full tool. It is the site's own summary
 *  (EmployeeSummary), drawn by TrainingCard.
 *
 *  The game's page has no employee model, so this view only fetches, as
 *  the site's Employee Training does (EmployeeTeam, through the tools'
 *  server, for the player the game says is playing), and the model worker
 *  makes the summary of what was fetched (ModelWorker.summary). Nothing is
 *  fetched or worked out until the view is shown. While a newer summary is
 *  worked out, the last whole one stays on screen.
 */
const TrainingView = (() => {
  // A summary older than this is read again when the view is next shown.
  const STALE_MS = 10 * 60 * 1000;
  // What is done, in order, to have a summary: reading, then the worker's passes (the summary's `pending`).
  const STAGES = ['player', 'companies', 'employees', 'plan', 'values', 'keep'];
  const STAGE_TEXT = { player: 'Finding you', companies: 'Reading your companies', employees: 'Reading your employees',
                       plan: 'Planning assignments', values: 'Valuing trainings', keep: 'Checking who to keep' };
  const CSS = `
    .tv-bar { display: flex; align-items: center; gap: 8px; min-height: 22px; padding: 0 4px; font-size: .75rem; color: var(--muted); }
    .tv-bar button { margin-left: auto; padding: 0 8px; }
    .tv-steps { display: flex; gap: 3px; padding: 0 4px; }
    .tv-steps i { flex: 1; height: 6px; border-radius: 99px; background: rgb(0 0 0 / .5); overflow: hidden; }
    .tv-steps i.done { background: ${GameLook.bar('green')}; }
    .tv-steps i.on b { display: block; width: 45%; height: 100%; border-radius: 99px; background: ${GameLook.bar('green')}; animation: tv-slide 1s ease-in-out infinite alternate; }
    @keyframes tv-slide { from { transform: translateX(0); } to { transform: translateX(122%); } }
    @media (prefers-reduced-motion: reduce) { .tv-steps i.on b { animation: none; width: 100%; opacity: .5; } }
  `;

  const esc = escapeHtml;
  const clock = (at) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

  let el = null, visible = false, loadToken = 0, error = '';
  // The last whole summary with whose it is and when it was read, and the one being worked out.
  let whole = null, coming = null;
  // The team the worker was last given: { at (when it was read), username }.
  let given = null;
  // Whose summary is on screen, being read or failed to read.
  let asked = null;
  // While reading or working out: { stage, note }.
  let busy = null;
  // Whether a hand in one of the game's windows waits for the summary: the planner then makes its quick search only.
  let hurried = false;
  // How long the last summary took, in milliseconds: reading, then until the planner's steps, then until whole.
  let timing = null;

  // --- Reading and working out ---

  // What Employee Training reads about the player, as its own loading does, with nothing beside it.
  async function read(username, step) {
    const user = await EmployeeTeam.player(username, step);
    const companies = await EmployeeTeam.companies(user, step);
    const tools = ToolHistory.read(user._id);
    const staff = await EmployeeTeam.staff(companies, step);
    const incomeTax = await EmployeeTeam.incomeTaxes(user, staff.regions);
    return { user, homeIncomeTax: incomeTax[user.country], companies: EmployeeTeam.entries(companies, staff, incomeTax), tools: await tools };
  }

  async function load({ hurry = false } = {}) {
    hurried = hurry;
    const token = ++loadToken, began = performance.now(), mine = () => token === loadToken;
    const at = (stage, note = '') => { if (mine()) { busy = { stage, note }; render(); } };
    const username = asked = Player.me().username;
    error = '';
    coming = null;
    if (whole?.username !== username) whole = null;
    at('player');
    try {
      const step = (n, state, info) => { if (state === 'active') at(STAGES[n - 1], info?.count || ''); };
      // The worker starts while the player is looked up: it holds the tables the rest is fetched with.
      const tables = await ModelWorker.tables();
      const [team, market] = await Promise.all([read(username, step), EmployeeTeam.market({ sample: tables.priceSample })]);
      if (!mine()) return;
      const readAt = Date.now(), readMs = performance.now() - began;
      let planned = null;
      at('plan');
      // The better plans the planner found on earlier reads, kept with the extension.
      const plans = `kept-plans:${team.user._id}`;
      given = { at: readAt, username };
      // The hands rerolled today make the next reroll dearer.
      const last = await ModelWorker.summary({ team, market, rerolls: HireMarks.rerollsToday(), kept: Bridge.get(plans, null), longer: !hurried }, {
        onKept: kept => Bridge.set(plans, kept),
        onProgress: p => at('plan', p.longer ? 'trying other ways' : p.round ? `round ${p.round}` : ''),
        onUpdate: (s, steps) => {
          if (!mine()) return;
          // While the first summary grows the list grows with it; a newer one replaces it once it is whole.
          if (!s.pending || !whole) Guide.take(steps);
          if (s.pending !== 'plan') planned ??= performance.now() - began;
          coming = { summary: s, at: readAt, username };
          at(s.pending || 'keep');
        },
      });
      if (!mine()) return;
      whole = { summary: last, at: readAt, username };
      timing = { read: readMs, planned: planned ?? performance.now() - began, whole: performance.now() - began };
    } catch (e) {
      if (!mine()) return;
      error = e.message || String(e);
      if (given && given.at !== whole?.at) given = null;
    }
    coming = null;
    busy = null;
    render();
  }

  // --- Drawing ---

  function render() {
    if (!el || !visible) return;
    const who = Player.gate();
    if (who.wait) { el.innerHTML = `<p class="note">${esc(who.wait)}</p>`; return; }
    if (!who.ok) { el.innerHTML = `<p class="note">${esc(who.message)}</p>`; return; }
    // The player the game says is playing may be another than the one kept from an earlier page.
    if (asked !== Player.me().username || (!whole && !busy && !error)) { load(); return; }
    // The last whole summary stays until the newer one is whole; with none yet, the one being worked out shows as it grows.
    const shown = whole || coming;
    const stage = busy ? STAGES.indexOf(busy.stage) : -1;
    const steps = busy ? `<div class="tv-steps" role="progressbar" aria-valuemin="0" aria-valuemax="${STAGES.length}" aria-valuenow="${stage}" aria-valuetext="${esc(STAGE_TEXT[busy.stage])}">${
      STAGES.map((_, i) => `<i class="${i < stage ? 'done' : i === stage ? 'on' : ''}">${i === stage ? '<b></b>' : ''}</i>`).join('')}</div>` : '';
    const status = busy ? `${STAGE_TEXT[busy.stage]}${busy.note ? ` · ${esc(busy.note)}` : ''}…` : error ? `<span class="warn">${esc(error)}</span>` : `Read at ${clock(whole.at)}`;
    el.innerHTML = `<div class="tv-bar"><span role="status">${status}</span>
        <button type="button" class="key" data-refresh ${busy ? 'disabled' : ''} title="Read your employees again">${error && !shown ? 'Try again' : '↻'}</button></div>
      ${steps}${shown ? TrainingCard.card(shown.summary, Guide.listHtml()) : ''}`;
  }

  // The view waits for the game to load the player and the alliance to answer, and follows who they are.
  GameData.onChange(names => { if (names.includes('user.getMe')) render(); });
  Player.onGate(render);
  Guide.onChange(render);
  // Something was done that changes what the rest is worth: read again, the last list staying meanwhile.
  // One still being worked out is given up for it.
  Guide.onStale(() => { if (Player.gate().ok && (whole || coming)) load({ hurry: true }); });

  const api = {
    name: 'training', title: 'Employee Training', css: `${CSS}${TrainingCard.CSS}${Guide.css}`,
    // The full tool, for the player the game says is playing.
    get href() { return `#training${Player.me()?.username ? `?u=${encodeURIComponent(Player.me().username)}` : ''}`; },
    mount(node) {
      el = node;
      el.addEventListener('click', e => { if (Guide.press(e)) return; if (e.target.closest('[data-refresh]') && !busy) load(); });
    },
    shown() {
      visible = true;
      if (whole && !busy && Player.gate().ok && Date.now() - whole.at > STALE_MS) load();
      else render();
    },
    hidden() { visible = false; },
    /** When the employees of the player playing were last read for a whole summary, or null. */
    readAt: () => whole && whole.username === Player.me()?.username ? whole.at : null,
    /** When the team the worker has for the player playing was read, or null: hands are judged on it before its summary is whole. */
    teamAt: () => given && given.username === Player.me()?.username ? given.at : null,
    /** Why the last read or summary failed, or null. */
    failed: () => error || null,
    /** For a hand in one of the game's windows: { error } when there is no team to judge it on and none is being read, or null. */
    unread: () => error && !busy && !api.teamAt() ? { error: `your employees couldn't be read: ${error}` } : null,
    /** And what it waits for (HandBar.progress's `at`): what the worker said, `at`, else what reading is at, else `then`, its own stage. */
    waitsAt: (at, then) => at ?? (busy ? { stage: busy.stage } : api.teamAt() ? { stage: then } : null),
    /** Reads the employees (and works out the summary) unless that is under way or fresh: for the hire marks. */
    ensure() {
      if (busy) { hurried = true; ModelWorker.hurry(); return; }
      if (!Player.gate().ok) return;
      if (!whole || whole.username !== Player.me().username || Date.now() - whole.at > STALE_MS) load({ hurry: true });
    },
    /** How long the last summary took to read, to plan and to finish, in words; for the diagnostics. */
    timing: () => !timing ? 'not worked out on this page yet'
      : `read in ${(timing.read / 1000).toFixed(1)} s, planned ${((timing.planned - timing.read) / 1000).toFixed(1)} s after, whole ${((timing.whole - timing.read) / 1000).toFixed(1)} s after reading`,
  };
  return api;
})();
