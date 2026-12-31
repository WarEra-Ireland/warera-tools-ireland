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
 *  of the bar. On a phone the head can be too narrow: the mark is then drawn
 *  tighter, and where even that doesn't fit it goes further down the card,
 *  in the first gap between its lines (the game's divider under the age).
 *  Where neither can be told, it sits half over the middle of the card's
 *  top edge. The card is pressable as a whole, so the marks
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
  // number; null when either can't be found, or there is no `room` (a width)
  // between. In the card's own pixels: the window may be growing as it opens.
  function headOf({ el, index, candidate }, room) {
    const number = leaves(el, t => t === String(index + 1))[0];
    const rarity = leaves(el, t => t.toLowerCase() === String(candidate.rarity).toLowerCase())[0];
    if (!number || !rarity) return null;
    const box = el.getBoundingClientRect(), n = number.getBoundingClientRect(), r = rarity.getBoundingClientRect(), scale = box.width / el.offsetWidth || 1;
    if ((n.left - r.right) / scale < room || Math.abs((n.top + n.bottom) / 2 - (r.top + r.bottom) / 2) > n.height) return null;
    return { x: ((r.right + n.left) / 2 - box.left) / scale, y: ((n.top + n.bottom) / 2 - box.top) / scale };
  }

  // The space a line keeps empty over and under its letters, both together, in pixels at the least.
  const LEADING = 3;
  // The first gap between a card's lines, under the name, that a mark `height` high fits in: { x (the card's middle), y }, or null.
  function gapOf({ el, index }, height) {
    const number = leaves(el, t => t === String(index + 1))[0];
    if (!number) return null;
    const box = el.getBoundingClientRect(), scale = box.width / el.offsetWidth || 1, head = number.getBoundingClientRect().bottom, lines = [];
    const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let text; (text = walk.nextNode());) {
      const range = document.createRange();
      if (!text.data.trim() || text.parentElement.closest(`[${MARK}]`)) continue;
      range.selectNodeContents(text);
      const line = range.getBoundingClientRect();
      if (line.height && line.top >= head) lines.push(line);
    }
    lines.sort((a, b) => a.top - b.top);
    let end = lines[0]?.bottom;
    for (const line of lines) {
      if ((line.top - end) / scale >= height - LEADING) return { x: box.width / scale / 2, y: ((line.top + end) / 2 - box.top) / scale };
      end = Math.max(end, line.bottom);
    }
    return null;
  }

  function draw(el, card, { text, scheme }) {
    el.style.cssText = `position:absolute;z-index:2;pointer-events:none;white-space:nowrap;${GameLook.badge(scheme, true)}padding:0 4px;`;
    el.textContent = text;
    let at = headOf(card, el.offsetWidth + 8);
    if (!at) { el.style.padding = '0 1px'; at = headOf(card, el.offsetWidth + 4); }
    if (!at) { el.style.padding = '0 4px'; at = gapOf(card, el.offsetHeight); }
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
