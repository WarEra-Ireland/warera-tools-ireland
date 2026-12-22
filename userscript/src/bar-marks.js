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
  // The bars of the last look, for the diagnostics: { skill, why, marked }.
  let last = [];

  GameData.want('gameConfig.getDates');

  const time = (v) => typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN;
  const share = (x) => Math.round(Math.min(Math.max(x, 0), 1) * 1000) / 10;

  // Draws a bar's mark, or with nothing to use takes it off. The stripes
  // and the notch go in the bar's track, which clips them to its shape; the
  // tag over the bar's far end, where the game writes the refill. All of it
  // lets clicks through to the bar. True when the bar carries a mark.
  function mark(fill, bar, plan) {
    const track = fill.parentElement, root = track?.parentElement;
    if (!root) return false;
    let band = track.querySelector(`:scope > [${MARK}]`), tag = root.querySelector(`:scope > [${MARK}]`);
    if (!plan?.use) { band?.remove(); tag?.remove(); return false; }
    const tagged = track.clientHeight >= TAG_HEIGHT && track.clientWidth >= TAG_WIDTH;
    const from = share(plan.target / bar.max), to = share(bar.value / bar.max), text = `use ${BarRules.amount(plan.use)}`;
    const sign = [plan.why, from, to, text, tagged, bar.reverse].join('|');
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
    if (!tagged) { tag?.remove(); return true; }
    if (!tag) {
      tag = document.createElement('span');
      root.append(tag);
    }
    tag.setAttribute(MARK, sign);
    tag.style.cssText = `position:absolute;top:0;${far}:0;height:100%;z-index:2;pointer-events:none;`
      + `${GameLook.badge(plan.why === 'debuff' ? 'red' : 'amber', true)}line-height:1;`;
    tag.textContent = text;
    return true;
  }

  /** Takes every mark off the page. */
  function clear() {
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
      if (!document.querySelector(FILL)) return;
      if (!Player.gate().ok) { clear(); return; }
      const now = Date.now(), tick = time(GameData.get('gameConfig.getDates')?.nextRegenAt), { buffEnd, debuffEnd } = Player.effects();
      // Each fill's bar, as the bar's component and the skill's over it were given it.
      const { data: bars, els: fills } = PageProbes.read('bars', document, FILL);
      for (const { at, ...bar } of bars) {
        const plan = BarRules.plan({ ...bar, now, tick, buffEnd, debuffEnd });
        last.push({ skill: bar.skill, why: plan?.use ? plan.why : null, marked: mark(fills[at], bar, plan) });
      }
    } catch { /* the game goes on regardless */ }
  }

  /** The last look in a line: the bars by name, which are marked and why, and where the times came from. */
  function report() {
    const { debuffEnd, buffEnd } = Player.effects(), now = Date.now();
    const bars = last.map(b => `${b.skill}${b.why ? ` (${b.why}${b.marked ? '' : ', not drawn'})` : ''}`).join(', ') || 'none';
    return `${bars} · next tick ${Number.isFinite(time(GameData.get('gameConfig.getDates')?.nextRegenAt)) ? 'as the game loaded it' : 'not loaded: taken as the next hour'}`
      + ` · debuff ${debuffEnd > now ? (buffEnd > now ? 'after the buff' : 'running') : 'none'}`;
  }

  return { keep, report };
})();
