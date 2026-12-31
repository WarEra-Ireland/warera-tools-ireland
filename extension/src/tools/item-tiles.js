/*
 *  ITEM TILES
 *  The game's item tiles on the page, and small marks on them. The game
 *  draws every item with one component, which is given the item's record
 *  (a weapon or a piece of equipment) or its code alone (scraps, a case).
 *  That is read from the component, not from what the tile shows, so a mark
 *  belongs to the very item the game drew, whatever skin its picture wears.
 *  An action icon or a craft percentage sits in the empty top left corner
 *  of the picture and lets clicks through to the tile. LiveMarks keeps them.
 */
const ItemTiles = (() => {
  const MARK = 'data-irish-mark';
  const ICONS = {
    Craft: 'M4 20 15 9l-2-2L2 18zm5-17 1-2q11 3 13 14l-2 1-5-7-1 1-3-3 1-1z',
    Open: 'M2 10h20v11H2Zm9 2v3h2v-3ZM2 9V7a4 4 0 0 1 4-4h12a4 4 0 0 1 4 4v2Z',
    Sell: 'M2 3h10l10 10-9 9L2 11Zm5 3a2 2 0 1 0 0 4 2 2 0 1 0 0-4',
    Dismantle: 'M4 3l4 4-1 2-2 1-4-4a6 6 0 0 0 8 7l9 9 4-4-9-9A6 6 0 0 0 4 3',
  };

  function actionIcon(action) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', action);
    svg.style.cssText = 'display:block;width:14px;height:14px;fill:currentColor;pointer-events:none;';
    const path = document.createElementNS(svg.namespaceURI, 'path');
    path.setAttribute('d', ICONS[action]);
    path.setAttribute('fill-rule', 'evenodd');
    svg.append(path);
    return svg;
  }

  /**
   * Every item tile drawn now, as the game's component that draws it was
   * given the item: { box (the picture's box, where a mark goes), id, code,
   * record, equipped }. A weapon or a piece of equipment comes with its
   * record ({ _id, code, skills, state, maxState }) and whether the game
   * marks it equipped; scraps, a case and the like have a code alone. A
   * tile too small for a mark is left out.
   */
  function all() {
    try {
      const { data, els } = PageProbes.read('items', document, 'img', MARK);
      return data.map(({ at, ...item }) => ({ box: els[at].parentElement, ...item }));
    } catch { return []; }
  }

  /**
   * Draws a mark in a tile's picture box: { action } (Craft, Open, Sell or
   * Dismantle) as an icon of a fixed size, { text, go } as a figure, green
   * where it is the one to go for: a craft's, in the craft window. `el` is
   * the mark to change, null for a new one. Gives the mark.
   */
  function draw(el, box, m) {
    el = el || document.createElement('span');
    el.setAttribute(MARK, m.action || `${m.go ? 1 : 0}|${m.text}`);
    const corner = 'position:absolute;top:0;left:0;z-index:3;pointer-events:none;';
    if (m.action) {
      const { gray, green } = GameLook.schemes;
      const colors = m.action === 'Dismantle' ? `color:${gray.text};background:linear-gradient(115deg,${gray.flat},${gray.deep});`
        : `color:${green.text};background:linear-gradient(115deg,#20462D,${green.deep});`;
      el.style.cssText = corner + colors + `display:grid;place-items:center;width:18px;height:18px;border-radius:50%;box-shadow:0 0 0 1px ${GameLook.colour.edge};`;
      el.replaceChildren(actionIcon(m.action));
    } else {
      el.style.cssText = corner + GameLook.badge(m.go ? 'green' : 'gray', true);
      el.textContent = m.text;
    }
    if (el.parentElement !== box) box.append(el);
    return el;
  }

  // Whether a mark in this box sits by the box's own corner.
  const placed = box => getComputedStyle(box).position !== 'static';

  /**
   * Keeps the marks on every tile the game draws: `ready` says whether
   * there may be any, and `judge` gives the marks (as draw has them, null
   * for none) for a list of tiles, each as all() has them, in their order.
   * It is asked at every look. Gives LiveMarks' handle.
   */
  const keep = ({ ready, judge }) => LiveMarks.kind({
    name: 'item tiles', attribute: MARK, probe: 'items', select: 'img', args: [MARK], ready,
    key: item => item.id || item.code,
    size: img => placed(img.parentElement),
    wanted: found => judge(found.map(({ el, given }) => ({ box: el.parentElement, ...given }))).map((m, i) => found[i].size ? m : null),
    add: (img, m) => draw(null, img.parentElement, m),
    update(el, img, m) { draw(el, img.parentElement, m); },
    remove(el) { el.remove(); },
    stands: el => el.isConnected,
  });

  return { all, draw, placed, keep, marks: () => GameLook.count(MARK) };
})();
