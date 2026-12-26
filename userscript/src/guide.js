/*
 *  THE GUIDE
 *  Employee Training's steps (StepList) followed in the game itself. While
 *  it is on, a ring marks the one thing to press next on the game's page, a
 *  small bar says what it is, and a step is ticked off once the game has
 *  carried it out. What the steps mean, when they are done and what to
 *  press is GuideRules'; this module hears the game's answers (GameData),
 *  looks at the page (PageProbes' guide), and draws.
 *
 *  It presses nothing: the player does every step. The one thing it does of
 *  itself is scroll the thing to press into view, once.
 *
 *  After a step that changes what the rest is worth (a card, a hire, a
 *  firing, the last of the plan) the employees are read again in the
 *  background (TrainingView gives refresh), once no window is open.
 *
 *  take(list)           a new list of steps, from the summary
 *  listHtml()           the list as Employee Training shows it, '' without one
 *  press(event)         a press in it
 *  onChange(fn), onStale(fn)   the list changed; the team should be read again
 */
const Guide = (() => {
  const TAG = 'data-irish-guide', RING = 'data-irish-ring', OWN = `[${TAG}], [${RING}]`;
  // The page is looked at when it changes: this soon after, and with this many times as long as a look takes between
  // two, fewer right after a press. Changes nothing on the page shows are found by a look now and then.
  const SOON_MS = 60, REST = 6, REST_PRESSED = 2, PRESSED_MS = 1200, IDLE_MS = 2000, IDLE_REST = 40, SCROLL_MS = 150;
  // For how long after a page opens the guide goes on by itself.
  const RESUME_MS = 30 * 60 * 1000;
  // What of the page's elements tells of a change, besides which there are.
  const TELLING = ['class', 'id', 'disabled', 'aria-modal', 'data-visible'];
  // An open window of the game's: drawn beside its page, over it, so nothing under it is to be pressed.
  const PAGE = '#__next', WINDOW = '[role="dialog"][aria-modal="true"]:not([data-visible="false"])', BESIDE = `body > :not(${PAGE})`;
  // Facts kept to lay over later reads.
  const FACTS = 400;
  // Moves named in the list for a step not being done yet.
  const FEW = 3;
  // Between a step done and the team read again: the server may show it late.
  const SETTLE_MS = 4000;
  const KEPT = 'guide';
  const GROUPS = { now: 'Do now', plan: 'Assignments', energy: 'Spend energy' };
  const esc = escapeHtml;

  let list = null, team = null, facts = [], current = null, on = false, skipped = new Set();
  // What was done since the guide's list first came, by step id: its title, kept once a new list no longer has it.
  let finished = new Map();
  // The player's tools with some use left, as the game last listed them: { at, ids }; and those its tool window didn't have, by when.
  let tools = null;
  const lost = new Map();
  let aimed = null, timer = null, staleAt = 0, trouble = null;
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
    if (!team) return;
    let news = false;
    names.forEach((name, i) => {
      if (!GuideRules.ACTS.includes(name) && !GuideRules.READS.includes(name)) return;
      for (const fact of GuideRules.factsOf(name, answers[i].input, answers[i].data, team, answers[i].at)) {
        facts.push(fact);
        GuideRules.apply(team, fact);
        news = true;
      }
    });
    if (!news) return;
    facts = facts.slice(-FACTS);
    settle();
  });

  // A plan that gives a tool the player turns out not to have is made again,
  // as soon as no window is open: nothing the server may show late is waited for.
  // One plan for each tool: when the next one has it all the same, its step is only to be skipped.
  const planned = new Set();
  const missing = id => !planned.has(id) && (lost.get(id) > list.at || (tools?.at > list.at && !tools.ids.includes(id)));
  const wrong = () => !!list && GuideRules.lacks(list.steps, team, missing);
  const check = () => { if (wrong()) staleAt = Date.now() - SETTLE_MS - 1; };

  const isDone = step => GuideRules.done(step, team);
  const open = () => list ? list.steps.filter(s => !isDone(s) && !skipped.has(s.id)) : [];

  // Ticks off what is done, and moves on from it.
  function settle() {
    let fresh = false;
    for (const step of list.steps) {
      if (!isDone(step)) { finished.delete(step.id); continue; }
      if (finished.has(step.id)) continue;
      finished.set(step.id, { step, title: GuideRules.title(step, team) });
      // The plan was made as a whole: it is read again after the last of it.
      if (step.group !== 'plan' || !open().some(s => s.group === 'plan')) fresh = true;
    }
    if (fresh) staleAt = Date.now();
    const left = open();
    if (!left.some(s => s.id === current)) current = left[0]?.id ?? null;
    if (on && !left.length && list.whole) stop({ finished: true });
    draw();
    tell(changes);
  }

  function take(next) {
    // A plan being made again: the steps without it are not followed meanwhile.
    if (on && !next.ready) return;
    if (wrong()) for (const id of list.steps.map(s => s.tool).filter(id => id && missing(id))) planned.add(id);
    list = next;
    team = GuideRules.follow(list, facts);
    // What was done stays ticked while the guide is on: under a name of its
    // own once the new list has the same step to do again, or not at all.
    const was = on ? [...finished] : [];
    finished = new Map(was.map(([key, x], n) => {
      const again = list.steps.find(s => s.id === key);
      return [again && isDone(again) ? key : `past ${n}`, x];
    }));
    settle();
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
    if (id) skipped.delete(id);
    const left = open();
    if (!left.length) return;
    current = left.some(s => s.id === id) ? id : left[0].id;
    on = true;
    aimed = null;
    keepOn();
    // On a phone the drawer lies over what is to be pressed.
    if (!quiet && Dock.covers()) Dock.close();
    watcher?.disconnect();
    watcher = new MutationObserver(changed);
    watcher.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: TELLING });
    look();
    tell(changes);
  }

  function stop({ finished: all = false } = {}) {
    on = false;
    watcher?.disconnect();
    clearTimeout(timer);
    timer = null;
    aimed = target = drop = far = null;
    place();
    untag();
    if (!all) skipped = new Set();
    keepOn();
    draw(all ? 'All steps done.' : null);
    tell(changes);
  }

  function skip() {
    if (current) skipped.add(current);
    aimed = null;
    current = open()[0]?.id ?? null;
    keepOn();
    if (!current && list.whole) { stop(); return; }
    look();
    tell(changes);
  }

  // --- Looking at the page ---

  // The element an aim names, and where it was scrolled to already.
  let target = null, drop = null, shownKey = null;
  // The list to scroll to what it doesn't draw yet, and the key it was scrolled for already.
  let far = null, reached = null;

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
  // A look for something new on the page: soon, but never so often that the page is held up by it.
  function wake() {
    const now = performance.now(), rest = took * (now - pressed < PRESSED_MS ? REST_PRESSED : REST);
    plan(Math.max(SOON_MS, ended + rest - now));
    stir();
  }
  const mine = node => node.nodeType === 1 && node.matches(OWN);
  const changed = records => {
    if (records.some(r => r.type === 'attributes' ? !r.target.closest(OWN) : [...r.addedNodes, ...r.removedNodes].some(n => !mine(n)))) wake();
  };
  let watcher = null;

  function look() {
    clearTimeout(timer);
    timer = null;
    if (!on || !team || document.visibilityState === 'hidden') return;
    const began = performance.now(), afresh = began - freshAt >= IDLE_MS;
    // Not while the page scrolls, which a look would hold up.
    if (began - scrolled < SCROLL_MS) { plan(SCROLL_MS); return; }
    try {
      const inWindow = document.querySelector(`${BESIDE}${WINDOW}, ${BESIDE} ${WINDOW}`) && !document.querySelector(`${PAGE} ${WINDOW}`);
      const { data, els } = PageProbes.read('guide', document, inWindow ? `${BESIDE}, ${BESIDE} *:not(svg *)` : 'body *:not(svg *)', afresh);
      trouble = null;
      // The game goes on to the next hand by itself: the guide follows it there.
      const top = data.windows.at(-1);
      if (top?.kind === 'train' || top?.kind === 'recruit') {
        const about = s => top.kind === 'train' ? ['hand', 'train'].includes(s.kind) && s.emp === top.emp : s.kind === 'recruit' && s.company === top.company;
        const step = list.steps.find(s => s.id === current);
        const other = step && !about(step) && !(step.kind === 'replace' && step.company === top.company) && open().find(about);
        if (other) { current = other.id; tell(changes); }
      }
      const step = list.steps.find(s => s.id === current);
      if (!step) { target = drop = far = null; draw(); return; }
      const was = aimed?.key;
      aimed = GuideRules.aim(step, team, data, { path: location.pathname.replace(/(.)\/$/, '$1'), from: aimed, duration: formatDuration, judging: judging(), wrong: wrong() });
      if (aimed.lost && !lost.has(aimed.lost)) { lost.set(aimed.lost, Date.now()); ToolHistory.gone(aimed.lost); check(); }
      target = aimed.at == null ? null : els[aimed.at] || null;
      drop = aimed.drop == null ? null : els[aimed.drop] || null;
      far = aimed.reach && els[aimed.reach.at] ? { list: els[aimed.reach.at], part: aimed.reach.part } : null;
      tag(aimed.tags.map(t => ({ ...t, el: els[t.at] })).filter(t => t.el));
      const key = `${current}|${aimed.key}`;
      house(ring, target);
      house(ringTo, drop);
      if (target && key !== shownKey) { shownKey = key; beat(); if (!inSight(target)) bring(target); }
      // Once for each time its window is open: the player may scroll away from it.
      if (far && reached !== current) { reached = current; reach(far); plan(SOON_MS); }
      if (!aimed.key.startsWith('tool') || aimed.key === 'tool:open') reached = null;
      if (was !== aimed.key) tell(changes);
    } catch (error) {
      trouble = String(error?.message || error).slice(0, 160);
      target = drop = far = null;
    }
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
    plan(Math.max(IDLE_MS, took * IDLE_REST));
  }

  // Whether the marks on the hand in the open Train or Recruit window are still being worked out.
  const judging = () => [...document.querySelectorAll('[data-irish-train], [data-irish-hire]')].some(m => m.textContent.includes('…'));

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
  // Scrolled into view at once (a smooth scroll stalls on a busy phone), the drawer closed when it lies over it there.
  function bring(el) {
    el.scrollIntoView({ block: 'center', behavior: 'instant' });
    if (Dock.covers(el)) Dock.close();
  }

  // Scrolls the box a long list is in to a part of it.
  function reach({ list: long, part }) {
    let box = long.parentElement;
    while (box && !(box.scrollHeight > box.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(box).overflowY))) box = box.parentElement;
    if (!box) return;
    const b = long.getBoundingClientRect();
    box.scrollTop += b.top + b.height * part - box.getBoundingClientRect().top - box.clientHeight / 2;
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

  const CSS = `
    .gd-bar { position: fixed; z-index: 4; left: 50%; transform: translateX(-50%); width: min(440px, calc(100vw - 16px)); padding: 8px 10px; background: var(--page); border-radius: 8px;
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
    .gd-bar[hidden] { display: none; }
  `;
  let bar = null, farewell = 0;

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
      if (up.scrollHeight > up.clientHeight + 1 && /auto|scroll/.test(s.overflowY) || up.scrollWidth > up.clientWidth + 1 && /auto|scroll/.test(s.overflowX)) {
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
    box.innerHTML = `<div class="gd-bar" data-at="bottom" role="status" aria-label="Next step" hidden></div>`;
    bar = box.firstElementChild;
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
    document.addEventListener('click', () => { if (on) { pressed = performance.now(); wake(); } }, heed);
    document.addEventListener('visibilitychange', () => { if (on) wake(); });
    addEventListener('resize', () => { if (on) { stir(); sight(); } }, heed);
    document.addEventListener('scroll', () => { if (on) { scrolled = performance.now(); sight(); } }, heed);
  }

  // Once a scroll has gone on for a moment: whether what is to be pressed is still seen, and the bar clear of it.
  let sighting = 0;
  function sight() {
    if (sighting) return;
    sighting = setTimeout(() => { sighting = 0; if (on) { draw(); place(); } }, 150);
  }

  function visit(path) {
    let there = false;
    try { there = PageProbes.read('visit', document.documentElement, null, path).data === true; } catch { /* the page's world can't be reached: loaded as a link would */ }
    if (!there) location.assign(path);
  }

  // The rings kept on what they mark for a moment, frame by frame, after anything that can move it on the page: a
  // window sliding in, a card opening above it. Scrolling needs none of it.
  const STIR_MS = 500;
  let frame = 0, until = 0;
  function stir() {
    until = performance.now() + STIR_MS;
    frame = frame || requestAnimationFrame(step);
    function step() {
      frame = 0;
      if (!on) return;
      settleRings();
      if (performance.now() < until) frame = requestAnimationFrame(step);
    }
  }

  // Each ring moved by how far it is from where it belongs, wherever it is placed from.
  function settleRings() {
    if (!ring) return;
    const box = over => over?.isConnected ? over.getBoundingClientRect() : null;
    const jobs = [[ring, target], [ringTo, drop]].map(([el, over]) => ({ el, to: box(over), shown: el.style.display !== 'none' }))
      .map(j => ({ ...j, seen: !!j.to?.width && j.el.isConnected && !(loose.has(j.el) && !inSight(j.el === ring ? target : drop)) }));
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

  // The rings on what they mark, and the bar on whichever end of the page is clear of it.
  function place() {
    settleRings();
    const b = target?.isConnected && !bar.hidden && inSight(target) ? target.getBoundingClientRect() : null;
    if (!b) return;
    const h = bar.offsetHeight + 20, low = b.bottom > innerHeight - h, high = b.top < h;
    if (low && bar.dataset.at === 'bottom' && !high) bar.dataset.at = 'top';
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
      bar.dataset.html = '';
      if (last) { bar.innerHTML = `<div class="gd-top"><b class="verb go">✓</b><span class="gd-who">${esc(last)}</span></div>`; farewell = setTimeout(() => { bar.hidden = true; }, 5000); }
      return;
    }
    const t = GuideRules.title(step, team), { n, of } = progress();
    const away = target ? !inSight(target) : !!far;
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
      const tags = key === 'plan' && list.plan && steps.length ? `<span class="tag ${list.plan.cost ? 'warn' : 'up'}">${list.plan.cost ? 'Costs' : '+'}${list.plan.cost ? ' ' : ''}₿${list.plan.perDay.toFixed(2)} a day in all</span>` : '';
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

  /** Called often: asks for the team again once what was done has settled and no window is open; goes on after a reload. */
  function keep() {
    if (!on && !list && Player.gate().ok) {
      const kept = Bridge.get(KEPT, null);
      if (kept && Date.now() - kept.at < RESUME_MS) TrainingView.ensure();
    }
    if (staleAt && Date.now() - staleAt > SETTLE_MS && !document.querySelector('[role="dialog"][aria-modal="true"]')) { staleAt = 0; tell(stale); }
  }

  const told = ({ looks, spent, longest }) => `${looks} looks${looks ? ` (${(spent / looks).toFixed(1)} ms each, ${longest.toFixed(0)} at most)` : ''}`;
  /** What the guide is at, in words; for the diagnostics. */
  const report = () => `${!list ? 'no steps yet' : `${list.steps.length} steps, ${finished.size} done, ${skipped.size} skipped`}${on ? `, at ${current?.split(':')[0]} (${aimed?.key ?? 'not looked'}, ${target ? 'marked' : 'nothing marked'})` : ', off'}, ${told(whole)} at the whole page, ${told(quick)} after a change${trouble ? `, can't look: ${trouble}` : ''}`;

  return { css: LIST_CSS, mount, take, listHtml, press, keep, report, start, stop, skip,
    active: () => on, onChange(fn) { changes.add(fn); }, onStale(fn) { stale.add(fn); } };
})();
