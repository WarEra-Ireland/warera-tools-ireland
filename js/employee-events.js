/*
 *  EMPLOYEE EVENTS  (#training, the Planner's first rows)
 *  The events waiting for the player's answer, as the browser extension kept
 *  the game's list of them: only the game's own page can load it. Each is a
 *  row of the Planner with what its answers are worth (EventValues), weighed
 *  in a planner worker once the plan and the trainings are valued.
 *
 *  create(host):
 *    actions         EmployeeSummary.create's
 *    team            the team on the page
 *    pending()       whether the plan or the values are still being worked out
 *    prices(codes)   resolves to { item code: money each } for those known
 *    workerFactory   makes a planner worker
 *    scripts()       what it loads besides (EmployeeAssignments.eventScripts)
 *    onChange()      an answer landed
 *    ui              esc, employeeLink, companyLink, productIcon
 *  gives
 *    take(userId, kept)   the extension's list for a player, { at (when the
 *                         game gave it), events }, or null; whether it differs
 *    rows()               the rows, as EmployeePlanView draws them
 *
 *  What an event was found worth last stays on show while it is weighed again.
 */
const EmployeeEvents = (() => {
  const node = typeof module !== 'undefined' && typeof require === 'function';
  const Rules = node ? require('./employee-event-rules.js') : EventRules;
  const { gainLabel } = node ? require('./employee-summary.js') : EmployeeSummary;
  const { num, time } = node ? require('./figures.js') : Figures;
  const spaced = code => String(code).replace(/([A-Z])/g, ' $1').toLowerCase();

  // What an answer takes and how likely it is to go well, in brief.
  function terms(option) {
    const costs = (option.costs || []).map(c => c.type === 'money' ? c.amount == null ? null : `costs ₿${num(c.amount, 2)}`
      : c.type === 'energy' ? `${num(c.amount)} energy` : c.itemCode ? `${num(c.quantity ?? 1)} ${spaced(c.itemCode)}` : 'some goods').filter(Boolean);
    return [option.chance == null ? null : `${num(option.chance, 0)}% chance`, ...costs].filter(Boolean).join(' · ');
  }

  function create(host) {
    const { esc, employeeLink, companyLink, productIcon } = host.ui;
    let list = null;
    // What was found, by the team it was weighed on, then by question: null while a worker is at it.
    const found = new WeakMap(), last = new Map();
    let run = null;

    function take(userId, kept) {
      const next = kept && Array.isArray(kept.events) ? { userId, at: kept.at, events: kept.events } : null, before = list;
      list = next;
      return JSON.stringify([before?.userId, before?.events]) !== JSON.stringify([next?.userId, next?.events]);
    }
    const waiting = () => list && list.userId === host.team?.userId ? Rules.waiting(list.events, Date.now()) : [];

    // The answers valued, or null until they are; `asks` takes what is to be weighed.
    function answerTo(event, asks) {
      const question = Rules.question(event), key = JSON.stringify(question);
      if (!question) return { error: "This event couldn't be read." };
      if (host.pending()) return last.get(key) ?? null;
      const work = host.actions.eventWork(question.participants[0]);
      if (work.error) return work;
      const mine = found.get(work.snapshot) || new Map();
      found.set(work.snapshot, mine);
      if (!mine.has(key)) asks.push({ key, question, work, mine });
      return mine.get(key) ?? last.get(key) ?? null;
    }

    async function weigh(asks) {
      // What the last run hadn't got to is asked for again with these.
      stop();
      const mine = run = { asks: [...asks], worker: null };
      for (const { mine: at, key } of asks) at.set(key, null);
      const land = (i, answer) => {
        const { key, mine: at, question } = mine.asks[i], person = id => host.actions.findEmployee(id)?.emp.name;
        const said = answer.error ? answer : { ...answer, name: person(question.participants[0]), quits: answer.quits.map(ids => ids.map(person).filter(Boolean)) };
        at.set(key, said);
        if (!said.error) last.set(key, said);
        mine.asks[i].done = true;
      };
      const finish = error => {
        if (run !== mine) return;
        if (error) mine.asks.forEach((a, i) => { if (!a.done) land(i, { error: `its answers couldn't be weighed: ${error}` }); });
        stop();
        host.onChange();
      };
      try {
        const codes = [...new Set(asks.flatMap(a => Rules.itemsOf(a.question)))], prices = codes.length ? await host.prices(codes) : {};
        if (run !== mine) return;
        const worker = mine.worker = host.workerFactory();
        worker.onmessage = ({ data }) => {
          if (run !== mine || data.type !== 'event') return;
          land(data.i, data.answer);
          if (mine.asks.every(a => a.done)) finish(); else host.onChange();
        };
        worker.onerror = e => { e.preventDefault?.(); finish(e.message || 'the worker failed'); };
        worker.onmessageerror = () => finish('an unreadable answer');
        worker.postMessage({ kind: 'events', scripts: host.scripts(), prices, asks: asks.map(({ question: event, work }) => ({ event, work })) });
      } catch (error) { finish(error.message || String(error)); }
    }
    function stop() {
      const old = run;
      run = null;
      old?.worker?.terminate();
      for (const a of old?.asks || []) if (!a.done) a.mine.delete(a.key);
    }

    // Every answer with what it brings, the longest bar the largest figure.
    function answers(event, answer) {
      if (!answer) return '<p>Weighing the answers…</p>';
      if (answer.error) return `<p class="tr-warn">${esc(answer.error[0].toUpperCase() + answer.error.slice(1))}</p>`;
      const open = answer.options.filter(o => !o.hidden), most = Math.max(0, ...open.map(o => Math.abs(o.value) || 0));
      return `<ul class="trq-answers">${open.map(({ i, value, locked }) => {
        const best = i === answer.best, more = [best ? '✓ Pick' : locked ? 'Closed to you now' : '', terms(event.options[i])].filter(Boolean).join(' · ');
        return `<li${best ? ' class="trq-best"' : ''}><strong>${esc(Rules.label(event, i))}</strong><b>${esc(Rules.figure(value))}</b>${more ? `<small>${esc(more)}</small>` : ''}
          <i class="trq-worth${value < 0 ? ' is-loss' : ''}" style="--p:${most && value ? (100 * Math.abs(value) / most).toFixed(1) : 0}%"></i></li>`;
      }).join('')}</ul>${answer.best == null ? "<p>None of these answers can be valued.</p>" : `<p>${esc(Rules.legend(event, answer))}</p>`}`;
    }

    function rows() {
      const asks = [], now = Date.now();
      const out = waiting().map(event => {
        const answer = answerTo(event, asks), r = Rules.row(event, answer, now), entry = host.actions.findEmployee(String(event.participants[0]))?.entry;
        const best = answer && !answer.error && answer.best != null ? answer.options[answer.best].value : null, until = r.left == null ? null : now + r.left;
        const people = event.participants.map(id => host.actions.findEmployee(String(id))?.emp).filter(Boolean);
        const ignored = r.ignored ?? r.pick;
        return {
          key: `event-${event._id}`, product: entry?.company.itemCode, companies: entry ? [entry.company._id] : [], employeeId: event.participants[0],
          title: r.title, subtitle: r.who, kind: r.left == null ? 'Event' : `${formatDuration(r.left)} left`, context: 'Event · answer it in the game', negative: best < 0,
          amount: best == null ? answer?.error ? '—' : '…' : gainLabel(best), careerGain: best == null ? null : gainLabel(best), gainOf: 'Best answer', daily: 'in all, on average',
          detail: () => `<div class="trq-priority"><div class="trq-place">${entry ? productIcon(entry.company.itemCode) : ''} ${people.length ? people.map(employeeLink).join(' and ') : esc(r.who)}${entry ? ` · ${companyLink(entry.company)}` : ''}</div>
            ${answers(event, answer)}
            ${until == null ? '' : `<p>${ignored ? `With no answer by ${time(until)}, the game picks “${esc(ignored.text)}”.` : `To be answered by ${time(until)}.`}</p>`}
            ${list.at ? `<small class="trq-key">As the game had it at ${time(list.at)}, when you last had it open in this browser</small>` : ''}</div>`,
        };
      });
      if (asks.length) weigh(asks);
      return out;
    }

    return { take, rows };
  }
  return { create };
})();
if (typeof module !== 'undefined') module.exports = EmployeeEvents;
