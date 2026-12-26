/*  GEAR SOFTCAP ADVISOR
 *
 *  Armor and Dodge are the only two skills the game puts a soft cap on.
 *  Every other skill (precision, criticalDamages, attack, ...) has
 *  softCap === null in gameConfig, so this tool deliberately covers only
 *  those two - and therefore only the chest, pants and boots slots.
 *
 *  The game turns raw points into a percentage that actually applies:
 *
 *      effective% = round(100 × total / (total + softCap))
 *
 *  where `total` is your skill contribution plus your gear contribution,
 *  and `softCap` is 40 for both stats (gameConfig.skills.armor.softCap /
 *  .dodge.softCap - read live, never hardcoded here).
 *
 *  Both inputs are integers: skill levels are integers and every piece of
 *  equipment rolls an integer inside its rarity's dynamicStats range. The
 *  result is rounded to an integer too. So effective% is a STEP function:
 *  a run of consecutive totals all collapse to the same percentage, and
 *  every point above the bottom of a run is paid for and does nothing.
 *
 *  Worked example (dodge, skill maxed at 40):
 *      boots 52 -> total  92 -> 70%
 *      boots 55 -> total  95 -> 70%   <- three stat points bought nothing
 *      boots 56 -> total  96 -> 71%
 *
 *  Verified against the live API, not assumed: user.getUserById returns a
 *  server-computed skills.<stat>.totalAfterSoftCap. The formula above was
 *  fitted against 56 distinct (total, totalAfterSoftCap) pairs from real
 *  players with zero mismatches, and floor() is ruled out (total 24 -> 38,
 *  not 37). checkAgainstApi() below re-runs that comparison on every load,
 *  so if the game ever changes the rule the tool says so instead of
 *  quietly giving bad advice.
 *
 *  Known limit, stated in the how-to: totalAfterSoftCap is the only value
 *  the API exposes and the only one the game client consumes, but combat
 *  is resolved server-side. If the server secretly rolled against an
 *  unrounded float, the bottom-of-band pick would be a hair worse than
 *  the top. Nothing observable suggests it does.
 *
 *  WHAT "CHEAPEST" MEANS
 *
 *  Priced against the real market. transaction.getPaginatedTransactions with
 *  transactionType 'itemMarket' returns, for every completed sale, both the
 *  price and the item's rolled stat. LootCore turns a page of those per item
 *  code into a price for each individual roll, by the same rules as in the
 *  tools that sell gear.
 *
 *  Caveats worth keeping in mind: these are prices people PAID in each code's
 *  last 100 sales (a few hours of trading for most gear, about a day for
 *  mythic), not prices currently listed; and a roll with too few recent sales
 *  is priced on the rolls nearest it and flagged as estimated in the UI. cheapestGear()
 *  is the fallback for when the market data doesn't load, and uses a heuristic
 *  based around the equipment rarity levels.
 *
 *  Access: citizens of The Emerald Accord's member countries (the shared checkAlliance).
 *  The bypass=1 URL param lifts the restriction.
 */
