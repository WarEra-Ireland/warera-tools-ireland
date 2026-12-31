/*
 *  EMPLOYEE KEPT VALUES  (storage; no DOM, no network, no employee model)
 *  What took seconds to work out for a player's employees, kept in the
 *  browser: the assignment plan, what each training is worth and who is
 *  worth keeping. The next load shows it at once instead of working out the
 *  same again.
 *
 *  It holds while all of this does:
 *    - the team is the same (`signOf`): everything the planner reads of it,
 *      and the planner inputs. What only moves with the clock is left out
 *      (days in a company, hours left on a tool or an event), or nothing
 *      would ever match;
 *    - prices are within PRICE_MOVED of those it was worked out at;
 *    - it is less than KEPT_MS old, and from the same UTC day;
 *    - the site's scripts are the same (`tag`).
 *  A load that uses it values everything at the prices it was worked out at,
 *  so that no two figures on the page come from different prices.
 *
 *  create({ storage(), tag, snapshotOf(team, market, settings) }) gives, with
 *  `snapshotSteps` too, the same in steps (EmployeeAssignments'), for `look`:
 *    open({ team, market, settings, again })   an account has loaded. Returns
 *        { market, since }: the prices to value with, and when what is kept
 *        was worked out (null when it starts afresh, as `again` asks for)
 *    look({ team, market, settings, again })   what open would answer, worked
 *        out in steps and before the account is taken as loaded: { market,
 *        since, snapshot, get(kind, key), take() }, take loading it
 *    of({ team, market, settings })   what is kept for that team as it is
 *        now: { get(kind, key), set(kind, key, value) }. `key` is what the
 *        value goes by besides the team. get gives null for anything else,
 *        and once the team or an input has changed
 *    drop(account, kind)   one of an account's values, to be worked out anew
 *  Storage may be blocked or full: then nothing is kept, and nothing else
 *  changes.
 */
