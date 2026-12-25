/*
 *  FIGHTING BUILD, IN BRIEF
 *  What the in-game view shows of a fighting build search: the player's own
 *  build as they fight today, and the search's four picks, one for each
 *  way of spending, each with its figures and what it wears and uses that
 *  the player's own does not. The builds are valued by FightingCore, and
 *  the player's own is drafted by FightingCompare, as the site's Fighting
 *  Build Optimiser does; this module only picks out of that what the view
 *  lists.
 *
 *  Runs in the model worker and in Node (module.exports).
 */
const FightingBrief = (() => {
  const inNode = typeof module !== 'undefined' && module.exports;
  const Core = inNode ? require('../../js/fighting-core.js') : FightingCore;
  const Search = inNode ? require('../../js/fighting-search.js') : FightingSearch;
  const Compare = inNode ? require('../../js/fighting-compare.js') : FightingCompare;

  /**
   * The skills a search leaves where the player has them: every modelled
   * skill at its level now, as the site's page locks them on a fresh load.
   */
  function currentLocks(snapshot) {
    const now = Core.effectiveSkills(snapshot, snapshot.profile.currentSkills || {});
    return Object.fromEntries(Search.MODEL_SKILLS.filter(k => snapshot.config.skills[k]).map(k => [k, now[k].level]));
  }

  /**
   * The player's own build, valued: their skills and the gear and
   * ammunition they have equipped, as the site's tool drafts it, with the
   * food they eat and the pill they take ({ food, pill }, each an item's
   * code or nothing: the game's API doesn't say either). A pill is taken
   * in the same gear before and after. An unsold roll uses the closest sale of the same item.
   */
  function own(snapshot, { food = null, pill = null } = {}) {
    const strategy = Compare.cleanStrategy(snapshot, { ...Compare.profileDraft(snapshot), food, ...(pill ? { pill } : {}) });
    return { strategy, result: Core.evaluateStrategy(Compare.withManualGear(snapshot, strategy), strategy) };
  }

  const figuresOf = (result) => ({ ...result.figures });
  const item = (e) => e && { code: e.code, rarity: e.rarity ?? null, stats: { ...e.stats }, price: e.price ?? null };

  // What a build wears and uses in each of its phases, set against the
  // player's own: every slot's item with whether the player wears the same
  // roll there now, and the ammunition, the food and the pill with whether
  // they are the ones the player's own build uses.
  function loadout(snapshot, mine, build) {
    const on = mine.result.phases[0];
    const sameRoll = (x, y) => !!x && !!y && x.code === y.code && Core.sameStats(x.stats, y.stats);
    const used = (code, same) => code ? { code, rarity: snapshot.config.items[code]?.rarity ?? null, same } : null;
    return {
      phases: build.result.phases.map(p => ({
        phase: p.phase,
        gear: Core.SLOTS.map(slot => {
          const it = p.equipment.find(e => e.slot === slot) || null;
          return { slot, item: item(it), same: sameRoll(it, on?.equipment.find(e => e.slot === slot)) };
        }),
        food: used(p.food, p.food === (mine.strategy.food ?? null)), ammo: used(p.ammo, p.ammo === on?.ammo),
      })),
      pill: used(build.strategy.pill, build.strategy.pill === mine.strategy.pill),
    };
  }

  /**
   * The brief of a search as it stands: { mine, picks, options, settings,
   * searched }. `mine` is own()'s build, `report` what FightingSearch.search
   * or merge returned (null before the first round). mine: { figures,
   * issues, priced, estimated, food, pill, pilled }; options: the foods and pills a
   * build can use, each { code, rarity, price }.
   * Each pick: { role, label, build, explanation }, build null when the
   * search found none for the role (the explanation says why), else
   * { figures, pilled, surplus (the self-funding pick's), loadout, buy
   * (what the gear the player does not wear costs; null when a price is
   * missing) }.
   */
  function of(snapshot, mine, report) {
    const picks = (report?.picks || []).map(p => {
      if (!p.candidate) return { role: p.role, label: p.label, build: null, explanation: p.explanation };
      const strategy = p.candidate.strategy, result = Core.evaluateStrategy(snapshot, strategy);
      const worn = loadout(snapshot, mine, { strategy, result });
      // A roll both phases wear is bought once.
      const toBuy = new Map(worn.phases.flatMap(ph => ph.gear).filter(g => g.item && !g.same)
        .map(g => [`${g.slot}|${g.item.code}|${JSON.stringify(g.item.stats)}`, g.item.price]));
      return { role: p.role, label: p.label, explanation: null, build: {
        figures: figuresOf(result), pilled: !!result.pilled, surplus: p.surplus ?? null,
        loadout: worn, usage: result.usage,
        buy: [...toBuy.values()].some(v => v == null) ? null : [...toBuy.values()].reduce((s, v) => s + v, 0),
      } };
    });
    const options = Compare.manualOptions(snapshot);
    const offered = (list) => list.map(o => ({ code: o.code, rarity: snapshot.config.items[o.code]?.rarity ?? null, price: o.price }));
    return {
      mine: { figures: figuresOf(mine.result), issues: [...mine.result.issues], priced: mine.result.figures.dailyFightingCost != null,
              estimated: mine.result.prices.some(p => p.source === 'nearest'),
              food: mine.strategy.food ?? null, pill: mine.strategy.pill ?? null, pilled: !!mine.result.pilled },
      picks,
      options: { foods: offered(options.foods), pills: offered(options.pills) },
      settings: { savingsTarget: snapshot.settings.savingsTarget, lossAllowance: snapshot.settings.lossAllowance },
      searched: report ? { rounds: report.metadata.depth, builds: report.metadata.evaluated, kept: report.frontier.length } : null,
      infeasible: report ? [...report.infeasible] : [],
    };
  }

  return { currentLocks, own, of };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = FightingBrief;
