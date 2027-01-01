/* Tools from the game, and the advisory workforce planner. No game mutations. */
const EmployeeAssignments = (() => {
  const EP = typeof module !== 'undefined' ? require('./employee-planner.js') : EmployeePlanner;
  const EC = typeof module !== 'undefined' ? require('./employee-core.js') : EmployeeCore;
  const EM = typeof module !== 'undefined' ? require('./employee-model.js') : EmployeeModel;
  const Economy = typeof module !== 'undefined' ? require('./economy-core.js') : EconomyCore;
  const { num, day: dayText, time } = typeof module !== 'undefined' ? require('./figures.js') : Figures;
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const title = code => EC.TRAIT[code]?.name || code;
  const hoursUntil = (date, now) => date ? Math.max(0, (Date.parse(date) - now) / 36e5) : Infinity;
  // Someone gets a specialization day and ages a day on each UTC day they
  // work, the day of their return included, and on no day fully away. The
  // model counts one for each day from now, so this is how many of those an
  // absence until `back` misses. `last` is the day of their last one: when
  // they return today without today's, it is still to come (-1).
  const utcDay = ms => Math.floor(ms / 864e5);
  const daysMissed = (back, now, last) => {
    const days = utcDay(back) - utcDay(now);
    return days > 0 ? days - 1 : utcDay(Date.parse(last)) >= utcDay(now) ? 0 : -1;
  };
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
  // its label adds the bonus as plain text, then what toolNames adds, the
  // capacity left and a holder: "Forge Hammer +15% · 68.2% left · spare".
  const tierName = (t, plain = 'Hammer') => TOOL_TIERS[t.tier - 1]?.[0] || plain;
  const toolLabel = t => [`${tierName(t)} +${Math.round(Number(t.bonus) || 0)}%`, t.life, t.owner].filter(Boolean).join(' · ');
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
  const pctText = hours => num(Number(toPct(hours)));
  const ITEM_ID = /^[\w-]{1,64}$/;
  /* Names a snapshot's tools the way the game tells them apart: the tier and
   * bonus, then the capacity left as the game shows it, a percentage
   * ("68.2% left"). Where two tools would still read the same, the holder
   * follows ("held by Aoife", or "spare"). Returns (t, self) => the tool with
   * `tier`, `hours`, `life` and `owner` for toolLabel and toolHtml; t needs
   * only its snapshot id, and `self`, the employee the text is about, needs
   * no holder for their own tool. `later`: the text is about a handoff to
   * come, by when the tool has less left, so its capacity reads "left now". */
  function toolNames(snapshot, tiers) {
    const full = t => { const s = snapshot.tools.find(x => x.id === t.id); return { ...s, ...t, tier: t.tier ?? tiers.get(t.id), hours: t.hours ?? s?.hours }; };
    const life = t => t.hours != null && Number.isFinite(Number(t.hours)) ? `${pctText(Math.max(0, Number(t.hours)))}% left` : null;
    const key = t => [t.tier, Math.round(Number(t.bonus) || 0), life(t)].join('|');
    const count = new Map();
    for (const t of snapshot.tools) { const k = key(full(t)); count.set(k, (count.get(k) || 0) + 1); }
    return (t, self, later = false) => {
      const f = full(t), holder = f.holder && snapshot.employees.find(e => e.id === f.holder);
      const owner = count.get(key(f)) > 1 && !(self && f.holder === self) ? holder ? `held by ${holder.name}` : f.holder ? null : 'spare' : null;
      return { ...f, life: life(f) && later ? `${life(f)} now` : life(f), owner };
    };
  }
  // equippedHours: by game item ID, the capacity the player corrected an
  // equipped tool to (`left`, in hours) and what the game said then (`state`).
  // seenEquipped: by game item ID, each tool's capacity when last seen
  // equipped, which it keeps once unequipped. gone: spares marked as no longer
  // owned, for losses the transaction log does not show. still: old ones the
  // player says they still have, which would be left out as worn out.
  // minMax: hidden, no UI yet. True turns off the planner's minimum gain
  // (EmployeeModel.CHURN) and recommends the pure maximum. To turn it on,
  // edit the saved settings in the browser console, then reload:
  //   k = Object.keys(localStorage).find(k => k.startsWith('tr-assignments-v1:'));
  //   localStorage[k] = JSON.stringify({ ...JSON.parse(localStorage[k]), minMax: true })
  // runCompanies: the most companies the plan may run, null for as many as
  // the owner's Companies skill allows.
  const defaults = () => ({ horizon: 'career', equippedHours: {}, pinned: [], seenEquipped: {}, gone: [], still: [], minMax: false, runCompanies: null });

  /* Saved settings are untrusted: rebuild them field by field and say what
   * was dropped, rather than failing later on a malformed value. */
  function sanitize(raw) {
    const settings = defaults(), notices = [];
    if (raw == null) return { settings, notices };
    if (typeof raw !== 'object' || Array.isArray(raw)) return { settings, notices: ['Saved planner inputs were unreadable and have been reset.'] };
    if (raw.horizon !== undefined) {
      if (HORIZONS.includes(String(raw.horizon))) settings.horizon = String(raw.horizon);
      else notices.push('The saved horizon was invalid and has been reset to careers.');
    }
    if (raw.minMax === true) settings.minMax = true;
    if (Number.isInteger(raw.runCompanies) && raw.runCompanies >= 0) settings.runCompanies = raw.runCompanies;
    const object = v => v && typeof v === 'object' && !Array.isArray(v);
    if (object(raw.equippedHours)) {
      const saved = Object.entries(raw.equippedHours);
      for (const [id, t] of saved) {
        if (!ITEM_ID.test(id) || !object(t) || !Number.isFinite(t.state) || !Number.isFinite(t.left) || t.left < 0 || t.left > TOOL_HOURS) continue;
        settings.equippedHours[id] = { left: t.left, state: t.state };
      }
      // Corrections were once an employee's, whatever tool they held.
      if (saved.some(([, t]) => !object(t))) notices.push("The tool capacities you corrected were removed: a correction now lasts until the game's own figure changes. Correct them again if they are still off.");
    }
    if (object(raw.seenEquipped)) {
      for (const [id, t] of Object.entries(raw.seenEquipped)) {
        if (!ITEM_ID.test(id) || !object(t) || !Number.isFinite(t.hours) || t.hours < 0 || t.hours > TOOL_HOURS) continue;
        settings.seenEquipped[id] = { hours: t.hours, at: Number.isFinite(t.at) ? t.at : 0,
          holder: typeof t.holder === 'string' ? t.holder.slice(0, 60) : '', company: typeof t.company === 'string' ? t.company.slice(0, 64) : '' };
      }
    }
    // Marks are added at the end: the newest 500 are kept.
    for (const mark of ['gone', 'still']) if (Array.isArray(raw[mark])) settings[mark] = [...new Set(raw[mark].filter(id => typeof id === 'string' && ITEM_ID.test(id)))].slice(-500);
    if (Array.isArray(raw.pinned)) settings.pinned = [...new Set(raw.pinned.filter(id => typeof id === 'string' && id.length <= 64))];
    return { settings, notices };
  }

  /* The hours the player says an equipped tool has left, while the game
   * still says what it said when they did: undefined once it has worn
   * further, and for any other tool. */
  const correctedHours = (tool, settings) => {
    const t = settings.equippedHours[tool?._id];
    return t && t.state === tool.state ? t.left : undefined;
  };
  // The hours the tool an employee holds has left: the player's correction, or
  // what the game says. A worn-out tool stays on its holder at 0, and the game
  // lists it for nobody else: it counts as no tool.
  const hoursLeft = (tool, settings) => correctedHours(tool, settings) ?? Math.max(0, tool.state / (tool.maxState || 100) * TOOL_HOURS);
  const isWorn = (tool, settings) => !!tool && hoursLeft(tool, settings) <= 0;
  /* The corrections that still hold for the tools `equipped` now, and those
   * of tools nobody holds, less the ones a full list of `owned` tools lacks. */
  function correctionsLeft(corrections, equipped, owned = null) {
    const now = new Map(equipped.map(t => [t._id, t])), listed = owned && new Set(owned.map(t => t.id));
    return Object.fromEntries(Object.entries(corrections).filter(([id, t]) => now.has(id) ? now.get(id).state === t.state : !listed || listed.has(id)));
  }

  // A disabled company's record says when it was, and so does each of its
  // employees'.
  const isDisabled = entry => !!entry.company.disabledAt || activeOf(entry).some(e => e.companyDisabled);
  /* A team's company as it is once it runs: a working one as it is, a
   * disabled one with its employees' production bonus as they get it then.
   * They report no bonus from its manager while it is disabled, so that is
   * added back. */
  function turnedOn(entry) {
    if (!isDisabled(entry)) return entry;
    return { ...entry, company: { ...entry.company, disabledAt: null },
      employees: entry.employees.map(e => {
        const list = e.productionBonus?.contributions;
        const add = Array.isArray(list) && entry.managerPct && !list.some(c => c.source === 'manager');
        return { ...e, companyDisabled: false,
          ...(add ? { productionBonus: { ...e.productionBonus, total: e.productionBonus.total + entry.managerPct, contributions: [...list, { source: 'manager', percent: entry.managerPct }] } } : {}) };
      }) };
  }
  const activeOf = entry => entry.employees.filter(e => !e.leftAt);
  /* How many trainings a whole day gives an employee of `entry`: one, and
   * an even share of the two extra ones each Trainer beside them gives the
   * company. They are shared by the coworkers with trainings left, so a
   * share can be a part of one. The model's projection counts them alike.
   * The game's own trainingsPerDay is today's only: once a coworker has used
   * the extra ones it says 1 for the others until 00:00 UTC, and it still
   * says 3 for someone who used them and then moved away. */
  const learns = e => (e.potentialMax || 0) > (e.potential || 0);
  const trainingsADay = (emp, entry) => {
    const others = activeOf(entry).filter(e => e._id !== emp._id && !(EC.workingDays(e) <= 0));
    return others.filter(e => e.traits?.some(t => t.code === 'trainer'))
      .reduce((n, trainer) => n + 2 / (1 + others.filter(e => e !== trainer && learns(e)).length), 1);
  };
  /* How many companies the owner has on, and the most they can run: as many
   * as their Companies skill allows of those they own. Null when the skill
   * didn't load. */
  function runRange(team) {
    if (team?.companyLimit == null) return null;
    const on = team.companies.filter(x => !isDisabled(x)).length;
    return { on, most: Math.min(team.companies.length, Math.max(team.companyLimit, on)) };
  }
  /* A team with the companies a plan enables on and those it disables off
   * (planBrief's `companies`); the team itself when it does neither. */
  function teamAfter(team, companies) {
    const { enabled = [], disabled = [] } = companies || {};
    if (!enabled.length && !disabled.length) return team;
    const at = new Date().toISOString();
    return { ...team, companies: team.companies.map(x => enabled.includes(x.company._id) ? turnedOn(x)
      : disabled.includes(x.company._id) ? { ...x, company: { ...x.company, disabledAt: at } } : x) };
  }
  /* Whether the planner picks which companies run: the owner has a disabled
   * one, or wants fewer than run today. { limit, the most that may run }, or
   * null when it takes them as they are, or the skill didn't load. */
  function picksRunning(team, settings) {
    const range = runRange(team);
    if (!range) return null;
    const limit = Math.min(settings.runCompanies ?? Infinity, Math.max(team.companyLimit, range.on));
    return range.on < team.companies.length || limit < range.on ? { limit } : null;
  }
  // The companies whose record or employee list didn't load (team.missing has
  // those without a record), and whether every one's did.
  const unloadedOf = team => new Set([...team.companies.filter(x => x.rosterMissing).map(x => x.company._id), ...(team.missing || []).map(x => x.id)]);
  const isWhole = team => !unloadedOf(team).size;

  /* The transaction log lists each tool an account gets (toolbox openings,
   * crafting, item market buys) and loses (dismantling, item market sales),
   * with the game item ID its employees later show. Rows may come in any
   * order. Returns the tools still owned: [{ id, type, bonus, at, how }].
   *
   * A tool that wears out leaves no row. `mine`, where the game's own list
   * was seen ({ at, tools: [{ _id, code, skills, state, maxState, used }] },
   * those in store and those in use, `used`), settles that: what the log had
   * by then and the list lacks is gone, and the list's tools come with their
   * `hours` left, `listed` when, and whether `used`. */
  function toolLogOf(userId, rows, mine = null) {
    const owned = new Map(), lost = new Set();
    const sorted = rows.filter(x => x && typeof x === 'object' && Number.isFinite(Date.parse(x.createdAt)))
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    for (const x of sorted) {
      const item = x.item, type = EM.toolTypeOfCode(item?.code);
      if (!type || typeof item._id !== 'string' || !ITEM_ID.test(item._id)) continue;
      const kind = x.transactionType;
      if (kind === 'dismantleItem' || (kind === 'itemMarket' && x.sellerId === userId && x.buyerId !== userId)) { owned.delete(item._id); lost.add(item._id); }
      else if (['openCase', 'craftItem', 'itemMarket'].includes(kind)) {
        owned.set(item._id, { id: item._id, type, tier: toolTier(item.code), bonus: Number(item.skills?.production) || 0, at: x.createdAt,
          how: kind === 'openCase' ? 'toolbox' : kind === 'craftItem' ? 'crafted' : 'bought' });
      }
    }
    if (mine) {
      const listed = new Map(mine.tools.map(t => [t._id, t]));
      for (const t of [...owned.values()]) if (!listed.has(t.id) && Date.parse(t.at) <= mine.at) owned.delete(t.id);
      for (const [id, t] of listed) {
        const type = EM.toolTypeOfCode(t.code);
        // Lost since the list was seen, or no tool.
        if (!type || (!owned.has(id) && lost.has(id))) continue;
        owned.set(id, { ...(owned.get(id) || { id, type, tier: toolTier(t.code), bonus: Number(t.skills?.production) || 0, at: new Date(mine.at).toISOString(), how: 'listed' }),
          hours: Math.max(0, Math.min(TOOL_HOURS, t.state / (t.maxState || 100) * TOOL_HOURS)) || 0, listed: mine.at, used: !!t.used });
      }
    }
    return [...owned.values()];
  }

  /* Spare tools: those the account owns, less the ones equipped now and those
   * marked gone. A tool last seen equipped in a company that did not load, or
   * whose roster didn't, is taken as still there; while there is one, so is a
   * tool never seen equipped, since someone there may wear it. Capacity left
   * is the last reading while equipped or what the game's own list said, the
   * lower of the two: a tool only wears. One with neither is taken as new.
   * Spent tools are left out. With `now`, when the log was read, those that
   * have had time to wear out unseen are `old` (wornBy): no plan counts them. */
  function sparesOf(owned, equippedIds, settings, unloaded = new Set(), now = null) {
    if (!owned) return [];
    const skip = new Set([...equippedIds, ...settings.gone]);
    const maybeWorn = t => unloaded.size && (!settings.seenEquipped[t.id] || unloaded.has(settings.seenEquipped[t.id].company));
    return owned.filter(t => !skip.has(t.id) && !maybeWorn(t)).map(t => {
      const seen = settings.seenEquipped[t.id] || null;
      const old = now != null && !settings.still.includes(t.id) && now >= wornBy(t, seen);
      return { ...t, hours: Math.min(seen?.hours ?? TOOL_HOURS, t.hours ?? TOOL_HOURS), seen, ...(old ? { old } : {}) };
    }).filter(t => t.hours > 0);
  }
  /* The earliest a tool nobody holds can have worn out, by what was last
   * known of it: the reading on an employee, the game's own list, or that it
   * was new when it came. Worn an hour an hour at most. One in store when the
   * list was seen would have had to be put to use first, so it is given a new
   * tool's time. */
  function wornBy(t, seen) {
    const [from, hours] = t.listed != null && !(seen?.at > t.listed) ? [t.listed, t.used ? t.hours : TOOL_HOURS]
      : seen ? [seen.at, seen.hours] : [Date.parse(t.at), TOOL_HOURS];
    return from + hours * 36e5;
  }

  /* Records each equipped tool's capacity and when it was read, so both are
   * known once unequipped. With the full list of owned tools, readings for
   * tools no longer owned are dropped. */
  function observeEquipped(seen, equipped, owned = null, now = Date.now()) {
    const next = { ...seen };
    for (const t of equipped) next[t.id] = { hours: t.hours, at: now, holder: t.holder, company: t.company };
    if (owned) {
      const keep = new Set([...owned.map(t => t.id), ...equipped.map(t => t.id)]);
      for (const id of Object.keys(next)) if (!keep.has(id)) delete next[id];
    }
    return next;
  }
  // What the game says a worn tool has left, in hours.
  const estimateHours = e => String(Math.round(e.toolItem.state / (e.toolItem.maxState || 100) * (TOOL_HOURS * 10)) / 10);
  // When each team's equipped tools were recorded: once, whoever asks first.
  const seenAt = new WeakMap();
  /* The planner inputs as a load of `team` leaves them: the capacities it
   * reads recorded, and what it outdates dropped (corrections the game's
   * figure has moved past, marks on tools the full history no longer has). */
  function settingsAfter(settings, team) {
    if (!seenAt.has(team)) seenAt.set(team, Date.now());
    const owned = team.toolLog?.complete ? team.toolLog.owned : null, listed = owned && new Set(owned.map(t => t.id));
    const held = team.companies.flatMap(entry => activeOf(entry).filter(e => e.toolItem).map(e => ({ e, company: entry.company._id })));
    const next = { ...settings, equippedHours: correctionsLeft(settings.equippedHours, held.map(({ e }) => e.toolItem), owned) };
    next.seenEquipped = observeEquipped(settings.seenEquipped, held.filter(({ e }) => e.toolItem._id).map(({ e, company }) => ({ id: e.toolItem._id,
      hours: Math.max(0, Math.min(TOOL_HOURS, Number(correctedHours(e.toolItem, next) ?? estimateHours(e)) || 0)), holder: e.name, company })), owned, seenAt.get(team));
    if (listed) for (const mark of ['gone', 'still']) next[mark] = settings[mark].filter(id => listed.has(id));
    return next;
  }
  const equippedToolIds = team => team.companies.flatMap(activeOf).filter(e => e.toolItem?._id).map(e => e.toolItem._id);
  // team.toolLog: { owned, complete, at (when it was read) } from the page's load, or null when it failed.
  const allSpares = (team, settings) => sparesOf(team.toolLog?.owned || null, equippedToolIds(team), settings, unloadedOf(team), team.toolLog?.at);
  const sparesFor = (team, settings) => allSpares(team, settings).filter(t => !t.old);
  // The snapshot's tools carry no tier: id → each one's, from its item code.
  const toolTiers = (team, settings) => new Map([...sparesFor(team, settings).map(t => [`spare:${t.id}`, t.tier]),
    ...team.companies.flatMap(activeOf).filter(e => e.toolItem).map(e => [`equipped:${e._id}`, toolTier(e.toolItem.code)])]);
  // The game's own id for each of the snapshot's tools (EmployeeKeptPlan's `items`).
  const toolItems = (team, settings) => new Map([...sparesFor(team, settings).map(t => [`spare:${t.id}`, t.id]),
    ...team.companies.flatMap(activeOf).filter(e => e.toolItem?._id && !isWorn(e.toolItem, settings)).map(e => [`equipped:${e._id}`, e.toolItem._id])]);
  // A happiness or bonus contribution from one of the employee's own traits.
  const ownTrait = c => !!c.code || c.reason === 'trait' || c.source === 'trait' || !!EC.TRAIT[c.source];
  // Happiness points an employee loses, averaged over
  // their working life. A temporary loss (one with `until`, like an event's
  // −10 for 3 days) counts for the share of that life it lasts; with
  // `lasting`, only the losses that don't expire count.
  // `shared` leaves out the employee's own traits' losses (Homesick…).
  // The hours they are still away (`awayHours`) are left out of both: a loss
  // that ends before they are back costs nothing.
  function lifeLoss(x, { lasting = false, shared = false, now, awayHours = 0 }) {
    const hours = Math.max(1, EC.workingDays(x) * 24 - awayHours);
    return (x.happinessBreakdown?.contributions || []).reduce((a, c) => {
      if (!(c.delta < 0) || shared && ownTrait(c)) return a;
      if (!c.until) return a - c.delta;
      const left = Math.max(0, (Date.parse(c.until) - now) / 36e5 - awayHours);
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
  // The team's projected self-work in the companies it has on: the host's
  // is by those on when it was read (teamAfter turns others on and off).
  const selfWorkIn = (team, market) => Economy.selfWorkAmong(team.totalProfit?.projectedSelfWork ?? null, team.companies.filter(x => !isDisabled(x)).map(x => x.company),
    code => market.list.find(p => p.code === code)?.perPP ?? null);
  // What 10 energy earns on self-work, in PP, from projected self-work `s`;
  // null when it isn't known.
  const selfWorkPrice = (s, ppValue) => s?.actions > 0 && s.cost > 0 && ppValue > 0 ? s.profit / s.actions * 10 / s.cost / ppValue : null;

  // What an employee has saved towards each product. The game leaves the
  // field out until they first specialize, so a new hire with no
  // specialization day and no specialization bonus has none yet; null when
  // the record should carry them and they did not load.
  function savedSpecializations(e) {
    if (e?.specializations) return e.specializations;
    const never = !e?.lastSpecializedDay && !e?.productionBonus?.contributions?.some(c => c.source === 'specialization');
    return never && e?.productionBonus ? {} : null;
  }

  // What a company's manager is paid a day while it runs: nothing for one
  // inactive, who gives no bonus either.
  const managerPay = ({ manager }) => manager && !manager.isInactive ? 24 * (manager.hourlyWage || 0) : 0;

  /* The team as the model reads it: { errors, snapshot }. With `plan`
   * (planBrief's `companies` and `moves`), as it is once that plan is
   * carried out: its companies on and off and everyone in their new place,
   * from now. What the game would report of them there (bonus, happiness,
   * Luck) is what the planner's projection gives them on the first hour.
   * `newcomers`: made-up employee records ({ _id, name, company, age,
   * gender, nationality, base, potential, potentialMax, wage,
   * wageExpectation, traits }, as a hired candidate's would start), added
   * to their companies as just hired, nothing the game reports of them;
   * those companies are rebuilt as a plan's are. `days`: the horizon,
   * instead of the one `settings` gives. `scouts` and `trainings` false:
   * without what a Recruiter's scout and each training are worth, most of
   * the work, for who reads neither. `held`: the companies, by id, where a
   * free seat is kept for a hire on the way: a plan moves nobody into it. */
  function snapshotOf(...args) {
    const steps = snapshotSteps(...args);
    for (;;) { const { done, value } = steps.next(); if (done) return value; }
  }
  /* The same a step at a time, for a page that has to answer in between
   * (inSteps): most of the time goes on what trainings and scouts are worth,
   * which the next snapshot of the same team reads from what is kept here. */
  function* snapshotSteps(team, market, settings, now = Date.now(), plan = null, { newcomers = [], days: horizon = null, scouts = true, trainings = true, held = [] } = {}) {
    if (!team || !market?.ppValue) return { errors: ['Load your employees and product prices first.'] };
    if (plan) {
      team = teamAfter(team, plan.companies);
      team = { ...team, totalProfit: { ...team.totalProfit, projectedSelfWork: selfWorkIn(team, market) } };
    }
    const added = new Set(newcomers.map(n => n._id));
    if (added.size) team = { ...team, companies: team.companies.map(entry => {
      const join = newcomers.filter(n => n.company === entry.company._id);
      return join.length ? { ...entry, employees: [...entry.employees, ...join] } : entry;
    }) };
    const newPlace = new Map((plan?.moves || []).map(m => [m.employee, m.to]));
    const joined = new Set(newPlace.values());
    const missing = (entry, active) => {
      const { company: c, region } = entry, p = market.list.find(p => p.code === c.itemCode), out = [];
      if (entry.rosterMissing) out.push('its employee list did not load');
      else if (!active.length && !joined.has(c._id)) out.push('it has no active employees, so its production bonus cannot be checked against the game');
      if (!region?.country || !region?.initialCountry) out.push('its region did not load');
      if (!p) out.push('its product has no current price');
      if (!market.types?.[c.itemCode]) out.push('its product type is unknown');
      if (!Number.isFinite(entry.incomeTax)) out.push('its employee tax did not load');
      return out;
    };
    const excluded = new Map();
    const picks = picksRunning(team, settings);
    // The owner's Management bonus, which with its manager's and the core
    // region's is a company's bonus while nobody works there to report it.
    const managementPct = Economy.managementPct(team.managementPoints);
    const emptyBonus = ({ managerPct, region }) => managementPct + (managerPct || 0) + (team.country && region?.initialCountry === team.country ? Economy.CORE_REGION_PCT : 0);
    const companies = team.companies.map(entry => {
      const { company: c, region } = entry, active = activeOf(entry);
      const p = market.list.find(p => p.code === c.itemCode);
      // Management, manager and core-region bonuses, as an active employee gets them.
      const shared = list => list.find(e => Array.isArray(e.productionBonus?.contributions))?.productionBonus.contributions
        .filter(x => ['management', 'manager', 'coreRegion'].includes(x.source)).reduce((n, x) => n + x.percent, 0) ?? null;
      // A disabled company produces nothing: its employees can only move out.
      // A newcomer reports nothing: beside nobody else, the company has the bonus it has empty.
      const reporting = active.filter(e => !added.has(e._id));
      const disabled = isDisabled(entry), known = shared(reporting);
      const bonus = known ?? (disabled ? 0 : !reporting.length && (joined.has(c._id) || active.length) ? emptyBonus(entry) : null);
      // The happiness employee tax takes, as an active employee reports it; the
      const taxed = active.flatMap(e => e.happinessBreakdown?.contributions || []).find(x => x.reason === 'incomeTax');
      // model's rule for the tax otherwise: the region's, or the owner's own
      // country's when the region's didn't load.
      const tax = Number.isFinite(entry.incomeTax) ? entry.incomeTax : team.homeIncomeTax;
      const taxLoss = taxed ? -taxed.delta : Number.isFinite(tax) ? EM.api.taxHappinessLoss(tax) : null;
      const reasons = missing(entry, active);
      if (reporting.length && known == null && !disabled) reasons.push('its production bonus did not load');
      if (reasons.length) excluded.set(c._id, reasons);
      // Nobody works there, and nothing else keeps it out of the plan.
      const vacant = !active.length && !entry.rosterMissing && reasons.length === 1;
      return { id: c._id, name: c.name || c.itemCode, product: c.itemCode, type: market.types?.[c.itemCode], margin: p?.perPP, disabled,
        engineDailyProd: Economy.engineDailyProd(market.engineLevels, c.activeUpgradeLevels?.automatedEngine),
        bonus, tax: entry.incomeTax, taxLoss, country: region?.country, coreCountry: region?.initialCountry,
        storage: c.activeUpgradeLevels?.storage ?? 0, full: !!c.isFull, capacity: c.activeUpgradeLevels?.breakRoom ?? 1,
        ...(held.includes(c._id) && active.length < (c.activeUpgradeLevels?.breakRoom ?? 1) ? { held: 1 } : {}),
        // The manager's bonus, which a company without employees gets.
        managerPct: entry.managerPct ?? 0,
        ...(picks ? { onBonus: disabled ? shared(turnedOn(entry).employees.filter(e => !e.leftAt)) : null, managerPay: managerPay(entry), ...(vacant ? { vacant } : {}) } : {}) };
    });
    const pinned = new Set(settings.pinned);
    // A newcomer's only lasting loss is the employee tax's.
    const taxLossOf = id => companies.find(c => c.id === id)?.taxLoss || 0;
    const trains = dailyTrainings(team) > 0;
    let employees = team.companies.flatMap(entry => activeOf(entry).map(e => {
      const company = entry.company;
      const currentSpec = e.productionBonus?.contributions?.find(c => c.source === 'specialization')?.percent ?? 0;
      const tenure = Math.max(0, (now - Date.parse(e.lastMovedAt || e.createdAt)) / 864e5);
      const external = (e.happinessBreakdown?.contributions || []).filter(h => !h.code && !['responsibility', 'incomeTax', 'storageFull', 'comicCoworker', 'bullyCoworker', 'trait'].includes(h.reason));
      const tool = isWorn(e.toolItem, settings) ? null : e.toolItem;
      const equipped = tool ? { id: `equipped:${e._id}`, holder: e._id, name: `${e.name}'s equipped tool`, type: EM.toolTypeOfCode(tool.code),
        bonus: e.toolStatus?.rolledPercent ?? tool.skills?.production,
        hours: hoursLeft(tool, settings) } : null;
      const reasons = [], made = added.has(e._id);
      if (!made && ![e.base?.production, e.base?.responsibility, e.breakdown?.production?.total, e.breakdown?.responsibility?.total,
        e.productionBonus?.total, e.happinessBreakdown?.value, e.estimate?.production, e.age, e.wage].every(Number.isFinite) || !e.nationality || !Number.isFinite(tenure)) reasons.push(`${e.name}'s current stats did not load`);
      const away = EC.awayOf(e, now), back = away?.until, awayHours = back ? (back - now) / 36e5 : 0;
      if (away && !back) reasons.push(`${e.name} is away, and the game didn't say until when`);
      const specs = made ? {} : savedSpecializations(e);
      if (!specs) reasons.push(`${e.name}'s saved specializations did not load`);
      if (reasons.length) excluded.set(company._id, [...(excluded.get(company._id) || []), ...reasons]);
      const missedDays = awayHours ? daysMissed(back, now, e.lastSpecializedDay) : 0;
      // A training ages them on a day away too, the hand waiting for its
      // pick included: they retire later only for the days missed past those.
      const toTrain = (trains ? Math.max(0, (e.potentialMax || 0) - (e.potential || 0)) : 0) + (e.pendingTraining ? 1 : 0);
      const missedAging = awayHours ? daysMissed(back, now, e.lastAgedDay) : 0;
      const unaged = toTrain ? Math.max(0, missedAging - toTrain) : missedAging;
      const retireInDays = unaged ? Math.max(0, EC.workingDays(e) + unaged) : e.retireInDays;
      const traitProduction = EC.ownTraitProduction(e);
      const paid = EC.paidProduction({ production: e.base?.production || 0 });
      return { id: e._id, name: e.name, company: company._id, age: e.age, retireInDays, locked: pinned.has(e._id),
        production: e.base?.production, traitProduction, responsibility: e.base?.responsibility, luck: e.base?.luck ?? 0, trainingBaseLuck: e.base?.luck ?? 0, trainingLuck: luckSum(e.breakdown?.luck),
        potentialMax: e.potentialMax, potentialLeft: Math.max(0, (e.potentialMax || 0) - (e.potential || 0)), wage: e.wage, negotiationExpectation: e.wageExpectation,
        climberRaise: e.traits?.some(t => t.code === 'climber') ? paid / 4 * market.ppValue * 0.02
          * (e.traits.some(t => t.code === 'greedy') ? 1.2 : e.traits.some(t => t.code === 'modest') ? 0.85 : 1) : 0,
        // Hours until they are back, for someone away: no work and no wage
        // until then, and no specialization on the days missed.
        ...(awayHours ? { awayHours } : {}), ...(missedDays ? { missedDays } : {}),
        gender: e.gender, nationality: e.nationality, traits: e.traits || [], specializations: { ...specs, [company.itemCode]: currentSpec },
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
        happiness: external.map(h => ({ delta: h.delta, hours: hoursUntil(h.until, now) })),
        observed: { luck: luckSum(e.breakdown?.luck), trainingsPerDay: trainingsADay(e, entry), production: e.breakdown?.production?.total, responsibility: e.breakdown?.responsibility?.total,
          happiness: e.happinessBreakdown?.value, bonus: e.productionBonus?.total, output: e.estimate?.production }, equipped,
        // For the keep step and recruiting: happiness lost over the working
        // life, the lasting losses a newcomer would share, a hand
        // waiting for its card, a tool with capacity left.
        lifeLoss: made ? taxLossOf(company._id) : lifeLoss({ ...e, retireInDays }, { now, awayHours }), sharedLoss: made ? taxLossOf(company._id) : lifeLoss(e, { lasting: true, shared: true, now }),
        pendingTraining: !!e.pendingTraining, hasTool: !!tool };
    }));
    // What the game reported no longer holds in the companies the plan moves
    // someone into or out of, or turns on, nor where a newcomer starts.
    const there = EP.moved(employees, newPlace, [...(plan?.companies?.enabled || []), ...newcomers.map(n => n.company)]);
    employees = there.employees;
    for (const c of companies) if (excluded.has(c.id)) c.excluded = `Not planned: ${excluded.get(c.id).join('; ')}.`;
    const tools = employees.flatMap(e => e.equipped ? [e.equipped] : []);
    if (there.changed.size) employees = EP.reported({ companies, employees, tools, toolboxValue: 0, trainingQuota: 0, managementPct, ownerCountry: team.country || null }, there.changed);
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
    // What a Recruiter's scout adds to a Recruit in each planned company, in
    // money. The model spends the team's scouts on the seats that open: a
    // seat empty now, and an employee's when they retire. Those Recruits are
    // to come, so their rerolls are priced at what 10 energy earns on
    // self-work. The hands are valued with the company's seats filled, as
    // rerolling them keeps it: a trait that works only alone never does.
    const price = selfWorkPrice(team.totalProfit?.projectedSelfWork, market.ppValue);
    if (scouts) for (const c of companies) if (!c.excluded) {
      const scout = bonus => market.ppValue * scoutValueOf([{ bonus: bonus / 100, happinessLoss: c.taxLoss,
        ctx: { sellRatio: c.margin / market.ppValue, toolboxValue: toolboxValue / market.ppValue, management: team.management || 0, futureTraining: false,
          seatsFilled: c.capacity >= 2, situation: { itemType: c.type, product: c.product, incomeTax: c.tax } } }], price);
      c.scoutValue = c.disabled ? 0 : scout(c.bonus);
      // For a plan that turns it on (EmployeePlanner's figuresOf).
      if (picks && c.disabled && c.onBonus != null) c.onScoutValue = scout(c.onBonus);
      yield;
    }
    const days = horizon ?? (settings.horizon === 'career' ? lives : Number(settings.horizon));
    // Product switches need the switch's concrete priced;
    // without it the planner keeps every company on its product.
    const switches = market.concretePrice > 0 ? { market: { list: market.list, gameMargin: market.gameMargin || {}, types: market.types || {} },
      concretePrice: market.concretePrice, changeItemCost: market.changeItemCost } : undefined;
    // `managementPct` and `ownerCountry` set the bonus of a company without employees.
    const snapshot = { companies, employees, tools, days, toolboxValue, trainingQuota, management: team.management || 0, managementPct,
      ownerCountry: team.country || null, minMax: settings.minMax,
      ...(picks ? { running: { limit: picks.limit, trainings: dailyTrainings(team) || 0 } } : {}),
      ...steel, ...(switches ? { switches } : {}) };
    // The projection reads them only where the team trains: a snapshot
    // with newcomers, made many times over for one hand, goes without them
    // where it doesn't.
    if (trainings && learners.length && (trains || !added.size)) yield* trainingValuesOf(snapshot, market.ppValue);
    return { errors: [], snapshot };
  }

  // Yields to the browser (input, paint) without setTimeout's 4 ms clamp.
  const nextTask = () => new Promise(resolve => { const c = new MessageChannel(); c.port1.onmessage = () => { c.port1.close(); resolve(); }; c.port2.postMessage(0); });
  /* Goes through a generator's steps, the page answering every 12 ms or so,
   * and resolves to what it returns. `live()` is asked each time the page has
   * answered: once it no longer holds, the generator is ended and this
   * resolves to null. */
  const STEP_MS = 12;
  async function inSteps(steps, live = () => true) {
    for (;;) {
      const until = performance.now() + STEP_MS;
      let step;
      do step = steps.next(); while (!step.done && performance.now() < until);
      if (step.done) return step.value;
      await nextTask();
      if (!live()) { steps.return(); return null; }
    }
  }

  // What a training is worth at each rarity, in money, for the projection's
  // credit for trainings that come sooner or luckier: the best card of a
  // hand dealt at that rarity, as the rules price that employee's hand
  // where they work (the keep step's model: storage, tools, traits and
  // coworkers, as the Train tab reads them). A rarity with no full hand to
  // deal takes the mean of a hand. Kept by the model it was worked out on,
  // its figures to two decimals (days left on a contract move with the
  // clock), so a snapshot of the same team built again soon after doesn't
  // work it out again.
  const handValues = new Map();
  const HAND_VALUES_KEPT = 2000;
  const handKey = m => JSON.stringify(m, (k, v) => typeof v === 'number' ? Math.round(v * 100) / 100 : v);
  function* trainingValuesOf(snapshot, ppValue) {
    const K = EP.keepSession({ ...snapshot, ppValue });
    try {
      for (const e of snapshot.employees.filter(e => e.potentialLeft > 0)) {
        const m = K.model(e.id, { coworkers: true });
        const key = handKey(m);
        let values = handValues.get(key);
        if (!values) {
          const subject = EC.subject(m.employee, m.context);
          try {
            const hand = EC.trainingOutlook(subject, {}, { depth: 1 });
            const at = new Map(hand.rarities.map(r => [r.rarity, r.value]));
            values = EC.RARITIES.map(r => Math.max(0, at.get(r) ?? hand.value));
          } finally { subject.free(); }
          if (handValues.size >= HAND_VALUES_KEPT) handValues.clear();
          handValues.set(key, values);
        }
        e.trainingValues = values.map(v => v * ppValue);
        yield;
      }
    } finally { K.free(); }
  }

  // --- Rendering ---
  const signed = (v, d = 2) => `${v > 5e-7 ? '+' : v < -5e-7 ? '−' : ''}${num(Math.abs(v), d)}`;
  const pct = v => `${num(v, 1)}%`;
  const plural = (n, word, many = `${word}s`) => `${num(n)} ${n === 1 ? word : many}`;
  const ICON = {
    run: '<path d="M12 3v9"/><path d="M6.3 7.3a8 8 0 1 0 11.4 0"/>',
    swap: '<path d="M4 8h14l-3.5-3.5M20 16H6l3.5 3.5"/>',
    move: '<path d="M4 12h15l-4-4M19 12l-4 4"/>',
    switch: '<path d="M20 11a8 8 0 0 0-14.9-3M4 13a8 8 0 0 0 14.9 3M5 4v4h4M19 20v-4h-4"/>',
    remove: '<path d="M5 12h14"/>',
    save: '<path d="M6 4h12v17l-6-4-6 4z"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
  };
  // Line glyphs for the kinds of change; a tool shows its tier's hammer
  // from the game's own art.
  const icon = k => `<svg class="tr-asg-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[k]}</svg>`;
  const toolLife = hours => `<span class="tr-asg-life" title="About ${esc(num(Number(hours) || 0, 0))} of ${TOOL_HOURS} working hours left"><span style="width:${Math.max(0, Math.min(100, (Number(hours) || 0) / TOOL_HOURS * 100))}%"></span></span>`;
  const toolIcon = t => `<img class="tr-asg-icon" src="images/tool${TOOL_TIERS[t.tier - 1] ? t.tier : 1}.webp" alt="" aria-hidden="true">`;
  // The name in its rarity's colour, as HTML, and with the bonus after it.
  const toolName = t => { const [name, rarity] = TOOL_TIERS[t.tier - 1] || ['Hammer', '']; return `<span class="tr-tool-name"${rarity ? ` data-rarity="${rarity}"` : ''}>${esc(name)}</span>`; };
  // The hammer on its rarity's ground, over a bar of the capacity left. `t` as
  // toolNames gives it, or null for bare hands; `bonus` to have its bonus on it.
  const LOW_HOURS = TOOL_HOURS / 10;
  const toolTile = (t, { bonus = false } = {}) => {
    if (!t) return '<div class="trq-hammer is-bare" aria-hidden="true"></div>';
    const known = t.hours != null && Number.isFinite(Number(t.hours));
    return `<div class="trq-hammer${known && Number(t.hours) < LOW_HOURS ? ' is-low' : ''}" style="--tier:var(--tr-${TOOL_TIERS[t.tier - 1]?.[1] || 'common'})">${toolIcon(t)}${bonus ? `<b>+${esc(num(Number(t.bonus) || 0, 0))}%</b>` : ''}${known ? toolLife(t.hours) : ''}</div>`;
  };
  // What an employee holds, as toolNames words it, for before there is a plan.
  const equippedTool = e => {
    const hours = e.toolItem.state / (e.toolItem.maxState || 100) * TOOL_HOURS;
    return { tier: toolTier(e.toolItem.code), bonus: e.toolStatus.bonusPercent, hours, life: Number.isFinite(hours) ? `${pctText(hours)}% left` : null };
  };
  const toolHtml = t => `${toolName(t)} +${esc(num(Number(t.bonus) || 0, 0))}%${[t.life, t.owner].filter(Boolean).map(x => ` · ${esc(x)}`).join('')}`;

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

  /* The changes the planner accepted (result.steps), as planTasks takes
   * them: a move or swap with `price`, its break-even margin ratio from what
   * the plan would lose without it (null when none is near), a product
   * switch with `cost`, its concrete. A switch's own break-even is in its
   * report (result.switches). */
  function planParts(result, snapshot) {
    const at = new Map(snapshot.employees.map(e => [e.id, e.company]));
    // Each company's good under the plan, which a step's money is on.
    const goodOf = new Map([...snapshot.companies.map(c => [c.id, c.product]), ...(result.switched || []).map(x => [x.company, x.product])]);
    const margins = { ...(snapshot.switches ? EP.priceSets(snapshot.switches.market).live : {}), ...Object.fromEntries(snapshot.companies.map(c => [c.product, c.margin])) };
    return result.steps.map((s, i) => {
      if (s.kind === 'switch') return { ...s, cost: (result.switches || []).find(w => w.company === s.company)?.cost || 0 };
      if (s.kind === 'run') return { ...s };
      const { gain = 0, byProduct: sum = {} } = result.search.steps?.[i] || {};
      // Between the good it makes most more of and the one it makes most less of.
      const goods = [...new Set([...s.employees.map(id => at.get(id)), ...(s.kind === 'move' ? [s.to] : [])].map(id => goodOf.get(id)))]
        .sort((x, y) => (sum[y] || 0) - (sum[x] || 0));
      return { ...s, price: breakEven(sum, gain, margins, [goods[0], goods.at(-1)]) };
    });
  }
  /* Tools given up under the plan that go to someone it leaves alone once
   * their own runs out: [{ tool, employee, from, to }] in hours, the
   * earliest first. */
  function heldBack(result, snapshot, changedIds) {
    const rows = list => new Map((list?.employees || []).map(r => [r.id, r])), before = rows(result.baseline), after = rows(result.proposed);
    const final = new Map(result.arrangement.map(a => [a.employee, a.tool]));
    const free = new Set(snapshot.employees.filter(e => changedIds.has(e.id) && e.equipped?.id && final.get(e.id) !== e.equipped.id).map(e => e.equipped.id));
    return [...after].filter(([id]) => !changedIds.has(id)).flatMap(([employee, r]) => (r.handoffs || [])
      .filter(h => free.has(h.tool) && !(before.get(employee)?.handoffs || []).some(x => x.tool === h.tool))
      .map(h => ({ tool: h.tool, employee, from: h.from, to: h.to }))).sort((a, b) => a.from - b.from);
  }

  // Whether the plan has to run fewer companies than run today.
  const isFewer = (result, snapshot) => !!result.running && snapshot.companies.filter(c => !c.disabled).length > result.running.limit;

  /* The game swaps two people at a time. For a swap of more (`names` in the
   * step's order), the swaps that make it, one person going round: "Cleo
   * with Ben, then with Anna". Null for two. */
  const swapsText = names => names.length < 3 ? null : `${names.at(-1)} with ${names.slice(0, -1).reverse().join(', then with ')}`;
  /* A move of several people: the first goes to the free place, and each
   * other takes the place of the one before. The game takes nobody into a
   * full or disabled company but in a swap, so the first swaps with each in
   * turn and then moves on: "Ben with Anna, then move Ben to Steelworks".
   * Null for one. */
  const chainText = (names, to) => names.length < 2 ? null : `${names[0]} with ${names.slice(1).join(', then with ')}, then move ${names[0]} to ${to}`;
  const listText = names => names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;

  /* A valid plan read against the snapshot it was made from: who and what
   * its arrangement changes, and its steps. emp(id), co0(id) and
   * co(id) look up an employee and a company before and after the plan (a
   * switched company is on its new product after, an enabled one no longer
   * disabled), tool(id) a tool,
   * row(rows, id) an employee's row in the baseline or the proposal;
   * `final` is the arrangement by employee, `changed` its entries that
   * differ from today (`moved`: to another company), delta(id) what the
   * plan adds for an employee, `parts` its changes as the planner made them
   * (planParts), `held` the tools kept for later (heldBack) and `tasks` its
   * steps (planTasks), worked out when first asked for. `snapshot` is the one
   * given. idle(id) says whether they end up in a disabled company, `fewer`
   * whether the plan has to run fewer companies than today. */
  function planView(result, snapshot) {
    const { baseline, proposed } = result;
    const emp = id => snapshot.employees.find(e => e.id === id);
    // Companies as the plan leaves them: a switched one on its new product.
    const types = snapshot.switches?.market?.types || {}, switchTo = new Map((result.switched || []).map(x => [x.company, x.product]));
    const { enabled = [], disabled = [] } = result.running || {};
    const finalCompanies = snapshot.companies.map(c => switchTo.has(c.id) ? { ...c, product: switchTo.get(c.id), type: types[switchTo.get(c.id)] || c.type } : c)
      .map(c => enabled.includes(c.id) ? { ...c, disabled: false } : disabled.includes(c.id) ? { ...c, disabled: true } : c);
    const co0 = id => snapshot.companies.find(c => c.id === id), co = id => finalCompanies.find(c => c.id === id);
    const tool = id => snapshot.tools.find(t => t.id === id);
    const row = (rows, id) => rows.employees.find(r => r.id === id);
    const final = new Map(result.arrangement.map(a => [a.employee, a]));
    const changed = result.arrangement.filter(a => a.company !== emp(a.employee).company || a.tool !== (emp(a.employee).equipped?.id || null));
    const changedIds = new Set(changed.map(a => a.employee));
    const moved = changed.filter(a => a.company !== emp(a.employee).company);
    // A retiring employee can still hold a tool or be listed on a switch,
    // but has no projected row in either arrangement.
    const delta = id => (row(proposed, id)?.value ?? 0) - (row(baseline, id)?.value ?? 0);
    let tasks = null;
    const idle = id => !!co(final.get(id)?.company ?? emp(id).company).disabled;
    return { snapshot, emp, switchTo, finalCompanies, co0, co, tool, row, final, changed, changedIds, moved, delta, idle, fewer: isFewer(result, snapshot),
      parts: planParts(result, snapshot), held: heldBack(result, snapshot, changedIds), get tasks() { return tasks ??= planTasks(result, this); } };
  }

  /* A plan (`view`: planView's) as the changes to make in the game, in an
   * order it accepts: [{ kind, value, … }]. These are the plan's steps
   * wherever it is listed or counted: the Planner tab, the Full report, the
   * Dashboard and the in-game guide.
   *   run     { disable, enable, people, off, on }: companies turned off and
   *           on, by id, who stays in them, and what that changes for those
   *           of each
   *   moves   { parts }: everyone who moves, since the game's Workforce takes
   *           all moves at once; `parts` the plan's moves and swaps
   *   switch  { company, from, to, cost, base }: one company's product
   *   tool    { employee, tool, giver }: one tool to give, and who holds it
   *           now; `tool` null: the one to take off, which nobody else gets.
   *           `chain`: what the steps of its chain (toolChains) add together
   * Whoever gives a tool up gets their own new one first, on the step before.
   * `value` is what a step adds once those before it are done, so the values
   * add up to the plan's gain. Companies turned on or off have what changes
   * for those who stay there; the rest of it comes with the moves. */
  function planTasks(result, view) {
    const { emp, changed, moved, parts, snapshot } = view;
    const of = kind => parts.filter(p => p.kind === kind);
    const movers = new Set(moved.map(a => a.employee));
    const runs = of('run').map(({ kind, disable, enable, base = 0 }) => ({ kind, disable, enable, base,
      people: snapshot.employees.filter(e => !movers.has(e.id) && [disable, enable].includes(e.company)).map(e => e.id) }));
    const moves = moved.length ? { kind: 'moves', parts: parts.filter(p => p.kind === 'move' || p.kind === 'swap') } : null;
    const switches = of('switch').map(({ kind, company, from, to, cost, base = 0 }) => ({ kind, company, from, to, cost, base }));
    let chains = toolChains(changed.filter(a => (a.tool ?? null) !== (emp(a.employee).equipped?.id ?? null)), snapshot);

    // The plan part way: today, with its companies and moves, then a product more each time.
    const today = snapshot.employees.map(e => ({ employee: e.id, company: e.company, tool: e.equipped?.id ?? null })), to = new Map(moved.map(a => [a.employee, a.company]));
    const settled = today.map(a => ({ ...a, company: to.get(a.employee) ?? a.company })), { running } = result;
    const goods = switches.map(w => ({ company: w.company, product: w.to }));
    const worth = EP.weighStages(snapshot, result, [{ arrangement: today }, ...[0, ...goods.map((_, k) => k + 1)].map(n => ({ running, switched: goods.slice(0, n), arrangement: settled }))]);
    const added = i => worth[i].value - worth[i - 1].value;
    const rowOf = (r, id) => r.employees.find(x => x.id === id)?.value ?? 0;
    let left = added(1) + runs.reduce((v, r) => v + r.base, 0);
    for (const r of runs) {
      const change = company => r.people.filter(id => emp(id).company === company).reduce((v, id) => v + rowOf(worth[1], id) - rowOf(worth[0], id), 0);
      Object.assign(r, { off: change(r.disable), on: change(r.enable) });
      r.value = r.off + r.on + r.base; left -= r.value;
    }
    if (moves) moves.value = left; else if (runs.length) runs.at(-1).value += left;
    switches.forEach((w, k) => { w.value = added(2 + k) + w.base; });
    // A chain can look like a loss while other tools are still where they were: those are counted last.
    let best = null;
    for (let pass = 0; pass < 5 && chains.length; pass++) {
      priceTools(chains);
      const late = chains.filter(c => c[0][0].chain < -5e-7), loss = late.reduce((v, c) => v - c[0][0].chain, 0);
      if (!best || loss < best.loss) best = { chains, loss };
      if (!late.length) break;
      chains = [...chains.filter(c => !late.includes(c)), ...late];
    }
    if (best && best.chains !== chains) priceTools(chains = best.chains);
    function priceTools(list) {
      let arrangement = settled;
      const batches = list.flat(), seen = EP.weighStages(snapshot, result, [settled, ...batches.map(batch => {
        const gets = new Map(batch.map(t => [t.employee, t.tool])), given = new Set(batch.map(t => t.tool).filter(Boolean));
        return arrangement = arrangement.map(a => gets.has(a.employee) ? { ...a, tool: gets.get(a.employee) } : given.has(a.tool) ? { ...a, tool: null } : a);
      })].map(arrangement => ({ running, switched: goods, arrangement })));
      batches.forEach((batch, k) => {
        // Tools that go round between people: each step has what its own employee gains.
        let rest = seen[k + 1].value - seen[k].value;
        for (const t of batch.slice(1)) { t.value = rowOf(seen[k + 1], t.employee) - rowOf(seen[k], t.employee); rest -= t.value; }
        batch[0].value = rest;
      });
      for (const chain of list) for (const t of chain.flat()) t.chain = chain.flat().reduce((v, x) => v + x.value, 0);
    }
    return [...runs, ...(moves ? [moves] : []), ...switches, ...chains.flat(2)];
  }
  /* The tools to give, then those to take off, as chains: Ann's goes to Ben
   * once Ann has the spare. A chain is batches done one after another, a step
   * each, but for tools that go round (Ann gets Ben's, Ben gets Ann's), where
   * nobody can be first. `retooled`: the plan's entries for those who change
   * tools. */
  function toolChains(retooled, snapshot) {
    const held = new Map(snapshot.employees.map(e => [e.id, e.equipped?.id ?? null])), holder = new Map([...held].filter(x => x[1]).map(([id, tool]) => [tool, id]));
    const step = a => ({ kind: 'tool', employee: a.employee, tool: a.tool ?? null, giver: a.tool ? holder.get(a.tool) ?? null : null });
    const gives = new Map(retooled.filter(a => a.tool).map(a => [a.employee, step(a)])), taken = new Set([...gives.values()].map(t => t.tool)), chains = [];
    const back = t => { const way = []; for (; t; t = gives.get(t.giver)) { way.unshift(t); gives.delete(t.employee); } return way; };
    // From whoever is last, back to whoever gets a spare.
    for (const t of [...gives.values()]) if (!taken.has(held.get(t.employee))) chains.push(back(t).map(x => [x]));
    while (gives.size) chains.push([back(gives.values().next().value)]);
    // A tool someone else takes over needs no step to take it off.
    return [...chains, ...retooled.filter(a => !a.tool && !taken.has(held.get(a.employee))).map(a => [[step(a)]])];
  }

  /* A valid plan in brief, for the page's Next actions, card values and any
   * summary outside the Assignments tab: { warnings, excluded, gain, days,
   * horizon, changes, cancelled, steps, moves, products, tools }.
   * steps: planTasks' steps, [{ kind, value, parts: [{ kind, who, employees,
   * to, product, tool, swaps }] }]: per part, what to do, who it is about and
   * where they go, as plain text, and the ids of the employees it is about
   * (none for a switch); `swaps`, for a swap of three or more or a move of
   * several, is how to make it two at a time (swapsText, chainText). A
   * company turned off or on is { kind: 'run', disable, enable }, by name.
   * A step names what it is about by id too: `off` and `on` the companies of
   * a run, `company` and `product` of a switch, and `employee`, `tool` (null
   * for one to take off) and `label` of a tool. tools: the
   * registered tools it gives out. companies: null when the plan takes the
   * companies as they are, else which it runs: { limit (how many it may),
   * most (how many the owner can run, runRange's as `range`), today, on (how
   * many run today and under the plan), fewer (it has to run fewer than
   * today), enabled, disabled (the ids of those it turns on and off) }.
   * `horizon` is the planner input the plan was made with; companyName(id)
   * and productName(code) name things as the caller shows them; `tiers`
   * (toolTiers) names the tools by tier. */
  function planBrief(result, snapshot, { horizon, cancelled = false, companyName = () => null, productName = code => code, tiers = new Map(), range = null } = {}, view = planView(result, snapshot)) {
    const { emp, switchTo, co, tool, changed, moved } = view;
    const names = toolNames(snapshot, tiers), nameOf = t => toolLabel(names(t.tool ? tool(t.tool) : emp(t.employee).equipped, t.employee));
    const brief = p => {
      const name = id => emp(id).name, coText = id => companyName(id) || co(id).name;
      if (p.kind === 'run') return { kind: 'run', ...(p.disable ? { disable: coText(p.disable) } : {}), ...(p.enable ? { enable: coText(p.enable) } : {}) };
      if (p.kind === 'switch') return { kind: 'switch', who: coText(p.company), to: productName(p.to), product: p.to };
      if (p.kind === 'swap') {
        const names = p.employees.map(name), swaps = swapsText(names);
        return { kind: 'swap', who: listText(names), employees: p.employees, ...(swaps ? { swaps } : {}) };
      }
      if (p.kind === 'move') {
        const names = p.employees.map(name), swaps = chainText(names, coText(p.to));
        return { kind: 'move', who: listText(names), employees: p.employees, to: coText(p.to), product: co(p.to).product, ...(swaps ? { swaps } : {}) };
      }
      return { kind: p.tool ? 'give' : 'remove', who: name(p.employee), employees: [p.employee], tool: nameOf(p) };
    };
    const about = t => t.kind === 'run' ? { off: t.disable || null, on: t.enable || null } : t.kind === 'switch' ? { company: t.company, product: t.to }
      : t.kind === 'tool' ? { employee: t.employee, tool: t.tool, label: nameOf(t) } : {};
    let steps = null;
    return { warnings: result.warnings, excluded: result.excluded, gain: result.gain, days: snapshot.days, horizon, changes: changed.length + switchTo.size, cancelled,
      // Weighed by the model, so only once somebody asks for them.
      get steps() { return steps ??= view.tasks.map(t => ({ kind: t.kind, value: t.value, ...about(t), parts: (t.parts || [t]).map(brief) })); },
      moves: moved.map(a => ({ employee: a.employee, to: a.company })),
      companies: !result.running ? null : { limit: result.running.limit, most: range?.most ?? result.running.limit, today: snapshot.companies.filter(c => !c.disabled).length,
        on: result.running.on, fewer: view.fewer, enabled: result.running.enabled, disabled: result.running.disabled },
      // Product switches: null when the planner ran without them.
      products: snapshot.switches ? { switches: result.switches || [], holds: result.search.switchHolds || [] } : null,
      tools: result.arrangement.map(a => ({ employee: a.employee, tool: a.tool ? tool(a.tool) : null })),
    };
  }

  // Short reason tags for an employee's change.
  function reasons(e, from, to, before, after, productName) {
    if (!before && !after && EC.workingDays(e) === 0) return [{ text: 'No working days left' }];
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
          <path d="${gap}" class="gap${plan[days] < now[days] ? ' is-loss' : ''}"/>
          ${events.map(e => `<line x1="${x(e.day)}" x2="${x(e.day)}" y1="${H - B}" y2="${H - B - 6}" class="tick"/>`).join('')}
          <path d="${path(now)}" class="now"/><path d="${path(plan)}" class="plan"/>
          <text x="${W - R + 6}" y="${py + 4 + apart[0]}" class="end-plan">Proposed</text><text x="${W - R + 6}" y="${ny + 4 + apart[1]}">Now</text>
          <g data-chart-cross style="display: none"><line y1="${T}" y2="${H - B}" class="cross"/><circle r="4" class="dot-plan"/><circle r="4" class="dot-now"/></g>
          <rect data-chart-hit x="${L}" y="${T}" width="${W - L - R}" height="${H - T - B}" fill="transparent"/></svg><div class="tr-asg-tip" hidden></div></div>`,
    };
  }

  const settingsKey = account => `tr-assignments-v1:${account}`;
  // An account's settings as this browser keeps them, or the defaults, with
  // what was dropped of them: { settings, notices }.
  function readSettings(account) {
    let text = null;
    try { text = localStorage.getItem(settingsKey(account)); } catch { /* storage blocked */ }
    if (!text) return sanitize(null);
    // Text that isn't JSON is as unreadable as JSON of another shape.
    try { return sanitize(JSON.parse(text)); } catch { return sanitize(text); }
  }
  const savedSettings = account => readSettings(account).settings;
  const accountOf = team => team.userId || team.username.toLowerCase();
  // The saved inputs a team that has just loaded is planned with.
  const loadedSettings = team => settingsAfter(savedSettings(accountOf(team)), team);

  // The page's own script tag for one of the scripts in js/.
  const scriptOf = name => document.querySelector(`script[src*="js/${name}.js"]`);
  // What a planner worker that judges new hands loads besides
  // (EmployeeSummary's `judges`), at the page's own addresses.
  const judgeScripts = () => ['economy-core', 'energy-bar', 'employee-assignments', 'employee-summary'].map(name => scriptOf(name).src);
  // And one that weighs the answers to events (EmployeeEvents).
  const eventScripts = () => ['economy-core', 'employee-assignments', 'employee-event-table', 'employee-event-values'].map(name => scriptOf(name).src);
  // The planner worker, loading the same script versions as the page.
  function plannerWorker() {
    const tag = name => scriptOf(name)?.getAttribute('src')?.match(/[?&]v=([\w.-]+)/)?.[1] || '';
    const url = document.getElementById('tr-assignments-body').dataset.worker;
    return new Worker(`${url}&figures=${tag('figures')}&traits=${tag('employee-traits')}&core=${tag('employee-core')}&planner=${tag('employee-planner')}&career=${tag('employee-career')}&model=${tag('employee-model')}`);
  }

  // onResult hears the latest comparison for the page's Next actions and card values:
  // { running: true } while it searches, then planBrief's result with the overview cards and line-up
  // changes as a second argument, or null when there is none (inputs changed, or it failed).
  // beforeResult(result) hears a search's finished plan first: it is shown, and passed to onResult, once
  // what that returns has resolved, unless the inputs changed or the team loaded again by then.
  // keptValues() is what is kept from an earlier load for the team as it is (EmployeeKeptValues' of), or null:
  // a run the page starts by itself shows the plan from there, whose result says when it is from (`since`).
  function mount(root, { getTeam, getMarket, productName, productIcon, companyName, companyLink, employeeLink, awayTag, workforceRow, keptValues, beforeResult = null, onResult, onSettings }) {
    let account = null, settings = defaults(), notices = [], worker = null, helper = null, runId = 0, best = null, running = null, chartData = null;
    // The finished plan on screen: { result, snapshot, next, runs, kept, view }, the run a
    // longer search goes on with and how many it has made, `kept` whether one
    // found it, `view` how renderResult words where it is from. `longer`: one under way.
    let shown = null, longer = null;
    // The better plans longer searches found for this account.
    const KP = EmployeeKeptPlan;
    let shelved = null;
    let draft = null;
    const key = () => settingsKey(account);
    const persist = () => { try { localStorage.setItem(key(), JSON.stringify(settings)); } catch { /* storage blocked */ } };
    const save = () => { notices = []; persist(); };
    const $ = sel => root.querySelector(sel);
    const dialog = document.createElement('dialog');
    dialog.className = 'tr-asg-dialog';
    dialog.setAttribute('aria-labelledby', 'plan-dialog-title');
    root.after(dialog);
    const equippedOf = team => team.companies.flatMap(activeOf).filter(e => e.toolItem);
    const equippedHours = e => correctedHours(e.toolItem, settings) ?? estimateHours(e);
    const over = days => settings.horizon === 'career' ? 'over their careers' : `over ${plural(days, 'day')}`;

    // A run's workers: one searches, and with cores to spare another makes
    // the output-only comparison alongside (EmployeePlanner.recommendWith).
    // Each run takes fresh ones, started ahead so it doesn't wait for their
    // start-up, and ends them after: a module's memory stays at its peak.
    const alongside = (globalThis.navigator?.hardwareConcurrency || 2) > 2;
    const standby = [];
    function warm() {
      try { while (standby.length < (alongside ? 2 : 1)) standby.push(plannerWorker()); }
      catch (err) { console.warn('[planner] worker failed', err); }
    }
    const take = () => standby.shift() || plannerWorker();
    function stop() {
      worker?.terminate(); helper?.terminate();
      worker = helper = null; running = null;
      longer?.stop(); longer = null;
      warm();
    }
    function setRunning(on, cancelText = 'Cancel') {
      $('[data-plan-run]').disabled = on;
      $('[data-plan-longer]').disabled = on || !shown;
      $('[data-plan-cancel]').hidden = !on;
      $('[data-plan-cancel]').textContent = cancelText;
      $('.tr-plan-actions').setAttribute('aria-busy', String(on));
    }
    function status(html) { $('[data-plan-status]').innerHTML = html; }
    const busy = text => status(`<div class="tr-refine"><span>${text}</span>${busyBar()}</div>`);
    // Once a search ends the line stays, at the same height, so the results don't move up.
    const settled = text => status(`<div class="tr-refine is-done"><span>${text}</span><div class="tr-refine-bar" aria-hidden="true"></div></div>`);
    // Inputs changed: compare again once typing pauses.
    let rerun = null;
    function stale() {
      clearTimeout(rerun);
      runId++; stop(); best = shown = null; setRunning(false); onResult(null);
      busy('Inputs changed. Comparing again…');
      rerun = setTimeout(() => run({ auto: true }), 700);
      onSettings();
    }

    // Tools held in a disabled company sit idle until their holder moves out.
    const idleIds = team => new Set(team.companies.filter(isDisabled).flatMap(activeOf).map(e => e._id));

    /* The closed tools box: how many, how they are used, and a count per tier.
       Before a comparison it splits equipped from spare; after one, assigned from unused. */
    function toolSummary(team, holders = null) {
      const spares = sparesFor(team, settings), equipped = equippedOf(team), idle = idleIds(team);
      const total = spares.length + equipped.length, worn = equipped.filter(e => isWorn(e.toolItem, settings)).length;
      const head = `<h4 id="plan-tools-heading">Your tools <span class="tr-muted">${total}</span></h4>`;
      if (!total) return head;
      const tiers = new Map();
      for (const tier of [...spares.map(t => t.tier), ...equipped.map(e => toolTier(e.toolItem.code))].sort((a, b) => (a || 0) - (b || 0))) tiers.set(tier, (tiers.get(tier) || 0) + 1);
      let stats;
      if (holders) {
        const used = spares.filter(t => holders.has(`spare:${t.id}`)).length
          + equipped.filter(e => { const to = holders.get(`equipped:${e._id}`); return to && !(idle.has(e._id) && to === e.name); }).length;
        stats = `<span><b>${used}</b> assigned</span>${total - worn > used ? `<span class="is-warn"><b>${total - worn - used}</b> unused</span>` : ''}`;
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

    // Whether the old tools the plan leaves out are on the shelf too.
    let oldShown = false;
    /* Spare tool cards, best first. New spares of the same tier and bonus
       are alike, so they share a card: { key, tools }. One with a capacity
       read since keeps its own card. The old ones left out are last. */
    function spareCards(team) {
      return [false, ...(oldShown ? [true] : [])].flatMap(old => cardsOf(allSpares(team, settings).filter(t => !!t.old === old), old ? 'old:' : ''));
    }
    function cardsOf(spares, kind) {
      const cards = new Map();
      for (const t of spares) {
        const key = kind + (t.seen || t.hours < TOOL_HOURS ? `id:${t.id}` : `new:${t.tier}:${t.bonus}`);
        if (!cards.has(key)) cards.set(key, { key, tools: [] });
        cards.get(key).tools.push(t);
      }
      return [...cards.values()].sort((a, b) => b.tools[0].bonus - a.tools[0].bonus || b.tools[0].hours - a.tools[0].hours);
    }

    /* Tool cards. `holders` maps a tool ID to the employee who gets it. */
    function shelf(team, holders = null) {
      const spare = ({ key, tools }) => {
        const t = tools[0], n = tools.length;
        const got = holders ? tools.map(x => holders.get(`spare:${x.id}`)).filter(Boolean) : [];
        const who = (got.length ? `<small class="tr-asg-who">→ ${got.map(x => `<b>${esc(x)}</b>`).join(', ')}</small>` : '')
          + (holders && !t.old && got.length < n ? `<small class="tr-asg-who is-warn">${n > 1 ? `${n - got.length} unused: no gain found` : 'No gain found'}</small>` : '');
        return `<button type="button" class="tr-asg-tool" data-spare="${esc(key)}" aria-label="${n > 1 ? `${n} × ` : ''}${esc(toolLabel(t))}, ${n > 1 ? 'spares' : 'spare'}: details">
          <span class="tr-asg-tool-top">${toolIcon(t)}<span><b>+${esc(num(t.bonus, 0))}%${n > 1 ? ` <span class="tr-asg-count">×${n}</span>` : ''}</b><small>${toolName(t)} · ${n > 1 ? 'spares' : 'spare'}</small></span></span>
          ${t.old ? '<small>May be worn out: left out</small>' : `${toolLife(t.hours)}<small>${esc(pctText(t.hours))}% left${t.seen || t.hours < TOOL_HOURS ? '' : ' · new'}</small>`}${who}</button>`;
      };
      const idle = idleIds(team);
      const eq = e => {
        const t = { tier: toolTier(e.toolItem.code), bonus: e.toolStatus?.rolledPercent ?? e.toolItem.skills?.production ?? 0 }, hours = equippedHours(e);
        const to = holders?.get(`equipped:${e._id}`);
        const who = !(hours > 0) ? `Worn out, with <b>${esc(e.name)}</b>` : !holders ? `Currently with <b>${esc(e.name)}</b>${idle.has(e._id) ? ', idle: company disabled' : ''}`
          : to && !(idle.has(e._id) && to === e.name) ? `Assigned to <b>${esc(to)}</b>`
            : to ? `Idle with <b>${esc(to)}</b>: company disabled` : 'Unused';
        return `<button type="button" class="tr-asg-tool" data-equipped-edit="${esc(e._id)}" aria-label="Correct the capacity left on ${esc(e.name)}'s ${esc(toolLabel(t))}">
          <span class="tr-asg-tool-top">${toolIcon(t)}<span><b>+${esc(num(t.bonus, 0))}%</b><small>${toolName(t)} · equipped</small></span></span>
          ${toolLife(hours)}<small>${esc(pctText(hours))}% left</small><small class="tr-asg-who${to && idle.has(e._id) && to === e.name ? ' is-warn' : ''}">${who}</small></button>`;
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
      const hiding = isWhole(team) ? '' : '<p class="tr-warn">Some of your employees did not load. Tools they may be wearing are left out. Reload employees to try again.</p>';
      const old = allSpares(team, settings).filter(t => t.old).length;
      const left = old ? ` ${plural(old, 'older tool')} ${old > 1 ? 'have' : 'has'} had time to wear out, which the game's history doesn't say, so the planner leaves ${old > 1 ? 'them' : 'it'} out. <button type="button" class="tr-link" data-spares-old aria-pressed="${oldShown}">${oldShown ? 'Hide' : 'Show'} ${old > 1 ? 'them' : 'it'}</button>` : '';
      const from = log.mine ? `Spares are tools no employee holds, from the game's own list as the in-game tools saw it on ${esc(dayText(log.mine.at))}, and what you got since.`
        : 'Spares are tools from your toolboxes that no employee holds. Each keeps its capacity from when it was last seen equipped; one never seen equipped counts as new.';
      return `<p class="tr-muted">${from}${left}${restore}</p>${hiding}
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
      return sectionHelp('How the plan is worked out', `<p><strong>What it counts.</strong> The planner scores each company's whole roster: Craftsman on manufactured goods and weapons, Laborer on raw resources, Handy, Improviser and coworker traits, company bonuses and taxes, happiness, saved specialization, tenure and retirement. Each company's engine counts too, on the good the company makes. Moving an employee between your companies costs no happiness. Their company tenure restarts, and Creature of Habit loses 30 bonus points for three days. On the same product they keep their specialization. On another product they get back that product's saved progress.</p>`
        + `<p><strong>Tools.</strong> Every tool works in every company and stays equipped through moves and product switches. When a tool runs out, its holder gets the best free tool, and a retiring employee's tool passes on with its hours left. The planner may take a tool off someone to save its hours for a better use later. Spares only replace tools that ran out. A step notes a tool someone gets later.</p>`
        + `<p><strong>Why it may skip a small gain.</strong> Prices come from recent trades, and every change takes effort. So the planner first takes ${100 * C.priceUncertainty}% off the output whose value depends on prices. It recommends a change only if what is left reaches ${100 * C.floorShare}% of what the planned companies' employees earn you over the window, or ${C.recentFactor} times that for anyone moved in the last ${C.recentHours / 24} days.</p>`
        + `<p><strong>Which companies run.</strong> If you have a disabled company, the planner also picks which ones to run, with the best people in them. Enabling and disabling is free in the game, up to the number your Companies skill allows. Set <strong>Companies to run</strong> lower to plan for fewer, before you move skill points into war skills, say: the planner disables those that cost you least and shows what that costs a day. In both cases its totals also count each company's manager's pay.</p>`
        + `<p><strong>Disabled companies.</strong> Their employees don't work, train or get paid there, and stay hired. Nobody is moved into one except in a swap that puts someone better to work. The planner takes it that a company works again as soon as you enable it.</p>`
        + `<p><strong>Value over.</strong> With Careers, the planner counts every change until the last planned employee retires at ${EM.CFG.retireAge}, one year older per day worked or trained. A retired employee's place stays empty, because the planner doesn't count hiring a replacement. A shorter window ignores everything after it, so it favours quick wins over moves that pay back later.</p>`
        + `<p><strong>Luck and other traits.</strong> Luck finds toolboxes while an employee works. Scavenger doubles them, and with the storage full only a Salvager finds any. A toolbox counts as what its tool scraps earn when they are crafted into tools for your employees, plus the steel its tool saves when your employees use tools of its rarity. Tool scraps can't be sold, so the more toolboxes your companies find, the less each one counts for. This is the long-run value: it assumes your employees hold the tools your toolboxes can keep them in, not the tools they hold today. For Trainer and coworker Luck, the planner estimates what an extra training is worth, given the trainings your energy pays for each day. The planner values Recruiter only where it has a planned set of candidates.</p>`
        + `<p><strong>What it leaves out.</strong> The planner searches within limits, so it may miss the best arrangement. After its quick search it tries other ways to arrange your companies for up to ${KP.AUTO_MS / 1000} seconds, and keeps one only if it earns at least the minimum gain more. <strong>Search longer</strong> does the same for up to ${LONGER_MS / 1000} seconds, starting from the plan on screen. This browser remembers the plan they find for two weeks. After a reload, or once you have done some of its steps, the planner checks what is left of it against a new search and shows the better of the two. So the plan stays the same until something changes in the game, or prices have moved for a day. Each employee moves at most once. The Not planned box lists the companies it can't plan, with the reason. Earnings assume employees stay, and leave out the chance they quit and future price changes. The planner changes nothing in the game.</p>`, { className: 'tr-section-help' });
    }

    // Companies to run: as many as the skill allows until it is set lower.
    const runsFor = range => Math.min(settings.runCompanies ?? Infinity, range.most);
    function runControl(team) {
      const range = runRange(team);
      if (!range || range.most <= 1) return '';
      const n = runsFor(range);
      return `<span class="tr-asg-runs" role="group" aria-labelledby="plan-runs-label"><span class="tr-asg-label" id="plan-runs-label">Companies to run</span>
        <span class="tr-asg-seg"><button type="button" data-plan-runs="-1" aria-label="One company fewer"${n <= 1 ? ' disabled' : ''}>−</button><output data-plan-runs-n aria-live="polite">${n}</output><button type="button" data-plan-runs="1" aria-label="One company more"${n >= range.most ? ' disabled' : ''}>+</button></span></span>`;
    }
    function runNote(team) {
      const range = runRange(team), n = range && runsFor(range);
      return !range || n >= range.most ? '' : `<p class="tr-asg-runs-note">Planning for ${plural(n, 'company', 'companies')}; you can run ${range.most}. <button type="button" class="tr-link" data-plan-runs="all">Plan for ${range.most}</button></p>`;
    }
    function setRuns(step) {
      const team = getTeam(), range = team && runRange(team);
      if (!range) return;
      const n = step === 'all' ? range.most : Math.max(1, Math.min(range.most, runsFor(range) + Number(step)));
      // As many as they can run follows the skill.
      settings.runCompanies = n >= range.most ? null : n;
      $('[data-plan-runs-n]').textContent = n;
      $('[data-plan-runs="-1"]').disabled = n <= 1;
      $('[data-plan-runs="1"]').disabled = n >= range.most;
      $('[data-plan-runs-note]').innerHTML = runNote(team);
      save(); stale();
    }

    function refresh() {
      runId++; stop(); best = shown = null;
      const team = getTeam();
      if (!team) { onResult(null); root.innerHTML = '<p class="tr-muted">Load your employees above to compare company and tool assignments.</p>'; return; }
      const nextAccount = accountOf(team);
      if (account !== nextAccount) {
        account = nextAccount;
        ({ settings, notices } = readSettings(account));
        shelved = KP.shelf(() => localStorage, account);
        if (notices.length) persist();
      }
      const after = settingsAfter(settings, team);
      if (JSON.stringify(after) !== JSON.stringify(settings)) { settings = after; persist(); }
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
            ${runControl(team)}
            <span class="tr-plan-actions"><button type="button" class="btn-primary" data-plan-run>Compare again</button><button type="button" data-plan-longer disabled title="Look ${LONGER_MS / 1000} seconds more for a better plan">Search longer</button><button type="button" data-plan-cancel hidden>Cancel</button></span>
          </div>
        </div>
        <div data-plan-runs-note>${runNote(team)}</div>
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
    }

    // --- Tool dialog ---
    // The capacity field's error, shown under it; none clears it.
    function showError(message = '') {
      const input = dialog.querySelector('[data-dialog-field]'), note = dialog.querySelector('.tr-plan-err');
      if (message) input.setAttribute('aria-invalid', 'true'); else input.removeAttribute('aria-invalid');
      note.textContent = message;
      note.hidden = !message;
      return input;
    }
    const close = '<button type="button" class="tr-asg-close" data-dialog-close aria-label="Close">✕</button>';

    function drawDialog() {
      const team = getTeam(), d = draft;
      if (d.spare) {
        const { tools } = spareCards(team).find(c => c.key === d.spare), t = tools[0], n = tools.length;
        // Where they came from, oldest first: "Opened from toolboxes on 3 Nov and 9 Nov."
        const dates = list => list.length < 2 ? list.join('') : `${list.slice(0, -1).join(', ')} and ${list.at(-1)}`;
        const from = ['toolbox', 'crafted', 'bought'].map(how => {
          const at = tools.filter(x => x.how === how).sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).map(x => esc(dayText(x.at)));
          const what = how === 'toolbox' ? (at.length > 1 ? 'Opened from toolboxes' : 'Opened from a toolbox') : how === 'crafted' ? 'Crafted' : 'Bought';
          return at.length ? `${what} on ${dates(at)}.` : '';
        }).filter(Boolean).join(' ');
        dialog.innerHTML = `<form method="dialog" novalidate><header><h3 id="plan-dialog-title">${toolHtml(t)}${n > 1 ? ` ×${n}` : ''}</h3>${close}</header>
          <div class="tr-asg-dialog-body"><p>${from} ${t.seen ? `Last seen equipped${t.seen.holder ? ` by ${esc(t.seen.holder)}` : ''} with ${esc(pctText(t.hours))}% left${t.seen.at ? `, on ${esc(dayText(t.seen.at))}` : ''}.` : t.hours < TOOL_HOURS ? `The game's own list had it with ${esc(pctText(t.hours))}% left, on ${esc(dayText(t.listed))}.` : t.old ? 'Not seen equipped in this browser.' : n > 1 ? 'None of them seen equipped yet, so each counts as new.' : 'Not seen equipped yet, so it counts as new.'}</p>
          <p class="tr-muted">${t.old ? `${n > 1 ? 'They have' : 'It has'} had time to wear out since, so the planner leaves ${n > 1 ? 'them' : 'it'} out. If you still have ${n > 1 ? 'one of them' : 'it'}, say so and the planner counts it.` : n > 1 ? 'If you no longer have one of them, mark one as gone so the planner stops offering it.' : 'If you no longer have it, mark it as gone so the planner stops offering it.'}</p></div>
          <footer><span class="tr-asg-preview">${toolIcon(t)}<span><b>${n > 1 ? `${n} spares` : 'Spare'}</b><br><small class="tr-muted">${t.old ? 'May be worn out' : `${esc(pctText(t.hours))}% left`}</small></span></span>
          <span class="tr-asg-buttons"><button type="button" data-dialog-close>Cancel</button>${t.old ? `<button type="button" data-dialog-still>${n > 1 ? 'I still have one' : 'I still have it'}</button>` : `<button type="button" data-dialog-gone>${n > 1 ? 'Mark one as gone' : 'Mark as gone'}</button>`}</span></footer></form>`;
        return;
      }
      const e = equippedOf(team).find(e => e._id === d.equipped), id = `plan-equipped-${e._id}`;
      const tool = { tier: toolTier(e.toolItem.code), bonus: e.toolStatus?.rolledPercent ?? e.toolItem.skills?.production ?? 0 };
      dialog.innerHTML = `<form method="dialog" novalidate><header><h3 id="plan-dialog-title">${esc(e.name)}'s ${toolHtml(tool)}</h3>${close}</header>
        <div class="tr-asg-dialog-body"><p class="tr-muted">Equipped tools can be given to any employee. Capacity left comes from the game, and a new tool lasts ${TOOL_HOURS} working hours. Correct it if it is off: your figure holds until the game's own changes.</p>
        <div class="tr-field"><label for="${id}">Capacity left %</label><input id="${id}" type="number" inputmode="decimal" autocomplete="off" min="0" max="100" step="any" data-dialog-field="hours" value="${esc(pctText(d.hours))}" aria-describedby="${id}-err"><small class="tr-muted">From the game: ${esc(pctText(estimateHours(e)))}%</small><small class="tr-plan-err" id="${id}-err" hidden></small></div></div>
        <footer><span class="tr-asg-preview">${toolIcon(tool)}<span><b>Equipped</b><br><small class="tr-muted">Currently with ${esc(e.name)}</small></span></span>
        <span class="tr-asg-buttons"><button type="button" data-dialog-close>Cancel</button><button type="submit" class="btn-primary">Save</button></span></footer></form>`;
    }
    function openSpare(id) {
      draft = { spare: id, back: `[data-spare="${CSS.escape(id)}"]` };
      drawDialog(); dialog.showModal();
      dialog.querySelector('[data-dialog-close]:not(.tr-asg-close)')?.focus();
    }
    function openEquipped(id) {
      const e = equippedOf(getTeam()).find(e => e._id === id);
      draft = { equipped: id, hours: equippedHours(e), back: `[data-equipped-edit="${CSS.escape(id)}"]` };
      drawDialog(); dialog.showModal();
      dialog.querySelector('[data-dialog-field]')?.select();
    }
    function commit() {
      const hours = String(draft.hours).trim() === '' ? NaN : Number(draft.hours);
      if (!(hours >= 0 && hours <= TOOL_HOURS)) {
        showError('Enter the capacity left, from 0 to 100 %.').focus();
        return;
      }
      const tool = getTeam() && equippedOf(getTeam()).find(e => e._id === draft.equipped)?.toolItem;
      if (tool) settings.equippedHours[tool._id] = { left: hours, state: tool.state };
      const back = draft.back;
      draft = null; dialog.close(); save();
      if (getTeam()) { redrawShelf(back); stale(); }
    }
    dialog.addEventListener('click', ev => {
      const t = ev.target;
      if (t === dialog || t.closest('[data-dialog-close]')) return dialog.close();
      const mark = t.closest('[data-dialog-gone]') ? 'gone' : t.closest('[data-dialog-still]') ? 'still' : null;
      if (mark) {
        // One of alike spares: the newest. Focus stays on the card while it has any left.
        const team = getTeam(), cards = spareCards(team), i = cards.findIndex(c => c.key === draft.spare), card = cards[i];
        settings[mark] = [...new Set([...settings[mark], card.tools.at(-1).id])];
        draft = null; dialog.close(); save();
        const next = card.tools.length > 1 ? card : cards[i + 1] || cards[i - 1];
        redrawShelf(next ? `[data-spare="${CSS.escape(next.key)}"]` : null); stale();
      }
    });
    dialog.addEventListener('submit', ev => { ev.preventDefault(); commit(); });
    dialog.addEventListener('input', ev => {
      const t = ev.target;
      draft.hours = toHours(t.value);
      if (t.getAttribute('aria-invalid')) showError();
    });
    dialog.addEventListener('close', () => {
      const back = draft?.back; draft = null;
      if (back) root.querySelector(back)?.focus();
    });

    // --- Result ---
    // `runs`: how many ways a longer search tried to find it; `found`: when
    // an earlier one did, and `by` which, for a plan kept since; `also`: how many
    // ways the search tried after its quick part, whose figures are `search`.
    function renderResult(result, snapshot, { cancelled = false, runs = 0, found = null, by = '', also = 0, search = result.search, since = null } = {}) {
      const out = $('[data-plan-result]'), hero = $('[data-plan-hero]');
      out.classList.remove('is-stale'); hero.classList.remove('is-stale');
      chartData = null;
      if (!result.valid) { onResult(null); hero.innerHTML = ''; out.innerHTML = `<ul class="tr-warn">${result.errors.map(e => `<li>${esc(e)}</li>`).join('')}</ul>`; return; }
      const { baseline, proposed } = result, days = snapshot.days;
      const view = planView(result, snapshot);
      const { emp, switchTo, finalCompanies, co0, co, tool, row, final, changed, changedIds, moved, delta, idle, fewer, parts } = view;
      // Company names repeat (new companies share a default), so add the product.
      // The name links to the company in game, where names carry no number.
      const coName = id => companyLink(id) || esc(companyName(id) || co(id).name);
      const place = id => `<span class="tr-asg-place">${productIcon(co(id).product)}${coName(id)}</span>`;
      const tiers = toolTiers(getTeam(), settings), tiered = t => ({ ...t, tier: tiers.get(t.id) });
      // `self`: the employee the text is about (toolNames).
      const names = toolNames(snapshot, tiers), toolText = (t, self, later) => toolHtml(names(t, self, later));
      const toolPic = t => toolIcon(tiered(t));
      const workDays = t => `about ${plural(Math.max(1, Math.round(t.hours / 24)), 'working day')}`;

      // A tool given up and kept for someone later, by its id: who needs it first.
      const held = new Map([...view.held].reverse().map(x => [x.tool, x]));
      const ratioText = (v, other) => `${num(v * 100, Math.round(v * 100) === Math.round(other * 100) ? 1 : 0)}%`;
      const priceLine = ({ price: b }) => b ? `<span>Price-sensitive: loses money if ${esc(productName(b.up))} earns less than ${ratioText(b.ratio, b.now)} of ${esc(productName(b.down))} per PP (now ${ratioText(b.now, b.ratio)}).</span>` : '';
      const tags = id => {
        const e = emp(id), list = idle(id) ? [{ tone: 'down', text: co0(e.company).disabled ? 'Still not working' : 'Stops working', hint: 'Their company is disabled under the plan.' }] : reasons(e, co0(e.company), co(final.get(id).company), row(baseline, id), row(proposed, id), productName);
        return list.map(r => `<span class="tr-asg-tag${r.tone ? ` is-${r.tone}` : ''}"${r.hint ? ` title="${esc(r.hint)}"` : ''}>${esc(r.text)}</span>`).join('');
      };
      // What running fewer companies costs: the plan's loss, when it has to.
      const costs = fewer && result.gain <= 1e-7, running = result.running;
      const fewerText = running && `running ${plural(running.on, 'company', 'companies')} instead of ${snapshot.companies.filter(c => !c.disabled).length}`;
      // A tool given up now and handed on later: to whom, when, and why.
      const dayOf = h => Math.floor(h / 24) + 1;
      const heldText = (x, giver) => {
        const e = emp(x.employee), own = e.equipped, held = tool(x.tool), retires = x.to >= EC.workingDays(e) * 24 - 1e-6;
        const handy = e.traits.some(t => t.code === 'handy') ? ' and keeps Handy\'s +40% going' : '';
        const gone = held.hours <= x.from ? ` If ${esc(giver)} keeps it, it wears out on day ${dayOf(held.hours)}, before then.` : '';
        return `Held back for ${esc(e.name)}, whose ${own ? toolText(own, e.id) : 'tool'} runs out on day ${dayOf(x.from)}. The ${toolText(held, held.holder, true)} then lasts ${retires ? 'until they retire' : `until day ${dayOf(x.to)}`}${handy}, worth more than its +${esc(num(held.bonus, 0))}% to ${esc(giver)} now.${gone}`;
      };
      // What a step changes in what a company makes whoever works there.
      const engineOn = p => Math.abs(p.base || 0) > 0.005;
      const baseRow = (label, v) => engineOn({ base: v }) ? `<span class="tr-asg-who tr-muted">${label}</span><span></span><span class="tr-asg-own${v < 0 ? ' is-neg' : ''}">${signed(v)}</span>` : '';
      // Companies turned off and on, by name ("Disable Bakery, enable Steelworks") or counted.
      const coText = id => companyName(id) || co(id).name;
      const runText = (runs, named = true) => {
        const t = ['disable', 'enable'].map(verb => [verb, runs.map(p => p[verb]).filter(Boolean)]).filter(([, ids]) => ids.length)
          .map(([verb, ids], i) => `${verb} ${named ? listText(ids.map(coText)) : i && ids.length === 1 ? 'another' : ids.length === 1 ? 'a company' : `${ids.length} companies`}`).join(', ');
        return t[0].toUpperCase() + t.slice(1);
      };
      // Its people who stay: those of the company to disable stop working,
      // those of the enabled one start.
      const stops = p => p.people.filter(id => emp(id).company === p.disable), starts = p => p.people.filter(id => emp(id).company === p.enable);
      const runRow = p => {
        const line = (verb, id, ids, does, value) => `<span class="tr-asg-who">${verb} ${place(id)}</span><span class="tr-asg-what"><span class="tr-asg-line">${!ids.length ? [...final.values()].some(x => x.company === id) ? '' : verb === 'Disable' ? 'Nobody is left there' : 'Nobody works there'
          : ids.length > 4 ? `${plural(ids.length, 'employee')} ${does}` : `${esc(listText(ids.map(x => emp(x).name)))} ${ids.length === 1 ? does.replace(/ /, 's ') : does}`}</span></span><span class="tr-asg-own${value < 0 ? ' is-neg' : ''}">${ids.length ? signed(value) : ''}</span>`;
        // The game gives nobody a training card in a disabled company.
        const hands = stops(p).filter(id => emp(id).pendingTraining).map(id => emp(id).name);
        return (hands.length ? `<p class="tr-asg-swaps">First pick ${esc(listText(hands))}'s waiting training card${hands.length === 1 ? '' : 's'}: you can't once the company is disabled.</p>` : '')
          + (p.disable ? line('Disable', p.disable, stops(p), 'stop working', p.off) : '') + (p.enable ? line('Enable', p.enable, starts(p), 'start working', p.on) : '')
          + baseRow('Engine and manager', p.base);
      };
      const poss = n => `${esc(n)}${/s$/i.test(n) ? "'" : "'s"}`;
      // --- The steps, as the Planner tab and the report below both list them ---
      const toolLine = (verb, glyph, person, t) => {
        return `<div class="trq-instruction">
          ${toolTile(t)}
          <div><div class="trq-recipient">${employeeLink(person)} <strong class="is-${glyph}">${icon(glyph)}${verb}</strong></div>
            <div class="trq-tool-info"><span>${toolName(t)} <b>+${esc(num(Number(t.bonus) || 0, 0))}%</b></span>${t.life ? `<span>${esc(t.life)}</span>` : ''}</div></div>
        </div>`;
      };
      const goesTo = id => final.get(id).company;
      /* A move or swap, a row per company and who is in it today: a swap's
       * two sides, a longer swap going round, a move's company to go to
       * (several people each take the place of the one below). */
      const workforce = (company, id) => workforceRow(company, id, id && emp(id).equipped ? toolPic(emp(id).equipped) : '');
      const way = (sign, text) => `<div class="trq-direction">${sign} ${text}</div>`;
      const transfer = p => {
        const ids = p.kind === 'move' ? [...p.employees].reverse() : p.employees, person = id => workforce(emp(id).company, id);
        const rows = p.kind === 'swap' && ids.length === 2 ? [person(ids[0]), way('⇅', 'Swap with'), person(ids[1])]
          : [...ids.flatMap((id, k) => k ? [way('↓', 'Takes the place of'), person(id)] : [person(id)]),
            ...(p.kind === 'move' ? [way('↓', 'Move to'), workforce(p.to)] : [way('↺', `${esc(emp(ids.at(-1)).name)} takes ${poss(emp(ids[0]).name)} place`)])];
        return `<div class="trq-transfer">${rows.join('')}</div>`;
      };
      const movesTask = ({ parts: moves }) => {
        const one = moved.length === 1 && moved[0], title = one ? `Move ${emp(one.employee).name}` : `Move ${moved.length} employees`;
        const counts = [['swap', 'swap'], ['move', 'move']].map(([kind, word]) => [moves.filter(p => p.kind === kind).length, word]).filter(([n]) => n);
        return { title, heading: title, kind: 'Moves', icon: icon('move'),
          subtitle: one ? `${coText(emp(one.employee).company)} → ${coText(one.company)}` : `${counts.map(([n, word]) => plural(n, word)).join(', ')} · all at once`,
          key: ['moves', ...moved.map(m => `${m.employee}>${m.company}`).sort()],
          detail: () => `<p>${one ? `In the game, open ${esc(emp(one.employee).name)} and press Move.`
              : 'In the game, open <strong>Workforce</strong> on your Companies page. Under By Company, drag everyone to their new company, then press Save once.'}</p>
            ${moves.map((p, i) => `${moves.length > 1 ? `<h4 class="trq-part">${i + 1}. ${p.kind === 'swap' ? 'Swap' : 'Move'}</h4>` : ''}${transfer(p)}`).join('')}
            ${parts.filter(x => x.price).map(x => `<p class="tr-muted">${esc(listText(x.employees.map(id => emp(id).name)))}: ${priceLine(x)}</p>`).join('')}` };
      };
      const runTask = p => {
        return { title: runText([p]), heading: runText([p]), kind: runText([p], false), icon: icon('run'), key: ['run', p.disable, p.enable],
          subtitle: [[stops(p), 'stop'], [starts(p), 'start']].filter(([ids]) => ids.length)
            .map(([ids, verb]) => `${ids.length} ${verb}${ids.length === 1 ? 's' : ''} working`).join(', ') || 'Nobody else affected',
          detail: () => `${p.enable && moved.length ? '<p>Do this before the moves: the game moves nobody into a disabled company.</p>' : ''}
            ${p.disable && p.enable ? '<p>Disable first: the game refuses more companies than your limit.</p>' : ''}
            <div class="tr-asg-rows">${runRow(p)}</div>` };
      };
      const switchTask = p => {
        const sw = (result.switches || []).find(x => x.company === p.company), joins = moved.filter(a => a.company === p.company).length;
        const good = code => `<div>${productIcon(code)}<strong>${esc(productName(code))}</strong></div>`;
        return { title: coText(p.company), heading: `Switch ${coText(p.company)} to ${productName(p.to)}`, kind: 'Switch product', product: p.to,
          subtitle: `${productName(p.from)} → ${productName(p.to)}`, key: ['switch', p.company, p.from, p.to],
          detail: () => `<div class="trq-products">${good(p.from)}<span>→</span>${good(p.to)}</div>
            <div class="trq-cost">${coName(p.company)}${sw ? `<span>${sw.concrete} concrete</span>` : ''}
            ${Number.isFinite(sw?.payback) ? `<span>Payback ${num(sw.payback, 1)} days</span>` : ''}${engineOn(p) ? `<span>Engine ${signed(p.base)}</span>` : ''}</div>
            ${joins ? `<p class="tr-muted">Counts the ${plural(joins, 'employee')} who ${joins === 1 ? 'moves' : 'move'} in.</p>` : ''}` };
      };
      const toolTask = p => {
        const e = emp(p.employee), t = p.tool ? tool(p.tool) : e.equipped, named = names(t, e.id), at = goesTo(e.id);
        // Their own tool, kept for someone who needs it later.
        const later = held.get(e.equipped?.id), giver = p.giver && emp(p.giver);
        const taker = e.equipped && changed.find(a => a.tool === e.equipped.id && a.employee !== e.id);
        const kind = p.tool ? 'Give a tool' : later ? 'Save a tool for later' : 'Remove a tool';
        const own = () => `The ${toolName(names(e.equipped, e.id))} ${esc(e.name)} holds now`;
        return { title: e.name, heading: `${kind} · ${e.name}`, kind, icon: toolPic(t), key: ['tool', e.id, p.tool, e.equipped?.id], taker: taker && emp(taker.employee).name,
          subtitle: `${toolLabel({ ...named, life: null, owner: null })} · ${coText(at)}`,
          detail: () => `<p>${place(at)}${at !== e.company ? ' <small class="tr-muted">after the moves</small>' : ''}</p>
            ${p.tool ? toolLine('Equip', 'plus', e, named) : toolLine('Remove', 'remove', e, named)}
            ${p.tool ? `<p class="tr-muted">${!giver ? 'A spare from your storage.' : `${esc(giver.name)} holds it now${final.get(giver.id).tool ? '' : ' and is left without one'}.`}</p>` : ''}
            ${taker ? `<p class="tr-muted">${own()} goes to ${esc(emp(taker.employee).name)}.</p>` : ''}
            ${!later ? '' : p.tool ? `<p class="tr-muted">${own()} goes back to your storage. Don't dismantle it: ${esc(emp(later.employee).name)} needs it on day ${dayOf(later.from)}.</p>` : `<p>${heldText(later, e.name)}</p>`}` };
      };
      const taskViews = { moves: movesTask, run: runTask, switch: switchTask, tool: toolTask };
      // Who a step is about, for the report's reasons and the search for someone's step.
      const peopleOf = p => p.kind === 'moves' ? moved.map(a => a.employee) : p.kind === 'run' ? p.people : p.kind === 'tool' ? [p.employee]
        : [...final.values()].filter(a => a.company === p.company).map(a => a.employee);
      const tasks = view.tasks.map(p => {
        const { key, detail, taker, ...row } = taskViews[p.kind](p);
        const loss = !(p.value < -5e-7) ? '' : `<div class="trq-loss">${costs ? `<strong>Costs ₿${num(-p.value / days, 2)} a day.</strong> It is part of ${fewerText}.`
          : `<strong>Loses ₿${num(-p.value, 2)} by itself.</strong> ${p.chain > 0.005 ? `${taker ? `It frees their old tool for ${esc(taker)}, and the exchange` : 'The exchange of tools it is part of'} gains ₿${num(p.chain, 2)} in all.` : `The whole plan gains ₿${num(result.gain, 2)}.`}`}</div>`;
        // Identity follows the change itself, whatever its price or place in the list.
        return { ...row, key: JSON.stringify(key), value: p.value, detail: () => loss + detail() };
      });

      // The report's list: each step as above, with why under it. What the plan
      // changes for someone is told once, on their first step.
      const told = new Set();
      const notes = p => {
        if (p.kind === 'run') return [`${p.disable && p.enable ? 'Change both on the companies\' pages' : 'Change it on the company\'s page'}, for free. In a disabled company nobody works, trains or is paid, and everyone keeps their place.`];
        if (p.kind === 'switch') return [`Change ${poss(coText(p.company))} product on its company page${p.cost ? `, for ₿${esc(num(p.cost, 2))} of concrete` : ''}. The game keeps saved specialisation per good. Compare products shows the gains at today's and the game's prices.`];
        return peopleOf(p).filter(id => !idle(id)).flatMap(id => {
          const name = esc(emp(id).name), t = p.tool && tool(p.tool), h = !told.has(id) && row(proposed, id)?.handoffs?.[0];
          return [...(t ? [`The ${toolText(t, id)} given to ${name} lasts ${workDays(t)}.`] : []), ...(h ? [`${name} gets the ${toolText(tool(h.tool), id, true)} on day ${dayOf(h.from)}.`] : [])];
        });
      };
      const stepHtml = (p, i) => {
        const { heading, icon, product, value, detail } = tasks[i], people = peopleOf(p), said = notes(p), fresh = people.filter(id => !told.has(id));
        fresh.forEach(id => told.add(id));
        const why = said.map(n => `<p>${n}</p>`).join('') + (fresh.length ? `<p>What the whole plan changes for ${fresh.length > 1 ? 'each of them' : 'them'}:</p>` : '')
          + fresh.map(id => `<div class="tr-asg-tags"><b>${esc(emp(id).name)}</b><span class="tr-asg-own${delta(id) < 0 ? ' is-neg' : ''}">${signed(delta(id))}</span>${tags(id)}</div>`).join('');
        return `<li class="tr-asg-step" data-emps="${esc(people.join(' '))}"><span class="tr-asg-n" aria-hidden="true">${i + 1}</span><span class="tr-asg-glyph">${product ? productIcon(product) : icon}</span>
          <div><div class="tr-asg-step-head"><span>${esc(heading)}</span><span class="tr-asg-value${value < 0 ? ' is-neg' : ''}">${signed(value)}<small>${signed(value / days, 2)}/day</small></span></div>
          <div class="tr-asg-body">${detail()}</div>
          ${why ? `<details class="tr-asg-why"><summary>Why and details</summary><div>${why}</div></details>` : ''}</div></li>`;
      };
      const brief = planBrief(result, snapshot, { horizon: settings.horizon, cancelled, companyName, productName, tiers, range: runRange(getTeam()) }, view);
      onResult(since ? { ...brief, since } : brief, { tasks, switchTo, toolText, toolOf: names, retooled: new Set(changed.filter(a => a.tool !== (emp(a.employee).equipped?.id || null)).map(a => a.employee)) });

      const onCards = new Set([...changedIds, ...view.tasks.flatMap(peopleOf), ...view.held.map(x => x.employee)]);
      const coworkers = proposed.employees.filter(r => !onCards.has(r.id)).map(r => ({ r, b: row(baseline, r.id) }))
        .filter(({ r, b }) => Math.abs(r.value - b.value) > 0.005);
      const coworkerHtml = ({ r, b }) => {
        const e = emp(r.id), bits = [];
        if (r.production !== b.production) bits.push(`Production ${num(b.production, 0)} → ${num(r.production, 0)}`);
        if (Math.abs(r.bonus - b.bonus) > 0.05) bits.push(`bonus ${pct(b.bonus)} → ${pct(r.bonus)}`);
        if (Math.abs(r.happiness - b.happiness) > 0.05) bits.push(`happiness ${num(b.happiness, 1)} → ${num(r.happiness, 1)}`);
        return `<li><span><strong>${esc(e.name)}</strong>${awayTag(e)} <span class="tr-muted">in</span> ${place(r.company)}<small class="tr-muted">${bits.length ? bits.join(' · ') : 'Effects that start later, such as coworker pay or tenure'}</small></span>
          <span class="tr-asg-value${r.value - b.value < 0 ? ' is-neg' : ''}">${signed(r.value - b.value)}</span></li>`;
      };

      // Headline figures.
      const gainDaily = proposed.daily.map((v, i) => v - baseline.daily[i]);
      let sum = 0, payback = 0;
      gainDaily.forEach((v, i) => { sum += v; if (sum < -1e-9) payback = i + 2; });
      const manual = snapshot.tools.filter(t => t.hours > 0 && (!t.holder || !result.excluded.some(x => x.company === emp(t.holder).company)));
      const used = manual.length - result.unused.filter(id => manual.some(t => t.id === id)).length;
      const planned = snapshot.companies.filter(c => !result.excluded.some(x => x.company === c.id));
      const plannedOff = planned.filter(c => co(c.id).disabled).length;
      const plannedPeople = snapshot.employees.filter(e => planned.some(c => c.id === e.company));
      const last = plannedPeople.reduce((a, e) => !a || EC.workingDays(e) > EC.workingDays(a) ? e : a, null);
      const pinned = plannedPeople.filter(e => e.locked).length;
      const good = result.gain > 1e-7;
      // Changes the minimum gain left out (EmployeeModel.CHURN).
      const dropped = result.search.dropped?.count ? result.search.dropped : null, bar = result.search.threshold;
      const left = dropped && `${plural(dropped.count, 'smaller or price-dependent change')} worth at most ${signed(dropped.best)}`;
      const tile = (k, v, s, cls = '') => `<div class="tr-asg-tile${cls}"><div class="tr-asg-k">${k}</div><div class="tr-asg-v">${v}</div><div class="tr-asg-s">${s}</div></div>`;
      hero.innerHTML = `<div class="tr-asg-hero">
        ${costs ? tile(`Cost of ${fewerText}`, `${signed(result.gain / days)} a day`, `${signed(result.gain)} over ${settings.horizon === 'career' ? 'their careers' : plural(days, 'day')}, with the best people kept working · at today's prices`, ' is-big is-cost')
          : tile(`Extra profit · ${settings.horizon === 'career' ? 'over their careers' : `next ${plural(days, 'day')}`}`, good ? signed(result.gain) : 'Keep as is',
          good ? `≈ ${signed(result.gain / days)} a day · game money after wages, at today's prices` : dropped ? `Leaves out ${left}, below the minimum gain` : 'No more profitable arrangement found', good ? ' is-big' : ' is-big is-flat')}
        ${tile('Moves', moved.length, moved.length ? (costs ? 'to keep the best people working' : payback > 1 ? `pays back by day ${payback}` : 'pays off from day 1') : 'none worth it')}
        ${switchTo.size ? tile('Product switches', switchTo.size, 'gains at both prices in Compare products') : ''}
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
      const away = EP.awayNote(plannedPeople.filter(e => e.awayHours > 0).map(e => e.name));
      const head = (away ? `<p class="tr-muted">${esc(away)}</p>` : '') + (cancelled ? '<p class="tr-warn">Search cancelled. This is the best arrangement it found before you cancelled. Every step is valid, but a finished search may find more.</p>' : '');
      // Which companies run under the plan: those it changes first.
      const states = [['Disable', c => !c.disabled && co(c.id).disabled, 'is-off'], ['Enable', c => c.disabled && !co(c.id).disabled, 'is-on'],
        ['Runs', c => !c.disabled && !co(c.id).disabled, ''], ['Stays disabled', c => c.disabled && co(c.id).disabled, 'is-idle']];
      const statesHtml = !running ? '' : `<section class="tr-asg-box" aria-labelledby="plan-runs-heading"><h4 id="plan-runs-heading">Companies <span class="tr-muted">· ${finalCompanies.filter(c => !c.disabled).length} of ${finalCompanies.length} run under the plan</span></h4>
        <ul class="tr-asg-states">${states.flatMap(([label, is, cls]) => snapshot.companies.filter(is).map(c => `<li class="${cls}">${place(c.id)}<small>${label}</small></li>`)).join('')}</ul></section>`;
      out.innerHTML = `${head}${statesHtml}${drawn ? `<section class="tr-asg-box">${drawn.html}</section>` : ''}
        <section class="tr-asg-box" aria-labelledby="plan-steps-heading"><h4 id="plan-steps-heading">${tasks.length ? 'Recommended steps, in this order <span class="tr-muted">· then reload employees</span>' : 'No changes'}</h4>
          ${tasks.length ? `<ol class="tr-asg-steps">${view.tasks.map(stepHtml).join('')}</ol>` : `<p class="tr-muted">${dropped ? `No change clears the minimum gain ${over(days)}` : `No profitable change found ${over(days)}`}. Tools can remain unused.</p>`}
          ${dropped ? `<p class="tr-muted">The plan leaves out ${esc(left)}. A change must gain at least ${signed(bar.floor)}, or ${signed(bar.recentFactor * bar.floor)} for someone moved in the last ${bar.recentHours / 24} days, after a margin for price changes.</p>` : ''}
          ${coworkers.length ? `<details class="tr-more"><summary>${plural(coworkers.length, 'coworker')} ${coworkers.length === 1 ? 'is' : 'are'} affected <em>· ${signed(coworkers.reduce((v, { r, b }) => v + r.value - b.value, 0))}, included above</em></summary>
            <p class="tr-muted">They stay where they are, but who joins or leaves changes their traits, happiness or pay comparisons.</p><ul class="tr-asg-coworkers">${coworkers.map(coworkerHtml).join('')}</ul></details>` : ''}
        </section>
        ${result.excluded.length ? `<section class="tr-plan-excluded"><h4>Not planned</h4><p class="tr-muted">These companies keep their employees and tools exactly as they are. Their profit is not in the totals above.</p><ul>${result.excluded.map(x => `<li><strong>${place(x.company)}</strong>: ${esc(x.reason.replace(/^Not planned: /, ''))}</li>`).join('')}</ul></section>` : ''}
        ${result.warnings.length ? `<ul class="tr-warn">${result.warnings.map(w => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}
        <p class="tr-muted tr-asg-foot">${runs ? `Best arrangement found by a longer search, which tried ${plural(runs, 'other way', 'other ways')} to arrange your companies.` : found ? `What is left of the arrangement ${by} found on ${esc(dayText(found))}, worked out again for your employees and prices as they are now.` : `${result.partial ? 'Partial search' : 'Best arrangement found'} after ${num(search.candidates)} comparisons in ${plural(search.rounds, 'round')} (${num(search.projections)} of at most ${num(search.maxProjections)} roster projections)${also ? ` and ${plural(also, 'other way', 'other ways')} to arrange your companies` : ''}${search.limited ? '. The search hit its limit, so a better arrangement may exist' : ''}.`}</p>`;

      // Tool cards learn who gets each tool, or why it stays unused.
      const holders = new Map(result.arrangement.filter(a => a.tool).map(a => [a.tool, emp(a.employee).name]));
      // A card that had focus keeps it through the redraw.
      const shelfEl = $('[data-plan-shelf]'), had = shelfEl.contains(document.activeElement) ? document.activeElement : null;
      const again = had && (had.dataset.spare ? `[data-spare="${CSS.escape(had.dataset.spare)}"]` : had.dataset.equippedEdit ? `[data-equipped-edit="${CSS.escape(had.dataset.equippedEdit)}"]` : null);
      shelfEl.innerHTML = shelf(getTeam(), holders);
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
        <div class="${plan[d] - now[d] < 0 ? 'tr-neg' : 'tr-pos'}">Gain <b>${signed(plan[d] - now[d], 1)}</b></div>${notes}`;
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

    // auto: started by the page, which may have a plan kept for this team.
    function run({ auto = false } = {}) {
      const team = getTeam();
      if (!team || !getMarket()?.ppValue) return;
      const prepared = snapshotOf(team, getMarket(), settings, Date.now(), null, { held: team.held });
      if (prepared.errors.length) { status(''); renderResult({ valid: false, errors: prepared.errors }); return; }
      runId++; stop(); best = shown = null;
      const id = runId, snapshot = prepared.snapshot;
      const had = auto ? keptValues()?.get('plan', KP.settingOf(settings)) : null;
      if (had) {
        shown = { ...had, snapshot };
        best = { result: shown.result, snapshot };
        setRunning(false);
        settled(`Nothing changed since ${esc(time(had.at))}, so this is the plan worked out then.`);
        renderResult(shown.result, snapshot, { ...shown.view, since: had.at });
        return;
      }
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
          busy(`Searching… round ${data.result.search.rounds}, ${num(data.result.search.candidates)} comparisons${seconds ? `, ${seconds} s` : ''}. Best so far ${signed(data.result.gain)} ${over(snapshot.days)}.`);
          return;
        }
        stop();
        finish(id, data.result, snapshot);
      };
      worker.onerror = ev => { ev.preventDefault?.(); console.warn('[planner] worker error', ev.message); if (running === id) fail('The planner stopped unexpectedly. Reload the page and try again.'); };
      worker.onmessageerror = () => { if (running === id) fail('The planner sent an unreadable result. Reload the page and try again.'); };
      try { worker.postMessage({ runId: id, snapshot, port }, port ? [port] : []); }
      catch (err) { console.warn('[planner] postMessage failed', err); fail('The planner could not receive the employee data.'); }
    }

    /* What follows the quick search (EmployeeKeptPlan.carryOn): the page gets
     * one plan, once, at its end. */
    async function finish(id, quick, snapshot) {
      const team = getTeam();
      best = { result: quick, snapshot };
      const by = kept => kept.asked ? 'your longer search' : 'an earlier search';
      const { plan, gained, kept, runs, next, stopped } = await KP.carryOn({ quick, snapshot, items: toolItems(team, settings), shelf: shelved, setting: KP.settingOf(settings),
        whole: isWhole(team),
        onStage: (stage, kept) => busy(stage === 'kept' ? `Checking what is left of the better plan ${by(kept)} found…` : `Trying other ways to arrange your companies, for up to ${KP.AUTO_MS / 1000} seconds…`),
        async search({ plan, wanted = null, ms = 0 }) {
          const search = longer = searchLonger({ plan, snapshot, wanted, ms, workerFactory: take, ...(wanted ? { workers: 1 } : {}) });
          let found = null, failure = null;
          try { found = await search.done; } catch (error) { failure = error; }
          // Inputs changed or the team loaded again: this plan is gone.
          if (runId !== id) return { plan, stopped: true };
          stop();
          if (failure) throw failure;
          return found;
        } });
      if (runId !== id) return;
      if (plan.valid && beforeResult) {
        await beforeResult(planBrief(plan, snapshot));
        if (runId !== id) return;
      }
      const stopFocused = document.activeElement === $('[data-plan-cancel]');
      const view = kept ? { found: kept.at, by: by(kept) } : { also: runs, search: quick.search };
      if (plan.valid) shown = { result: plan, snapshot, next, runs, kept: !!kept || plan !== quick, view };
      if (!stopped) keepShown();
      setRunning(false);
      if (stopFocused) $('[data-plan-run]').focus({ preventScroll: true });
      settled(stopped ? 'Search stopped early. This is the best arrangement it found.'
        : kept ? `Search finished. This is what is left of the plan ${by(kept)} found on ${esc(dayText(kept.at))}. It earns <b class="tr-pos">${signed(gained)}</b> more ${over(snapshot.days)} than a new quick search finds.` : 'Search finished.');
      renderResult(plan, snapshot, view);
    }

    // The plan on screen, for the next load of the same team.
    function keepShown() {
      if (!shown) return;
      const { snapshot, ...rest } = shown;
      keptValues()?.set('plan', KP.settingOf(settings), { ...rest, at: Date.now() });
    }

    // Goes on from the plan on screen, which stays there meanwhile: the page
    // takes a better one once, at the end.
    async function lookLonger() {
      if (!shown || longer) return;
      const from = shown, { snapshot } = from, id = ++runId, started = performance.now();
      let gained = 0;
      // The seconds and the bar move without the status being read out again.
      const past = () => Math.min(1, (performance.now() - started) / LONGER_MS);
      const left = () => `${Math.ceil((1 - past()) * LONGER_MS / 1000)} s left`;
      const tell = () => status(`<div class="tr-refine"><span>Searching longer<span aria-hidden="true">, <span data-plan-left>${left()}</span></span>. ${gained ? `<b class="tr-pos">${signed(gained)}</b> more so far ${over(snapshot.days)}.` : 'Nothing better yet.'}</span>${timedBar(past())}</div>`);
      const tick = () => { $('[data-plan-left]').textContent = left(); $('.tr-refine-bar.is-timed > i').style.width = `${100 * past()}%`; };
      const search = longer = searchLonger({ plan: from.result, snapshot, first: from.next, workerFactory: take,
        onBetter(plan, runs, more) { if (runId !== id) return; gained = more; tell(); } });
      setRunning(true, 'Stop');
      $('[data-plan-cancel]').focus({ preventScroll: true });
      tell();
      const clock = setInterval(tick, 1000);
      let found = null, failure = null;
      try { found = await search.done; } catch (error) { failure = error; }
      clearInterval(clock);
      // Inputs changed or the team loaded again: this plan is gone.
      if (runId !== id) return;
      const stopFocused = document.activeElement === $('[data-plan-cancel]');
      stop();
      if (found) shown = { result: found.plan, snapshot, next: found.next, runs: from.runs + found.runs, kept: from.kept || found.plan !== from.result,
        view: found.plan === from.result ? from.view : { runs: from.runs + found.runs } };
      if (found) keepShown();
      setRunning(false);
      if (stopFocused) $('[data-plan-longer]').focus({ preventScroll: true });
      if (failure) { console.warn('[planner] longer search failed', failure); status('<span class="tr-warn">The longer search could not run. The plan below is unchanged. Reload the page and try again.</span>'); return; }
      const time = `${Math.max(1, Math.round(found.seconds))} s`;
      const setting = KP.settingOf(settings), items = toolItems(getTeam(), settings);
      // Nothing is kept with employees missing: a plan without them would take a better one's place.
      const whole = isWhole(getTeam());
      if (whole) shelved.look(setting, { at: Date.now(), ...KP.signOf(snapshot, items), next: found.next, kept: found.plan !== from.result || !!from.kept });
      if (found.plan === from.result) { settled(`Looked for ${time}, found nothing better.`); return; }
      if (whole) shelved.set(setting, { ...KP.of(found.plan, snapshot, items), asked: true });
      settled(`Looked for ${time}: the plan below earns <b class="tr-pos">${signed(gained)}</b> more ${over(snapshot.days)}.`);
      renderResult(found.plan, snapshot, shown.view);
    }

    function cancel() {
      if (longer) { longer.stop(); return; }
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
      else if (b.dataset.sparesOld !== undefined) { oldShown = !oldShown; redrawShelf('[data-spares-old]'); }
      else if (b.dataset.sparesRestore !== undefined) { settings.gone = []; save(); redrawShelf(null); stale(); }
      else if (b.dataset.equippedEdit) openEquipped(b.dataset.equippedEdit);
      else if (b.dataset.planRuns) setRuns(b.dataset.planRuns);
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
      else if (b.dataset.planLonger !== undefined) lookLonger();
      else if (b.dataset.planCancel !== undefined) cancel();
    });
    refresh();
    warm();
    return {
      refresh,
      run,
      cardSettings: () => JSON.parse(JSON.stringify(settings)),
      // The same for a team not refreshed with yet.
      settingsFor: team => JSON.parse(JSON.stringify(settingsAfter(account === accountOf(team) ? settings : savedSettings(accountOf(team)), team))),
    };
  }
  /* Searches longer for a better plan than `plan` (recommend's result for
   * `snapshot`, or an earlier longer search's) over several workers, for
   * `ms` or until stop(), from run `first` (EmployeePlanner.searchLonger). The
   * time counts from when a worker has the model, for at most twice `ms` in
   * all; runs still being made at its end are dropped. `wanted`: a kept plan to take up instead
   * if it is better, however long that takes. `onBetter(plan, runs, gained)`
   * hears each better plan. `done` resolves to { plan, runs, next, seconds, took, gained, stopped },
   * `plan` as given when nothing better was found, `stopped` whether stop()
   * ended it, and rejects when no worker could search. */
  const LONGER_MS = 15000;
  function searchLonger({ plan, snapshot, workerFactory, wanted = null, first = 1, ms = LONGER_MS, workers: size = cardWorkers(), onBetter = () => {} }) {
    const started = performance.now(), pool = [];
    let over = false, stopped = false, clock = null;
    function session() {
      const worker = workerFactory();
      let waiting = null, broken = null, on = null, sent = false;
      const settle = (how, value) => { const w = waiting; waiting = null; w?.[how](value); };
      const fail = reason => { broken = Error(reason); settle('reject', broken); };
      pool.push({ worker, fail });
      worker.onmessage = ({ data }) => {
        if (data?.type === 'model:version' && !data.error) { ready(); return; }
        if (data?.type !== 'longer') return;
        if (data.error) { fail(data.error); return; }
        if (data.result) on = data.result;
        settle('resolve', data.result);
      };
      worker.onerror = ev => { ev.preventDefault?.(); fail(ev.message || 'The search stopped unexpectedly.'); };
      worker.onmessageerror = () => fail('The search sent an unreadable plan.');
      worker.postMessage({ kind: 'model:version' });
      return (from, n, wanted) => new Promise((resolve, reject) => {
        if (broken) { reject(broken); return; }
        waiting = { resolve, reject };
        worker.postMessage({ kind: 'longer', n, ...(sent ? {} : { snapshot }), ...(from === on ? {} : { plan: from }), ...(wanted ? { wanted } : {}) });
        on = from; sent = true;
      });
    }
    function end() {
      over = true;
      for (const { worker, fail } of pool.splice(0)) { worker.terminate(); fail('Stopped.'); }
    }
    async function search() {
      try {
        const sessions = [];
        for (let i = 0; i < size; i++) {
          try { sessions.push(session()); } catch (error) { if (!sessions.length) throw error; break; }
        }
        const found = await EP.searchLonger(plan, { sessions, wanted, first, onBetter, more: () => !wanted && !over });
        return { ...found, seconds: (performance.now() - started) / 1000, stopped };
      } catch (error) {
        if (!stopped) throw error;
        return { plan, runs: 0, next: first, took: null, gained: 0, seconds: (performance.now() - started) / 1000, stopped };
      } finally { clearTimeout(clock); end(); }
    }
    let ready = () => {
      if (!clock || over) return;
      clearTimeout(clock);
      clock = setTimeout(end, Math.min(ms, started + 2 * ms - performance.now()));
      ready = () => {};
    };
    if (!wanted) clock = setTimeout(end, 2 * ms);
    return { done: search(), stop() { stopped = true; end(); } };
  }
  // An indeterminate progress bar for work whose length isn't known. Its
  // phase follows the clock, so redrawing it every progress message doesn't
  // restart the sweep (styles.css .tr-refine-bar, 1.4 s a sweep).
  const BUSY_MS = 1400;
  const busyBar = () => `<div class="tr-refine-bar" aria-hidden="true"><i style="animation-delay:${-(performance.now() % BUSY_MS).toFixed(0)}ms"></i></div>`;
  // A progress bar that fills over a longer search, `done` (0 to 1) of it past.
  const timedBar = done => `<div class="tr-refine-bar is-timed" aria-hidden="true"><i style="width:${(100 * Math.min(1, done)).toFixed(1)}%"></i></div>`;
  // Card valuations run on a few workers, each with its own session of the
  // same snapshot. A batch is split by employee, and each idle worker takes
  // the most urgent employee left, preferring ones it has priced before
  // (its caches hold them). Revision changes discard every quote, including
  // replies already queued by a terminated worker; idle workers go on with
  // the new workforce. Settled batches are kept for reuse, least recently
  // asked for first, up to this many; pending ones stay until answered or
  // cancelled.
  // The keep step runs on the same workers, a person per job (`kind:
  // 'keep'`, subject `keep:<employee>`). Its first pass builds tables the
  // worker keeps for their later passes, so a person's jobs go back to the
  // worker that ran them before. Some of those tables outlast the
  // workforce, for companies a change leaves alone, so on the new one each
  // worker starts with the people it had. It takes another's before standing
  // idle: a change can make every table worthless.
  const SETTLED_KEPT = 200;
  const cardWorkers = () => Math.max(1, Math.min(4, (globalThis.navigator?.hardwareConcurrency || 2) - 1));
  function createCardPricer({ workerFactory, onUpdate = () => {}, workers: size = cardWorkers() }) {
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
    // Ends the workers `keeps` doesn't hold for, and drops the queue.
    const stopAll = (keeps = () => false) => {
      for (const w of pool) if (!keeps(w)) w.worker.terminate();
      pool = pool.filter(keeps); queue = [];
    };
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
        : { status: 'done', result: { groups: batch.groups } });
      batch.jobs = null;
      prune();
      onUpdate();
    }
    // The worker that has run a subject on this workforce, if any.
    const holder = subjectId => pool.find(slot => slot.seen.has(subjectId));
    function pump() {
      for (const slot of pool) {
        if (slot.task || !queue.length) continue;
        const takes = t => t.job.kind !== 'keep' || (holder(t.job.subjectId) ?? slot) === slot;
        const fresh = ({ job: { subjectId } }) => slot.seen.has(subjectId) ? 0 : slot.had.has(subjectId) ? 1 : pool.some(w => w.had.has(subjectId)) ? 3 : 2;
        const before = (x, y) => x.batch.priority - y.batch.priority || fresh(x) - fresh(y) || x.order - y.order;
        let at = -1;
        for (let i = 0; i < queue.length; i++) if (takes(queue[i]) && (at < 0 || before(queue[i], queue[at]) < 0)) at = i;
        if (at < 0) continue;
        const [task] = queue.splice(at, 1);
        slot.task = task; slot.seen.add(task.job.subjectId);
        if (task.job.kind === 'keep') { for (const w of pool) w.had.delete(task.job.subjectId); slot.had.add(task.job.subjectId); }
        try { slot.worker.postMessage({ kind: task.job.kind === 'keep' ? 'keep' : 'cards', generation, id: task.batch.id, index: task.index, job: task.job }); }
        catch { slot.task = null; task.batch.groups[task.index] = { valid: false, reason: 'The worker could not receive this batch.' }; if (!--task.batch.left) settle(task.batch); }
      }
    }
    // `seen`: the subjects run on this workforce; `had`: the people it ran
    // last, on any. `fit`: whether it can go on with another workforce, as
    // its last answer had it; one that never answered may not have loaded.
    function spawn(gen, workforce, slot = { worker: workerFactory(), task: null, had: new Set(), fit: false }) {
      slot.seen = new Set();
      slot.worker.onmessage = ({ data }) => {
        if (gen !== generation || data.generation !== gen) return;
        const task = slot.task;
        slot.task = null;
        slot.fit = !data.spent;
        if (task && task.batch.id === data.id && task.index === data.index && task.batch.status === 'pending' && !task.batch.cancelled) {
          task.batch.groups[task.index] = data.result;
          if (!--task.batch.left) settle(task.batch);
        }
        pump();
      };
      const lost = reason => { slot.fit = false; if (gen === generation) fail(reason); };
      slot.worker.onerror = () => lost('The valuation worker failed.');
      slot.worker.onmessageerror = () => lost('The valuation worker returned an unreadable batch.');
      slot.worker.postMessage({ kind: 'cards:begin', generation: gen, ...workforce });
      return slot;
    }
    // `today`: the workforce as it is now, for jobs that ask for it (`today`),
    // when `snapshot` has it as a plan leaves it.
    // A worker that is idle and well goes on with it, or, without a snapshot,
    // waits for the next one: it is loaded, and holds tables. One at work
    // can't be interrupted, so it ends.
    function reset(key, snapshot, today = null) {
      if (revision === key) return;
      revision = key; generation++; stopAll(w => !w.task && w.fit); batches.clear(); failure = null;
      if (!snapshot) { failure = 'No verified workforce is loaded.'; return; }
      const idle = pool;
      pool = [];
      try { for (let i = 0; i < size; i++) pool.push(spawn(generation, { snapshot, ...(today ? { today } : {}) }, idle[i])); }
      catch {
        for (const w of idle) if (!pool.includes(w)) w.worker.terminate();
        if (!pool.length) failure = 'A valuation worker is unavailable in this browser.';
      }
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
  return { mount, busyBar, timedBar, plannerWorker, judgeScripts, eventScripts, plannerWorkers: cardWorkers, searchLonger, sanitize, savedSettings, loadedSettings, correctionsLeft, isWhole, snapshotOf, snapshotSteps, inSteps, nextTask, turnedOn, runRange, picksRunning, teamAfter, selfWorkIn, selfWorkPrice, savedSpecializations, dailyTrainings, trainingsADay, careerDays, daysMissed, createCardPricer, toolLogOf, sparesOf, observeEquipped, breakEven, planView, planTasks, planBrief, toolTiers, toolItems, toolNames, toolLabel, equippedTool, toolTile, toolHtml };
})();
if (typeof module !== 'undefined') module.exports = EmployeeAssignments;
