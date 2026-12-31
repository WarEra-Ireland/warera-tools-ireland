/* What the planner shows after a quick search: the better plan a longer search
 * found, kept so that it is there after a reload and once the employees are
 * read again, and a short longer search that runs by itself.
 *
 * What is kept is where the plan wants everyone, not its steps: each
 * employee's company and tool, what each company makes, and which companies
 * run. Read against today's team, the steps already done in the game are
 * gone by themselves, and what no longer fits is left out: someone who was
 * hired since stays where they are, a tool that wore out goes to nobody. The
 * search then goes on from there (EmployeePlanner's takeUp), so what is shown
 * is worked out on the team as it is, at today's prices.
 *
 *   of(result, snapshot, items)      what to keep of a plan
 *   fit(kept, snapshot, items, excluded)  { wanted, done }: the plan as
 *       takeUp takes it (null when nothing is left to do), and whether it
 *       has been carried out in full, so that it can be forgotten
 *   shelf(storage, account)          the kept plans of one account, one for
 *       each setting that asks for another plan (`settingOf`): get, set, drop;
 *       and the team last searched for: looked, look. take(texts) puts what
 *       another shelf holds, its storage's texts by key, in place of its own,
 *       each plan once: false when it had it before, or keeps its own
 *   carryOn({ quick, … })            the plan to show after a quick search
 *   hash(text)                       a short text for a long one, to tell two
 *       apart by
 *
 * A search that ends on the clock finds another plan each time, so the plan
 * would change at every load. It runs once for a team instead (`signOf`), and
 * a load where nothing changed in the game but prices searches no further:
 * someone hired or gone, another tool, another company or a day later, it
 * does again. So it does once the plan shown changes anyway: the quick search
 * beats what is left of the kept one, or the player did something else.
 *
 * `items` maps a snapshot's tool ids to the game's item ids: a snapshot
 * names a tool after its holder, who may be another by the next load. */
