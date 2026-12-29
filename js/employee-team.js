/*
 *  EMPLOYEE TEAM  (network; no DOM, no employee model)
 *  What Employee Training reads about a player from the game's API, in the
 *  stages its loading runs in. A page with more to load beside a stage
 *  (managers, the Product Picker's totals) starts that alongside; a page
 *  with nothing else just runs them one after another. Either way the same
 *  things are asked for.
 *
 *    player(username)        the player's profile; citizens of The Emerald Accord's
 *                            member countries only
 *    records(ids)            companies' records, and which didn't load
 *    companies(user)         the player's, found first
 *    staff(companies)        each company's roster, estimate, region and
 *                            manager contract
 *    incomeTaxes(user, regions)   the employee tax of every country involved
 *    entries(companies, staff, incomeTax)   the companies as
 *                            EconomySnapshot.teamOf takes them
 *    readToolLog({ fetchPage, fetchPages, toolCodes, … })   the account's tool
 *                            transactions, read to the end over visits
 *    toolLog(userId, { load, save, toolCodes, onProgress })   the same for a
 *                            player, kept by the caller between visits
 *    market({ sample })      prices: the PP value, the game config, the
 *                            game's own prices, manager pay and each
 *                            product's latest trades
 *
 *  Progress goes to a makeSteps().setStep-shaped callback: step 1 the
 *  player, 2 the companies, 3 the employees. The answers are shaped where
 *  the employee model is (EconomySnapshot.teamOf, EmployeeSummary.marketOf,
 *  EmployeeAssignments.toolLogOf).
 */
