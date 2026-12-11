/* Tools from the game, and the advisory workforce planner. No game mutations. */
const EmployeeAssignments = (() => {
  const EP = typeof module !== 'undefined' ? require('./employee-planner.js') : EmployeePlanner;
  const EC = typeof module !== 'undefined' ? require('./employee-core.js') : EmployeeCore;
  const EM = typeof module !== 'undefined' ? require('./employee-model.js') : EmployeeModel;
  const Economy = typeof module !== 'undefined' ? require('./economy-core.js') : EconomyCore;
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const title = code => EC.TRAIT[code]?.name || code;
  const finite = value => Number.isFinite(value) ? value : null;
  const hoursUntil = (date, now) => date ? Math.max(0, (Date.parse(date) - now) / 36e5) : Infinity;
  // The sum of Luck the game reports at no less than 1: their own, and the
  // flat Luck of their traits and coworkers (Lucky Charm, Jinx, Gambler,
  // Burnout). The model reads it at no less than 1 after any change, so a
  // gain after a Jinx counts only what it lifts above 1.
  const luckSum = luck => {
    if (!luck) return undefined;
    const sum = (luck.contributions || []).reduce((s, c) => c.percent ? s : s + c.delta, luck.base + luck.trained);
    return Number.isFinite(sum) ? sum : luck.total;
  };
  // The game names a tool after its tier, the last digit of its item code
  // (`pickaxe3` is a Forge Hammer), coloured by the tier's rarity, and draws
  // one hammer per tier. Null for a code without a tier.
  const TOOL_TIERS = [['Cracked Hammer', 'common'], ["Blacksmith's Hammer", 'uncommon'], ['Forge Hammer', 'rare'],
    ['Anvilbreaker', 'epic'], ['Molten Maul', 'legendary'], ['Starforge Hammer', 'mythic']];
  const toolTier = code => { const n = Number(/^[a-z]+([1-6])$/i.exec(code || '')?.[1]); return EM.toolTypeOfCode(code) && n ? n : null; };
  // A tool's name from its tier ("Forge Hammer"), or `plain` without one;
  // its label adds the bonus as plain text: "Forge Hammer +15%".
  const tierName = (t, plain = 'Hammer') => TOOL_TIERS[t.tier - 1]?.[0] || plain;
  const toolLabel = t => `${tierName(t)} +${Math.round(Number(t.bonus) || 0)}%`;
  // 'career' values changes until the last planned employee retires.
  const HORIZONS = ['career', '30', '14', '7'];
  // Trainings a day's energy pays for, at 10 energy each: what the bar
  // regenerates in 24 hours (set by the Energy skill), or a full bar when the
  // rate isn't known. Null with no energy reading.
  function dailyTrainings(team) {
    const regen = team?.energyBar?.regen;
    if (regen > 0) return Math.max(1, Math.floor(regen * 24 / 10));
    return team?.energy ? Math.max(1, Math.floor(team.energy / 10)) : null;
  }
  // The game shows a tool's capacity left as a percentage; a new tool lasts
  // 500 working hours (the model's CFG.toolDurability over
  // CFG.toolWearPerHour). Inputs are percentages, saved and planned as hours.
  const TOOL_HOURS = 500;
  const toHours = pct => String(pct ?? '').trim() === '' ? '' : String(Number(pct) * TOOL_HOURS / 100);
  const toPct = hours => String(hours ?? '').trim() === '' ? '' : String(Math.round(Number(hours) / TOOL_HOURS * 1e4) / 100);
  const ITEM_ID = /^[\w-]{1,64}$/;
  // seenEquipped: by game item ID, each tool's capacity when last seen
  // equipped, which it keeps once unequipped. gone: spares marked as no longer
  // owned, for losses the transaction log does not show.
  // minMax: hidden, no UI yet. True turns off the planner's minimum gain
  // (EmployeeModel.CHURN) and recommends the pure maximum. To turn it on,
  // edit the saved settings in the browser console, then reload:
  //   k = Object.keys(localStorage).find(k => k.startsWith('tr-assignments-v1:'));
  //   localStorage[k] = JSON.stringify({ ...JSON.parse(localStorage[k]), minMax: true })
  const defaults = () => ({ horizon: 'career', equippedHours: {}, pinned: [], seenEquipped: {}, gone: [], minMax: false });

  /* Saved settings are untrusted: rebuild them field by field and say what
   * was dropped, rather than failing later on a malformed value. */
  function sanitize(raw) {
    const settings = defaults(), notices = [];
    if (raw == null) return { settings, notices };
    if (typeof raw !== 'object' || Array.isArray(raw)) return { settings, notices: ['Saved planner inputs were unreadable and have been reset.'] };
    // A saved `days` predates horizons; it was almost always the old default, so careers replace it.
    if (raw.horizon !== undefined) {
      if (HORIZONS.includes(String(raw.horizon))) settings.horizon = String(raw.horizon);
      else notices.push('The saved horizon was invalid and has been reset to careers.');
    }
    // Spare tools were typed in before they came from the transaction log.
    if (Array.isArray(raw.inventory) && raw.inventory.length) notices.push('Spare tools now come from your toolbox history, so the tools entered by hand were removed.');
    if (raw.minMax === true) settings.minMax = true;
    const object = v => v && typeof v === 'object' && !Array.isArray(v);
    if (object(raw.equippedHours)) {
      for (const [id, v] of Object.entries(raw.equippedHours)) {
        const n = Number(v);
        if (v !== '' && v !== null && Number.isFinite(n) && n >= 0 && n <= TOOL_HOURS) settings.equippedHours[id] = String(n);
      }
    }
    if (object(raw.seenEquipped)) {
      for (const [id, t] of Object.entries(raw.seenEquipped)) {
        if (!ITEM_ID.test(id) || !object(t) || !Number.isFinite(t.hours) || t.hours < 0 || t.hours > TOOL_HOURS) continue;
        settings.seenEquipped[id] = { hours: t.hours, at: Number.isFinite(t.at) ? t.at : 0,
          holder: typeof t.holder === 'string' ? t.holder.slice(0, 60) : '', company: typeof t.company === 'string' ? t.company.slice(0, 64) : '' };
      }
    }
    // Marks are added at the end: the newest 500 are kept.
    if (Array.isArray(raw.gone)) settings.gone = [...new Set(raw.gone.filter(id => typeof id === 'string' && ITEM_ID.test(id)))].slice(-500);
    if (Array.isArray(raw.pinned)) settings.pinned = [...new Set(raw.pinned.filter(id => typeof id === 'string' && id.length <= 64))];
    return { settings, notices };
  }

  // Per-field problems, keyed by input ID.
  function fieldErrors(settings, equippedIds = []) {
    const errors = [];
    for (const id of equippedIds) {
      const v = settings.equippedHours[id], hours = String(v ?? '').trim() === '' ? NaN : Number(v);
      if (v !== undefined && !(hours >= 0 && hours <= TOOL_HOURS)) errors.push([`plan-equipped-${id}`, 'Enter the capacity left, from 0 to 100 %.']);
    }
    return errors;
  }

  const activeOf = entry => entry.employees.filter(e => !e.leftAt);
  const unloadedOf = team => new Set(team.companies.filter(x => x.rosterMissing).map(x => x.company._id));

  /* The transaction log lists each tool an account gets (toolbox openings,
   * crafting, item market buys) and loses (dismantling, item market sales),
   * with the game item ID its employees later show. Rows may come in any
   * order. Returns the tools still owned: [{ id, type, bonus, at, how }]. */
  function toolLogOf(userId, rows) {
    const owned = new Map();
    const sorted = rows.filter(x => x && typeof x === 'object' && Number.isFinite(Date.parse(x.createdAt)))
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    for (const x of sorted) {
      const item = x.item, type = EM.toolTypeOfCode(item?.code);
      if (!type || typeof item._id !== 'string' || !ITEM_ID.test(item._id)) continue;
      const kind = x.transactionType;
      if (kind === 'dismantleItem' || (kind === 'itemMarket' && x.sellerId === userId && x.buyerId !== userId)) owned.delete(item._id);
      else if (['openCase', 'craftItem', 'itemMarket'].includes(kind)) {
        owned.set(item._id, { id: item._id, type, tier: toolTier(item.code), bonus: Number(item.skills?.production) || 0, at: x.createdAt,
          how: kind === 'openCase' ? 'toolbox' : kind === 'craftItem' ? 'crafted' : 'bought' });
      }
    }
    return [...owned.values()];
  }

  /* Reads the account's tool rows from its transaction log for toolLogOf, to
   * the end, newest first. `fetchPage(input, { retry })` returns one page
   * ({ items, nextCursor }) of the game's transaction list, retrying failures
   * unless `retry` is false; `saved` is what `save` was last given, or null.
   * Toolbox openings filter by item; dismantling, crafting and item market
   * rows do not, so those are read back to the first opening only: a tool
   * cannot leave before the first one came. Only tool rows are kept.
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
  async function readToolLog({ fetchPage, fetchPages = null, saved = null, save = () => {}, onProgress = () => {}, now = Date.now() }) {
    const text = v => typeof v === 'string';
    // A bare time is a mark saved before reads could carry on.
    const part = p => text(p) ? { mark: p, gap: null } : !p || !text(p.mark) ? { mark: '', gap: null }
      : { mark: p.mark, gap: text(p.gap?.cursor) && text(p.gap?.top) ? { cursor: p.gap.cursor, top: p.gap.top } : null };
    const rows = new Map((Array.isArray(saved?.rows) ? saved.rows : []).filter(x => text(x?._id) && text(x.createdAt)).map(x => [x._id, x]));
    const state = { opened: part(saved?.opened), other: part(saved?.other) };
    const store = () => save({ rows: [...rows.values()], opened: state.opened, other: state.other });
    const slim = x => ({ _id: x._id, transactionType: x.transactionType, sellerId: x.sellerId, buyerId: x.buyerId, createdAt: x.createdAt,
      item: { _id: x.item?._id, code: x.item?.code, skills: { production: x.item?.skills?.production } } });
    const keep = (x, until) => { if (x.createdAt >= until && EM.toolTypeOfCode(x.item?.code)) rows.set(x._id, slim(x)); };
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
        for (const x of items) keep(x, until);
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
   * `keep(row, floor)` hears every row; `onRound()` runs after each round;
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
      const next = [];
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
          keep(x, floor);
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
      open = next;
      onRound();
      // Every row above the newest place an open slice stands has been read.
      onProgress(iso(open.reduce((a, s) => s.after && s.after[0] > a ? s.after[0] : a, low)));
    }
    return top && top > floor ? top : floor;
  }

  /* Spare tools: those the account owns, less the ones equipped now and those
   * marked gone. A tool last seen equipped in a company whose roster did not
   * load is taken as still there. Capacity left is the last reading while
   * equipped; a tool never seen equipped is taken as new. Spent tools are left out. */
  function sparesOf(owned, equippedIds, settings, unloaded = new Set()) {
    if (!owned) return [];
    const skip = new Set([...equippedIds, ...settings.gone]);
    return owned.filter(t => !skip.has(t.id) && !unloaded.has(settings.seenEquipped[t.id]?.company)).map(t => {
      const seen = settings.seenEquipped[t.id] || null;
      return { ...t, hours: seen ? seen.hours : TOOL_HOURS, seen };
    }).filter(t => t.hours > 0);
  }

  /* Records each equipped tool's capacity, so it is known once unequipped.
   * An unchanged reading keeps its time. With the full list of owned tools,
   * readings for tools no longer owned are dropped. */
  function observeEquipped(seen, equipped, owned = null, now = Date.now()) {
    const next = { ...seen };
    for (const t of equipped) {
      const old = next[t.id];
      if (old?.hours === t.hours && old.holder === t.holder && old.company === t.company) continue;
      next[t.id] = { hours: t.hours, at: now, holder: t.holder, company: t.company };
    }
    if (owned) {
      const keep = new Set([...owned.map(t => t.id), ...equipped.map(t => t.id)]);
      for (const id of Object.keys(next)) if (!keep.has(id)) delete next[id];
    }
    return next;
  }
  const equippedToolIds = team => team.companies.flatMap(activeOf).filter(e => e.toolItem?._id).map(e => e.toolItem._id);
  // team.toolLog: { owned, complete } from the page's load, or null when it failed.
  const sparesFor = (team, settings) => sparesOf(team.toolLog?.owned || null, equippedToolIds(team), settings, unloadedOf(team));
  // A happiness or bonus contribution from one of the employee's own traits.
  const ownTrait = c => !!c.code || c.reason === 'trait' || c.source === 'trait' || !!EC.TRAIT[c.source];
  // Happiness points an employee loses, averaged over
  // their working life. A temporary loss (one with `until`, like an event's
  // −10 for 3 days) counts for the share of that life it lasts; with
  // `lasting`, only the losses that don't expire count.
  // `shared` leaves out the employee's own traits' losses (Homesick…).
  function lifeLoss(x, { lasting = false, shared = false, now = Date.now() } = {}) {
    const hours = Math.max(1, EC.workingDays(x) * 24);
    return (x.happinessBreakdown?.contributions || []).reduce((a, c) => {
      if (!(c.delta < 0) || shared && ownTrait(c)) return a;
      if (!c.until) return a - c.delta;
      const left = Math.max(0, (Date.parse(c.until) - now) / 36e5);
      return lasting || !Number.isFinite(left) ? a : a - c.delta * Math.min(1, left / hours);
    }, 0);
  }
  // Remaining working days from the API, or age for manually supplied employees.
  const careerDays = employees => Math.min(47, Math.max(1, ...employees.map(EC.workingDays).filter(Number.isFinite).map(Math.ceil)));
  // What one more toolbox is worth to a snapshot's workforce, in money (the
  // model's toolboxValue). A snapshot the model can't read counts none: the
  // plan made from it says what is wrong.
  function toolboxValueOf(s) {
    let h = null;
    try {
      h = new EM.api.Snapshot(s);
      const value = EM.api.toolboxValue(h);
      return value > 0 && Number.isFinite(value) ? value : 0;
    } catch { return 0; } finally { h?.free(); }
  }

  // What a Recruiter's scouted Recruit adds to filling a slot in one
  // company setting, in PP: Recruit, then Reroll all until a hand clears the
  // bar, each reroll at `price` (PP, what 10 energy earns elsewhere), the
  // scouted hand rolled with more Management. Without a price, a hand taken
  // as dealt. Kept by setting and price, since companies share them and a
  // snapshot is taken often.
  const scoutValues = new Map();
  function scoutValueOf(groups, price) {
    const key = JSON.stringify([groups, price]);
    if (!scoutValues.has(key)) {
      if (scoutValues.size >= 200) scoutValues.clear();
      const set = price > 0 ? EC.freshSetValue(groups, { slots: 3, rate: 'reroll', alt: price }) : EC.freshSetValue(groups, { slots: 3, rate: 'slot' });
      scoutValues.set(key, Math.max(0, set.scout(price > 0 ? [price] : null)));
    }
    return scoutValues.get(key);
  }
  // What 10 energy earns on self-work, in PP, from the team's projected
  // self-work; null when it isn't known.
  function selfWorkPrice(team, market) {
    const s = team?.totalProfit?.projectedSelfWork;
    return s?.actions > 0 && s.cost > 0 && market?.ppValue > 0 ? s.profit / s.actions * 10 / s.cost / market.ppValue : null;
  }

  function snapshotOf(team, market, settings, now = Date.now()) {
    if (!team || !market?.ppValue) return { errors: ['Load your employees and product prices first.'] };
    const errors = [];
    const missing = (entry, active) => {
      const { company: c, region } = entry, p = market.list.find(p => p.code === c.itemCode), out = [];
      if (entry.rosterMissing) out.push('its employee list did not load');
      else if (!active.length) out.push('it has no active employees, so its production bonus cannot be checked against the game');
      if (!region?.country || !region?.initialCountry) out.push('its region did not load');
      if (!p) out.push('its product has no current price');
      if (!market.types?.[c.itemCode]) out.push('its product type is unknown');
      if (!Number.isFinite(entry.incomeTax)) out.push('its employee tax did not load');
      return out;
    };
    const excluded = new Map();
    const companies = team.companies.map(entry => {
      const { company: c, region } = entry, active = activeOf(entry);
      const p = market.list.find(p => p.code === c.itemCode);
      // Management, manager and core-region bonuses, as an active employee gets them.
      const known = active.find(e => Array.isArray(e.productionBonus?.contributions))?.productionBonus.contributions;
      // A disabled company produces nothing: its employees can only move out.
      const disabled = !!c.disabledAt || active.some(e => e.companyDisabled);
      const bonus = known ? known.filter(x => ['management', 'manager', 'coreRegion'].includes(x.source)).reduce((n, x) => n + x.percent, 0) : disabled ? 0 : null;
      // The happiness employee tax takes, as an active employee reports it; the
      const taxed = active.flatMap(e => e.happinessBreakdown?.contributions || []).find(x => x.reason === 'incomeTax');
      // model's rule for the tax otherwise: the region's, or the owner's own
      // country's when the region's didn't load.
      const tax = Number.isFinite(entry.incomeTax) ? entry.incomeTax : team.homeIncomeTax;
      const taxLoss = taxed ? -taxed.delta : Number.isFinite(tax) ? EM.api.taxHappinessLoss(tax) : null;
      const reasons = missing(entry, active);
      if (active.length && !known && !disabled) reasons.push('its production bonus did not load');
      if (reasons.length) excluded.set(c._id, reasons);
      return { id: c._id, name: c.name || c.itemCode, product: c.itemCode, type: market.types?.[c.itemCode], margin: p?.perPP, disabled,
        engineDailyProd: Economy.engineDailyProd(market.engineLevels, c.activeUpgradeLevels?.automatedEngine),
        engineBonus: entry.engineBonus || 0,
        bonus, tax: entry.incomeTax, taxLoss, country: region?.country, coreCountry: region?.initialCountry,
        storage: c.activeUpgradeLevels?.storage ?? 0, full: !!c.isFull, capacity: c.activeUpgradeLevels?.breakRoom ?? 1,
        // The manager's bonus, which a company without employees gets.
        managerPct: entry.managerPct ?? 0 };
    });
    const pinned = new Set(settings.pinned);
    const employees = team.companies.flatMap(entry => activeOf(entry).map(e => {
      const company = entry.company;
      const currentSpec = e.productionBonus?.contributions?.find(c => c.source === 'specialization')?.percent ?? 0;
      const tenure = Math.max(0, (now - Date.parse(e.lastMovedAt || e.createdAt)) / 864e5);
      const external = (e.happinessBreakdown?.contributions || []).filter(h => !h.code && !['responsibility', 'incomeTax', 'storageFull', 'comicCoworker', 'bullyCoworker', 'trait'].includes(h.reason));
      const tool = e.toolItem;
      const saved = Number(settings.equippedHours[e._id]);
      const equipped = tool ? { id: `equipped:${e._id}`, holder: e._id, name: `${e.name}'s equipped tool`, type: EM.toolTypeOfCode(tool.code),
        bonus: e.toolStatus?.rolledPercent ?? tool.skills?.production,
        hours: settings.equippedHours[e._id] !== undefined && Number.isFinite(saved) ? saved : Math.max(0, tool.state / (tool.maxState || 100) * 500) } : null;
      const reasons = [];
      if (![e.base?.production, e.base?.responsibility, e.breakdown?.production?.total, e.breakdown?.responsibility?.total,
        e.productionBonus?.total, e.happinessBreakdown?.value, e.estimate?.production, e.age, e.wage].every(Number.isFinite) || !e.nationality || !Number.isFinite(tenure)) reasons.push(`${e.name}'s current stats did not load`);
      if (e.eventModifiers?.some(event => event.kind === 'away' && hoursUntil(event.until, now) > 0)) reasons.push(`${e.name} is away for now, and the planner can't forecast absences`);
      if (!e.specializations) reasons.push(`${e.name}'s saved specializations did not load`);
      if (reasons.length) excluded.set(company._id, [...(excluded.get(company._id) || []), ...reasons]);
      const traitProduction = EC.ownTraitProduction(e);
      const paid = EC.paidProduction({ production: e.base?.production || 0, traitProduction });
      return { id: e._id, name: e.name, company: company._id, age: e.age, retireInDays: e.retireInDays, locked: pinned.has(e._id),
        production: e.base?.production, traitProduction, responsibility: e.base?.responsibility, luck: e.base?.luck ?? 0, trainingBaseLuck: e.base?.luck ?? 0, trainingLuck: luckSum(e.breakdown?.luck),
        potentialMax: e.potentialMax, potentialLeft: Math.max(0, (e.potentialMax || 0) - (e.potential || 0)), wage: e.wage, negotiationExpectation: e.wageExpectation,
        climberRaise: e.traits?.some(t => t.code === 'climber') ? paid / 4 * market.ppValue * 0.02
          * (e.traits.some(t => t.code === 'greedy') ? 1.2 : e.traits.some(t => t.code === 'modest') ? 0.85 : 1) : 0,
        gender: e.gender, nationality: e.nationality, traits: e.traits || [], specializations: { ...e.specializations, [company.itemCode]: currentSpec },
        tenure, employedDays: Math.max(0, (now - Date.parse(e.createdAt)) / 864e5),
        moveAgeHours: e.lastMovedAt ? Math.max(0, (now - Date.parse(e.lastMovedAt)) / 36e5) : Infinity,
        // What the training cards keep on them: Health kick's years, Study
        // buddy's points from coworkers, Double down's boost (on them, or on
        // the hand it was dealt), and a Long contract's days left.
        healthKickYears: e.healthKickYears || 0, studyBuddyGain: e.studyBuddyGain || 0,
        trainingBoost: !!(e.trainingBoost || e.pendingTraining?.boosted),
        contractDays: e.contractUntil ? Math.max(0, (Date.parse(e.contractUntil) - now) / 864e5) || 0 : 0,
        productionEvents: (e.productionBonus?.contributions || []).filter(x => x.source === 'event')
          .map(x => ({ delta: x.percent, hours: hoursUntil(x.until, now) })),
        happiness: external.map(h => ({ delta: h.delta, hours: hoursUntil(h.until, now), reason: h.reason })),
        observed: { luck: luckSum(e.breakdown?.luck), trainingsPerDay: e.trainingsPerDay, production: e.breakdown?.production?.total, responsibility: e.breakdown?.responsibility?.total,
          happiness: e.happinessBreakdown?.value, bonus: e.productionBonus?.total, output: e.estimate?.production }, equipped,
        // For the keep step and recruiting: happiness lost over the working
        // life, the lasting losses a newcomer would share, a hand
        // waiting for its card, a tool with capacity left.
        lifeLoss: lifeLoss(e, { now }), sharedLoss: lifeLoss(e, { lasting: true, shared: true, now }),
        pendingTraining: !!e.pendingTraining, hasTool: !!e.toolItem && e.toolItem.state > 0 };
    }));
    for (const c of companies) if (excluded.has(c.id)) c.excluded = `Not planned: ${excluded.get(c.id).join('; ')}.`;
    const tools = employees.flatMap(e => e.equipped ? [e.equipped] : []);
    for (const t of sparesFor(team, settings)) tools.push({ id: `spare:${t.id}`, name: toolLabel(t), type: t.type, bonus: t.bonus, hours: t.hours });
    // A toolbox counts the same in the plan, on the Train, Keep and Hire tabs
    // and in the career simulation: its long-run worth to the workforce,
    // whatever the planning window. What a steel sells for, when it is
    // known: a tool craft takes some.
    const steel = market.steelPrice > 0 ? { steelPrice: market.steelPrice } : {};
    const toolboxValue = toolboxValueOf({ companies, employees, tools, ...steel });
    const lives = careerDays(employees.filter(e => !excluded.has(e.company)));
    // A day's trainings shared evenly among those who can train: everyone
    // with potential left, unless their company is disabled. Each learner
    // uses at most their own allowance (more with a Trainer coworker), so the
    // share isn't capped here. Disabled companies' learners keep their
    // training values for plans that move them out.
    const learners = employees.filter(e => e.potentialLeft > 0);
    const training = learners.filter(e => !companies.find(c => c.id === e.company)?.disabled).length;
    const trainingQuota = training ? (dailyTrainings(team) || 0) / training : 0;
    for (const e of learners) {
      const c = companies.find(c => c.id === e.company);
      // Only paid Production (EC.paidProduction) carries the wage; Rival, Mentor and coworkers' never does.
      const model = { ...EC.DEFAULT_EMPLOYEE, ...e, extraProduction: e.observed.production - e.production - e.traitProduction,
        bonus: e.observed.bonus / 100, happiness: e.observed.happiness, happinessLoss: e.lifeLoss, specialization: 20,
        wageExpectation: e.wage / (EC.paidProduction(e) / 4 * market.ppValue) };
      const context = { sellRatio: c.margin / market.ppValue, toolboxValue: toolboxValue / market.ppValue, futureTraining: false };
      const subject = EC.subject(model, context);
      try {
        e.trainingValues = EC.RARITIES.map(r => Math.max(0, ...EM.NUMERIC_CARDS[r].map(card => EC.cardValue(subject, card, undefined, 0) ?? 0)))
          .map(value => value * market.ppValue);
      } finally { subject.free(); }
    }
    // What a Recruiter's scout adds to a Recruit in each planned company, in
    // money. The model spends the team's scouts on the seats that open: a
    // seat empty now, and an employee's when they retire. Those Recruits are
    // to come, so their rerolls are priced at what 10 energy earns on
    // self-work.
    const price = selfWorkPrice(team, market);
    for (const c of companies) if (!c.excluded) {
      c.scoutValue = c.disabled ? 0 : market.ppValue * scoutValueOf([{ bonus: c.bonus / 100, happinessLoss: c.taxLoss,
        ctx: { sellRatio: c.margin / market.ppValue, toolboxValue: toolboxValue / market.ppValue, management: team.management || 0, futureTraining: false,
          situation: { itemType: c.type, product: c.product, incomeTax: c.tax } } }], price);
    }
    const days = settings.horizon === 'career' ? lives : Number(settings.horizon);
    // Product switches need the switch's concrete priced;
    // without it the planner keeps every company on its product.
    const switches = market.concretePrice > 0 ? { market: { list: market.list, gameMargin: market.gameMargin || {}, types: market.types || {} },
      concretePrice: market.concretePrice, changeItemCost: market.changeItemCost ?? 5 } : undefined;
    // The owner's Management bonus and country, which set a company without
    // employees' bonus (with its manager's and the core region's).
    const managementPct = Economy.managementPct(team.managementPoints);
    return { errors, snapshot: { companies, employees, tools, days, toolboxValue, trainingQuota, management: team.management || 0, managementPct,
      ownerCountry: team.country || null, minMax: settings.minMax,
      ...steel, ...(switches ? { switches } : {}) } };
  }

  // --- Rendering ---
  const num = (v, d) => v.toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d });
  const signed = (v, d = 2) => `${v > 5e-7 ? '+' : v < -5e-7 ? '−' : ''}${num(Math.abs(v), d)}`;
  const pct = v => `${num(v, 1)}%`;
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const ICON = {
    swap: '<path d="M4 8h14l-3.5-3.5M20 16H6l3.5 3.5"/>',
    move: '<path d="M4 12h15l-4-4M19 12l-4 4"/>',
    switch: '<path d="M20 11a8 8 0 0 0-14.9-3M4 13a8 8 0 0 0 14.9 3M5 4v4h4M19 20v-4h-4"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
  };
  // Line glyphs for the kinds of change; a tool shows its tier's hammer
  // from the game's own art.
  const icon = k => `<svg class="tr-asg-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[k] || ICON.move}</svg>`;
  const toolIcon = t => `<img class="tr-asg-icon" src="images/tool${TOOL_TIERS[t.tier - 1] ? t.tier : 1}.webp" alt="" aria-hidden="true">`;
  // The name in its rarity's colour, as HTML, and with the bonus after it.
  const toolName = t => { const [name, rarity] = TOOL_TIERS[t.tier - 1] || ['Hammer', '']; return `<span class="tr-tool-name"${rarity ? ` data-rarity="${rarity}"` : ''}>${esc(name)}</span>`; };
  const toolHtml = t => `${toolName(t)} +${esc(num(Number(t.bonus) || 0, 0))}%`;

  /* Break-even margin ratio of a move or swap from product `up`'s company to
   * `down`'s or back. Gain is linear in margins:
   * with `byProduct` = margin x change in production points, x for `up` and
   * y for `down`, the gain hits zero when up's margin falls by gain / x or
   * down's rises by gain / -y. Of the two ratios this gives, the higher
   * (sooner reached) one is `ratio`. Null unless the change trades `down`'s
   * output for `up`'s (x > 0 > y, choosing `up` that way round) and ratio is
   * at least `NOTE_SHARE` of today's: a change that survives a 30% shift
   * in relative margins is not flagged.
   * `margins`: margin per PP by product. */
  const NOTE_SHARE = 0.7;
  function breakEven(byProduct, gain, margins, pair) {
    let [up, down] = pair, x = byProduct?.[up] || 0, y = byProduct?.[down] || 0;
    if (x < 0) [up, down, x, y] = [down, up, y, x];
    if (!(gain > 0) || up === down || !(x > 0 && y < 0) || !(margins[up] > 0 && margins[down] > 0)) return null;
    const now = margins[up] / margins[down], ratio = Math.max((1 - gain / x) * now, now / (1 - gain / y));
    return ratio >= NOTE_SHARE * now ? { up, down, ratio, now } : null;
  }

  /* The plan's cards: one per move or swap, carrying the tool changes made
   * together with it (an accepted change that also involves a step's people,
   * such as a tool passing to someone joining the company), then one per
   * other changed employee. A move or swap card has `price`, its break-even
   * margin ratio, from the accepted changes behind it. `heldFor` lists the
   * tools a card's people give up that go to an unchanged employee later,
   * when that employee's own tool runs out ([{ tool, employee, from, to }],
   * hours); that employee's gain belongs to the card. */
  /* A product switch (step { kind: 'switch', company,
   * from, to }) gets a card of its own. Its people are everyone who ends
   * the plan in that company and is on no other card (a move in keeps its
   * own card), its `cost` the switch's concrete, and it carries the tool
   * changes accepted with it. */
  function planCards(result, snapshot) {
    const emp = new Map(snapshot.employees.map(e => [e.id, e]));
    const changed = result.arrangement.filter(a => a.company !== emp.get(a.employee).company || a.tool !== (emp.get(a.employee).equipped?.id || null));
    const changedIds = new Set(changed.map(a => a.employee)), accepted = result.search.accepted || [];
    const cards = result.steps.map(s => ({ ...s, people: [...s.employees], entries: [] }));
    const cardOf = new Map(cards.flatMap(c => c.employees.map(id => [id, c])));
    const switchCard = new Map(cards.filter(c => c.kind === 'switch').map(c => [c.company, c]));
    for (const [company, card] of switchCard) {
      card.cost = (result.switches || []).find(w => w.company === company)?.cost || 0;
      for (const a of result.arrangement) if (a.company === company && !cardOf.has(a.employee)) { card.people.push(a.employee); cardOf.set(a.employee, card); }
      // Those who end up here on a move or swap of their own: their gain
      // on the new good is counted on that card.
      card.joined = result.arrangement.filter(a => a.company === company && cardOf.get(a.employee) !== card).map(a => [a.employee, cardOf.get(a.employee)])
        .sort((x, y) => cards.indexOf(x[1]) - cards.indexOf(y[1]));
    }
    for (let grew = true; grew;) {
      grew = false;
      for (const a of accepted) {
        const ids = a.changes.map(c => c[0]), card = ids.map(id => cardOf.get(id)).find(Boolean);
        if (card) for (const id of ids) if (!cardOf.has(id) && changedIds.has(id)) { card.people.push(id); cardOf.set(id, card); grew = true; }
      }
    }
    for (const a of accepted) (switchCard.get(a.switch?.company) || a.changes.map(c => cardOf.get(c[0])).find(Boolean))?.entries.push(a);
    const margins = Object.fromEntries(snapshot.companies.map(c => [c.product, c.margin]));
    const product = id => snapshot.companies.find(c => c.id === id).product;
    for (const card of cards) {
      // A switch's break-even is in its report (result.switches).
      if (card.kind === 'switch') { card.price = null; delete card.entries; continue; }
      const from = emp.get(card.employees[0]).company, to = card.kind === 'move' ? card.to : emp.get(card.employees[1]).company;
      const sum = {};
      for (const a of card.entries) for (const [k, v] of Object.entries(a.byProduct || {})) sum[k] = (sum[k] || 0) + v;
      card.price = breakEven(sum, card.entries.reduce((v, a) => v + a.gain, 0), margins, [product(from), product(to)]);
      delete card.entries;
    }
    const all = [...cards, ...changed.filter(a => !cardOf.has(a.employee)).map(a => ({ kind: 'tool', employees: [a.employee], people: [a.employee], price: null }))];
    const rows = list => new Map((list?.employees || []).map(r => [r.id, r]));
    const before = rows(result.baseline), after = rows(result.proposed);
    const final = new Map(result.arrangement.map(a => [a.employee, a]));
    for (const card of all) {
      card.heldFor = [];
      for (const id of card.people) {
        const tool = emp.get(id).equipped?.id;
        if (!tool || final.get(id)?.tool === tool) continue;
        for (const [other, r] of after) {
          if (changedIds.has(other)) continue;
          const h = (r.handoffs || []).find(x => x.tool === tool);
          if (h && !(before.get(other)?.handoffs || []).some(x => x.tool === tool)) card.heldFor.push({ tool, employee: other, from: h.from, to: h.to });
        }
      }
    }
    // A card that loses on its own joins the card it serves, as one step
    // ({ kind: 'group', parts }): a tool passes between their people, the
    // search accepted changes to both together, or one is the switch of a
    // company the other's people leave or join. Each person's gain is
    // counted on their own card, so a swap that hands its tool to someone
    // on another card shows the loss and not the gain.
    const gain = id => (after.get(id)?.value ?? 0) - (before.get(id)?.value ?? 0);
    const value = c => c.people.reduce((v, id) => v + gain(id), 0) + c.heldFor.reduce((v, x) => v + gain(x.employee), 0) - (c.cost || 0);
    const partsOf = c => c.parts || [c];
    const touches = (p, q) => {
      const start = c => c.people.map(id => emp.get(id).equipped?.id).filter(Boolean), end = c => c.people.map(id => final.get(id)?.tool).filter(Boolean);
      const meet = (x, y) => x.some(t => y.includes(t));
      if (meet(start(p), end(q)) || meet(end(p), start(q))) return true;
      if (accepted.some(a => a.changes.some(x => p.people.includes(x[0])) && a.changes.some(x => q.people.includes(x[0])))) return true;
      const at = (w, c) => w.kind === 'switch' && c.people.some(id => emp.get(id).company === w.company || final.get(id)?.company === w.company);
      return at(p, q) || at(q, p);
    };
    const linked = (a, b) => partsOf(a).some(p => partsOf(b).some(q => touches(p, q)));
    const list = [...all];
    for (let i = 0; i < list.length; i++) {
      if (value(list[i]) >= -1e-9) continue;
      const partner = list.filter(o => o !== list[i] && linked(list[i], o)).sort((x, y) => value(y) - value(x))[0];
      if (!partner) continue;
      const j = list.indexOf(partner);
      // Switches first: the company icons elsewhere show the product after the plan.
      const parts = [...partsOf(list[i]), ...partsOf(partner)].sort((x, y) => (y.kind === 'switch') - (x.kind === 'switch') || all.indexOf(x) - all.indexOf(y));
      const group = { kind: 'group', parts, employees: parts.flatMap(x => x.employees), people: parts.flatMap(x => x.people),
        heldFor: parts.flatMap(x => x.heldFor), cost: parts.reduce((v, x) => v + (x.cost || 0), 0), price: null };
      list.splice(Math.max(i, j), 1);
      list.splice(Math.min(i, j), 1, group);
      i = -1;
    }
    return list;
  }

  // Short reason tags for an employee's change.
  function reasons(e, from, to, before, after, productName) {
    const out = [], moved = from.id !== to.id, raw = c => c.type === 'raw';
    const tag = (tone, text, hint = '') => out.push({ tone, text, hint });
    for (const [code, onRaw] of [['craftsman', false], ['laborer', true]]) {
      if (!e.traits.some(t => t.code === code) || raw(from) === raw(to)) continue;
      const v = c => raw(c) === onRaw ? 3 : -1;
      tag(v(to) > v(from) ? 'up' : 'down', `${title(code)} ${v(from) > 0 ? '+' : '−'}${Math.abs(v(from))} → ${v(to) > 0 ? '+' : '−'}${Math.abs(v(to))} Production`);
    }
    if (!!before.tool !== !!after.tool) {
      if (e.traits.some(t => t.code === 'handy')) tag(after.tool ? 'up' : 'down', `Handy ${after.tool ? 'gains' : 'loses'} +40%`);
      if (e.traits.some(t => t.code === 'improviser')) tag(after.tool ? 'down' : 'up', `Improviser ${after.tool ? 'loses' : 'gains'} +25%`);
    }
    if (moved) {
      if (e.traits.some(t => t.code === 'creatureOfHabit')) tag('down', 'Creature of Habit −30% for 3 days');
      if (e.traits.some(t => ['veteran', 'diamondInTheRough', 'burnout'].includes(t.code))) tag('down', 'Tenure restarts', 'Resets Veteran, Diamond in the Rough and Burnout.');
    }
    // A move, or a product switch: saved progress for the new good.
    if (from.product !== to.product) tag(after.specialization >= before.specialization ? 'up' : 'down', `Specialization ${pct(before.specialization)} → ${pct(after.specialization)}`, `Saved progress for ${productName(to.product)}.`);
    tag('', `Output ${num(before.output, 2)} → ${num(after.output, 2)} PP/h`, 'Right after the change.');
    return out;
  }

  // Cumulative profit, current against proposed, with retirements and tool wear-out marked.
  function chart(baseline, proposed, days, events) {
    const cum = a => a.reduce((o, v) => (o.push(o[o.length - 1] + v), o), [0]);
    const now = cum(baseline.daily), plan = cum(proposed.daily);
    const W = 640, H = 190, L = 46, R = 70, T = 10, B = 24;
    const hi = Math.max(...now, ...plan, 1e-9), lo = Math.min(0, ...now, ...plan);
    const x = d => L + d / days * (W - L - R), y = v => T + (hi - v) / (hi - lo) * (H - T - B);
    const path = a => a.map((v, d) => `${d ? 'L' : 'M'}${x(d).toFixed(1)},${y(v).toFixed(1)}`).join('');
    const gap = path(plan) + now.map((v, d) => `L${x(d).toFixed(1)},${y(v).toFixed(1)}`).reverse().join('') + 'Z';
    const step = days <= 10 ? 1 : 7, ticks = [];
    for (let d = 0; d <= days; d += step) ticks.push(d);
    // Gridlines at round values that stay inside the plotted range.
    const round = v => { if (!v) return 0; const m = 10 ** Math.floor(Math.log10(Math.abs(v)) - 1); return Math.trunc(v / m) * m; };
    const yTicks = [...new Set([lo, 0, hi / 2, hi].map(round))];
    const [py, ny] = [y(plan[days]), y(now[days])];
    const apart = Math.abs(py - ny) < 14 ? (py <= ny ? [-5, 9] : [9, -5]) : [0, 0];
    const label = `Cumulative profit over ${plural(days, 'day')}: ${num(plan[days], 0)} proposed against ${num(now[days], 0)} if kept as is.`;
    return {
      data: { now, plan, x, y, W, days, events },
      html: `<div class="tr-asg-legend"><span><i class="is-plan"></i>Proposed, cumulative</span><span><i class="is-now"></i>Keep as is</span><span><i class="is-tick"></i>Retires or a tool wears out</span></div>
        <div class="tr-asg-chart"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(label)}">
          ${yTicks.map(v => `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" class="grid"/><text x="${L - 8}" y="${y(v) + 4}" text-anchor="end">${num(v, 0)}</text>`).join('')}
          ${ticks.map(d => `<text x="${x(d)}" y="${H - 6}" text-anchor="middle">${d ? `day ${d}` : 'now'}</text>`).join('')}
          <path d="${gap}" class="gap"/>
          ${events.map(e => `<line x1="${x(e.day)}" x2="${x(e.day)}" y1="${H - B}" y2="${H - B - 6}" class="tick"/>`).join('')}
          <path d="${path(now)}" class="now"/><path d="${path(plan)}" class="plan"/>
          <text x="${W - R + 6}" y="${py + 4 + apart[0]}" class="end-plan">Proposed</text><text x="${W - R + 6}" y="${ny + 4 + apart[1]}">Now</text>
          <g data-chart-cross style="display: none"><line y1="${T}" y2="${H - B}" class="cross"/><circle r="4" class="dot-plan"/><circle r="4" class="dot-now"/></g>
          <rect data-chart-hit x="${L}" y="${T}" width="${W - L - R}" height="${H - T - B}" fill="transparent"/></svg><div class="tr-asg-tip" hidden></div></div>`,
    };
  }

  // onResult hears the latest comparison for the page's Next actions and card values:
  // { running: true } while it searches, then { gain, days, horizon, changes,
  // cancelled, steps, moves, tools } (steps: each recommended step in brief,
  // [{ value, parts: [{ kind, who, to, product, tool }] }]; tools: the
  // registered tools it gives out), or null when there is none (inputs changed, or it failed).
  function mount(root, { getTeam, getMarket, productName = code => code, productIcon = code => esc(productName(code)), companyName = () => null, companyLink = () => null, onResult = () => {}, onSettings = () => {} }) {
    let account = null, settings = defaults(), notices = [], worker = null, helper = null, runId = 0, best = null, running = null, chartData = null;
    let draft = null;
    const key = () => `tr-assignments-v1:${account}`;
    const persist = () => { try { localStorage.setItem(key(), JSON.stringify(settings)); } catch { /* storage blocked */ } };
    const save = () => { notices = []; persist(); };
    const $ = sel => root.querySelector(sel);
    const dialog = document.createElement('dialog');
    dialog.className = 'tr-asg-dialog';
    dialog.setAttribute('aria-labelledby', 'plan-dialog-title');
    root.after(dialog);
    const equippedOf = team => team.companies.flatMap(activeOf).filter(e => e.toolItem);
    const equippedIds = team => equippedOf(team).map(e => e._id);
    const estimateHours = e => String(Math.round(e.toolItem.state / (e.toolItem.maxState || 100) * 5000) / 10);
    const equippedHours = e => settings.equippedHours[e._id] ?? estimateHours(e);
    const over = days => settings.horizon === 'career' ? 'over their careers' : `over ${plural(days, 'day')}`;

    // A run's workers: one searches, and with cores to spare another makes
    // the output-only comparison alongside (EmployeePlanner.recommendWith).
    // Each run takes fresh ones, started ahead so it doesn't wait for their
    // start-up, and ends them after: a module's memory stays at its peak.
    const tag = name => document.querySelector(`script[src*="js/${name}.js"]`)?.getAttribute('src')?.match(/[?&]v=([\w.-]+)/)?.[1] || '';
    const newWorker = () => new Worker(`${root.dataset.worker}&traits=${tag('employee-traits')}&core=${tag('employee-core')}&planner=${tag('employee-planner')}&career=${tag('employee-career')}&model=${tag('employee-model')}`);
    const alongside = (globalThis.navigator?.hardwareConcurrency || 2) > 2;
    const standby = [];
    function warm() {
      try { while (standby.length < (alongside ? 2 : 1)) standby.push(newWorker()); }
      catch (err) { console.warn('[planner] worker failed', err); }
    }
    const take = () => standby.shift() || newWorker();
    function stop() {
      worker?.terminate(); helper?.terminate();
      worker = helper = null; running = null;
      warm();
    }
    function setRunning(on) {
      $('[data-plan-run]').disabled = on;
      $('[data-plan-cancel]').hidden = !on;
      $('.tr-plan-actions').setAttribute('aria-busy', String(on));
    }
    function status(html) { $('[data-plan-status]').innerHTML = html; }
    const busy = text => status(`<div class="tr-refine"><span>${text}</span>${busyBar()}</div>`);
    // Once a search ends the line stays, at the same height, so the results don't move up.
    const settled = text => status(`<div class="tr-refine is-done"><span>${text}</span><div class="tr-refine-bar" aria-hidden="true"></div></div>`);
    // Inputs changed: compare again once typing pauses. A tool with an
    // error waits for the fix, without taking focus.
    let rerun = null;
    function stale() {
      clearTimeout(rerun);
      runId++; stop(); best = null; setRunning(false); onResult(null);
      busy('Inputs changed. Comparing again…');
      rerun = setTimeout(() => run({ auto: true }), 700);
      onSettings();
    }

    // Tools held in a disabled company sit idle until their holder moves out.
    const idleIds = team => new Set(team.companies.filter(x => x.company.disabledAt || activeOf(x).some(e => e.companyDisabled)).flatMap(activeOf).map(e => e._id));

    /* The closed tools box: how many, how they are used, and a count per tier.
       Before a comparison it splits equipped from spare; after one, assigned from unused. */
    function toolSummary(team, holders = null) {
      const spares = sparesFor(team, settings), equipped = equippedOf(team), idle = idleIds(team);
      const total = spares.length + equipped.length;
      const head = `<h4 id="plan-tools-heading">Your tools <span class="tr-muted">${total}</span></h4>`;
      if (!total) return head;
      const tiers = new Map();
      for (const tier of [...spares.map(t => t.tier), ...equipped.map(e => toolTier(e.toolItem.code))].sort((a, b) => (a || 0) - (b || 0))) tiers.set(tier, (tiers.get(tier) || 0) + 1);
      let stats;
      if (holders) {
        const used = spares.filter(t => holders.has(`spare:${t.id}`)).length
          + equipped.filter(e => { const to = holders.get(`equipped:${e._id}`); return to && !(idle.has(e._id) && to === e.name); }).length;
        stats = `<span><b>${used}</b> assigned</span>${total > used ? `<span class="is-warn"><b>${total - used}</b> unused</span>` : ''}`;
      } else stats = `<span><b>${equipped.length}</b> equipped</span><span><b>${spares.length}</b> spare</span>`;
      return `${head}<span class="tr-asg-fold-stats">${stats}</span>
        <span class="tr-asg-tools-types">${[...tiers].map(([tier, n]) => `<span class="tr-asg-tools-type" title="${esc(TOOL_TIERS[tier - 1]?.[0] || 'Hammer')}">${toolIcon({ tier })}${n}</span>`).join('')}</span>`;
    }

    /* The closed Keep in place box: how many are kept, and who. */
    function pinSummary(people) {
      const kept = people.filter(({ e }) => settings.pinned.includes(e._id));
      return `<h4 id="plan-pins-heading">Keep in place <span class="tr-muted">${kept.length} of ${people.length}</span></h4>
        <span class="tr-asg-fold-stats">${kept.length ? esc(kept.map(({ e }) => e.name).join(', ')) : 'Nobody is kept in place'}</span>`;
    }

    /* Spare tool cards, best first. New spares of the same tier and bonus
       are alike, so they share a card: { key, tools }. One seen equipped
       keeps its own card for its capacity left. */
    function spareCards(team) {
      const cards = new Map();
      for (const t of sparesFor(team, settings)) {
        const key = t.seen ? `id:${t.id}` : `new:${t.tier}:${t.bonus}`;
        if (!cards.has(key)) cards.set(key, { key, tools: [] });
        cards.get(key).tools.push(t);
      }
      return [...cards.values()].sort((a, b) => b.tools[0].bonus - a.tools[0].bonus || b.tools[0].hours - a.tools[0].hours);
    }

    /* Tool cards. `holders` maps a tool ID to the employee who gets it. */
    function shelf(team, { holders = null, unusedWhy = () => ({ text: '' }) } = {}) {
      const invalid = new Set(fieldErrors(settings, equippedIds(team)).map(([id]) => id.replace(/^plan-equipped-/, '')));
      const life = hours => `<span class="tr-asg-life" title="About ${esc(num(Number(hours) || 0, 0))} of ${TOOL_HOURS} working hours left"><span style="width:${Math.max(0, Math.min(100, (Number(hours) || 0) / TOOL_HOURS * 100))}%"></span></span>`;
      const spare = ({ key, tools }) => {
        const t = tools[0], n = tools.length;
        const got = holders ? tools.map(x => holders.get(`spare:${x.id}`)).filter(Boolean) : [];
        const why = holders && got.length < n ? unusedWhy(t) : null;
        const who = (got.length ? `<small class="tr-asg-who">→ ${got.map(x => `<b>${esc(x)}</b>`).join(', ')}</small>` : '')
          + (why ? `<small class="tr-asg-who is-warn"${why.title ? ` title="${esc(why.title)}"` : ''}>${esc(n > 1 ? `${n - got.length} unused: ${why.text[0].toLowerCase()}${why.text.slice(1)}` : why.text)}</small>` : '');
        return `<button type="button" class="tr-asg-tool" data-spare="${esc(key)}" aria-label="${n > 1 ? `${n} × ` : ''}${esc(toolLabel(t))}, ${n > 1 ? 'spares' : 'spare'}: details">
          <span class="tr-asg-tool-top">${toolIcon(t)}<span><b>+${esc(num(t.bonus, 0))}%${n > 1 ? ` <span class="tr-asg-count">×${n}</span>` : ''}</b><small>${toolName(t)} · ${n > 1 ? 'spares' : 'spare'}</small></span></span>
          ${life(t.hours)}<small>${esc(toPct(t.hours))}% left${t.seen ? '' : ' · new'}</small>${who}</button>`;
      };
      const idle = idleIds(team);
      const eq = e => {
        const t = { tier: toolTier(e.toolItem.code), bonus: e.toolStatus?.rolledPercent ?? e.toolItem.skills?.production ?? 0 }, hours = equippedHours(e);
        const to = holders?.get(`equipped:${e._id}`);
        const who = !holders ? `Currently with <b>${esc(e.name)}</b>${idle.has(e._id) ? ', idle: company disabled' : ''}`
          : to && !(idle.has(e._id) && to === e.name) ? `Assigned to <b>${esc(to)}</b>`
            : to ? `Idle with <b>${esc(to)}</b>: company disabled` : 'Unused';
        return `<button type="button" class="tr-asg-tool${invalid.has(e._id) ? ' is-invalid' : ''}" data-equipped-edit="${esc(e._id)}" aria-label="Correct the capacity left on ${esc(e.name)}'s ${esc(toolLabel(t))}">
          <span class="tr-asg-tool-top">${toolIcon(t)}<span><b>+${esc(num(t.bonus, 0))}%</b><small>${toolName(t)} · equipped</small></span></span>
          ${life(hours)}<small>${esc(toPct(hours))}% left</small><small class="tr-asg-who${to && idle.has(e._id) && to === e.name ? ' is-warn' : ''}">${who}</small></button>`;
      };
      const cards = [...spareCards(team).map(spare), ...equippedOf(team).map(eq)];
      return cards.length ? cards.join('') : '<p class="tr-muted">No tools yet. Tools you open from toolboxes appear here.</p>';
    }

    // Where spares come from, and whether the log loaded.
    function toolSource(team) {
      const log = team.toolLog, owned = log?.owned || [];
      const hidden = owned.filter(t => settings.gone.includes(t.id)).length;
      const restore = hidden ? ` <button type="button" class="tr-link" data-spares-restore>Show ${plural(hidden, 'tool')} marked as gone</button>` : '';
      if (!log) return '<p class="tr-warn">Your toolbox history did not load, so spare tools are left out. Reload employees to try again.</p>';
      return `<p class="tr-muted">Spares are tools from your toolboxes that no employee holds. Each keeps its capacity from when it was last seen equipped; one never seen equipped counts as new.${restore}</p>
        ${log.complete ? '' : '<p class="tr-warn">Your tool history stopped part-way, so some spares may be missing or already dismantled. Reload employees to carry on from where it stopped.</p>'}`;
    }

    // Only the tool cards change, so the page keeps its scroll position.
    function redrawShelf(focus) {
      const team = getTeam();
      $('[data-plan-source]').innerHTML = toolSource(team);
      $('[data-plan-shelf]').innerHTML = shelf(team);
      $('[data-plan-tools-sum]').innerHTML = toolSummary(team);
      (root.querySelector(focus) || $('[data-plan-shelf] button'))?.focus({ preventScroll: true });
    }

    // The section's ⓘ: what the plan counts, why it skips a small gain, what it leaves out.
    function planHelp() {
      const C = EM.CHURN;
      return sectionHelp('How the plan is worked out', `<p><strong>What it counts.</strong> The planner scores each company's whole roster: Craftsman on manufactured goods and weapons, Laborer on raw resources, Handy, Improviser and coworker traits, company bonuses and taxes, happiness, saved specialization, tenure and retirement. Moving an employee between your companies costs no happiness. Their company tenure restarts, and Creature of Habit loses 30 bonus points for three days. On the same product they keep their specialization. On another product they get back that product's saved progress.</p>`
        + `<p><strong>Tools.</strong> Every tool works in every company and stays equipped through moves and product switches. When a tool runs out, its holder gets the best free tool, and a retiring employee's tool passes on with its hours left. The planner may take a tool off someone to save its hours for a better use later. Spares only replace tools that ran out. A step notes a tool someone gets later.</p>`
        + `<p><strong>Why it may skip a small gain.</strong> Prices come from recent trades, and every change takes effort. So the planner first takes ${100 * C.priceUncertainty}% off the output whose value depends on prices. It recommends a change only if what is left reaches ${100 * C.floorShare}% of the planned companies' profit over the window, or ${C.recentFactor} times that for anyone moved in the last ${C.recentHours / 24} days.</p>`
        + `<p><strong>Disabled companies.</strong> Their employees don't work, train or get paid there, so moving one to a working company can pay. When the working companies are full, a swap can put one of them to work and leave the employee they replace idle in the disabled company. The planner moves nobody else into a disabled company.</p>`
        + `<p><strong>Value over.</strong> With Careers, the planner counts every change until the last planned employee retires at ${EM.CFG.retireAge}, one year older per day worked or trained. A retired employee's place stays empty, because the planner doesn't count hiring a replacement. A shorter window ignores everything after it, so it favours quick wins over moves that pay back later.</p>`
        + `<p><strong>Luck and other traits.</strong> Luck finds toolboxes while an employee works. Scavenger doubles them, and with the storage full only a Salvager finds any. A toolbox counts as what its tool scraps earn when they are crafted into tools for your employees, plus the steel its tool saves when your employees use tools of its rarity. Tool scraps can't be sold, so the more toolboxes your companies find, the less each one counts for. This is the long-run value: it assumes your employees hold the tools your toolboxes can keep them in, not the tools they hold today. For Trainer and coworker Luck, the planner estimates what an extra training is worth, given the trainings your energy pays for each day. The planner values Recruiter only where it has a planned set of candidates.</p>`
        + `<p><strong>What it leaves out.</strong> The planner searches within limits, so it may miss the best arrangement. Each employee moves at most once. The Not planned box lists the companies it can't plan, with the reason. Earnings assume employees stay, and leave out the chance they quit and future price changes. The planner changes nothing in the game.</p>`, { className: 'tr-section-help' });
    }

    function refresh(focus = null) {
      runId++; stop(); best = null;
      const team = getTeam();
      if (!team) { onResult(null); root.innerHTML = '<p class="tr-muted">Load your employees above to compare company and tool assignments.</p>'; return; }
      const nextAccount = team.userId || team.username.toLowerCase();
      if (account !== nextAccount) {
        account = nextAccount;
        let raw = null;
        try { raw = JSON.parse(localStorage.getItem(key()) || 'null'); } catch { notices = ['Saved planner inputs were unreadable and have been reset.']; }
        ({ settings, notices } = sanitize(raw));
        if (raw?.inventory) persist();
      }
      const equipped = team.companies.flatMap(entry => activeOf(entry).filter(e => e.toolItem?._id).map(e => ({ id: e.toolItem._id,
        hours: Math.max(0, Math.min(TOOL_HOURS, Number(equippedHours(e)) || 0)), holder: e.name, company: entry.company._id })));
      const seen = observeEquipped(settings.seenEquipped, equipped, team.toolLog?.complete ? team.toolLog.owned : null);
      if (JSON.stringify(seen) !== JSON.stringify(settings.seenEquipped)) { settings.seenEquipped = seen; persist(); }
      // A tool marked as gone needs no mark once the full history drops it.
      const listed = team.toolLog?.complete ? new Set(team.toolLog.owned.map(t => t.id)) : null;
      if (listed && settings.gone.some(id => !listed.has(id))) { settings.gone = settings.gone.filter(id => listed.has(id)); persist(); }
      // After recording, so the page's card values see this load's spares.
      onResult(null);
      const people = team.companies.flatMap(entry => activeOf(entry).map(e => ({ e, company: entry.company })));
      const career = careerDays(people.map(({ e }) => e));
      const horizon = h => h === 'career' ? `Careers · ${career} d` : `${h} d`;
      root.innerHTML = `<div class="tr-section-heading"><h3 class="tr-pane-title">Assignments</h3>${planHelp()}</div>
        ${notices.length ? `<ul class="tr-warn" role="status">${notices.map(n => `<li>${esc(n)}</li>`).join('')}</ul>` : ''}
        <div class="tr-asg-head">
          <p class="tr-calc-sub">Who works where, and who holds which tool, to earn the most at today's prices. This browser keeps your inputs for ${esc(team.username)}.</p>
          <div class="tr-asg-controls">
            <span class="tr-asg-label" id="plan-horizon-label">Value over</span>
            <div class="tr-asg-seg" role="group" aria-labelledby="plan-horizon-label">${HORIZONS.map(h => `<button type="button" data-plan-horizon="${h}" aria-pressed="${settings.horizon === h}" title="${h === 'career' ? `Until the last planned employee retires at ${EM.CFG.retireAge}` : `Ignore anything after ${h} days`}">${horizon(h)}</button>`).join('')}</div>
            <span class="tr-plan-actions"><button type="button" class="btn-primary" data-plan-run>Compare again</button><button type="button" data-plan-cancel hidden>Cancel</button></span>
          </div>
        </div>
        <div data-plan-status role="status" aria-live="polite"></div>
        <div data-plan-hero></div>
        <div class="tr-asg-grid">
          <div class="tr-asg-main" data-plan-result></div>
          <div class="tr-asg-side">
            <details class="tr-asg-box tr-asg-fold tr-asg-tools"><summary data-plan-tools-sum>${toolSummary(team)}</summary>
              <div data-plan-source>${toolSource(team)}</div>
              <div class="tr-asg-shelf" data-plan-shelf>${shelf(team)}</div></details>
            <details class="tr-asg-box tr-asg-fold"><summary data-plan-pins-sum>${pinSummary(people)}</summary>
              <p class="tr-muted">Selected employees stay in their company. They can still get a tool.</p>
              <div class="tr-asg-pins">${people.map(({ e, company }) => `<button type="button" class="tr-asg-pin" data-plan-pin="${esc(e._id)}" aria-pressed="${settings.pinned.includes(e._id)}" title="${esc(companyName(company._id) || company.name || '')}">${productIcon(company.itemCode)}${esc(e.name)}</button>`).join('')}</div></details>
          </div>
        </div>`;
      if (focus) root.querySelector(focus)?.focus();
    }

    // --- Tool dialog ---
    function showFieldErrors(errors, scope = root) {
      for (const el of scope.querySelectorAll('[aria-invalid="true"]')) clearError(el);
      for (const [id, message] of errors) { const input = scope.querySelector(`#${CSS.escape(id)}`); if (input) markError(input, message); }
    }
    function markError(input, message) {
      const note = document.getElementById(`${input.id}-err`);
      input.setAttribute('aria-invalid', 'true');
      if (note) { note.textContent = message; note.hidden = false; }
    }
    function clearError(input) {
      input.removeAttribute('aria-invalid');
      const note = document.getElementById(`${input.id}-err`);
      if (note) { note.textContent = ''; note.hidden = true; }
    }
    const field = (id, label, input, hint = '') => `<div class="tr-field"><label for="${id}">${label}</label>${input}${hint}<small class="tr-plan-err" id="${id}-err" hidden></small></div>`;
    const day = at => new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
    const close = '<button type="button" class="tr-asg-close" data-dialog-close aria-label="Close">✕</button>';

    function drawDialog() {
      const team = getTeam(), d = draft;
      if (d.spare) {
        const { tools } = spareCards(team).find(c => c.key === d.spare), t = tools[0], n = tools.length;
        // Where they came from, oldest first: "Opened from toolboxes on 3 Nov and 9 Nov."
        const dates = list => list.length < 2 ? list.join('') : `${list.slice(0, -1).join(', ')} and ${list.at(-1)}`;
        const from = ['toolbox', 'crafted', 'bought'].map(how => {
          const at = tools.filter(x => x.how === how).sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).map(x => esc(day(x.at)));
          const what = how === 'toolbox' ? (at.length > 1 ? 'Opened from toolboxes' : 'Opened from a toolbox') : how === 'crafted' ? 'Crafted' : 'Bought';
          return at.length ? `${what} on ${dates(at)}.` : '';
        }).filter(Boolean).join(' ');
        dialog.innerHTML = `<form method="dialog" data-dialog-form novalidate><header><h3 id="plan-dialog-title">${toolHtml(t)}${n > 1 ? ` ×${n}` : ''}</h3>${close}</header>
          <div class="tr-asg-dialog-body"><p>${from} ${t.seen ? `Last seen equipped${t.seen.holder ? ` by ${esc(t.seen.holder)}` : ''} with ${esc(toPct(t.hours))}% left${t.seen.at ? `, on ${esc(day(t.seen.at))}` : ''}.` : n > 1 ? 'None of them seen equipped yet, so each counts as new.' : 'Not seen equipped yet, so it counts as new.'}</p>
          <p class="tr-muted">${n > 1 ? 'If you no longer have one of them, mark one as gone' : 'If you no longer have it, mark it as gone'} so the planner stops offering it.</p></div>
          <footer><span class="tr-asg-preview">${toolIcon(t)}<span><b>${n > 1 ? `${n} spares` : 'Spare'}</b><br><small class="tr-muted">${esc(toPct(t.hours))}% left</small></span></span>
          <span class="tr-asg-buttons"><button type="button" data-dialog-close>Cancel</button><button type="button" data-dialog-gone>${n > 1 ? 'Mark one as gone' : 'Mark as gone'}</button></span></footer></form>`;
        return;
      }
      const e = equippedOf(team).find(e => e._id === d.equipped), id = `plan-equipped-${e._id}`;
      const tool = { tier: toolTier(e.toolItem.code), bonus: e.toolStatus?.rolledPercent ?? e.toolItem.skills?.production ?? 0 };
      dialog.innerHTML = `<form method="dialog" data-dialog-form novalidate><header><h3 id="plan-dialog-title">${esc(e.name)}'s ${toolHtml(tool)}</h3>${close}</header>
        <div class="tr-asg-dialog-body"><p class="tr-muted">Equipped tools can be given to any employee. Capacity left comes from the game, and a new tool lasts ${TOOL_HOURS} working hours. Correct it if it has changed.</p>
        ${field(id, 'Capacity left %', `<input id="${id}" type="number" inputmode="decimal" autocomplete="off" min="0" max="100" step="any" data-dialog-field="hours" value="${esc(toPct(d.hours))}" aria-describedby="${id}-err">`, `<small class="tr-muted">From the game: ${esc(toPct(estimateHours(e)))}%</small>`)}</div>
        <footer><span class="tr-asg-preview">${toolIcon(tool)}<span><b>Equipped</b><br><small class="tr-muted">Currently with ${esc(e.name)}</small></span></span>
        <span class="tr-asg-buttons"><button type="button" data-dialog-close>Cancel</button><button type="submit" class="btn-primary" data-dialog-save>Save</button></span></footer></form>`;
    }
    function openSpare(id) {
      draft = { spare: id, back: `[data-spare="${CSS.escape(id)}"]` };
      drawDialog(); dialog.showModal();
      dialog.querySelector('[data-dialog-close]:not(.tr-asg-close)')?.focus();
    }
    function openEquipped(id, errors = []) {
      const e = equippedOf(getTeam()).find(e => e._id === id);
      draft = { equipped: id, hours: equippedHours(e), back: `[data-equipped-edit="${CSS.escape(id)}"]` };
      drawDialog(); dialog.showModal();
      showFieldErrors(errors, dialog);
      dialog.querySelector('[data-dialog-field]')?.select();
    }
    function commit() {
      if (!draft?.equipped) return;
      const errors = fieldErrors({ equippedHours: { [draft.equipped]: draft.hours } }, [draft.equipped]);
      if (errors.length) { showFieldErrors(errors, dialog); dialog.querySelector('[aria-invalid="true"]')?.focus(); return; }
      settings.equippedHours[draft.equipped] = String(Number(draft.hours));
      const back = draft.back;
      draft = null; dialog.close(); save();
      if (getTeam()) { redrawShelf(back); stale(); }
    }
    dialog.addEventListener('click', ev => {
      const t = ev.target;
      if (t === dialog || t.closest('[data-dialog-close]')) return dialog.close();
      if (t.closest('[data-dialog-gone]')) {
        // One of alike spares: the newest goes. Focus stays on the card while it has any left.
        const team = getTeam(), cards = spareCards(team), i = cards.findIndex(c => c.key === draft.spare), card = cards[i];
        settings.gone = [...new Set([...settings.gone, card.tools.at(-1).id])];
        draft = null; dialog.close(); save();
        const next = card.tools.length > 1 ? card : cards[i + 1] || cards[i - 1];
        redrawShelf(next ? `[data-spare="${CSS.escape(next.key)}"]` : null); stale();
      }
    });
    dialog.addEventListener('submit', ev => { ev.preventDefault(); commit(); });
    dialog.addEventListener('input', ev => {
      const t = ev.target;
      if (!t.dataset.dialogField || !draft?.equipped) return;
      draft.hours = toHours(t.value);
      if (t.getAttribute('aria-invalid')) clearError(t);
    });
    dialog.addEventListener('close', () => {
      const back = draft?.back; draft = null;
      if (back) root.querySelector(back)?.focus();
    });

    // --- Result ---
    function renderResult(result, snapshot, { cancelled = false } = {}) {
      const out = $('[data-plan-result]'), hero = $('[data-plan-hero]');
      out.classList.remove('is-stale'); hero.classList.remove('is-stale');
      chartData = null;
      if (!result.valid) { onResult(null); hero.innerHTML = ''; out.innerHTML = `<ul class="tr-warn">${result.errors.map(e => `<li>${esc(e)}</li>`).join('')}</ul>`; return; }
      const { baseline, proposed } = result, days = snapshot.days;
      const emp = id => snapshot.employees.find(e => e.id === id);
      // Companies as the plan leaves them: a switched one on its new product.
      const types = snapshot.switches?.market?.types || {}, switchTo = new Map((result.switched || []).map(x => [x.company, x.product]));
      const finalCompanies = snapshot.companies.map(c => switchTo.has(c.id) ? { ...c, product: switchTo.get(c.id), type: types[switchTo.get(c.id)] || c.type } : c);
      const co0 = id => snapshot.companies.find(c => c.id === id), co = id => finalCompanies.find(c => c.id === id);
      // Company names repeat (new companies share a default), so add the product.
      // The name links to the company in game, where names carry no number.
      const coName = id => companyLink(id) || esc(companyName(id) || co(id).name);
      const place = id => `<span class="tr-asg-place">${productIcon(co(id).product)}${coName(id)}</span>`;
      const tool = id => snapshot.tools.find(t => t.id === id);
      // The plan's tools carry no tier: each one's comes from its item code.
      const team = getTeam(), tiers = new Map([...sparesFor(team, settings).map(t => [`spare:${t.id}`, t.tier]),
        ...equippedOf(team).map(e => [`equipped:${e._id}`, toolTier(e.toolItem.code)])]);
      const tiered = t => ({ ...t, tier: tiers.get(t.id) });
      const row = (rows, id) => rows.employees.find(r => r.id === id);
      const final = new Map(result.arrangement.map(a => [a.employee, a]));
      const changed = result.arrangement.filter(a => a.company !== emp(a.employee).company || a.tool !== (emp(a.employee).equipped?.id || null));
      const changedIds = new Set(changed.map(a => a.employee));
      const moved = changed.filter(a => a.company !== emp(a.employee).company);
      const delta = id => row(proposed, id).value - row(baseline, id).value;
      const newTool = id => { const a = final.get(id); return a.tool && a.tool !== (emp(id).equipped?.id || null) ? tool(a.tool) : null; };
      const toolText = t => toolHtml(tiered(t));
      const toolPic = t => toolIcon(tiered(t));
      const toolLife = t => `${num(t.hours, 0)} h of use`;

      /* One card per move or swap, with the tool changes that go with it;
       * other tool-only changes follow. The card shows what to do in the game:
       * a row per person (from → to, the tool to give or remove, their value
       * when the card has several people). Reasons and notes the player does
       * not act on (tool hours, later handoffs) fold into "Why and details". */
      const items = planCards(result, snapshot);
      const stepNo = c => items.findIndex(x => x === c || x.parts?.includes(c)) + 1;
      // Arrivals on another step; those in the same (grouped) step need no pointer.
      const joinedOut = item => item.joined.filter(([, c]) => stepNo(c) !== stepNo(item));
      const held = new Map(items.flatMap(c => c.heldFor.map(x => [x.tool, x])));
      const ratioText = (v, other) => `${num(v * 100, Math.round(v * 100) === Math.round(other * 100) ? 1 : 0)}%`;
      const priceLine = ({ price: b }) => b ? `<span>Price-sensitive: loses money if ${esc(productName(b.up))} earns less than ${ratioText(b.ratio, b.now)} of ${esc(productName(b.down))} per PP (now ${ratioText(b.now, b.ratio)}).</span>` : '';
      const tags = id => {
        const e = emp(id), list = reasons(e, co0(e.company), co(final.get(id).company), row(baseline, id), row(proposed, id), productName);
        return list.map(r => `<span class="tr-asg-tag${r.tone ? ` is-${r.tone}` : ''}"${r.hint ? ` title="${esc(r.hint)}"` : ''}>${esc(r.text)}</span>`).join('');
      };
      const removes = id => !newTool(id) && emp(id).equipped && !final.get(id).tool;
      const action = id => {
        const e = emp(id), to = final.get(id).company, t = newTool(id);
        const where = to !== e.company ? `${place(e.company)}<span class="tr-muted">→</span>${place(to)}` : `in ${place(to)}`;
        const keep = held.get(e.equipped?.id), until = keep && ` · keep it for ${esc(emp(keep.employee).name)}`;
        const tl = t ? `· give ${toolPic(t)}<b>${toolText(t)}</b>` : removes(id) ? `· remove ${toolPic(e.equipped)}<b>${toolText(e.equipped)}</b>${until || ''}` : '';
        return `<span class="tr-asg-line">${where}</span>${tl ? `<span class="tr-asg-line">${tl}</span>` : ''}`;
      };
      // A tool given up now and handed on later: to whom, when, and why.
      const dayOf = h => Math.floor(h / 24) + 1;
      const heldText = (x, giver) => {
        const e = emp(x.employee), own = e.equipped, held = tool(x.tool), retires = x.to >= EC.workingDays(e) * 24 - 1e-6;
        const handy = e.traits.some(t => t.code === 'handy') ? ' and keeps Handy\'s +40% going' : '';
        const gone = held.hours <= x.from ? ` If ${esc(giver)} keeps it, it wears out on day ${dayOf(held.hours)}, before then.` : '';
        return `Held back for ${esc(e.name)}, whose ${own ? toolText(own) : 'tool'} runs out on day ${dayOf(x.from)}. The ${toolText(held)} then lasts ${retires ? 'until they retire' : `until day ${dayOf(x.to)}`}${handy}, worth more than its +${esc(num(held.bonus, 0))}% to ${esc(giver)} now.${gone}`;
      };
      const heldRow = x => {
        const e = emp(x.employee), t = tool(x.tool);
        return `<span class="tr-asg-who">${esc(e.name)}</span><span class="tr-asg-what"><span class="tr-asg-line">in ${place(e.company)}</span><span class="tr-asg-line">· on day ${dayOf(x.from)}, give ${toolPic(t)}<b>${toolText(t)}</b></span></span>
          <span class="tr-asg-own${delta(x.employee) < 0 ? ' is-neg' : ''}">${signed(delta(x.employee))}</span>`;
      };
      const notes = item => {
        const out = item.kind === 'swap' ? ["Use the game's Swap option."] : item.kind === 'switch'
          ? [`Change ${(n => `${esc(n)}${/s$/i.test(n) ? "'" : "'s"}`)(companyName(item.company) || co(item.company).name)} product on its company page${item.cost ? `, for ₿${esc(num(item.cost, 2))} of concrete` : ''}. The game keeps saved specialisation per good. The Products tab shows the gains at today's and the game's prices.`,
            ...(joinedOut(item).length ? [`${item.people.length || item.joined.length > joinedOut(item).length ? 'This step counts the staff who stay. ' : 'This step counts only the concrete, because everyone working here after the plan moves in on another step. '}${esc(joinedOut(item).map(([id, c]) => `${emp(id).name} (step ${stepNo(c)})`).join(', '))} ${joinedOut(item).length === 1 ? 'moves' : 'move'} in, and ${joinedOut(item).length === 1 ? 'that step counts' : 'those steps count'} the gain on ${esc(productName(item.to))}.`] : [])] : [];
        for (const x of item.heldFor) { const giver = item.people.find(id => emp(id).equipped?.id === x.tool); out.push(heldText(x, emp(giver).name)); }
        for (const id of item.people) {
          const name = esc(emp(id).name), t = newTool(id), h = row(proposed, id)?.handoffs?.[0];
          if (t) out.push(`${name}'s new ${toolText(t)} has ${toolLife(t)} left.`);
          if (h) out.push(`${name} gets the ${toolText(tool(h.tool))} on day ${Math.floor(h.from / 24) + 1}.`);
        }
        return out;
      };
      // The products are on the from → to line, so the company name has no icon.
      const switchRow = item => `<span class="tr-asg-who">${coName(item.company)}</span><span class="tr-asg-what"><span class="tr-asg-line">${productIcon(item.from)}<b>${esc(productName(item.from))}</b>
          <span class="tr-muted">→</span>${productIcon(item.to)}<b>${esc(productName(item.to))}</b></span>${joinedOut(item).length && !item.people.length && joinedOut(item).length === item.joined.length
            ? `<span class="tr-asg-line tr-muted">Only the concrete here. The gain is on the steps that move people in (${esc(joinedOut(item).map(([, c]) => `step ${stepNo(c)}`).join(', '))})</span>` : ''}</span><span class="tr-asg-own"></span>`;
      const valueOf = item => item.people.reduce((v, id) => v + delta(id), 0) + item.heldFor.reduce((v, x) => v + delta(x.employee), 0) - (item.cost || 0);
      const kindOf = item => {
        const t = item.kind === 'tool' && newTool(item.people[0]);
        return item.kind === 'switch' ? 'Switch product' : item.kind === 'swap' ? 'Swap' : item.kind === 'move' ? 'Move' : t ? 'Give a tool' : item.heldFor.length ? 'Hold back a tool' : 'Remove a tool';
      };
      const glyphOf = item => { const t = item.kind === 'tool' && (newTool(item.people[0]) || emp(item.people[0]).equipped); return t ? toolPic(t) : icon(item.kind === 'tool' ? 'move' : item.kind); };
      // A step in brief, for a summary outside this tab: per part, what to do,
      // who it is about and where they go (plain text), then the step's value.
      const brief = p => {
        const name = id => emp(id).name, coText = id => companyName(id) || co(id).name;
        if (p.kind === 'switch') return { kind: 'switch', who: coText(p.company), to: productName(p.to), product: p.to };
        if (p.kind === 'swap') return { kind: 'swap', who: p.employees.map(name).join(' and ') };
        if (p.kind === 'move') return { kind: 'move', who: name(p.employees[0]), to: coText(p.to), product: co(p.to).product };
        const id = p.people[0], t = newTool(id) || emp(id).equipped;
        return { kind: newTool(id) ? 'give' : 'remove', who: name(id), tool: t ? toolLabel(tiered(t)) : null };
      };
      onResult({ coverage: result.coverage, warnings: result.warnings, excluded: result.excluded, gain: result.gain, days, horizon: settings.horizon, changes: changed.length + switchTo.size, cancelled,
        steps: items.map(item => ({ value: valueOf(item), parts: (item.parts || [item]).map(brief) })),
        moves: moved.map(a => ({ employee: a.employee, to: a.company })),
        // Product switches: null when the planner ran without them.
        products: snapshot.switches ? { switches: result.switches || [], holds: result.search.switchHolds || [],
          tools: snapshot.tools.map(t => ({ id: t.id, type: t.type, bonus: t.bonus })) } : null,
        tools: result.arrangement.map(a => ({ employee: a.employee, tool: a.tool ? tool(a.tool) : null })) });
      // A grouped step: which part loses on its own, and why they go together.
      const groupNote = item => {
        const names = p => esc(p.people.map(id => emp(id).name).join(' and '));
        const what = p => p.kind === 'switch' ? `switching ${esc(companyName(p.company) || co(p.company).name)} to ${esc(productName(p.to))}`
          : p.kind === 'swap' ? `the swap of ${names(p)}` : p.kind === 'move' ? `moving ${names(p)}` : `the tool change for ${names(p)}`;
        const losing = item.parts.filter(p => valueOf(p) < -1e-9);
        return `These changes are one step, because ${losing.map(p => `${what(p)} (${signed(valueOf(p))} on its own)`).join(', ')} only pays together with the rest, ${losing.some(p => item.parts.some(q => q !== p && q.people.some(id => p.people.some(x => emp(x).equipped?.id && final.get(id)?.tool === emp(x).equipped.id)))) ? 'which gets the tool it gives up' : 'which it makes room for'}.`;
      };
      // A swap as one pair: names, the two companies, then tools and gains.
      const poss = n => `${esc(n)}${/s$/i.test(n) ? "'" : "'s"}`;
      const toolBit = (id, name) => {
        const e = emp(id), t = newTool(id), keep = held.get(e.equipped?.id), until = keep ? ` · keep it for ${esc(emp(keep.employee).name)}` : '';
        return t ? `Give ${esc(name)} ${toolPic(t)}<b>${toolText(t)}</b>` : removes(id) ? `Remove ${poss(name)} ${toolPic(e.equipped)}<b>${toolText(e.equipped)}</b>${until}` : '';
      };
      const swapRow = (p, many) => {
        const [x, y] = p.employees, first = id => emp(id).name.split(' ')[0];
        const short = first(x) !== first(y) ? first : id => emp(id).name;
        const gains = many ? [x, y].map(id => `${esc(short(id))} <span class="tr-asg-gain${delta(id) < 0 ? ' is-neg' : ''}">${signed(delta(id))}</span>`).join(', ') : '';
        // One span per piece, the dot ending the piece before, so a wrap never starts a line with it.
        const bits = [...[x, y].map(id => toolBit(id, short(id))).filter(Boolean), gains].filter(Boolean);
        const last = bits.map((b, k) => `<span>${b}${k < bits.length - 1 ? ' ·' : ''}</span>`).join('');
        return `<div class="tr-asg-swap"><div class="tr-asg-pair"><b>${esc(emp(x).name)}</b><span class="tr-asg-x" aria-label="swaps with">⇄</span><b>${esc(emp(y).name)}</b></div>
          <div class="tr-asg-swap-sub">${place(emp(x).company)}<span aria-hidden="true">⇄</span>${place(emp(y).company)}</div>${last ? `<div class="tr-asg-swap-sub">${last}</div>` : ''}</div>`;
      };
      const stepHtml = (item, i) => {
        // A switch's own value carries the concrete, so its people show theirs too.
        const parts = item.parts || [item], many = item.people.length + item.heldFor.length > 1 || parts.some(p => p.kind === 'switch' && p.cost);
        const value = valueOf(item);
        const kind = parts.map(kindOf).join(' + ');
        const glyph = glyphOf(parts[0]);
        const person = id => `<span class="tr-asg-who">${esc(emp(id).name)}</span><span class="tr-asg-what">${action(id)}</span>
          <span class="tr-asg-own${delta(id) < 0 ? ' is-neg' : ''}">${many ? signed(delta(id)) : ''}</span>`;
        const rows = parts.map(p => (p.kind === 'switch' ? switchRow(p) : '') + (p.kind === 'swap' && p.employees.length === 2
          ? swapRow(p, many) + p.people.filter(id => !p.employees.includes(id)).map(person).join('')
          : p.people.map(person).join(''))).join('') + item.heldFor.map(heldRow).join('');
        const why = (item.parts ? `<p>${groupNote(item)}</p>` : '') + item.people.map(id => `<div class="tr-asg-tags">${many ? `<b>${esc(emp(id).name)}</b>` : ''}${tags(id)}</div>`).join('')
          + [...new Set(parts.flatMap(notes))].map(n => `<p>${n}</p>`).join('');
        return `<li class="tr-asg-step" data-emps="${esc([...item.people, ...item.heldFor.map(x => x.employee)].join(' '))}"><span class="tr-asg-n" aria-hidden="true">${i + 1}</span><span class="tr-asg-glyph">${glyph}</span>
          <div><div class="tr-asg-step-head"><span>${kind}</span><span class="tr-asg-value${value < 0 ? ' is-neg' : ''}">${signed(value)}<small>${signed(value / days, 2)}/day</small></span></div>
          <div class="tr-asg-rows">${rows}</div>
          <div class="tr-asg-foot">${priceLine(item)}<details class="tr-asg-why"><summary>Why and details</summary><div>${why}</div></details></div></div></li>`;
      };

      const onCards = new Set([...changedIds, ...items.flatMap(c => c.people), ...[...held.values()].map(x => x.employee)]);
      const coworkers = proposed.employees.filter(r => !onCards.has(r.id)).map(r => ({ r, b: row(baseline, r.id) }))
        .filter(({ r, b }) => Math.abs(r.value - b.value) > 0.005);
      const coworkerHtml = ({ r, b }) => {
        const e = emp(r.id), bits = [];
        if (r.production !== b.production) bits.push(`Production ${num(b.production, 0)} → ${num(r.production, 0)}`);
        if (Math.abs(r.bonus - b.bonus) > 0.05) bits.push(`bonus ${pct(b.bonus)} → ${pct(r.bonus)}`);
        if (Math.abs(r.happiness - b.happiness) > 0.05) bits.push(`happiness ${num(b.happiness, 1)} → ${num(r.happiness, 1)}`);
        return `<li><span><strong>${esc(e.name)}</strong> <span class="tr-muted">in</span> ${place(r.company)}<small class="tr-muted">${bits.length ? bits.join(' · ') : 'Effects that start later, such as coworker pay or tenure'}</small></span>
          <span class="tr-asg-value${r.value - b.value < 0 ? ' is-neg' : ''}">${signed(r.value - b.value)}</span></li>`;
      };

      // Headline figures.
      const gainDaily = proposed.daily.map((v, i) => v - baseline.daily[i]);
      let sum = 0, payback = 0;
      gainDaily.forEach((v, i) => { sum += v; if (sum < -1e-9) payback = i + 2; });
      const manual = snapshot.tools.filter(t => t.hours > 0 && (!t.holder || !result.excluded.some(x => x.company === emp(t.holder).company)));
      const used = manual.length - result.unused.filter(id => manual.some(t => t.id === id)).length;
      const planned = snapshot.companies.filter(c => !result.excluded.some(x => x.company === c.id));
      const plannedOff = planned.filter(c => c.disabled).length;
      const plannedPeople = snapshot.employees.filter(e => planned.some(c => c.id === e.company));
      const last = plannedPeople.reduce((a, e) => !a || EC.workingDays(e) > EC.workingDays(a) ? e : a, null);
      const pinned = plannedPeople.filter(e => e.locked).length;
      const good = result.gain > 1e-7;
      // Changes the minimum gain left out (EmployeeModel.CHURN).
      const dropped = result.search.dropped?.count ? result.search.dropped : null, bar = result.search.threshold;
      const left = dropped && `${plural(dropped.count, 'smaller or price-dependent change')} worth at most ${signed(dropped.best)}`;
      const tile = (k, v, s, cls = '') => `<div class="tr-asg-tile${cls}"><div class="tr-asg-k">${k}</div><div class="tr-asg-v">${v}</div><div class="tr-asg-s">${s}</div></div>`;
      hero.innerHTML = `<div class="tr-asg-hero">
        ${tile(`Extra profit · ${settings.horizon === 'career' ? 'over their careers' : `next ${plural(days, 'day')}`}`, good ? signed(result.gain) : 'Keep as is',
          good ? `≈ ${signed(result.gain / days)} a day · game money after wages, at today's prices` : dropped ? `Leaves out ${left}, below the minimum gain` : 'No more profitable arrangement found', good ? ' is-big' : ' is-big is-flat')}
        ${tile('Moves', moved.length, moved.length ? (payback > 1 ? `pays back by day ${payback}` : 'pays off from day 1') : 'none worth it')}
        ${switchTo.size ? tile('Product switches', switchTo.size, 'gains at both prices on the Products tab') : ''}
        ${tile('Tools used', `${used}<span class="tr-muted"> / ${manual.length}</span>`, !manual.length ? 'none available' : used < manual.length ? `${manual.length - used} left unused` : 'all in use')}
        ${tile('Horizon', `${days} d`, settings.horizon === 'career' ? (last ? `${esc(last.name)} retires last, after ${EC.workingDays(last)} working days` : 'until retirement') : 'fixed window')}
        ${tile('Planned', `${planned.length}<span class="tr-muted"> / ${snapshot.companies.length}</span>`, `companies${plannedOff ? `, ${plannedOff} disabled` : ''} · ${plural(plannedPeople.length, 'employee')}${pinned ? ` · ${pinned} kept in place` : ''}`)}</div>`;

      // Chart markers: retirements, and tools wearing out, inside the horizon.
      const events = [];
      for (const e of plannedPeople) { const d = EC.workingDays(e); if (d > 0 && d < days) events.push({ day: d, text: `${e.name} retires` }); }
      for (const a of result.arrangement) {
        const t = a.tool && tool(a.tool), d = t && t.hours / 24;
        if (d > 0 && d < days && planned.some(c => c.id === a.company)) events.push({ day: d, text: `${emp(a.employee).name}'s ${tierName(tiered(t), 'hammer')} wears out` });
      }
      const drawn = days > 1 ? chart(baseline, proposed, days, events) : null;
      chartData = drawn?.data || null;
      const head = cancelled ? '<p class="tr-warn">Search cancelled. This is the best arrangement it found before you cancelled. Every step is valid, but a finished search may find more.</p>' : '';
      out.innerHTML = `${head}${drawn ? `<section class="tr-asg-box">${drawn.html}</section>` : ''}
        <section class="tr-asg-box" aria-labelledby="plan-steps-heading"><h4 id="plan-steps-heading">${items.length ? `Recommended ${switchTo.size ? 'product switches, ' : ''}moves and tool assignments` + ' <span class="tr-muted">· then reload employees</span>' : 'No changes'}</h4>
          ${items.length ? `<ol class="tr-asg-steps">${items.map(stepHtml).join('')}</ol>` : `<p class="tr-muted">${dropped ? `No change clears the minimum gain ${over(days)}` : `No profitable change found ${over(days)}`}. Tools can remain unused.</p>`}
          ${dropped ? `<p class="tr-muted">The plan leaves out ${esc(left)}. A change must gain at least ${signed(bar.floor)}, or ${signed(bar.recentFactor * bar.floor)} for someone moved in the last ${bar.recentHours / 24} days, after a margin for price changes.</p>` : ''}
          ${coworkers.length ? `<details class="tr-more"><summary>${plural(coworkers.length, 'coworker')} ${coworkers.length === 1 ? 'is' : 'are'} affected <em>· ${signed(coworkers.reduce((v, { r, b }) => v + r.value - b.value, 0))}, included above</em></summary>
            <p class="tr-muted">They stay where they are, but who joins or leaves changes their traits, happiness or pay comparisons.</p><ul class="tr-asg-coworkers">${coworkers.map(coworkerHtml).join('')}</ul></details>` : ''}
        </section>
        ${result.excluded.length ? `<section class="tr-plan-excluded"><h4>Not planned</h4><p class="tr-muted">These companies keep their employees and tools exactly as they are. Their profit is not in the totals above.</p><ul>${result.excluded.map(x => `<li><strong>${place(x.company)}</strong>: ${esc(x.reason.replace(/^Not planned: /, ''))}</li>`).join('')}</ul></section>` : ''}
        ${result.warnings.length ? `<ul class="tr-warn">${result.warnings.map(w => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}
        <p class="tr-muted tr-asg-foot">${result.partial ? 'Partial search' : 'Best arrangement found'} after ${result.search.candidates.toLocaleString()} comparisons in ${plural(result.search.rounds, 'round')} (${result.search.projections.toLocaleString()} of at most ${result.search.maxProjections.toLocaleString()} roster projections)${result.search.limited ? '. The search hit its limit, so a better arrangement may exist' : ''}.</p>`;

      // Tool cards learn who gets each tool, or why it stays unused.
      const holders = new Map(result.arrangement.filter(a => a.tool).map(a => [a.tool, emp(a.employee).name]));
      const unusedWhy = () => ({ text: 'No gain found' });
      // A card that had focus keeps it through the redraw.
      const shelfEl = $('[data-plan-shelf]'), had = shelfEl.contains(document.activeElement) ? document.activeElement : null;
      const again = had && (had.dataset.spare ? `[data-spare="${CSS.escape(had.dataset.spare)}"]` : had.dataset.equippedEdit ? `[data-equipped-edit="${CSS.escape(had.dataset.equippedEdit)}"]` : null);
      shelfEl.innerHTML = shelf(getTeam(), { holders, unusedWhy });
      if (again) shelfEl.querySelector(again)?.focus({ preventScroll: true });
      $('[data-plan-tools-sum]').innerHTML = toolSummary(getTeam(), holders);
    }

    function hoverChart(ev) {
      const hit = ev.target.closest?.('[data-chart-hit]');
      const wrap = root.querySelector('.tr-asg-chart');
      if (!wrap || !chartData) return;
      const tip = wrap.querySelector('.tr-asg-tip'), cross = wrap.querySelector('[data-chart-cross]');
      if (!hit) { tip.hidden = true; cross.style.display = 'none'; return; }
      const { now, plan, x, y, W, days, events } = chartData, svg = wrap.querySelector('svg'), r = svg.getBoundingClientRect();
      const vx = (ev.clientX - r.left) / r.width * W;
      let d = 0;
      for (let i = 0; i <= days; i++) if (Math.abs(x(i) - vx) < Math.abs(x(d) - vx)) d = i;
      cross.style.display = '';
      const line = cross.querySelector('line'), [p, n] = cross.querySelectorAll('circle');
      line.setAttribute('x1', x(d)); line.setAttribute('x2', x(d));
      p.setAttribute('cx', x(d)); p.setAttribute('cy', y(plan[d])); n.setAttribute('cx', x(d)); n.setAttribute('cy', y(now[d]));
      const notes = events.filter(e => e.day > d - 1 && e.day <= d).map(e => `<div class="tr-muted">${esc(e.text)}</div>`).join('');
      tip.innerHTML = `<b>${d ? `Day ${d}` : 'Now'}</b><div>Proposed <b>${num(plan[d], 1)}</b></div><div class="tr-muted">Keep as is <b>${num(now[d], 1)}</b></div>
        <div class="${plan[d] - now[d] < 0 ? 'tr-asg-neg' : 'tr-asg-pos'}">Gain <b>${signed(plan[d] - now[d], 1)}</b></div>${notes}`;
      tip.hidden = false;
      const px = x(d) / W * r.width;
      tip.style.left = `${px > r.width * 0.6 ? px - tip.offsetWidth - 12 : px + 12}px`;
    }
    root.addEventListener('pointermove', hoverChart);
    root.addEventListener('pointerleave', hoverChart);

    function fail(message) {
      stop(); setRunning(false);
      if (best) { renderResult(best.result, best.snapshot, { cancelled: true }); status(`<span class="tr-warn">${esc(message)} Showing the best arrangement found before the error.</span>`); }
      else { status(''); renderResult({ valid: false, errors: [message] }); }
    }

    // auto: started by the page after a load, so a field error doesn't open the editor.
    function run({ auto = false } = {}) {
      const team = getTeam();
      if (!team || !getMarket()?.ppValue) return;
      const errors = fieldErrors(settings, equippedIds(team));
      if (errors.length) {
        status(`<span class="tr-warn">Fix ${plural(errors.length, 'tool')} marked below${auto ? ', then compare' : ' before comparing'}.</span>`);
        if (auto) return;
        const [first] = errors[0];
        openEquipped(first.replace(/^plan-equipped-/, ''), errors.filter(([id]) => id === first));
        return;
      }
      const prepared = snapshotOf(team, getMarket(), settings);
      if (prepared.errors.length) { status(''); renderResult({ valid: false, errors: prepared.errors }); return; }
      runId++; stop(); best = null;
      const id = runId, snapshot = prepared.snapshot;
      const started = Date.now();
      $('[data-plan-result]').classList.add('is-stale'); $('[data-plan-hero]').classList.add('is-stale');
      busy(`Comparing employee placements and tools ${over(snapshot.days)}…`);
      setRunning(true);
      onResult({ running: true });
      try { worker = take(); }
      catch (err) { console.warn('[planner] worker failed', err); fail('The planner could not start in this browser.'); return; }
      // Without the helper, the search makes the comparison itself.
      let port = null;
      try {
        if (alongside) {
          helper = take();
          const channel = new MessageChannel();
          helper.onerror = ev => { ev.preventDefault?.(); if (running === id) worker.postMessage({ kind: 'compare:lost' }); };
          helper.postMessage({ kind: 'compare', snapshot, port: channel.port2 }, [channel.port2]);
          port = channel.port1;
        }
      } catch (err) { console.warn('[planner] comparison worker failed', err); helper?.terminate(); helper = null; port = null; }
      running = id;
      worker.onmessage = ({ data }) => {
        if (data?.runId !== id || running !== id) return;
        if (data.type === 'progress') {
          best = { result: data.result, snapshot };
          const seconds = Math.round((Date.now() - started) / 1000);
          busy(`Searching… round ${data.result.search.rounds}, ${data.result.search.candidates.toLocaleString()} comparisons${seconds ? `, ${seconds} s` : ''}. Best so far ${signed(data.result.gain)} ${over(snapshot.days)}.`);
          return;
        }
        stop(); setRunning(false); settled('Search finished.');
        renderResult(data.result, snapshot);
      };
      worker.onerror = ev => { ev.preventDefault?.(); console.warn('[planner] worker error', ev.message); if (running === id) fail('The planner stopped unexpectedly. Reload the page and try again.'); };
      worker.onmessageerror = () => { if (running === id) fail('The planner sent an unreadable result. Reload the page and try again.'); };
      try { worker.postMessage({ runId: id, snapshot, port }, port ? [port] : []); }
      catch (err) { console.warn('[planner] postMessage failed', err); fail('The planner could not receive the employee data.'); }
    }

    function cancel() {
      if (!worker) return;
      runId++; stop(); setRunning(false);
      if (best) { renderResult(best.result, best.snapshot, { cancelled: true }); settled('Search cancelled. Showing the best arrangement found.'); }
      else {
        status('<span class="tr-muted">Search cancelled before any improvement was found.</span>');
        for (const el of [$('[data-plan-result]'), $('[data-plan-hero]')]) { el.innerHTML = ''; el.classList.remove('is-stale'); }
        chartData = null;
      }
      $('[data-plan-run]').focus();
    }

    root.addEventListener('click', ev => {
      const b = ev.target.closest('button'); if (!b || b.disabled) return;
      if (b.dataset.spare) openSpare(b.dataset.spare);
      else if (b.dataset.sparesRestore !== undefined) { settings.gone = []; save(); redrawShelf(null); stale(); }
      else if (b.dataset.equippedEdit) openEquipped(b.dataset.equippedEdit, fieldErrors({ equippedHours: settings.equippedHours }, [b.dataset.equippedEdit]));
      else if (b.dataset.planHorizon) {
        if (settings.horizon === b.dataset.planHorizon) return;
        settings.horizon = b.dataset.planHorizon;
        for (const x of root.querySelectorAll('[data-plan-horizon]')) x.setAttribute('aria-pressed', String(x === b));
        save(); stale();
      } else if (b.dataset.planPin) {
        const on = b.getAttribute('aria-pressed') !== 'true';
        b.setAttribute('aria-pressed', String(on));
        settings.pinned = on ? [...new Set([...settings.pinned, b.dataset.planPin])] : settings.pinned.filter(id => id !== b.dataset.planPin);
        $('[data-plan-pins-sum]').innerHTML = pinSummary(getTeam().companies.flatMap(entry => activeOf(entry).map(e => ({ e }))));
        save(); stale();
      } else if (b.dataset.planRun !== undefined) run();
      else if (b.dataset.planCancel !== undefined) cancel();
    });
    refresh();
    warm();
    return {
      refresh,
      run,
      cardSettings: () => JSON.parse(JSON.stringify(settings)),
      // Opened from the roster: focus the planner's Compare button.
      reveal() {
        root.querySelector('[data-plan-run]')?.focus({ preventScroll: true });
      },
    };
  }
  // An indeterminate progress bar for work whose length isn't known. Its
  // phase follows the clock, so redrawing it every progress message doesn't
  // restart the sweep (styles.css .tr-refine-bar, 1.4 s a sweep).
  const BUSY_MS = 1400;
  const busyBar = () => `<div class="tr-refine-bar" aria-hidden="true"><i style="animation-delay:${-(performance.now() % BUSY_MS).toFixed(0)}ms"></i></div>`;
  // Card valuations run on a few workers, each with its own session of the
  // same snapshot. A batch is split by employee, and each idle worker takes
  // the most urgent employee left, preferring ones it has priced before
  // (its caches hold them). Revision changes discard every quote, including
  // replies already queued by a terminated worker. Settled batches are kept
  // for reuse, least recently asked for first, up to this many; pending ones
  // stay until answered or cancelled.
  // The keep step runs on the same workers, a company per job (`kind:
  // 'keep'`, subject `keep:<company>`). Its first pass builds tables the
  // worker keeps for the company's later passes, so a company's jobs go
  // back to the worker that ran it before, and only the first
  // `keepWorkers` workers take them.
  const SETTLED_KEPT = 200;
  const cardWorkers = () => Math.max(1, Math.min(4, (globalThis.navigator?.hardwareConcurrency || 2) - 1));
  const KEEP_WORKERS = 4;
  function createCardPricer({ workerFactory, onUpdate = () => {}, workers: size = cardWorkers(), keepWorkers = KEEP_WORKERS }) {
    let pool = [], queue = [], revision = null, generation = 0, serial = 0, order = 0, failure = null;
    const batches = new Map();
    function prune() {
      let settled = 0;
      for (const b of batches.values()) if (b.status !== 'pending') settled++;
      for (const [key, b] of batches) {
        if (settled <= SETTLED_KEPT) break;
        if (b.status !== 'pending') { batches.delete(key); settled--; }
      }
    }
    const stopAll = () => { for (const w of pool) w.worker.terminate(); pool = []; queue = []; };
    const fail = reason => {
      stopAll();
      failure = reason;
      for (const batch of batches.values()) if (batch.status === 'pending') Object.assign(batch, { status: 'fallback', reason });
      onUpdate();
    };
    function settle(batch) {
      const [only] = batch.groups;
      Object.assign(batch, batch.jobs.length === 1 && only.valid === false
        ? { status: 'fallback', reason: only.reason || 'Projection could not finish.' }
        : { status: 'done', result: { valid: true, groups: batch.groups } });
      batch.jobs = null;
      prune();
      onUpdate();
    }
    // The worker that has run a subject, if any.
    const holder = subjectId => pool.find(slot => slot.seen.has(subjectId));
    function pump() {
      for (const [n, slot] of pool.entries()) {
        if (slot.task || !queue.length) continue;
        const takes = t => t.job.kind !== 'keep' || n < keepWorkers && (holder(t.job.subjectId) ?? slot) === slot;
        const fresh = t => slot.seen.has(t.job.subjectId) ? 0 : 1;
        const before = (x, y) => x.batch.priority - y.batch.priority || fresh(x) - fresh(y) || x.order - y.order;
        let at = -1;
        for (let i = 0; i < queue.length; i++) if (takes(queue[i]) && (at < 0 || before(queue[i], queue[at]) < 0)) at = i;
        if (at < 0) continue;
        const [task] = queue.splice(at, 1);
        slot.task = task; slot.seen.add(task.job.subjectId);
        try { slot.worker.postMessage({ kind: task.job.kind === 'keep' ? 'keep' : 'cards', generation, id: task.batch.id, index: task.index, job: task.job }); }
        catch { slot.task = null; task.batch.groups[task.index] = { valid: false, reason: 'The worker could not receive this batch.' }; if (!--task.batch.left) settle(task.batch); }
      }
    }
    function spawn(gen, snapshot) {
      const slot = { worker: workerFactory(), task: null, seen: new Set() };
      slot.worker.onmessage = ({ data }) => {
        if (gen !== generation || data.generation !== gen) return;
        const task = slot.task;
        slot.task = null;
        if (task && task.batch.id === data.id && task.index === data.index && task.batch.status === 'pending' && !task.batch.cancelled) {
          task.batch.groups[task.index] = data.result;
          if (!--task.batch.left) settle(task.batch);
        }
        pump();
      };
      slot.worker.onerror = () => { if (gen === generation) fail('The valuation worker failed.'); };
      slot.worker.onmessageerror = () => { if (gen === generation) fail('The valuation worker returned an unreadable batch.'); };
      slot.worker.postMessage({ kind: 'cards:begin', generation: gen, snapshot });
      return slot;
    }
    function reset(key, snapshot) {
      if (revision === key) return;
      revision = key; generation++; stopAll(); batches.clear(); failure = null;
      if (!snapshot) { failure = 'No verified workforce is loaded.'; return; }
      try { for (let i = 0; i < size; i++) pool.push(spawn(generation, snapshot)); }
      catch { if (!pool.length) failure = 'A valuation worker is unavailable in this browser.'; }
    }
    // Move a queued batch: up when a prefetched hand comes on screen, back when superseded.
    function reprioritize(key, priority) {
      const batch = batches.get(key);
      if (batch?.status === 'pending') batch.priority = priority;
    }
    // Drop a batch nothing shows any more; asking again re-queues it.
    // Employees already being priced finish unseen.
    function cancel(key) {
      const batch = batches.get(key);
      if (!batch) return;
      batches.delete(key);
      if (batch.status !== 'pending') return;
      batch.cancelled = true;
      queue = queue.filter(t => t.batch !== batch);
    }
    function request(key, jobs, priority = 2) {
      const known = batches.get(key);
      if (known) {
        batches.delete(key); batches.set(key, known);
        if (priority < known.priority) reprioritize(key, priority);
        return known;
      }
      const batch = { id: ++serial, status: failure ? 'fallback' : 'pending', reason: failure, priority };
      batches.set(key, batch);
      if (!failure) {
        Object.assign(batch, { jobs, groups: new Array(jobs.length), left: jobs.length });
        for (const [index, job] of jobs.entries()) queue.push({ batch, index, job, order: ++order });
        if (!jobs.length) settle(batch);
        pump();
      }
      prune();
      return batch;
    }
    return { reset, request, reprioritize, cancel, get generation() { return generation; },
      dispose() { generation++; stopAll(); batches.clear(); } };
  }
  return { mount, busyBar, sanitize, fieldErrors, snapshotOf, dailyTrainings, careerDays, createCardPricer, toolLogOf, readToolLog, sparesOf, observeEquipped, breakEven, planCards };
})();
if (typeof module !== 'undefined') module.exports = EmployeeAssignments;