const EmployeeKeptPlan = (() => {
  // A plan is judged again on every load, so an old one does no harm; this
  // only stops one nobody carries out from being worked out for ever.
  const KEPT_DAYS = 14;
  // The settings a player goes back and forth between.
  const KEPT_PLANS = 6;
  // The longer search that follows a quick one by itself: for how long, and
  // for how long its answer holds (prices move).
  const AUTO_MS = 2000, LOOKED_DAYS = 1;
  const ID = /^[\w-]{1,64}$/;
  // What a plan's worth counts, in a word: another one has a team that was
  // searched for before searched again.
  const COUNTS = 'engines';

  const settingOf = settings => `${settings.horizon}|${settings.runCompanies ?? 'all'}`;

  function of(result, snapshot, items) {
    const left = new Set(result.excluded.map(x => x.company));
    const places = {}, tools = {};
    // A worn-out tool is as good as none: no plan says who holds it.
    const works = new Set(snapshot.tools.filter(t => t.hours > 0).map(t => t.id));
    for (const a of result.arrangement) {
      const home = snapshot.employees.find(e => e.id === a.employee)?.company;
      if (left.has(home)) continue;
      places[a.employee] = a.company;
      if (!works.has(a.tool)) tools[a.employee] = null;
      else if (items.get(a.tool)) tools[a.employee] = items.get(a.tool);
    }
    const { enabled = [], disabled = [] } = result.running || {};
    const runs = !result.running ? null : Object.fromEntries(snapshot.companies.filter(c => !left.has(c.id))
      .map(c => [c.id, enabled.includes(c.id) || !c.disabled && !disabled.includes(c.id)]));
    return { at: Date.now(), places, tools, unused: result.unused.filter(t => works.has(t)).map(t => items.get(t)).filter(Boolean),
      makes: Object.fromEntries((result.switched || []).map(x => [x.company, x.product])), runs };
  }

  // What a search has to work with, as two short texts: `team`, who and what
  // there is and who is kept in place, whoever works where; and `today`, where
  // everyone is, who holds what, and what each company makes and whether it runs.
  function signOf(snapshot, items) {
    const list = (xs, of) => xs.map(x => JSON.stringify(of(x))).sort(), tool = t => t && t.hours > 0 ? items.get(t.id) : null;
    return {
      team: hash(JSON.stringify([COUNTS, list(snapshot.employees, e => [e.id, !!e.locked]), list(snapshot.companies, c => [c.id, c.capacity, !!c.excluded, ...(c.held ? [c.held] : [])]),
        list(snapshot.tools.filter(t => t.hours > 0), t => items.get(t.id)), snapshot.running?.limit ?? null, !!snapshot.minMax])),
      today: hash(JSON.stringify([list(snapshot.employees, e => [e.id, e.company, tool(e.equipped)]), list(snapshot.companies, c => [c.id, c.product, !!c.disabled])])),
    };
  }
  // A text as a short one, for telling two apart.
  function hash(text) {
    let a = 0x811c9dc5, b = 0x9e3779b9;
    for (let i = 0; i < text.length; i++) {
      a = Math.imul(a ^ text.charCodeAt(i), 0x01000193);
      b = Math.imul(b ^ text.charCodeAt(i), 0x85ebca6b) ^ b >>> 13;
    }
    return `${(a >>> 0).toString(36)}-${(b >>> 0).toString(36)}`;
  }

  function fit(kept, snapshot, items, excluded = []) {
    const left = new Set(excluded), employees = snapshot.employees;
    const companies = new Map(snapshot.companies.map(c => [c.id, c]));
    const planned = id => companies.has(id) && !left.has(id);
    const byItem = new Map(snapshot.tools.filter(t => t.hours > 0 && items.has(t.id)).map(t => [items.get(t.id), t]));

    // Which companies run, and what they make.
    const picks = !!snapshot.running && !!kept.runs;
    const runs = c => picks && planned(c.id) && Object.hasOwn(kept.runs, c.id) ? kept.runs[c.id] : !c.disabled;
    const on = new Set(snapshot.companies.filter(runs).map(c => c.id));
    const enabled = snapshot.companies.filter(c => c.disabled && on.has(c.id)).map(c => c.id);
    const disabled = snapshot.companies.filter(c => !c.disabled && !on.has(c.id)).map(c => c.id);
    const priced = new Set((snapshot.switches?.market?.list || []).filter(p => Number.isFinite(p.perPP)).map(p => p.code));
    const toMake = Object.entries(kept.makes).filter(([id, product]) => companies.has(id) && companies.get(id).product !== product);
    const switched = toMake.filter(([id, product]) => planned(id) && on.has(id) && priced.has(product)).map(([company, product]) => ({ company, product }));

    // Who works where: a company never ends with more than it holds, nor a
    // disabled one with more than work there today.
    const at = new Map(employees.map(e => {
      const to = kept.places[e.id];
      return [e.id, planned(e.company) && !e.locked && planned(to) ? to : e.company];
    }));
    const today = new Map();
    for (const e of employees) today.set(e.company, (today.get(e.company) || 0) + 1);
    const room = id => on.has(id) ? Math.max(companies.get(id).capacity - (companies.get(id).held || 0), 0) : today.get(id) || 0;
    const count = new Map();
    for (const id of at.values()) count.set(id, (count.get(id) || 0) + 1);
    for (;;) {
      const over = snapshot.companies.find(c => count.get(c.id) > room(c.id) && employees.some(e => at.get(e.id) === c.id && e.company !== c.id));
      if (!over) break;
      const came = employees.filter(e => at.get(e.id) === over.id && e.company !== over.id);
      const back = came.find(e => (count.get(e.company) || 0) < room(e.company)) || came.at(-1);
      at.set(back.id, back.company);
      count.set(over.id, count.get(over.id) - 1);
      count.set(back.company, (count.get(back.company) || 0) + 1);
    }

    // Who holds which tool. Someone the plan says nothing about, or whose
    // tool is gone, keeps their own if nobody else is to have it.
    const known = new Set([...kept.unused, ...Object.values(kept.tools)].filter(Boolean));
    const free = e => planned(e.company);
    const holder = new Map(snapshot.tools.filter(t => t.holder).map(t => [t.id, employees.find(e => e.id === t.holder)]));
    const usable = t => !holder.get(t.id) || free(holder.get(t.id));
    const taken = new Set(employees.filter(e => !free(e)).map(e => e.equipped?.id).filter(Boolean)), has = new Map();
    const wants = e => free(e) && kept.tools[e.id] ? byItem.get(kept.tools[e.id]) : null;
    for (const e of employees) {
      const t = wants(e);
      if (t && usable(t) && !taken.has(t.id)) { has.set(e.id, t.id); taken.add(t.id); }
    }
    for (const e of employees) {
      const own = e.equipped?.id ?? null;
      if (!free(e)) has.set(e.id, own);
      if (has.has(e.id)) continue;
      const leaves = kept.tools[e.id] === null && own && known.has(items.get(own));
      has.set(e.id, own && !leaves && !taken.has(own) ? own : null);
      if (has.get(e.id)) taken.add(own);
    }

    const arrangement = employees.map(e => ({ employee: e.id, company: at.get(e.id), tool: has.get(e.id) }));
    const changes = enabled.length + disabled.length + switched.length
      + arrangement.filter((a, i) => a.company !== employees[i].company || a.tool !== (employees[i].equipped?.id ?? null)).length;
    // Done only when nothing it asks for is still to do, what can't be done
    // now (a roster that didn't load, someone kept in place) included.
    const waits = employees.some(e => companies.has(kept.places[e.id]) && kept.places[e.id] !== e.company
        || kept.tools[e.id] && byItem.has(kept.tools[e.id]) && byItem.get(kept.tools[e.id]).id !== e.equipped?.id)
      || toMake.length || kept.runs && snapshot.companies.some(c => Object.hasOwn(kept.runs, c.id) && kept.runs[c.id] === !!c.disabled);
    return { done: !changes && !waits,
      wanted: !changes ? null : { arrangement, ...(snapshot.switches ? { switched } : {}), ...(snapshot.running ? { running: { enabled, disabled } } : {}) } };
  }

  /* What storage holds is untrusted: a plan is rebuilt field by field, and
   * null when it isn't one, or is too old. */
  function read(raw, now = Date.now()) {
    const object = v => v && typeof v === 'object' && !Array.isArray(v);
    if (!object(raw) || !object(raw.places) || !(now - raw.at < KEPT_DAYS * 864e5)) return null;
    const only = (v, ok) => Object.fromEntries(Object.entries(object(v) ? v : {}).filter(([id, x]) => ID.test(id) && ok(x)));
    const id = x => typeof x === 'string' && ID.test(x);
    return { at: raw.at, places: only(raw.places, id), tools: only(raw.tools, x => x === null || id(x)),
      unused: Array.isArray(raw.unused) ? raw.unused.filter(id) : [], makes: only(raw.makes, id),
      runs: object(raw.runs) ? only(raw.runs, x => typeof x === 'boolean') : null, ...(raw.asked === true ? { asked: true } : {}) };
  }

  function readLooked(raw, now = Date.now()) {
    const ok = raw && typeof raw === 'object' && typeof raw.team === 'string' && typeof raw.today === 'string' && Number.isInteger(raw.next) && raw.next > 0 && now - raw.at < LOOKED_DAYS * 864e5;
    return ok ? { at: raw.at, team: raw.team, today: raw.today, next: raw.next, kept: raw.kept === true } : null;
  }

  /* `storage()` gives the browser's storage. It may be blocked or full:
   * then nothing is kept, and nothing else changes. */
  function shelf(storage, account) {
    // One entry for each setting under `key`, the latest KEPT_PLANS.
    function drawer(key, read, storage) {
      function all(now) {
        let raw = null;
        try { raw = JSON.parse(storage().getItem(key) || 'null'); } catch { /* blocked, or not ours */ }
        return new Map(Object.entries(raw && typeof raw === 'object' ? raw : {}).map(([setting, x]) => [setting, read(x, now)]).filter(([, x]) => x));
      }
      function write(entries) {
        try {
          if (entries.size) storage().setItem(key, JSON.stringify(Object.fromEntries(entries)));
          else storage().removeItem(key);
        } catch { /* storage blocked or full */ }
      }
      return {
        all,
        get: (setting, now = Date.now()) => all(now).get(setting) || null,
        set(setting, entry) {
          const entries = all(entry.at).set(setting, entry);
          write(new Map([...entries].sort((a, b) => b[1].at - a[1].at).slice(0, KEPT_PLANS)));
        },
        drop(setting, now = Date.now()) { const entries = all(now); if (entries.delete(setting)) write(entries); },
      };
    }
    const drawers = storage => [drawer(`tr-kept-plans-v1:${account}`, read, storage), drawer(`tr-looked-plans-v1:${account}`, readLooked, storage)];
    const [plans, searched] = drawers(storage), TAKEN = `tr-taken-plan-v1:${account}`;
    const put = (drawer, setting, entry) => entry ? drawer.set(setting, entry) : drawer.drop(setting);
    return { get: plans.get, set: plans.set, drop: plans.drop, looked: searched.get, look: searched.set,
      take(texts, now = Date.now()) {
        const [theirs, teams] = drawers(() => ({ getItem: key => texts[key] ?? null }), account);
        const [last] = [...theirs.all(now), ...teams.all(now)].sort((a, b) => b[1].at - a[1].at);
        if (!last) return false;
        try {
          // One taken before has been gone on from here since, or carried out.
          if (last[1].at <= Number(storage().getItem(TAKEN))) return false;
          storage().setItem(TAKEN, String(last[1].at));
        } catch { return false; /* storage blocked or full */ }
        const [setting] = last, own = plans.get(setting), was = searched.get(setting), looked = teams.get(setting, now);
        // What the player had searched longer for here stays, while the team is the same.
        if (own?.asked && was && was.team === looked?.team) return false;
        put(plans, setting, theirs.get(setting, now)); put(searched, setting, looked);
        return true;
      } };
  }

  /* The plan to show after a quick search, `quick` (EmployeePlanner.recommend's
   * result for `snapshot`): the better of it and what is left of the kept
   * plan, and from there what a longer search finds, both in about AUTO_MS, unless it has
   * been made for this team already. A better plan found is kept.
   *   search({ plan, wanted }) or ({ plan, ms })   takes up `wanted`, or looks
   *       for `ms` (EmployeePlanner.searchLonger's answer, with `stopped` when
   *       it was cut short: nothing follows then)
   *   whole     false when some employees didn't load: nothing is kept then,
   *             or a plan without them would take a better one's place
   *   longer    false for no longer search
   *   onStage(stage, kept)   'kept' or 'longer', as each begins
   * Resolves to { plan, gained, kept, runs, next, stopped }: `gained` what
   * `plan` earns more than `quick`, both on the same figures at each step
   * (EmployeePlanner.searchLonger); `kept` the kept plan that
   * `plan` is what is left of, or null; `runs` the longer search made, and
   * `next` the one to go on from another time. Never rejects: a search that
   * fails leaves the plan there was. */
  async function carryOn({ quick, snapshot, items, shelf, setting, search, whole = true, longer = true, onStage = () => {} }) {
    const out = { plan: quick, gained: 0, kept: null, runs: 0, next: 1, stopped: false };
    if (!quick.valid) return out;
    const ask = async question => {
      try { return await search({ plan: out.plan, ...question }); }
      catch (error) { console.warn('[planner] the longer search failed', error); return null; }
    };
    const kept = shelf.get(setting), began = performance.now();
    if (kept) {
      const { wanted, done } = fit(kept, snapshot, items, quick.excluded.map(x => x.company));
      if (done) shelf.drop(setting);
      if (wanted) {
        onStage('kept', kept);
        const found = await ask({ wanted });
        if (found?.took) { out.plan = found.plan; out.gained = found.gained; out.kept = kept; }
        if (found?.stopped) return { ...out, stopped: true };
      }
    }
    const looked = shelf.looked(setting), now = signOf(snapshot, items);
    // `looked.kept`: a longer search's plan was shown then.
    if (looked?.team === now.team && (out.kept || !looked.kept && looked.today === now.today)) return { ...out, next: looked.next };
    if (!longer) return out;
    onStage('longer', null);
    // Checking the kept plan took some of the time, but the search gets half of it.
    const found = await ask({ ms: Math.max(AUTO_MS / 2, AUTO_MS - (performance.now() - began)) });
    if (!found) return out;
    if (found.plan !== out.plan) {
      out.plan = found.plan; out.gained += found.gained; out.kept = null;
      if (whole) shelf.set(setting, of(found.plan, snapshot, items));
    }
    Object.assign(out, { runs: found.runs, next: found.next, stopped: !!found.stopped });
    if (whole && found.runs && !found.stopped) shelf.look(setting, { at: Date.now(), ...now, next: found.next, kept: found.plan !== quick });
    return out;
  }

  return { of, fit, signOf, shelf, settingOf, carryOn, hash, AUTO_MS };
})();
if (typeof module !== 'undefined') module.exports = EmployeeKeptPlan;
