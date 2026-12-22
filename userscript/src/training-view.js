/*
 *  EMPLOYEE TRAINING, IN THE GAME
 *  The Dashboard's Employee Training card beside the game's company pages:
 *  the profit there is to gain and where it comes from, energy and today's
 *  trainings as meters, and Next actions with the planner's steps, each a
 *  link to the full tool. It is the site's own summary
 *  (EmployeeSummary), laid out by the card both share
 *  (EmployeeSummaryCard).
 *
 *  The game's page has no employee model, so this view only fetches, as
 *  the site's Employee Training does (EmployeeTeam, through the tools'
 *  server, for the player the game says is playing), and the model worker
 *  makes the summary of what was fetched (ModelWorker.summary). Nothing is
 *  fetched or worked out until the view is shown. While a newer summary is
 *  worked out, the last whole one stays on screen.
 */
const TrainingView = (() => {
  const Card = EmployeeSummaryCard;
  // A summary older than this is read again when the view is next shown.
  const STALE_MS = 10 * 60 * 1000;
  // What is done, in order, to have a summary: reading, then the worker's passes (the summary's `pending`).
  const STAGES = ['player', 'companies', 'employees', 'plan', 'values', 'keep'];
  const STAGE_TEXT = { player: 'Finding you', companies: 'Reading your companies', employees: 'Reading your employees',
                       plan: 'Planning assignments', values: 'Valuing trainings', keep: 'Checking who to keep' };
  const SOURCE = { asg: 'green', train: 'amber', hire: 'gray' };
  const CSS = `
    .tv-bar { display: flex; align-items: center; gap: 8px; min-height: 22px; padding: 0 4px; font-size: .75rem; color: var(--muted); }
    .tv-bar button { margin-left: auto; padding: 0 8px; }
    .tv-steps { display: flex; gap: 3px; padding: 0 4px; }
    .tv-steps i { flex: 1; height: 6px; border-radius: 99px; background: rgb(0 0 0 / .5); overflow: hidden; }
    .tv-steps i.done { background: ${GameLook.bar('green')}; }
    .tv-steps i.on b { display: block; width: 45%; height: 100%; border-radius: 99px; background: ${GameLook.bar('green')}; animation: tv-slide 1s ease-in-out infinite alternate; }
    @keyframes tv-slide { from { transform: translateX(0); } to { transform: translateX(122%); } }
    @media (prefers-reduced-motion: reduce) { .tv-steps i.on b { animation: none; width: 100%; opacity: .5; } }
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
  const clock = (at) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const productName = (code, fallback) => ITEMS[code]?.name || fallback || code;

  let el = null, visible = false, loadToken = 0, error = '';
  // The last whole summary with whose it is and when it was read, and the one being worked out.
  let whole = null, coming = null;
  // Whose summary is on screen, being read or failed to read.
  let asked = null;
  // While reading or working out: { stage, note }.
  let busy = null;
  // How long the last summary took, in milliseconds: reading, then until the planner's steps, then until whole.
  let timing = null;

  // --- Reading and working out ---

  // What Employee Training reads about the player, as its own loading does, with nothing beside it.
  async function read(username, step) {
    const user = await EmployeeTeam.player(username, step);
    const companies = await EmployeeTeam.companies(user, step);
    // The tool history is kept between visits with the extension, not in the
    // game's storage; the model worker says which items are tools.
    const key = `tr-tool-log-v1:${user._id}`;
    let saved = null;
    try { saved = JSON.parse(Bridge.get(key, null) || 'null'); } catch { /* unreadable: start again */ }
    const list = 'transaction.getPaginatedTransactions';
    const tools = EmployeeTeam.readToolLog({ saved, toolCodes: ModelWorker.toolCodes,
      fetchPage: (input, { retry = true } = {}) => trpc(list, { userId: user._id, limit: 100, ...input }, { retry }),
      // A first read in time slices: one batch a round, no retries (a failed round reads page by page instead).
      fetchPages: inputs => trpcMany(list, inputs.map(input => ({ userId: user._id, ...input })), { retry: false }),
      save: state => { try { Bridge.set(key, JSON.stringify(state)); } catch { /* storage blocked */ } },
    }).then(({ rows, complete, error, sliceError }) => {
      if (sliceError) console.warn('[irish-tools] tool history read page by page after a sliced read failed', sliceError);
      if (error) console.warn('[irish-tools] tool history stopped part-way', error);
      return { rows, complete };
    }).catch(e => { console.warn('[irish-tools] tool history failed', e); return null; });
    const staff = await EmployeeTeam.staff(companies, step);
    const incomeTax = await EmployeeTeam.incomeTaxes(user, staff.regions);
    return { user, homeIncomeTax: incomeTax[user.country], companies: EmployeeTeam.entries(companies, staff, incomeTax), tools: await tools };
  }

  async function load() {
    const token = ++loadToken, began = performance.now(), mine = () => token === loadToken;
    const at = (stage, note = '') => { if (mine()) { busy = { stage, note }; render(); } };
    const username = asked = Player.me().username;
    error = '';
    coming = null;
    if (whole?.username !== username) whole = null;
    at('player');
    try {
      const step = (n, state, info) => { if (state === 'active') at(STAGES[n - 1], info?.count || ''); };
      // The worker starts while the player is looked up: it holds the tables the rest is fetched with.
      const tables = await ModelWorker.tables();
      const [team, market] = await Promise.all([read(username, step), EmployeeTeam.market({ sample: tables.priceSample })]);
      if (!mine()) return;
      const readAt = Date.now(), readMs = performance.now() - began;
      let planned = null;
      at('plan');
      // The hands rerolled today make the next reroll dearer.
      const last = await ModelWorker.summary({ team, market, rerolls: HireMarks.rerollsToday() }, {
        onProgress: p => at('plan', p.round ? `round ${p.round}` : ''),
        onUpdate: s => {
          if (!mine()) return;
          if (s.pending !== 'plan') planned ??= performance.now() - began;
          coming = { summary: s, at: readAt, username };
          at(s.pending || 'keep');
        },
      });
      if (!mine()) return;
      whole = { summary: last, at: readAt, username };
      timing = { read: readMs, planned: planned ?? performance.now() - began, whole: performance.now() - began };
    } catch (e) {
      if (!mine()) return;
      error = e.message || String(e);
    }
    coming = null;
    busy = null;
    render();
  }

  // --- Drawing ---

  const tag = (text, tone = '') => `<span class="tag${tone ? ` ${tone}` : ''}">${text}</span>`;
  const more = ({ n, href }, word, many = `${word}s`) => n > 0 ? `<a class="tv-more" href="${Dock.site}${href}" target="_blank" rel="noopener">${plural(n, `more ${word}`, `more ${many}`)} ↗</a>` : '';
  const section = (title, meta, rows, tail = '') => !rows && !tail ? '' : `<section class="sec">
      <div class="sec-head tv-head"><h3>${title}</h3><span class="grow"></span>${meta}</div>
      <div class="tv-acts">${rows}</div>${tail}</section>`;

  // A row: the verb to act on, who or what it is about, a line under it, and what it is worth
  // (a day, or in production points), with a bar for its share of the group's best.
  function act({ verb, tone = 'go', who, sub = '', title = '', href, perDay = null, pp = null }, best = 0) {
    const value = perDay != null ? `<span class="tv-val${perDay < 0 ? ' neg' : ''}">${money(perDay)}<small> a day</small></span>`
      : pp != null ? `<span class="tv-val${pp < 0 ? ' neg' : ''}">${pp < 0 ? '−' : '+'}${Math.abs(pp).toFixed(1)}<small> PP</small></span>` : '';
    const worth = perDay != null && best > 0 ? `<span class="track tv-worth" aria-hidden="true"><b class="tv-fill" style="width:${(Math.max(0, perDay) / best * 100).toFixed(1)}%"></b></span>` : '';
    const inner = `<b class="verb ${tone}">${esc(verb)}</b><span class="tv-main"><span class="tv-who">${esc(who)}</span>${sub ? `<span class="tv-sub">${esc(sub)}</span>` : ''}</span>${value}${worth}`;
    return `<a class="tv-act" href="${Dock.site}${href}" target="_blank" rel="noopener"${title ? ` title="${esc(title)}"` : ''}>${inner}</a>`;
  }
  const bestOf = rows => Math.max(0, ...rows.map(r => r.perDay ?? 0));

  const nowRow = a => a.kind === 'hand' ? { verb: 'Pick card', who: a.name, sub: `${a.detail} · ${a.company}`, href: a.href }
    : a.kind === 'move' ? { verb: 'Move', who: a.name, sub: `to ${a.to}`, title: `Instead of ${a.detail} them`, href: a.href }
    : { verb: 'Fire', tone: 'stop', who: a.name, sub: a.company, title: a.detail, href: a.href };

  function spendRow(a, best) {
    if (a.kind === 'self') return act({ verb: 'Self-work', tone: 'hold', who: a.company, sub: `${plural(a.times, 'time')} · ${a.energy} energy`, href: a.href });
    const worth = a.perDay != null ? { perDay: a.perDay } : { pp: a.pp };
    return act(a.kind === 'hire' ? { verb: 'Recruit', who: a.company, sub: a.detail, href: a.href, ...worth }
      : a.kind === 'train' ? { verb: 'Train', who: a.name, sub: `${a.company} · ${a.detail}`, href: a.href, ...worth }
      : { verb: 'Replace', who: a.name, sub: a.company, title: a.detail, href: a.href, ...worth }, best);
  }

  // A planner's step by its first part; the parts that go with it are counted under it.
  const PART = { move: 'Move', swap: 'Swap', switch: 'Switch', give: 'Give tool', remove: 'Remove tool' };
  const partText = p => `${PART[p.kind]} ${p.who}${p.kind === 'move' ? ` to ${p.to}` : p.kind === 'switch' ? ` to ${productName(p.product, p.to)}` : p.tool ? `: ${p.tool}` : ''}`;
  function stepRow(x, best) {
    const [p, ...rest] = x.parts;
    const where = p.kind === 'move' ? `to ${p.to}` : p.kind === 'switch' ? `to ${productName(p.product, p.to)}` : p.tool || '';
    return act({ verb: PART[p.kind], who: p.who, sub: [where, rest.length ? `with ${plural(rest.length, 'more change')}` : ''].filter(Boolean).join(' · '),
      title: x.parts.map(partText).join(', then '), href: x.href, perDay: x.perDay }, best);
  }

  const checkRow = a => a.kind === 'disabled' ? { verb: 'Disabled', tone: 'mind', who: a.companies === 1 ? a.company : plural(a.companies, 'company', 'companies'),
      sub: `${plural(a.idle, 'employee')} idle${a.moving ? ` · planner moves ${a.moving === a.idle ? 'all' : a.moving} out` : ''}`, href: a.href }
    : a.kind === 'nohire' ? { verb: "Don't hire", tone: 'mind', who: a.company, sub: 'A hire would lose money', href: a.href }
    : { verb: a.to ? 'Move' : 'Check', tone: 'mind', who: a.name, sub: a.to ? `to ${a.to} · ${a.why}` : `${a.why} · ${a.company}`, href: a.href };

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

  function card(summary) {
    const c = Card.of(summary);
    if (!c.employees) return '<p class="note">No employees. Hire into one of your companies to start training.</p>';
    const spendBest = bestOf(c.spend.rows), planBest = bestOf(c.plan.rows);
    const covers = (!c.spend.covers ? '' : c.spend.covers.actions > 0 ? tag(`Energy for ${c.spend.covers.actions} of ${c.spend.covers.of}`, 'up') : tag('No energy yet'))
      // Each Recruiter at work scouts one hand a day; the game's own words.
      + (c.scouts.perDay ? tag(c.scouts.left ? `${c.scouts.left}/${c.scouts.perDay} scouts left today` : 'No scout left today') : '');
    const planMeta = !c.plan.steps ? ''
      : tag(plural(c.plan.steps, 'step')) + tag(`${money(c.plan.gain, 2)} over ${c.plan.horizon === 'career' ? 'careers' : plural(c.plan.days, 'day')}${c.plan.cancelled ? ', cut short' : ''}`, 'up');
    const list = section('Do now', '', c.now.rows.map(a => act(nowRow(a))).join(''), more(c.now.more, 'to do now', 'to do now'))
      + section('Spend energy', covers, c.spend.rows.map(a => spendRow(a, spendBest)).join(''), more(c.spend.more, 'action'))
      + section('Assignments', planMeta, c.plan.rows.map(x => stepRow(x, planBest)).join(''), more(c.plan.more, 'step'))
      + section('Check', '', c.check.rows.map(a => act(checkRow(a))).join(''), more(c.check.more, 'to check', 'to check'));
    return gainSection(c) + meterSection(c) + (list || (c.plan.running ? '' : '<p class="note">Nothing to do right now.</p>'));
  }

  function render() {
    if (!el || !visible) return;
    const who = Player.gate();
    if (who.wait) { el.innerHTML = '<p class="note">Waiting for the game to load your profile. Reload the page if this stays.</p>'; return; }
    if (!who.ok) { el.innerHTML = `<p class="note">${esc(who.message)}</p>`; return; }
    // The player the game says is playing may be another than the one kept from an earlier page.
    if (asked !== Player.me().username || (!whole && !busy && !error)) { load(); return; }
    // The last whole summary stays until the newer one is whole; with none yet, the one being worked out shows as it grows.
    const shown = whole || coming;
    const stage = busy ? STAGES.indexOf(busy.stage) : -1;
    const steps = busy ? `<div class="tv-steps" role="progressbar" aria-valuemin="0" aria-valuemax="${STAGES.length}" aria-valuenow="${stage}" aria-valuetext="${esc(STAGE_TEXT[busy.stage])}">${
      STAGES.map((_, i) => `<i class="${i < stage ? 'done' : i === stage ? 'on' : ''}">${i === stage ? '<b></b>' : ''}</i>`).join('')}</div>` : '';
    const status = busy ? `${STAGE_TEXT[busy.stage]}${busy.note ? ` · ${esc(busy.note)}` : ''}…` : error ? `<span class="warn">${esc(error)}</span>` : `Read at ${clock(whole.at)}`;
    el.innerHTML = `<div class="tv-bar"><span role="status">${status}</span>
        <button type="button" class="key" data-refresh ${busy ? 'disabled' : ''} title="Read your employees again">${error && !shown ? 'Try again' : '↻'}</button></div>
      ${steps}${shown ? card(shown.summary) : ''}`;
  }

  // The view waits for the game to load the player, and follows who they are.
  GameData.onChange(names => { if (names.includes('user.getMe')) render(); });

  return {
    name: 'training', title: 'Employee Training', css: CSS,
    // The full tool, for the player the game says is playing.
    get href() { return `#training${Player.me()?.username ? `?u=${encodeURIComponent(Player.me().username)}` : ''}`; },
    mount(node) {
      el = node;
      el.addEventListener('click', e => { if (e.target.closest('[data-refresh]') && !busy) load(); });
    },
    shown() {
      visible = true;
      if (whole && !busy && Player.gate().ok && Date.now() - whole.at > STALE_MS) load();
      else render();
    },
    hidden() { visible = false; },
    /** When the employees of the player playing were last read for a whole summary, or null. */
    readAt: () => whole && whole.username === Player.me()?.username ? whole.at : null,
    /** Reads the employees (and works out the summary) unless that is under way or fresh: for the hire marks. */
    ensure() {
      if (busy || !Player.gate().ok) return;
      if (!whole || whole.username !== Player.me().username || Date.now() - whole.at > STALE_MS) load();
    },
    /** How long the last summary took to read, to plan and to finish, in words; for the diagnostics. */
    timing: () => !timing ? 'not worked out on this page yet'
      : `read in ${(timing.read / 1000).toFixed(1)} s, planned ${((timing.planned - timing.read) / 1000).toFixed(1)} s after, whole ${((timing.whole - timing.read) / 1000).toFixed(1)} s after reading`,
  };
})();
