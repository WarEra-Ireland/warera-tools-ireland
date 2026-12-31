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
 *  let clicks through. HandMarks keeps them, and the line under the cards.
 */
const CandidateCards = (() => {
  const MARK = 'data-irish-hire';

  // The window with a hand: { cards ([{ index, el, candidate }] by slot), company (its id, or null when it could not be read),
  // boost (the hand's Recruiter boost, 0 without one, null when the odds bar was not found) }.
  const seen = GameWindows.watch(MARK, 'recruit', dialog => {
    // The cards' components and the odds bar's, and above the window the one given the company.
    const { data: { cards: read, boost, company }, els } = PageProbes.read('recruit', dialog, '*');
    if (!read.length) return 'the candidates\' cards';
    const cards = read.map(({ index, at, candidate }) => ({ index, el: els[at], candidate })).sort((a, b) => a.index - b.index);
    // The game's answers say the company and the boost too: without them here the hand is judged all the same.
    return { found: { cards, company, boost }, missing: [],
      words: `${cards.length} candidates, company ${company ? 'read' : 'not read'}, ${boost == null ? 'odds bar not found' : boost > 0 ? `scouted (+${boost})` : 'not scouted'}` };
  });

  // Elements of a card holding nothing but `test`ed text, outermost first.
  const leaves = (el, test) => [...el.querySelectorAll('*')].filter(x => !x.closest(`[${MARK}]`) && !x.children.length && test(x.textContent.trim()));

  // Where in a card its head's gap is, from the card's top left corner:
  // { x, y } between the rarity's name and the slot number, level with the
  // number; null when either can't be found, or a mark `width` wide has no
  // room between. In the card's own pixels: the window may be growing as it opens.
  function headOf({ el, index, candidate }, width) {
    const number = leaves(el, t => t === String(index + 1))[0];
    const rarity = leaves(el, t => t.toLowerCase() === String(candidate.rarity).toLowerCase())[0];
    if (!number || !rarity) return null;
    const box = el.getBoundingClientRect(), n = number.getBoundingClientRect(), r = rarity.getBoundingClientRect(), scale = box.width / el.offsetWidth || 1;
    if ((n.left - r.right) / scale < width + 8 || Math.abs((n.top + n.bottom) / 2 - (r.top + r.bottom) / 2) > n.height) return null;
    return { x: ((r.right + n.left) / 2 - box.left) / scale, y: ((n.top + n.bottom) / 2 - box.top) / scale };
  }

  function draw(el, card, { text, scheme }) {
    el.style.cssText = `position:absolute;z-index:2;pointer-events:none;white-space:nowrap;${GameLook.badge(scheme, true)}padding:0 4px;`;
    el.textContent = text;
    const at = headOf(card, el.offsetWidth);
    Object.assign(el.style, at ? { left: `${at.x}px`, top: `${at.y}px`, transform: 'translate(-50%,-50%)' }
      : { left: '50%', top: '-8px', transform: 'translateX(-50%)' });
  }

  /** Keeps marks and a line on the window while it is open, as `judge` has them for the hand found there (HandMarks.keep). */
  const keep = judge => HandMarks.keep({
    name: 'candidates', attribute: MARK, seen, judge, draw,
    hand: ({ company, cards }) => [company, cards.map(c => c.candidate)],
    // A mark goes by its card's edges, and is placed anew when the card has another size.
    size: el => ({ placed: getComputedStyle(el).position !== 'static', width: el.clientWidth, height: el.clientHeight }),
  });

  return { keep, report: seen.report };
})();
