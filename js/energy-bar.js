/*
 *  ENERGY BAR  (plain: no DOM, no network)
 *  What an energy bar holds at any time after it was read, and how long
 *  until it holds more. The game refills the bars once an hour, on the UTC
 *  hour, an hour's worth at once: nothing comes back in between.
 *
 *  A bar is { value, max, regen (an hour), at (when it was read) }, max null
 *  when it isn't known. Times and waits are in milliseconds.
 *
 *    refills(from, to)          how many refills come after `from`, up to and including `to`
 *    held(bar, now)             what it holds, parts of a point included; null without a reading
 *    full(bar, now)             when it is full: { state: 'unknown' | 'full' | 'still' (it
 *                               doesn't refill) | 'filling', ms: how long until then }
 *    until(bar, amount, now)    how long until it holds `amount`; null when it does, or never will
 *    pays(costs, energy)        how many of a list of costs the energy pays for, in order
 *
 *  Runs on the site, in its workers and the in-game tools, and in Node (module.exports).
 */
const EnergyBar = (() => {
  const HOUR = 36e5;
  const hourOf = at => Math.floor(at / HOUR);
  // Less than this is the arithmetic's own noise.
  const NOISE = 1e-9;

  const refills = (from, to) => Math.max(0, hourOf(to) - hourOf(from));
  // Until refills of `regen` have brought `missing`, more than 0.
  const wait = (missing, regen, now) => (hourOf(now) + Math.ceil(missing / regen - NOISE)) * HOUR - now;

  const held = (bar, now) => bar?.value == null ? null
    : Math.min(bar.max ?? Infinity, bar.value + (bar.regen > 0 ? bar.regen * refills(bar.at, now) : 0));

  function full(bar, now) {
    const value = held(bar, now);
    if (value == null || bar.max == null) return { state: 'unknown' };
    if (value >= bar.max) return { state: 'full' };
    return bar.regen > 0 ? { state: 'filling', ms: wait(bar.max - value, bar.regen, now) } : { state: 'still' };
  }

  function until(bar, amount, now) {
    const value = held(bar, now);
    return value != null && value + NOISE < amount && bar.regen > 0 && amount <= (bar.max ?? Infinity) ? wait(amount - value, bar.regen, now) : null;
  }

  function pays(costs, energy) {
    let n = 0, used = 0;
    for (const cost of costs) {
      used += cost;
      if (used > energy + NOISE) break;
      n++;
    }
    return n;
  }

  return { refills, held, full, until, pays };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = EnergyBar;
