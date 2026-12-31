/*
 *  MARKS THAT LIVE WITH THE GAME'S COMPONENTS
 *  What the tools put on the game's page belongs to something the game
 *  draws there: a bar, a card, a row. A module says once what it marks and
 *  how; this one looks after each of React's updates, before the browser
 *  draws, and has the module make, change or remove what that asks for. So
 *  a mark is never a drawing behind what it stands on.
 *
 *    LiveMarks.kind(spec) -> { changed, look }
 *      changed()  the module's own data for its marks changed (a verdict
 *                 came in, a setting): looked at before the next drawing.
 *      look()     the same, done by the time it returns.
 *
 *    spec: {
 *      name          for the diagnostics
 *      attribute     what the module's own elements on the page carry
 *      probe, select, args   a probe of PageProbes' that answers a list of
 *                    { at, … }: one for each thing to mark
 *      find(afresh)  instead of those three, for what takes more than one
 *                    probe: [{ el, given }]. Asked at every look, whatever
 *                    is on the page, and without ready(). `afresh` at the
 *                    slow look: nothing is to be taken as known then.
 *      atOnce        optional: true for marks that a frame behind would say
 *                    something wrong (a verdict on another's card). They are
 *                    looked after with each update, whatever it takes.
 *      key(given)    what it is of (a record's id, a skill), as text. The
 *                    same key can be on the page more than once.
 *      ready()       whether anything may be read yet. Asked only with
 *                    something on the page that matches `select`.
 *      size(el, given)   optional: what of the page's layout the marks go
 *                    by. Asked for a new element, at the slow look and when
 *                    the window changes size, and not at every update: it
 *                    makes the browser lay the page out.
 *      wanted(found) what each is to carry, in the order of `found`, in
 *                    plain data; null for no mark. found: [{ el, given,
 *                    size }], `given` the probe's answer without `at`.
 *                    What is wanted of all of them together can be worked
 *                    out here.
 *      add(el, want)          makes the mark and returns it, or null when it
 *                             can't be put there: tried again at the next look
 *      update(mark, el, want) changes it, or moves it: `el` is another
 *                             element when the game drew the same thing anew
 *      remove(mark)
 *      stands(mark)  optional: whether all of it is still on the page
 *      after(found, sized)  optional: at the end of each look, for what
 *                    belongs to none of them alone; `sized` when the sizes
 *                    were read. With nothing found: to be taken away.
 *      next()        optional: when, as a time, the clock alone will change
 *                    what is wanted
 *    }
 *
 *  update() is called only when what is wanted, the element, or the mark's
 *  standing changed. An element that is there no longer gives its mark to
 *  a new one with the same key, so what the mark holds (a panel left open)
 *  is kept; an element that now shows something else gets that one's mark.
 *  When any of it throws, that kind's marks are taken off until a look goes
 *  well.
 *
 *  When it looks: after each update, all kinds, as far as there is time for
 *  it (BUDGET): what doesn't fit goes to the next frame, so a page that
 *  changes all the time gets no more than its share. Only the kinds that
 *  are `atOnce` never wait. Until such a look comes, a thing can be without
 *  its mark, but has never another's: those are taken off with the frame.
 *  A slow look every few seconds is there for what
 *  no update told of; it should find nothing, and the diagnostics count
 *  what it did. It waits while the player holds something down, a row being
 *  dragged say: it takes long enough to be seen there. Where React's updates
 *  aren't heard it comes twice a second, and is all there is. On a hidden
 *  page nothing is done.
 *
 *  Our elements go at the end of an element of the game's, or beside one
 *  that stays: React puts its own before or after its own, and never minds
 *  others. The game's elements are never moved, wrapped or removed.
 */
