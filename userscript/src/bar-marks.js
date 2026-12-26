/*
 *  BAR MARKS
 *  What to use of the player's bars, marked on the bars the game draws:
 *  health, hunger, energy and the like, wherever they are on the page.
 *  The amounts are BarRules'. A bar with something to use carries a
 *  notch at the level to bring it down to, stripes over the stretch above
 *  that, and, where the bar is big enough to be read, a tag with the
 *  amount: amber when it is lost at the next tick, red when a debuff holds
 *  the bar back. A bar with nothing to use is left as the game drew it.
 *
 *  The game changes a bar in place as the player fights, eats or works,
 *  without loading anything, so each bar is read from the component that
 *  draws it: the bar's own, which is given the value, the size and the
 *  refill, under the one that names the skill. A bar of anything else has
 *  no such component over it and is left alone. The next tick is the time
 *  the game loaded for its own countdown, and the debuff the player's.
 */
const BarMarks = (() => {
  const MARK = 'data-irish-bar';
  // A bar's fill, as the game draws one: a box scaled along its track.
  const FILL = 'div[style*="scaleX("]';
  // The smallest track, in pixels, a tag can sit on and leave the bar's own figure to be read.
  const TAG_HEIGHT = 12, TAG_WIDTH = 120;
  // The bars of the last look: { skill, value, why, marked }.
  let last = [];

  GameData.want('gameConfig.getDates');
  GameData.want('gameConfig.getGameConfig');

  const time = (v) => typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN;
  const share = (x) => Math.round(Math.min(Math.max(x, 0), 1) * 1000) / 10;

  // One fixed return time per player and tab. A reload must not restart the clock.
  let timerKey, returnAt = 0, trigger, panel, anchor;
  function saveTimer(end) {
    returnAt = end;
    try {
      if (end) sessionStorage.setItem(timerKey, String(end));
      else sessionStorage.removeItem(timerKey);
    } catch { /* Storage unavailable: keep the current page's timer. */ }
  }

  function deadline(now) {
    const key = 'irish-return-' + Player.me()?._id;
    if (timerKey !== key) {
      removePlanner();
      timerKey = key;
      try { returnAt = Number(sessionStorage.getItem(key)); } catch { returnAt = 0; }
    }
    if (!Number.isFinite(returnAt) || returnAt <= now || returnAt > now + 25 * BarRules.HOUR) {
      if (returnAt !== 0) saveTimer(0);
    }
    return returnAt;
  }

  // Opens or closes the panel. Which side of the button it opens on is
  // chosen once, when it opens, so that its own changes never move it.
  function open(shown) {
    panel.hidden = !shown;
    delete panel.dataset.side;
  }

  function removePlanner() {
    trigger?.remove();
    panel?.remove();
    trigger = panel = anchor = null;
  }

  function control(text, label, action) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = text;
    button.title = label;
    button.setAttribute('aria-label', label);
    button.style.cssText = GameLook.badge('gray', true) + 'cursor:pointer;min-width:36px;height:32px;font-size:14px';
    button.onclick = event => {
      event.preventDefault();
      event.stopPropagation();
      action();
      keep();
    };
    return button;
  }

  // The game puts the refill countdown first in the header's status row,
  // followed by timed effects, a flexible spacer and the online count.
  function countdown(root) {
    for (let node = root; node.parentElement && node.parentElement !== document.body; node = node.parentElement) {
      for (const row of node.parentElement.children) {
        if (row === node || !row.firstElementChild || row.clientHeight > 40 || !row.clientHeight) continue;
        const first = row.firstElementChild;
        if (/^(?:\d+\s*m\s*)?(?:\d+\s*s)?$/.test(first.textContent.trim()) &&
            /\d/.test(first.textContent) && first.querySelector('svg') && getComputedStyle(row).display === 'flex')
          return first;
      }
    }
  }

  const triggerStyle = ';cursor:pointer;position:relative;flex:0 0 auto;height:16px;padding:0 4px;font-size:11px;line-height:1;pointer-events:auto;font-variant-numeric:tabular-nums';
  function createPlanner(root) {
    removePlanner();
    const { colour, schemes } = GameLook;
    anchor = root;
    panel = document.createElement('div');
    panel.hidden = true;
    panel.style.cssText = `position:fixed;z-index:2147483646;width:min(270px,calc(100vw - 16px));box-sizing:border-box;padding:12px;background:${colour.card};color:${colour.text};border:1px solid ${schemes.gray.edge};border-radius:7px;box-shadow:0 6px 20px #0009;font-size:13px;line-height:1.5`;
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;align-items:center;gap:8px';
    const label = document.createElement('b');
    label.textContent = 'Back in';
    label.style.flex = '1';
    const change = delta => {
      const now = Date.now();
      const end = (returnAt || now) + delta * BarRules.HOUR;
      saveTimer(end <= now ? 0 : Math.min(end, now + 24 * BarRules.HOUR));
    };
    const duration = document.createElement('strong');
    duration.style.cssText = 'min-width:54px;text-align:center;font-variant-numeric:tabular-nums';
    row.append(label, control('−', 'One hour less', () => change(-1)), duration,
      control('+', 'One hour more', () => change(1)));
    const advice = document.createElement('div'), note = document.createElement('div');
    advice.style.cssText = `color:${schemes.green.text};margin-top:8px;font-size:16px;font-weight:700`;
    const presets = document.createElement('div');
    presets.style.cssText = 'display:flex;gap:4px;margin:9px 0';
    for (const h of [0, 1, 2, 3, 4, 6]) {
      const pick = control(h ? h + 'h' : 'Auto', h ? 'Return in ' + h + ' hours' : 'Restore automatic advice',
        () => saveTimer(h ? Date.now() + h * BarRules.HOUR : 0));
      pick.style.cssText += ';flex:1;min-width:0;font-size:12px';
      presets.append(pick);
    }
    const custom = document.createElement('div');
    custom.style.cssText = row.style.cssText;
    const input = document.createElement('input');
    input.type = 'time';
    input.setAttribute('aria-label', 'Local return time');
    input.style.cssText = `color-scheme:dark;min-width:0;flex:1;background:${schemes.gray.flat};color:${colour.text};border:1px solid ${schemes.gray.edge};border-radius:4px;height:30px`;
    const apply = control('Set', 'Use next occurrence of this time', () => {
      if (!input.value) return input.focus();
      saveTimer(BarRules.nextReturn(Date.now(), input.value));
    });
    custom.append('Full by', input, apply);
    panel.append(row, advice, note, presets, custom);
    trigger = control('', 'Plan health and food', () => open(panel.hidden));
    root.after(trigger);
    document.body.append(panel);
  }

  function planner(root, plan, now) {
    if (anchor !== root || !trigger?.isConnected || !panel?.isConnected) createPlanner(root);
    const minutes = Math.ceil((returnAt - now) / 60000);
    const hours = Math.ceil(minutes / 60);
    const duration = !returnAt ? 'Auto' : (minutes >= 60 ? Math.floor(minutes / 60) + 'h' : '') +
      (minutes % 60 ? minutes % 60 + 'm' : '');
    const caption = '◷ ' + duration +
      (plan.hits ? ' · ' + plan.hits + (plan.hits === 1 ? ' hit' : ' hits') : '') +
      (plan.meals ? ' · Eat ' + plan.meals : '') + ' ▾';
    const colour = returnAt ? 'green' : 'gray';
    if (trigger.dataset.colour !== colour) {
      trigger.dataset.colour = colour;
      trigger.style.cssText = GameLook.badge(colour, true) + triggerStyle;
    }
    // While the panel is open the button keeps its caption: a new one would
    // change its width, move the header's row and the panel with it. The
    // panel says the same, and the button catches up once it is closed.
    if (panel.hidden && (trigger.dataset.caption !== caption || trigger.dataset.width !== String(root.parentElement.clientWidth))) {
      trigger.dataset.width = root.parentElement.clientWidth;
      trigger.dataset.caption = caption;
      trigger.textContent = caption;
      trigger.title = caption;
      if (root.parentElement.scrollWidth > root.parentElement.clientWidth)
        trigger.textContent = '◷ ' + duration + ' ▾';
    }
    trigger.setAttribute('aria-expanded', String(!panel.hidden));
    if (panel.hidden) return;
    const [row, advice, note] = panel.children;
    row.children[1].disabled = !returnAt;
    row.children[3].disabled = hours >= 24;
    row.children[2].textContent = duration;
    advice.textContent = plan.hits + (plan.hits === 1 ? ' hit' : ' hits') + ' · Eat ' + plan.meals;
    const day = new Date(returnAt).toDateString() === new Date(now).toDateString() ? 'today' : 'tomorrow';
    const end = Figures.time(returnAt);
    note.textContent = BarRules.amount(plan.target) + ' HP after hits, before eating. ' +
      (returnAt ? plan.ticks + (plan.ticks === 1 ? ' refill' : ' refills') + ' before normal advice resumes ' + day + ' at ' + end + '.'
        : 'Choose hours or set the next local time.');
    // Below the button, or above it held by its bottom edge, so that a note
    // that wraps differently grows the panel away from the button.
    const rect = trigger.getBoundingClientRect();
    panel.style.left = Math.max(8, Math.min(rect.right - panel.offsetWidth, innerWidth - panel.offsetWidth - 8)) + 'px';
    panel.dataset.side ||= rect.bottom + panel.offsetHeight + 8 < innerHeight ? 'below' : 'above';
    if (panel.dataset.side === 'below') {
      panel.style.top = rect.bottom + 5 + 'px';
      panel.style.bottom = '';
    } else {
      panel.style.top = '';
      panel.style.bottom = Math.max(4, innerHeight - rect.top + 5) + 'px';
    }
  }

  document.addEventListener('pointerdown', e => {
    if (panel && !panel.hidden && !panel.contains(e.target) && !trigger.contains(e.target)) open(false);
  }, true);
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && panel && !panel.hidden) { open(false); trigger.focus(); }
  });

  // Draws a bar's mark, or with nothing to use takes it off. The stripes
  // and the notch go in the bar's track, which clips them to its shape; the
  // tag over the bar's far end, where the game writes the refill. All of it
  // lets clicks through to the bar. True when the bar carries a mark.
  function mark(fill, bar, plan, foodIcon, timer) {
    const track = fill.parentElement, root = track?.parentElement;
    if (!root) return false;
    let band = track.querySelector(`:scope > [${MARK}]`), tag = root.querySelector(`:scope > [${MARK}]:not([data-irish-meal])`);
    let meal = root.querySelector(':scope > [data-irish-meal]');
    if (!plan) { band?.remove(); tag?.remove(); meal?.remove(); return false; }
    // Attack and Defend centre a small HP track on their lower edge.
    // Leave its number visible and use the space alongside the track.
    const button = bar.skill === 'health' && /^\/battle\//.test(location.pathname)
      ? root.closest('button,[role="button"]') : null;
    const space = button ? Math.floor(button.getBoundingClientRect().right - root.getBoundingClientRect().right) : 0;
    const beside = space >= 28;
    const tagged = !timer && (beside || (track.clientHeight >= TAG_HEIGHT && track.clientWidth >= TAG_WIDTH));
    const from = share(plan.target / bar.max), to = share(bar.value / bar.max), text = plan.hits
      ? `${plan.hits} hit${plan.hits === 1 ? '' : 's'}` : `use ${BarRules.amount(plan.use)}`;
    const showMeal = beside && plan.meals > 0;
    const sign = [plan.why, from, to, text, tagged, space, bar.reverse, plan.meals, !!foodIcon].join('|');
    if (!showMeal) meal?.remove();
    else if (meal?.getAttribute(MARK) !== sign) {
      meal?.remove();
      meal = document.createElement('span');
      meal.setAttribute(MARK, sign);
      meal.setAttribute('data-irish-meal', '');
      meal.setAttribute('aria-label', 'Eat ' + plan.meals + ' food');
      meal.style.cssText = GameLook.badge('red', true) + 'position:absolute;right:calc(100% + 2px);top:50%;'
        + 'transform:translateY(-50%);height:15px;z-index:2;pointer-events:none;gap:2px;padding:0 2px;font-size:10px';
      meal.append(foodIcon ? foodIcon.cloneNode(true) : 'Eat ', String(plan.meals));
      root.append(meal);
    }
    if (!plan.use) { band?.remove(); tag?.remove(); return showMeal; }
    if (band?.getAttribute(MARK) === sign && !!tag === tagged) return true;
    const near = bar.reverse ? 'right' : 'left', far = bar.reverse ? 'left' : 'right';
    if (!band) {
      if (getComputedStyle(track).position === 'static' || getComputedStyle(root).position === 'static') return false;
      band = document.createElement('div');
      track.append(band);
    }
    band.setAttribute(MARK, sign);
    band.style.cssText = `position:absolute;top:0;bottom:0;${near}:${from}%;width:${Math.max(0, to - from)}%;min-width:2px;pointer-events:none;`
      + 'background:repeating-linear-gradient(135deg,rgb(0 0 0/.7) 0 2px,transparent 2px 4px);'
      + `box-shadow:inset ${bar.reverse ? '-2px' : '2px'} 0 0 #fff;transition:${near} .3s ease,width .3s ease;`;
    band.style.display = from >= to ? 'none' : '';
    if (!tagged) { tag?.remove(); return true; }
    if (!tag) {
      tag = document.createElement('span');
      root.append(tag);
    }
    tag.setAttribute(MARK, sign);
    tag.style.cssText = `position:absolute;top:0;${far}:0;height:100%;z-index:2;pointer-events:none;`
      + `${GameLook.badge(plan.why === 'debuff' ? 'red' : 'amber', true)}line-height:1;`;
    if (beside) {
      tag.style.cssText += 'right:auto;left:calc(100% + 2px);top:50%;transform:translateY(-50%);height:15px;'
        + 'padding:0 2px;font-size:10px;letter-spacing:normal;text-transform:none;font-variant-numeric:tabular-nums;';
      tag.setAttribute('aria-label', text);
      tag.textContent = text;
      if (tag.offsetWidth > space - 3) tag.textContent = '×' + plan.hits;
    } else {
      tag.removeAttribute('aria-label');
      tag.textContent = text;
    }
    return true;
  }

  /** Takes every mark off the page. */
  function clear() {
    removePlanner();
    for (const el of document.querySelectorAll(`[${MARK}]`)) el.remove();
  }

  /**
   * Looks at the bars on the page and marks them as they stand now: called
   * again and again, since the game redraws them at any time. Nothing is
   * read until the player is known to be one the tools are for.
   */
  function keep() {
    try {
      last = [];
      if (!document.querySelector(FILL)) return removePlanner();
      if (!Player.gate().ok) { clear(); return; }
      const now = Date.now(), tick = time(GameData.get('gameConfig.getDates')?.nextRegenAt), { buffEnd, debuffEnd } = Player.effects();
      // Each fill's bar, as the bar's component and the skill's over it were given it.
      const { data: bars, els: fills } = PageProbes.read('bars', document, FILL);
      const armor = Player.me()?.skills?.armor;
      const base = GameData.get('gameConfig.getGameConfig')?.battle?.healthCost ??
        Math.max(0, ...bars.filter(b => b.skill === 'health').map(b => b.minimum || 0));
      const cost = base * (1 - (armor?.totalAfterSoftCap ?? armor?.total ?? 0) / 100);
      const hunger = bars.find(b => b.skill === 'hunger');
      const timing = { now, tick, buffEnd, debuffEnd, returnAt: deadline(now) };
      const header = bars.find(b => b.skill === 'health' && fills[b.at].parentElement.clientWidth >= TAG_WIDTH &&
        !fills[b.at].closest('[data-intel]') && !/attack|defend/i.test(fills[b.at].closest('button,[role="button"]')?.textContent || ''));
      const clock = header && (anchor?.isConnected && anchor.parentElement.parentElement.contains(fills[header.at]) ? anchor : countdown(fills[header.at]));
      let mounted = false;
      const allowance = hunger && BarRules.plan({ ...hunger, ...timing })?.use;
      const foodIcon = hunger && fills[hunger.at].parentElement.parentElement.querySelector('svg');
      const meals = allowance ? Math.min(allowance, Math.floor(hunger.value)) : 0;
      for (const { at, ...bar } of bars) {
        let plan = BarRules.plan({ ...bar, ...timing });
        if (bar.skill === 'health' && plan) {
          plan = BarRules.fight(plan, bar.value, cost, meals);
        }
        const timer = clock?.parentElement.parentElement.contains(fills[at]);
        if (clock && header.at === at && plan) { planner(clock, plan, now); mounted = true; }
        last.push({ skill: bar.skill, value: bar.value, why: plan?.use ? plan.why : null, marked: mark(fills[at], bar, plan, foodIcon, timer) });
      }
      if (!mounted) removePlanner();
    } catch { clear(); }
  }

  /** The last look in a line: the bars by name, which are marked and why, and where the times came from. */
  function report() {
    const { debuffEnd, buffEnd } = Player.effects(), now = Date.now();
    const bars = last.map(b => `${b.skill}${b.why ? ` (${b.why}${b.marked ? '' : ', not drawn'})` : ''}`).join(', ') || 'none';
    return `${bars} · next tick ${Number.isFinite(time(GameData.get('gameConfig.getDates')?.nextRegenAt)) ? 'as the game loaded it' : 'not loaded: taken as the next hour'}`
      + ` · debuff ${debuffEnd > now ? (buffEnd > now ? 'after the buff' : 'running') : 'none'}`;
  }

  /** What is left in one of the player's bars, as the game drew it at the last look; null when none was on the page. */
  const left = (skill) => last.find(b => b.skill === skill && Number.isFinite(b.value))?.value ?? null;

  return { keep, left, report };
})();
