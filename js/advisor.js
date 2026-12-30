/* ═══════════════════════════════════════════════════════════════════
 *  COMPANY MIGRATION ADVISOR ("Bring it home")
 *
 *  v0.27 removed specialisation, deposits and party ethics, so the only
 *  location levers left are:
 *
 *    core region  — +5% employee output when the company sits in a region
 *                   its owner's country started with
 *                   (region.initialCountry), whoever holds it now. The
 *                   employees' own nationality doesn't matter.
 *    employee tax — charged on employee wages at the rate of the country
 *                   that controls the region, which keeps it all, or 90%
 *                   of a conquered region's: the other 10% goes to the
 *                   country the region started in (the game's
 *                   conqueredRegionCoreTaxPercent). It costs employees tax² ÷ 60
 *                   happiness (the game's taxPenaltyDivisor), and each
 *                   happiness point is ±1% employee output.
 *
 *  Both act on employee output only, not on automated engines or self-work.
 *  Bonuses add up (productionBonus.total is the sum of its parts), so a
 *  move's gain is the change in location points ÷ (100 + the employees'
 *  whole bonus), the bonus weighted by each employee's output before
 *  bonuses. A company with no employees stands in the owner's Management
 *  (2% per point), its manager's bonus and its location.
 *  company.getProductionBonus is NOT a source for either: it still returns
 *  only {depositBonus, total} and was 0 for every company sampled on
 *  2026-10-26, core or not.
 *
 *  Home is the owner's own country, whichever it is. Each company is one
 *  of: home (a core region its country holds), not-core (held by its
 *  country but not core, e.g. Northern Ireland for an Irish owner), or
 *  abroad (held by another country, which collects the employee tax, even
 *  when the region is one of the owner's occupied core regions). Cards
 *  show how much employee tax went where over the last week
 *  (work.getStatsByCompany `wage` × the holder's employee tax, split 90/10
 *  in a conquered region) and the output difference, honestly, including
 *  when staying abroad is better.
 *
 *  Moving costs 5 concrete, or nothing while company.freeMoves ≥ 1. The
 *  free move is a one-off v0.27 grant, not something that refills.
 *
 *  Access: citizens of The Emerald Accord's member countries (the shared checkAlliance).
 *  The bypass=1 URL param lifts the restriction; the analysis itself
 *  works for a player of any country.
 * ═══════════════════════════════════════════════════════════════════ */
