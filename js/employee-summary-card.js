/*
 *  EMPLOYEE SUMMARY CARD  (no DOM, no employee model)
 *  The Employee Training summary (EmployeeSummary's summary()) laid out as
 *  the card that shows it: what there is to gain and where it comes from,
 *  the energy and training meters, and Next actions in their groups, each
 *  with the rows it lists, how many more there are and where a row leads
 *  in the full tool. It holds no markup: the Dashboard's card and the
 *  in-game view each draw it their own way, and so list the same things in
 *  the same order.
 *
 *  of(summary, { now }) gives, for a player with employees:
 *    href(q)   the full tool's address for this player, `q` a tab or an
 *              employee in it
 *    gain      { priced (false when the prices didn't load), total,
 *              sources: [{ key, label, value, href }] (those worth
 *              showing), earning (what the employees earn now, a day, or
 *              null), waiting (what is still being worked out, in words,
 *              or null), days (the planner's window when it isn't whole
 *              careers, else null) }
 *    energy    { value, max, share, actions, tenIn, full } at `now`, or null
 *              with no reading; trained: { done, of, hands, share, handsShare,
 *              untilReset } or null with nobody to train. A share is a
 *              percentage, null when there is nothing to take it of. What
 *              they count down to are whole hours, so a card left open says
 *              something else each minute, and another energy each hour.
 *    now, check   { rows, more }: the summary's rows, each with its href
 *    spend     { rows, more, covers }: the actions in order, then the
 *              player's own work when the bar would overflow ({ kind:
 *              'self', … }); covers: { actions, of } the energy on hand
 *              pays for, or null
 *    plan      { running } while the planner searches, else { rows, more,
 *              steps, first (how many trainings come before them, 0 when
 *              none do or it isn't known yet), gain, days, horizon,
 *              cancelled, fewer: when the plan
 *              has to run fewer companies than today, { on, today (how many
 *              run under it and now), cost (what that costs a day, 0 when
 *              it earns more all the same) }, else null }
 *    scouts    today's Recruiter scouts, { left, perDay }
 *    missing   the companies that didn't load, which missingText puts in
 *              words, or null
 *  `more` is { n, href }, n 0 when the rows are all there are.
 *  A row about someone away has `away`, which awayText puts in words; so
 *  has each of a plan step's `people` who is, in a part with someone away.
 *  A player without employees gives { href, employees: 0, missing }.
 *
 *  Runs in the browser and in Node (module.exports).
 */
