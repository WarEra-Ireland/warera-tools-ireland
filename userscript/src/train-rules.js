/*
 *  TRAIN RULES
 *  What the marks on the game's training cards say, from a hand the model
 *  worker priced (its trainOf, the site's Train tab): each card's figure is
 *  the profit a day it adds, averaged over the employee's working days left,
 *  green with a tick on the card to take; under the cards, one short line
 *  says which card, over what span the figures count, and any caveat. No
 *  DOM, no model.
 *  Runs in the extension and in Node (module.exports).
 */
const TrainRules = (() => {
  const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
  const coins = v => `${v < 0 ? '−' : '+'}₿${Math.abs(v).toLocaleString('en', { maximumFractionDigits: 3 })}`;
  const pp = v => `${v < 0 ? '−' : ''}${Math.abs(v) >= 10 ? Math.round(Math.abs(v)).toLocaleString('en') : Math.abs(v).toFixed(1)} PP`;
  const list = names => names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0];

  /** A card's figure: its profit a day over the career (≈ for a card whose outcome is rolled), or its PP. */
  function figure(c) {
    if (c.value == null) return 'not valued';
    const v = c.perDay != null ? `${coins(c.perDay)}/day` : pp(c.value);
    return `${c.random ? '≈ ' : ''}${v}`;
  }

  /**
   * Each card's mark by its slot: { text, scheme ('green' on the card to
   * take, 'red' on one that loses, 'gray' otherwise) }. None until the hand
   * is priced.
   */
  function marks(train) {
    const out = new Map();
    if (!train || train.error) return out;
    for (const c of train.cards || []) {
      const pick = train.best === c.slot;
      out.set(c.slot, { text: `${pick ? '✓ ' : ''}${figure(c)}`, scheme: pick ? 'green' : c.value != null && c.value < 0 ? 'red' : 'gray' });
    }
    return out;
  }

  /**
   * The line under the cards, as plain text: the card to take, over what
   * span the figures count, then any caveat. `waited`: seconds since the hand was asked about,
   * while it is being priced.
   */
  function legend(train, { waited = 0 } = {}) {
    if (!train) return `Irish tools: working out this hand…${waited >= 2 ? ` (${Math.round(waited)} s)` : ''}`;
    if (train.error) return `Irish tools: ${train.error}`;
    const title = slot => train.cards.find(c => c.slot === slot)?.title || 'that card';
    if (train.best == null) return train.none ? 'Irish tools: none of these cards can be valued. Pick by the traits.' : 'Irish tools: working out this hand…';
    const who = train.name || 'this employee';
    // The span the figures count over: the game's own figure on each card is today's alone.
    const span = train.days ? `over their ${plural(Math.round(train.days), 'working day')} left` : 'over their working life';
    const parts = [];
    const sim = train.sim;
    if (sim && !sim.moved) {
      parts.push(`Take ${title(train.best)}: with the trainings that follow, it earns about ${pp(sim.pp)} more than ${title(sim.over)} ${span}.`);
    } else {
      parts.push(`Take ${title(train.best)}: most a day ${span}.`);
      if (sim) parts.push(`The career simulation has ${title(sim.best)} ahead by about ${pp(sim.pp)} but leaves out the move ${title(train.best)} counts on: weigh the two.`);
    }
    if (train.gamble) parts.push(`It's a gamble: ${Math.round(100 * train.gamble.worse)}% of its outcomes are worth less than ${title(train.gamble.next)}.`);
    if (train.unpriced?.length) parts.push(`${list(train.unpriced)} among its outcomes count${train.unpriced.length === 1 ? 's' : ''} as nothing, since the tools can't value ${train.unpriced.length === 1 ? 'it' : 'them'}.`);
    const best = train.cards.find(c => c.slot === train.best);
    if (best?.leftOut) parts.push(`Its value leaves out ${best.leftOut}, which would add to it.`);
    if (train.contract) {
      parts.push(train.contract.to ? `Move ${who} to ${train.contract.to} first: its value counts that move, and once it's taken they can't be moved or fired for ${plural(train.contract.days, 'day')}.`
        : `It keeps ${who} where they are: they can't be moved or fired for ${plural(train.contract.days, 'day')}.`);
    }
    const skipped = train.cards.filter(c => c.value == null && c.card !== 'negotiation');
    if (skipped.length) parts.push(`${list(skipped.map(c => c.title))} can't be valued: weigh ${skipped.length === 1 ? 'it' : 'them'} yourself.`);
    if (train.pricing !== 'done') parts.push(`Values assume everyone stays where they are${train.reason ? ` (${train.reason.replace(/\.$/, '')})` : ''}.`);
    return parts.join(' ');
  }

  return { marks, legend, figure };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = TrainRules;
