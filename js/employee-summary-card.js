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
 *  of(summary, { rows }) gives, for a player with employees:
 *    href(q)   the full tool's address for this player, `q` a tab or an
 *              employee in it
 *    gain      { priced (false when the prices didn't load), total,
 *              sources: [{ key, label, value, href }] (those worth
 *              showing), earning (what the employees earn now, a day, or
 *              null), waiting (what is still being worked out, in words,
 *              or null), days (the planner's window when it isn't whole
 *              careers, else null) }
 *    energy    { value, max, share, actions, tenIn, full } or null with no
 *              reading; trained: { done, of, hands, share, handsShare,
 *              untilReset } or null with nobody to train. A share is a
 *              percentage, null when there is nothing to take it of.
 *    now, check   { rows, more }: the summary's rows, each with its href
 *    spend     { rows, more, covers }: the actions in order, then the
 *              player's own work when the bar would overflow ({ kind:
 *              'self', … }); covers: { actions, of } the energy on hand
 *              pays for, or null
 *    plan      { running } while the planner searches, else { rows, more,
 *              steps, gain, days, horizon, cancelled }
 *    scouts    today's Recruiter scouts, { left, perDay }
 *  `more` is { n, href }, n 0 when the rows are all there are.
 *  A player without employees gives { href, employees: 0 }.
 *
 *  Runs in the browser and in Node (module.exports).
 */
const EmployeeSummaryCard = (() => {
  // Rows a group lists before "more".
  const ROWS = 3;
  const WAITING = { plan: 'Comparing assignments', values: 'Valuing trainings', keep: 'Checking who is worth keeping' };
  const share = (n, of) => of > 0 ? Math.max(0, Math.min(100, n / of * 100)) : null;

  /** When the energy bar is full, in words: EmployeeSummary's energyFull, `duration(ms)` writing a time span. */
  function fullText(full, duration = formatDuration) {
    return full?.state === 'full' ? 'Energy full' : full?.state === 'still' ? 'Not regenerating'
      : full?.state === 'filling' ? `Full in ${duration(full.ms)}` : 'Full time unavailable';
  }

  function of(s, { rows = ROWS, duration } = {}) {
    const u = encodeURIComponent(s.username);
    const href = (q = '') => `#training?u=${u}${q}`;
    if (!s.employees) return { href, employees: 0 };
    const emp = a => `&emp=${encodeURIComponent(a.emp)}`;
    const listed = (all, q) => ({ rows: all.slice(0, rows).map(a => ({ ...a, href: href(q(a)) })), more: { n: Math.max(0, all.length - rows), href: href() } });

    // What there is to gain, and where it comes from.
    const sources = !s.gain ? [] : [
      { key: 'asg', label: 'Assignments', value: s.gain.assignments, href: href('&tab=assignments') },
      { key: 'train', label: 'Training', value: s.gain.training, href: href() },
      { key: 'hire', label: 'Hiring', value: s.gain.hiring, href: href() },
    ].filter(x => x.value >= 0.0005);
    const gain = { priced: !!s.gain, total: sources.reduce((sum, x) => sum + x.value, 0), sources, earning: s.profit,
      waiting: WAITING[s.pending] || null, days: s.plan?.steps && s.plan.horizon !== 'career' ? s.plan.days : null };

    const energy = s.energy == null ? null : { value: s.energy, max: s.energyMax, share: share(s.energy, s.energyMax || s.energy),
      actions: s.actions, tenIn: s.tenIn, full: fullText(s.energyFull, duration) };
    const trained = !s.trainable ? null : { done: s.trained, of: s.trainable, hands: s.hands, share: share(s.trained, s.trainable),
      handsShare: share(s.hands, s.trainable), untilReset: s.untilReset };

    const now = listed(s.now, a => a.kind === 'hand' ? `&tab=train${emp(a)}` : a.kind === 'move' ? '&tab=assignments' : `&tab=keep${emp(a)}`);

    // Self-work sits where the full tool puts it: after the actions.
    const spendRows = s.spend.map(a => ({ ...a, href: href(a.kind === 'hire' ? '&tab=hire' : a.kind === 'train' ? `&tab=train${emp(a)}` : `&tab=keep${emp(a)}`) }));
    if (s.selfWork) spendRows.push({ kind: 'self', ...s.selfWork, href: href() });
    const spend = { rows: spendRows, more: { n: Math.max(0, s.ready - s.spend.length), href: href() },
      covers: s.actions == null || !s.ready ? null : { actions: Math.min(s.actions, s.ready), of: s.ready } };

    const steps = s.plan?.steps || [];
    const plan = s.plan?.running ? { running: true, rows: [], more: { n: 0, href: href('&tab=assignments') }, steps: 0 } : {
      running: false, rows: steps.slice(0, rows).map(x => ({ ...x, href: href('&tab=assignments') })),
      more: { n: Math.max(0, steps.length - rows), href: href('&tab=assignments') },
      steps: steps.length, gain: s.plan?.gain ?? null, days: s.plan?.days ?? null, horizon: s.plan?.horizon ?? null, cancelled: !!s.plan?.cancelled };

    const check = listed(s.check, a => a.kind === 'nohire' ? '&tab=hire' : '&tab=assignments');
    return { href, employees: s.employees, reload: !!s.reload, gain, energy, trained, now, spend, plan, check, scouts: s.scouts || { left: 0, perDay: 0 } };
  }

  return { of, fullText, ROWS };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = EmployeeSummaryCard;