const AdvisorTool = (() => {
  const companyUrlFor = id => `${GAME_BASE}/company/${id}`;

  const CORE_BONUS_PCT = 5;
  const MOVE_COST_CONCRETE = 5;
  const TAX_WINDOW_DAYS = 7;
  // Share of a conquered region's employee tax that goes to the country it
  // started in (gameConfig country.conqueredRegionCoreTaxPercent).
  const CONQUERED_CORE_TAX_PCT = 10;

  const $grid     = document.getElementById('adv-grid');
  const $hint     = document.getElementById('adv-hint');
  const $username = document.getElementById('adv-username');
  const $go       = document.getElementById('adv-go');
  const $howto    = document.getElementById('adv-howto');
  const steps     = makeSteps(document.getElementById('adv-steps'));
  const setStatus = makeStatus(document.getElementById('adv-status'));

  let lastResult = null;

  const adv_trpc = (endpoint, input) => trpc(endpoint, input, { retry: true });

  // The username's player (the shared lookup), with their country for the
  // alliance gate. Throws when no player has that name.
  async function resolveUserId(username) {
    const found = await lookupUsername(username, { onProgress: (done, total, matches) => steps.setStep(1, 'active', {
      sub: `Verifying username among ${matches} match${matches === 1 ? '' : 'es'}`, count: `${done}/${total}` }) });
    if (!found.user) throw usernameLookupError(username, found);
    return { userId: found.user._id, username: found.user.username, country: found.user.country };
  }

  const isCoreFor = (region, countryId) => !!region && region.initialCountry === countryId;

  // Employee output from location alone, as a percentage: the core bonus
  // minus the happiness employee tax takes (the employee model's rule, read
  // into `loss` at load), a point of output per point.
  const withLoss = side => ({ ...side, loss: EmployeeModel.api.taxHappinessLoss(side.tax ?? 0) });
  const locationPct = side => (side.core ? CORE_BONUS_PCT : 0) - side.loss;

  const finite = x => typeof x === 'number' && Number.isFinite(x);

  // A company's employee bonus, %: each employee's productionBonus.total
  // weighted by their output before bonuses, so a change of Δ points
  // changes the company's employee output by exactly Δ ÷ (100 + this).
  // Null with no employees (or no roster).
  function rosterBonusPct(roster) {
    if (!Array.isArray(roster)) return null;
    const rows = roster.filter(e => !e.leftAt && finite(e.productionBonus?.total)).map(e => {
      const total = e.productionBonus.total;
      const production = e.breakdown?.production?.total;
      const base = finite(production) ? production
        : finite(e.estimate?.production) ? e.estimate.production / (1 + total / 100) : null;
      return { total, base };
    });
    if (!rows.length) return null;
    const weighted = rows.every(r => r.base >= 0) && rows.some(r => r.base > 0);
    const weight = r => weighted ? r.base : 1;
    return rows.reduce((sum, r) => sum + r.total * weight(r), 0) / rows.reduce((sum, r) => sum + weight(r), 0);
  }

  /**
   * Where a player's companies should go: their country's core regions that
   * it still holds, best development first. An occupied core region still
   * gives the core bonus, but its employee tax goes to the occupier, so it's
   * never suggested. Empty when the country holds none of its core regions.
   */
  function homeCoreRegions(regionsObj, countryId) {
    return Object.values(regionsObj)
      .filter(r => r?.country === countryId && isCoreFor(r, countryId))
      .sort((a, b) => (b.development || 0) - (a.development || 0) || a.name.localeCompare(b.name));
  }

  /**
   * Who a company's employee tax went to: all of it to the region's holder,
   * or, in a conquered region, 90% to the holder and 10% to the country
   * the region started in.
   *
   * @returns {{countryId: string, country: (Object|undefined), amount: number, original: boolean}[]}
   */
  function taxSplit(region, taxPaid, countryById) {
    if (!region?.country) return [];
    const holder = { countryId: region.country, country: countryById[region.country], amount: taxPaid, original: false };
    if (!region.initialCountry || region.initialCountry === region.country) return [holder];
    const share = taxPaid * CONQUERED_CORE_TAX_PCT / 100;
    holder.amount = taxPaid - share;
    return [holder, { countryId: region.initialCountry, country: countryById[region.initialCountry], amount: share, original: true }];
  }

  /**
   * Load and classify every company a user owns. Also used by the
   * dashboard's Migration card, so it reports progress through an optional
   * callback instead of touching this view's step panel.
   *
   * @param {string} userId
   * @param {string} homeCountryId The owner's citizenship: their core regions are home.
   * @param {function(string, Object):void} [onStep] Called with (phase, info).
   * @returns {Promise<{placements: Object[], homeRegions: Object[], home: Object}>}
   */
  async function loadPlacements(userId, homeCountryId, onStep) {
    if (!homeCountryId) throw new Error("Couldn't load this player's citizenship, so their core regions are unknown.");
    await EmployeeModel.ready;
    const companyList = await adv_trpc('company.getCompanies', { userId, perPage: 100 });
    const companyIds = companyList?.items || [];
    if (!companyIds.length) return { placements: [], homeRegions: [], home: null };

    onStep?.('companies', { done: 0, total: companyIds.length });
    const settled = await trpcMany('company.getById',
      companyIds.map(companyId => ({ companyId })),
      { onProgress: (done, total) => onStep?.('companies', { done, total }) });
    // Your own companies are the whole analysis, so a failure here is fatal
    // rather than a gap to skip over.
    const failed = settled.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
    const companies = settled.map(result => result.value).filter(Boolean);

    onStep?.('places', {});
    const byCompany = companies.map(c => ({ companyId: c._id }));
    const [regionsObj, stats, rosters] = await Promise.all([
      adv_trpc('region.getRegionsObject', {}),
      // Wage history is a nice-to-have: a company without it just shows no
      // tax figure.
      trpcManyValues('work.getStatsByCompany', byCompany),
      // Sizes the gain; a roster that doesn't load gets the stand-in below.
      trpcManyValues('employee.getCompanyEmployees', byCompany),
    ]);
    const bonusPcts = rosters.map(rosterBonusPct);

    // Companies with no employees: what a hire would get from the owner's
    // Management and the company's manager (location is added per company).
    const empty = companies.map((c, i) => bonusPcts[i] == null ? i : -1).filter(i => i >= 0);
    const standIn = new Map();
    if (empty.length) {
      const [owner, managers] = await Promise.all([
        adv_trpc('user.getUserById', { userId }).catch(() => null),
        trpcManyValues('manager.getByCompanyId', empty.map(i => byCompany[i])),
      ]);
      const sk = owner?.skills?.management;
      const mgmtPct = EconomyCore.managementPct(sk?.total ?? sk?.level ?? 0);
      empty.forEach((i, k) => {
        const m = managers[k];
        standIn.set(i, mgmtPct + (m && !m.isInactive && finite(m.productionBonusPercent) ? m.productionBonusPercent : 0));
      });
    }

    // Holders set the tax; a conquered region's first owner gets a share.
    const countryIds = [...new Set([homeCountryId,
      ...companies.flatMap(c => [regionsObj[c.region]?.country, regionsObj[c.region]?.initialCountry]).filter(Boolean)])];
    const countries = await trpcManyValues('country.getCountryById',
      countryIds.map(countryId => ({ countryId })));
    const countryById = {};
    countries.forEach((country, i) => { if (country) countryById[countryIds[i]] = country; });

    const home = countryById[homeCountryId] || null;
    const homeRegions = homeCoreRegions(regionsObj, homeCountryId);
    // Null when the owner's country holds none of its core regions: there's
    // nowhere at home to move to.
    const homeSide = homeRegions.length ? withLoss({
      region: homeRegions[0],
      country: home,
      core: true,
      tax: home?.taxes?.income ?? null,
    }) : null;

    const placements = companies.map((company, i) => {
      const region = regionsObj[company.region] || null;
      const country = region ? countryById[region.country] : null;
      const side = withLoss({ region, country, core: isCoreFor(region, homeCountryId), tax: country?.taxes?.income ?? null });
      const status = region?.country !== homeCountryId ? 'abroad'
        : side.core ? 'home' : 'not-core';

      const days = (stats[i] || []).slice(-TAX_WINDOW_DAYS);
      const wages = days.length ? days.reduce((sum, d) => sum + (d.wage || 0), 0) : null;
      const taxPaid = wages != null && side.tax != null ? wages * side.tax / 100 : null;
      const taxShares = taxPaid == null ? [] : taxSplit(region, taxPaid, countryById);
      const taxAbroad = taxPaid == null ? null
        : taxShares.reduce((sum, s) => sum + (s.countryId === homeCountryId ? 0 : s.amount), 0);

      // Relative change in employee output from moving home: bonuses add,
      // so the change in location points over the whole bonus.
      const bonusPct = bonusPcts[i] ?? standIn.get(i) + locationPct(side);
      const gain = homeSide
        ? (locationPct(homeSide) - locationPct(side)) / (100 + bonusPct) * 100
        : null;

      return {
        company, side, homeSide, status, wages, taxPaid, taxShares, taxAbroad, gain, bonusPct,
        freeMove: (company.freeMoves || 0) >= 1,
      };
    });

    const order = { abroad: 0, 'not-core': 1, home: 2 };
    placements.sort((a, b) => order[a.status] - order[b.status] || (b.taxAbroad || 0) - (a.taxAbroad || 0));
    return { placements, homeRegions, home };
  }

  async function analyse(username) {
    steps.setStep(1, 'active', { sub: `Searching for "${username}"` });
    const resolved = await resolveUserId(username);
    steps.setStep(1, 'done', { count: `→ ${resolved.username}` });

    // The alliance gate. The bypass=1 URL param lifts this for
    // admin/debugging. Anyone else gets a hard block here, before any of
    // the company loading runs.
    await checkAlliance(resolved);

    steps.setStep(2, 'active', { sub: 'Fetching company list' });
    const result = await loadPlacements(resolved.userId, resolved.country, (phase, info) => {
      if (phase === 'companies') {
        steps.setStep(2, 'active', { sub: `Loading ${info.total} company details`, count: `${info.done}/${info.total}` });
      } else if (phase === 'places') {
        steps.setStep(2, 'done', {});
        steps.setStep(3, 'active', { sub: 'Loading regions, taxes and wage history' });
      }
    });
    if (!result.placements.length) throw new Error(`"${resolved.username}" has no companies`);
    steps.setStep(2, 'done', { count: `${result.placements.length} loaded` });
    steps.setStep(3, 'done', {});
    return { username: resolved.username, ...result };
  }

  function iconHtml(itemCode) {
    const it = ITEMS[itemCode];
    if (!it) return `<div class="icon-box"><span class="fallback">📦</span></div>`;
    return `<div class="icon-box"><img src="images/${it.file}" alt="${it.name}" onerror="this.outerHTML='<span class=\\'fallback\\'>${it.fb}</span>'"></div>`;
  }

  const money = v => v == null ? '–' : v.toLocaleString(undefined, { maximumFractionDigits: v < 10 ? 2 : 0 });
  const signed = v => `${v >= 0 ? '+' : '−'}${fmt(Math.abs(v), 1)}%`;

  function renderSide(side, label) {
    if (!side.region || !side.country) return `<div class="side"><div style="color:var(--muted)">Unknown location</div></div>`;
    const taxClass = side.tax >= 12 ? 'tax-high' : side.tax >= 8 ? 'tax-mid' : 'tax-low';
    return `
      <div class="side">
        <div class="label">${label}</div>
        <div class="country">
          <span class="region">${escapeHtml(side.region.name)}</span>
          <span class="controller">controlled by</span>
          <span class="flag">${flag(side.country.code)}</span>
          <span class="controller">${escapeHtml(side.country.name)}</span>
        </div>
        <div class="stats">
          <span><span class="stat-label">Core region</span> <span class="stat-value ${side.core ? 'pos' : 'tax-high'}">${side.core ? `Yes, +${CORE_BONUS_PCT}%` : 'No'}</span></span>
          <span><span class="stat-label">Employee tax</span> <span class="stat-value ${taxClass}">${side.tax == null ? '?' : `${fmt(side.tax)}%`}</span></span>
        </div>
        <div class="net" title="Core bonus minus what employee tax costs: employees lose the tax squared ÷ 60 in happiness, and each point is worth 1% output.">
          <span class="stat-label">Employee output from location</span>
          <span class="net-val">${signed(locationPct(side))}</span>
        </div>
      </div>`;
  }

  function verdictFor(p) {
    if (p.status === 'home')     return { cls: 'optimal', text: '✓ Home' };
    if (p.status === 'not-core') return { cls: 'move', text: p.homeSide ? 'Move to a core region' : 'Not a core region' };
    return { cls: 'huge', text: `Abroad in ${p.side.country?.name || 'another country'}` };
  }

  // `anyway`: moving costs output, so it's for funding home only.
  function moveLine(p, homeRegions, homeName, anyway = false) {
    const names = homeRegions.map(r => r.name);
    const where = names.length > 1 && homeRegions[0].development === homeRegions[1].development
      ? `any of ${homeName}'s core regions (${names.join(', ')})`
      : names[0] || 'a core region';
    const cost = p.freeMove
      ? '<strong>Free</strong> with your one-off v0.27 free move.'
      : `Costs ${MOVE_COST_CONCRETE} concrete.`;
    return `<p>${anyway ? `To fund ${homeName} anyway: ` : ''}<strong>Move to ${escapeHtml(where)}.</strong> ${cost}</p>`;
  }

  function renderCard(p, homeRegions, home) {
    const { company, side, homeSide, status } = p;
    const homeName = escapeHtml(home?.name || 'your country');
    const item = ITEMS[company.itemCode] || { name: company.itemCode || 'Unknown' };
    const verdict = verdictFor(p);
    const showCompanyName = company.name && company.name !== item.name;
    const freeBadge = p.freeMove && status !== 'home'
      ? `<span class="worker-badge" title="This company still has its one-off v0.27 free move.">Free move</span>` : '';

    const country = escapeHtml(side.country?.name || 'that country');
    const shareTo = s => `₿${money(s.amount)} to ${escapeHtml(s.country?.name || 'another country')}${s.original ? ", the region's original owner" : ''}`;
    const taxTo = p.taxShares.length > 1
      ? `: about ${p.taxShares.map(shareTo).join(' and ')}`
      : ` went to ${country}`;
    const taxLine = p.taxPaid == null
      ? `<p class="breakdown">No wage history for this company yet.</p>`
      : p.wages < 0.005
      ? `<p class="breakdown">No employee wages paid in the last ${TAX_WINDOW_DAYS} days, so no employee tax either.</p>`
      : `<p>Over the last ${TAX_WINDOW_DAYS} days this company paid about <strong>₿${money(p.wages)}</strong> in wages, so roughly <strong>₿${money(p.taxPaid)}</strong> of employee tax${taxTo}.</p>`;

    let body;
    if (status === 'home') {
      body = `<div class="panels">${renderSide(side, 'Current location')}</div>${taxLine}`;
    } else if (!homeSide) {
      body = `<div class="panels">${renderSide(side, 'Current location')}</div>
        <p>${homeName} doesn't hold any of its core regions right now, so there's nowhere at home to move to.</p>${taxLine}`;
    } else {
      // An occupied core region still sends home its first owner's share.
      const homeShare = side.core ? `${homeName} gets only ${CONQUERED_CORE_TAX_PCT}% of it here, as the region's original owner`
        : `none of it reaches ${homeName} here`;
      let take;
      if (status === 'not-core') {
        take = `<p>${homeName} controls ${escapeHtml(side.region?.name || 'this region')}, but it isn't one of ${homeName}'s core regions, so you miss the +${CORE_BONUS_PCT}% core bonus. Moving to a core region is about <strong>${signed(p.gain)}</strong> employee output.</p>`;
      } else if (p.gain >= 0.05) {
        take = `<p>Moving home is about <strong>${signed(p.gain)}</strong> employee output, and your employee tax would fund ${homeName} instead of ${country} (${homeShare}).</p>`;
      } else if (p.gain <= -0.05) {
        take = `<p>Staying is about <strong>${fmt(-p.gain, 1)}% better</strong> for employee output, because ${country}'s location bonus beats ${homeName}'s. Your employee tax still funds ${country} (${homeShare}).</p>`;
      } else {
        take = `<p>Output is about the same in ${homeName}, and your employee tax would fund ${homeName} instead of ${country} (${homeShare}).</p>`;
      }
      body = `
        <div class="panels compare">
          ${renderSide(side, 'Current location')}
          <div class="arrow">→</div>
          ${renderSide(homeSide, `In ${homeName}`)}
        </div>
        ${take}${taxLine}${moveLine(p, homeRegions, homeName, status === 'abroad' && p.gain <= -0.05)}`;
    }

    return `
      <div class="adv-card${status === 'home' ? '' : ' expanded'}">
        <div class="card-head">
          <div class="title">
            ${iconHtml(company.itemCode)}
            <span>${escapeHtml(item.name)}</span>
            ${showCompanyName ? `<span class="sub-title">· ${escapeHtml(company.name)}</span>` : ''}
            <a href="${companyUrlFor(company._id)}" target="_blank" rel="noopener" class="link-icon" title="Open this company in War Era"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg></a>
            ${freeBadge}
          </div>
          <div class="verdict ${verdict.cls}">${escapeHtml(verdict.text)}</div>
          <span class="chev">▾</span>
        </div>
        <div class="body">${body}</div>
      </div>`;
  }

  function summaryText(username, placements, home) {
    const homeName = home?.name || 'their country';
    const abroad = placements.filter(p => p.status === 'abroad');
    const notCore = placements.filter(p => p.status === 'not-core');
    const away = abroad.length + notCore.length;
    if (!away) return `All ${placements.length} of ${username}'s companies are home in ${homeName}'s core regions. ${flag(home?.code)}`;
    const parts = [];
    if (abroad.length) parts.push(`${abroad.length} of ${placements.length} companies are abroad`);
    if (notCore.length) parts.push(`${notCore.length} ${notCore.length === 1 ? 'is' : 'are'} in ${homeName} but not a core region`);
    const foreignTax = placements.reduce((sum, p) => sum + (p.taxAbroad || 0), 0);
    if (foreignTax > 0) parts.push(`about ₿${money(foreignTax)} of employee tax went to foreign countries in the last ${TAX_WINDOW_DAYS} days`);
    const free = placements.filter(p => p.status !== 'home' && p.homeSide && p.freeMove).length;
    if (free) parts.push(`${free} can move for free`);
    return `${username}: ${parts.join(' · ')}.`;
  }

  function render() {
    if (!lastResult) return;
    const { username, placements, homeRegions, home } = lastResult;
    setStatus(summaryText(username, placements, home));
    $grid.innerHTML = placements.map(p => renderCard(p, homeRegions, home)).join('');
    $howto.classList.remove('hidden');
  }

  let runId = 0;
  async function run() {
    const username = $username.value.trim();
    if (!username) { $username.focus(); return; }

    // Make the current advisor view shareable as a URL. Preserve any
    // extra params (like bypass=1) the user came in with so they survive
    // the re-write — otherwise the gate can't see them after the run starts.
    // replaceState keeps back-button history intact and (unlike a real
    // navigation) does not fire hashchange, so this won't trigger a
    // re-activation loop.
    const params = hashParams();
    params.set('u', username);
    writeHash('advisor', params);

    // A run still going for another player is overtaken: its result is dropped.
    const id = ++runId;
    $go.disabled = true;
    $hint.classList.add('hidden');
    setStatus('');
    $grid.innerHTML = '';
    $howto.classList.add('hidden');
    steps.reset();
    try {
      const result = await analyse(username);
      if (id !== runId) return;
      lastResult = result;
      RecentPlayers.remember(lastResult.username);
      steps.fadeOut(400);
      render();
    } catch (e) {
      if (id !== runId) return;
      steps.hide();
      setStatus(e.message, true);
    } finally {
      if (id === runId) $go.disabled = false;
    }
  }

  $go.addEventListener('click', run);
  $username.addEventListener('keydown', e => { if (e.key === 'Enter') run(); });
  RecentPlayers.mount(document.getElementById('adv-recent'), u => { $username.value = u; run(); });

  $grid.addEventListener('click', e => {
    if (e.target.closest('details, summary, button, a')) return;
    const card = e.target.closest('.adv-card');
    if (!card) return;
    if (e.target.closest('.card-head')) {
      card.classList.toggle('expanded');
    }
  });

  return {
    loadPlacements,
    /**
     * Called by the router every time this view becomes active. Idempotent:
     * if the username param differs from what's already in the input, the
     * field is updated and analysis re-runs. Otherwise it's a no-op (or
     * focuses the empty field).
     * @param {URLSearchParams} [params]
     */
    activate(params, { refresh = false } = {}) {
      const u = (params && params.get('u'))
             || new URLSearchParams(location.search).get('u');
      if (u && (refresh || $username.value !== u)) {
        $username.value = u;
        run();
      } else if (!$username.value) {
        $username.focus();
      }
    }
  };
})();
