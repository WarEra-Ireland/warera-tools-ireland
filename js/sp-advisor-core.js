/*
 *  SKILL POINT ADVISOR CORE  (plain: no DOM, no network)
 *  Where a player's skill points should go, at the game's live skill
 *  tables: the next upgrade and a plan for the levels ahead without a
 *  reset, and the best economy split for a point budget. An economy build
 *  weighs a point by money a day (EconomyCore.day: companies, self-work,
 *  trainings, the manager job); a war build by damage a day (the Fighting
 *  Build's combat model, with the gear the player has equipped) while
 *  money a day stays at or above a floor. Runs on pages (global
 *  SkillPointAdvisorCore) and in Node (module.exports).
 *
 *  A scorer values a set of ordinary levels ({ skill: level }) at a
 *  player level (default the player's own) as { money, damage }: money a
 *  day (null when something is unpriced), damage a day (0 for an economy
 *  build).
 */
const SkillPointAdvisorCore = (() => {
  const inNode = typeof module !== 'undefined' && module.exports;
  const Skills = inNode ? require('./skill-rules.js') : SkillRules;
  const Economy = inNode ? require('./economy-core.js') : EconomyCore;
  const fighting = () => inNode ? require('./fighting-core.js') : FightingCore;

  const ECONOMY_SKILLS = ['energy', 'production', 'companies', 'management'];
  // The last player level that brings skill points; each level past it
  // brings a mastery point instead.
  const SKILL_POINT_LEVELS = 50;
  const DAY_MS = 864e5;
  // A gain smaller than this is no gain.
  const EPS = 1e-9;

  // The config's skill tables: { skill: { values, unlockAtLevel } }, values
  // by ordinary level.
  function tablesOf(gameConfig) {
    const out = {};
    for (const [name, s] of Object.entries(gameConfig?.skills || {})) {
      const levels = Object.entries(s.levels || {}).sort((a, b) => +a[0] - +b[0]).map(([, l]) => l);
      out[name] = { values: levels.map(l => l.value), unlockAtLevel: levels.map(l => l.unlockAtLevel ?? 1) };
    }
    return out;
  }

  /*
   *  The player's skills as the advisor reads them, from user.getUserById
   *  and the game config: ordinary levels, mastery and strategic bonuses
   *  per skill, the point budget and what's free, points a level, and the
   *  reset's cost (0.5 a spent point, combat included; free while the game
   *  offers one) and when one is next allowed (one per 7 days).
   */
  function playerOf(user, gameConfig, now = Date.now()) {
    const tables = tablesOf(gameConfig);
    const skills = Object.fromEntries(Object.keys(tables).map(k => {
      const s = user.skills?.[k] || {};
      return [k, { level: s.level || 0, mastery: Skills.masteryOf(s), strategic: s.strategic || 0 }];
    }));
    const levels = Object.fromEntries(Object.entries(skills).map(([k, s]) => [k, s.level]));
    const spent = Object.values(levels).reduce((t, l) => t + Skills.costToReachLevel(l), 0);
    const leveling = user.leveling || {};
    const level = leveling.level ?? 0;
    const budget = leveling.totalSkillPoints ?? spent;
    const u = gameConfig?.user || {};
    const last = Date.parse(user.dates?.lastSkillsResetAt);
    const cooldown = (u.resetSkillDaysCooldown ?? 7) * DAY_MS;
    return {
      level, budget, spent, free: Math.max(0, budget - spent), levels, skills, tables,
      // Every level up to SKILL_POINT_LEVELS gives the same points (184 at
      // level 46, 200 from level 50 on).
      pointsPerLevel: level > 0 ? Math.round(budget / Math.min(level, SKILL_POINT_LEVELS)) : 4,
      reset: {
        cost: leveling.freeReset ? 0 : spent * (u.resetSkillsCostPerPoint ?? 0.5),
        free: !!leveling.freeReset,
        availableAt: Number.isFinite(last) && last + cooldown > now ? new Date(last + cooldown).toISOString() : null,
      },
    };
  }

  // The skill points player level `at` brings: none past SKILL_POINT_LEVELS.
  const pointsAtLevel = (player, at) => at <= SKILL_POINT_LEVELS ? player.pointsPerLevel : 0;

  // A skill's value at an ordinary level: its table at the level with
  // mastery, plus strategic resources.
  function valueAt(player, skill, level, { strategic = true } = {}) {
    const s = player.skills[skill], table = player.tables[skill];
    const effective = Skills.effectiveLevel(level, s.mastery);
    return Skills.skillValueAtLevel(table.values, effective) + (strategic ? s.strategic : 0);
  }

  // The highest ordinary level a skill has, and whether a level is open at
  // a player level.
  const maxLevel = (player, skill) => player.tables[skill].values.length - 1;
  const unlocked = (player, skill, level, at = player.level) => !(player.tables[skill].unlockAtLevel[level] > at);

  // Scores memoised by levels and `stage(at)`, what of the player level
  // the score depends on, for a scorer called again and again.
  function memo(score, stage = () => '') {
    const cache = new Map();
    return (levels, at) => {
      const key = `${Object.keys(levels).sort().map(k => `${k}${levels[k]}`).join(',')}@${stage(at)}`;
      if (!cache.has(key)) cache.set(key, score(levels, at));
      return cache.get(key);
    };
  }

  // An economy build's scorer: money a day at the shared economy model,
  // energy spent on trainings first, then self-work. The player level
  // matters only for the manager job, which opens at one.
  function economyScorer(economy, player) {
    const openAt = economy.config?.managerJobLevel;
    const open = (at = player.level) => openAt == null || at >= openAt;
    const variants = new Map();
    const economyAt = (at) => {
      const key = open(at);
      if (key === open(economy.profile?.level ?? 0)) return economy;
      if (!variants.has(key)) variants.set(key, { ...economy, profile: { ...economy.profile, level: key ? openAt : 0 } });
      return variants.get(key);
    };
    return memo((levels, at) => {
      const skills = Object.fromEntries(ECONOMY_SKILLS.map(k => [k, valueAt(player, k, levels[k] || 0)]));
      return { money: Economy.day(economyAt(at ?? player.level), skills).total, damage: 0 };
    }, open);
  }

  // Whether the game refuses `strategy`'s attacks: a gun with no
  // ammunition (only a knife fights without).
  const refusedAttacks = (snapshot, strategy) => !strategy.ammo && Object.values(strategy.equipment || {})
    .some(e => e && snapshot.config.items[e.code]?.slot === 'weapon' && snapshot.config.items[e.code]?.usesAmmo);

  /*
   *  A war build's scorer: the Fighting Build's evaluation of `strategy`
   *  (gear, food, ammunition) at the levels. Money a day is its income
   *  less its fighting costs; anything unpriced is left out and named in
   *  `unpriced` (null money only when no income is known at all). Attacks
   *  the game refuses do no damage (`refused`).
   */
  function warScorer(snapshot, strategy) {
    const Fighting = fighting();
    const refused = refusedAttacks(snapshot, strategy);
    return memo((levels) => {
      const r = Fighting.evaluateStrategy(snapshot, { ...strategy, skills: { ...levels } });
      const income = r.ledger.filter(x => x.enabled).map(x => x.amount);
      const costs = Object.values(r.fightingCost);
      const known = (xs) => xs.filter(x => x != null).reduce((t, x) => t + x, 0);
      const money = income.every(x => x == null) ? null : known(income) - known(costs);
      return { money, damage: refused ? 0 : r.figures.dailyDamage || 0, refused, unpriced: [...r.missingPrices, ...r.missingRarity] };
    });
  }

  /*
   *  Each skill's next level from `levels`: its cost in points (level N
   *  costs N), what it adds, and the score after, scored at player level
   *  `scoreAt`. Skills at their highest level, or not yet open at player
   *  level `at`, are left out.
   *  [{ skill, from, to, cost, money, damage, moneyGain, damageGain }]
   */
  function nextUpgrades(player, score, levels, { skills = Object.keys(player.tables), at = player.level, scoreAt = player.level } = {}) {
    const now = score(levels, scoreAt);
    return skills.filter(k => (levels[k] || 0) < maxLevel(player, k) && unlocked(player, k, (levels[k] || 0) + 1, at)).map(k => {
      const to = (levels[k] || 0) + 1;
      const after = score({ ...levels, [k]: to }, scoreAt);
      return { skill: k, from: to - 1, to, cost: to, money: after.money, damage: after.damage,
               moneyGain: after.money == null || now.money == null ? null : after.money - now.money,
               damageGain: after.damage - now.damage };
    });
  }

  /*
   *  The best of `rows` per point. Economy: the most money a day per point.
   *  War: the most damage a day per point among those that keep money a
   *  day at or above `floor` (no floor when it's null); when none does,
   *  the most money per point, with `fallback` set. null when nothing gains.
   */
  function choose(rows, { mode = 'economy', floor = null } = {}) {
    const best = (list, gain) => list.filter(r => gain(r) > EPS)
      .sort((a, b) => gain(b) / b.cost - gain(a) / a.cost || a.cost - b.cost)[0] || null;
    const money = best(rows, r => r.moneyGain ?? -Infinity);
    if (mode !== 'war') return money && { ...money, fallback: false };
    const fits = rows.filter(r => floor == null || (r.money != null && r.money >= floor - EPS));
    const damage = best(fits, r => r.damageGain);
    if (damage) return { ...damage, fallback: false };
    return money && { ...money, fallback: rows.some(r => r.damageGain > EPS) };
  }

  /*
   *  Where the points go as the player levels, never taking one back: the
   *  best next level per point (scored at the player level the plan has
   *  reached) that can be bought by the plan's last level, bought as soon
   *  as the free points cover it and the skill level is open, saving up
   *  until then. A better level out of reach by the last level doesn't
   *  hold back one that isn't. Each level brings pointsPerLevel more, up
   *  to SKILL_POINT_LEVELS (pointsAtLevel).
   *  Stops `levelsAhead` levels on, or when nothing within reach gains.
   *  [{ level: the player level it's bought at, skill, from, to, cost,
   *  money, damage (scored at that level), fallback }]
   */
  function plan(player, score, { mode = 'economy', floor = null, levelsAhead = 20, skills } = {}) {
    let levels = { ...player.levels }, free = player.free, at = player.level;
    const last = player.level + levelsAhead, per = player.pointsPerLevel, steps = [];
    // The points the levels after `from`, up to `to`, bring.
    const gained = (from, to) => per * Math.max(0, Math.min(to, SKILL_POINT_LEVELS) - Math.min(from, SKILL_POINT_LEVELS));
    // The first player level `r` can be bought at, or null past the last.
    const buyableAt = (r) => {
      const short = r.cost - free;
      const afford = short <= 0 ? at : gained(at, SKILL_POINT_LEVELS) >= short ? at + Math.ceil(short / per) : Infinity;
      const opens = player.tables[r.skill].unlockAtLevel[r.to] ?? at;
      const from = Math.max(at, afford, opens);
      return from <= last ? from : null;
    };
    for (;;) {
      const options = nextUpgrades(player, score, levels, { skills, at: last, scoreAt: at });
      const pick = choose(options.filter(r => buyableAt(r) != null), { mode, floor });
      if (!pick) break;
      const from = buyableAt(pick);
      free += gained(at, from);
      at = from;
      free -= pick.cost;
      levels = { ...levels, [pick.skill]: pick.to };
      const after = score(levels, at);
      steps.push({ level: at, skill: pick.skill, from: pick.from, to: pick.to, cost: pick.cost,
                   money: after.money, damage: after.damage, fallback: pick.fallback });
    }
    return { steps, levels, free, at };
  }

  /*
   *  The best economy split for a point budget (every level of the
   *  economy skills tried; the others at 0), by money a day. Ties keep the
   *  cheaper split. { levels, spent, money } or null when nothing is priced.
   */
  function bestEconomySplit(player, score, budget = player.budget) {
    const skills = ECONOMY_SKILLS.filter(k => player.tables[k]);
    let best = null;
    const walk = (i, levels, spent) => {
      if (i === skills.length) {
        const { money } = score(levels);
        if (money != null && (!best || money > best.money + EPS || (Math.abs(money - best.money) <= EPS && spent < best.spent))) {
          best = { levels: { ...levels }, spent, money };
        }
        return;
      }
      const k = skills[i];
      for (let l = 0; l <= maxLevel(player, k) && spent + Skills.costToReachLevel(l) <= budget && unlocked(player, k, l); l++) {
        walk(i + 1, { ...levels, [k]: l }, spent + Skills.costToReachLevel(l));
      }
    };
    walk(0, {}, 0);
    return best;
  }

  /*
   *  A reset to `split` against keeping today's levels and spending the
   *  free points as the plan would (an economy build's): what it gains a
   *  day, what it costs, and the days it takes to pay back (null when it
   *  gains nothing). With no point spent there's nothing to reset.
   */
  function resetPayback(player, score, split) {
    const kept = plan(player, score, { levelsAhead: 0, skills: ECONOMY_SKILLS.filter(k => player.tables[k]) });
    const keep = score(kept.levels).money;
    const gain = split?.money == null || keep == null ? null : split.money - keep;
    const cost = player.reset.cost;
    return { needed: player.spent > 0, keep, keepLevels: kept.levels, gain, cost, free: player.reset.free,
             availableAt: player.reset.availableAt, days: gain > EPS ? cost / gain : null };
  }

  return { ECONOMY_SKILLS, SKILL_POINT_LEVELS, tablesOf, playerOf, pointsAtLevel, valueAt, maxLevel, economyScorer, refusedAttacks, warScorer, nextUpgrades, choose, plan,
           bestEconomySplit, resetPayback };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = SkillPointAdvisorCore;
