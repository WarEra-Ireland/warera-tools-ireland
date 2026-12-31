/*
 *  A BATTLE'S BONUS FOR ONE FIGHTER
 *  What a battle multiplies a player's damage by, added up from the game's
 *  own rules: their country, its alliance and orders, their military unit's
 *  type, orders and headquarters, and the region fought over. The game shows
 *  the same sum to a signed-in player only for their own battle.
 *
 *  Not readable, so left out: a mercenary contract's bonus, and when a pact
 *  or a sworn enemy was declared (either grows by the day up to its most,
 *  which is what is counted).
 */
const BattleBonus = (() => {
  const ORDER = { high: 15, medium: 10, low: 5 };
  // What a government changes, in points.
  const GOVERNMENT = { federation: { own: -5, ally: 5 }, plutocracy: { own: -10 }, homelandFront: { bunker: 5 } };
  const OWN = 20, PACT = 10, ENEMY = 10, UNLINKED = -25, LOST_BASE = -25, OCCUPIED = -50;
  const RESISTANCE = { own: 30, ally: 15 };
  const HIRED_MOST = 70;
  const other = side => side === 'attacker' ? 'defender' : 'attacker';

  /** An alliance's bonus from its share of the world's development, in percent. */
  const ofShare = share => Math.max(-20, Math.min(20, 20 - 4 * (share - 10)));

  /**
   * The bonus in percent for a fighter { country, mu, side } in `facts`: {
   * battle (the game's record), countries (by id), shares (each alliance's
   * share of the world's development, by id), suspended (the ids of members
   * whose alliance upkeep is unpaid), regions ({ attacker, defender
   * }), orders ({ attacker, defender }, the game's lists), mus (by id),
   * config (the game's) }; null when their country or unit isn't known.
   */
  function percent(facts, { country, mu, side }) {
    const { battle, countries, shares, suspended, regions, orders, mus, config } = facts;
    const from = countries.get(country), unit = mu ? mus.get(mu) : {};
    if (!from || !unit || !battle[side]) return null;
    const state = unit.type === 'stateArmy', hired = unit.type === 'privateMercenary';
    const forCountry = countries.get(battle[side].country), government = GOVERNMENT[from.govType] || {};
    const own = !!forCountry && country === forCountry._id;
    const ally = !own && !!from.allianceId && from.allianceId === forCountry?.allianceId;
    // Unpaid upkeep, theirs or the ally's, turns the alliance's damage bonus off.
    const unpaid = ally && (suspended.has(country) || suspended.has(forCountry._id));
    const level = (upgrade, n, stat) => config.upgradesConfig?.[upgrade]?.levels?.[n]?.stats?.[stat] || 0;
    let sum = 0;

    // Whose side it is. Hired units leave their nationality out of it.
    if (forCountry && !hired) {
      if (own) sum += OWN + (government.own || 0) + (state ? 5 : 0);
      else if (ally) sum += unpaid ? 0 : ofShare(shares.get(from.allianceId) ?? 0) + (government.ally || 0) + (state ? 5 : 0);
      else if (state) sum -= 5;
      if (battle.type === 'war' && side === 'defender' && !own && from.defensivePacts?.includes(forCountry._id)) sum += PACT;
      if (from.enemy && from.enemy === battle[other(side)].country) sum += ENEMY;
    }

    // The orders for this side.
    for (const order of orders[side] || []) {
      if (!order.isActive) continue;
      if (order.country === country) sum += (ORDER[order.priority] || 0) * (state ? 2 : 1);
      if (mu && order.mu === mu) sum += (ORDER[order.priority] || 0) * (hired ? 2 : 1);
    }
    sum += level('headquarters', unit.activeUpgradeLevels?.headquarters, 'attackBonus') * (hired ? 2 : 1);

    // The regions fought from and over: allies get half of what is built there.
    const { attacker, defender } = regions, here = regions[side], full = own ? 1 : ally ? 0.5 : 0;
    if (side === 'attacker') sum += full * level('base', attacker?.activeUpgradeLevels?.base, 'attackBonus');
    else {
      const bunker = level('bunker', defender?.activeUpgradeLevels?.bunker, 'defenseBonus');
      if (bunker) sum += full * (bunker + (GOVERNMENT[forCountry?.govType]?.bunker || 0));
    }
    if (here?.isLinkedToCapital === false) sum += UNLINKED;
    if (battle.type === 'war' && side === 'attacker' && attacker && attacker.country !== battle.attacker.country) sum += LOST_BASE;
    if (battle.type === 'resistance' && side === 'attacker' && defender?.resistanceMax > 0)
      sum += (own ? RESISTANCE.own : ally ? RESISTANCE.ally : 0) * Math.min(1, defender.resistance / defender.resistanceMax);
    if (side === 'defender' && !own && defender?.initialCountry === country) sum += OCCUPIED;
    return hired ? Math.min(HIRED_MOST, sum) : sum;
  }

  const MINUTE = 60_000;

  /**
   * One battle's bonuses, read as they are asked for: read(battle, units)
   * brings what is needed for fighters of these military units, of() gives a
   * fighter's multiplier, or null until that is here.
   */
  function create() {
    let facts = null, still = 0, ordered = 0;
    async function read(battle, units, config) {
      const now = Date.now();
      if (!facts || now - still > 10 * MINUTE) {
        const countries = new Map((await trpc('country.getAllCountries', {})).map(c => [c._id, c]));
        const sides = ['attacker', 'defender'], one = (name, input) => trpc(name, input, { fresh: true });
        const alliances = [...new Set(sides.map(side => countries.get(battle[side]?.country)?.allianceId).filter(Boolean))];
        const [read, ...regions] = await Promise.all([
          Promise.all(alliances.map(allianceId => one('alliance.getById', { allianceId }))),
          ...sides.map(side => battle[side]?.region ? one('region.getById', { regionId: battle[side].region }) : null),
        ]);
        const world = [...countries.values()].reduce((sum, c) => sum + (c.rankings?.countryDevelopment?.value || 0), 0);
        facts = { battle, countries, config, regions: { attacker: regions[0], defender: regions[1] }, mus: facts?.mus || new Map(), orders: facts?.orders || {},
          shares: new Map(read.map(a => [a._id, world ? 100 * a.coreDevelopment / world : 0])),
          suspended: new Set(read.flatMap(a => a.memberCountries || []).filter(m => m.suspended).map(m => m.country)) };
        still = now;
      }
      if (now - ordered > MINUTE) {
        const [attacker, defender] = await Promise.all(['attacker', 'defender'].map(side =>
          trpc('battleOrder.getByBattle', { battleId: battle._id, side }, { fresh: true })));
        facts.orders = { attacker: attacker || [], defender: defender || [] };
        ordered = now;
      }
      const missing = [...new Set(units)].filter(id => id && !facts.mus.has(id));
      if (missing.length) {
        const got = await trpcManyValues('mu.getById', missing.map(muId => ({ muId })));
        got.forEach((mu, i) => { if (mu?._id === missing[i]) facts.mus.set(mu._id, { type: mu.type, activeUpgradeLevels: mu.activeUpgradeLevels }); });
      }
    }
    return {
      read,
      of(fighter) {
        if (!facts || !ordered) return null;
        const sum = percent(facts, fighter);
        return sum === null ? null : Math.max(0, 1 + sum / 100);
      },
    };
  }

  /**
   * What the battle multiplies a fighter's damage by. `counted` is that by
   * the game's rules (BattleBonus), and stands unless three or more of their
   * own hits say otherwise: a contract or a pact can't be read. Without it,
   * it comes from the battle's latest hits ([{ user, side, ordered, bonus
   * }]): their own hits' average, else the middle of the fighters like them;
   * 1 without any hits. A country's order is most of a bonus, so `ordered`,
   * whether their country has one for that side, comes before the side
   * itself: alike in both, then in the order, then anyone.
   */
  function bonusOf(hits, { id, side, ordered, counted = null }) {
    const mean = new Map();
    for (const h of hits) {
      const m = mean.get(h.user) || { side: h.side, ordered: h.ordered, sum: 0, n: 0 };
      m.sum += h.bonus; m.n++;
      mean.set(h.user, m);
    }
    const of = m => m.sum / m.n, own = mean.get(id);
    if (counted !== null) return own?.n >= 3 && Math.abs(Math.log(of(own) / counted)) > Math.log(1.15) ? of(own) : counted;
    if (own) return of(own);
    const all = [...mean.values()], alike = all.filter(m => m.ordered === ordered), near = alike.filter(m => m.side === side);
    const like = [near, alike, all].find(list => list.length);
    return like ? DamageRules.median(like.map(of)) : 1;
  }
  return { create, percent, ofShare, bonusOf };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = BattleBonus;
