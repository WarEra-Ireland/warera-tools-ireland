/*
 *  THE CRAFT WINDOW
 *  The game's own window for crafting, found on the page, and marks on it.
 *  The window lists the rarities as cards, and under them the items of the
 *  rarity picked, with one more tile for a random item. A card and the
 *  random tile are found by the components that draw them, as the item
 *  tiles are; which rarity is open and which item is chosen are read from
 *  the component that lists the items.
 *
 *  A card's mark sits on its top far corner, half over the edge, where it
 *  clears the card's name and its cost on a card as narrow as a phone
 *  draws them. The window's close button lies over that corner of the
 *  first row's last card: a mark that would be under it, or under
 *  anything else of the window's, goes inside its card instead, clear of
 *  the card's writing. Under the items goes one line saying what the
 *  marks' figures are. All of it lets clicks through.
 */
const CraftWindow = (() => {
  const MARK = 'data-irish-craft';

  /**
   * `clear` takes the marks off the page (the items' tiles are cleared with
   * the other tiles'); `look` gives the craft window, when the game has it open: { dialog, cards (a Map
   * of rarity to its card), random (the random tile, or null), shown (the
   * rarity whose items are listed, or null), chosen (the item chosen
   * there, null for the random one) }. Null when it is not open.
   */
  const { put, clear, look, report } = GameLook.windowMarks(MARK, dialog => {
    const { data, els } = PageProbes.read('craft', dialog, '*', LootCore.RARITIES);
    const { shown, chosen } = data, cards = new Map(data.cards.map(([rarity, at]) => [rarity, els[at]])), random = data.random == null ? null : els[data.random];
    // A window with rarity cards alone could be another's: the craft window also lists a rarity's items.
    if (!cards.size || !shown) return null;
    return [{ dialog, cards, random, shown, chosen },
      `${cards.size} rarities, ${shown} listed, ${chosen ? 'an item chosen' : 'random chosen'}, random tile ${random ? 'found' : 'not found'}`];
  });

  // Whether something of the window's own lies over a point: the close
  // button, say. A neighbouring card does not count: a mark is drawn over
  // it. Nor do the tools' own tab and drawer: an open drawer hides what is
  // under it wherever the mark goes, and counting it would leave a card
  // under it no place at all, its mark on the corner under the close button.
  function covered(card, grid, x, y) {
    for (const el of document.elementsFromPoint(x, y)) {
      if (el.hasAttribute(MARK) || Dock.holds(el)) continue;
      if (card.contains(el) || el.contains(card)) return false;
      if (!grid.contains(el)) return true;
    }
    return false;
  }

  // Whether a box lies clear of a card's own writing.
  function clearOfWriting(card, box) {
    const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT), range = document.createRange();
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.nodeValue.trim() || node.parentElement?.closest(`[${MARK}]`)) continue;
      range.selectNodeContents(node);
      const text = range.getBoundingClientRect();
      if (text.width && text.left < box.right && text.right > box.left && text.top < box.bottom && text.bottom > box.top) return false;
    }
    return true;
  }

  // Where a card's mark of `text` goes, as declarations (see the top).
  function place(card, grid, text) {
    const at = card.getBoundingClientRect(), width = text.length * 7 + 8, height = 17;
    const inside = (css, top) => ({ css, top, right: at.right - 3, inside: true });
    const places = [
      { css: 'top:-7px;right:-2px;', top: at.top - 7, right: at.right + 2, inside: false },
      ...[3, 6, 10].map(down => inside(`top:${down}px;right:3px;`, at.top + down)),
      inside('top:50%;right:3px;transform:translateY(-50%);', at.top + (at.height - height) / 2),
      inside('bottom:3px;right:3px;', at.bottom - 3 - height),
    ].map(p => ({ ...p, box: { left: p.right - width, right: p.right, top: p.top, bottom: p.top + height } }));
    // Seen whole: none of its corners under anything of the window's.
    const seen = ({ box }) => ![box.right - 1, box.left + 1].some(x => [box.top + 1, box.bottom - 1].some(y => covered(card, grid, x, y)));
    // Finding all that lies over a place is slow, so they are tried in turn, only as far as the first that will do.
    // A mark over a little of the card's writing still reads; one under the close button does not.
    let open = null;
    for (const p of places) {
      if (!seen(p)) continue;
      if (!p.inside || clearOfWriting(card, p.box)) return p.css;
      open = open || p;
    }
    return (open || places[0]).css;
  }

  /**
   * Marks a window found by look() with CraftRules' marks: each card with
   * its rarity's figure, the random tile with the random craft's, and
   * under the items a line with `legend` (markup of the script's own).
   * The items' own tiles are marked as any item tile is.
   */
  function mark(found, rules, legend) {
    for (const [rarity, card] of found.cards) {
      const m = rules.rarities[rarity];
      if (!m || getComputedStyle(card).position === 'static') { card.querySelector(`:scope > [${MARK}]`)?.remove(); continue; }
      const text = CraftRules.percent(m.x), at = place(card, card.parentElement, text);
      put(card, 'card', `${m.go ? 1 : 0}|${text}|${at}`, () => {
        const el = document.createElement('span');
        el.style.cssText = `position:absolute;${at}z-index:2;pointer-events:none;${GameLook.badge(m.go ? 'green' : 'gray', true)}padding:0 3px;`;
        el.textContent = text;
        return el;
      });
    }
    const m = rules.options[found.shown]?.[CraftRules.RANDOM];
    if (found.random) ItemTiles.mark(found.random, m ? { text: CraftRules.percent(m.x), go: m.go } : null);
    // The cards sit in a grid, and the grid in the column that also holds the items: the line goes at its end.
    const column = found.cards.values().next().value?.parentElement?.parentElement;
    if (column && found.dialog.contains(column) && column !== found.dialog) {
      put(column, 'legend', legend, () => {
        const el = document.createElement('div');
        el.style.cssText = `display:flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:4px 6px;pointer-events:none;`
          + `font-size:.75rem;line-height:1.3;color:${GameLook.colour.muted};text-align:center;`;
        el.innerHTML = legend;
        return el;
      });
    }
  }

  return { look, mark, clear, report };
})();
