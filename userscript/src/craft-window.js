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
 *
 *  LiveMarks keeps the marks. Where a card's mark goes depends on what lies
 *  over the card, which can change with nothing drawn: scrolled, or a
 *  button that slides in. So that is looked at again and again, while the
 *  window is open.
 */
const CraftWindow = (() => {
  const MARK = 'data-irish-craft';
  // From one look at where the marks go to the next, in ms.
  const AGAIN = 500;

  // The window when the game has it open: { dialog, cards (a Map of rarity to its card), random (the random tile, or null),
  // shown (the rarity whose items are listed), chosen (the item chosen there, null for the random one) }.
  const seen = GameWindows.watch(MARK, 'craft', dialog => {
    const { data, els } = PageProbes.read('craft', dialog, '*', LootCore.RARITIES);
    const { shown, chosen } = data, cards = new Map(data.cards.map(([rarity, at]) => [rarity, els[at]])), random = data.random == null ? null : els[data.random];
    // A window with rarity cards alone could be another's: the craft window also lists a rarity's items.
    if (!cards.size && !shown) return 'the rarities\' cards';
    if (!cards.size || !shown) return { found: null, words: shown ? `${shown} listed` : `${cards.size} rarities`, missing: [shown ? 'the rarities\' cards' : 'the list of items'] };
    return { found: { dialog, cards, random, shown, chosen }, missing: [],
      words: `${cards.size} rarities, ${shown} listed, ${chosen ? 'an item chosen' : 'random chosen'}, random tile ${random ? 'found' : 'not found'}` };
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

  // The window as last found and what its marks say; its cards' marks, each { el, card, text, scheme, css (where it was put,
  // null when that is to be worked out) }; and when that is next done.
  let judging = () => null, now = null, said = null, placeAt = 0;
  const badges = new Set();

  function find() {
    said = judging();
    now = seen.look(!!said);
    if (!now) return [];
    const things = [...now.cards].map(([rarity, el]) => ({ el, given: { rarity } }));
    if (now.random) things.push({ el: now.random, given: { random: now.shown } });
    // The cards sit in a grid, and the grid in the column that also holds the items: the line goes at its end.
    const column = now.cards.values().next().value?.parentElement?.parentElement;
    if (column && now.dialog.contains(column) && column !== now.dialog) things.push({ el: column, given: { column: true } });
    return things;
  }

  function wanted(things) {
    const { rarities, options } = CraftRules.marks(said.figures), random = options[now.shown]?.[CraftRules.RANDOM];
    const figure = m => m && { text: CraftRules.percent(m.x), go: m.go };
    return things.map(({ given, size: placed }) => given.column ? { legend: said.legend }
      : !placed ? null : given.rarity ? figure(rarities[given.rarity]) : random ? { random: figure(random) } : null);
  }

  function put(mark, el, want) {
    if (want.random) { mark.el = ItemTiles.draw(mark.el, el, want.random); return; }
    mark.el = mark.el || document.createElement(want.legend ? 'div' : 'span');
    if (want.legend) {
      mark.el.setAttribute(MARK, `legend|${want.legend}`);
      mark.el.style.cssText = `display:flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:4px 6px;pointer-events:none;`
        + `font-size:.75rem;line-height:1.3;color:${GameLook.colour.muted};text-align:center;`;
      mark.el.innerHTML = want.legend;
      mark.last = true;
    } else {
      mark.el.setAttribute(MARK, `card|${want.go ? 1 : 0}|${want.text}`);
      mark.el.textContent = want.text;
      Object.assign(mark, { card: el, text: want.text, scheme: want.go ? 'green' : 'gray', css: null });
      badges.add(mark);
    }
    // The line stays the last thing in its column, whatever the game adds there.
    if (mark.el.parentElement !== el || (mark.last && mark.el.nextElementSibling)) el.append(mark.el);
  }

  // Puts the cards' marks where they can be seen: those that were changed, and all of them each time it is due.
  function settle(found, sized) {
    const due = sized || Date.now() >= placeAt;
    if (due) placeAt = Date.now() + AGAIN;
    for (const mark of badges) {
      if (!due && mark.css != null) continue;
      const css = place(mark.card, mark.card.parentElement, mark.text);
      if (css === mark.css) continue;
      mark.css = css;
      mark.el.style.cssText = `position:absolute;${css}z-index:2;pointer-events:none;${GameLook.badge(mark.scheme, true)}padding:0 3px;`;
    }
  }

  /**
   * Keeps the marks on the window while it is open: each card's its
   * rarity's figure, the random tile's the random craft's, and under the
   * items a line. `judge` gives what they go by, at every look: { figures
   * (LootMarket's), legend (markup of the script's own) }, or null for no
   * marks. The items' own tiles are marked as any item tile is (ItemTiles).
   * Gives LiveMarks' handle.
   */
  function keep(judge) {
    judging = judge;
    return LiveMarks.kind({
      name: 'craft window', attribute: MARK, atOnce: true, find, wanted,
      key: given => given.rarity || (given.column ? 'column' : 'random'),
      size: ItemTiles.placed,
      add(el, want) { const mark = {}; put(mark, el, want); return mark; },
      update: put,
      remove(mark) { badges.delete(mark); mark.el.remove(); },
      stands: mark => mark.el.isConnected && !(mark.last && mark.el.nextElementSibling),
      after: settle,
      next: () => now ? Math.min(placeAt, seen.due()) : seen.due(),
    });
  }

  /** The rarity whose items the open window lists, for an element in that window; null for any other. */
  const listing = el => now?.dialog.contains(el) ? now.shown : null;

  return { keep, listing, report: seen.report };
})();
