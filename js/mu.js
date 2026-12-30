/* --- Military Units ---
 *  The units of one country: of its nationality, owned by its citizens,
 *  with a majority of its citizens. The country is the player's (#mu?u=<name>,
 *  behind the alliance gate), or Ireland when no player is given.
 */
const MUTool = (() => {
  const PAGE_LIMIT = 100;

  const MU_COUNTRY_FIELDS = ['countryId', 'country', 'nationalityId', 'nationality'];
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
  const steps    = makeSteps(document.getElementById('mu-steps'));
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
  const avatarOf      = m => m?.avatarUrl ?? null;
  const dormsOf       = m => m?.activeUpgradeLevels?.dormitories ?? null;
  const hqOf          = m => m?.activeUpgradeLevels?.headquarters ?? null;
  const ownerOf       = m => m?.user ?? null;
  const membersOf     = m => Array.isArray(m?.members) ? m.members : null;
  const memberCountOf = m => membersOf(m)?.length ?? 0;
  const weeklyDmgOf   = m => m?.rankings?.muWeeklyDamages?.value ?? null;
  const wealthOf      = m => m?.rankings?.muWealth?.value ?? null;

  function countryOf(mu) {
    for (const f of MU_COUNTRY_FIELDS) {
      if (mu?.[f] != null) return mu[f];
    }
    return null;
  }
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
    if (filterState === 'full') return used >= cap;
    if (filterState === 'open') return used <  cap;
    return true;
  }

  async function fetchAllMUs() {
    const out = [];
    const seen = new Set();
    let cursor;
    let safety = 0;
    while (safety++ < 200) {
      const input = { limit: PAGE_LIMIT };
      if (cursor) input.cursor = cursor;
      const page = await trpc('mu.getManyPaginated', input, { timeoutMs: 20000 });
      const items = page?.items ?? page?.data ?? (Array.isArray(page) ? page : []);
      let added = 0;
      for (const item of items) {
        const id = idOf(item);
        if (id && !seen.has(id)) {
          seen.add(id);
          out.push(item);
          added++;
        }
      }
      const next = page?.nextCursor ?? page?.cursor ?? null;
      if (!next || items.length === 0 || added === 0) break;
      cursor = next;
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

  function avatarEl(mu) {
    const src = avatarOf(mu);
    const initial = (nameOf(mu).slice(0,1) || '?').toUpperCase();
    if (src && /^https?:\/\//.test(src)) {
      return `<img class="mu-avatar" src="${escapeHtml(src)}" alt="" data-initial="${escapeHtml(initial)}" onerror="var d=document.createElement('div');d.className='mu-avatar';d.textContent=this.dataset.initial;this.replaceWith(d)">`;
    }
    return `<div class="mu-avatar">${escapeHtml(initial)}</div>`;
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
    const citizens = mu._citizenMembers ?? 0;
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
          const awayMark = isInactive(id) ? '<span class="away" title="Inactive: not logged in for 3+ days">💤</span>' : '';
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
          ${avatarEl(mu)}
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
    if (filterState === 'full') return `None of the ${listed.length} ${of} are currently full.`;
    return `No ${of} found.`;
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
      const muList = await fetchAllMUs();
      if (stale()) return;
      steps.setStep(2, 'done', { sub: '', count: `${muList.length} MUs` });

      let droppedCountry = 0, droppedExcluded = 0;
      const candidates = muList.filter(mu => {
        if (EXCLUDED_MU_IDS.includes(idOf(mu))) { droppedExcluded++; return false; }
        const c = countryOf(mu);
        if (c != null && c !== home.countryId) { droppedCountry++; return false; }
        return true;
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

      let droppedOwner = 0, droppedMembers = 0;
      allMUs = candidates.filter(mu => {
        if (!isCitizen(ownerOf(mu))) { droppedOwner++; return false; }
        const members = membersOf(mu) || [];
        if (members.length > 0 && countCitizenMembers(mu) / members.length < 0.5) {
          droppedMembers++;
          return false;
        }
        return true;
      }).map(mu => {
        mu._citizenMembers = countCitizenMembers(mu);
        mu._ownerInactive = isInactive(ownerOf(mu));
        return mu;
      });

      console.log(
        `[filter] ${homeCountryName(home)}: ${muList.length} total → ${candidates.length} of its nationality → ${allMUs.length} kept ` +
        `(dropped: ${droppedCountry} other nationality, ${droppedExcluded} blacklisted, ` +
        `${droppedOwner} owner not a citizen, ${droppedMembers} citizens a minority)`
      );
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