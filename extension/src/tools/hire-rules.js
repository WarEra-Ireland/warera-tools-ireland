/*
 *  HIRE RULES
 *  What the marks on the game's candidate cards say, from a hand the model
 *  worker judged (its handOf, the site's Hire tab verdict): each card's
 *  figure is where the candidate ranks among new hands' best, green on the
 *  one to hire; under the cards, one line says what to do and what the
 *  figures are. A hand dealt in a disabled company is judged by what the
 *  plan makes of each candidate on the bench there (`bench`). No DOM, no
 *  model.
 *  Runs in the extension and in Node (module.exports).
 */
const HireRules = (() => {
  const pct = p => `${Math.round(p * 100)}%`;
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const coins = n => `₿${Math.abs(n).toFixed(3)}`;
  // How many points under the bar, as the marks show them, still counts as a tie.
  const NEAR = 2;

  // The hand's best when the verdict is to reroll but they are within NEAR
  // points of the bar and earn more than they cost: rerolling is then
  // expected to gain little on them, for a long run of rerolls whose length
  // varies, so hiring them is as good a call. Null otherwise.
  function nearTie(hand) {
    if (hand?.take !== 'reroll' || hand.bar == null) return null;
    const best = (hand.cands || []).find(c => c.i === hand.best);
    return best?.rank != null && best.total >= 0 && Math.round(hand.bar * 100) - Math.round(best.rank * 100) <= NEAR ? best : null;
  }

  /**
   * What to do with a judged hand: { act: 'hire', slot } (a near tie too),
   * { act: 'reroll' }, { act: 'empty' } (leave the slot empty) or
   * { act: null } when it could not be judged.
   */
  function pick(hand) {
    if (hand.error || !hand.take) return { act: null };
    if (hand.take === 'hire' || nearTie(hand)) return { act: 'hire', slot: hand.best };
    return { act: hand.take === 'reroll' ? 'reroll' : 'empty' };
  }

  /**
   * Each card's mark by its slot index: { text, scheme ('green', 'gray' or
   * 'red': one who costs more than they earn) }. Short, to fit between the
   * rarity and the slot number: the one to hire is green with a tick, as
   * is a best candidate just under the bar (a near tie). A candidate the
   * hand could not price gets none.
   */
  function marks(hand) {
    const out = new Map();
    if (!hand || hand.error) return out;
    const { act, slot } = pick(hand);
    for (const c of hand.cands || []) {
      if (c.rank == null) continue;
      const best = act === 'hire' && slot === c.i;
      out.set(c.i, { text: `${best ? '✓ ' : ''}${pct(c.rank)}`, scheme: best ? 'green' : c.total < 0 ? 'red' : 'gray' });
    }
    return out;
  }

  /**
   * The line under the cards, as plain text: what to do with the hand, the
   * bar, and the next reroll's price. `scout`: the hand's Recruiter boost
   * and whether rerolls keep it ('kept', 'dropped' or unknown).
   */
  function legend(hand, { boost = 0, scout = null } = {}) {
    if (hand.error) return `Irish tools: ${hand.error}`;
    if (!hand.take) {
      const missing = (hand.cands || []).find(c => c.missing?.length)?.missing;
      return `Irish tools: these candidates can't be judged${missing ? ` (no ${missing.join(', ')})` : ''}.`;
    }
    const next = hand.next ? ` The next reroll's 10 energy would earn about ${coins(hand.next.money)} otherwise.` : '';
    const scouted = boost > 0 ? ` Your Recruiter scouted this hand (+${boost} Management)${scout === 'kept' ? ', and rerolls keep it' : scout === 'dropped' ? ', which a reroll loses' : ''}.` : '';
    const figures = hand.bench ? 'Each figure: how many new hands\' best they beat, by what your plan makes of them on the bench.'
      : 'Each figure: how many new hands\' best they beat.';
    if (hand.take === 'hire') {
      const place = hand.cands.find(c => c.i === hand.best)?.place;
      // `once`: what the plan does first there; `trade`: whom it moves from there into this company.
      const then = !place ? '' : place.kind === 'bench' ? (place.stays ? ` Your plan puts them to work here, with ${place.company} turned on.`
          : place.full ? ` Your plan finds them a place in ${place.company}, which is full today: hire them, then follow your plan's moves.`
          : ` Your plan ${place.with ? `swaps them with ${place.with} in ${place.company}` : `moves them to ${place.company}`}: hire them, then ${place.with ? 'swap them' : 'move them there'}.`)
        : place.kind === 'here' ? ` They work there ${place.once}.`
        : place.trade ? ` They're worth most in ${place.company}: hire them, then swap them with ${place.trade}, whom your plan moves here.`
        : ` They're worth most in ${place.company}${place.once ? ` ${place.once}` : ''}: hire them, then move them there.`;
      return `Hire the one marked ✓: ${hand.bar == null ? 'it is the best' : `it clears the bar (${pct(hand.bar)})`}.${then} ${figures}${scouted}`;
    }
    if (hand.take === 'noslot') {
      return `No slot to hire into: your plan ${hand.taker ? `moves ${hand.taker} here` : 'disables this company'} and leaves no other slot free. ${figures}${scouted}`;
    }
    const near = nearTie(hand);
    if (near) {
      return `Hire the one marked ✓: they're just under the bar (${pct(near.rank)} against ${pct(hand.bar)}), so rerolling is expected to gain little, and it would take about ${plural(hand.n, 'reroll')}${hand.over || ''} (${hand.n * 10} energy) on average. ${figures}${scouted}`;
    }
    if (hand.take === 'reroll') {
      return `Reroll all: none clears the bar (${pct(hand.bar)}). About ${plural(hand.n, 'reroll')}${hand.over || ''} (${hand.n * 10} energy).${next} ${figures}${scouted}`;
    }
    if (hand.bench) return `Leave the slot empty: your plan has no use for any of them on the bench, and rerolling is unlikely to find one it has.${scouted}`;
    return `Leave the slot empty: nobody here earns more than they cost, and rerolling is unlikely to find one who does.${scouted}`;
  }

  return { pick, marks, legend };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = HireRules;
