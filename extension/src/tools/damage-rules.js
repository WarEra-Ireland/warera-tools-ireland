/*
 *  DAMAGE RULES
 *  How much damage another player can do right now: what they have left to
 *  spend (health, and food to win more back), hit by hit, in the gear they
 *  wear, in the best they own, and in gear they could buy, with what that
 *  gear would cost them.
 *
 *  A hit is valued as the Fighting Build Optimiser values one. Every hit
 *  takes one of a weapon's uses, and one of each armour piece's unless it
 *  is dodged, so a long fight goes through several items: the next one
 *  owned is put on when one breaks, and a build that is bought pays for
 *  each replacement.
 *
 *  Not known: the food, ammunition and pills a player holds. Food is taken
 *  to be cooked fish, and all of it eaten. Whoever fights takes a pill when
 *  they can, so one is counted for a player with neither its buff nor its
 *  debuff. A player in the debuff has two figures: what they can do now,
 *  weakened, and what they could once it ends, with a new pill and what
 *  their health and food have won back by then.
 *
 *  Pure: no page and no requests. Runs in the extension and in Node
 *  (module.exports).
 */
const DamageRules = (() => {
  const SLOTS = ['weapon', 'helmet', 'chest', 'gloves', 'pants', 'boots'];
  const RARITIES = ['common', 'uncommon', 'rare', 'epic', 'legendary', 'mythic'];
  const STATS = ['attack', 'precision', 'criticalChance', 'criticalDamages', 'armor', 'dodge'];
  const FOOD = 'cookedFish', BEST_AMMO = 'heavyAmmo';
  // Points over 100% precision go to attack, and over 100% critical chance
  // to critical damage, four for one.
  const OVERFLOW = 4, MISS = 0.5;
  // The transactions that bring gear in or take it away.
  const GEAR_MOVES = ['itemMarket', 'craftItem', 'openCase', 'battleLoot', 'dismantleItem'];
  // A build to buy that does nearly as much for less is the one shown, and
  // one that hardly adds to the build before it is left out.
  const NEARLY = 0.97, WORTH_SHOWING = 1.05;

  const HOUR = 3_600_000;
  // Whole points of a bar, which the game can give as 1.9999999999999996.
  const whole = (x) => Math.max(0, Math.floor(x + 1e-9));
  const time = (v) => typeof v === 'number' ? v : Date.parse(v);
  // The hours on the clock, when the bars refill, after `from` and up to `to`.
  const refills = (from, to) => Math.max(0, Math.floor(to / HOUR) - Math.floor(from / HOUR));
  // What the game's pill does, as its item gives it, or null without one.
  const pillOf = (config) => Object.values(config.items).find(item => item?.flatStats?.buffDurationHours)?.flatStats || null;
  const median = (xs) => {
    const s = [...xs].sort((a, b) => a - b), mid = s.length >> 1;
    return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  };
  const slotOf = (config, code) => SLOTS.includes(config.items?.[code]?.usage) ? config.items[code].usage : null;
  const tierOf = (config, code) => RARITIES.indexOf(config.items[code].rarity);
  // Whether a weapon, or bare hands, uses ammunition: a knife doesn't.
  const shoots = (weapon) => !!weapon?.code && weapon.code !== 'knife';
  const percentOf = (config, code) => config.items?.[code]?.flatStats?.percentAttack || 0;

  /**
   * What a fight starts from, out of a player's record: { hp, maxHp, food,
   * rank (its damage %), pill (its attack % now, under 0 in the debuff),
   * phase ('buff', 'debuff' or null), own (each stat from skills), buffs,
   * rested (in the debuff, { hp, food } at its end when nothing is spent
   * before, else null) }. Null when the record doesn't carry the skills. `at` is when the
   * record was read.
   */
  function fighter(user, at = Date.now()) {
    const skills = user?.skills, health = skills?.health, hunger = skills?.hunger;
    if (!(health?.total > 0) || !Number.isFinite(health.currentBarValue) || !Number.isFinite(hunger?.currentBarValue)) return null;
    if (!Number.isFinite(skills.attack?.value)) return null;
    const { attack } = skills;
    const each = (fn) => Object.fromEntries(STATS.map(k => [k, fn(skills[k] || {})]));
    const buff = attack.buffsPercent || 0, debuff = attack.debuffsPercent || 0;
    return standing({
      maxHp: health.total,
      rank: attack.militaryRankPercent || 0, pill: buff - debuff, phase: buff ? 'buff' : debuff ? 'debuff' : null,
      own: each(s => (s.value || 0) + (s.strategic || 0)),
      buffs: { buffEndAt: user.buffs?.buffEndAt, debuffEndAt: user.buffs?.debuffEndAt },
      // The bars as they are and as they fill, for a fight that goes on.
      bars: Object.fromEntries([['hp', health], ['food', hunger]].map(([k, bar]) =>
        [k, { most: bar.total || 0, hourly: bar.hourlyBarRegen || 0 }])),
    }, { hp: health.currentBarValue, food: hunger.currentBarValue }, at);
  }

  /** The same fighter with their health and food at `left` ({ hp, food }), as read at `at`. */
  function standing(f, left, at) {
    const bars = Object.fromEntries(Object.entries(f.bars).map(([k, bar]) => {
      const now = Math.max(0, left[k]);
      return [k, { ...bar, now, most: Math.max(now, bar.most) }];
    }));
    const end = time(f.buffs.debuffEndAt);
    const refilled = (bar) => Math.min(bar.most, bar.now + refills(at, end) * bar.hourly);
    return { ...f, at, bars, hp: bars.hp.now,
      // Food is eaten a whole point at a time.
      food: whole(bars.food.now),
      rested: f.phase === 'debuff' && Number.isFinite(end) ? { hp: refilled(bars.hp), food: whole(refilled(bars.food)) } : null };
  }

  // One hit with these stats: { attack, crit (what a critical multiplies it
  // by), average, cost (the health it takes on average), full (the health
  // it takes when it isn't dodged), dodge }.
  function hit(config, stats, { ammo, pill, rank }) {
    const attack = (stats.attack + Math.max(0, stats.precision - 100) * OVERFLOW) * (1 + ammo / 100) * (1 + pill / 100) * (1 + rank / 100);
    const lands = Math.min(1, stats.precision / 100), chance = Math.min(1, stats.criticalChance / 100);
    const crit = 1 + (stats.criticalDamages + Math.max(0, stats.criticalChance - 100) * OVERFLOW) / 100;
    const cut = (k) => Math.round(100 * stats[k] / (stats[k] + config.skills[k].softCap)) / 100;
    const dodge = cut('dodge'), full = config.battle.healthCost * (1 - cut('armor'));
    return { attack, crit, average: attack * ((1 - lands) * MISS + lands * (1 + chance * (crit - 1))), cost: full * (1 - dodge), full, dodge };
  }

  const plus = (own, pieces) => {
    const stats = { ...own };
    for (const piece of pieces) if (piece) for (const k of STATS) stats[k] += piece.stats[k] || 0;
    return stats;
  };
  const poolOf = (f, config) => f.hp + f.food * (config.items[FOOD]?.flatStats?.healthRegenPercent || 0) / 100 * f.maxHp;

  // The pill a player can take now, by its code; null in its buff or its debuff.
  const pillFor = (f, config) => f.phase ? null : Object.keys(config.items).find(c => config.items[c].flatStats?.buffDurationHours) ?? null;
  // Their attack % in a fight from now on, that pill taken.
  const pilled = (f, config) => f.phase ? f.pill : percentOf(config, pillFor(f, config));
  // The same player rested: at the end of the debuff they are in, or as refilled() gives it. Null for one with no later time to look at.
  const after = (f) => f.rested && { ...f, pill: 0, phase: null, ...f.rested, rested: null };

  /**
   * A fighter with both bars full again, resting until then, as builds()
   * takes it for `rested`: { at (when that is), hp, food, phase, pill (what
   * is left of a pill by then) }. Null for a bar that doesn't refill.
   */
  function refilled(f, config) {
    const hours = Math.max(...Object.values(f.bars).map(bar => bar.now >= bar.most ? 0 : Math.ceil((bar.most - bar.now) / bar.hourly - 1e-9)));
    if (!Number.isFinite(hours)) return null;
    const at = hours ? (Math.floor(f.at / HOUR) + hours) * HOUR : f.at, item = pillOf(config);
    const buff = f.phase === 'buff' ? time(f.buffs.buffEndAt) : NaN, debuff = f.phase === 'debuff' ? time(f.buffs.debuffEndAt) : buff + (item?.debuffDurationHours || 0) * HOUR;
    const [phase, pill] = buff > at ? ['buff', f.pill] : debuff > at ? ['debuff', f.phase === 'debuff' ? f.pill : -(item?.percentAttack || 0)] : [null, 0];
    return { at, hp: f.bars.hp.most, food: whole(f.bars.food.most), phase, pill };
  }

  /**
   * A fight on so much health, as stretches in the same gear: { stretches
   * (each { hits, cost (the health a hit takes), full, average (the damage
   * of one, before any pill) }), bought (how many of each slot's `buy` it
   * took) }. `slots`: for each slot { own: the pieces owned in the order
   * they go on, each { code, stats, uses }, buy: the piece bought once those
   * are gone, or null, rest: the pieces owned that go on once there are no
   * coins for another }. Without a `purse` there always are.
   */
  function course(f, config, slots, { ammo, health, purse = Infinity }) {
    const stretches = [], bought = slots.map(() => 0);
    const queue = slots.map(s => [...s.own]), left = queue.map(q => q[0]?.uses ?? 0), buying = slots.map(s => !!s.buy), unused = slots.map(() => false);
    let coins = purse;
    const on = slots.map(() => null);
    const dress = (i) => {
      const q = queue[i];
      if (left[i] > 1e-9) { on[i] = q[0]; return; }
      q.shift();
      if (!q.length && buying[i]) {
        if (coins >= slots[i].buy.price) { coins -= slots[i].buy.price; bought[i]++; unused[i] = true; q.push(slots[i].buy); }
        else { buying[i] = false; q.push(...(slots[i].rest || [])); }
      }
      on[i] = q[0] || null;
      left[i] = q[0]?.uses ?? 0;
    };
    for (;;) {
      slots.forEach((_, i) => dress(i));
      const h = hit(config, plus(f.own, on), { ammo: shoots(on[0]) ? percentOf(config, ammo) : 0, pill: 0, rank: f.rank });
      // One bought for a hit there is no health for was never needed.
      if (health < h.full) { unused.forEach((x, i) => { if (x) bought[i]--; }); break; }
      unused.fill(false);
      // As many hits as the health allows, or until the first piece breaks.
      let n = Math.max(1, Math.floor(health / h.cost));
      const wear = (i) => i ? 1 - h.dodge : 1;
      on.forEach((piece, i) => { if (piece) n = Math.min(n, Math.max(1, Math.ceil(left[i] / wear(i) - 1e-9))); });
      on.forEach((piece, i) => { if (piece) left[i] -= n * wear(i); });
      health -= n * h.cost;
      stretches.push({ hits: n, cost: h.cost, full: h.full, average: h.average });
    }
    return { stretches, bought };
  }
  // A fight to the last of the health they have, with this pill: { damage, hits, bought }.
  function fight(f, config, slots, { ammo, pill }) {
    const { stretches, bought } = course(f, config, slots, { ammo, health: poolOf(f, config) });
    return { damage: stretches.reduce((sum, s) => sum + s.hits * s.average, 0) * (1 + pill / 100), hits: stretches.reduce((sum, s) => sum + s.hits, 0), bought };
  }

  /**
   * What each kind of gear goes for and is like, from its recent sales
   * ({ [code]: transactions }): { [code]: { code, slot, tier, stats, price,
   * uses } }, all medians of the ones sold unworn. No sale, no entry.
   */
  function market(sales, config) {
    const out = {};
    for (const [code, rows] of Object.entries(sales)) {
      const unworn = (rows || []).filter(t => t?.quantity === 1 && t.money > 0 && t.item?.maxState > 0 && t.item.state === t.item.maxState && t.item.skills);
      if (!unworn.length || !slotOf(config, code)) continue;
      const stats = Object.fromEntries(Object.keys(unworn[0].item.skills).map(k => [k, Math.round(median(unworn.map(t => t.item.skills[k] || 0)))]));
      out[code] = { code, slot: slotOf(config, code), tier: tierOf(config, code), stats, price: median(unworn.map(t => t.money)), uses: unworn[0].item.maxState };
    }
    return out;
  }

  const roll = (item) => item.code + JSON.stringify(Object.entries(item.skills || {}).sort());
  // An item may come back under another id: the same roll then stands for it.
  function take(held, item) {
    const id = held.has(item._id) ? item._id : [...held.values()].find(h => roll(h) === roll(item))?._id;
    if (id) held.delete(id);
  }

  /** The gear a player holds and doesn't wear, worked out from their transactions (`rows`, any order). */
  function held(rows, id, worn, config) {
    const has = new Map();
    for (const t of [...rows].sort((a, b) => time(a.createdAt) - time(b.createdAt))) {
      if (!GEAR_MOVES.includes(t.transactionType) || !t.item?.skills || !slotOf(config, t.item.code)) continue;
      if (t.transactionType === 'dismantleItem' || (t.transactionType === 'itemMarket' && t.buyerId !== id)) take(has, t.item);
      else has.set(t.item._id, t.item);
    }
    for (const slot of SLOTS) if (worn?.[slot]?.code) take(has, worn[slot]);
    return [...has.values()].filter(item => item.state > 0);
  }

  /** The most a player paid for gear in one UTC day. */
  function spending(rows, id, config) {
    const days = {};
    for (const t of rows) {
      const at = time(t.createdAt);
      if (t.transactionType !== 'itemMarket' || t.buyerId !== id || !slotOf(config, t.item?.code)) continue;
      const day = Math.floor(at / (24 * HOUR));
      days[day] = (days[day] || 0) + t.money;
    }
    return Math.max(0, ...Object.values(days));
  }

  // An item as a fight wears it, and the order the best go on in.
  const pieceOf = (item, config) => ({ code: item.code, stats: item.skills || {}, uses: item.state, tier: tierOf(config, item.code) });
  const sum = (p) => STATS.reduce((t, k) => t + (p.stats[k] || 0), 0);
  const better = (a, b) => b.tier - a.tier || sum(b) - sum(a);

  /**
   * What a player could do in each build, the dearer ones last: first
   * 'now' (what they wear, then spares no better than it), then 'owned'
   * (the best they own) when it does more, then a build bought at each
   * rarity from rare up that does more again. Each { kind, tier (a bought
   * build's rarity), damage (now, with a pill when one can be taken), plain
   * (that without the pill, or null when none can), later (once the debuff
   * they are in ends, or at refilled()'s time, with a pill when one can be
   * taken; null for neither), pill (the code of the
   * one counted, or null), gear (what the bought gear costs, market tax
   * included), pieces (how many that is, replacements too), hits, food,
   * ammo, set (the piece each slot starts in: { slot, code, rarity } or
   * null), buys (what is bought: each { slot, code, rarity, n }), own
   * (whether gear they own is used too) }. With a later figure the
   * hits, the food and the costs are that fight's.
   *
   * `worn` is their equipped gear and `spares` what else they hold, as the
   * game gives items, `goods` market()'s, `tax` the percentage their
   * country adds to a purchase.
   */
  function builds(f, { worn, spares, goods, config, tax = 0 }) {
    const piece = (item) => pieceOf(item, config);
    const on = SLOTS.map(slot => worn?.[slot]?.code ? piece(worn[slot]) : null);
    const rest = SLOTS.map(slot => spares.filter(item => slotOf(config, item.code) === slot).map(piece).sort(better));
    const all = SLOTS.map((_, i) => [...(on[i] ? [on[i]] : []), ...rest[i]].sort(better));
    const then = after(f), best = then || f, taken = pillFor(best, config), strength = pilled(best, config);
    const most = (b) => b.later ?? b.damage;

    function valued(slots, ammo, more) {
      const go = (who, pill) => fight(who, config, slots, { ammo, pill });
      const full = go(best, strength), named = (p, slot) => ({ slot, code: p.code, rarity: RARITIES[p.tier] });
      return { ...more, damage: then ? go(f, f.pill).damage : full.damage, plain: taken && !then ? go(f, 0).damage : null, later: then && full.damage,
        pill: taken, hits: full.hits, food: best.food, ammo, gear: costOf(slots, full.bought), pieces: full.bought.reduce((t, n) => t + n, 0),
        set: slots.map((s, i) => { const first = s.own[0] || s.buy; return first && named(first, SLOTS[i]); }),
        buys: slots.flatMap((s, i) => full.bought[i] ? [{ ...named(s.buy, SLOTS[i]), n: full.bought[i] }] : []), own: slots.some(s => s.own.length) };
    }
    const costOf = (slots, bought) => slots.reduce((t, s, i) => t + (bought[i] ? bought[i] * s.buy.price * (1 + tax / 100) : 0), 0);

    const wornAmmo = typeof worn?.ammo === 'string' ? worn.ammo : null;
    const out = [valued(on.map((p, i) => ({ own: p ? [p, ...rest[i].filter(x => x.tier <= p.tier)] : [], buy: null })), wornAmmo, { kind: 'now' })];
    const owned = valued(all.map(own => ({ own, buy: null })), BEST_AMMO, { kind: 'owned' });
    if (most(owned) > most(out[0]) * WORTH_SHOWING) out.push(owned);

    // A slot's own pieces at least as good as the bought one go first.
    const slotsOf = (picks) => picks.map((buy, i) => ({ own: buy ? all[i].filter(p => p.tier >= buy.tier) : all[i], buy }));
    for (let tier = RARITIES.indexOf('rare'); tier < RARITIES.length; tier++) {
      const choices = SLOTS.map(slot => [null, ...Object.values(goods).filter(g => g.slot === slot && g.tier <= tier).sort((a, b) => a.tier - b.tier)]);
      const value = (picks) => { const slots = slotsOf(picks), r = fight(best, config, slots, { ammo: BEST_AMMO, pill: strength }); return { picks, slots, damage: r.damage, cost: costOf(slots, r.bought) }; };
      // From the best in every slot, give up the least damage for the coins saved while it stays near the best.
      let pick = value(choices.map(c => c.at(-1)));
      const least = pick.damage * NEARLY;
      for (;;) {
        let step = null, rate = 0;
        pick.picks.forEach((had, i) => {
          for (const other of choices[i]) {
            if (other === had) continue;
            const v = value(pick.picks.map((p, j) => j === i ? other : p)), saved = pick.cost - v.cost;
            if (saved <= 0 || v.damage < least) continue;
            const r = saved / Math.max(1e-6, pick.damage - v.damage);
            if (r > rate) { rate = r; step = v; }
          }
        });
        if (!step) break;
        pick = step;
      }
      const b = valued(pick.slots, BEST_AMMO, { kind: 'bought', tier: RARITIES[tier] });
      if (b.buys.some(p => p.rarity === RARITIES[tier]) && most(b) > WORTH_SHOWING * Math.max(...out.map(most))) out.push(b);
    }
    // Nobody is worse off for what they could wear instead.
    out.forEach((b, i) => {
      if (!i) return;
      b.damage = Math.max(b.damage, out[i - 1].damage);
      if (b.plain !== null) b.plain = Math.max(b.plain, out[i - 1].plain);
    });
    return out;
  }

  // Whether a pill's effect began or ended between a hit and now, so that
  // the record's attack isn't the one the hit was dealt with.
  function pillChanged(f, config, hitAt, now) {
    const pill = pillOf(config) || {};
    const buff = time(f.buffs.buffEndAt), debuff = time(f.buffs.debuffEndAt);
    return [buff, buff - pill.buffDurationHours * HOUR, debuff, debuff - pill.debuffDurationHours * HOUR].some(t => t > hitAt && t <= now);
  }

  /**
   * What the battle multiplied a hit by, for the player who dealt it: the
   * damage the game gave it over what their record and the gear the hit was
   * dealt in come to. Null when it can't be told.
   */
  function battleBonus(h, f, config, now) {
    if (!f || !(h?.damages > 0) || pillChanged(f, config, time(h.hitAt), now)) return null;
    const pieces = [h.weapon, ...(h.equipments || [])].map(e => e?.skills && { stats: e.skills });
    const x = hit(config, plus(f.own, pieces), { ammo: percentOf(config, h.ammo), pill: f.pill, rank: f.rank });
    return h.damages / (x.attack * (h.isMissed ? MISS : h.isCriticalHit ? x.crit : 1));
  }

  /** A damage figure as a row has room for it: 950, 71k, 1.2M, 3.4B. */
  function short(x) {
    if (x < 999.5) return String(Math.round(x));
    if (x < 999_500) return Math.round(x / 1000) + 'k';
    return x < 999.5e6 ? (x / 1e6).toFixed(x < 9.95e6 ? 1 : 0) + 'M' : (x / 1e9).toFixed(x < 9.95e9 ? 1 : 0) + 'B';
  }

  return { SLOTS, GEAR_MOVES, FOOD, BEST_AMMO, HOUR, fighter, standing, refilled, hit, plus, percentOf, shoots, course, pieceOf, better, market, held, spending, builds, battleBonus, median, short, time, pillOf, refills };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = DamageRules;
