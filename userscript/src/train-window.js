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
 *  card is pressable as a whole, so the marks let clicks through. Under the
 *  row of cards goes one line saying which card to take and why, or a bar
 *  with what is being done while the hand is priced.
 */
const TrainWindow = (() => {
  const MARK = 'data-irish-train';
  // The last look, for the diagnostics.
  let last = 'not looked for';

  /**
   * The Train window, when the game has it open with a hand: { dialog,
   * cards ([{ index, el, offer, state }] by slot), hand ({ employee (id),
   * offers, drawnAt, potential, potentialMax, boosted (null when the hand
   * doesn't say) }, or null when it could not be read), picked (a card was taken: the cards show how it went) }. Null
   * otherwise.
   */
  function look() {
    try {
      for (const dialog of document.querySelectorAll('[role="dialog"]')) {
        // The cards' components, and above the window the one given the hand.
        const { data: { cards, hand }, els } = PageProbes.read('train', dialog, '*', MARK);
        if (!cards.length) continue;
        const list = cards.map(({ index, at, offer, state }) => ({ index, el: els[at], offer, state })).sort((a, b) => a.index - b.index);
        const picked = list.some(c => c.state === 'picked' || c.state === 'discarded');
        last = `open: ${list.length} cards, ${hand ? 'the hand read' : 'the hand not read'}${picked ? ', a card taken' : ''}`;
        return { dialog, cards: list, hand, picked };
      }
      last = 'not open';
    } catch (error) {
      last = `could not look: ${String(error?.message || error).slice(0, 120)}`;
    }
    return null;
  }

  // One mark in an element, kept as it is while what it says has not changed.
  function put(host, key, sign, make) {
    let el = host.querySelector(`:scope > [${MARK}^="${key}|"]`);
    if (el?.getAttribute(MARK) === `${key}|${sign}`) return;
    el?.remove();
    el = make();
    el.setAttribute(MARK, `${key}|${sign}`);
    host.append(el);
  }

  /**
   * Marks a window found by look(): each card with its mark from `marks`
   * (TrainRules.marks: index → { text, scheme }), and under the cards a
   * line of `legend` (plain text), or while there is none, the bar of
   * `progress` (HandBar.progress).
   */
  function mark(found, marks, legend, progress = null) {
    for (const { index, el } of found.cards) {
      const m = marks.get(index);
      if (!m) { el.querySelector(`:scope > [${MARK}]`)?.remove(); continue; }
      put(el, 'card', `${m.scheme}|${m.text}`, () => {
        const row = document.createElement('div');
        row.style.cssText = 'display:flex;justify-content:center;margin-top:4px;pointer-events:none;';
        const badge = document.createElement('span');
        // On a narrow card a long mark (a close runner-up's) wraps after its
        // word rather than losing its end; the figure stays on one line.
        badge.style.cssText = `${GameLook.badge(m.scheme, true)}max-width:100%;flex-wrap:wrap;column-gap:.3em;`;
        const [, word, figure] = m.text.match(/^(?:(✓|close) )?(.*)$/);
        if (word) badge.append(Object.assign(document.createElement('span'), { textContent: word }));
        badge.append(Object.assign(document.createElement('span'), { textContent: figure }));
        row.append(badge);
        return row;
      });
    }
    // The cards sit in a row of their own: the line goes straight after it.
    const row = found.cards[0].el.parentElement;
    if (!row || !found.dialog.contains(row) || !found.cards.every(c => row.contains(c.el))) return;
    const old = row.nextElementSibling?.hasAttribute(MARK) ? row.nextElementSibling : null;
    if (!legend) {
      let bar = old?.getAttribute(MARK) === 'progress' ? old : null;
      if (!bar || !progress) old?.remove();
      if (!progress) return;
      if (!bar) { bar = HandBar.make(); bar.setAttribute(MARK, 'progress'); row.after(bar); }
      HandBar.set(bar, progress);
      return;
    }
    if (old?.getAttribute(MARK) === `legend|${legend}`) return;
    old?.remove();
    const line = document.createElement('div');
    line.setAttribute(MARK, `legend|${legend}`);
    line.style.cssText = 'margin-top:6px;pointer-events:none;font-size:.75rem;line-height:1.35;color:#7AA1A9;text-align:center;';
    line.textContent = legend;
    row.after(line);
  }

  /** Takes the marks off the page. */
  function clear() {
    for (const el of document.querySelectorAll(`[${MARK}]`)) el.remove();
  }

  /** The last look in a few words, and how many marks the window carries. */
  const report = () => `${last} · ${document.querySelectorAll(`[${MARK}]`).length} marks on it`;

  return { look, mark, clear, report };
})();
