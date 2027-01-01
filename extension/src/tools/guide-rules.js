/*
 *  GUIDE RULES  (no DOM, no network)
 *  What the guide makes of the steps to take (StepList), of what the player
 *  then does in the game, and of what is on the page (PageProbes' guide):
 *  which steps are done, which is next, and what to press for it now.
 *
 *  Nothing is taken as done because it was pointed at: a step is done when
 *  the game's own answers say the team is as the step wants it. Those come
 *  as facts, each what is now true ({ at, emp, company } someone works
 *  there; { at, company, item } it makes that; …), so that they can be laid
 *  over a newer read of the team that doesn't show them yet. The team's
 *  `paid` is the companies where a paid hand of candidates waits, `weak`
 *  those of them where nobody of it is good enough, so that it takes a
 *  reroll: whoever follows the game's own list of them keeps both.
 *
 *    follow(list, facts)             the team of a list with the facts laid over it
 *    factsOf(name, input, data, team, at)   what an answer of the game's says
 *    apply(team, fact)               lays one fact over it
 *    done(step, team)                whether a step is done
 *    unforeseen(fact, list, team)    whether a fact, not laid over the team yet, changes it in a way the list didn't count on, so that
 *                                    the plan has to be made again
 *    readOf(entries, at)             such a read, of the companies as fetched
 *    short(step, team)               whether a step takes energy the player doesn't have now
 *    unseen(list, facts)             whether a read of the team (`people`, `companies`, `at`) lacks what the game had accepted by then
 *    lacks(steps, team, missing)     whether a step gives a tool the player doesn't have (`missing(id)`)
 *    title(step, team)               { verb, tone, who, sub, people }: a step in words
 *    aim(step, team, seen, { path, from, pick, held }) what to press for it now, on the page as `seen`,
 *                                    `pick` what the marks say of the hand in the open window (HireRules' and
 *                                    TrainRules' pick), null while they are still being worked out,
 *                                    `wrong` when the plan counts a tool the player doesn't have,
 *                                    `held` how many of each item the player has by its code, null when not known,
 *                                    `behind` when the step waits for a new plan, the team having changed since this one:
 *      { key    the stage it is at, the same while the same thing is to be pressed
 *        text   what to do, in words
 *        at     the element to press, by place, or null
 *        drop   where to drag it to, or null
 *        reach  { at, part }: a list the player is to scroll first, the thing to press being drawn only near what is seen: the list, and how far down it, 0 to 1; or null
 *        tags   [{ at, text, tone }]: marks on several elements
 *        lost   a tool the game's own window doesn't have, or null
 *        link   a page of the game to go to first, or null
 *        asks   whether pressing it brings up a confirmation
 *        wait   whether there is nothing to do but wait
 *        stuck  whether the game won't allow it: the step can only be skipped }
 *    wayTo(thing, boxes)             which way to scroll to see something: { dir ('up', 'down', 'left', 'right'),
 *                                    at (which of the boxes to scroll) }, or null when it is in view
 *  Runs in the extension and in Node (module.exports).
 */
