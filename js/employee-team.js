/*
 *  EMPLOYEE TEAM  (network; no DOM, no employee model)
 *  What Employee Training reads about a player from the game's API, in the
 *  stages its loading runs in. A page with more to load beside a stage
 *  (managers, the Product Picker's totals) starts that alongside; a page
 *  with nothing else just runs them one after another. Either way the same
 *  things are asked for.
 *
 *    player(username)        the player's profile; Irish citizens only
 *    companies(user)         their companies' records
 *    staff(companies)        each company's roster, estimate, region and
 *                            manager contract
 *    incomeTaxes(user, regions)   the employee tax of every country involved
 *    entries(companies, staff, incomeTax)   the companies as
 *                            EconomySnapshot.teamOf takes them
 *    readToolLog({ fetchPage, fetchPages, toolCodes, … })   the account's tool
 *                            transactions, read to the end over visits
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
  async function player(username, step = () => {}) {
    step(1, 'active', { sub: `Searching for "${username}"` });
    const lite = await resolveUsername(username);
    if (!lite) throw new Error(`No War Era user found with username "${username}".`);
    enforceIrishOnly(lite.country, lite.username);
    const user = await request('user.getUserById', { userId: lite._id });
    step(1, 'done', { count: user.username });
    return user;
  }

  /** The player's companies (company.getById). Disabled ones stay: their employees still need moving out. */
  async function companies(user, step = () => {}) {
    step(2, 'active', { sub: 'Fetching company list' });
    const list = await request('company.getCompanies', { userId: user._id, perPage: 100 });
    const ids = list?.items || [];
    if (!ids.length) throw new Error(`"${user.username}" has no companies`);
    const found = (await trpcManyValues('company.getById', ids.map(companyId => ({ companyId })), {
      onProgress: (done, total) => step(2, 'active', { sub: 'Loading company details', count: `${done}/${total}` }),
    })).filter(Boolean);
    const disabled = found.filter(c => c.disabledAt).length;
    step(2, 'done', { count: `${found.length - disabled} active${disabled ? ` · ${disabled} disabled` : ''}` });
    return found;
  }

  /**
   * What is read of each company, asked for together: { rosters, estimates
   * (both by company), regions (those the companies are in), managers (each
   * company's contract: null for none, undefined when it didn't load) }.
   * Step 3 is left active: the caller ticks it off when all it loads
   * beside this is in.
   */
  async function staff(companies, step = () => {}) {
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
      managers: managers.map(m => m?.status === 'fulfilled' ? m.value || null : undefined) };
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
   * of the second query then reads it in time slices (slicedRead). `save`
   * runs after every page or round; `onProgress(at)` hears how far back the
   * second query has read (the openings take a page or two, and their dates
   * would run backwards). Returns { rows, complete, error, sliceError }:
   * `sliceError` is why a sliced read gave way to the ordinary one. */
  const TOOL_QUERIES = { opened: { transactionType: 'openCase', itemCode: 'toolbox' }, other: { transactionType: ['dismantleItem', 'craftItem', 'itemMarket'] } };
  // The sliced read: slices at the start, slices at most in one round, rounds
  // that may cut slices again, and rows a page (the game's most).
  const SLICES = { first: 24, perRound: 100, cutRounds: 12, limit: 100 };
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
        const sliced = fetchPages && !other.mark && !other.gap && await slicedRead({ fetchPages, input: TOOL_QUERIES.other, floor: first, now, keep, onProgress, onRound: store })
          .then(mark => { other.mark = mark; store(); return true; },
            // Made-up cursors refused, a page out of order or a round that
            // failed: the ordinary read covers the whole range again.
            error => { sliceError = error; return false; });
        if (!sliced) await read('other', first);
      }
      return { rows: [...rows.values()], complete: true, error: null, sliceError };
    } catch (error) {
      return { rows: [...rows.values()], complete: false, error, sliceError: null };
    }
  }

  // The game's cursor for a place in its transaction list: the rows after
  // (time, ID) in its order, newest first. The format is the game's own and
  // undocumented, so a read that makes its own cursors must be able to do
  // without them.
  const LOWEST_ID = '0'.repeat(24);
  const cursorAt = ms => 'v2.' + btoa(JSON.stringify([{ t: 'date', v: new Date(ms).toISOString() }, { t: 'str', v: LOWEST_ID }]))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

  /* Reads a query of the transaction list from now down to `floor` (a time,
   * inclusive) from many places at once: a first read that would otherwise
   * take one page after another. The range is cut into time slices. Each
   * starts at a cursor made for its upper edge (the newest slice at the
   * newest row) and follows the game's cursors from there; every round asks
   * for each open slice's next page in one batch. A slice keeps the rows at
   * or after its lower edge and the slice below starts strictly before it,
   * so slices meet with no row missed, and rows in one millisecond stay
   * together in the upper slice. A slice whose page came back full is cut
   * again below that page. Rows come in bursts (hundreds of dismantles in a
   * minute), so the pieces double in length going down: the first as long as
   * the page took, where the burst most likely goes on, the last ones long,
   * where it has most likely ended. A burst that goes on is cut again the
   * next round. Pieces stop at as many as the rest would fill at the page's
   * density, and at SLICES.perRound slices a round. After SLICES.cutRounds
   * rounds no slice is cut again, and the open ones page on.
   * `keep(rows, floor)` hears every round's rows, and is awaited; `onRound()` runs after each round;
   * `onProgress(at)` hears the time down to which every row is read.
   * Returns the newest row's time (`floor` without one). Throws when a page
   * fails, or is not in the list's order below where its slice stood. */
  async function slicedRead({ fetchPages, input, floor, now, keep, onProgress = () => {}, onRound = () => {} }) {
    const iso = ms => new Date(ms).toISOString();
    const outOfOrder = () => Object.assign(new Error('A page of the transaction list came back out of order'), { outOfOrder: true });
    // Times from `hi` down to `lo` in `n` even steps, in whole milliseconds, each once.
    const cuts = (hi, lo, n) => [...new Set(Array.from({ length: n + 1 }, (_, k) => Math.round(hi - (hi - lo) * k / n)))];
    const low = Date.parse(floor), start = cuts(Math.max(now, low + 1), low, SLICES.first);
    // `after`: the place the slice stands, [ms, ID]; its next rows sort strictly below it.
    let open = start.slice(0, -1).map((hi, k) => ({ cursor: k ? cursorAt(hi) : null, after: k ? [hi, LOWEST_ID] : null, until: start[k + 1] }));
    let top = null;
    for (let round = 1; open.length; round++) {
      const got = await fetchPages(open.map(s => ({ ...input, limit: SLICES.limit, ...(s.cursor ? { cursor: s.cursor } : {}) })));
      if (!Array.isArray(got) || got.length !== open.length) throw outOfOrder();
      const next = [], seen = [];
      open.forEach((s, i) => {
        const r = got[i];
        if (r?.status !== 'fulfilled') throw r?.reason ?? new Error('A page of the transaction list failed');
        const items = r.value?.items, cursor = r.value?.nextCursor;
        if (!Array.isArray(items) || (cursor != null && typeof cursor !== 'string')) throw outOfOrder();
        let after = s.after;
        for (const x of items) {
          const ms = typeof x?.createdAt === 'string' ? Date.parse(x.createdAt) : NaN;
          if (typeof x?._id !== 'string' || !Number.isFinite(ms)) throw outOfOrder();
          if (after && !(ms < after[0] || (ms === after[0] && x._id < after[1]))) throw outOfOrder();
          after = [ms, x._id];
          seen.push(x);
        }
        if (!s.cursor && round === 1) top = items[0]?.createdAt ?? null;
        const last = items.at(-1);
        const lastMs = after?.[0], untilMs = s.until;
        if (!cursor || !last || lastMs < untilMs) return;
        // The page's length in time, and the pages the rest would take at its density.
        const span = Math.max(1, Date.parse(items[0].createdAt) - lastMs);
        const left = open.length - i, want = Math.ceil((lastMs - untilMs) / span * items.length / SLICES.limit);
        const room = round > SLICES.cutRounds ? 0 : Math.max(0, Math.min(want - 1, Math.floor((SLICES.perRound - next.length - left) / left)));
        // Edges from the page down: span, 2 x span, 4 x span ..., the last piece takes what is left.
        const edges = [lastMs];
        for (let w = span; edges.length <= room && edges.at(-1) - w > untilMs; w *= 2) edges.push(edges.at(-1) - w);
        edges.push(untilMs);
        next.push({ cursor, after, until: edges[1] });
        for (let k = 1; k < edges.length - 1; k++) next.push({ cursor: cursorAt(edges[k]), after: [edges[k], LOWEST_ID], until: edges[k + 1] });
      });
      await keep(seen, floor);
      open = next;
      onRound();
      // Every row above the newest place an open slice stands has been read.
      onProgress(iso(open.reduce((a, s) => s.after && s.after[0] > a ? s.after[0] : a, low)));
    }
    return top && top > floor ? top : floor;
  }

  /**
   * The prices as the game has them now: { config, ppValue, gameValues,
   * wageStats, trades: { product: its latest `sample` trades }, at: when
   * they were read }. `sample` is EmployeeCore.PRICE_TRADES.sample.
   */
  async function market({ sample }) {
    const [ppValue, config, gameValues, wageStats] = await Promise.all([
      trpc('gameStat.getPpMoneyValue', null, { retry: true, fresh: true }),
      trpc('gameConfig.getGameConfig', {}, { retry: true, fresh: true }),
      trpc('gameStat.getPpMoneyValueByItem', null, { retry: true, fresh: true }).catch(() => null),
      trpc('managerOffer.getWageStats', {}, { retry: true, fresh: true }).catch(() => null),
    ]);
    const items = config?.items || {};
    const codes = Object.keys(items).filter(c => items[c]?.productionPoints);
    const traded = codes;
    const pages = await trpcManyValues('transaction.getPaginatedTransactions', traded.map(itemCode => ({
      transactionType: 'trading', itemCode, limit: sample,
    })), { fresh: true });
    return { config, ppValue, gameValues, wageStats, trades: Object.fromEntries(traded.map((code, i) => [code, pages[i]?.items])), at: Date.now() };
  }

  return { player, companies, staff, incomeTaxes, entries, readToolLog, market };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = EmployeeTeam;
