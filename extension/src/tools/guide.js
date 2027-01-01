/*
 *  THE GUIDE
 *  Employee Training's steps (StepList) followed in the game itself. While
 *  it is on, a ring marks the one thing to press next on the game's page, a
 *  small bar says what it is, and a step is ticked off once the game has
 *  carried it out. What the steps mean, when they are done and what to
 *  press is GuideRules'; this module hears the game's answers (GameData),
 *  looks at the page (PageProbes' guide), and draws.
 *
 *  It presses nothing and scrolls nothing: the player does both. What is to
 *  be pressed out of sight has an arrow at the edge it is beyond, and the
 *  bar a Show button, which goes there.
 *
 *  After anything that changes what the rest is worth, on the list or not (a
 *  card, a hire, a firing, a move or a tool the plan didn't ask for, the last
 *  of the plan), the employees are read again in the background (TrainingView
 *  gives refresh), once no window is open. The plan's steps wait for that: a
 *  new card can change where people work best. What the plan asked for, and
 *  the player's own work, need no new one.
 *
 *  A slot somebody is about to be hired into is kept for them: where a paid
 *  hand of candidates waits, and where someone was fired to be replaced. No
 *  plan moves anyone into it (held), and hiring there comes first, since a
 *  hand can't be hired from once its company is full. A hand nobody of is
 *  good enough keeps its slot too, but what it takes is a reroll: that is
 *  one of the steps energy is spent on, and waits for the energy. The site
 *  hears of the same slots through the settings (`slots-kept`).
 *
 *  take(list, from, held)   a new list of steps, from the summary; from: when the reading behind it began; held: the slots its plan kept
 *  held()               the companies whose free slot is kept for a hire
 *  hold(company), release(company)   a hand waits there: false when nobody of it was worth hiring; nobody of it is
 *  weak(company, is)    whether the hand that waits there is to be rerolled, as it was judged: known until there is another hand
 *  again(ms)            has the team read again after that long, or sooner for something done meanwhile
 *  unseen(entries, from)    whether the companies as read from then on lack what the game has accepted already
 *  listHtml()           the list as Employee Training shows it, '' without one
 *  press(event)         a press in it
 *  onChange(fn), onStale(fn)   the list or the window it leads in changed; the team should be read again
 *  leads(dialog)        whether it is on and says what to press or to wait for in this open window, or hasn't looked at it yet
 */
