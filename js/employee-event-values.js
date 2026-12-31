/*
 *  WHAT EACH ANSWER TO AN EVENT IS WORTH
 *  An employee's event asks the player to choose. Each answer costs
 *  something, may be rolled, and leaves the employee, a coworker or the
 *  whole company with something: happiness or output for some days, a stat,
 *  a trait, an absence, a tool's hours. Here every way an answer can turn
 *  out is put on a copy of the team and the team is projected with and
 *  without it (EmployeePlanner.evaluate), over the longest career in it. An
 *  answer is worth the average of those by their chances, less its cost.
 *
 *    EventValues.price(event, work) -> { options, best, notes, quits }
 *      event   { code, participants ([id], the employee and the partner),
 *              wage (what money amounts go by, an hour; null for today's),
 *              options: [{ def (the answer as EventTable lists it, which
 *              is taken from there when left out), chance
 *              (0 to 100, null when certain), critBelow, critFailFrom,
 *              costs (as the game worked them out, or null), hidden,
 *              locked }] }
 *      work    { snapshot (withExclusions's), session (its keepSession),
 *              pp (money a PP), energy (PP that 10 energy earns otherwise),
 *              toolbox (money), price(code) (money a unit, or null),
 *              record(id) (the employee as the game has them), now }
 *      options [{ i, value (money, null when it can't be told), hidden,
 *              locked, notes }], best the one to pick, by i, or null
 *      notes   what the figures leave out or count, as codes: see NOTES
 *      quits   by option, the ids of those it may make quit
 *
 *  Counted beside the projection: a trait by its value on the Train tab
 *  (EmployeeCore.traitValue), a potential point by the training it holds,
 *  someone leaving by the keep verdict's replacement. A stat gain uses up a
 *  potential point, so the training it would have been comes off.
 */
