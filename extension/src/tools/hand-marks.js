/*
 *  THE MARKS ON A DEALT HAND
 *  The game's Recruit and Train windows alike show a hand in a row of
 *  cards, and an employee's event its answers in a column of them. Each
 *  card carries a mark with what it is worth, and under the row goes one
 *  line saying what to do, or a bar while the hand is judged. A window can
 *  also have a pill at the foot of what scrolls in it (WayDown), for while
 *  those are out of sight below.
 *
 *    HandMarks.keep({ name, attribute, seen, hand, size, draw, judge })
 *      -> LiveMarks' handle, { changed, look }
 *      name, attribute   as LiveMarks has them
 *      seen         the window (GameWindows.watch), whose look() gives at
 *                   least { cards: [{ index (its slot), el, … }] }
 *      hand(found)  what makes the hand another hand, in plain data
 *      size(el)     optional: what of the page's layout a card's mark goes by
 *      draw(el, card, mark)   draws `mark` in `el`, a card's mark that is
 *                   in the card already: a new one, or one to change
 *      judge(found) what is to be said of the hand, at every look: { marks
 *                   (slot → { text, scheme }), line (plain text), bar
 *                   (HandBar.progress's, while there is no line), below
 *                   (optional: the same in a few words, { text, scheme,
 *                   slot }, for while the mark of that slot is below what
 *                   is seen of the window, or, with slot null, the line or
 *                   the bar) }, or null for nothing. Given null with no
 *                   hand on the page. It must not ask anybody anything
 *                   within the call: that is within React's own update.
 *    HandMarks.onVerdict(fn)   calls fn() when the line said of a hand is
 *                   another, or gone: during a look, so as judge() is.
 *
 *  A mark belongs to the hand and the slot, not to the card's element: the
 *  game draws the next hand in the same elements, and what was said of the
 *  old one goes with the very update that shows the new one.
 */
const HandMarks = (() => {
  // Told when what is said of a hand is another: a verdict came, or the hand it was of went.
  const verdicts = new Set();

  function keep({ name, attribute, seen, hand, size, draw, judge }) {
    // The window as last found and what is said of it; the hand in it, and which one that is since the page was opened.
    let found = null, said = null, last = null, nth = 0, verdict = null;
    // What each row of cards is scrolled in (WayDown.boxOf), looked up again at the slow look.
    const boxes = new WeakMap();

    function find(afresh) {
      found = seen.look(Player.gate().ok === true, afresh);
      said = judge(found);
      const now = said?.line ?? null;
      if (now !== verdict) { verdict = now; for (const fn of verdicts) fn(); }
      if (!found || !said) return [];
      const sign = JSON.stringify(hand(found));
      if (sign !== last) { last = sign; nth++; }
      const row = found.cards[0].el.parentElement, things = found.cards.map(c => ({ el: c.el, given: { hand: nth, slot: c.index } }));
      // The line goes under the row only where the cards do sit in one.
      if (row && found.cards.every(c => row.contains(c.el))) {
        things.push({ el: row, given: { row: true } });
        // Last, as it is about the others. The guide has an arrow of its own to what it says to press.
        if (said.below && (afresh || !boxes.has(row))) boxes.set(row, WayDown.boxOf(row));
        if (said.below && boxes.get(row) && !Guide.leads(row.closest('[role="dialog"]'))) things.push({ el: boxes.get(row), given: { below: true } });
      }
      return things;
    }

    const wanted = things => things.map(({ given, size }) => {
      if (given.below) return said.below;
      if (given.row) return said.line ? { line: said.line } : said.bar ? { bar: said.bar } : null;
      const mark = said.marks.get(given.slot);
      return mark && size?.placed !== false ? { slot: given.slot, mark, size } : null;
    });

    function put(mark, el, want) {
      mark.at = el;
      if (mark.way) {
        const row = found.cards[0].el.parentElement, line = row.nextElementSibling, card = found.cards.find(c => c.index === want.slot);
        mark.el.setAttribute(attribute, `below|${want.text}`);
        // A card that has no mark after all: the line says what there is.
        WayDown.set(mark.el, el, want, card?.el.querySelector(`[${attribute}]`) || line, line);
        return;
      }
      if (want.mark) {
        if (mark.el.parentElement !== el) el.append(mark.el);
        mark.el.setAttribute(attribute, `card|${want.mark.scheme}|${want.mark.text}`);
        draw(mark.el, found.cards.find(c => c.index === want.slot), want.mark);
        return;
      }
      // Straight after the row, among React's own children: it puts what it adds before or after one of its own.
      const bar = !want.line;
      if (mark.bar !== bar) { mark.el?.remove(); Object.assign(mark, { bar, el: bar ? HandBar.make() : GameLook.line() }); }
      mark.el.setAttribute(attribute, bar ? 'progress' : `legend|${want.line}`);
      if (el.nextElementSibling !== mark.el) el.after(mark.el);
      if (bar) HandBar.set(mark.el, want.bar); else mark.el.textContent = want.line;
    }

    const marks = LiveMarks.kind({
      name, attribute, atOnce: true, find, wanted, size,
      key: given => given.row ? 'row' : given.below ? 'below' : `${given.hand}|${given.slot}`,
      add(el, want) { const mark = want.mark ? { el: document.createElement('div') } : 'slot' in want ? { way: true, el: WayDown.make() } : {}; put(mark, el, want); return mark; },
      update: put,
      remove(mark) { if (mark.way) WayDown.remove(mark.el); else mark.el.remove(); },
      stands: mark => mark.way ? WayDown.stands(mark.el, mark.at) : 'bar' in mark ? mark.at.nextElementSibling === mark.el : mark.el.parentElement === mark.at,
      next: seen.due,
    });
    Guide.onChange(marks.changed);
    return marks;
  }

  return { keep, onVerdict(fn) { verdicts.add(fn); } };
})();