const LiveMarks = (() => {
  // What the marks may take of each frame, in ms, and how long a frame is. A look that took longer is paid off over the frames after
  // it, four at most: the first looks take a browser many times what the later ones do.
  const BUDGET = 2, FRAME = 16, MOST = 4 * BUDGET;
  // From one slow look to the next, in ms, where React's updates are heard and where they aren't.
  const SLOW = 5000, BLIND = 500;
  // How long the player counts as holding something, in ms: the letting go can be missed, outside the window say.
  const HOLD = 30000;

  const kinds = [];
  // Those put off for want of time, and those whose own data changed.
  const later = new Set(), stale = new Set();
  let started = false, framed = false, looking = false;
  let slowAt = 0, timer = null, rings = Infinity;
  let owed = 0, owedAt = 0;
  // When the player pressed what they are holding, or -Infinity.
  let heldSince = -Infinity;
  // For the diagnostics: updates looked after, slow looks, what each took in ms, and what was put off.
  const after = { n: 0, spent: 0, most: 0 }, slow = { n: 0, spent: 0, most: 0 };
  let put = 0;

  const clock = () => performance.now();
  const count = (into, took) => { into.n++; into.spent += took; into.most = Math.max(into.most, took); };

  // Takes off whatever the kind has on the page, its marks or not.
  function sweep({ spec }) {
    for (const el of document.querySelectorAll(`[${spec.attribute}]`)) el.remove();
  }
  function drop(kind) {
    const held = kind.held;
    kind.held = [];
    for (const h of held) { try { kind.spec.remove(h.mark); } catch { /* taken off below */ } }
    sweep(kind);
  }

  // What the kind's probe finds, where nothing keeps it from being read.
  function probed(spec) {
    if (!document.querySelector(spec.select) || !spec.ready()) return [];
    const { data, els } = PageProbes.read(spec.probe, document, spec.select, ...(spec.args || []));
    return data.map(({ at, ...given }) => ({ el: els[at], given }));
  }

  const read = (spec, afresh = false) => spec.find ? spec.find(afresh) : probed(spec);

  // What there is to mark on the page now: [{ el, given, text, key, size }].
  function find(kind, sized) {
    const { spec } = kind;
    return read(spec, sized).map(({ el, given }) => {
      if (spec.size && (sized || !kind.sizes.has(el))) kind.sizes.set(el, spec.size(el, given));
      return { el, given, text: JSON.stringify(given), key: String(spec.key(given)), size: kind.sizes.get(el) };
    });
  }

  // How many things differ from the last look: another element, or given something else.
  function differ(was, found) {
    const had = new Map(was.map(f => [f.el, f.text])), have = new Set(found.map(f => f.el));
    return was.filter(f => !have.has(f.el)).length + found.filter(f => had.get(f.el) !== f.text).length;
  }

  // Gives each thing its mark.
  function settle(kind, found) {
    const { spec } = kind, wants = found.length ? spec.wanted(found) : [], free = new Set(kind.held), at = new Map(kind.held.map(h => [h.el, h]));
    const things = found.map((f, i) => ({ ...f, want: wants[i] ?? null, held: null })).filter(f => f.want);
    // First the marks that stand where they belong; what is left of them goes to the same things elsewhere.
    for (const f of things) { const h = at.get(f.el); if (h?.key === f.key) { f.held = h; free.delete(h); } }
    for (const f of things) if (!f.held) for (const h of free) if (h.key === f.key) { f.held = h; free.delete(h); break; }
    kind.held = things.filter(f => f.held).map(f => f.held);
    for (const h of free) spec.remove(h.mark);
    for (const f of things) {
      const sign = JSON.stringify(f.want), h = f.held;
      if (!h) {
        const mark = spec.add(f.el, f.want);
        if (mark) kind.held.push({ el: f.el, key: f.key, sign, mark });
      } else if (h.sign !== sign || h.el !== f.el || (spec.stands && !spec.stands(h.mark))) {
        spec.update(h.mark, f.el, f.want);
        Object.assign(h, { el: f.el, sign });
      }
    }
  }

  // Looks at one kind. `slowly`: at the slow look, which counts what it found that no update had told of.
  function look(kind, { sized = false, slowly = false } = {}) {
    const began = clock(), waiting = later.has(kind) || stale.has(kind);
    later.delete(kind);
    stale.delete(kind);
    looking = true;
    try {
      const found = find(kind, sized);
      if (slowly && !waiting) kind.missed += differ(kind.found, found);
      kind.found = found;
      settle(kind, found);
      kind.spec.after?.(found, sized);
      kind.failed = null;
    } catch (error) {
      drop(kind);
      kind.found = [];
      try { kind.spec.after?.([], sized); } catch { /* the first error is the one to tell */ }
      kind.failed = GameLook.trouble(error);
    }
    try { kind.next = kind.spec.next?.() ?? Infinity; } catch { kind.next = Infinity; }
    looking = false;
    const took = clock() - began;
    kind.longest = Math.max(kind.longest, took);
    owed = Math.min(owed + took, MOST);
    return took;
  }

  // For a kind whose look has to wait: takes off the marks that stand on something else by now, or whose thing the game took from
  // beside them, and leaves the rest as it is.
  function shed(kind) {
    const { spec } = kind;
    if (!kind.held.length) return;
    try {
      const now = new Map(read(spec).map(({ el, given }) => [el, String(spec.key(given))]));
      kind.held = kind.held.filter(h => {
        const stays = now.has(h.el) ? now.get(h.el) === h.key : h.el.isConnected || !spec.stands?.(h.mark);
        if (!stays) spec.remove(h.mark);
        return stays;
      });
    } catch { /* the look to come has the same error, and tells it */ }
  }

  // Whether the player holds something down: a row being dragged, say.
  const held = () => clock() - heldSince < HOLD;

  // Whether there is time left in this frame for our part.
  function spare() {
    const now = clock();
    owed = Math.max(0, owed - (now - owedAt) * BUDGET / FRAME);
    owedAt = now;
    return owed < BUDGET;
  }

  // Looks at these kinds, those that can't wait first and those put off before the rest, and puts off what there is no time for.
  // What it took, in ms.
  function run(which, how) {
    const rank = kind => kind.spec.atOnce ? 2 : later.has(kind) ? 1 : 0;
    let took = 0;
    for (const kind of [...which].sort((a, b) => rank(b) - rank(a))) {
      if (kind.spec.atOnce || spare()) took += look(kind, how);
      else if (!later.has(kind)) { later.add(kind); put++; }
    }
    if (later.size && !framed) {
      framed = true;
      // Those that must wait again are drawn without a look: once a frame, however many updates it had.
      requestAnimationFrame(() => {
        framed = false;
        if (document.hidden) return;
        run(later);
        for (const kind of later) shed(kind);
      });
    }
    set();
    return took;
  }

  // --- When ---

  function updated() {
    if (!started || looking || document.hidden) return;
    count(after, run(kinds));
  }

  function everything(how) {
    slowAt = Date.now() + (PAGE_LINK.hears() ? SLOW : BLIND);
    let took = 0;
    for (const kind of kinds) took += look(kind, { sized: true, ...how });
    set();
    return took;
  }

  // One timer, for whichever comes first: the slow look, or a time some marks change at.
  function set() {
    const at = Math.min(slowAt, ...kinds.map(k => k.next));
    if (timer != null && rings <= at) return;
    clearTimeout(timer);
    rings = at;
    timer = setTimeout(ring, Math.max(0, at - Date.now()));
  }
  function ring() {
    timer = null;
    rings = Infinity;
    // Seen again, the page is looked over whole.
    if (document.hidden) return;
    const now = Date.now();
    if (now >= slowAt && PAGE_LINK.hears() && held()) slowAt = now + BLIND;
    if (now >= slowAt) count(slow, everything({ slowly: PAGE_LINK.hears() }));
    else {
      const due = kinds.filter(k => k.next <= now);
      // Rung for once: a look put off comes with its frame.
      for (const kind of due) kind.next = Infinity;
      run(due);
    }
  }

  function changed(kind) {
    if (!started || document.hidden) return;
    if (!stale.size) queueMicrotask(() => { const which = [...stale]; stale.clear(); run(which); });
    stale.add(kind);
  }

  /** Names a kind of mark (the header). Nothing is looked at before start(). */
  function kind(spec) {
    const it = { spec, held: [], found: [], sizes: new WeakMap(), next: Infinity, longest: 0, missed: 0, failed: null };
    kinds.push(it);
    return { changed: () => changed(it), look: () => { if (started) { look(it); set(); } } };
  }

  /** Starts looking: once every module has named its marks and the page has a body. */
  function start() {
    if (started) return;
    started = true;
    // Those a version before this one left, updated with the page open.
    for (const kind of kinds) sweep(kind);
    PAGE_LINK.onUpdate(updated);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) everything(); });
    window.addEventListener('resize', () => { if (!document.hidden) everything(); });
    const heed = { capture: true, passive: true };
    window.addEventListener('pointerdown', () => { heldSince = clock(); }, heed);
    for (const end of ['pointerup', 'pointercancel']) window.addEventListener(end, () => { heldSince = -Infinity; }, heed);
    everything();
  }

  /** How the marks are kept, for the diagnostics. */
  function report() {
    const ms = v => `${v.toFixed(2)} ms`, each = ({ n, spent, most }) => n ? `${ms(spent / n)} each, ${ms(most)} at most` : 'none';
    const missed = kinds.filter(k => k.missed).map(k => `${k.missed} of the ${k.spec.name}`).join(', '), failed = kinds.filter(k => k.failed).map(k => `${k.spec.name}: ${k.failed}`).join(', ');
    return `${kinds.map(k => `${k.held.length} on the ${k.spec.name} (a look ${ms(k.longest)} at most)`).join(', ')} · `
      + (PAGE_LINK.hears() ? `after ${after.n} of React's updates: ${each(after)}, ${put} put off to a later frame` : "no update of React's heard: looked for twice a second")
      + ` · ${slow.n} slow looks: ${each(slow)}, ${missed ? `which found what no update told of: ${missed}` : 'nothing found that was missed'}`
      + (failed ? ` · FAILED: ${failed}` : '');
  }

  return { kind, start, report };
})();