const EmployeeKeptValues = (() => {
  const { isWhole } = typeof module !== 'undefined' ? require('./employee-assignments.js') : EmployeeAssignments;
  const { hash } = typeof module !== 'undefined' ? require('./employee-kept-plan.js') : EmployeeKeptPlan;
  const STORE = 'tr-kept-values-v1';
  const KEPT_MS = 60 * 60e3;
  // A product's profit against the value of a PP, and the other prices
  // against themselves. A product moves by 2 to 3% within minutes, which
  // changes what there is to gain by about 1%.
  const PRICE_MOVED = 0.05;
  // An entry is about 100 KB, and a browser keeps 5 MB for the whole site.
  const ACCOUNTS = 3;
  // More characters than any browser keeps for a site.
  const TOO_LONG = 6e6;

  const utcDay = ms => new Date(ms).toISOString().slice(0, 10);

  // A plan has an Infinity in it, which JSON turns into null.
  const ENDLESS = new Map([['Infinity', Infinity], ['-Infinity', -Infinity]]);
  const pack = value => JSON.stringify(value, (k, v) => v === Infinity || v === -Infinity ? { endless: String(v) } : v);
  // Whether a value as text is sure to be longer than TOO_LONG, without
  // writing it out: what every training of a big team may bring takes 50 MB.
  function tooLong(value) {
    let least = 0;
    try {
      JSON.stringify(value, function (k, v) {
        if (v !== undefined) least += (Array.isArray(this) ? 1 : k.length + 4) + (typeof v === 'string' ? v.length : 0);
        if (least > TOO_LONG) throw TOO_LONG;
        return v;
      });
      return false;
    } catch (error) {
      if (error === TOO_LONG) return true;
      throw error;
    }
  }
  const unpack = text => JSON.parse(text, (k, v) => v && typeof v === 'object' && ENDLESS.has(v.endless) ? ENDLESS.get(v.endless) : v);

  // Times that run by themselves: only whether there is any left counts.
  const CLOCKS = new Set(['tenure', 'employedDays', 'moveAgeHours', 'awayHours', 'contractDays', 'hours']);
  // Worked out from the rest of the snapshot, the clocks among it.
  const WORKED_OUT = new Set(['lifeLoss', 'sharedLoss', 'toolboxValue', 'scoutValue', 'onScoutValue', 'trainingValues', 'name']);
  /** A team as the planner reads it (EmployeeAssignments.snapshotOf's
   * `snapshot`), with the planner inputs, as a short text. */
  function signOf(snapshot, { seenEquipped, ...settings }, more) {
    // The prices have a tolerance of their own.
    const { switches, steelPrice, ...team } = snapshot;
    const companies = team.companies.map(({ margin, ...c }) => c), employees = team.employees.map(({ climberRaise, ...e }) => e);
    return hash(JSON.stringify([{ ...team, companies, employees }, settings, more], (k, v) => WORKED_OUT.has(k) ? undefined
      : CLOCKS.has(k) && typeof v === 'number' ? (v > 0 ? 1 : 0) : v));
  }

  /** Whether two sets of prices (EmployeeSummary.marketOf's) are close enough
   * for the same plan and values. */
  function samePrices(a, b) {
    if (!(a?.ppValue > 0) || !(b?.ppValue > 0) || a.list.length !== b.list.length) return false;
    const near = (x, y) => x === y || Math.abs(x - y) <= PRICE_MOVED * Math.abs(y);
    const ratio = new Map(b.list.map(p => [p.code, p.ratio]));
    return near(a.ppValue, b.ppValue) && near(a.concretePrice, b.concretePrice) && near(a.steelPrice, b.steelPrice)
      && a.list.every(p => Math.abs(p.ratio - ratio.get(p.code)) <= PRICE_MOVED);
  }

  const last = steps => { for (;;) { const { done, value } = steps.next(); if (done) return value; } };
  function create({ storage, tag, snapshotOf, snapshotSteps = function* (...args) { return snapshotOf(...args); } }) {
    // The loaded account's: { account, tag, at, market, sign, values: { kind: { key, value } } }.
    let entry = null;
    const fresh = (e, now) => e?.tag === tag && now - e.at >= 0 && now - e.at < KEPT_MS && utcDay(e.at) === utcDay(now);

    // Every account's that still holds, newest first.
    function all(now) {
      try {
        const kept = unpack(storage().getItem(STORE) || '[]');
        return kept.filter(e => fresh(e, now) && e.values && e.market);
      } catch { return []; }
    }
    // The values too long to store, which nothing is stored beside.
    const long = new WeakSet();
    function save() {
      if (Object.values(entry.values).some(x => long.has(x))) return;
      const others = all(Date.now()).filter(e => e.account !== entry.account);
      try { storage().setItem(STORE, pack([entry, ...others].slice(0, ACCOUNTS))); }
      catch {
        try { storage().setItem(STORE, pack([entry])); } catch { /* storage blocked or full */ }
      }
    }

    // The team's sign, worked out once for a team, its prices and its inputs.
    let signed = { key: [] };
    function* signing(team, market, settings) {
      const key = [team, market, JSON.stringify([settings, team.held])];
      if (!key.every((k, i) => k === signed.key[i])) {
        const now = Date.now();
        // With a company or a roster that didn't load, there is no team to keep anything for.
        const { snapshot } = isWhole(team) ? yield* snapshotSteps(team, market, settings, now, null, { held: team.held }) : {};
        // What the player's own work makes, not where: that is whichever product sells best at the moment.
        const work = team.totalProfit?.projectedSelfWork;
        signed = { key, snapshot, sign: snapshot ? signOf(snapshot, settings, [team.energy, work ? [work.pp, work.actions, work.cost] : null]) : null };
      }
      return signed.sign;
    }
    const sign = (...args) => last(signing(...args));

    function* look({ team, market, settings, again = false }) {
      const now = Date.now(), account = team.userId;
      const kept = again ? null : all(now).find(e => e.account === account && samePrices(e.market, market));
      const holds = !!kept && kept.sign === (yield* signing(team, kept.market, settings));
      const found = holds ? kept : { account, tag, at: now, market, sign: null, values: {} };
      return { market: found.market, since: holds ? kept.at : null, snapshot: holds ? signed.snapshot : null,
        get: (kind, key) => valueOf(found, kind, key), take() { entry = found; } };
    }
    function open(args) {
      const { market, since, take } = last(look(args));
      take();
      return { market, since };
    }
    const valueOf = (from, kind, key) => { const kept = from.values[kind]; return kept && kept.key === hash(key) ? kept.value : null; };

    function of({ team, market, settings }) {
      const now = Date.now(), mine = entry && team?.userId === entry.account && market === entry.market && fresh(entry, now);
      const at = mine ? sign(team, market, settings) : null;
      return {
        get(kind, key) {
          return at && entry.sign === at ? valueOf(entry, kind, key) : null;
        },
        set(kind, key, value) {
          if (!at) return;
          if (entry.sign !== at) Object.assign(entry, { sign: at, values: {} });
          const kept = entry.values[kind] = { key: hash(key), value };
          if (tooLong(value)) long.add(kept);
          save();
        },
      };
    }
    function drop(account, kind) {
      if (entry?.account === account) delete entry.values[kind];
      const kept = all(Date.now()), theirs = kept.find(e => e.account === account);
      if (!theirs?.values[kind]) return;
      delete theirs.values[kind];
      try { storage().setItem(STORE, pack(kept)); } catch { /* storage blocked or full */ }
    }
    return { open, look, of, drop };
  }

  return { create };
})();
if (typeof module !== 'undefined') module.exports = EmployeeKeptValues;
