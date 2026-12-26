/*
 *  FIGHTING NUMBERS  (pure: no DOM, no network)
 *  A build written as one row of whole numbers, so that the search can try
 *  hundreds of thousands a second: its skill levels, then its loadout (six
 *  gear choices, the food, the ammunition), the pill, and the loadout for
 *  the pill's debuff. A choice is a place in its list, 0 for none.
 *
 *  FightingNumbers.create(snapshot, space, locks) reads everything a build
 *  can be made of once and returns what the search does with a row: moves
 *  from one, its one canonical form, what it is worth, what tells it apart.
 *  The combat formula and every price rule are FightingCore's own
 *  (FightingCore.rules); what is written again here, in `value`, is how
 *  evaluateStrategy adds them up, without its names, lists and labels.
 */
const FightingNumbers = (() => {
  const inNode = typeof module !== 'undefined' && module.exports;
  const Core = inNode ? require('./fighting-core.js') : FightingCore;
  const Skills = inNode ? require('./skill-rules.js') : SkillRules;
  const R = Core.rules;
  const { COMBAT_SKILLS } = R, { SLOTS } = Core;
  const HEALTH = COMBAT_SKILLS.indexOf('health'), LOOT = COMBAT_SKILLS.indexOf('lootChance');
  const { attacks: ATTACKS, hitChance: HIT, damage: DAMAGE, struck: STRUCK, foodPerDay: EATEN, lootPct: LOOT_PCT } = R.FIGHT;
  // What a phase costs a day, kept after its fight's figures.
  const AMMO_COST = R.FIGHT_SIZE, FOOD_COST = AMMO_COST + 1, WEAR_COST = AMMO_COST + 2, PHASE_SIZE = AMMO_COST + 3;
  // An unknown figure is NaN, and any sum with it: null where the plain form has none.
  const orNaN = (x) => x ?? NaN;
  const GEAR = SLOTS.length, FOOD = GEAR, AMMO = GEAR + 1, LOADOUT = GEAR + 2;

  function create(snapshot, space, locks) {
    const { config, settings, profile } = snapshot;
    const names = space.skills, budget = profile.ordinarySkillBudget;
    const place = Object.fromEntries(names.map((k, i) => [k, i]));
    // Where each part of a row starts.
    const MAIN = names.length, PILL = MAIN + LOADOUT, COMPANION = PILL + 1, SIZE = COMPANION + LOADOUT;
    const sameGear = !!settings.sameGearBothPhases;
    // Where a pilled build's debuff phase finds its gear.
    const DEBUFF_GEAR = sameGear ? MAIN : COMPANION;

    // --- What a build is made of ---
    // Skills, by level: whether it can be held, what it is worth in a fight,
    // and by its own table alone (without the strategic resources' bonus).
    const tables = names.map(k => config.skills[k]);
    const levels = (f) => names.map((k, i) => Array.from({ length: Math.max(tables[i].values.length, (locks[k] || 0) + 1) }, (_, level) => f(k, level, tables[i])));
    const outOfReach = levels((k, level, table) => level > table.values.length - 1 || (level > 0 && table.unlockAtLevel[level] > profile.level));
    const inFight = levels((k, level) => Core.effectiveSkills(snapshot, { [k]: level })[k].value);
    const byTable = levels((k, level, table) => Skills.skillValueAtLevel(table.values, Skills.effectiveLevel(level, profile.masteryBoosts?.[k] || 0)));
    const costs = Array.from({ length: Math.max(...inFight.map(l => l.length)) + 1 }, (_, level) => Skills.costToReachLevel(level));
    const unspent = Core.effectiveSkills(snapshot, {});
    const combat = COMBAT_SKILLS.map(k => ({ at: place[k] ?? -1, none: unspent[k]?.value || 0 }));
    const maxima = names.map(k => space.maxima[k]);
    const spentOn = (row) => { let sum = 0; for (let i = 0; i < MAIN; i++) sum += costs[row[i]]; return sum; };

    // Gear: every slot's options after "none".
    const stale = new Map();
    const isStale = (entry) => {
      if (!stale.has(entry)) stale.set(entry, R.isStale(snapshot, entry));
      return stale.get(entry);
    };
    const NOTHING = { code: null, roll: null, stats: [], values: [], armor: 0, dodge: 0, price: 0, maxState: NaN, salvage: 0, stale: false,
                      rarityKnown: true, gun: false, same: 0, owned: 0, target: 0, lighter: null };
    const targets = new Map();   // every roll of every slot, numbered from 1
    const gear = SLOTS.map((slot, s) => {
      const firstSame = new Map(), firstOwned = new Map();
      const first = (map, key, i) => { if (!map.has(key)) map.set(key, i); return map.get(key); };
      return [NOTHING, ...space.slots[slot].map((option, n) => {
        const i = n + 1, { code, stats } = option;
        const priced = R.resolveTarget(snapshot, slot, option), salvage = R.salvageOf(priced.rarity, priced.maxState);
        const used = Object.keys(stats).filter(k => COMBAT_SKILLS.includes(k));
        const roll = code + space.statKey(stats);
        if (!targets.has(roll)) targets.set(roll, targets.size + 1);
        return {
          code, roll: stats, stats: used.map(k => COMBAT_SKILLS.indexOf(k)), values: used.map(k => stats[k]), armor: stats.armor || 0, dodge: stats.dodge || 0,
          price: orNaN(priced.price), maxState: orNaN(priced.maxState), salvage: orNaN(salvage), rarityKnown: salvage != null,
          stale: isStale(priced.priceEntry), gun: s === 0 && !!config.items[code]?.usesAmmo,
          // The first option with this very roll: the same item twice is one build.
          same: first(firstSame, roll, i), target: targets.get(roll),
          // And with its stats in the same order: what evaluateStrategy counts as one item owned.
          owned: first(firstOwned, code + JSON.stringify(stats), i),
          lighter: lighterRolls(space.slots[slot], option),
        };
      })];
    });
    // The cheaper rolls of the same item that differ only in less armor or
    // dodge; null without any.
    function lighterRolls(options, { code, stats }) {
      const capped = (k) => k === 'armor' || k === 'dodge';
      const keys = Object.keys(stats), key = space.statKey(stats);
      if (!keys.some(capped)) return null;
      const { price } = options.find(o => o.code === code && space.statKey(o.stats) === key);
      const out = [];
      options.forEach((o, n) => {
        if (o.code === code && o.price < price && Object.keys(o.stats).length === keys.length
          && keys.every(k => capped(k) ? o.stats[k] <= stats[k] : o.stats[k] === stats[k])) out.push(n + 1);
      });
      return out.length ? out : null;
    }

    // Consumables, each with its price and whether that is stale.
    const consumable = (code, more) => ({ code, price: code ? orNaN(R.buyPriceOf(snapshot, code)) : 0, stale: !!code && isStale(snapshot.prices[code]), ...more });
    const foods = [null, ...space.foods].map(code => consumable(code, { heal: R.healOf(config, code) }));
    const ammo = [null, ...space.ammo].map(code => consumable(code, { factor: R.ammoFactorOf(config, code) }));
    const anyAmmo = space.ammo.length ? 1 : 0;
    const refills = R.HOURS_PER_DAY / config.regenDividedBy, regenPerHour = 1 / config.regenDividedBy;
    const pills = [null, ...space.pills].map(code => {
      if (!code) return null;
      const { buffHours, debuffHours, percentAttack } = config.items[code], cycles = R.HOURS_PER_DAY / (buffHours + debuffHours);
      const share = (percentAttack || 0) / 100, bars = (perHour) => R.pillCycle(buffHours, debuffHours, perHour);
      const own = bars(regenPerHour), { price, stale } = consumable(code);
      return { code, bars, own, cycles, buff: 1 + share, debuff: Math.max(0, 1 - share), cost: cycles * price, stale };
    });

    // Income: what counts, and the prices it rests on.
    const on = (id) => R.streamEnabled(snapshot, id);
    const counts = { production: on('production'), employees: on('employees'), manager: on('manager'), bounty: on('bounty'), cases: on('cases'), scrap: on('scrap') };
    const cases = Object.entries(R.CASE_CHANCE_PER_LOOT_PCT).map(([code, perPct]) =>
      ({ perPct, price: orNaN(R.priceOf(snapshot, code)), stale: isStale(snapshot.prices[code]) }));
    const casesPerLootPct = cases.reduce((sum, c) => sum + c.perPct * c.price, 0);
    const scrap = { price: orNaN(R.priceOf(snapshot, 'scraps')), stale: isStale(snapshot.prices.scraps) };
    const bounty = Math.max(0, settings.bountyPer1000 || 0), help = R.muHelp(snapshot);
    const productsStale = (counts.production || counts.employees) && R.productPricesStale(snapshot);
    const leagues = R.leaguePrizes(snapshot), fightRules = R.fightRules(snapshot);
    // The companies' day moves only with the income skills.
    const incomeSkills = Core.INCOME_SKILLS.filter(k => k in place).map(k => place[k]);
    const companyDays = new Map(), COMPANY_DAYS = 4096;
    function companyDay(row) {
      let key = 0;
      for (const k of incomeSkills) key = key * costs.length + row[k];
      let day = companyDays.get(key);
      if (!day) {
        const skills = Core.effectiveSkills(snapshot, Object.fromEntries(incomeSkills.map(k => [names[k], row[k]])));
        const { companies, amounts } = R.companyIncome(snapshot, skills);
        if (companyDays.size >= COMPANY_DAYS) companyDays.clear();
        companyDays.set(key, day = { count: companies.count, production: orNaN(amounts.production), employees: orNaN(amounts.employees), manager: orNaN(amounts.manager) });
      }
      return day;
    }

    // --- A build's fights ---
    // Both phases' figures, one after the other, then room for one more.
    const phases = new Float64Array(3 * PHASE_SIZE), SPARE = 2 * PHASE_SIZE;
    const own = new Float64Array(COMBAT_SKILLS.length), totals = new Float64Array(COMBAT_SKILLS.length);
    function readSkills(row) {
      for (let k = 0; k < own.length; k++) own[k] = combat[k].at < 0 ? combat[k].none : inFight[combat[k].at][row[combat[k].at]];
    }
    // The first phase (the whole day unpilled, else the buff) or the debuff,
    // on this food and ammunition, written at `at`. Skills were read before.
    function fightPhase(row, debuff, food, rounds, at) {
      const from = debuff ? DEBUFF_GEAR : MAIN, pill = pills[row[PILL]];
      totals.set(own);
      for (let s = 0; s < GEAR; s++) {
        const { stats, values } = gear[s][row[from + s]];
        for (let j = 0; j < stats.length; j++) totals[stats[j]] += values[j];
      }
      const loaded = ammo[gear[0][row[from]].gun ? rounds : 0], meal = foods[food];
      // Help from the military unit, as bars of the player's own health.
      const helpBars = own[HEALTH] > 0 ? help / own[HEALTH] : 0;
      let healthBars = refills + helpBars, hungerBars = refills, mood = 1;
      if (pill) {
        const health = help ? pill.bars(regenPerHour + helpBars / R.HOURS_PER_DAY) : pill.own;
        healthBars = (debuff ? health.debuff : health.buff) * pill.cycles;
        hungerBars = (debuff ? pill.own.debuff : pill.own.buff) * pill.cycles;
        mood = debuff ? pill.debuff : pill.buff;
      }
      R.fight(fightRules, totals, healthBars, hungerBars, food ? 1 : 0, meal.heal, loaded.factor, mood, phases, at);
      const attacks = phases[at + ATTACKS], struck = phases[at + STRUCK];
      let wear = 0;
      for (let s = 0; s < GEAR; s++) if (row[from + s]) {
        const item = gear[s][row[from + s]];
        wear += item.price * R.wornOutPerDay(attacks, struck, s === 0, item.maxState);
      }
      phases[at + AMMO_COST] = attacks * loaded.price;
      phases[at + FOOD_COST] = phases[at + EATEN] * meal.price;
      phases[at + WEAR_COST] = wear;
    }
    function fightAll(row) {
      readSkills(row);
      fightPhase(row, false, row[MAIN + FOOD], row[MAIN + AMMO], 0);
      if (row[PILL]) fightPhase(row, true, row[COMPANION + FOOD], row[COMPANION + AMMO], PHASE_SIZE);
    }
    const hits = (at) => phases[at + ATTACKS] * phases[at + HIT];
    const bothPhases = (row, what) => row[PILL] ? phases[what] + phases[PHASE_SIZE + what] : phases[what];

    // --- One form for each build ---
    const ARMOR = place.armor ?? -1, DODGE = place.dodge ?? -1, LOOT_SKILL = place.lootChance;
    const reducible = [ARMOR, DODGE].filter(k => k >= 0 && locks[names[k]] == null);
    const capOf = (k) => tables[k].softCap;
    // What a loadout's gear gives of armor or dodge.
    function fromGear(row, from, k) {
      let sum = 0;
      for (let s = 0; s < GEAR; s++) sum += k === ARMOR ? gear[s][row[from + s]].armor : gear[s][row[from + s]].dodge;
      return sum;
    }
    // Whether two levels of armor or dodge apply the same whole percent in every phase.
    function samePercent(row, k, level, other) {
      const values = byTable[k], cap = capOf(k), main = fromGear(row, MAIN, k);
      if (Core.softCapPercent(main + values[level], cap) !== Core.softCapPercent(main + values[other], cap)) return false;
      if (!row[PILL]) return true;
      const debuff = fromGear(row, DEBUFF_GEAR, k);
      return Core.softCapPercent(debuff + values[level], cap) === Core.softCapPercent(debuff + values[other], cap);
    }
    const searched = space.searchSkills.map(k => place[k]);
    const allocations = space.income?.map(best => best && { income: best.income, skills: Object.entries(best.skills).map(([k, level]) => [place[k], level]) });
    /**
     * Brings a row to the one form every way of writing its build shares:
     * nothing it can't use, no armor or dodge level that buys no percent,
     * and the points not fought with where they earn most. Leaves its
     * fights worked out, which `value` reads.
     */
    function settle(row) {
      const pilled = row[PILL] > 0;
      if (!pilled) row.fill(0, PILL);
      else if (sameGear) row.fill(0, COMPANION, COMPANION + GEAR);
      row[MAIN + AMMO] = gear[0][row[MAIN]].gun ? row[MAIN + AMMO] || anyAmmo : 0;
      if (pilled) row[COMPANION + AMMO] = gear[0][row[DEBUFF_GEAR]].gun ? row[COMPANION + AMMO] || anyAmmo : 0;
      for (const k of reducible) {
        const level = row[k];
        while (row[k] > 0 && samePercent(row, k, level, row[k] - 1)) row[k]--;
      }
      fightAll(row);
      if (!allocations) return;
      let left = budget;
      for (const k of searched) left -= costs[row[k]];
      let best = allocations[left];
      if (space.lootLevels) {
        // Loot chance only adds cases, so it is weighed as an income skill.
        const perPoint = counts.cases ? (pilled ? hits(0) + hits(PHASE_SIZE) : hits(0)) * casesPerLootPct : 0;
        let most = -Infinity;
        for (const level of space.lootLevels) {
          const rest = allocations[left - costs[level]];
          if (!rest) continue;
          const total = rest.income + perPoint * byTable[LOOT_SKILL][level];
          if (total > most) { most = total; best = rest; row[LOOT_SKILL] = level; }
        }
        readLoot(row, MAIN, 0);
        if (pilled) readLoot(row, DEBUFF_GEAR, PHASE_SIZE);
      }
      if (best) for (const [k, level] of best.skills) row[k] = level;
    }
    // A phase's loot chance again, once its skill's level is chosen.
    function readLoot(row, from, at) {
      let sum = inFight[LOOT_SKILL][row[LOOT_SKILL]];
      for (let s = 0; s < GEAR; s++) {
        const { stats, values } = gear[s][row[from + s]];
        for (let j = 0; j < stats.length; j++) if (stats[j] === LOOT) sum += values[j];
      }
      phases[at + LOOT_PCT] = sum;
    }

    // --- What a build is worth ---
    // `scores`: daily damage, purchase price, daily fighting cost and daily
    // balance, each so that more is better (the price and cost negative) and
    // an unknown one is the worst there is, never zero.
    const scores = new Float64Array(4);
    const out = { scores, sound: true, complete: true, stale: false, companies: 0 };
    const scoreOf = (x) => x === x ? x : -Infinity;
    // Of the row settled last; the same object each time.
    function value(row) {
      const pilled = row[PILL] > 0, pill = pills[row[PILL]];
      out.sound = spentOn(row) <= budget;
      for (let i = 0; i < MAIN; i++) if (outOfReach[i][row[i]]) out.sound = false;
      // Attacks with a gun and no ammunition are refused.
      if (gear[0][row[MAIN]].gun && !row[MAIN + AMMO]) out.sound = false;
      if (pilled && gear[0][row[DEBUFF_GEAR]].gun && !row[COMPANION + AMMO]) out.sound = false;

      const damage = bothPhases(row, DAMAGE);
      const cost = bothPhases(row, AMMO_COST) + bothPhases(row, FOOD_COST) + bothPhases(row, WEAR_COST) + (pilled ? pill.cost : 0);
      let stale = productsStale, complete = true;
      // Every item once: one kept on in both phases is bought once, and wears out in both.
      let price = 0, scraps = 0;
      const own = (item, wornOut) => {
        price += item.price;
        scraps += wornOut * item.salvage;
        if (item.stale) stale = true;
        if (counts.scrap && !item.rarityKnown) complete = false;
      };
      for (let s = 0; s < GEAR; s++) if (row[MAIN + s]) {
        const item = gear[s][row[MAIN + s]];
        let wornOut = R.wornOutPerDay(phases[ATTACKS], phases[STRUCK], s === 0, item.maxState);
        if (pilled && gear[s][row[DEBUFF_GEAR + s]].owned === item.owned) {
          wornOut += R.wornOutPerDay(phases[PHASE_SIZE + ATTACKS], phases[PHASE_SIZE + STRUCK], s === 0, item.maxState);
        }
        own(item, wornOut);
      }
      if (pilled) for (let s = 0; s < GEAR; s++) if (row[DEBUFF_GEAR + s]) {
        const item = gear[s][row[DEBUFF_GEAR + s]];
        if (item.owned !== gear[s][row[MAIN + s]].owned) {
          own(item, R.wornOutPerDay(phases[PHASE_SIZE + ATTACKS], phases[PHASE_SIZE + STRUCK], s === 0, item.maxState));
        }
      }
      if (price !== price || cost !== cost) complete = false;

      // Cases and scrap, at market; what doesn't drop needs no price.
      const lootPct = pilled ? hits(0) * phases[LOOT_PCT] + hits(PHASE_SIZE) * phases[PHASE_SIZE + LOOT_PCT] : hits(0) * phases[LOOT_PCT];
      let casesIncome = 0, scrapIncome = 0;
      if (counts.cases && lootPct > 0) for (const c of cases) {
        casesIncome += lootPct * c.perPct * c.price;
        if (c.price !== c.price) complete = false;
        if (c.stale) stale = true;
      }
      if (counts.scrap && scraps !== 0) {
        scrapIncome = scraps * scrap.price;
        if (scraps > 0 && scrap.price !== scrap.price) complete = false;
        if (scraps > 0 && scrap.stale) stale = true;
      }
      if (foods[row[MAIN + FOOD]].stale || ammo[row[MAIN + AMMO]].stale) stale = true;
      if (pilled && (pill.stale || foods[row[COMPANION + FOOD]].stale || ammo[row[COMPANION + AMMO]].stale)) stale = true;

      // The streams in the ledger's order, then the fighting cost.
      const day = companyDay(row);
      let balance = 0;
      if (counts.production) balance += day.production;
      if (counts.employees) balance += day.employees;
      if (counts.manager) balance += day.manager;
      if (counts.bounty) balance += damage * bounty / 1000;
      leagues.at(damage);
      balance += leagues.weekly;
      balance += leagues.unit;
      if (leagues.stale) stale = true;
      if (leagues.missing) complete = false;
      balance += casesIncome;
      balance += scrapIncome;
      balance -= cost;

      scores[0] = damage;
      scores[1] = scoreOf(-price);
      scores[2] = scoreOf(-cost);
      scores[3] = scoreOf(balance);
      out.complete = complete; out.stale = stale; out.companies = day.count;
      return out;
    }

    // --- Moves ---
    const free = space.searchSkills.filter(k => locks[k] == null).map(k => place[k]);
    // The levels a move that may spend their points sets the income skills back to.
    const cleared = [...Core.INCOME_SKILLS, ...(space.lootLevels ? ['lootChance'] : [])].filter(k => k in place).map(k => [place[k], locks[k] ?? 0]);
    const list = new Int32Array(MAIN);
    const listed = (test) => { let n = 0; for (const k of free) if (test(k)) list[n++] = k; return n; };
    /** One random move from `row`, written into `next`; false when the move drawn can't be made. */
    function neighbour(row, next, r) {
      next.set(row);
      const move = r.int(space.conditionalConsumables ? 8 : 10);
      if (move < 5 && free.length) {
        if (move === 4) {
          const down = listed(k => next[k] > 0);
          if (down) { next[list[r.int(down)]]--; return true; }
        }
        const open = listed(k => next[k] < maxima[k]);
        if (!open) return false;
        const up = list[r.int(open)];
        let target = next[up] + 1;
        // As many levels as the next whole percent of armor or dodge takes.
        if (up === ARMOR || up === DODGE) while (target < maxima[up] && samePercent(next, up, target, next[up])) target++;
        if (space.income && move >= 2) for (const [k, level] of cleared) next[k] = level;
        const required = costs[target] - costs[next[up]];
        let left = budget - spentOn(next), donors = listed(k => k !== up && next[k] > 0);
        while (left < required && donors) {
          const n = r.int(donors), k = list[n];
          left += next[k]--;
          if (!next[k]) { list.copyWithin(n, n + 1, donors); donors--; }
        }
        if (left < required) return false;
        next[up] = target;
        return true;
      }
      const debuff = next[PILL] && r.next() < 0.5 && (move >= 8 || !sameGear);
      const from = debuff ? COMPANION : MAIN;
      if (move < 8) {
        const s = r.int(GEAR), options = gear[s].length, now = gear[s][next[from + s]].same;
        next[from + s] = r.next() < 0.6 ? Math.max(0, Math.min(options - 1, now + (r.next() < 0.5 ? -1 : 1))) : r.int(options);
      } else if (move === 8) next[from + FOOD] = r.int(foods.length);
      else next[from + AMMO] = anyAmmo && 1 + r.int(space.ammo.length);
      return true;
    }

    /** The pill, or none, on a build of the other kind: the debuff starts on the same loadout. */
    function setPill(row, pill) {
      if (pill) row.copyWithin(COMPANION, MAIN, MAIN + LOADOUT); else row.fill(0, COMPANION);
      row[PILL] = pill;
    }

    /**
     * Each phase's food and ammunition worth trying, as [food, ammo]:
     * without those another beats or equals on damage and cost. More attacks
     * also mean more salvage and case income, so only choices with the same
     * attacks compare, which assumes no price for either.
     */
    function consumables(row) {
      readSkills(row);
      return (row[PILL] ? [false, true] : [false]).map(debuff => {
        const choices = [], gun = gear[0][row[debuff ? DEBUFF_GEAR : MAIN]].gun;
        for (let f = 0; f < foods.length; f++) for (let a = gun ? 1 : 0; a < (gun ? ammo.length : 1); a++) {
          fightPhase(row, debuff, f, a, SPARE);
          choices.push({ choice: [f, a], damage: phases[SPARE + DAMAGE], attacks: phases[SPARE + ATTACKS], stale: foods[f].stale || ammo[a].stale,
            cost: phases[SPARE + AMMO_COST] + phases[SPARE + FOOD_COST] + phases[SPARE + WEAR_COST] });
        }
        const covers = (a, b, first) => a.attacks === b.attacks && a.stale === b.stale && a.damage >= b.damage && a.cost <= b.cost
          && (a.damage > b.damage || a.cost < b.cost || first);
        return choices.filter((c, i) => !choices.some((other, j) => j !== i && covers(other, c, j < i))).map(c => c.choice);
      });
    }
    function setConsumables(row, debuff, [food, rounds]) {
      const from = debuff ? COMPANION : MAIN;
      row[from + FOOD] = food;
      row[from + AMMO] = rounds;
    }

    // Armor and dodge round to whole percents, so a roll's last few points
    // of either can buy nothing. The lighter rolls of an item a build wears
    // that keep every phase wearing it at the same percent: each gives the
    // same damage for less. The skills are `skills`' (a row).
    function lighter(row, slot, item, skills) {
      const rolls = gear[slot][item].lighter;
      if (!rolls) return [];
      const worn = (row[PILL] && !sameGear ? [MAIN, COMPANION] : [MAIN]).filter(from => gear[slot][row[from + slot]].same === gear[slot][item].same);
      const stats = [[ARMOR, 'armor'], [DODGE, 'dodge']].filter(([k]) => k >= 0);
      const now = gear[slot][item];
      return rolls.filter(other => stats.every(([k, stat]) => worn.every(from => {
        const total = inFight[k][skills[k]] + fromGear(row, from, k);
        return Core.softCapPercent(total - now[stat] + gear[slot][other][stat], capOf(k)) === Core.softCapPercent(total, capOf(k));
      })));
    }
    // The different items a build wears in a slot.
    function wornIn(row, slot) {
      const main = row[MAIN + slot], debuff = row[PILL] && !sameGear ? row[COMPANION + slot] : 0;
      return [main, gear[slot][debuff].same === gear[slot][main].same ? 0 : debuff].filter(Boolean);
    }
    // One item for another wherever a build wears it.
    function swap(row, slot, item, other) {
      for (const from of row[PILL] && !sameGear ? [MAIN, COMPANION] : [MAIN]) {
        if (gear[slot][row[from + slot]].same === gear[slot][item].same) row[from + slot] = other;
      }
    }

    // --- What tells builds apart ---
    // 64 bits as two 32-bit halves, so that millions of builds don't
    // collide: a collision would skip a build as seen.
    const id = { high: 0, low: 0 };
    function identify(row) {
      let a = 0xdeadbeef, b = 0x41c6ce57;
      for (let i = 0; i < SIZE; i++) {
        let x = row[i];
        if (i >= MAIN && i < MAIN + GEAR) x = gear[i - MAIN][x].same;
        else if (i >= COMPANION && i < COMPANION + GEAR) x = gear[i - COMPANION][x].same;
        a = Math.imul(a ^ x, 2654435761); a ^= a >>> 15;
        b = Math.imul(b ^ x, 1597334677); b ^= b >>> 13;
      }
      a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
      b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
      id.high = a >>> 0; id.low = b >>> 0;
      return id;
    }
    // A build in full as text: what its id, the one saved and shown, is made of.
    function textOf(row) {
      const loadout = (from, gearToo) => `${gearToo ? SLOTS.map((_, s) => gear[s][row[from + s]].target).join(',') : '~'}|${foods[row[from + FOOD]].code}|${ammo[row[from + AMMO]].code}`;
      return [row.subarray(0, MAIN).join(','), loadout(MAIN, true), ...(row[PILL] ? [pills[row[PILL]].code, loadout(COMPANION, !sameGear)] : [])].join('#');
    }

    // --- To and from strategies (as evaluateStrategy takes them) ---
    const find = (options, code) => code == null ? 0 : options.findIndex(o => o?.code === code);
    function encode(strategy) {
      const row = new Int32Array(SIZE);
      names.forEach((k, i) => { row[i] = strategy.skills[k] || 0; });
      const put = (from, { equipment, food, ammo: rounds }) => {
        SLOTS.forEach((slot, s) => {
          const t = equipment[slot];
          if (t) row[from + s] = gear[s].findIndex(o => o.code === t.code && (o.roll === t.stats || space.statKey(o.roll) === space.statKey(t.stats)));
        });
        row[from + FOOD] = find(foods, food);
        row[from + AMMO] = find(ammo, rounds);
      };
      put(MAIN, strategy);
      row[PILL] = find(pills, strategy.pill);
      if (row[PILL]) put(COMPANION, { equipment: strategy.equipment, food: strategy.food, ammo: strategy.ammo, ...strategy.debuff });
      return row;
    }
    function decode(row) {
      const wear = (from) => Object.fromEntries(SLOTS.map((slot, s) => {
        const { code, roll } = gear[s][row[from + s]];
        return [slot, code && { code, stats: roll }];
      }));
      const used = (from) => ({ food: foods[row[from + FOOD]].code, ammo: ammo[row[from + AMMO]].code });
      return {
        skills: Object.fromEntries(names.map((k, i) => [k, row[i]])), equipment: wear(MAIN), ...used(MAIN),
        ...(row[PILL] ? { pill: pills[row[PILL]].code, debuff: { ...used(COMPANION), ...(sameGear ? {} : { equipment: wear(COMPANION) }) } } : {}),
      };
    }

    return { size: SIZE, pillOf: (row) => row[PILL], settle, value, neighbour, setPill, consumables, setConsumables, lighter, wornIn, swap, identify, textOf, encode, decode };
  }

  return { create };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = FightingNumbers;
