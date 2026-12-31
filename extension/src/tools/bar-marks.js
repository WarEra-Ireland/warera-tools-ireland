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
 *  Each bar is read from the component that draws it: the bar's own, which
 *  is given the value, the size and the refill, under the one that names
 *  the skill. A bar of anything else has no such component over it and is
 *  left alone. Marks are kept by LiveMarks, so they move with the bar as
 *  the player fights, eats or works. The next tick is the time the game
 *  loaded for its own countdown, and the debuff the player's.
 */
const BarMarks = (() => {
  const MARK = 'data-irish-bar';
  // A bar's fill, as the game draws one: a box scaled along its track.
  const FILL = 'div[style*="scaleX("]';
  // The two buttons that hit in a battle, which draw the health bar again, small, on their lower edge.
  const HIT_BUTTONS = '[id="attacker-hit-button"],[id="defender-hit-button"]';
  // The smallest track, in pixels, a tag can sit on and leave the bar's own figure to be read.
  const TAG_HEIGHT = 12, TAG_WIDTH = 120;
  // The bars of the last look: { skill, value, why, el }. The picture of food by the hunger bar, for a mark that says to eat.
  let last = [], foodIcon = null;
  // The return timer's place and what it is to say, while there is one: { clock, plan }.
  let timed = null;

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
      marks.look();
    };
    return button;
  }

  // The game puts the refill countdown first in the header's status row,
  // followed by timed effects, a flexible spacer and the online count.
  function countdown(root) {
    for (let node = root; node.parentElement && node.parentElement !== document.body; node = node.parentElement) {
      for (const row of node.parentElement.children) {
        // Drawn anew, the countdown comes after our button.
        const first = row === node ? null : row.firstElementChild === trigger ? trigger?.nextElementSibling : row.firstElementChild;
        // What makes the browser lay the page out comes last: this can be looked for at every update.
        if (first?.querySelector('svg') && /^(?=.*\d)(?:\d+\s*m\s*)?(?:\d+\s*s)?$/.test(first.textContent.trim()) &&
            row.clientHeight && row.clientHeight <= 40 && getComputedStyle(row).display === 'flex')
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

  // Keeps the button beside the countdown, and says on it and in the panel
  // what `plan` comes to. `sized`: the row may have another width now.
  function planner(root, plan, now, sized) {
    if (!trigger || !panel?.isConnected) createPlanner(root);
    else if (anchor !== root || trigger.parentElement !== root.parentElement) {
      // The game drew its row anew: the button goes along, with the panel as it was.
      const focused = document.activeElement === trigger;
      anchor = root;
      root.after(trigger);
      if (focused) trigger.focus({ preventScroll: true });
      sized = true;
    }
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
    if (panel.hidden && (trigger.dataset.caption !== caption || (sized && trigger.dataset.width !== String(root.parentElement.clientWidth)))) {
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
    if (panel && !panel.hidden && !panel.contains(e.target) && !trigger.contains(e.target)) { open(false); marks.changed(); }
  }, true);
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && panel && !panel.hidden) { open(false); trigger.focus(); marks.changed(); }
  });

  // --- The marks on the bars ---

  // A bar's track and what stands beside it. Attack and Defend centre a small
  // health track on their lower edge: `space` is what is left of the button
  // to its right.
  function size(fill) {
    const track = fill.parentElement, root = track.parentElement, button = root.closest('button,[role="button"]');
    return { width: track.clientWidth, height: track.clientHeight,
      space: button ? Math.floor(button.getBoundingClientRect().right - root.getBoundingClientRect().right) : 0 };
  }

  /**
   * What each bar is to carry, from what the game gave it and what the tools
   * know of the player: { why (BarRules.plan's), from and to
   * (the stretch to use, in % of the track; null for none), text, short (for
   * where the text doesn't fit), tag ('over' the bar's end, 'beside' it, or
   * null), space, reverse, meals (food to eat, said beside the bar; 0 for
   * none), icon }. Null for a bar with nothing to use.
   */
  function wanted(found) {
    const now = Date.now(), tick = time(GameData.get('gameConfig.getDates')?.nextRegenAt), { buffEnd, debuffEnd } = Player.effects();
    const armor = Player.me()?.skills?.armor;
    const base = GameData.get('gameConfig.getGameConfig')?.battle?.healthCost ??
      Math.max(0, ...found.filter(b => b.given.skill === 'health').map(b => b.given.minimum || 0));
    const cost = base * (1 - (armor?.totalAfterSoftCap ?? armor?.total ?? 0) / 100);
    const hunger = found.find(b => b.given.skill === 'hunger');
    const timing = { now, tick, buffEnd, debuffEnd, returnAt: deadline(now) };
    const header = found.find(b => b.given.skill === 'health' && b.size.width >= TAG_WIDTH && !b.el.closest('[data-intel]') && !b.el.closest(HIT_BUTTONS));
    const clock = header && (anchor?.isConnected && anchor.parentElement.parentElement.contains(header.el) ? anchor : countdown(header.el));
    const allowance = hunger && BarRules.plan({ ...hunger.given, ...timing })?.use;
    const meals = allowance ? Math.min(allowance, Math.floor(hunger.given.value)) : 0;
    foodIcon = hunger?.el.parentElement.parentElement.querySelector('svg') ?? null;
    timed = null;
    last = [];
    return found.map(({ el, given: bar, size: { width, height, space } }) => {
      let plan = BarRules.plan({ ...bar, ...timing });
      if (bar.skill === 'health' && plan) plan = BarRules.fight(plan, bar.value, cost, meals);
      if (clock && header.el === el && plan) timed = { clock, plan };
      last.push({ skill: bar.skill, value: bar.value, why: plan?.use ? plan.why : null, el });
      const beside = bar.skill === 'health' && /^\/battle\//.test(location.pathname) && space >= 28, eat = beside && plan?.meals > 0 ? plan.meals : 0;
      if (!plan?.use && !eat) return null;
      const timer = clock?.parentElement.parentElement.contains(el), amount = `use ${BarRules.amount(plan.use)}`;
      return { why: plan.why, from: plan.use ? share(plan.target / bar.max) : null, to: share(bar.value / bar.max),
        text: plan.hits ? `${plan.hits} hit${plan.hits === 1 ? '' : 's'}` : amount, short: plan.hits ? '×' + plan.hits : amount,
        tag: timer || !plan.use ? null : beside ? 'beside' : height >= TAG_HEIGHT && width >= TAG_WIDTH ? 'over' : null,
        space, reverse: bar.reverse, meals: eat, icon: !!foodIcon };
    });
  }

  function piece(tag) {
    const el = document.createElement(tag);
    el.setAttribute(MARK, '');
    return el;
  }

  /*
   * Draws a bar's mark, { band, tag, meal }, each there or null, on the bar
   * of `fill`. The stripes and the notch go in the bar's track, which clips
   * them to its shape; the tag over the bar's far end, where the game writes
   * the refill. All of it lets clicks through to the bar.
   */
  function draw(mark, fill, want) {
    const track = fill.parentElement, root = track.parentElement;
    // Each piece at the end of its place, made when it is first wanted there.
    const part = (name, host, tag, needed) => {
      if (!needed) { mark[name]?.remove(); mark[name] = null; return null; }
      mark[name] ||= piece(tag);
      if (mark[name].parentElement !== host) host.append(mark[name]);
      return mark[name];
    };
    const meal = part('meal', root, 'span', want.meals > 0);
    if (meal) {
      meal.setAttribute('data-irish-meal', '');
      meal.setAttribute('aria-label', 'Eat ' + want.meals + ' food');
      meal.style.cssText = GameLook.badge('red', true) + 'position:absolute;right:calc(100% + 2px);top:50%;'
        + 'transform:translateY(-50%);height:15px;z-index:2;pointer-events:none;gap:2px;padding:0 2px;font-size:10px';
      meal.replaceChildren(foodIcon ? foodIcon.cloneNode(true) : 'Eat ', String(want.meals));
    }
    const near = want.reverse ? 'right' : 'left', far = want.reverse ? 'left' : 'right';
    const band = part('band', track, 'div', want.from != null);
    if (band) {
      band.style.cssText = `position:absolute;top:0;bottom:0;${near}:${want.from}%;width:${Math.max(0, want.to - want.from)}%;min-width:2px;pointer-events:none;`
        + 'background:repeating-linear-gradient(135deg,rgb(0 0 0/.7) 0 2px,transparent 2px 4px);'
        + `box-shadow:inset ${want.reverse ? '-2px' : '2px'} 0 0 #fff;transition:${near} .3s ease,width .3s ease;`;
      band.style.display = want.from >= want.to ? 'none' : '';
    }
    const tag = part('tag', root, 'span', !!want.tag);
    if (!tag) return;
    tag.style.cssText = `position:absolute;top:0;${far}:0;height:100%;z-index:2;pointer-events:none;`
      + `${GameLook.badge(want.why === 'debuff' ? 'red' : 'amber', true)}line-height:1;`;
    tag.textContent = want.text;
    if (want.tag === 'beside') {
      tag.style.cssText += 'right:auto;left:calc(100% + 2px);top:50%;transform:translateY(-50%);height:15px;'
        + 'padding:0 2px;font-size:10px;letter-spacing:normal;text-transform:none;font-variant-numeric:tabular-nums;';
      tag.setAttribute('aria-label', want.text);
      if (tag.offsetWidth > want.space - 3) tag.textContent = want.short;
    } else tag.removeAttribute('aria-label');
  }

  // When the clock alone changes an amount: the next tick, the end of a pill's effect, and each minute of the return timer. While
  // the timer's panel is open it stays by its button, wherever that is.
  function next() {
    const now = Date.now(), { buffEnd, debuffEnd } = Player.effects();
    if (panel && !panel.hidden) return now + 500;
    const minute = returnAt > now ? returnAt - (Math.ceil((returnAt - now) / 60000) - 1) * 60000 : null;
    return Math.min(...[BarRules.nextTick(now, time(GameData.get('gameConfig.getDates')?.nextRegenAt)), buffEnd, debuffEnd, minute].filter(t => t > now));
  }

  const marks = LiveMarks.kind({
    name: 'bars', attribute: MARK, probe: 'bars', select: FILL,
    key: bar => bar.skill,
    // Nothing is read until the player is known to be one the tools are for.
    ready: () => Player.gate().ok === true,
    size, wanted, next,
    add(fill, want) {
      // Only on a bar placed as the game's are: the pieces go by its edges.
      if ([fill.parentElement, fill.parentElement.parentElement].some(el => getComputedStyle(el).position === 'static')) return null;
      const mark = {};
      draw(mark, fill, want);
      return mark;
    },
    update: draw,
    remove(mark) { for (const el of [mark.band, mark.tag, mark.meal]) el?.remove(); },
    stands: mark => [mark.band, mark.tag, mark.meal].every(el => !el || el.isConnected),
    after(found, sized) {
      if (!found.length) { last = []; timed = null; }
      if (timed) planner(timed.clock, timed.plan, Date.now(), sized); else removePlanner();
    },
  });
  // The amounts go by these too. A bar the game changed is told of by React.
  GameData.onChange(names => { if (names.some(name => name === 'user.getMe' || name.startsWith('gameConfig.'))) marks.changed(); });
  Player.onGate(marks.changed);

  /** The last look in a line: the bars by name, which are marked and why, and where the times came from. */
  function report() {
    const { debuffEnd, buffEnd } = Player.effects(), now = Date.now();
    const bars = last.map(b => `${b.skill}${b.why ? ` (${b.why}${b.el.parentElement?.querySelector(`:scope > [${MARK}]`) ? '' : ', not drawn'})` : ''}`).join(', ') || 'none';
    return `${bars} · ${last.length} of the ${document.querySelectorAll(FILL).length} bars drawn are the player's · next tick ${Number.isFinite(time(GameData.get('gameConfig.getDates')?.nextRegenAt)) ? 'as the game loaded it' : 'not loaded: taken as the next hour'}`
      + ` · debuff ${debuffEnd > now ? (buffEnd > now ? 'after the buff' : 'running') : 'none'}`;
  }

  /** What is left in one of the player's bars, as the game drew it at the last look; null when none was on the page. */
  const left = (skill) => last.find(b => b.skill === skill && Number.isFinite(b.value))?.value ?? null;

  return { left, report };
})();
