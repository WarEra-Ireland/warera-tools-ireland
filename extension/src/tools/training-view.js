/*
 *  EMPLOYEE TRAINING, IN THE GAME
 *  The Dashboard's Employee Training card beside the game's company pages:
 *  the site's own summary (EmployeeSummary), drawn by TrainingCard.
 *
 *  The game's page has no employee model, so this view only fetches, as
 *  the site's Employee Training does (EmployeeTeam, through the tools'
 *  server, for the player the game says is playing), and the model worker
 *  makes the summary of what was fetched (ModelWorker.summary). Nothing is
 *  fetched or worked out until the view is shown or the game's Recruit or
 *  Train window opens. While a newer summary is worked out, the last whole
 *  one stays on screen. The events that wait for an answer come first
 *  (EventMarks). Left open, its meters count down with the clock, and the
 *  employees are read again once a new day has renewed their trainings.
 */
const TrainingView = (() => {
  // A summary older than this is read again when the view is next shown.
  const STALE_MS = 10 * 60 * 1000;
  // How long after 00:00 UTC the game is taken to have renewed the trainings: this device's clock may be ahead of its.
  const RENEWED_MS = 30 * 1000;
  // The tools' server can be behind the game: a read that lacks what the game has accepted is made again after these waits,
  // in turn, then taken as it is, and the employees read once more after a while (Guide.again). A hand in an open window
  // waits for none of it: it is judged without whoever was fired.
  const LATE_MS = [3000, 6000], LATER_MS = 45000;
  // What is done, in order, to have a summary: reading, then the worker's passes (the summary's `pending`).
  const STAGES = [['player', 'Finding you'], ['companies', 'Reading your companies'], ['employees', 'Reading your employees'],
                  ['plan', 'Planning assignments'], ['values', 'Valuing trainings'], ['keep', 'Checking who to keep']];

  let el = null, visible = false, loadToken = 0, error = '';
  // The last whole summary with whose it is and when it was read, and the one being worked out.
  let whole = null, coming = null;
  // The team the worker was last given: { at (when it was read), username }.
  let given = null;
  // When the last reading began, unless it failed.
  let since = -Infinity;
  // The day the last reading was of, whether it failed or not, and the clock's minute and hour last drawn.
  let day = null, minute = null, hour = null;
  // Looks at the clock while the view is shown.
  let clock = null;
  // Whose summary is on screen, being read or failed to read.
  let asked = null;
  // While reading or working out: { stage, note }.
  let busy = null;
  // Whether a hand in one of the game's windows waits for the summary: the planner then makes its quick search only.
  let hurried = false;
  // How long the last summary took, in milliseconds: reading, then until the planner's steps, then until whole.
  let timing = null;
  // Told when what a hand waits for changed: the reading, the team the worker has, or why there is none.
  const changes = new Set();
  const tell = () => { for (const fn of changes) fn(); };

  const today = () => Math.floor((Date.now() - RENEWED_MS) / 864e5);
  // Whether what is on screen is to be read again when the view is shown.
  const stale = () => Date.now() - whole.at > STALE_MS || day !== today();

  // --- Reading and working out ---

  // What Employee Training reads about the player, as its own loading does, with nothing beside it:
  // by the id the game gave, as a search for their name may not find them.
  async function read(userId, step) {
    const user = await trpc('user.getUserById', { userId }, { retry: true });
    const { companies, missing } = await EmployeeTeam.companies(user, step);
    const tools = ToolHistory.read(user._id);
    const staff = await EmployeeTeam.staff(companies, step);
    const incomeTax = await EmployeeTeam.incomeTaxes(user, staff.regions);
    return { user, homeIncomeTax: incomeTax[user.country], companies: EmployeeTeam.entries(companies, staff, incomeTax), missing, tools: await tools };
  }

  // `hand`: for a hand somebody is looking at.
  async function load({ hurry = false, hand = false } = {}) {
    hurried = hurry;
    const token = ++loadToken, began = performance.now(), mine = () => token === loadToken;
    let from = since = Date.now();
    day = today();
    const at = (stage, note = '') => { if (mine()) { busy = { stage, note }; render(); tell(); } };
    const { _id, username } = Player.me();
    asked = username;
    error = '';
    coming = null;
    if (whole?.username !== username) whole = null;
    at('player');
    try {
      const step = (n, state, info) => { if (state === 'active') at(STAGES[n - 1][0], info?.count || ''); };
      // The worker holds the tables the rest is fetched with.
      const tables = await ModelWorker.tables();
      let [team, market] = await Promise.all([read(_id, step), EmployeeTeam.market({ sample: tables.priceSample })]);
      if (!mine()) return;
      for (const ms of hand ? [] : LATE_MS) {
        if (!Guide.unseen(team.companies, from)) break;
        at('employees', 'waiting for your last change');
        await new Promise(done => setTimeout(done, ms));
        if (!mine()) return;
        from = since = Date.now();
        team = await read(_id, step);
        if (!mine()) return;
      }
      if (Guide.unseen(team.companies, from)) Guide.again(LATER_MS);
      // Slots somebody is about to be hired into: the plan leaves them free.
      const held = Guide.held();
      const readAt = Date.now(), readMs = performance.now() - began;
      let planned = null;
      // The better plans the planner found on earlier reads, kept with the extension, whose script on the site passes them on there.
      const plans = `kept-plans:${team.user._id}`;
      // Known before the reading is said to be over, so a hand waiting for it is never told of the team before.
      given = { at: readAt, username };
      at('plan');
      // The hands rerolled today took the day's spare energy first: what the next reroll's 10 would earn goes by them.
      const last = await ModelWorker.summary({ team, market, rerolls: HireMarks.rerollsToday(), kept: Bridge.get(plans, null), longer: !hurried, held }, {
        onKept: kept => Bridge.set(plans, kept),
        onProgress: p => at('plan', p.longer ? 'trying other ways' : p.round ? `round ${p.round}` : ''),
        onUpdate: (s, steps) => {
          if (!mine()) return;
          // While the first summary grows the list grows with it; a newer one replaces it once it is whole, or as soon as the guide can go on with it.
          if (!s.pending || !whole || Guide.waits(from)) Guide.take(steps, from, held);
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
      since = -Infinity;
      if (given && given.at !== whole?.at) given = null;
    }
    coming = null;
    busy = null;
    render();
    tell();
  }

  // --- Drawing ---

  function render() {
    if (!el || !visible) return;
    const now = Date.now();
    [minute, hour] = [Math.floor(now / 6e4), Math.floor(now / 36e5)];
    const who = Player.gate();
    if (!who.ok) { el.innerHTML = `<p class="note">${escapeHtml(who.wait || who.message)}</p>`; return; }
    // The player the game says is playing may be another than the one kept from an earlier page.
    if (asked !== Player.me().username || (!whole && !busy && !error)) { load(); return; }
    // The last whole summary stays until the newer one is whole; with none yet, the one being worked out shows as it grows.
    const shown = whole || coming;
    el.innerHTML = Dock.progress({ stages: STAGES, busy, error, readAt: whole?.at, again: 'Read your employees again', empty: !shown })
      + EventMarks.listHtml() + (shown ? TrainingCard.card(shown.summary, Guide.listHtml(), now) : '');
  }

  // What the meters count down to are whole hours, so they say something else with each minute of the clock, and nothing
  // in between. Only they are drawn again: a row may be under the finger. With a new hour there is more energy to spend.
  function follow() {
    const now = Date.now(), shown = whole || coming;
    if (document.hidden || !shown || Math.floor(now / 6e4) === minute) return;
    if (day !== today() && !busy && Player.gate().ok) { load(); return; }
    if (Math.floor(now / 36e5) !== hour) { render(); return; }
    minute = Math.floor(now / 6e4);
    const meters = el.querySelector('[data-meters]');
    if (meters) meters.outerHTML = TrainingCard.meters(shown.summary, now);
  }

  // The view waits for the game to load the player and the alliance to answer, and follows who they are.
  // A hit or a meal changes neither.
  GameData.onChange((names, answers) => { if (names.some((name, i) => name === 'user.getMe' && !answers[i].inPlace)) { render(); tell(); } });
  Player.onGate(render);
  Guide.onChange(render);
  // Something was done that changes what the rest is worth: read again, the last list staying meanwhile.
  // One still being worked out is given up for it.
  Guide.onStale(() => { if (Player.gate().ok && (whole || coming)) load({ hurry: true }); });

  const api = {
    name: 'training', title: 'Employee Training', get css() { return `${TrainingCard.CSS}${Guide.css}${EventMarks.CSS}`; },
    // The full tool, for the player the game says is playing.
    get href() { return `#training${Player.me()?.username ? `?u=${encodeURIComponent(Player.me().username)}` : ''}`; },
    mount(node) {
      el = node;
      el.addEventListener('click', e => { if (Guide.press(e)) return; if (e.target.closest('[data-refresh]') && !busy) load(); });
    },
    shown() {
      visible = true;
      clock ??= setInterval(follow, 1000);
      if (whole && !busy && Player.gate().ok && stale()) load();
      else render();
    },
    hidden() { visible = false; clearInterval(clock); clock = null; },
    /** When the employees of the player playing were last read for a whole summary, or null. */
    readAt: () => whole && whole.username === Player.me()?.username ? whole.at : null,
    /** Calls fn() when teamAt, unread or waitsAt may answer something else. */
    onChange(fn) { changes.add(fn); },
    /** When the team the worker has for the player playing was read, or null: hands are judged on it before its summary is whole. */
    teamAt: () => given && given.username === Player.me()?.username ? given.at : null,
    /** Why the last read or summary failed, or null. */
    failed: () => error || null,
    /** When the last reading of the employees began, under way or done; -Infinity when it failed or there was none. */
    since: () => since,
    /** Draws the view again: something beside the summary is another. */
    redraw: () => render(),
    /** Whether the employees are being read. */
    reading: () => ['player', 'companies', 'employees'].includes(busy?.stage),
    /** Reads them again however fresh they are, unless they are being read: for a hand that shows they are behind the game. */
    again() { if (Player.gate().ok && !api.reading()) load({ hurry: true, hand: true }); },
    /** For a hand in one of the game's windows: { error } when there is no team to judge it on and none is being read, or null. */
    unread: () => error && !busy && !api.teamAt() ? { error: `your employees couldn't be read: ${error}` } : null,
    /** And what it waits for (HandBar.progress's `at`): what the worker said, `at`, else what reading is at, else `then`, its own stage. */
    waitsAt: (at, then) => at ?? (busy ? { stage: busy.stage } : api.teamAt() ? { stage: then } : null),
    /** Reads the employees (and works out the summary) unless that is under way or fresh: for the hire marks. */
    ensure() {
      if (busy) { hurried = true; ModelWorker.hurry(); return; }
      if (!Player.gate().ok) return;
      if (!whole || whole.username !== Player.me().username || stale()) load({ hurry: true, hand: true });
    },
    /** How long the last summary took to read, to plan and to finish, in words; for the diagnostics. */
    timing: () => !timing ? 'not worked out on this page yet'
      : `read in ${(timing.read / 1000).toFixed(1)} s, planned ${((timing.planned - timing.read) / 1000).toFixed(1)} s after, whole ${((timing.whole - timing.read) / 1000).toFixed(1)} s after reading`,
  };
  return api;
})();
