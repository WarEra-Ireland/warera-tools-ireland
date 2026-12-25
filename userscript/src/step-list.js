/*
 *  THE STEPS TO TAKE, IN ORDER  (in the model worker; no DOM)
 *  Employee Training's Next actions as one list to work through in the
 *  game: each step with the ids of the people, companies, products and
 *  tools it is about, so that the page can find them (Guide) and see when a
 *  step is done (GuideRules). The rows and their order are the summary's
 *  own (EmployeeSummary's energyActions, the planner's plan).
 *
 *  The order: hands already dealt, then firing, then the planner's changes
 *  (free, and what the trainings are valued with), then what energy buys,
 *  best first, then the player's own work.
 *
 *  of({ actions, team, plan, summary }) gives {
 *    at          when the team was read
 *    ready       whether the plan is in, so that the first steps are the first
 *    whole       whether everything in it has been worked out
 *    energy      { value, max, regen (an hour), at } or null
 *    people      { id: { name, company, tool (id or null), hand (whether one
 *                is waiting), pick (when their last card was taken, or '') } }
 *    companies   { id: { name, number, item, off, cap, staff } }, `number`
 *                its place in the player's list, from 1
 *    plan        { perDay, cost: whether it costs money } or null
 *    steps       [{ id, group ('now', 'plan', 'energy'), kind, … }]:
 *      hand      { emp, sub }                 a hand to pick from
 *      fire      { emp, sub }
 *      disable, enable   { company }
 *      moves     { moves: [{ emp, to }] }     all the plan's moves together
 *      switch    { company, product }
 *      give      { emp, tool, label }         a tool, from the stores or whoever holds it
 *      take      { emp, tool, label }         the tool to take off
 *      train     { emp, sub, perDay, pp }
 *      recruit   { company, sub, perDay, pp }
 *      replace   { emp, company, sub, perDay, pp }   fire, then recruit in their place
 *      work      { company, times }
 *  }
 */
const StepList = (() => {
  // Energy actions listed beyond what the energy on hand pays for, and at most.
  const AHEAD = 1, MOST = 15;
  const { handRarity, headcountCap } = EmployeeSummary;
  const lastPick = emp => (emp.trainingHistory || []).reduce((a, h) => h.pickedAt > a ? h.pickedAt : a, '');

  function of({ actions, team, plan, summary }) {
    const people = {}, companies = {}, steps = [];
    team.companies.forEach(({ company, employees }, i) => {
      const staff = employees.filter(e => !e.leftAt);
      companies[company._id] = { name: company.name || 'Company', number: i + 1, item: company.itemCode, off: !!company.disabledAt, cap: headcountCap(company), staff: staff.length };
      for (const e of staff) people[e._id] = { name: e.name, company: company._id, tool: e.toolItem?._id ?? null, hand: !!handRarity(e), pick: lastPick(e) };
    });
    // The planner knows a tool by who holds it now, or as a spare: here by the game's own id.
    const gameTool = tool => !tool ? null : tool.startsWith('equipped:') ? people[tool.slice('equipped:'.length)]?.tool ?? null : tool.replace(/^spare:/, '');
    const add = (group, kind, about, more = {}) => steps.push({ id: `${kind}:${about}`, group, kind, ...more });
    const { ready, fire } = actions.energyActions();

    // The summary's hands, in its order: those of people the plan benches come last.
    for (const a of summary.now) if (a.kind === 'hand') add('now', 'hand', a.emp, { emp: a.emp, sub: a.detail });
    for (const r of fire) add('now', 'fire', r.emp._id, { emp: r.emp._id, sub: EmployeeSummary.fireWhy(r) });

    const shown = summary.plan && !summary.plan.running ? plan : null;
    if (shown) {
      for (const company of shown.companies?.disabled || []) add('plan', 'disable', company, { company });
      for (const company of shown.companies?.enabled || []) add('plan', 'enable', company, { company });
      const moves = (shown.moves || []).filter(m => people[m.employee] && people[m.employee].company !== m.to).map(m => ({ emp: m.employee, to: m.to }));
      if (moves.length) add('plan', 'moves', moves.map(m => `${m.emp}>${m.to}`).sort().join(), { moves });
      for (const x of shown.switched || []) add('plan', 'switch', x.company, { company: x.company, product: x.product });
      // Given first: a tool taken over from someone leaves them without one.
      const tools = (shown.gives || []).filter(x => people[x.employee]).map(x => ({ ...x, tool: gameTool(x.tool) }));
      const given = new Set(tools.map(x => x.tool));
      for (const x of tools) if (x.tool) add('plan', 'give', `${x.employee}>${x.tool}`, { emp: x.employee, tool: x.tool, label: x.label });
      for (const x of tools) if (!x.tool && !given.has(people[x.employee].tool)) add('plan', 'take', x.employee, { emp: x.employee, tool: people[x.employee].tool, label: x.label });
    }

    const pays = summary.actions ?? ready.length;
    for (const r of ready.slice(0, Math.min(MOST, pays + AHEAD))) {
      const worth = { sub: actions.actionDetail(r), perDay: actions.actionPerDay(r), pp: r.value }, company = r.entry.company._id;
      if (r.kind === 'train') add('energy', 'train', r.emp._id, { emp: r.emp._id, ...worth });
      else if (r.kind === 'replace') add('energy', 'replace', r.emp._id, { emp: r.emp._id, company, ...worth });
      else add('energy', 'recruit', company, { company, ...worth });
    }
    const work = summary.selfWork && team.companies.find(({ company }) => actions.companyName(company) === summary.selfWork.company && company.itemCode === summary.selfWork.itemCode);
    // What energy is left for once nothing better is found: known only when everything is valued.
    if (work && !summary.pending) add('energy', 'work', work.company._id, { company: work.company._id, times: summary.selfWork.times });

    const bar = team.energyBar;
    return { at: bar?.at ?? Date.now(), ready: summary.pending !== 'plan', whole: !summary.pending, energy: bar?.value == null ? null : { value: bar.value, max: bar.max ?? null, regen: bar.regen || 0, at: bar.at },
      people, companies, steps, plan: shown && summary.plan ? { perDay: Math.abs(summary.plan.gain / summary.plan.days), cost: summary.plan.gain < 0 } : null };
  }

  return { of };
})();
