/*
 *  THE CANDIDATE CARDS
 *  The game's Recruit window, found on the page, and marks on it. The
 *  window is a dialog laid over the page that shows a company's paid hand:
 *  its odds bar (with the Recruiter's boost when one scouted the hand) and
 *  a card per candidate in a row of three. A card is found by the
 *  component that draws it, which is given the candidate and their slot;
 *  the boost by the odds bar's component, and the company by the window's.
 *
 *  A card's mark sits in the card's head, in the gap between the rarity on
 *  the left and the slot number on the right, level with the number: just
 *  above the card it would lie under the odds bar's pins and read as part
 *  of the bar. Where the head can't be told, it sits half over the middle
 *  of the card's top edge. The card is pressable as a whole, so the marks
 *  let clicks through. Under the cards
 *  goes one line saying what to do with the hand and what the figures are,
 *  or a bar with what is being done while the hand is judged.
 */
const CandidateCards = (() => {
  const MARK = 'data-irish-hire';

  /**
   * `clear` takes the marks off the page. `look` gives the Recruit window,
   * when the game has it open with a hand: { dialog,
   * cards ([{ index, el, candidate }] by slot), company (its id, or null
   * when it could not be read), boost (the hand's Recruiter boost, 0
   * without one, null when the odds bar was not found) }. Null otherwise.
   */
  const { put, clear, look, report } = GameLook.windowMarks(MARK, dialog => {
    // The cards' components and the odds bar's, and above the window the one given the company.
    const { data: { cards: read, boost, company }, els } = PageProbes.read('recruit', dialog, '*');
    if (!read.length) return null;
    const cards = read.map(({ index, at, candidate }) => ({ index, el: els[at], candidate })).sort((a, b) => a.index - b.index);
    return [{ dialog, cards, company, boost },
      `${cards.length} candidates, company ${company ? 'read' : 'not read'}, ${boost == null ? 'odds bar not found' : boost > 0 ? `scouted (+${boost})` : 'not scouted'}`];
  });

  // Elements of a card holding nothing but `test`ed text, outermost first.
  const leaves = (el, test) => [...el.querySelectorAll('*')].filter(x => !x.closest(`[${MARK}]`) && !x.children.length && test(x.textContent.trim()));

  // Where in a card its head's gap is, from the card's top left corner:
  // { x, y } between the rarity's name and the slot number, level with the
  // number; null when either can't be found, or a mark `width` wide has no room between.
  function headOf({ el, index, candidate }, width) {
    const number = leaves(el, t => t === String(index + 1))[0];
    const rarity = leaves(el, t => t.toLowerCase() === String(candidate.rarity).toLowerCase())[0];
    if (!number || !rarity) return null;
    const box = el.getBoundingClientRect(), n = number.getBoundingClientRect(), r = rarity.getBoundingClientRect();
    if (n.left - r.right < width + 8 || Math.abs((n.top + n.bottom) / 2 - (r.top + r.bottom) / 2) > n.height) return null;
    return { x: (r.right + n.left) / 2 - box.left, y: (n.top + n.bottom) / 2 - box.top };
  }

  /**
   * Marks a window found by look(): each card with its mark from
   * `marks` (HireRules.marks: index → { text, scheme }), and
   * under the cards a line of `legend` (plain text), or while there is
   * none, the bar of `progress` (HandBar.progress).
   */
  function mark(found, marks, legend, progress = null) {
    for (const card of found.cards) {
      const { el } = card, m = marks.get(card.index);
      if (!m || getComputedStyle(el).position === 'static') { el.querySelector(`:scope > [${MARK}]`)?.remove(); continue; }
      put(el, 'card', `${m.scheme}|${m.text}`, () => {
        const badge = document.createElement('span');
        badge.style.cssText = `position:absolute;z-index:2;pointer-events:none;white-space:nowrap;${GameLook.badge(m.scheme, true)}padding:0 4px;`;
        badge.textContent = m.text;
        return badge;
      });
      // Placed on every look: the card's layout changes with the window's width.
      const badge = el.querySelector(`:scope > [${MARK}^="card|"]`), at = headOf(card, badge.offsetWidth);
      Object.assign(badge.style, at ? { left: `${at.x}px`, top: `${at.y}px`, transform: 'translate(-50%,-50%)' }
        : { left: '50%', top: '-8px', transform: 'translateX(-50%)' });
    }
    // The cards sit in a row of their own: the line goes after it, in what holds it.
    const row = found.cards[0].el.parentElement, holder = row?.parentElement;
    if (!holder || !found.dialog.contains(holder) || !found.cards.every(c => row.contains(c.el))) return;
    if (legend != null) {
      put(holder, 'legend', legend, () => GameLook.line(legend));
      return;
    }
    if (!progress) return;
    put(holder, 'legend', 'progress', HandBar.make);
    HandBar.set(holder.querySelector(`:scope > [${MARK}="legend|progress"]`), progress);
  }

  return { look, mark, clear, report };
})();