const EmployeeTeam = (() => {
  const request = (endpoint, input) => trpc(endpoint, input, { retry: true });

  /** The player by name: user.getUserById's answer. */
  async function player(username, step) {
    step(1, 'active', { sub: `Searching for "${username}"` });
    const { user: lite } = await findPlayer(username);
    const user = await request('user.getUserById', { userId: lite._id });
    step(1, 'done', { count: user.username });
    return user;
  }

  /**
   * The records of a player's companies, `ids` as the game lists them:
   * { companies (company.getById's answers), missing (those whose record
   * didn't load: { id, place, of }, the place-th of the `of` companies in the
   * list) }. Throws when none loaded; `whose` companies, for the message.
   */
  async function records(ids, { whose = 'your', onProgress } = {}) {
    const answers = await trpcMany('company.getById', ids.map(companyId => ({ companyId })), { onProgress });
    const found = answers.map(a => a.status === 'fulfilled' && a.value || null);
    const companies = found.filter(Boolean), missing = ids.map((id, i) => ({ id, place: i + 1, of: ids.length })).filter((_, i) => !found[i]);
    if (ids.length && !companies.length) {
      const why = answers.find(a => a.status === 'rejected')?.reason?.message;
      throw new Error(`None of ${whose} companies could be loaded${why ? `: ${why}` : ''}`);
    }
    return { companies, missing };
  }

  /**
   * The player's companies, as records gives them. Disabled ones stay: their
   * employees still need moving out. Throws when they have none.
   */
  async function companies(user, step) {
    step(2, 'active', { sub: 'Fetching company list' });
    const list = await request('company.getCompanies', { userId: user._id, perPage: 100 });
    const ids = list?.items || [];
    if (!ids.length) throw new Error(`"${user.username}" has no companies`);
    const { companies, missing } = await records(ids, { whose: `${user.username}'s`,
      onProgress: (done, total) => step(2, 'active', { sub: 'Loading company details', count: `${done}/${total}` }) });
    const disabled = companies.filter(c => c.disabledAt).length;
    step(2, 'done', { count: `${companies.length - disabled} active${disabled ? ` · ${disabled} disabled` : ''}${missing.length ? ` · ${missing.length} didn't load` : ''}` });
    return { companies, missing };
  }

  /**
   * What is read of each company, asked for together: { rosters, estimates
   * (both by company), regions (those the companies are in), managers (each
   * company's contract: null for none, undefined when it didn't load) }.
   * Step 3 is left active: the caller ticks it off when all it loads
   * beside this is in.
   */
  async function staff(companies, step) {
    step(3, 'active', { sub: 'Loading employees, estimates and managers' });
    const by = companies.map(c => ({ companyId: c._id }));
    const regionIds = [...new Set(companies.map(c => c.region).filter(Boolean))];
    const [rosters, estimates, regions, managers] = await Promise.all([
      trpcManyValues('employee.getCompanyEmployees', by, {
        onProgress: (done, total) => step(3, 'active', { count: `${done}/${total} rosters` }),
      }),
      trpcManyValues('employee.getCompanyEstimate', by),
      trpcManyValues('region.getById', regionIds.map(regionId => ({ regionId }))),
      trpcMany('manager.getByCompanyId', by),
    ]);
    return { rosters, estimates, regions, regionById: Object.fromEntries(regionIds.map((id, i) => [id, regions[i]])),
      managers: managers.map(m => m.status === 'fulfilled' ? m.value || null : undefined) };
  }

  /** The employee tax of the companies' countries and the owner's own: { country id: tax }. */
  async function incomeTaxes(user, regions) {
    const countryIds = [...new Set([...regions.filter(Boolean).map(r => r.country), user.country].filter(Boolean))];
    const taxes = await trpcManyValues('country.getCountryById', countryIds.map(countryId => ({ countryId })));
    return Object.fromEntries(countryIds.map((id, i) => [id, taxes[i]?.taxes?.income]));
  }

  /** The companies as EconomySnapshot.teamOf takes them, each with its estimate. */
  function entries(companies, read, incomeTax) {
    return companies.map((company, i) => ({ company, employees: read.rosters[i], region: read.regionById[company.region] || null,
      incomeTax: incomeTax[read.regionById[company.region]?.country], manager: read.managers[i],
      estimate: read.estimates[i] || null }));
  }

  /* Reads the account's tool rows from its transaction log for toolLogOf, to
   * the end, newest first. `fetchPage(input, { retry })` returns one page
   * ({ items, nextCursor }) of the game's transaction list, retrying failures
   * unless `retry` is false; `saved` is what `save` was last given, or null.
   * Toolbox openings filter by item; dismantling, crafting and item market
   * rows do not, so those are read back to the first opening only: a tool
   * cannot leave before the first one came. Only tool rows are kept:
   * `toolCodes(codes)` says which of a page's item codes are tools, by the
   * employee model's reader wherever the model is (an array or Set of them,
   * or a promise of one).
   * Each query keeps { mark, gap }: every row up to `mark` has been read. A
   * read that stopped leaves `gap` = { cursor, top }: rows from `top` down to
   * the page at `cursor` have been read, those below it down to `mark` not
   * yet. A cursor names a place in the log (a time and a row), so it holds
   * on a later visit: the next read carries on from it, then reads what is
   * newer than `top`. A cursor the game refuses (HTTP 400 or 500) is tried
   * once, then dropped, and the read starts again from the newest.
   * `fetchPages(inputs)`, when given, sends many pages' inputs at once and
   * returns one { status, value | reason } per input, in order; a first read
   * of the second query then reads it in time slices (readInSlices). `save`
   * runs after every page or round; `onProgress(at)` hears how far back the
   * second query has read (the openings take a page or two, and their dates
   * would run backwards). Returns { rows, complete, at (`now`), error, sliceError }:
   * `sliceError` is why a sliced read gave way to the ordinary one. */
  const TOOL_QUERIES = { opened: { transactionType: 'openCase', itemCode: 'toolbox' }, other: { transactionType: ['dismantleItem', 'craftItem', 'itemMarket'] } };
  // Time slices a sliced read starts with (readInSlices).
  const FIRST_SLICES = 24;
  const refused = error => error?.status === 400 || error?.status === 500;
  async function readToolLog({ fetchPage, fetchPages = null, toolCodes, saved = null, save = () => {}, onProgress = () => {}, now = Date.now() }) {
    const text = v => typeof v === 'string';
    // A bare time is a mark saved before reads could carry on.
    const part = p => text(p) ? { mark: p, gap: null } : !p || !text(p.mark) ? { mark: '', gap: null }
      : { mark: p.mark, gap: text(p.gap?.cursor) && text(p.gap?.top) ? { cursor: p.gap.cursor, top: p.gap.top } : null };
    const rows = new Map((Array.isArray(saved?.rows) ? saved.rows : []).filter(x => text(x?._id) && text(x.createdAt)).map(x => [x._id, x]));
    const state = { opened: part(saved?.opened), other: part(saved?.other) };
    const store = () => save({ rows: [...rows.values()], opened: state.opened, other: state.other });
    const slim = x => ({ _id: x._id, transactionType: x.transactionType, sellerId: x.sellerId, buyerId: x.buyerId, createdAt: x.createdAt,
      item: { _id: x.item?._id, code: x.item?.code, skills: { production: x.item?.skills?.production } } });
    // Keeps the tool rows of `items` from `until` on, once toolCodes has
    // said which of their item codes are tools.
    const keep = async (items, until) => {
      const fresh = items.filter(x => x.createdAt >= until);
      const codes = [...new Set(fresh.map(x => x.item?.code).filter(text))];
      const tools = new Set(codes.length ? await toolCodes(codes) : []);
      for (const x of fresh) if (tools.has(x.item?.code)) rows.set(x._id, slim(x));
    };
    // Pages from `cursor` (the newest without one) down to `until`,
    // inclusive: a row in the same millisecond as `until` may not have been
    // read yet, and a row read twice is kept once. `step(items, next)` after
    // each page; `next` is null at the end. A saved cursor's first page is
    // tried once: a refusal throws at once, and anything else is retried as usual.
    async function down(input, cursor, until, step, progress) {
      for (let first = true; ; first = false) {
        const ask = { ...input, ...(cursor ? { cursor } : {}) };
        const page = first && cursor ? await fetchPage(ask, { retry: false }).catch(error => {
          if (refused(error)) throw error;
          return fetchPage(ask);
        }) : await fetchPage(ask);
        const items = Array.isArray(page?.items) ? page.items.filter(x => text(x?._id) && text(x.createdAt)) : [];
        await keep(items, until);
        const last = items.at(-1)?.createdAt;
        if (last && progress) onProgress(last > until ? last : until);
        cursor = page?.nextCursor;
        const end = !text(cursor) || !cursor || !items.length || last < until;
        step(items, end ? null : cursor);
        if (end) return;
      }
    }
    async function read(name, floor) {
      const s = state[name], input = TOOL_QUERIES[name], progress = name === 'other';
      const until = () => s.mark > floor ? s.mark : floor;
      if (s.gap) {
        try {
          await down(input, s.gap.cursor, until(), (_, next) => {
            if (next) s.gap.cursor = next; else { s.mark = s.gap.top; s.gap = null; }
            store();
          }, progress);
        } catch (error) {
          // The game refused the saved cursor: reading from the newest covers the gap too.
          if (!refused(error)) throw error;
          s.gap = null;
          store();
        }
      }
      let top = null;
      await down(input, null, until(), (items, next) => {
        top ??= items[0]?.createdAt ?? null;
        if (next) s.gap = { cursor: next, top };
        else { s.gap = null; s.mark = [s.mark, top || '', floor].sort().at(-1); }
        store();
      }, progress);
    }
    try {
      await read('opened', '');
      const first = [...rows.values()].filter(x => x.transactionType === 'openCase').map(x => x.createdAt).sort()[0];
      let sliceError = null;
      if (first) {
        const other = state.other;
        const low = Date.parse(first), high = Math.max(now, low + 1);
        const edges = Array.from({ length: FIRST_SLICES + 1 }, (_, k) => Math.round(high - (high - low) * k / FIRST_SLICES));
        const sliced = fetchPages && !other.mark && !other.gap && await readInSlices({ fetchPages, input: TOOL_QUERIES.other, edges, keep: items => keep(items, first), onProgress, onRound: store })
          .then(top => { other.mark = top && top > first ? top : first; store(); return true; },
            // Made-up cursors refused, a page out of order or a round that
            // failed: the ordinary read covers the whole range again.
            error => { sliceError = error; return false; });
        if (!sliced) await read('other', first);
      }
      return { rows: [...rows.values()], complete: true, at: now, error: null, sliceError };
    } catch (error) {
      return { rows: [...rows.values()], complete: false, at: now, error, sliceError: null };
    }
  }

  /**
   * The prices as the game has them now: { config, ppValue, gameValues,
   * wageStats, trades: { product: its latest `sample` trades }, at: when
   * they were read }. `sample` is EmployeeCore.PRICE_TRADES.sample.
   */
  async function market({ sample }) {
    const [ppValue, config, gameValues, wageStats] = await Promise.all([
      trpc('gameStat.getPpMoneyValue', null, { retry: true }),
      trpc('gameConfig.getGameConfig', {}, { retry: true }),
      trpc('gameStat.getPpMoneyValueByItem', null, { retry: true }).catch(() => null),
      trpc('managerOffer.getWageStats', {}, { retry: true }).catch(() => null),
    ]);
    const items = config?.items || {};
    const codes = Object.keys(items).filter(c => items[c]?.productionPoints);
    const pages = await trpcManyValues('transaction.getPaginatedTransactions', codes.map(itemCode => ({
      transactionType: 'trading', itemCode, limit: sample,
    })));
    return { config, ppValue, gameValues, wageStats, trades: Object.fromEntries(codes.map((code, i) => [code, pages[i]?.items])), at: Date.now() };
  }

  /**
   * A player's tool transactions (readToolLog's answer), carried on from what
   * an earlier visit read: `load(key)` gives the text kept under a key, or
   * null, and `save(key, text)` keeps it.
   */
  async function toolLog(userId, { load, save, toolCodes, onProgress }) {
    const LIST = 'transaction.getPaginatedTransactions', key = `tr-tool-log-v1:${userId}`;
    let saved = null;
    try { saved = JSON.parse(load(key) || 'null'); } catch { /* unreadable: start again */ }
    const log = await readToolLog({ saved, toolCodes, onProgress,
      fetchPage: (input, { retry = true } = {}) => trpc(LIST, { userId, limit: 100, ...input }, { retry }),
      // A first read in time slices: one batch a round, no retries (a failed round reads page by page instead).
      fetchPages: inputs => trpcMany(LIST, inputs.map(input => ({ userId, ...input })), { retry: false }),
      save: state => { try { save(key, JSON.stringify(state)); } catch { /* storage blocked */ } } });
    if (log.sliceError) console.warn('[tool history] read page by page after a sliced read failed', log.sliceError);
    if (log.error) console.warn('[tool history] stopped part-way', log.error);
    return log;
  }

  return { player, records, companies, staff, incomeTaxes, entries, readToolLog, toolLog, market };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = EmployeeTeam;
