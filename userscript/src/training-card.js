/*
 *  EMPLOYEE TRAINING IN THE GAME: ITS CARD
 *  A summary of a player's employees (EmployeeSummary's) as the Employee
 *  Training view draws it: the profit there is to gain and where it comes
 *  from, energy and today's trainings as meters, and Next actions with the
 *  planner's steps, each a link to the full tool. The card both this view
 *  and the site share (EmployeeSummaryCard) says what is on it.
 */
const TrainingCard = (() => {
  const SOURCE = { asg: 'green', train: 'amber', hire: 'gray' };
  const CSS = `
    .tv-head { flex-wrap: wrap; row-gap: 4px; }
    .tv-figure { display: flex; align-items: baseline; gap: 6px; margin-top: 6px; color: var(--muted); }
    .tv-figure b { font-size: 1.5rem; line-height: 1.1; color: var(--go); font-variant-numeric: tabular-nums; ${GameLook.titleFont} ${GameLook.stroke} }
    .tv-figure.flat b { font-size: 1rem; color: var(--text); }
    .tv-split { margin-top: 9px; gap: 2px; }
    .tv-split i, .tv-key i { background: ${GameLook.bar('gray')}; }
    .tv-split i.green, .tv-key i.green { background: ${GameLook.bar('green')}; }
    .tv-split i.amber, .tv-key i.amber, .tv-fill.amber { background: ${GameLook.bar('amber')}; }
    .tv-keys { display: flex; flex-wrap: wrap; gap: 4px 12px; margin-top: 7px; font-size: .75rem; color: var(--muted); }
    .tv-key { display: inline-flex; align-items: center; gap: 5px; white-space: nowrap; }
    .tv-key i { width: 8px; height: 8px; border-radius: 2px; }
    .tv-key b { color: var(--text); font-weight: inherit; font-variant-numeric: tabular-nums; }
    .tv-meters { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 12px; }
    .tv-meter .track { margin-top: 7px; }
    .tv-meter .tags { margin-top: 7px; }
    .tv-fill { background: ${GameLook.bar('green')}; }
    .tv-num { font-variant-numeric: tabular-nums; white-space: nowrap; }
    .tv-num small { font-size: .75rem; color: var(--muted); }
    .tv-acts { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; column-gap: 8px; margin-top: 8px; }
    .tv-act { display: grid; grid-template-columns: subgrid; grid-column: 1 / -1; row-gap: 3px; align-items: center; padding: 5px 0; border-top: 1px solid var(--line); }
    .tv-act .verb { justify-self: start; }
    .tv-main { min-width: 0; }
    .tv-who, .tv-sub { display: block; overflow-wrap: anywhere; }
    .tv-who { ${GameLook.stroke} }
    a.tv-act:hover .tv-who { text-decoration: underline; }
    .tv-sub { font-size: .75rem; color: var(--muted); }
    .tv-val { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; color: var(--go); }
    .tv-val.neg { color: var(--bad); }
    .tv-val small { font-size: .75rem; color: var(--muted); }
    .tv-worth { grid-column: 2 / -1; height: 3px; }
    .tv-more { display: block; padding-top: 5px; border-top: 1px solid var(--line); font-size: .75rem; color: var(--muted); }
    .tv-more:hover { color: var(--text); }
  `;

  const esc = escapeHtml;
  const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
  const money = (n, dp = 3) => `${n < 0 ? '−' : '+'}₿${Math.abs(n).toFixed(dp)}`;
  const productName = (code, fallback) => ITEMS[code]?.name || fallback || code;

  const tag = (text, tone = '') => `<span class="tag${tone ? ` ${tone}` : ''}">${text}</span>`;
  const more = ({ n, href }, word, many = `${word}s`) => n > 0 ? `<a class="tv-more" href="${Dock.site}${href}" target="_blank" rel="noopener">${plural(n, `more ${word}`, `more ${many}`)} ↗</a>` : '';
  const section = (title, meta, rows, tail = '') => !rows && !tail ? '' : `<section class="sec">
      <div class="sec-head tv-head"><h3>${title}</h3><span class="grow"></span>${meta}</div>
      <div class="tv-acts">${rows}</div>${tail}</section>`;

  // Someone away, until they are back.
  function awayTag(away) {
    const x = EmployeeSummaryCard.awayText(away);
    return x ? ` <span class="tag warn" title="${esc(x.title)}">${x.text}</span>` : '';
  }

  // A row: the verb to act on, who or what it is about, a line under it, and what it is worth
  // (a day, or in production points), with a bar for its share of the group's best.
  // `people`: who it is about one by one, each with their own `away`.
  function act({ verb, tone = 'go', who, away = null, people = [{ name: who, away }], sub = '', title = '', href, perDay = null, pp = null }, best = 0) {
    const value = perDay != null ? `<span class="tv-val${perDay < 0 ? ' neg' : ''}">${money(perDay)}<small> a day</small></span>`
      : pp != null ? `<span class="tv-val${pp < 0 ? ' neg' : ''}">${pp < 0 ? '−' : '+'}${Math.abs(pp).toFixed(1)}<small> PP</small></span>` : '';
    const worth = perDay != null && best > 0 ? `<span class="track tv-worth" aria-hidden="true"><b class="tv-fill" style="width:${(Math.max(0, perDay) / best * 100).toFixed(1)}%"></b></span>` : '';
    const inner = `<b class="verb ${tone}">${esc(verb)}</b><span class="tv-main"><span class="tv-who">${people.map((x, i) => (!i ? '' : i < people.length - 1 ? ', ' : ' and ') + esc(x.name) + awayTag(x.away)).join('')}</span>${sub ? `<span class="tv-sub">${esc(sub)}</span>` : ''}</span>${value}${worth}`;
    return `<a class="tv-act" href="${Dock.site}${href}" target="_blank" rel="noopener"${title ? ` title="${esc(title)}"` : ''}>${inner}</a>`;
  }
  const bestOf = rows => Math.max(0, ...rows.map(r => r.perDay ?? 0));

  const nowRow = a => a.kind === 'hand' ? { verb: 'Pick card', who: a.name, away: a.away, sub: `${a.detail} · ${a.company}`, href: a.href }
    : a.kind === 'move' ? { verb: 'Move', who: a.name, away: a.away, sub: `to ${a.to}`, title: `Instead of ${a.detail} them`, href: a.href }
    : { verb: 'Fire', tone: 'stop', who: a.name, away: a.away, sub: a.company, title: a.detail, href: a.href };

  function spendRow(a, best) {
    if (a.kind === 'self') return act({ verb: 'Self-work', tone: 'hold', who: a.company, sub: `${plural(a.times, 'time')} · ${a.energy} energy`, href: a.href });
    const worth = a.perDay != null ? { perDay: a.perDay } : { pp: a.pp };
    return act(a.kind === 'hire' ? { verb: 'Recruit', who: a.company, sub: a.detail, href: a.href, ...worth }
      : a.kind === 'train' ? { verb: 'Train', who: a.name, away: a.away, sub: `${a.company} · ${a.detail}`, href: a.href, ...worth }
      : { verb: 'Replace', who: a.name, away: a.away, sub: a.company, title: a.detail, href: a.href, ...worth }, best);
  }

  // A planner's step by the company it turns on or off, else by its first
  // part; the parts that go with it are counted under it.
  const PART = { move: 'Move', swap: 'Swap', switch: 'Switch', give: 'Give tool', remove: 'Remove tool' };
  // A step's part: the verb, who or what it is about, and where to or how.
  const partOf = p => p.kind === 'run' ? { verb: p.disable ? 'Disable' : 'Enable', who: p.disable || p.enable, more: p.disable && p.enable ? `then enable ${p.enable}` : '' }
    : { verb: PART[p.kind], who: p.who, more: p.swaps || (p.kind === 'move' ? `to ${p.to}` : p.kind === 'switch' ? `to ${productName(p.product, p.to)}` : p.tool || '') };
  const partText = p => { const { verb, who, more } = partOf(p); return `${verb} ${who}${!more ? '' : p.swaps ? ` (${more})` : p.tool ? `: ${more}` : p.kind === 'run' ? `, ${more}` : ` ${more}`}`; };
  function stepRow(x, best) {
    const p = x.parts.find(part => part.kind === 'run') || x.parts[0], rest = x.parts.filter(part => part !== p);
    const { verb, who, more: where } = partOf(p);
    return act({ verb, who, people: p.people, sub: [where, rest.length ? `with ${plural(rest.length, 'more change')}` : ''].filter(Boolean).join(' · '),
      title: x.parts.map(partText).join(', then '), href: x.href, perDay: x.perDay }, best);
  }

  const checkRow = a => a.kind === 'disabled' ? { verb: 'Disabled', tone: 'mind', who: a.companies === 1 ? a.company : plural(a.companies, 'company', 'companies'),
      sub: `${plural(a.idle, 'employee')} idle${a.enabling ? ` · planner enables ${a.companies === 1 ? 'it' : a.enabling}` : ''}${a.moving ? ` · planner moves ${a.moving === a.idle ? 'all' : a.moving} out` : ''}`, href: a.href }
    : a.kind === 'nohire' ? { verb: "Don't hire", tone: 'mind', who: a.company, sub: 'A hire would lose money', href: a.href }
    : { verb: a.to ? 'Move' : 'Check', tone: 'mind', who: a.name, away: a.away, sub: a.to ? `to ${a.to} · ${a.why}` : `${a.why} · ${a.company}`, href: a.href };

  function gainSection({ gain }) {
    const head = `<div class="sec-head tv-head"><h3>Profit to gain</h3><span class="grow"></span>${gain.earning == null ? '' : tag(`Earning ₿${gain.earning.toFixed(2)} a day`)}</div>`;
    if (!gain.priced) return `<section class="sec">${head}<div class="tv-figure flat"><b>No prices</b></div></section>`;
    if (!gain.total) return `<section class="sec">${head}<div class="tv-figure flat"><b>${gain.waiting ? 'Working it out' : 'Nothing to gain now'}</b></div></section>`;
    const { sources, total } = gain;
    return `<section class="sec">${head}
      <div class="tv-figure"><b>${money(total, 2)}</b><span>a day</span></div>
      <div class="track tv-split" aria-hidden="true">${sources.map(x => `<i class="${SOURCE[x.key]}" style="flex:${(x.value / total).toFixed(4)}"></i>`).join('')}</div>
      <div class="tv-keys">${sources.map(x => `<a class="tv-key" href="${Dock.site}${x.href}" target="_blank" rel="noopener"><i class="${SOURCE[x.key]}"></i>${x.label} <b>${money(x.value, 2)}</b></a>`).join('')}</div>
    </section>`;
  }

  function meterSection({ energy, trained }) {
    const fill = (share, tone = '') => `<b class="tv-fill${tone ? ` ${tone}` : ''}" style="width:${(share ?? 0).toFixed(1)}%"></b>`;
    const meter = (label, value, bar, tags) => `<div class="tv-meter"><div class="sec-head"><h3>${label}</h3><span class="grow"></span><span class="tv-num">${value}</span></div>
      <div class="track" aria-hidden="true">${bar}</div><div class="tags">${tags}</div></div>`;
    const lower = text => esc(text.replace(/^./, ch => ch.toLowerCase()));
    return `<section class="sec tv-meters">
      ${!energy ? meter('Energy', '–', '', tag('Unavailable'))
        : meter('Energy', `${energy.value}${energy.max ? `<small> / ${energy.max}</small>` : ''}`, fill(energy.share),
          (energy.actions > 0 ? tag(plural(energy.actions, 'action'), 'up') : energy.tenIn != null ? tag(`10 more in ${esc(formatDuration(energy.tenIn))}`) : '') + tag(lower(energy.full)))}
      ${!trained ? meter('Trained today', '–', '', tag('No trainings left'))
        : meter('Trained today', `${trained.done}<small> / ${trained.of}</small>`, fill(trained.share) + fill(trained.handsShare, 'amber'),
          (trained.hands ? tag(`${plural(trained.hands, 'hand')} waiting`, 'warn') : '') + tag(`Resets in ${esc(formatDuration(trained.untilReset))}`))}
    </section>`;
  }

  /** The summary as HTML. `steps`: the guide's list as HTML, in place of the rows it takes in: all but what to check. */
  function card(summary, steps = '') {
    const c = EmployeeSummaryCard.of(summary);
    if (!c.employees) return '<p class="note">No employees. Hire into one of your companies to start training.</p>';
    const spendBest = bestOf(c.spend.rows), planBest = bestOf(c.plan.rows);
    const covers = (!c.spend.covers ? '' : c.spend.covers.actions > 0 ? tag(`Energy for ${c.spend.covers.actions} of ${c.spend.covers.of}`, 'up') : tag('No energy yet'))
      // Each Recruiter at work scouts one hand a day; the game's own words.
      + (c.scouts.perDay ? tag(c.scouts.left ? `${c.scouts.left}/${c.scouts.perDay} scouts left today` : 'No scout left today') : '');
    const planMeta = !c.plan.steps ? ''
      : tag(plural(c.plan.steps, 'step')) + (c.plan.fewer ? tag(`${c.plan.fewer.on} of ${c.plan.fewer.today} companies`) : '') + (c.plan.fewer?.cost ? tag(`Costs ₿${c.plan.fewer.cost.toFixed(2)} a day`, 'warn') : tag(`${money(c.plan.gain, 2)} over ${c.plan.horizon === 'career' ? 'careers' : plural(c.plan.days, 'day')}${c.plan.cancelled ? ', cut short' : ''}`, 'up'));
    const list = (steps || section('Do now', '', c.now.rows.map(a => act(nowRow(a))).join(''), more(c.now.more, 'to do now', 'to do now'))
      + section('Spend energy', covers, c.spend.rows.map(a => spendRow(a, spendBest)).join(''), more(c.spend.more, 'action'))
      + section('Assignments', planMeta, c.plan.rows.map(x => stepRow(x, planBest)).join(''), more(c.plan.more, 'step')))
      + section('Check', '', c.check.rows.map(a => act(checkRow(a))).join(''), more(c.check.more, 'to check', 'to check'));
    return (steps ? '' : gainSection(c) + meterSection(c)) + (list || (c.plan.running ? '' : '<p class="note">Nothing to do right now.</p>')) + (steps ? gainSection(c) + meterSection(c) : '');
  }

  return { card, CSS };
})();
