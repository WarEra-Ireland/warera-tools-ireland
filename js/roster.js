/*
 *  --- Roster (#roster) ---
 *
 *  Country citizens list with build, pill (buff/debuff) status, health,
 *  hunger, MU and last-online time. Sortable columns + filters.
 *  Useful for war planning. Listed in the Tools tab (#home) as
 *  "Battle Intel".
 *
 *  Loads automatically on open. Country comes from the route (default
 *  Ireland); the picker lists every country in country.getAllCountries,
 *  the alliance's members first.
 *
 *  Data sources (all via the live game API your trpc() helper points at):
 *    - country.getAllCountries                → the country picker
 *    - user.getUsersByCountry (paginated)     → the ids of its citizens
 *    - user.getUserById       (per citizen)   → name, MU, skills, dates, buffs
 *    - mu.getById             (per unique MU) → MU names and pictures
 *
 *  getUserById and not getUserLite: only it has the pill (`buffs`).
 */
const RosterTool = (() => {
  const PAGE_LIMIT = 100;

  // --- Countries ---
  // Keyed by the game's name in lowercase letters only (#roster?country=
  // trinidadandtobago). Ireland is built in so the default roster loads
  // without the list; the rest arrive with country.getAllCountries.
  // `ally` marks the alliance's members, which the picker suggests first.
  // Every other country stays listed: the roster is war intel too.
  const DEFAULT_COUNTRY = 'ireland';
  let countries = { [DEFAULT_COUNTRY]: { id: IRELAND_COUNTRY_ID, code: 'ie', label: 'Ireland', ally: false } };
  let countriesP = null;

  const countryKeyOf = name => name.normalize('NFD').toLowerCase().replace(/[^a-z]/g, '');

  // Resolves to the full map; a failed load is retried on the next call.
  // The alliance's members are marked each time they are known. A failed
  // member lookup marks none and is asked again on the next call.
  function loadCountries() {
    countriesP ??= rs_trpc('country.getAllCountries', {}).then(list => {
      const all = {};
      for (const c of list || []) {
        if (c?._id && c.name) all[countryKeyOf(c.name)] = { id: c._id, code: c.code, label: c.name, ally: false };
      }
      if (all[DEFAULT_COUNTRY]) countries = all;
      return countries;
    }, e => { countriesP = null; throw e; });
    return Promise.all([
      countriesP,
      allianceMembers().catch(e => { console.warn('[roster] alliance lookup failed', e); return null; }),
    ]).then(([map, allies]) => {
      if (allies) for (const c of Object.values(map)) c.ally = allies.has(c.id);
      return map;
    });
  }

  // Sort ordering for the Build column (higher = more combat-leaning).
  const BUILD_ORDER = { combat: 3, mixed: 2, economy: 1, unknown: 0 };

  const ONLINE_FRESH = 24;   // < 24h ago → fresh (green, table cell colour)
  const ONLINE_STALE = 72;   // < 72h ago → stale (amber), else dead (red)

  // Last-online FILTER buckets — separate from the colour bands above,
  // since the filter uses finer/different cutoffs than the cell colouring.
  // Four exclusive bands covering everyone, including never-connected
  // players (who fall into 'over10').
  const ONLINE_FILTER_BANDS = [
    { key: 'under1',  label: '< 1 hour',  maxHours: 1 },
    { key: 'under4',  label: '< 4 hours', maxHours: 4 },
    { key: 'under10', label: '< 10 hours', maxHours: 10 },
    { key: 'over10',  label: '> 10 hours', maxHours: Infinity },
  ];
  function onlineFilterBucket(hoursAgo) {
    if (hoursAgo == null) return 'over10';
    return ONLINE_FILTER_BANDS.find(b => hoursAgo < b.maxHours).key;
  }

  const BAR_LOW  = 50;       // health/hunger % bands for colour
  const BAR_CRIT = 25;

  // --- DOM ---
  const $status   = document.getElementById('roster-status');
  const $content  = document.getElementById('roster-content');
  const $search   = document.getElementById('roster-country-search');
  const $dropdown = document.getElementById('roster-country-dropdown');

  /* ── State ────────────────────────────────────────────────────────── */
  let countryKey = null;     // the country shown or being loaded; none after a failed load, so it can be picked again
  let allRows    = [];        // built once per load, then filtered/sorted in place
  let missing    = [];        // ids of the citizens whose profile couldn't be loaded
  let muInfo     = {};
  let sortKey    = 'name';
  let sortDir    = 'asc';
  let filters    = freshFilters();
  let runId      = 0;
  let loadingKey = null;   // the country being loaded

  // --- Country picker ---
  // Typeahead over the game's country list, matching any part of the name.
  // A pick updates the URL (#roster?country=) and loads that country.
  // An empty search suggests the alliance's members (every country while
  // they aren't known); a typed one lists every match, members first.
  function searchCountries(query) {
    const q = query.trim().toLowerCase();
    const anyAlly = Object.values(countries).some(c => c.ally);
    return Object.entries(countries)
      .filter(([, c]) => q ? c.label.toLowerCase().includes(q) : (c.ally || !anyAlly))
      .sort((a, b) => (b[1].ally - a[1].ally) || a[1].label.localeCompare(b[1].label))
      .slice(0, q ? 8 : undefined); // a typed search is capped so the dropdown never grows unwieldy
  }

  function renderDropdown(matches) {
    if (!matches.length) { $dropdown.classList.add('hidden'); $dropdown.innerHTML = ''; return; }
    $dropdown.innerHTML = matches.map(([key, c]) => `
      <div class="rs-country-opt" data-key="${escapeHtml(key)}">
        <span class="rs-country-flag">${flag(c.code)}</span>
        <span>${escapeHtml(c.label)}</span>
        ${c.ally ? '<span class="rs-country-ally" title="A member of the alliance">Ally</span>' : ''}
      </div>`).join('');
    $dropdown.classList.remove('hidden');
  }

  function selectCountry(key) {
    // Closed for the country already on show too, or the click looks like it did nothing.
    $dropdown.classList.add('hidden');
    $dropdown.innerHTML = '';
    $search.value = '';
    if (!countries[key] || key === countryKey) return;
    countryKey = key;
    writeHash('roster', new URLSearchParams({ country: countryKey }), { push: true });
    run();
  }

  function wireCountryPicker() {
    // The list loads on first use; the dropdown fills in once it has.
    const refresh = () => {
      renderDropdown(searchCountries($search.value));
      loadCountries().then(
        () => { if (document.activeElement === $search) renderDropdown(searchCountries($search.value)); },
        e => setStatus(e.message, true));
    };
    $search.addEventListener('input', refresh);
    $search.addEventListener('focus', refresh);
    document.addEventListener('click', (e) => {
      if (!$dropdown.contains(e.target) && e.target !== $search) {
        $dropdown.classList.add('hidden');
      }
    });
    $dropdown.addEventListener('click', (e) => {
      const opt = e.target.closest('.rs-country-opt');
      if (opt) selectCountry(opt.dataset.key);
    });
    $search.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { $dropdown.classList.add('hidden'); $search.blur(); }
    });
  }

  function freshFilters() {
    return { mu: 'all', build: 'all', pill: 'all',
             healthBelow: 'all', hungerBelow: 'all', online: 'all' };
  }

  const rs_trpc = (ep, input) => trpc(ep, input, { retry: true });

  const { setStatus, reportRateLimit } = makeStatusWithWaits($status);

  // --- Reading a citizen (no DOM) ---

  // Health / hunger live UNDER skills as { currentBarValue, total }. Returns
  // { pct, cur, label } or null if absent. `cur` (raw points) is kept
  // separate from `pct` because each player's `total` (cap) differs with
  // their hunger/health skill level — sorting by % would rank a small-cap
  // player who's "full" (e.g. 4/4) above a bigger-cap player who isn't
  // (e.g. 6/7), which is backwards for war-planning purposes. Sort by
  // raw points (`cur`); use `pct` only for the bar's visual fill width.
  function statBar(user, key) {
    const s = user?.skills?.[key];
    if (!s || typeof s !== 'object') return null;
    const cur = s.currentBarValue, max = s.total;
    if (typeof cur !== 'number' || typeof max !== 'number' || max <= 0) return null;
    const pct = Math.max(0, Math.min(100, (cur / max) * 100));
    return { pct, cur, label: `${Math.round(cur)} / ${Math.round(max)}` };
  }

  // Buffs and debuffs are SEPARATE named fields inside the `buffs` object:
  //   buff   → buffs.buffCodes  (array) + buffs.buffEndAt   (ISO)
  //   debuff → buffs.debuffCodes(array) + buffs.debuffEndAt (ISO)
  // NB: the same code (e.g. "cocain") can be a buff OR a debuff depending
  // which field it's in — so good/bad comes from the FIELD, never the code.
  // We return the raw timestamp; "is it active right now" is decided at
  // render time against the current clock (keeps this function deterministic).
  function parseEffects(user) {
    const b = user?.buffs;
    const grab = (codesKey, endKey) => {
      if (!b) return null;
      const codes = b[codesKey];
      const endStr = b[endKey];
      if (!Array.isArray(codes) || codes.length === 0 || !endStr) return null;
      const until = new Date(endStr).getTime();
      if (!isFinite(until)) return null;
      return { codes, until };
    };
    return {
      buff:   grab('buffCodes',   'buffEndAt'),
      debuff: grab('debuffCodes', 'debuffEndAt'),
    };
  }

  function effectActive(eff, now) {
    return !!eff && eff.until > now;
  }

  function onlineKind(hoursAgo) {
    if (hoursAgo < ONLINE_FRESH) return 'fresh';
    if (hoursAgo < ONLINE_STALE) return 'stale';
    return 'dead';
  }

  // Turn a raw (list + full profile merged) citizen into a display row.
  // Computes everything once so filter/sort never recompute classify/parse.
  function buildRow(c) {
    const lastIso = c?.dates?.lastConnectionAt;
    const lastMs  = lastIso ? new Date(lastIso).getTime() : null;
    // Weekly, because the game keeps no daily damage figure.
    const weeklyDmg = c?.rankings?.weeklyUserDamages?.value;
    return {
      _id:          c._id,
      username:     c.username || c._id,
      avatarUrl:    c.avatarUrl || null,
      mu:           c.mu || null,
      level:        c?.leveling?.level ?? null,
      build:        skillBuild(c.skills),
      health:       statBar(c, 'health'),
      hunger:       statBar(c, 'hunger'),
      effects:      parseEffects(c),
      weeklyDamage: (typeof weeklyDmg === 'number' && isFinite(weeklyDmg)) ? weeklyDmg : null,
      lastConnMs:   (lastMs != null && isFinite(lastMs)) ? lastMs : null,
    };
  }

  // Pill column has its own comparator (not a simple numeric key) because
  // buff and debuff must stay as two separate, non-interleaved groups:
  //
  //   asc  -> all BUFFED  (high time left -> low),
  //           then all DEBUFFED (low time left -> high)
  //   desc -> all DEBUFFED (high time left -> low),
  //           then all BUFFED  (low time left -> high)
  //   un-pilled players always last, in both directions.
  //
  // A single numeric key can't express "group A counts down, then group B
  // counts back up", so this compares rows directly instead of going
  // through the generic compareRows() number-flip path.
  function pillGroup(effects, now) {
    if (effectActive(effects.buff, now))   return 'buff';
    if (effectActive(effects.debuff, now)) return 'debuff';
    return 'none';
  }
  function pillRemainingMs(effects, now) {
    if (effectActive(effects.buff, now))   return effects.buff.until - now;
    if (effectActive(effects.debuff, now)) return effects.debuff.until - now;
    return null;
  }
  function comparePill(a, b, dir, now) {
    const ga = pillGroup(a.effects, now), gb = pillGroup(b.effects, now);
    if (ga === 'none' && gb === 'none') return 0;
    if (ga === 'none') return 1;     // un-pilled always sinks to the bottom
    if (gb === 'none') return -1;

    const leadGroup = dir === 'asc' ? 'buff' : 'debuff'; // which group goes first
    if (ga !== gb) return ga === leadGroup ? -1 : 1;

    // Same group: leading group counts DOWN (high->low), trailing group
    // counts back UP (low->high).
    const ra = pillRemainingMs(a.effects, now), rb = pillRemainingMs(b.effects, now);
    return ga === leadGroup ? (rb - ra) : (ra - rb);
  }

  const SORTERS = {
    name:    (r) => r.username.toLowerCase(),
    level:   (r) => r.level ?? -1,
    build:   (r) => BUILD_ORDER[r.build.kind],
    health:  (r) => r.health ? r.health.cur : -1,
    hunger:  (r) => r.hunger ? r.hunger.cur : -1,
    weekly:  (r) => r.weeklyDamage ?? -1,
    online:  (r) => r.lastConnMs ?? -Infinity,
    mu:      (r, ctx) => (ctx.muInfo[r.mu]?.name || '').toLowerCase(),
  };

  function compareRows(a, b, key, dir, ctx) {
    if (key === 'pill') return comparePill(a, b, dir, ctx.now);   // bespoke: see comparePill
    const va = SORTERS[key](a, ctx), vb = SORTERS[key](b, ctx);
    const c = typeof va === 'string' ? va.localeCompare(vb) : va < vb ? -1 : va > vb ? 1 : 0;
    return dir === 'asc' ? c : -c;
  }

  // All filters AND together. now is needed for pill/online (time-based).
  function matchesFilters(row, f, now) {
    if (f.mu !== 'all' && row.mu !== f.mu) return false;

    if (f.build !== 'all' && row.build.kind !== f.build) return false;

    if (f.pill !== 'all') {
      const hasBuff   = effectActive(row.effects.buff, now);
      const hasDebuff = effectActive(row.effects.debuff, now);
      if (f.pill === 'buffed'   && !hasBuff)               return false;
      if (f.pill === 'debuffed' && !hasDebuff)             return false;
      if (f.pill === 'clean'    && (hasBuff || hasDebuff)) return false;
    }

    if (f.healthBelow !== 'all') {
      const thr = Number(f.healthBelow);
      if (!row.health || row.health.pct >= thr) return false;
    }
    if (f.hungerBelow !== 'all') {
      const thr = Number(f.hungerBelow);
      if (!row.hunger || row.hunger.pct >= thr) return false;
    }

    if (f.online !== 'all') {
      const hoursAgo = row.lastConnMs == null ? null : (now - row.lastConnMs) / 3600000;
      if (onlineFilterBucket(hoursAgo) !== f.online) return false;
    }
    return true;
  }

  /* ── Formatting helpers ───────────────────────────────────────────── */
  function fmtAgoHours(hoursAgo) {
    if (hoursAgo < 1) return 'just now';
    if (hoursAgo < 24) return `${Math.floor(hoursAgo)}h ago`;
    return `${Math.floor(hoursAgo / 24)}d ago`;
  }

  function fmtRemaining(ms) {
    const mins = Math.floor(ms / 60000);
    if (mins < 60) return `${mins}m`;
    const h = Math.floor(mins / 60), m = mins % 60;
    return m ? `${h}h ${m}m` : `${h}h`;
  }

  /* ═══════════════════════════════════════════════════════════════════
   *  DATA FETCHERS
   * ═══════════════════════════════════════════════════════════════════ */

  async function fetchAllCitizens(countryId) {
    const items = [];
    let cursor = null, safety = 0;
    while (safety++ < 200) {
      const input = { countryId, limit: PAGE_LIMIT };
      if (cursor) input.cursor = cursor;
      const page = await rs_trpc('user.getUsersByCountry', input);
      const arr = page?.items ?? [];
      items.push(...arr);
      const next = page?.nextCursor;
      if (!next || arr.length === 0) break;
      cursor = next;
    }
    return items;
  }

  // Hydrate each citizen with the FULL profile (getUserById), sent as tRPC
  // batches so a few hundred citizens cost a handful of requests instead of
  // one each. The listing holds only ids, so a citizen whose profile fails has
  // nothing to show: they come back in `missing` instead.
  async function fetchFullProfiles(citizens) {
    const fulls = await trpcManyValues('user.getUserById',
      citizens.map(c => ({ userId: c._id })));
    return {
      loaded:  citizens.flatMap((c, index) => fulls[index] ? [{ ...c, ...fulls[index] }] : []),
      missing: citizens.filter((_, index) => !fulls[index]).map(c => c._id),
    };
  }

  async function fetchMuNames(citizens) {
    const muIds = [...new Set(citizens.map(c => c.mu).filter(Boolean))];
    const info = {};
    const mus = await trpcManyValues('mu.getById', muIds.map(muId => ({ muId })));
    mus.forEach((mu, index) => {
      if (mu?.name) info[muIds[index]] = { name: mu.name, avatarUrl: mu.avatarUrl || null };
    });
    return info;
  }

  /* ═══════════════════════════════════════════════════════════════════
   *  ICONS
   *  Small inline SVGs (no icon font / CDN dependency — none is loaded
   *  on the site, so these are hand-sized to match: 12-13px, 1.6 stroke,
   *  currentColor so they pick up the surrounding chip's text colour
   *  (which is already a CSS variable, so dark/light both just work).
   * ═══════════════════════════════════════════════════════════════════ */
  const ICONS = {
    // The game's own icons for a buff (mdi-pill) and a debuff (mdi-pill-off).
    arrowUp:  '<svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M4.22,11.29L11.29,4.22C13.64,1.88 17.43,1.88 19.78,4.22C22.12,6.56 22.12,10.36 19.78,12.71L12.71,19.78C10.36,22.12 6.56,22.12 4.22,19.78C1.88,17.43 1.88,13.64 4.22,11.29M5.64,12.71C4.59,13.75 4.24,15.24 4.6,16.57L10.59,10.59L14.83,14.83L18.36,11.29C19.93,9.73 19.93,7.2 18.36,5.64C16.8,4.07 14.27,4.07 12.71,5.64L5.64,12.71Z"/></svg>',
    arrowDown:'<svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M22.11 21.46L2.39 1.73L1.11 3L6.81 8.7L4.22 11.29C1.88 13.64 1.88 17.43 4.22 19.78C6.56 22.12 10.36 22.12 12.71 19.78L15.3 17.19L20.84 22.73L22.11 21.46M4.6 16.57C4.24 15.24 4.59 13.75 5.64 12.71L8.23 10.12L9.64 11.53L4.6 16.57M10.78 7.58L9.36 6.16L11.29 4.22C13.64 1.88 17.43 1.88 19.78 4.22C22.12 6.56 22.12 10.36 19.78 12.71L17.85 14.65L16.43 13.23L18.36 11.29C19.93 9.73 19.93 7.2 18.36 5.64C16.8 4.07 14.27 4.07 12.71 5.64L10.78 7.58Z"/></svg>',
    sword:    '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="5" y1="19" x2="19" y2="5"/><polyline points="13 5 19 5 19 11"/><line x1="19" y1="19" x2="5" y2="5"/><polyline points="11 5 5 5 5 11"/></svg>',
    coin:     '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8"/><path d="M9.5 9.5c0-1.2 1-2 2.5-2s2.5.8 2.5 2-1 1.6-2.5 2.5-2.5 1.3-2.5 2.5 1 2 2.5 2 2.5-.8 2.5-2"/></svg>',
    overlap:  '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="9.5" cy="12" r="6.5"/><circle cx="14.5" cy="12" r="6.5"/></svg>',
  };

  /* ═══════════════════════════════════════════════════════════════════
   *  RENDERING
   * ═══════════════════════════════════════════════════════════════════ */
  function renderBar(stat) {
    if (!stat) return '<span class="rs-bar-val">–</span>';
    let cls = '';
    if (stat.pct <= BAR_CRIT) cls = 'crit';
    else if (stat.pct <= BAR_LOW) cls = 'low';
    return `<span class="rs-bar ${cls}"><i style="width:${stat.pct.toFixed(0)}%"></i></span>
            <span class="rs-bar-val">${escapeHtml(stat.label)}</span>`;
  }

  function renderBuild(build) {
    const labels = { combat: 'War Mode', economy: 'Economy', mixed: 'Mixed', unknown: '–' };
    const icon   = { combat: ICONS.sword, economy: ICONS.coin, mixed: ICONS.overlap, unknown: '' };
    const tooltip = build.ratio != null
      ? `${Figures.num(build.ratio, 0)}% combat skills`
      : 'Too few skill points to classify';
    return `<span class="rs-build ${build.kind}" title="${tooltip}">${icon[build.kind]}${labels[build.kind]}</span>`;
  }

  // Any ACTIVE buff or debuff with its time left. The pill's code (e.g.
  // "cocain") is in the tooltip only. The game never runs both at once.
  function renderPill(effects, now) {
    const out = [];
    if (effectActive(effects.buff, now)) {
      const codes = effects.buff.codes.map(escapeHtml).join(', ');
      out.push(`<span class="rs-eff rs-buff" title="${codes}">${ICONS.arrowUp}Pill · ${fmtRemaining(effects.buff.until - now)}</span>`);
    }
    if (effectActive(effects.debuff, now)) {
      const codes = effects.debuff.codes.map(escapeHtml).join(', ');
      out.push(`<span class="rs-eff rs-debuff" title="${codes}">${ICONS.arrowDown}Debuff · ${fmtRemaining(effects.debuff.until - now)}</span>`);
    }
    if (!out.length) return `<span class="rs-eff rs-none">–</span>`;
    return out.join(' ');
  }

  function renderMu(row) {
    if (!row.mu) return `<span class="rs-mu rs-none">none</span>`;
    const info = muInfo[row.mu];
    const name = info?.name || 'unit not loaded';
    return `<span class="rs-mu">${avatarHtml('rs-mu-avatar', name, info?.avatarUrl)}<a href="${GAME_BASE}/mu/${escapeHtml(row.mu)}" target="_blank" rel="noopener">${escapeHtml(name)}</a></span>`;
  }

  function renderOnline(row) {
    if (row.lastConnMs == null) return `<span class="rs-online dead">never</span>`;
    const hoursAgo = (Date.now() - row.lastConnMs) / 3600000;
    return `<span class="rs-online ${onlineKind(hoursAgo)}">${escapeHtml(fmtAgoHours(hoursAgo))}</span>`;
  }

  // Abbreviates as the game's own cards do: 3 significant figures, trailing
  // zeros trimmed (3,496,461 is 3.5M; 9,439,967 is 9.44M).
  function abbreviated(v) {
    const x = Number(v.toPrecision(3)), step = [[1e9, 'B'], [1e6, 'M'], [1000, 'K']].find(([size]) => x >= size);
    return step ? `${Figures.num(x / step[0], 0, 2)}${step[1]}` : Figures.num(x, 0);
  }

  function renderWeekly(row) {
    if (row.weeklyDamage == null) return `<span class="rs-online dead">–</span>`;
    return `<span title="${Figures.num(row.weeklyDamage)}">${abbreviated(row.weeklyDamage)}</span>`;
  }

  // Column definitions drive both the header (with sort arrows) and which
  // SORTERS key each click uses.
  const COLUMNS = [
    { key: 'name',   label: 'Player' },
    { key: 'level',  label: 'Lvl' },
    { key: 'build',  label: 'Build' },
    { key: 'pill',   label: 'Pill' },
    { key: 'health', label: 'Health' },
    { key: 'hunger', label: 'Hunger' },
    { key: 'weekly', label: 'Weekly dmg' },
    { key: 'mu',     label: 'MU' },
    { key: 'online', label: 'Last online' },
  ];

  function renderHeader() {
    return COLUMNS.map(col => {
      const active = col.key === sortKey;
      const arrow = active ? (sortDir === 'asc' ? ' ▲' : ' ▼') : '';
      const ariaSort = active ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none';
      return `<th class="rs-th${active ? ' active' : ''}" data-sort="${col.key}"
                  role="button" tabindex="0" aria-sort="${ariaSort}">${escapeHtml(col.label)}${arrow}</th>`;
    }).join('');
  }

  function renderSummary(shownRows, now) {
    let combat = 0, economy = 0, mixed = 0, unknown = 0, buffed = 0, debuffed = 0;
    let healthSum = 0, healthN = 0, hungerSum = 0, hungerN = 0;
    for (const r of shownRows) {
      if (r.build.kind === 'combat') combat++;
      else if (r.build.kind === 'economy') economy++;
      else if (r.build.kind === 'mixed') mixed++;
      else unknown++;
      if (effectActive(r.effects.buff, now)) buffed++;
      if (effectActive(r.effects.debuff, now)) debuffed++;
      // Average is over players who HAVE a health/hunger reading — not
      // shownRows.length — so a few missing/unparseable profiles don't
      // silently drag the average down.
      if (r.health) { healthSum += r.health.pct; healthN++; }
      if (r.hunger) { hungerSum += r.hunger.pct; hungerN++; }
    }
    const filtered = shownRows.length !== allRows.length;
    const avgHealth = healthN ? Math.round(healthSum / healthN) : null;
    const avgHunger = hungerN ? Math.round(hungerSum / hungerN) : null;
    return `
      <div class="rs-summary">
        <span><strong>${shownRows.length}</strong>${filtered ? ` of ${allRows.length}` : ''} shown</span>
        <span><strong>${combat}</strong> war mode</span>
        <span><strong>${economy}</strong> economy</span>
        <span><strong>${mixed}</strong> mixed</span>
        ${unknown ? `<span><strong>${unknown}</strong> too new</span>` : ''}
        <span><strong>${buffed}</strong> buffed</span>
        <span><strong>${debuffed}</strong> debuffed</span>
        <span>avg health <strong>${avgHealth != null ? avgHealth + '%' : '–'}</strong></span>
        <span>avg hunger <strong>${avgHunger != null ? avgHunger + '%' : '–'}</strong></span>
      </div>`;
  }

  function renderRows(rows, now) {
    if (!rows.length) {
      return `<tr><td colspan="${COLUMNS.length}" class="rs-empty">No players match these filters.</td></tr>`;
    }
    return rows.map(r => `
      <tr>
        <td class="rs-name">${avatarHtml('rs-avatar', r.username, r.avatarUrl)}<a href="${GAME_BASE}/user/${escapeHtml(r._id)}" target="_blank" rel="noopener">${escapeHtml(r.username)}</a></td>
        <td>${r.level ?? '–'}</td>
        <td>${renderBuild(r.build)}</td>
        <td>${renderPill(r.effects, now)}</td>
        <td>${renderBar(r.health)}</td>
        <td>${renderBar(r.hunger)}</td>
        <td>${renderWeekly(r)}</td>
        <td>${renderMu(r)}</td>
        <td>${renderOnline(r)}</td>
      </tr>`).join('');
  }

  // What couldn't be loaded, each a link to the game: with no answer there is
  // no name to give. Citizens are left out of the table, units out of the filter.
  function renderMissing() {
    const units = [...new Set(allRows.map(r => r.mu).filter(Boolean))];
    const line = (ids, total, { what, where, link, kind }) => {
      if (!ids.length) return '';
      const one = ids.length === 1;
      const links = ids.slice(0, 10).map((id, i) => `<a href="${GAME_BASE}/${kind}/${escapeHtml(id)}" target="_blank" rel="noopener">${i + 1}</a>`).join(', ');
      return `<div class="status">${ids.length} of ${total} ${what} couldn't be loaded and ${one ? "isn't" : "aren't"} in the ${where}. ${link}${one ? '' : 's'} in the game: ${links}${ids.length > 10 ? '…' : ''}</div>`;
    };
    return line(missing, missing.length + allRows.length, { what: 'citizens', where: 'table', link: 'Profile', kind: 'user' })
      + line(units.filter(id => !muInfo[id]), units.length, { what: 'military units', where: 'MU filter', link: 'Unit', kind: 'mu' });
  }

  // Build the filter controls (rendered ONCE per load; values reflect state).
  function renderControls() {
    const muOptions = Object.keys(muInfo)
      .map(id => ({ id, name: muInfo[id].name }))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(o => `<option value="${escapeHtml(o.id)}"${filters.mu === o.id ? ' selected' : ''}>${escapeHtml(o.name)}</option>`)
      .join('');

    const sel = (cur, val) => cur === val ? ' selected' : '';

    return `
      <div class="rs-controls">
        <label class="rs-filter">MU
          <select data-filter="mu">
            <option value="all"${sel(filters.mu,'all')}>All</option>
            ${muOptions}
          </select>
        </label>
        <label class="rs-filter">Build
          <select data-filter="build">
            <option value="all"${sel(filters.build,'all')}>All</option>
            <option value="combat"${sel(filters.build,'combat')}>War Mode</option>
            <option value="economy"${sel(filters.build,'economy')}>Economy</option>
            <option value="mixed"${sel(filters.build,'mixed')}>Mixed</option>
          </select>
        </label>
        <label class="rs-filter">Pill
          <select data-filter="pill">
            <option value="all"${sel(filters.pill,'all')}>All</option>
            <option value="buffed"${sel(filters.pill,'buffed')}>Buffed</option>
            <option value="debuffed"${sel(filters.pill,'debuffed')}>Debuffed</option>
            <option value="clean"${sel(filters.pill,'clean')}>No pill</option>
          </select>
        </label>
        <label class="rs-filter">Health
          <select data-filter="healthBelow">
            <option value="all"${sel(filters.healthBelow,'all')}>Any</option>
            <option value="50"${sel(filters.healthBelow,'50')}>Below 50%</option>
            <option value="25"${sel(filters.healthBelow,'25')}>Below 25%</option>
          </select>
        </label>
        <label class="rs-filter">Hunger
          <select data-filter="hungerBelow">
            <option value="all"${sel(filters.hungerBelow,'all')}>Any</option>
            <option value="50"${sel(filters.hungerBelow,'50')}>Below 50%</option>
            <option value="25"${sel(filters.hungerBelow,'25')}>Below 25%</option>
          </select>
        </label>
        <label class="rs-filter">Online
          <select data-filter="online">
            <option value="all"${sel(filters.online,'all')}>Any</option>
            ${ONLINE_FILTER_BANDS.map(b =>
              `<option value="${b.key}"${sel(filters.online,b.key)}>${escapeHtml(b.label)}</option>`
            ).join('')}
          </select>
        </label>
        <button type="button" class="rs-clear" data-clear>Clear filters</button>
      </div>
      ${renderMissing()}
      <div class="rs-summary-host"></div>
      <div class="rs-table-host"></div>`;
  }

  // Re-render summary + table for the current filters/sort. Controls are
  // left untouched so dropdowns keep focus/value.
  function applyView() {
    const now = Date.now();
    const ctx = { now, muInfo };
    const shown = allRows.filter(r => matchesFilters(r, filters, now));
    shown.sort((a, b) => compareRows(a, b, sortKey, sortDir, ctx));

    $content.querySelector('.rs-summary-host').innerHTML = renderSummary(shown, now);
    $content.querySelector('.rs-table-host').innerHTML = `
      <div class="rs-table-wrap">
        <table class="rs-table">
          <thead><tr>${renderHeader()}</tr></thead>
          <tbody>${renderRows(shown, now)}</tbody>
        </table>
      </div>`;
  }

  /* ── Event wiring (delegated; bound once per load) ────────────────── */
  function wireControls() {
    $content.querySelectorAll('[data-filter]').forEach(el => {
      el.addEventListener('change', () => {
        filters[el.dataset.filter] = el.value;
        applyView();
      });
    });
    $content.querySelector('[data-clear]').addEventListener('click', () => {
      filters = freshFilters();
      $content.querySelectorAll('[data-filter]').forEach(el => { el.value = 'all'; });
      applyView();
    });
    // Sort headers (delegated on the table host, since the table re-renders).
    const tableHost = $content.querySelector('.rs-table-host');
    const onSort = (key) => {
      if (key === sortKey) sortDir = sortDir === 'asc' ? 'desc' : 'asc';
      else { sortKey = key; sortDir = (key === 'name' || key === 'mu') ? 'asc' : 'desc'; }
      applyView();
    };
    tableHost.addEventListener('click', (e) => {
      const th = e.target.closest('[data-sort]');
      if (th) onSort(th.dataset.sort);
    });
    tableHost.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const th = e.target.closest('[data-sort]');
      if (th) { e.preventDefault(); onSort(th.dataset.sort); }
    });
  }

  /* ═══════════════════════════════════════════════════════════════════
   *  ORCHESTRATION
   * ═══════════════════════════════════════════════════════════════════ */
  async function run() {
    const country = countries[countryKey];

    // A country still loading is overtaken: its result is dropped.
    const id = ++runId;
    loadingKey = countryKey;
    setStatus('');
    setRateLimitHandler(reportRateLimit);
    $content.innerHTML = `<div class="rs-loading"><span class="rs-spinner"></span>Loading ${escapeHtml(country.label)} citizens…</div>`;

    try {
      const citizens = await fetchAllCitizens(country.id);
      if (id !== runId) return;
      if (!citizens.length) {
        countryKey = null;
        $content.innerHTML = `<div class="rs-empty">No citizens returned. The data service may be down — try again in a minute.</div>`;
        return;
      }

      $content.innerHTML = `<div class="rs-loading"><span class="rs-spinner"></span>Loading ${citizens.length} player profiles…</div>`;
      const profiles = await fetchFullProfiles(citizens);
      if (id !== runId) return;
      const hydrated = profiles.loaded;
      if (!hydrated.length) throw new Error(`None of the ${citizens.length} citizens of ${theCountry(country.label)} could be loaded. Wait a few seconds and pick the country again.`);

      const names = await fetchMuNames(hydrated);
      if (id !== runId) return;
      muInfo = names;
      missing = profiles.missing;
      allRows = hydrated.map(buildRow);

      // Reset view state for the fresh dataset.
      filters = freshFilters();
      sortKey = 'name'; sortDir = 'asc';

      $content.innerHTML = renderControls();
      wireControls();
      applyView();
    } catch (e) {
      if (id !== runId) return;
      showError(e.message);
    } finally {
      if (id === runId) endRun();
    }
  }

  function endRun() {
    loadingKey = null;
    // Only release it if it's still ours, matching makeSteps.
    if (getRateLimitHandler() === reportRateLimit) setRateLimitHandler(null);
  }

  // No country on show, and why.
  function showError(message) {
    countryKey = null;
    $content.innerHTML = '';
    setStatus(message, true);
  }

  /* ── Public API ───────────────────────────────────────────────────── */
  let pickerWired = false;
  let activation = 0;
  return {
    // Loads on open. Reads #roster?country=<key>; defaults to Ireland.
    // Another country waits for the country list to resolve its key; one that
    // can't be resolved keeps its address and says why.
    async activate(params) {
      if (!pickerWired) { wireCountryPicker(); pickerWired = true; }
      const c = (params.get('country') || new URLSearchParams(location.search).get('country') || DEFAULT_COUNTRY).toLowerCase();
      const token = ++activation;
      if (!countries[c]) {
        const lookup = ++runId;
        countryKey = null;
        endRun();
        setStatus('');
        setRateLimitHandler(reportRateLimit);
        $content.innerHTML = '<div class="rs-loading"><span class="rs-spinner"></span></div>';
        let failure = null;
        try { await loadCountries(); } catch (e) { failure = `Couldn't look up the country "${c}". ${e.message}`; }
        if (token !== activation || runId !== lookup) return;
        endRun();
        if (!countries[c]) return showError(failure ?? `There's no country called "${c}" in War Era. Pick one from the list.`);
      }
      countryKey = c;
      writeHash('roster', new URLSearchParams({ country: countryKey }));
      if (loadingKey !== countryKey) run();
    },
  };
})();
