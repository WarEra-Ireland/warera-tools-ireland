/*
 *  FIGHTING INPUTS  (network; no DOM, no employee model)
 *  What a fighting build is valued from, as the game's API answers it: the
 *  profile and the player's unit, league boards, equipped gear, game
 *  config, country taxes, the economy's inputs (EconomyInputs) and the
 *  market: consumable and loot order books, the game's own prices and each
 *  piece of equipment's recent sales. FightingSnapshot.buildSnapshot
 *  freezes it into a snapshot, with the companies valued by the employee
 *  model; a page without the model fetches here and has the snapshot built
 *  where the model is.
 */
const FightingInputs = (() => {
  const inNode = typeof module !== 'undefined' && module.exports;
  const Economy = inNode ? require('./economy-inputs.js') : EconomyInputs;

  // Battle loot valued at market as estimated sale proceeds.
  const LOOT_CODES = ['case1', 'case2', 'scraps'];
  const TRADE_SAMPLES = 100;   // recent sales per equipment code, as the Gear Softcap tool reads

  const isEquipment = (it) => it.type === 'weapon' || it.type === 'equipment';
  const isFood = (it) => typeof it.flatStats?.healthRegenPercent === 'number';
  const isAmmo = (it) => it.usage === 'ammo';
  const isPill = (it) => typeof it.flatStats?.buffDurationHours === 'number';

  const request = (ep, input) => trpc(ep, input, { retry: true });
  const stamped = (data) => ({ data, fetchedAt: new Date().toISOString() });
  // { [key]: stamped value } for a batch's keys and results, skipping failures.
  const stampedBy = (keys, values) => Object.fromEntries(keys
    .map((key, i) => [key, values[i]]).filter(([, v]) => v != null).map(([key, v]) => [key, stamped(v)]));

  // The market for the items named: their order books, the game's prices
  // for the empty ones, and the gear's recent sales.
  async function market(bookCodes, gear) {
    const [books, gamePrices, trades] = await Promise.all([
      trpcManyValues('tradingOrder.getTopOrders', bookCodes.map(itemCode => ({ itemCode }))),
      request('itemTrading.getPrices', {}).then(stamped).catch(() => null),
      trpcManyValues('transaction.getPaginatedTransactions',
        gear.map(itemCode => ({ transactionType: 'itemMarket', itemCode, limit: TRADE_SAMPLES }))),
    ]);
    return { orderBooks: stampedBy(bookCodes, books), gamePrices, equipmentTrades: stampedBy(gear, trades) };
  }

  /*
   *  Fetch everything a run needs for a resolved player (resolveUsername's
   *  result): FightingSnapshot.buildSnapshot's raw. step(n, state, info)
   *  drives a makeSteps() panel: 2 profile & config, 3 companies, employees
   *  & managers, 4 market prices (consumables and loot), product and
   *  equipment sales. `sample` and `tools` are EconomyInputs.load's.
   */
  async function load(player, { step = () => {}, sample, tools } = {}) {
    step(2, 'active', { sub: 'Profile, unit, league boards, equipped gear, game config and country taxes' });
    let unit = null, unitLeague = null;
    const [profile, gameConfig, countries, equipped, league] = await Promise.all([
      request('user.getUserById', { userId: player._id }).then(stamped).then(async (p) => {
        if (p.data?.mu) [unit, unitLeague] = await Promise.all([
          request('mu.getById', { muId: p.data.mu }).then(stamped).catch(() => null),
          request('muLeague.getMuLeague', { muId: p.data.mu }).then(stamped).catch(() => null),
        ]);
        return p;
      }),
      request('gameConfig.getGameConfig', {}).then(stamped),
      request('country.getAllCountries', {}).then(stamped),
      request('inventory.fetchCurrentEquipment', { userId: player._id }).then(stamped).catch(() => null),
      request('league.getUserLeague', { userId: player._id }).then(stamped).catch(() => null),
    ]);
    step(2, 'done');

    step(3, 'active', { sub: 'Your companies, their employees, managers and tools, product prices and manager pay' });
    const economy = await Economy.load(player, { profile, gameConfig, countries, sample, tools });
    step(3, 'done', { count: economy.companies ? `${economy.companies.data.length} companies` : 'unavailable' });

    const items = Object.entries(gameConfig.data?.items || {});
    const orderBookCodes = items.filter(([code, it]) => isFood(it) || isAmmo(it) || isPill(it) || LOOT_CODES.includes(code)).map(([code]) => code);
    const gear = items.filter(([, it]) => isEquipment(it)).map(([code]) => code);
    step(4, 'active', { sub: 'Consumable and loot order books, recent equipment sales' });
    const read = await market(orderBookCodes, gear);
    step(4, 'done', { count: `${new Set([...orderBookCodes, ...gear]).size} items` });

    return { ...economy, equipped, unit, league, unitLeague, ...read };
  }

  return { load, market };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = FightingInputs;
