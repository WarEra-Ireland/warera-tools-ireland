/*
 *  DAMAGE OUTLOOK
 *  The most damage a fighter can do between one time and another: the
 *  health and food they have, what the bars win back every hour, and the
 *  pill they take, its debuff and the next one, in what they wear, in the
 *  gear they own, and with all their coins put into more.
 *
 *  Whoever wants the most damage by a given time holds back while a
 *  stronger stretch is still to come (a debuff about to end), fighting only
 *  with what a full bar would waste, and lets go in it. So a figure for ten
 *  o'clock is the most by ten, not what they will have done on the way to
 *  a later one.
 *
 *  Gear is known in one of two ways. A player's record gives the value of
 *  all the gear they own, which is always there; their transactions give
 *  the pieces, but take a lot of reading and don't go back far enough for
 *  whoever fights the most. So whatever of the value isn't in known pieces
 *  is taken to be gear of the kind it would buy.
 *
 *  Pure: no page and no requests. Runs in the extension and in Node
 *  (module.exports).
 */
const DamageOutlook = (() => {
  const { SLOTS, HOUR, BEST_AMMO, FOOD } = DamageRules;
  // Coins put into gear at its best for a fight do about what three times
  // the value does of the gear players own, a lot of it being cheap or dear
  // for what it does. Over 100 fighters whose pieces were known this came
  // within 5% of their total for a few hours' fight; one alone is off by
  // a third or so.
  const AS_GOOD = 0.35;
  const time = (v) => typeof v === 'number' ? v : Date.parse(v);

  const healOf = (f, config) => (config.items[FOOD]?.flatStats?.healthRegenPercent || 0) / 100 * f.maxHp;
  const pillOf = (config) => Object.values(config.items).find(item => item?.flatStats?.buffDurationHours)?.flatStats || null;
  // The hours on the clock, when the bars refill, after `from` and up to `to`.
  const refills = (from, to) => Math.max(0, Math.floor(to / HOUR) - Math.floor(from / HOUR));

  /**
   * What a fighter's attack is worth from `from` to `to`, the next pill taken
   * at the first chance after `take`: [{ from, to, times }], `times` over 1
   * in a buff and under it in a debuff. A pill taken at `to` counts: a fight
   * can be over in no time.
   */
  function phases(f, config, from, to, take = from) {
    const pill = pillOf(config), share = (pill?.percentAttack || 0) / 100, out = [];
    let at = f.at;
    const add = (until, times) => {
      if (until > at && until > from && at <= to) out.push({ from: Math.max(at, from), to: Math.min(until, to), times });
      at = Math.max(at, until);
    };
    if (f.phase) {
      const end = time(f.phase === 'buff' ? f.buffs.buffEndAt : f.buffs.debuffEndAt);
      add(Number.isFinite(end) ? end : Infinity, 1 + f.pill / 100);
      // The game gives a debuff's end only once the buff is over.
      if (f.phase === 'buff' && pill) add(at + pill.debuffDurationHours * HOUR, 1 - share);
    }
    while (at <= to) {
      if (!pill) { add(Infinity, 1); break; }
      add(Math.max(at, take), 1);
      add(at + pill.buffDurationHours * HOUR, 1 + share);
      add(at + pill.debuffDurationHours * HOUR, 1 - share);
    }
    return out;
  }
  // When a fighter can take their next pill.
  function free(f, config) {
    const end = time(f.phase === 'buff' ? f.buffs.buffEndAt : f.buffs.debuffEndAt);
    if (!f.phase) return f.at;
    return (Number.isFinite(end) ? end : Infinity) + (f.phase === 'buff' ? (pillOf(config)?.debuffDurationHours ?? Infinity) * HOUR : 0);
  }

  // The health spent in each stretch, holding back for a stronger one.
  function spend(f, config, stretches, from) {
    const heal = healOf(f, config);
    const { hp: health, food } = f.bars;
    const rested = (bar) => Math.min(bar.most, bar.now + refills(f.at, from) * bar.hourly);
    let hp = rested(health), points = rested(food);
    return stretches.map(({ from: start, to: end, times }, i) => {
      const hold = stretches.slice(i + 1).some(s => s.times > times);
      let spent = 0;
      const all = () => { const whole = Math.floor(points + 1e-9); spent += hp + whole * heal; hp = 0; points -= whole; };
      if (!hold) all();
      for (let n = refills(start, end); n > 0; n--) {
        // Only what the full bars would waste.
        const over = Math.max(0, hp + health.hourly - health.most), extra = Math.min(Math.floor(points + 1e-9), Math.max(0, Math.ceil(points + food.hourly - food.most - 1e-9)));
        if (hold) { spent += over + extra * heal; hp -= over; points -= extra; }
        hp += health.hourly; points += food.hourly;
        if (!hold) all();
      }
      return { times, health: spent };
    });
  }

  /**
   * The health a fighter puts into the time from `from` to `to`, resting
   * before it, for the most damage: [{ times, health }], the strongest
   * first. The pill goes in whenever it does most.
   */
  function effort(f, config, from, to) {
    const start = Math.max(from, f.at), end = Math.max(start, to), first = Math.max(start, free(f, config)), takes = [first];
    // Taken so late that the buff outlasts the time, a pill only loses hours.
    const latest = end - (pillOf(config)?.buffDurationHours || 0) * HOUR;
    for (let t = (Math.floor(first / HOUR) + 1) * HOUR; t <= latest; t += HOUR) takes.push(t);
    if (latest > first) takes.push(latest);
    let best = null, most = -1;
    for (const take of takes) {
      const parts = spend(f, config, phases(f, config, start, end, take), start), worth = parts.reduce((t, p) => t + p.times * p.health, 0);
      if (worth > most) { most = worth; best = parts; }
    }
    const by = new Map();
    for (const p of best) by.set(p.times, (by.get(p.times) || 0) + p.health);
    return [...by].map(([times, health]) => ({ times, health })).filter(p => p.health > 0).sort((a, b) => b.times - a.times);
  }

  // A course as the damage it has done by any amount of health.
  function curve({ stretches }) {
    const marks = [];
    let health = 0, damage = 0;
    for (const s of stretches) {
      marks.push({ health, damage, ...s });
      health += s.hits * s.cost; damage += s.hits * s.average;
    }
    return (h) => {
      let lo = 0, hi = marks.length - 1;
      if (hi < 0 || h < marks[0].full) return 0;
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (marks[mid].health <= h) lo = mid; else hi = mid - 1; }
      const m = marks[lo], left = h - m.health;
      return m.damage + (left < m.full ? 0 : Math.min(m.hits, Math.max(1, Math.floor(left / m.cost + 1e-9)))) * m.average;
    };
  }
  // The strongest stretch goes first, in the best gear.
  function done(damageBy, parts) {
    let health = 0, before = 0, sum = 0;
    for (const p of parts) {
      health += p.health;
      const now = damageBy(health);
      sum += p.times * (now - before);
      before = now;
    }
    return sum;
  }

  /**
   * Whole sets of gear to buy, from the best of everything down to bare
   * hands, each a step that gives up the least damage for the coins saved.
   */
  function ladder(f, config, goods) {
    const choices = SLOTS.map(slot => [null, ...Object.values(goods).filter(g => g.slot === slot).sort((a, b) => a.tier - b.tier)]);
    const value = (at) => {
      const on = at.map((n, i) => choices[i][n]);
      const h = DamageRules.hit(config, DamageRules.plus(f.own, on), { ammo: on[0] ? DamageRules.percentOf(config, BEST_AMMO) : 0, pill: 0, rank: f.rank });
      const price = on.reduce((t, p, i) => t + (p ? p.price / p.uses * (i ? 1 - h.dodge : 1) : 0), 0);
      return { at, on, rate: h.average / h.cost, price: price / h.cost };
    };
    const out = [value(choices.map(c => c.length - 1))];
    for (;;) {
      const had = out.at(-1);
      let step = null, least = Infinity;
      had.at.forEach((n, i) => {
        if (!n) return;
        const v = value(had.at.map((m, j) => j === i ? m - 1 : m)), saved = had.price - v.price;
        const lost = saved > 0 ? (had.rate - v.rate) / saved : 0;
        if (lost < least) { least = lost; step = v; }
      });
      if (!step) return out;
      out.push(step);
    }
  }

  /**
   * What a fighter has to fight in until `until`, for at(): `worn` (their
   * equipped gear), `spares` (what else they are known to hold) and `value`
   * (what the game says all their gear is worth), `cash` (their coins) and
   * the `tax` their country adds to a purchase; `goods` is
   * DamageRules.market()'s.
   */
  function kit(f, { worn, spares = [], value = 0, cash = 0, tax = 0, goods, config, until }) {
    const slot = (code) => SLOTS.indexOf(config.items[code]?.usage), pieces = SLOTS.map(() => []);
    const worth = (item) => goods[item.code] ? goods[item.code].price * item.state / (item.maxState || goods[item.code].uses) : 0;
    const on = SLOTS.map(s => worn?.[s]?.code ? worn[s] : null), known = [...on.filter(Boolean), ...spares];
    for (const item of known) if (slot(item.code) >= 0) pieces[slot(item.code)].push(DamageRules.pieceOf(item, config));
    pieces.forEach(list => list.sort(DamageRules.better));
    const unseen = Math.max(0, (value || 0) - known.reduce((t, item) => t + worth(item), 0)) * AS_GOOD;

    const { hp, food } = f.bars, heal = healOf(f, config);
    const health = hp.most + food.most * heal + refills(f.at, until) * (hp.hourly + food.hourly * heal);
    const run = (slots, ammo, purse) => curve(DamageRules.course(f, config, slots, { ammo, health, purse }));
    const wornSlots = on.map((item, i) => {
      const first = item && DamageRules.pieceOf(item, config);
      return { own: first ? [first, ...spares.filter(x => slot(x.code) === i).map(x => DamageRules.pieceOf(x, config)).filter(p => p.tier <= first.tier).sort(DamageRules.better)] : [], buy: null };
    });
    const best = run(pieces.map(own => ({ own, buy: null })), BEST_AMMO);
    const sets = ladder(f, config, goods).map(({ on: buys, price }) => ({ first: buys.reduce((t, p) => t + (p?.price || 0), 0), all: price * health,
      slots: buys.map((buy, i) => buy ? { own: pieces[i].filter(p => p.tier >= buy.tier), buy, rest: pieces[i].filter(p => p.tier < buy.tier) } : { own: pieces[i], buy }) }));
    // From the best set there are coins to put on, to the best they last a whole fight in.
    function buying(purse) {
      const out = [best];
      for (const set of sets) {
        if (purse < set.first) continue;
        out.push(run(set.slots, BEST_AMMO, purse));
        if (set.all <= purse) break;
      }
      return out;
    }
    return { f, config, worn: [run(wornSlots, typeof worn?.ammo === 'string' ? worn.ammo : null)],
      owned: buying(unseen), most: buying(unseen + (cash || 0) / (1 + tax / 100)) };
  }

  /**
   * The most a fighter can do from `from` to `to`, before any battle's
   * bonus: { worn, owned (in the best they own), most (all their coins put
   * into gear as well) }. Ammunition, food and pills are taken to be in hand.
   */
  function at(kit, from, to) {
    const parts = effort(kit.f, kit.config, from, to), of = (curves) => curves.reduce((t, c) => Math.max(t, done(c, parts)), 0);
    const worn = of(kit.worn), owned = Math.max(worn, of(kit.owned));
    return { worn, owned, most: Math.max(owned, of(kit.most)) };
  }

  /** When a fighter's debuff ends from `from` on and up to `to`, the one after a running buff too; null for none. */
  function recovers(f, config, from, to) {
    const end = f.phase ? free(f, config) : Infinity;
    return end > from && end <= to ? end : null;
  }

  /**
   * The stretches of a battle to look at, from the game's record of it: {
   * leader (the side ahead in the round, or null), gap (by how much damage),
   * periods: [{ key ('round', 'next' or 'battle'), from, to, end (when it is
   * expected to end), marks (when rounds end on the way) }] }. A round goes
   * to the side ahead, so it is expected to end when that side has taken
   * every tick it needs, and runs on to when the other side would have, had
   * it taken the lead now. A next round is there while either side's win
   * leaves the battle open.
   */
  function periods(battle, config, now) {
    const core = BattleLootCore, rules = core.rulesOf(config), pay = core.payouts(battle, rules, now), round = battle.currentRound;
    const need = battle.roundsToWin || rules.roundsToWin, wins = (side) => battle[side]?.wonRoundsCount || 0, other = (side) => side === 'attacker' ? 'defender' : 'attacker';
    const win = { attacker: core.winAt(round, rules, now, 'attacker'), defender: core.winAt(round, rules, now, 'defender') };
    const end = pay.round.expected, out = [{ key: 'round', from: now, to: Math.max(win.attacker, win.defender), end, marks: [] }];
    // The round's winner: the side ahead, or the one whose win doesn't end it all.
    const ahead = pay.leader || (win.attacker <= win.defender ? 'attacker' : 'defender');
    const winner = [ahead, other(ahead)].find(side => wins(side) + 1 < need);
    if (winner) {
      const fresh = core.freshRoundMs(rules), from = win[winner], left = need - Math.max(wins(winner) + 1, wins(other(winner)));
      out.push({ key: 'next', from, to: from + fresh, end: from + fresh, marks: [], turned: winner !== ahead });
      out.push({ key: 'battle', from: now, to: from + left * fresh, end: from + left * fresh, marks: Array.from({ length: left }, (_, i) => from + i * fresh), turned: winner !== ahead });
    }
    return { leader: pay.leader, gap: pay.gap, periods: out };
  }

  /** The times a chart of `from` to `to` is worked out at: on the clock's steps, just before each refill while those are few, and at `also`. */
  function times(from, to, also = []) {
    const MINUTE = 60_000, step = [10, 15, 30].map(m => m * MINUTE).find(s => (to - from) / s <= 18) || HOUR, out = new Set([from, to, ...also.filter(t => t > from && t < to)]);
    for (let t = (Math.floor(from / step) + 1) * step; t < to; t += step) {
      if (step < HOUR && t % HOUR === 0 && t - MINUTE > from) out.add(t - MINUTE);
      out.add(t);
    }
    return [...out].sort((a, b) => a - b);
  }

  return { kit, at, effort, phases, recovers, refills, periods, times };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = DamageOutlook;
