/* --- Military Units ---
 *  The units of one country: of its nationality, owned by its citizens,
 *  with a majority of its citizens. The country is the player's (#mu?u=<name>,
 *  behind the alliance gate), or Ireland when no player is given.
 */
const MUTool = (() => {
  const MU_LIST = 'mu.getManyPaginated';
  const PAGE_LIMIT = 100;
  const PAGES_PER_REQUEST = 9;
  // Many pages at once are close to a megabyte: a slow connection needs longer
  // for them than for any other request.
  const PAGES_TIMEOUT_MS = 60_000;

  const EXCLUDED_MU_IDS = [
    '6955c186b1fc6d0b7b00fadc', '68a0d5a24994cb499659c1a6', '69ad97c8d957cd6e8a77b15d',
  ];

  const FILTER_STATES = ['all', 'open', 'full'];
  const SHOW_INACTIVE_OWNERS_KEY = 'warera:mu:show-inactive-owners';
  const HIDDEN_TYPES_KEY = 'warera:mu:hidden-types';

  // The game's three unit types. A Paramilitary unit has no `type` field.
  const UNIT_TYPES = ['paramilitary', 'stateArmy', 'privateMercenary'];
  const typeOf = m => UNIT_TYPES.includes(m?.type) ? m.type : 'paramilitary';

  const LEAGUE_MOVES = { up: ' ↑', down: ' ↓' };

  // Skill tag on each member: the shared build label (skillBuild), in
  // this tool's words.
  const SKILL_TAG = { economy: 'eco', combat: 'war', mixed: 'mixed' };
  function classifyUser(userData) {
    return SKILL_TAG[skillBuild(userData?.skills).kind] || null;
  }

  const $grid    = document.getElementById('mu-grid');
  const $filter  = document.getElementById('mu-filter');
  const $refresh = document.getElementById('mu-refresh');
  const $showInactiveOwners = document.getElementById('mu-show-inactive-owners');
  const $types   = document.getElementById('mu-types');
  const steps    = makeSteps(document.getElementById('mu-steps'), ["Finding the player's country", 'Fetching military units', 'Loading member profiles', 'Loading the unit league']);
  const setStatus = makeStatus(document.getElementById('mu-status'));

  let allMUs = [];
  // id -> { name, country, inactive, skill } from each player's own profile.
  // The game's citizen list (user.getUsersByCountry) leaves out players who
  // haven't logged in for 3+ days, so it can't tell who is a citizen.
  const people = new Map();
  let home = IRELAND_HOME;  // { countryId, country } of the units on show
  let loadedFor = null;     // the player the list is for ('' = none, Ireland)
  let loadSeq = 0;          // a newer load makes an older one's results stale
  let loadFailed = false;   // the last load ended in an error: the next activation tries again
  let leagueNote = '';
  let filterState = 'all';
  let showInactiveOwners = readShowInactiveOwners();
  let hiddenTypes = readHiddenTypes();

  function readShowInactiveOwners() {
    try { return localStorage.getItem(SHOW_INACTIVE_OWNERS_KEY) !== '0'; }
    catch { return true; }
  }
  function readHiddenTypes() {
    try {
      const saved = JSON.parse(localStorage.getItem(HIDDEN_TYPES_KEY) || '[]');
      return new Set(Array.isArray(saved) ? saved.filter(t => UNIT_TYPES.includes(t)) : []);
    } catch { return new Set(); }
  }

  const idOf          = m => m?._id ?? null;
  const nameOf        = m => m?.name ?? '(no name)';
  const dormsOf       = m => m?.activeUpgradeLevels?.dormitories ?? null;
  const hqOf          = m => m?.activeUpgradeLevels?.headquarters ?? null;
  const ownerOf       = m => m?.user ?? null;
  const membersOf     = m => Array.isArray(m?.members) ? m.members : null;
  const memberCountOf = m => membersOf(m)?.length ?? 0;
  const weeklyDmgOf   = m => m?.rankings?.muWeeklyDamages?.value ?? null;
  const wealthOf      = m => m?.rankings?.muWealth?.value ?? null;
  const countryOf     = m => m?.country ?? null;
  const memberIdOf = u => typeof u === 'string' ? u : (u?._id ?? null);

  const isCitizen = id => people.get(id)?.country === home.countryId;
  const isInactive = id => people.get(id)?.inactive === true;

  function countCitizenMembers(mu) {
    const members = membersOf(mu) || [];
    return members.filter(u => isCitizen(memberIdOf(u))).length;
  }

  const homeFlag = () => flag(home.country?.code);

  const ownerShown = mu => showInactiveOwners || !mu._ownerInactive;
  const typeShown = mu => !hiddenTypes.has(typeOf(mu));
  const visibleMUs = () => allMUs.filter(mu => ownerShown(mu) && typeShown(mu));

  // MUs without dormitory data have unknown capacity, so they appear under
  // 'all' only. Neither 'open' nor 'full' can be claimed honestly.
  function filterMatch(mu) {
    if (filterState === 'all') return true;
    const cap = capacityOf(mu);
    if (cap == null) return false;
    const used = memberCountOf(mu);
    return filterState === 'full' ? used >= cap : used < cap;
  }

  // Dates that cut the list of units, newest first, into slices of at most a
  // page. A unit keeps its creation date, so these slices only ever lose
  // units. The newest one, from the last date on, grows, and is cut again as
  // it is read: the longer it is, the more rounds of requests that takes, so
  // later dates are worth adding here once in a while.
  const SLICE_DATES = [
    '2025-09-01', '2025-12-25', '2026-02-04', '2026-03-01', '2026-03-19', '2026-04-04', '2026-04-19', '2026-05-01',
    '2026-05-09', '2026-05-24', '2026-06-12', '2026-07-04', '2026-07-25', '2026-08-11', '2026-09-03', '2026-09-24',
    '2026-10-16', '2026-11-14', '2026-11-21', '2026-11-26', '2026-12-02', '2026-12-07', '2026-12-13', '2026-12-18',
  ];

  // A failure that passes: a dropped connection, the rate limit, a gateway
  // error. HTTP 500 is also how the game refuses a cursor, and a request that
  // ran out of time asked for too much at once: neither is worth repeating.
  const passes = e => isTransientError(e) && !e.timeout && e.status !== 500;

  /* Many pages of the list at once, for readInSlices. What failed and may
   * pass is asked for again, twice at most: all of it in one request, after
   * the longest wait any of it was told. */
  async function fetchMUPages(inputs, stale) {
    const pages = await trpcMany(MU_LIST, inputs, { retry: false, timeoutMs: PAGES_TIMEOUT_MS, maxChunk: PAGES_PER_REQUEST, onProgress: (done, total) => {
      if (!stale()) steps.setStep(2, 'active', { sub: `${done} of ${total} pages loaded…` });
    } });
    for (let pass = 1; pass <= 2; pass++) {
      const failed = pages.flatMap((page, i) => page.status === 'rejected' ? [i] : []);
      if (!failed.length || !failed.every(i => passes(pages[i].reason))) break;
      const waits = failed.map(i => _retryDelayMs(pages[i].reason, pass));
      if (waits.includes(null)) break;   // told to wait too long to sit through
      const wait = Math.max(...waits);
      if (failed.some(i => pages[i].reason.status === 429)) _trpcRateLimited(wait, failed.length, MU_LIST);
      await new Promise(done => setTimeout(done, wait));
      if (stale()) break;
      const again = await trpcMany(MU_LIST, failed.map(i => inputs[i]), { retry: false, timeoutMs: PAGES_TIMEOUT_MS });
      failed.forEach((i, k) => { pages[i] = again[k]; });
    }
    return pages;
  }

  /**
   * Every unit in the game, newest first. Read from many dates at once; page
   * by page when the game doesn't take the cursors made for them, the pages
   * don't fit together, or they took too long to come.
   * @param {function():boolean} stale Whether a newer load has begun.
   */
  async function fetchAllMUs(stale) {
    const units = new Map();
    try {
      await readInSlices({
        fetchPages: inputs => fetchMUPages(inputs, stale), input: {},
        edges: [Date.now(), ...SLICE_DATES.map(date => Date.parse(date)).reverse(), 0],
        keep: items => { for (const mu of items) if (!units.has(idOf(mu))) units.set(idOf(mu), mu); },
      });
    } catch (e) {
      if (stale() || passes(e)) throw e;
      console.warn('[mu] reading the list page by page: it could not be read at once', e);
      return fetchMUsPageByPage(stale);
    }
    return [...units.values()].sort((a, b) =>
      a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a._id < b._id ? 1 : -1);
  }

  async function fetchMUsPageByPage(stale) {
    const out = [];
    const seen = new Set();
    let cursor;
    let safety = 0;
    while (safety++ < 200) {
      const input = { limit: PAGE_LIMIT };
      if (cursor) input.cursor = cursor;
      const page = await trpc(MU_LIST, input, { retry: true, timeoutMs: 20000 });
      const items = page?.items ?? [];
      let added = 0;
      for (const item of items) {
        const id = idOf(item);
        if (id && !seen.has(id)) {
          seen.add(id);
          out.push(item);
          added++;
        }
      }
      const next = page?.nextCursor;
      if (!next || items.length === 0 || added === 0) break;
      cursor = next;
      if (stale()) break;
      steps.setStep(2, 'active', { sub: `${out.length} loaded so far…` });
    }
    return out;
  }

  async function loadProfiles(ids) {
    // One procedure over a list of IDs, so these go out as tRPC batches:
    // the roster sweep is a few requests rather than one per member.
    const profiles = await trpcManyValues('user.getUserById',
      ids.map(userId => ({ userId })),
      { timeoutMs: 20000, onProgress: (done, total) => {
        steps.setStep(3, 'active', { sub: `${done} of ${total} loaded…` });
      } });
    let missing = 0;
    profiles.forEach((u, index) => {
      if (!u) { missing++; return; }
      people.set(ids[index], {
        name: u.username ?? null,
        country: u.country ?? null,
        // The game sets isActive false after 3 days without logging in.
        inactive: u.isActive === false,
        skill: classifyUser(u),
      });
    });
    // Nationality decides which units are listed, so a gap would silently
    // drop units or miscount them.
    if (missing) throw new Error(`${missing} of ${ids.length} profiles couldn't be loaded. Try Refresh.`);
  }

  // This week's league standing per unit: `me` holds division, rank in its
  // group of 10 and move (up/down/stay); a unit outside the league has no `me`.
  // _league is null outside the league and undefined when the lookup failed.
  async function loadLeagues(mus) {
    const failed = {};
    const leagues = await trpcManyValues('muLeague.getMuLeague',
      mus.map(mu => ({ muId: idOf(mu) })), { timeoutMs: 20000, fallback: failed });
    mus.forEach((mu, index) => {
      mu._league = leagues[index] === failed ? undefined : (leagues[index]?.me ?? null);
    });
    return leagues.filter(l => l === failed).length;
  }

  function capacityOf(mu) {
    const dorms = dormsOf(mu);
    return dorms != null ? dorms * 5 : null;
  }
  function capacityBadge(mu) {
    const cap = capacityOf(mu);
    if (cap == null) return '';
    const used = memberCountOf(mu);
    if (used >= cap) return `<span class="badge full">Full</span>`;
    return `<span class="badge">${cap - used} open</span>`;
  }
  function typeBadge(mu) {
    const type = typeOf(mu);
    const countryName = theCountry(homeCountryName(home));
    if (type === 'stateArmy') {
      const ours = mu?.sponsorCountry === home.countryId;
      const tip = ours
        ? `Sponsored by ${countryName}: +5% damage for ${countryName} and its allies, −5% against other countries. Citizens only; ${countryName} pays its HQ oil.`
        : 'Sponsored by another country: +5% damage for that country and its allies, −5% against other countries.';
      return `<span class="badge state" title="${escapeHtml(tip)}">${ours ? `${homeFlag()} ` : ''}State Army</span>`;
    }
    if (type === 'privateMercenary') {
      const tip = `Stronger unit bonuses but no country bonuses. It can take contracts against any country, ${countryName} included, and its damage doesn't count for ${countryName}.`;
      return `<span class="badge merc" title="${escapeHtml(tip)}">⚔ Private Mercenary</span>`;
    }
    return '';
  }
  function leagueStat(mu) {
    const me = mu._league;
    if (me === undefined) return ['League', '?'];
    const name = me ? LEAGUE_DIVISIONS[me.division] : null;
    if (!name) return ['League', '—'];
    const tier = name.split(' ')[0].toLowerCase();
    return ['League', `${name} · #${me.rank}${LEAGUE_MOVES[me.move] ?? ''}`, ` league-${tier}`];
  }
  function ownerBadge(mu) {
    if (!mu._ownerInactive) return '';
    return `<span class="badge muted" title="The owner hasn't logged in for 3+ days">💤 Owner inactive</span>`;
  }
  function statsBlock(mu) {
    const total = memberCountOf(mu);
    const citizens = mu._citizenMembers;
    const citizenStr = total > 0 ? `${citizens} / ${total}` : '—';
    const citizenCls = (total > 0 && citizens < total) ? ' warn' : '';

    const candidates = [
      ['Members',    capacityOf(mu) != null ? `${total} / ${capacityOf(mu)}` : total],
      ['Citizens',   citizenStr, citizenCls],
      ['Dorms',      dormsOf(mu) ?? '—'],
      ['HQ',         hqOf(mu) ?? '—'],
      leagueStat(mu),
      ['Weekly Dmg', fmtNum(weeklyDmgOf(mu)) ?? '—'],
      ['Wealth',     fmtNum(wealthOf(mu)) ?? '—'],
      ['Created',    formatDate(mu?.createdAt) ?? '—'],
    ];
    return `<div class="stats">${
      candidates.map(([k, v, cls = '']) =>
        `<div class="stat"><div class="k">${escapeHtml(k)}</div><div class="v${cls}">${escapeHtml(String(v))}</div></div>`
      ).join('')
    }</div>`;
  }
  function skillTagHtml(type) {
    if (!type) return '';
    const label = type.charAt(0).toUpperCase() + type.slice(1);
    return `<span class="skill-tag skill-${type}" title="Skill allocation: ${label}">${label}</span>`;
  }
  function membersBlock(mu) {
    const arr = membersOf(mu);
    if (!arr || !arr.length) return '';
    const commanders = new Set(mu?.roles?.commanders || []);
    return `
      <div class="members" data-open="false">
        <div class="m-head" onclick="this.parentNode.dataset.open = this.parentNode.dataset.open === 'true' ? 'false' : 'true'">
          <span><span class="arrow">▶</span> Members (${arr.length})</span>
        </div>
        <ul>${arr.map(u => {
          const id = memberIdOf(u);
          const person = people.get(id);
          const name = person?.name ?? id ?? '';
          const citizen = isCitizen(id);
          const where = escapeHtml(theCountry(homeCountryName(home)));
          const flagSpan = citizen
            ? `<span class="flag" title="Citizen of ${where}">${homeFlag()}</span>`
            : `<span class="flag" title="Not a citizen of ${where}">🌍</span>`;
          const awayMark = isInactive(id) ? '<span title="Inactive: not logged in for 3+ days">💤</span>' : '';
          const commanderTag = commanders.has(id) ? '<span class="role">Commander</span>' : '';
          const skillTag = skillTagHtml(person?.skill);
          const cls = citizen ? '' : ' class="foreign"';
          return `<li${cls}>${flagSpan}<span>${escapeHtml(String(name))}</span>${awayMark}${skillTag}${commanderTag}</li>`;
        }).join('')}</ul>
      </div>
    `;
  }
  function renderCard(mu) {
    const id = idOf(mu);
    const link = id
      ? `<a class="game-link" href="${GAME_BASE}/mu/${escapeHtml(id)}" target="_blank" rel="noopener" title="Open in game"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg></a>`
      : '';
    return `
      <div class="mu-card">
        <div class="card-head">
          ${avatarHtml('mu-avatar', nameOf(mu), mu.avatarUrl)}
          <div class="card-title">
            <h3>${escapeHtml(nameOf(mu))}${link}</h3>
            ${capacityBadge(mu)}${typeBadge(mu)}${ownerBadge(mu)}
          </div>
        </div>
        ${statsBlock(mu)}
        ${membersBlock(mu)}
      </div>
    `;
  }

  function hiddenNote() {
    const byOwner = allMUs.filter(mu => !ownerShown(mu)).length;
    const byType = allMUs.filter(mu => ownerShown(mu) && !typeShown(mu)).length;
    return (byOwner ? ` · ${byOwner} with an inactive owner hidden` : '')
         + (byType ? ` · ${byType} hidden by type` : '');
  }
  function emptyMessage(listed) {
    const of = `MUs of ${theCountry(homeCountryName(home))}`;
    if (!listed.length) return `No ${of} found.`;
    if (filterState === 'open') return `None of the ${listed.length} ${of} have free slots right now.`;
    return `None of the ${listed.length} ${of} are currently full.`;
  }
  function statusMessage(count, listed) {
    const of = `${homeFlag()} MUs of ${theCountry(homeCountryName(home))}`;
    if (filterState === 'open') return `${count} of ${listed.length} ${of} have free slots`;
    if (filterState === 'full') return `${count} of ${listed.length} ${of} are full`;
    return `${count} ${of}`;
  }

  function render() {
    const listed = visibleMUs();
    const filtered = listed.filter(filterMatch);
    if (!filtered.length) {
      $grid.innerHTML = '';
      setStatus(emptyMessage(listed) + hiddenNote());
      return;
    }
    filtered.sort((a, b) => {
      const wa = weeklyDmgOf(a) ?? 0;
      const wb = weeklyDmgOf(b) ?? 0;
      if (wa !== wb) return wb - wa;
      return memberCountOf(b) - memberCountOf(a);
    });
    $grid.innerHTML = filtered.map(renderCard).join('');
    setStatus(statusMessage(filtered.length, listed) + hiddenNote() + leagueNote);
  }

  function setFilter(state) {
    if (!FILTER_STATES.includes(state)) state = 'all';
    if (state === filterState) return;
    filterState = state;
    for (const btn of $filter.querySelectorAll('.seg-btn')) {
      btn.classList.toggle('active', btn.dataset.muFilter === state);
    }
    if (allMUs.length) render();
  }

  /**
   * Which country to list: the player's (behind the alliance gate), or
   * Ireland with no player. Returns the country and the player's name as
   * the game spells it ('' with no player).
   */
  async function resolveHome(username) {
    if (username) steps.setStep(1, 'active', { sub: `Searching for "${username}"` });
    const who = await resolveHomeCountry(username, { task: 'list units for' });
    const name = `${flag(who.home.country.code)} ${homeCountryName(who.home)}`;
    steps.setStep(1, 'done', { sub: '', count: who.username ? `${who.username} · ${name}` : `No player · ${name}` });
    return who;
  }

  /**
   * Load the units of a player's country; no player means Ireland's.
   * @param {string} username As typed, or '' for none.
   */
  async function load(username) {
    const seq = ++loadSeq;
    const stale = () => seq !== loadSeq;
    loadedFor = username;
    loadFailed = false;
    $refresh.disabled = true;
    $grid.innerHTML = '';
    allMUs = [];
    setStatus('');
    steps.reset();
    try {
      const who = await resolveHome(username);
      if (stale()) return;
      home = who.home;
      loadedFor = who.username;
      if (who.username) {
        // The route carries the name as the game spells it; filter= stays.
        const params = hashParams();
        params.set('u', who.username);
        if (location.hash.slice(1).split('?')[0] === 'mu') writeHash('mu', params);
      }

      steps.setStep(2, 'active', { sub: 'Starting…' });
      const muList = await fetchAllMUs(stale);
      if (stale()) return;
      steps.setStep(2, 'done', { sub: '', count: `${muList.length} MUs` });

      const candidates = muList.filter(mu => {
        const c = countryOf(mu);
        return !EXCLUDED_MU_IDS.includes(idOf(mu)) && (c == null || c === home.countryId);
      });

      const ids = new Set();
      for (const mu of candidates) {
        const owner = ownerOf(mu);
        if (owner) ids.add(owner);
        (membersOf(mu) || []).forEach(u => {
          const id = memberIdOf(u);
          if (id) ids.add(id);
        });
      }
      people.clear();
      steps.setStep(3, 'active', { sub: `0 of ${ids.size} loaded…` });
      await loadProfiles([...ids]);
      if (stale()) return;

      allMUs = candidates.filter(mu => {
        if (!isCitizen(ownerOf(mu))) return false;
        const members = membersOf(mu) || [];
        return !members.length || countCitizenMembers(mu) / members.length >= 0.5;
      }).map(mu => {
        mu._citizenMembers = countCitizenMembers(mu);
        mu._ownerInactive = isInactive(ownerOf(mu));
        return mu;
      });

      steps.setStep(3, 'done', { sub: '', count: `${ids.size} profiles · ${allMUs.length} MUs` });

      steps.setStep(4, 'active', { sub: `${allMUs.length} units…` });
      const leagueGaps = await loadLeagues(allMUs);
      if (stale()) return;
      leagueNote = leagueGaps ? ` · league standing missing for ${leagueGaps} (Refresh to retry)` : '';
      steps.setStep(4, 'done', { sub: '', count: `${allMUs.filter(mu => mu._league).length} in this week's league` });

      render();
      steps.fadeOut();
    } catch (e) {
      if (stale()) return;
      allMUs = [];
      loadFailed = true;
      steps.markActiveAsError(e.message);
      setStatus(isTransientError(e)
        ? `The data server is having a moment (${e.message}). Wait a few seconds and try again.`
        : `Error: ${e.message}`, true);
    } finally {
      if (!stale()) $refresh.disabled = false;
    }
  }

  $filter.addEventListener('click', e => {
    const btn = e.target.closest('.seg-btn');
    if (!btn) return;
    setFilter(btn.dataset.muFilter);
    const params = hashParams();
    if (filterState === 'all') params.delete('filter'); else params.set('filter', filterState);
    writeHash('mu', params, { push: true });
  });
  $refresh.addEventListener('click', () => { clearToolCache(['mu', 'muLeague', 'user']); load(loadedFor ?? ''); });
  $showInactiveOwners.checked = showInactiveOwners;
  for (const box of $types.querySelectorAll('input[data-mu-type]')) {
    box.checked = !hiddenTypes.has(box.dataset.muType);
  }
  $types.addEventListener('change', e => {
    const type = e.target.dataset.muType;
    if (!type) return;
    if (e.target.checked) hiddenTypes.delete(type); else hiddenTypes.add(type);
    try { localStorage.setItem(HIDDEN_TYPES_KEY, JSON.stringify([...hiddenTypes])); }
    catch { /* storage off */ }
    if (allMUs.length) render();
  });
  $showInactiveOwners.addEventListener('change', () => {
    showInactiveOwners = $showInactiveOwners.checked;
    try { localStorage.setItem(SHOW_INACTIVE_OWNERS_KEY, showInactiveOwners ? '1' : '0'); }
    catch { /* storage off */ }
    if (allMUs.length) render();
  });

  return {
    capacityOf, countryOf, typeOf, weeklyDmgOf,
    /**
     * Called every time this view becomes active. Loads only when the
     * player (?u=, none = Ireland) differs from the one on show, the last
     * load failed, or on refresh. ?filter= is applied every time, and none
     * lists every unit.
     * @param {URLSearchParams} [params]
     * @param {{refresh?: boolean}} [opts]
     */
    activate(params, { refresh = false } = {}) {
      setFilter(params?.get('filter'));
      const u = (params?.get('u') || '').trim();
      if (!refresh && !loadFailed && loadedFor !== null && u.toLowerCase() === loadedFor.toLowerCase()) return;
      load(u);
    }
  };
})();