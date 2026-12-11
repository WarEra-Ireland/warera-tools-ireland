/* --- My Dashboard (the #dashboard view) ---
 *
 *  One page of cards that sums up the player tools, each card with its own
 *  rows, status pills and an Open link to the full tool. Cards sit in
 *  columns; drag a card's handle to move it, and the layout is saved.
 *
 *    Migration          every company with its region, bonus and tax, and a
 *                       verdict ("Best placed" or "Country · +X%")
 *    Top products       the most profitable product, how many companies make
 *                       it, and the top three by margin
 *    Employee Training  the profit there is to gain, energy, today's
 *                       trainings and the next actions with the planner's steps
 *    Managers           how many managers are inactive, with the inactive and
 *                       unknown ones listed
 *    Wealth Trend       current total, change over the range, area chart
 *    Buddy Finder       buddies, open slots and players free to manage
 *    Military Unit      the player's unit, or a prompt to join one
 *
 *  A paused tool's card is hidden. Each card loads through its full tool
 *  (AdvisorTool.loadPlacements, ClockInTool.loadRows,
 *  EmployeeTrainingTool.summary, BuddyFinderTool.loadBuddyPool, ...), so
 *  the numbers agree with it. Cards fill independently and each owns its
 *  error state, so one failure never blanks the page.
 *
 *  Access: Irish citizens only (enforceIrishOnly), lifted by ?bypass=1.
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

  // Identifies this view as the resolved cache's owner, so its teardown
  // can't clear a cache another view has since claimed (see setTrpcCache).
  // Module scope: used by both the run path and the hashchange teardown.
  const CACHE_OWNER = 'dashboard';

  /* ── Helpers ─────────────────────────────────────────────────────── */
  const db_trpc = (ep, input) => trpc(ep, input, { retry: true });

  function setStatus(text, isError = false) {
    if (!text) { $status.classList.add('hidden'); return; }
    $status.textContent = text;
    $status.classList.toggle('error', isError);
    $status.classList.remove('hidden');
  }

  const fmtK = (v, dp = 1) => {
    if (v == null || !isFinite(v)) return '–';
    if (Math.abs(v) >= 1_000_000) return (v / 1_000_000).toFixed(dp) + 'M';
    if (Math.abs(v) >= 1000)      return (v / 1000).toFixed(dp) + 'K';
    return v.toFixed(dp).replace(/\.0$/, '');
  };
  const pct = (v) => (v == null || !isFinite(v)) ? '–' : (v >= 0 ? '+' : '') + v.toFixed(1) + '%';
  async function fetchJsonUrl(url) {
    const res = await fetch(url, { cache: 'no-cache' });
    if (!res.ok) { if (res.status === 404) return null; throw new Error(`HTTP ${res.status}`); }
    return res.json();
  }

  /* ── Visual building blocks (toie style) ─────────────────────────── */
  function pill(label, kind) { return `<span class="dash-pill ${kind}">${escapeHtml(label)}</span>`; }
  const chip = (label, value) => `<span class="dash-chip"><i>${escapeHtml(label)}</i>${escapeHtml(String(value))}</span>`;

  /* ── Card scaffolding ────────────────────────────────────────────── */
  const CARDS = [
    { key: 'migration', icon: '🏭', title: 'Migration',     href: '#advisor' },
    { key: 'products',  icon: '🎯', title: 'Top products', href: '#products' },
    { key: 'training',  icon: '🎓', title: 'Employee Training', href: '#training' },
    { key: 'clockin',   icon: '📋', title: 'Managers',      href: '#clockin' },
    { key: 'wealth',    icon: '💰', title: 'Wealth Trend',  href: '#wealth'  },
    { key: 'buddy',     icon: '🤝', title: 'Buddy Finder',  href: '#buddy-finder' },
    { key: 'mu',        icon: '🪖', title: 'Military Unit', href: '#mu'      },
  ];

  /* ── Card layout (localStorage) ──
   *  Cards sit in explicit columns, so a card only moves when it's dragged:
   *  dropping one never reshuffles the others between columns. A layout is
   *  saved per column count (a wide screen fits 3, a phone 1); a count with
   *  no saved layout deals the cards out round-robin, in the reading order
   *  of another saved layout or else the default order. Hidden (paused)
   *  cards keep their saved slot, and new cards join the shortest column. */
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
    const cols = currentLayout(), n = cols.length;
    const prev = readLayouts()[n];
    if (isLayout(prev)) {   // put hidden cards back where they were
      const shown = new Set(cols.flat());
      prev.forEach((c, ci) => c.forEach((k, i) => {
        if (cols[ci] && !shown.has(k) && CARDS.some(x => x.key === k)) cols[ci].splice(Math.min(i, cols[ci].length), 0, k);
      }));
    }
    writeLayouts({ ...readLayouts(), [n]: cols });
    syncResetOrder();
  }
  function syncResetOrder() { $resetOrder?.classList.toggle('hidden', !Object.keys(readLayouts()).length || !cardEls.size); }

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
  function setError(key, msg) { setBody(key, `<div class="dash-err">${escapeHtml(msg)}</div>`); }
  function setHref(key, href) { const a = document.querySelector(`#dash-card-${key} .dash-open`); if (a) a.setAttribute('href', href); }
  // The card writers for one run, which do nothing once a later run starts.
  function cardWriter(live) {
    const when = (fn) => (...args) => { if (live()) fn(...args); };
    return { live, setBody: when(setBody), setNote: when(setNote), setError: when(setError), setHref: when(setHref) };
  }
  // Big lead figure + supporting line, used by the simpler cards.
  function lead(value, sub) { return `<div class="dash-lead">${value}</div><div class="dash-sub">${sub}</div>`; }

  /* ── Card: Wealth Trend ── (toie-style: one chart; switch the metric via
   *  tabs — Total / Companies / Items / Money / Gear / Weapons — and the
   *  bucket via Day / Week / Month. The headline, delta and line colour all
   *  follow the selected metric.) ───────────────────────────────────── */
  const WEALTH_METRICS = [
    ['total',      'Total',     'var(--accent)'],
    ['companies',  'Companies', '#60a5fa'],
    ['items',      'Items',     '#fbbf24'],
    ['money',      'Money',     '#34d399'],
    ['equipments', 'Gear',      '#a78bfa'],
    ['weapons',    'Weapons',   '#f87171'],
  ];
  const wealthState = { snaps: [], metric: 'total', ...loadWealthView('week') };

  async function fillWealth(full, v) {
    try {
      const w = full?.stats?.wealth;
      if (!w || typeof w !== 'object') { v.setBody('wealth', lead('–', 'No wealth data available.')); return; }
      const hist = await fetchJsonUrl(`data/wealth/${full._id}.json?t=${Math.floor(Date.now() / 30000)}`).catch(() => null);
      // The chart state is shared, so a later run's account keeps it.
      if (!v.live()) return;
      let snaps = (hist && Array.isArray(hist.snapshots)) ? hist.snapshots.filter(s => typeof s.total === 'number') : [];
      // Live "now" point carries every component so every metric tab matches.
      snaps = snaps.concat([{ t: new Date().toISOString(), live: true, companies: w.companies, items: w.items, money: w.money, equipments: w.equipments, weapons: w.weapons, total: w.total }]);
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
          <div class="dash-seg wrap" data-group="metric">${metricTabs}</div>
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

  /* ── Wealth bucketing + charts ──
   *  Buckets the full snapshot history by day / week / month (one point per
   *  bucket = the latest reading in it), so the chart uses ALL stored
   *  history, not just the endpoints. */
  function bucketKey(iso, bucket, now) {
    const d = new Date(iso); if (isNaN(d)) return null;
    if (bucket === 'month') return wealthMonthBucketKey(iso, now);
    if (bucket === 'week')  return wealthWeekBucketKey(iso, now);
    return iso.slice(0, 10);
  }
  function bucketedSeries(snaps, key, bucket, now = new Date()) {
    const m = new Map();
    for (const s of snaps) {
      const bk = bucketKey(s.t, bucket, now); if (!bk) continue;
      const v = s[key]; if (typeof v !== 'number') continue;
      const prev = m.get(bk); if (!prev || s.t > prev.t) m.set(bk, { t: s.t, v });
    }
    const pts = [...m.values()].sort((a, b) => new Date(a.t) - new Date(b.t));
    // Start the line at the range's first reading, which its bucket's latest
    // reading would otherwise hide (a week range would start 6 days late).
    const open = snaps.filter(s => typeof s[key] === 'number').reduce((a, s) => (!a || s.t < a.t ? s : a), null);
    if (open && pts.length && pts[0].t !== open.t) pts.unshift({ t: open.t, v: open[key] });
    return pts;
  }

  // preserveAspectRatio "none" stretches to full width; non-scaling-stroke
  // keeps the 2px line crisp despite the horizontal scaling.
  const CW = 600, CPAD = { t: 8, r: 6, b: 6, l: 6 };
  function geom(points, height) {
    const vals = points.map(p => p.v);
    const min = Math.min(...vals), max = Math.max(...vals), span = (max - min) || 1;
    const n = points.length, pw = CW - CPAD.l - CPAD.r, ph = height - CPAD.t - CPAD.b;
    const times = points.map(p => new Date(p.t).getTime());
    const timeSpan = times[n - 1] - times[0];
    const x = i => CPAD.l + (timeSpan ? (times[i] - times[0]) / timeSpan * pw : pw / 2);
    const y = v => CPAD.t + ph - ((v - min) / span) * ph;
    return { x, y, n, baseY: CPAD.t + ph };
  }
  function areaSvg(points, { color, gradId, height, hlId }) {
    const g = geom(points, height);
    const line = points.map((p, i) => `${i ? 'L' : 'M'}${g.x(i).toFixed(1)} ${g.y(p.v).toFixed(1)}`).join('');
    const area = `${line} L${g.x(g.n - 1).toFixed(1)} ${g.baseY} L${g.x(0).toFixed(1)} ${g.baseY} Z`;
    const hl = hlId ? `<line id="${hlId}" class="dash-chart-hl" x1="0" y1="${CPAD.t}" x2="0" y2="${g.baseY}" style="display:none" vector-effect="non-scaling-stroke"/>` : '';
    return `<svg class="dash-chart" style="height:${height}px" viewBox="0 0 ${CW} ${height}" preserveAspectRatio="none" aria-hidden="true">
      <defs><linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="${color}" stop-opacity="0.30"/><stop offset="1" stop-color="${color}" stop-opacity="0"/>
      </linearGradient></defs>
      <path d="${area}" fill="url(#${gradId})"/>
      <path d="${line}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>${hl}
    </svg>`;
  }
  function renderWealth() {
    const { snaps, metric, bucket, range } = wealthState;
    const [key, label, color] = WEALTH_METRICS.find(m => m[0] === metric) || WEALTH_METRICS[0];

    const now = new Date();
    const $lead = document.getElementById('dash-wlead');
    if ($lead) {
      const d = wealthDelta(snaps, key, range, now);
      if (!d) { $lead.innerHTML = `<div class="dash-wlead-row"><span class="dash-lead">–</span></div>`; }
      else {
        const cls = d.change >= 0 ? 'dash-pos' : 'dash-neg';
        const arrow = d.change >= 0 ? '▲' : '▼';
        $lead.innerHTML = `<div class="dash-wlead-row">
          <span class="dash-lead">₿${fmtK(d.cur)}</span>
          <span class="dash-wdelta ${cls}">${arrow} ₿${fmtK(Math.abs(d.change))}${d.pctv != null ? ` (${pct(d.pctv)})` : ''} since ${escapeHtml(fmtDateShort(d.since))}</span>
          <span class="dash-wmetric" style="color:${color}">· ${escapeHtml(label)}</span>
        </div>`;
      }
    }

    const cont = document.getElementById('dash-wchart'); if (!cont) return;
    const pts = bucketedSeries(wealthSnapshotsInRange(snaps, range, now), key, bucket, now);
    if (pts.length < 2) { cont.innerHTML = `<div class="dash-chart-note">Only ${pts.length} ${bucket}-point in this range. Try Day or a wider range.</div>`; return; }
    cont.innerHTML = `<div class="dash-chart-wrap">
      ${areaSvg(pts, { color, gradId: 'g_w', height: 130, hlId: 'dash-chl' })}
      <div class="dash-chart-tip" id="dash-chart-tip"></div>
      <div class="dash-chart-axis"><span>${escapeHtml(fmtDateShort(pts[0].t))}</span><span class="dash-chart-hint">tap chart for a date</span><span>now</span></div>
    </div>`;
    wireChartHover(pts);
  }
  function wireWealthTabs() {
    const card = document.getElementById('dash-card-wealth'); if (!card) return;
    const syncRangeControls = () => {
      const { buckets } = wealthRange(wealthState.range);
      card.querySelectorAll('[data-group="range"] .dash-seg-btn').forEach(b => b.classList.toggle('active', b.dataset.val === wealthState.range));
      card.querySelectorAll('[data-group="bucket"] .dash-seg-btn').forEach(b => {
        b.disabled = !buckets.includes(b.dataset.val);
        b.classList.toggle('active', b.dataset.val === wealthState.bucket);
      });
    };
    syncRangeControls();
    card.addEventListener('click', e => {
      const btn = e.target.closest('.dash-seg-btn'); if (!btn || btn.disabled) return;
      const group = btn.parentElement.dataset.group, val = btn.dataset.val;
      if (group === 'metric') {
        wealthState.metric = val;
        btn.parentElement.querySelectorAll('.dash-seg-btn').forEach(b => b.classList.toggle('active', b === btn));
      } else if (group === 'range') {
        wealthState.range = val;
        wealthState.bucket = wealthBucketFor(val, wealthState.bucket);
        saveWealthView(wealthState.range, wealthState.bucket);
        syncRangeControls();
      } else {
        wealthState.bucket = val;
        saveWealthView(wealthState.range, wealthState.bucket);
        syncRangeControls();
      }
      renderWealth();
    });
  }
  function wireChartHover(points) {
    const svg = document.querySelector('#dash-card-wealth .dash-chart');
    const hl  = document.getElementById('dash-chl');
    const tip = document.getElementById('dash-chart-tip');
    if (!svg || !hl || !tip) return;
    const g = geom(points, 130);
    const move = (clientX) => {
      const r = svg.getBoundingClientRect();
      const sx = (clientX - r.left) / r.width * CW;
      let best = 0, bd = Infinity;
      for (let i = 0; i < g.n; i++) { const d = Math.abs(g.x(i) - sx); if (d < bd) { bd = d; best = i; } }
      hl.setAttribute('x1', g.x(best)); hl.setAttribute('x2', g.x(best)); hl.style.display = '';
      tip.textContent = `₿${fmtK(points[best].v)} · ${fmtDateShort(points[best].t)}`;
      tip.style.left = `${Math.min(Math.max((g.x(best) / CW) * r.width, 30), r.width - 30)}px`;
      tip.style.opacity = 1;
    };
    svg.addEventListener('mousemove', e => move(e.clientX));
    svg.addEventListener('touchmove', e => { if (e.touches[0]) move(e.touches[0].clientX); }, { passive: true });
    svg.addEventListener('mouseleave', () => { hl.style.display = 'none'; tip.style.opacity = 0; });
  }
  function fmtDateShort(iso) {
    try { return new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }); } catch { return '?'; }
  }

  /* ── Card: Military Unit ─────────────────────────────────────────── */
  async function fillMU(full, v) {
    try {
      if (!full.mu) {
        v.setHref('mu', `#mu?u=${encodeURIComponent(full.username)}`);
        v.setBody('mu', `${pill('Not in a unit', 'loss')}
          <div class="dash-sub">Join an Irish military unit to fight together and earn rewards.</div>`);
        return;
      }
      const mu = await db_trpc('mu.getById', { muId: full.mu }).catch(() => null);
      const name = mu?.name || 'your unit';
      const members = Array.isArray(mu?.members) ? mu.members.length : null;
      const link = `<a href="${GAME_BASE}/mu/${escapeHtml(full.mu)}" target="_blank" rel="noopener">${escapeHtml(name)}</a>`;
      const chips = members != null ? `<div class="dash-chips">${chip('Members', members)}</div>` : '';
      // Irish or not only when the unit loaded and names its country.
      if (!mu) {
        v.setBody('mu', `${pill('Unit details unavailable', 'muted')}
          <div class="dash-sub">You're in ${link}, but its details couldn't be loaded, so where it's based is unknown.</div>`);
      } else if (!mu.country) {
        v.setBody('mu', `${pill('Base unknown', 'muted')}
          <div class="dash-sub">Member of ${link}. The game doesn't say which country it's based in.</div>${chips}`);
      } else if (mu.country === IRELAND_COUNTRY_ID) {
        v.setBody('mu', `${pill('🇮🇪 Irish unit', 'ok')}
          <div class="dash-sub">Member of ${link}.</div>${chips}`);
      } else {
        v.setBody('mu', `${pill('Not Irish-based', 'warn')}
          <div class="dash-sub">You're in ${link}, which isn't Irish-based. Consider an Irish unit.</div>${chips}`);
      }
    } catch (e) { v.setError('mu', `Couldn't load unit: ${e.message}`); }
  }

  /* ── Card: Buddy system ──────────────────────────────────────────── */
  // The Irish buddy pool: buddies (Irish managers), open slots, the
  // player's own manager job, and the players free to manage, most open
  // slots first, using Buddy Finder's own scan.
  async function fillBuddy(full, v) {
    const u = encodeURIComponent(full.username);
    try {
      const { mine, roster } = await BuddyFinderTool.loadBuddyPool(full);
      const n = mine.buddies.length;
      v.setNote('buddy', `${mine.openSlots} open slot${mine.openSlots === 1 ? '' : 's'}`);
      const link = b => `<a href="${GAME_BASE}/user/${escapeHtml(b._id)}" target="_blank" rel="noopener">${escapeHtml(b.username)}</a>`;
      const job = mine.job
        ? ` You manage a company for ${mine.employer ? link(mine.employer) : 'an Irish player'}.`
        : ' You are free to manage a company for someone.';
      const status = n
        ? `<div class="dash-statline">${pill(`🤝 ${n} ${n === 1 ? 'buddy' : 'buddies'}`, 'ok')}</div>`
        : `<div class="dash-note">${pill('No buddies', 'muted')}<span>You could use some buddies${mine.openSlots > 1 ? `, one for each of your ${mine.openSlots} ${mine.disabled ? 'active ' : ''}companies` : ''}.${job}</span></div>`;
      const free = roster.filter(p => p.id !== full._id && ManagerCore.canManage(p)).sort(ManagerCore.rankRoster);
      const row = (p, i) => `<div class="dash-row">
          <div class="dash-row-main">
            <div class="dash-row-title"><span class="dash-rank">${i + 1}</span><a href="${GAME_BASE}/user/${escapeHtml(p.user._id)}" target="_blank" rel="noopener"><strong>${escapeHtml(p.user.username)}</strong></a></div>
            <span class="dash-top-v">${ManagerCore.points(p.user)}<small> points</small></span>
          </div>
          <div class="dash-sub small">${p.openSlots} of ${p.companies} manager job${p.companies === 1 ? '' : 's'} available${p.disabled ? ` · ${p.disabled} disabled` : ''}</div>
        </div>`;
      const list = free.length
        ? `<div class="dash-top"><div class="dash-top-h">Free to manage<span>${free.length} player${free.length === 1 ? '' : 's'}, most jobs available first</span></div><div class="dash-rows">${free.slice(0, 3).map(row).join('')}</div></div>`
        : '<div class="dash-sub">No Irish players are free to manage right now.</div>';
      v.setBody('buddy', `${status}${list}`);
    } catch (e) { v.setError('buddy', `Couldn't load the buddy pool: ${e.message}`); }
  }

  /* ── Card: Managers ── inactive managers first. Vacancies belong to the
   *  Buddy card, so they only get a footer link here. A manager whose
   *  status couldn't be read stays "unknown", never inactive. */
  async function fillClockin(full, v) {
    try {
      const rows = await ClockInTool.loadRows(full._id);
      if (!rows.length) {
        v.setBody('clockin', lead('No companies', 'No active companies found for this account.'));
        return;
      }
      const u = encodeURIComponent(full.username);
      const contracts = rows.filter(r => r.manager);
      const vacant = rows.length - contracts.length;
      v.setNote('clockin', contracts.length ? `${contracts.length} manager${contracts.length === 1 ? '' : 's'}` : '');
      if (!contracts.length) {
        v.setBody('clockin', `<div class="dash-lead">No managers</div><div class="dash-sub">None of your ${rows.length} companies has a manager, so there is nothing to watch here. <a href="#buddy-finder?u=${u}">Find a buddy →</a></div>`);
        return;
      }
      const now = Date.now();
      const time = v => { const ms = v ? new Date(v).getTime() : NaN; return Number.isFinite(ms) ? ms : null; };
      const ago = v => {
        const ms = time(v);
        if (ms == null) return null;
        const min = Math.max(0, (now - ms) / 60000);
        return min < 1 ? 'now' : min < 60 ? `${Math.round(min)}m` : min < 2880 ? `${Math.round(min / 60)}h` : `${Math.round(min / 1440)}d`;
      };
      const lastLogin = r => time(r.profile?.dates?.lastConnectionAt) ?? 0;
      const stalest = (a, b) => lastLogin(a) - lastLogin(b);
      const inactive = contracts.filter(r => r.manager.isInactive === true).sort(stalest);
      const active = contracts.filter(r => r.manager.isInactive === false).sort(stalest);
      const unknown = contracts.filter(r => r.manager.isInactive !== true && r.manager.isInactive !== false);

      const n = contracts.length;
      const head = inactive.length
        ? `<div class="dash-mgr-head"><span class="dash-mgr-big dash-neg">${inactive.length}</span><span>of ${n} managers ${inactive.length === 1 ? 'is' : 'are'} inactive</span></div>`
        : `<div class="dash-mgr-head"><span class="dash-mgr-big">${active.length}/${n}</span><span>managers active${unknown.length ? `, ${unknown.length} unknown` : ''}</span></div>`;
      const seg = (cls, count) => count ? `<i class="${cls}" style="flex:${count}"></i>` : '';
      const bar = `<div class="dash-mgr-bar">${seg('bad', inactive.length)}${seg('unk', unknown.length)}${seg('ok', active.length)}</div>
        <div class="dash-mgr-keys">${[['bad', inactive, 'inactive'], ['unk', unknown, 'unknown'], ['ok', active, 'active']]
          .filter(([, list]) => list.length).map(([cls, list, label]) => `<span><i class="dash-mgr-dot ${cls}"></i>${list.length} ${label}</span>`).join('')}</div>`;
      const row = r => {
        const kind = r.manager.isInactive === true ? 'bad' : r.manager.isInactive === false ? 'ok' : 'unk';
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
      const rest = active.length
        ? `<details class="dash-more"><summary>Show ${active.length} active manager${active.length === 1 ? '' : 's'}</summary><div class="dash-mgr-list">${active.map(row).join('')}</div></details>`
        : '';
      const foot = vacant
        ? `<div class="dash-mgr-foot">${vacant} ${vacant === 1 ? 'company has' : 'companies have'} no manager. <a href="#buddy-finder?u=${u}">Find a buddy →</a></div>`
        : '';
      v.setBody('clockin', head + bar + list + rest + foot);
    } catch (e) { v.setError('clockin', `Couldn't load managers: ${e.message}`); }
  }

  /* ── Card: Top products ── (most profitable product, from the full
   *  tool's own loader and maths so the two can't disagree) ─────────── */
  async function fillProducts(full, v) {
    try {
      const PP = ProductPickerTool;
      const name = code => ITEMS[code]?.name || code;
      const model = await PP.loadModel(full);
      const { rows } = PP.productRows(model);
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

      // One ranked list, the best product first and a little larger.
      const row = (r, i) => `<div class="dash-row dash-product${i ? '' : ' best'}">
          <div class="dash-row-main">
            <div class="dash-row-title"><span class="dash-rank">${i + 1}</span>${iconHtml(r.code)} <strong>${escapeHtml(name(r.code))}</strong>${r.owned ? ' ' + pill(`You make ×${r.owned}`, 'ok') : ''}</div>
            <span class="dash-top-v" title="Margin per production point, based on recent market trades">${r.mg.perPP.toFixed(3)}<small>/PP</small></span>
          </div>
        </div>`;

      v.setBody('products', `
        ${warn}
        <div class="dash-rows dash-products">${ranked.slice(0, 3).map(row).join('')}</div>
        <p class="dp-muted dash-products-note">Margin per production point at current prices. Rankings change, and switching products affects employee specialisation and trait bonuses.</p>`);
    } catch (e) { v.setError('products', `Couldn't load products: ${e.message}`); }
  }

  /* --- Card: Employee Training ---
   *  Loads through the Training page itself (EmployeeTrainingTool.summary),
   *  so its numbers match the page's Overview and opening it is instant.
   *  Top to bottom: the profit a day there is to gain, split by where it
   *  comes from; energy and today's trainings as meters; then Next actions
   *  in the page's groups (Do now, Spend energy, Assignments, Check), each
   *  row a link to the tab that acts on it. Card pricing and the assignment
   *  planner finish in the background; watch() redraws the card as they land. */
  //  The Training page's watch is held only while the dashboard is open
  //  and the card belongs to the latest run: leaving drops it, coming back
  //  to the same account takes it up again, and a new run starts afresh.
  let trainingUnwatch = null;
  let trainingListener = null;   // the latest run's, once its card has drawn
  function stopTrainingWatch() { trainingUnwatch?.(); trainingUnwatch = null; }
  function startTrainingWatch() {
    if (!trainingUnwatch && trainingListener && mounted) trainingUnwatch = EmployeeTrainingTool.watch(trainingListener);
  }
  async function fillTraining(full, v) {
    const mine = s => s.username.toLowerCase() === full.username.toLowerCase();
    try {
      const s = await EmployeeTrainingTool.summary(full.username);
      if (!v.live() || !mine(s)) return;
      renderTraining(s, v);
      trainingListener = next => { if (v.live() && mine(next)) renderTraining(next, v); };
      startTrainingWatch();
    } catch (e) { v.setError('training', `Couldn't load employees: ${e.message}`); }
  }

  const TRAIN_ROWS = 3;   // rows a group lists before "more"
  function renderTraining(s, v) {
    const u = encodeURIComponent(s.username);
    const link = (q = '') => `#training?u=${u}${q}`;
    const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
    if (!s.employees) { v.setNote('training', ''); v.setBody('training', lead('No employees', 'Hire into one of your companies to start training.')); return; }
    v.setNote('training', plural(s.employees, 'employee'));

    const money = (n, dp = 3) => `${n < 0 ? '−' : '+'}₿${Math.abs(n).toFixed(dp)}`;
    const dur = ms => escapeHtml(formatDuration(ms));
    const b = text => `<strong>${escapeHtml(text)}</strong>`;
    const waiting = { plan: 'Comparing assignments', values: 'Valuing trainings', keep: 'Checking who is worth keeping' }[s.pending];

    // What there is to gain, and where it comes from.
    const sources = !s.gain ? [] : [
      ['asg', 'Assignments', s.gain.assignments, '&tab=assignments'],
      ['train', 'Training', s.gain.training, ''],
      ['hire', 'Hiring', s.gain.hiring, ''],
    ].filter(x => x[2] >= 0.0005);
    const total = sources.reduce((sum, x) => sum + x[2], 0);
    const earning = s.profit == null ? '' : `₿${s.profit.toFixed(2)} a day`;
    const figure = !s.gain ? `<div class="dash-tr-figure flat"><b>Gains unavailable</b></div><p>Product prices didn't load, so nothing here can be valued.</p>`
      : total ? `<div class="dash-tr-figure" title="Extra profit a day at today's prices, averaged over each employee's remaining career: the planner's assignments, and the trainings, hires and replacements your energy pays for before 00:00 UTC."><b>${money(total, 2)}</b> a day to gain</div>
          <p>${earning ? `On top of the ${earning} your employees earn now. ` : ''}Averaged over ${s.plan?.steps && s.plan.horizon !== 'career' ? `the planner's ${plural(s.plan.days, 'day')} and ` : ''}their careers.</p>`
      : `<div class="dash-tr-figure flat"><b>${waiting ? 'Working out what there is to gain' : 'Nothing to gain right now'}</b></div>${earning ? `<p>Your employees earn ${earning}.</p>` : ''}`;
    const split = sources.length > 1 ? `<div class="dash-tr-split" aria-hidden="true">${sources.map(([cls, , n]) => `<i class="${cls}" style="flex:${(n / total).toFixed(4)}"></i>`).join('')}</div>` : '';
    const keys = sources.length ? `<div class="dash-tr-keys">${sources.map(([cls, label, n, q]) =>
      `<a class="dash-tr-key" href="${link(q)}"><i class="${cls}"></i>${sources.length > 1 ? `${label} <b>${money(n, 2)}</b>` : `All from ${label.toLowerCase()}`}</a>`).join('')}</div>` : '';
    const status = waiting ? `<div class="dash-tr-status" role="status"><span class="dash-spinner"></span>${waiting}… the figures may change.</div>` : '';

    // Energy, and today's trainings.
    const share = (n, of) => of > 0 ? Math.max(0, Math.min(100, n / of * 100)).toFixed(1) : 0;
    const meter = (label, value, bar, note) => `<div class="dash-tr-meter">
        <div class="dash-tr-meter-h"><span>${label}</span><b>${value}</b></div>
        <div class="dash-tr-bar" aria-hidden="true">${bar}</div>
        <div class="dash-tr-meter-s">${note}</div>
      </div>`;
    const full = escapeHtml(s.energyFull.replace(/^./, c => c.toLowerCase()));
    const energy = s.energy == null ? meter('Energy', '–', '', 'unavailable')
      : meter('Energy', `${s.energy}${s.energyMax ? `<small> / ${s.energyMax}</small>` : ''}`,
        `<i class="energy" style="width:${share(s.energy, s.energyMax || s.energy)}%"></i>`,
        s.actions > 0 ? `${plural(s.actions, 'action')} · ${full}` : s.tenIn != null ? `10 more in ${dur(s.tenIn)}` : full);
    const trained = !s.trainable ? meter('Trained today', '–', '', 'no trainings left')
      : meter('Trained today', `${s.trained}<small> / ${s.trainable}</small>`,
        `<i class="done" style="width:${share(s.trained, s.trainable)}%"></i><i class="hand" style="width:${share(s.hands, s.trainable)}%"></i>`,
        `${s.hands ? `${plural(s.hands, 'hand')} waiting · ` : ''}resets in ${dur(s.untilReset)}`);

    // Next actions, in the Training page's groups.
    const at = a => `<span class="dash-tr-co">${iconHtml(a.itemCode)}${escapeHtml(a.company)}</span>`;
    const row = ({ icon, what, sub = '', value = '', q = '' }) => `<a class="dash-tr-row" href="${link(q)}">
        <span class="dash-tr-ic" aria-hidden="true">${icon}</span>
        <span class="dash-tr-main">${what}${sub ? `<small>${sub}</small>` : ''}</span>${value ? `<span class="dash-tr-v">${value}</span>` : ''}</a>`;
    const more = (n, word, q, many) => n > 0 ? `<a class="dash-tr-more" href="${link(q)}">${plural(n, `more ${word}`, `more ${many || `${word}s`}`)}</a>` : '';
    const group = (title, meta, rows, cls = '') => rows ? `<h4 class="dash-tr-h${cls}">${title}${meta ? `<span>${meta}</span>` : ''}</h4>${rows}` : '';
    const perDay = n => `<span class="${n < 0 ? 'dash-neg' : 'dash-pos'}">${money(n)}</span><small>/day</small>`;

    const nowRow = a => a.kind === 'hand' ? row({ icon: '🃏', what: `Pick a card for ${b(a.name)}`, sub: `${escapeHtml(a.detail)} · ${at(a)}`, q: `&tab=train&emp=${encodeURIComponent(a.emp)}` })
      : a.kind === 'move' ? row({ icon: '🧭', what: `Move ${b(a.name)} to ${escapeHtml(a.to)}`, sub: `Instead of ${a.detail} them: moving is free · ${at(a)}`, q: '&tab=assignments' })
      : row({ icon: '✂️', what: `Fire ${b(a.name)}`, sub: `${escapeHtml(a.detail.replace(/^./, c => c.toUpperCase()))} · ${at(a)}`, q: `&tab=keep&emp=${encodeURIComponent(a.emp)}` });
    const now = s.now.slice(0, TRAIN_ROWS).map(nowRow).join('') + more(s.now.length - TRAIN_ROWS, 'to do now', '', 'to do now');

    // Self-work sits where the page puts it: after the actions.
    const selfRow = s.selfWork ? row({ icon: '🛠️', what: `Self-work ${plural(s.selfWork.times, 'time')} in ${b(s.selfWork.company)}`,
      sub: `${iconHtml(s.selfWork.itemCode)}${s.selfWork.energy} energy, so the bar isn't full at 00:00 UTC` }) : '';
    const spendRow = a => {
      const value = a.perDay != null ? perDay(a.perDay) : `≈ ${a.pp < 0 ? '−' : '+'}${Math.abs(a.pp).toFixed(1)}<small> PP</small>`;
      return (a.kind === 'hire' ? row({ icon: '➕', what: `Recruit in ${b(a.company)}`, sub: `${iconHtml(a.itemCode)}${escapeHtml(a.detail)}`, value, q: '&tab=hire' })
        : a.kind === 'train' ? row({ icon: '🎓', what: `Train ${b(a.name)}`, sub: `${at(a)} · ${escapeHtml(a.detail)}`, value, q: `&tab=train&emp=${encodeURIComponent(a.emp)}` })
        : row({ icon: '🔁', what: `Replace ${b(a.name)}`, sub: `${at(a)} · ${escapeHtml(a.detail)}`, value, q: `&tab=keep&emp=${encodeURIComponent(a.emp)}` }));
    };
    const spend = s.spend.map(spendRow).join('') + selfRow + more(s.ready - s.spend.length, 'action', '');
    const covers = s.actions == null || !s.ready ? '' : s.actions > 0 ? `energy for ${Math.min(s.actions, s.ready)} of ${s.ready}` : 'no energy yet';

    const part = p => p.kind === 'move' ? `Move ${b(p.who)} to ${escapeHtml(p.to)}`
      : p.kind === 'swap' ? `Swap ${b(p.who)}`
      : p.kind === 'switch' ? `Switch ${b(p.who)} to ${escapeHtml(p.to)}`
      : p.kind === 'give' ? `Give ${b(p.who)} a tool` : `Remove ${b(p.who)}'s tool`;
    const stepIcon = { move: '🧭', swap: '🔀', switch: '🏭', give: '🔧', remove: '🔧' };
    const stepRow = x => row({ icon: stepIcon[x.parts[0].kind], what: part(x.parts[0]), q: '&tab=assignments', value: perDay(x.perDay),
      sub: [...x.parts.slice(1).map(p => `with: ${part(p)}`), ...x.parts.filter(p => p.tool).map(p => escapeHtml(p.tool))].join(' · ') });
    const steps = s.plan?.steps || [];
    const plan = s.plan?.running ? `<div class="dash-tr-wait"><span class="dash-spinner"></span>The planner is comparing assignments…</div>`
      : steps.slice(0, TRAIN_ROWS).map(stepRow).join('') + more(steps.length - TRAIN_ROWS, 'step', '&tab=assignments');
    const planMeta = steps.length ? `${plural(steps.length, 'step')} · ${money(s.plan.gain, 2)} ${s.plan.horizon === 'career' ? 'over their careers' : `over ${plural(s.plan.days, 'day')}`}${s.plan.cancelled ? ', search cut short' : ''}` : '';

    const checkRow = a => a.kind === 'disabled' ? row({ icon: '⏸', q: '&tab=assignments',
        what: a.companies === 1 ? `${b(a.company)} is disabled` : `${b(`${a.companies} companies`)} are disabled`,
        sub: `${plural(a.idle, 'employee')} idle there: no work, training or pay${a.moving ? ` · the planner moves ${a.moving === a.idle ? (a.idle === 1 ? 'them' : 'all of them') : a.moving} out` : ''}` })
      : a.kind === 'nohire' ? row({ icon: '🚫', what: `Don't hire into ${b(a.company)}`, sub: `${iconHtml(a.itemCode)}A new hire there would lose money`, q: '&tab=hire' })
      : row({ icon: '⚠️', what: a.to ? `Move ${b(a.name)} to ${escapeHtml(a.to)}` : `Check ${b(a.name)}'s company`, sub: `${escapeHtml(a.why)} · ${at(a)}`, q: '&tab=assignments' });
    const check = s.check.slice(0, TRAIN_ROWS).map(checkRow).join('') + more(s.check.length - TRAIN_ROWS, 'to check', '', 'to check');

    const list = group('Do now', '', now, ' now') + group('Spend energy', covers, spend) + group('Assignments', planMeta, plan) + group('Check', '', check);
    v.setBody('training', `
      ${s.reload ? `<div class="dash-note"><span>A training choice was recorded on the Training page. <a href="${link()}">Reload your employees there</a> for fresh recommendations.</span></div>` : ''}
      <div class="dash-tr-gain">${figure}${split}${keys}${status}</div>
      <div class="dash-tr-meters">${energy}${trained}</div>
      <div class="dash-tr-list">${list || '<p class="dash-tr-none">Nothing to do right now.</p>'}</div>`);
  }

  // Companies not in a core region the player's country holds, through the
  // Migration Advisor's loader so both agree.
  async function fillMigration(full, v) {
    try {
      const { placements, home } = await AdvisorTool.loadPlacements(full._id, full.country);
      if (!placements.length) {
        v.setBody('migration', lead('No companies', 'Buy a company first.'));
        return;
      }
      v.setNote('migration', `${placements.length} compan${placements.length === 1 ? 'y' : 'ies'}`);
      const homeName = escapeHtml(home?.name || 'your country');
      const away = placements.filter(p => p.status !== 'home');
      if (!away.length) {
        v.setBody('migration', `<div class="dash-statline"><span class="dash-pos">${flag(home?.code)} All ${placements.length} compan${placements.length === 1 ? 'y is' : 'ies are'} home in ${homeName}'s core regions</span></div>`);
        return;
      }
      const foreignTax = placements.reduce((sum, p) => sum + (p.taxAbroad || 0), 0);
      const row = p => {
        const c = p.company;
        const where = `${escapeHtml(p.side.region?.name || '—')}${p.side.country ? ' · ' + escapeHtml(p.side.country.name) : ''}`;
        const verdict = !p.homeSide
          ? '<span class="dash-verdict">No core region to move to</span>'
          : p.status === 'abroad'
          ? `<span class="dash-verdict move">→ ${homeName}<b>${pct(p.gain)} output</b></span>`
          : `<span class="dash-verdict move">→ core region<b>${pct(p.gain)} output</b></span>`;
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
          <span>${who} not in a core region ${homeName} holds${foreignTax > 0 ? `, and about <strong>₿${fmtK(foreignTax)}</strong> of employee tax went abroad this week` : ''}.</span></div>
        <div class="dash-rows">${away.map(row).join('')}</div>`);
    } catch (e) { v.setError('migration', `Couldn't load companies: ${e.message}`); }
  }

  /* ── Orchestration ───────────────────────────────────────────────── */
  /*
   *  No step panel here, so rate-limit waits surface on the status line
   *  instead. Without this the tool sits silent for as long as the API's
   *  window has left to run, which reads as a hang rather than a wait.
   */
  function reportRateLimit(waitMs, itemCount) {
    setStatus(`Rate limited by the game API — retrying ${itemCount} request${itemCount === 1 ? '' : 's'} in ${Math.ceil(waitMs / 1000)}s…`);
  }

  async function run() {
    const raw = $username.value.trim();
    if (!raw) { $username.focus(); return; }

    // A run already going for another account is overtaken, not waited on.
    const id = ++runId;
    const live = () => id === runId;
    stopTrainingWatch();
    trainingListener = null;
    $load.disabled = true;
    setStatus('');
    setRateLimitHandler(reportRateLimit);
    setTrpcCache(true, CACHE_OWNER);   // dedupe the country/profile fetches shared across cards
    cardEls = new Map();
    $grid.classList.remove('cols');
    $grid.innerHTML = `<div class="dash-loading"><span class="dash-spinner"></span> Looking up “${escapeHtml(raw)}”…</div>`;
    syncResetOrder();

    try {
      const lite = await resolveUsername(raw);
      if (!live()) return;
      if (!lite) throw new Error(`No War Era user found with username “${raw}”. Check the spelling and try again.`);
      enforceIrishOnly(lite.country ?? lite.countryId, lite.username);

      const full = await db_trpc('user.getUserById', { userId: lite._id });
      if (!live()) return;
      if (!full) throw new Error(`Couldn't load profile for ${lite.username}.`);

      try { writeHash('dashboard', new URLSearchParams({ u: full.username })); } catch {}
      RecentPlayers.remember(full.username);   // verified canonical name → recent chips
      renderScaffold(full.username);

      const v = cardWriter(live);
      fillClockin(full, v);
      fillWealth(full, v);
      fillMU(full, v);
      fillMigration(full, v);
      fillProducts(full, v);
      fillTraining(full, v);
      fillBuddy(full, v);
    } catch (e) {
      if (!live()) return;
      $grid.innerHTML = '';
      setStatus(e.message, true);
    } finally {
      if (live()) {
        $load.disabled = false;
        // Only release it if it's still ours, matching makeSteps.
        if (getRateLimitHandler() === reportRateLimit) setRateLimitHandler(null);
      }
    }
  }

  // Leaving the dashboard: turn the shared cache off (and clear it) so other
  // views behave exactly as before, and stop following the Training page.
  window.addEventListener('hashchange', () => {
    const view = location.hash.replace(/^#/, '').split('?')[0] || 'home';
    if (view !== 'dashboard' && mounted) { setTrpcCache(false, CACHE_OWNER); stopTrainingWatch(); mounted = false; }
  });

  /* ── Wire-up ─────────────────────────────────────────────────────── */
  $load.addEventListener('click', run);
  $username.addEventListener('keydown', e => { if (e.key === 'Enter') run(); });
  if ($resetOrder) $resetOrder.addEventListener('click', () => {
    try { localStorage.removeItem(LAYOUT_KEY); } catch { /* storage off */ }
    withFlip(() => arrange(colsOf().length));
    syncResetOrder();
  });
  RecentPlayers.mount($recent, u => { $username.value = u; run(); });

  return {
    activate(params) {
      mounted = true;
      const u = (params && params.get && params.get('u')) || new URLSearchParams(location.search).get('u');
      if (u && $username.value.toLowerCase() !== u.toLowerCase()) { $username.value = u; run(); return; }
      // Back to the same account: follow the Training page again.
      startTrainingWatch();
      if (!u && !$username.value) $username.focus();
    },
  };
})();
