/*
 *  SKILL RULES  (plain: no DOM, no network)
 *  What skill points cost and what a skill is worth at a level, prestige
 *  included. Runs on pages and in the Fighting Build's search workers
 *  (global SkillRules) and in Node (module.exports).
 */
const SkillRules = (() => {
  // Points to reach an ordinary level from 0: level N costs N points, so
  // L × (L + 1) ÷ 2 (the config's totalCost, the same for every skill).
  const costToReachLevel = (level) => level <= 0 ? 0 : level * (level + 1) / 2;

  // The level a skill works at: the ordinary level plus the prestige points
  // put in it, each worth gameConfig.user.prestige.skillBonusLevels levels.
  const effectiveLevel = (ordinary, prestige, skillBonusLevels = 1) => ordinary + prestige * skillBonusLevels;

  // A skill's value at a level from its config table (values by level);
  // past the table's last level it keeps the last step.
  function skillValueAtLevel(values, level) {
    const last = values.length - 1;
    if (level <= last) return values[level];
    const step = last > 0 ? values[last] - values[last - 1] : 0;
    return values[last] + (level - last) * step;
  }

  return { costToReachLevel, effectiveLevel, skillValueAtLevel };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = SkillRules;