const GuideRules = (() => {
  const Energy = typeof module !== 'undefined' && module.exports ? require('../../../js/energy-bar.js') : EnergyBar;
  const LIST = '/companies';
  // What a training, a recruit, a reroll and a turn of work cost.
  const COST = 10;
  // A read of the team may be this much behind what the game has since said.
  const BEHIND = 5 * 60 * 1000;
  // Everything the player can do that a step waits for, and what the game loads that shows the team.
  const ACTS = ['employee.move', 'employee.applyWorkforce', 'employee.fire', 'employee.recruit', 'employee.rerollAll', 'employee.hire', 'employee.drawTraining', 'employee.pickTraining',
    'company.toggleActivation', 'company.changeProducedItem', 'company.work', 'tool.equip', 'tool.unequip'];
  const READS = ['employee.getPaidRecruits', 'employee.getCompanyRoster', 'employee.getCompanyRosters', 'employee.getMyEmployees', 'company.getById'];
  const id = x => x == null ? null : String(x._id ?? x);
  const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

  // --- The team ---

  /** The team of a list, with the facts it may not show yet laid over it. */
  function follow(list, facts = []) {
    const team = { list, people: structuredClone(list.people), companies: structuredClone(list.companies), spent: 0, trained: new Set(), hired: new Map(), worked: new Map(), paid: new Set(), weak: new Set() };
    for (const f of facts) {
      if (f.at < list.at - BEHIND) continue;
      // A hand or a pick from before the last card the list shows, a hire or a turn of work the list has already counted is not laid over it again.
      if (f.pick != null && team.people[f.emp]?.pick !== f.pick) continue;
      if (f.hired != null && !(team.companies[f.company]?.staff < f.hired)) continue;
      if ((f.spent || f.worked) && f.at <= list.at) continue;
      apply(team, f);
    }
    return team;
  }

  function apply(team, f) {
    const c = team.companies[f.company];
    if (f.joined && !team.people[f.emp]) {
      team.people[f.emp] = { ...f.joined, company: f.company };
      // A hire has been counted in its company already.
      if (c && !f.counted) c.staff++;
    }
    const p = team.people[f.emp];
    if (f.spent) team.spent += f.spent;
    if (f.worked) team.worked.set(f.company, (team.worked.get(f.company) || 0) + 1);
    if (f.hired != null && c) { c.staff = f.hired; team.hired.set(f.company, (team.hired.get(f.company) || 0) + 1); }
    if ('item' in f && c) c.item = f.item;
    if ('off' in f && c) c.off = f.off;
    if (!p) return;
    if ('works' in f && c && p.company !== f.company) {
      const from = team.companies[p.company];
      if (from) from.staff--;
      c.staff++;
      p.company = f.company;
    }
    if (f.gone && !p.gone) { p.gone = true; if (team.companies[p.company]) team.companies[p.company].staff--; }
    if ('tool' in f) {
      if (f.tool) for (const other of Object.values(team.people)) if (other !== p && other.tool === f.tool) other.tool = null;
      p.tool = f.tool;
    }
    if ('hand' in f) p.hand = f.hand;
    if (f.picked) team.trained.add(f.emp);
  }

  // The plan's steps of a list.
  const planned = list => list.steps.filter(s => s.group === 'plan');

  /**
   * Whether `fact`, not laid over `team` yet, changes the team in a way the
   * list didn't count on: a card, a hire and a firing always do, but for the
   * firing of a Replace, whose hire is still to come; a move, a tool, a
   * product or a company on or off only when no step of the plan asks for it.
   */
  function unforeseen(f, list, team) {
    const p = team.people[f.emp], c = team.companies[f.company];
    if (f.picked || f.hired != null) return true;
    if (f.joined) return !p && !f.counted;
    if (f.gone) return !!p && !p.gone && !list.steps.some(s => s.kind === 'replace' && s.emp === f.emp);
    if ('works' in f) return !!p && !!c && p.company !== f.company && !planned(list).some(s => s.kind === 'moves' && s.moves.some(m => m.emp === f.emp));
    if ('tool' in f) return !!p && p.tool !== f.tool && !planned(list).some(s => (s.kind === 'give' || s.kind === 'take') && (s.emp === f.emp || s.tool != null && s.tool === (f.tool ?? p.tool)));
    if ('item' in f) return !!c && c.item !== f.item && !planned(list).some(s => s.kind === 'switch' && s.company === f.company && s.product === f.item);
    if ('off' in f) return !!c && c.off !== f.off && !planned(list).some(s => s.kind === (f.off ? 'disable' : 'enable') && s.company === f.company);
    return false;
  }

  /** The team as EmployeeTeam.entries has it, as far as unseen() goes by it; `at`: when its reading began. */
  function readOf(entries, at) {
    const people = {}, companies = {};
    for (const { company, employees } of entries) {
      if (!Array.isArray(employees)) continue;
      const staff = employees.filter(e => !e.leftAt);
      companies[company._id] = { item: company.itemCode, off: !!company.disabledAt, staff: staff.length };
      for (const e of staff) people[e._id] = { company: company._id, tool: id(e.toolItem), hand: false, pick: (e.trainingHistory || []).reduce((a, h) => h.pickedAt > a ? h.pickedAt : a, '') };
    }
    return { at, people, companies };
  }

  /**
   * Whether a read of the team lacks something the game had accepted when the
   * read began, `list.at`: the tools' server can be behind it.
   */
  function unseen(list, facts = []) {
    const before = facts.filter(f => f.at <= list.at && f.at >= list.at - BEHIND), team = follow({ ...list, energy: null }, before);
    if (team.trained.size) return true;
    if (before.some((f, i) => f.hired != null && list.companies[f.company]?.staff < f.hired
      // Whoever left it since makes the count say nothing.
      && !before.slice(i + 1).some(x => x.gone || 'works' in x || x.joined))) return true;
    return Object.entries(team.people).some(([key, p]) => { const was = list.people[key]; return p.gone ? !!was : !was || was.company !== p.company || was.tool !== p.tool; })
      || Object.entries(team.companies).some(([key, c]) => { const was = list.companies[key]; return was.item !== c.item || was.off !== c.off; });
  }

  /** What an accepted request (`name`, with the `input` it was sent and the `data` it answered) makes true of the team. */
  function factsOf(name, input, data, team, at = Date.now()) {
    const facts = [], add = f => facts.push({ at, ...f }), emp = id(input?.employeeId), company = id(input?.companyId), person = team.people[emp];
    const works = (who, where) => { if (team.people[who]) add({ emp: who, company: where, works: true }); };
    // An employee's record: where they work, the tool they hold, and whether a hand waits.
    const record = e => {
      const who = id(e), p = team.people[who];
      if (!who || e.leftAt) return;
      // Hired since the team was read.
      if (!p) {
        const at = id(e.company);
        if (!e.name || !team.companies[at] || !(Date.parse(e.createdAt) > team.list.at - BEHIND)) return;
        const seen = Object.values(team.people).filter(x => x.hire && x.company === at).length;
        add({ emp: who, company: at, joined: { name: e.name, tool: id(e.toolItem), hand: !!e.pendingTraining?.offers?.length, pick: '', hire: true }, counted: (team.hired.get(at) || 0) > seen });
        return;
      }
      if (e.company && id(e.company) !== p.company) works(who, id(e.company));
      if ('toolItem' in e && id(e.toolItem) !== p.tool) add({ emp: who, tool: id(e.toolItem) });
      const hand = !!e.pendingTraining?.offers?.length;
      if ('pendingTraining' in e && hand !== p.hand) add({ emp: who, hand, pick: p.pick });
    };
    switch (name) {
      case 'employee.move': {
        const to = id(input?.targetCompanyId), other = id(input?.swapWithEmployeeId);
        if (other && person) works(other, person.company);
        if (to) works(emp, to);
        break;
      }
      case 'employee.applyWorkforce': for (const m of input?.moves || []) works(id(m.employeeId), id(m.companyId)); break;
      case 'employee.fire': if (person) add({ emp, gone: true }); break;
      case 'employee.recruit': case 'employee.rerollAll': add({ spent: COST }); break;
      case 'employee.hire': if (team.companies[company]) add({ company, hired: team.companies[company].staff + 1 }); break;
      case 'employee.drawTraining': add({ spent: COST }); if (person) add({ emp, hand: true, pick: person.pick }); break;
      case 'employee.pickTraining': if (person) add({ emp, picked: true, hand: false, pick: person.pick }); else if (emp) add({ emp, picked: true, hand: false, pick: '' }); break;
      case 'company.toggleActivation': if (team.companies[company]) add({ company, off: !team.companies[company].off }); break;
      case 'company.changeProducedItem': if (team.companies[company] && input.newItemCode) add({ company, item: String(input.newItemCode) }); break;
      case 'company.work': if (team.companies[company]) add({ company, worked: true, spent: COST }); break;
      case 'tool.equip': if (person && input.toolId) add({ emp, tool: id(input.toolId) }); break;
      case 'tool.unequip': if (person) add({ emp, tool: null }); break;
      case 'employee.getCompanyRoster': for (const e of data?.employees || []) record({ company, ...e }); break;
      case 'employee.getCompanyRosters': for (const r of Array.isArray(data) ? data : data?.rosters || []) for (const e of r?.employees || []) record({ company: r.companyId, ...e }); break;
      case 'employee.getMyEmployees': for (const e of Array.isArray(data) ? data : []) record(e); break;
      case 'company.getById': {
        const c = team.companies[id(data)];
        if (c && data.itemCode && data.itemCode !== c.item) add({ company: id(data), item: String(data.itemCode) });
        if (c && 'disabledAt' in data && !!data.disabledAt !== c.off) add({ company: id(data), off: !!data.disabledAt });
      }
    }
    return facts;
  }

  /** The energy on hand now: as read, with what came back since, less what was spent. Null with no reading. */
  function energyNow(team, now = Date.now()) {
    const value = Energy.held(team.list.energy, now);
    return value == null ? null : Math.max(0, value - team.spent);
  }

  // Whether a hand waits there that somebody can be hired from without a reroll, as far as is known.
  const ready = (team, company) => team.paid.has(company) && !team.weak.has(company);

  /** Whether a step takes energy the player doesn't have now. False with no reading. */
  function short(step, team, now = Date.now()) {
    const energy = energyNow(team, now), p = team.people[step.emp];
    if (energy == null || energy + 1e-9 >= COST) return false;
    return step.kind === 'train' ? !p?.hand : step.kind === 'recruit' ? !ready(team, step.company) : step.kind === 'replace' && !(p?.gone && ready(team, step.company));
  }

  // --- The steps ---

  // The moves of a step still to make.
  const pending = (step, team) => step.moves.filter(m => { const p = team.people[m.emp]; return p && !p.gone && p.company !== m.to; });

  function done(step, team) {
    const p = team.people[step.emp], c = team.companies[step.company];
    if ('emp' in step && (!p || p.gone) && step.kind !== 'replace') return true;
    switch (step.kind) {
      case 'hand': return !p.hand;
      case 'train': return team.trained.has(step.emp) && !p.hand;
      case 'moves': return !pending(step, team).length;
      case 'switch': return !c || c.item === step.product;
      case 'disable': return !c || c.off;
      case 'enable': return !c || !c.off;
      case 'give': return p.tool === step.tool;
      case 'take': return p.tool !== step.tool;
      case 'recruit': return !c || team.hired.has(step.company) && !team.paid.has(step.company);
      case 'replace': return (!p || p.gone) && team.hired.has(step.company);
      case 'work': return (team.worked.get(step.company) || 0) >= step.times;
      default: return false;
    }
  }

  const lacks = (steps, team, missing) => steps.some(s => s.kind === 'give' && !done(s, team) && missing(s.tool));

  // A company as the game's own list shows it: its place there and its name.
  const placeOf = (team, company) => { const c = team.companies[company]; return c ? `#${c.number} ${c.name}` : 'the company'; };
  const itemName = code => (typeof ITEMS === 'object' && ITEMS[code]?.name) || code;
  const nameOf = (team, emp) => team.people[emp]?.name || 'the employee';

  function title(step, team) {
    const who = nameOf(team, step.emp), at = placeOf(team, step.company ?? team.people[step.emp]?.company);
    switch (step.kind) {
      case 'hand': return { verb: 'Pick card', who, sub: `${step.sub} · ${at}` };
      case 'fire': return { verb: 'Fire', tone: 'stop', who, sub: `${at} · ${step.sub}` };
      case 'train': return { verb: 'Train', who, sub: `${at} · ${step.sub}` };
      case 'moves': {
        const people = step.moves.map(m => ({ who: nameOf(team, m.emp), to: placeOf(team, m.to), done: !pending(step, team).includes(m) }));
        return { verb: 'Move', who: people.length === 1 ? people[0].who : plural(people.length, 'employee'), sub: people.length === 1 ? `to ${people[0].to}` : '', people: people.length === 1 ? null : people };
      }
      case 'switch': return { verb: 'Switch', who: at, sub: `to ${itemName(step.product)}` };
      case 'disable': return { verb: 'Disable', who: at, sub: '' };
      case 'enable': return { verb: 'Enable', who: at, sub: '' };
      case 'give': return { verb: 'Give tool', who, sub: `${step.label || 'Tool'} · ${at}` };
      case 'take': return { verb: 'Take back tool', who, sub: `${step.label || 'Tool'} · ${at}` };
      case 'recruit': return { verb: 'Recruit', who: at, sub: step.sub };
      case 'replace': return { verb: 'Replace', who, sub: `${at} · ${step.sub}` };
      case 'work': return { verb: 'Self-work', tone: 'hold', who: at, sub: `${team.worked.get(step.company) || 0} of ${step.times} times` };
      default: return { verb: step.kind, who, sub: '' };
    }
  }

  // --- What to press ---

  const stage = (key, text, at = null, more = {}) => ({ key, text: text.replace(/\.\.(?=\s|$)/g, '.'), at, drop: null, reach: null, lost: null, tags: [], link: null, asks: false, wait: false, stuck: false, ...more });

  function aim(step, team, seen, { path = LIST, pick = null, held = null, wrong = false, behind = false, from = null, now = Date.now(), duration = ms => `${Math.ceil(ms / 6e4)} min` } = {}) {
    const top = seen.windows.at(-1) || null, inTop = x => top && x.in === top.at;
    const button = text => seen.texts.find(t => inTop(t) && t.text === text);
    // The way out of the window on top: a question's Cancel, the window's own button, or the one in its corner.
    const wayOut = () => (top.kind === 'confirm' ? seen.cancel : (button('continue') || button('close'))?.at) ?? seen.closes.find(inTop)?.at ?? null;
    const shut = () => stage('shut', 'Close this window to go on.', wayOut());
    if (wrong && step.group === 'plan') return top ? stage('wrong', "This plan has a tool you don't have any more. Close this window for a new one.", wayOut()) : stage('replan', 'Making a new plan with the tools you have…', null, { wait: true });
    if (behind) return top ? stage('behind', 'Your team has changed since this plan was made. Close this window for a new one.', wayOut()) : stage('replan', 'Making a new plan for your team as it is now…', null, { wait: true });
    // On the page itself: the element, or the way to it.
    const onPage = (el, company, text, key, more) => {
      if (el) return stage(key, text, el.at, more);
      const card = seen.cards.find(c => c.company === company);
      if (card?.collapsed) return stage('open', `Open ${placeOf(team, company)}.`, card.toggle ?? card.at);
      if (path !== LIST) return stage('go', 'This is done on your Companies page.', null, { link: LIST });
      return stage('find', `Looking for ${placeOf(team, company)} on this page…`, null, { wait: true });
    };
    // A line of a menu: the line once the menu is open, else the button that opens it.
    const menu = (whose, key, press, label, more) => {
      const mine = x => whose.emp ? x.emp === whose.emp : !x.emp && x.company === whose.company;
      const button = seen.menus.find(mine), line = seen.items.find(x => x.key === key && mine(x)), off = button?.off[key];
      if (off) return stage(`off:${key}`, typeof off === 'string' ? `The game won't allow it now: ${off}` : `The game won't allow it now. Skip this step.`, null, { stuck: true });
      if (line) return stage(`menu:${key}`, press, line.at, more);
      return button ? stage('menu', `Open the ⋯ menu${label ? ` of ${label}` : ''}.`, button.at) : null;
    };
    // Something in an employee's own window: `there` is what it is once that window is open.
    const person = (emp, there) => {
      const p = team.people[emp];
      if (top?.kind === 'employee') return top.emp === emp ? there() : shut();
      if (top) return shut();
      return onPage(seen.rows.find(r => r.in == null && r.emp === emp), p.company, `Open ${p.name}.`, 'row');
    };
    // A confirmation counts when it asks for what the step is about (`whats`), and about `who`; one that names
    // nobody, or whose question isn't known, only when what was pointed at last asks for one.
    const confirming = (text, whats, who = null) => {
      if (top?.kind !== 'confirm') return null;
      const asks = seen.asks, led = from?.asks || from?.key === 'confirm';
      const right = !asks ? led : whats.includes(asks.what) && (asks.who == null || who == null ? led : asks.who === who);
      return right ? stage('confirm', text, seen.confirm) : shut();
    };

    const fire = emp => confirming(`Confirm: fire ${nameOf(team, emp)}.`, ['fire'], nameOf(team, emp))
      || person(emp, () => menu({ emp }, 'fire', 'Press Fire.', '', { asks: true }) || stage('find', 'Looking for the menu…', null, { wait: true }));
    const energy = energyNow(team, now), wait = energy == null ? null : Energy.until({ ...team.list.energy, value: energy, at: now }, COST, now);
    const unpaid = () => energy != null && energy + 1e-9 < COST
      ? stage('energy', wait != null ? `Waiting for energy: ${COST} in ${duration(wait)}.` : `This needs ${COST} energy.`, null, { wait: true }) : null;
    // The card to take of the hand in the open window: selected first, then taken with the button that says so.
    const take = (say, text, press) => {
      const card = seen.hands.find(h => inTop(h) && h.slot === pick.slot), go = card?.state === 'selected' ? button(text) : null;
      return go ? stage(text, press, go.at) : stage('hand', say, card?.at ?? null);
    };
    const hire = () => {
      if (!pick) return stage('judging', 'Working out who is best…', null, { wait: true });
      if (pick.act === 'hire') return take('Pick the candidate marked ✓.', 'hire', 'Press Hire.');
      if (pick.act === 'empty') return stage('nobody', 'Nobody here is worth hiring. Leave the slot empty: press Skip.', null, { stuck: true });
      if (pick.act !== 'reroll') return stage('hand', 'Read the line under the candidates.');
      const again = button('reroll');
      if (unpaid()) return stage('energy', `Nobody here is good enough, and Reroll all takes ${COST} energy${wait != null ? `: you have that in ${duration(wait)}` : ''}. Close this window for now.`, wayOut());
      return stage('reroll', `Nobody here is good enough. Press Reroll all: ${COST} energy.`, again && !again.off ? again.at : null);
    };
    const recruit = company => {
      if (top?.kind === 'recruit') return top.company === company ? hire() : shut();
      if (top) return shut();
      const c = team.companies[company], at = seen.recruits.find(r => r.company === company), name = placeOf(team, company), dealt = at?.dealt || team.paid.has(company);
      return (dealt && !team.weak.has(company) ? null : unpaid()) || (c && c.staff >= c.cap ? stage('full', `${name} is full. Skip this step.`, null, { stuck: true })
        : onPage(at, company, dealt ? `Press Pick a candidate in ${name}.` : `Press Recruit in ${name}: ${COST} energy.`, 'recruit'));
    };
    const card = () => {
      if (seen.hands.some(h => inTop(h) && h.state === 'picked')) return stage('taken', 'Taking the card…', null, { wait: true });
      if (!pick) return stage('judging', 'Working out which card is best…', null, { wait: true });
      if (pick.act === 'first') return stage('first', `Move ${pick.who} to ${pick.to} first: the card marked ✓ keeps them where they are. Close this window.`, wayOut());
      return pick.act === 'take' ? take('Pick the card marked ✓.', 'pick', 'Press Pick.') : stage('hand', 'Read the line under the cards.');
    };

    switch (step.kind) {
      case 'hand': case 'train': {
        const p = team.people[step.emp];
        if (top?.kind === 'train') return top.emp === step.emp ? card() : shut();
        if (!p.hand) { const wait = unpaid(); if (wait) return wait; }
        const press = p.hand ? `Open ${p.name}'s hand.` : `Train ${p.name}: ${COST} energy.`;
        const badge = !top && seen.badges.find(b => b.emp === step.emp);
        if (badge) return stage('train', press, badge.at);
        return person(step.emp, () => stage('train', press, seen.trains.find(inTop)?.at ?? null));
      }
      case 'fire': return fire(step.emp);
      case 'replace': return team.people[step.emp]?.gone || !team.people[step.emp] ? recruit(step.company) : unpaid() || fire(step.emp);
      case 'recruit': return recruit(step.company);
      case 'moves': return moves(step);
      case 'disable': case 'enable': case 'switch': {
        const { company } = step, name = placeOf(team, company);
        const making = step.kind === 'switch' ? seen.windows.find(w => w.kind === 'product' && w.company === company) : null;
        // The switch takes concrete. Without enough of it the window's button opens a trade window for what is missing, over it.
        const cost = Object.entries(seen.costs.find(c => c.in === making?.at)?.items || {}), lacking = ([code, n]) => held ? Math.max(0, Math.ceil(n - (held[code] || 0))) : null;
        if (top?.kind === 'trade' && making) {
          const need = cost.find(([code]) => code === seen.trade.item), more = need && lacking(need);
          if (!need || more === 0) return shut();
          if (seen.trade.mode !== 'buy') return stage('buy:side', 'Press Buy.', button('buy')?.at ?? null);
          return stage('buy:order', `Buy ${more == null ? 'the' : more} ${itemName(need[0]).toLowerCase()} for the switch: press Create order.`, seen.submits.find(inTop)?.at ?? null);
        }
        if (top && top === making) {
          const tile = seen.products.find(x => inTop(x) && x.item === step.product);
          if (!tile) return stage('find', `Looking for ${itemName(step.product)}…`, null, { wait: true });
          const short = tile.active && cost.find(c => lacking(c) > 0);
          if (short) return stage('buy', `This takes ${short[1]} ${itemName(short[0]).toLowerCase()} and you have ${Math.floor(held[short[0]] || 0)}. Press the button to buy ${lacking(short)} more.`, seen.submits.find(inTop)?.at ?? null);
          return tile.active ? stage('submit', `Change it to ${itemName(step.product)}.`, seen.submits.find(inTop)?.at ?? null) : stage('product', `Pick ${itemName(step.product)}.`, tile.at);
        }
        if (top) return shut();
        const [key, press] = step.kind === 'switch' ? ['changeProducedItem', 'Press Change production.'] : ['toggleActivation', step.kind === 'disable' ? 'Press Disable company.' : 'Press Enable company.'];
        return menu({ company }, key, press, name) || onPage(null, company);
      }
      case 'give': case 'take': {
        const p = team.people[step.emp], label = step.label || 'the tool';
        if (top?.kind === 'tool') {
          if (top.emp !== step.emp) return shut();
          const tile = seen.tiles.find(x => inTop(x) && x.tool === step.tool), press = step.kind === 'take' ? `Press ${label} to take it back.` : `Pick ${label}.`;
          if (tile) return stage('tool', press, tile.at);
          const shelf = seen.shelf && inTop(seen.shelf) ? seen.shelf : null, place = shelf ? shelf.shown.indexOf(step.tool) : -1;
          if (place >= 0 && shelf.at != null) return stage('tool:far', press, null, { reach: { at: shelf.at, part: (Math.floor(place / shelf.columns) + .5) / Math.ceil(shelf.shown.length / shelf.columns) } });
          if (shelf?.all.includes(step.tool)) return stage('tool:hidden', `A filter hides ${label}. Press All.`);
          if (!shelf || shelf.loading || !shelf.all.length) return stage('find', 'Loading your tools…', null, { wait: true });
          return stage('tool:none', `You don't have ${label} any more. Skip this step.`, null, { stuck: true, lost: step.tool });
        }
        if (top?.kind === 'employee' && top.emp === step.emp) return stage('tool:open', 'Press the tool in this window.', seen.slots.find(inTop)?.at ?? null);
        if (top) return shut();
        // The tool's own tile on the row, or the employee's window, which has it too.
        const tile = seen.tools.find(t => t.emp === step.emp), row = seen.rows.find(r => r.in == null && r.emp === step.emp);
        return onPage(tile || row, p.company, tile || !row ? `Press ${p.name}'s tool.` : `Open ${p.name}.`, tile ? 'tool:open' : 'row');
      }
      case 'work': {
        if (top) return shut();
        const left = step.times - (team.worked.get(step.company) || 0);
        return unpaid() || onPage(seen.works.find(w => w.company === step.company), step.company, `Press Work ${left === 1 ? 'once' : `${left} more times`}: ${COST} energy each.`, 'work');
      }
      default: return stage('none', '');
    }

    // The plan's moves. One is made in the employee's own window; two or more,
    // people trading places too, together in My workforce, where nobody moves
    // twice on the way. In the window of someone who moves, theirs goes on there.
    function moves(s) {
      const left = pending(s, team), toOf = new Map(left.map(m => [m.emp, m.to]));
      const board = top?.kind === 'board';
      const asked = confirming(from?.board ? 'Confirm: save the new setup.' : 'Confirm the move.', ['move', 'swap']);
      if (asked) return from?.board ? { ...asked, board: true } : asked;
      const single = top?.kind === 'move' || top?.kind === 'employee' ? left.find(m => m.emp === top.emp) : left.length === 1 ? left[0] : null;
      if (!board && single) return one(single, left);
      if (!board && top) return shut();
      if (!board) {
        if (path !== LIST) return stage('go', 'This is done on your Companies page.', null, { link: LIST });
        return seen.opener == null ? stage('find', 'Looking for the Workforce card…', null, { wait: true }) : stage('opener', `Open Workforce: all ${left.length} moves are made there at once.`, seen.opener);
      }
      const tab = seen.texts.find(t => inTop(t) && t.text === 'byCompany');
      if (!seen.board?.rows.length) return tab && !tab.active ? stage('tab', 'Press By Company.', tab.at) : stage('find', 'Loading your employees…', null, { wait: true });
      // Where everyone ends up: whom the plan moves, there; everyone else, where they work.
      const wrong = seen.board.rows.filter(r => team.people[r.emp] && r.company !== (toOf.get(r.emp) ?? team.people[r.emp].company));
      const goal = r => toOf.get(r.emp) ?? team.people[r.emp].company;
      const tags = seen.board.rows.filter(r => toOf.has(r.emp)).map(r => wrong.includes(r) ? { at: r.at, text: `→ #${team.companies[goal(r)]?.number}`, tone: 'amber' } : { at: r.at, text: '✓', tone: 'green' });
      for (const r of wrong) if (!toOf.has(r.emp)) tags.push({ at: r.at, text: `back to #${team.companies[goal(r)]?.number}`, tone: 'red' });
      if (!wrong.length) {
        const save = seen.texts.find(t => inTop(t) && t.text === 'save');
        return seen.board.canSave ? stage('save', 'Everyone is in place. Press Save.', save?.at ?? null, { asks: true, board: true, tags }) : stage('saving', 'Everyone is in place. The game is checking…', null, { wait: true, tags });
      }
      const r = wrong[0], placed = left.length - wrong.filter(x => toOf.has(x.emp)).length;
      return stage(`drag:${r.emp}`, `Drag ${nameOf(team, r.emp)} to ${placeOf(team, goal(r))}. ${placed} of ${left.length} in place.`, r.at,
        { drop: seen.board.groups.find(g => g.company === goal(r))?.at ?? null, tags });
    }

    // One move in the employee's own window, swapped with someone whose place is wanted or who leaves anyway.
    function one({ emp, to }, left) {
      const p = team.people[emp], name = placeOf(team, to);
      if (top?.kind !== 'move') {
        return person(emp, () => menu({ emp }, 'move', 'Press Move.', '') || stage('find', 'Looking for the menu…', null, { wait: true }));
      }
      const picked = seen.place;
      if (!picked) {
        const target = seen.targets.find(x => inTop(x) && x.company === to);
        return target ? stage('target', `Pick ${name}.`, target.at) : stage('find', `Scroll to ${name} and pick it.`);
      }
      if (picked.company !== to) return stage('back', `Go back and pick ${name}.`, seen.texts.find(t => inTop(t) && t.text === 'back')?.at ?? null);
      const leaves = left.filter(m => m.emp !== emp && team.people[m.emp].company === to), can = m => seen.swaps.find(x => inTop(x) && x.emp === m.emp && x.can);
      const other = leaves.find(m => m.to === p.company && can(m)) || (picked.room ? null : leaves.find(can));
      if (other) return stage('swap', `Swap with ${nameOf(team, other.emp)}.`, can(other).at, { asks: true });
      const here = seen.texts.find(t => inTop(t) && t.text === 'here');
      return here ? stage('here', 'Press Move here.', here.at, { asks: true }) : stage('full', `${name} is full. Skip this step.`, null, { stuck: true });
    }
  }

  // `boxes`: what scrolls it, the innermost first, the screen last, each { top, bottom, left, right } as `thing`.
  // The outermost that hides it is to be scrolled first: a list is only of use once it is on the screen itself.
  function wayTo(thing, boxes) {
    let way = null, seen = thing, whole = false;
    boxes.forEach((box, at) => {
      // The thing is in view with its middle, a list with any of it.
      const [x0, x1, y0, y1] = whole ? [seen.right, seen.left, seen.bottom, seen.top] : [(seen.left + seen.right) / 2, (seen.left + seen.right) / 2, (seen.top + seen.bottom) / 2, (seen.top + seen.bottom) / 2];
      const dir = y0 < box.top ? 'up' : y1 > box.bottom ? 'down' : x0 < box.left ? 'left' : x1 > box.right ? 'right' : null;
      if (!dir) return;
      way = { dir, at };
      seen = box;
      whole = true;
    });
    return way;
  }

  return { ACTS, READS, follow, apply, factsOf, unforeseen, readOf, unseen, energyNow, short, pending, done, lacks, title, aim, wayTo, placeOf };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = GuideRules;
