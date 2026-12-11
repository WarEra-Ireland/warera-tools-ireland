/*
 *  SKILL RULES  (plain: no DOM, no network)
 *  What skill points cost and what a skill is worth at a level, mastery
 *  included. Runs on pages and in the Fighting Build's search workers
 *  (global SkillRules) and in Node (module.exports).
 */
const SkillRules = (() => {
  // Points to reach an ordinary level from 0: level N costs N points, so
  // L × (L + 1) ÷ 2 (the config's totalCost, the same for every skill).
  const costToReachLevel = (level) => level <= 0 ? 0 : level * (level + 1) / 2;

  // The level a skill works at: the ordinary level plus the mastery points
  // put in it, a level each.
  const effectiveLevel = (ordinary, mastery) => ordinary + mastery;

  // The mastery points in a profile's skill. Mastery replaced prestige, and
  // a profile the game hasn't rewritten yet still holds them as `prestige`.
  const masteryOf = (skill) => skill?.mastery ?? skill?.prestige ?? 0;

  // A skill's value at a level from its config table (values by level);
  // past the table's last level it keeps the last step.
  function skillValueAtLevel(values, level) {
    const last = values.length - 1;
    if (level <= last) return values[level];
    const step = last > 0 ? values[last] - values[last - 1] : 0;
    return values[last] + (level - last) * step;
  }

  return { costToReachLevel, effectiveLevel, masteryOf, skillValueAtLevel };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = SkillRules;
