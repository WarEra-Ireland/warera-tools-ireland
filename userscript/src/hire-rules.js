/*
 *  HIRE RULES
 *  What the marks on the game's candidate cards say, from a hand the model
 *  worker judged (its handOf, the site's Hire tab verdict): each card's
 *  figure is where the candidate ranks among new hands' best, green on the
 *  one to hire; under the cards, one line says what to do and what the
 *  figures are. No DOM, no model.
 *  Runs in the extension and in Node (module.exports).
 */
const HireRules = (() => {
  const pct = p => `${Math.round(p * 100)}%`;
  const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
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
   * Each card's mark by its slot index: { text, scheme ('green', 'gray' or
   * 'red': one who costs more than they earn) }. Short, to fit between the
   * rarity and the slot number: the one to hire is green with a tick, as
   * is a best candidate just under the bar (a near tie). A candidate the
   * hand could not price gets none.
   */
  function marks(hand) {
    const out = new Map();
    if (!hand || hand.error) return out;
    const near = nearTie(hand);
    for (const c of hand.cands || []) {
      if (c.rank == null) continue;
      const pick = (hand.take === 'hire' || near) && hand.best === c.i;
      out.set(c.i, { text: `${pick ? '✓ ' : ''}${pct(c.rank)}`, scheme: pick ? 'green' : c.total < 0 ? 'red' : 'gray' });
    }
    return out;
  }

  /**
   * The line under the cards, as plain text: what to do with the hand, the
   * bar, and the next reroll's price. `scout`: the hand's Recruiter boost
   * and whether rerolls keep it ('kept', 'dropped' or unknown).
   */
  function legend(hand, { boost = 0, scout = null } = {}) {
    if (!hand) return 'Irish tools: judging this hand…';
    if (hand.error) return `Irish tools: ${hand.error}`;
    if (!hand.take) {
      const missing = (hand.cands || []).find(c => c.missing?.length)?.missing;
      return `Irish tools: these candidates can't be judged${missing ? ` (no ${missing.join(', ')})` : ''}.`;
    }
    const next = hand.next ? ` The next reroll's 10 energy would earn about ${coins(hand.next.money)} otherwise.` : '';
    const scouted = boost > 0 ? ` Your Recruiter scouted this hand (+${boost} Management)${scout === 'kept' ? ', and rerolls keep it' : scout === 'dropped' ? ', which a reroll loses' : ''}.` : '';
    const figures = 'Each figure: how many new hands\' best they beat.';
    if (hand.take === 'hire') {
      const place = hand.cands.find(c => c.i === hand.best)?.place;
      const then = place ? ` They're worth most in ${place.company}: hire them, then move them there.` : '';
      return `Hire the one marked ✓: ${hand.bar == null ? 'it is the best' : `it clears the bar (${pct(hand.bar)})`}.${then} ${figures}${scouted}`;
    }
    const near = nearTie(hand);
    if (near) {
      return `Hire the one marked ✓: they're just under the bar (${pct(near.rank)} against ${pct(hand.bar)}), so rerolling is expected to gain little, and it would take about ${plural(hand.n, 'reroll')}${hand.over || ''} (${hand.n * 10} energy) on average. ${figures}${scouted}`;
    }
    if (hand.take === 'reroll') {
      return `Reroll all: none clears the bar (${pct(hand.bar)}). About ${plural(hand.n, 'reroll')}${hand.over || ''} (${hand.n * 10} energy).${next} ${figures}${scouted}`;
    }
    return `Leave the slot empty: nobody here earns more than they cost, and rerolling is unlikely to find one who does.${scouted}`;
  }

  return { marks, legend, NEAR };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = HireRules;
