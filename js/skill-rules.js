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

  // The game config's skill tables, { skill: { values, unlockAtLevel,
  // softCap } }: the first two by ordinary level, softCap where it has one.
  function tablesOf(gameConfig) {
    const out = {};
    for (const [name, s] of Object.entries(gameConfig?.skills || {})) {
      const levels = Object.entries(s.levels || {}).sort((a, b) => +a[0] - +b[0]).map(([, l]) => l);
      out[name] = { values: levels.map(l => l.value), unlockAtLevel: levels.map(l => l.unlockAtLevel ?? 1) };
      if (typeof s.softCap === 'number') out[name].softCap = s.softCap;
    }
    return out;
  }

  // What resetting the skills takes, from user.getUserById and the game
  // config: 0.5 a spent point, combat included, nothing while the game offers
  // a free one, and when the player's last one lets them (one per 7 days;
  // null for a player who never did).
  function resetOf(user, gameConfig) {
    const spent = Object.values(user.skills || {}).reduce((t, s) => t + costToReachLevel(s?.level || 0), 0);
    const u = gameConfig?.user || {}, free = !!user.leveling?.freeReset;
    const last = Date.parse(user.dates?.lastSkillsResetAt);
    return { spent, free, cost: free ? 0 : spent * (u.resetSkillsCostPerPoint ?? 0.5),
             allowedAt: Number.isFinite(last) ? new Date(last + (u.resetSkillDaysCooldown ?? 7) * 86_400_000).toISOString() : null };
  }

  return { costToReachLevel, effectiveLevel, masteryOf, skillValueAtLevel, tablesOf, resetOf };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = SkillRules;
