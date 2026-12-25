/*
 *  BAR RULES
 *  How much of one of the player's bars to use so that none of what it
 *  refills is lost. On every tick, an hour apart, the game adds a share of
 *  a bar to it, and what would go past full is lost: so before a tick a bar
 *  has to stand at least one refill short of full.
 *
 *  While a pill's debuff runs, the bars that fighting spends are better
 *  left to fill for when it ends. With n ticks left before the end such a
 *  bar may stand n refills short of full and still be full then: anything
 *  above that is lost whenever it is used, so it may as well be used now.
 *  While the buff runs, and for the bars a pill leaves alone, only the next
 *  tick counts.
 *
 *  Runs in the extension and in Node (module.exports).
 */
const BarRules = (() => {
  const HOUR = 3_600_000;
  // The bars a pill's debuff holds back: what fighting spends.
  const FIGHTING = new Set(['health', 'hunger']);
  // Bars spent a whole point at a time.
  const WHOLE = new Set(['hunger']);
  // Less than this is the arithmetic's own noise, not something to use.
  const NOISE = 1e-6;

  /**
   * The first tick after `now`. `known` is a tick's time as the game gave
   * it, which may have passed since; without one the ticks are taken to
   * fall on the hour.
   */
  function nextTick(now, known) {
    if (!Number.isFinite(known)) return (Math.floor(now / HOUR) + 1) * HOUR;
    return known > now ? known : known + (Math.floor((now - known) / HOUR) + 1) * HOUR;
  }

  /** How many ticks fall from `next`, the first of them, to `end`. */
  const ticksUntil = (end, next) => end < next ? 0 : Math.floor((end - next) / HOUR) + 1;

  /**
   * What to do with a bar: { why, ticks, target, use }, or null for a bar
   * that does not refill. A fixed returnAt deadline ('return') overrides
   * the pill schedule for fighting bars. 'debuff' holds the bar
   * back and 'tick' otherwise; `ticks` the refills counted; `target` the
   * level to bring the bar down to; `use` how much that is, 0 when the bar
   * is low enough already. Before a tick the amount is rounded up, so that
   * nothing is lost; under a debuff it is rounded down, so that the bar is
   * full at the end.
   *
   * Takes { skill, value, max, regen } as the game holds the bar, the time
   * `now`, `tick` (a tick's time, when the game gave one), and `buffEnd`
   * and `debuffEnd` (when the player's buff and debuff end, when they have
   * one).
   */
  function plan({ skill, value, max, regen, now, tick, buffEnd, debuffEnd, returnAt }) {
    if (!(max > 0) || !(regen > 0) || !Number.isFinite(value)) return null;
    const manual = FIGHTING.has(skill) && returnAt > now;
    const held = manual || (FIGHTING.has(skill) && debuffEnd > now && !(buffEnd > now));
    const ticks = held ? ticksUntil(manual ? returnAt : debuffEnd, nextTick(now, tick)) : 1;
    const target = Math.max(0, max - ticks * regen), over = Math.min(value, max) - target;
    const step = WHOLE.has(skill) ? 1 : 0.1;
    const use = over <= NOISE ? 0 : (held ? Math.floor((over + NOISE) / step) : Math.ceil((over - NOISE) / step)) * step;
    return { why: manual ? 'return' : held ? 'debuff' : 'tick', ticks, target, use: Math.round(use * 10) / 10 };
  }

  // Count non-dodged attacks. During a debuff the refill budget is a
  // ceiling. Before a normal tick it is the minimum to avoid overflow.
  function attacks(plan, value, cost) {
    if (!plan?.use || !(cost > 0) || !Number.isFinite(cost)) return 0;
    const available = Math.floor((value + NOISE) / cost);
    const budget = value - plan.target;
    const count = plan.why !== 'tick' ? Math.floor((budget + NOISE) / cost)
      : Math.ceil((budget - NOISE) / cost);
    return Math.max(0, Math.min(available, count));
  }

  // Hunger is a separate reminder. Only HP already on the bar funds hits.
  function fight(plan, value, cost, meals) {
    const hits = attacks(plan, value, cost);
    return { ...plan, hits, meals, use: hits * cost, target: Math.max(0, value - hits * cost) };
  }

  /** An amount as a bar shows one: whole, or to a tenth. */
  const amount = (x) => String(Math.round(x * 10) / 10);

  function nextReturn(now, clock) {
    const [hour, minute] = clock.split(':').map(Number);
    const date = new Date(now);
    date.setHours(hour, minute, 0, 0);
    if (+date <= now) date.setDate(date.getDate() + 1);
    return +date;
  }

  return { nextReturn, nextTick, ticksUntil, plan, attacks, fight, amount, HOUR };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = BarRules;
