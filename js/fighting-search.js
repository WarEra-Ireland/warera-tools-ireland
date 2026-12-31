/*
 *  FIGHTING BUILD SEARCH  (pure: no DOM, no network, no clock)
 *  search(snapshot, { seed, depth, checkpoint }) explores skill
 *  allocations, priced equipment targets, consumables, company setups and
 *  (by pill mode) pilled strategies by fighting-core.js's
 *  rules, on builds written as numbers (FightingNumbers), and returns
 *  the four-figure frontier, the four role picks and what was searched.
 *  Frontier builds carry only their figures and flags; callers evaluate the
 *  rest when shown.
 *
 *  The work is split into deterministic rounds: the same snapshot, seed
 *  and depth always give the same result, and a checkpoint resumes the
 *  search exactly. Wall-clock limits belong to the caller, which runs the
 *  search a few rounds at a time. It is a bounded best-found search, never
 *  a proof of optimality.
 */
const FightingSearch = (() => {
  const inNode = typeof module !== 'undefined' && module.exports;
  const Core = inNode ? require('./fighting-core.js') : FightingCore;
  const Skills = inNode ? require('./skill-rules.js') : SkillRules;
  const Text = inNode ? require('./figures.js') : Figures;
  const Numbers = inNode ? require('./fighting-numbers.js') : FightingNumbers;
  const SEARCH_VERSION = 'search-11';
  // Searches saved by these open, and go on by running their rounds again:
  // search-8 found the same builds but remembered them differently, search-9
  // aimed its rounds at fewer balances, search-10 at a savings target.
  const EARLIER_VERSIONS = ['search-8', 'search-9', 'search-10'];

  // The skills the model reads; anything else would waste points.
  const MODEL_SKILLS = ['attack', 'precision', 'criticalChance', 'criticalDamages', 'armor', 'dodge', 'health', 'hunger',
                        'lootChance', 'companies', 'production', 'management', 'energy'];
  const STEPS_PER_ROUND = 30;      // hill-climbing steps from each start
  const NEIGHBOURS_PER_STEP = 14;  // random moves tried per step
  const ELITE_AFTER = 8;           // rounds of fresh starts before restarting from the best
  const ARCHIVE_LIMIT = 2048;
  // Builds a search remembers having met, about 32 MB: past that it starts
  // remembering afresh, and counts one it meets again as another.
  const SEEN_LIMIT = 2 ** 21;

  // mulberry32: a 32-bit state, so a checkpoint can carry it.
  function rng(state) {
    const next = () => {
      state = (state + 0x6D2B79F5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    return { next, int: (n) => Math.floor(next() * n), pick: (xs) => xs[Math.floor(next() * xs.length)], state: () => state };
  }

  // Stable JSON (sorted keys) and FNV-1a, for the snapshot hash and ids.
  function stable(v) {
    if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
    if (v && typeof v === 'object') {
      return `{${Object.keys(v).sort().filter(k => v[k] !== undefined).map(k => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
    }
    return JSON.stringify(v ?? null);
  }
  // 64 bits as two 32-bit halves (cyrb53's two lanes, both kept whole), so
  // millions of builds don't collide: a collision would skip a build as seen.
  function hash2(str) {
    let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    for (let i = 0; i < str.length; i++) {
      const ch = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return [h1 >>> 0, h2 >>> 0];
  }
  const hex = (hi, lo) => hi.toString(16).padStart(8, '0') + lo.toString(16).padStart(8, '0');
  const hash = (str) => hex(...hash2(str));

  // The ids of every build met, as 64-bit pairs in insertion order (`ids`,
  // two words a build) with an open-addressed table of positions + 1 over
  // them: a fraction of a Set of strings' memory, and a checkpoint stores
  // the pairs as they are.
  function seenSet(from = new Uint32Array(0)) {
    let ids = new Uint32Array(Math.max(1024, from.length * 2)), size = 0, table, mask;
    const slot = (hi, lo) => {
      let i = (Math.imul(hi ^ lo, 0x9E3779B1) >>> 0) & mask;
      for (;;) {
        const at = table[i];
        if (!at || (ids[2 * at - 2] === hi && ids[2 * at - 1] === lo)) return i;
        i = (i + 1) & mask;
      }
    };
    const rehash = (cap) => {
      table = new Uint32Array(cap); mask = cap - 1;
      for (let n = 1; n <= size; n++) table[slot(ids[2 * n - 2], ids[2 * n - 1])] = n;
    };
    rehash(1 << Math.max(11, Math.ceil(Math.log2(from.length + 1)) + 1));
    const set = {
      get size() { return size; },
      has: (hi, lo) => table[slot(hi, lo)] !== 0,
      add(hi, lo) {
        const i = slot(hi, lo);
        if (table[i]) return;
        if (2 * size + 2 > ids.length) { const grown = new Uint32Array(ids.length * 2); grown.set(ids); ids = grown; }
        ids[2 * size] = hi; ids[2 * size + 1] = lo;
        table[i] = ++size;
        if (2 * size > table.length) rehash(table.length * 2);
      },
      // The first `count` ids, as a checkpoint stores them.
      first: (count) => ids.slice(0, 2 * count),
    };
    for (let n = 0; n < from.length; n += 2) set.add(from[n], from[n + 1]);
    return set;
  }

  const cost = Skills.costToReachLevel;
  const masteryLevels = (snapshot, k) => snapshot.profile.masteryBoosts?.[k] || 0;

  // The highest ordinary level the player can hold in each modelled skill.
  function ordinaryMaxima(snapshot) {
    const out = {};
    for (const k of MODEL_SKILLS) {
      const table = snapshot.config.skills[k];
      if (!table) continue;
      let max = 0;
      for (let l = 1; l < table.values.length; l++) if ((table.unlockAtLevel[l] ?? 1) <= snapshot.profile.level) max = l;
      out[k] = max;
    }
    return out;
  }

  // Locks fix skills at final effective levels (mastery included); a
  // companies lock so fixes the company count. Anything that can't be met is
  // explained, never relaxed.
  function resolveLocks(snapshot, maxima) {
    const fixed = {}, explanations = [];
    const locks = snapshot.settings.skillLocks;
    for (const [k, level] of Object.entries(locks)) {
      if (level == null) continue;
      if (!(k in maxima)) { explanations.push(`${k} is not a skill the optimiser models.`); continue; }
      const ordinary = level - masteryLevels(snapshot, k);
      if (!Number.isInteger(ordinary) || ordinary < 0) {
        explanations.push(`${k} can't be locked at level ${level}: your mastery already gives level ${masteryLevels(snapshot, k)}.`);
      } else if (ordinary > maxima[k]) {
        explanations.push(`${k} can't be locked at level ${level}: that needs ordinary level ${ordinary}, above the ${maxima[k]} you can reach.`);
      } else fixed[k] = ordinary;
    }
    const spent = Object.values(fixed).reduce((s, l) => s + cost(l), 0);
    if (spent > snapshot.profile.ordinarySkillBudget) {
      explanations.push(`The locks need ${spent} skill points, over your budget of ${snapshot.profile.ordinarySkillBudget}.`);
    }
    return { fixed, explanations };
  }

  // One text for a roll however its stats are ordered, kept for each roll.
  const statKeys = new WeakMap();
  const statKey = (stats) => {
    let k = statKeys.get(stats);
    if (k == null) statKeys.set(stats, k = stable(stats));
    return k;
  };

  // More defensive stats can increase ammunition and wear costs. Keep every
  // priced roll; only the evaluated figures can establish dominance.
  function slotOptions(snapshot) {
    const options = Object.fromEntries(Core.SLOTS.map(s => [s, []]));
    for (const [code, targets] of Object.entries(snapshot.equipment)) {
      const slot = snapshot.config.items[code]?.slot;
      if (!options[slot]) continue;
      for (const t of targets) if (t.price != null) options[slot].push({ code, stats: t.stats,
        price: Core.buyCost(snapshot, { ...t, value: t.price }) });
    }
    for (const slot of Core.SLOTS) options[slot].sort((a, b) => a.price - b.price || stable(a).localeCompare(stable(b)));
    return options;
  }

  function incomeTable(snapshot, sp, locks) {
    const keys = sp.skills.filter(k => Core.INCOME_SKILLS.includes(k));
    if (!keys.length) return null;
    const budget = snapshot.profile.ordinarySkillBudget;
    if (Core.incomeForSkills(snapshot, Object.fromEntries(keys.map(k => [k, locks[k] ?? 0]))) == null) return null;
    const enabled = id => snapshot.settings.incomeToggles?.[id] !== false;
    // Companies feed engines and staff, Management staff and the manager
    // job, and energy and Production self-work.
    const active = k => k === 'companies' ? enabled('production') || enabled('employees')
      : k === 'management' ? enabled('employees') || enabled('manager') : enabled('production');
    const levels = keys.map(k => locks[k] != null ? [locks[k]]
      : Array.from({ length: active(k) ? Math.min(sp.maxima[k], Math.floor((Math.sqrt(8 * budget + 1) - 1) / 2)) + 1 : 1 }, (_, i) => i));
    const energyAt = keys.indexOf('energy');
    const energyLevels = energyAt < 0 ? [0] : levels.splice(energyAt, 1)[0];
    if (energyAt >= 0) keys.splice(energyAt, 1);
    const productionLevels = levels[keys.indexOf('production')]?.length || 1;
    // Self-work depends on production and energy. First keep the best
    // company allocation at each cost and production level, then combine energy.
    const work = levels.reduce((n, l) => n * l.length, 1) + productionLevels * (budget + 1) * energyLevels.length;
    if (work > 200000 || budget > 10000) return null;
    const table = Array(budget + 1).fill(null), byProduction = new Map();
    const skills = energyAt < 0 ? {} : { energy: energyLevels[0] };
    const evaluateIncome = Core.createIncomeEvaluator(snapshot);
    function visit(i, spent) {
      if (i < keys.length) {
        for (const level of levels[i]) {
          const next = spent + cost(level);
          if (next > budget) break;
          skills[keys[i]] = level;
          visit(i + 1, next);
        }
        return;
      }
      const income = evaluateIncome(skills), production = skills.production || 0;
      if (!byProduction.has(production)) byProduction.set(production, Array(budget + 1).fill(null));
      const row = byProduction.get(production);
      if (income != null && (!row[spent] || income > row[spent].income)) row[spent] = { income, skills: { ...skills } };
    }
    visit(0, cost(energyLevels[0]));
    for (const row of byProduction.values()) for (let spent = 0; spent <= budget; spent++) {
      if (!row[spent]) continue;
      for (const energy of energyLevels) {
        const total = spent + cost(energy) - cost(energyLevels[0]);
        if (total > budget) break;
        const allocation = energyAt < 0 ? row[spent].skills : { ...row[spent].skills, energy };
        const income = evaluateIncome(allocation);
        if (!table[total] || income > table[total].income) table[total] = { income, skills: allocation };
      }
    }
    for (let points = 1; points <= budget; points++) {
      if (table[points - 1] && (!table[points] || table[points - 1].income >= table[points].income)) table[points] = table[points - 1];
    }
    return table[budget] ? table : null;
  }

  function space(snapshot) {
    const maxima = ordinaryMaxima(snapshot);
    const items = Object.values(snapshot.config.items);
    const priced = (code) => snapshot.prices[code]?.value != null;
    return {
      maxima,
      skills: Object.keys(maxima),
      slots: slotOptions(snapshot),
      foods: items.filter(i => typeof i.healthRegenPercent === 'number' && priced(i.code)).map(i => i.code).sort(),
      ammo: items.filter(i => typeof i.percentAttack === 'number' && i.buffHours == null && priced(i.code)).map(i => i.code).sort(),
      pills: items.filter(i => typeof i.buffHours === 'number' && priced(i.code)).map(i => i.code).sort(),
    };
  }

  // --- Strategies ---
  const spentOf = (skills) => Object.values(skills).reduce((s, l) => s + cost(l), 0);

  // Spend the free points one random level at a time.
  function fillSkills(skills, sp, locks, budget, r, weights) {
    let left = budget - spentOf(skills);
    for (;;) {
      const open = sp.searchSkills.filter(k => locks[k] == null && skills[k] < sp.maxima[k] && skills[k] + 1 <= left);
      if (!open.length) return skills;
      const total = open.reduce((s, k) => s + (weights[k] || 1), 0);
      let x = r.next() * total;
      const k = open.find(k => (x -= weights[k] || 1) < 0) || open[open.length - 1];
      skills[k] += 1;
      left -= skills[k];
    }
  }

  function randomLoadout(sp, r, budget) {
    const equipment = {};
    for (const slot of Core.SLOTS) {
      const opts = sp.slots[slot];
      equipment[slot] = opts.length && r.next() < 0.85 ? opts[r.int(opts.length)] : null;
    }
    // An equipment budget steers starts: trade the dearest piece down until it fits.
    if (budget != null) {
      for (let guard = 0; guard < 100; guard++) {
        const total = Core.SLOTS.reduce((s, slot) => s + (equipment[slot]?.price || 0), 0);
        if (total <= budget) break;
        const slot = Core.SLOTS.filter(s => equipment[s]).sort((a, b) => equipment[b].price - equipment[a].price)[0];
        const opts = sp.slots[slot], i = opts.indexOf(equipment[slot]);
        equipment[slot] = i > 0 ? opts[i - 1] : null;
      }
    }
    // Targets share the snapshot's frozen stats rather than copying them.
    const strip = (t) => t && { code: t.code, stats: t.stats };
    return {
      equipment: Object.fromEntries(Core.SLOTS.map(s => [s, strip(equipment[s])])),
      food: sp.foods.length ? r.pick(sp.foods) : null,
      ammo: sp.ammo.length ? r.pick(sp.ammo) : null,
    };
  }

  const priceIn = (sp, slot, t) => sp.slots[slot].find(o => o.code === t.code && statKey(o.stats) === statKey(t.stats))?.price || 0;

  function startStrategy(snapshot, sp, locks, r, round, pilled) {
    const budget = snapshot.profile.ordinarySkillBudget;
    let skills;
    if (round < 2) {
      // The first starts keep the player's current allocation where it fits.
      skills = Object.fromEntries(sp.skills.map(k => [k, locks[k] ?? Math.min(sp.maxima[k], snapshot.profile.currentSkills?.[k] || 0)]));
      while (spentOf(skills) > budget) {
        const k = sp.skills.filter(k => locks[k] == null && skills[k] > 0).sort((a, b) => skills[b] - skills[a])[0];
        if (!k) break;
        skills[k] -= 1;
      }
    } else {
      skills = Object.fromEntries(sp.skills.map(k => [k, locks[k] ?? 0]));
      const weights = Object.fromEntries(sp.skills.map(k => [k, 0.2 + r.next() * 2]));
      const available = sp.income ? spentOf(skills) + r.int(Math.max(1, budget - spentOf(skills) + 1)) : budget;
      fillSkills(skills, sp, locks, available, r, weights);
    }
    const l = randomLoadout(sp, r, snapshot.settings.equipmentBudget);
    const s = { skills, ...l };
    if (pilled) {
      s.pill = r.pick(sp.pills);
      // A separate companion set shares the budget with the buff loadout: the
      // budget is for the combined purchase.
      const budget = snapshot.settings.equipmentBudget;
      const spentOnBuff = Core.SLOTS.reduce((t, slot) => t + (l.equipment[slot] ? priceIn(sp, slot, l.equipment[slot]) : 0), 0);
      const companion = r.next() < 0.5 ? { equipment: { ...l.equipment }, food: l.food, ammo: l.ammo }
        : randomLoadout(sp, r, budget == null ? null : Math.max(0, budget - spentOnBuff));
      // Under the same-gear override the companion only brings consumables.
      if (snapshot.settings.sameGearBothPhases) delete companion.equipment;
      s.debuff = companion;
    }
    return s;
  }

  // --- Frontier ---
  // Higher damage and balance, lower price and cost. An unknown figure is
  // the worst possible, never zero.
  const MEASURES = [['dailyDamage', 1], ['equipmentPurchasePrice', -1], ['dailyFightingCost', -1], ['dailyBalance', 1]];
  const score = (f, k, sign) => f[k] == null ? -Infinity : sign * f[k];
  // Whether the scores at `i` are at least those at `j` on every measure (rows of MEASURES.length).
  const covers = (a, i, b, j) => a[i] >= b[j] && a[i + 1] >= b[j + 1] && a[i + 2] >= b[j + 2] && a[i + 3] >= b[j + 3];

  // A build the search keeps: its row of numbers, its figures and flags. The
  // id and the strategy are written out when something reads them.
  class Kept {
    #numbers; #id; #strategy;
    constructor(numbers, row, result) { this.#numbers = numbers; this.row = row; this.result = result; }
    get id() { return this.#id ??= hash(this.#numbers.textOf(this.row)); }
    get strategy() { return this.#strategy ??= this.#numbers.decode(this.row); }
    get candidate() { return { id: this.id, strategy: this.strategy, result: this.result }; }
  }
  // Its result, from FightingNumbers' value: an unknown figure is null.
  function resultOf({ scores, complete, stale }, pilled) {
    const known = (score, sign) => score === -Infinity ? null : sign > 0 ? score : 0 - score;
    const [dailyDamage, equipmentPurchasePrice, dailyFightingCost, dailyBalance] = MEASURES.map(([, sign], i) => known(scores[i], sign));
    return { figures: { dailyDamage, dailyFightingCost,
      costPer1000Damage: dailyFightingCost == null || !(dailyDamage > 0) ? null : 1000 * dailyFightingCost / dailyDamage,
      equipmentPurchasePrice, dailyBalance }, complete, stale, pilled };
  }

  // The undominated builds met so far, with their scores side by side.
  function createArchive(snapshot, kept) {
    const D = MEASURES.length;
    let builds = [], scores = new Float64Array(D * (ARCHIVE_LIMIT + 1));
    let recent = 0;   // the build that covered the last one offered: likely to cover the next
    const reset = (list) => {
      builds = list; recent = 0;
      list.forEach((c, i) => MEASURES.forEach(([k, sign], d) => { scores[i * D + d] = score(c.result.figures, k, sign); }));
    };
    reset([...kept]);
    return {
      get builds() { return builds; },
      covered(offered) {
        if (recent < builds.length && covers(scores, recent * D, offered, 0)) return true;
        for (let i = 0; i < builds.length; i++) if (covers(scores, i * D, offered, 0)) { recent = i; return true; }
        return false;
      },
      // Keeps an uncovered build and drops what it beats; says whether it is still kept.
      add(build, offered) {
        let n = 0;
        for (let i = 0; i < builds.length; i++) {
          if (covers(offered, 0, scores, i * D)) continue;
          if (n !== i) { builds[n] = builds[i]; scores.copyWithin(n * D, i * D, i * D + D); }
          n++;
        }
        builds.length = n;
        builds.push(build);
        scores.set(offered, n * D);
        if (builds.length <= ARCHIVE_LIMIT) return true;
        reset(compactArchive(snapshot, builds));
        return builds.includes(build);
      },
      // The build a goal rates highest, the first of equals.
      best(goal) {
        let best = 0, most = goal(scores, 0);
        for (let i = 1; i < builds.length; i++) { const worth = goal(scores, i * D); if (worth > most) { most = worth; best = i; } }
        return builds[best];
      },
    };
  }

  const byDamage = (a, b) => (b.result.figures.dailyDamage - a.result.figures.dailyDamage) || a.id.localeCompare(b.id);

  // The slider compares daily outcomes only. For equal damage keep the
  // best balance, then the cheaper kit. Preserve the full frontier for the chart.
  function damageFrontier(candidates, { includeStale = false } = {}) {
    let high = -Infinity;
    return candidates.filter(({ result: r }) => r.complete && r.figures.dailyBalance != null && (includeStale || !r.stale))
      .sort(({ result: { figures: a } }, { result: { figures: b } }) =>
        b.dailyDamage - a.dailyDamage || b.dailyBalance - a.dailyBalance || a.equipmentPurchasePrice - b.equipmentPurchasePrice)
      .filter(({ result: { figures } }) => {
        if (figures.dailyBalance <= high) return false;
        high = figures.dailyBalance;
        return true;
      }).reverse();
  }

  // --- Role picks ---
  const ROLES = [
    { role: 'saver',       label: 'Saver' },
    { role: 'selfFunding', label: 'Self-funding' },
    { role: 'moderate',    label: 'Moderate spender' },
    { role: 'full',        label: 'Full spender' },
  ];
  const coins = (v) => `${v < 0 ? '−' : v > 0 ? '+' : ''}${Text.num(Math.abs(v), 0, 2)}`;

  /**
   * The saver is the build with the highest daily balance, for a time of
   * earning: loot, scrap and prizes are in it, so it fights as much as
   * fighting pays. Each other role is the highest-damage build within its
   * loss. A role without one says why. Stale builds are left out unless
   * includeStale; incomplete ones always (every role rests on the balance).
   */
  function pickRoles(candidates, { lossAllowance: loss, includeStale }) {
    const known = candidates.filter(c => c.result.complete && c.result.figures.dailyBalance != null);
    const eligible = known.filter(c => includeStale || !c.result.stale);
    const left = [];
    if (candidates.length - known.length) left.push(`${candidates.length - known.length} incomplete`);
    if (known.length - eligible.length) left.push(`${known.length - eligible.length} stale-priced`);
    const among = `among ${eligible.length} eligible build${eligible.length === 1 ? '' : 's'} found${
      left.length ? ` (${left.join(' and ')} left out)` : ''}; this search not finding one doesn't prove none exists`;
    const bal = (c) => c.result.figures.dailyBalance, dmg = (c) => c.result.figures.dailyDamage;
    const compare = (a, b) => (dmg(b) - dmg(a)) || (bal(b) - bal(a))
      || (a.result.figures.equipmentPurchasePrice - b.result.figures.equipmentPurchasePrice) || a.id.localeCompare(b.id);
    const best = (pred) => eligible.reduce((winner, c) => pred(c) && (!winner || compare(c, winner) < 0) ? c : winner, null);

    // Of equal balances the most damage.
    const saver = eligible.reduce((winner, c) => !winner || (bal(c) - bal(winner) || -compare(c, winner)) > 0 ? c : winner, null);
    const self = best(c => bal(c) >= 0);
    const floor = self ? dmg(self) : -Infinity;
    const spending = (limit) => best(c => bal(c) >= -limit && dmg(c) > floor);
    const full = spending(loss);
    let moderate = spending(loss / 2);
    const out = {
      saver: saver || `No build with a known daily balance ${among}.`,
      selfFunding: self || `No build without a daily loss ${among}.`,
      full: full || (best(c => bal(c) >= -loss)
        ? `No build within a ${coins(loss).replace('+', '')} daily loss beats the self-funding damage.`
        : `No build within a ${coins(loss).replace('+', '')} daily loss ${among}.`),
    };
    if (moderate && full && moderate === full) {
      moderate = best(c => bal(c) >= -loss / 2 && dmg(c) > floor && dmg(c) < dmg(full) && bal(c) > bal(full));
      out.moderate = moderate || `The best build within half the loss allowance is the full-spender pick, and no smaller-loss build ${
        ''}beats the self-funding damage ${among}.`;
    } else {
      out.moderate = moderate || (best(c => bal(c) >= -loss / 2)
        ? `No build within a ${coins(loss / 2).replace('+', '')} daily loss beats the self-funding damage.`
        : `No build within a ${coins(loss / 2).replace('+', '')} daily loss ${among}.`);
    }
    return ROLES.map(({ role, label }) => {
      const v = out[role];
      const candidate = typeof v === 'string' ? null : v;
      return { role, label, candidate, explanation: candidate ? null : v,
               ...(role === 'selfFunding' && candidate ? { surplus: bal(candidate) } : {}) };
    });
  }

  function compactArchive(snapshot, archive, merging = false) {
    if (archive.length <= ARCHIVE_LIMIT) return archive;
    const keep = new Set();
    for (const includeStale of [false, true]) for (const pick of pickRoles(archive, { ...snapshot.settings, includeStale })) {
      if (pick.candidate) keep.add(pick.candidate);
    }
    const distance = new Float64Array(archive.length);
    for (const [key, sign] of MEASURES) {
      const sorted = archive.map((c, i) => ({ i, value: score(c.result.figures, key, sign) }))
        .filter(p => Number.isFinite(p.value)).sort((a, b) => a.value - b.value || a.i - b.i);
      if (!sorted.length) continue;
      distance[sorted[0].i] = distance[sorted.at(-1).i] = Infinity;
      const span = sorted.at(-1).value - sorted[0].value;
      if (span > 0) for (let i = 1; i < sorted.length - 1; i++) {
        distance[sorted[i].i] += (sorted[i + 1].value - sorted[i - 1].value) / span;
      }
    }
    // A wide loss range makes even large savings differences look tiny in
    // the distance ranking. Protect the slider before filling spare places
    // with alternatives that trade upfront price against running cost.
    distance.forEach((value, i) => { if (value === Infinity) keep.add(archive[i]); });
    const slider = new Set(damageFrontier(archive));
    if (archive.some(c => c.result.stale)) {
      for (const c of damageFrontier(archive, { includeStale: true })) slider.add(c);
    }

    // Leave room for new candidates between worker compactions. A final
    // merge can use the whole limit. If necessary, sample by rank within
    // each balance band so extreme losses cannot crowd out small surpluses.
    const limit = merging ? ARCHIVE_LIMIT : ARCHIVE_LIMIT * 3 / 4;
    const bands = [[], [], []];
    for (const c of slider) {
      if (keep.has(c)) continue;
      const net = c.result.figures.dailyBalance;
      bands[net >= 0 ? 0 : net >= -500 ? 1 : 2].push(c);
    }
    bands.sort((a, b) => a.length - b.length);
    bands.forEach((band, i) => {
      const count = Math.min(band.length, Math.floor((limit - keep.size) / (bands.length - i)));
      if (count < band.length) band.sort(byDamage);
      for (let j = 0; j < count; j++) {
        keep.add(band[Math.round(j * (band.length - 1) / Math.max(1, count - 1))]);
      }
    });
    const order = archive.map((_, i) => i).sort((a, b) => distance[b] - distance[a] || a - b);
    for (const i of order) {
      if (keep.size >= ARCHIVE_LIMIT / 2) break;
      keep.add(archive[i]);
    }
    return archive.filter(c => keep.has(c));
  }

  // --- Search ---
  // Each round climbs from one start towards one objective. The objectives
  // cycle through the roles' and intermediate spending and purchase bands.
  // Each reads a build's scores (MEASURES' order) from `at`.
  const balanceObjective = (t) => (scores, at) => scores[at + 3] >= t ? 1e12 + scores[at] : scores[at + 3] - t;

  // Keep the eight budget objectives together, then find both extremes
  // and explore two balances between them, favouring near break-even.
  const SWEEPS = [3, 5, 7, 9, 4, 8, 11];
  function hybridObjective(snapshot, sp, round, builds) {
    const turn = Math.floor(round / 2), slot = turn % 12, cycle = Math.floor(turn / 12);
    if (slot < 8) return objective(snapshot, sp, 2 * (cycle * 8 + slot) + round % 2);
    if (slot === 8) return (scores, at) => scores[at + 3];
    if (slot === 9) return (scores, at) => scores[at];

    let high = 0, low = 0, damage = 0;
    for (const { result: { figures: f } } of builds) {
      if (f.dailyBalance == null) continue;
      high = Math.max(high, f.dailyBalance);
      if (f.dailyDamage > damage) {
        damage = f.dailyDamage;
        low = Math.min(0, f.dailyBalance);
      }
    }
    // Rotate through the sweep with a golden-ratio step to spread targets
    // without changing the random sequence used for build mutations.
    const sweep = SWEEPS[(2 * cycle + slot - 10) % SWEEPS.length];
    const u = ((12 * cycle + sweep) * 0.61803398875) % 1;
    return balanceObjective(sweep % 3 === 0 ? high * u * u : low * u ** 3);
  }

  // The savings aimed at are as wide as the losses: builds just past breaking
  // even lead to the self-funding pick. The saver has rounds of its own.
  function objective(snapshot, sp, round) {
    const { lossAllowance: loss } = snapshot.settings;
    const thresholds = [0, loss / 2, -loss / 2, -loss];
    const kind = Math.floor(round / 2) % 8;
    if (kind < 4) return balanceObjective(thresholds[kind]);
    // Alternate the role targets with intermediate spending and purchase bands.
    // These constraints can reach trade-offs that weighted sums skip.
    const cycle = Math.floor(round / 16);
    const t = [-loss / 4, -3 * loss / 4, loss / 4, thresholds[cycle % 4]][kind - 4];
    const maxPrice = sp.dearest * (snapshot.settings.pillMode !== 'unpilled' && !snapshot.settings.sameGearBothPhases ? 2 : 1);
    const price = (snapshot.settings.equipmentBudget ?? maxPrice) * [0.1, 0.25, 0.5, 1][(cycle + kind) % 4];
    const perBalance = Math.max(1, loss), perPrice = Math.max(1, price);
    return (scores, at) => {
      const deficit = Math.max(0, t - scores[at + 3]) / perBalance + Math.max(0, -scores[at + 1] - price) / perPrice;
      return deficit > 0 ? -deficit : 1e12 + scores[at];
    };
  }

  function kindsFor(snapshot, sp) {
    const mode = snapshot.settings.pillMode;
    if (!sp.pills.length) return mode === 'pilled' ? [] : [false];
    return mode === 'unpilled' ? [false] : mode === 'pilled' ? [true] : [false, true];
  }

  // What a search covered, for the page to lay out.
  function scope(snapshot, sp, locks) {
    const mode = snapshot.settings.pillMode;
    return {
      skillPoints: snapshot.profile.ordinarySkillBudget, skills: sp.skills.length, locked: Object.keys(locks),
      gear: Core.SLOTS.reduce((s, slot) => s + sp.slots[slot].length, 0), slots: Core.SLOTS.length,
      foods: sp.foods.length, ammo: sp.ammo.length,
      pills: mode === 'unpilled' || !sp.pills.length ? 'unpilled' : mode === 'pilled' ? 'pilled' : 'both',
    };
  }

  const memos = new WeakMap();
  // A caller resuming every few rounds passes the same frozen snapshot, so
  // its hash, search space and locks are worked out once.
  function prepare(snapshot) {
    let memo = memos.get(snapshot);
    if (!memo) {
      const sp = space(snapshot);
      sp.statKey = statKey;
      sp.dearest = Core.SLOTS.reduce((sum, slot) => sum + Math.max(0, ...sp.slots[slot].map(t => t.price)), 0);
      const { fixed: locks, explanations } = resolveLocks(snapshot, sp.maxima);
      sp.income = explanations.length ? null : incomeTable(snapshot, sp, locks);
      sp.lootLevels = sp.income && Core.rules.lootOnlyEarns(snapshot) && sp.skills.includes('lootChance')
        ? locks.lootChance != null ? [locks.lootChance] : Array.from({ length: sp.maxima.lootChance + 1 }, (_, i) => i) : null;
      sp.searchSkills = sp.skills.filter(k => (!sp.income || !Core.INCOME_SKILLS.includes(k)) && !(sp.lootLevels && k === 'lootChance'));
      const phaseChoices = (sp.foods.length + 1) * Math.max(1, sp.ammo.length);
      sp.conditionalConsumables = phaseChoices ** (snapshot.settings.pillMode === 'unpilled' || !sp.pills.length ? 1 : 2) <= 256;
      const kinds = kindsFor(snapshot, sp);
      if (!kinds.length) explanations.push('Pilled strategies need a priced pill, and none is priced.');
      memos.set(snapshot, memo = { snapshotHash: hash(stable(snapshot)), sp, locks, explanations, kinds,
        numbers: explanations.length ? null : Numbers.create(snapshot, sp, locks) });
    }
    return memo;
  }

  // The frontier, role picks and metadata of an archive, for one search or several.
  function report(snapshot, archive, searched) {
    const { snapshotHash, sp, locks, explanations } = prepare(snapshot);
    const budget = snapshot.settings.equipmentBudget;
    const frontier = (explanations.length ? [] : [...archive].sort(byDamage)).map(c => ({
      ...c,
      overBudget: budget != null && c.result.figures.equipmentPurchasePrice != null && c.result.figures.equipmentPurchasePrice > budget,
    }));
    const picks = explanations.length
      ? ROLES.map(({ role, label }) => ({ role, label, candidate: null, explanation: `No build: ${explanations.join(' ')}` }))
      : pickRoles(frontier, snapshot.settings);
    const { seeds, depth, evaluated, companyCounts } = searched;
    return {
      frontier,
      picks,
      infeasible: [...explanations],
      metadata: {
        ...(seeds.length === 1 ? { seed: seeds[0] } : { seeds }), depth, evaluated, companyCounts,
        scope: explanations.length ? null : scope(snapshot, sp, locks),
        modelVersion: Core.MODEL_VERSION, searchVersion: SEARCH_VERSION, snapshotHash, archiveLimit: ARCHIVE_LIMIT,
      },
    };
  }

  // The seen set and builds behind each returned checkpoint, so the caller
  // resuming every slice doesn't rebuild them from the checkpoint. Resuming
  // takes them over; the same checkpoint resumed again rebuilds.
  const live = new WeakMap();

  // Whether a checkpoint belongs to this search, and can say what it found.
  const belongs = (checkpoint, snapshotHash) => checkpoint.snapshotHash === snapshotHash
    && [SEARCH_VERSION, ...EARLIER_VERSIONS].includes(checkpoint.searchVersion);

  /**
   * opts: { seed, depth, checkpoint? }. Runs rounds until `depth` are
   * complete (resuming from the checkpoint's) and returns the frontier,
   * role picks, search metadata and a checkpoint to continue from.
   */
  function search(snapshot, { seed = 1, depth = 1, checkpoint = null } = {}) {
    const { snapshotHash, sp, locks, explanations, kinds, numbers } = prepare(snapshot);
    if (checkpoint && (!belongs(checkpoint, snapshotHash) || checkpoint.seed !== seed)) {
      throw new Error('The checkpoint belongs to a different snapshot, seed or search version.');
    }
    if (EARLIER_VERSIONS.includes(checkpoint?.searchVersion)) checkpoint = search(snapshot, { seed, depth: checkpoint.depth }).checkpoint;

    let state, seen, builds;
    if (checkpoint) {
      const { searchVersion, depth, rng, evaluated, companyCounts } = checkpoint;
      state = { searchVersion, snapshotHash, seed, depth, rng, evaluated, companyCounts };
      ({ seen, builds } = live.get(checkpoint) || { seen: seenSet(checkpoint.seen),
        builds: checkpoint.archive.map(c => new Kept(numbers, numbers.encode(c.strategy), c.result)) });
      live.delete(checkpoint);
    } else {
      state = { searchVersion: SEARCH_VERSION, snapshotHash, seed, depth: 0, rng: (seed >>> 0) ^ 0x9E3779B9,
                evaluated: 0, companyCounts: [] };
      seen = seenSet(); builds = [];
    }

    if (!explanations.length) {
      const r = rng(state.rng);
      const archive = createArchive(snapshot, builds);
      const counts = new Set(state.companyCounts);
      let goal = null;
      // What a build's value is worth to this round's goal.
      const worth = (value) => value.sound ? goal(value.scores, 0) : -Infinity;
      // Every build is counted and offered to the archive once, the first
      // time any round meets it, so a resumed search repeats an unbroken one.
      const meet = (row, { high, low }, value, trimming) => {
        if (seen.has(high, low)) return;
        if (seen.size >= SEEN_LIMIT) seen = seenSet();
        seen.add(high, low);
        state.evaluated += 1;
        counts.add(value.companies);
        if (!value.sound || archive.covered(value.scores)) return;
        const kept = new Kept(numbers, row.slice(), resultOf(value, numbers.pillOf(row) > 0));
        if (archive.add(kept, value.scores) && trimming) trim(kept, Float64Array.from(value.scores));
      };
      // Climbing rarely tries the one cheaper roll that would show a soft-
      // capped stat's last points buy nothing, so a build entering the
      // archive tries them, slot by slot; any that beats it is offered too.
      // A target both phases wear is bought once, so it is swapped in both.
      const trial = new Int32Array(numbers.size);
      const trim = (kept, best) => {
        let row = kept.row;
        for (let slot = 0; slot < Core.SLOTS.length; slot++) for (const item of numbers.wornIn(row, slot)) {
          for (const lighter of numbers.lighter(row, slot, item, kept.row)) {
            trial.set(row);
            numbers.swap(trial, slot, item, lighter);
            numbers.settle(trial);
            const value = numbers.value(trial), { scores } = value;
            meet(trial, numbers.identify(trial), value, false);
            if (value.sound && covers(scores, 0, best, 0) && !covers(best, 0, scores, 0)) {
              row = trial.slice(); best = Float64Array.from(scores);
              break;
            }
          }
        }
      };
      // Counts and offers a settled build; what it is worth to the goal.
      const evaluate = (row, id) => {
        const value = numbers.value(row), w = worth(value);
        meet(row, id, value, true);
        return w;
      };
      // The build climbing stands on, the best move from it so far, and the one tried now.
      let current = new Int32Array(numbers.size), next = new Int32Array(numbers.size), tried = new Int32Array(numbers.size);
      // The builds this step has tried, by id.
      const high = new Uint32Array(NEIGHBOURS_PER_STEP + 1), low = new Uint32Array(NEIGHBOURS_PER_STEP + 1);
      while (state.depth < depth) {
        const round = state.depth;
        // Each objective gets a fresh and an elite round for every strategy kind.
        const pilled = kinds[Math.floor(round / 2) % kinds.length];
        const objectiveRound = Math.floor(round / (2 * kinds.length)) * 2 + round % 2;
        goal = hybridObjective(snapshot, sp, objectiveRound, archive.builds);
        // Every other round after the first few restarts from the archive's
        // best build for this objective, kicked by a few random moves
        // (iterated local search); the rest start fresh.
        // Fresh starts cover both kinds; elite rounds can refine either.
        if (round >= ELITE_AFTER && round % 2 === 1 && archive.builds.length) {
          current.set(archive.best(goal).row);
          // Seed the other pill mode from an already strong allocation rather
          // than relying on an unrelated random loadout to discover it.
          if (pilled !== numbers.pillOf(current) > 0 && Math.floor(round / 8) % 2 === 0) numbers.setPill(current, pilled ? 1 + r.int(sp.pills.length) : 0);
          for (let k = 1 + r.int(4); k > 0; k--) if (numbers.neighbour(current, tried, r)) [current, tried] = [tried, current];
        } else current.set(numbers.encode(startStrategy(snapshot, sp, locks, r, round, pilled)));
        numbers.settle(current);
        let most = evaluate(current, numbers.identify(current));
        let failed = 0;
        for (let step = 0; step < STEPS_PER_ROUND; step++) {
          let better = false;
          const offer = (id) => {
            const w = evaluate(tried, id);
            if (w > most) { most = w; better = true; [next, tried] = [tried, next]; }
          };
          let met = 0;
          // Whether this step has tried a build before; it has from now on.
          const again = (id) => {
            for (let i = 0; i < met; i++) if (high[i] === id.high && low[i] === id.low) return true;
            high[met] = id.high; low[met++] = id.low;
            return false;
          };
          again(numbers.identify(current));
          for (let attempts = 0; attempts < NEIGHBOURS_PER_STEP * 4 && met <= NEIGHBOURS_PER_STEP; attempts++) {
            if (!numbers.neighbour(current, tried, r)) continue;
            numbers.settle(tried);
            const id = numbers.identify(tried);
            if (!again(id)) offer(id);
          }
          // Check the conditional consumable space before accepting a local optimum.
          if (!better && failed === 0 && sp.conditionalConsumables) {
            const [main, debuff = [null]] = numbers.consumables(current);
            if (main.length * debuff.length <= 256) for (const m of main) for (const d of debuff) {
              tried.set(current);
              numbers.setConsumables(tried, false, m);
              if (d) numbers.setConsumables(tried, true, d);
              numbers.settle(tried);
              offer(numbers.identify(tried));
            }
          }
          if (!better) { if (++failed >= 2) break; continue; }
          failed = 0;
          [current, next] = [next, current];
        }
        state.depth += 1;
        state.rng = r.state();
      }
      state.companyCounts = [...counts].sort((a, b) => a - b);
      builds = [...archive.builds];
    }
    // Ids are only ever added to a set, so the first `count` in insertion
    // order are this checkpoint's, however far a later resume has grown it.
    const met = seen, count = seen.size;
    let archive;
    const candidates = () => archive ||= builds.map(b => b.candidate);
    const next = { ...state, get archive() { return candidates(); }, get seen() { return met.first(count); } };
    live.set(next, { seen, builds });

    let reported;
    const result = () => reported ||= report(snapshot, candidates(), { ...state, seeds: [seed] });
    return { get frontier() { return result().frontier; }, get picks() { return result().picks; },
      infeasible: [...explanations], get metadata() { return result().metadata; }, checkpoint: next };
  }

  /** What the search does with a snapshot's builds (FightingNumbers' interface); null where the locks can't be met. */
  const numbersOf = (snapshot) => prepare(snapshot).numbers;

  /**
   * What search() returns for a checkpoint without running a round: the
   * same report, and the checkpoint itself to resume from. Skips rebuilding
   * the seen set, which a long search makes slow.
   */
  function fromCheckpoint(snapshot, checkpoint) {
    const { snapshotHash } = prepare(snapshot);
    if (!Number.isSafeInteger(checkpoint?.depth) || checkpoint.depth < 0
      || !(checkpoint.seen instanceof Uint32Array) || !Array.isArray(checkpoint.archive)) throw new Error('Invalid checkpoint.');
    if (!belongs(checkpoint, snapshotHash)) {
      throw new Error('The checkpoint belongs to a different snapshot or search version.');
    }
    return { ...report(snapshot, checkpoint.archive, { ...checkpoint, seeds: [checkpoint.seed] }), checkpoint };
  }

  /**
   * Several searches of one snapshot, each from its own seed, as one: the
   * frontier of their frontiers, role picks over it and summed counts.
   * Builds two searches both found count once in the frontier but in each
   * search's count. The same results merge the same in any order.
   */
  function merge(snapshot, results) {
    const sorted = [...results].sort((a, b) => a.metadata.seed - b.metadata.seed);
    // What offering each in turn would keep, in one pass over figure vectors:
    // the undominated, and of equal figures the first.
    const all = sorted.flatMap(r => r.frontier);
    // Figure vectors in one flat array, D to a build, compared in place.
    const D = MEASURES.length, v = new Float64Array(all.length * D);
    all.forEach((c, i) => MEASURES.forEach(([k, sign], d) => { v[i * D + d] = score(c.result.figures, k, sign); }));
    const beats = (i, j) => {
      let strict = false;
      for (let d = 0, a = i * D, b = j * D; d < D; d++) {
        if (v[a + d] < v[b + d]) return false;
        if (v[a + d] > v[b + d]) strict = true;
      }
      return strict;
    };
    // Of equal figures the first, by key; then highest figures first, each
    // against only those kept: a build that beats it comes earlier, and
    // whatever dropped that one beats it too.
    const first = new Map();
    for (let i = 0; i < all.length; i++) { const key = v.subarray(i * D, i * D + D).join(); if (!first.has(key)) first.set(key, i); }
    const lex = (i, j) => { for (let d = 0; d < D; d++) if (v[i * D + d] !== v[j * D + d]) return v[j * D + d] - v[i * D + d]; return 0; };
    const kept = [];
    for (const i of [...first.values()].sort(lex)) {
      if (!kept.some(j => beats(j, i))) kept.push(i);
    }
    const archive = kept.sort((a, b) => a - b).map(i => all[i]);
    const sum = (k) => sorted.reduce((s, r) => s + r.metadata[k], 0);
    return report(snapshot, compactArchive(snapshot, archive, true), {
      seeds: sorted.map(r => r.metadata.seed), depth: sum('depth'), evaluated: sum('evaluated'),
      companyCounts: [...new Set(sorted.flatMap(r => r.metadata.companyCounts))].sort((a, b) => a - b),
    });
  }

  return { SEARCH_VERSION, MODEL_SKILLS, ordinaryMaxima, search, numbersOf, fromCheckpoint, merge, damageFrontier, pickRoles, hash, stable };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = FightingSearch;
