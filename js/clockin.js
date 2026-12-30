/* Manager monitor. Activity comes from manager.getByCompanyId;
 * last login and manager care come from user.getUserLite, not wage payments.
 * The #clockin route and DOM names are retained for existing bookmarks.
 */
const ClockInTool = (() => {
  const $username = document.getElementById('clockin-username');
  const $run = document.getElementById('clockin-go');
  const $hint = document.getElementById('clockin-hint');
  const $summary = document.getElementById('clockin-summary');
  const $sumWorkers = document.getElementById('clockin-sum-workers');
  const $projection = document.getElementById('clockin-projection');
  const $workers = document.getElementById('clockin-workers');
  const $filterIdle = document.getElementById('clockin-filter-idle');
  const $sortRecent = document.getElementById('clockin-sort-recent');
  const $sortIdle = document.getElementById('clockin-sort-idle');
  const steps = makeSteps(document.getElementById('clockin-steps'));
  const setStatus = makeStatus(document.getElementById('clockin-status'));
  let state = null;
  let runId = 0;

  const ci_trpc = (endpoint, input) => trpc(endpoint, input, { retry: true, timeoutMs: 20000 });
  const money = n => `₿${n.toLocaleString(undefined, { maximumFractionDigits: 3 })}`;
  // Hourly wages to 4 decimals, the precision of the rate per point the game takes.
  const wage = n => `₿${n.toLocaleString(undefined, { minimumFractionDigits: 4, maximumFractionDigits: 4 })}/h`;

  function timestamp(value) {
    const ms = value ? new Date(value).getTime() : NaN;
    return Number.isFinite(ms) ? ms : null;
  }

  function dateHtml(value, now) {
    const ms = timestamp(value);
    if (ms == null) return 'Unknown';
    const minutes = Math.max(0, Math.floor((now - ms) / 60000));
    const ago = minutes < 1 ? 'just now' : minutes < 60 ? `${minutes}m ago`
      : minutes < 1440 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m ago`
      : `${Math.floor(minutes / 1440)}d ago`;
    return `<span title="${escapeHtml(new Date(ms).toLocaleString())}">${ago}</span>`;
  }

  // The username's player (the shared lookup). Throws when no player has
  // that name.
  async function resolveUserId(username) {
    const found = await lookupUsername(username, {
      request: { timeoutMs: 20000 },
      onProgress: (done, total, matches) => steps.setStep(1, 'active', {
        sub: `Verifying among ${matches} match${matches === 1 ? '' : 'es'}`, count: `${done}/${total}` }),
    });
    if (!found.user) {
      throw usernameLookupError(username, found, `Couldn't find a user called "${username}". ` +
        'Double-check the spelling, or try again in a moment — the search API sometimes returns nothing on a hiccup.');
    }
    return { userId: found.user._id, username: found.user.username, country: found.user.country };
  }

  // `live`: whether this is still the account asked for.
  async function analyse(username, live) {
    steps.setStep(1, 'active', { sub: `Searching for "${username}"` });
    const resolved = await resolveUserId(username);
    steps.setStep(1, 'done', { count: resolved.username });
    await checkAlliance(resolved);

    const rows = await loadRows(resolved.userId, (n, status, detail) => { if (live()) steps.setStep(n, status, detail); });
    if (!live()) return;
    steps.setStep(4, 'active', { sub: 'Pricing manager output and checking offers' });
    state = { ownerUsername: resolved.username, rows };
    if (rows.length) {
      try {
        const band = await priceRows(rows);
        if (!live()) return;
        state.band = band;
        renderPlan(state);
      } catch (error) {
        if (!live()) return;
        setStatus('Could not price manager changes. Showing activity and pay. ' + error.message, true);
      }
    }
    render();
    steps.setStep(4, 'done', { count: `${rows.length} companies checked` });
    steps.fadeOut(800);
  }

  async function loadRows(userId, step = () => {}) {
    step(2, 'active', { sub: 'Fetching companies' });
    const companyIds = [];
    let cursor;
    do {
      const page = await ci_trpc('company.getCompanies', {
        userId, perPage: 100, ...(cursor ? { cursor } : {}),
      });
      companyIds.push(...(page?.items || []).map(c => typeof c === 'string' ? c : c._id));
      cursor = page?.nextCursor;
    } while (cursor);
    const ids = [...new Set(companyIds)];
    const byCompany = ids.map(companyId => ({ companyId }));
    const [companies, managers] = await Promise.all([
      trpcMany('company.getById', byCompany),
      trpcMany('manager.getByCompanyId', byCompany),
    ]);
    // A failed lookup is not an empty manager slot. Stop instead of reporting a false vacancy.
    for (const result of [...companies, ...managers]) {
      if (result.status === 'rejected') throw result.reason;
    }
    const rows = companies.flatMap((result, i) => {
      const company = result.value;
      if (!company || company.disabledAt) return [];
      return [{ company, manager: managers[i].value, profile: null }];
    });
    const managerIds = [...new Set(rows.map(r => r.manager?.user).filter(Boolean))];
    step(2, 'done', { count: `${rows.length} companies · ${managerIds.length} managers` });

    step(3, 'active', { sub: 'Loading manager names and activity', count: `0/${managerIds.length}` });
    const profiles = await trpcManyValues('user.getUserLite', managerIds.map(userId => ({ userId })), {
      timeoutMs: 20000,
      onProgress: (done, total) => step(3, 'active', { count: `${done}/${total}` }),
    });
    const profileById = new Map(managerIds.map((id, i) => [id, profiles[i]]));
    rows.forEach(row => { row.profile = profileById.get(row.manager?.user) || null; });
    step(3, 'done', { count: `${profiles.filter(Boolean).length}/${managerIds.length} profiles loaded` });
    return rows;
  }

  const $plan = document.getElementById('clockin-plan');
  const $totals = document.getElementById('clockin-totals');
  const $changes = document.getElementById('clockin-changes');
  const tabs = $plan.querySelectorAll('button[aria-controls]');
  function selectTab(selected) {
    for (const tab of tabs) {
      tab.setAttribute('aria-pressed', String(tab === selected));
      document.getElementById(tab.getAttribute('aria-controls')).hidden = tab !== selected;
    }
  }
  // The open tab is ?tab=companies; the recommended changes are the default.
  const tabFor = params => tabs[params.get('tab') === 'companies' ? 1 : 0];
  for (const tab of tabs) tab.addEventListener('click', () => {
    selectTab(tab);
    const params = hashParams();
    if (tab === tabs[1]) params.set('tab', 'companies'); else params.delete('tab');
    writeHash('clockin', params, { push: true });
  });

  // Keep the dashboard's activity lookup independent of market and model availability.
  async function priceRows(rows, { includeOffers = true } = {}) {
    const by = rows.map(r => ({ companyId: r.company._id }));
    const [inputs, points, offers] = await Promise.all([
      EmployeeTeam.market({ sample: EmployeeCore.PRICE_TRADES.sample }),
      trpcManyValues('employee.getManagerPointValue', by),
      includeOffers ? trpcMany('managerOffer.getByCompanyId', by) : [],
      EmployeeModel.ready,
    ]);
    const market = EmployeeSummary.marketOf(inputs);
    const levels = market.managementLevels || undefined;
    const band = market.managerRates;
    rows.forEach((r, i) => {
      const productionPerPoint = points[i]?.productionPerPoint;
      const marginPerPP = market.list.find(p => p.code === r.company.itemCode)?.perPP;
      r.offer = offers[i]?.status === 'fulfilled' ? offers[i].value || null : undefined;
      if (!Number.isFinite(productionPerPoint) || !Number.isFinite(marginPerPP)) return;
      r.value = ManagerCore.companyValue({ productionPerPoint, marginPerPP, contract: r.manager, levels });
      if (r.offer) r.check = ManagerCore.offerCheck({ offer: r.offer, breakEvenRate: r.value.breakEvenRate, band, levels });
    });
    return band;
  }

  const daily = n => Number.isFinite(n) ? money(n) : '—';
  const rateFormat = new Intl.NumberFormat('en', { minimumFractionDigits: 4, maximumFractionDigits: 6 });
  const pointRate = n => Number.isFinite(n) ? `₿${rateFormat.format(n)}/pt/h` : '—';
  const companyLink = c => `<a href="${GAME_BASE}/company/${encodeURIComponent(c._id)}" target="_blank" rel="noopener">${escapeHtml(c.name || c.itemCode || 'Company')}</a>`;
  const managerName = r => escapeHtml(r.profile?.username || 'Current manager');
  function offerText(r) {
    if (!r.offer) return r.offer === null ? 'No offer' : 'Offer unavailable';
    const check = r.check;
    const note = { loses: 'at or above break-even', unfillable: 'below minimum', slow: 'may fill slowly' }[check?.status];
    return `Posted at ${pointRate(r.offer.rateManagement)}${check ? ` · ${check.minPoints} pts minimum` : ''}${note ? ' · ' + note : ''}`;
  }

  const profitHelp = sectionHelp('How daily profit is calculated', `
    <p><strong>Value added</strong> is the extra production your managers generate in 24 hours, priced at recent trade prices after input costs. Each company’s production per Management point is multiplied by its manager’s points.</p>
    <p><strong>Profit</strong> is value added minus wages. It measures what you earn regardless of the manager’s citizenship. Inactive managers add no production and receive no pay.</p>`);
  const changesHelp = sectionHelp('How to compare changes', `
    <p>Each gain compares one change with your current contracts. The longest bar is the largest gain. Two changes can use the same manager or vacancy, so their gains may overlap.</p>
    <p>Hiring estimates assume the minimum points shown. A higher minimum can take longer to fill. Replacement gains apply once the new manager starts.</p>
    <p>Small gains are filtered out to allow for price changes. The Companies tab shows posted offers and the hourly rate per point at which profit falls to zero.</p>`);
  document.getElementById('clockin-activity-help').outerHTML = sectionHelp('About manager activity and rates', `
    <p>The game marks managers active or inactive. Select <strong>Only inactive</strong> to see managers the game marks inactive. Disabled companies are excluded. Vacant means the company has no manager, even if an offer is posted.</p>
    <p><strong>Last login</strong> and <strong>Last care</strong> are the latest times on the player’s profile. Care may be for another company. The game provides no attendance history. Missing dates appear as Unknown.</p>
    <p><strong>Break-even</strong> is the hourly rate per Management point that would use up the entire production bonus. Paying less leaves a profit.</p>`);
  const payrollHelp = sectionHelp('How payroll is projected', `
    <p>Each estimate multiplies current hourly wages by the hours shown. It assumes contracts and activity stay the same. Inactive managers and unknown wages are excluded.</p>
    <p>The estimate covers all contracts, even when the list is filtered. Unpaid hours appear on each company. Automatic payments do not indicate attendance.</p>`);

  function describe(option, rows) {
    if (option.kind === 'move') {
      const moves = option.managers.map(id => {
        const from = rows.find(r => r.manager?.user === id);
        const to = rows.find(r => r.company._id === option.to[id]);
        return { name: managerName(from), route: `${companyLink(from.company)} → ${companyLink(to.company)}` };
      });
      if (moves.length === 1) return ['Move', moves[0].name, moves[0].route];
      return ['Move', `${moves.length} managers`, moves.map(m => `${m.name} · ${m.route}`).join('<br>')];
    }
    const { company, kind, rate, minPoints, availableAt } = option;
    const r = rows.find(row => row.company === company);
    const action = { hire: 'Hire', cut: 'Cut pay', replace: 'Replace', fire: 'End contract' }[kind];
    const notes = [];
    if (r.manager) notes.push(managerName(r));
    if (kind === 'cut') notes.push(`${pointRate(r.value.rate)} → ${pointRate(rate)}`);
    if (minPoints) notes.push(`${minPoints} pts minimum at ${pointRate(rate)}`);
    if (kind === 'hire') notes.push(offerText(r));
    if (option.verdict === 'slow') notes.push('May take longer to fill');
    if (kind === 'replace') notes.push(`Allow about ${option.gapHours} h to refill`);
    if (availableAt) notes.push('Contract locked until ' + escapeHtml(new Date(availableAt).toLocaleString()));
    return [action, companyLink(company), notes.join(' · ')];
  }

  function renderPlan({ rows, band }) {
    const contracts = rows.filter(r => r.manager);
    const missing = rows.filter(r => !r.value).length;
    const { value, pay, profit } = ManagerCore.payrollTotals(rows);
    $totals.innerHTML = `<div class="clockin-heading"><strong>Daily earnings</strong>${profitHelp}<span class="clockin-caption">Recent trades</span></div>
      <div class="clockin-stats">
        <div>Value added<strong>${daily(value)}</strong></div>
        <div>Wages<strong>${daily(pay)}</strong></div>
        <div class="clockin-net${profit < 0 ? ' loss' : ''}">Profit<strong>${daily(profit)}</strong></div>
      </div>
      ${missing ? `<p>Missing production or prices for ${missing} of ${rows.length} companies. Unpriced companies are excluded from suggestions.</p>` : ''}
      ${!band ? '<p>Market wage limits unavailable. Hiring and contract advice are paused.</p>' : ''}`;
    const options = ManagerCore.payrollOptions(rows, band);
    const inactive = contracts.filter(r => r.value?.inactive);
    const changes = options.map(option => {
      const [action, title, detail] = describe(option, rows);
      return `<div class="clockin-option">
        <span class="clockin-action clockin-${option.kind}">${action}</span>
        <strong class="clockin-target">${title}</strong>
        <b class="clockin-gain">+${money(option.gain)}<small>/day</small></b>
        <div class="clockin-caption">${detail}</div>
        <div class="clockin-track" aria-hidden="true"><div style="width:${100 * option.gain / options[0].gain}%"></div></div>
      </div>`;
    }).join('');
    $changes.innerHTML = `${inactive.length ? `<p class="clockin-alert">Inactive · ${inactive.map(r => managerName(r) + ' at ' + companyLink(r.company)).join(', ')}. No bonus or pay until they return.</p>` : ''}
      <div class="clockin-options">
        <div class="clockin-heading"><strong>Extra profit</strong>${changesHelp}<span class="clockin-caption">Gains may overlap</span></div>
        ${changes || `<p class="clockin-caption">${missing || !band ? 'No changes to show with the available prices.' : 'No changes clear the profit threshold.'}</p>`}
      </div>
      <div class="clockin-caption">${contracts.length} managed · ${rows.length - contracts.length} vacant</div>`;
    $plan.hidden = false;
    selectTab(tabFor(hashParams()));
  }

  function managerStatus(manager) {
    if (!manager) return null;
    if (manager.isInactive === true) return { label: 'Inactive', cls: 'danger' };
    if (manager.isInactive === false) return { label: 'Active', cls: '' };
    return { label: 'Activity unknown', cls: 'warn' };
  }

  // The game neither pays an inactive manager nor counts the missed hours
  // as owed, so they stay out of the payroll. Unknown activity stays in.
  function renderProjection(rows) {
    const contracts = rows.map(r => r.manager).filter(Boolean);
    $projection.style.display = contracts.length ? '' : 'none';
    if (!contracts.length) return;
    const inactive = contracts.filter(m => m.isInactive === true).length;
    const paid = contracts.filter(m => m.isInactive !== true);
    const known = paid.filter(m => Number.isFinite(m.hourlyWage));
    const hourly = known.reduce((sum, m) => sum + m.hourlyWage, 0);
    const unknown = paid.length - known.length;
    $projection.innerHTML = `
      <div class="clockin-proj-head">
        <div class="clockin-heading"><strong>Projected payroll</strong>${payrollHelp}</div>
        ${inactive || unknown ? `<div class="clockin-proj-hint">Excluded · ${[inactive && inactive + ' inactive', unknown && unknown + ' with unknown wages'].filter(Boolean).join(' · ')}</div>` : ''}
      </div>
      <div class="clockin-proj-grid">${[3, 6, 24].map(hours => `
        <div class="clockin-proj-card">
          <div class="clockin-proj-label">Next ${hours}h${unknown ? ' (known wages)' : ''}</div>
          <div class="clockin-proj-value">${money(hourly * hours)}</div>
        </div>`).join('')}</div>`;
  }

  function render() {
    if (!state) return;
    const now = Date.now();
    const rows = state.rows;
    const managers = rows.filter(r => r.manager);
    const active = managers.filter(r => r.manager.isInactive === false).length;
    const inactive = managers.filter(r => r.manager.isInactive === true).length;
    const unknown = managers.length - active - inactive;
    $sumWorkers.innerHTML = `${managers.length} <span class="sub">(${active} active · ${inactive} inactive${unknown ? ` · ${unknown} unknown` : ''} · ${rows.length - managers.length} vacancies)</span>`;
    $summary.style.display = '';
    $hint.classList.add('hidden');
    renderProjection(rows);

    let shown = rows.filter(r => !$filterIdle.checked || r.manager?.isInactive === true);
    shown = shown.slice().sort((a, b) => {
      const aTime = timestamp(a.profile?.dates?.lastConnectionAt);
      const bTime = timestamp(b.profile?.dates?.lastConnectionAt);
      if (aTime == null) return bTime == null ? 0 : 1;
      if (bTime == null) return -1;
      return $sortIdle.checked ? aTime - bTime : bTime - aTime;
    });
    if (!shown.length) {
      $workers.innerHTML = `<div class="status">${rows.length ? 'No managers match the current filter.' : 'No active companies found for this account.'}</div>`;
      return;
    }
    $workers.innerHTML = shown.map(r => {
      const { company, manager, profile, value } = r;
      const status = managerStatus(manager);
      const name = manager ? `<a href="${GAME_BASE}/user/${encodeURIComponent(manager.user)}" target="_blank" rel="noopener">${escapeHtml(profile?.username || `User ${manager.user.slice(-6)}`)}</a>` : 'Vacant';
      const pay = !Number.isFinite(manager?.hourlyWage) ? 'Wage unknown'
        : manager.isInactive ? `${wage(manager.hourlyWage)} (unpaid)` : wage(manager.hourlyWage);
      return `<div class="clockin-worker-card">
        <div class="clockin-worker-head">
          <div class="clockin-worker-name">${name}${manager ? `<span class="clockin-ago ${status.cls}">${status.label}</span>` : ''}</div>
          <a class="clockin-company" href="${GAME_BASE}/company/${encodeURIComponent(company._id)}" target="_blank" rel="noopener"><span class="clockin-company-name">${escapeHtml(company.name || 'Company')}</span></a>
          <div class="clockin-worker-meta">
            ${!manager ? `<span class="clockin-item">${offerText(r)}</span>` : ''}
            ${value ? `<span class="clockin-item">Break-even <strong>${pointRate(value.breakEvenRate)}</strong></span>` : ''}
            ${manager && value ? `<span class="clockin-item">${value.points} ${value.points === 1 ? 'pt' : 'pts'} · ${pointRate(value.rate)}</span>
              <span class="clockin-item">Profit <strong>${daily(value.profitDay)}/day</strong></span>` : ''}
            ${manager ? `<span class="clockin-item">${pay}</span>
              <span class="clockin-item">Bonus: <strong>${Number.isFinite(manager.productionBonusPercent) ? `+${manager.productionBonusPercent}%${manager.isInactive ? ' (inactive)' : ''}` : 'Unknown'}</strong></span>
              <span class="clockin-item">Last login: <strong>${dateHtml(profile?.dates?.lastConnectionAt, now)}</strong></span>
              <span class="clockin-item">Last care: <strong>${dateHtml(profile?.dates?.lastManagerCareAt, now)}</strong></span>
              ${manager.unpaidHours > 0 ? `<span class="clockin-item neg">${manager.unpaidHours} unpaid hours</span>` : ''}` : ''}
          </div>
        </div>
      </div>`;
    }).join('');
  }

  /* ── Wire-up ────────────────────────────────────────────── */
  async function run() {
    const u = $username.value.trim();
    if (!u) { $username.focus(); return; }

    // Update the hash so this view is shareable. Preserve any extra
    // params (like bypass=1) the user came in with so they survive the
    // re-write — otherwise the gate can't see them after the run starts.
    const params = hashParams();
    params.set('u', u);
    writeHash('clockin', params);

    // A run still going for another account is overtaken, not waited on.
    const id = ++runId, live = () => id === runId;
    $run.disabled = true;
    $hint.classList.add('hidden');
    setStatus('');
    $plan.hidden = true;
    selectTab(tabs[1]);
    $workers.innerHTML = '';
    $summary.style.display = 'none';
    if ($projection) $projection.style.display = 'none';
    steps.reset();
    state = null;
    try {
      await analyse(u, live);
      if (!live()) return;
      RecentPlayers.remember(state?.ownerUsername);
      // If the resolved name differs in case, rewrite the hash with the
      // canonical form so refresh-by-URL stays stable. Same param-preserving
      // pattern as above.
      if (state?.ownerUsername && state.ownerUsername !== u) {
        const q = hashParams();
        q.set('u', state.ownerUsername);
        writeHash('clockin', q);
      }
    } catch (e) {
      if (!live()) return;
      steps.markActiveAsError(e.message);
      setStatus(e.message, true);
    } finally {
      if (live()) $run.disabled = false;
    }
  }

  $run.addEventListener('click', run);
  $username.addEventListener('keydown', e => { if (e.key === 'Enter') run(); });
  RecentPlayers.mount(document.getElementById('clockin-recent'), u => { $username.value = u; run(); });
  $filterIdle.addEventListener('change', () => state && render());
  $sortRecent.addEventListener('change', () => state && render());
  $sortIdle.addEventListener('change',   () => state && render());

  return {
    loadRows, priceRows,
    /**
     * Called by the router every time this view becomes active.
     * Idempotent: if ?u= differs from the current input, update the
     * field and re-run; otherwise show the tab ?tab= names.
     * @param {URLSearchParams} [params]
     */
    activate(params, { refresh = false } = {}) {
      const u = (params && params.get('u'))
             || new URLSearchParams(location.search).get('u');
      if (u && (refresh || $username.value.toLowerCase() !== u.toLowerCase())) {
        $username.value = u;
        run();
      } else if (!$username.value) {
        $username.focus();
      } else if (!$plan.hidden) selectTab(tabFor(params));
    },
  };
})();