/*
 *  THE TRAIN WINDOW
 *  The game's Train window, found on the page, and marks on it. The window
 *  is a dialog laid over the page that shows the hand of training cards an
 *  employee was dealt, in a row of three. Its component is given the hand
 *  (the employee's id, potential and the offers on their record), and each
 *  card's component the offer and its slot; both are found by those.
 *
 *  A card's mark goes under the card, in the card's own box, so it covers
 *  none of the game's figures (its "+x /day" sits at the card's foot). The
 *  card is pressable as a whole, so the marks let clicks through.
 *  HandMarks keeps them, and the line under the cards.
 */
const TrainWindow = (() => {
  const MARK = 'data-irish-train';

  // The window with a hand: { cards ([{ index, el, offer, state }] by slot), hand ({ employee (id), offers, drawnAt, potential,
  // potentialMax, boosted (null when the hand doesn't say), record (the employee's traits and stats now, or null) }, or null when it could not be read), picked (a card was taken: the
  // cards show how it went) }.
  const seen = GameWindows.watch(MARK, 'train', dialog => {
    // The cards' components, and above the window the one given the hand.
    const { data: { cards, hand }, els } = PageProbes.read('train', dialog, '*', MARK);
    if (!cards.length) return 'the training cards';
    const list = cards.map(({ index, at, offer, state }) => ({ index, el: els[at], offer, state })).sort((a, b) => a.index - b.index);
    const picked = list.some(c => c.state === 'picked' || c.state === 'discarded');
    return { found: { cards: list, hand, picked }, missing: hand || picked ? [] : ['the hand'],
      words: `${list.length} cards${hand ? `, the hand of ${hand.offers.length} read` : ''}${picked ? ', a card taken' : ''}` };
  });

  function draw(el, card, { text, scheme }) {
    el.style.cssText = 'display:flex;justify-content:center;margin-top:4px;pointer-events:none;';
    const badge = document.createElement('span');
    // On a narrow card a long mark (a close runner-up's) wraps after its
    // word rather than losing its end; the figure stays on one line.
    badge.style.cssText = `${GameLook.badge(scheme, true)}max-width:100%;flex-wrap:wrap;column-gap:.3em;`;
    const [, word, figure] = text.match(/^(?:(✓|close) )?(.*)$/);
    if (word) badge.append(Object.assign(document.createElement('span'), { textContent: word }));
    badge.append(Object.assign(document.createElement('span'), { textContent: figure }));
    el.replaceChildren(badge);
  }

  /** Keeps marks and a line on the window while it is open, as `judge` has them for the hand found there (HandMarks.keep). */
  const keep = judge => HandMarks.keep({
    name: 'training cards', attribute: MARK, seen, judge, draw,
    hand: ({ hand, cards }) => [hand, cards.map(c => c.offer)],
  });

  return { keep, report: seen.report };
})();