const EmployeeSummaryCard = (() => {
  const node = typeof module !== 'undefined' && module.exports;
  const { day, time } = node ? require('./figures.js') : Figures;
  const Energy = node ? require('./energy-bar.js') : EnergyBar;
  // Trainings renew with each UTC day.
  const DAY = 864e5;
  // Rows a group lists before "more".
  const ROWS = 3;
  const WAITING = { plan: 'Comparing assignments', values: 'Valuing trainings', keep: 'Checking who is worth keeping' };
  const share = (n, of) => of > 0 ? Math.max(0, Math.min(100, n / of * 100)) : null;

  /** When the energy bar is full, in words: EnergyBar's full(), `duration(ms)` writing a time span. */
  function fullText(full, duration = formatDuration) {
    return full?.state === 'full' ? 'Energy full' : full?.state === 'still' ? 'Not regenerating'
      : full?.state === 'filling' ? `Full in ${duration(full.ms)}` : 'Full time unavailable';
  }

  // Someone away, in the game's words, from { until } (EmployeeCore's awayOf):
  // { text, a tag's; title, what it means; back, when they return (null when
  // the game gives no end) }. Null for nobody, and once they are back.
  function awayText(away, now = Date.now()) {
    if (!away) return null;
    const goesOn = 'Their coworkers keep the effects of their traits, and they can still train and move to another company.';
    if (away.until == null) return { text: 'Away', title: `No work and no wage. The game didn't say until when. ${goesOn}`, back: null };
    const minutes = Math.ceil((away.until - now) / 6e4);
    if (!(minutes > 0)) return null;
    const utc = { timeZone: 'UTC' }, back = `${day(away.until, utc)} ${time(away.until, utc)} UTC`;
    return { text: `Away, ${minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h`} left`, title: `Back ${back}. No work and no wage until then. ${goesOn}`, back };
  }

  // 1st, 2nd, 3rd, 4th …
  const nth = n => n + (n % 100 > 10 && n % 100 < 14 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th');
  const listed = names => names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : String(names[0]);
  // Companies that didn't load (EmployeeTeam's `missing`), in words. Only
  // their place in the player's list is known. `link(x, text)`: that place, as
  // a link to the company where the page has one; `what` leaves them out.
  function missingText(missing, { link = (x, text) => text, what = 'The plan and the figures' } = {}) {
    return `The ${listed(missing.map(x => link(x, nth(x.place))))} of your ${missing[0].of} companies didn't load. ${what} leave ${missing.length === 1 ? 'it' : 'them'} out.`;
  }
  // The companies a day's money leaves out (EconomyCore's `unread`), in
  // words; empty when there are none.
  function leftOutText(unread) {
    const lost = unread.filter(c => c.missing).map(c => c.missing), named = unread.filter(c => !c.missing).map(c => c.name || ITEMS[c.item]?.name || 'A company');
    return [lost.length ? missingText(lost) : '',
      named.length ? `${listed(named)} couldn't be valued. The plan and the figures leave ${named.length === 1 ? 'it' : 'them'} out.` : ''].filter(Boolean).join(' ');
  }
  // The companies (by name) whose manager didn't load, in words.
  const missingManagersText = names => `Couldn't load the manager of ${listed(names)}, so any manager's pay and bonus there are left out.`;

  function of(s, { duration, now = Date.now() } = {}) {
    const u = encodeURIComponent(s.username);
    const href = (q = '') => `#training?u=${u}${q}`;
    const missing = s.missing?.length ? s.missing : null;
    if (!s.employees) return { href, employees: 0, missing };
    const emp = a => `&emp=${encodeURIComponent(a.emp)}`;
    const listed = (all, q) => ({ rows: all.slice(0, ROWS).map(a => ({ ...a, href: href(q(a)) })), more: { n: Math.max(0, all.length - ROWS), href: href() } });

    // What there is to gain, and where it comes from.
    const sources = !s.gain ? [] : [
      { key: 'asg', label: 'Assignments', value: s.gain.assignments, href: href('&tab=assignments') },
      { key: 'train', label: 'Training', value: s.gain.training, href: href() },
      { key: 'hire', label: 'Hiring', value: s.gain.hiring, href: href() },
    ].filter(x => x.value >= 0.0005);
    const gain = { priced: !!s.gain, total: sources.reduce((sum, x) => sum + x.value, 0), sources, earning: s.profit,
      waiting: WAITING[s.pending] || null, days: s.plan?.steps && s.plan.horizon !== 'career' ? s.plan.days : null };

    const held = Energy.held(s.bar, now), value = held == null ? null : Math.floor(held);
    const energy = value == null ? null : { value, max: s.bar.max, share: share(value, s.bar.max),
      actions: Energy.pays(s.costs, value), tenIn: Energy.until(s.bar, 10, now), full: fullText(Energy.full(s.bar, now), duration) };
    const trained = !s.trainable ? null : { done: s.trained, of: s.trainable, hands: s.hands, share: share(s.trained, s.trainable),
      handsShare: share(s.hands, s.trainable), untilReset: DAY - now % DAY };

    const first = listed(s.now, a => a.kind === 'hand' ? `&tab=train${emp(a)}` : a.kind === 'move' ? '&tab=assignments' : `&tab=keep${emp(a)}`);

    // Self-work sits where the full tool puts it: after the actions.
    const spendRows = s.spend.map(a => ({ ...a, href: href(a.kind === 'hire' ? '&tab=hire' : a.kind === 'train' ? `&tab=train${emp(a)}` : `&tab=keep${emp(a)}`) }));
    if (s.selfWork) spendRows.push({ kind: 'self', ...s.selfWork, href: href() });
    const spend = { rows: spendRows, more: { n: Math.max(0, s.ready - s.spend.length), href: href() },
      covers: !energy || !s.ready ? null : { actions: energy.actions, of: s.ready } };

    const steps = s.plan?.steps || [];
    const plan = s.plan?.running ? { running: true, rows: [], more: { n: 0, href: href('&tab=assignments') }, steps: 0 } : {
      running: false, rows: steps.slice(0, ROWS).map(x => ({ ...x, href: href('&tab=assignments') })),
      more: { n: Math.max(0, steps.length - ROWS), href: href('&tab=assignments') },
      steps: steps.length, first: s.plan?.first || 0, gain: s.plan?.gain ?? null, days: s.plan?.days ?? null, horizon: s.plan?.horizon ?? null, cancelled: !!s.plan?.cancelled,
      fewer: s.plan?.companies?.fewer ? { on: s.plan.companies.on, today: s.plan.companies.today, cost: Math.max(0, -s.plan.gain / s.plan.days) } : null };

    const check = listed(s.check, a => a.kind === 'nohire' ? '&tab=hire' : '&tab=assignments');
    return { href, employees: s.employees, missing, reload: !!s.reload, gain, energy, trained, now: first, spend, plan, check, scouts: s.scouts };
  }

  return { of, fullText, awayText, listed, missingText, leftOutText, missingManagersText };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = EmployeeSummaryCard;
