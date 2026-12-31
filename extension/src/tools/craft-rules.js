/*
 *  CRAFT RULES
 *  What each craft in the game's craft window is marked with: what a scrap
 *  is worth crafted that way against sold as it is, as a percentage over or
 *  under selling. A rarity carries its best craft's figure; inside a rarity
 *  every item carries its own, chosen, and the random craft its own. One
 *  craft is the one to go for, when any beats selling: its rarity and its
 *  item (or the random craft) are the marks that say so.
 *
 *  The figures are LootMarket's, the same the Loot Advisor ranks crafts by.
 *  Runs in the extension and in Node (module.exports).
 */
const CraftRules = (() => {
  // What the random craft goes by where an item goes by its code.
  const RANDOM = '?';

  /** A share over or under, as a mark shows it: "+5.2%", "−12%". Whole from ten percent. */
  function percent(x) {
    const v = Math.abs(x) * 100, text = v >= 9.95 ? v.toFixed(0) : v.toFixed(1);
    return `${x < 0 && Number(text) !== 0 ? '−' : '+'}${text}%`;
  }

  /**
   * The marks for LootMarket's figures: { rarities: { rarity: { x, go } },
   * options: { rarity: { code or RANDOM: { x, go } } } }. `x` is what a scrap
   * gains crafted over sold, as a share of its sale price; `go` is true on
   * the craft to go for, and on its rarity.
   */
  function marks(f) {
    const over = (o) => o.value / f.p.scrapPrice - 1;
    const rarities = {}, options = {};
    for (const [first] of f.groups) rarities[first.rarity] = { x: over(first), go: first === f.top };
    for (const o of f.opts) (options[o.rarity] = options[o.rarity] || {})[o.code || RANDOM] = { x: over(o), go: o === f.top };
    return { rarities, options };
  }

  /**
   * The craft whose mark shows more than the one to go for, or null. The two
   * pay about the same, and the one to go for sells faster (LootCore's pick).
   */
  function outdone(f) {
    const most = f.opts[0], shown = (o) => percent(o.value / f.p.scrapPrice - 1);
    return f.top && most.value > f.top.value && shown(most) !== shown(f.top) ? most : null;
  }

  return { RANDOM, percent, marks, outdone };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = CraftRules;
