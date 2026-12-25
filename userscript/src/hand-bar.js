/*
 *  THE BAR OF A HAND BEING JUDGED
 *  What goes under the cards of the game's Recruit and Train windows until
 *  their hand is judged: a line saying what is being done, and a bar in
 *  three steps, reading the employees, planning with them, and judging the
 *  hand, which fills by count where there is one. The words and the fills
 *  need no page (progress); make and set draw them.
 *  Runs in the extension and in Node (module.exports).
 */
const HandBar = (() => {
  // The bar's steps, each about as wide as it is long.
  const STEPS = [1, 1, 3];
  // Each stage's step and words, and the words before its count when it has one.
  const DOING = {
    player: [0, 'Finding you'], companies: [0, 'Reading your companies'], employees: [0, 'Reading your employees'],
    plan: [1, 'Planning assignments'], values: [1, 'Valuing trainings'], keep: [1, 'Valuing trainings'],
    hands: [2, 'Judging this hand', 'Comparing with new hands'],
    cards: [2, 'Judging this hand', 'Playing out careers'],
  };

  /**
   * What a hand still being judged waits for: `at` is { stage (Employee
   * Training's, 'hands' for candidates or 'cards' for training cards),
   * done, of (new hands' candidates judged, or careers played) }, or null
   * before anything is known. { text, steps: [{ width, fill (0 to 1, or
   * null: under way, no telling how far) }], part (0 to 1, of the whole bar) }.
   */
  function progress(at) {
    const [step, doing, counting] = DOING[at?.stage] || DOING.player;
    const counted = !!counting && at.of > 0 && at.done != null, fill = counted ? at.done / at.of : null;
    const steps = STEPS.map((width, i) => ({ width, fill: i < step ? 1 : i > step ? 0 : fill }));
    const whole = STEPS.reduce((a, b) => a + b, 0);
    return { text: counted ? `${counting} · ${at.done} of ${at.of}…` : `${doing}…`, steps,
      part: steps.reduce((sum, x) => sum + x.width * (x.fill ?? 0), 0) / whole };
  }

  /** The line and its bar, empty: set fills them. */
  function make() {
    const el = document.createElement('div'), says = document.createElement('div'), bar = document.createElement('div');
    el.style.cssText = 'margin-top:6px;pointer-events:none;font-size:.75rem;line-height:1.35;color:#7AA1A9;text-align:center;';
    says.style.fontVariantNumeric = 'tabular-nums';
    bar.style.cssText = 'display:flex;gap:3px;margin-top:4px;';
    bar.setAttribute('role', 'progressbar');
    bar.setAttribute('aria-label', 'Judging this hand');
    bar.setAttribute('aria-valuemin', '0');
    bar.setAttribute('aria-valuemax', '100');
    for (const width of STEPS) {
      const step = document.createElement('i'), fill = document.createElement('b');
      step.style.cssText = `flex:${width};height:6px;border-radius:99px;background:rgb(0 0 0 / .5);overflow:hidden;`;
      fill.style.cssText = `display:block;height:100%;border-radius:99px;background:${GameLook.bar('green')};`;
      step.append(fill);
      bar.append(step);
    }
    el.append(says, bar);
    return el;
  }

  /** Moves a bar made by make() on to `now` (progress's): only what changed is set, so its motion goes on. */
  function set(el, now) {
    const [says, bar] = el.children;
    if (says.textContent !== now.text) says.textContent = now.text;
    bar.setAttribute('aria-valuenow', String(Math.round(now.part * 100)));
    bar.setAttribute('aria-valuetext', now.text);
    now.steps.forEach(({ fill }, i) => fillTo(bar.children[i].firstChild, fill));
  }

  // A step's fill: `part` of it, or going to and fro while there is no telling (null).
  function fillTo(el, part) {
    const now = part == null ? 'going' : String(part);
    if (el.dataset.part === now) return;
    el.dataset.part = now;
    for (const a of el.getAnimations()) a.cancel();
    const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (part != null) Object.assign(el.style, { width: `${(part * 100).toFixed(1)}%`, opacity: '', transition: still ? '' : 'width .5s linear' });
    else if (still) Object.assign(el.style, { width: '100%', opacity: '.5', transition: '' });
    else {
      Object.assign(el.style, { width: '45%', opacity: '', transition: '' });
      el.animate([{ transform: 'translateX(0)' }, { transform: 'translateX(122%)' }], { duration: 1000, direction: 'alternate', iterations: Infinity, easing: 'ease-in-out' });
    }
  }

  return { progress, make, set };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = HandBar;
