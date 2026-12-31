/*
 *  DAMAGE RANGES, IN A BATTLE AND A MILITARY UNIT
 *  How much everyone in a battle could still do: the two sides added up
 *  over the time a round or the whole battle has left, as a chart to read
 *  any moment off, and a bar in each fighter's row for right now. Each
 *  figure goes from what they wear, through the gear they own, to all
 *  their coins put into gear.
 *
 *  It takes everyone's record and gear to tell, so nothing is read or
 *  shown until the button is pressed. The figures are DamageOutlook's, the
 *  gear is read by DamageView, and whoever draws the rows says who is in
 *  the battle and in the rows.
 */
const DamageRanges = (() => {
  // Players read in one request, and requests at once.
  const TOGETHER = 100, LINES = 3;
  // The strongest, whose own pieces are looked up in their gear transactions.
  const LOOKED_UP = 40;
  // How long the sides' figures stand before time has moved them, and how long the page is held up at a time.
  const STANDS = 3 * 60_000, SLICE = 12;
  // How near the end of a debuff has to be for a row to count holding until it.
  const NEARLY_OVER = 3 * 3_600_000;
  // A step that adds less than this isn't worth a figure of its own.
  const WORTH = 1.05;
  const GEAR = [['worn', 'wearing'], ['owned', 'gear they own'], ['most', 'all their cash too']];

  const esc = escapeHtml, short = DamageRules.short, HOUR = DamageRules.HOUR;
  const FILL = { worn: '#F0A35E', owned: '#B0672E', most: 'repeating-linear-gradient(135deg,#6F4522 0 3px,#0D1416 3px 5px)' };
  const SIDE = ['#5B93D6', '#D9785F'];
  const CSS = `
    :host { ${GameLook.vars} display: block; width: min(420px, 100%); margin: 6px auto; flex-shrink: 0; text-align: left; letter-spacing: normal; text-transform: none; }
    * { box-sizing: border-box; }
    .buttons, .periods { display: flex; flex-wrap: wrap; justify-content: center; gap: 4px; }
    button { ${GameLook.badge('gray', true)} display: flex; font-family: inherit; max-width: 100%; padding: 4px 8px; line-height: 1.4; white-space: normal; cursor: pointer; }
    button:disabled { cursor: default; }
    button:focus-visible { outline: 2px solid var(--focus); outline-offset: 1px; }
    .periods button[aria-pressed="true"] { ${GameLook.badge('green', true)} display: flex; padding: 4px 8px; line-height: 1.4; }
    .box { margin-top: 6px; padding: 8px 10px; background: var(--card); border: 1px solid var(--line); border-radius: 6px; color: var(--text); font-size: 12px; line-height: 1.35;
      font-weight: var(--app-font-weight, 600); font-variant-numeric: tabular-nums; }
    .key { display: flex; flex-wrap: wrap; gap: 4px; margin: 7px 0; }
    .key button { align-items: center; padding: 3px 7px; font-size: 11px; background: none; border: 1px solid transparent; color: var(--muted); }
    .key button[aria-pressed="true"] { border-color: var(--faint); background: var(--field); color: #E4EEF0; }
    .key i, .name i { display: inline-block; flex: none; width: 9px; height: 9px; margin-right: 5px; border-radius: 2px; }
    .worn { background: ${FILL.worn}; } .owned { background: ${FILL.owned}; } .most { background: ${FILL.most}; }
    .two { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 0 12px; }
    .two > .left { text-align: right; }
    .when { display: flex; justify-content: space-between; gap: 8px; color: #E4EEF0; }
    .when span { color: var(--muted); }
    .big { font-size: 22px; line-height: 1.2; color: #E4EEF0; }
    .under, .note { font-size: 11px; color: var(--muted); }
    .bar { display: flex; gap: 1px; height: 7px; background: var(--field); border-radius: 0 3px 3px 0; overflow: hidden; }
    .left .bar { flex-direction: row-reverse; border-radius: 3px 0 0 3px; }
    .bar i { flex: none; height: 100%; }
    .total .bar { height: 10px; margin: 4px 0 3px; }
    .total { padding: 5px 0 8px; }
    .plot { position: relative; height: 104px; margin: 0 2px; }
    .plot svg, .leaving svg { position: absolute; inset: 0; width: 100%; height: 100%; overflow: visible; }
    .plot path, .plot line { vector-effect: non-scaling-stroke; fill: none; }
    .grid { stroke: var(--line); stroke-width: 1; } .refill { stroke: var(--field); stroke-width: 1; }
    .ends { stroke: var(--muted); stroke-width: 1; stroke-dasharray: 3 3; } .picked { stroke: #E4EEF0; stroke-width: 1; }
    .line { stroke-width: 2; stroke-linejoin: round; }
    .plot b { position: absolute; left: 0; padding-right: 3px; font-size: 10px; font-weight: inherit; line-height: 1; color: var(--muted); background: var(--card); }
    .dot { position: absolute; width: 10px; height: 10px; margin: -5px; border: 2px solid var(--card); border-radius: 50%; }
    input { position: absolute; inset: 0 -10px; width: calc(100% + 20px); height: 100%; margin: 0; opacity: 0; cursor: ew-resize; touch-action: pan-y; }
    input::-webkit-slider-thumb { width: 20px; height: 104px; } input::-moz-range-thumb { width: 20px; height: 104px; border: 0; }
    .plot:has(input:focus-visible) { outline: 2px solid var(--focus); outline-offset: 3px; border-radius: 2px; }
    .axis { position: relative; height: 15px; margin: 3px 2px 0; font-size: 10px; color: var(--muted); }
    .axis span { position: absolute; transform: translateX(-50%); }
    .leaving { position: relative; height: 18px; margin: 2px 2px 0; }
    .one { padding: 4px 0; border-top: 1px solid var(--line); min-width: 0; }
    .who { display: flex; justify-content: space-between; gap: 6px; margin-bottom: 2px; color: #E4EEF0; }
    .who span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .left .who { flex-direction: row-reverse; }
    .tops { margin-top: 7px; }
    .note { padding-top: 6px; border-top: 1px solid var(--line); }
    .caption { padding: 2px 0; font-size: 11px; color: var(--muted); }
  `;

  const parts = (r) => [['worn', r.worn], ['owned', r.owned - r.worn], ['most', r.most - r.owned]];
  const wide = (x, scale) => `${Math.max(0, x / scale * 100).toFixed(2)}%`;
  const times = (r, x) => ({ worn: r.worn * x, owned: r.owned * x, most: r.most * x });
  const span = (r) => r.most > r.worn * WORTH ? `${short(r.worn)}–${short(r.most)}` : short(r.worn);

  /**
   * A row's range in words, from one of show()'s: { text: '14k–54k', or
   * 'spent' when not a hit is left; said: the same in full, for a screen
   * reader; pill: whether one still to be taken is counted }. When a debuff
   * is nearly over, the text is the most they can do now and by holding until
   * its end, with the pill they can take then: '54k → 1.8M'.
   */
  function words(r, now = Date.now()) {
    const holds = r.later && r.ends - now <= NEARLY_OVER;
    if (!r.most && !holds) return { text: 'spent', said: 'No damage left', pill: false };
    const said = `Can still do ${short(r.worn)} damage in what they wear, ${short(r.owned)} in the gear they own${r.cash ? `, ${short(r.most)} with all their ₿${count(r.cash)} put into gear` : ''}`;
    return { text: holds ? `${short(r.most)} → ${short(r.later.most)}` : span(r), said: said + (holds ? `; ${span(r.later)} once the debuff ends` : ''), pill: !!holds || r.pill };
  }

  /** A row's thin bar and the figure that goes under it, as elements, and whether a pill still to be taken is counted. */
  function mark(r) {
    const { text, said, pill } = words(r), bar = document.createElement('span'), figure = document.createElement('span');
    bar.style.cssText = 'display:flex;gap:1px;height:3px;border-radius:0 2px 2px 0;overflow:hidden;background:' + GameLook.colour.field;
    bar.setAttribute('aria-hidden', 'true');
    for (const [part, x] of parts(r)) {
      const fill = document.createElement('span');
      fill.style.cssText = `flex:none;height:100%;width:${wide(x, r.scale)};background:${FILL[part]}`;
      bar.append(fill);
    }
    figure.style.cssText = `overflow:hidden;text-overflow:ellipsis;color:${text === 'spent' ? GameLook.colour.muted : '#E4EEF0'};${GameLook.stroke}`;
    figure.setAttribute('role', 'img');
    figure.setAttribute('aria-label', said + (pill ? ', with a pill' : ''));
    figure.textContent = text;
    return { bar, figure, pill };
  }

  const bar = (r, scale) => `<div class="bar" aria-hidden="true">${parts(r).map(([part, x]) => `<i class="${part}" style="width:${wide(x, scale)}"></i>`).join('')}</div>`;

  /**
   * The sides over a period, out of its fighters (each { name, side, bonus,
   * points: { worn, owned and most, at each of `at` }, out (when they leave
   * their debuff, or null) }): [{ name, list, sums (each kind of gear's, at
   * each time), out (how many have left their debuff by then) }].
   */
  function addUp(sides, fighters, at) {
    return sides.map(({ key, name }) => {
      const list = fighters.filter(p => p.side === key), sums = {};
      for (const [gear] of GEAR) sums[gear] = at.map((_, i) => list.reduce((t, p) => t + p.points[gear][i] * p.bonus, 0));
      return { name, list, sums, out: at.map(t => list.reduce((n, p) => n + (p.out !== null && p.out <= t), 0)) };
    });
  }
  // The later of two times on the chart is as good when they are as near.
  const nearest = (at, t) => at.reduce((best, x, i) => Math.abs(x - t) <= Math.abs(at[best] - t) ? i : best, 0);

  const PERIOD = { round: 'This round', next: 'Next round', battle: 'Whole battle', hours: 'Next 12 hours' };
  const other = (side) => side === 'attacker' ? 'Defenders' : 'Attackers', named = (side) => side === 'attacker' ? 'Attackers' : 'Defenders';

  // What the period is, in a line: when it ends and what that rests on.
  function caption({ period, leader, gap }) {
    const ahead = leader && `${named(leader)} ahead by ${short(gap)}`;
    if (period.key === 'round') return leader ? `${ahead}. Round ends ${Figures.time(period.end)} if they stay ahead${period.to > period.end ? `, ${Figures.time(period.to)} if ${other(leader)} take over` : ''}` : `Level. Round ends ${Figures.time(period.end)} at the soonest`;
    if (period.key === 'next') return `${period.turned && leader ? `If ${other(leader)} turn this round. ` : ''}Holding back until it starts at ${Figures.time(period.from)}`;
    return period.marks.length ? `Round ends ${period.marks.map(t => Figures.time(t)).join(', ')}${period.turned && leader ? `, if ${other(leader)} turn this one` : ''}` : '';
  }

  /** The chart of a period: a side's most damage by each time, with the time picked. */
  function plot({ period, at, sides, index, gear }) {
    const from = at[0], long = Math.max(1, at.at(-1) - from), x = (t) => ((t - from) / long * 100).toFixed(2);
    const top = Math.max(1, ...sides.flatMap(s => s.sums[gear])), y = (v) => (100 - v / top * 100).toFixed(2);
    const refills = [];
    for (let t = (Math.floor(from / HOUR) + 1) * HOUR; t <= at.at(-1); t += HOUR) refills.push(t);
    const upright = (t, cls) => `<line class="${cls}" x1="${x(t)}" x2="${x(t)}" y1="0" y2="100"/>`;
    const ends = [...new Set([...period.marks, period.end])].filter(t => t > from && t < at.at(-1));
    // A side by side pair of columns an hour, for who leaves the debuff in it.
    const hours = [from, ...refills], left = sides.map(s => hours.map((t, i) => s.list.reduce((n, p) => n + (p.out !== null && p.out > t && p.out <= (hours[i + 1] ?? at.at(-1))), 0)));
    const crowd = Math.max(1, ...left.flat()), thick = Math.min(3, 30 / hours.length);
    const every = [1, 2, 3, 4, 6, 12].find(n => refills.length / n <= 6) || 24;
    return {
      chart: `<svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">${refills.map(t => upright(t, 'refill')).join('')}
        ${[0, 50, 100].map(v => `<line class="grid" x1="0" x2="100" y1="${v}" y2="${v}"/>`).join('')}${ends.map(t => upright(t, 'ends')).join('')}
        ${sides.map((s, i) => `<path class="line" stroke="${SIDE[i]}" d="M${at.map((t, n) => `${x(t)} ${y(s.sums[gear][n])}`).join('L')}"/>`).join('')}${upright(at[index], 'picked')}</svg>
        <b style="top:2px">${short(top)}</b><b style="top:calc(50% + 2px)">${short(top / 2)}</b>
        ${sides.map((s, i) => `<span class="dot" style="left:${x(at[index])}%;top:${y(s.sums[gear][index])}%;background:${SIDE[i]}"></span>`).join('')}`,
      axis: refills.filter(t => new Date(t).getHours() % every === 0 && x(t) > 4 && x(t) < 96).map(t => `<span style="left:${x(t)}%">${Figures.time(t)}</span>`).join(''),
      leaving: left.flat().some(Boolean) ? `<div class="caption">Leaving their debuff each hour, ${crowd} at most</div><div class="leaving"><svg viewBox="0 0 100 100" preserveAspectRatio="none" role="img" aria-label="${sides.map((s, i) => `${esc(s.name)}: ${left[i].reduce((a, b) => a + b, 0)}`).join(', ')}">${
        left.map((counts, i) => counts.map((n, h) => n ? `<rect x="${(+x(hours[h]) + 0.3 + i * (thick + 0.4)).toFixed(2)}" width="${thick}" y="${(100 - n / crowd * 100).toFixed(1)}" height="${(n / crowd * 100).toFixed(1)}" fill="${SIDE[i]}"/>` : '').join('')).join('')}</svg></div>` : '',
    };
  }

  /**
   * The panel's pieces as markup, for `m`: { state ('idle', 'reading',
   * 'failed' or 'done'), done and total (players read, and to read), rows
   * ('damage' or 'vitals', what the rows show), model (null until there are
   * figures: { now, period, periods, leader, gap, at, sides (addUp()'s) }),
   * index (which of the times is picked), gear (which kind is), missing (how
   * many of each side could not be read: [{ name, count }]) }.
   */
  function view(m) {
    const button = m.state === 'reading' ? m.total ? `Reading fighters · ${count(m.done)}/${count(m.total)}` : 'Finding everyone…'
      : m.state === 'failed' ? 'The fighters could not be read · Retry'
      : m.state === 'idle' ? 'Check damage left' : 'Damage left ↻';
    const { model, index, gear } = m, sides = model?.sides.filter(s => s.list.length) || [];
    const head = `<div class="buttons"><button type="button" data-do="read"${m.state === 'reading' ? ' disabled' : ''}>${button}</button>${sides.length
      ? `<button type="button" data-do="rows">${m.rows === 'vitals' ? 'Show damage in rows' : 'Show HP and food in rows'}</button>` : ''}</div>`;
    if (!sides.length) return { head };
    const { period, at, now } = model, two = model.sides.length === 2, t = at[index];
    const of = (s) => Object.fromEntries(GEAR.map(([key]) => [key, s.sums[key][index]])), all = model.sides.map(of);
    const widest = Math.max(1, ...all.map(r => r.most)), theirs = (p) => times({ worn: p.points.worn[index], owned: p.points.owned[index], most: p.points.most[index] }, p.bonus);
    const cells = (fn) => model.sides.map((s, i) => `<div class="${two && !i ? 'left' : 'right'}">${fn(s, i)}</div>`).join('');
    const refills = DamageRules.refills(period.from, t);
    const top = two ? model.sides.map(s => s.list.map(p => ({ name: p.name, ...theirs(p) })).filter(r => r[gear] > 0).sort((a, b) => b[gear] - a[gear]).slice(0, 3)) : [], scale = Math.max(1, ...top.flat().map(r => r.most));
    const wait = Math.round((t - now) / 60_000), missing = (m.missing || []).filter(s => s.count);
    return {
      head,
      periods: model.periods.length > 1 ? model.periods.map(p => `<button type="button" data-period="${p.key}" aria-pressed="${p.key === period.key}">${PERIOD[p.key]}</button>`).join('') : '',
      key: GEAR.map(([key, name]) => `<button type="button" data-gear="${key}" aria-pressed="${key === gear}"><i class="${key}"></i>${name}</button>`).join(''),
      totals: `<div class="when"><b>${wait < 1 ? 'Right now' : `By ${Figures.time(t)} · in ${formatDuration(wait * 60_000)}`}</b><span>${refills === 1 ? '1 refill' : `${refills} refills`}</span></div>
        <div class="total${two ? ' two' : ''}">${cells((s, i) => `<div class="name">${two ? `<i style="background:${SIDE[i]}"></i>` : ''}${esc(s.name)} <span class="under">${count(s.list.length)}</span></div><div class="big">${short(all[i][gear])}</div>
        <div class="under">${GEAR.filter(([key]) => key !== gear).map(([key]) => `${short(all[i][key])} ${{ worn: 'worn', owned: 'own gear', most: 'all cash' }[key]}`).join(' · ')}</div>
        ${bar(all[i], widest)}<div class="under">${s.out[index] ? `${count(s.out[index])} out of the debuff by then` : '&nbsp;'}</div>`)}</div>`,
      ...plot({ ...model, index, gear }),
      caption: caption(model),
      said: `${wait < 1 ? 'Right now' : `By ${Figures.time(t)}`}: ${model.sides.map((s, i) => `${s.name} ${short(all[i][gear])}`).join(', ')}`,
      tops: [0, 1, 2].filter(n => top.some(list => list[n])).map(n => `<div class="two">${cells((_, i) => {
        const r = top[i][n];
        return r ? `<div class="one"><div class="who"><span>${esc(r.name)}</span><b>${short(r[gear])}</b></div>${bar(r, scale)}</div>` : '';
      })}</div>`).join(''),
      note: `The most by each time, all food eaten and pills timed for it${two ? ', battle bonuses counted' : ''}. Cash as the game last published it.${missing.length ? ` Not counted: ${missing.map(s => `${count(s.count)} ${s.count === 1 ? s.name.toLowerCase().replace(/s$/, '') : s.name.toLowerCase()}`).join(' and ')}, who could not be read.` : ''}`,
    };
  }

  /**
   * The button and the panel of one page. `sides`: the names of the groups
   * it adds up, by the key each fighter carries. `everyone()` resolves to
   * { sides (all of them, each id with its side), unread (how many more each
   * side has whose names didn't load, by its key) }, `refresh(ids)` reads
   * their records again, `settle()` whatever else the figures need once
   * those are here, and `fighter(id)` gives one: { id, name, fight,
   * country, side, bonus, cash, value (all their gear's) }, or null.
   * `side(id)` is the key of a player's side, their record here or not.
   * `periods()` gives the times to look at (DamageOutlook.periods()'s),
   * `tax(country)` a country's market tax, `redraw()` draws the rows again.
   */
  function create({ sides, everyone, refresh, settle, fighter, side, periods, tax, redraw }) {
    const host = document.createElement('div');
    host.dataset.intel = 'ranges';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>${CSS}</style><div class="in"><div data-part="head"></div><div class="box" hidden><div class="periods" data-part="periods"></div><div class="key" data-part="key"></div>
      <div data-part="totals"></div><div class="plot"><div data-part="chart"></div><input type="range" aria-label="Time" step="60000"></div><div class="axis" data-part="axis" aria-hidden="true"></div>
      <div class="caption" data-part="caption"></div><div data-part="leaving"></div><div class="tops" data-part="tops"></div><div class="note" data-part="note"></div></div></div>`;
    const inside = root.querySelector('.in'), box = root.querySelector('.box'), slider = root.querySelector('input'), drawn = new Map();
    const gears = new Map(), kits = new Map();
    let state = 'idle', done = 0, total = 0, ids = [], unread = {}, goods = null, settings = null, open = true, vitals = false;
    let model = null, picked = 'round', at = null, gear = 'owned', job = 0, shown = 0;
    const tried = new Set();

    async function readGear(some) {
      const [, worn] = await Promise.all([refresh(some), DamageView.wearing(some)]);
      some.forEach((id, i) => { if (worn[i]) gears.set(id, { worn: worn[i], spares: gears.get(id)?.spares || [] }); });
    }
    async function read() {
      if (state === 'reading') return;
      state = 'reading'; done = total = 0;
      draw();
      try {
        settings = DamageView.config() || await trpc('gameConfig.getGameConfig', {}, { retry: true });
        const [found, sold] = await Promise.all([everyone(), DamageView.goods(settings)]);
        unread = found.unread; ids = [...found.sides.keys()]; goods = sold; total = ids.length;
        const groups = Array.from({ length: Math.ceil(total / TOGETHER) }, (_, i) => ids.slice(i * TOGETHER, (i + 1) * TOGETHER));
        let failure = null;
        const line = async () => {
          for (let some; open && (some = groups.shift());) {
            try { await readGear(some); } catch (e) { failure ??= e; }
            done += some.length;
            draw();
          }
        };
        await Promise.all(Array.from({ length: LINES }, line));
        if (!ids.some(ready)) throw failure || new Error('Nobody came back.');
        await settle();
        state = 'done';
      } catch (e) { console.error('[irish-tools]', e); state = 'failed'; }
      if (!open) return;
      redraw();
      if (state !== 'done') return draw();
      await work();
      lookUp();
    }
    // A fighter whose record and gear are here, or null.
    const ready = (id) => { const p = gears.has(id) && fighter(id); return p?.fight ? p : null; };
    // The pieces the strongest hold, in place of what their gear's value would buy.
    async function lookUp() {
      if (!model) return;
      const strongest = model.sides.flatMap(s => s.list).sort((a, b) => b.points.most.at(-1) * b.bonus - a.points.most.at(-1) * a.bonus).slice(0, LOOKED_UP).map(p => p.id);
      await Promise.all(DamageView.gear(strongest, settings, () => open).map((one, i) => one.then(({ worn, spares }) => gears.set(strongest[i], { worn, spares }), () => {})));
      if (open) { work(); redraw(); }
    }

    // What a fighter has to fight in, kept until something of it changes.
    function kitOf(p, until) {
      const has = gears.get(p.id), rate = tax(p.country), had = kits.get(p.id);
      if (had && had.has === has && had.fight === p.fight && had.rate === rate && had.until >= until) return had;
      const made = { has, fight: p.fight, rate, until, points: null, kit: DamageOutlook.kit(p.fight, { ...has, value: p.value, cash: p.cash, tax: rate, goods: goods.priced, config: settings, until }) };
      kits.set(p.id, made);
      return made;
    }
    function pointsOf(p, period, at) {
      const made = kitOf(p, period.to), key = at.join();
      if (made.points?.key !== key) {
        const each = at.map(t => DamageOutlook.at(made.kit, period.from, t));
        made.points = { key, worn: each.map(r => r.worn), owned: each.map(r => r.owned), most: each.map(r => r.most) };
      }
      return made.points;
    }
    // Works the sides out over the period picked, a slice at a time.
    async function work() {
      const mine = ++job, now = Date.now(), all = periods(now);
      if (!all) return;
      const period = all.periods.find(p => p.key === picked) || all.periods[0];
      const steps = DamageOutlook.times(period.from, period.to, [period.end, ...period.marks]), fighters = [];
      let since = performance.now();
      for (const id of ids) {
        const p = ready(id);
        if (!p) continue;
        fighters.push({ id, name: p.name, side: p.side, bonus: p.bonus, points: pointsOf(p, period, steps), out: DamageOutlook.recovers(p.fight, settings, now, period.to) });
        if (performance.now() - since < SLICE) continue;
        await new Promise(resolve => setTimeout(resolve));
        if (mine !== job || !open) return;
        since = performance.now();
      }
      const same = model?.period.key === period.key;
      model = { ...all, now, period, at: steps, sides: addUp(sides, fighters, steps) };
      // The time picked stays, or it is the period's end.
      if (!same || at === null || at < steps[0]) at = period.end;
      slider.min = period.from; slider.max = period.to; slider.value = at;
      draw();
    }

    // How many of each side the totals leave out: on a page of names that didn't load, or without a record or gear.
    function missing() {
      const counted = new Set(model.sides.flatMap(s => s.list.map(p => p.id)));
      return sides.map(({ key, name }) => ({ name, count: (unread[key] || 0) + ids.filter(id => side(id) === key && !counted.has(id)).length }));
    }

    function draw() {
      const { said, ...pieces } = view({ state, done, total, model, index: model ? nearest(model.at, at) : 0, gear, rows: vitals ? 'vitals' : 'damage',
        missing: state === 'done' && model ? missing() : [] });
      const focused = root.activeElement?.closest?.('button');
      const again = focused && ['do', 'period', 'gear'].filter(k => focused.dataset[k]).map(k => `[data-${k}="${focused.dataset[k]}"]`)[0];
      box.hidden = !pieces.totals;
      for (const el of root.querySelectorAll('[data-part]')) {
        const markup = pieces[el.dataset.part] || '';
        if (drawn.get(el) === markup) continue;
        el.innerHTML = markup;
        drawn.set(el, markup);
      }
      if (said) slider.setAttribute('aria-valuetext', said);
      if (again && root.activeElement !== focused) root.querySelector(again)?.focus();
    }
    inside.addEventListener('click', e => {
      const { do: what, period, gear: kind } = e.target.closest('button')?.dataset || {};
      if (what === 'read') read();
      if (what === 'rows') { vitals = !vitals; redraw(); draw(); }
      if (kind) { gear = kind; draw(); }
      if (period && period !== picked) { picked = period; work(); }
    });
    slider.addEventListener('input', () => { at = Number(slider.value); draw(); });
    draw();

    // Whoever has joined since everyone was read, as their row turns up.
    async function join(some) {
      some.forEach(id => tried.add(id));
      try { await readGear(some); } catch { /* their rows keep health and food */ }
      for (const id of some) {
        if (ids.includes(id)) continue;
        ids.push(id);
        // Most likely one of those whose names didn't load.
        if (unread[side(id)]) unread[side(id)]--;
      }
      if (open) { work(); redraw(); }
    }

    return {
      host,
      /** Whether everyone has been read on this page. */
      read: () => state === 'done',
      /** Whether the rows show the ranges rather than health and food. */
      inRows: () => !vitals,
      /**
       * The ranges right now of the players in the rows, by id: { worn,
       * owned, most, later (the same once the debuff they are in ends, or
       * null; the battle's bonus counted), cash, pill (whether one is still
       * to be taken), ends (when their debuff does), scale (what a full bar
       * is) }. Whoever hasn't been read is left out, and all are until the
       * button is pressed. Nothing is read for it: follow() does that.
       */
      show(rows) {
        if (!goods || !model) return new Map();
        const now = Date.now(), out = new Map();
        for (const id of rows) {
          const p = ready(id);
          if (!p) continue;
          const ends = p.fight.phase === 'debuff' ? new Date(p.fight.buffs.debuffEndAt).getTime() : NaN, held = ends > now;
          const made = kitOf(p, Math.max(model.period.to, held ? ends : 0)), minute = Math.floor(now / 60_000);
          if (made.minute !== minute) Object.assign(made, { minute, range: DamageOutlook.at(made.kit, now, now), later: held ? DamageOutlook.at(made.kit, now, ends) : null });
          out.set(id, { ...times(made.range, p.bonus), later: made.later && times(made.later, p.bonus), cash: p.cash, pill: !p.fight.phase, ends: held ? ends : null });
        }
        const scale = Math.max(1, ...[...out.values()].map(r => r.most));
        for (const r of out.values()) r.scale = scale;
        shown = out.size;
        return out;
      },
      /** Reads whoever has turned up in the rows since everyone was read, and works the sides out again once time has moved them. */
      follow(rows) {
        if (!goods || !model || state !== 'done') return;
        const now = Date.now(), missing = rows.filter(id => !gears.has(id) && !tried.has(id));
        if (missing.length) join(missing);
        if (now - model.now > STANDS) { model.now = now; work(); }
      },
      close() { open = false; job++; host.remove(); },
      report: () => state === 'done' ? `${model?.sides.reduce((n, s) => n + s.list.length, 0) ?? 0} of ${ids.length} fighters, ${shown} ranges` : `ranges ${state}`,
    };
  }

  return { create, mark, words, addUp, view };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = DamageRanges;