const EventValues = (() => {
  const { EmployeeCore: EC, EmployeePlanner: EP, EventTable: ET, EmployeeAssignments: EA, EmployeeModel: EM } = typeof EmployeePlanner !== 'undefined'
    ? { EmployeeCore, EmployeePlanner, EventTable, EmployeeAssignments, EmployeeModel }
    : { EmployeeCore: require('./employee-core.js'), EmployeePlanner: require('./employee-planner.js'), EventTable: require('./employee-event-table.js'),
        EmployeeAssignments: require('./employee-assignments.js'), EmployeeModel: require('./employee-model.js') };

  const STATS = ['production', 'luck', 'responsibility'];
  // A tool's hours when new, and the middle of each rarity's bonus.
  const TOOL_HOURS = 500, TOOL_BONUS = { common: 4.5, uncommon: 9.5, rare: 16.5, epic: 25.5, legendary: 38, mythic: 55.5 };
  // How far events that bring another one are followed.
  const DEEPEST = 3;
  // What a figure may need said: a stat gain that costs a training, one that
  // gives output for some days instead (no potential left), a trait or an
  // item's price that isn't known and counts as nothing, a replacement
  // counted for whoever leaves, and another event that follows.
  const NOTES = ['potential', 'spent', 'trait', 'price', 'leave', 'chain'];

  const mean = list => list.length ? list.reduce((a, b) => a + b, 0) / list.length : 0;
  const clamp = v => Math.max(ET.CONFIG.chance.min, Math.min(ET.CONFIG.chance.max, v));
  /** The game's money for `wageDays` days of an hourly wage. */
  const moneyOf = (wage, wageDays) => Math.max(0.01, Math.round(24 * wage * wageDays * 100) / 100);

  /** How an answer can turn out: [{ p, effects }]. A special success or failure stands in for the plain one. */
  function bandsOf({ def, chance, critBelow, critFailFrom }) {
    const { always = [], outcomes = {} } = def, out = [];
    let from = 0;
    const band = (name, to) => { if (to > from) out.push({ p: (to - from) / 100, effects: [...always, ...(outcomes[name] || [])] }); from = Math.max(from, to); };
    if (chance == null) { band('success', 100); return out; }
    if (outcomes.crit) band('crit', Math.min(chance, critBelow ?? 0));
    band('success', chance);
    if (outcomes.critFail) { band('fail', Math.max(chance, critFailFrom ?? 100)); band('critFail', 100); } else band('fail', 100);
    return out;
  }

  function price(asked, work) {
    const table = ET.of(asked.code), event = { ...asked, options: asked.options.map((o, i) => ({ ...o, def: o.def || table?.options[i] })) };
    // The game's window says nothing of an answer it hides, which nobody can pick.
    if (event.options.some(o => !o.def && !o.hidden)) throw Error("This event is new to the tools, so its answers can't be valued yet.");
    const { session, pp, energy, record, now } = work, [self, partner = null] = event.participants;
    const home = work.snapshot.employees.find(e => e.id === self);
    if (!home) throw Error("this employee isn't among yours as last read.");
    const company = work.snapshot.companies.find(c => c.id === home.company);
    if (company.excluded) throw Error(company.excluded);
    // What the game reported of the company holds for the team as it is: with
    // something changed, both sides go by the model's own figures.
    const snapshot = { ...work.snapshot, employees: EP.moved(work.snapshot.employees, new Map(), [home.company]).employees };
    const at = new Map(snapshot.employees.map(e => [e.id, e])), staff = snapshot.employees.filter(e => e.company === home.company).map(e => e.id);
    const wage = event.wage ?? home.wage;
    const once = make => { let v; return () => (v ??= { is: make() }).is; };
    const evaluated = s => { const r = EP.evaluate(s); return { ...r, atRisk: r.valid ? EP.mayQuit(s, r.employees) : [] }; };
    const base = once(() => evaluated(snapshot));
    const memo = new Map();
    const kept = (key, make) => { if (!memo.has(key)) memo.set(key, make()); return memo.get(key); };
    const model = id => kept(`model:${id}`, () => session.model(id, { energyValue: energy, coworkers: true }));

    // --- One thing at a time ---
    // The potential points past the `from`th up to the `to`th, in money: the trainings they hold, less their energy.
    function potential(id, from, to) {
      const { employee, context } = model(id), worth = n => kept(`potential:${id}:${n}`, () => EC.potentialValue(employee, context, n, energy) * pp);
      return worth(Math.max(0, to)) - worth(Math.max(0, from));
    }
    // A trait's money on someone, or null where the model can't tell.
    function trait(id, code, { arg = null, held = false } = {}) {
      const { employee, context } = model(id);
      return kept(`trait:${id}:${code}:${arg}:${held}`, () => { const { value } = EC.traitValue(code, employee, context, { arg, held }); return value == null ? null : value * pp; });
    }
    // Someone gone, their slot filled anew: never a gain, since whoever is
    // worth replacing can be let go without the event.
    const leaving = (id, retires) => kept(`leave:${id}:${retires}`, () => {
      let from = session;
      // One of retiring age who stays is asked again some days later.
      if (retires) from = EP.keepSession({ ...work.snapshot, ppValue: pp, employees: work.snapshot.employees.map(e => e.id === id ? { ...e, retireInDays: ET.CONFIG.retirementDays } : e) });
      try { return Math.min(0, from.row(id, { alt: energy, energyValue: energy }).gain * pp); } finally { if (from !== session) from.free(); }
    });
    const linked = (id, code, other) => at.get(id).traits.find(t => t.code === code && (t.arg ?? null) === other);
    const held = id => at.get(id).traits.map(t => t.code);

    /** What `effects` are worth together, in money, before the answer's cost; `paid` is the money it took. */
    function worth(effects, { notes, quits, paid, boost, depth }) {
      // A random stat, and whom a retiree teaches, are one way each.
      const i = effects.findIndex(x => x.stat === 'random' || x.target === 'heir');
      if (i >= 0) {
        const x = effects[i], ways = x.target === 'heir' ? staff.filter(id => id !== self).map(target => ({ ...x, target })) : STATS.map(stat => ({ ...x, stat }));
        const rest = effects.toSpliced(i, 1);
        return ways.length ? mean(ways.map(way => worth([way, ...rest], { notes, quits, paid, boost, depth }))) : worth(rest, { notes, quits, paid, boost, depth });
      }
      let money = 0, changed = false, tools = snapshot.tools, given = null;
      const now_ = new Map(), left = new Map();
      const put = (id, change) => { if (!id || !at.has(id)) return; const e = now_.get(id) || { ...at.get(id) }; Object.assign(e, change(e)); now_.set(id, e); changed = true; };
      const room = id => left.get(id) ?? at.get(id).potentialLeft;
      const whom = target => ({ self: [self], partner: [partner], both: [self, partner], company: staff, coworkers: staff.filter(id => id !== self) })[target] || [target];
      const traitOf = (id, code, o) => { const v = trait(id, code, o); if (v == null) notes.add('trait'); return v ?? 0; };
      const gains = (id, code, arg = null) => EC.eligibleTraits(held(id), at.get(id).gender, ['positive', 'mixed', 'negative']).some(t => (t.code ?? t) === code) ? traitOf(id, code, { arg }) : 0;
      const toolHours = (id, hours) => {
        const tool = at.get(id)?.equipped;
        if (!tool) return;
        const worn = { ...tool, hours: Math.max(0, Math.min(TOOL_HOURS, hours(tool.hours))) };
        put(id, () => ({ equipped: worn }));
        tools = tools.map(t => t.id === tool.id ? worn : t);
      };

      for (const x of effects) {
        if (x.type === 'happiness') for (const id of whom(x.target)) put(id, e => ({ happiness: [...e.happiness, { delta: x.delta, hours: x.hours }] }));
        else if (x.type === 'production') for (const id of whom(x.target)) put(id, e => ({ productionEvents: [...e.productionEvents, { delta: x.percent, hours: x.hours }] }));
        else if (x.type === 'away') for (const id of whom(x.target)) put(id, e => {
          const hours = Math.max(e.awayHours || 0, x.hours), r = record(id), missed = EA.daysMissed(now + hours * 36e5, now, r?.lastSpecializedDay);
          // A day away is a day not aged, but for someone who still trains.
          const days = r && !e.potentialLeft && !e.pendingTraining ? EA.daysMissed(now + hours * 36e5, now, r.lastAgedDay) : 0;
          return { awayHours: hours, missedDays: missed, ...(days > 0 ? { retireInDays: EC.workingDays(r) + days } : {}) };
        });
        else if (x.type === 'stat') for (const id of whom(x.target)) {
          if (!at.has(id)) continue;
          if (!x.free) {
            const had = room(id);
            // Nobody learns past their potential: they work harder for a while instead.
            if (had <= 0) { const { percent, hours } = ET.CONFIG.noPotential; notes.add('spent'); put(id, e => ({ productionEvents: [...e.productionEvents, { delta: percent, hours }] })); continue; }
            // One gain takes one, as a training does, however many points it gives.
            notes.add('potential');
            money += potential(id, had, had - 1);
            left.set(id, had - 1);
          }
          put(id, e => ({ [x.stat]: e[x.stat] + x.delta,
            ...(x.stat === 'luck' ? { trainingBaseLuck: e.trainingBaseLuck + x.delta } : {}),
            ...(x.stat === 'production' ? { wage: e.wage * EC.paidProduction({ production: e.production + x.delta }) / EC.paidProduction({ production: e.production }) } : {}) }));
        }
        else if (x.type === 'potentialMax') for (const id of whom(x.target)) {
          if (!at.has(id)) continue;
          const had = room(id), more = Math.min(x.delta, Math.max(0, EM.CFG.potentialMaxCap - at.get(id).potentialMax));
          money += potential(id, had, had + more);
          left.set(id, had + more);
        }
        else if (x.type === 'gainTrait') for (const id of whom(x.target)) {
          if (!at.has(id)) continue;
          const roll = { randomPositive: ['positive'], randomNegative: ['negative'] }[x.trait];
          money += roll ? mean(EC.eligibleTraits(held(id), at.get(id).gender, roll).map(t => traitOf(id, t.code ?? t))) : gains(id, x.trait);
        }
        else if (x.type === 'loseTrait') for (const id of whom(x.target)) {
          if (!at.has(id)) continue;
          const mine = at.get(id).traits.filter(t => x.trait === 'randomNegative' ? EC.TRAIT[t.code]?.polarity === 'negative' : t.code === x.trait);
          money -= mean(mine.map(t => traitOf(id, t.code, { arg: t.arg ?? null, held: true })));
        }
        else if (x.type === 'inheritTrait') money += mean(staff.filter(id => id !== self).map(id => mean(at.get(self).traits.map(t => gains(id, t.code, t.arg ?? null)))));
        else if (x.type === 'relation') { if (at.has(partner)) money += (linked(self, x.trait, partner) ? 0 : traitOf(self, x.trait, { arg: partner })) + (linked(partner, x.trait, self) ? 0 : traitOf(partner, x.trait, { arg: self })); }
        else if (x.type === 'endRelation') for (const [id, other] of [[self, partner], [partner, self]]) { if (at.has(id) && linked(id, x.trait, other)) money -= traitOf(id, x.trait, { arg: other, held: true }); }
        else if (x.type === 'leave') { notes.add('leave'); for (const id of whom(x.target)) if (at.has(id)) money += leaving(id, x.reason === 'retired' && event.code === 'retirement'); }
        else if (x.type === 'toolDurability') toolHours(self, had => x.amount === 'full' ? TOOL_HOURS : had + x.amount * TOOL_HOURS / 100);
        else if (x.type === 'specialization') put(self, e => {
          const product = snapshot.companies.find(c => c.id === e.company).product;
          return { specializations: x.days === 'reset' ? { ...e.specializations, [product]: 0 }
            : { ...e.specializations, [product]: Math.min(EM.CFG.specializationMax, (e.specializations[product] || 0) + x.days) } };
        });
        else if (x.type === 'wageExpectation') put(self, e => {
          const expects = e.negotiationExpectation || 1, by = Math.max(1, Math.min(x.multiplier, ET.CONFIG.expectationMost / expects));
          return { wage: e.wage * by, negotiationExpectation: expects * by };
        });
        else if (x.type === 'money') money += moneyOf(wage, x.wageDays);
        else if (x.type === 'refundCost') money += paid * x.multiplier;
        else if (x.type === 'item') {
          const each = x.itemCode === 'toolbox' ? work.toolbox : work.price(x.itemCode);
          if (each == null) notes.add('price'); else money += each * x.quantity;
        }
        else if (x.type === 'tool') given = { id: 'spare:event', name: 'a new tool', type: null, bonus: TOOL_BONUS[x.rarity], hours: TOOL_HOURS };
        else if (x.type === 'schedule') { notes.add('chain'); money += later(x.code, boost, depth + 1, notes); }
        else notes.add('chain');
      }
      if (changed) {
        const after = kept(`team:${JSON.stringify([...now_])}`, () => {
          const r = evaluated({ ...snapshot, tools, employees: snapshot.employees.map(e => now_.get(e.id) || e) });
          if (!r.valid || !base().valid) throw Error((r.errors || base().errors)[0]);
          return r;
        });
        money += after.value - base().value;
        for (const id of after.atRisk) if (!base().atRisk.includes(id)) quits.add(id);
      }
      if (given) money += toolGiven(given);
      return money;
    }

    // A new tool in the hands of whoever makes the most of it.
    const toolGiven = tool => kept(`tool:${tool.bonus}`, () => {
      const running = new Set(snapshot.companies.filter(c => !c.excluded && !c.disabled).map(c => c.id));
      const start = snapshot.employees.map(e => ({ employee: e.id, company: e.company, tool: e.equipped?.id || null }));
      const type = snapshot.tools[0]?.type ?? EM.toolTypeOfCode('sickle1') ?? null, with_ = { ...snapshot, tools: [...snapshot.tools, { ...tool, type }] };
      return Math.max(0, ...snapshot.employees.filter(e => running.has(e.company)).map(e => {
        const r = EP.evaluate(with_, start.map(a => a.employee === e.id ? { ...a, tool: tool.id } : a));
        return r.valid ? r.value - base().value : 0;
      }));
    });

    /** The event `code` that comes later, answered as well as can be; its rolls as far from their base as this event's are. */
    function later(code, boost, depth, notes) {
      const next = ET.of(code);
      if (!next || depth > DEEPEST) return 0;
      const pick = next.options.filter(def => !def.requires).map(def => {
        const chance = def.check ? clamp(def.check.base + (boost[def.check.type] || 0)) : null, says = new Set();
        const value = answer({ def, chance, critBelow: chance * ET.CONFIG.critShare.base, critFailFrom: 100 - (100 - chance) * ET.CONFIG.critFailShare.base, costs: null }, boost, depth, says, new Set());
        return { value: value ?? -Infinity, says };
      }).reduce((a, b) => b.value > a.value ? b : a);
      for (const n of pick.says) notes.add(n);
      return pick.value;
    }

    // What an answer takes: { money (of it in coins, which a refund goes by), all }; null when it can't be told.
    function costOf({ def, costs }, notes) {
      let money = 0, all = 0;
      for (const c of costs || def.costs || []) {
        if (c.type === 'money') { const v = c.amount ?? moneyOf(wage, c.wageDays); money += v; all += v; }
        else if (c.type === 'energy') all += c.amount / 10 * energy * pp;
        // The game asks for goods of about this worth.
        else if (c.type === 'companyGood' && !c.itemCode) all += ET.CONFIG.demandWorth;
        else {
          const each = c.itemCode === 'toolbox' ? work.toolbox : work.price(c.itemCode);
          if (each == null) { notes.add('price'); return null; }
          all += each * c.quantity;
        }
      }
      return { money, all };
    }

    function answer(option, boost, depth, notes, quits) {
      const cost = costOf(option, notes);
      return cost && bandsOf(option).reduce((sum, { p, effects }) => sum + p * worth(effects, { notes, quits, paid: cost.money, boost, depth }), -cost.all);
    }

    // How far this event's rolls are from their base, by kind of check: the employee's stats, Luck and happiness.
    const boost = {};
    for (const kind of ['standard', 'luck']) {
      const seen = event.options.filter(o => o.def?.check?.type === kind && o.chance != null && !o.def.check.traitMods && !o.def.check.agePenalty && o.def.check.subject !== 'partner');
      boost[kind] = mean(seen.map(o => o.chance - o.def.check.base));
    }
    const all = new Set(), quits = [];
    const options = event.options.map((o, i) => {
      const notes = new Set(), leavers = new Set(), value = o.def ? answer(o, boost, 0, notes, leavers) : null;
      for (const n of notes) all.add(n);
      quits.push([...leavers]);
      return { i, value, hidden: !!o.hidden, locked: !!o.locked, notes: NOTES.filter(n => notes.has(n)) };
    });
    const open = options.filter(o => o.value != null && !o.hidden && !o.locked);
    const best = open.length ? open.reduce((a, b) => b.value > a.value ? b : a).i : null;
    return { options, best, notes: NOTES.filter(n => all.has(n)), quits };
  }

  return { price, bandsOf, moneyOf };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = EventValues;
