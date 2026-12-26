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
  const CORE_BONUS_PCT = 5;
  const MOVE_COST_CONCRETE = 5;
  const TAX_WINDOW_DAYS = 7;
  // Share of a conquered region's employee tax that goes to the country it
  // started in (gameConfig country.conqueredRegionCoreTaxPercent).
  const CONQUERED_CORE_TAX_PCT = 10;

  const $grid     = document.getElementById('adv-grid');
  const $howto    = document.getElementById('adv-howto');
  const steps     = makeSteps(document.getElementById('adv-steps'), ['Finding user', "Loading user's companies", 'Loading regions and taxes']);
  const setStatus = makeStatus(document.getElementById('adv-status'));

  const adv_trpc = (endpoint, input) => trpc(endpoint, input, { retry: true });

  const isCoreFor = (region, countryId) => !!region && region.initialCountry === countryId;

  // Employee output from location alone, as a percentage: the core bonus
  // minus the happiness employee tax takes (the employee model's rule, read
  // into `loss` at load), a point of output per point. Null while the tax is
  // unknown: its country didn't load.
  const withLoss = side => ({ ...side, loss: side.tax == null ? null : EmployeeModel.api.taxHappinessLoss(side.tax) });
  const locationPct = side => side.loss == null ? null : (side.core ? CORE_BONUS_PCT : 0) - side.loss;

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
   * The records of the countries behind the companies' employee tax, by id:
   * each region's holder, who sets the rate, the country it started in, which
   * gets a share of a conquered one's, and the owner's own. One that doesn't
   * load is left out.
   */
  async function countriesOf(companies, regionsObj, homeCountryId) {
    const ids = [...new Set([homeCountryId,
      ...companies.flatMap(c => [regionsObj[c.region]?.country, regionsObj[c.region]?.initialCountry]).filter(Boolean)])];
    const countries = await trpcManyValues('country.getCountryById', ids.map(countryId => ({ countryId })));
    return Object.fromEntries(ids.map((id, i) => [id, countries[i]]).filter(([, country]) => country));
  }

  /**
   * Load and classify every company a user owns. Also used by the
   * dashboard's Migration card, so it reports progress through an optional
   * callback instead of touching this view's step panel.
   *
   * @param {string} userId
   * @param {string} homeCountryId The owner's citizenship: their core regions are home.
   * @param {function(string, Object):void} [onStep] Called with (phase, info).
   * @returns {Promise<{placements: Object[], missing: Object[], homeRegions: Object[], home: Object}>}
   *   `missing`: the companies that didn't load (EmployeeTeam.records').
   */
  async function loadPlacements(userId, homeCountryId, onStep) {
    if (!homeCountryId) throw new Error("Couldn't load this player's citizenship, so their core regions are unknown.");
    await EmployeeModel.ready;
    const companyList = await adv_trpc('company.getCompanies', { userId, perPage: 100 });
    const companyIds = companyList?.items || [];
    if (!companyIds.length) return { placements: [], missing: [], homeRegions: [], home: null };

    onStep?.('companies', { done: 0, total: companyIds.length });
    // The largest read here, so it starts beside the companies. A failure is
    // thrown where the regions are used.
    const regionsRead = adv_trpc('region.getRegionsObject', {});
    regionsRead.catch(() => {});
    const { companies, missing } = await EmployeeTeam.records(companyIds, { onProgress: (done, total) => onStep?.('companies', { done, total }) });

    onStep?.('places', {});
    const byCompany = companies.map(c => ({ companyId: c._id }));
    const [regionsObj, countryById, stats, rosters] = await Promise.all([
      regionsRead,
      regionsRead.then(regions => countriesOf(companies, regions, homeCountryId)),
      // Wage history is a nice-to-have: a company without it just shows no
      // tax figure.
      trpcManyValues('work.getStatsByCompany', byCompany),
      // Sizes the gain; a roster that doesn't load gets the stand-in below,
      // and the gain is said to be rough (missingText).
      trpcManyValues('employee.getCompanyEmployees', byCompany),
    ]);
    const bonusPcts = rosters.map(rosterBonusPct);

    // Companies with no employees: what a hire would get from the owner's
    // Management and the company's manager (location is added per company).
    const empty = companies.map((c, i) => bonusPcts[i] == null ? i : -1).filter(i => i >= 0);
    const standIn = new Map(), staffMissing = new Set(rosters.flatMap((roster, i) => roster ? [] : [i]));
    if (empty.length) {
      const [owner, managers] = await Promise.all([
        adv_trpc('user.getUserById', { userId }).catch(() => null),
        trpcMany('manager.getByCompanyId', empty.map(i => byCompany[i])),
      ]);
      const sk = owner?.skills?.management;
      const mgmtPct = EconomyCore.managementPct(sk?.total ?? sk?.level ?? 0);
      empty.forEach((i, k) => {
        const m = managers[k].value;
        if (managers[k].status === 'rejected') staffMissing.add(i);
        standIn.set(i, mgmtPct + (m && !m.isInactive && finite(m.productionBonusPercent) ? m.productionBonusPercent : 0));
      });
    }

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
      // so the change in location points over the whole bonus. Null when it
      // goes by a tax that is unknown: within the owner's own country both
      // sides pay the same, so only a company with no employees, whose bonus
      // is worked out here, needs it.
      const taxKnown = homeSide?.tax != null && side.tax != null;
      const bonusPct = bonusPcts[i] ?? (side.tax == null ? null : standIn.get(i) + locationPct(side));
      const change = taxKnown ? locationPct(homeSide) - locationPct(side) : homeSide && status === 'not-core' ? CORE_BONUS_PCT : null;
      const gain = change == null || bonusPct == null ? null : change / (100 + bonusPct) * 100;

      return {
        company, side, homeSide, status, wages, historyMissing: !stats[i], staffMissing: staffMissing.has(i), taxPaid, taxShares, taxAbroad, gain, bonusPct,
        freeMove: (company.freeMoves || 0) >= 1,
      };
    });

    const order = { abroad: 0, 'not-core': 1, home: 2 };
    placements.sort((a, b) => order[a.status] - order[b.status] || (b.taxAbroad || 0) - (a.taxAbroad || 0));
    return { placements, missing, homeRegions, home };
  }

  // `live`: whether this is still the player asked for. An overtaken run
  // leaves the steps panel to the new one.
  async function analyse(username, live) {
    const step = steps.setStepWhile(live);
    step(1, 'active', { sub: `Searching for "${username}"` });
    const { user: player } = await findPlayer(username, { onProgress: (done, total, matches) => step(1, 'active', {
      sub: `Verifying username among ${matches} match${matches === 1 ? '' : 'es'}`, count: `${done}/${total}` }) });
    step(1, 'done', { count: `→ ${player.username}` });

    step(2, 'active', { sub: 'Fetching company list' });
    const result = await loadPlacements(player._id, player.country, (phase, info) => {
      if (phase === 'companies') {
        step(2, 'active', { sub: `Loading ${info.total} company details`, count: `${info.done}/${info.total}` });
      } else if (phase === 'places') {
        step(2, 'done', {});
        step(3, 'active', { sub: 'Loading regions, taxes and wage history' });
      }
    });
    if (!result.placements.length) throw new Error(`"${player.username}" has no companies`);
    step(2, 'done', { count: `${result.placements.length} loaded${result.missing.length ? ` · ${result.missing.length} didn't load` : ''}` });
    step(3, 'done', {});
    return { username: player.username, ...result };
  }

  const money = v => v == null ? '–' : Figures.num(v, 0, v < 10 ? 2 : 0);
  const signed = v => `${v >= 0 ? '+' : '−'}${fmt(Math.abs(v), 1)}%`;

  function renderSide(side, label) {
    if (!side.region) return `<div class="side"><div style="color:var(--muted)">Unknown location</div></div>`;
    const taxClass = side.tax == null ? '' : side.tax >= 12 ? 'tax-high' : side.tax >= 8 ? 'tax-mid' : 'tax-low';
    return `
      <div class="side">
        <div class="label">${label}</div>
        <div class="country">
          <span class="region">${escapeHtml(side.region.name)}</span>
          <span class="controller">controlled by</span>
          ${side.country ? `<span class="flag">${flag(side.country.code)}</span>
          <span class="controller">${escapeHtml(side.country.name)}</span>` : '<span class="controller">a country that didn\'t load</span>'}
        </div>
        <div class="stats">
          <span><span class="stat-label">Core region</span> <span class="stat-value ${side.core ? 'pos' : 'tax-high'}">${side.core ? `Yes, +${CORE_BONUS_PCT}%` : 'No'}</span></span>
          <span><span class="stat-label">Employee tax</span> <span class="stat-value ${taxClass}">${side.tax == null ? 'Unknown' : `${fmt(side.tax)}%`}</span></span>
        </div>
        <div class="net" title="Core bonus minus what employee tax costs: employees lose the tax squared ÷ 60 in happiness, and each point is worth 1% output.">
          <span class="stat-label">Employee output from location</span>
          <span class="net-val">${locationPct(side) == null ? 'Unknown' : signed(locationPct(side))}</span>
        </div>
      </div>`;
  }

  const homeNameOf = home => home?.name || 'your country';

  function verdictFor(p) {
    if (p.status === 'home')     return { cls: 'optimal', text: '✓ Home' };
    if (p.status === 'not-core') return { cls: 'move', text: p.homeSide ? 'Move to a core region' : 'Not a core region' };
    return { cls: 'huge', text: `Abroad in ${p.side.country?.name || 'another country'}` };
  }

  // The best developed core region, or all that share its development.
  // `anyway`: moving costs output, or may, so it's for funding home only.
  function moveLine(p, homeRegions, home, anyway) {
    const homeName = homeNameOf(home);
    const best = homeRegions.filter(r => (r.development || 0) === (homeRegions[0].development || 0)).map(r => r.name);
    const where = best.length > 1 ? `any of ${homeName}'s core regions (${best.join(', ')})` : best[0];
    const cost = p.freeMove
      ? '<strong>Free</strong> with your one-off v0.27 free move.'
      : `Costs ${MOVE_COST_CONCRETE} concrete.`;
    return `<p>${anyway ? `To fund ${escapeHtml(homeName)} anyway: ` : ''}<strong>Move to ${escapeHtml(where)}.</strong> ${cost}</p>`;
  }

  function renderCard(p, homeRegions, home) {
    const { company, side, homeSide, status } = p;
    const homeName = escapeHtml(homeNameOf(home));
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
    const taxLine = p.historyMissing
      ? `<p class="breakdown">Couldn't load this company's wage history.</p>`
      : p.wages == null
      ? `<p class="breakdown">No wage history for this company yet.</p>`
      : p.wages < 0.005
      ? `<p class="breakdown">No employee wages paid in the last ${TAX_WINDOW_DAYS} days, so no employee tax either.</p>`
      : p.taxPaid == null
      ? `<p>Over the last ${TAX_WINDOW_DAYS} days this company paid about <strong>₿${money(p.wages)}</strong> in wages. How much employee tax that was is unknown.</p>`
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
      if (p.gain == null) {
        take = `<p>${escapeHtml(missingTax([p]))} What moving would do to employee output is unknown.</p>`;
      } else if (status === 'not-core') {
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
        ${take}${taxLine}${moveLine(p, homeRegions, home, status === 'abroad' && (p.gain == null || p.gain <= -0.05))}`;
    }

    return `
      <div class="adv-card${status === 'home' ? '' : ' expanded'}">
        <div class="card-head">
          <div class="title">
            ${iconBox(company.itemCode)}
            <span>${escapeHtml(item.name)}</span>
            ${showCompanyName ? `<span class="sub-title">· ${escapeHtml(company.name)}</span>` : ''}
            <a href="${GAME_BASE}/company/${company._id}" target="_blank" rel="noopener" class="link-icon" title="Open this company in War Era"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg></a>
            ${freeBadge}
          </div>
          <div class="verdict ${verdict.cls}">${escapeHtml(verdict.text)}</div>
          <span class="chev">▾</span>
        </div>
        <div class="body">${body}</div>
      </div>`;
  }

  // Where the employee tax didn't load; empty when it did everywhere.
  function missingTax(placements) {
    const own = placements.some(p => p.homeSide && p.homeSide.tax == null);
    // A region the player's own country holds is told with that country.
    const held = placements.filter(p => p.side.region && p.side.tax == null && !(own && p.status !== 'abroad')).map(p => p.side.region.name);
    const where = [...new Set([...(own ? ['your own country'] : []), ...held])];
    return where.length ? `Couldn't load the employee tax in ${where.join(' and ')}.` : '';
  }

  /** What didn't load, in words, and what that leaves out of loadPlacements' answer; empty when everything did. */
  function missingText({ placements, missing }) {
    const Card = EmployeeSummaryCard;
    const rough = placements.filter(p => p.staffMissing && p.gain != null && p.status !== 'home').map(p => p.company.name || ITEMS[p.company.itemCode]?.name || 'a company');
    return [
      missing.length ? Card.missingText(missing, { what: 'The list and the figures' }) : '',
      rough.length ? `Couldn't load who works at ${Card.listed(rough)}, so ${rough.length === 1 ? 'its gain is a rough figure' : 'their gains are rough figures'}.` : '',
      missingTax(placements),
    ].filter(Boolean).join(' ');
  }

  function summaryText(username, placements, home, missing) {
    const homeName = home?.name || 'their country';
    const abroad = placements.filter(p => p.status === 'abroad');
    const notCore = placements.filter(p => p.status === 'not-core');
    const away = abroad.length + notCore.length;
    const n = placements.length;
    if (!away) return `${missing.length ? `The ${n} of ${username}'s companies that loaded ${n === 1 ? 'is' : 'are'}` : `All ${n} of ${username}'s companies are`} home in ${homeName}'s core regions. ${flag(home?.code)}`;
    const parts = [];
    if (abroad.length) parts.push(missing.length ? `${abroad.length} of the ${n} companies that loaded ${abroad.length === 1 ? 'is' : 'are'} abroad` : `${abroad.length} of ${n} companies are abroad`);
    if (notCore.length) parts.push(`${notCore.length} ${notCore.length === 1 ? 'is' : 'are'} in ${homeName} but not a core region`);
    const foreignTax = placements.reduce((sum, p) => sum + (p.taxAbroad || 0), 0);
    if (foreignTax > 0) parts.push(`about ₿${money(foreignTax)} of employee tax went to foreign countries in the last ${TAX_WINDOW_DAYS} days`);
    const free = placements.filter(p => p.status !== 'home' && p.homeSide && p.freeMove).length;
    if (free) parts.push(`${free} can move for free`);
    return `${username}: ${parts.join(' · ')}.`;
  }

  function render(result) {
    const { username, placements, missing, homeRegions, home } = result;
    const unread = missingText(result);
    setStatus(`${summaryText(username, placements, home, missing)}${unread ? ` ${unread} Press Load to try again.` : ''}`);
    $grid.innerHTML = placements.map(p => renderCard(p, homeRegions, home)).join('');
    $howto.classList.remove('hidden');
  }

  let runId = 0, asked = '';
  async function run(username) {
    asked = username;
    // A shareable address, keeping its other parameters.
    const params = hashParams();
    params.set('u', username);
    writeHash('advisor', params);

    // A run still going for another player is overtaken: its result is dropped.
    const id = ++runId;
    setStatus('');
    $grid.innerHTML = '';
    $howto.classList.add('hidden');
    steps.reset();
    try {
      const result = await analyse(username, () => id === runId);
      if (id !== runId) return;
      RecentPlayers.remember(result.username);
      steps.fadeOut(400);
      render(result);
    } catch (e) {
      if (id !== runId) return;
      steps.hide();
      setStatus(e.message, true);
    }
  }

  $grid.addEventListener('click', e => {
    const head = e.target.closest('.card-head');
    if (head && !e.target.closest('a')) head.parentElement.classList.toggle('expanded');
  });

  return {
    loadPlacements,
    missingText,
    /**
     * Called by the router every time this view becomes active: runs for a
     * name not asked for yet, or again for the same one with `refresh`.
     * @param {URLSearchParams} params
     */
    activate(params, { refresh = false } = {}) {
      const u = params.get('u');
      if (refresh || asked !== u) run(u);
    }
  };
})();
