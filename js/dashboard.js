/* --- My Dashboard (the #dashboard view) ---
 *
 *  One page of cards that sums up the player tools, each card with its own
 *  rows, status pills and an Open link to the full tool. Cards sit in
 *  columns; drag a card's handle to move it, and the layout is saved.
 *
 *    Migration          companies outside the country's core regions, each with
 *                       where to move it and the output that gains
 *    Top products       the most profitable product, how many companies make
 *                       it, and the top three by margin
 *    Employee Training  potential daily profit by source and a link to the plan
 *    Managers           activity, daily earnings and suggested changes
 *    Wealth Trend       current total, change over the range, area chart
 *    Fighting Build     daily damage and cost by spending level
 *    Military Unit      the player's unit, or a prompt to join one
 *
 *  Each card loads through its full tool (AdvisorTool.loadPlacements,
 *  ClockInTool.loadRows, EmployeeTrainingTool.summary, ...), so
 *  the numbers agree with it. Cards fill independently and each owns its
 *  error state, so one failure never blanks the page.
 *
 *  Access: citizens of The Emerald Accord's member countries (checkAlliance), lifted
 *  by ?bypass=1.
 */
const DashboardTool = (() => {
  const itemName = (code) => ITEMS[code]?.name || code || '—';
  function iconHtml(code) {
    const f = ITEMS[code]?.file;
    if (!f) return `<span class="dash-ic">📦</span>`;
    return `<span class="dash-ic"><img src="images/${f}" alt="" onerror="this.parentElement.textContent='📦'"></span>`;
  }

  /* ── DOM ─────────────────────────────────────────────────────────── */
  const $username = document.getElementById('dash-username');
  const $load     = document.getElementById('dash-load');
  const $status   = document.getElementById('dash-status');
  const $grid     = document.getElementById('dash-grid');
  const $recent   = document.getElementById('dash-recent');
  const $resetOrder = document.getElementById('dash-reset-order');

  let mounted = false;
  // Bumped by every run. The cards reuse their ids from account to account,
  // so a card's write only lands while its run is the latest: a slow request
  // for the previous account never draws into the current one's cards.
  let runId = 0;

  /* ── Helpers ─────────────────────────────────────────────────────── */
  const db_trpc = (ep, input) => trpc(ep, input, { retry: true });

  const { setStatus, reportRateLimit } = makeStatusWithWaits($status);

  const fmtK = (v, dp = 1) => {
    if (v == null || !isFinite(v)) return '–';
    if (Math.abs(v) >= 1_000_000) return Figures.num(v / 1_000_000, dp) + 'M';
    if (Math.abs(v) >= 1000)      return Figures.num(v / 1000, dp) + 'K';
    return Figures.num(v, 0, dp);
  };
  const pct = (v) => (v == null || !isFinite(v)) ? '–' : (v >= 0 ? '+' : '') + Figures.num(v, 1) + '%';
  function pill(label, kind) { return `<span class="dash-pill ${kind}">${escapeHtml(label)}</span>`; }

  /* ── Card scaffolding ────────────────────────────────────────────── */
  const CARDS = [
    { key: 'migration', icon: '🏭', title: 'Migration',     href: '#advisor' },
    { key: 'products',  icon: '🎯', title: 'Top products', href: '#products' },
    { key: 'training',  icon: '🎓', title: 'Employee Training', href: '#training' },
    { key: 'clockin',   icon: '📋', title: 'Managers',      href: '#clockin' },
    { key: 'wealth',    icon: '💰', title: 'Wealth Trend',  href: '#wealth'  },
    { key: 'fighting',  icon: '⚔️', title: 'Fighting Build', href: '#fighting-build' },
    { key: 'mu',        icon: '🪖', title: 'Military Unit', href: '#mu'      },
  ];

  /* ── Card layout (localStorage) ──
   *  Cards sit in explicit columns, so a card only moves when it's dragged:
   *  dropping one never reshuffles the others between columns. A layout is
   *  saved per column count (a wide screen fits 3, a phone 1); a count with
   *  no saved layout deals the cards out round-robin, in the reading order
   *  of another saved layout or else the default order. New
   *  cards join the shortest column. */
  const LAYOUT_KEY = 'dash:card-layout';
  const COL_MIN = 400, COL_GAP = 16;   // COL_GAP matches .dash-grid.cols' gap
  const readLayouts = () => { try { const o = JSON.parse(localStorage.getItem(LAYOUT_KEY) || 'null'); return o && typeof o === 'object' && !Array.isArray(o) ? o : {}; } catch { return {}; } };
  const writeLayouts = (o) => { try { localStorage.setItem(LAYOUT_KEY, JSON.stringify(o)); } catch { /* storage off */ } };
  const isLayout = (cols) => Array.isArray(cols) && cols.every(Array.isArray);
  // Reading order of a layout: row by row across the columns.
  const flatten = (cols) => {
    const out = [];
    for (let i = 0; cols.some(c => i < c.length); i++) cols.forEach(c => { if (i < c.length) out.push(c[i]); });
    return out;
  };
  function layoutFor(n, shown) {
    const layouts = readLayouts();
    let cols = isLayout(layouts[n]) && layouts[n].length === n ? layouts[n].map(c => c.filter(k => shown.includes(k))) : null;
    if (!cols) {
      const other = Object.values(layouts).find(isLayout);
      const order = other ? flatten(other) : CARDS.map(c => c.key);
      cols = Array.from({ length: n }, () => []);
      order.filter(k => shown.includes(k)).forEach((k, i) => cols[i % n].push(k));
    }
    const seen = new Set();
    cols = cols.map(c => c.filter(k => !seen.has(k) && seen.add(k)));
    shown.filter(k => !seen.has(k)).forEach(k => cols.reduce((a, b) => b.length < a.length ? b : a).push(k));
    return cols;
  }
  const colsOf  = () => [...$grid.children].filter(el => el.classList.contains('dash-col'));
  const cardsIn = (col) => [...col.children].filter(el => el.classList.contains('dash-card'));
  const currentLayout = () => colsOf().map(col => cardsIn(col).map(el => el.dataset.card));
  const colCount = () => Math.max(1, Math.floor(($grid.clientWidth + COL_GAP) / (COL_MIN + COL_GAP)));
  function saveLayout() {
    const cols = currentLayout();
    writeLayouts({ ...readLayouts(), [cols.length]: cols });
    syncResetOrder();
  }
  function syncResetOrder() { $resetOrder.classList.toggle('hidden', !Object.keys(readLayouts()).length || !cardEls.size); }

  let cardEls = new Map();   // key → card element, for the loaded account
  function arrange(n) {
    $grid.replaceChildren(...layoutFor(n, [...cardEls.keys()]).map(keys => {
      const col = document.createElement('div');
      col.className = 'dash-col';
      col.append(...keys.map(k => cardEls.get(k)));
      return col;
    }));
  }
  // Re-deal the columns when the width fits a different number of them.
  new ResizeObserver(() => {
    if (drag || !cardEls.size) return;
    const n = colCount();
    if (n !== colsOf().length) arrange(n);
  }).observe($grid);

  /* ── Smooth moves (FLIP) ──
   *  Measure every card, change the DOM, then animate each card from where
   *  it was to where it now is. Running animations are cancelled first so a
   *  card already sliding picks up from wherever it visually is. */
  const reduceMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
  const movers = () => [...$grid.querySelectorAll('.dash-card, .dash-ph')].filter(el => el !== drag?.card);
  function withFlip(mutate) {
    const els = movers();
    const first = new Map(els.map(el => [el, el.getBoundingClientRect()]));
    els.forEach(el => el.getAnimations().forEach(a => a.cancel()));
    mutate();
    if (reduceMotion()) return;
    movers().forEach(el => {
      const f = first.get(el); if (!f) return;
      const l = el.getBoundingClientRect();
      const dx = f.left - l.left, dy = f.top - l.top;
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return;
      el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }],
        { duration: 220, easing: 'cubic-bezier(.2, .7, .3, 1)' });
    });
  }

  /* ── Drag to reorder ──
   *  The dragged card lifts out and follows the pointer while a placeholder
   *  holds its landing spot. The spot is the column under the pointer, above
   *  the first card whose midpoint is below it. Midpoints come from layout
   *  (offsetTop), not the animated positions, and moving the placeholder
   *  pushes the next card further from the pointer, so the spot can't flip
   *  back and forth. Arrow keys on a focused handle move a card one place
   *  (up/down within its column, left/right across columns). */
  let drag = null;
  const LIFT = 'scale(1.02)';
  function placeDragged() { drag.card.style.transform = `translate(${drag.x - drag.dx}px, ${drag.y - drag.dy}px) ${LIFT}`; }
  function retarget() {
    const { x, y, ph } = drag;
    let col = null, best = Infinity;
    for (const c of colsOf()) {
      const r = c.getBoundingClientRect();
      const d = x < r.left ? r.left - x : x > r.right ? x - r.right : 0;
      if (d < best) { best = d; col = c; }
    }
    if (!col) return;
    const top = col.getBoundingClientRect().top;
    const before = cardsIn(col).find(el => y < top + el.offsetTop + el.offsetHeight / 2) || null;
    const unchanged = ph.parentElement === col && (before ? ph.nextElementSibling === before : !ph.nextElementSibling);
    if (!unchanged) withFlip(() => before ? before.before(ph) : col.append(ph));
  }
  function dragFrame() {
    const edge = 70, y = drag.y;
    if (y < edge) window.scrollBy(0, -Math.ceil((edge - y) / 5));
    else if (y > innerHeight - edge) window.scrollBy(0, Math.ceil((y - innerHeight + edge) / 5));
    placeDragged();
    retarget();
    drag.raf = requestAnimationFrame(dragFrame);
  }
  function endDrag() {
    if (!drag) return;
    const { card, ph, raf, start } = drag;
    cancelAnimationFrame(raf);
    drag = null;
    const from = card.getBoundingClientRect();
    ph.replaceWith(card);
    card.style.cssText = '';
    card.classList.remove('dragging');
    $grid.classList.remove('is-dragging');
    const to = card.getBoundingClientRect();
    if (!reduceMotion()) card.animate(
      [{ transform: `translate(${from.left - to.left}px, ${from.top - to.top}px) ${LIFT}` }, { transform: 'none' }],
      { duration: 200, easing: 'cubic-bezier(.2, .7, .3, 1)' });
    if (JSON.stringify(currentLayout()) !== start) saveLayout();
  }
  $grid.addEventListener('pointerdown', e => {
    const handle = e.target.closest('.dash-drag');
    if (!handle || e.button !== 0 || drag) return;
    e.preventDefault();
    const card = handle.closest('.dash-card');
    card.getAnimations().forEach(a => a.cancel());
    const r = card.getBoundingClientRect();
    const start = JSON.stringify(currentLayout());
    const ph = document.createElement('div');
    ph.className = 'dash-ph';
    ph.style.height = `${r.height}px`;
    card.before(ph);
    handle.setPointerCapture(e.pointerId);
    drag = { card, ph, start, dx: e.clientX - r.left, dy: e.clientY - r.top, x: e.clientX, y: e.clientY };
    Object.assign(card.style, { position: 'fixed', left: '0', top: '0', width: `${r.width}px`, zIndex: '50', pointerEvents: 'none' });
    card.classList.add('dragging');
    $grid.classList.add('is-dragging');
    $grid.append(card);   // out of its column; fixed, so it takes no space
    placeDragged();
    drag.raf = requestAnimationFrame(dragFrame);
  });
  $grid.addEventListener('pointermove', e => { if (drag) { drag.x = e.clientX; drag.y = e.clientY; } });
  $grid.addEventListener('pointerup', endDrag);
  $grid.addEventListener('pointercancel', endDrag);
  $grid.addEventListener('lostpointercapture', endDrag);
  $grid.addEventListener('keydown', e => {
    const handle = e.target.closest('.dash-drag');
    if (!handle || drag || !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) return;
    e.preventDefault();
    const card = handle.closest('.dash-card'), col = card.parentElement, cols = colsOf(), ci = cols.indexOf(col);
    let mutate = null;
    if (e.key === 'ArrowUp' && card.previousElementSibling) mutate = () => card.previousElementSibling.before(card);
    else if (e.key === 'ArrowDown' && card.nextElementSibling) mutate = () => card.nextElementSibling.after(card);
    else {
      const target = cols[ci + (e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : NaN)];
      if (target) {
        const idx = cardsIn(col).indexOf(card);
        mutate = () => { const ref = cardsIn(target)[idx]; ref ? ref.before(card) : target.append(card); };
      }
    }
    if (!mutate) return;
    withFlip(mutate);
    handle.focus();
    saveLayout();
  });

  function renderScaffold(username) {
    const u = encodeURIComponent(username);
    const tpl = document.createElement('template');
    tpl.innerHTML = CARDS.map(c => `
      <section class="dash-card" id="dash-card-${c.key}" data-card="${c.key}">
        <header class="dash-card-head">
          <button type="button" class="dash-drag" title="Drag to move this card (or focus and use the arrow keys)" aria-label="Move the ${escapeHtml(c.title)} card">⠿</button>
          <span class="dash-card-icon">${c.icon}</span>
          <h3>${escapeHtml(c.title)}</h3>
          <span class="dash-card-note" id="dash-note-${c.key}"></span>
          <a class="dash-open" href="${c.href}?u=${u}" title="Open the full ${escapeHtml(c.title)} tool">Open →</a>
        </header>
        <div class="dash-card-body" id="dash-body-${c.key}">
          <div class="dash-skel"><span class="dash-spinner"></span> Loading…</div>
        </div>
      </section>`).join('');
    cardEls = new Map([...tpl.content.children].map(el => [el.dataset.card, el]));
    $grid.classList.add('cols');
    arrange(colCount());
    syncResetOrder();
  }
  const body = (key) => document.getElementById(`dash-body-${key}`);
  function setBody(key, html) { const el = body(key); if (el) el.innerHTML = html; }
  function setNote(key, text) { const el = document.getElementById(`dash-note-${key}`); if (el) el.textContent = text || ''; }
  function setError(key, msg) { setBody(key, `<div class="dash-err">${escapeHtml(msg)}${lendLink(msg)}</div>`); }
  // The card writers for one run, which do nothing once a later run starts.
  function cardWriter(live) {
    const when = (fn) => (...args) => { if (live()) fn(...args); };
    return { live, setBody: when(setBody), setNote: when(setNote), setError: when(setError) };
  }
  // Big lead figure + supporting line, used by the simpler cards.
  function lead(value, sub) { return `<div class="dash-lead">${value}</div><div class="dash-sub">${sub}</div>`; }

  // --- Card: Wealth Trend ---
  // The headline, the change and the line's colour follow the chosen metric.
  const WEALTH_METRICS = [
    ['total', 'Total', 'var(--accent)'],
    ...WEALTH_COMPONENTS.map(c => [c.key, c.key === 'equipments' ? 'Gear' : c.label, c.color]),
  ];
  const wealthState = { snaps: [], metric: 'total', ...loadWealthView('week') };

  async function fillWealth(full, v) {
    try {
      const w = full?.stats?.wealth;
      if (!w || typeof w !== 'object') { v.setBody('wealth', lead('–', 'No wealth data available.')); return; }
      let failed = false;
      const hist = await wealthHistory(full._id).catch(() => { failed = true; });
      // The chart state is shared, so a later run's account keeps it.
      if (!v.live()) return;
      if (failed) {
        v.setBody('wealth', lead(`₿${fmtK(w.total)}`, "The wealth history couldn't be loaded. Load again to try once more."));
        return;
      }
      let snaps = (hist && Array.isArray(hist.snapshots)) ? hist.snapshots.filter(s => typeof s.total === 'number') : [];
      // Live "now" point carries every component so every metric tab matches.
      snaps = snaps.concat([{ ...w, t: new Date().toISOString(), live: true }]);
      snaps.sort((a, b) => new Date(a.t) - new Date(b.t));
      wealthState.snaps = snaps; wealthState.metric = 'total'; Object.assign(wealthState, loadWealthView('week'));

      v.setNote('wealth', `${snaps.length} record${snaps.length === 1 ? '' : 's'}`);

      if (snaps.length < 2) {
        v.setBody('wealth', lead(`₿${fmtK(w.total)}`, 'Tracking just started — the chart fills in as daily snapshots accumulate.'));
        return;
      }

      const metricTabs = WEALTH_METRICS.map(([k, label]) =>
        `<button class="dash-seg-btn${k === 'total' ? ' active' : ''}" data-val="${k}">${label}</button>`).join('');
      const rangeTabs = WEALTH_RANGES.map(r =>
        `<button class="dash-seg-btn" data-val="${r.key}" title="${r.title}">${r.label}</button>`).join('');
      v.setBody('wealth', `
        <div class="dash-seg-row">
          <div class="dash-seg" data-group="metric">${metricTabs}</div>
        </div>
        <div class="dash-seg-row">
          <div class="dash-seg-field"><span class="dash-seg-label">Range</span>
            <div class="dash-seg" data-group="range">${rangeTabs}</div>
          </div>
          <div class="dash-seg-field"><span class="dash-seg-label">Bucket</span>
            <div class="dash-seg" data-group="bucket">
              <button class="dash-seg-btn" data-val="day">Day</button>
              <button class="dash-seg-btn" data-val="week">Week</button>
              <button class="dash-seg-btn" data-val="month">Month</button>
            </div>
          </div>
        </div>
        <div id="dash-wlead"></div>
        <div id="dash-wchart"></div>`);
      renderWealth();
      wireWealthTabs();
    } catch (e) { v.setError('wealth', `Couldn't load wealth: ${e.message}`); }
  }

  // Delta for a metric across the selected range: its first reading to its
  // latest, the same endpoints the chart line runs between.
  function wealthDelta(snaps, key, range, now) {
    const pts = wealthSnapshotsInRange(snaps, range, now).filter(s => typeof s[key] === 'number');
    if (pts.length < 2) return null;
    const base = pts[0], cur = pts[pts.length - 1][key];
    const change = cur - base[key];
    const pctv = base[key] ? change / base[key] * 100 : null;
    return { cur, change, pctv, since: base.t };
  }

  // One point per day, week or month: the latest reading in it.
  function bucketedSeries(snaps, key, bucket, now) {
    const pts = [...wealthLatestByBucket(snaps, key, bucket, now).values()].sort((a, b) => new Date(a.t) - new Date(b.t));
    // Start the line at the range's first reading, which its bucket's latest
    // reading would otherwise hide (a week range would start 6 days late).
    const open = wealthFirstReading(snaps, key);
    if (open && pts.length && pts[0].t !== open.t) pts.unshift({ t: open.t, v: open[key] });
    return pts;
  }

  // preserveAspectRatio "none" stretches to full width; non-scaling-stroke
  // keeps the 2px line crisp despite the horizontal scaling.
  const CW = 600, CH = 130, CPAD = { t: 8, r: 6, b: 6, l: 6 };
  function geom(points) {
    const vals = points.map(p => p.v);
    const min = Math.min(...vals), max = Math.max(...vals), span = (max - min) || 1;
    const n = points.length, pw = CW - CPAD.l - CPAD.r, ph = CH - CPAD.t - CPAD.b;
    const times = points.map(p => new Date(p.t).getTime());
    const timeSpan = times[n - 1] - times[0];
    const x = i => CPAD.l + (timeSpan ? (times[i] - times[0]) / timeSpan * pw : pw / 2);
    const y = v => CPAD.t + ph - ((v - min) / span) * ph;
    return { x, y, n, baseY: CPAD.t + ph };
  }
  function areaSvg(points, color) {
    const g = geom(points);
    const line = points.map((p, i) => `${i ? 'L' : 'M'}${g.x(i).toFixed(1)} ${g.y(p.v).toFixed(1)}`).join('');
    const area = `${line} L${g.x(g.n - 1).toFixed(1)} ${g.baseY} L${g.x(0).toFixed(1)} ${g.baseY} Z`;
    return `<svg class="dash-chart" style="height:${CH}px" viewBox="0 0 ${CW} ${CH}" preserveAspectRatio="none" aria-hidden="true">
      <defs><linearGradient id="g_w" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="${color}" stop-opacity="0.30"/><stop offset="1" stop-color="${color}" stop-opacity="0"/>
      </linearGradient></defs>
      <path d="${area}" fill="url(#g_w)"/>
      <path d="${line}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>
      <line id="dash-chl" class="dash-chart-hl" x1="0" y1="${CPAD.t}" x2="0" y2="${g.baseY}" style="display:none" vector-effect="non-scaling-stroke"/>
    </svg>`;
  }
  function renderWealth() {
    const { snaps, metric, bucket, range } = wealthState;
    const [key, label, color] = WEALTH_METRICS.find(m => m[0] === metric);

    const now = new Date();
    const $lead = document.getElementById('dash-wlead');
    const d = wealthDelta(snaps, key, range, now);
    if (!d) { $lead.innerHTML = `<div class="dash-wlead-row"><span class="dash-lead">–</span></div>`; }
    else {
      const cls = d.change >= 0 ? 'dash-pos' : 'dash-neg';
      const arrow = d.change >= 0 ? '▲' : '▼';
      $lead.innerHTML = `<div class="dash-wlead-row">
        <span class="dash-lead">₿${fmtK(d.cur)}</span>
        <span class="dash-wdelta ${cls}">${arrow} ₿${fmtK(Math.abs(d.change))}${d.pctv != null ? ` (${pct(d.pctv)})` : ''} since ${escapeHtml(Figures.day(d.since))}</span>
        <span class="dash-wmetric" style="color:${color}">· ${escapeHtml(label)}</span>
      </div>`;
    }

    const cont = document.getElementById('dash-wchart');
    const pts = bucketedSeries(wealthSnapshotsInRange(snaps, range, now), key, bucket, now);
    if (pts.length < 2) { cont.innerHTML = `<div class="dash-chart-note">Only ${pts.length} ${bucket}-point in this range. Try Day or a wider range.</div>`; return; }
    cont.innerHTML = `<div class="dash-chart-wrap">
      ${areaSvg(pts, color)}
      <div class="dash-chart-tip" id="dash-chart-tip"></div>
      <div class="dash-chart-axis"><span>${escapeHtml(Figures.day(pts[0].t))}</span><span class="dash-chart-hint">tap chart for a date</span><span>now</span></div>
    </div>`;
    wireChartHover(pts);
  }
  function wireWealthTabs() {
    const card = document.getElementById('dash-card-wealth');
    const group = name => card.querySelector(`[data-group="${name}"]`);
    group('metric').addEventListener('click', e => {
      const btn = e.target.closest('.dash-seg-btn'); if (!btn) return;
      wealthState.metric = btn.dataset.val;
      group('metric').querySelectorAll('.dash-seg-btn').forEach(b => b.classList.toggle('active', b === btn));
      renderWealth();
    });
    wireWealthView(wealthState, group('range'), group('bucket'), renderWealth);
  }
  function wireChartHover(points) {
    const svg = document.querySelector('#dash-card-wealth .dash-chart');
    const hl  = document.getElementById('dash-chl');
    const tip = document.getElementById('dash-chart-tip');
    const g = geom(points);
    const move = (clientX) => {
      const r = svg.getBoundingClientRect();
      const sx = (clientX - r.left) / r.width * CW;
      let best = 0, bd = Infinity;
      for (let i = 0; i < g.n; i++) { const d = Math.abs(g.x(i) - sx); if (d < bd) { bd = d; best = i; } }
      hl.setAttribute('x1', g.x(best)); hl.setAttribute('x2', g.x(best)); hl.style.display = '';
      tip.textContent = `₿${fmtK(points[best].v)} · ${Figures.day(points[best].t)}`;
      tip.style.left = `${Math.min(Math.max((g.x(best) / CW) * r.width, 30), r.width - 30)}px`;
      tip.style.opacity = 1;
    };
    svg.addEventListener('mousemove', e => move(e.clientX));
    svg.addEventListener('touchmove', e => { if (e.touches[0]) move(e.touches[0].clientX); }, { passive: true });
    svg.addEventListener('mouseleave', () => { hl.style.display = 'none'; tip.style.opacity = 0; });
  }

  function fillFighting(full, v) {
    const card = body('fighting');
    let selected = 'selfFunding', latest;
    const compact = n => fmtK(n, n >= 1e6 ? 2 : 1);
    function draw() {
      const { picks, damage } = latest;
      const pick = picks.find(p => p.role === selected);
      const f = pick.candidate?.result.figures;
      const max = Math.max(1, damage, ...picks.map(p => p.candidate?.result.figures.dailyDamage || 0));
      const bar = (label, value, color) => `<div class="dash-fight-row">${label}<b>${compact(value)} <small>/ day</small></b></div>
        <div class="dash-fight-track"><div style="width:${100 * value / max}%;background:var(--${color})"></div></div>`;
      const gain = f && damage > 0 ? Math.round((f.dailyDamage / damage - 1) * 100) : null;
      const balance = f?.dailyBalance;
      card.querySelector('.dash-fight-result').innerHTML = bar('Your build', damage, 'link') + (f
        ? bar(`${pick.label} · ${pick.candidate.result.pilled ? 'pilled' : 'unpilled'}`, f.dailyDamage, 'accent') +
          `<div class="dash-fight-stats">
            <div>Damage gain<b>${gain == null ? '—' : (gain > 0 ? '+' : '') + gain + '%'}</b></div>
            <div>Balance / day<b class="${balance < 0 ? 'dash-neg' : 'dash-pos'}">${balance > 0 ? '+' : ''}${money(balance)}</b></div>
            <div>Gear cost<b>${money(f.equipmentPurchasePrice, 0)}</b></div>
          </div>`
        : `<div class="dash-sub">${escapeHtml(pick.explanation)}</div>`);
      for (const button of card.querySelectorAll('button')) {
        const active = selected === button.dataset.role;
        button.classList.toggle('active', active);
        button.setAttribute('aria-pressed', String(active));
      }
    }
    FightingBuildTool.previewBuilds(full, result => {
      if (!v.live()) return;
      v.setNote('fighting', result.running ? 'Searching…' : '');
      if (result.error) { latest = null; return v.setError('fighting', result.error); }
      if (!latest) {
        const tabs = result.picks.map(p => `<button class="dash-seg-btn" data-role="${p.role}">${p.label.replace(' spender', '')}</button>`);
        v.setBody('fighting', `${gapsHtml(result.leftOut)}<div class="dash-seg" role="group" aria-label="Spending level">${tabs.join('')}</div>
          <div class="dash-fight-result"></div>`);
        card.querySelector('.dash-seg').onclick = e => {
          const button = e.target.closest('button');
          if (button) { selected = button.dataset.role; draw(); }
        };
      }
      latest = result;
      draw();
    });
  }

  /* ── Card: Military Unit ─────────────────────────────────────────── */
  // The unit is judged against the player's own country. gate is what
  // checkAlliance returned for the player: its record names the country.
  async function fillMU(full, v, gate) {
    try {
      const home = full.country && gate?.countryId === full.country ? gate.country : null;
      if (!full.mu) {
        const which = home?.name ? `a military unit of ${escapeHtml(theCountry(home.name))}` : 'a military unit';
        v.setBody('mu', `${pill('Not in a unit', 'loss')}
          <div class="dash-sub">Join ${which} to fight together and earn rewards.</div>`);
        return;
      }
      const mu = await db_trpc('mu.getById', { muId: full.mu }).catch(() => null);
      const name = mu?.name || 'your unit';
      const members = Array.isArray(mu?.members) ? mu.members.length : null;
      const link = `<a href="${GAME_BASE}/mu/${escapeHtml(full.mu)}" target="_blank" rel="noopener">${escapeHtml(name)}</a>`;
      if (!mu) {
        v.setBody('mu', `${pill('Unit details unavailable', 'muted')}
          <div class="dash-sub">You're in ${link}, but its details couldn't be loaded.</div>`);
        return;
      }
      const country = MUTool.countryOf(mu);
      const homeLabel = home?.name ? `${flag(home.code)} ${home.name} unit` : 'Your country\'s unit';
      const base = !country || !full.country ? pill('Base unknown', 'muted')
        : country === full.country ? pill(homeLabel, 'ok') : pill('Another country\'s unit', 'warn');
      const type = { stateArmy: 'State Army', privateMercenary: 'Private Mercenary', paramilitary: 'Paramilitary' };
      v.setNote('mu', type[MUTool.typeOf(mu)]);
      const capacity = MUTool.capacityOf(mu);
      const damage = MUTool.weeklyDmgOf(mu);
      const rank = mu.rankings?.muWeeklyDamages?.rank;
      const stats = [
        ['Members', members == null ? null : capacity ? `${members} / ${capacity}` : members],
        ['Weekly damage', Number.isFinite(damage) ? fmtK(damage) : null],
        ['Damage rank', rank > 0 ? `#${rank}` : null],
      ].filter(([, value]) => value != null);
      v.setBody('mu', `<div class="dash-mu-unit">${link}${base}</div>
        ${stats.length ? `<div class="dash-mu-stats">${stats.map(([label, value]) =>
          `<div>${label}<b>${escapeHtml(String(value))}</b></div>`).join('')}</div>` : ''}`);
    } catch (e) { v.setError('mu', `Couldn't load unit: ${e.message}`); }
  }

  // What of a card's data didn't load, in its tool's words; nothing when all did.
  const gapsHtml = text => text ? `<div class="dash-warn">${pill('⚠ Not everything loaded', 'warn')}<span>${escapeHtml(text)}</span></div>` : '';

  function managerRing(rows, band, options, changes) {
    const hires = new Set(options.filter(o => o.kind === 'hire').map(o => o.company._id));
    const groups = [
      ['keep', 'Keep', 'accent'], ['hire', 'Hire', 'link'], ['change', 'Change', 'warn'],
      ['inactive', 'Inactive', 'danger'], ['unknown', 'Unknown', 'muted'],
    ].map(([key, label, color]) => ({ key, label, color: `var(--${color})`, count: 0 }));
    function status({ manager, company, value }) {
      if (manager && changes.has(manager.user)) return 'change';
      if (manager?.isInactive) return 'inactive';
      if (!band || !value) return 'unknown';
      if (!manager) return hires.has(company._id) ? 'hire' : 'keep';
      return manager.isInactive === false ? 'keep' : 'unknown';
    }
    for (const row of rows) {
      const key = status(row);
      groups.find(g => g.key === key).count++;
    }
    const shown = groups.filter(g => g.count);
    let end = 0;
    const stops = shown.map(g => {
      const start = end;
      end += g.count;
      return `${g.color} ${100 * start / rows.length}% ${100 * end / rows.length}%`;
    });
    const description = shown.map(g => `${g.label}: ${g.count}`).join(', ');
    const ring = `<div class="dash-mgr-ring" role="img" aria-label="${description}" title="${description}" style="background:conic-gradient(${stops.join(',')})">
      <div>${rows.length}<small>${rows.length === 1 ? 'company' : 'companies'}</small></div></div>`;
    const key = g => `<span><i class="dash-mgr-dot" style="background:${g.color}"></i>${g.label} <b>${g.count}</b></span>`;
    const legend = `<div class="dash-mgr-keys">${shown.map(key).join('')}</div>`;
    return { ring, legend };
  }

  function managerEarnings(rows, band) {
    const { value, pay, profit } = ManagerCore.payrollTotals(rows);
    const cash = n => money(n, 3);
    const options = ManagerCore.payrollOptions(rows, band);
    const changes = ManagerCore.changesByManager(rows, options);
    const partial = !band || rows.some(r => !r.value && !ClockInTool.managerUnread(r));
    const gain = partial ? null : ManagerCore.payrollGain(rows, options);
    const { ring, legend } = managerRing(rows, band, options, changes);
    const ledger = `${legend}<div class="dash-mgr-ledger">${ring}
      <div class="dash-mgr-book">
        <div>Value added <b>${cash(value)}</b></div>
        <div>Wages <b>${cash(pay)}</b></div>
        <div>Profit/day <b class="${profit < 0 ? 'dash-neg' : profit > 0 ? 'dash-pos' : ''}">${cash(profit)}</b></div>
        <div title="Extra daily profit once the best compatible recommendations take effect, assuming new hires meet the minimum points.">Potential gain/day <b class="${gain > 0 ? 'dash-pos' : ''}">${gain > 0 ? '+' : ''}${cash(gain)}</b></div>
      </div></div>`;
    return partial ? ledger + '<div class="dash-mgr-foot">Some prices unavailable.</div>' : ledger;
  }

  // Inactive managers first. Missing activity stays unknown.
  async function fillClockin(full, v) {
    try {
      const loaded = await ClockInTool.loadRows(full._id), { rows } = loaded;
      if (!v.live()) return;
      const gaps = gapsHtml(ClockInTool.missingText(loaded));
      if (!rows.length) {
        v.setBody('clockin', gaps + lead('No companies', 'No active companies found for this account.'));
        return;
      }
      const contracts = rows.filter(r => r.manager);
      const now = Date.now();
      const time = v => { const ms = v ? new Date(v).getTime() : NaN; return Number.isFinite(ms) ? ms : null; };
      const ago = v => {
        const ms = time(v);
        if (ms == null) return null;
        return now - ms < 60_000 ? 'now' : shortDuration(now - ms);
      };
      const lastLogin = r => time(r.profile?.dates?.lastConnectionAt) ?? 0;
      const stalest = (a, b) => lastLogin(a) - lastLogin(b);
      const inactive = contracts.filter(r => r.manager.isInactive === true).sort(stalest);
      const active = contracts.filter(r => r.manager.isInactive === false);
      const unknown = contracts.filter(r => r.manager.isInactive !== true && r.manager.isInactive !== false);

      v.setNote('clockin', contracts.length ? `${active.length} of ${contracts.length} active` : rows.some(ClockInTool.managerUnread) ? 'Managers not loaded' : 'No managers');
      const row = r => {
        const kind = r.manager.isInactive === true ? 'bad' : 'unk';
        const name = r.profile
          ? `<a href="${GAME_BASE}/user/${encodeURIComponent(r.manager.user)}" target="_blank" rel="noopener">${escapeHtml(r.profile.username || `User ${r.manager.user.slice(-6)}`)}</a>`
          : 'Profile not loaded';
        const login = ago(r.profile?.dates?.lastConnectionAt);
        const care = ago(r.profile?.dates?.lastManagerCareAt);
        const when = kind === 'unk' || !r.profile
          ? '<b>Unknown</b>couldn\'t load activity'
          : `<b title="Last login">${login ?? 'Unknown'}</b>${care ? `care ${care === 'now' ? 'just now' : `${care} ago`}` : 'care unknown'}`;
        return `<div class="dash-mgr-row ${kind}"><i class="dash-mgr-dot ${kind}"></i>
          <div class="dash-mgr-who"><span class="dash-mgr-name">${name}</span><span class="dash-mgr-co">${escapeHtml(r.company.name || 'Company')}</span></div>
          <div class="dash-mgr-when">${when}</div></div>`;
      };
      const exceptions = [...inactive, ...unknown];
      const list = exceptions.length ? `<div class="dash-mgr-list">${exceptions.map(row).join('')}</div>` : '';
      // Show activity immediately while pricing finishes.
      v.setBody('clockin', gaps + list + `<div class="dash-mgr-earnings" aria-live="polite">Pricing changes…</div>`);
      const earnings = body('clockin').querySelector('.dash-mgr-earnings');
      try {
        const band = await ClockInTool.priceRows(rows, { includeOffers: false });
        if (v.live()) earnings.innerHTML = managerEarnings(rows, band);
      } catch (error) {
        if (v.live()) earnings.textContent = 'Manager prices unavailable.';
        console.warn('[dashboard] manager pricing failed', error);
      }
    } catch (e) { v.setError('clockin', `Couldn't load managers: ${e.message}`); }
  }

  /* ── Card: Top products ── (most profitable product, from the full
   *  tool's own loader and maths so the two can't disagree) ─────────── */
  async function fillProducts(full, v) {
    try {
      const model = await ProductPickerTool.loadModel(full);
      const { rows } = ProductPickerTool.productRows(model);
      const ranked = rows.filter(r => r.mg);
      if (!ranked.length) { v.setBody('products', lead('–', 'No market prices available right now.')); return; }
      const n = model.companies.length;
      v.setNote('products', `${n} compan${n === 1 ? 'y' : 'ies'}`);

      const missing = model.companies.filter(c => c.statsMissing).length;
      const warn = missing
        ? `<div class="dash-warn">${pill('⚠ Employee data missing', 'warn')}<span>${model.statsNeedPremium
            ? 'Employee output and wages need a Premium API key, and the data proxy has none right now.'
            : `Couldn't load output history for ${missing} of ${n} companies.`} Profit figures leave employees out.</span></div>`
        : '';

      const gaps = gapsHtml(ProductPickerTool.missingText(model));

      // One ranked list, the best product first and a little larger.
      const row = (r, i) => `<div class="dash-row dash-product${i ? '' : ' best'}">
          <div class="dash-row-main">
            <div class="dash-row-title"><span class="dash-rank">${i + 1}</span>${iconHtml(r.code)} <strong>${escapeHtml(itemName(r.code))}</strong>${r.owned ? ' ' + pill(`You make ×${r.owned}`, 'ok') : ''}</div>
            <span class="dash-top-v" title="Margin per production point, based on recent market trades">${Figures.num(r.mg.perPP, 3)}<small>/PP</small></span>
          </div>
        </div>`;

      v.setBody('products', `
        ${warn}${gaps}
        <div class="dash-rows dash-products">${ranked.slice(0, 3).map(row).join('')}</div>`);
    } catch (e) { v.setError('products', `Couldn't load products: ${e.message}`); }
  }

  /* --- Card: Employee Training ---
   *  Loads through the Training page itself (EmployeeTrainingTool.summary),
   *  so its numbers match the page's Overview and opening it is instant.
   *  Pricing and the assignment planner finish in the background.
   *  watch() redraws the card as their results arrive. */
  //  The Training page's watch is held only while the dashboard is open
  //  and the card belongs to the latest run: leaving drops it, coming back
  //  to the same account takes it up again, and a new run starts afresh.
  let trainingUnwatch = null;
  let trainingListener = null;   // the latest run's, once its card has drawn
  function stopTrainingWatch() { trainingUnwatch?.(); trainingUnwatch = null; }
  // `now`: what came in while nobody watched is drawn at once.
  function startTrainingWatch(now = false) {
    if (!trainingUnwatch && trainingListener && mounted) trainingUnwatch = EmployeeTrainingTool.watch(trainingListener, now);
  }
  async function fillTraining(full, v, refresh) {
    const mine = s => s.username.toLowerCase() === full.username.toLowerCase();
    try {
      const s = await EmployeeTrainingTool.summary(full.username, refresh);
      if (!v.live() || !mine(s)) return;
      renderTraining(s, v);
      trainingListener = next => { if (v.live() && mine(next)) renderTraining(next, v); };
      startTrainingWatch();
    } catch (e) { v.setError('training', `Couldn't load employees: ${e.message}`); }
  }

  function renderTraining(s, v) {
    const c = EmployeeSummaryCard.of(s);
    const missing = c.missing ? `<div class="dash-note"><span>${EmployeeSummaryCard.missingText(c.missing, { link: (x, text) => `<a href="${GAME_BASE}/company/${encodeURIComponent(x.id)}" target="_blank" rel="noopener">${text}</a>` })}</span></div>` : '';
    if (!c.employees) {
      v.setBody('training', missing || lead('No employees', 'Hire into one of your companies to start training.'));
      return;
    }

    const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
    const money = n => `+₿${Figures.num(n, n < 0.01 ? 3 : 2)}`;
    const { priced, total, sources, waiting, days } = c.gain;
    const period = days == null ? 'Career average' : `Assignments over ${plural(days, 'day')}, other gains over careers`;
    const figure = !priced ? lead('Gains unavailable', "Product prices didn't load.")
      : total ? `<div class="dash-tr-figure"><b>${money(total)}</b> potential per day</div>
          <p>${period} across ${plural(c.employees, 'employee')}</p>`
      : waiting ? '' : lead('Nothing to gain right now', plural(c.employees, 'employee'));

    sources.sort((a, b) => b.value - a.value);
    const split = sources.length ? `<div class="dash-tr-split" aria-hidden="true">${sources.map(x =>
      `<i class="${x.key}" style="flex:${x.value}"></i>`).join('')}</div>` : '';
    const keys = sources.map(x =>
      `<a class="dash-tr-key" href="${x.href}"><i class="${x.key}"></i>${x.label}<b>${money(x.value)}</b></a>`).join('');
    const status = waiting ? `<div class="dash-tr-status" role="status"><span class="dash-spinner"></span>${waiting}…</div>` : '';
    // To the Planner, which lists these same steps in the order to do them.
    const plan = c.plan.steps ? `<a class="dash-tr-plan" href="${c.href()}">
      <span>${c.plan.first ? `${plural(c.plan.first, 'training')} first, then ` : ''}${plural(c.plan.steps, 'assignment step')}${c.plan.fewer ? ` to run ${c.plan.fewer.on} of ${c.plan.fewer.today} companies${c.plan.fewer.cost ? `, costs ₿${Figures.num(c.plan.fewer.cost, 2)} a day` : ''}` : ''}${c.plan.cancelled ? ' · search cut short' : ''}</span>See steps →</a>` : '';

    v.setBody('training', `${missing}
      ${c.reload ? `<div class="dash-note"><span>A training choice was recorded on the Training page. <a href="${c.href()}">Reload your employees there</a> for fresh recommendations.</span></div>` : ''}
      <div class="dash-tr-gain">${figure}${split}${keys}${status}${plan}</div>`);
  }

  // Companies not in a core region the player's country holds, through the
  // Migration Advisor's loader so both agree.
  async function fillMigration(full, v) {
    try {
      const loaded = await AdvisorTool.loadPlacements(full._id, full.country), { placements, missing, home } = loaded;
      if (!placements.length) {
        v.setBody('migration', lead('No companies', 'Buy a company first.'));
        return;
      }
      v.setNote('migration', `${placements.length} compan${placements.length === 1 ? 'y' : 'ies'}`);
      const homeName = escapeHtml(home?.name || 'your country');
      const away = placements.filter(p => p.status !== 'home');
      const gaps = gapsHtml(AdvisorTool.missingText(loaded));
      if (!away.length) {
        v.setBody('migration', `${gaps}<div class="dash-statline"><span class="dash-pos">${flag(home?.code)} ${missing.length ? 'The' : 'All'} ${placements.length} compan${placements.length === 1 ? 'y' : 'ies'}${missing.length ? ' that loaded' : ''} ${placements.length === 1 ? 'is' : 'are'} home in ${homeName}'s core regions</span></div>`);
        return;
      }
      const foreignTax = placements.reduce((sum, p) => sum + (p.taxAbroad || 0), 0);
      const row = p => {
        const c = p.company;
        const where = `${escapeHtml(p.side.region?.name || '—')}${p.side.country ? ' · ' + escapeHtml(p.side.country.name) : ''}`;
        const output = p.gain == null ? 'output unknown' : `${pct(p.gain)} output`;
        const verdict = !p.homeSide
          ? '<span class="dash-verdict">No core region to move to</span>'
          : p.status === 'abroad'
          ? `<span class="dash-verdict move">→ ${homeName}<b>${output}</b></span>`
          : `<span class="dash-verdict move">→ core region<b>${output}</b></span>`;
        const tax = p.taxAbroad > 0 ? ` · ₿${fmtK(p.taxAbroad)} tax abroad (7d)` : '';
        return `<div class="dash-row mig">
          <div class="dash-row-main">
            <div class="dash-row-title">${iconHtml(c.itemCode)} <strong>${escapeHtml(c.name || itemName(c.itemCode))}</strong>${p.freeMove ? ' ' + pill('Free move', 'ok') : ''}</div>
            ${verdict}
          </div>
          <div class="dash-sub small">${escapeHtml(itemName(c.itemCode))} · ${where}${tax}</div>
        </div>`;
      };
      const who = away.length === 1 ? '1 company is' : `${away.length} companies are`;
      v.setBody('migration', `
        <div class="dash-warn">${pill('⚠ Bring it home', 'warn')}
          <span>${who} not in a core region ${homeName} holds${foreignTax > 0 ? `, and about <strong>₿${fmtK(foreignTax)}</strong> of employee tax went abroad this week` : ''}.</span></div>${gaps}
        <div class="dash-rows">${away.map(row).join('')}</div>`);
    } catch (e) { v.setError('migration', `Couldn't load companies: ${e.message}`); }
  }

  // Waits are no longer this page's to tell. Only released if the handler is
  // still ours, matching makeSteps.
  function releaseWaits() {
    if (getRateLimitHandler() === reportRateLimit) setRateLimitHandler(null);
  }

  /* ── Orchestration ───────────────────────────────────────────────── */
  async function run(refresh = false) {
    const raw = $username.value.trim();
    if (!raw) { $username.focus(); return; }

    // A run already going for another account is overtaken, not waited on.
    const id = ++runId;
    const live = () => id === runId;
    stopTrainingWatch();
    trainingListener = null;
    $load.disabled = true;
    setStatus('');
    setRateLimitHandler(reportRateLimit);   // the cards' waits too, until the player leaves
    if (refresh) clearToolCache();
    cardEls = new Map();
    $grid.classList.remove('cols');
    $grid.innerHTML = `<div class="dash-loading"><span class="dash-spinner"></span> Looking up “${escapeHtml(raw)}”…</div>`;
    syncResetOrder();

    try {
      const { user: lite, home } = await findPlayer(raw);
      if (!live()) return;

      const full = await db_trpc('user.getUserById', { userId: lite._id });
      if (!live()) return;
      if (!full) throw new Error(`Couldn't load profile for ${lite.username}.`);

      writeHash('dashboard', new URLSearchParams({ u: full.username }));
      RecentPlayers.remember(full.username);   // verified canonical name → recent chips
      renderScaffold(full.username);

      const v = cardWriter(live);
      fillClockin(full, v);
      fillWealth(full, v);
      fillMU(full, v, home);
      fillMigration(full, v);
      fillProducts(full, v);
      fillTraining(full, v, refresh);
      fillFighting(full, v);
    } catch (e) {
      if (!live()) return;
      $grid.innerHTML = '';
      releaseWaits();   // an overtaken player's cards may still be waiting
      setStatus(e.message, true);
    } finally {
      if (live()) $load.disabled = false;
    }
  }

  window.addEventListener('hashchange', () => {
    const view = location.hash.replace(/^#/, '').split('?')[0] || 'dashboard';
    if (view === 'dashboard' || !mounted) return;
    stopTrainingWatch();
    mounted = false;
    releaseWaits();
  });

  /* ── Wire-up ─────────────────────────────────────────────────────── */
  // Another player is a step Back returns from. The page that was waiting for
  // a name gives its entry up, since it would fill the name in again.
  function submit(refresh) {
    const u = $username.value.trim(), shown = hashParams().get('u');
    if (u && u.toLowerCase() !== shown?.toLowerCase()) writeHash('dashboard', new URLSearchParams({ u }), { push: !!shown });
    run(refresh);
  }
  $load.addEventListener('click', () => submit(true));
  $username.addEventListener('keydown', e => { if (e.key === 'Enter') submit(true); });
  $resetOrder.addEventListener('click', () => {
    try { localStorage.removeItem(LAYOUT_KEY); } catch { /* storage off */ }
    withFlip(() => arrange(colsOf().length));
    syncResetOrder();
  });
  RecentPlayers.mount($recent, u => { $username.value = u; submit(); });

  return {
    activate(params) {
      mounted = true;
      const u = params.get('u') || new URLSearchParams(location.search).get('u');
      if (u && $username.value.toLowerCase() !== u.toLowerCase()) { $username.value = u; run(); return; }
      // Back to the same account: its cards may still be loading, and it
      // follows the Training page again.
      setRateLimitHandler(reportRateLimit);
      startTrainingWatch(true);
      if (!u && !$username.value) $username.focus();
    },
  };
})();
