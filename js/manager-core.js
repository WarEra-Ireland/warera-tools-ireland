/* Management points and manager pricing. */
const ManagerCore = (() => {
  /*
   *  Management points are the skill's value at a level: gameConfig
   *  skills.management.levels[n].value, 1-11 for levels 0-10. Mastery
   *  and strategic-resource bonuses add levels on top, and past the table
   *  the game carries on by its last step (its skill value lookup), so a
   *  manager contract's `managementLevel` of 11 is 12 points and nothing
   *  `levels` is that config object; without it, the game's own table.
   */
  const GAME_LEVELS = Object.fromEntries(Array.from({ length: 11 }, (_, n) => [n, { value: n + 1 }]));
  const topLevel = levels => Math.max(...Object.keys(levels).map(Number));
  function levelPoints(level, levels) {
    if (levels[level] !== undefined) return levels[level].value;
    const top = topLevel(levels);
    if (level <= 0 || top < 1) return levels[0]?.value ?? 0;
    return levels[top].value + (level - top) * (levels[top].value - levels[top - 1].value);
  }
  function pointsFromLevel(level, levels) {
    return levelPoints(Number.isFinite(level) ? Math.max(0, Math.round(level)) : 0, levels || GAME_LEVELS);
  }
  // The game's inverse (module 86436 fw): nearest level, from 0 up to the
  // table's top level, the range an offer's minimum can take.
  function levelFromPoints(pts, levels) {
    const table = levels || GAME_LEVELS;
    const zero = levelPoints(0, table), step = levelPoints(1, table) - zero;
    const n = Math.round((pts - zero) / step);
    return Number.isFinite(n) ? Math.min(topLevel(table), Math.max(0, n)) : 0;
  }
  // The points of the top ordinary level (11): the market quotes manager
  // pay for a manager with this many (the client divides by it).
  const ordinaryMaxPoints = levels => levelPoints(topLevel(levels || GAME_LEVELS), levels || GAME_LEVELS);

  // Money in the game has 6 decimals (module 88445 yL).
  const round6 = x => Number.isFinite(x) ? Math.round(x * 1e6) / 1e6 : 0;
  const HOURS = 24;

  /*
   *  What a manager adds and costs in one company, per day.
   *
   *  productionPerPoint (employee.getManagerPointValue) is the PP per hour
   *  one Management point adds there: 2 % of the employees' unboosted
   *  output. marginPerPP is money per PP of the company's product. The
   *  owner pays hourlyWage = rate × points every hour the company is
   *  enabled. An inactive manager (isInactive, 3 days offline) gives no
   *  bonus and accrues no pay, so both sides are zero.
   *
   *  Points cancel out of the verdict: profit = 24 × points ×
   *  (productionPerPoint × marginPerPP − rate), so breakEvenRate, the rate
   *  per point at which a manager of any level makes nothing, is
   *  productionPerPoint × marginPerPP. A vacant company has points 0 and
   *  still a breakEvenRate.
   */
  function companyValue({ productionPerPoint, marginPerPP, contract = null, enabled = true, levels }) {
    const breakEvenRate = productionPerPoint * marginPerPP;
    const pts = contract ? pointsFromLevel(contract.managementLevel, levels) : 0;
    const rate = contract ? contract.rateManagement : null;
    const hourlyWage = contract ? contract.hourlyWage ?? round6(rate * pts) : 0;
    const working = !!contract && enabled && !contract.isInactive;
    const valueDay = working ? HOURS * productionPerPoint * pts * marginPerPP : 0;
    const costDay = working ? HOURS * hourlyWage : 0;
    return { points: pts, rate, hourlyWage, inactive: !!contract?.isInactive, enabled,
      valueDay, costDay, profitDay: valueDay - costDay, breakEvenRate };
  }

  /*
   *  managerOffer.getWageStats quotes hourly wages for a manager at the top
   *  ordinary level (ordinaryMaxPoints, 11). Per point, rounded as the
   *  game's offer form does (module 93053 qr): min up and max down to 4
   *  decimals, so a rate inside stays allowed. `points` is that divisor.
   */
  function rateBand(stats, levels) {
    const range = stats?.allowedRange;
    if (!range) return null;
    const per = ordinaryMaxPoints(levels);
    return {
      min: Math.ceil(range.min / per * 1e4) / 1e4,
      max: Math.floor(range.max / per * 1e4) / 1e4,
      average: range.average / per,
      top: stats.topOffer != null ? stats.topOffer / per : null,
      // The real ceiling: an offer's rate × those points can't pass allowedRange.max.
      cap: Math.floor(range.max / per * 1e6) / 1e6,
      points: per,
    };
  }

  /*
   *  Hiring. Whoever applies first and meets the offer's minManagement
   *  and citizenship gets the job. Job seekers see offers by rate, highest
   *  first. So the rate to post is the top offer's (within the band) when
   *  that is under break-even. Otherwise it is the highest 4-decimal rate
   *  under break-even, which ranks lower and fills slower. Below the band
   *  no rate pays.
   *
   *  The minimum: about a third of recent hires had 1 point and a quarter
   *  had 8 or more (Irish companies, 2026-11-04). Profit scales with
   *  points, so 8 keeps the 1-point managers out and still fills.
   */
  const SUGGESTED_MIN_POINTS = 8;
  const topRate = band => Math.max(band.max, Math.min(band.top ?? band.max, band.cap ?? band.max));
  const profitAt = (breakEvenRate, rate, pts) => rate == null ? null : HOURS * pts * (breakEvenRate - rate);

  // The highest 4-decimal rate strictly under break-even.
  const stepUnder = breakEvenRate => round6(Math.ceil(round6(breakEvenRate * 1e4)) / 1e4 - 1e-4);

  /*
   *  The churn floor (in the spirit of planner-churn ticket 02). A change
   *  must gain at least MIN_GAIN a day after a price allowance: margins
   *  move, so PRICE_U of the change in value a manager adds doesn't count.
   *  A pay cut changes no value, so only the floor applies to it.
   */
  const CHURN = { minGain: 0.05, priceU: 0.05 };
  const robustGain = (gain, valueChange) => gain - CHURN.priceU * Math.abs(valueChange);
  const clears = (gain, valueChange) => robustGain(gain, valueChange) >= CHURN.minGain;

  function hireAdvice({ breakEvenRate, band, minPoints = SUGGESTED_MIN_POINTS }) {
    if (!band) return null;
    const top = topRate(band);
    let verdict, rate = null;
    if (!(breakEvenRate > 0)) verdict = 'idle';
    else if (breakEvenRate > top) { verdict = 'hire'; rate = top; }
    else {
      const under = stepUnder(breakEvenRate);
      if (under >= band.min) { verdict = 'slow'; rate = under; } else verdict = 'lose';
    }
    const profitMin = profitAt(breakEvenRate, rate, minPoints);
    // Posting undoes nothing, so a vacancy needs less than a change: the
    // floor, and still a profit after the price allowance.
    const worth = profitMin != null && profitMin >= CHURN.minGain && robustGain(profitMin, HOURS * minPoints * breakEvenRate) >= 0;
    return { verdict, rate, top, minPoints, minLevel: levelFromPoints(minPoints), worth,
      profitMin, profitMax: profitAt(breakEvenRate, rate, band.points ?? ordinaryMaxPoints()) };
  }

  /*
   *  What to do with a hired manager: 'keep', 'cut' (ask for a lower
   *  rate), 'replace' (end the contract and post an offer), or 'fire'.
   *
   *  Pay cut: to min(the highest rate under break-even, the top offer).
   *  Above the top the market pays less now; above break-even each point
   *  loses. The game's changeRate needs the manager to accept, and they
   *  may quit instead. A cut can't go under the band.
   *
   *  Replace: a market hire priced by hireAdvice (its rate, at its
   *  minimum points, which is what fills) against today's profit. It can
   *  only start once the contract's 24 h lock ends (canEndAt). The slot
   *  then sits empty while the offer fills. Assumption from the open
   *  offers on 2026-11-04: an offer at the top fills in about 16 h (median
   *  age of the top offers), one under it in about 45 h (median age of the
   *  rest). That gap costs today's profit for its length, so the gain must
   *  also pay the gap back within PAYBACK_DAYS.
   *
   *  Fire only when no allowed rate would make the manager profitable.
   *
   *  `row` is companyValue for the contract. Every change must clear the
   *  churn floor, else 'keep'.
   */
  const GAP_HOURS = { hire: 16, slow: 45 };
  const PAYBACK_DAYS = 7;

  function managerAdvice({ row, contract, band, now = Date.now() }) {
    if (!row || !contract || !band || !row.enabled) return null;
    const pts = row.points, be = row.breakEvenRate;
    const lockEnds = Date.parse(contract.canEndAt ?? contract.lockedUntil);
    const availableAt = Number.isFinite(lockEnds) && lockEnds > now ? new Date(lockEnds).toISOString() : null;

    let cut = null;
    if (!row.inactive && !contract.hasPendingRateReduction) {
      const target = round6(Math.min(stepUnder(be), topRate(band)));
      if (target >= band.min && target < contract.rateManagement) {
        const gain = HOURS * pts * (contract.rateManagement - target);
        cut = { rate: target, gain, profit: row.profitDay + gain, worth: clears(gain, 0) };
      }
    }

    let replace = null;
    const hire = hireAdvice({ breakEvenRate: be, band });
    if (hire.verdict === 'hire' || hire.verdict === 'slow') {
      const gain = hire.profitMin - row.profitDay;
      const gapHours = GAP_HOURS[hire.verdict];
      const gapCost = Math.max(0, row.profitDay) * gapHours / HOURS;
      const valueChange = HOURS * hire.minPoints * be - row.valueDay;
      replace = { rate: hire.rate, minPoints: hire.minPoints, verdict: hire.verdict, profit: hire.profitMin, gain,
        gapHours, gapCost, availableAt, worth: clears(gain, valueChange) && gapCost <= PAYBACK_DAYS * gain };
    }

    const fire = row.profitDay < 0 && !cut && !replace
      ? { gain: -row.profitDay, availableAt, worth: clears(-row.profitDay, row.valueDay) } : null;

    const options = [cut, replace].filter(o => o?.worth);
    const best = options.sort((a, b) => b.gain - a.gain)[0];
    const verdict = best === cut && cut ? 'cut' : best ? 'replace'
      : fire?.worth ? 'fire' : 'keep';
    return { verdict, cut, replace, fire, availableAt };
  }

  /*
   *  The assignment problem, solved exactly (Hungarian algorithm, O(n²m)).
   *  `value[i][j]` is what row i earns in column j, with no more rows than
   *  columns. Returns the column of each row, maximising the total.
   */
  function bestAssignment(value) {
    const n = value.length, m = n ? value[0].length : 0;
    if (!n) return [];
    const u = new Array(n + 1).fill(0), v = new Array(m + 1).fill(0);
    const p = new Array(m + 1).fill(0), way = new Array(m + 1).fill(0);
    for (let i = 1; i <= n; i++) {
      p[0] = i;
      let j0 = 0;
      const minv = new Array(m + 1).fill(Infinity), used = new Array(m + 1).fill(false);
      do {
        used[j0] = true;
        const i0 = p[j0];
        let delta = Infinity, j1 = 0;
        for (let j = 1; j <= m; j++) {
          if (used[j]) continue;
          const cur = -value[i0 - 1][j - 1] - u[i0] - v[j];
          if (cur < minv[j]) { minv[j] = cur; way[j] = j0; }
          if (minv[j] < delta) { delta = minv[j]; j1 = j; }
        }
        for (let j = 0; j <= m; j++) {
          if (used[j]) { u[p[j]] += delta; v[j] -= delta; } else minv[j] -= delta;
        }
        j0 = j1;
      } while (p[j0] !== 0);
      do { const j1 = way[j0]; p[j0] = p[j1]; j0 = j1; } while (j0);
    }
    const at = new Array(n);
    for (let j = 1; j <= m; j++) if (p[j]) at[p[j] - 1] = j - 1;
    return at;
  }

  /*
   *  Moves between your own companies (manager.transfer). A manager keeps
   *  their rate and points wherever they go ("Each keeps their own pay"),
   *  so their profit in company c is 24 × points × (breakEvenRate(c) −
   *  rate), and the pay part doesn't depend on the company: the best
   *  placement puts the most points on the highest break-even.
   *
   *  The game's move dialog doesn't check the 24 h lock, and warns that
   *  "everyone who changes company can resign straight afterwards": a
   *  move ignores the lock and lifts it. A taken company can only be
   *  entered by a swap; a disabled one not at all.
   *
   *  `managers`: [{id, points, rate, company}] (active managers only);
   *  `companies`: [{id, breakEvenRate}], every company a manager could sit
   *  in, their own included. Each group of companies the best placement
   *  changes is one suggestion, as the game's actions: a chain into a
   *  vacancy is moves (the last first), a cycle is swaps. Each manager
   *  moved must earn the churn floor, and a suggestion must clear it after
   *  the price allowance; its value change is its gain, since pay doesn't
   *  change.
   */
  function placementAdvice({ managers, companies }) {
    const ms = managers.filter(m => companies.some(c => c.id === m.company));
    if (!ms.length) return [];
    const be = companies.map(c => c.breakEvenRate);
    const profit = (m, j) => HOURS * m.points * (be[j] - m.rate);
    const index = new Map(companies.map((c, j) => [c.id, j]));
    // Each manager moved is a change: it pays the floor inside the solve, so
    // a small move doesn't ride along with a big one.
    const to = bestAssignment(ms.map(m => be.map((_, j) => profit(m, j) - (j === index.get(m.company) ? 0 : CHURN.minGain))));
    const holder = new Map(ms.map((m, i) => [index.get(m.company), i])); // company → manager index
    const target = new Map(ms.map((m, i) => [i, to[i]]));
    const seen = new Set(), out = [];
    for (let i = 0; i < ms.length; i++) {
      if (seen.has(i) || to[i] === index.get(ms[i].company)) continue;
      // Walk back to the head of a chain (a company nobody moves into), or around a cycle.
      let head = i;
      for (let k = 0; k < ms.length; k++) {
        const from = [...target].find(([, j]) => j === index.get(ms[head].company))?.[0];
        if (from == null || from === i) break;
        head = from;
      }
      const group = [];
      for (let k = head; k != null && !seen.has(k); k = holder.get(to[k])) { seen.add(k); group.push(k); }
      const cycle = holder.get(to[group.at(-1)]) === group[0];
      const steps = [];
      if (cycle) {
        // Swap whoever sits at the first company into their place until it holds the right one.
        const pos = new Map(group.map(k => [k, index.get(ms[k].company)]));
        const at = j => group.find(k => pos.get(k) === j);
        const first = pos.get(group[0]);
        for (let x = at(first); to[x] !== first; x = at(first)) {
          const y = at(to[x]);
          steps.push({ action: 'swap', a: ms[x].id, b: ms[y].id });
          pos.set(y, first); pos.set(x, to[x]);
        }
      } else for (const k of [...group].reverse()) steps.push({ action: 'move', manager: ms[k].id, to: companies[to[k]].id });
      const gain = group.reduce((a, k) => a + profit(ms[k], to[k]) - profit(ms[k], index.get(ms[k].company)), 0);
      out.push({ managers: group.map(k => ms[k].id), steps, gain, worth: clears(gain, gain),
        to: Object.fromEntries(group.map(k => [ms[k].id, companies[to[k]].id])) });
    }
    return out.sort((a, b) => b.gain - a.gain);
  }

  /*
   *  An open offer (managerOffer.getByCompanyId). `minManagement` is a
   *  level; none means any manager, down to 1 point. Status: 'loses' at
   *  or above break-even, 'unfillable' under the band, 'slow' under the
   *  top offer, else 'ok'. `lowMin` flags a minimum under the suggested
   *  one.
   */
  function offerCheck({ offer, breakEvenRate, band, levels }) {
    const rate = offer.rateManagement;
    const minPoints = offer.minManagement != null ? pointsFromLevel(offer.minManagement, levels) : 1;
    const status = rate >= breakEvenRate ? 'loses'
      : band && rate < band.min ? 'unfillable'
        : band && rate < round6(topRate(band)) ? 'slow' : 'ok';
    return { status, rate, minPoints, lowMin: minPoints < SUGGESTED_MIN_POINTS, citizenship: offer.citizenship || null,
      profitMin: profitAt(breakEvenRate, rate, minPoints), profitMax: profitAt(breakEvenRate, rate, band?.points ?? ordinaryMaxPoints(levels)) };
  }

  // Never present a partially priced payroll as the total for all managers.
  function payrollTotals(rows) {
    const contracts = rows.filter(r => r.manager);
    const total = key => contracts.every(r => Number.isFinite(r.value?.[key]))
      ? contracts.reduce((sum, r) => sum + r.value[key], 0) : null;
    return { value: total('valueDay'), pay: total('costDay'), profit: total('profitDay') };
  }

  // A move can involve several managers, and a manager can have alternatives.
  function changesByManager(rows, options) {
    const byCompany = new Map(rows.filter(r => r.manager).map(r => [r.company._id, r.manager.user]));
    const changes = new Map();
    for (const option of options) {
      if (option.kind === 'hire') continue;
      const ids = option.kind === 'move' ? option.managers : [byCompany.get(option.company._id)];
      for (const id of ids) {
        if (!changes.has(id)) changes.set(id, []);
        changes.get(id).push(option);
      }
    }
    return changes;
  }

  // Each option is measured against today's contracts. Show alternatives
  // separately when a vacancy could be filled by either a hire or a move.
  function payrollOptions(rows, band) {
    const options = [];
    const priced = rows.filter(r => r.value);
    for (const { company, manager, value } of priced) {
      if (!manager) {
        const hire = hireAdvice({ breakEvenRate: value.breakEvenRate, band });
        if (hire?.worth) options.push({ kind: 'hire', company, ...hire, gain: hire.profitMin });
        continue;
      }
      const advice = managerAdvice({ row: value, contract: manager, band });
      if (!advice || advice.verdict === 'keep') continue;
      const kind = advice.verdict;
      options.push({ kind, company, ...advice[kind] });
    }
    const active = priced.filter(r => !r.value.inactive);
    const companies = active.map(r => ({ id: r.company._id, breakEvenRate: r.value.breakEvenRate }));
    const managers = active.filter(r => r.manager).map(r => ({
      id: r.manager.user, company: r.company._id, points: r.value.points, rate: r.value.rate,
    }));
    for (const group of placementAdvice({ managers, companies })) {
      if (group.worth) options.push({ kind: 'move', ...group });
    }
    return options.sort((a, b) => b.gain - a.gain);
  }

  // payrollOptions gives one standalone action per company. Move chains
  // and swaps are disjoint, so each competes only with standalone actions
  // at its origins and destinations (including a hire at the last vacancy).
  function payrollGain(rows, options) {
    const origin = new Map(rows.filter(r => r.manager).map(r => [r.manager.user, r.company._id]));
    const single = new Map(options.filter(o => o.kind !== 'move').map(o => [o.company._id, o.gain]));
    let total = 0;
    for (const move of options.filter(o => o.kind === 'move')) {
      const companies = new Set([...move.managers.map(id => origin.get(id)), ...Object.values(move.to)]);
      let alternative = 0;
      for (const id of companies) {
        alternative += single.get(id) ?? 0;
        single.delete(id);
      }
      total += Math.max(move.gain, alternative);
    }
    for (const gain of single.values()) total += gain;
    return total;
  }

  return { payrollTotals, payrollOptions, payrollGain, changesByManager, pointsFromLevel, levelFromPoints, companyValue, rateBand,
    hireAdvice, offerCheck, managerAdvice, bestAssignment, placementAdvice, clears, robustGain, SUGGESTED_MIN_POINTS, CHURN, GAP_HOURS, PAYBACK_DAYS };
})();
if (typeof module !== 'undefined') module.exports = ManagerCore;
