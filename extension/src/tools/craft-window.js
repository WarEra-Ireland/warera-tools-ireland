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
 *  draws them. The window has its title and its tabs over the cards, so
 *  nothing of its own lies there. Under the items goes one line saying what
 *  the marks' figures are. All of it lets clicks through.
 */
const CraftWindow = (() => {
  const MARK = 'data-irish-craft';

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

  // The window as last found and what its marks say.
  let judging = () => null, now = null, said = null;

  function find(afresh) {
    said = judging();
    now = seen.look(!!said, afresh);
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
      mark.el.style.cssText = `position:absolute;top:-7px;right:-2px;z-index:2;pointer-events:none;${GameLook.badge(want.go ? 'green' : 'gray', true)}padding:0 3px;`;
    }
    // The line stays the last thing in its column, whatever the game adds there.
    if (mark.el.parentElement !== el || (mark.last && mark.el.nextElementSibling)) el.append(mark.el);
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
      remove(mark) { mark.el.remove(); },
      stands: mark => mark.el.isConnected && !(mark.last && mark.el.nextElementSibling),
      next: seen.due,
    });
  }

  /** The rarity whose items the open window lists, for an element in that window; null for any other. */
  const listing = el => now?.dialog.contains(el) ? now.shown : null;

  return { keep, listing, report: seen.report };
})();
