/*
 *  FIGHTING BUILD CORE  (pure: no DOM, no network)
 *  evaluateStrategy(snapshot, strategy) prices one candidate build from a
 *  frozen input snapshot (fighting-snapshot.js): daily damage, daily
 *  fighting cost, cost per 1,000 damage and the equipment purchase price,
 *  plus the effective skill levels.
 *
 *  The combat formula follows captured config and the community build
 *  article as cross-checked against the War Era frontend: soft caps,
 *  overflow, modifier order and health use are estimates, NOT the
 *  server's exposed algorithm.
 */
const FightingCore = (() => {
  // The cost curve, mastery effective levels and the economy's day are
  // shared rules; don't fork them.
  const inNode = typeof module !== 'undefined' && module.exports;
  const Skills = inNode ? require('./skill-rules.js') : SkillRules;
  const Economy = inNode ? require('./economy-core.js') : EconomyCore;

  const SLOTS = ['weapon', 'helmet', 'chest', 'gloves', 'pants', 'boots'];
  const HOURS_PER_DAY = 24;
  // Precision over 100% spills into attack and critical chance over 100%
  // into critical damage, at four points per point (client skill metadata).
  const OVERFLOW_FACTOR = 4;
  const MISS_DAMAGE = 0.5;   // misses do half damage and can't crit (game help)
  // Each attack rolls for loot: a loot-chance point is one percentage point
  // of case1 and a hundredth of one of case2 (game help).
  const CASE_CHANCE_PER_LOOT_PCT = { case1: 1 / 100, case2: 1 / 10000 };
  // Client salvage by rarity: floor(base + bonus × state/maxState). A worn-out
  // item goes on its action at state one (estimate; server breakage unverified).
  const SCRAP = {
    common: { base: 2, bonus: 4 }, uncommon: { base: 6, bonus: 12 }, rare: { base: 18, bonus: 36 },
    epic: { base: 54, bonus: 108 }, legendary: { base: 162, bonus: 324 }, mythic: { base: 486, bonus: 972 },
  };
  // The scraps a worn-out item leaves; null without a known rarity.
  const salvageOf = (rarity, maxState) => SCRAP[rarity] ? Math.floor(SCRAP[rarity].base + SCRAP[rarity].bonus / maxState) : null;
  // What a unit's type changes here (client unit-type effects): a Private
  // Mercenary's battle bonuses are capped, higher under contract, and it gets
  // no nationality bonuses, strategic resources included. Its other doubled
  // or added bonuses are part of the battle bonus the player types.
  const UNIT_TYPES = {
    paramilitary:     { label: 'Paramilitary',      cap: null, strategic: true },
    stateArmy:        { label: 'State Army',        cap: null, strategic: true },
    privateMercenary: { label: 'Private Mercenary', cap: 0.70, capUnderContract: 0.75, strategic: false },
  };
  // Bumped whenever a formula changes what a strategy evaluates to.
  const MODEL_VERSION = 'fighting-model-16';

  // The unit type a run plans for: the setting, else the player's unit's.
  const unitTypeOf = (snapshot) => [snapshot.settings?.unitType, snapshot.profile.unitType].find(t => UNIT_TYPES[t]) || 'paramilitary';
  function battleBonusCap(snapshot) {
    const t = UNIT_TYPES[unitTypeOf(snapshot)];
    return t.cap == null ? null : snapshot.settings?.underContract ? t.capUnderContract : t.cap;
  }
  // The battle bonus builds use: the setting, held to the unit type's cap.
  function battleBonusOf(snapshot) {
    const cap = battleBonusCap(snapshot), bonus = snapshot.settings.battleBonus;
    return cap == null ? bonus : Math.min(bonus, cap);
  }
  const strategicBoostsOf = (snapshot) => UNIT_TYPES[unitTypeOf(snapshot)].strategic ? snapshot.profile.strategicBoosts || {} : {};

  function effectiveSkills(snapshot, ordinary) {
    const out = {};
    const boosts = strategicBoostsOf(snapshot);
    for (const [name, table] of Object.entries(snapshot.config.skills)) {
      const o = ordinary[name] || 0;
      const m = snapshot.profile.masteryBoosts?.[name] || 0;
      const level = Skills.effectiveLevel(o, m);
      const strategic = boosts[name] || 0;
      out[name] = { ordinary: o, mastery: m, level, strategic, value: Skills.skillValueAtLevel(table.values, level) + strategic };
    }
    return out;
  }

  // Ordinary points come from the profile's real budget; mastery is fixed
  // and paid from its own, so it costs nothing here.
  function skillPointIssues(snapshot, skills, spent) {
    const issues = [];
    const budget = snapshot.profile.ordinarySkillBudget;
    if (spent > budget) issues.push(`The allocation needs ${spent} skill points, over the budget of ${budget}.`);
    for (const [name, s] of Object.entries(skills)) {
      const table = snapshot.config.skills[name];
      if (s.ordinary > table.values.length - 1) {
        issues.push(`${name} level ${s.ordinary} is above the ordinary maximum of ${table.values.length - 1}.`);
      } else if (s.ordinary > 0 && table.unlockAtLevel[s.ordinary] > snapshot.profile.level) {
        issues.push(`${name} level ${s.ordinary} unlocks at player level ${table.unlockAtLevel[s.ordinary]}.`);
      }
    }
    return issues;
  }

  const sameStats = (a, b) => {
    const ka = Object.keys(a), kb = Object.keys(b || {});
    return ka.length === kb.length && ka.every(k => a[k] === b[k]);
  };

  // The buyer's market tax (a percentage, client-applied from the player's
  // country) goes on top only of prices recorded before it. Tax-inclusive,
  // seller-proceeds and unknown prices are used as they are, and no seller
  // fee is ever inferred from it.
  const marketTaxPct = (snapshot) => snapshot.countries?.[snapshot.profile.countryId]?.taxes?.market || 0;
  const buyCost = (snapshot, entry) => entry?.value == null ? null
    : entry.taxBasis === 'pre-buyer-tax' ? entry.value * (1 + marketTaxPct(snapshot) / 100) : entry.value;

  // A price is stale once it is over a day old at the snapshot's as-of
  // time. Manual prices never go stale; a market price of unknown age is
  // stale once a clock is set.
  const HOUR_MS = 3600e3;
  function isStale(snapshot, entry) {
    if (!entry || entry.source === 'manual') return false;
    if (!snapshot.asOf) return false;
    if (!entry.fetchedAt) return true;
    return Date.parse(snapshot.asOf) - Date.parse(entry.fetchedAt) > HOURS_PER_DAY * HOUR_MS;
  }

  // A piece of gear's price, where it is from and how fresh it is.
  const provenance = (snapshot, { code, slot, stats, priceEntry: entry }) => ({
    code, slot, stats,
    value: entry?.price ?? null,
    fetchedAt: entry?.fetchedAt ?? null,
    tradeDate: entry?.tradeDate ?? null,
    source: entry?.source || (entry ? 'market' : null),
    stale: isStale(snapshot, entry),
  });

  /**
   * Whole items to buy to fight for `days`: consumables as used, and gear
   * for every item that wears out in the period, the first set included
   * unless `ownGear` (it then starts the period fully repaired). A count or
   * price that's unknown leaves the total unknown.
   */
  function shoppingList(result, days, { ownGear = false } = {}) {
    const whole = (x) => Math.max(0, Math.ceil(x - 1e-9));
    const rows = result.usage.map(u => {
      const quantity = u.perDay == null ? null
        : u.role === 'equipment' ? Math.max(ownGear ? 0 : 1, whole(u.perDay * days) - (ownGear ? 1 : 0))
        : whole(u.perDay * days);
      return { ...u, quantity, cost: quantity == null || u.unitCost == null ? null : quantity * u.unitCost };
    });
    return { days, rows, total: sumOrNull(rows.map(r => r.cost)) };
  }

  // The whole percent a soft-capped stat applies, as the game rounds it.
  const softCapPercent = (total, softCap) => Math.round(100 * total / (total + softCap));

  // A target is a priced stat roll, not a live listing, so it is always an
  // estimate; an unpriced target keeps its stats but has no price or durability.
  function resolveTarget(snapshot, slot, ref) {
    const priced = (snapshot.equipment[ref.code] || []).find(t => sameStats(t.stats, ref.stats));
    return { slot, code: ref.code, stats: { ...ref.stats },
             rarity: snapshot.config.items[ref.code]?.rarity ?? null,
             price: priced ? buyCost(snapshot, { ...priced, value: priced.price }) : null,
             maxState: priced ? priced.maxState : null,
             samples: priced ? priced.samples : 0,
             priceEntry: priced || null };
  }

  const priceOf = (snapshot, code) => snapshot.prices[code]?.value ?? null;
  const buyPriceOf = (snapshot, code) => buyCost(snapshot, snapshot.prices[code]);
  const sumOrNull = (xs) => xs.some(x => x == null) ? null : xs.reduce((s, x) => s + x, 0);

  // Income streams in ledger order. Each is disjoint: materials, wages and
  // manager pay sit inside a stream's net figure and are never deducted again.
  const STREAMS = [
    { id: 'production', label: 'Engines, trainings and self-work' },
    { id: 'employees',  label: 'Employees after wages and managers' },
    { id: 'manager',    label: 'Your manager job' },
    { id: 'bounty',     label: 'Bounty' },
    { id: 'league',     label: 'Weekly league', prizeCases: true },
    { id: 'unitLeague', label: 'Unit league', prizeCases: true },
    { id: 'cases',      label: 'Cases', saleProceeds: true },
    { id: 'scrap',      label: 'Scrap', saleProceeds: true },
  ];
  // How many of the player's companies run at their skills today.
  const companiesNow = (snapshot) => Math.min(snapshot.production?.companies.length ?? 0,
    Economy.companyLimit(effectiveSkills(snapshot, snapshot.profile.currentSkills || {}).companies.value));
  const streamEnabled = (snapshot, id) => snapshot.settings.incomeToggles?.[id] !== false;

  /*
   *  League prizes. A board is this week's group: the rivals' damage so far
   *  and the prize per place (null unpaid). Each rival keeps their pace so
   *  far for the rest of the week, and the build deals a week of its daily
   *  damage. Prize cases are valued at market, as loot is.
   */
  const WEEK_MS = 7 * HOURS_PER_DAY * HOUR_MS;
  // How far into its week a board was read (at least an hour), in days, and
  // what a pace so far is multiplied by for the whole week.
  function weekPace(board) {
    const elapsed = Math.min(WEEK_MS, Math.max(HOUR_MS, WEEK_MS - (Date.parse(board.weekEndsAt) - Date.parse(board.fetchedAt))));
    return { days: elapsed / (HOURS_PER_DAY * HOUR_MS), scale: WEEK_MS / elapsed };
  }
  const PRIZE_CASES = ['case1', 'case2'];
  const prizeValue = (snapshot, prize) => prize == null ? 0
    : PRIZE_CASES.some(code => prize[code] > 0 && priceOf(snapshot, code) == null) ? null
    : prize.money + PRIZE_CASES.reduce((sum, code) => sum + (prize[code] > 0 ? prize[code] * priceOf(snapshot, code) : 0), 0);
  const placeAmong = (rivals, scale, week) => 1 + rivals.filter(p => p * scale > week).length;
  // What the rest of the unit deals in the whole week, at its pace so far.
  const unitOthers = (board, scale) => Math.max(0, board.unitPoints - board.ownPoints) * scale;

  // Without a board: nothing for a player outside the league, unknown when
  // it couldn't be read. The balance goes on without an unread stream.
  const noBoard = (snapshot, id) => snapshot.unread?.includes(id) ? { amount: null, unread: true } : { amount: 0 };

  // The weekly league: the build's place in the player's group.
  function weeklyLeague(snapshot, dailyDamage) {
    const board = snapshot.league;
    if (!board) return noBoard(snapshot, 'league');
    const { days, scale } = weekPace(board), week = 7 * dailyDamage;
    const place = placeAmong(board.rivals, scale, week);
    const prize = board.prizes[place - 1] ?? null, value = prizeValue(snapshot, prize);
    return { place, of: board.rivals.length + 1, week, days, prize, amount: value == null ? null : value / 7 };
  }

  // The unit league: the unit's place with the build's damage added to the
  // other members' pace, and the player's share of its prize by damage.
  function unitLeague(snapshot, dailyDamage) {
    const board = snapshot.unitLeague;
    if (!board) return noBoard(snapshot, 'unitLeague');
    const { days, scale } = weekPace(board), week = 7 * dailyDamage;
    const unitWeek = unitOthers(board, scale) + week;
    const place = placeAmong(board.rivals, scale, unitWeek);
    const share = unitWeek > 0 ? week / unitWeek : 0;
    const prize = board.prizes[place - 1] ?? null, value = prizeValue(snapshot, prize);
    return { place, of: board.rivals.length + 1, division: board.division, week, unitWeek, share, days, prize,
             amount: value == null ? null : value * share / 7 };
  }

  // Whether a point of loot chance changes only what cases earn. With a
  // missing or stale price it could also change which builds count, as loot
  // becomes positive.
  const lootOnlyEarns = (snapshot) => !streamEnabled(snapshot, 'cases') || Object.keys(CASE_CHANCE_PER_LOOT_PCT)
    .every(code => priceOf(snapshot, code) != null && !isStale(snapshot, snapshot.prices[code]));

  /**
   * The league prizes a day at any damage, for a search to read by the
   * thousand: at(dailyDamage) sets weekly and unit (NaN with a prize that
   * can't be valued), and whether a prize case has a stale or no price. A
   * stream switched off pays nothing.
   */
  function leaguePrizes(snapshot) {
    const read = (id, board) => {
      if (!board || !streamEnabled(snapshot, id)) return null;
      const { scale } = weekPace(board);
      return {
        rivals: Float64Array.from(board.rivals, p => p * scale).sort().reverse(),
        others: id === 'unitLeague' ? unitOthers(board, scale) : 0,
        prizes: board.prizes.map(prize => {
          const codes = prize ? PRIZE_CASES.filter(code => prize[code] > 0) : [];
          return { value: prizeValue(snapshot, prize) ?? NaN, stale: codes.some(code => isStale(snapshot, snapshot.prices[code])),
            missing: codes.some(code => priceOf(snapshot, code) == null) };
        }),
      };
    };
    const NO_PRIZE = { value: 0, stale: false, missing: false };
    // The prize for the place after everyone above `week`.
    const prizeAt = ({ rivals, prizes }, week) => {
      let low = 0, high = rivals.length;
      while (low < high) {
        const middle = (low + high) >> 1;
        if (rivals[middle] > week) low = middle + 1; else high = middle;
      }
      return prizes[low] || NO_PRIZE;
    };
    const weekly = read('league', snapshot.league), unit = read('unitLeague', snapshot.unitLeague);
    const out = {
      weekly: 0, unit: 0, stale: false, missing: false,
      at(dailyDamage) {
        const week = 7 * dailyDamage;
        const own = weekly ? prizeAt(weekly, week) : NO_PRIZE;
        const unitWeek = unit ? unit.others + week : 0;
        const shared = unit ? prizeAt(unit, unitWeek) : NO_PRIZE;
        out.weekly = own.value / 7;
        out.unit = shared.value * (unitWeek > 0 ? week / unitWeek : 0) / 7;
        out.stale = own.stale || shared.stale;
        out.missing = own.missing || shared.missing;
      },
    };
    return out;
  }

  const muHelp = (snapshot) => Math.max(0, snapshot.settings.muHelpHealthPerDay || 0);

  // The skills a fight reads, in the order `fight` takes their totals.
  const COMBAT_SKILLS = ['attack', 'precision', 'criticalChance', 'criticalDamages', 'armor', 'dodge', 'health', 'hunger', 'lootChance'];
  // What every fight of a snapshot shares.
  const fightRules = (snapshot) => ({
    armorCap: snapshot.config.skills.armor.softCap, dodgeCap: snapshot.config.skills.dodge.softCap, healthCost: snapshot.config.healthCost,
    rank: 1 + (snapshot.settings.rankDamagePct ?? snapshot.profile.rankDamagePct ?? 0) / 100, bonus: 1 + battleBonusOf(snapshot),
  });
  // Where `fight` writes each of its figures.
  const FIGHT = { attacks: 0, hitChance: 1, damage: 2, struck: 3, foodPerDay: 4, lootPct: 5,
                  healthPerDay: 6, damagePerAttack: 7 };
  const FIGHT_SIZE = 8;

  /**
   * The combat formula, on plain numbers: the search works out a phase with
   * it a hundred thousand times a second, so it takes the totals of skills
   * and gear as `stats` (in COMBAT_SKILLS' order) and writes into `out` from
   * `at` (FIGHT says where). Bars are full-bar equivalents a day: 2.4 at a
   * ten-hour refill is not 2.4 discrete fights. Each hunger point eats one
   * food, which restores `heal` (a fraction) of max health; without food
   * `fed` is 0, else 1. `ammo` is the ammunition's factor and `mood` the
   * pill's (1 unpilled, its buff or debuff otherwise).
   */
  function fight(rules, stats, healthBars, hungerBars, fed, heal, ammo, mood, out, at) {
    const precision = stats[1], criticalChance = stats[2], health = stats[6];
    const foodPerDay = fed * hungerBars * stats[7];
    const healthPerDay = healthBars * health + foodPerDay * (heal * health);

    // Armor and dodge follow total / (total + softCap), rounded to a whole
    // percent as the game does (softcap.js checks it against the API), so
    // points within one percent buy nothing. Armor cuts the health an attack
    // costs; a dodge costs none.
    const armorReduction = softCapPercent(stats[4], rules.armorCap) / 100;
    const dodgeChance = softCapPercent(stats[5], rules.dodgeCap) / 100;
    const attacks = healthPerDay / (rules.healthCost * (1 - armorReduction) * (1 - dodgeChance));

    const hitChance = Math.min(1, precision / 100);
    const critChance = Math.min(1, criticalChance / 100);
    const critDamage = stats[3] + Math.max(0, criticalChance - 100) * OVERFLOW_FACTOR;
    const attack = (stats[0] + Math.max(0, precision - 100) * OVERFLOW_FACTOR) * ammo * mood * rules.rank * rules.bonus;
    const damagePerAttack = attack * ((1 - hitChance) * MISS_DAMAGE + hitChance * (1 + critChance * critDamage / 100));

    out[at] = attacks;
    out[at + 1] = hitChance;
    out[at + 2] = damagePerAttack * attacks;
    out[at + 3] = 1 - dodgeChance;
    out[at + 4] = foodPerDay;
    out[at + 5] = stats[8];
    out[at + 6] = healthPerDay;
    out[at + 7] = damagePerAttack;
  }
  const healOf = (config, food) => food ? (config.items[food]?.healthRegenPercent || 0) / 100 : 0;
  const ammoFactorOf = (config, ammo) => 1 + (ammo ? config.items[ammo]?.percentAttack || 0 : 0) / 100;
  // Wear: the weapon loses one state per attack, armour only when the
  // attack isn't dodged. The client removes an item on the action taken
  // at state one (after maxState − 1 decrements), so it lasts maxState actions.
  const wornOutPerDay = (attacks, struck, isWeapon, maxState) => attacks * (isWeapon ? 1 : struck) / maxState;

  // One phase of fighting: a loadout used for a given number of health and
  // hunger bars a day, at an attack multiplier.
  function fightPhase(snapshot, skillStats, loadout, { healthBarsPerDay, hungerBarsPerDay, attackMultiplier }) {
    const { config } = snapshot;
    const equipment = SLOTS.filter(slot => loadout.equipment?.[slot])
      .map(slot => resolveTarget(snapshot, slot, loadout.equipment[slot]));
    const stats = { ...skillStats };
    for (const e of equipment) for (const [k, v] of Object.entries(e.stats)) stats[k] = (stats[k] || 0) + v;

    const weapon = equipment.find(e => e.slot === 'weapon');
    const ammo = weapon && config.items[weapon.code]?.usesAmmo && loadout.ammo ? loadout.ammo : null;
    const food = loadout.food || null;
    const out = new Float64Array(FIGHT_SIZE);
    fight(fightRules(snapshot), COMBAT_SKILLS.map(k => stats[k] || 0), healthBarsPerDay, hungerBarsPerDay,
      food ? 1 : 0, healOf(config, food), ammoFactorOf(config, ammo), attackMultiplier, out, 0);
    const attacksPerDay = out[FIGHT.attacks], foodPerDay = out[FIGHT.foodPerDay];

    const retirements = equipment.map(e => e.maxState == null ? null
      : wornOutPerDay(attacksPerDay, out[FIGHT.struck], e.slot === 'weapon', e.maxState));
    const ammoPrice = ammo ? buyPriceOf(snapshot, ammo) : 0;
    const foodPrice = food ? buyPriceOf(snapshot, food) : 0;
    const fightingCost = {
      ammo: ammoPrice == null ? null : attacksPerDay * ammoPrice,
      food: foodPrice == null ? null : foodPerDay * foodPrice,
      wear: sumOrNull(equipment.map((e, i) => e.price == null ? null : e.price * retirements[i])),
    };
    return {
      equipment, ammo, food, stats, retirements, fightingCost,
      loadoutPrice: sumOrNull(equipment.map(e => e.price)),
      healthPerDay: out[FIGHT.healthPerDay], foodPerDay, attacksPerDay, damagePerAttack: out[FIGHT.damagePerAttack], dailyDamage: out[FIGHT.damage],
      hitChance: out[FIGHT.hitChance],
    };
  }

  // The pill schedule's resource envelope: a dose is taken with one stored
  // bar, everything regenerated during the buff is spent as it arrives, and
  // the debuff spends what it regenerates except the last refill window,
  // which is stored for the next dose (no repeat before the debuff ends).
  // Over a period P with buff B and refill rate r bars an hour: the buff
  // spends 1 + B·r and the debuff (P − B)·r − 1, all P·r regenerated bars.
  // Bars stay constant across phases: current gear has no bar stats and
  // swapping it doesn't reset or rescale stored resources.
  function pillCycle(buffHours, debuffHours, ratePerHour) {
    const debuffBars = debuffHours * ratePerHour - 1;
    return { buff: 1 + buffHours * ratePerHour, debuff: Math.max(0, debuffBars) };
  }

  const INCOME_SKILLS = ['companies', 'production', 'management', 'energy'];

  // The economy's amounts each company stream adds up.
  const ECONOMY_STREAMS = { production: ['engines', 'selfWork', 'trainings'], employees: ['employees'], manager: ['managerJob'] };
  const economySkills = (skills) => Object.fromEntries(INCOME_SKILLS.map(k => [k, skills[k]?.value || 0]));

  // The company streams at a build's skills (the shared economy day):
  // engines plus self-work, staff after wages and managers, and the
  // player's own manager job.
  function companyIncome(snapshot, skills) {
    const day = Economy.day(snapshot, economySkills(skills));
    return {
      companies: { ...day.companies, selfWork: day.selfWork, trainings: day.trainings, managerJob: day.managerJob },
      amounts: Object.fromEntries(Object.entries(ECONOMY_STREAMS).map(([id, keys]) => [id, sumOrNull(keys.map(k => day.amounts[k]))])),
    };
  }

  // Whether a company's product or an input of it has a stale price.
  const productPricesStale = (snapshot) => (Economy.prepare(snapshot)?.priceCodes || []).some(code => isStale(snapshot, snapshot.production.prices[code]));

  function incomeAtSkills(snapshot, skills) {
    const count = Object.entries(ECONOMY_STREAMS).flatMap(([id, keys]) => streamEnabled(snapshot, id) ? keys : []);
    return Economy.day(snapshot, economySkills(skills), { count }).total;
  }

  function incomeForSkills(snapshot, ordinary) {
    return incomeAtSkills(snapshot, effectiveSkills(snapshot, ordinary));
  }

  function createIncomeEvaluator(snapshot) {
    const levels = Object.fromEntries(INCOME_SKILLS.filter(k => snapshot.config.skills[k]).map(k => {
      const table = snapshot.config.skills[k];
      return [k, table.values.map((_, ordinary) => effectiveSkills(snapshot, { [k]: ordinary })[k])];
    }));
    return ordinary => incomeAtSkills(snapshot, Object.fromEntries(Object.entries(levels).map(([k, values]) => [k, values[ordinary[k] || 0]])));
  }

  function strategyPhases(snapshot, strategy, skillStats) {
    const { config, settings } = snapshot;
    const phaseResult = (loadout, envelope) => fightPhase(snapshot, skillStats, loadout, envelope);
    const refillsPerDay = HOURS_PER_DAY / config.regenDividedBy;
    const loadout = { equipment: strategy.equipment, food: strategy.food, ammo: strategy.ammo };
    const pill = strategy.pill ? config.items[strategy.pill] || { code: strategy.pill } : null;
    // MU help adds the player's own health-a-day estimate, as bars of their
    // max health, only when above zero.
    const muBarsPerDay = skillStats.health > 0 ? muHelp(snapshot) / skillStats.health : 0;
    let phases, schedule = null;
    if (!pill) {
      phases = [{ phase: 'unpilled', hours: HOURS_PER_DAY,
        ...phaseResult(loadout,
          { healthBarsPerDay: refillsPerDay + muBarsPerDay, hungerBarsPerDay: refillsPerDay, attackMultiplier: 1 }) }];
    } else {
      const buffHours = pill.buffHours, debuffHours = pill.debuffHours;
      const periodHours = buffHours + debuffHours;
      const cyclesPerDay = HOURS_PER_DAY / periodHours;
      const regenPerHour = 1 / config.regenDividedBy;
      const health = pillCycle(buffHours, debuffHours, regenPerHour + muBarsPerDay / HOURS_PER_DAY);
      const hunger = pillCycle(buffHours, debuffHours, regenPerHour);
      const companion = { ...loadout, ...strategy.debuff };
      if (settings.sameGearBothPhases) companion.equipment = loadout.equipment;
      const pct = (pill.percentAttack || 0) / 100;
      phases = [['buff', buffHours, loadout, 1 + pct], ['debuff', debuffHours, companion, Math.max(0, 1 - pct)]]
        .map(([phase, hours, l, attackMultiplier]) => ({
          phase, hours, healthBarsPerCycle: health[phase], hungerBarsPerCycle: hunger[phase],
          ...phaseResult(l, { attackMultiplier,
            healthBarsPerDay: health[phase] * cyclesPerDay, hungerBarsPerDay: hunger[phase] * cyclesPerDay }),
        }));
      schedule = { pill: pill.code, periodHours, buffHours, debuffHours, pillsPerDay: cyclesPerDay };
    }

    return { phases, schedule, pill };
  }

  /**
   * strategy: { skills: { [skill]: ordinaryLevel }, equipment: { [slot]: { code, stats } | null },
   *             food: itemCode | null, ammo: itemCode | null,
   *             pill?: itemCode, debuff?: { equipment, food, ammo } }
   * Without a pill the build is unpilled. With one, the top-level loadout is
   * the buff phase and `debuff` the companion it shares skills, mastery and
   * companies with (the same loadout if absent; settings.sameGearBothPhases
   * keeps the buff equipment and only the companion's consumables).
   */
  function evaluateStrategy(snapshot, strategy) {
    const { config, settings, profile } = snapshot;
    const skills = effectiveSkills(snapshot, strategy.skills || {});
    const spent = Object.values(skills).reduce((s, k) => s + Skills.costToReachLevel(k.ordinary), 0);
    const issues = skillPointIssues(snapshot, skills, spent);
    const skillStats = {};
    for (const [name, s] of Object.entries(skills)) skillStats[name] = s.value;

    const { phases, schedule, pill } = strategyPhases(snapshot, strategy, skillStats);

    // Attacks with a gun and no ammunition are refused (your confirmation);
    // only the knife fights without it. Any ammunition fits any gun.
    for (const p of phases) {
      const gun = p.equipment.find(e => e.slot === 'weapon' && config.items[e.code]?.usesAmmo);
      if (gun && !p.ammo) {
        issues.push(`The ${p.phase === 'unpilled' ? '' : `${p.phase} phase's `}${gun.code} needs ammunition: attacks with a gun and none are refused.`);
      }
    }
    const sum = (f) => phases.reduce((s, p) => s + f(p), 0);
    const attacksPerDay = sum(p => p.attacksPerDay);
    const dailyDamage = sum(p => p.dailyDamage);
    const pillPrice = pill ? buyPriceOf(snapshot, pill.code) : 0;
    const fightingCost = {
      ammo: sumOrNull(phases.map(p => p.fightingCost.ammo)),
      food: sumOrNull(phases.map(p => p.fightingCost.food)),
      wear: sumOrNull(phases.map(p => p.fightingCost.wear)),
      pill: pillPrice == null ? null : (schedule ? schedule.pillsPerDay * pillPrice : 0),
    };
    const dailyFightingCost = sumOrNull(Object.values(fightingCost));

    // Every distinct target once: an item kept on across phases is bought once.
    const owned = new Map();
    phases.forEach(p => p.equipment.forEach((e, i) => {
      const key = `${e.slot}|${e.code}|${JSON.stringify(e.stats)}`;
      const o = owned.get(key) || { ...e, retirementsPerDay: 0, phases: [] };
      o.phases.push(p.phase);
      o.retirementsPerDay = o.retirementsPerDay == null || p.retirements[i] == null ? null : o.retirementsPerDay + p.retirements[i];
      owned.set(key, o);
    }));
    const equipment = [...owned.values()];
    const equipmentPurchasePrice = sumOrNull(equipment.map(e => e.price));

    // Rewards are income, never netted off the gross fighting cost: wear
    // buys a whole replacement and the worn-out item's salvage is scrap.
    // Only hits roll for loot: a miss drops nothing.
    const lootPct = sum(p => p.attacksPerDay * p.hitChance * (p.stats.lootChance || 0));
    const cases = Object.fromEntries(Object.entries(CASE_CHANCE_PER_LOOT_PCT).map(([code, perPct]) => [code, lootPct * perPct]));
    const scraps = sumOrNull(equipment.map(e => e.retirementsPerDay == null || !SCRAP[e.rarity] ? null
      : e.retirementsPerDay * salvageOf(e.rarity, e.maxState)));
    // Item counts a day valued at market; a code needs a price only if any drop.
    const unpriced = (counts) => Object.keys(counts).filter(code => counts[code] > 0 && priceOf(snapshot, code) == null);
    const marketValue = (counts) => Object.values(counts).some(n => n == null) || unpriced(counts).length ? null
      : Object.entries(counts).reduce((sum, [code, n]) => sum + (n && n * priceOf(snapshot, code)), 0);

    const { companies, amounts: company } = companyIncome(snapshot, skills);
    const leagues = { weekly: weeklyLeague(snapshot, dailyDamage), unit: unitLeague(snapshot, dailyDamage) };
    const amounts = {
      ...company,
      bounty: dailyDamage * Math.max(0, settings.bountyPer1000 || 0) / 1000,
      league: leagues.weekly.amount,
      unitLeague: leagues.unit.amount,
      cases: marketValue(cases),
      scrap: marketValue({ scraps }),
    };
    const unread = { league: leagues.weekly.unread, unitLeague: leagues.unit.unread };
    const ledger = STREAMS.map(s => ({ ...s, amount: amounts[s.id], enabled: streamEnabled(snapshot, s.id), ...(unread[s.id] ? { unread: true } : {}) }));
    const dailyBalance = dailyFightingCost == null ? null
      : sumOrNull([...ledger.filter(r => r.enabled && !r.unread).map(r => r.amount), -dailyFightingCost]);
    const consumables = [...new Set(phases.flatMap(p => [p.ammo, p.food]).filter(Boolean))];
    // The cases in the prizes this build wins.
    const prizeCodes = [[leagues.weekly, 'league'], [leagues.unit, 'unitLeague']]
      .filter(([l, id]) => l.prize && streamEnabled(snapshot, id)).flatMap(([l]) => PRIZE_CASES.filter(code => l.prize[code] > 0));
    const missingPrices = [...new Set([
      ...prizeCodes.filter(code => priceOf(snapshot, code) == null),
      ...equipment.filter(e => e.price == null).map(e => e.code),
      ...consumables.filter(code => buyPriceOf(snapshot, code) == null),
      ...(pill && pillPrice == null ? [pill.code] : []),
      ...(streamEnabled(snapshot, 'cases') ? unpriced(cases) : []),
      ...(streamEnabled(snapshot, 'scrap') ? unpriced({ scraps }) : []),
    ])];
    // Without a rarity a worn-out item's salvage is unknown.
    const missingRarity = streamEnabled(snapshot, 'scrap') ? equipment.filter(e => !SCRAP[e.rarity]).map(e => e.code) : [];

    const lootCodes = (streamEnabled(snapshot, 'cases') ? Object.keys(cases).filter(c => cases[c] > 0) : [])
      .concat(streamEnabled(snapshot, 'scrap') && scraps > 0 ? ['scraps'] : []);
    const stalePrice = (entry) => isStale(snapshot, entry);
    // Company income rests on the product and input prices of the companies it runs.
    const productionStale = (streamEnabled(snapshot, 'production') || streamEnabled(snapshot, 'employees'))
      && productPricesStale(snapshot);
    // What the build uses up a day: a round of ammunition per attack, food
    // per hunger point, pills by the schedule, and each item as it wears out.
    const perDay = new Map();
    const use = (code, role, n, phase) => {
      if (!code || !(n > 0)) return;
      const u = perDay.get(code) || { code, role, perDay: 0, unitCost: buyPriceOf(snapshot, code), phases: [] };
      u.perDay += n;
      if (phase && !u.phases.includes(phase)) u.phases.push(phase);
      perDay.set(code, u);
    };
    for (const p of phases) { use(p.ammo, 'ammo', p.attacksPerDay, p.phase); use(p.food, 'food', p.foodPerDay, p.phase); }
    if (schedule) use(pill.code, 'pill', schedule.pillsPerDay);
    const usage = [
      ...equipment.map(e => ({ code: e.code, role: 'equipment', slot: e.slot, stats: e.stats, rarity: e.rarity, phases: e.phases,
                               perDay: e.retirementsPerDay, unitCost: e.price })),
      ...perDay.values(),
    ];

    const strip = ({ priceEntry, retirementsPerDay, phases, ...e }) => e;
    return {
      figures: { dailyDamage, dailyFightingCost,
        costPer1000Damage: dailyFightingCost == null || !(dailyDamage > 0) ? null : 1000 * dailyFightingCost / dailyDamage,
        equipmentPurchasePrice, dailyBalance },
      pilled: !!pill,
      effectiveSkills: skills,
      companies,
      leagues,
      stale: equipment.some(e => stalePrice(e.priceEntry))
        || [...consumables, ...lootCodes, ...prizeCodes, ...(pill ? [pill.code] : [])].some(code => stalePrice(snapshot.prices[code]))
        || productionStale,
      complete: missingPrices.length === 0 && missingRarity.length === 0,
      issues,
      sustainable: dailyBalance == null ? null : dailyBalance >= 0,
      schedule,
      phases: phases.map(p => ({
        phase: p.phase, hours: p.hours, healthBarsPerCycle: p.healthBarsPerCycle, hungerBarsPerCycle: p.hungerBarsPerCycle,
        equipment: p.equipment.map(strip), food: p.food, ammo: p.ammo, loadoutPrice: p.loadoutPrice,
        attacksPerDay: p.attacksPerDay, dailyDamage: p.dailyDamage, damagePerAttack: p.damagePerAttack,
        fightingCost: p.fightingCost,
      })),
      ledger,
      fightingCost,
      rewards: { cases, scraps },
      combat: { healthPerDay: sum(p => p.healthPerDay), attacksPerDay,
                damagePerAttack: attacksPerDay > 0 ? dailyDamage / attacksPerDay : 0 },
      skillPoints: { budget: profile.ordinarySkillBudget, spent },
      equipment: equipment.map(strip),
      usage,
      food: phases[0].food, ammo: phases[0].ammo,
      prices: equipment.map(e => provenance(snapshot, e)),
      missingPrices,
      missingRarity,
    };
  }

  // The rules the search's numeric form of a build is made of (FightingNumbers).
  const rules = { COMBAT_SKILLS, FIGHT, FIGHT_SIZE, fight, fightRules, healOf, ammoFactorOf, wornOutPerDay, salvageOf, pillCycle, muHelp, lootOnlyEarns, leaguePrizes,
    CASE_CHANCE_PER_LOOT_PCT, HOURS_PER_DAY, streamEnabled, isStale, resolveTarget, priceOf, buyPriceOf, companyIncome, productPricesStale };

  return { SLOTS, MODEL_VERSION, UNIT_TYPES, unitTypeOf, battleBonusCap, battleBonusOf, companiesNow, INCOME_SKILLS, incomeForSkills, createIncomeEvaluator, buyCost, evaluateStrategy, effectiveSkills, shoppingList, sameStats, softCapPercent, rules };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = FightingCore;
