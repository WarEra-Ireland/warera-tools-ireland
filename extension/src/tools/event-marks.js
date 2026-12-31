/*
 *  EVENT MARKS
 *  What to answer to the employees' events. In the game's event window each
 *  answer is marked with what it brings, with a line under them (EventRules),
 *  and the one to pick is said at the window's foot while it is out of sight;
 *  in Employee Training every event waiting is listed with the answer to
 *  pick. The events are the ones the game itself loaded, and the model
 *  worker weighs them on the employees Employee Training read (TrainingView).
 */
const EventMarks = (() => {
  // From an event coming up to its being asked about, in ms: that isn't done within the game's own drawing.
  const SETTLE = 50;
  const LIST = 'employeeEvent.getMine';
  GameData.want(LIST);
  const SCRAPS = 'scraps';

  // What was asked, by the event, its answers and the team: { at (what it waits for), answer, took }.
  const known = new Map();
  // Whether the window was opened since the employees were last asked for, and the event it shows.
  let opened = true, showing = null;

  // What a buyer gives for a scrap now, read only when an answer gives some: { scraps }, or nothing when it can't be read.
  let scraps = null;
  const pricesFor = async q => {
    if (!EventRules.itemsOf(q).includes(SCRAPS)) return {};
    scraps ??= trpc('tradingOrder.getTopOrders', { itemCode: SCRAPS }, { retry: true }).then(book => LootCore.bookPrices(book).sell, () => null);
    const sell = await scraps;
    if (sell == null) scraps = null;
    return sell == null ? {} : { [SCRAPS]: sell };
  };

  const keyOf = q => JSON.stringify([q, TrainingView.teamAt()]);

  // Has an event weighed, once.
  function ask(q, key) {
    if (known.has(key)) return;
    // Those of an older team are of no more use.
    for (const k of [...known.keys()]) if (known.get(k).team !== TrainingView.teamAt()) known.delete(k);
    const it = { team: TrainingView.teamAt(), at: null, answer: null }, began = Date.now();
    known.set(key, it);
    const land = answer => { it.answer = answer; it.took = Date.now() - began; changed(); };
    pricesFor(q).then(prices => ModelWorker.event(q, { prices, onProgress: p => { it.at = p; marks.changed(); } })).then(land, e => land({ error: e.message || String(e) }));
  }
  const changed = () => { marks.changed(); TrainingView.redraw(); };

  // --- The window ---
  // What its marks say (HandMarks.keep's `judge`).
  function judge(found) {
    const q = found && EventRules.question(found.event, found.defs);
    if (!q) { showing = null; opened = true; return null; }
    const key = keyOf(q), it = known.get(key);
    showing = key;
    if (!it) setTimeout(() => {
      if (showing !== key) return;
      if (TrainingView.teamAt()) ask(q, key);
      else if (opened || !TrainingView.failed()) TrainingView.ensure();
      opened = false;
    }, SETTLE);
    const answer = it?.answer || TrainingView.unread();
    return { marks: EventRules.marks(answer), line: answer && EventRules.legend(found.event, answer),
      bar: answer ? null : HandBar.progress(TrainingView.waitsAt(it?.at ?? null, 'event')),
      below: EventRules.below(found.event, answer) };
  }

  const marks = EventWindow.keep(judge);
  TrainingView.onChange(marks.changed);
  Player.onGate(marks.changed);

  // --- The list ---
  const waiting = () => EventRules.waiting(GameData.get(LIST), Date.now());
  // Kept for the site too, which can't load them: those waiting, with what weighing and showing them takes.
  const brief = e => ({ _id: e._id, code: e.code, status: e.status, expiresAt: e.expiresAt, defaultOption: e.defaultOption, participants: e.participants, cast: (e.cast || []).map(c => ({ name: c?.name })), params: { wage: e.params?.wage },
    options: (e.options || []).map(({ chance, critBelow, critFailFrom, costs, hidden, locked }) => ({ chance, critBelow, critFailFrom, costs, hidden, locked })) });
  GameData.onChange(names => {
    if (!names.includes(LIST)) return;
    if (Player.me() && Array.isArray(GameData.get(LIST))) Bridge.set(`events-mine:${Player.me()._id}`, { at: GameData.at(LIST), events: waiting().map(brief) });
    TrainingView.redraw();
  });

  const CSS = `
    .ev-row { padding: 7px 0; border-top: 1px solid var(--line); }
    .ev-row:first-of-type { margin-top: 8px; }
    .ev-top, .ev-pick { display: flex; gap: 8px; align-items: baseline; justify-content: space-between; }
    .ev-pick { margin-top: 3px; }
    .ev-top small, .ev-who, .ev-else { font-size: .75rem; color: var(--muted); }
    .ev-who, .ev-else { display: block; overflow-wrap: anywhere; }
    .ev-pick b { color: var(--go); overflow-wrap: anywhere; min-width: 0; }
  `;

  /** The events waiting as a section of Employee Training, as HTML; '' with none. */
  function listHtml() {
    const events = waiting();
    if (!events.length) return '';
    const now = Date.now(), whole = TrainingView.readAt() != null && TrainingView.readAt() === TrainingView.teamAt();
    const rows = events.map(event => {
      const q = EventRules.question(event), key = q && keyOf(q), answer = known.get(key)?.answer ?? null;
      // Not before the whole summary is there: asking would cut the planner's search short.
      if (q && whole && !known.has(key)) setTimeout(ask, 0, q, key);
      const r = EventRules.row(event, answer, now), value = x => `<span class="tv-val${x.tone ? ` ${x.tone}` : ''}">${escapeHtml(x.value)}</span>`;
      return `<div class="ev-row"><div class="ev-top"><span class="tv-who">${escapeHtml(r.title)}</span>${r.left == null ? '' : `<small>${escapeHtml(formatDuration(r.left))} left</small>`}</div>
        <span class="ev-who">${escapeHtml(r.who)}</span>
        ${r.pick ? `<div class="ev-pick"><b>✓ ${escapeHtml(r.pick.text)}</b>${value(r.pick)}</div>` : `<span class="ev-else">${escapeHtml(r.error || 'Weighing the answers…')}</span>`}
        ${r.ignored ? `<span class="ev-else">Left unanswered: ${escapeHtml(r.ignored.text)}, ${escapeHtml(r.ignored.value)}</span>` : ''}</div>`;
    }).join('');
    return `<section class="sec"><div class="sec-head tv-head"><h3>Events waiting</h3><span class="grow"></span><span class="tag">In all, on average</span></div>${rows}</section>`;
  }

  /** What was last weighed, in words; for the diagnostics. */
  const report = () => {
    const done = [...known.values()].filter(x => x.answer), last = done.at(-1);
    return `${GameData.get(LIST) ? `${waiting().length} waiting` : 'the list not loaded by the game'}, ${!last ? 'none weighed'
      : `${done.length} weighed, the last ${last.answer.error ? `not (${last.answer.error})` : `in ${(last.took / 1000).toFixed(1)} s`}`}`;
  };

  return { look: marks.look, listHtml, CSS, report };
})();
