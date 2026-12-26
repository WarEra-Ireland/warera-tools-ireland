/*
 *  ECONOMY INPUTS  (network; no DOM, no employee model)
 *  What the economy part of a player's snapshot is built from, as the
 *  game's API answers it: the player's companies with their employees,
 *  managers and regions, each product's latest trades, the PP value, the
 *  game's own prices and manager pay. EconomySnapshot.build values it with the employee model; a
 *  page without the model fetches here and has it valued where the model is.
 */
const EconomyInputs = (() => {
  const listOf = (data) => Array.isArray(data) ? data : (data?.items || []);
  const request = (ep, input) => trpc(ep, input, { retry: true });
  const stamped = (data) => ({ data, fetchedAt: new Date().toISOString() });
  // { [key]: stamped value } for a batch's keys and results, skipping failures.
  const stampedBy = (keys, values) => Object.fromEntries(keys
    .map((key, i) => [key, values[i]]).filter(([, v]) => v != null).map(([key, v]) => [key, stamped(v)]));

  /*
   *  Fetch what EconomySnapshot.build needs for a resolved player
   *  (findPlayer's result). Pass profile, gameConfig and countries
   *  when they're already loaded ({ data, fetchedAt }); the rest is fetched
   *  here. `sample` is how many of a product's latest trades its price is
   *  read from (EmployeeCore.PRICE_TRADES.sample). `tools(userId)` reads the
   *  player's tool history ({ rows, complete }, EmployeeTeam.readToolLog's):
   *  the spare tools a plan may give out come from it, and what one more
   *  toolbox is worth. Without it, or when it fails, only equipped tools count.
   */
  async function load(player, { profile, gameConfig, countries, sample, tools = null } = {}) {
    const history = tools && Promise.resolve(tools(player._id)).catch(error => { console.warn('[economy] tool history failed', error); return null; });
    [profile, gameConfig, countries] = await Promise.all([
      profile || request('user.getUserById', { userId: player._id }).then(stamped),
      gameConfig || request('gameConfig.getGameConfig', {}).then(stamped),
      countries || request('country.getAllCountries', {}).then(stamped),
    ]);
    const traded = Object.entries(gameConfig.data?.items || {}).filter(([, it]) => it.productionPoints > 0).map(([code]) => code);
    const [companies, ppValue, gameValues, managerWageStats, sales] = await Promise.all([
      loadCompanies(player),
      request('gameStat.getPpMoneyValue', null).then(stamped).catch(() => null),
      request('gameStat.getPpMoneyValueByItem', null).then(stamped).catch(() => null),
      request('managerOffer.getWageStats', {}).then(stamped).catch(() => null),
      trpcManyValues('transaction.getPaginatedTransactions',
        traded.map(itemCode => ({ transactionType: 'trading', itemCode, limit: sample }))),
    ]);
    return { profile, gameConfig, countries, companies, ppValue, gameValues, managerWageStats, productTrades: stampedBy(traded, sales), tools: await history };
  }

  // The player's companies with their employees, manager and region; null
  // when the list didn't load. A company whose record didn't load is kept
  // as { company: { _id }, failed: true }; a missing roster leaves its
  // employees unknown (null), a failed manager lookup its manager undefined.
  async function loadCompanies(player) {
    const list = await request('company.getCompanies', { userId: player._id, perPage: 100 }).catch(() => null);
    if (!list) return null;
    const byCompany = listOf(list).map(companyId => ({ companyId }));
    const [records, rosters, managers] = await Promise.all([
      trpcManyValues('company.getById', byCompany),
      trpcManyValues('employee.getCompanyEmployees', byCompany),
      trpcMany('manager.getByCompanyId', byCompany),
    ]);
    const regionIds = [...new Set(records.map(c => c?.region).filter(Boolean))];
    const regions = await trpcManyValues('region.getById', regionIds.map(regionId => ({ regionId })));
    const regionById = Object.fromEntries(regionIds.map((id, i) => [id, regions[i]]));
    return stamped(records.map((company, i) => !company ? { company: { _id: byCompany[i].companyId }, failed: true }
      : { company, employees: rosters[i],
          manager: managers[i]?.status === 'fulfilled' ? managers[i].value || null : undefined,
          region: regionById[company.region] || null }));
  }

  return { load, request, stamped, stampedBy };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = EconomyInputs;