const Guide = (() => {
  const TAG = 'data-irish-guide', RING = 'data-irish-ring';
  // The page is looked at after React's updates: this soon, and with this many times as long as a look takes between two,
  // fewer right after a press. The game's countdowns are updates too: while looks find what the ones before did, each waits
  // longer than the last, up to IDLE_MS, until a press, an answer of the game's or more or fewer elements. What no update
  // told of is found by a look every IDLE_MS, or every BLIND_MS where updates aren't heard.
  const EDGE = 8, SOON_MS = 60, REST = 6, REST_PRESSED = 2, PRESSED_MS = 1200, IDLE_MS = 2000, BLIND_MS = 500, IDLE_REST = 40, SCROLL_MS = 150;
  // A window of the game's slides in for a quarter of a second; after this long it is taken to be in place, whatever it says.
  const ARRIVE_MS = 600;
  // For how long after a page opens the guide goes on by itself.
  const RESUME_MS = 30 * 60 * 1000;
  // An open window of the game's: drawn beside its page, over it, so nothing under it is to be pressed.
  const PAGE = '#__next', WINDOW = '[role="dialog"][aria-modal="true"]:not([data-visible="false"])', BESIDE = `body > :not(${PAGE})`;
  // Facts kept to lay over later reads.
  const FACTS = 400;
  // Moves named in the list for a step not being done yet.
  const FEW = 3;
  // Between a step done and the team read again: the server may show it late. While a window is open it waits on, and
  // looks this often whether it still is.
  const SETTLE_MS = 4000, OPEN_MS = 500;
  const KEPT = 'guide';
  const GROUPS = { now: 'Do now', train: 'Train first', plan: 'Assignments', energy: 'Spend energy' };
  const esc = escapeHtml;

  let list = null, team = null, facts = [], current = null, on = false, skipped = new Set();
  // When a step was last done that has the team read again, and when the list's reading began: one from before it has an old plan.
  let changedAt = -Infinity, readFrom = -Infinity;
  // Hands whose best card keeps someone the plan moves: to be picked after the plan's steps. By step id.
  let later = new Set();
  // Where a paid hand waits, as the game lists them; where someone was fired to be replaced and nobody hired yet, with
  // their name; and where nobody of the hand is worth hiring, so that the slot needn't be kept.
  let paid = new Set();
  const vacated = new Map(), released = new Set();
  // Whether the game has listed the paid hands on this page: until then what is kept from before is known better.
  let listed = false;
  // What the game answered before there was a list to lay it over, and what it loaded that had the team read again: once for the same news.
  let early = [];
  const heeded = new Set();
  // What was done since the guide's list first came, by step id: its title, kept once a new list no longer has it.
  let finished = new Map();
  // The player's tools with some use left, as the game last listed them: { at, ids }; and those its tool window didn't have, by when.
  let tools = null;
  const lost = new Map();
  let aimed = null, timer = null, trouble = null;
  // The looks at the page so far and what they took, in milliseconds, all told and the longest: those at all of it, and those after a change; for the diagnostics.
  const whole = { looks: 0, spent: 0, longest: 0 }, quick = { looks: 0, spent: 0, longest: 0 };
  const changes = new Set(), stale = new Set();
  const tell = fns => { for (const fn of [...fns]) { try { fn(); } catch (e) { console.error('[irish-tools]', e); } } };

  // --- What the game says ---

  for (const name of GuideRules.ACTS) GameData.wantAct(name);
  for (const name of GuideRules.READS) GameData.want(name);
  GameData.want('tool.getMine');
  GameData.onChange((names, answers) => {
    const { data, at } = answers[names.lastIndexOf('tool.getMine')] || {};
    if (Array.isArray(data?.free)) { tools = { at, ids: ToolHistory.usable(data) }; check(); }
    // What was bought for a step is there.
    if (aimed?.key.startsWith('buy') && Player.INVENTORIES.some(name => names.includes(name))) news();
    const hands = names.map((name, i) => handsOf(name, answers[i])).some(Boolean);
    // What the game lays over its own copy once a step is accepted says no more than the step itself.
    const said = names.map((name, i) => ({ name, ...answers[i] })).filter(x => !x.inPlace && (GuideRules.ACTS.includes(x.name) || GuideRules.READS.includes(x.name)));
    if (!team) { early = [...early, ...said].slice(-FACTS); share(); return; }
    const heard = hear(said);
    if (!heard && !hands) return;
    share();
    claim();
    settle({ acted: true });
    if (heard?.fresh || clash()) outdated();
  });

  // The companies whose paid hand is to be rerolled. Among the settings: after a reload nobody is to be sent to such a hand again.
  const weakKey = () => `weak-hands:${Player.me()?._id}`;
  const weakOnes = () => new Set(Bridge.get(weakKey(), []));
  // False when that was known.
  function setWeak(ids) {
    const was = weakOnes();
    if (team) team.weak = new Set(ids);
    if (!Player.me() || ids.length === was.size && ids.every(id => was.has(id))) return false;
    Bridge.set(weakKey(), ids);
    return true;
  }
  const notWeak = id => setWeak([...weakOnes()].filter(x => x !== id));

  // Keeps count of the paid hands by one of the game's answers: true when it says something of them.
  function handsOf(name, { input, data }) {
    const company = String(input?.companyId);
    if (name === 'employee.getPaidRecruits') {
      if (!Array.isArray(data)) return false;
      paid = new Set(data.map(String));
      listed = true;
      for (const id of released) if (!paid.has(id)) released.delete(id);
      setWeak([...weakOnes()].filter(id => paid.has(id)));
    } else if (name === 'employee.recruit' || name === 'employee.rerollAll') { paid.add(company); released.delete(company); notWeak(company); }
    else if (name === 'employee.hire') { paid.delete(company); vacated.delete(company); released.delete(company); notWeak(company); }
    else return false;
    if (team) team.paid = paid;
    return true;
  }

  // Lays answers of the game's over the team: null when they say nothing new, else { fresh: whether the plan has to be made again }.
  function hear(said) {
    let told = false, fresh = false;
    for (const { name, input, data, at } of said) {
      const act = GuideRules.ACTS.includes(name);
      for (const fact of GuideRules.factsOf(name, input, data, team, at)) {
        const step = fact.gone && list.steps.find(s => s.kind === 'replace' && s.emp === fact.emp), sign = JSON.stringify({ ...fact, at: 0 });
        if (step && !skipped.has(step.id)) vacated.set(step.company, team.people[fact.emp]?.name);
        if ((act || at > readFrom && !heeded.has(sign)) && (GuideRules.unforeseen(fact, list, team) || step && skipped.has(step.id))) {
          fresh = true;
          if (!act) heeded.add(sign);
        }
        facts.push(fact);
        GuideRules.apply(team, fact);
        told = true;
      }
    }
    facts = facts.slice(-FACTS);
    return told ? { fresh } : null;
  }

  // --- Slots kept for a hire ---

  const held = () => [...new Set([...paid, ...vacated.keys()])].filter(id => !released.has(id));
  // Kept among the settings, for the extension's script on the site: the Planner there keeps the same slots.
  function share() {
    const key = `slots-kept:${Player.me()?._id}`, companies = held().sort();
    if (listed && Player.me() && Bridge.get(key, null)?.companies.join() !== companies.join()) Bridge.set(key, { at: Date.now(), companies });
  }
  const room = id => { const c = team.companies[id]; return !!c && !c.off && c.staff < c.cap; };

  // Hiring into a kept slot is the first thing to do, whether or not the list has it; rerolling for it, the first to spend energy on.
  function claim() {
    for (const id of held()) {
      const own = s => s.kind === 'replace' && s.company === id && team.people[s.emp]?.gone && !isDone(s);
      if (!room(id) || list.steps.some(own)) continue;
      const key = `recruit:${id}`, was = list.steps.find(s => s.id === key), weak = paid.has(id) && team.weak.has(id), group = weak ? 'energy' : 'now';
      const sub = weak ? 'No candidate is good enough: Reroll all, 10 energy' : paid.has(id) ? 'Candidates are waiting' : `In place of ${vacated.get(id)}`;
      if (was?.group === group && was.sub === sub) continue;
      const others = list.steps.filter(s => s !== was), first = weak ? others.findIndex(s => s.group === 'energy') : 0;
      others.splice(first < 0 ? others.length : first, 0, { ...was, id: key, group, kind: 'recruit', company: id, sub });
      list.steps = others;
    }
  }

  // Whether the plan's moves would fill a slot kept since it was made, and nothing has had it made again yet.
  function clash() {
    if (changedAt > readFrom) return false;
    const moves = list.steps.filter(s => s.kind === 'moves').flatMap(s => GuideRules.pending(s, team));
    return held().some(id => room(id) && !list.held.includes(id)
      && team.companies[id].staff + moves.filter(m => m.to === id).length - moves.filter(m => team.people[m.emp].company === id).length >= team.companies[id].cap);
  }

  function hold(id) {
    if (released.has(id)) return false;
    paid.add(id);
    if (team) team.paid = paid;
    share();
    return true;
  }
  function release(id) {
    if (!held().includes(id)) return;
    released.add(id);
    vacated.delete(id);
    share();
    // The slot may be of use to someone else.
    if (list?.held.includes(id)) outdated();
  }

  function weak(id, is) {
    if (!(is ? setWeak([...new Set([...weakOnes(), id])]) : notWeak(id)) || !list) return;
    claim();
    settle();
  }

  // A plan that gives a tool the player turns out not to have is made again,
  // as soon as no window is open: nothing the server may show late is waited for.
  // One plan for each tool: when the next one has it all the same, its step is only to be skipped.
  const planned = new Set();
  const missing = id => !planned.has(id) && (lost.get(id) > list.at || (tools?.at > list.at && !tools.ids.includes(id)));
  const wrong = () => !!list && GuideRules.lacks(list.steps, team, missing);
  // The list that is made again for it, and since when. Its windows load the player's tools each time they open: that alone
  // must not start the new plan over, or whoever opens them meanwhile never gets it.
  let sought = null;
  const seeking = () => sought?.list === list && (!!reading || TrainingView.since() >= sought.at);
  function check() {
    if (!wrong() || seeking()) return;
    sought = { list, at: Date.now() };
    must = true;
    readAgain(0);
  }

  // Has the team read again in `ms`, once no window is open; the last one to ask says when. Not when a reading has begun
  // since the last change, unless it `must` be.
  let reading = null, must = false;
  function readAgain(ms) {
    clearTimeout(reading);
    reading = setTimeout(() => {
      reading = null;
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) { readAgain(OPEN_MS); return; }
      const needed = must || !(TrainingView.since() > changedAt);
      must = false;
      if (needed) tell(stale);
    }, ms);
  }
  // The plan is of a team that is no more.
  function outdated() {
    changedAt = Date.now();
    readAgain(SETTLE_MS);
  }

  const isDone = step => GuideRules.done(step, team);
  function open() {
    const left = list ? list.steps.filter(s => !isDone(s) && !skipped.has(s.id)) : [], last = left.findLastIndex(s => s.group === 'plan');
    // After the plan: what was put off, and what there is no energy for yet.
    const put = s => last >= 0 && (later.has(s.id) || s.group !== 'plan' && GuideRules.short(s, team));
    return [...left.slice(0, last + 1).filter(s => !put(s)), ...left.filter(put), ...left.slice(last + 1).filter(s => !put(s))];
  }
  // Whether the team has changed since the list was read. After a failed read the old plan is all there is.
  const behind = () => !!list && changedAt > readFrom && !TrainingView.failed();

  // Ticks off what is done, and moves on from it. `acted`: the game has just said so, and not a new list.
  function settle({ acted = false } = {}) {
    let over = false;
    for (const step of list.steps) {
      if (!isDone(step)) { finished.delete(step.id); continue; }
      if (finished.has(step.id)) continue;
      finished.set(step.id, { step, title: GuideRules.title(step, team) });
      // The plan was made as a whole: it is read again after the last of it.
      if (acted && step.group === 'plan' && !open().some(s => s.group === 'plan')) over = true;
    }
    if (over) outdated();
    const left = open();
    if (!left.some(s => s.id === current)) current = left[0]?.id ?? null;
    if (on && !left.length && list.whole) stop({ finished: true });
    draw();
    news();
    tell(changes);
  }

  function take(next, from = next.at, kept = []) {
    // A plan being made again: the steps without it are not followed meanwhile.
    if (on && !next.ready) return;
    // Only a reading begun since could know of it.
    if (wrong() && from >= sought?.at) for (const id of list.steps.map(s => s.tool).filter(id => id && missing(id))) planned.add(id);
    list = { ...next, steps: [...next.steps], held: kept };
    readFrom = from;
    later = new Set();
    team = GuideRules.follow(list, facts);
    team.paid = paid;
    team.weak = weakOnes();
    const heard = hear(early.filter(x => x.at >= from));
    early = [];
    claim();
    // What was done stays ticked while the guide is on: under a name of its
    // own once the new list has the same step to do again, or not at all.
    const was = on ? [...finished] : [];
    finished = new Map(was.map(([key, x], n) => {
      const again = list.steps.find(s => s.id === key);
      return [again && isDone(again) ? key : `past ${n}`, x];
    }));
    settle();
    if (heard?.fresh || clash()) outdated();
    check();
    if (!on && resumes()) start(null, { quiet: true });
  }

  // --- On and off ---

  const keepOn = () => Bridge.set(KEPT, on ? { at: Date.now(), skipped: [...skipped] } : null);
  function resumes() {
    const kept = Bridge.get(KEPT, null);
    return list?.ready && kept && Date.now() - kept.at < RESUME_MS ? kept : null;
  }

  function start(id = null, { quiet = false } = {}) {
    if (!list) return;
    if (quiet) skipped = new Set(resumes()?.skipped || []);
    if (id) { skipped.delete(id); later.delete(id); }
    const left = open();
    if (!left.length) return;
    current = left.some(s => s.id === id) ? id : left[0].id;
    on = true;
    aimed = null;
    keepOn();
    // On a phone the drawer lies over what is to be pressed.
    if (!quiet && Dock.covers()) Dock.close();
    look();
    tell(changes);
  }

  function stop({ finished: all = false } = {}) {
    on = false;
    clearTimeout(timer);
    timer = null;
    aimed = target = drop = far = panel = null;
    place();
    untag();
    if (!all) skipped = new Set();
    keepOn();
    draw(all ? 'All steps done.' : null);
    tell(changes);
  }

  function skip() {
    const step = list.steps.find(s => s.id === current);
    if (current) skipped.add(current);
    // A hand that is paid for keeps its slot, unless nobody of it is worth hiring.
    if (step?.company && (aimed?.key === 'nobody' || !paid.has(step.company) && vacated.has(step.company))) release(step.company);
    aimed = null;
    current = open()[0]?.id ?? null;
    keepOn();
    if (!current && list.whole) { stop(); return; }
    look();
    tell(changes);
  }

  // --- Looking at the page ---

  // The elements an aim names.
  // `aimKey`: what is aimed at now; `beatKey`: what the ring last beat for.
  let target = null, drop = null, aimKey = null, beatKey = null;
  // The list to scroll to what it doesn't draw yet, and how far down that is.
  let far = null;
  // The open window on top, whose buttons at its foot the bar keeps off.
  let panel = null, panelAt = 0;
  // The window last looked at, null for none, and whether it leads there: { dialog, leads }.
  let led = { dialog: null, leads: false };
  // What it says in a window that is only to be closed.
  const CLOSING = ['shut', 'wrong', 'behind'];
  // Whether the player is dragging what the ring is on: then the way is to where it goes.
  let dragging = false;
  // My workforce when it is the window on top, and whether something in it is held. Nothing is looked at then: what the guide goes by
  // changes with the drop, and a look takes long enough to be seen in the row being dragged.
  let board = null, holding = false;
  // Whether what is held has been dragged off, and from how many pixels on it has.
  let away = false;
  const DRAGGED = 5;

  // When the next look is due, when the last one ended and what it took, and when the player last pressed something.
  // `freshAt`: the last look that took nothing about the page as known from the ones before; `scrolled`: the last scroll.
  let due = 0, ended = 0, took = 0, pressed = -Infinity, freshAt = -Infinity, scrolled = -Infinity;
  function plan(ms) {
    const at = performance.now() + ms;
    if (!on || (timer && due <= at)) return;
    clearTimeout(timer);
    due = at;
    timer = setTimeout(look, ms);
  }
  // Looks in a row that found what the one before did, what the last one found, and how many elements the page had then.
  let alike = 0, before = null, size = 0;
  // All the page's elements, whose number the browser keeps.
  let all = null;
  // A look for what may be new on the page: soon, but never so often that the page is held up by it.
  function wake() {
    const now = performance.now(), hurry = now - pressed < PRESSED_MS;
    const rest = Math.max(took * (hurry ? REST_PRESSED : REST), hurry || !alike ? 0 : Math.min(SOON_MS * 2 ** alike, IDLE_MS));
    plan(Math.max(SOON_MS, ended + rest - now));
  }
  // Something is new for certain.
  function news() {
    if (!on) return;
    alike = 0;
    wake();
    stir();
  }
  // One of React's updates, which may be no more than a countdown's: the ring is only put right with the next drawing then.
  function updated() {
    if (!on) return;
    if (holding) { frame = frame || requestAnimationFrame(step); return; }
    if (all.length !== size || performance.now() - pressed < PRESSED_MS) { news(); return; }
    wake();
    frame = frame || requestAnimationFrame(step);
  }

  function look() {
    clearTimeout(timer);
    timer = null;
    if (!on || !team || holding || document.visibilityState === 'hidden') return;
    const began = performance.now(), afresh = began - freshAt >= IDLE_MS;
    let kind = null;
    // Not while the page scrolls, which a look would hold up.
    if (began - scrolled < SCROLL_MS) { plan(SCROLL_MS); return; }
    try {
      const inWindow = document.querySelector(`${BESIDE}${WINDOW}, ${BESIDE} ${WINDOW}`) && !document.querySelector(`${PAGE} ${WINDOW}`);
      const { data, els } = PageProbes.read('guide', document, inWindow ? `${BESIDE}, ${BESIDE} *:not(svg *)` : 'body *:not(svg *)', afresh);
      trouble = null;
      // The game goes on to the next hand by itself: the guide follows it there.
      const top = data.windows.at(-1);
      const was = panel;
      kind = top?.kind;
      panel = top ? els[top.at] || null : null;
      if (panel !== was) panelAt = began;
      board = top?.kind === 'board' ? panel : null;
      if (top?.kind === 'train' || top?.kind === 'recruit') {
        const about = s => top.kind === 'train' ? ['hand', 'train'].includes(s.kind) && s.emp === top.emp : s.kind === 'recruit' && s.company === top.company;
        const step = list.steps.find(s => s.id === current);
        const other = step && !about(step) && !(step.kind === 'replace' && step.company === top.company) && open().find(about);
        if (other) { current = other.id; tell(changes); }
      }
      // A hand put off is gone on from once its window is closed.
      const next = later.has(current) && top?.kind !== 'train' && top?.kind !== 'recruit' && open()[0]?.id;
      if (next && next !== current) { current = next; tell(changes); }
      const step = list.steps.find(s => s.id === current);
      if (!step) { target = drop = far = null; draw(); return; }
      const stage = aimed?.key;
      aimed = GuideRules.aim(step, team, data, { path: location.pathname.replace(/(.)\/$/, '$1'), from: aimed, duration: formatDuration, pick: pickOf(top), held: Player.inventory()?.items.basics ?? null, wrong: wrong(),
        behind: (step.group === 'plan' || later.has(step.id)) && behind() });
      if (aimed.key === 'first' && list.steps.some(s => s.kind === 'moves' && GuideRules.pending(s, team).some(m => m.emp === step.emp))) later.add(step.id);
      // A hand to reroll without the energy for it: the plan goes on meanwhile, its slot kept.
      if (aimed.key === 'energy' && top?.kind === 'recruit' && step.group !== 'plan') later.add(step.id);
      if (aimed.lost && !lost.has(aimed.lost)) { lost.set(aimed.lost, Date.now()); ToolHistory.gone(aimed.lost); check(); }
      target = drawn(els[aimed.at]);
      drop = drawn(els[aimed.drop]);
      far = aimed.reach && els[aimed.reach.at] ? { list: els[aimed.reach.at], part: aimed.reach.part } : null;
      tag(aimed.tags.map(t => ({ ...t, el: drawn(els[t.at]) })).filter(t => t.el));
      const key = `${current}|${aimed.key}`;
      house(ring, target);
      house(ringTo, drop);
      if (key !== aimKey) { aimKey = key; dragging = false; if (target && Dock.covers(target)) Dock.close(); }
      if (stage !== aimed.key) tell(changes);
      const seen = [key, target, drop, panel, aimed.text, aimed.tags.map(t => `${t.tone}|${t.text}`).join()];
      alike = before?.every((x, i) => x === seen[i]) ? alike + 1 : 0;
      before = seen;
    } catch (error) {
      trouble = String(error?.message || error).slice(0, 160);
      target = drop = far = null;
    }
    // In a window no step is done in, an employee's event say, what it waits for (energy) is nothing of that window's.
    const leads = !!panel && !trouble && kind !== 'other' && !CLOSING.includes(aimed?.key) && (aimed?.wait || panel.contains(target));
    if (led.dialog !== panel || led.leads !== leads) { led = { dialog: panel, leads }; tell(changes); }
    size = all.length;
    draw();
    place();
    stir();
    ended = performance.now();
    took = ended - began;
    if (afresh) freshAt = began;
    const tally = afresh ? whole : quick;
    tally.looks++;
    tally.spent += took;
    tally.longest = Math.max(tally.longest, took);
    plan(Math.max(PAGE_LINK.hears() ? IDLE_MS : BLIND_MS, took * IDLE_REST));
  }

  // What the marks say of the hand in the open Train or Recruit window. Null while they are being worked out, and with
  // any other window. They have looked at the window with each of React's updates: where those aren't heard, now.
  function pickOf(top) {
    const marks = top?.kind === 'train' ? TrainMarks : top?.kind === 'recruit' ? HireMarks : null;
    if (!PAGE_LINK.hears()) marks?.look();
    return marks?.pick() ?? null;
  }

  // What is seen of an element: itself, or what is in it when it has no box of its own. The game puts such elements round
  // whatever its tutorial can point at, an employee's row among them, and the component's first element is then one of those.
  function drawn(el) {
    let at = el;
    while (at && getComputedStyle(at).display === 'contents') at = [...at.children].find(c => getComputedStyle(c).display !== 'none');
    return at || el || null;
  }

  // Whether the open window is still sliding in, from below the screen on a phone: where its buttons are says nothing yet.
  const arriving = () => !!panel?.isConnected && performance.now() - panelAt < ARRIVE_MS && (!panel.hasAttribute('data-visible') || panel.getAnimations().length > 0);

  // Whether an element can be seen: its middle on the screen, and some of it under nothing but the tools' tab.
  function inSight(el) {
    const b = el.getBoundingClientRect(), x = b.left + b.width / 2, y = b.top + b.height / 2;
    if (!b.width || x < 0 || y < 0 || x > innerWidth || y > innerHeight || Dock.covers(el)) return false;
    // Not scrolled out of a list or a window it is in.
    for (let up = el.parentElement; up && up !== document.body; up = up.parentElement) {
      const u = up.getBoundingClientRect();
      if ((y < u.top || y > u.bottom || x < u.left || x > u.right) && getComputedStyle(up).overflow !== 'visible') return false;
    }
    return [.5, .15, .85].some(part => {
      const on = document.elementFromPoint(b.left + b.width * part, y);
      return !!on && (el.contains(on) || on.contains(el) || Dock.holds(on));
    });
  }
  // For the Show button: scrolled into view at once (a smooth scroll stalls on a busy phone), the drawer closed when it lies over it there.
  function bring(el) {
    el.scrollIntoView({ block: 'center', behavior: 'instant' });
    if (Dock.covers(el)) Dock.close();
  }

  // For the same button: scrolls the box a long list is in to a part of it.
  function reach({ list: long, part }) {
    let box = long.parentElement;
    while (box && !(box.scrollHeight > box.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(box).overflowY))) box = box.parentElement;
    if (!box) return;
    const b = long.getBoundingClientRect();
    box.scrollTop += b.top + b.height * part - box.getBoundingClientRect().top - box.clientHeight / 2;
  }

  const scrolls = (el, s = getComputedStyle(el)) => el.scrollHeight > el.clientHeight + 1 && /auto|scroll/.test(s.overflowY) || el.scrollWidth > el.clientWidth + 1 && /auto|scroll/.test(s.overflowX);
  // What stays put as the page scrolls and lies over a place: one of the game's own bars, not what `el` is in.
  function lidAt(x, y, el) {
    for (let up = document.elementFromPoint(x, y); up && up !== document.body && !up.contains(el); up = up.parentElement) {
      if (/fixed|sticky/.test(getComputedStyle(up).position)) return up;
    }
    return null;
  }
  // The way to an element out of sight, or to `part` of a long list: { dir, box (what is to be scrolled, as seen), el }, or null.
  function wayOf(el, part = null) {
    const b = el.getBoundingClientRect(), screen = { top: 0, bottom: innerHeight, left: 0, right: innerWidth }, boxes = [];
    if (!b.width) return null;
    for (let up = el.parentElement; up && up !== document.body; up = up.parentElement) {
      if (scrolls(up)) boxes.push(up.getBoundingClientRect());
      if (getComputedStyle(up).position === 'fixed') break;
    }
    boxes.push(screen);
    const y = b.top + b.height * part, thing = part == null ? b : { top: y, bottom: y, left: b.left, right: b.right };
    const way = GuideRules.wayTo(thing, boxes), box = boxes[way?.at ?? boxes.length - 1];
    if (way) return { dir: way.dir, box, el };
    // On the screen, but under one of the game's bars.
    const mid = (thing.top + thing.bottom) / 2;
    return part == null && !Dock.covers(el) && !inSight(el) && lidAt((b.left + b.right) / 2, mid, el) ? { dir: mid < innerHeight / 2 ? 'up' : 'down', box, el } : null;
  }

  // The arrow at the edge what is to be pressed is beyond, clear of the game's bars and the guide's own.
  function point() {
    const way = !on || bar.hidden || arriving() ? null : far ? wayOf(far.list, far.part) : !target?.isConnected ? null
      : (dragging ? null : wayOf(target)) || (drop?.isConnected ? wayOf(drop) : null);
    arrow.hidden = !way;
    if (!way) { arrow.dataset.says = ''; return; }
    const { dir, box, el } = way, says = `${el === drop ? 'Drag' : 'Scroll'} ${dir}`;
    if (arrow.dataset.says !== says) {
      arrow.dataset.says = says;
      arrow.innerHTML = `<div data-dir="${dir}"><svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M12 4v15M5 12l7 7 7-7" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg><span>${says}</span></div>`;
    }
    const w = arrow.offsetWidth, h = arrow.offsetHeight, top = Math.max(0, box.top), bottom = Math.min(innerHeight, box.bottom), left = Math.max(0, box.left), right = Math.min(innerWidth, box.right);
    const x = dir === 'left' ? left + EDGE : dir === 'right' ? right - w - EDGE : (left + right - w) / 2;
    let y = dir === 'up' ? top + EDGE : dir === 'down' ? bottom - h - EDGE : (top + bottom - h) / 2;
    const own = bar.getBoundingClientRect(), under = at => at < own.bottom && at + h > own.top || [at, at + h].some(edge => lidAt(x + w / 2, Math.min(innerHeight - 1, Math.max(0, edge)), el));
    if (dir === 'up' || dir === 'down') for (const by = dir === 'up' ? EDGE : -EDGE, start = y; Math.abs(y - start) < (bottom - top) / 2 && under(y);) y += by;
    arrow.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
  }

  // A few beats of the ring where it is new, then it stays still.
  let beats = null;
  function beat() {
    beats?.cancel();
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    beats = ring.animate([{ opacity: 1 }, { opacity: .55 }], { duration: 550, iterations: 6, direction: 'alternate', easing: 'ease-in-out' });
  }

  // Marks on rows of the game's, each kept while it says the same.
  function tag(tags) {
    const kept = new Set();
    for (const { el, text, tone } of tags) {
      const sign = `${tone}|${text}`;
      let mark = el.querySelector(`:scope > [${TAG}]`);
      if (mark?.getAttribute(TAG) !== sign) {
        mark?.remove();
        mark = document.createElement('span');
        mark.setAttribute(TAG, sign);
        mark.style.cssText = `${GameLook.badge(tone, true)}flex:none;align-self:center;margin-left:4px;pointer-events:none;`;
        mark.textContent = text;
        el.append(mark);
      }
      kept.add(mark);
    }
    untag(kept);
  }
  function untag(but = new Set()) {
    for (const el of document.querySelectorAll(`[${TAG}]`)) if (!but.has(el)) el.remove();
  }

  // --- Drawing ---

  // Over the game's page, and under the drawer.
  const CSS = `
    .gd-bar { position: fixed; z-index: 2; left: 50%; transform: translateX(-50%); width: min(440px, calc(100vw - 16px)); padding: 8px 10px; background: var(--page); border-radius: 8px;
      box-shadow: 0 0 0 1px var(--line), 0 4px 18px rgb(0 0 0 / .7); }
    .gd-bar[data-at="bottom"] { bottom: calc(10px + env(safe-area-inset-bottom, 0px)); }
    .gd-bar[data-at="top"] { top: calc(10px + env(safe-area-inset-top, 0px)); }
    .gd-top { display: flex; align-items: center; gap: 6px; min-width: 0; }
    .gd-top .gd-who { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; ${GameLook.stroke} }
    .gd-top small { flex: none; font-size: .75rem; color: var(--muted); font-variant-numeric: tabular-nums; }
    .gd-say { display: flex; align-items: center; gap: 6px; margin-top: 6px; }
    .gd-say p { flex: 1; min-width: 0; margin: 0; }
    .gd-say p.wait { color: var(--muted); }
    .gd-bar .key { flex: none; min-height: 30px; padding: 0 9px; font-size: .75rem; }
    .gd-bar .key.main { color: var(--go); }
    .gd-bar .track { height: 4px; margin-top: 8px; }
    .gd-bar[hidden], .gd-way[hidden] { display: none; }
    .gd-way { position: fixed; z-index: 1; left: 0; top: 0; pointer-events: none; }
    .gd-way > div { display: flex; align-items: center; gap: 6px; padding: 6px 12px 6px 8px; border-radius: 999px; background: var(--page); color: ${GameLook.schemes.green.lit}; font-weight: 700; white-space: nowrap;
      box-shadow: 0 0 0 2px ${GameLook.schemes.green.lit}, 0 4px 18px rgb(0 0 0 / .7); animation: gd-nudge .6s ease-in-out 8 alternate; }
    .gd-way [data-dir="up"] { --by: 0, -6px; } .gd-way [data-dir="down"] { --by: 0, 6px; } .gd-way [data-dir="left"] { --by: -6px, 0; } .gd-way [data-dir="right"] { --by: 6px, 0; }
    .gd-way [data-dir="up"] svg { rotate: 180deg; } .gd-way [data-dir="left"] svg { rotate: 90deg; } .gd-way [data-dir="right"] svg { rotate: -90deg; }
    @keyframes gd-nudge { to { transform: translate(var(--by)); } }
    @media (prefers-reduced-motion: reduce) { .gd-way > div { animation: none; } }
  `;
  let bar = null, arrow = null, farewell = 0;

  // The rings are drawn in the game's page, beside what they mark, so that
  // the browser scrolls them with it: drawn over the page, they would
  // follow a frame or more behind. Over the page's own content, under its fixed bars.
  const ringed = (name, line) => {
    const el = document.createElement('div');
    el.setAttribute(RING, name);
    el.setAttribute('aria-hidden', 'true');
    el.style.cssText = `display:none;position:absolute;left:0;top:0;margin:0;box-sizing:border-box;z-index:5;pointer-events:none;border-radius:8px;border:2px ${line} ${GameLook.schemes.green.lit};box-shadow:0 0 0 2px rgb(0 0 0 / .6), 0 0 14px 2px ${GameLook.schemes.green.lit};`;
    return el;
  };
  let ring = null, ringTo = null;

  // Puts a ring in what scrolls with an element: the list or window it is
  // scrolled in, or the outermost of the page's elements that places its
  // content. `loose` when a list scrolls it that can't hold the ring.
  const loose = new Set();
  function house(el, over) {
    if (!over) return;
    let home = null, free = false;
    for (let up = over.parentElement; up && up !== document.body; up = up.parentElement) {
      const s = getComputedStyle(up), placed = s.position !== 'static' || s.transform !== 'none';
      if (placed) { home = up; free = false; }
      if (s.position === 'fixed' || s.position === 'sticky') break;
      if (scrolls(up, s)) {
        if (home) break;
        free = true;
      }
    }
    home = home || document.body;
    if (el.parentElement !== home) home.append(el);
    loose[free ? 'add' : 'delete'](el);
  }

  function mount() {
    const box = document.createElement('div');
    box.innerHTML = `<div class="gd-bar" data-at="bottom" role="status" aria-label="Next step" hidden></div><div class="gd-way" aria-hidden="true" hidden></div>`;
    [bar, arrow] = box.children;
    all = document.getElementsByTagName('*');
    ring = ringed('press', 'solid');
    ringTo = ringed('drop', 'dashed');
    Dock.over(box, CSS);
    bar.addEventListener('click', e => {
      const act = e.target.closest('[data-guide]')?.dataset.guide;
      if (act === 'stop') stop();
      else if (act === 'skip') skip();
      else if (act === 'show' && target) bring(target);
      else if (act === 'show' && far) { reach(far); plan(SOON_MS); }
      else if (act === 'go' && aimed?.link) visit(aimed.link);
      else if (act === 'list') Dock.open('training');
    });
    const heed = { capture: true, passive: true };
    // What a press changes is looked at sooner than other changes.
    document.addEventListener('click', () => { if (on) { pressed = performance.now(); news(); } }, heed);
    let from = null;
    document.addEventListener('pointerdown', e => { dragging = on && !!drop && !!target?.contains(e.target); holding = on && !!board?.contains(e.target); from = dragging && holding ? e : null; }, heed);
    // Once the row is on its way the ring round it would only trail behind.
    document.addEventListener('pointermove', e => { if (from && Math.hypot(e.clientX - from.clientX, e.clientY - from.clientY) >= DRAGGED) { from = null; away = true; ring.style.display = 'none'; } }, heed);
    const release = () => {
      from = null;
      const was = holding;
      dragging = holding = away = false;
      // The drop is drawn a moment later: looked at as soon as what a press changes.
      if (on && was) { pressed = performance.now(); news(); }
    };
    for (const end of ['pointerup', 'pointercancel', 'touchend', 'touchcancel']) addEventListener(end, () => { if (dragging) sight(); if (dragging || holding) release(); }, heed);
    document.addEventListener('visibilitychange', () => { release(); news(); });
    PAGE_LINK.onUpdate(updated);
    HandMarks.onVerdict(news);
    addEventListener('resize', () => { if (on) { stir(); sight(); } }, heed);
    document.addEventListener('scroll', () => { if (on) { scrolled = performance.now(); sight(); } }, heed);
  }

  // Once a scroll has gone on for a moment: whether what is to be pressed is still seen, and the bar clear of it.
  let sighting = 0;
  function sight() {
    if (sighting) return;
    sighting = setTimeout(() => { sighting = 0; if (on && holding) point(); else if (on) { draw(); place(); } }, 150);
  }

  function visit(path) {
    let there = false;
    try { there = PageProbes.read('visit', document.documentElement, null, path).data === true; } catch { /* the page's world can't be reached: loaded as a link would */ }
    if (!there) location.assign(path);
  }

  // The rings kept on what they mark for a moment, frame by frame, after anything that can move it on the page: a
  // window sliding in, a card opening above it. Scrolling needs none of it.
  const STIR_MS = 500;
  let frame = 0, until = 0, stirred = false;
  function stir() {
    until = performance.now() + STIR_MS;
    stirred = true;
    frame = frame || requestAnimationFrame(step);
  }
  function step() {
    frame = 0;
    if (!on) return;
    settleRings();
    if (holding) {
      // Picked up as the window slid in, before there was an arrow: once, when all has come to rest.
      if (stirred) { stirred = false; setTimeout(() => { if (on && holding) point(); }, until - performance.now()); }
      return;
    }
    if (performance.now() < until) frame = requestAnimationFrame(step);
    else if (stirred) { stirred = false; draw(); place(); }
  }

  // Each ring moved by how far it is from where it belongs, wherever it is placed from.
  function settleRings() {
    if (!ring) return;
    const box = over => over?.isConnected ? over.getBoundingClientRect() : null;
    const jobs = [[ring, target], [ringTo, drop]].map(([el, over]) => ({ el, to: box(over), shown: el.style.display !== 'none' }))
      .map(j => ({ ...j, seen: !!j.to?.width && !(away && j.el === ring) && j.el.isConnected && !(loose.has(j.el) && !inSight(j.el === ring ? target : drop)) }));
    for (const j of jobs) if (j.seen !== j.shown) j.el.style.display = j.seen ? 'block' : 'none';
    for (const { el, to, seen } of jobs) {
      if (!seen) continue;
      const at = el.getBoundingClientRect(), dx = to.left - 4 - at.left, dy = to.top - 4 - at.top;
      if (Math.abs(dx) > .5) el.style.left = `${parseFloat(el.style.left) + dx}px`;
      if (Math.abs(dy) > .5) el.style.top = `${parseFloat(el.style.top) + dy}px`;
      if (Math.abs(to.width + 8 - at.width) > .5) el.style.width = `${to.width + 8}px`;
      if (Math.abs(to.height + 8 - at.height) > .5) el.style.height = `${to.height + 8}px`;
    }
  }

  // The rings on what they mark, the bar on whichever end of the page is clear of it and, where it can be, of the open window's foot, and the arrow to it when it is out of sight.
  function place() {
    settleRings();
    const seen = () => target?.isConnected && !bar.hidden && inSight(target) ? target.getBoundingClientRect() : null;
    let b = seen();
    if (!bar.hidden) {
      const { at } = bar.dataset;
      clear(b);
      // What lay under it can be seen now, or be under the window's own foot.
      if (on && bar.dataset.at !== at) { draw(); b = seen(); }
    }
    point();
    if (b && beatKey !== aimKey) { beatKey = aimKey; beat(); }
  }
  // Whether the bar at the bottom would lie over a button of the open window that stays put as its content scrolls:
  // Pick, Hire, Close. They are pressed next, or by a player who wants something else.
  function footUnder(h) {
    if (!panel?.isConnected) return false;
    const { left, right } = bar.getBoundingClientRect();
    return [...panel.querySelectorAll('button, [type="button"]')].some(el => {
      const b = el.getBoundingClientRect();
      if (!b.width || b.bottom <= innerHeight - h || b.top >= innerHeight || b.right <= left || b.left >= right) return false;
      for (let up = el.parentElement; up && up !== panel; up = up.parentElement) if (scrolls(up)) return false;
      return true;
    });
  }
  function clear(b) {
    const h = bar.offsetHeight + 20, low = !!b && b.bottom > innerHeight - h, high = !!b && b.top < h;
    if (bar.dataset.at === 'bottom' && !high && (low || footUnder(h))) bar.dataset.at = 'top';
    else if (high && bar.dataset.at === 'top' && !low) bar.dataset.at = 'bottom';
  }

  function draw(last = null) {
    if (!bar) return;
    const step = on && list?.steps.find(s => s.id === current);
    clearTimeout(farewell);
    // Done with what is known while the rest is still being worked out.
    if (!step && on && !last && !list?.whole) last = 'Working out what comes next…';
    if (!step) {
      for (const el of [ring, ringTo]) el.style.display = 'none';
      bar.hidden = !last;
      arrow.hidden = true;
      bar.dataset.html = '';
      if (last) { bar.innerHTML = `<div class="gd-top"><b class="verb go">✓</b><span class="gd-who">${esc(last)}</span></div>`; farewell = setTimeout(() => { bar.hidden = true; }, 5000); }
      return;
    }
    const t = GuideRules.title(step, team), { n, of } = progress();
    const away = !arriving() && (target ? !inSight(target) : !!far);
    const say = trouble ? "Can't read the game's page. Follow the list in the drawer instead." : aimed?.text || 'Looking at the page…';
    const html = `<div class="gd-top"><b class="verb ${t.tone || 'go'}">${esc(t.verb)}</b><span class="gd-who">${esc(t.who)}</span><small>${n + 1} of ${of}</small>
        <button type="button" class="key" data-guide="stop" aria-label="Stop guiding" title="Stop guiding">✕</button></div>
      <div class="gd-say"><p${aimed?.wait ? ' class="wait"' : ''}>${esc(say)}</p>
        ${aimed?.link ? '<button type="button" class="key main" data-guide="go">Go there</button>' : away ? '<button type="button" class="key main" data-guide="show">Show</button>' : ''}
        <button type="button" class="key" data-guide="list">List</button><button type="button" class="key" data-guide="skip">Skip</button></div>
      <div class="track" aria-hidden="true"><b style="width:${(n / of * 100).toFixed(1)}%;background:${GameLook.bar('green')}"></b></div>`;
    bar.hidden = false;
    // Drawn only when it says something new: a button must not go from under a press.
    if (bar.dataset.html === html) return;
    bar.dataset.html = html;
    bar.innerHTML = html;
  }

  // How many of the steps are done, those a newer list no longer has included.
  function progress() {
    const left = open().length, n = finished.size;
    return { n, of: n + left };
  }

  const LIST_CSS = `
    .gd-list { display: grid; gap: 0; margin-top: 8px; }
    .gd-start { display: flex; align-items: center; gap: 8px; margin-top: 8px; }
    .gd-start .track { flex: 1; }
    .gd-start .key { padding: 5px 12px; color: var(--go); }
    .gd-group { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 6px; margin-top: 10px; padding-bottom: 5px; font-size: .75rem; color: var(--muted); }
    .gd-step { display: grid; grid-template-columns: 18px minmax(0, 1fr) auto; align-items: start; gap: 2px 8px; width: 100%; padding: 6px 4px; border: 0; border-top: 1px solid var(--line); background: none; text-align: left; }
    .gd-step:hover { background: var(--field); }
    .gd-step[aria-current] { background: var(--field); border-radius: 4px; outline: 1px solid var(--focus); outline-offset: -1px; }
    .gd-step .no { padding-top: 1px; font-size: .75rem; color: var(--muted); text-align: right; font-variant-numeric: tabular-nums; }
    .gd-step.done { opacity: .55; cursor: default; } .gd-step.done .no { color: var(--go); }
    .gd-what .verb { margin-right: 6px; } .gd-what .who { overflow-wrap: anywhere; ${GameLook.stroke} }
    .gd-what small { display: block; font-size: .75rem; color: var(--muted); overflow-wrap: anywhere; }
    .gd-what .say { color: var(--go); }
  `;

  function listHtml() {
    if (!list) return '';
    const gone = [...finished].filter(([key]) => !list.steps.some(s => s.id === key)).map(([, x]) => x);
    if (!list.steps.length && !gone.length) return '';
    const { n, of } = progress();
    let no = n;
    const row = (step, t, ticked) => {
      const now = on && step.id === current, worth = ticked ? '' : step.perDay != null ? `<span class="tv-val${step.perDay < 0 ? ' neg' : ''}">${step.perDay < 0 ? '−' : '+'}₿${Math.abs(step.perDay).toFixed(3)}<small> a day</small></span>`
        : step.pp != null ? `<span class="tv-val">${step.pp < 0 ? '−' : '+'}${Math.abs(step.pp).toFixed(1)}<small> PP</small></span>` : '';
      // Everyone to move only for the step being done: the rest as a count.
      const few = t.people && !now && t.people.length > FEW + 1 ? t.people.slice(0, FEW) : t.people;
      const people = !ticked && few ? few.map(p => `<small>${p.done ? '✓ ' : ''}${esc(p.who)} → ${esc(p.to)}</small>`).join('') + (few.length < t.people.length ? `<small>and ${t.people.length - few.length} more</small>` : '') : '';
      return `<button type="button" class="gd-step${ticked ? ' done' : ''}" ${ticked ? 'disabled' : `data-step="${esc(step.id)}"`}${now ? ' aria-current="step"' : ''}>
        <span class="no">${ticked ? '✓' : ++no}</span><span class="gd-what"><b class="verb ${t.tone || 'go'}">${esc(t.verb)}</b><span class="who">${esc(t.who)}</span>${t.sub && !ticked ? `<small>${esc(t.sub)}</small>` : ''}${people}${
          now && aimed?.text ? `<small class="say">${esc(aimed.text)}</small>` : !ticked && skipped.has(step.id) ? '<small>Skipped</small>' : ''}</span>${worth}</button>`;
    };
    const groups = Object.entries(GROUPS).map(([key, name]) => {
      const steps = list.steps.filter(s => s.group === key), old = gone.filter(x => x.step.group === key);
      if (!steps.length && !old.length) return '';
      const tags = key === 'plan' && steps.length && behind() ? '<span class="tag">Being worked out again</span>' : key === 'plan' && list.plan && steps.length ? `<span class="tag ${list.plan.cost ? 'warn' : 'up'}">${list.plan.cost ? 'Costs' : '+'}${list.plan.cost ? ' ' : ''}₿${list.plan.perDay.toFixed(2)} a day in all</span>` : '';
      return `<div class="gd-group">${name}${tags}</div>${old.map(x => row(x.step, x.title, true)).join('')}${steps.map(s => row(s, GuideRules.title(s, team), isDone(s))).join('')}`;
    }).join('');
    const key = on ? '<button type="button" class="key" data-guide="stop">Stop</button>' : open().length ? `<button type="button" class="key" data-guide="start"${list.ready ? '' : ' disabled'}>Guide me</button>` : '';
    return `<section class="sec"><div class="sec-head tv-head"><h3>Next steps</h3><span class="grow"></span><span class="tag">${n ? `${n} of ${of} done` : plural(of)}</span></div>
      <div class="gd-start"><div class="track" aria-hidden="true"><b style="width:${of ? (n / of * 100).toFixed(1) : 0}%;background:${GameLook.bar('green')}"></b></div>${key}</div>
      <div class="gd-list">${groups}</div></section>`;
  }
  const plural = n => `${n} step${n === 1 ? '' : 's'}`;

  /** A press in the list (listHtml): true when it was the guide's. */
  function press(e) {
    const step = e.target.closest('[data-step]')?.dataset.step, act = e.target.closest('[data-guide]')?.dataset.guide;
    if (step && list?.ready) { skipped.delete(step); start(step); return true; }
    if (act === 'start') { start(); return true; }
    if (act === 'stop') { stop(); return true; }
    return false;
  }

  /** To be called when the page or the player is another: goes on after a reload, for which the team has to be read. */
  function keep() {
    if (on || list || !Player.gate().ok) return;
    const kept = Bridge.get(KEPT, null);
    if (kept && Date.now() - kept.at < RESUME_MS) TrainingView.ensure();
  }

  const told = ({ looks, spent, longest }) => `${looks} looks${looks ? ` (${(spent / looks).toFixed(1)} ms each, ${longest.toFixed(0)} at most)` : ''}`;
  /** What the guide is at, in words; for the diagnostics. */
  const report = () => `${!list ? 'no steps yet' : `${list.steps.length} steps, ${finished.size} done, ${skipped.size} skipped`}${on ? `, at ${current?.split(':')[0]} (${aimed?.key ?? 'not looked'}, ${target ? 'marked' : 'nothing marked'})` : ', off'}, ${told(whole)} at the whole page, ${told(quick)} after a change${trouble ? `, can't look: ${trouble}` : ''}`;

  return { css: LIST_CSS, mount, take, held, hold, release, weak, again(ms) { must = true; readAgain(ms); },
    unseen: (entries, from) => GuideRules.unseen(GuideRules.readOf(entries, from), facts), listHtml, press, keep, report, start, stop, skip,
    active: () => on,
    /** Whether it says what to press in this open window, or what is waited for there. One it hasn't looked at yet counts, as it is about to. */
    leads: dialog => on && !trouble && (led.dialog && (dialog.contains(led.dialog) || led.dialog.contains(dialog)) ? led.leads : true),
    /** Whether a step waits for a list whose reading began at `from`, or later: that one is to be given as soon as it is ready. */
    waits: from => on && (behind() && from > changedAt || wrong() && from >= sought?.at),
    onChange(fn) { changes.add(fn); }, onStale(fn) { stale.add(fn); } };
})();