const GearSoftcapTool = (() => {
  const $out      = document.getElementById('sc-out');
  const $howto    = document.getElementById('sc-howto');
  const steps     = makeSteps(document.getElementById('sc-steps'), ['Finding user', 'Loading game config', 'Reading gear stats', 'Pricing gear']);
  const setStatus = makeStatus(document.getElementById('sc-status'));

  const sc_trpc = (endpoint, input) => trpc(endpoint, input, { retry: true });

  const PRICE_SAMPLES = 100;              // per item code; hours of sales for most tiers, about a day for mythic
  const PRICE_TTL_MS  = 10 * 60 * 1000;   // prices move; config doesn't

  // The two soft-capped stats and the equipment slots that feed each one.
  // Armor comes from two slots, so its gear requirement is a combined total
  // the player can split between chest and pants however they like.
  const STATS = {
    armor: { label: 'Armor', icon: '🛡️', slots: ['chest', 'pants'] },
    dodge: { label: 'Dodge', icon: '💨', slots: ['boots'] },
  };

  let config = null;        // parsed gameConfig, loaded once per session
  let lastResult = null;    // last successful analysis, for re-renders
  let priceCache = null;    // { at, prices } - market prices, TTL'd (see PRICE_TTL_MS)

  /** Effective percentage the game actually applies for a raw point total. */
  function effective(total, softCap) {
    if (!(total > 0)) return 0;
    return Math.round((100 * total) / (total + softCap));
  }

  /**
   * The band a total sits in: the lowest and highest raw totals that both
   * round to the same effective percentage. `floor` is what you should be
   * buying; anything above it is wasted.
   */
  function bandFor(total, softCap, maxTotal) {
    const pct = effective(total, softCap);
    let lo = total, hi = total;
    while (lo > 0 && effective(lo - 1, softCap) === pct) lo--;
    while (hi < maxTotal && effective(hi + 1, softCap) === pct) hi++;
    return { pct, lo, hi };
  }

  /** Every distinct effective percentage reachable, with its cheapest total. */
  function allBands(softCap, maxTotal) {
    const out = [];
    let seen = null;
    for (let t = 0; t <= maxTotal; t++) {
      const pct = effective(t, softCap);
      if (pct !== seen) { out.push({ pct, lo: t, hi: t }); seen = pct; }
      else out[out.length - 1].hi = t;
    }
    return out;
  }

  /**
   * Pull the soft caps, skill level tables and equipment stat ranges out of
   * gameConfig. Everything downstream reads from here, so a balance patch
   * on the game's side flows through without a code change.
   */
  function parseConfig(cfg) {
    const stats = {};
    for (const [key, meta] of Object.entries(STATS)) {
      const skill = cfg?.skills?.[key];
      const softCap = skill?.softCap;
      if (!Number.isFinite(softCap)) {
        throw new Error(`gameConfig has no soft cap for "${key}" - the game may have changed this mechanic`);
      }

      const levels = Object.entries(skill.levels || {})
        .map(([lvl, l]) => ({ level: Number(lvl), value: Number(l?.value) || 0 }))
        .sort((a, b) => a.level - b.level);

      // Equipment that feeds this stat, grouped by slot and sorted cheapest
      // rarity first, so the recommender can walk it in cost order.
      const tiersBySlot = {};
      for (const slot of meta.slots) tiersBySlot[slot] = [];
      for (const item of Object.values(cfg?.items || {})) {
        if (item?.type !== 'equipment') continue;
        if (!tiersBySlot[item.usage]) continue;
        const range = item?.dynamicStats?.[key];
        if (!Array.isArray(range) || range.length !== 2) continue;
        tiersBySlot[item.usage].push({
          code: item.code, rarity: item.rarity,
          min: Number(range[0]), max: Number(range[1]),
          rank: RARITY_TIERS.indexOf(item.rarity),
        });
      }
      for (const slot of meta.slots) {
        tiersBySlot[slot].sort((a, b) => a.rank - b.rank);
        if (!tiersBySlot[slot].length) {
          throw new Error(`gameConfig lists no ${slot} equipment carrying "${key}"`);
        }
      }

      const maxGear = meta.slots.reduce(
        (sum, slot) => sum + Math.max(...tiersBySlot[slot].map(t => t.max)), 0);

      stats[key] = { ...meta, key, softCap, levels, tiersBySlot, maxGear };
    }
    return stats;
  }

  // Market prices

  /**
   * Fetch recent market sales for every gear code the soft-capped stats can
   * use and price every roll. All 18 codes are the same procedure with
   * different inputs, so they go out as a single tRPC batch - one round trip
   * and one rate-limit hit instead of eighteen. Cached for PRICE_TTL_MS.
   *
   * Degrades rather than fails: a code that errors or has never sold is
   * simply absent, and if a whole slot ends up unpriced the recommender
   * falls back to the rarity ordering. Losing prices should cost you
   * precision, not the tool.
   */
  async function loadPrices(stats, step) {
    if (priceCache && Date.now() - priceCache.at < PRICE_TTL_MS) return priceCache.prices;

    const wanted = [];
    for (const stat of Object.values(stats)) {
      for (const slot of stat.slots) {
        for (const tier of stat.tiersBySlot[slot]) wanted.push({ tier, statKey: stat.key });
      }
    }

    const byCode = {}, now = Date.now();
    let samples = 0, to = null;
    const pages = await trpcManyValues('transaction.getPaginatedTransactions',
      wanted.map(({ tier }) => ({
        transactionType: 'itemMarket', itemCode: tier.code, limit: PRICE_SAMPLES,
      })),
      { onProgress: (done, total) => {
        step(4, 'active', { count: `${done}/${total}` });
      } });
    pages.forEach((page, index) => {
      const { tier, statKey } = wanted[index];
      const item = { stats: [{ key: statKey, lo: tier.min, hi: tier.max }] };
      const sales = LootCore.salesOf(item, page?.items), grid = LootCore.priceGrid(item, sales, { now });
      if (!grid) return;
      byCode[tier.code] = grid.cells;
      samples += grid.samples;
      for (const { at } of sales) if (at > to) to = at;
    });

    // Don't cache a total failure - that's an outage, and the next click
    // should be a real retry rather than 10 minutes of cached nothing.
    if (!Object.keys(byCode).length) return null;

    const prices = { byCode, samples, to, codes: Object.keys(byCode).length, wanted: wanted.length };
    priceCache = { at: Date.now(), prices };
    return prices;
  }

  // Recommender

  /**
   * Cheapest way to buy `need` points of a stat across a stat's slots.
   *
   * Enumerates every rarity combination (at most 6 per slot, so 36 for
   * armor) and keeps the ones that can physically reach `need`. Ranking is
   * by the HIGHEST rarity in the combination first, then by the combined
   * rarity rank, then by how close the ranges sit to `need`. Highest-first
   * matters because rarity price is nowhere near linear: needing one
   * legendary is worse news than needing two epics, so a combination that
   * avoids the expensive tier wins even if its ranks add up to more.
   *
   * Returns null when `need` is beyond even full mythic in every slot.
   */
  function cheapestGear(stat, need) {
    const slots = stat.slots;
    let best = null;

    const walk = (i, chosen) => {
      if (i === slots.length) {
        const maxSum = chosen.reduce((s, t) => s + t.max, 0);
        if (maxSum < need) return;
        const top = Math.max(...chosen.map(t => t.rank));
        const rank = chosen.reduce((s, t) => s + t.rank, 0);
        const better = !best
          || top < best.top
          || (top === best.top && rank < best.rank)
          || (top === best.top && rank === best.rank && maxSum < best.maxSum);
        if (better) best = { top, rank, maxSum, tiers: chosen.slice() };
        return;
      }
      for (const tier of stat.tiersBySlot[slots[i]]) walk(i + 1, chosen.concat(tier));
    };
    walk(0, []);
    if (!best) return null;

    // Spread `need` over the chosen tiers: each slot takes as little as it
    // can while leaving the rest reachable by the slots after it. A slot
    // can never go below its own range's minimum, so the combined spec may
    // legitimately overshoot `need` on cheap tiers.
    const combo = [];
    let remaining = need;
    best.tiers.forEach((tier, i) => {
      const laterMax = best.tiers.slice(i + 1).reduce((s, t) => s + t.max, 0);
      const spec = Math.min(tier.max, Math.max(tier.min, remaining - laterMax));
      combo.push({ slot: slots[i], ...tier, spec });
      remaining -= spec;
    });
    return { combo };
  }

  /**
   * Cheapest way to buy `need` points, priced against real market sales.
   *
   * Rolls inside a tier differ in price: an epic chest rolled at 25 sells
   * for about a third less than one rolled at 30. So it is a small knapsack
   * over slots, where each slot offers every priced (tier, roll) pair, or
   * nothing. Points are capped at `need`, because overshooting is free: the
   * extra points do nothing, so all that matters is the bill. Of two equal
   * bills the one with more points wins: rolls that share a price do so
   * because the better one sold for no more than the worse.
   *
   * Returns null if any slot has no priced tier at all, which sends the
   * caller back to the rarity ordering rather than quoting half a loadout.
   */
  function cheapestPricedGear(stat, need, prices) {
    const slots = stat.slots;
    const options = slots.map(slot => {
      const opts = [{ roll: 0, price: 0, tier: null }];
      for (const tier of stat.tiersBySlot[slot]) {
        for (const { roll: [roll], price, own } of prices.byCode[tier.code] || []) opts.push({ roll, price, tier, own });
      }
      return opts;
    });
    if (options.some(o => o.length <= 1)) return null;

    // dp[j] = cheapest bill covering j points, j clamped at `need`, and the
    // points it really buys.
    const none = { cost: Infinity, points: 0 };
    let dp = new Array(need + 1).fill(none);
    dp[0] = { cost: 0, points: 0 };
    const trail = [];
    for (const opts of options) {
      const next = new Array(need + 1).fill(none);
      const pick = new Array(need + 1).fill(null);
      for (let j = 0; j <= need; j++) {
        if (dp[j] === none) continue;
        for (const o of opts) {
          const k = Math.min(need, j + o.roll);
          const cost = dp[j].cost + o.price, points = dp[j].points + o.roll;
          if (cost < next[k].cost || (cost === next[k].cost && points > next[k].points)) {
            next[k] = { cost, points };
            pick[k] = { from: j, opt: o };
          }
        }
      }
      dp = next;
      trail.push(pick);
    }
    if (dp[need] === none) return null;

    // Overshoot has two very different causes. Either landing exactly on
    // `need` was possible and clearing it just cost no more, or the
    // tiers leave a gap over it - epic boots stop at 25 and legendary
    // start at 31, so a target of 28 cannot be hit at all. The advice
    // should say which, so walk the same options for exact reachability.
    const reach = new Array(need + 1).fill(false);
    reach[0] = true;
    for (const opts of options) {
      const next = new Array(need + 1).fill(false);
      for (let j = 0; j <= need; j++) {
        if (!reach[j]) continue;
        for (const o of opts) if (j + o.roll <= need) next[j + o.roll] = true;
      }
      for (let j = 0; j <= need; j++) reach[j] = next[j];
    }
    const exact = reach[need];

    const chosen = [];
    let j = need;
    for (let i = slots.length - 1; i >= 0; i--) {
      const step = trail[i][j];
      chosen.unshift(step.opt);
      j = step.from;
    }
    const combo = chosen.map((o, i) => o.tier
      ? { slot: slots[i], ...o.tier, spec: o.roll, price: o.price, own: o.own }
      : { slot: slots[i], empty: true, spec: 0, price: 0 });

    return { combo, exact, total: combo.reduce((sum, c) => sum + c.price, 0), priced: true };
  }

  /** Price-optimal when the market data is there, rarity ordering when it isn't. */
  function recommendGear(stat, need, prices) {
    if (prices) {
      const priced = cheapestPricedGear(stat, need, prices);
      if (priced) return priced;
    }
    const byRarity = cheapestGear(stat, need);
    return byRarity ? { ...byRarity, priced: false, total: null } : null;
  }

  // Data loading

  /**
   * Compare our local formula against the server's own totalAfterSoftCap.
   * Returns the stat keys where they disagree, which the UI surfaces as a
   * warning rather than silently trusting stale maths.
   */
  function checkAgainstApi(stats, skills) {
    const mismatches = [];
    for (const key of Object.keys(stats)) {
      const api = skills?.[key]?.totalAfterSoftCap;
      if (!Number.isFinite(api)) continue;
      const total = Number(skills[key].total) || 0;
      if (effective(total, stats[key].softCap) !== api) mismatches.push(key);
    }
    return mismatches;
  }

  // `live`: whether this is still the player asked for. An overtaken run
  // leaves the steps panel to the new one.
  async function analyse(username, live) {
    const step = steps.setStepWhile(live);
    step(1, 'active', { sub: `Searching for "${username}"` });
    const { user: player } = await findPlayer(username, { onProgress: (done, total, matches) => step(1, 'active', {
      sub: `Verifying username among ${matches} match${matches === 1 ? '' : 'es'}`, count: `${done}/${total}` }) });
    step(1, 'done', { count: `→ ${player.username}` });

    step(2, 'active', { sub: 'Reading soft caps and equipment tiers' });
    if (!config) config = parseConfig(await sc_trpc('gameConfig.getGameConfig', {}));
    step(2, 'done', {
      count: Object.values(config).map(s => `${s.label} cap ${s.softCap}`).join(' · '),
    });

    step(3, 'active', { sub: `Reading ${player.username}'s armor and dodge` });
    const user = await sc_trpc('user.getUserById', { userId: player._id });
    const skills = user?.skills;
    if (!skills) throw new Error(`Could not read skills for "${player.username}"`);

    const rows = Object.values(config).map(stat => {
      const s = skills[stat.key] || {};
      const total = Number(s.total) || 0;
      const skill = Number(s.value) || 0;              // null when no points spent
      const gear = Number(s.equipment) || 0;
      return { stat, total, skill, gear, level: Number(s.level) || 0, mastery: SkillRules.masteryOf(s) };
    });
    step(3, 'done', { count: rows.map(r => `${r.stat.label} ${effective(r.total, r.stat.softCap)}%`).join(' · ') });

    // If the market data doesn't come back, the recommender falls back to
    // rarity ordering, so a failure here must never take the whole analysis down with it.
    step(4, 'active', { sub: 'Reading recent gear sales' });
    const prices = await loadPrices(config, step).catch(() => null);
    step(4, 'done', {
      count: prices
        ? `${prices.samples} sales · ${prices.codes}/${prices.wanted} items`
        : 'unavailable — ranking by rarity',
    });

    return { username: player.username, rows, prices, mismatches: checkAgainstApi(config, skills) };
  }

  // Rendering

  const pct = n => `${Figures.num(n)}%`;
  const coins = v => Figures.num(v, v >= 100 ? 0 : 2);

  function renderCard(row, prices) {
    const { stat, gear } = row;
    // Plan-ahead: the skill level selector may differ from what's equipped.
    const levels = levelsOf(row);
    const planLevel = Number.isFinite(row.planLevel) ? row.planLevel : row.level;
    const planSkill = levels.find(l => l.level === planLevel).value;
    const planTotal = planSkill + gear;

    // The ceiling is skill max (with the player's mastery) + gear max, straight
    // from gameConfig - armor and dodge have no separate hard cap (no skillOverflow entry, unlike
    // criticalChance and precision). Take the player's own total if it ever
    // exceeds that, so a balance patch that raises the real ceiling degrades
    // into a slightly long band table rather than a table missing the band
    // the player is actually standing in.
    const ceiling = Math.max(levels[levels.length - 1].value + stat.maxGear, planTotal);
    const band = bandFor(planTotal, stat.softCap, ceiling);
    const wasted = planTotal - band.lo;
    // Assuming skill points can't be unspent, so the skill contribution is a floor:
    // bands entirely below it are unreachable and only add noise. Keep the
    // band the skill itself lands in (hi >= planSkill) - that's the "no gear
    // at all" row, which is a real option.
    const bands = allBands(stat.softCap, ceiling).filter(b => b.hi >= planSkill);
    const topPct = bands.length ? bands[bands.length - 1].pct : 0;

    const target = Number.isFinite(row.target) ? row.target : band.pct;
    const targetBand = bands.find(b => b.pct === target) || band;
    const needGear = Math.max(0, targetBand.lo - planSkill);
    const rec = recommendGear(stat, needGear, prices);

    const verdict = wasted === 0
      ? '<span class="verdict optimal">No wasted points</span>'
      : `<span class="verdict ${wasted > 2 ? 'huge' : 'move'}">${wasted} wasted point${wasted === 1 ? '' : 's'}</span>`;

    const levelOpts = levels.map(l =>
      `<option value="${l.level}"${l.level === planLevel ? ' selected' : ''}>Lv ${l.level}${row.mastery ? ` + ${row.mastery} mastery` : ''} (+${Figures.num(l.value)})</option>`
    ).join('');

    const targetOpts = bands.map(b =>
      `<option value="${b.pct}"${b.pct === target ? ' selected' : ''}>${pct(b.pct)}</option>`
    ).join('');

    const advice = renderAdvice(stat, targetBand, planSkill, needGear, rec, topPct, prices);

    const bandRows = bands.filter(b => b.pct > 0).map(b => {
      const need = Math.max(0, b.lo - planSkill);
      const reach = need <= stat.maxGear;
      return `<tr class="${b.pct === band.pct ? 'sc-here' : ''}${reach ? '' : ' sc-unreachable'}">
        <td>${pct(b.pct)}</td>
        <td>${b.lo}${b.hi > b.lo ? `<span class="sc-dead"> – ${b.hi}</span>` : ''}</td>
        <td>${reach ? need : '—'}</td>
        <td>${b.hi - b.lo}</td>
      </tr>`;
    }).join('');

    return `
    <div class="sc-card">
      <div class="sc-head">
        <span class="sc-icon">${stat.icon}</span>
        <span class="sc-name">${escapeHtml(stat.label)}</span>
        <span class="sc-pct">${pct(band.pct)}</span>
        ${verdict}
      </div>

      <div class="sc-body">
        <div class="sc-breakdown">
          <label class="sc-field">
            <span>Skill</span>
            <select class="sc-level" data-stat="${escapeHtml(stat.key)}">${levelOpts}</select>
          </label>
          <span class="sc-op">+</span>
          <div class="sc-field">
            <span>Gear (${stat.slots.join(' + ')})</span>
            <strong>${gear}</strong>
          </div>
          <span class="sc-op">=</span>
          <div class="sc-field">
            <span>Total</span>
            <strong>${planTotal}</strong>
          </div>
        </div>

        <p class="sc-note">
          ${wasted === 0
            ? `Total <strong>${planTotal}</strong> is the cheapest total that reaches ${pct(band.pct)}. Nothing to save here.`
            : `Totals <strong>${band.lo}–${band.hi}</strong> all give ${pct(band.pct)}. You could drop to <strong>${band.lo}</strong> and lose nothing — <strong>${wasted}</strong> point${wasted === 1 ? '' : 's'} of gear ${wasted === 1 ? 'is' : 'are'} being paid for and doing nothing.`}
        </p>

        <div class="sc-target">
          <label class="sc-field">
            <span>Target effective</span>
            <select class="sc-goal" data-stat="${escapeHtml(stat.key)}">${targetOpts}</select>
          </label>
          <div class="sc-advice">${advice}</div>
        </div>

        <details class="sc-bands">
          <summary>All ${stat.label.toLowerCase()} bands</summary>
          <table class="sc-table">
            <thead><tr>
              <th>Effective</th><th>Total needed</th><th>From gear</th><th>Dead points</th>
            </tr></thead>
            <tbody>${bandRows}</tbody>
          </table>
        </details>
      </div>
    </div>`;
  }

  /** Exactly what to buy for the chosen target. */
  function renderAdvice(stat, targetBand, planSkill, needGear, rec, topPct, prices) {
    if (needGear === 0) {
      return planSkill > 0
        ? `Your skill alone gives total <strong>${planSkill}</strong>, which already reaches
           <strong>${pct(targetBand.pct)}</strong>. No ${stat.slots.join('/')} needed.`
        : `With no points in the skill and no ${stat.slots.join('/')}, ${stat.label.toLowerCase()}
           does nothing. Pick a target above to see what it would take.`;
    }
    if (!rec) {
      return `<span class="sc-warn">${pct(targetBand.pct)} needs <strong>${needGear}</strong> from
              ${stat.slots.join(' + ')}, more than the best available gear can give
              (max ${stat.maxGear}). Raise the skill level instead.</span>`;
    }
    const buy = rec.combo.filter(c => !c.empty);
    const parts = buy.map(c => {
      const piece = `<strong>${escapeHtml(c.rarity)} ${escapeHtml(c.slot)}</strong> with ${escapeHtml(stat.key)} ${c.spec}`;
      // A roll without enough recent sales of its own is priced on its
      // neighbours' - say so rather than quoting it with false confidence.
      return rec.priced
        ? `${piece} <span class="sc-price">(~${coins(c.price)}${c.own ? '' : ', estimated'})</span>`
        : piece;
    }).join(' and ');
    const bare = rec.combo.filter(c => c.empty).map(c => c.slot);
    const overshoot = rec.combo.reduce((s, c) => s + c.spec, 0) - needGear;
    // The top band has nothing above it, so there is no next step to save for.
    const ceiling = targetBand.pct >= topPct
      ? `That's the cap — anything above it is wasted outright.`
      : `Anything above that is wasted until <strong>${pct(targetBand.pct + 1)}</strong>.`;
    // Overshoot means two different things depending on how we got here. On
    // prices it's a deliberate choice - clearing the bar costs no more
    // than landing on it. On rarity alone it's just the tier's floor.
    const over = overshoot > 0
      ? (rec.priced && rec.exact
        ? `<span class="sc-dead">(${overshoot} over — clearing the bar costs no more than landing on it.)</span>`
        : `<span class="sc-dead">(${overshoot} over — nothing rolls exactly there, so it can't be avoided.)</span>`)
      : '';
    return `For <strong>${pct(targetBand.pct)}</strong> you need total <strong>${targetBand.lo}</strong>,
            so <strong>${needGear}</strong> from ${stat.slots.join(' + ')}.
            Cheapest that gets there: ${parts}${bare.length ? `, and nothing in the ${bare.join(' or ')} slot` : ''}.
            ${rec.priced && buy.length > 1 ? `That's about <strong>${coins(rec.total)}</strong> all in.` : ''}
            ${over}
            ${ceiling}
            ${priceNote(rec, prices)}`;
  }

  /** Where the money numbers came from - or why there aren't any. */
  function priceNote(rec, prices) {
    if (!rec.priced) {
      return `<div class="sc-src">No market data right now, so this is ranked by rarity alone -
              it may not be the cheapest thing to actually buy. Check the market before you commit.</div>`;
    }
    const when = prices?.to ? formatDate(prices.to) : null;
    return `<div class="sc-src">Median sale prices from ${prices.samples} recent market sales${when ? `, latest ${when}` : ''}.
            Those are what people paid, not what's listed right now.</div>`;
  }

  /**
   * What the skill gives at each ordinary level, with the player's mastery
   * points on top (a level each). At the player's own level it is the value
   * the game reports, in or out of the config's table.
   */
  function levelsOf({ stat, skill, level, mastery }) {
    const values = [];
    for (const l of stat.levels) values[l.level] = l.value;
    const levels = stat.levels.some(l => l.level === level) ? stat.levels
      : [...stat.levels, { level }].sort((a, b) => a.level - b.level);
    return levels.map(l => ({ level: l.level, value: l.level === level ? skill
      : SkillRules.skillValueAtLevel(values, SkillRules.effectiveLevel(l.level, mastery)) }));
  }

  function render() {
    const warn = lastResult.mismatches.length
      ? `<div class="sc-mismatch">The game's own numbers no longer match this tool's formula for
         <strong>${lastResult.mismatches.map(escapeHtml).join(', ')}</strong>. The soft cap rule has
         probably changed — treat the advice below as out of date.</div>`
      : '';
    $out.innerHTML = warn + lastResult.rows.map(row => renderCard(row, lastResult.prices)).join('');
    $howto.classList.remove('hidden');
  }

  // Wiring

  let runId = 0, asked = '';
  async function run(username) {
    asked = username;
    // Make the view shareable as a URL (writeHash keeps bypass=1).
    // replaceState doesn't fire hashchange, so this can't loop back into
    // activate().
    writeHash('softcap', new URLSearchParams({ u: username }));

    // A run still going for another player is overtaken: its result is dropped.
    const id = ++runId;
    setStatus('');
    $out.innerHTML = '';
    $howto.classList.add('hidden');
    steps.reset();
    try {
      const result = await analyse(username, () => id === runId);
      if (id !== runId) return;
      lastResult = result;
      RecentPlayers.remember(lastResult.username);
      steps.fadeOut(400);
      render();
    } catch (e) {
      if (id !== runId) return;
      steps.hide();
      setStatus(e.message, true);
    }
  }

  // Both selects re-render in place. They only change the plan, never the
  // loaded data, so there's no refetch.
  $out.addEventListener('change', e => {
    const sel = e.target.closest('.sc-level, .sc-goal');
    if (!sel || !lastResult) return;
    const row = lastResult.rows.find(r => r.stat.key === sel.dataset.stat);
    if (!row) return;
    if (sel.classList.contains('sc-level')) {
      row.planLevel = Number(sel.value);
      delete row.target; // bands shift with the skill; reset the goal
    } else {
      row.target = Number(sel.value);
    }
    render();
  });

  return {
    /**
     * Called by the router every time this view becomes active. Runs again
     * only for another name, or with `refresh`.
     * @param {URLSearchParams} params
     */
    activate(params, { refresh = false } = {}) {
      const u = params.get('u');
      if (refresh || asked !== u) run(u);
    }
  };
})();
