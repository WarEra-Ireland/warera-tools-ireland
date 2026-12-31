/*
 *  TRAIN RULES
 *  What the marks on the game's training cards say, from a hand the model
 *  worker priced (its trainOf, the site's Train tab): each card's figure is
 *  the profit a day it adds over the employee's career, averaged over their
 *  working days left, from the careers the worker plays out (the price where
 *  they couldn't run); green with a tick on the card to take, amber on each
 *  the careers can't tell from it, red on one that loses. A loss the
 *  careers can't tell from nothing (`nothing`, EmployeeSummary.aboutNothing)
 *  reads "about 0", in gray. Under the cards, one short line says
 *  which card, over what span the figures count, and any caveat. No DOM, no
 *  model.
 *  Runs in the extension and in Node (module.exports).
 */
const TrainRules = (() => {
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const coins = v => `${v < 0 ? '−' : '+'}₿${Figures.num(Math.abs(v))}`;
  const pp = v => `${v < 0 ? '−' : ''}${Figures.num(Math.abs(v), Math.abs(v) >= 10 ? 0 : 1)} PP`;
  const list = names => names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0];

  /** A card's figure: its profit a day over the career (≈ for a card whose outcome is rolled), or its PP. */
  function figure(c) {
    if (c.value == null) return 'not valued';
    if (c.nothing) return 'about 0';
    const v = c.perDay != null ? `${coins(c.perDay)}/day` : pp(c.value);
    return `${c.random ? '≈ ' : ''}${v}`;
  }

  /**
   * What to do with a priced hand: { act: 'take', slot }, { act: 'first',
   * slot, who, to } when the card to take keeps them where they are and
   * they are to be moved before it, or { act: null } when none can be told
   * from the others.
   */
  function pick(train) {
    if (train.error || train.best == null) return { act: null };
    return train.contract?.to ? { act: 'first', slot: train.best, who: train.name || 'this employee', to: train.contract.to } : { act: 'take', slot: train.best };
  }

  /**
   * Each card's mark by its slot: { text, scheme ('green' on the card to
   * take, 'amber' on each within sampling error of it, 'red' on one that
   * loses by more than sampling error, 'gray' otherwise) }. None until the
   * hand is priced.
   */
  function marks(train) {
    const out = new Map();
    if (!train || train.error) return out;
    for (const c of train.cards) {
      const pick = train.best === c.slot, close = !pick && train.closes.includes(c.slot);
      out.set(c.slot, { text: `${pick ? '✓ ' : close ? 'close ' : ''}${figure(c)}`,
        scheme: pick ? 'green' : close ? 'amber' : c.value != null && c.value < 0 && !c.nothing ? 'red' : 'gray' });
    }
    return out;
  }

  /**
   * The line under the cards, as plain text: the card to take, over what
   * span the figures count, then any caveat.
   */
  function legend(train) {
    if (train.error) return `Irish tools: ${train.error}`;
    const title = slot => train.cards.find(c => c.slot === slot).title;
    if (train.best == null) return 'Irish tools: none of these cards can be valued. Pick by the traits.';
    const who = train.name || 'this employee';
    // The span the figures count over: the game's own figure on each card is today's alone.
    const span = train.days ? `over their ${plural(Math.round(train.days), 'working day')} left` : 'over their working life';
    const parts = [`Take ${title(train.best)}: most a day ${span}.`];
    const { closes } = train;
    if (train.behind) parts.push(`Your employees were read before ${who}'s last card, so the figures leave it out.`);
    if (closes.length) parts.push(`${list(closes.map(title))} ${closes.length === 1 ? 'is' : 'are'} close.`);
    if (train.counted) parts.push(train.counted);
    if (train.kept === 'plan') parts.push(`The plan moves ${who} into a disabled company, so these count only while ${who} works.`);
    else if (train.kept === 'closed') parts.push(`The plan disables ${who}'s company: pick the card first. These count only while ${who} works.`);
    else if (train.kept) parts.push(`These count ${who} staying ${train.counted ? 'where the plan puts them' : 'where they work now'}.`);
    const best = train.cards.find(c => c.slot === train.best);
    if (best?.newPlan) parts.push("Its figure leaves out the new plan it brings.");
    // A figure that counts moves says which: without them the card is worth less.
    else if (best?.onPlan) {
      parts.push(best.moves?.length ? `Its figure counts ${list(best.moves.map(([who, where, stays]) => stays ? `leaving ${who} in ${where}` : `moving ${who} to ${where}`))}.`
        : "Its figure counts the moves the trait it gives calls for.");
    }
    // Price to price: the careers give a card's average alone.
    if (train.gamble) parts.push(`It's a gamble: by price, ${Math.round(100 * train.gamble.worse)}% of its outcomes are worth less than ${title(train.gamble.next)}.`);
    if (train.unpriced.length) parts.push(`${list(train.unpriced)} among its outcomes count${train.unpriced.length === 1 ? 's' : ''} as nothing, since the tools can't value ${train.unpriced.length === 1 ? 'it' : 'them'}.`);
    if (best?.leftOut) parts.push(`Its value leaves out ${best.leftOut}, which would add to it.`);
    if (train.contract) {
      parts.push(train.contract.to ? `Move ${who} to ${train.contract.to} first: once it's taken they can't be moved or fired for ${plural(train.contract.days, 'day')}.`
        : `It keeps ${who} where they are: they can't be moved or fired for ${plural(train.contract.days, 'day')}.`);
    }
    const skipped = train.cards.filter(c => c.value == null && c.card !== 'negotiation');
    if (skipped.length) parts.push(`${list(skipped.map(c => c.title))} can't be valued: weigh ${skipped.length === 1 ? 'it' : 'them'} yourself.`);
    if (train.unseen) parts.push(`Figures are prices: in the careers no card changes anything for ${who} where ${train.kept && !train.counted ? 'they work now' : 'the plan puts them'}.`);
    else if (train.cards.some(c => c.value != null) && !train.cards.some(c => c.careers)) parts.push('Figures are prices: the careers could not run.');
    // A fallback's prices assume nobody moves; careers played in the plan
    // (`planned`) count its moves and tools all the same.
    if (train.pricing !== 'done') {
      const valued = train.cards.filter(c => c.value != null), staying = valued.filter(c => !c.planned);
      const where = train.counted ? 'where the plan puts them' : 'where they are';
      const why = train.reason ? ` (${train.reason.replace(/\.$/, '')})` : '';
      if (staying.length === valued.length) parts.push(`Values assume everyone stays ${where}${why}.`);
      else if (staying.length) parts.push(`${list(staying.map(c => c.title))} ${staying.length === 1 ? 'is' : 'are'} valued as if everyone stays ${where}${why}.`);
    }
    return parts.join(' ');
  }

  /**
   * The answer in a few words, for while it is out of sight below, with the
   * slot of the card it is about: { text, scheme, slot (null: what the line
   * under the cards says, or the bar there while the hand is priced) }.
   */
  function below(train) {
    const { act, slot } = train ? pick(train) : {};
    if (!act) return { text: !train ? 'Judging this hand' : train.error ? 'Not judged: see why' : 'No card to pick: see below', scheme: 'gray', slot: null };
    const c = train.cards.find(c => c.slot === slot);
    // Once that card is taken they can't be moved: that has to be known before it is.
    return { text: `✓ ${c.title}${act === 'first' ? ', but move them first' : ` ${figure(c)}`}`, scheme: 'green', slot };
  }

  return { pick, marks, legend, below };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = TrainRules;
